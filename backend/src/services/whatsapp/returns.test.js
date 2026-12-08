'use strict';

/* Unit tests for the returned-parcel message (services/whatsapp/returns.js).
   In-memory diary, orders and Meta — no database, no network.
   Run: npm test (from backend/)  or  node --test src/services/whatsapp/returns.test.js */

const test   = require('node:test');
const assert = require('node:assert/strict');

const pool = require('../../config/db');
pool.query = async () => ({ rows: [], rowCount: 0 });          // nothing here may reach a database

const returns   = require('./returns');
const templates = require('./templates');

class GraphError extends Error { constructor(code, msg) { super(msg); this.code = code; this.metaMessage = msg; } }

/* ── pure ─────────────────────────────────────────────────────────────────── */

test('the template is UTILITY, names one order, offers nothing, and fits Meta\'s limits', () => {
  const t = templates.build('Product Pulse').find((x) => x.key === 'returned');
  assert.equal(t.name, returns.TEMPLATE_NAME);
  assert.equal(t.category, 'UTILITY');
  assert.equal(t.group, 'returns');
  assert.deepEqual(templates.validate(t.body, t), []);
  assert.equal(t.buttons.length, 3);
  for (const word of ['خصم', 'عرض', 'اطلب', 'تخفيض', 'هدية']) assert.ok(!t.body.includes(word), `no «${word}» in a utility message`);
  assert.match(templates.preview(t), /شحنة طلبك \(داش كام\) من Product Pulse رجعت لنا/);
});

test('payloads: our own grammar only, the diary row\'s id', () => {
  assert.deepEqual(returns.parsePayload('wr1:resend:42'), { action: 'resend', id: 42 });
  assert.deepEqual(returns.parsePayload('wr1:why_other:7'), { action: 'why_other', id: 7 });
  assert.equal(returns.parsePayload('wr1:why_hack:7'), null);
  assert.equal(returns.parsePayload('wa1:confirm:7'), null);
  assert.equal(returns.isPayload('wa1:confirm:7'), false);
  assert.equal(returns.isPayload('wr1:no:7'), true);
});

test('template components: name + product, 3 buttons carrying the row id', () => {
  const c = returns.templateComponents({ FullName: 'منى\nعادل', ProductName: 'داش كام' }, 9);
  assert.equal(c.ok, true);
  assert.deepEqual(c.components[0].parameters.map((p) => p.text), ['منى عادل', 'داش كام']);
  assert.deepEqual(c.components.slice(1).map((b) => b.parameters[0].payload), ['wr1:resend:9', 'wr1:courier:9', 'wr1:no:9']);
  assert.equal(returns.templateComponents({ FullName: 'x', ProductName: '  ' }, 9).reason, 'no_product');
  assert.equal(returns.templateComponents({ FullName: '', ProductName: 'x' }, 9).components[0].parameters[0].text, 'عميلنا العزيز');
});

test('who gets a message: one per customer (the newest), test numbers only in test mode, nobody busy or messaged', () => {
  const o = (id, Phone, over = {}) => ({ id, Phone, ProductName: 'داش كام', ...over });
  const orders = [o(1, '01001488462'), o(2, '+20 100 148 8462'), o(3, '0100'), o(4, '01112223334', { is_lost_order: true }),
    o(5, '01223334445'), o(6, '01556667778'), o(7, '01009998887', { ProductName: '' })];
  const d = returns.decide({ orders, mode: 'on', busy: new Set(['201223334445']), messaged: new Set(['201556667778']) });
  const by = Object.fromEntries(d.map((x) => [x.order.id, x.skip]));
  assert.equal(by[2], null, 'newest of the two wins');
  assert.equal(by[1], 'same_customer');
  assert.equal(by[3], 'bad_number');
  assert.equal(by[4], 'lost');
  assert.equal(by[5], 'other_order');
  assert.equal(by[6], 'already_messaged');
  assert.equal(by[7], 'no_product');
  const t = returns.decide({ orders: [o(1, '01001488462'), o(5, '01223334445')], mode: 'test', testPhones: ['201001488462'] });
  assert.deepEqual(t.map((x) => [x.order.id, x.skip]), [[5, 'test_mode'], [1, null]]);
});

test('taps: each answer once; «أيوه ابعتوه» still works after «المندوب ماوصلنيش»', () => {
  assert.equal(returns.decideTap({}, 'resend').type, 'resend');
  assert.equal(returns.decideTap({ resent: true }, 'resend').type, 'repeat');
  assert.equal(returns.decideTap({ answer: 'courier' }, 'resend').type, 'resend');
  assert.equal(returns.decideTap({ answer: 'courier' }, 'resend').answer, 'courier', 'the first answer is kept');
  assert.equal(returns.decideTap({}, 'courier').type, 'courier');
  assert.equal(returns.decideTap({ answer: 'not_needed' }, 'courier').type, 'repeat');
  assert.equal(returns.decideTap({ answer: 'not_needed' }, 'why_price').type, 'reason');
  assert.equal(returns.decideTap({ answer: 'not_needed', reason: 'price' }, 'why_away').type, 'repeat');
  assert.equal(returns.decideTap({}, 'why_other').awaitText, true);
});

test('free replies fit Meta\'s interactive limits', () => {
  const list = returns.replyFor('not_needed', 123456789012).interactive;
  assert.ok(list.action.button.length <= 20);
  assert.ok(list.action.sections[0].rows.length <= 10);
  for (const r of list.action.sections[0].rows) {
    assert.ok(r.title.length <= 24, `«${r.title}» ≤ 24`);
    assert.ok(r.id.length <= 200);
    assert.ok(returns.parsePayload(r.id), r.id);
  }
  const btn = returns.replyFor('courier', 5).interactive;
  assert.equal(btn.action.buttons.length, 2);
  for (const b of btn.action.buttons) { assert.ok(b.reply.title.length <= 20); assert.ok(returns.parsePayload(b.reply.id)); }
  assert.match(returns.replyFor('reason', 5, { reason: 'other' }).text, /اكتبلنا السبب/);
});

/* ── the conversation, in memory ──────────────────────────────────────────── */

function world({ row = {}, order = {}, rc = true } = {}) {
  const w = {
    row: { id: 11, business_id: 1, order_id: 500, phone: '201001488462', is_test: false, state: 'sent',
      sent_at: new Date('2026-12-09T10:00:00Z'), answer: null, answered_at: null, reason: null, reason_text: null,
      awaiting_text: false, text_replied: false, resent: false, closed: false, ...row },
    order: { id: 500, Status: 'تم الإرجاع', AssignedTo: 'agent@test', is_resend: false, resend_at: null, Note: '', ...order },
    rc: rc ? { order_id: 500, status: 'no_answer', notes: 'مقفول' } : null,
    sent: [], tags: [], assigned: [], log: [],
  };
  const db = {
    query: async (sql, p = []) => {
      w.log.push(sql.trim().split('\n')[0]);
      if (/^SELECT \* FROM whatsapp_return_followup WHERE id = \$1/.test(sql.trim())) return { rows: p[0] === w.row.id ? [w.row] : [] };
      if (/^UPDATE whatsapp_return_followup SET state = \$2/.test(sql.trim())) {
        const keys = [...sql.matchAll(/, (\w+) = \$(\d+)/g)].map((m) => [m[1], p[Number(m[2]) - 1]]);
        w.row.state = p[1];
        for (const [k, v] of keys) if (k !== 'updated_at') w.row[k] = v;
        return { rowCount: 1 };
      }
      if (/UPDATE return_collections/.test(sql)) {
        if (w.rc) { w.rc.notes = w.rc.notes ? `${w.rc.notes}\n${p[2]}` : p[2]; if (p[3] && !['paid', 'refused', 'resend'].includes(w.rc.status)) w.rc.status = 'resend'; }
        return { rowCount: w.rc ? 1 : 0 };
      }
      if (/FROM orders WHERE id = \$1 AND business_id = \$2 FOR UPDATE/.test(sql)) {
        return { rows: [{ id: w.order.id, status: w.order.Status, AssignedTo: w.order.AssignedTo, is_resend: w.order.is_resend, resend_at: w.order.resend_at }] };
      }
      if (/UPDATE orders\s+SET "Status"\s+= 'جديد'/.test(sql)) {
        Object.assign(w.order, { Status: 'جديد', is_resend: true, resend_at: new Date(), resend_note: p[0], Note: p[1] });
        return { rows: [{ id: w.order.id, Status: 'جديد', AssignedTo: w.order.AssignedTo, is_resend: true }] };
      }
      return { rows: [], rowCount: 0 };
    },
    connect: async () => ({ query: db.query, release: () => {} }),
  };
  returns._setDepsForTests({
    db: () => db,
    store: () => ({ getSettings: async () => ({ phone_number_id: 'x' }), logOutbound: async () => ({}), messageByWamid: async () => null }),
    cloud: () => ({
      GraphError,
      sendText: async (s, m) => { w.sent.push({ text: m.body }); return { message_id: `wamid.${w.sent.length}` }; },
      sendInteractive: async (s, m) => { w.sent.push({ interactive: m.interactive }); return { message_id: `wamid.${w.sent.length}` }; },
    }),
    flows: () => ({ showOnOrder: async (b, id, t) => { w.tags.push(t); return true; }, latestByPhone: async () => null }),
    assign: async (id) => { w.assigned.push(id); return { AssignedTo: 'other@test' }; },
    now: () => new Date('2026-12-09T11:00:00Z'),
  });
  w.tap = (action, from = '201001488462') => returns.handleInbound(1, { kind: 'button', payload: `wr1:${action}:${w.row.id}`, from, reply: action });
  return w;
}

test('«عايز أستلم الطلب» → the order goes back to its agent as a resend, the returns team sees it, the customer is told', async () => {
  const w = world();
  const r = await w.tap('resend');
  assert.equal(r.type, 'resend');
  assert.equal(w.order.Status, 'جديد');
  assert.equal(w.order.is_resend, true);
  assert.match(w.order.Note, /\[واتساب\]/);
  assert.equal(w.rc.status, 'resend');
  assert.match(w.rc.notes, /مقفول\n\[واتساب\] طلب يستلم الطلب تاني/);
  assert.deepEqual(w.tags, [{ tag: 'resend_wa' }]);
  assert.deepEqual(w.assigned, [], 'it keeps its own agent');
  assert.equal(w.row.resent, true);
  assert.equal(w.row.answer, 'resend');
  assert.match(w.sent[0].text, /هتكلمك واحدة من فريقنا/);
  assert.equal((await w.tap('resend')).type, 'repeat', 'a second tap does nothing');
  assert.equal(w.sent.length, 1);
});

test('no agent on the order → it is assigned like a fresh one', async () => {
  const w = world({ order: { AssignedTo: null } });
  await w.tap('resend');
  assert.deepEqual(w.assigned, [500]);
});

test('already resent by the returns team after our message → not resent twice, still answered', async () => {
  const w = world({ order: { Status: 'جديد', is_resend: true, resend_at: new Date('2026-12-09T10:30:00Z') } });
  const r = await w.tap('resend');
  assert.equal(r.type, 'resend_late');
  assert.equal(w.row.resent, false);
  assert.equal(w.rc.status, 'no_answer');
  assert.match(w.sent[0].text, /هيتواصل معاك حد/);
});

test('a TEST row never touches the order or the returns team', async () => {
  const w = world({ row: { is_test: true } });
  assert.equal((await w.tap('courier')).type, 'courier');
  assert.equal((await w.tap('resend')).type, 'resend');
  assert.equal(w.order.Status, 'تم الإرجاع');
  assert.equal(w.rc.notes, 'مقفول');
  assert.deepEqual(w.tags, []);
  assert.equal(w.sent.length, 2, 'but the customer side is real');
});

test('«المندوب ماوصلنيش» → noted for the team, then «تحب نبعتهولك تاني؟»; «لأ شكرًا» closes it', async () => {
  const w = world();
  await w.tap('courier');
  assert.equal(w.row.answer, 'courier');
  assert.match(w.rc.notes, /المندوب ماوصلوش/);
  assert.equal(w.sent[0].interactive.type, 'button');
  await w.tap('decline');
  assert.equal(w.row.closed, true);
  assert.equal(w.order.Status, 'تم الإرجاع');
  assert.match(w.sent[1].text, /شكرًا لوقتك/);
});

test('«مش محتاج الطلب» → the reasons list → the reason is kept; «سبب تاني» waits for their words', async () => {
  const w = world();
  await w.tap('no');
  assert.equal(w.sent[0].interactive.type, 'list');
  await w.tap('why_away');
  assert.equal(w.row.reason, 'away');
  assert.match(w.rc.notes, /السبب: مكنتش موجود وقت التوصيل/);

  const v = world();
  await v.tap('no');
  await v.tap('why_other');
  assert.equal(v.row.awaiting_text, true);
  assert.match(v.sent[1].text, /اكتبلنا السبب/);
});

test('someone else\'s phone cannot answer for the customer', async () => {
  const w = world();
  const r = await w.tap('resend', '201112223334');
  assert.equal(r.handled, false);
  assert.equal(w.order.Status, 'تم الإرجاع');
});

test('a confirmation button is not ours; plain text with no open returns message is not ours', async () => {
  world();
  assert.equal(await returns.handleInbound(1, { kind: 'button', payload: 'wa1:confirm:5', from: '201001488462' }), null);
  assert.equal(await returns.handleInbound(1, { kind: 'text', reply: 'تمام', from: '201001488462' }), null);
});
