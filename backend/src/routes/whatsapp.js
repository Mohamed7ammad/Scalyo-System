/* «الربط مع واتساب» — the owner connects the business WhatsApp number (Meta
   WhatsApp Cloud API): pastes the ids + token + app secret, checks the
   connection, sends a test message to a number HE types, and watches the
   message log. Admin only, own business only.

   Step 2 of the roadmap: nothing here messages a customer on its own. */
'use strict';

const express          = require('express');
const authenticate     = require('../middleware/auth');
const { requireAdmin } = require('../middleware/roleGuard');
const store            = require('../services/whatsapp/db');
const cloud            = require('../services/whatsapp/cloudApi');
const { whatsappNumber } = require('../utils/phone');
const templates        = require('../services/whatsapp/templates');
const flows            = require('../services/whatsapp/flowStore');
const flowRules        = require('../services/whatsapp/flow');
const recontact        = require('../services/whatsapp/recontact');
const trial            = require('../services/whatsapp/trial');
const media            = require('../services/whatsapp/mediaStore');
const chat             = require('../services/whatsapp/chat');
const returns          = require('../services/whatsapp/returns');
const { hasAnyRole }   = require('../utils/roles');
const { whatsappNumbers } = require('../utils/phone');
const pool             = require('../config/db');

const router = express.Router();

const TEST_PER_HOUR = 10;
const TEST_TEMPLATE = { name: 'hello_world', language: 'en_US' };   // Meta puts it in every new account

/* The address Meta calls — same base the EasyOrder webhook and the API keys page use. */
function webhookUrl(req) {
  const base = process.env.PUBLIC_API_URL || process.env.PUBLIC_WEBHOOK_BASE || `${req.protocol}://${req.get('host')}`;
  return `${String(base).replace(/\/+$/, '')}/api/whatsapp/webhook`;
}

function fail(res, err, fallback) {
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
  console.error(`[whatsapp] ${fallback}:`, err.message);
  return res.status(500).json({ error: fallback });
}

const actor = (user) => user.email || String(user.id);

async function view(req, row) {
  return {
    settings:      store.publicSettings(row),
    webhook_url:   webhookUrl(req),
    graph_version: cloud.VERSION,
    test_per_hour: TEST_PER_HOUR,
    test_template: TEST_TEMPLATE.name,
    /* failures Meta reported later arrive in English — show the Arabic meaning (the raw text stays in the DB) */
    messages:      (await store.recentMessages(req.user.business_id, 30))
      .map((m) => (m.status === 'failed' ? { ...m, error_text: cloud.friendlyForCode(m.error_code, m.error_text) } : m)),
  };
}

router.get('/settings', authenticate, requireAdmin, async (req, res) => {
  try {
    const row = await store.getSettings(req.user.business_id);
    res.set('Cache-Control', 'no-store');
    res.json(await view(req, row));
  } catch (err) { fail(res, err, 'تعذّر تحميل إعدادات الواتساب'); }
});

router.put('/settings', authenticate, requireAdmin, async (req, res) => {
  try {
    const row = await store.saveSettings(req.user.business_id, req.body || {}, actor(req.user));
    res.set('Cache-Control', 'no-store');
    res.json(await view(req, row));
  } catch (err) { fail(res, err, 'تعذّر حفظ إعدادات الواتساب'); }
});

/* Ask Meta which number the saved id + token open — proves both work. */
router.post('/check', authenticate, requireAdmin, async (req, res) => {
  const businessId = req.user.business_id;
  try {
    const settings = await store.getSettings(businessId);
    if (!settings?.phone_number_id || !settings?.access_token) {
      return res.status(400).json({ error: 'احفظ مفاتيح ميتا الأول' });
    }
    let info = null;
    let error = null;
    try { info = await cloud.checkPhoneNumber(settings); } catch (e) {
      if (!(e instanceof cloud.GraphError)) throw e;
      error = e;
    }
    let row = await store.saveCheckResult(businessId, { info, error: error?.message });
    if (info) {
      /* the account's daily limit tier comes from Meta too — the limit guard reads the stored value */
      const limit = await cloud.messagingLimit(settings).catch(() => null);
      await flows.saveHealth(businessId, { quality: info.quality_rating || null, limit }).catch(() => {});
      row = (await store.getSettings(businessId)) || row;
    }
    res.set('Cache-Control', 'no-store');
    if (error) return res.status(400).json({ error: error.message, settings: store.publicSettings(row) });
    res.json({ ok: true, settings: store.publicSettings(row) });
  } catch (err) { fail(res, err, 'تعذّر فحص الاتصال بميتا'); }
});

/* Meta's own «Hello World» template to ONE number the owner types. */
router.post('/test', authenticate, requireAdmin, async (req, res) => {
  const businessId = req.user.business_id;
  try {
    const settings = await store.getSettings(businessId);
    if (!settings?.phone_number_id || !settings?.access_token) {
      return res.status(400).json({ error: 'احفظ مفاتيح ميتا الأول' });
    }
    const to = whatsappNumber(req.body?.phone);
    if (!to) return res.status(400).json({ error: 'اكتب رقم موبايل مصري صحيح (010 أو 011 أو 012 أو 015)' });
    if (await store.countRecentTests(businessId) >= TEST_PER_HOUR) {
      return res.status(429).json({ error: `اتبعت ${TEST_PER_HOUR} رسايل تجربة في آخر ساعة — استنى شوية وجرّب تاني` });
    }

    let sent = null;
    let error = null;
    try { sent = await cloud.sendTemplate(settings, { to, ...TEST_TEMPLATE }); } catch (e) {
      if (!(e instanceof cloud.GraphError)) throw e;
      error = e;
    }
    const message = await store.logOutbound({
      businessId, kind: 'test', phone: to, template: TEST_TEMPLATE.name,
      waMessageId: sent?.message_id || null,
      status:      sent ? 'sent' : 'failed',
      errorCode:   Number.isInteger(error?.code) ? error.code : null,
      errorText:   error?.message || null,
      createdBy:   actor(req.user),
    });
    res.set('Cache-Control', 'no-store');
    if (error) return res.status(400).json({ error: error.message, message });
    res.json({ ok: true, message });
  } catch (err) { fail(res, err, 'تعذّر إرسال رسالة التجربة'); }
});

/* Is the WhatsApp account linked to our Meta app (so Meta sends us its real
   events)? `subscribe: true` creates the link first. Never throws a Meta error
   upward: the answer says what Meta said. */
async function accountLink(settings, { subscribe = false } = {}) {
  if (!settings?.waba_id) return { linked: null, app: null, apps: [], error: 'اكتب الـ Messaging account ID في الخطوة 1 واحفظ' };
  try {
    if (subscribe) await cloud.subscribeApp(settings);
    const [apps, own] = await Promise.all([cloud.listSubscribedApps(settings), cloud.ownApp(settings)]);
    /* linked = OUR app is in the list. Meta's own «WA DevX Webhook Events» test app
       is there on every new account and proves nothing. */
    const mine = own.id ? apps.find((a) => a.id === own.id) : null;
    return {
      linked: own.id ? Boolean(mine) : null,
      app:    own.name || null,
      apps:   apps.filter((a) => a !== mine).map((a) => a.name || a.id).filter(Boolean),
      error:  null,
    };
  } catch (e) {
    if (!(e instanceof cloud.GraphError)) throw e;
    return { linked: null, app: null, apps: [], error: e.message, meta: `#${e.code}: ${String(e.metaMessage || '').slice(0, 160)}` };
  }
}

/* ── message templates (step 5): the approved texts + what Meta says about each ── */
async function templateList(businessId, settings) {
  const { rows: [bp] } = await pool.query('SELECT brand_name FROM business_profile WHERE id = $1', [businessId]);
  const mine = templates.build(bp?.brand_name);
  let onMeta = [];
  let error = null;
  if (!settings?.waba_id || !settings?.access_token) {
    error = 'احفظ مفاتيح ميتا والـ Messaging account ID الأول';
  } else {
    try { onMeta = await cloud.listTemplates(settings); } catch (e) {
      if (!(e instanceof cloud.GraphError)) throw e;
      error = e.message;
    }
  }
  return {
    error,
    templates: mine.map((t) => {
      const m = onMeta.find((x) => x.name === t.name && x.language === t.language) || null;
      return { ...t, preview: templates.preview(t),
        meta: m ? { status: m.status, category: m.category, rejected_reason: m.rejected_reason } : null };
    }),
  };
}

router.get('/templates', authenticate, requireAdmin, async (req, res) => {
  try {
    const settings = await store.getSettings(req.user.business_id);
    res.set('Cache-Control', 'no-store');
    res.json(await templateList(req.user.business_id, settings));
  } catch (err) { fail(res, err, 'تعذّر تحميل قوالب الرسايل'); }
});

/* Send ONE of our templates to Meta for review. Creates nothing on our side and
   messages no one; a template already on Meta is never submitted twice. */
router.post('/templates/:key/submit', authenticate, requireAdmin, async (req, res) => {
  const businessId = req.user.business_id;
  try {
    const settings = await store.getSettings(businessId);
    const before = await templateList(businessId, settings);
    if (before.error) return res.status(400).json({ error: before.error });
    const t = before.templates.find((x) => x.key === req.params.key);
    if (!t) return res.status(404).json({ error: 'القالب ده مش موجود' });
    if (t.meta) return res.status(409).json({ error: 'القالب ده متبعت لميتا قبل كده', ...before });
    try {
      const r = await cloud.createTemplate(settings, templates.toMetaPayload(t));
      console.log(`[whatsapp] template ${t.name} submitted by ${actor(req.user)} → ${r.status} (${r.category})`);
    } catch (e) {
      if (!(e instanceof cloud.GraphError)) throw e;
      console.warn(`[whatsapp] template ${t.name} refused: #${e.code} ${String(e.metaMessage || '').slice(0, 200)}`);
      return res.status(400).json({ error: e.message });
    }
    res.set('Cache-Control', 'no-store');
    res.json(await templateList(businessId, settings));
  } catch (err) { fail(res, err, 'تعذّر إرسال القالب لميتا'); }
});

router.get('/account-link', authenticate, requireAdmin, async (req, res) => {
  try {
    const settings = await store.getSettings(req.user.business_id);
    if (!settings?.access_token) return res.status(400).json({ error: 'احفظ مفاتيح ميتا الأول' });
    res.set('Cache-Control', 'no-store');
    res.json(await accountLink(settings));
  } catch (err) { fail(res, err, 'تعذّر فحص ربط حساب الواتساب'); }
});

router.post('/account-link', authenticate, requireAdmin, async (req, res) => {
  try {
    const settings = await store.getSettings(req.user.business_id);
    if (!settings?.access_token) return res.status(400).json({ error: 'احفظ مفاتيح ميتا الأول' });
    const r = await accountLink(settings, { subscribe: true });
    console.log(`[whatsapp] account-link by ${actor(req.user)} → linked=${r.linked}${r.error ? ` (meta ${r.meta || 'error'})` : ''}`);
    res.set('Cache-Control', 'no-store');
    if (r.error) return res.status(400).json({ error: r.error, ...r });
    res.json(r);
  } catch (err) { fail(res, err, 'تعذّر ربط حساب الواتساب بالتطبيق'); }
});

/* ── the automation switch (step 6): off | test | on ─────────────────────────
   test = only orders whose customer number is in the owner's test list enter
   the flow; every other order is untouched. */
const LIVE_MODE_OPEN = true;    // live on HALF the customers (the trial week)
const LIVE_ALL_OPEN  = true;    // every customer — the owner's choice; Meta's limit for this account is read from Meta

async function autoView(businessId) {
  const auto = await flows.getAuto(businessId);
  return {
    auto_mode:   auto.auto_mode,
    test_phones: auto.test_phones,
    split_test:  auto.split_test,
    control_half: auto.control_half,
    live_since:  auto.live_since,
    live_until:  auto.live_until,
    configured:  auto.configured,
    live_mode_open: LIVE_MODE_OPEN,
    live_all_open:  LIVE_ALL_OPEN,
    daily_limit: { ...flowRules.dailyLimits(auto.messaging_limit),
                   used: auto.configured ? await flows.customersMessaged24h(businessId) : 0 },
    rules: {
      hold_status:      flowRules.HOLD_STATUS,
      send_delay_min:   flowRules.DEFAULTS.send_delay_min,
      send_delay_b_min: flowRules.DEFAULTS.send_delay_b_min,
      hold_min:         flowRules.DEFAULTS.hold_min,
      reminder1_min:    flowRules.DEFAULTS.reminder1_min,
      reminder2_min:    flowRules.DEFAULTS.reminder2_min,
      quiet_until_hour: flowRules.DEFAULTS.quiet_until_hour,
    },
    tags:  flowRules.TAGS,
    flows: await flows.recentFlows(businessId, 30),
    /* confirmed by WhatsApp + the customer wrote something → read before shipping */
    to_review: await flows.confirmedWithText(businessId),
  };
}

router.get('/auto', authenticate, requireAdmin, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await autoView(req.user.business_id));
  } catch (err) { fail(res, err, 'تعذّر تحميل إعدادات التشغيل'); }
});

router.put('/auto', authenticate, requireAdmin, async (req, res) => {
  const businessId = req.user.business_id;
  try {
    const mode = String(req.body?.auto_mode || '');
    const controlHalf = mode === 'on' && req.body?.control_half === true;
    if (mode === 'on' && (!LIVE_MODE_OPEN || (!controlHalf && !LIVE_ALL_OPEN))) {
      return res.status(400).json({ error: 'التشغيل على كل العملاء بيتفتح بعد أسبوع التجربة' });
    }
    /* phones as the owner types them (010…), stored as WhatsApp numbers (2010…) */
    const raw = Array.isArray(req.body?.test_phones) ? req.body.test_phones : [];
    const phones = [];
    for (const p of raw) {
      const found = whatsappNumbers(p);
      if (!found.length && String(p).trim()) return res.status(400).json({ error: `«${String(p).slice(0, 20)}» مش رقم موبايل مصري صحيح` });
      phones.push(...found);
    }
    if (mode !== 'off') {
      /* never switch on before Meta approved both messages */
      const settings = await store.getSettings(businessId);
      const list = await templateList(businessId, settings);
      if (list.error) return res.status(400).json({ error: list.error });
      /* only the confirmation flow's own two — the returns message has its own switch */
      const pending = list.templates.filter((t) => t.group === 'confirm' && t.meta?.status !== 'APPROVED');
      if (pending.length) {
        return res.status(400).json({ error: `ميتا لسه موافقتش على: ${pending.map((t) => t.title).join('، ')} — استنى الموافقة الأول` });
      }
    }
    if (mode !== 'off') {
      /* know Meta's real limit and the number's quality BEFORE anything is sent */
      const settings = await store.getSettings(businessId);
      const info = await cloud.checkPhoneNumber(settings).catch(() => null);
      const limit = await cloud.messagingLimit(settings).catch(() => null);
      await flows.saveHealth(businessId, { quality: info?.quality_rating || null, limit }).catch(() => {});
    }
    const saved = await flows.saveAuto(businessId,
      { auto_mode: mode, test_phones: phones, split_test: req.body?.split_test === true, control_half: controlHalf }, actor(req.user));
    console.log(`[whatsapp] automation set to "${saved.auto_mode}" by ${actor(req.user)} (${saved.test_phones.length} test number(s), half=${saved.control_half}, split=${saved.split_test})`);
    res.set('Cache-Control', 'no-store');
    res.json(await autoView(businessId));
  } catch (err) { fail(res, err, 'تعذّر حفظ إعدادات التشغيل'); }
});

/* ── what the customer SENT (voice notes, pictures) ──────────────────────────
   For whoever works the order: the admin, a supervisor, or the agent holding it. */
async function mayOpenOrder(user, orderId) {
  if (hasAnyRole(user, 'admin', 'supervisor')) return true;
  const { rows: [o] } = await pool.query('SELECT "AssignedTo" FROM orders WHERE id = $1 AND business_id = $2', [orderId, user.business_id]);
  return !!o && !!user.email && String(o.AssignedTo ?? '').trim().toLowerCase() === String(user.email).trim().toLowerCase();
}
const SAFE_MIME = /^(audio|image|video)\/[a-z0-9.+-]+(;\s*codecs=[a-z0-9.,-]+)?$|^application\/pdf$/i;

router.get('/media/order/:orderId', authenticate, async (req, res) => {
  try {
    const orderId = parseInt(req.params.orderId, 10);
    if (!Number.isInteger(orderId) || orderId < 1) return res.status(400).json({ error: 'رقم الأوردر غير صحيح' });
    if (!(await mayOpenOrder(req.user, orderId))) return res.status(403).json({ error: 'الأوردر ده مش معاكي' });
    res.set('Cache-Control', 'no-store');
    res.json({ items: await media.listForOrder(req.user.business_id, orderId) });
  } catch (err) { fail(res, err, 'تعذّر تحميل رسايل العميل'); }
});

router.get('/media/:id', authenticate, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'رقم غير صحيح' });
    const f = await media.getFile(req.user.business_id, id);
    if (!f || f.status !== 'done' || !f.bytes) return res.status(404).json({ error: 'الملف لسه متحمّلش' });
    if (!f.order_id ? !hasAnyRole(req.user, 'admin', 'supervisor') : !(await mayOpenOrder(req.user, f.order_id))) {
      return res.status(403).json({ error: 'الأوردر ده مش معاكي' });
    }
    const mime = SAFE_MIME.test(String(f.mime || '')) ? f.mime : 'application/octet-stream';
    res.set({ 'Content-Type': mime, 'Content-Length': String(f.bytes.length), 'Content-Disposition': 'inline',
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=3600' });
    res.end(f.bytes);
  } catch (err) { fail(res, err, 'تعذّر تحميل الملف'); }
});

/* ── the conversation on the order (services/whatsapp/chat.js) ───────────────
   Reading: whoever may open the order. Writing: the agent holding it (the
   newest open order when the customer has two), or the admin. */
const orderIdOf = (req) => { const n = parseInt(req.params.orderId, 10); return Number.isInteger(n) && n > 0 ? n : null; };
const brandOf = async (businessId) => {
  const { rows: [bp] } = await pool.query('SELECT brand_name FROM business_profile WHERE id = $1', [businessId]);
  return bp?.brand_name || '';
};
const chatFail = (res, err, fallback) => {
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message, code: err.code || null });
  if (err.status === 502) return res.status(502).json({ error: err.message, code: err.code || 'META' });
  return fail(res, err, fallback);
};

router.get('/chat/inbox', authenticate, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ items: await chat.inbox(req.user.business_id, req.user, { all: hasAnyRole(req.user, 'admin', 'supervisor') }) });
  } catch (err) { chatFail(res, err, 'تعذّر تحميل المحادثات'); }
});

/* the owner's list of ready replies — he edits them himself */
router.get('/chat/replies', authenticate, requireAdmin, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ replies: await chat.listReplies(req.user.business_id), tags: flowRules.TAGS });
  } catch (err) { chatFail(res, err, 'تعذّر تحميل الردود الجاهزة'); }
});
router.post('/chat/replies', authenticate, requireAdmin, async (req, res) => {
  try {
    await chat.saveReply(req.user.business_id, null, req.body || {}, actor(req.user));
    res.json({ replies: await chat.listReplies(req.user.business_id) });
  } catch (err) { chatFail(res, err, 'تعذّر حفظ الرد'); }
});
router.put('/chat/replies/:id', authenticate, requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'رقم غير صحيح' });
    await chat.saveReply(req.user.business_id, id, req.body || {}, actor(req.user));
    res.json({ replies: await chat.listReplies(req.user.business_id) });
  } catch (err) { chatFail(res, err, 'تعذّر حفظ الرد'); }
});
router.delete('/chat/replies/:id', authenticate, requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'رقم غير صحيح' });
    await chat.deleteReply(req.user.business_id, id);
    console.log(`[whatsapp chat] ready reply #${id} deleted by ${actor(req.user)}`);
    res.json({ replies: await chat.listReplies(req.user.business_id) });
  } catch (err) { chatFail(res, err, 'تعذّر مسح الرد'); }
});

router.get('/chat/:orderId', authenticate, async (req, res) => {
  try {
    const orderId = orderIdOf(req);
    if (!orderId) return res.status(400).json({ error: 'رقم الأوردر غير صحيح' });
    if (!(await mayOpenOrder(req.user, orderId))) return res.status(403).json({ error: 'الأوردر ده مش معاكي' });
    res.set('Cache-Control', 'no-store');
    const light = req.query.light === '1';
    res.json(await chat.thread(req.user.business_id, orderId, req.user, {
      isAdmin: hasAnyRole(req.user, 'admin'), seen: req.query.seen === '1', light,
      brand: light ? '' : await brandOf(req.user.business_id).catch(() => '') }));
  } catch (err) { chatFail(res, err, 'تعذّر تحميل المحادثة'); }
});

router.post('/chat/:orderId/send', authenticate, async (req, res) => {
  try {
    const orderId = orderIdOf(req);
    if (!orderId) return res.status(400).json({ error: 'رقم الأوردر غير صحيح' });
    if (!(await mayOpenOrder(req.user, orderId))) return res.status(403).json({ error: 'الأوردر ده مش معاكي' });
    const message = await chat.send(req.user.business_id, orderId, req.user, req.body?.text, { isAdmin: hasAnyRole(req.user, 'admin') });
    res.set('Cache-Control', 'no-store');
    res.json({ message });
  } catch (err) { chatFail(res, err, 'تعذّر إرسال الرسالة'); }
});

/* The half-and-half trial: the WhatsApp half against the agents-only half,
   on what finally matters — delivered orders. Read-only. */
router.get('/trial', authenticate, requireAdmin, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await trial.report(req.user.business_id));
  } catch (err) { fail(res, err, 'تعذّر تحميل مقارنة التجربة'); }
});

/* ── one message to OLD «لا يرد» orders (services/whatsapp/recontact.js) ──────
   GET  = count only, nothing is sent.   POST = the owner's own click puts
   `count` customers in the worker's queue (10 a minute). The order itself is
   never moved: it stays «لا يرد» with its agent until the customer taps. */
router.get('/recontact', authenticate, requireAdmin, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const businessId = req.user.business_id;
    const results = await flows.recontactResults(businessId);
    if (!req.query.from && !req.query.to) {
      return res.json({ results, max_days_back: recontact.MAX_DAYS_BACK, today: recontact.cairoDay(new Date()) });
    }
    const p = await recontact.preview(businessId, { from: req.query.from, to: req.query.to, status: req.query.status });
    res.json({ ...p, results, max_days_back: recontact.MAX_DAYS_BACK, today: recontact.cairoDay(new Date()) });
  } catch (err) { fail(res, err, 'تعذّر حساب أوردرات «لا يرد»'); }
});

router.post('/recontact', authenticate, requireAdmin, async (req, res) => {
  const businessId = req.user.business_id;
  try {
    const auto = await flows.getAuto(businessId);
    if (!auto.configured) return res.status(400).json({ error: 'احفظ مفاتيح ميتا الأول' });
    /* «متوقف» is the stop button for everything, this included */
    if (auto.auto_mode === 'off') return res.status(400).json({ error: 'التشغيل متوقف — اختار «تجربة على أرقام محددة» واحفظ الأول' });
    const settings = await store.getSettings(businessId);
    const list = await templateList(businessId, settings);
    if (list.error) return res.status(400).json({ error: list.error });
    const confirm = list.templates.find((t) => t.name === 'order_confirm_v1');
    if (confirm?.meta?.status !== 'APPROVED') return res.status(400).json({ error: 'ميتا لسه موافقتش على رسالة التأكيد' });

    const r = await recontact.queue(businessId, { from: req.body?.from, to: req.body?.to, count: req.body?.count,
      status: req.body?.status, send_now: req.body?.send_now === true });
    console.log(`[whatsapp] recontact: ${r.queued} «${recontact.KINDS[r.status].status}» order(s) queued by ${actor(req.user)} (${r.from} → ${r.to}, asked ${r.asked}, first at ${new Date(r.first_at).toISOString()})`);
    res.set('Cache-Control', 'no-store');
    res.json({ ...r, results: await flows.recontactResults(businessId) });
  } catch (err) { fail(res, err, 'تعذّر تجهيز الدفعة'); }
});

/* ── the returned-parcel message (services/whatsapp/returns.js) ──────────────
   GET = the switch + what came of it. PUT = off | test | on — only once Meta
   approved the template AS UTILITY (owner's rule: never at the marketing price).
   POST /returns/test = the real message about a real returned order, to one of
   the test numbers; the order itself is never touched. */
async function returnsTemplate(businessId) {
  const settings = await store.getSettings(businessId);
  const list = await templateList(businessId, settings);
  if (list.error) return { error: list.error, t: null };
  return { error: null, t: list.templates.find((x) => x.name === returns.TEMPLATE_NAME) || null };
}
function templateProblem({ error, t }) {
  if (error) return error;
  if (!t?.meta) return 'ابعت «رسالة الشحنة اللي رجعت» لميتا للمراجعة الأول (خطوة 4)';
  if (t.meta.status !== 'APPROVED') return 'ميتا لسه موافقتش على «رسالة الشحنة اللي رجعت»';
  if (t.meta.category !== 'UTILITY') return 'ميتا صنّفت «رسالة الشحنة اللي رجعت» تسويق مش خدمة — مش هنشغلها بسعر التسويق';
  return null;
}

router.get('/returns', authenticate, requireAdmin, async (req, res) => {
  try {
    const businessId = req.user.business_id;
    const [rep, tpl, auto] = [await returns.report(businessId), await returnsTemplate(businessId), await flows.getAuto(businessId)];
    res.set('Cache-Control', 'no-store');
    res.json({ ...rep, template: tpl.t?.meta || null, template_problem: templateProblem(tpl), test_phones: auto.test_phones });
  } catch (err) { fail(res, err, 'تعذّر تحميل رسالة المرتجعات'); }
});

router.put('/returns', authenticate, requireAdmin, async (req, res) => {
  const businessId = req.user.business_id;
  try {
    const mode = String(req.body?.mode || '');
    if (!returns.MODES.includes(mode)) return res.status(400).json({ error: 'وضع التشغيل مش معروف' });
    if (mode !== 'off') {
      const problem = templateProblem(await returnsTemplate(businessId));
      if (problem) return res.status(400).json({ error: problem });
      const auto = await flows.getAuto(businessId);
      if (mode === 'test' && !auto.test_phones.length) return res.status(400).json({ error: 'اكتب رقم تجربة في خطوة 5 الأول' });
    }
    await returns.setMode(businessId, mode, actor(req.user));
    res.set('Cache-Control', 'no-store');
    res.json(await returns.report(businessId));
  } catch (err) { fail(res, err, 'تعذّر حفظ تشغيل رسالة المرتجعات'); }
});

router.post('/returns/test', authenticate, requireAdmin, async (req, res) => {
  const businessId = req.user.business_id;
  try {
    const problem = templateProblem(await returnsTemplate(businessId));
    if (problem) return res.status(400).json({ error: problem });
    const auto = await flows.getAuto(businessId);
    const phone = whatsappNumber(req.body?.phone) || auto.test_phones[0];
    if (!phone || !auto.test_phones.includes(phone)) return res.status(400).json({ error: 'التجربة بتروح لأرقام التجربة اللي في خطوة 5 بس' });
    const r = await returns.sendTest(businessId, phone);
    console.log(`[whatsapp] returns test message (order #${r.order_id}) sent to a test number by ${actor(req.user)}`);
    res.set('Cache-Control', 'no-store');
    res.json(await returns.report(businessId));
  } catch (err) { fail(res, err, 'تعذّر إرسال رسالة التجربة'); }
});

module.exports = router;
