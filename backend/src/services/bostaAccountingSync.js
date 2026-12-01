'use strict';

/* «محاسبة بوسطة» — the DB + network part. The math lives in services/bostaAccounting.js.

   Daily (cron/bostaAccounting.js) and on the owner's «تحديث» button:
     1. wallet ledger  — GET app.bosta.co/api/v2/wallet/transactions (new lines only)
     2. cycle rows     — GET /wallet/cycles for every daily-COD line not fully stored yet
     3. live look      — GET api.bosta.co/api/v2/deliveries/business/<trk> for the few
                         suspicious deliveries (money missing / amount short), ≤ 15 a run
     4. alerts         — recomputed from scratch; ones that cleared get resolved_at.

   READ-ONLY toward Bosta: GET only, ~1.2 s apart, with the STORED token / api key.
   It NEVER logs in: a 401/403 just stops the run and shows «التوكن انتهى» on the page
   (the auto-login retry in routes/bosta.js is exactly what locked the account once). */

const axios = require('axios');
const pool  = require('../config/db');
const A     = require('./bostaAccounting');

const APP = 'https://app.bosta.co/api/v2';
const API = 'https://api.bosta.co/api/v2';
const BACKFILL_FROM = '2026-10-25';   // first run stores the ledger + cycles from here
const GAP_MS = 1200;
const MAX_LOOKUPS = 15;               // per run
const MAX_LOOKUPS_DAY = 30;           // per rolling 24 h (a different endpoint from the 90/24 h customer-rating budget)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ── schema (idempotent, at boot) ─────────────────────────────────────────── */
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS bosta_wallet_tx (
     business_id      INTEGER       NOT NULL,
     bosta_id         BIGINT        NOT NULL,
     transaction_id   TEXT,
     category         INTEGER       NOT NULL,
     amount           NUMERIC(14,2) NOT NULL DEFAULT 0,
     balance          NUMERIC(14,2),
     transaction_date TIMESTAMPTZ,
     cashout_id       TEXT,
     number_of_orders INTEGER,
     rows_expected    INTEGER,
     rows_synced      INTEGER,
     rows_synced_at   TIMESTAMPTZ,
     raw              JSONB,
     fetched_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
     PRIMARY KEY (business_id, bosta_id)
   )`,
  `CREATE INDEX IF NOT EXISTS bosta_wallet_tx_date_idx ON bosta_wallet_tx (business_id, transaction_date)`,
  `CREATE TABLE IF NOT EXISTS bosta_cycle_rows (
     business_id    INTEGER       NOT NULL,
     row_id         TEXT          NOT NULL,
     cycle_id       TEXT          NOT NULL,
     fees_cycle_id  TEXT,
     cycle_date     TIMESTAMPTZ,
     tracking       TEXT          NOT NULL,
     type           INTEGER,
     status         INTEGER,
     cod            NUMERIC(14,2),
     cash_collected NUMERIC(14,2),
     online_amount  NUMERIC(14,2),
     flex_amount    NUMERIC(14,2),
     bosta_fees     NUMERIC(14,2),
     shipping_fees  NUMERIC(14,2),
     size           TEXT,
     dropoff_city   TEXT,
     delivered_at   TIMESTAMPTZ,
     cashout_date   TIMESTAMPTZ,
     raw            JSONB,
     PRIMARY KEY (business_id, row_id)
   )`,
  `CREATE INDEX IF NOT EXISTS bosta_cycle_rows_trk_idx  ON bosta_cycle_rows (business_id, tracking)`,
  `CREATE INDEX IF NOT EXISTS bosta_cycle_rows_date_idx ON bosta_cycle_rows (business_id, cycle_date)`,
  `CREATE TABLE IF NOT EXISTS bosta_delivery_checks (
     business_id  INTEGER     NOT NULL,
     tracking     TEXT        NOT NULL,
     state_code   INTEGER,
     state_value  TEXT,
     type_code    INTEGER,
     hub          TEXT,
     courier      TEXT,
     cod          NUMERIC(14,2),
     cod_changes  JSONB,
     checked_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     PRIMARY KEY (business_id, tracking)
   )`,
  `CREATE TABLE IF NOT EXISTS accounting_alerts (
     id           SERIAL        PRIMARY KEY,
     business_id  INTEGER       NOT NULL,
     alert_key    TEXT          NOT NULL,
     kind         TEXT          NOT NULL,
     severity     TEXT          NOT NULL,
     order_id     INTEGER,
     tracking     TEXT,
     expected     NUMERIC(14,2),
     actual       NUMERIC(14,2),
     details      JSONB,
     first_seen   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
     last_seen    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
     resolved_at  TIMESTAMPTZ,
     reviewed_at  TIMESTAMPTZ,
     reviewed_by  TEXT,
     review_note  TEXT,
     UNIQUE (business_id, alert_key)
   )`,
  `CREATE TABLE IF NOT EXISTS bosta_cashout_checks (
     business_id  INTEGER     NOT NULL,
     cashout_code TEXT        NOT NULL,
     checked_by   TEXT,
     checked_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     PRIMARY KEY (business_id, cashout_code)
   )`,
  `CREATE TABLE IF NOT EXISTS bosta_accounting_sync (
     business_id   INTEGER     PRIMARY KEY,
     running_since TIMESTAMPTZ,
     last_run_at   TIMESTAMPTZ,
     last_ok_at    TIMESTAMPTZ,
     last_error    TEXT,
     last_calls    INTEGER
   )`,
];
const schemaReady = (async () => {
  try {
    for (const q of SCHEMA) await pool.query(q);
    console.log('✅  Bosta accounting: tables ready');
  } catch (e) {
    console.warn('⚠️   Bosta accounting schema:', e.message);
  }
})();

class TokenError extends Error {}

function authFrom(tok) {
  const t = String(tok || '').trim();
  return /^bearer /i.test(t) ? t : `Bearer ${t}`;
}

/** One GET, no retry, no login. 401/403 → TokenError (stop the run). */
function makeHttp() {
  return async (url, headers) => {
    const r = await axios.get(url, { headers: { Accept: 'application/json', ...headers }, timeout: 30_000, validateStatus: () => true });
    if (r.status === 401 || r.status === 403) throw new TokenError(`HTTP ${r.status}`);
    if (r.status !== 200) throw new Error(`Bosta HTTP ${r.status} on ${url.replace(/\?.*$/, '')}`);
    return r.data;
  };
}

const listOf = (data) => {
  const d = data?.data ?? data;
  if (Array.isArray(d)) return d;
  if (Array.isArray(d?.list)) return d.list;
  if (Array.isArray(d?.transactions)) return d.transactions;
  return [];
};
const totalOf = (data) => Number(data?.data?.total ?? data?.data?.count ?? data?.total ?? NaN);

/* ── 1) wallet ledger: newest pages until we reach lines we already have ── */
async function syncWallet(businessId, auth, http, counter) {
  const { rows: [{ max }] } = await pool.query(`SELECT MAX(bosta_id) AS max FROM bosta_wallet_tx WHERE business_id = $1`, [businessId]);
  const known = max ? Number(max) : null;
  let stored = 0;
  for (let page = 1; page <= 40; page++) {
    const data = await http(`${APP}/wallet/transactions?page=${page}&limit=50`, { Authorization: auth });
    counter.calls++;
    const list = listOf(data);
    for (const t of list) {
      await pool.query(
        `INSERT INTO bosta_wallet_tx (business_id, bosta_id, transaction_id, category, amount, balance, transaction_date, cashout_id, number_of_orders, raw)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (business_id, bosta_id) DO UPDATE SET
           transaction_id = EXCLUDED.transaction_id, category = EXCLUDED.category, amount = EXCLUDED.amount, balance = EXCLUDED.balance,
           transaction_date = EXCLUDED.transaction_date, cashout_id = EXCLUDED.cashout_id, number_of_orders = EXCLUDED.number_of_orders,
           raw = EXCLUDED.raw, fetched_at = NOW()`,
        [businessId, t.id, t.transaction_id == null ? null : String(t.transaction_id), Number(t.category), A.num(t.amount), t.balance == null ? null : A.num(t.balance),
          t.transaction_date || null, t.cashout_id == null ? null : String(t.cashout_id), t.number_of_orders ?? null, t]);
      stored++;
    }
    const oldest = list.reduce((m, t) => (A.cairoDay(t.transaction_date) < m ? A.cairoDay(t.transaction_date) : m), '9999');
    const reachedKnown = known !== null && list.some((t) => Number(t.id) <= known);
    const total = totalOf(data);
    if (!list.length || reachedKnown || oldest < BACKFILL_FROM || (Number.isFinite(total) && page * 50 >= total)) break;
    await sleep(GAP_MS);
  }
  return stored;
}

/* ── 2) per-order rows of every daily-COD line we don't fully have yet ─── */
async function syncCycles(businessId, auth, http, counter) {
  const { rows: cycles } = await pool.query(
    `SELECT bosta_id, transaction_id, transaction_date FROM bosta_wallet_tx
      WHERE business_id = $1 AND category = 0 AND transaction_date >= $2
        AND (rows_synced IS NULL OR rows_expected IS NULL OR rows_synced < rows_expected)
      ORDER BY transaction_date LIMIT 60`, [businessId, `${BACKFILL_FROM}T00:00:00+02:00`]);
  let stored = 0;
  for (const cy of cycles) {
    let got = 0, total = null;
    for (let page = 1; page <= 20; page++) {
      await sleep(GAP_MS);
      const data = await http(`${APP}/wallet/cycles?page=${page}&pageSize=100&transaction_id=${encodeURIComponent(cy.transaction_id)}&category=0`, { Authorization: auth });
      counter.calls++;
      const list = listOf(data);
      total = totalOf(data);
      for (const x of list) {
        await pool.query(
          `INSERT INTO bosta_cycle_rows (business_id, row_id, cycle_id, fees_cycle_id, cycle_date, tracking, type, status, cod, cash_collected, online_amount, flex_amount,
             bosta_fees, shipping_fees, size, dropoff_city, delivered_at, cashout_date, raw)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
           ON CONFLICT (business_id, row_id) DO UPDATE SET
             cycle_id = EXCLUDED.cycle_id, fees_cycle_id = EXCLUDED.fees_cycle_id, cycle_date = EXCLUDED.cycle_date, tracking = EXCLUDED.tracking,
             type = EXCLUDED.type, status = EXCLUDED.status, cod = EXCLUDED.cod, cash_collected = EXCLUDED.cash_collected,
             online_amount = EXCLUDED.online_amount, flex_amount = EXCLUDED.flex_amount, bosta_fees = EXCLUDED.bosta_fees,
             shipping_fees = EXCLUDED.shipping_fees, size = EXCLUDED.size, dropoff_city = EXCLUDED.dropoff_city,
             delivered_at = EXCLUDED.delivered_at, cashout_date = EXCLUDED.cashout_date, raw = EXCLUDED.raw`,
          [businessId, String(x._id ?? `${cy.transaction_id}:${x.tracking_number}:${x.type}`), String(cy.transaction_id),
            x.bosta_fees_cycle_id == null ? null : String(x.bosta_fees_cycle_id), cy.transaction_date, String(x.tracking_number ?? '').trim(),
            x.type ?? null, x.status ?? null, A.num(x.cod), A.num(x.cash_collected), A.num(x.online_payment_amount), A.num(x.flex_ship_amount),
            A.num(x.bosta_fees), A.num(x.shipping_fees), x.size ?? null, x.dropoff_city ?? null, x.delivered_at || null, x.cashout_date || null, x]);
        stored++;
      }
      got += list.length;
      if (!list.length || (Number.isFinite(total) && got >= total)) break;
    }
    await pool.query(
      `UPDATE bosta_wallet_tx SET rows_synced = $3, rows_expected = $4, rows_synced_at = NOW() WHERE business_id = $1 AND bosta_id = $2`,
      [businessId, cy.bosta_id, got, Number.isFinite(total) ? total : got]);
  }
  return stored;
}

/* ── 3) a delivery's live state (summarized by A.summarizeDelivery — no customer data kept) ── */
async function lookupDeliveries(businessId, apiKey, trackings, http, counter, { force = false } = {}) {
  /* hard daily ceiling, whatever the runs / button presses: ≤ MAX_LOOKUPS_DAY per rolling 24 h
     (force = one owner button press; liveCheck applies its own ceiling) */
  const { rows: [{ used }] } = await pool.query(
    `SELECT COUNT(*)::int AS used FROM bosta_delivery_checks WHERE business_id = $1 AND checked_at > NOW() - INTERVAL '24 hours'`, [businessId]);
  const room = force ? trackings.length : Math.max(0, Math.min(MAX_LOOKUPS, MAX_LOOKUPS_DAY - used));
  let n = 0;
  for (const trk of trackings.slice(0, room)) {
    if (!force) await sleep(GAP_MS);
    let data;
    try { data = await http(`${API}/deliveries/business/${encodeURIComponent(trk)}`, { Authorization: apiKey }); }
    catch (e) { if (e instanceof TokenError || force) throw e; console.warn(`[bosta-accounting] lookup ${trk}: ${e.message}`); continue; }
    counter.calls++;
    const s = A.summarizeDelivery(data?.data ?? data);
    await pool.query(
      `INSERT INTO bosta_delivery_checks (business_id, tracking, state_code, state_value, type_code, hub, courier, cod, cod_changes, checked_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
       ON CONFLICT (business_id, tracking) DO UPDATE SET state_code = EXCLUDED.state_code, state_value = EXCLUDED.state_value,
         type_code = EXCLUDED.type_code, hub = EXCLUDED.hub, courier = EXCLUDED.courier, cod = EXCLUDED.cod,
         cod_changes = EXCLUDED.cod_changes, checked_at = NOW()`,
      [businessId, trk, s.state_code, s.state_value, s.type_code, s.hub, s.courier, s.cod == null ? null : A.num(s.cod), JSON.stringify(s.cod_changes)]);
    n++;
  }
  return n;
}

/* One delivery's state for the owner's «صلّح» button: a live GET while the daily room
   allows (+10 above the cron's ceiling for button presses), else a check from the last 12 h. */
async function liveCheck(businessId, trk, { http = makeHttp() } = {}) {
  await schemaReady;
  const { rows: [{ used }] } = await pool.query(
    `SELECT COUNT(*)::int AS used FROM bosta_delivery_checks WHERE business_id = $1 AND checked_at > NOW() - INTERVAL '24 hours'`, [businessId]);
  const stored = async () => (await loadChecks(businessId)).get(trk) ?? null;
  if (used < MAX_LOOKUPS_DAY + 10) {
    const { rows: [s] } = await pool.query(
      `SELECT api_key FROM shipping_settings WHERE provider_name = 'bosta' AND is_active = true AND business_id = $1 LIMIT 1`, [businessId]);
    if (s?.api_key) {
      try {
        await lookupDeliveries(businessId, s.api_key, [trk], http, { calls: 0 }, { force: true });
        return stored();
      } catch (e) {
        console.warn(`[bosta-accounting] live check ${trk}: ${e.message}`);
      }
    }
  }
  const c = await stored();
  return c && Date.now() - new Date(c.checked_at).getTime() < 12 * 3.6e6 ? c : null;
}

/* ── loaders shared by the sync and the page ──────────────────────────────── */
async function loadOrders(businessId) {
  const { rows } = await pool.query(
    `SELECT id, btrim("BostaTrackingCode") AS trk, resend_previous_tracking AS prev, btrim("Status") AS status,
            "ProductPrice" AS price, "hasDeposit" AS has_deposit, "depositAmount" AS deposit, delivered_at,
            btrim("ProductName") AS product, quantity
       FROM orders
      WHERE business_id = $1 AND ("BostaTrackingCode" IS NOT NULL OR resend_previous_tracking IS NOT NULL)
        AND (delivered_at >= $2 OR "createdAt" >= $2::timestamptz - INTERVAL '60 days')`,
    [businessId, `${BACKFILL_FROM}T00:00:00+02:00`]);
  return rows;
}
async function loadRows(businessId, fromDay) {
  const { rows } = await pool.query(
    `SELECT row_id, cycle_id, fees_cycle_id, cycle_date, tracking, type, status, cod, cash_collected, online_amount, flex_amount, bosta_fees, raw
       FROM bosta_cycle_rows WHERE business_id = $1 AND cycle_date >= $2`, [businessId, `${fromDay}T00:00:00+02:00`]);
  return rows;
}
async function loadWallet(businessId) {
  const { rows } = await pool.query(
    `SELECT bosta_id, transaction_id, category, amount, balance, transaction_date, cashout_id, number_of_orders, rows_synced, rows_expected
       FROM bosta_wallet_tx WHERE business_id = $1 ORDER BY bosta_id`, [businessId]);
  return rows;
}
async function loadChecks(businessId) {
  const { rows } = await pool.query(`SELECT * FROM bosta_delivery_checks WHERE business_id = $1`, [businessId]);
  return new Map(rows.map((c) => [c.tracking, c]));
}
async function loadPickups(businessId) {
  const { rows } = await pool.query(`SELECT tracking_number FROM return_pickups WHERE business_id = $1`, [businessId]).catch(() => ({ rows: [] }));
  return new Set(rows.map((r) => String(r.tracking_number).trim()));
}

/* ── 4) alerts: upsert what's true now, resolve what cleared ─────────────── */
async function saveAlerts(businessId, alerts) {
  const keys = [];
  for (const a of alerts) {
    keys.push(a.key);
    await pool.query(
      `INSERT INTO accounting_alerts (business_id, alert_key, kind, severity, order_id, tracking, expected, actual, details)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (business_id, alert_key) DO UPDATE SET kind = EXCLUDED.kind, severity = EXCLUDED.severity, order_id = EXCLUDED.order_id,
         tracking = EXCLUDED.tracking, expected = EXCLUDED.expected, actual = EXCLUDED.actual, details = EXCLUDED.details,
         last_seen = NOW(), resolved_at = NULL`,
      [businessId, a.key, a.kind, a.severity, a.order_id, a.tracking, a.expected, a.actual, JSON.stringify(a.details ?? {})]);
  }
  /* an order that moved from «not credited» to «fake delivery» keeps one live alert */
  await pool.query(
    `UPDATE accounting_alerts SET resolved_at = NOW()
      WHERE business_id = $1 AND resolved_at IS NULL AND NOT (alert_key = ANY($2::text[]))`, [businessId, keys]);
}

async function reconcile(businessId, { http, apiKey, counter, today, now }) {
  const [orders, rows, wallet, checks, pickups] = await Promise.all([
    loadOrders(businessId), loadRows(businessId, A.addDays(A.START, -10)), loadWallet(businessId), loadChecks(businessId), loadPickups(businessId)]);
  let f = A.computeFindings({ orders, rows, wallet, pickups, checks, today, now });
  if (f.needLookup.length && apiKey) {
    const n = await lookupDeliveries(businessId, apiKey, f.needLookup, http, counter);
    if (n) f = A.computeFindings({ orders, rows, wallet, pickups, checks: await loadChecks(businessId), today, now });
  }
  await saveAlerts(businessId, f.alerts);
  return f.alerts.length;
}

/* ── one full run for a business (single-flight via bosta_accounting_sync) ── */
async function syncBusiness(businessId, { http = makeHttp(), now = new Date() } = {}) {
  await schemaReady;
  const { rows: lock } = await pool.query(
    `INSERT INTO bosta_accounting_sync (business_id, running_since) VALUES ($1, NOW())
     ON CONFLICT (business_id) DO UPDATE SET running_since = NOW()
       WHERE bosta_accounting_sync.running_since IS NULL OR bosta_accounting_sync.running_since < NOW() - INTERVAL '30 minutes'
     RETURNING business_id`, [businessId]);
  if (!lock.length) return { skipped: 'running' };

  const counter = { calls: 0 };
  try {
    const { rows: [s] } = await pool.query(
      `SELECT bearer_token, api_key FROM shipping_settings WHERE provider_name = 'bosta' AND is_active = true AND business_id = $1 LIMIT 1`, [businessId]);
    if (!s?.bearer_token) throw new TokenError('no token');
    const auth = authFrom(s.bearer_token);
    const today = A.cairoDay(now);
    const wallet = await syncWallet(businessId, auth, http, counter);
    const rows = await syncCycles(businessId, auth, http, counter);
    const alerts = await reconcile(businessId, { http, apiKey: s.api_key, counter, today, now });
    await pool.query(
      `UPDATE bosta_accounting_sync SET running_since = NULL, last_run_at = NOW(), last_ok_at = NOW(), last_error = NULL, last_calls = $2 WHERE business_id = $1`,
      [businessId, counter.calls]);
    console.log(`[bosta-accounting] business ${businessId}: ${wallet} ledger lines, ${rows} order rows, ${alerts} open alerts, ${counter.calls} Bosta calls`);
    return { ok: true, wallet, rows, alerts, calls: counter.calls };
  } catch (e) {
    const msg = e instanceof TokenError
      ? 'توكن بوسطة انتهى أو مش متسجل. فحص الشحنات اللي كل ساعة بيجدده لوحده — لو الرسالة دي فضلت أكتر من ساعتين، ادخل صفحة ربط بوسطة.'
      : `تعذّر السحب من بوسطة: ${e.message}`;
    await pool.query(
      `UPDATE bosta_accounting_sync SET running_since = NULL, last_run_at = NOW(), last_error = $2, last_calls = $3 WHERE business_id = $1`,
      [businessId, msg, counter.calls]).catch(() => {});
    console.error(`[bosta-accounting] business ${businessId} failed: ${e.message}`);
    return { ok: false, error: msg };
  }
}

/** Tenants with an active Bosta connection. */
async function activeBusinesses() {
  const { rows } = await pool.query(
    `SELECT DISTINCT business_id FROM shipping_settings WHERE provider_name = 'bosta' AND is_active = true AND business_id IS NOT NULL AND bearer_token IS NOT NULL`);
  return rows.map((r) => r.business_id);
}

module.exports = { schemaReady, syncBusiness, activeBusinesses, loadOrders, loadRows, loadWallet, loadChecks, liveCheck, makeHttp, TokenError };
