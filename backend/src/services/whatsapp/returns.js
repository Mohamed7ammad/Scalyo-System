/* ── WhatsApp — the parcel came back («جاري الإعادة» / «تم الإرجاع») ────────────
   Owner, 2026-12-09: ask every customer whose parcel returned what happened, and
   let them take the SAME order again. Two things come out of it:
     • data — why parcels come back, in the customer's own words (the returns
       team's calls mostly end in «مقفول»);
     • orders — «عايز أستلم الطلب» sends the order back to its confirmation agent
       as a resend (services/orderResend.js, the same UPDATE as the returns
       team's own button). She calls, confirms, and it ships again.

   The message is the UTILITY template order_returned_v1 (templates.js) with 3
   buttons. Everything after the tap is a free reply inside the 24 hours it opens:
     «عايز أستلم الطلب»  → resend + «هتكلمك واحدة من فريقنا»
     «المندوب ماوصلنيش» → noted (a courier problem, not the customer) + «تحب نبعتهولك تاني؟» [أيوه / لأ]
     «مش محتاج الطلب»   → a list of reasons → the reason is kept («سبب تاني» → they write it)
   Every answer is also written on the order's return-collection row, so the
   returns team sees it before they call.

   Which returns get a message (one diary row per order, sent or not):
     • only parcels that come back AFTER the switch went on — switching on marks
       every return already there as «before_start», so nobody old is messaged;
     • one per customer, never a customer with another order in play (a new
       one, confirmed, shipped …) and never twice in 30 days;
     • not a «طلب مفقود», not a number we can't read;
     • 10:00–24:00 Cairo, 10 a minute, inside the account's daily limit.
   Mode: off | test (only the confirmation flow's test numbers) | on.
   A TEST row («جرّب على رقمي») is a dry run on a real returned order: the owner's
   phone gets the real message and replies, but the order and its return row are
   never touched. */
'use strict';

const pool = require('../../config/db');
const flow = require('./flow');
const { whatsappNumber } = require('../../utils/phone');
const { RESENDABLE_ORDER_STATUSES, resendOrder } = require('../orderResend');

const TEMPLATE_NAME = 'order_returned_v1';
const LANGUAGE      = 'ar';
const RETURN_STATUSES = ['جاري الإعادة', 'تم الإرجاع'];
/* the customer has another order in play → a message about this one would confuse them */
const BUSY_STATUSES = ['جديد', flow.HOLD_STATUS, 'لا يرد', 'مراجعة جديدة', 'مؤجل', 'معلق حتي الدفع', flow.CONFIRMED_STATUS, 'تم الشحن'];
const MODES = ['off', 'test', 'on'];
const PER_MINUTE = 10;
const LATE_HOURS = 48;            // a message this late is not sent at all
const OPEN_HOURS = 72;            // free text this long after our message is an answer to it
const MAX_AGE_DAYS = 30;          // a «returned» order shipped longer ago than this is not new
const RESEND_NOTE = 'العميل طلب يستلم الطلب تاني من رسالة واتساب';
const RESEND_LINE = '[واتساب]: العميل طلب يستلم الطلب تاني';

/* «مش محتاج الطلب» → why. Titles ≤ 24 characters (Meta's list limit). */
const REASONS = Object.freeze({
  price:   'السعر',
  changed: 'غيّرت رأيي',
  away:    'مكنتش موجود وقت التوصيل',
  product: 'المنتج مش زي ما توقعت',
  mistake: 'اتطلب بالغلط',
  other:   'سبب تاني',
});
const ANSWERS = Object.freeze({
  resend:     'عايز يستلم الطلب',
  courier:    'المندوب ماوصلوش',
  not_needed: 'مش محتاج الطلب',
  wrote:      'كتب رسالة',
});
const SKIPS = Object.freeze({
  before_start:     'كان راجع قبل التشغيل',
  test_mode:        'وضع التجربة — مش رقم تجربة',
  bad_number:       'الرقم مش موبايل مصري',
  lost:             'طلب مفقود',
  other_order:      'عنده أوردر تاني شغال',
  already_messaged: 'اتبعتله رسالة مرتجع قبل كده',
  same_customer:    'نفس العميل — اتبعت على أوردر أحدث',
  moved:            'الأوردر اتحرك قبل الإرسال',
  late:             'الإرسال اتأخر',
  switched_off:     'التشغيل اتقفل',
  no_product:       'مفيش اسم منتج',
});

/* ── pure ─────────────────────────────────────────────────────────────────── */

/* Every button / list row carries our diary row's id (not the order's), so a
   test row and the real one never mix. */
const PAYLOAD_RE = /^wr1:(resend|courier|no|decline|why_(?:price|changed|away|product|mistake|other)):(\d{1,12})$/;
const payload = (action, id) => `wr1:${action}:${id}`;
function parsePayload(p) {
  const m = PAYLOAD_RE.exec(String(p ?? ''));
  return m ? { action: m[1], id: Number(m[2]) } : null;
}
const isPayload = (p) => String(p ?? '').startsWith('wr1:');

/** The template's body values + one payload per button, or why it can't go. */
function templateComponents(order, rowId) {
  const product = flow.cleanParam(order.ProductName, 120);
  if (!product) return { ok: false, reason: 'no_product' };
  const name = flow.cleanParam(order.FullName, 60) || 'عميلنا العزيز';
  return {
    ok: true,
    components: [
      { type: 'body', parameters: [name, product].map((text) => ({ type: 'text', text })) },
      ...['resend', 'courier', 'no'].map((a, i) => ({
        type: 'button', sub_type: 'quick_reply', index: String(i),
        parameters: [{ type: 'payload', payload: payload(a, rowId) }],
      })),
    ],
  };
}

/** Pure: what happens to each new return (oldest first in, newest wins per customer). */
function decide({ orders, mode, testPhones = [], busy = new Set(), messaged = new Set() }) {
  const out = [];
  const seen = new Set();
  /* newest first, so the newest return of a customer is the one messaged */
  for (const o of [...orders].sort((a, b) => b.id - a.id)) {
    const phone = whatsappNumber(o.Phone);
    const skip = (why) => out.push({ order: o, phone, skip: why });
    if (!phone)                         { skip('bad_number'); continue; }
    if (o.is_lost_order === true)       { skip('lost'); continue; }
    if (mode === 'test' && !testPhones.includes(phone)) { skip('test_mode'); continue; }
    if (seen.has(phone))                { skip('same_customer'); continue; }
    if (messaged.has(phone))            { skip('already_messaged'); continue; }
    if (busy.has(phone))                { skip('other_order'); continue; }
    if (!flow.cleanParam(o.ProductName)) { skip('no_product'); continue; }
    seen.add(phone);
    out.push({ order: o, phone, skip: null });
  }
  return out;
}

/** What the customer's tap means, given what they already answered. Pure. */
function decideTap(row, action) {
  if (action === 'resend') {
    return row.resent ? { type: 'repeat' } : { type: 'resend', answer: row.answer || 'resend' };
  }
  if (action === 'courier') return row.answer ? { type: 'repeat' } : { type: 'courier', answer: 'courier' };
  if (action === 'no')      return row.answer ? { type: 'repeat' } : { type: 'not_needed', answer: 'not_needed' };
  if (action === 'decline') return row.closed ? { type: 'repeat' } : { type: 'decline' };
  if (action.startsWith('why_')) {
    const reason = action.slice(4);
    return row.reason ? { type: 'repeat' } : { type: 'reason', reason, awaitText: reason === 'other' };
  }
  return { type: 'repeat' };
}

/* The free replies inside the 24 hours the tap opens (no Meta review, no template fee). */
function replyFor(type, rowId, { reason = null } = {}) {
  switch (type) {
    case 'resend':
      return { text: 'تمام ✅\nهتكلمك واحدة من فريقنا قريب تأكد معاك العنوان والميعاد، وبعدها نبعتلك الطلب.' };
    case 'resend_late':
      return { text: 'وصلنا ✅ هيتواصل معاك حد من فريقنا قريب.' };
    case 'courier':
      return { interactive: {
        type: 'button',
        body: { text: 'آسفين جدًا على كده 🙏\nتحب نبعتلك الطلب تاني؟' },
        action: { buttons: [
          { type: 'reply', reply: { id: payload('resend', rowId), title: 'أيوه ابعتوه' } },
          { type: 'reply', reply: { id: payload('decline', rowId), title: 'لأ شكرًا' } },
        ] },
      } };
    case 'not_needed':
      return { interactive: {
        type: 'list',
        body: { text: 'تمام، ممكن تقولنا السبب؟ ده بيفرق معانا 🙏' },
        action: {
          button: 'اختار السبب',
          sections: [{ title: 'السبب', rows: Object.entries(REASONS).map(([k, title]) => ({ id: payload(`why_${k}`, rowId), title })) }],
        },
      } };
    case 'reason':
      return reason === 'other'
        ? { text: 'اكتبلنا السبب في رسالة هنا 🙏' }
        : { text: 'شكرًا لوقتك 🙏 ده هيساعدنا نحسّن خدمتنا.' };
    case 'decline':
      return { text: 'تمام، شكرًا لوقتك 🙏 وآسفين مرة تانية.' };
    case 'text':
      return { text: 'وصلتنا رسالتك 🙏 شكرًا لوقتك.' };
    default:
      return null;
  }
}

/* One line for the returns team's notes. */
function teamLine(kind, { reason = null, text = null } = {}) {
  const what = kind === 'resend' ? 'طلب يستلم الطلب تاني — اتبعت لموظفة التأكيد'
    : kind === 'courier' ? 'قال إن المندوب ماوصلوش'
    : kind === 'not_needed' ? 'مش محتاج الطلب'
    : kind === 'reason' ? `السبب: ${REASONS[reason] || reason}`
    : kind === 'decline' ? 'مش عايز يستلمه تاني'
    : `كتب: ${String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)}`;
  return `[واتساب] ${what}`;
}

/* ── storage ──────────────────────────────────────────────────────────────── */

const DDL = `
  ALTER TABLE whatsapp_settings
    ADD COLUMN IF NOT EXISTS returns_mode  VARCHAR(8) NOT NULL DEFAULT 'off',
    ADD COLUMN IF NOT EXISTS returns_since TIMESTAMPTZ;
  CREATE TABLE IF NOT EXISTS whatsapp_return_followup (
    id             SERIAL       PRIMARY KEY,
    business_id    INTEGER      NOT NULL,
    order_id       INTEGER      NOT NULL,
    phone          VARCHAR(20),
    is_test        BOOLEAN      NOT NULL DEFAULT false,
    state          VARCHAR(12)  NOT NULL DEFAULT 'pending',
    skip_reason    VARCHAR(20),
    send_at        TIMESTAMPTZ,
    sent_at        TIMESTAMPTZ,
    answer         VARCHAR(12),
    answered_at    TIMESTAMPTZ,
    reason         VARCHAR(12),
    reason_text    TEXT,
    awaiting_text  BOOLEAN      NOT NULL DEFAULT false,
    text_replied   BOOLEAN      NOT NULL DEFAULT false,
    resent         BOOLEAN      NOT NULL DEFAULT false,
    closed         BOOLEAN      NOT NULL DEFAULT false,
    last_error     TEXT,
    created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
  );
  CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_return_followup_order_uq ON whatsapp_return_followup (order_id) WHERE NOT is_test;
  CREATE INDEX IF NOT EXISTS whatsapp_return_followup_due_idx ON whatsapp_return_followup (state, send_at) WHERE state IN ('pending', 'sending');
  CREATE INDEX IF NOT EXISTS whatsapp_return_followup_phone_idx ON whatsapp_return_followup (business_id, phone, sent_at DESC);
`;

/* Loaded lazily (engine.js requires this module; orderStatus pulls half the app). */
let deps = {
  db:     () => pool,
  flows:  () => require('./flowStore'),
  store:  () => require('./db'),
  cloud:  () => require('./cloudApi'),
  assign: (orderId, businessId) => require('../../routes/webhooks').autoAssignOrder(orderId, businessId),
  media:  () => require('./mediaStore'),
  now:    () => new Date(),
};
function _setDepsForTests(over) { deps = { ...deps, ...over }; schemaP = Promise.resolve(true); }

const log  = (...a) => console.log('[whatsapp returns]', ...a);
const warn = (...a) => console.warn('[whatsapp returns]', ...a);
const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

let schemaP = null;
function ensureSchema() {
  if (!schemaP) {
    schemaP = deps.flows().ensureSchema()
      .then(() => deps.db().query(DDL))
      .then(() => true)
      .catch((err) => { schemaP = null; throw err; });
  }
  return schemaP;
}

async function getMode(businessId) {
  await ensureSchema();
  const { rows: [r] } = await deps.db().query(
    'SELECT returns_mode, returns_since FROM whatsapp_settings WHERE business_id = $1', [businessId]);
  return { mode: MODES.includes(r?.returns_mode) ? r.returns_mode : 'off', since: r?.returns_since || null };
}

/* ── finding the new returns ──────────────────────────────────────────────── */

/* The returns this business has not seen yet (any age inside MAX_AGE_DAYS). */
async function unseenReturns(businessId) {
  const { rows } = await deps.db().query(
    `SELECT o.id, o.business_id, o."FullName", o."Phone", o."ProductName", btrim(o."Status") AS status,
            COALESCE(o.is_lost_order, FALSE) AS is_lost_order
       FROM orders o
      WHERE o.business_id = $1 AND btrim(o."Status") = ANY($2::text[])
        AND COALESCE(o.shipped_at, o."createdAt" AT TIME ZONE 'UTC') > NOW() - ($3 || ' days')::interval
        AND NOT EXISTS (SELECT 1 FROM whatsapp_return_followup r WHERE r.order_id = o.id AND NOT r.is_test)
      ORDER BY o.id DESC LIMIT 1000`,
    [businessId, RETURN_STATUSES, String(MAX_AGE_DAYS)]);
  return rows;
}

async function insertRow(businessId, d, sendAt) {
  await deps.db().query(
    `INSERT INTO whatsapp_return_followup (business_id, order_id, phone, state, skip_reason, send_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (order_id) WHERE NOT is_test DO NOTHING`,
    [businessId, d.order.id, d.phone || null, d.skip ? 'skipped' : 'pending', d.skip, d.skip ? null : sendAt]);
}

/** Look for new returns and put them in the diary — to be messaged, or skipped with a reason. */
async function scan(businessId, { baseline = false } = {}) {
  await ensureSchema();
  if (baseline) {
    /* EVERY return already there, of any age, in one statement — one left out
       would be messaged on the next scan */
    const { rowCount } = await deps.db().query(
      `INSERT INTO whatsapp_return_followup (business_id, order_id, state, skip_reason)
       SELECT o.business_id, o.id, 'skipped', 'before_start' FROM orders o
        WHERE o.business_id = $1 AND btrim(o."Status") = ANY($2::text[])
       ON CONFLICT (order_id) WHERE NOT is_test DO NOTHING`, [businessId, RETURN_STATUSES]);
    return { found: rowCount, queued: 0 };
  }
  const orders = await unseenReturns(businessId);
  if (!orders.length) return { found: 0, queued: 0 };
  const { mode } = await getMode(businessId);
  const auto = await deps.flows().getAuto(businessId);
  const phones = [...new Set(orders.map((o) => whatsappNumber(o.Phone)).filter(Boolean))];
  let busy = new Set();
  let messaged = new Set();
  if (phones.length) {
    const { rows: b } = await deps.db().query(
      `SELECT DISTINCT "Phone" FROM orders
        WHERE business_id = $1 AND btrim("Status") = ANY($2::text[])
          AND "createdAt" > (NOW() AT TIME ZONE 'UTC') - INTERVAL '10 days'`,
      [businessId, BUSY_STATUSES]);
    busy = new Set(b.map((r) => whatsappNumber(r.Phone)).filter(Boolean));
    const { rows: m } = await deps.db().query(
      `SELECT DISTINCT phone FROM whatsapp_return_followup
        WHERE business_id = $1 AND NOT is_test AND state IN ('pending', 'sending', 'sent')
          AND COALESCE(sent_at, created_at) > NOW() - INTERVAL '30 days'`,
      [businessId]);
    messaged = new Set(m.map((r) => String(r.phone)));
  }
  const decided = decide({ orders, mode, testPhones: auto.test_phones || [], busy, messaged });
  const start = flow.outsideQuietHours(deps.now());
  let queued = 0;
  for (const d of decided) {
    const at = d.skip ? null : flow.addMin(start, Math.floor(queued / PER_MINUTE));
    await insertRow(businessId, d, at);
    if (!d.skip) queued += 1;
  }
  if (queued) log(`business ${businessId}: ${decided.length} new return(s) — ${queued} to message`);
  return { found: decided.length, queued };
}

/* ── sending ──────────────────────────────────────────────────────────────── */

async function setState(id, state, extra = {}) {
  const sets = ['state = $2', 'updated_at = NOW()'];
  const params = [id, state];
  for (const [k, v] of Object.entries(extra)) { params.push(v); sets.push(`${k} = $${params.length}`); }
  await deps.db().query(`UPDATE whatsapp_return_followup SET ${sets.join(', ')} WHERE id = $1`, params);
}

async function claimDue(now) {
  const { rows } = await deps.db().query(
    `UPDATE whatsapp_return_followup SET state = 'sending', updated_at = NOW()
      WHERE id IN (SELECT id FROM whatsapp_return_followup
                    WHERE state = 'pending' AND send_at <= $1
                    ORDER BY send_at, id LIMIT $2 FOR UPDATE SKIP LOCKED)
      RETURNING *`, [now, PER_MINUTE]);
  return rows;
}

async function loadOrder(businessId, orderId) {
  const { rows: [o] } = await deps.db().query(
    `SELECT id, business_id, "FullName", "Phone", "ProductName", btrim("Status") AS status, "AssignedTo"
       FROM orders WHERE id = $1 AND business_id = $2`, [orderId, businessId]);
  return o || null;
}

async function sendOne(r) {
  const now = deps.now();
  const { GraphError } = deps.cloud();
  const { mode } = await getMode(r.business_id);
  if (mode === 'off' && !r.is_test) { await setState(r.id, 'skipped', { skip_reason: 'switched_off' }); return 'switched_off'; }
  if ((now - new Date(r.send_at)) / 3600000 > LATE_HOURS) { await setState(r.id, 'skipped', { skip_reason: 'late' }); return 'late'; }
  const quiet = flow.outsideQuietHours(now);
  if (quiet.getTime() > now.getTime() && !r.is_test) { await setState(r.id, 'pending', { send_at: quiet }); return 'quiet'; }
  const order = await loadOrder(r.business_id, r.order_id);
  if (!order || (!r.is_test && !RETURN_STATUSES.includes(order.status))) {
    await setState(r.id, 'skipped', { skip_reason: 'moved' });
    return 'moved';
  }
  const auto = await deps.flows().getAuto(r.business_id);
  if (!r.is_test) {
    /* inside the account's daily limit, with room left for the day's new orders */
    const used = await deps.flows().customersMessaged24h(r.business_id);
    if (used >= flow.dailyLimits(auto.messaging_limit).recontact_live) {
      await setState(r.id, 'pending', { send_at: flow.addMin(now, 60) });
      return 'no_room';
    }
  }
  const built = templateComponents(order, r.id);
  if (!built.ok) { await setState(r.id, 'skipped', { skip_reason: built.reason }); return built.reason; }
  const settings = await deps.store().getSettings(r.business_id);
  try {
    const sent = await deps.cloud().sendTemplate(settings, { to: r.phone, name: TEMPLATE_NAME, language: LANGUAGE, components: built.components });
    await logOut(r, 'returned', TEMPLATE_NAME, sent, null);
    await setState(r.id, 'sent', { sent_at: now });
    log(`order #${r.order_id}: returned-parcel message sent${r.is_test ? ' (test)' : ''}`);
    return 'sent';
  } catch (e) {
    if (!(e instanceof GraphError)) throw e;
    await logOut(r, 'returned', TEMPLATE_NAME, null, e);
    await setState(r.id, 'failed', { last_error: `#${e.code ?? ''} ${e.metaMessage || e.message}`.slice(0, 500) });
    return 'send_failed';
  }
}

function logOut(r, kind, template, sent, error, payloadBody = null) {
  return deps.store().logOutbound({
    businessId: r.business_id, orderId: r.order_id, kind, phone: r.phone, template,
    waMessageId: sent?.message_id || null, status: sent ? 'sent' : 'failed',
    errorCode: Number.isInteger(error?.code) ? error.code : null, errorText: error?.metaMessage || error?.message || null,
    createdBy: 'whatsapp', payload: payloadBody,
  }).catch((e) => warn('message log:', e.message));
}

let running = false;
let ticks = 0;
/** One pass: look for new returns (every 5 minutes) and send what is due. Never throws. */
async function tick() {
  if (running) return { skipped: true };
  running = true;
  const out = { queued: 0, sent: 0 };
  try {
    await ensureSchema();
    if (ticks % 5 === 0) {
      const { rows: live } = await deps.db().query(
        `SELECT business_id FROM whatsapp_settings
          WHERE returns_mode IN ('test', 'on') AND phone_number_id IS NOT NULL AND access_token IS NOT NULL`);
      for (const b of live) {
        try { out.queued += (await scan(b.business_id)).queued; } catch (e) { warn(`scan ${b.business_id}:`, e.message); }
      }
    }
    ticks += 1;
    /* a crash mid-send leaves 'sending' — never sent twice: it is closed, not retried */
    await deps.db().query(
      `UPDATE whatsapp_return_followup SET state = 'failed', last_error = 'stuck', updated_at = NOW()
        WHERE state = 'sending' AND updated_at < NOW() - INTERVAL '10 minutes'`);
    for (const r of await claimDue(deps.now())) {
      try { if ((await sendOne(r)) === 'sent') out.sent += 1; } catch (e) {
        warn(`send #${r.order_id}:`, e.message);
        await setState(r.id, 'failed', { last_error: String(e.message).slice(0, 500) }).catch(() => {});
      }
    }
  } catch (e) {
    warn('tick:', e.message);
  } finally {
    running = false;
  }
  return out;
}

/* ── the customer answers ─────────────────────────────────────────────────── */

async function getRow(businessId, id) {
  const { rows: [r] } = await deps.db().query(
    'SELECT * FROM whatsapp_return_followup WHERE id = $1 AND business_id = $2', [id, businessId]);
  return r || null;
}

async function send(r, reply) {
  if (!reply) return;
  const { GraphError } = deps.cloud();
  const settings = await deps.store().getSettings(r.business_id);
  const body = reply.text || reply.interactive?.body?.text || '';
  try {
    const sent = reply.interactive
      ? await deps.cloud().sendInteractive(settings, { to: r.phone, interactive: reply.interactive })
      : await deps.cloud().sendText(settings, { to: r.phone, body: reply.text });
    await logOut(r, 'reply', null, sent, null, { body });
  } catch (e) {
    if (!(e instanceof GraphError)) throw e;
    await logOut(r, 'reply', null, null, e, { body });
  }
}

/* The returns team's row for this order: the customer's answer is appended to
   its notes; a resend also moves it to 'resend' (as their own button does),
   unless it is already closed. Never on a test row. */
async function noteForTeam(db, r, line, { resend = false } = {}) {
  if (r.is_test) return;
  await db.query(
    `UPDATE return_collections
        SET notes = CASE WHEN COALESCE(btrim(notes), '') = '' THEN $3 ELSE notes || E'\n' || $3 END,
            status = CASE WHEN $4 AND status NOT IN ('paid', 'refused', 'resend') THEN 'resend' ELSE status END,
            updated_at = NOW()
      WHERE order_id = $1 AND business_id = $2`,
    [r.order_id, r.business_id, line, resend === true]);
}

/* «عايز أستلم الطلب»: the order goes back to its confirmation agent, in one
   transaction with the returns team's row. False = it can't be resent anymore
   (somebody already did, or it moved) — the customer is still answered. */
async function resend(r) {
  if (r.is_test) return true;                                     // dry run: the order is never touched
  const client = await deps.db().connect();
  let updated = null;
  try {
    await client.query('BEGIN');
    const { rows: [o] } = await client.query(
      `SELECT id, btrim("Status") AS status, "AssignedTo", is_resend, resend_at
         FROM orders WHERE id = $1 AND business_id = $2 FOR UPDATE`, [r.order_id, r.business_id]);
    const already = o && o.is_resend && o.resend_at && r.sent_at && new Date(o.resend_at) >= new Date(r.sent_at);
    if (o && !already && RESENDABLE_ORDER_STATUSES.includes(o.status)) {
      updated = await resendOrder(client, { businessId: r.business_id, orderId: r.order_id, note: RESEND_NOTE, noteLine: RESEND_LINE });
      if (updated) await noteForTeam(client, r, teamLine('resend'), { resend: true });
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  if (!updated) return false;
  await deps.flows().showOnOrder(r.business_id, r.order_id, { tag: 'resend_wa' }).catch((e) => warn('tag:', e.message));
  const assigned = updated.AssignedTo ? null : await deps.assign(r.order_id, r.business_id);
  log(`order #${r.order_id}: customer asked for it again on WhatsApp → «جديد» with ${updated.AssignedTo || assigned?.AssignedTo || 'no present agent — unassigned'}`);
  return true;
}

async function handleTap(businessId, ev, parsed) {
  const r = await getRow(businessId, parsed.id);
  if (!r || String(r.phone) !== String(ev.from)) return { handled: false, why: 'not_their_row' };
  const d = decideTap(r, parsed.action);
  const db = deps.db();
  const now = deps.now();
  if (d.type === 'repeat') return { handled: true, type: 'repeat' };

  if (d.type === 'resend') {
    const ok = await resend(r);
    await setState(r.id, r.state, { answer: d.answer, answered_at: r.answered_at || now, resent: ok, closed: true });
    await send(r, replyFor(ok ? 'resend' : 'resend_late', r.id));
    log(`row ${r.id} (order #${r.order_id}): «عايز أستلم الطلب»${ok ? '' : ' — could not be resent (already resent / moved)'}${r.is_test ? ' (test)' : ''}`);
    return { handled: true, type: ok ? 'resend' : 'resend_late' };
  }
  if (d.type === 'courier' || d.type === 'not_needed') {
    await setState(r.id, r.state, { answer: d.answer, answered_at: now });
    if (!r.is_test) await noteForTeam(db, r, teamLine(d.type));
    await send(r, replyFor(d.type, r.id));
    return { handled: true, type: d.type };
  }
  if (d.type === 'reason') {
    await setState(r.id, r.state, { reason: d.reason, awaiting_text: d.awaitText, answer: r.answer || 'not_needed', answered_at: r.answered_at || now });
    if (!r.is_test && !d.awaitText) await noteForTeam(db, r, teamLine('reason', { reason: d.reason }));
    await send(r, replyFor('reason', r.id, { reason: d.reason }));
    return { handled: true, type: 'reason' };
  }
  if (d.type === 'decline') {
    await setState(r.id, r.state, { closed: true });
    if (!r.is_test) await noteForTeam(db, r, teamLine('decline'));
    await send(r, replyFor('decline', r.id));
    return { handled: true, type: 'decline' };
  }
  return { handled: false, why: 'unknown' };
}

/* The open conversation with this customer, if the free text is about OUR
   returns message: they replied to it, or it is the latest thing we sent them. */
async function openRowFor(businessId, ev) {
  const db = deps.db();
  if (ev.context_id) {
    const msg = await deps.store().messageByWamid(businessId, ev.context_id).catch(() => null);
    if (msg) {
      /* they replied to a message of ours: it is ours only if it belongs to a
         returns conversation (our template, or one of its replies) */
      if (!['returned', 'reply'].includes(msg.kind) || !msg.order_id) return null;
      const { rows: [r] } = await db.query(
        `SELECT * FROM whatsapp_return_followup WHERE business_id = $1 AND order_id = $2 AND phone = $3 AND state = 'sent'
          ORDER BY sent_at DESC LIMIT 1`, [businessId, msg.order_id, String(ev.from)]);
      return r || null;
    }
  }
  const { rows: [r] } = await db.query(
    `SELECT * FROM whatsapp_return_followup WHERE business_id = $1 AND phone = $2 AND state = 'sent'
        AND sent_at > NOW() - ($3 || ' hours')::interval
      ORDER BY sent_at DESC LIMIT 1`, [businessId, String(ev.from), String(OPEN_HOURS)]);
  if (!r) return null;
  /* a confirmation conversation that started after it is the newer one */
  const f = await deps.flows().latestByPhone(businessId, String(ev.from)).catch(() => null);
  if (f && new Date(f.created_at) > new Date(r.sent_at)) return null;
  return r;
}

async function handleText(r, ev) {
  const media = flow.mediaOf(ev.raw);
  const text = media ? `[${media.kind === 'audio' ? 'رسالة صوتية' : 'ملف'}]` : String(ev.reply ?? '').trim();
  if (!text) return { handled: true, type: 'empty' };
  if (media && !r.is_test) {
    await deps.media().enqueue({ businessId: r.business_id, orderId: r.order_id, waMessageId: ev.wa_message_id,
      kind: media.kind, mediaId: media.id, mime: media.mime, at: ev.at || null }).catch((e) => warn('media:', e.message));
  }
  const all = [r.reason_text, text].filter(Boolean).join('\n').slice(0, 1000);
  const extra = { reason_text: all, text_replied: true, awaiting_text: false };
  if (!r.answer) Object.assign(extra, { answer: 'wrote', answered_at: deps.now() });
  if (r.awaiting_text && !r.reason) extra.reason = 'other';
  await setState(r.id, r.state, extra);
  if (!r.is_test) {
    await noteForTeam(deps.db(), r, teamLine('text', { text }));
    await deps.flows().showOnOrder(r.business_id, r.order_id, { note: all }).catch(() => {});
  }
  if (!r.text_replied) await send(r, replyFor('text', r.id));
  return { handled: true, type: 'text' };
}

/** engine.handleInbound asks first: is this about a returned parcel? null = no. Never throws. */
async function handleInbound(businessId, ev) {
  try {
    if (ev.kind === 'button' && isPayload(ev.payload)) {
      const parsed = parsePayload(ev.payload);
      if (!parsed) return { handled: false, why: 'bad_payload' };
      await ensureSchema();
      return await handleTap(businessId, ev, parsed);
    }
    if (ev.kind === 'button') return null;                      // a confirmation button
    await ensureSchema();
    const r = await openRowFor(businessId, ev);
    if (!r) return null;
    if (ev.kind === 'reaction') return { handled: true, type: 'reaction' };
    if (ev.kind === 'text' && flow.isAutoReply(ev.reply)) return { handled: false, why: 'auto_reply' };
    return await handleText(r, ev);
  } catch (e) {
    warn('inbound failed:', e.message);
    return null;
  }
}

/* ── the owner's page ─────────────────────────────────────────────────────── */

/** Switch the returns message off / test / on. Leaving «off» marks every return already there as «before_start». */
async function setMode(businessId, mode, actor) {
  await ensureSchema();
  if (!MODES.includes(mode)) throw badRequest('وضع التشغيل مش معروف');
  const before = await getMode(businessId);
  const { rowCount } = await deps.db().query(
    `UPDATE whatsapp_settings
        SET returns_mode = $2::text,
            returns_since = CASE WHEN $2::text <> 'off' AND returns_mode = 'off' THEN NOW() ELSE returns_since END
      WHERE business_id = $1 AND phone_number_id IS NOT NULL AND access_token IS NOT NULL`, [businessId, mode]);
  if (!rowCount) throw badRequest('احفظ مفاتيح ميتا الأول');
  let baseline = null;
  if (mode !== 'off' && before.mode === 'off') baseline = await scan(businessId, { baseline: true });
  log(`mode ${before.mode} → ${mode} by ${actor}${baseline ? ` (${baseline.found} existing return(s) marked before_start)` : ''}`);
  return getMode(businessId);
}

/** «جرّب على رقمي»: the real message about a real returned order, to a test phone. A dry run. */
async function sendTest(businessId, phone) {
  await ensureSchema();
  const { rows: [o] } = await deps.db().query(
    `SELECT id FROM orders WHERE business_id = $1 AND btrim("Status") = ANY($2::text[])
        AND COALESCE(btrim("ProductName"), '') <> '' ORDER BY id DESC LIMIT 1`, [businessId, RETURN_STATUSES]);
  if (!o) throw badRequest('مفيش أوردر راجع نجرّب عليه');
  const { rows: [r] } = await deps.db().query(
    `INSERT INTO whatsapp_return_followup (business_id, order_id, phone, is_test, state, send_at)
     VALUES ($1, $2, $3, TRUE, 'sending', NOW()) RETURNING *`, [businessId, o.id, phone]);
  const result = await sendOne(r);
  if (result !== 'sent') {
    const { rows: [after] } = await deps.db().query('SELECT last_error FROM whatsapp_return_followup WHERE id = $1', [r.id]);
    throw badRequest(after?.last_error ? `الرسالة متبعتتش: ${after.last_error}` : `الرسالة متبعتتش (${result})`);
  }
  return { order_id: o.id };
}

/** What the owner sees: last 30 days, real rows only, + the latest 40. */
async function report(businessId) {
  await ensureSchema();
  const db = deps.db();
  const mode = await getMode(businessId);
  const { rows: [c] } = await db.query(
    `SELECT COUNT(*) FILTER (WHERE skip_reason IS DISTINCT FROM 'before_start')::int AS found,
            COUNT(*) FILTER (WHERE state = 'sent')::int                    AS sent,
            COUNT(*) FILTER (WHERE state IN ('pending', 'sending'))::int  AS waiting,
            COUNT(*) FILTER (WHERE state = 'failed')::int                  AS failed,
            COUNT(*) FILTER (WHERE answer IS NOT NULL)::int                AS answered,
            COUNT(*) FILTER (WHERE resent)::int                            AS resent,
            COUNT(*) FILTER (WHERE answer = 'courier')::int                AS courier,
            COUNT(*) FILTER (WHERE answer = 'not_needed')::int             AS not_needed,
            COUNT(*) FILTER (WHERE answer = 'wrote')::int                  AS wrote
       FROM whatsapp_return_followup
      WHERE business_id = $1 AND NOT is_test AND created_at > NOW() - INTERVAL '30 days'`, [businessId]);
  const { rows: skipped } = await db.query(
    `SELECT skip_reason AS key, COUNT(*)::int AS n FROM whatsapp_return_followup
      WHERE business_id = $1 AND NOT is_test AND state = 'skipped' AND skip_reason <> 'before_start'
        AND created_at > NOW() - INTERVAL '30 days' GROUP BY 1 ORDER BY 2 DESC`, [businessId]);
  const { rows: reasons } = await db.query(
    `SELECT reason AS key, COUNT(*)::int AS n FROM whatsapp_return_followup
      WHERE business_id = $1 AND NOT is_test AND reason IS NOT NULL
        AND created_at > NOW() - INTERVAL '30 days' GROUP BY 1 ORDER BY 2 DESC`, [businessId]);
  /* what became of the orders the customers asked for again */
  const { rows: outcome } = await db.query(
    `SELECT btrim(o."Status") AS status, COUNT(*)::int AS n
       FROM whatsapp_return_followup r JOIN orders o ON o.id = r.order_id
      WHERE r.business_id = $1 AND NOT r.is_test AND r.resent AND r.created_at > NOW() - INTERVAL '30 days'
      GROUP BY 1 ORDER BY 2 DESC`, [businessId]);
  const { rows: recent } = await db.query(
    `SELECT r.id, r.order_id, r.is_test, r.state, r.skip_reason, r.sent_at, r.answer, r.reason, r.reason_text, r.resent,
            o."FullName" AS name, o."ProductName" AS product, btrim(o."Status") AS order_status
       FROM whatsapp_return_followup r LEFT JOIN orders o ON o.id = r.order_id
      WHERE r.business_id = $1 AND (r.state <> 'skipped' OR r.is_test)
      ORDER BY COALESCE(r.sent_at, r.created_at) DESC, r.id DESC LIMIT 40`, [businessId]);
  return {
    mode: mode.mode, since: mode.since, counts: c, skipped, reasons, resend_outcome: outcome, recent,
    labels: { reasons: REASONS, answers: ANSWERS, skips: SKIPS },
  };
}

module.exports = {
  TEMPLATE_NAME, RETURN_STATUSES, REASONS, ANSWERS, SKIPS, MODES,
  parsePayload, isPayload, payload, templateComponents, decide, decideTap, replyFor, teamLine,
  ensureSchema, getMode, setMode, scan, tick, sendOne, handleInbound, sendTest, report, _setDepsForTests,
};
