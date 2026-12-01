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
const R                = require('../services/bostaAccountingReport');
const F                = require('../services/bostaAccountingFix');

const router = express.Router();
const REFRESH_EVERY_MIN = 10;

router.get('/', authenticate, requireAdmin, async (req, res) => {
  const bid = req.user.business_id;
  try {
    const payload = await R.monthPayload(bid, req.query.month);
    res.set('Cache-Control', 'no-store');
    res.json(payload);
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

const actorOf = (req) => ({ email: req.user.email || null, name: req.user.name || null });
const fail = (res, err, what) => {
  if (err instanceof F.FixError) return res.status(err.status).json({ error: err.message });
  console.error(`[bosta-accounting] ${what} failed:`, err.message);
  return res.status(500).json({ error: 'تعذّر الحفظ' });
};

/* «صلّح عندنا» on a fake delivery: Bosta is asked once more, then the order follows Bosta. */
router.post('/alerts/:id/fix', authenticate, requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'رقم غير صحيح' });
  try { res.json(await F.fixFakeDelivery({ businessId: req.user.business_id, alertId: id, actor: actorOf(req) })); }
  catch (err) { fail(res, err, 'fix'); }
});

/* «خلّي السعر زي بوسطة» on a COD cut the owner made on Bosta. */
router.post('/alerts/:id/sync-price', authenticate, requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'رقم غير صحيح' });
  try { res.json(await F.syncPrice({ businessId: req.user.business_id, alertId: id, actor: actorOf(req) })); }
  catch (err) { fail(res, err, 'sync-price'); }
});

/* «رجّع السعر» */
router.post('/fixes/:id/undo', authenticate, requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'رقم غير صحيح' });
  try { res.json(await F.undoPrice({ businessId: req.user.business_id, fixId: id, actor: actorOf(req) })); }
  catch (err) { fail(res, err, 'undo'); }
});

/* The frozen end-of-month report; POST rebuilds it (e.g. after fixing what it listed). */
router.get('/reports/:month', authenticate, requireAdmin, async (req, res) => {
  const month = String(req.params.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'شهر غير صحيح' });
  try {
    const r = await R.getReport(req.user.business_id, month);
    if (!r) return res.status(404).json({ error: 'تقرير الشهر ده لسه ما اتعملش' });
    res.set('Cache-Control', 'no-store');
    res.json({ ...r.data, generated_at: r.generated_at });
  } catch (err) { fail(res, err, 'report'); }
});
router.post('/reports/:month', authenticate, requireAdmin, async (req, res) => {
  const month = String(req.params.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'شهر غير صحيح' });
  const today = A.cairoDay(new Date());
  if (month < A.START.slice(0, 7) || !A.reportDue(month, today)) {
    return res.status(400).json({ error: `تقرير الشهر ده بيتعمل بعد ما الشهر يخلص بـ ${A.LATE_DAYS + 1} أيام (لحد ما آخر فلوسه توصل)` });
  }
  try { res.json(await R.saveReport(req.user.business_id, month)); }
  catch (err) { fail(res, err, 'report rebuild'); }
});

/* The red dot on «محاسبة بوسطة» in the menu: one tiny query, no Bosta call. */
router.get('/status', authenticate, requireAdmin, async (req, res) => {
  const bid = req.user.business_id;
  try {
    await sync.schemaReady;
    const [{ rows: [a] }, { rows: [s] }, { rows: [t] }] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS n FROM accounting_alerts WHERE business_id = $1 AND resolved_at IS NULL AND reviewed_at IS NULL AND severity = 'high'`, [bid]),
      pool.query(`SELECT last_error, last_run_at FROM bosta_accounting_sync WHERE business_id = $1`, [bid]),
      pool.query(`SELECT bearer_token FROM shipping_settings WHERE provider_name = 'bosta' AND is_active = true AND business_id = $1 LIMIT 1`, [bid]),
    ]);
    const tok = A.tokenInfo(t?.bearer_token);
    /* the hourly in-transit check renews an expired token by itself — red only if it hasn't within 2 h */
    const tokenStuck = tok ? tok.hours_left < -2 : false;
    const reasons = [];
    if (a.n) reasons.push(`${a.n} تنبيه مهم`);
    if (s?.last_error) reasons.push('السحب من بوسطة واقف');
    if (tokenStuck) reasons.push('مفتاح بوسطة انتهى وما اتجددش');
    res.set('Cache-Control', 'no-store');
    res.json({ red: reasons.length > 0, count: a.n, reasons });
  } catch (err) {
    res.json({ red: false, count: 0, reasons: [] });
  }
});

module.exports = router;
module.exports._monthRange = R.monthRange;
