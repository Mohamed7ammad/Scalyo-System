'use strict';

/* Unit tests for services/bostaAccounting.js — no database, no network.
   Run: node --test src/services/bostaAccounting.test.js */

const test   = require('node:test');
const assert = require('node:assert/strict');
const A      = require('./bostaAccounting');

const NOW = new Date('2026-12-01T10:00:00Z');
const TODAY = '2026-12-01';
/* a delivered order (Cairo day = the date given) */
const order = (id, trk, price, day, extra = {}) => ({ id, trk, prev: null, status: 'تم التوصيل', price: String(price), has_deposit: false, deposit: 0, delivered_at: `${day}T12:00:00Z`, ...extra });
/* a Bosta row in the cash line of `day` */
const row = (trk, money, day, extra = {}) => ({ row_id: `${trk}-${day}-${extra.type ?? 10}`, cycle_id: `c${day}`, fees_cycle_id: `f${day}`, cycle_date: `${day}T21:59:59Z`, tracking: trk,
  type: 10, status: 45, cash_collected: money, online_amount: 0, flex_amount: 0, bosta_fees: 82.08,
  raw: { shipping_fees: 57, insurance_fees: 10, opening_package_fees: 5, bosta_fees: 82.08 }, ...extra });

test('basics: kinds, asked amount, Cairo day', () => {
  assert.equal(A.kindOf({ type: 10, status: 45 }), 'delivered');
  assert.equal(A.kindOf({ type: 10, status: 46 }), 'returned');
  assert.equal(A.kindOf({ type: 25 }), 'crp');
  assert.equal(A.kindOf({ type: 30 }), 'exchange');
  assert.equal(A.askedAmount({ price: '1,689 ج', has_deposit: true, deposit: 200 }), 1489);
  assert.equal(A.askedAmount({ price: '500', has_deposit: false, deposit: 900 }), 500, 'a deposit only counts when hasDeposit');
  assert.equal(A.askedAmount({ price: '300', has_deposit: true, deposit: 900 }), 0);
  assert.equal(A.cairoDay('2026-11-30T21:59:59Z'), '2026-11-30');
  assert.equal(A.cairoDay('2026-11-30T22:30:00Z'), '2026-12-01');
});

test('every delivered order: credited in full → nothing; short → cod_short with who changed it', () => {
  const orders = [order(1, 'T1', 1689, '2026-11-20'), order(2, 'T2', 3378, '2026-11-20')];
  const rows = [row('T1', 1689, '2026-11-21'), row('T2', 2999, '2026-11-21')];
  /* Bosta's real log: creation, the owner's cut, then the courier's collection */
  const checks = new Map([['T2', { state_code: 45, checked_at: NOW.toISOString(), cod_changes: [
    { key: 'cod', from: null, to: 3378, role: 'BUSINESS_ADMIN' },
    { key: 'cod_amount', from: 3378, to: '2999', role: 'BUSINESS_ADMIN' },
    { key: 'cod_collectedAmount', from: 0, to: 2999, role: 'STAR' }] }]]);
  const f = A.computeFindings({ orders, rows, wallet: [], checks, today: TODAY, now: NOW });
  assert.deepEqual(f.alerts.map((a) => [a.kind, a.order_id, a.expected, a.actual]), [['cod_short', 2, 3378, 2999]]);
  assert.equal(f.alerts[0].details.by_business, true);
  assert.equal(f.alerts[0].severity, 'low', 'the owner’s own discount is information, not a loss');
  assert.deepEqual(f.alerts[0].details.changes.map((c) => c.role), ['BUSINESS_ADMIN'], 'only the cut is kept');
  const byHub = new Map([['T2', { state_code: 45, checked_at: NOW.toISOString(), cod_changes: [{ key: 'cod_amount', from: 3378, to: 2999, role: 'HUB_COORDINATOR' }] }]]);
  const g = A.computeFindings({ orders, rows, wallet: [], checks: byHub, today: TODAY, now: NOW });
  assert.equal(g.alerts[0].severity, 'medium', 'a cut by Bosta staff stays a real alert');
  assert.deepEqual(f.needLookup, [], 'a short order with a check needs no new look');
});

test('no money yet: waits 2 days, then alerts and asks for a live look; Bosta state decides fake vs missing', () => {
  const orders = [order(1, 'T1', 1689, '2026-11-30'), order(2, 'T2', 1689, '2026-11-29'), order(3, 'T3', 1689, '2026-11-28')];
  let f = A.computeFindings({ orders, rows: [], wallet: [], today: TODAY, now: NOW });
  assert.deepEqual(f.alerts.map((a) => [a.kind, a.order_id]), [['not_credited', 2], ['not_credited', 3]], 'delivered yesterday = still normal');
  assert.deepEqual(f.needLookup, ['T2', 'T3']);

  const checks = new Map([
    ['T2', { state_code: 30, state_value: 'In transit between Hubs', type_code: 20, hub: 'Faqous Hub', courier: 'X', checked_at: NOW.toISOString() }],
    ['T3', { state_code: 45, state_value: 'Delivered', checked_at: NOW.toISOString() }],
  ]);
  f = A.computeFindings({ orders, rows: [], wallet: [], checks, today: TODAY, now: NOW });
  assert.deepEqual(f.alerts.map((a) => [a.kind, a.order_id]), [['fake_delivery', 2], ['not_credited', 3]]);
  assert.equal(f.alerts[0].details.hub, 'Faqous Hub');
  assert.equal(f.alerts[0].details.returning, true);
  assert.deepEqual(f.needLookup, [], 'fresh checks are not repeated');

  const stale = new Map([['T2', { state_code: 30, checked_at: '2026-11-29T00:00:00Z' }]]);
  f = A.computeFindings({ orders: [orders[1]], rows: [], wallet: [], checks: stale, today: TODAY, now: NOW });
  assert.deepEqual(f.needLookup, ['T2'], 'a check older than ~a day is refreshed');
});

test('Bosta billed it as a return while we say delivered → returned_but_delivered', () => {
  const orders = [order(1, 'T1', 1689, '2026-11-20')];
  const rows = [row('T1', 0, '2026-11-25', { status: 46, bosta_fees: 70.68, raw: { shipping_fees: 47, insurance_fees: 10, opening_package_fees: 5, bosta_fees: 70.68 } })];
  const f = A.computeFindings({ orders, rows, wallet: [], today: TODAY, now: NOW });
  assert.deepEqual(f.alerts.map((a) => a.kind), ['returned_but_delivered']);
  assert.equal(f.alerts[0].details.return_fee, 70.68);
});

test('a resend is matched through its previous tracking; October deliveries are not alerted', () => {
  const orders = [order(1, 'NEW', 1689, '2026-11-20', { prev: 'OLD' }), order(2, 'OCT', 999, '2026-10-20')];
  const f = A.computeFindings({ orders, rows: [row('OLD', 1689, '2026-11-21')], wallet: [], today: TODAY, now: NOW });
  assert.deepEqual(f.alerts, []);
});

test('Bosta rows: unmatched (unless a known pickup), status mismatch, fee math, double fee', () => {
  const orders = [order(1, 'T1', 1689, '2026-11-20', { status: 'تم الشحن', delivered_at: null })];
  const rows = [
    row('T1', 1689, '2026-11-21'),
    row('PK', 0, '2026-11-21', { type: 25 }),
    row('ZZ', 0, '2026-11-21', { type: 25 }),
    row('BAD', 0, '2026-11-22', { status: 46, bosta_fees: 99, raw: { shipping_fees: 47, insurance_fees: 10, opening_package_fees: 5, bosta_fees: 99 } }),
    { ...row('BAD', 0, '2026-11-23', { status: 46 }), row_id: 'BAD-2' },
  ];
  const f = A.computeFindings({ orders, rows, wallet: [], pickups: new Set(['PK']), today: TODAY, now: NOW });
  const kinds = f.alerts.map((a) => `${a.kind}:${a.tracking}`).sort();
  assert.deepEqual(kinds, ['duplicate:BAD', 'fee_math:BAD', 'status_mismatch:T1', 'unmatched:BAD', 'unmatched:BAD', 'unmatched:ZZ'].sort());
  const fm = f.alerts.find((a) => a.kind === 'fee_math');
  assert.equal(fm.expected, 70.68);
  assert.equal(fm.actual, 99);
});

test('wallet: ledger continuity, daily lines vs their orders, skipped payout days', () => {
  const wallet = [
    { bosta_id: 1, category: 0, transaction_id: 'c2026-11-02', amount: '1000', balance: '1000', transaction_date: '2026-11-02T21:59:59Z', rows_synced: 1, rows_expected: 1 },
    { bosta_id: 2, category: 1, transaction_id: 'f2026-11-02', amount: '82.08', balance: '917.92', transaction_date: '2026-11-02T21:59:59Z' },
    { bosta_id: 3, category: 18, transaction_id: 'TF', amount: '25', balance: '892.92', transaction_date: '2026-11-04T00:00:00Z', cashout_id: 'WED' },
    { bosta_id: 4, category: 2, transaction_id: 'WED', amount: '800', balance: '92.92', transaction_date: '2026-11-04T00:00:00Z' },
    { bosta_id: 5, category: 4, transaction_id: 'P', amount: '50', balance: '40', transaction_date: '2026-11-05T09:00:00Z' },   // should be 42.92
  ];
  const rows = [row('T1', 990, '2026-11-02')];   // the 1000 line holds only 990 of orders
  const f = A.computeFindings({ orders: [], rows, wallet, pickups: new Set(['T1']), today: '2026-11-10', now: NOW });
  const kinds = f.alerts.map((a) => a.kind);
  assert.ok(kinds.includes('ledger_break'));
  assert.equal(f.alerts.find((a) => a.kind === 'ledger_break').details.gap, -2.92);
  assert.deepEqual(f.alerts.filter((a) => a.kind === 'cycle_mismatch').map((a) => [a.details.line, a.expected, a.actual]), [['cod', 990, 1000]]);
  assert.deepEqual(f.alerts.filter((a) => a.kind === 'cashout_skipped').map((a) => a.details.day), ['2026-11-02', '2026-11-09'], 'Mon 2 + Mon 9 had no transfer; Wed 4 did');
  assert.deepEqual(A.ledgerBreaks(wallet.slice(0, 4)), []);
});

test('days + month summary: asked vs credited per delivery day, and the wallet equation', () => {
  const orders = [order(1, 'T1', 1000, '2026-11-28'), order(2, 'T2', 500, '2026-11-28'), order(3, 'T3', 700, '2026-11-30')];
  const rows = [row('T1', 1000, '2026-11-29'), row('T2', 450, '2026-11-29')];
  const wallet = [
    { bosta_id: 1, category: 0, transaction_id: 'old', amount: '100', balance: '100', transaction_date: '2026-10-31T21:59:59Z' },
    { bosta_id: 2, category: 0, transaction_id: 'c2026-11-29', amount: '1450', balance: '1550', transaction_date: '2026-11-29T21:59:59Z' },
    { bosta_id: 3, category: 1, transaction_id: 'f2026-11-29', amount: '164.16', balance: '1385.84', transaction_date: '2026-11-29T21:59:59Z' },
    { bosta_id: 4, category: 2, transaction_id: 'MON', amount: '1000', balance: '385.84', transaction_date: '2026-11-30T00:00:00Z' },
    { bosta_id: 5, category: 10, transaction_id: 'adj', amount: '20', balance: '365.84', transaction_date: '2026-11-30T10:00:00Z' },
  ];
  const m = A.monthSummary({ wallet, rows, orders, from: '2026-11-01', to: '2026-11-30', today: TODAY });
  assert.deepEqual(m.days.map((d) => [d.day, d.orders, d.asked, d.credited, d.short_amount, d.waiting, d.state]),
    [['2026-11-30', 1, 700, 0, 0, 1, 'waiting'], ['2026-11-28', 2, 1500, 1450, 50, 0, 'short']]);
  assert.equal(m.wallet.opening, 100);
  assert.equal(m.wallet.closing, 365.84);
  assert.equal(m.wallet.other, -20, 'an adjustment’s sign is read from the ledger');
  assert.equal(m.wallet.equation_ok, true);
  assert.equal(m.bosta.collected, 1450);
  assert.equal(m.ours.asked, 2200);
  assert.equal(m.ours.short_amount, 50);
  const co = A.cashoutList(wallet, new Map([['MON', { checked_at: 'x', checked_by: 'owner' }]]));
  assert.deepEqual(co.map((c) => [c.code, c.amount, c.before, c.after, c.checked_by]), [['MON', 1000, 1385.84, 385.84, 'owner']]);
});

test('payout days and the next one', () => {
  assert.deepEqual(A.payoutDays('2026-11-30', '2026-12-07'), ['2026-11-30', '2026-12-02', '2026-12-07']);
  assert.equal(A.nextPayoutDay('2026-12-01', false), '2026-12-02');
  assert.equal(A.nextPayoutDay('2026-12-02', false), '2026-12-02');
  assert.equal(A.nextPayoutDay('2026-12-02', true), '2026-12-07');
});

test('a delivery doc keeps state, hub, courier and COD changes — nothing about the customer', () => {
  const s = A.summarizeDelivery({
    state: { code: 47, value: 'Exception', receivedAtWarehouse: { warehouse: { name: 'Zahraa Nasr City Hub' } } },
    type: { code: 10 }, star: { name: 'ZNC-Ahmed', phone: '+20100' }, cod: 1689,
    receiver: { firstName: 'Customer', phone: '+20111' },
    log: [{ time: 't1', actionsList: { cod: 2999 }, takenBy: { userRole: 'BUSINESS_ADMIN' } }, { time: 't2', actionsList: { starNotes: 'x' } }],
  });
  assert.deepEqual(s, { state_code: 47, state_value: 'Exception', type_code: 10, hub: 'Zahraa Nasr City Hub', courier: 'ZNC-Ahmed', cod: 1689,
    cod_changes: [{ key: 'cod', time: 't1', to: 2999, from: null, role: 'BUSINESS_ADMIN' }] });
  assert.ok(!JSON.stringify(s).includes('+20111') && !JSON.stringify(s).includes('Customer'));
});
