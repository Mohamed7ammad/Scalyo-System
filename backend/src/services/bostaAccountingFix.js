'use strict';

/* «محاسبة بوسطة» stage 3 — the owner's buttons and the monthly report.

   1. Fix a fake delivery (POST /alerts/:id/fix): our order says «تم التوصيل» but
      Bosta says it never was. ONE live GET (api key, never a login) proves Bosta's
      state right now, then — only while the order is still «تم التوصيل» — it moves
      to what Bosta says (in transit back → «جاري الإعادة», back with us → «تم الإرجاع»
      + restock once, out again → «تم الشحن»). Leaving «تم التوصيل» takes back the
      DELIVERY commission (owner, 2026-12-02: «الأوردر اللي متسلمش عمولة التسليم
      متتحسبش للبنت»); the confirmation commission stays — she did confirm it.
      If Bosta delivers it later for real, its webhook marks it delivered again and
      the delivery-bonus trigger pays the bonus again by itself.
   2. Match our price to a COD cut the owner made on Bosta (POST /alerts/:id/sync-price),
      with an undo. Commission never depends on the price.
   3. The end-of-month report: frozen once the month's last money had time to land.

   Every change is written to accounting_fixes (before → after, what was taken back,
   who, when). Nothing is deleted except the delivery-commission row itself, and
   that row is copied into the fix record first. */

const pool = require('../config/db');
const A    = require('./bostaAccounting');
const sync = require('./bostaAccountingSync');
const { syncEarnedCommission } = require('./orderStatus');

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS accounting_fixes (
     id          SERIAL      PRIMARY KEY,
     business_id INTEGER     NOT NULL,
     alert_id    INTEGER,
     kind        TEXT        NOT NULL,
     order_id    INTEGER,
     before      JSONB,
     after       JSONB,
     removed     JSONB,
     bosta       JSONB,
     fixed_by    TEXT,
     fixed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     undone_at   TIMESTAMPTZ,
     undone_by   TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS accounting_fixes_biz_idx ON accounting_fixes (business_id, fixed_at DESC)`,
  `CREATE TABLE IF NOT EXISTS bosta_accounting_reports (
     business_id  INTEGER     NOT NULL,
     month        TEXT        NOT NULL,
     data         JSONB       NOT NULL,
     generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     PRIMARY KEY (business_id, month)
   )`,
];
const schemaReady = (async () => {
  try {
    await sync.schemaReady;
    for (const q of SCHEMA) await pool.query(q);
    console.log('✅  Bosta accounting: fixes + reports tables ready');
  } catch (e) {
    console.warn('⚠️   Bosta accounting fixes schema:', e.message);
  }
})();

class FixError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const WHY_AR = {
  delivered: 'بوسطة بتقول إنه اتسلم فعلًا — مفيش حاجة تتصلح، استنى الفلوس.',
  lost: 'بوسطة معلّمة الشحنة مفقودة أو تالفة — كلّم بوسطة يعوّضوك، السيستم مش هيغيّر حاجة.',
  unknown: 'مقدرناش نعرف حالة الشحنة من بوسطة دلوقتي — جرّب كمان شوية.',
};

async function loadAlert(businessId, alertId) {
  const { rows: [a] } = await pool.query(
    `SELECT * FROM accounting_alerts WHERE id = $1 AND business_id = $2`, [alertId, businessId]);
  if (!a) throw new FixError(404, 'التنبيه مش موجود');
  return a;
}

/* ── 1) fake delivery ──────────────────────────────────────────────────────── */
async function fixFakeDelivery({ businessId, alertId, actor }) {
  await schemaReady;
  const alert = await loadAlert(businessId, alertId);
  if (!['fake_delivery', 'returned_but_delivered'].includes(alert.kind) || !alert.order_id) {
    throw new FixError(400, 'الزرار ده للتسليم الوهمي بس');
  }
  const { rows: [o] } = await pool.query(
    `SELECT id, btrim("Status") AS status, btrim("BostaTrackingCode") AS trk, delivered_at, expected_cod,
            "ProductName", sku, quantity, business_id
       FROM orders WHERE id = $1 AND business_id = $2`, [alert.order_id, businessId]);
  if (!o) throw new FixError(404, 'الأوردر مش موجود');
  if (o.status !== A.DELIVERED) throw new FixError(409, `الأوردر حالته دلوقتي «${o.status}» — مش «تم التوصيل»، فمفيش حاجة تتصلح`);
  if (!o.trk) throw new FixError(400, 'الأوردر ملوش رقم شحنة على بوسطة');

  /* Bosta's state RIGHT NOW (one GET), or a check from the last 12 h if the daily room is used up */
  const chk = await sync.liveCheck(businessId, o.trk);
  const t = A.fixTarget(chk);
  if (!t.status) throw new FixError(409, WHY_AR[t.why] ?? WHY_AR.unknown);

  const client = await pool.connect();
  let removed = [];
  try {
    await client.query('BEGIN');
    const { rows: before } = await client.query(
      `SELECT id, source, amount, agent_email, pieces, bonus_per_piece, transaction_date, description
         FROM treasury_transactions WHERE order_id = $1 AND source = 'comm_delivered'`, [o.id]);
    /* compare-and-set: only while it is still «تم التوصيل». The delivery-bonus trigger
       takes the plan bonus back as the status leaves «تم التوصيل». */
    const upd = await client.query(
      `UPDATE orders SET "Status" = $3, delivered_at = NULL,
                         expected_cod = COALESCE($4::numeric, expected_cod), bosta_action_required = FALSE,
                         status_changed_at = NOW(), status_changed_by = $6, "updatedAt" = NOW()
        WHERE id = $1 AND business_id = $2 AND btrim("Status") = $5
        RETURNING id`,
      [o.id, businessId, t.status, t.expected_cod ?? null, A.DELIVERED, actor.email || 'bosta-accounting']);
    if (!upd.rowCount) throw new FixError(409, 'الأوردر اتغيّر في نفس اللحظة — حدّث الصفحة');
    /* an old flat delivery commission (before the plan) — taken back the same way */
    await client.query(`DELETE FROM treasury_transactions WHERE order_id = $1 AND source = 'comm_delivered'`, [o.id]);
    removed = before.map((r) => ({ ...r, amount: A.num(r.amount) }));
    const after = { status: t.status, expected_cod: t.expected_cod ?? (o.expected_cod == null ? null : A.num(o.expected_cod)) };
    const note = `اتصلح: الحالة بقت «${t.status}»`
      + (removed.length ? ` — اتشالت عمولة تسليم ${A.r2(removed.reduce((s, r) => s + r.amount, 0))} ج من ${removed.map((r) => String(r.agent_email || '').split('@')[0]).join(' و ')}` : '');
    const { rows: [fix] } = await client.query(
      `INSERT INTO accounting_fixes (business_id, alert_id, kind, order_id, before, after, removed, bosta, fixed_by)
       VALUES ($1,$2,'fake_delivery',$3,$4,$5,$6,$7,$8) RETURNING id, fixed_at`,
      [businessId, alert.id, o.id,
        JSON.stringify({ status: o.status, delivered_at: o.delivered_at, expected_cod: o.expected_cod == null ? null : A.num(o.expected_cod) }),
        JSON.stringify(after), JSON.stringify(removed),
        JSON.stringify({ state_code: chk.state_code, state_value: chk.state_value, type_code: chk.type_code, hub: chk.hub, checked_at: chk.checked_at }),
        actor.name || actor.email || null]);
    await client.query(
      `UPDATE accounting_alerts SET reviewed_at = NOW(), reviewed_by = $3, review_note = $4, resolved_at = NOW()
        WHERE id = $1 AND business_id = $2`, [alert.id, businessId, actor.name || actor.email || null, note]);
    await client.query('COMMIT');

    await syncEarnedCommission(o.id, businessId);
    let restocked = null;
    if (t.status === 'تم الإرجاع') {
      /* the same path as Bosta's own «returned» webhook: restock once, logged once */
      const { applyPhysicalReturn } = require('../routes/shippingWebhook');
      const r = await applyPhysicalReturn(o).catch((e) => { console.error('[bosta-accounting] restock after fix:', e.message); return null; });
      restocked = r ? r.restocked : false;
    }
    return { ok: true, fix_id: fix.id, status: t.status, removed, restocked, note };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/* ── 2) our price ← the COD the owner cut on Bosta ─────────────────────────── */
async function syncPrice({ businessId, alertId, actor }) {
  await schemaReady;
  const alert = await loadAlert(businessId, alertId);
  if (alert.kind !== 'cod_short' || !alert.order_id) throw new FixError(400, 'الزرار ده لخصومات بوسطة بس');
  if (!alert.details?.by_business) throw new FixError(400, 'الخصم ده مش من حسابك على بوسطة — لازم تسأل بوسطة الأول');
  const { rows: [o] } = await pool.query(
    `SELECT id, btrim("Status") AS status, "ProductPrice" AS price, "hasDeposit" AS has_deposit, "depositAmount" AS deposit
       FROM orders WHERE id = $1 AND business_id = $2`, [alert.order_id, businessId]);
  if (!o) throw new FixError(404, 'الأوردر مش موجود');
  /* only the price the alert was computed from — if someone changed it since, stop */
  if (Math.abs(A.askedAmount(o) - A.num(alert.expected)) > 0.01) throw new FixError(409, 'سعر الأوردر اتغيّر من ساعة التنبيه — حدّث الصفحة');
  const next = A.syncedPrice(o, alert.actual);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const upd = await client.query(
      `UPDATE orders SET "ProductPrice" = $3, "updatedAt" = NOW() WHERE id = $1 AND business_id = $2 AND "ProductPrice" = $4 RETURNING id`,
      [o.id, businessId, next, o.price]);
    if (!upd.rowCount) throw new FixError(409, 'سعر الأوردر اتغيّر في نفس اللحظة — حدّث الصفحة');
    const { rows: [fix] } = await client.query(
      `INSERT INTO accounting_fixes (business_id, alert_id, kind, order_id, before, after, fixed_by)
       VALUES ($1,$2,'price_sync',$3,$4,$5,$6) RETURNING id`,
      [businessId, alert.id, o.id, JSON.stringify({ price: A.num(o.price) }), JSON.stringify({ price: next }), actor.name || actor.email || null]);
    await client.query(
      `UPDATE accounting_alerts SET reviewed_at = NOW(), reviewed_by = $3, review_note = $4, resolved_at = NOW()
        WHERE id = $1 AND business_id = $2`,
      [alert.id, businessId, actor.name || actor.email || null, `سعر الأوردر اتعدّل من ${A.num(o.price)} لـ ${next} زي بوسطة`]);
    await client.query('COMMIT');
    return { ok: true, fix_id: fix.id, before: A.num(o.price), after: next };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/* «رجّع السعر» — only while the price is still the one we set */
async function undoPrice({ businessId, fixId, actor }) {
  await schemaReady;
  const { rows: [f] } = await pool.query(
    `SELECT * FROM accounting_fixes WHERE id = $1 AND business_id = $2 AND kind = 'price_sync'`, [fixId, businessId]);
  if (!f) throw new FixError(404, 'التعديل مش موجود');
  if (f.undone_at) throw new FixError(409, 'اترجع قبل كده');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const upd = await client.query(
      `UPDATE orders SET "ProductPrice" = $3, "updatedAt" = NOW() WHERE id = $1 AND business_id = $2 AND "ProductPrice" = $4 RETURNING id`,
      [f.order_id, businessId, f.before.price, f.after.price]);
    if (!upd.rowCount) throw new FixError(409, 'سعر الأوردر اتغيّر بعد التعديل — مش هنرجّعه أوتوماتيك');
    await client.query(`UPDATE accounting_fixes SET undone_at = NOW(), undone_by = $3 WHERE id = $1 AND business_id = $2`,
      [f.id, businessId, actor.name || actor.email || null]);
    /* the alert comes back on the next sync by itself; clear the review so it shows as new */
    await client.query(
      `UPDATE accounting_alerts SET reviewed_at = NULL, reviewed_by = NULL, review_note = NULL, resolved_at = NULL
        WHERE id = $1 AND business_id = $2`, [f.alert_id, businessId]);
    await client.query('COMMIT');
    return { ok: true, price: A.num(f.before.price) };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function fixesFor(businessId, { from = null, to = null, limit = 200 } = {}) {
  await schemaReady;
  const { rows } = await pool.query(
    `SELECT id, alert_id, kind, order_id, before, after, removed, bosta, fixed_by, fixed_at, undone_at, undone_by
       FROM accounting_fixes
      WHERE business_id = $1 AND ($2::date IS NULL OR fixed_at >= $2::date) AND ($3::date IS NULL OR fixed_at < $3::date + 1)
      ORDER BY fixed_at DESC LIMIT $4`, [businessId, from, to, limit]);
  return rows;
}

module.exports = { schemaReady, FixError, fixFakeDelivery, syncPrice, undoPrice, fixesFor };
