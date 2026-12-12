'use strict';

/* «محاسبة بوسطة» — one month's numbers (the page AND the frozen monthly report use
   exactly this), plus the end-of-month report itself. Reads our tables only. */

const pool = require('../config/db');
const A    = require('./bostaAccounting');
const sync = require('./bostaAccountingSync');
const fix  = require('./bostaAccountingFix');

function monthRange(month, now = new Date()) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(month || ''));
  const today = A.cairoDay(now);
  const [y, mo] = m ? [Number(m[1]), Number(m[2])] : [Number(today.slice(0, 4)), Number(today.slice(5, 7))];
  const from = `${y}-${String(mo).padStart(2, '0')}-01`;
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const to = `${y}-${String(mo).padStart(2, '0')}-${String(last).padStart(2, '0')}`;
  return { month: from.slice(0, 7), from, to: to < today ? to : today, monthEnd: to, today };
}

async function monthPayload(bid, monthQuery, now = new Date()) {
  await sync.schemaReady;
  const { month, from, to, monthEnd, today } = monthRange(monthQuery, now);
  const [statusQ, wallet, ordersQ, alertsQ, checksQ, monthsQ, tokQ, reportsQ, fixes] = await Promise.all([
    pool.query(`SELECT * FROM bosta_accounting_sync WHERE business_id = $1`, [bid]),
    sync.loadWallet(bid),
    pool.query(
      `SELECT id, btrim("BostaTrackingCode") AS trk, resend_previous_tracking AS prev, btrim("Status") AS status,
              "ProductPrice" AS price, "hasDeposit" AS has_deposit, "depositAmount" AS deposit, delivered_at
         FROM orders
        WHERE business_id = $1 AND btrim("Status") = $2
          AND delivered_at >= $3::timestamptz AND delivered_at < $4::timestamptz + INTERVAL '1 day'`,
      [bid, A.DELIVERED, `${from}T00:00:00+02:00`, `${monthEnd}T00:00:00+02:00`]),
    pool.query(
      `SELECT a.id, a.kind, a.severity, a.order_id, a.tracking, a.expected, a.actual, a.details, a.first_seen, a.last_seen,
              a.resolved_at, a.reviewed_at, a.reviewed_by, a.review_note, btrim(o."ProductName") AS product, btrim(o."Status") AS order_status
         FROM accounting_alerts a LEFT JOIN orders o ON o.id = a.order_id
        WHERE a.business_id = $1 AND (a.resolved_at IS NULL OR a.resolved_at > NOW() - INTERVAL '14 days')
        ORDER BY (a.resolved_at IS NULL) DESC, (a.reviewed_at IS NULL) DESC,
                 CASE a.severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, a.first_seen DESC
        LIMIT 300`, [bid]),
    pool.query(`SELECT cashout_code, checked_by, checked_at FROM bosta_cashout_checks WHERE business_id = $1`, [bid]),
    pool.query(`SELECT DISTINCT to_char(transaction_date AT TIME ZONE 'Africa/Cairo', 'YYYY-MM') AS m
                  FROM bosta_wallet_tx WHERE business_id = $1 AND transaction_date >= '2026-11-01' ORDER BY 1 DESC`, [bid]),
    pool.query(`SELECT bearer_token FROM shipping_settings WHERE provider_name = 'bosta' AND is_active = true AND business_id = $1 LIMIT 1`, [bid]),
    fix.schemaReady.then(() => pool.query(`SELECT month, generated_at FROM bosta_accounting_reports WHERE business_id = $1 ORDER BY month DESC`, [bid])),
    fix.fixesFor(bid, { limit: 50 }),
  ]);
  const orders = ordersQ.rows;
  /* this month's Bosta rows + the next ~2 weeks (orders delivered at month end are credited after it) */
  const { rows } = await pool.query(
    `SELECT row_id, cycle_id, fees_cycle_id, cycle_date, tracking, type, status, cod, cash_collected, online_amount, flex_amount, bosta_fees
       FROM bosta_cycle_rows
      WHERE business_id = $1 AND cycle_date >= $2::timestamptz - INTERVAL '10 days' AND cycle_date < $3::timestamptz + INTERVAL '16 days'`,
    [bid, `${from}T00:00:00+02:00`, `${monthEnd}T00:00:00+02:00`]);
  /* Bosta's price per governorate, learned from the last 90 days of shipments */
  const { rows: priceRows } = await pool.query(
    `SELECT type, status, size, dropoff_city, shipping_fees, raw->>'pickup_city' AS pickup_city, cycle_date, delivered_at
       FROM bosta_cycle_rows WHERE business_id = $1 AND cycle_date >= NOW() - INTERVAL '90 days'`, [bid]);
  /* what this month's shipments cost above their zone price (from the fee alerts) */
  const { rows: [extra] } = await pool.query(
    `SELECT COUNT(*)::int AS count, COALESCE(SUM((details->>'extra')::numeric), 0) AS amount
       FROM accounting_alerts
      WHERE business_id = $1 AND kind IN ('fee_size', 'fee_zone') AND details->>'day' BETWEEN $2 AND $3`, [bid, from, monthEnd]);

  const summary = A.monthSummary({ wallet, rows, orders, from, to: monthEnd, today });
  const checked = new Map(checksQ.rows.map((c) => [c.cashout_code, c]));
  const due = new Map(A.cashoutsWithExpected(wallet).map((c) => [c.code, c]));
  const cashouts = A.cashoutList(wallet, checked).filter((c) => c.day >= from && c.day <= monthEnd)
    .map((c) => ({ ...c, expected: due.get(c.code)?.expected ?? null, diff: due.get(c.code)?.diff ?? null, caught_up_on: due.get(c.code)?.caught_up_on ?? null }));
  const last = wallet[wallet.length - 1] ?? null;

  return {
    month, from, to, today,
    months: monthsQ.rows.map((r) => r.m),
    sync: statusQ.rows[0] ?? null,
    /* only the expiry — the token itself never leaves the server */
    token: A.tokenInfo(tokQ.rows[0]?.bearer_token, now),
    reports: reportsQ.rows.map((r) => ({ month: r.month, generated_at: r.generated_at })),
    wallet_now: last ? { balance: A.num(last.balance), as_of: last.transaction_date } : null,
    next_payout: A.nextPayout(wallet, today),
    summary: { bosta: summary.bosta, wallet: summary.wallet, ours: summary.ours,
               fee_extra: { count: extra.count, amount: A.r2(A.num(extra.amount)) } },
    prices: A.priceTable(priceRows),
    /* the first real charges on Bosta's 13 Dec 2026 list: at list / below (a plan discount) / above */
    price_check: A.listCheck(priceRows),
    days: summary.days,
    cashouts,
    alerts: alertsQ.rows,
    fixes,
  };
}

/* ── the end-of-month report ─────────────────────────────────────────────────
   Frozen once the month's last day had LATE_DAYS for its money to land (the 3rd
   of the next month); built from monthPayload, so it says what the page said. */
async function buildReport(bid, month, now = new Date()) {
  const payload = await monthPayload(bid, month, now);
  const [y, m] = month.split('-').map(Number);
  const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const [{ rows: alerts }, fixes] = await Promise.all([
    pool.query(
      `SELECT id, kind, severity, order_id, expected, actual, details, resolved_at, reviewed_at
         FROM accounting_alerts
        WHERE business_id = $1 AND COALESCE(details->>'delivered_day', details->>'day') BETWEEN $2 AND $3`, [bid, `${month}-01`, end]),
    fix.fixesFor(bid, { from: `${month}-01`, limit: 500 }),
  ]);
  const mine = fixes.filter((f) => !f.undone_at);
  return A.monthReport({ month, payload, alerts, fixes: mine, now });
}

async function saveReport(bid, month, now = new Date()) {
  await fix.schemaReady;
  const data = await buildReport(bid, month, now);
  await pool.query(
    `INSERT INTO bosta_accounting_reports (business_id, month, data, generated_at) VALUES ($1, $2, $3, NOW())
     ON CONFLICT (business_id, month) DO UPDATE SET data = EXCLUDED.data, generated_at = NOW()`,
    [bid, month, JSON.stringify(data)]);
  return data;
}

/** After each sync: last month's report, once, when it is due. */
async function ensureMonthlyReport(bid, now = new Date()) {
  await fix.schemaReady;
  const today = A.cairoDay(now);
  const month = A.prevMonth(today);
  if (month < A.START.slice(0, 7) || !A.reportDue(month, today)) return null;
  const { rows } = await pool.query(`SELECT 1 FROM bosta_accounting_reports WHERE business_id = $1 AND month = $2`, [bid, month]);
  if (rows.length) return null;
  const data = await saveReport(bid, month, now);
  console.log(`[bosta-accounting] business ${bid}: report for ${month} saved (${data.verdict}, ${data.problems} open problems)`);
  return data;
}

async function getReport(bid, month) {
  await fix.schemaReady;
  const { rows: [r] } = await pool.query(
    `SELECT data, generated_at FROM bosta_accounting_reports WHERE business_id = $1 AND month = $2`, [bid, month]);
  return r ?? null;
}

module.exports = { monthRange, monthPayload, buildReport, saveReport, ensureMonthlyReport, getReport };
