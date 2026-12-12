'use strict';

/* Bosta's effective-dated price list (services/bostaPricing.js) and the fee
   checker across the 13 Dec 2026 cutover. Run: node --test src/services/bostaPricing.test.js */

const test   = require('node:test');
const assert = require('node:assert/strict');
const P = require('./bostaPricing');
const A = require('./bostaAccounting');

test('no written list before 13 Dec 2026 (old prices are learned from the rows)', () => {
  assert.equal(P.listPrice({ day: '2026-12-12', kind: 'delivered', city: 'Cairo' }), null);
});

test('the 13 Dec list: zone, kind, size surcharge, bulky, remote +3', () => {
  const at = (kind, city, size) => P.listPrice({ day: '2026-12-13', kind, city, size });
  assert.deepEqual(at('delivered', 'Cairo'), { zone: 'cairo', normal: 70, price: 70, allowed: 73 });
  assert.deepEqual(at('returned', 'Sohag'), { zone: 'near_upper', normal: 90, price: 90, allowed: 90 });
  assert.equal(at('crp', 'Alexandria').price, 86);
  assert.equal(at('exchange', 'New Valley').price, 149);
  assert.equal(at('delivered', 'Behira').price, 82, 'Behira is in the Delta group on the new list');
  assert.equal(at('delivered', 'El Kalioubia').allowed, 85);
  assert.equal(at('delivered', 'Giza', 'Large').price, 76);
  assert.equal(at('delivered', 'Giza', 'X-Large').price, 81);
  assert.equal(at('delivered', 'Giza', 'White Bag').price, 87);
  assert.equal(at('delivered', 'Aswan', 'Light Bulky').price, 179);
  assert.equal(at('returned', 'Red Sea', 'Heavy Bulky').price, 766);
  assert.equal(at('delivered', 'Atlantis'), null, 'unknown governorate → no guess');
});

test('total cost = (list + insurance 10 + opening 7) × 1.14; no opening fee on a customer pickup', () => {
  assert.equal(P.totalCost({ day: '2026-12-13', kind: 'delivered', city: 'Cairo' }), 99.18);
  assert.equal(P.totalCost({ day: '2026-12-13', kind: 'delivered', city: 'Cairo', remote: true }), 102.6);
  assert.equal(P.totalCost({ day: '2026-12-13', kind: 'crp', city: 'Cairo' }), 103.74);
});

test('remote areas: whole words from the customer address', () => {
  assert.equal(P.isRemoteArea('شبرا الخيمة - شارع 15 مايو'), true);
  assert.equal(P.isRemoteArea('مركز الصف قرية'), true);
  assert.equal(P.isRemoteArea('الصفا عمارة 3'), false);
  assert.equal(P.isRemoteArea('شارع السلام - المعادي'), false);
});

/* the fee checker */
const row = (id, city, fee, { day = '2026-11-20', status = 45, size = 'Normal', type = 10 } = {}) => ({
  row_id: id, tracking: id.toUpperCase(), cycle_date: `${day}T10:00:00Z`, type, status,
  raw: { dropoff_city: city, pickup_city: 'Kafr Alsheikh', size, shipping_fees: String(fee), delivered_at: status === 45 ? `${day}T10:00:00Z` : null } });

test('new prices never mix into the learned old ones', () => {
  const rows = [...[1, 2, 3].map((i) => row(`o${i}`, 'Cairo', 64)), ...[1, 2, 3, 4, 5].map((i) => row(`n${i}`, 'Cairo', 70, { day: '2026-12-14' }))];
  assert.equal(A.learnZonePrices(rows).get('delivered|Cairo').price, 64);
});

test('fee checker after 13 Dec: list prices pass, old price passes, overcharge alerts', () => {
  const learn = [1, 2, 3].map((i) => row(`l${i}`, 'Cairo', 64));
  const rows = [
    ...learn,
    row('new', 'Cairo', 70, { day: '2026-12-14' }),                       // new list
    row('remote', 'Giza', 73, { day: '2026-12-14' }),                     // remote +3
    row('old', 'Cairo', 64, { day: '2026-12-14' }),                       // went out before: old price
    row('large', 'Cairo', 76, { day: '2026-12-14', size: 'Large' }),      // Large +6 = the list
    row('ret', 'Cairo', 65, { day: '2026-12-15', status: 46 }),           // new return price
    row('far', 'Cairo', 82, { day: '2026-12-14' }),                       // billed a farther zone
    row('bag', 'Cairo', 87, { day: '2026-12-14', size: 'White Bag' }),    // a white bag — bigger than it should be?
    row('before', 'Cairo', 70, { day: '2026-12-12' }),                    // new price BEFORE the cutover
  ];
  const f = A.feeFindings({ rows, ordersByTrk: new Map(), start: '2026-11-01' });
  assert.deepEqual(f.map((a) => [a.kind, a.tracking, a.expected, a.details.list ?? null]).sort(),
    [['fee_size', 'BAG', 70, '2026-12-13'], ['fee_zone', 'BEFORE', 64, null], ['fee_zone', 'FAR', 70, '2026-12-13']]);
});

test('price table shows the new list next to the learned old price', () => {
  const rows = [1, 2, 3].map((i) => row(`c${i}`, 'Cairo', 64));
  const [c] = A.priceTable(rows);
  assert.deepEqual([c.delivered, c.new_delivered, c.new_returned, c.new_crp], [64, 70, 65, 81]);
});

test('list check: the first real charges on the new list — at list, below (plan discount / old price), above', () => {
  const rows = [
    ...[1, 2, 3].map((i) => row(`l${i}`, 'Cairo', 64)),
    row('a', 'Cairo', 70, { day: '2026-12-14' }), row('r', 'Giza', 73, { day: '2026-12-14' }),
    row('o', 'Cairo', 64, { day: '2026-12-14' }), row('d', 'Cairo', 67, { day: '2026-12-14' }),
    row('x', 'Cairo', 82, { day: '2026-12-14' }),
  ];
  const c = A.listCheck(rows);
  assert.deepEqual([c.count, c.at_list, c.below, c.old_price, c.above, c.above_sum], [5, 2, 2, 1, 1, 10.26]);
});
