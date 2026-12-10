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

/* ── stage 2: fees vs the zone price ──────────────────────────────────────── */
const feeRow = (id, trk, city, fee, extra = {}) => ({ row_id: id, tracking: trk, cycle_date: '2026-11-20T21:59:59Z', type: extra.type ?? 10, status: extra.status ?? 45,
  raw: { dropoff_city: city, pickup_city: extra.pickup ?? 'Kafr Alsheikh', size: extra.size ?? 'Normal', shipping_fees: String(fee) } });

test('zone prices are learned from Normal parcels; a second price seen 3+ times is a real zone tier', () => {
  const rows = [
    ...[1, 2, 3, 4, 5].map((i) => feeRow(`c${i}`, `C${i}`, 'Cairo', 64)),
    ...[1, 2, 3].map((i) => feeRow(`k${i}`, `K${i}`, 'El Kalioubia', 75)), ...[4, 5, 6, 7].map((i) => feeRow(`k${i}`, `K${i}`, 'El Kalioubia', 64)),
    ...[1, 2, 3].map((i) => feeRow(`p${i}`, `P${i}`, 'Kafr Alsheikh', 74, { type: 25, pickup: 'Cairo' })),
    feeRow('few', 'F1', 'New Valley', 121),
  ];
  const p = A.learnZonePrices(rows);
  assert.deepEqual([p.get('delivered|Cairo').price, [...p.get('delivered|El Kalioubia').tiers].sort()], [64, [64, 75]]);
  assert.equal(p.get('crp|Cairo').price, 74, 'a customer-return pickup is priced at the CUSTOMER’s city');
  assert.equal(p.has('delivered|New Valley'), false, 'one shipment is not enough to know a price');
});

test('fee findings: bigger size billed above the zone price, bulk orders allowed, one-off far zones, mixed products', () => {
  const learn = [...Array(6)].map((_, i) => feeRow(`n${i}`, `N${i}`, 'Fayoum', 87));
  const cribs = ['A', 'B', 'C', 'D'].map((x, i) => feeRow(`cr${x}`, `CR${x}`, 'Fayoum', i < 2 ? 152 : 87, { size: i < 2 ? 'Light Bulky' : 'X-Large' }));
  const rows = [
    ...learn, ...cribs,
    feeRow('br', 'BR', 'Fayoum', 152, { size: 'Light Bulky' }),       // a bracelet billed as bulky
    feeRow('bulk', 'BULK', 'Fayoum', 301, { size: 'Light Bulky' }),   // 10 dash cams: fine
    feeRow('far', 'FAR', 'Fayoum', 121),                              // one-off far-zone price
    feeRow('big', 'BIG', 'Fayoum', 87, { size: 'X-Large' }),          // X-Large at the normal price: fine
  ];
  const ordersByTrk = new Map([
    ['BR', { id: 1, product: 'سوار', quantity: 1 }], ['BULK', { id: 2, product: 'داش كام', quantity: 10 }],
    ...['A', 'B', 'C', 'D'].map((x, i) => [`CR${x}`, { id: 10 + i, product: 'سرير', quantity: 1 }]),
    ...learn.map((r, i) => [r.tracking, { id: 100 + i, product: 'نظارة', quantity: 1 }]),
  ]);
  const f = A.feeFindings({ rows, ordersByTrk, start: '2026-11-01' });
  const by = (k) => f.filter((a) => a.kind === k);
  assert.deepEqual(by('fee_size').map((a) => [a.tracking, a.severity, a.details.extra]).sort(),
    [['BR', 'medium', 74.1], ['CRA', 'low', 74.1], ['CRB', 'low', 74.1]], 'crib rows fold under the product alert');
  assert.deepEqual(by('fee_zone').map((a) => [a.tracking, a.details.extra]), [['FAR', 38.76]]);
  assert.deepEqual(by('product_size_mixed').map((a) => [a.details.product, a.details.extra_count, a.details.normal_count]), [['سرير', 2, 2]]);
});

test('price table: per governorate delivered / returned / pickup, cheapest first', () => {
  const rows = [
    ...[1, 2, 3].map((i) => feeRow(`a${i}`, `A${i}`, 'Alexandria', 68)),
    ...[1, 2, 3].map((i) => feeRow(`r${i}`, `R${i}`, 'Alexandria', 58, { status: 46 })),
    ...[1, 2, 3].map((i) => feeRow(`c${i}`, `C${i}`, 'Cairo', 64)),
  ];
  assert.deepEqual(A.priceTable(rows).map((c) => [c.city, c.delivered, c.returned]), [['Cairo', 64, null], ['Alexandria', 68, 58]]);
});

/* ── payouts: Bosta's own schedule ────────────────────────────────────────── */
test('payout cutoff: Wednesday pays through Monday, Monday pays through Friday', () => {
  assert.equal(A.payoutCutoff('2026-12-02'), '2026-11-30');
  assert.equal(A.payoutCutoff('2026-11-30'), '2026-11-27');
  assert.equal(A.payoutCutoff('2026-12-01'), null);
  assert.equal(A.payoutCutoff('2026-12-09'), '2026-12-07', 'last Wednesday payout (old schedule)');
});

test('payout cutoff from 10 Dec 2026: Sunday, Tuesday, Thursday — each pays through two days before', () => {
  assert.equal(A.payoutCutoff('2026-12-10'), '2026-12-08', 'Thursday pays Mon + Tue');
  assert.equal(A.payoutCutoff('2026-12-13'), '2026-12-11', 'Sunday pays Wed + Thu (+ Fri)');
  assert.equal(A.payoutCutoff('2026-12-15'), '2026-12-13', 'Tuesday pays Sat + Sun');
  assert.equal(A.payoutCutoff('2026-12-14'), null, 'no Monday payout any more');
  assert.equal(A.payoutCutoff('2026-12-16'), null, 'no Wednesday payout any more');
  assert.deepEqual(A.payoutDays('2026-12-07', '2026-12-17'), ['2026-12-07', '2026-12-09', '2026-12-10', '2026-12-13', '2026-12-15', '2026-12-17']);
  assert.equal(A.nextPayoutDay('2026-12-10', true), '2026-12-13');
  assert.equal(A.nextPayoutDay('2026-12-11', false), '2026-12-13');
});

test('first three-a-week transfer (THUCOD10DEC26) replayed from the real ledger: exact, 15 EGP fee', () => {
  const L = [
    [13733513, 4, '2365.00', '673285.37', '2026-12-08T12:02:02Z', { cashout_id: 'THUCOD10DEC26' }],
    [13737361, 0, '153857.00', '827142.37', '2026-12-08T21:59:59Z'],
    [13737362, 1, '12779.40', '814362.97', '2026-12-08T21:59:59Z'],
    [13754145, 18, '25.00', '814337.97', '2026-12-09T00:00:00Z', { transaction_id: 'Transfer_Fees-09122026', cashout_id: 'WEDCOD09DEC26' }],
    [13759771, 2, '675625.37', '138712.60', '2026-12-09T00:00:00Z', { transaction_id: 'WEDCOD09DEC26' }],
    [13761003, 0, '256668.00', '395380.60', '2026-12-09T21:59:59Z'],
    [13761004, 1, '23183.04', '372197.56', '2026-12-09T21:59:59Z'],
    [13774276, 18, '15.00', '372182.56', '2026-12-10T00:00:00Z', { transaction_id: 'Transfer_Fees-10122026', cashout_id: 'THUCOD10DEC26' }],
    [13776948, 2, '138697.60', '233484.96', '2026-12-10T00:00:00Z', { transaction_id: 'THUCOD10DEC26' }],
  ].map(([bosta_id, category, amount, balance, transaction_date, extra = {}]) => ({ bosta_id, category, amount, balance, transaction_date, ...extra }));
  const c = A.cashoutsWithExpected(L);
  assert.deepEqual(c.map((x) => [x.code, x.expected, x.diff]), [['WEDCOD09DEC26', 675625.37, 0], ['THUCOD10DEC26', 138697.6, 0]]);
  const f = A.computeFindings({ orders: [], rows: [], wallet: L, today: '2026-12-10', now: NOW });
  assert.equal(f.alerts.filter((a) => a.kind === 'cashout_short' || a.kind === 'cashout_skipped').length, 0);
  assert.equal(A.transferFee(L), 15);
  const next = A.nextPayout(L, '2026-12-10');
  assert.deepEqual([next.day, next.cutoff, next.transfer_fee, next.complete], ['2026-12-13', '2026-12-11', 15, false]);
  assert.equal(next.amount, 233469.96, 'Wed 9 Dec so far − 15; Thu + Fri still to come');
});

test('expected transfer = balance at the cutoff − fee; held money is flagged, and caught up later', () => {
  let id = 0, bal = 0;
  const L = [];
  const line = (category, amount, ts, extra = {}) => { const s = { 0: 1, 3: 1 }[category] ? 1 : -1; bal = Math.round((bal + s * amount) * 100) / 100; L.push({ bosta_id: ++id, category, amount: String(amount), balance: String(bal), transaction_date: ts, ...extra }); };
  line(0, 1000, '2026-11-20T21:59:59Z');                                     // Fri 20
  line(0, 500, '2026-11-21T21:59:59Z');                                      // Sat 21 (after Monday's cutoff)
  line(18, 25, '2026-11-23T00:00:00Z', { transaction_id: 'TF1', cashout_id: 'MON23' });
  line(2, 900, '2026-11-23T00:00:00Z', { transaction_id: 'MON23' });        // due 975 → 75 held
  line(0, 300, '2026-11-22T21:59:59Z');                                      // Sun 22
  line(0, 200, '2026-11-23T21:59:59Z');                                      // Mon 23
  line(4, 50, '2026-11-24T09:00:00Z');                                       // packing after Wednesday's cutoff
  line(18, 25, '2026-11-25T00:00:00Z', { transaction_id: 'TF2', cashout_id: 'WED25' });
  line(2, 1050, '2026-11-25T00:00:00Z', { transaction_id: 'WED25' });       // 75 held + 500 + 300 + 200 − 25
  const c = A.cashoutsWithExpected(L);
  assert.deepEqual(c.map((x) => [x.code, x.expected, x.diff, x.caught_up_on ?? null]), [['MON23', 975, -75, '2026-11-25'], ['WED25', 1050, 0, null]]);
  const f = A.computeFindings({ orders: [], rows: [], wallet: L, today: '2026-11-26', now: NOW });
  assert.deepEqual(f.alerts.filter((a) => a.kind === 'cashout_short').map((a) => [a.severity, a.details.held]), [['low', 75]]);

  const next = A.nextPayout(L, '2026-11-26');
  assert.equal(next.day, '2026-11-30');
  assert.equal(next.cutoff, '2026-11-27');
  assert.equal(next.complete, false, 'Thursday/Friday not closed yet');
  assert.equal(next.amount, -75, 'only the packing bought after the last cutoff so far, minus the fee');
});

/* ── stage 3 ─────────────────────────────────────────────────────────────── */
const jwt = (payload) => `Bearer x.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;

test('tokenInfo reads the expiry from the JWT and never needs the network', () => {
  const t = A.tokenInfo(jwt({ exp: Date.parse('2026-12-10T19:41:06Z') / 1000, iat: Date.parse('2026-11-26T19:41:06Z') / 1000 }), new Date('2026-12-02T10:00:00Z'));
  assert.equal(t.expires_at, '2026-12-10T19:41:06.000Z');
  assert.equal(t.issued_at, '2026-11-26T19:41:06.000Z');
  assert.equal(t.days_left, 8);
  assert.equal(t.expired, false);
  const gone = A.tokenInfo(jwt({ exp: Date.parse('2026-12-01T00:00:00Z') / 1000 }), new Date('2026-12-02T00:00:00Z'));
  assert.equal(gone.expired, true);
  assert.equal(gone.hours_left, -24);
  assert.equal(A.tokenInfo(null), null);
  assert.equal(A.tokenInfo('Bearer not-a-jwt'), null);
});

test('fixTarget follows Bosta: back with us → returned, on its way back → returning, out again → shipped', () => {
  assert.deepEqual(A.fixTarget({ state_code: 30, type_code: 20, cod: null }), { status: 'جاري الإعادة', why: 'returning', expected_cod: 0 });
  assert.deepEqual(A.fixTarget({ state_code: 46, type_code: 20 }), { status: 'تم الإرجاع', why: 'returned', expected_cod: 0 });
  assert.equal(A.fixTarget({ state_code: 49, type_code: 10 }).status, 'جاري الإعادة');
  assert.deepEqual(A.fixTarget({ state_code: 41, type_code: 10, cod: '1689' }), { status: 'تم الشحن', why: 'in_transit', expected_cod: 1689 });
  assert.equal(A.fixTarget({ state_code: 47, type_code: 10, cod: null }).status, 'تم الشحن', 'an exception may still deliver');
});

test('fixTarget never touches a real delivery, a lost parcel, or an unknown state', () => {
  assert.deepEqual(A.fixTarget({ state_code: 45, type_code: 10 }), { status: null, why: 'delivered' });
  assert.deepEqual(A.fixTarget({ state_code: 100, type_code: 10 }), { status: null, why: 'lost' });
  assert.deepEqual(A.fixTarget(null), { status: null, why: 'unknown' });
  assert.deepEqual(A.fixTarget({ state_code: null }), { status: null, why: 'unknown' });
});

test('syncedPrice = what Bosta collected + the deposit already paid', () => {
  assert.equal(A.syncedPrice({ price: '1780', has_deposit: false, deposit: '0' }, '1689'), 1689);
  assert.equal(A.syncedPrice({ price: '1780', has_deposit: true, deposit: '200' }, 1489), 1689);
  assert.equal(A.syncedPrice({ price: '1780', has_deposit: false, deposit: '200' }, 1489), 1489, 'a deposit flag off means no deposit');
});

test('reportDue waits for the last day of the month to have LATE_DAYS for its money', () => {
  assert.equal(A.reportDue('2026-11', '2026-12-02'), false);
  assert.equal(A.reportDue('2026-11', '2026-12-03'), true);
  assert.equal(A.prevMonth('2026-12-03'), '2026-11');
  assert.equal(A.prevMonth('2027-01-05'), '2026-12');
});

test('monthReport counts only that month\'s open problems; owner cuts and caught-up transfers are not problems', () => {
  const payload = {
    to: '2026-11-30',
    summary: {
      ours: { orders: 10, asked: 10000, credited: 9500, short_amount: 300 },
      bosta: { collected: 9500, fees: 700, kinds: {} },
      wallet: { opening: 0, closing: 100, equation_ok: true },
    },
    cashouts: [{ day: '2026-11-11', amount: 5, expected: 10, diff: -5, caught_up_on: '2026-11-23' }],
  };
  const alerts = [
    { kind: 'fake_delivery', severity: 'high', order_id: 1, expected: '1689', actual: '0', details: { delivered_day: '2026-11-29', bosta_state: 'In transit' } },
    { kind: 'not_credited', severity: 'high', order_id: 2, expected: '500', actual: '0', details: { delivered_day: '2026-11-30' } },
    { kind: 'not_credited', severity: 'high', order_id: 3, expected: '900', actual: '0', details: { delivered_day: '2026-11-20' }, resolved_at: '2026-11-22' },
    { kind: 'not_credited', severity: 'high', order_id: 4, expected: '700', actual: '0', details: { delivered_day: '2026-12-01' } },
    { kind: 'cod_short', severity: 'low', order_id: 5, expected: '1780', actual: '1689', details: { delivered_day: '2026-11-09', by_business: true } },
    { kind: 'fee_size', severity: 'low', order_id: 6, details: { day: '2026-11-10', extra: 74.1 } },
    { kind: 'cashout_short', severity: 'low', details: { day: '2026-11-11', held: 5, caught_up_on: '2026-11-23' } },
  ];
  const r = A.monthReport({ month: '2026-11', payload, alerts, fixes: [{ kind: 'price_sync', order_id: 9, before: { price: 10 }, after: { price: 9 }, fixed_by: 'x', fixed_at: 't' }], now: NOW });
  assert.equal(r.open.fake_delivery.count, 1);
  assert.equal(r.open.fake_delivery.amount, 1689);
  assert.equal(r.open.not_credited.count, 1, 'the resolved one and December\'s one are not November\'s problems');
  assert.equal(r.open.cod_cuts.amount, 91);
  assert.equal(r.open.cod_cuts.by_you, 1);
  assert.equal(r.open.fee_extra.amount, 74.1);
  assert.equal(r.open.cashout_short.count, 0, 'caught up later');
  assert.equal(r.problems, 2);
  assert.equal(r.verdict, 'issues');
  assert.equal(r.fixes.length, 1);
  assert.equal(r.delivered.orders, 10);
  assert.equal(A.monthReport({ month: '2026-11', payload, alerts: alerts.slice(4), now: NOW }).verdict, 'ok');
});
