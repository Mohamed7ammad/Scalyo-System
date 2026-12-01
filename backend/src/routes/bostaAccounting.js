/* «محاسبة بوسطة» — GET /api/bosta-accounting?month=YYYY-MM (owner only).
   Everything is read from the tables the daily sync fills — opening the page calls
   Bosta zero times. «تحديث» (POST /refresh) runs the sync now, at most every 10 minutes. */
'use strict';

const express          = require('express');
const pool             = require('../config/db');
const authenticate     = require('../middleware/auth');
const { requireAdmin } = require('../middleware/roleGuard');
const A                = require('../services/bostaAccounting');
const sync             = require('../services/bostaAccountingSync');

const router = express.Router();
const REFRESH_EVERY_MIN = 10;

function monthRange(month) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(month || ''));
  const today = A.cairoDay(new Date());
  const [y, mo] = m ? [Number(m[1]), Number(m[2])] : [Number(today.slice(0, 4)), Number(today.slice(5, 7))];
  const from = `${y}-${String(mo).padStart(2, '0')}-01`;
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const to = `${y}-${String(mo).padStart(2, '0')}-${String(last).padStart(2, '0')}`;
  return { month: from.slice(0, 7), from, to: to < today ? to : today, monthEnd: to, today };
}

router.get('/', authenticate, requireAdmin, async (req, res) => {
  const bid = req.user.business_id;
  try {
    await sync.schemaReady;
    const { month, from, to, monthEnd, today } = monthRange(req.query.month);
    const [statusQ, wallet, ordersQ, alertsQ, checksQ, monthsQ] = await Promise.all([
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
      `SELECT type, status, size, dropoff_city, shipping_fees, raw->>'pickup_city' AS pickup_city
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

    res.set('Cache-Control', 'no-store');
    res.json({
      month, from, to, today,
      months: monthsQ.rows.map((r) => r.m),
      sync: statusQ.rows[0] ?? null,
      wallet_now: last ? { balance: A.num(last.balance), as_of: last.transaction_date } : null,
      next_payout: A.nextPayout(wallet, today),
      summary: { bosta: summary.bosta, wallet: summary.wallet, ours: summary.ours,
                 fee_extra: { count: extra.count, amount: A.r2(A.num(extra.amount)) } },
      prices: A.priceTable(priceRows),
      days: summary.days,
      cashouts,
      alerts: alertsQ.rows,
    });
  } catch (err) {
    console.error('[bosta-accounting] page failed:', err.message);
    res.status(500).json({ error: 'تعذّر تحميل المحاسبة' });
  }
});

router.post('/refresh', authenticate, requireAdmin, async (req, res) => {
  const bid = req.user.business_id;
  try {
    await sync.schemaReady;
    const { rows: [s] } = await pool.query(`SELECT running_since, last_run_at FROM bosta_accounting_sync WHERE business_id = $1`, [bid]);
    if (s?.running_since && Date.now() - new Date(s.running_since).getTime() < 30 * 60e3) {
      return res.status(202).json({ started: false, message: 'السحب شغال دلوقتي — استنى دقيقة وحدّث الصفحة' });
    }
    if (s?.last_run_at && Date.now() - new Date(s.last_run_at).getTime() < REFRESH_EVERY_MIN * 60e3) {
      return res.status(429).json({ error: `اتسحب من بوسطة من أقل من ${REFRESH_EVERY_MIN} دقايق — جرّب كمان شوية` });
    }
    sync.syncBusiness(bid).catch((e) => console.error('[bosta-accounting] manual run:', e.message));
    res.status(202).json({ started: true, message: 'بدأنا نسحب من بوسطة — أول مرة بتاخد دقيقتين، وبعد كده ثواني' });
  } catch (err) {
    console.error('[bosta-accounting] refresh failed:', err.message);
    res.status(500).json({ error: 'تعذّر بدء السحب' });
  }
});

/* «اتراجعت» on an alert (or undo). The alert stays visible, marked, with who and when. */
router.post('/alerts/:id/review', authenticate, requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'رقم غير صحيح' });
  const undo = req.body?.undo === true;
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : null;
  try {
    const { rows } = await pool.query(
      undo
        ? `UPDATE accounting_alerts SET reviewed_at = NULL, reviewed_by = NULL, review_note = NULL WHERE id = $1 AND business_id = $2 RETURNING id`
        : `UPDATE accounting_alerts SET reviewed_at = NOW(), reviewed_by = $3, review_note = $4 WHERE id = $1 AND business_id = $2 RETURNING id`,
      undo ? [id, req.user.business_id] : [id, req.user.business_id, req.user.name || req.user.email || null, note || null]);
    if (!rows.length) return res.status(404).json({ error: 'التنبيه مش موجود' });
    res.json({ ok: true });
  } catch (err) {
    console.error('[bosta-accounting] review failed:', err.message);
    res.status(500).json({ error: 'تعذّر الحفظ' });
  }
});

/* ✓ «طابقته في البنك» on a cashout (or undo). */
router.post('/cashouts/:code/check', authenticate, requireAdmin, async (req, res) => {
  const code = String(req.params.code || '').slice(0, 60);
  if (!code) return res.status(400).json({ error: 'كود غير صحيح' });
  try {
    if (req.body?.checked === false) {
      await pool.query(`DELETE FROM bosta_cashout_checks WHERE business_id = $1 AND cashout_code = $2`, [req.user.business_id, code]);
    } else {
      await pool.query(
        `INSERT INTO bosta_cashout_checks (business_id, cashout_code, checked_by) VALUES ($1, $2, $3)
         ON CONFLICT (business_id, cashout_code) DO UPDATE SET checked_by = EXCLUDED.checked_by, checked_at = NOW()`,
        [req.user.business_id, code, req.user.name || req.user.email || null]);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[bosta-accounting] cashout check failed:', err.message);
    res.status(500).json({ error: 'تعذّر الحفظ' });
  }
});

module.exports = router;
module.exports._monthRange = monthRange;
