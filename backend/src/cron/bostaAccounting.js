'use strict';

/* «محاسبة بوسطة» — daily pull of Bosta's wallet + reconciliation (services/bostaAccountingSync.js).
   Bosta closes each day's cash line at 23:59 Cairo; the payout lands in the morning.
   03:20 → yesterday's collections and fees · 12:20 → that morning's transfer.
   Each run is a handful of GETs (≈ 3–6), never a login. On the 3rd the previous
   month's report is frozen (services/bostaAccountingReport.js). */

const cron = require('node-cron');
const sync = require('../services/bostaAccountingSync');
const report = require('../services/bostaAccountingReport');

async function runAll() {
  let ids = [];
  try { ids = await sync.activeBusinesses(); }
  catch (e) { console.error('[Cron] Bosta accounting — tenant lookup failed:', e.message); return; }
  for (const id of ids) {
    try { await sync.syncBusiness(id); }
    catch (e) { console.error(`[Cron] Bosta accounting failed for tenant ${id}: ${e.message}`); }
    /* last month's report, once it is due (the 3rd) — reads our tables only */
    try { await report.ensureMonthlyReport(id); }
    catch (e) { console.error(`[Cron] Bosta monthly report failed for tenant ${id}: ${e.message}`); }
  }
}

function startBostaAccountingCron() {
  cron.schedule('20 3,12 * * *', runAll, { timezone: 'Africa/Cairo' });
  console.log('✅  Bosta accounting cron scheduled (03:20 + 12:20 Cairo)');
}

module.exports = { startBostaAccountingCron, runAll };
