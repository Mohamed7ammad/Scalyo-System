'use strict';

/* Unit tests for the WhatsApp confirmation engine (step 6). In-memory orders,
   diary and Meta — no database, no network.
   Run: npm test (from backend/)  or  node --test src/services/whatsapp/engine.test.js */

const test   = require('node:test');
const assert = require('node:assert/strict');

const pool = require('../../config/db');
pool.query = async () => ({ rows: [], rowCount: 0 });          // nothing here may reach a database

const engine = require('./engine');
const flow   = require('./flow');

class GraphError extends Error { constructor(code, msg) { super(msg); this.code = code; this.metaMessage = msg; } }

/* A tiny world: orders, the flow diary, Meta, the agents. */
function world({ mode = 'on', testPhones = [], quality = 'GREEN', split = false, half = false } = {}) {
  const w = {
    now: new Date('2026-11-25T12:00:00Z'),                      // 14:00 Cairo
    orders: new Map(), flows: new Map(), sentTemplates: [], sentTexts: [], logged: [], assigned: [], changes: [],
    metaFails: null, messages: new Map(), mode, shown: [], tagFails: false, tracks: {}, messaged24h: 0,
    media: [], mediaFails: null,
  };
  const HOLD = flow.HOLD_STATUS;
  w.addOrder = (id, over = {}) => {
    const o = { id, business_id: 1, FullName: 'منى عادل', Phone: '01001488462', ProductName: 'داش كام', quantity: 1,
      ProductPrice: '1210', City: 'الجيزة', Address: 'الدقي - شارع التحرير 12', Status: HOLD, DeliveryRate: 'بدون', AssignedTo: null, ...over };
    w.orders.set(id, o);
    return o;
  };
  const flows = {
    getAuto: async () => ({ auto_mode: w.mode, test_phones: testPhones, split_test: split, control_half: half, messaging_limit: w.tier, configured: true }),
    liveSettings: async (b) => (b || w.mode !== 'off' ? [{ business_id: 1, phone_number_id: '1', access_token: 't' }] : []),
    saveHealth: async (b, h) => { w.health = h; if (h.limit) w.tier = h.limit; },
    customersMessaged24h: async () => w.messaged24h,
    confirmedNowWeak: async () => [...w.flows.values()].filter((f) => {
      const o = w.orders.get(f.order_id);
      return f.outcome === 'confirmed' && o && o.Status === 'تم التأكيد' && o.confirmed_via === 'whatsapp' && flow.isWeak(o);
    }),
    enroll: async ({ orderId, businessId, phone, variant, sendAt, isTest, kind = 'new' }) => {
      if (w.flows.has(orderId)) return null;
      const f = { order_id: orderId, business_id: businessId, phone, variant, is_test: isTest, kind, state: 'pending', send_at: sendAt,
        reminders_done: 0, messages_sent: 0, customer_replied: false, text_replied: false, tag: null, outcome: null, customer_text: null };
      w.flows.set(orderId, f);
      return f;
    },
    getByOrder: async (b, id) => w.flows.get(id) || null,
    latestByPhone: async (b, phone) => [...w.flows.values()].filter((f) => f.phone === phone).pop() || null,
    claimDueSends: async (now) => [...w.flows.values()].filter((f) => f.state === 'pending' && f.send_at <= now).map((f) => { f.state = 'sending'; return f; }),
    markSent: async (id, s) => Object.assign(w.flows.get(id), { state: 'waiting', sent_at: s.sentAt, hold_until: s.holdUntil,
      reminder1_at: s.reminder1At, reminder2_at: s.reminder2At, messages_sent: w.flows.get(id).messages_sent + 1 }),
    markRecontactSent: async (id, sentAt) => Object.assign(w.flows.get(id), { state: 'released', sent_at: sentAt, released_at: sentAt,
      release_reason: 'recontact', messages_sent: w.flows.get(id).messages_sent + 1 }),
    markReleased: async (id, reason, error) => { const f = w.flows.get(id); if (!f) return null;
      if (f.state !== 'done') f.state = 'released'; f.release_reason = f.release_reason || reason; f.last_error = error || f.last_error; return f; },
    dueReleases: async (now) => [...w.flows.values()].filter((f) => (f.state === 'waiting' && f.hold_until <= now)
      || (f.state === 'pending' && f.send_at <= new Date(now.getTime() - 60 * 60000))),
    dueReminders: async (now, n) => [...w.flows.values()].filter((f) => f.reminders_done === n - 1 && f.sent_at
      && ['waiting', 'released'].includes(f.state) && !f.customer_replied && (n === 1 ? f.reminder1_at : f.reminder2_at) <= now),
    markReminder: async (id, n, sent) => { const f = w.flows.get(id); if (f.reminders_done !== n - 1) return false;
      f.reminders_done = n; if (sent) f.messages_sent += 1; return true; },
    markReply: async (id, r) => { const f = w.flows.get(id); f.customer_replied = true; if (r.done) f.state = 'done';
      if (r.outcome) { f.outcome = r.outcome; f.outcome_at = w.now; } if (r.tag) f.tag = r.tag; if (r.text) f.customer_text = [f.customer_text, r.text].filter(Boolean).join('\n');
      if (r.textReplied) f.text_replied = true; return f; },
    strandedHeldOrders: async () => [],
    ensureOrdersColumn: async () => true,
    setAddress: async (b, id, { address, expected, statuses }) => { const o = w.orders.get(id);
      if (String(o.Address ?? '').trim() !== String(expected ?? '').trim() || !statuses.includes(o.Status)) return false;
      o.Address = address; return true; },
    keepAddressBefore: async (id, before) => { const f = w.flows.get(id); if (f.address_before == null) f.address_before = before; },
    showOnOrder: async (b, id, v) => { const o = w.orders.get(id); if (w.tagFails) throw new Error('orders is locked');
      w.shown.push({ id, ...v, statusThen: o.Status, holderThen: o.AssignedTo });
      if (v.tag) o.wa_tag = v.tag; if (v.note) o.wa_note = v.note; return true; },
  };
  const cloud = {
    GraphError,
    sendTemplate: async (settings, m) => { if (w.metaFails) throw w.metaFails; w.sentTemplates.push(m); return { message_id: `wamid.T${w.sentTemplates.length}` }; },
    sendText: async (settings, m) => { w.sentTexts.push(m); return { message_id: `wamid.X${w.sentTexts.length}` }; },
    checkPhoneNumber: async () => { if (w.metaFails) throw w.metaFails; return { quality_rating: w.metaQuality || 'GREEN' }; },
    messagingLimit: async () => w.metaTier || null,
    fetchMedia: async (settings, id) => { if (w.mediaFails) throw w.mediaFails; return { mime: 'audio/ogg', size: 4, bytes: Buffer.from(`F${id}`) }; },
  };
  const store = {
    getSettings: async () => ({ phone_number_id: '1', access_token: 't', quality_rating: quality }),
    logOutbound: async (m) => { w.logged.push(m); if (m.waMessageId) w.messages.set(m.waMessageId, { order_id: m.orderId, kind: m.kind, error_code: m.errorCode }); },
    messageByWamid: async (b, id) => w.messages.get(id) || null,
  };
  const orderStatus = {
    loadOrder: async (b, id) => { const o = w.orders.get(id); return o ? { row: { ...o }, status: o.Status } : null; },
    changeStatus: async ({ orderId, from, to, fields = {}, actor, effects }) => {
      const o = w.orders.get(orderId);
      if (!o) return { ok: false, code: 'NOT_FOUND' };
      if (w.raceOnce) { const r = w.raceOnce; w.raceOnce = null; r(o); }
      if (String(o.Status).trim() !== String(from).trim()) return { ok: false, code: 'STATUS_CONFLICT' };
      Object.assign(o, fields, { Status: to });
      w.changes.push({ orderId, from, to, fields, actor, effects });
      return { ok: true, order: o };
    },
  };
  const media = {
    enqueue: async (m) => { if (w.media.some((x) => x.waMessageId === m.waMessageId)) return false;
      w.media.push({ ...m, id: w.media.length + 1, business_id: m.businessId, order_id: m.orderId, media_id: m.mediaId, status: 'pending', attempts: 0 }); return true; },
    claimPending: async () => w.media.filter((m) => m.status === 'pending' && m.attempts < 5).map((m) => { m.attempts += 1; return m; }),
    saveBytes: async (id, f) => Object.assign(w.media.find((m) => m.id === id), { status: 'done', bytes: f.bytes, mime: f.mime }),
    markFailed: async (id, error, o = {}) => { const m = w.media.find((x) => x.id === id); m.last_error = error; if (o.final || m.attempts >= 5) m.status = 'failed'; },
  };
  engine._setDepsForTests({
    media: () => media,
    returns: () => ({ handleInbound: async () => null }),   // returned-parcel conversations: returns.test.js
    flows: () => flows, cloud: () => cloud, store: () => store, orderStatus: () => orderStatus,
    assign: async (orderId) => { const o = w.orders.get(orderId); o.AssignedTo = 'agent@test'; w.assigned.push(orderId); return o; },
    brandOf: async () => 'Product Pulse', now: () => w.now,
    trackOf: async (b, email) => w.tracks[email] || 'confirmation',
    otherOrders: async (b, orderId) => (w.others && w.others[orderId]) || 0,
    chatWriters: async (b, phone) => { if (w.writersFail) throw new Error('db down'); return (w.writers && w.writers[phone]) || []; },
    staffWroteAt: async (b, phone) => { if (w.staffFails) throw new Error('db down'); return (w.staffWrote && w.staffWrote[phone]) || null; },
  });
  w.advance = (min) => { w.now = new Date(w.now.getTime() + min * 60000); };
  w.tap = (action, orderId, from = '201001488462') => engine.handleInbound(1, { kind: 'button', payload: `wa1:${action}:${orderId}`, from, reply: action });
  w.hold = async (id, over) => { const o = w.addOrder(id, over); await engine.enrollNewOrder(o, { phone: '201001488462', isTest: false, split }); return o; };
  w.sendNow = async () => { w.advance(5); return engine.tick(); };
  w.text = (reply, from = '201001488462', over = {}) => engine.handleInbound(1, { kind: 'text', from, reply, wa_message_id: `wamid.IN${Math.random()}`, ...over });
  w.voice = (n, from = '201001488462') => engine.handleInbound(1, { kind: 'other', from, reply: '[audio]', wa_message_id: `wamid.V${n}`,
    raw: { type: 'audio', audio: { id: `media-${n}`, mime_type: 'audio/ogg; codecs=opus', voice: true } } });
  /* an OLD «لا يرد» order with its agent, queued by the owner for one message */
  w.recontact = async (id, over) => {
    const o = w.addOrder(id, { Status: 'لا يرد', AssignedTo: 'agent@test', ...over });
    await flows.enroll({ orderId: id, businessId: 1, phone: '201001488462', variant: 'A', sendAt: w.now, isTest: false, kind: 'recontact' });
    return o;
  };
  return w;
}

/* ── a new order ──────────────────────────────────────────────────────────── */

test('switched off (the default) → no order is ever held', async () => {
  world({ mode: 'off' });
  assert.equal(await engine.planForNewOrder(1, '01001488462'), null);
});

test('test mode holds ONLY the numbers on the owner\'s list', async () => {
  world({ mode: 'test', testPhones: ['201015718100'] });
  assert.equal(await engine.planForNewOrder(1, '01001488462'), null, 'a real customer is untouched');
  assert.deepEqual(await engine.planForNewOrder(1, '0101 571 8100'), { phone: '201015718100', isTest: true, split: false, holdStatus: 'بانتظار واتساب' });
});

test('on → every Egyptian mobile; a landline / broken number goes to the agents as always', async () => {
  world({ mode: 'on' });
  assert.equal((await engine.planForNewOrder(1, '+201001488462')).phone, '201001488462');
  assert.equal(await engine.planForNewOrder(1, '0233334444'), null);
  assert.equal(await engine.planForNewOrder(1, ''), null);
});

/* ── the worker ───────────────────────────────────────────────────────────── */

test('message after 5 minutes, then the order is held 30 minutes and released to an agent', async () => {
  const w = world();
  await w.hold(10);
  assert.deepEqual(await engine.tick(), { sent: 0, released: 0, reminders: 0, rescued: 0 }, 'nothing before 5 minutes');
  w.advance(5);
  assert.equal((await engine.tick()).sent, 1);
  assert.equal(w.sentTemplates[0].name, 'order_confirm_v1');
  assert.equal(w.sentTemplates[0].to, '201001488462');
  assert.deepEqual(w.sentTemplates[0].components[0].parameters.map((p) => p.text), ['منى عادل', 'داش كام', '1', '1,210', 'الجيزة، الدقي - شارع التحرير 12']);
  assert.equal(w.orders.get(10).Status, 'بانتظار واتساب');
  w.advance(29);
  assert.equal((await engine.tick()).released, 0, 'still held at 29 minutes');
  w.advance(1);
  assert.equal((await engine.tick()).released, 1);
  assert.equal(w.orders.get(10).Status, 'جديد');
  assert.equal(w.orders.get(10).AssignedTo, 'agent@test', 'assigned like any fresh order');
  assert.equal(w.flows.get(10).release_reason, 'timeout');
  assert.equal((await engine.tick()).sent, 0, 'never sent twice');
  assert.equal(w.sentTemplates.length, 1);
});

test('Meta refuses the send → the order goes to the agents at once, nothing is lost', async () => {
  const w = world();
  await w.hold(11);
  w.metaFails = new GraphError(132001, 'Template name does not exist');
  await w.sendNow();
  assert.equal(w.orders.get(11).Status, 'جديد');
  assert.equal(w.orders.get(11).AssignedTo, 'agent@test');
  assert.equal(w.flows.get(11).release_reason, 'send_failed');
  assert.equal(w.logged[0].status, 'failed');
});

test('an order with no amount is not messaged — released; one an admin already moved is left alone', async () => {
  const w = world();
  await w.hold(12, { ProductPrice: '' });
  await w.hold(13);
  w.orders.get(13).Status = 'تم الرفض';                          // an admin handled it during the 5 minutes
  await w.sendNow();
  assert.equal(w.sentTemplates.length, 0);
  assert.equal(w.orders.get(12).Status, 'جديد');
  assert.equal(w.flows.get(12).release_reason, 'no_amount');
  assert.equal(w.orders.get(13).Status, 'تم الرفض', 'untouched');
  assert.deepEqual(w.assigned, [12]);
});

test('worker was down for an hour → the late message is NOT sent; the order goes to the agents', async () => {
  const w = world();
  await w.hold(14);
  w.advance(5 + 50);
  await engine.tick();
  assert.equal(w.sentTemplates.length, 0);
  assert.equal(w.orders.get(14).Status, 'جديد');
  assert.equal(w.flows.get(14).release_reason, 'late');
});

test('switched off while orders wait → they are released, not messaged', async () => {
  const w = world();
  await w.hold(15);
  w.mode = 'off';
  await w.sendNow();
  assert.equal(w.sentTemplates.length, 0);
  assert.equal(w.orders.get(15).Status, 'جديد');
});

test('Meta reports the number has no WhatsApp → released without waiting the 30 minutes', async () => {
  const w = world();
  await w.hold(16);
  await w.sendNow();
  w.messages.get('wamid.T1').error_code = 131026;
  assert.equal(await engine.handleFailedStatus(1, 'wamid.T1'), true);
  assert.equal(w.orders.get(16).Status, 'جديد');
  assert.equal(w.flows.get(16).release_reason, 'no_whatsapp');
  assert.equal(await engine.handleFailedStatus(1, 'wamid.T1'), false, 'only once');
});

/* ── the customer taps ────────────────────────────────────────────────────── */

test('«تأكيد الطلب» while held → «تم التأكيد», holder «واتساب», no commission, thank-you sent', async () => {
  const w = world();
  await w.hold(20);
  await w.sendNow();
  assert.deepEqual(await w.tap('confirm', 20), { handled: true, type: 'confirm' });
  const o = w.orders.get(20);
  assert.equal(o.Status, 'تم التأكيد');
  assert.equal(o.confirmed_via, 'whatsapp');
  assert.equal(o.AssignedTo, null);
  assert.deepEqual(w.changes[0].effects, { commission: false });
  assert.equal(w.changes[0].actor.label, 'whatsapp');
  assert.deepEqual(w.assigned, [], 'never reached an agent');
  assert.match(w.sentTexts[0].body, /^تم تأكيد طلبك ✅/);
  assert.match(w.sentTexts[0].body, /Product Pulse/);
  assert.equal(w.flows.get(20).state, 'done');
  w.advance(200);
  assert.deepEqual(await engine.tick(), { sent: 0, released: 0, reminders: 0, rescued: 0 }, 'no release, no reminder after a confirmation');
});

test('tap «تأكيد» after the order reached an agent who has not answered it → WhatsApp confirms, order leaves her', async () => {
  const w = world();
  await w.hold(21);
  await w.sendNow();
  w.advance(30); await engine.tick();
  assert.equal(w.orders.get(21).AssignedTo, 'agent@test');
  w.orders.get(21).Status = 'لا يرد';                            // she called, no answer
  await w.tap('confirm', 21);
  assert.equal(w.orders.get(21).Status, 'تم التأكيد');
  assert.equal(w.orders.get(21).AssignedTo, null);
  assert.equal(w.changes.at(-1).from, 'لا يرد');
});

test('a «ضعيف» customer taps «تأكيد» → NOT confirmed: straight to an agent, tagged for the deposit', async () => {
  const w = world();
  await w.hold(22, { DeliveryRate: 'ضعيف' });
  await w.sendNow();
  assert.equal((await w.tap('confirm', 22)).type, 'deposit_needed');
  assert.equal(w.orders.get(22).Status, 'جديد');
  assert.equal(w.orders.get(22).AssignedTo, 'agent@test');
  assert.equal(w.orders.get(22).confirmed_via, undefined);
  assert.equal(w.flows.get(22).tag, 'deposit');
  assert.equal(w.orders.get(22).wa_tag, 'deposit', 'the agent sees it on the order');
  assert.match(w.sentTexts[0].body, /استلمنا تأكيدك/);
});

test('«إلغاء الطلب» never cancels — the order goes to an agent now, tagged «عايز يلغي»', async () => {
  const w = world();
  await w.hold(23);
  await w.sendNow();
  assert.equal((await w.tap('cancel', 23)).type, 'cancel_requested');
  assert.equal(w.orders.get(23).Status, 'جديد');
  assert.equal(w.orders.get(23).AssignedTo, 'agent@test');
  assert.equal(flow.TAGS[w.flows.get(23).tag], 'عايز يلغي');
  assert.equal(w.orders.get(23).wa_tag, 'cancel');
  assert.deepEqual([w.shown[0].statusThen, w.shown[0].holderThen], ['بانتظار واتساب', null], 'tagged before any agent holds it');
  assert.match(w.sentTexts[0].body, /وصلنا طلب الإلغاء/);
  await w.tap('cancel', 23);
  assert.equal(w.sentTexts.length, 1, 'tapping again gets no second answer');
});

test('«طلب الدعم» on an order already with an agent only tags it', async () => {
  const w = world();
  await w.hold(24);
  await w.sendNow();
  w.advance(30); await engine.tick();
  const before = w.changes.length;
  assert.equal((await w.tap('support', 24)).type, 'support_requested');
  assert.equal(w.changes.length, before, 'no status change');
  assert.equal(w.flows.get(24).tag, 'support');
  assert.equal(w.orders.get(24).wa_tag, 'support');
  assert.equal(w.orders.get(24).AssignedTo, 'agent@test', 'still hers');
});

test('a customer who confirms gets no tag; a failing tag write never stops the order', async () => {
  const w = world();
  await w.hold(40);
  await w.sendNow();
  await w.tap('confirm', 40);
  assert.equal(w.orders.get(40).wa_tag, undefined);
  assert.equal(w.shown.length, 0);

  await w.hold(41);
  w.advance(5); await engine.tick();
  w.tagFails = true;
  assert.equal((await w.tap('cancel', 41)).type, 'cancel_requested');
  assert.equal(w.orders.get(41).Status, 'جديد', 'released to an agent all the same');
  assert.equal(w.orders.get(41).AssignedTo, 'agent@test');
  assert.equal(w.flows.get(41).tag, 'cancel', 'and the diary still knows');
});

test('an agent confirms in the same second as the tap → compare-and-set keeps hers', async () => {
  const w = world();
  await w.hold(25);
  await w.sendNow();
  w.advance(30); await engine.tick();
  w.raceOnce = (o) => { o.Status = 'تم التأكيد'; };              // she wins the race
  assert.deepEqual(await w.tap('confirm', 25), { handled: true, type: 'already_confirmed' });
  assert.equal(w.orders.get(25).AssignedTo, 'agent@test', 'the order stays hers — and so does the commission');
  assert.equal(w.orders.get(25).confirmed_via, undefined);
  assert.match(w.sentTexts[0].body, /متأكد عندنا بالفعل/);
});

test('a tap on an order an agent rejected changes nothing — it only tells the team', async () => {
  const w = world();
  await w.hold(26);
  await w.sendNow();
  w.advance(30); await engine.tick();
  w.orders.get(26).Status = 'تم الرفض';
  const before = w.changes.length;
  assert.equal((await w.tap('confirm', 26)).type, 'closed_interest');
  assert.equal(w.orders.get(26).Status, 'تم الرفض');
  assert.equal(w.changes.length, before);
  assert.equal(flow.TAGS[w.flows.get(26).tag], 'داس «تأكيد» بعد ما الأوردر اتقفل');
  assert.equal(w.orders.get(26).wa_tag, 'confirm_after_close');
});

test('a payload for somebody else\'s order, or an unknown one, is ignored', async () => {
  const w = world();
  await w.hold(27);
  await w.sendNow();
  assert.deepEqual(await w.tap('confirm', 27, '201112223334'), { handled: false, why: 'not_their_order' });
  assert.deepEqual(await w.tap('confirm', 999), { handled: false, why: 'not_their_order' });
  assert.equal(w.orders.get(27).Status, 'بانتظار واتساب');
});

test('the customer writes instead of tapping → «طلب الدعم», text kept, one acknowledgement', async () => {
  const w = world();
  await w.hold(28);
  await w.sendNow();
  await engine.handleInbound(1, { kind: 'text', from: '201001488462', reply: 'عايز أغيّر العنوان' });
  await engine.handleInbound(1, { kind: 'text', from: '201001488462', reply: 'شارع 9' });
  assert.equal(w.orders.get(28).Status, 'جديد');
  assert.equal(w.orders.get(28).AssignedTo, 'agent@test');
  assert.equal(w.flows.get(28).tag, 'support');
  assert.equal(w.flows.get(28).customer_text, 'عايز أغيّر العنوان\nشارع 9');
  assert.equal(w.orders.get(28).wa_tag, 'support');
  assert.equal(w.orders.get(28).wa_note, 'عايز أغيّر العنوان\nشارع 9', 'her words are on the order for the agent');
  assert.equal(w.sentTexts.length, 1);
  assert.deepEqual(await engine.handleInbound(1, { kind: 'text', from: '201999999999', reply: 'hi' }), { handled: false, why: 'no_flow' });
});

test('in the middle of a conversation with one of our people the automatic «وصلتنا رسالتك» stays quiet', async () => {
  const w = world();
  await w.hold(281);
  await w.sendNow();
  w.staffWrote = { 201001488462: new Date(w.now.getTime() - 5 * 60000) };     // she asked for the address 5 minutes ago
  await w.text('82 ش ترسا الهرم برج الزمردة');
  assert.equal(w.sentTexts.length, 0, 'no «هيرد عليك حد» right after she wrote');
  assert.equal(w.orders.get(281).wa_note, '82 ش ترسا الهرم برج الزمردة', 'the answer is still kept on the order');
  assert.equal(w.orders.get(281).Status, 'جديد', 'and the order still reaches an agent');
  await w.text('الدور التالت');
  assert.equal(w.sentTexts.length, 0, 'still one acknowledgement at most');

  const old = world();                                                        // she wrote two hours ago: the customer is alone again
  await old.hold(282);
  await old.sendNow();
  old.staffWrote = { 201001488462: new Date(old.now.getTime() - 120 * 60000) };
  await old.text('عايز أعرف الطلب هيوصل إمتى');
  assert.equal(old.sentTexts.length, 1);

  const down = world();                                                       // cannot tell → the acknowledgement goes as before
  await down.hold(283);
  await down.sendNow();
  down.staffFails = true;
  await down.text('عايز أعرف الطلب هيوصل إمتى');
  assert.equal(down.sentTexts.length, 1);
});

/* ── the customer writes the address we asked for ─────────────────────────── */

const ADDRESS = '82 ش ترسا الكوم الاخضر برج الزمردة';
/* a held order with a thin address whose customer tapped «تأكيد»: now «جديد» with agent@test, tagged «العنوان ناقص» */
async function thin(w, id, over = {}) {
  await w.hold(id, { City: 'الجيزة', Address: 'هرم', ...over });
  await w.sendNow();
  assert.equal((await w.tap('confirm', id)).type, 'agent_needed');
  assert.equal(w.orders.get(id).wa_tag, 'address');
  return w.orders.get(id);
}

test('a thin address: we ask for it ourselves; the customer writes it → in the order, confirmed «واتساب», no commission', async () => {
  const w = world();
  const o = await thin(w, 300);
  assert.match(w.sentTexts.at(-1).body, /اكتبلنا هنا العنوان بالتفصيل/, 'the tap is answered with the question, not «هيتواصل معاك حد»');
  assert.equal(o.Status, 'جديد');
  assert.deepEqual(await w.text(ADDRESS), { handled: true, type: 'address_confirmed' });
  assert.equal(o.Address, `هرم - ${ADDRESS}`, 'what the box held stays in front of the customer’s words');
  assert.equal(o.Status, 'تم التأكيد');
  assert.equal(o.AssignedTo, null);
  assert.equal(o.confirmed_via, 'whatsapp');
  assert.deepEqual(w.changes.at(-1).effects, { commission: false });
  assert.equal(w.changes.at(-1).actor.label, 'whatsapp');
  const f = w.flows.get(300);
  assert.equal(f.outcome, 'confirmed');
  assert.equal(f.state, 'done');
  assert.equal(f.tag, 'address_done');
  assert.equal(f.address_before, 'هرم', 'the old address is kept in the diary too');
  assert.equal(o.wa_tag, 'address_done');
  assert.equal(o.wa_note, ADDRESS);
  assert.match(w.sentTexts.at(-1).body, /تم تأكيد طلبك/);
});

test('the address already says what the box held → the customer’s words alone', async () => {
  const w = world();
  const o = await thin(w, 301);
  await w.text('82 ش ترسا هرم برج الزمردة الدور التالت');
  assert.equal(o.Address, '82 ش ترسا هرم برج الزمردة الدور التالت');
  assert.equal(o.Status, 'تم التأكيد');
});

test('the order’s HOLDER asked for the address in the chat → it lands in the box, she confirms and the commission is hers', async () => {
  const w = world();
  const o = await thin(w, 302);
  w.writers = { 201001488462: ['agent@test'] };
  w.staffWrote = { 201001488462: new Date(w.now.getTime() - 2 * 60000) };
  const texts = w.sentTexts.length;
  const changes = w.changes.length;
  assert.deepEqual(await w.text(ADDRESS), { handled: true, type: 'address_kept' });
  assert.equal(o.Address, `هرم - ${ADDRESS}`);
  assert.equal(o.Status, 'جديد', 'not confirmed by the system');
  assert.equal(o.AssignedTo, 'agent@test');
  assert.equal(o.confirmed_via, undefined);
  assert.equal(w.changes.length, changes, 'no status change at all');
  assert.equal(o.wa_tag, 'address_in');
  assert.equal(w.flows.get(302).tag, 'address_in');
  assert.equal(w.flows.get(302).outcome, 'agent_needed');
  assert.equal(w.sentTexts.length, texts, 'she is in the conversation: nothing automatic is said');
});

test('the OWNER asked for the address (not the holder) → no agent worked on it: the system confirms', async () => {
  const w = world();
  const o = await thin(w, 303);
  w.writers = { 201001488462: ['owner@test'] };
  w.staffWrote = { 201001488462: new Date(w.now.getTime() - 60000) };
  assert.equal((await w.text(ADDRESS)).type, 'address_confirmed');
  assert.equal(o.Status, 'تم التأكيد');
  assert.equal(o.confirmed_via, 'whatsapp');
});

test('we cannot tell who wrote to the customer → the address is kept and a person finishes', async () => {
  const w = world();
  const o = await thin(w, 304);
  w.writersFail = true;
  assert.equal((await w.text(ADDRESS)).type, 'address_kept');
  assert.equal(o.Status, 'جديد');
  assert.equal(o.Address, `هرم - ${ADDRESS}`);
  assert.equal(o.wa_tag, 'address_in');
  assert.match(w.sentTexts.at(-1).body, /وصلنا العنوان/);
});

test('an answer that is not an address stays a message for the agent; the address box is not touched', async () => {
  const w = world();
  const o = await thin(w, 305);
  for (const said of ['هو الطلب هيوصل امتى', 'عايز أغير العنوان', 'الدور التالت', 'خلي الطلب 2 بس', 'رقمي التاني 01012345678 شارع النصر']) {
    assert.deepEqual(await w.text(said), { handled: true, type: 'text' }, said);
  }
  assert.equal(o.Address, 'هرم');
  assert.equal(o.Status, 'جديد');
  assert.equal(o.AssignedTo, 'agent@test');
  assert.equal(o.wa_tag, 'address', 'still waiting for the address');
  assert.equal((await w.text(ADDRESS)).type, 'address_confirmed', 'and when it does come, it is taken');
});

test('the address arrives but another guard stops the confirmation → the address is in, a person finishes', async () => {
  const dup = world();
  const o = await thin(dup, 306);
  dup.others = { 306: 1 };                                          // a second order appeared meanwhile
  assert.equal((await dup.text(ADDRESS)).type, 'address_kept');
  assert.equal(o.Address, `هرم - ${ADDRESS}`);
  assert.equal(o.Status, 'جديد');
  assert.equal(o.AssignedTo, 'agent@test');
  assert.equal(o.wa_tag, 'dup');
  assert.match(dup.sentTexts.at(-1).body, /وصلنا العنوان/);

  const weak = world();
  const p = await thin(weak, 307);
  p.DeliveryRate = 'ضعيف';                                          // the rating arrived after the tap
  assert.equal((await weak.text(ADDRESS)).type, 'address_kept');
  assert.equal(p.Status, 'جديد');
  assert.equal(p.wa_tag, 'deposit');
  assert.equal(weak.flows.get(307).outcome, 'deposit_needed');

  const nocity = world();
  const q = await thin(nocity, 308, { City: '' });
  assert.equal((await nocity.text(ADDRESS)).type, 'address_kept');
  assert.equal(q.Status, 'جديد');
  assert.equal(q.wa_tag, 'address', 'the governorate is still missing');
});

test('the agent completed the address first → the customer’s message does not overwrite her work', async () => {
  const w = world();
  const o = await thin(w, 309);
  o.Address = 'الهرم - شارع ترسا عمارة 82';
  assert.deepEqual(await w.text(ADDRESS), { handled: true, type: 'text' });
  assert.equal(o.Address, 'الهرم - شارع ترسا عمارة 82');
  assert.equal(o.Status, 'جديد');

  const done = world();                                             // or she already settled the order
  const p = await thin(done, 310);
  p.Status = 'تم الرفض';
  assert.equal((await done.text(ADDRESS)).type, 'text');
  assert.equal(p.Address, 'هرم');
  assert.equal(p.Status, 'تم الرفض');
});

test('she called, «لا يرد», then the address comes → confirmed from there; a request AFTER it reopens the order', async () => {
  const w = world();
  const o = await thin(w, 311);
  o.Status = 'لا يرد';
  assert.equal((await w.text(ADDRESS)).type, 'address_confirmed');
  assert.equal(o.Status, 'تم التأكيد');
  await w.text('شكرا');
  assert.equal(o.Status, 'تم التأكيد', 'a thank-you changes nothing');
  await w.text('عايز أغير اللون للأسود');
  assert.equal(o.Status, 'جديد', 'it must not ship before somebody reads this');
  assert.equal(o.AssignedTo, 'agent@test');
  assert.equal(o.wa_tag, 'support');
});

test('an order that was never stopped for its address: an address-like message is an ordinary message', async () => {
  const w = world();
  await w.hold(312);
  await w.sendNow();
  assert.deepEqual(await w.text(ADDRESS), { handled: true, type: 'text' });
  assert.equal(w.orders.get(312).Address, 'الدقي - شارع التحرير 12');
  assert.equal(w.orders.get(312).wa_tag, 'support');
});

/* ── reminders ────────────────────────────────────────────────────────────── */

test('reminders: +2 h and next day, only while the order is open and the customer silent', async () => {
  const w = world();
  await w.hold(30);
  await w.sendNow();                                              // 14:05 Cairo
  w.advance(30); await engine.tick();                             // released to an agent
  w.advance(89);
  assert.equal((await engine.tick()).reminders, 0, 'not before 2 hours');
  w.advance(1);
  assert.equal((await engine.tick()).reminders, 1);
  assert.equal(w.sentTemplates[1].name, 'order_confirm_reminder_v1');
  assert.deepEqual(w.sentTemplates[1].components[0].parameters.map((p) => p.text), ['منى عادل', 'داش كام', '1,210']);
  w.advance(22 * 60);                                             // next day 14:05
  assert.equal((await engine.tick()).reminders, 1);
  w.advance(24 * 60);
  assert.equal((await engine.tick()).reminders, 0, 'three messages at most');
  assert.equal(w.sentTemplates.length, 3);
});

test('no reminder once an agent settled the order, or the customer answered', async () => {
  const w = world();
  await w.hold(31); await w.hold(32);
  await w.sendNow();
  w.advance(30); await engine.tick();
  w.orders.get(31).Status = 'تم التأكيد';                        // the agent confirmed #31
  await w.tap('support', 32);                                     // the customer of #32 answered
  w.advance(24 * 60);
  assert.equal((await engine.tick()).reminders, 0);
  assert.equal(w.sentTemplates.length, 2, 'only the two confirmations');
  assert.equal(w.flows.get(31).reminders_done, 2, 'both reminders are closed — never looked at again');
});

test('a reminder that falls at night waits for 10:00; the 2nd stops if the number\'s quality drops', async () => {
  const w = world({ quality: 'YELLOW' });
  w.now = new Date('2026-11-25T20:30:00Z');                       // 22:30 Cairo
  await w.hold(33);
  await w.sendNow();                                              // sent 22:35 → +2 h = 00:35 → moved to 10:00
  w.advance(30); await engine.tick();
  w.now = new Date('2026-11-26T07:59:00Z');                       // 09:59 Cairo
  assert.equal((await engine.tick()).reminders, 0);
  w.now = new Date('2026-11-26T08:00:30Z');                       // 10:00 Cairo
  assert.equal((await engine.tick()).reminders, 1);
  w.now = new Date('2026-11-26T20:40:00Z');                       // next day, 2nd reminder due
  assert.equal((await engine.tick()).reminders, 0, 'quality is not high → no second reminder');
  assert.equal(w.flows.get(33).reminders_done, 2);
});

/* ── old «لا يرد» orders the owner chose to message (kind 'recontact') ─────── */

test('an old «لا يرد» order gets the confirmation once — it is never held, moved, released or reminded', async () => {
  const w = world({ mode: 'test' });
  await w.recontact(60);
  assert.equal((await engine.tick()).sent, 1);
  assert.equal(w.sentTemplates[0].name, 'order_confirm_v1');
  assert.equal(w.sentTemplates[0].components.at(-1).parameters[0].payload, 'wa1:support:60');
  assert.equal(w.orders.get(60).Status, 'لا يرد', 'the order did not move');
  assert.equal(w.orders.get(60).AssignedTo, 'agent@test', 'still with its agent');
  assert.equal(w.flows.get(60).state, 'released');
  assert.equal(w.flows.get(60).release_reason, 'recontact');
  w.advance(31);
  assert.deepEqual(await engine.tick(), { sent: 0, released: 0, reminders: 0, rescued: 0 }, 'no release after 30 minutes');
  w.advance(24 * 60);
  assert.deepEqual(await engine.tick(), { sent: 0, released: 0, reminders: 0, rescued: 0 }, 'no reminder, ever');
  assert.equal(w.sentTemplates.length, 1);
  assert.equal(w.changes.length, 0, 'nothing wrote to the order');
  assert.equal(w.assigned.length, 0, 'nobody was assigned');
});

test('the old order: its customer taps «تأكيد» → «تم التأكيد» by «واتساب», no commission, order leaves the agent', async () => {
  const w = world({ mode: 'test' });
  await w.recontact(61);
  await engine.tick();
  await w.tap('confirm', 61);
  const o = w.orders.get(61);
  assert.equal(o.Status, 'تم التأكيد');
  assert.equal(o.AssignedTo, null);
  assert.equal(o.confirmed_via, 'whatsapp');
  assert.deepEqual(w.changes.at(-1).effects, { commission: false });
  assert.equal(w.changes.at(-1).from, 'لا يرد');
  assert.equal(w.flows.get(61).outcome, 'confirmed');
  assert.match(w.sentTexts[0].body, /تم تأكيد طلبك/);
});

test('the old order: «إلغاء», «طلب الدعم», or «تأكيد» from a «ضعيف» customer → back to «جديد» with its OWN agent, tagged', async () => {
  const w = world({ mode: 'test' });
  await w.recontact(62);
  await w.recontact(63, { DeliveryRate: 'ضعيف' });
  await w.recontact(68);
  await engine.tick();
  await w.tap('cancel', 62);
  await w.tap('confirm', 63);
  await w.tap('support', 68);
  for (const [id, tag] of [[62, 'cancel'], [63, 'deposit'], [68, 'support']]) {
    assert.equal(w.orders.get(id).Status, 'جديد', 'on top of her work again');
    assert.equal(w.orders.get(id).AssignedTo, 'agent@test', 'same agent');
    assert.equal(w.orders.get(id).wa_tag, tag);
  }
  assert.deepEqual(w.changes.map((c) => [c.from, c.to, c.effects.commission]), [['لا يرد', 'جديد', false], ['لا يرد', 'جديد', false], ['لا يرد', 'جديد', false]]);
  assert.ok(w.shown.every((x) => x.statusThen === 'لا يرد'), 'the tag is on the row before the order moves');
  assert.equal(w.assigned.length, 0, 'no re-assignment: the order already has its agent');
  await w.tap('support', 68);
  assert.equal(w.changes.length, 3, 'a second tap moves nothing');
});

test('a review account\'s «لا يرد» order returns as «مراجعة جديدة»; one with no holder is assigned like a fresh order', async () => {
  const w = world({ mode: 'test' });
  w.tracks['review@test'] = 'review';
  await w.recontact(70, { AssignedTo: 'review@test' });
  await w.recontact(71, { AssignedTo: null });
  await engine.tick();
  await w.tap('support', 70);
  await w.tap('cancel', 71);
  assert.equal(w.orders.get(70).Status, 'مراجعة جديدة');
  assert.equal(w.orders.get(70).AssignedTo, 'review@test');
  assert.equal(w.orders.get(71).Status, 'جديد');
  assert.equal(w.orders.get(71).AssignedTo, 'agent@test');
  assert.deepEqual(w.assigned, [71]);
});

test('writing instead of tapping lifts a «لا يرد» order too; an agent who moved it first keeps her status', async () => {
  const w = world({ mode: 'test' });
  await w.recontact(72);
  await engine.tick();
  await engine.handleInbound(1, { kind: 'text', from: '201001488462', reply: 'ممكن تكلموني بعد 6' });
  assert.equal(w.orders.get(72).Status, 'جديد');
  assert.equal(w.orders.get(72).wa_note, 'ممكن تكلموني بعد 6');
  const w2 = world({ mode: 'test' });
  await w2.recontact(73);
  await engine.tick();
  w2.raceOnce = (o) => { o.Status = 'مؤجل'; };                    // she postponed it in the same second
  await w2.tap('support', 73);
  assert.equal(w2.orders.get(73).Status, 'مؤجل');
  assert.equal(w2.orders.get(73).wa_tag, 'support');
});

test('«تأكيد» then «إلغاء» on WhatsApp: nobody holds the order, so it goes back to «جديد» and to an agent — it must not ship', async () => {
  const w = world();
  await w.hold(75);
  await w.sendNow();
  await w.tap('confirm', 75);
  assert.equal(w.orders.get(75).Status, 'تم التأكيد');
  assert.equal(w.orders.get(75).AssignedTo, null);
  assert.deepEqual(await w.tap('cancel', 75), { handled: true, type: 'reopened' });
  const o = w.orders.get(75);
  assert.equal(o.Status, 'جديد');
  assert.equal(o.AssignedTo, 'agent@test', 'an agent has it now');
  assert.equal(o.confirmed_via, null, 'no longer counted as confirmed by WhatsApp');
  assert.equal(o.wa_tag, 'cancel', 'the tag she sees on an open order');
  assert.deepEqual([w.changes.at(-1).from, w.changes.at(-1).to, w.changes.at(-1).effects.commission], ['تم التأكيد', 'جديد', false]);
  assert.equal(w.flows.get(75).outcome, 'cancel_requested');
  assert.match(w.sentTexts.at(-1).body, /وصلنا طلب الإلغاء/);
  await w.tap('confirm', 75);                                     // «تأكيد» again after «إلغاء» → an agent calls first
  assert.equal(w.orders.get(75).Status, 'جديد');
  assert.equal(w.orders.get(75).AssignedTo, 'agent@test');
  assert.equal(w.orders.get(75).wa_tag, 'reconfirm');
});

test('«طلب الدعم» after a WhatsApp confirmation reopens it too; one an AGENT confirmed, or one already shipped, is only tagged', async () => {
  const w = world();
  for (const id of [76, 77, 78]) await w.hold(id);
  await w.sendNow();
  await w.tap('confirm', 76);
  await w.tap('support', 76);
  assert.equal(w.orders.get(76).Status, 'جديد');
  assert.equal(w.orders.get(76).wa_tag, 'support');

  w.advance(30); await engine.tick();                             // 77, 78 reach an agent
  Object.assign(w.orders.get(77), { Status: 'تم التأكيد' });      // she confirmed it herself
  await w.tap('cancel', 77);
  assert.equal(w.orders.get(77).Status, 'تم التأكيد', 'hers stays confirmed');
  assert.equal(w.orders.get(77).AssignedTo, 'agent@test');
  assert.equal(w.orders.get(77).wa_tag, 'cancel_after_confirm', 'she holds it, she sees the tag');

  await w.tap('confirm', 78);                                     // WhatsApp confirmed …
  w.raceOnce = (o) => { o.Status = 'تم الشحن'; };                 // … and it shipped the second the customer tapped «إلغاء»
  await w.tap('cancel', 78);
  assert.equal(w.orders.get(78).Status, 'تم الشحن', 'a shipped order is never pulled back');
});

test('after the 30-minute release: the agent marked «لا يرد», then the customer answers the reminder → back to «جديد» with her', async () => {
  const w = world();
  await w.hold(74);
  await w.sendNow();
  w.advance(30); await engine.tick();
  w.orders.get(74).Status = 'لا يرد';                            // she called, no answer
  await w.tap('support', 74);
  assert.equal(w.orders.get(74).Status, 'جديد');
  assert.equal(w.orders.get(74).AssignedTo, 'agent@test');
  assert.equal(w.orders.get(74).wa_tag, 'support');
});

test('a batch to «جديد» orders nobody called yet: message goes, the order stays «جديد» with its agent; «تأكيد» confirms it', async () => {
  const w = world({ mode: 'test' });
  await w.recontact(90, { Status: 'جديد' });
  await w.recontact(91, { Status: 'جديد' });
  await w.recontact(92, { Status: 'مؤجل' });                       // she already spoke to the customer → no message
  assert.equal((await engine.tick()).sent, 2);
  assert.equal(w.orders.get(90).Status, 'جديد');
  assert.equal(w.orders.get(90).AssignedTo, 'agent@test');
  assert.equal(w.flows.get(92).release_reason, 'moved');
  await w.tap('confirm', 90);
  assert.equal(w.orders.get(90).Status, 'تم التأكيد');
  assert.equal(w.orders.get(90).confirmed_via, 'whatsapp');
  assert.equal(w.orders.get(90).AssignedTo, null);
  await w.tap('support', 91);
  assert.equal(w.orders.get(91).Status, 'جديد', 'already on top of her work — only the tag is added');
  assert.equal(w.orders.get(91).AssignedTo, 'agent@test');
  assert.equal(w.orders.get(91).wa_tag, 'support');
});

test('an agent settled the old order before its turn → no message; Meta refusing it changes nothing on the order', async () => {
  const w = world({ mode: 'test' });
  await w.recontact(64);
  await w.recontact(65);
  w.orders.get(64).Status = 'تم التأكيد';                         // she reached the customer meanwhile
  w.metaFails = new GraphError(131026, 'Message undeliverable');
  assert.equal((await engine.tick()).sent, 0);
  assert.equal(w.sentTemplates.length, 0);
  assert.equal(w.flows.get(64).release_reason, 'moved');
  assert.equal(w.flows.get(65).release_reason, 'send_failed');
  assert.equal(w.orders.get(65).Status, 'لا يرد');
  assert.equal(w.orders.get(65).AssignedTo, 'agent@test');
  assert.equal(w.changes.length, 0);
});

test('«متوقف» stops the queued old orders too; a queue the worker missed for an hour is dropped, not sent late', async () => {
  const w = world({ mode: 'off' });
  await w.recontact(66);
  await engine.tick();
  assert.equal(w.flows.get(66).release_reason, 'switched_off');
  assert.equal(w.sentTemplates.length, 0);
  const w2 = world({ mode: 'test' });
  await w2.recontact(67);
  w2.advance(61);
  assert.equal((await engine.tick()).sent, 0);
  assert.equal(w2.sentTemplates.length, 0);
  assert.equal(w2.flows.get(67).state, 'released');
  assert.equal(w2.orders.get(67).Status, 'لا يرد');
  assert.equal(w2.changes.length, 0);
});

/* ── going live: Meta's daily limit, the half-and-half trial, late ratings ─── */

test('past the daily limit a new order is not held — it goes to the agents as always', async () => {
  const w = world();                                              // tier unknown → the smallest one: 250, we stop at 237
  w.messaged24h = 236;
  assert.ok(await engine.planForNewOrder(1, '01001488462'), 'one below the limit: still held');
  w.messaged24h = 237;
  assert.equal(await engine.planForNewOrder(1, '01001488462'), null);
  w.messaged24h = 400;
  assert.equal(await engine.planForNewOrder(1, '01001488462'), null);
});

test('the limit is the one META reports for the account: on TIER_2K, 400 customers is nowhere near it', async () => {
  const w = world();
  w.metaTier = 'TIER_2K'; w.metaQuality = 'YELLOW';
  w.messaged24h = 400;
  assert.equal(await engine.planForNewOrder(1, '01001488462'), null, 'before Meta was asked: still the cautious 250');
  assert.equal(await engine.refreshHealth(), 1);
  assert.deepEqual(w.health, { quality: 'YELLOW', limit: 'TIER_2K' });
  assert.ok(await engine.planForNewOrder(1, '01001488462'));
  w.messaged24h = 1899;
  assert.ok(await engine.planForNewOrder(1, '01001488462'));
  w.messaged24h = 1900;
  assert.equal(await engine.planForNewOrder(1, '01001488462'), null);
  w.metaFails = new GraphError(190, 'token expired');             // Meta unreachable → nothing changes, nothing throws
  assert.equal(await engine.refreshHealth(), 0);
  assert.equal(w.tier, 'TIER_2K');
});

test('live with a control group: a number ending in 8 or 9 stays with the agents, every other one gets WhatsApp', async () => {
  const w = world({ half: true });
  assert.ok(await engine.planForNewOrder(1, '01001488462'));
  assert.ok(await engine.planForNewOrder(1, '+20 100 148 8461'));
  assert.equal(await engine.planForNewOrder(1, '01001488468'), null);
  assert.equal(await engine.planForNewOrder(1, '٠١٠٠١٤٨٨٤٦٩'), null, 'the same customer however the number is typed');
  const all = world();                                            // no control group → everybody
  assert.ok(await engine.planForNewOrder(1, '01001488469'));
  void w; void all;
});

test('EasyOrder says «low» and Bosta has no opinion → «تأكيد» does NOT confirm: to an agent for the deposit', async () => {
  const w = world();
  await w.hold(80, { DeliveryRate: 'بدون', easyorder_rate: 'low' });
  await w.hold(81, { DeliveryRate: 'ممتاز', easyorder_rate: 'low' });   // Bosta knows this customer → Bosta wins
  await w.sendNow();
  assert.equal((await w.tap('confirm', 80)).type, 'deposit_needed');
  assert.equal(w.orders.get(80).Status, 'جديد');
  assert.equal(w.orders.get(80).wa_tag, 'deposit');
  assert.equal((await w.tap('confirm', 81)).type, 'confirm');
  assert.equal(w.orders.get(81).Status, 'تم التأكيد');
});

test('the rating arrives AFTER the WhatsApp confirmation and it is weak → back to an agent for the deposit, before it ships', async () => {
  const w = world();
  await w.hold(82);
  await w.hold(83);
  await w.hold(84);
  await w.sendNow();
  for (const id of [82, 83, 84]) await w.tap('confirm', id);
  await engine.tick();
  assert.equal(w.orders.get(82).Status, 'تم التأكيد', 'no rating yet → stays confirmed');
  w.orders.get(82).DeliveryRate = 'ضعيف';                          // Bosta answered
  w.orders.get(83).easyorder_rate = 'low';                        // EasyOrder answered, Bosta silent
  Object.assign(w.orders.get(84), { DeliveryRate: 'ضعيف', Status: 'تم الشحن' });   // already shipped
  const texts = w.sentTexts.length;
  await engine.tick();
  for (const id of [82, 83]) {
    const o = w.orders.get(id);
    assert.equal(o.Status, 'جديد');
    assert.equal(o.AssignedTo, 'agent@test');
    assert.equal(o.wa_tag, 'deposit');
    assert.equal(o.confirmed_via, null);
    assert.equal(w.flows.get(id).outcome, 'deposit_needed');
  }
  assert.equal(w.orders.get(84).Status, 'تم الشحن', 'a shipped order is never pulled back');
  assert.equal(w.sentTexts.length, texts + 2, 'each customer is told somebody will call');
  const changes = w.changes.length;
  await engine.tick();
  assert.equal(w.changes.length, changes, 'done once');
});

/* ── what the customer WRITES or RECORDS ──────────────────────────────────── */

test('«تأكيد الطلب» typed by hand is the button; inside a longer sentence it is a message for an agent', async () => {
  const w = world();
  await w.hold(100);
  await w.hold(101, { Phone: '01001488464' });
  w.flows.get(101).phone = '201001488464';                        // another customer
  await w.sendNow();
  assert.deepEqual(await w.text('تأكيد الطلب ✅'), { handled: true, type: 'confirm' });
  assert.equal(w.orders.get(100).Status, 'تم التأكيد');
  assert.equal(w.orders.get(100).confirmed_via, 'whatsapp');
  assert.equal((await w.text('تأكيد الطلب بس غيّروا العنوان', '201001488464')).type, 'text');
  assert.equal(w.orders.get(101).Status, 'جديد', 'released to an agent, not confirmed');
  assert.equal(w.orders.get(101).wa_tag, 'support');
});

test('«إلغاء» typed by hand works like the button: never cancels, goes to an agent tagged «عايز يلغي»', async () => {
  const w = world();
  await w.hold(102);
  await w.sendNow();
  assert.equal((await w.text('الغاء')).type, 'cancel_requested');
  assert.equal(w.orders.get(102).Status, 'جديد');
  assert.equal(w.orders.get(102).wa_tag, 'cancel');
});

test('after a WhatsApp confirmation: «تمام» / 👍 change nothing; a question or a request sends the order to an agent before it ships', async () => {
  const w = world();
  await w.hold(103);
  await w.sendNow();
  await w.tap('confirm', 103);
  await w.text('تمام شكرا');
  await w.text('👍');
  await engine.handleInbound(1, { kind: 'reaction', from: '201001488462', reply: '❤️' });
  const o = w.orders.get(103);
  assert.equal(o.Status, 'تم التأكيد', 'acknowledgements leave it confirmed');
  assert.equal(o.AssignedTo, null);
  assert.equal(o.wa_note, 'تمام شكرا\n👍\n❤️', 'still written on the order');
  await w.text('لا انا عايز يوم 20/12');
  assert.equal(o.Status, 'جديد', 'it must not ship as it is');
  assert.equal(o.AssignedTo, 'agent@test');
  assert.equal(o.confirmed_via, null);
  assert.equal(o.wa_tag, 'support');
  assert.match(o.wa_note, /عايز يوم 20\/12/);
  assert.equal(w.flows.get(103).outcome, 'support_requested');
  assert.deepEqual([w.changes.at(-1).from, w.changes.at(-1).to, w.changes.at(-1).effects.commission], ['تم التأكيد', 'جديد', false]);
});

test('an order an AGENT confirmed is not pulled from her by a message — the words are just added to it', async () => {
  const w = world();
  await w.hold(104);
  await w.sendNow();
  w.advance(30); await engine.tick();
  Object.assign(w.orders.get(104), { Status: 'تم التأكيد' });
  await w.text('ممكن تغيروا العنوان');
  assert.equal(w.orders.get(104).Status, 'تم التأكيد');
  assert.equal(w.orders.get(104).AssignedTo, 'agent@test');
  assert.equal(w.orders.get(104).wa_note, 'ممكن تغيروا العنوان');
});

test('a voice note: the file is fetched and kept, the order is tagged «بعت رسالة صوتية» and reaches an agent — even after a WhatsApp confirmation', async () => {
  const w = world();
  await w.hold(105);
  await w.sendNow();
  await w.tap('confirm', 105);
  await w.voice(1);
  await w.voice(2);
  await w.voice(2);                                               // Meta repeats a delivery → stored once
  const o = w.orders.get(105);
  assert.equal(o.Status, 'جديد');
  assert.equal(o.AssignedTo, 'agent@test');
  assert.equal(o.wa_tag, 'voice');
  assert.deepEqual(w.media.map((m) => [m.order_id, m.kind, m.media_id, m.status]), [[105, 'audio', 'media-1', 'pending'], [105, 'audio', 'media-2', 'pending']]);
  await engine.tick();
  assert.deepEqual(w.media.map((m) => m.status), ['done', 'done']);
  assert.equal(w.media[0].bytes.toString(), 'Fmedia-1');
});

test('a voice note on an order still held → released to an agent now; it never hides a «محتاج عربون» tag', async () => {
  const w = world();
  await w.hold(106);
  await w.hold(107, { Phone: '01001488466', DeliveryRate: 'ضعيف' });
  w.flows.get(107).phone = '201001488466';
  await w.sendNow();
  await w.voice(3);
  assert.equal(w.orders.get(106).Status, 'جديد');
  assert.equal(w.orders.get(106).wa_tag, 'voice');
  await w.tap('confirm', 107, '201001488466');
  assert.equal(w.orders.get(107).wa_tag, 'deposit');
  await w.voice(4, '201001488466');
  assert.equal(w.orders.get(107).wa_tag, 'deposit', 'the deposit tag stays');
  assert.equal(w.media.length, 2, 'but her voice note is kept all the same');
});

test('Meta does not hand the file over → tried again on later ticks, then given up; a too-large file is given up at once', async () => {
  const w = world();
  await w.hold(108);
  await w.sendNow();
  await w.voice(5);
  w.mediaFails = new GraphError('network', 'download failed');
  for (let i = 0; i < 4; i++) { await engine.tick(); assert.equal(w.media[0].status, 'pending', `attempt ${i + 1}`); }
  await engine.tick();
  assert.equal(w.media[0].status, 'failed');
  await w.voice(6);
  w.mediaFails = new GraphError('media_too_large', 'too big');
  await engine.tick();
  assert.equal(w.media[1].status, 'failed');
  assert.equal(w.media[1].attempts, 1);
});

test('a reply to a specific message is about THAT order, not the customer\u2019s latest one', async () => {
  const w = world();
  await w.hold(109);
  await w.hold(110);                                              // same customer, a second order
  await w.sendNow();
  const firstMessage = w.logged.find((m) => m.orderId === 109).waMessageId;
  await w.text('تأكيد', '201001488462', { context_id: firstMessage });
  assert.equal(w.orders.get(109).Status, 'تم التأكيد');
  assert.equal(w.orders.get(110).Status, 'بانتظار واتساب', 'the other order is untouched');
});

/* ── «تأكيد» does not confirm by itself when something needs a person ─────── */

test('«طلب الدعم» then «تأكيد» 18 seconds later (order 20676): NOT confirmed — it stays with its agent, tagged', async () => {
  const w = world();
  await w.hold(120);
  await w.sendNow();
  w.advance(30); await engine.tick();                             // nobody answered → an agent has it
  await w.tap('support', 120);
  assert.deepEqual(await w.tap('confirm', 120), { handled: true, type: 'agent_needed' });
  const o = w.orders.get(120);
  assert.equal(o.Status, 'جديد');
  assert.equal(o.AssignedTo, 'agent@test', 'still hers');
  assert.equal(o.wa_tag, 'reconfirm');
  assert.equal(o.confirmed_via, undefined);
  assert.match(w.sentTexts.at(-1).body, /هيتواصل معاك حد/);
});

test('the customer has another order in play → «تأكيد» goes to an agent («عنده أوردر تاني»), while held or with an agent', async () => {
  const w = world();
  w.others = { 121: 1, 122: 1 };
  await w.hold(121);
  await w.hold(122, { Phone: '01001488464' });
  w.flows.get(122).phone = '201001488464';
  await w.sendNow();
  assert.equal((await w.tap('confirm', 121)).type, 'agent_needed');
  assert.equal(w.orders.get(121).Status, 'جديد', 'released from the hold to an agent');
  assert.equal(w.orders.get(121).AssignedTo, 'agent@test');
  assert.equal(w.orders.get(121).wa_tag, 'dup');
  assert.equal(w.flows.get(121).release_reason, 'dup');
  w.advance(30); await engine.tick();
  w.orders.get(122).Status = 'لا يرد';
  await w.tap('confirm', 122, '201001488464');
  assert.equal(w.orders.get(122).Status, 'جديد', 'lifted back to her');
  assert.equal(w.orders.get(122).wa_tag, 'dup');
});

test('no governorate, or an address too short to deliver to → «تأكيد» goes to an agent («العنوان ناقص»)', async () => {
  const w = world();
  await w.hold(123, { City: '', Address: 'شارع النصر عمارة 5' });
  await w.hold(124, { Phone: '01001488464', City: 'الدقهلية', Address: 'المنصورة' });
  await w.hold(125, { Phone: '01001488466', City: 'الدقهلية', Address: 'المنصورة - شارع الجيش' });
  w.flows.get(124).phone = '201001488464';
  w.flows.get(125).phone = '201001488466';
  await w.sendNow();
  await w.tap('confirm', 123);
  await w.tap('confirm', 124, '201001488464');
  await w.tap('confirm', 125, '201001488466');
  assert.equal(w.orders.get(123).wa_tag, 'address');
  assert.equal(w.orders.get(123).Status, 'جديد');
  assert.equal(w.orders.get(124).wa_tag, 'address');
  assert.equal(w.orders.get(125).Status, 'تم التأكيد', 'a real address confirms as before');
});

test('a «طلب مفقود» is never confirmed by a tap: its total is not final until an agent completes it', async () => {
  const w = world({ mode: 'test' });
  await w.recontact(129, { is_lost_order: true });                // one of the 50 messaged before the fix
  await engine.tick();
  assert.equal((await w.tap('confirm', 129)).type, 'agent_needed');
  const o = w.orders.get(129);
  assert.equal(o.Status, 'جديد', 'back on top of its agent\u2019s work');
  assert.equal(o.AssignedTo, 'agent@test');
  assert.equal(o.wa_tag, 'lost');
  assert.equal(o.confirmed_via, undefined);
});

test('a weak customer is still a deposit case first; a clean order still confirms with no extra tag', async () => {
  const w = world();
  w.others = { 126: 2 };
  await w.hold(126, { DeliveryRate: 'ضعيف', City: '' });
  await w.hold(127, { Phone: '01001488464' });
  w.flows.get(127).phone = '201001488464';
  await w.sendNow();
  assert.equal((await w.tap('confirm', 126)).type, 'deposit_needed');
  assert.equal(w.orders.get(126).wa_tag, 'deposit');
  assert.equal((await w.tap('confirm', 127, '201001488464')).type, 'confirm');
  assert.equal(w.orders.get(127).wa_tag, undefined);
});

test('the customer\u2019s WhatsApp Business auto-greeting is not an answer: the order stays held and the reminders go on', async () => {
  const w = world();
  await w.hold(128);
  await w.sendNow();
  assert.deepEqual(await w.text('‏شكرا لك على تواصلك مع ورشة النجارة. من فضلك أخبرنا كيف يمكننا خدمتك.'), { handled: false, why: 'auto_reply' });
  assert.deepEqual(await w.text('Thank you for contacting us! Please let us know how we can help you.'), { handled: false, why: 'auto_reply' });
  const o = w.orders.get(128);
  assert.equal(o.Status, 'بانتظار واتساب');
  assert.equal(o.wa_tag, undefined);
  assert.equal(w.flows.get(128).customer_replied, false);
  assert.equal(w.sentTexts.length, 0, 'we do not answer a machine');
  w.advance(30); await engine.tick();
  w.advance(95);
  assert.equal((await engine.tick()).reminders, 1, 'the reminder still goes');
});
