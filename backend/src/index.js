require('dotenv').config();
const express                 = require('express');
const cors                    = require('cors');
const compression             = require('compression');
const startOrderSyncCron      = require('./services/googleSheetSync');
const { startMetaSyncCron }   = require('./cron/metaSync');
const { startBostaReconcileCron } = require('./cron/bostaReconcile');
const { startTaagerSyncCron } = require('./cron/taagerSync');
const { startStaffAlertsCron } = require('./cron/staffAlerts');
const { startGhostPurgeCron } = require('./cron/ghostPurge');
const { startSafqaReconcileCron } = require('./cron/safqaReconcile');
const { startDeliveryRateBackfillCron } = require('./cron/deliveryRateBackfill');
const { startEasyOrderRateCron } = require('./cron/easyOrderRate');
const { startAgentDisciplineCron } = require('./cron/agentDiscipline');
const { startPostponedCallbacksCron } = require('./cron/postponedCallbacks');
const { startWhatsappFlowCron } = require('./cron/whatsappFlow');
const { startBostaAccountingCron } = require('./cron/bostaAccounting');
const pool                    = require('./config/db');
const { initTenancy }         = require('./config/initTenancy');

/* ── DB safety-net: auto-stamp "updatedAt" on every orders row change ──────
   This trigger fires BEFORE any UPDATE on the orders table, so even if a
   route forgets to include "updatedAt" = NOW() the column is always current.
   CREATE OR REPLACE + IF NOT EXISTS make this fully idempotent.             */
pool.query(`
  CREATE OR REPLACE FUNCTION fn_orders_set_updated_at()
  RETURNS TRIGGER LANGUAGE plpgsql AS $$
  BEGIN
    NEW."updatedAt" = NOW();
    RETURN NEW;
  END;
  $$;
`).then(() =>
  pool.query(`
    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgname = 'trg_orders_updated_at'
          AND tgrelid = 'orders'::regclass
      ) THEN
        CREATE TRIGGER trg_orders_updated_at
        BEFORE UPDATE ON orders
        FOR EACH ROW EXECUTE FUNCTION fn_orders_set_updated_at();
      END IF;
    END $$;
  `)
)
.then(() => console.log('✅  DB trigger trg_orders_updated_at ready'))
.catch((err) => console.warn('⚠️   updatedAt trigger setup skipped:', err.message));

const authRoutes            = require('./routes/auth');
const ordersRoutes          = require('./routes/orders');
const webhookRoutes         = require('./routes/webhooks');
const shippingWebhookRoutes = require('./routes/shippingWebhook');
const returnsRoutes         = require('./routes/returns');
const inventoryRoutes       = require('./routes/inventory');
const productsRoutes        = require('./routes/products');
const shippingRoutes        = require('./routes/shipping');
const businessProfileRoutes = require('./routes/businessProfile');
const staffRoutes           = require('./routes/staff');
const analyticsRoutes       = require('./routes/analytics');
const accountingRoutes      = require('./routes/accounting');
const treasuryRoutes        = require('./routes/treasury');
const metaRoutes            = require('./routes/meta');
const bostaRoutes           = require('./routes/bosta');
const affiliateRoutes       = require('./routes/affiliate');
const safqaRoutes           = require('./routes/safqa');
const easyorderRoutes       = require('./routes/easyorder');
const returnCollectionsRoutes = require('./routes/returnCollections');
const afterSalesRoutes        = require('./routes/afterSales');
const exchangeReturnsRoutes   = require('./routes/exchangeReturns');
const disciplineRoutes        = require('./routes/discipline');
const monthlyStatementRoutes  = require('./routes/monthlyStatement');
const refundsRoutes           = require('./routes/refunds');
const returnPickupsRoutes     = require('./routes/returnPickups');
const apiKeysRoutes           = require('./routes/apiKeys');
const externalApiRoutes       = require('./routes/externalApi');
const capitalRoutes           = require('./routes/capital');
const whatsappRoutes          = require('./routes/whatsapp');
const whatsappWebhookRoutes   = require('./routes/whatsappWebhook');
const bostaAccountingRoutes   = require('./routes/bostaAccounting');
const trackAction             = require('./middleware/trackAction');

const app = express();

// Global request logger
app.use((req, _res, next) => {
  console.log(`➡️  Incoming request: ${req.method} ${req.url}`);
  next();
});

app.use(cors({
  origin: process.env.FRONTEND_URL || 'http://localhost:3000',
  credentials: true,
}));
/* gzip every JSON response over 1 KB — a page of 100 orders goes from ~91 KB
   to a fraction on the agents' phones (no streaming endpoints to protect). */
app.use(compression({ threshold: 1024 }));
/* Meta signs WhatsApp webhooks over the RAW body — this one route reads it itself,
   so it is mounted before express.json() parses (and discards) the bytes. */
app.use('/api/whatsapp/webhook', whatsappWebhookRoutes);
app.use(express.json());

app.use('/api/auth',             authRoutes);
app.use('/api/orders',           trackAction, ordersRoutes); // trackAction → discipline action clock
app.use('/api/webhooks',         webhookRoutes);
app.use('/api/webhooks',         shippingWebhookRoutes); // POST /api/webhooks/bosta
app.use('/api/returns',          returnsRoutes);
app.use('/api/inventory',        inventoryRoutes);
app.use('/api/products',         productsRoutes);
app.use('/api/shipping',         shippingRoutes);
app.use('/api/business-profile', businessProfileRoutes);
app.use('/api/staff',           staffRoutes);
app.use('/api/analytics',       analyticsRoutes);
app.use('/api/accounting',      accountingRoutes);
app.use('/api/treasury',        treasuryRoutes);
app.use('/api/meta',            metaRoutes);
app.use('/api/bosta',           bostaRoutes); // live wallet + follow-ups
app.use('/api/affiliate',       affiliateRoutes); // external affiliate networks (affiliate plan)
app.use('/api/safqa',           safqaRoutes); // Safqa CSV self-serve import (affiliate plan)
app.use('/api/integrations/easyorder', easyorderRoutes); // EasyOrder per-tenant settings
app.use('/api/return-collections', returnCollectionsRoutes); // returned-parcel fee collection + agent commission settlement
app.use('/api/after-sales',      afterSalesRoutes); // post-delivery customer issue tracking (خدمة ما بعد البيع)
app.use('/api/exchange-returns', exchangeReturnsRoutes); // exchange/return requests with video evidence (الاستبدال والاسترجاع)
app.use('/api/discipline',       disciplineRoutes); // confirmation-team checkpoints, check-in, breaks (Stage 1)
app.use('/api/monthly-statement', monthlyStatementRoutes); // «التقرير الشهري» — fixed costs + distributions by month
app.use('/api/refunds',          refundsRoutes);        // «رد فلوس مرتجع» — post-delivery refunds (finance only)
app.use('/api/return-pickups',   returnPickupsRoutes);  // Bosta pickups/exchanges received back → restock review
app.use('/api/api-keys',         apiKeysRoutes);        // «مفاتيح API» — the owner creates / stops read-only keys
app.use('/api/v1',               externalApiRoutes);    // READ-ONLY API for other systems (key auth) — docs/external-api.md
app.use('/api/capital',          capitalRoutes);        // «رأس المال» — money + goods at cost (owner only)
app.use('/api/whatsapp',         whatsappRoutes);       // «الربط مع واتساب» — Meta keys, test message, message log (owner only)
app.use('/api/bosta-accounting', bostaAccountingRoutes); // «محاسبة بوسطة» — daily wallet reconciliation + alerts (owner only)

app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

const PORT = process.env.PORT || 4000;
app.listen(PORT, async () => {
  console.log(`Backend running on http://localhost:${PORT}`);
  /* Tenant isolation migration MUST finish before the cron jobs (which
     insert tenant-scoped rows) begin firing. */
  await initTenancy();
  /* CRON GATE — crons fire ONLY when NODE_ENV is EXPLICITLY 'production'.
     Previously this was `!== 'development'`, which treated an UNSET NODE_ENV as
     production — so booting locally (NODE_ENV undefined) silently started the
     Google-Sheets sync + Bosta enrichment against the LIVE DB and DDoS'd Bosta.
     Fail-safe default: anything that is not the literal 'production' (development,
     test, staging, or unset) keeps ALL background syncing OFF. */
  if (process.env.NODE_ENV === 'production') {
    console.log(`[CRON] NODE_ENV="production" → starting cron jobs (Meta sync, Bosta, Taager, staff alerts)…`);
    startOrderSyncCron();
    startMetaSyncCron();
    startBostaReconcileCron();
    startTaagerSyncCron();
    startStaffAlertsCron();
    startGhostPurgeCron();
    startSafqaReconcileCron();
    /* Bosta customer rating, BUDGETED (2026-11-20): one lookup per 5-min run,
       ≤ 90 per rolling 24 h and ≤ 15 per 4 h (Bosta blocks for ~24 h after ~100),
       open orders newest first, hourly probe after a 429, backlog cutoff kept.
       See cron/deliveryRateBackfill.js. */
    startDeliveryRateBackfillCron();
    /* EasyOrder's own customer rating (many couriers) for every EasyOrder order —
       one GET per order, ≤ 7.5/min vs their 40/min. See cron/easyOrderRate.js. */
    startEasyOrderRateCron();
    /* Confirmation-team discipline: seeding, breaks, 15-min auto-withdrawal.
       Inert until an agent is enrolled (users.agent_track). */
    startAgentDisciplineCron();
    /* «مؤجل» callbacks: 11:30 rebalance away from absent agents, 23:05 expiry → «لا يرد». */
    startPostponedCallbacksCron();
    /* WhatsApp order confirmation: sends, 30-min hold release, reminders, watchdog.
       Does nothing while «الربط مع واتساب» → التشغيل is off (the default). */
    startWhatsappFlowCron();
    /* «محاسبة بوسطة»: 03:20 + 12:20 Cairo, a few GETs to the wallet, never a login. */
    startBostaAccountingCron();
  } else {
    console.log(`⚠️ [CRON] NODE_ENV="${process.env.NODE_ENV ?? '(unset)'}" (not "production") → ALL cron jobs DISABLED (Sheets sync, Bosta enrich/reconcile, Meta, Taager, staff alerts). This is the safe local-dev default — set NODE_ENV=production ONLY on the server.`);
  }
});
