'use strict';

/* «محاسبة بوسطة» — the pure part (no DB, no network). Unit-tested in bostaAccounting.test.js.

   Inputs come from three tables the sync fills (services/bostaAccountingSync.js):
     • wallet  — Bosta's wallet ledger (one line per movement: daily COD, daily fees, cashouts…)
     • rows    — the per-order rows behind each daily COD line (/wallet/cycles)
     • checks  — a delivery's live state + COD history, fetched only for suspicious orders
   …plus our own orders. Out come the alerts, the per-day table and the month summary.

   Wallet categories (Bosta): 0 daily COD in · 1 daily fees · 2 cashout to the bank ·
   3 compensation (+) · 4 packing material (−) · 18 transfer fee (−) · others: sign read
   from the ledger itself. Row kinds: type 10 + status 45 delivered, type 10 otherwise
   returned, 25 customer return pickup, 30 exchange. */

const DELIVERED = 'تم التوصيل';
const START = '2026-11-01';          // alerts only from here on (October was audited by hand)
const LATE_DAYS = 2;                 // delivered N days ago and still no money → alert
const CHECK_MAX_AGE_H = 20;          // re-read a suspicious delivery's state at most ~daily

const SIGN = { 0: 1, 1: -1, 2: -1, 3: 1, 4: -1, 18: -1 };

const num = (x) => {
  if (x === null || x === undefined || x === '') return 0;
  if (typeof x === 'number') return Number.isFinite(x) ? x : 0;
  const v = Number(String(x).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(v) ? v : 0;
};
const r2 = (x) => Math.round(x * 100) / 100;

/** Cairo calendar day (YYYY-MM-DD) of a timestamp. Egypt is UTC+2 (no DST in this data). */
function cairoDay(ts) {
  if (!ts) return null;
  const t = ts instanceof Date ? ts.getTime() : new Date(ts).getTime();
  if (!Number.isFinite(t)) return null;
  return new Date(t + 2 * 3.6e6).toISOString().slice(0, 10);
}
function daysBetween(a, b) {               // b − a in whole days, both YYYY-MM-DD
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5);
}
function addDays(day, n) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
}

function kindOf(row) {
  const type = Number(row.type), status = Number(row.status);
  if (type === 10 && status === 45) return 'delivered';
  if (type === 10) return 'returned';
  if (type === 25) return 'crp';
  if (type === 30) return 'exchange';
  return `t${type}`;
}
/** Money Bosta credited for a row: cash at the door + electronic payment + the refused-delivery fee. */
const rowMoney = (r) => num(r.cash_collected) + num(r.online_amount ?? r.online_payment_amount) + num(r.flex_amount ?? r.flex_ship_amount);

/** What we asked Bosta to collect: the order price minus any deposit already paid. */
function askedAmount(o) {
  return Math.max(0, num(o.price) - (o.has_deposit ? num(o.deposit) : 0));
}

const splitTrk = (s) => String(s ?? '').split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);

/** tracking → order (current tracking wins; older resend trackings map to the same order). */
function indexOrders(orders) {
  const byTrk = new Map();
  for (const o of orders) { const t = String(o.trk ?? '').trim(); if (t) byTrk.set(t, o); }
  for (const o of orders) for (const p of splitTrk(o.prev)) if (!byTrk.has(p)) byTrk.set(p, o);
  return byTrk;
}
function indexRows(rows) {
  const byTrk = new Map();
  for (const r of rows) { const t = String(r.tracking).trim(); (byTrk.get(t) ?? byTrk.set(t, []).get(t)).push(r); }
  return byTrk;
}
function orderTrackings(o) { return [String(o.trk ?? '').trim(), ...splitTrk(o.prev)].filter(Boolean); }

/** The delivered rows credited for an order (its tracking or an older resend tracking). */
function creditedRows(o, rowsByTrk) {
  const out = [];
  for (const t of orderTrackings(o)) for (const r of rowsByTrk.get(t) ?? []) if (kindOf(r) === 'delivered') out.push(r);
  return out;
}

/** Fee parts × 1.14 VAT — Bosta's own formula; any row that disagrees is a billing error. */
function feeMathError(r) {
  const raw = r.raw ?? r;
  const parts = num(raw.shipping_fees) + num(raw.insurance_fees) + num(raw.opening_package_fees) + num(raw.collection_fees)
    + num(raw.cod_fees) + num(raw.pos_fees) + num(raw.expedite_fees) + num(raw.testing_package_fees) + num(raw.flex_ship_fees)
    + num(raw.escrow_fees) + num(raw.fulfillment_fees)
    - num(raw.bundle_discount) - num(raw.rto_discount) - num(raw.zero_discount_fees) - num(raw.promotion_discount_amount);
  const total = num(raw.bosta_fees);
  return Math.abs(r2(parts * 1.14) - total) > 0.06 ? { parts: r2(parts), expected: r2(parts * 1.14), charged: total } : null;
}

/** Ledger continuity: every line's balance = previous balance ± its amount. Sorted by Bosta id. */
function ledgerBreaks(wallet) {
  const w = [...wallet].sort((a, b) => Number(a.bosta_id) - Number(b.bosta_id));
  const out = [];
  for (let i = 1; i < w.length; i++) {
    const prev = num(w[i - 1].balance), cur = num(w[i].balance), amt = num(w[i].amount);
    const s = SIGN[w[i].category];
    const ok = s ? Math.abs(prev + s * amt - cur) < 0.05 : (Math.abs(prev + amt - cur) < 0.05 || Math.abs(prev - amt - cur) < 0.05);
    if (!ok) out.push({ bosta_id: w[i].bosta_id, category: w[i].category, day: cairoDay(w[i].transaction_date), before: prev, amount: amt, after: cur, gap: r2(cur - (prev + (s ?? 1) * amt)) });
  }
  return out;
}

/** Signed effect of each wallet line (+ into the wallet, − out of it). */
function signedAmounts(wallet) {
  const w = [...wallet].sort((a, b) => Number(a.bosta_id) - Number(b.bosta_id));
  return w.map((t, i) => {
    const s = SIGN[t.category];
    if (s) return { ...t, signed: s * num(t.amount) };
    const prev = i > 0 ? num(w[i - 1].balance) : null;
    const signed = prev !== null && Math.abs(prev - num(t.amount) - num(t.balance)) < 0.05 ? -num(t.amount) : num(t.amount);
    return { ...t, signed };
  });
}

/** Bosta's payout days (see PAYOUT_SCHEDULES below) between from..to inclusive. */
function payoutDays(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) if (payoutCutoff(d)) out.push(d);
  return out;
}
function nextPayoutDay(today, paidToday) {
  for (let i = 0; i < 8; i++) {
    const d = addDays(today, i);
    if (payoutCutoff(d) && !(i === 0 && paidToday)) return d;
  }
  return null;
}


/* ════════════════════════════════════════════════════════════════════════════
   Stage 2 — every shipment's fee against the price Bosta itself charges for its zone.
   Prices are LEARNED from the stored rows (no hand-typed table to go stale):
     • zone  = the customer's governorate: dropoff city, but the PICKUP city for a
               customer-return pickup (CRP), which Bosta prices where it collects;
     • price = the base shipping fee most often charged there for a Normal parcel;
     • tiers = any other Normal price seen ≥ 3 times there (e.g. Kalioubia 64 and 75):
               real Bosta zones, not errors.
   A shipment above its zone price is either a bigger size (Light Bulky / White Bag
   — the only sizes that cost more; Large / X-Large cost the same as Normal) or a
   one-off far-zone price (usually the real address is elsewhere). Bulk orders
   (3+ pieces) are allowed to be big. VAT (14%) is added to every extra.

   Effective-dated (2026-12-13, Bosta's fuel-cost list — services/bostaPricing.js):
   prices are learned ONLY from shipments before the cutover, so the new prices
   never mix into the old ones. A shipment delivered / returned on or after it is
   checked against the written list instead: zone price + the size surcharge
   (Large +6, X-Large +11 are the list, not an alert) + the remote-area +3 on
   Cairo / Giza / Kalioubia. One still billed at the old (lower) price passes.
   ════════════════════════════════════════════════════════════════════════════ */
const P = require('./bostaPricing');
const VAT = 1.14;
const TIER_MIN = 3;
const BULK_QTY = 3;

const rawOf = (r) => r.raw ?? r;
function zoneOf(r) {
  const raw = rawOf(r);
  const kind = kindOf(r);
  const city = kind === 'crp' ? (raw.pickup_city ?? r.pickup_city) : (raw.dropoff_city ?? r.dropoff_city);
  return { kind, city: city || '—', key: `${kind}|${city || '—'}` };
}
const sizeOf = (r) => String(rawOf(r).size ?? r.size ?? 'Normal');
const baseFee = (r) => num(rawOf(r).shipping_fees ?? r.shipping_fees);
/** The day a shipment's price is set by: delivered → its delivery day, else the wallet row's day. */
const priceDay = (r) => cairoDay(rawOf(r).delivered_at ?? r.delivered_at) ?? cairoDay(r.cycle_date);
const onNewList = (r) => { const d = priceDay(r); return !!d && d >= P.CUTOVER; };
const LIST_SIZES = new Set(['Normal', 'Small', 'Medium', 'Large', 'X-Large']);   // their surcharge is the list

/** zone key → { price, tiers:Set, count } from the Normal parcels in `rows` (before the cutover only). */
function learnZonePrices(rows) {
  const seen = new Map();
  for (const r of rows) {
    if (sizeOf(r) !== 'Normal' || onNewList(r)) continue;
    const z = zoneOf(r);
    const m = seen.get(z.key) ?? seen.set(z.key, new Map()).get(z.key);
    const f = baseFee(r);
    m.set(f, (m.get(f) ?? 0) + 1);
  }
  const out = new Map();
  for (const [key, m] of seen) {
    const sorted = [...m.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    const count = sorted.reduce((s, [, c]) => s + c, 0);
    if (count < TIER_MIN) continue;                                   // too few to know the price
    out.set(key, { price: sorted[0][0], tiers: new Set(sorted.filter(([, c]) => c >= TIER_MIN).map(([f]) => f)), count });
  }
  return out;
}

/** One shipment against its zone price → null when the price isn't known, else
    { expected (the zone's Normal price), flag: 'size' | 'zone' | null }. */
function judgeFee(r, prices) {
  const z = zoneOf(r), base = baseFee(r), size = sizeOf(r);
  if (onNewList(r)) {
    const lp = P.listPrice({ day: priceDay(r), kind: z.kind, city: z.city, size });
    if (!lp) return null;                                             // unknown governorate / size: no guess
    const roomy = lp.allowed - lp.price;                              // the remote-area +3 where it can apply
    let flag = null;
    if (base > lp.allowed + 0.5) flag = size === 'Normal' ? 'zone' : 'size';
    else if (!LIST_SIZES.has(size) && base > lp.normal + roomy + 0.5) flag = 'size';   // White Bag / bulky = bigger than it should be?
    return { expected: lp.normal, flag };
  }
  const p = prices.get(z.key); if (!p) return null;
  let flag = null;
  if (base > p.price + 0.5) {
    if (size !== 'Normal') flag = 'size';
    else if (!p.tiers.has(base)) flag = 'zone';                       // not a real second zone price
  }
  return { expected: p.price, flag };
}

/** The fee findings for rows since `start`; `learnFrom` = all stored rows (prices). */
function feeFindings({ rows, learnFrom = rows, ordersByTrk, start = START }) {
  const prices = learnZonePrices(learnFrom);
  const alerts = [];
  const perProduct = new Map();          // product → { normal, extra:[{size, extra}], sizes:{} }
  for (const r of learnFrom) {
    const o = ordersByTrk.get(String(r.tracking).trim());
    if (!o?.product || num(o.quantity) >= BULK_QTY) continue;
    const j = judgeFee(r, prices); if (!j) continue;
    const pp = perProduct.get(o.product) ?? perProduct.set(o.product, { normal: 0, extra: 0, extraSum: 0, sizes: {} }).get(o.product);
    const size = sizeOf(r);
    pp.sizes[size] = (pp.sizes[size] ?? 0) + 1;
    if (j.flag === 'size') { pp.extra++; pp.extraSum += (baseFee(r) - j.expected) * VAT; } else pp.normal++;
  }
  const mixed = new Set();
  for (const [product, pp] of perProduct) {
    if (pp.extra >= 2 && pp.normal >= 2) {
      mixed.add(product);
      alerts.push({ kind: 'product_size_mixed', severity: 'medium', key: `product_size_mixed:${product}`, order_id: null, tracking: null,
        expected: null, actual: r2(pp.extraSum), details: { product, sizes: pp.sizes, extra_count: pp.extra, normal_count: pp.normal, avg_extra: r2(pp.extraSum / pp.extra) } });
    }
  }
  for (const r of rows) {
    const day = cairoDay(r.cycle_date);
    if (!day || day < start) continue;
    const j = judgeFee(r, prices); if (!j || !j.flag) continue;
    const z = zoneOf(r), base = baseFee(r), size = sizeOf(r);
    const trk = String(r.tracking).trim();
    const o = ordersByTrk.get(trk);
    const extra = r2((base - j.expected) * VAT);
    const list = onNewList(r) ? P.CUTOVER : undefined;                // which price list it was checked against
    if (j.flag === 'size') {
      if (o && num(o.quantity) >= BULK_QTY) continue;                // a bulk order may be big
      alerts.push({ kind: 'fee_size', severity: o?.product && mixed.has(o.product) ? 'low' : 'medium', key: `fee_size:${r.row_id}`,
        order_id: o?.id ?? null, tracking: trk, expected: j.expected, actual: base,
        details: { day, kind: z.kind, city: z.city, size, extra, quantity: o ? num(o.quantity) || 1 : null, list } });
    } else {
      alerts.push({ kind: 'fee_zone', severity: 'low', key: `fee_zone:${r.row_id}`, order_id: o?.id ?? null, tracking: trk,
        expected: j.expected, actual: base, details: { day, kind: z.kind, city: z.city, extra, list } });
    }
  }
  return alerts;
}

/** The page's price list: per governorate, Bosta's delivered / returned / pickup price. */
function priceTable(rows) {
  const prices = learnZonePrices(rows);
  const cities = new Map();
  for (const [key, p] of prices) {
    const [kind, city] = key.split('|');
    if (!['delivered', 'returned', 'crp'].includes(kind)) continue;
    const c = cities.get(city) ?? cities.set(city, { city, delivered: null, returned: null, crp: null, other: [], count: 0 }).get(city);
    c[kind] = p.price;
    if (kind === 'delivered') { c.count = p.count; c.other = [...p.tiers].filter((f) => f !== p.price).sort((a, b) => a - b); }
  }
  /* Bosta's written list from 13 Dec 2026, next to what we used to pay */
  for (const c of cities.values()) {
    const at = (kind) => P.listPrice({ day: P.CUTOVER, kind, city: c.city })?.normal ?? null;
    c.new_delivered = at('delivered'); c.new_returned = at('returned'); c.new_crp = at('crp');
  }
  return [...cities.values()].filter((c) => c.delivered !== null || c.returned !== null)
    .sort((a, b) => (a.delivered ?? 999) - (b.delivered ?? 999) || b.count - a.count);
}


/** The first real charges on the 13 Dec 2026 list: every shipment on or after the
    cutover vs the list price (zone + size; the remote +3 counts as «at list»).
    below = our plan prices it lower than the email (a discount, or still the old
    price for a parcel that went out before), above = over the list. */
function listCheck(rows) {
  const out = { from: P.CUTOVER, count: 0, at_list: 0, below: 0, above: 0, old_price: 0, below_sum: 0, above_sum: 0, by_kind: {} };
  const prices = learnZonePrices(rows);
  for (const r of rows) {
    if (!onNewList(r)) continue;
    const z = zoneOf(r), base = baseFee(r);
    const lp = P.listPrice({ day: priceDay(r), kind: z.kind, city: z.city, size: sizeOf(r) });
    if (!lp) continue;
    const k = out.by_kind[z.kind] ?? (out.by_kind[z.kind] = { count: 0, at_list: 0, below: 0, above: 0 });
    out.count++; k.count++;
    if (base > lp.allowed + 0.5) { out.above++; k.above++; out.above_sum += (base - lp.allowed) * VAT; }
    else if (base >= lp.price - 0.5) { out.at_list++; k.at_list++; }
    else {
      out.below++; k.below++; out.below_sum += (lp.price - base) * VAT;
      if (sizeOf(r) === 'Normal' && prices.get(z.key)?.tiers.has(base)) out.old_price++;
    }
  }
  out.below_sum = r2(out.below_sum); out.above_sum = r2(out.above_sum);
  return out;
}

/* ════════════════════════════════════════════════════════════════════════════
   Payouts — Bosta's own schedule (its cashout guide in the dashboard).
   Until Wed 9 Dec 2026 — twice a week (codes MONCOD / WEDCOD):
     Wednesday pays Sat + Sun + Mon           → cutoff = Monday   (day − 2)
     Monday    pays Tue + Wed + Thu (+ Fri)   → cutoff = Friday   (day − 3)
   From Thu 10 Dec 2026 — three times a week (SUNCOD / TUECOD / THUCOD):
     Tuesday   pays Sat + Sun                 → cutoff = Sunday   (day − 2)
     Thursday  pays Mon + Tue                 → cutoff = Tuesday  (day − 2)
     Sunday    pays Wed + Thu (+ Fri)         → cutoff = Friday   (day − 2)
   So a payout = the wallet balance at the end of its cutoff day, minus that
   payout's transfer fee (25 EGP before, 15 EGP since THUCOD10DEC26). Everything
   posted after the cutoff (later days, packing bought after it) waits for the
   next payout. Checked on every transfer since Oct 26 2026: exact to the
   piastre, except 11 + 18 Nov when Bosta paid less and caught up on 23 Nov; the
   first new-schedule transfer (Thu 10 Dec, 138,697.60 = Tue 8 Dec − packing − 15)
   is exact too. A transfer on any other weekday has no expected amount (no alert).
   ════════════════════════════════════════════════════════════════════════════ */
const TRANSFER_FEE = 15;                           // fallback when the ledger has no fee line yet
const PAYOUT_SCHEDULES = [                         // weekday (0 = Sunday) → days back to the cutoff
  { from: '0000-00-00', cutoff: { 3: 2, 1: 3 } },
  { from: '2026-12-10', cutoff: { 0: 2, 2: 2, 4: 2 } },
];
function weekday(day) { return new Date(`${day}T12:00:00Z`).getUTCDay(); }
function payoutCutoff(day) {
  if (!day) return null;
  const sched = PAYOUT_SCHEDULES.filter((x) => x.from <= day).pop();
  const back = sched.cutoff[weekday(day)];
  return back ? addDays(day, -back) : null;
}
/** The fee Bosta took on its latest transfer (it changes: 25 → 15 on 10 Dec 2026). */
function transferFee(wallet) {
  const fees = wallet.filter((t) => Number(t.category) === 18).sort((a, b) => Number(a.bosta_id) - Number(b.bosta_id));
  return fees.length ? num(fees[fees.length - 1].amount) : TRANSFER_FEE;
}

/** Money that came in / went out after a cutoff and so waits for a later payout.
    Other transfers and their fees never count: they already left the wallet
    (on the 10 Dec switch, Wednesday's transfer landed after Thursday's cutoff). */
function postedAfter(lines, cut, code = null) {
  return lines.filter((t) => (cairoDay(t.transaction_date) ?? '') > cut
      && Number(t.category) !== 2 && Number(t.category) !== 18
      && !(code && Number(t.category) === 10 && String(t.transaction_id) === code))
    .reduce((sum, t) => sum + t.signed, 0);
}

/** Every past cashout with what was due by Bosta's own schedule. */
function cashoutsWithExpected(wallet) {
  const w = signedAmounts(wallet);
  const out = [];
  for (let i = 1; i < w.length; i++) {
    const o = w[i];
    if (Number(o.category) !== 2) continue;
    const day = cairoDay(o.transaction_date), cut = payoutCutoff(day);
    if (!cut) { out.push({ code: String(o.transaction_id), day, amount: num(o.amount), expected: null, diff: null }); continue; }
    const code = String(o.transaction_id);
    const expected = r2(num(w[i - 1].balance) - postedAfter(w.slice(0, i), cut, code));
    out.push({ code, day, amount: num(o.amount), expected, diff: r2(num(o.amount) - expected) });
  }
  for (let i = 0; i < out.length; i++) {           // money held back, then paid in full by a later transfer?
    if (out[i].diff !== null && out[i].diff < -1) {
      const full = out.slice(i + 1).find((x) => x.diff !== null && Math.abs(x.diff) <= 1);
      out[i].caught_up_on = full ? full.day : null;
    }
  }
  return out;
}

/** The next transfer: when, how much, and which days it pays. */
function nextPayout(wallet, today) {
  if (!wallet.length) return null;
  const w = signedAmounts(wallet);
  const paid = cashoutsWithExpected(wallet);
  const paidToday = paid.some((c) => c.day === today);
  const day = nextPayoutDay(today, paidToday);
  if (!day) return null;
  const cutoff = payoutCutoff(day);
  const upTo = w.filter((t) => (cairoDay(t.transaction_date) ?? '') <= cutoff);
  if (!upTo.length) return null;
  const balance = r2(num(w[w.length - 1].balance) - postedAfter(w, cutoff));
  const last = paid.filter((c) => c.day <= today && payoutCutoff(c.day)).pop();
  const prevCut = last ? payoutCutoff(last.day) : null;
  const inWindow = upTo.filter((t) => !prevCut || (cairoDay(t.transaction_date) ?? '') > prevCut);
  const days = new Map();
  for (const t of inWindow) {
    const c = Number(t.category);
    if (c !== 0 && c !== 1) continue;
    const d = cairoDay(t.transaction_date);
    const x = days.get(d) ?? days.set(d, { day: d, collected: 0, fees: 0, net: 0, orders: 0 }).get(d);
    if (c === 0) { x.collected += num(t.amount); x.orders += Number(t.number_of_orders ?? 0); } else x.fees += num(t.amount);
    x.net = r2(x.collected - x.fees);
  }
  const sumCat = (c) => r2(inWindow.filter((t) => Number(t.category) === c).reduce((s, t) => s + num(t.amount), 0));
  const cycles = [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
  const fee = transferFee(wallet);
  const amount = r2(balance - fee);
  const packing = sumCat(4), compensation = sumCat(3);
  const fromCycles = r2(cycles.reduce((s, c) => s + c.net, 0) - packing + compensation);
  return {
    day, cutoff, amount,
    complete: today > cutoff,                      // the cutoff day's collections are posted at 23:59 that day
    cycles, packing, compensation, transfer_fee: fee,
    carried: r2(balance - fromCycles),             // left from earlier (held back / not paid before)
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   computeFindings — every alert, plus the deliveries worth a live look at Bosta.
   orders: { id, trk, prev, status, price, has_deposit, deposit, delivered_at }
   rows:   cycle rows (tracking, type, status, cash_collected, online_amount, flex_amount,
           bosta_fees, cycle_id, fees_cycle_id, cycle_date, row_id, raw)
   wallet: ledger lines (bosta_id, transaction_id, category, amount, balance,
           transaction_date, rows_synced, rows_expected)
   pickups: Set of tracking numbers we know as return pickups / exchanges
   checks: Map tracking → { state_code, state_value, type_code, hub, courier, cod, cod_changes, checked_at }
   ════════════════════════════════════════════════════════════════════════════ */
function computeFindings({ orders, rows, wallet, pickups = new Set(), checks = new Map(), today, now = new Date(), start = START }) {
  const alerts = [];
  const needLookup = new Set();
  const rowsByTrk = indexRows(rows);
  const ordersByTrk = indexOrders(orders);
  const fresh = (c) => c && (now.getTime() - new Date(c.checked_at).getTime()) < CHECK_MAX_AGE_H * 3.6e6;
  const add = (a) => alerts.push(a);

  /* 1) every order we delivered: did its money land, and at the right amount? */
  for (const o of orders) {
    if (o.status !== DELIVERED || !o.delivered_at) continue;
    const day = cairoDay(o.delivered_at);
    if (!day || day < start) continue;
    const asked = askedAmount(o);
    const credited = creditedRows(o, rowsByTrk);
    const trk = String(o.trk ?? '').trim();
    const chk = checks.get(trk);
    if (!credited.length) {
      const returned = orderTrackings(o).flatMap((t) => rowsByTrk.get(t) ?? []).find((r) => kindOf(r) === 'returned');
      if (returned) {
        add({ kind: 'returned_but_delivered', severity: 'high', key: `returned_but_delivered:${o.id}`, order_id: o.id, tracking: trk, expected: asked, actual: 0,
          details: { delivered_day: day, bosta_day: cairoDay(returned.cycle_date), return_fee: num(returned.bosta_fees) } });
        continue;
      }
      const age = daysBetween(day, today);
      if (age < LATE_DAYS) continue;                        // normal: money lands 1–2 days later
      if (!fresh(chk)) needLookup.add(trk);
      if (chk && Number(chk.state_code) !== 45) {
        add({ kind: 'fake_delivery', severity: 'high', key: `fake_delivery:${o.id}`, order_id: o.id, tracking: trk, expected: asked, actual: 0,
          details: { delivered_day: day, days: age, bosta_state: chk.state_value, bosta_state_code: chk.state_code, returning: Number(chk.type_code) === 20, hub: chk.hub, courier: chk.courier, checked_at: chk.checked_at } });
      } else {
        add({ kind: 'not_credited', severity: 'high', key: `not_credited:${o.id}`, order_id: o.id, tracking: trk, expected: asked, actual: 0,
          details: { delivered_day: day, days: age, bosta_state: chk?.state_value ?? null, hub: chk?.hub ?? null, checked_at: chk?.checked_at ?? null } });
      }
      continue;
    }
    const got = r2(credited.reduce((s, r) => s + rowMoney(r), 0));
    const gap = r2(got - asked);
    if (gap < -0.5) {
      if (!chk) needLookup.add(trk);
      /* only the cuts matter: not the creation (from null) nor the courier's collection (0 → amount) */
      const changes = (Array.isArray(chk?.cod_changes) ? chk.cod_changes : [])
        .filter((c) => c.from !== null && c.from !== undefined && !/collected/i.test(String(c.key ?? '')) && num(c.to) < num(c.from));
      const byBusiness = changes.length > 0 && changes.every((c) => /BUSINESS/i.test(String(c.role ?? '')));
      /* a discount made from the owner's own Bosta account is information, not a loss */
      add({ kind: 'cod_short', severity: byBusiness ? 'low' : 'medium', key: `cod_short:${o.id}`, order_id: o.id, tracking: trk, expected: asked, actual: got,
        details: { delivered_day: day, gap, changes, by_business: byBusiness } });
    } else if (gap > 0.5) {
      add({ kind: 'cod_more', severity: 'low', key: `cod_more:${o.id}`, order_id: o.id, tracking: trk, expected: asked, actual: got, details: { delivered_day: day, gap } });
    }
    if (credited.length > 1) {
      add({ kind: 'duplicate', severity: 'high', key: `duplicate_credit:${o.id}`, order_id: o.id, tracking: trk, expected: asked, actual: got,
        details: { rows: credited.length, days: credited.map((r) => cairoDay(r.cycle_date)) } });
    }
  }

  /* 2) every Bosta row since the start: is it ours, billed right, and does our status agree? */
  const seen = new Map();
  for (const r of rows) {
    const day = cairoDay(r.cycle_date);
    if (!day || day < start) continue;
    const k = kindOf(r);
    const trk = String(r.tracking).trim();
    const o = ordersByTrk.get(trk);
    const err = feeMathError(r);
    if (err) add({ kind: 'fee_math', severity: 'high', key: `fee_math:${r.row_id}`, order_id: o?.id ?? null, tracking: trk, expected: err.expected, actual: err.charged, details: { day, kind: k, parts: err.parts } });
    if (k !== 'delivered') {                 // delivered duplicates are reported per order above
      const dk = `${trk}|${k}`;
      if (seen.has(dk)) add({ kind: 'duplicate', severity: 'high', key: `duplicate_fee:${trk}:${k}`, order_id: o?.id ?? null, tracking: trk, expected: null, actual: num(r.bosta_fees), details: { kind: k, days: [seen.get(dk), day] } });
      else seen.set(dk, day);
    }
    if (!o) {
      if (!pickups.has(trk)) add({ kind: 'unmatched', severity: 'low', key: `unmatched:${trk}:${k}`, order_id: null, tracking: trk, expected: null, actual: rowMoney(r), details: { day, kind: k, fees: num(r.bosta_fees) } });
      continue;
    }
    if (k === 'delivered' && o.status !== DELIVERED) {
      add({ kind: 'status_mismatch', severity: 'low', key: `status_mismatch:${o.id}`, order_id: o.id, tracking: trk, expected: null, actual: rowMoney(r), details: { day, bosta: 'delivered', ours: o.status } });
    }
  }

  /* 3) the wallet itself: unbroken ledger, daily lines = their orders, payouts on time */
  const recent = wallet.filter((t) => (cairoDay(t.transaction_date) ?? '') >= addDays(start, -1));
  for (const b of ledgerBreaks(recent)) {
    add({ kind: 'ledger_break', severity: 'high', key: `ledger_break:${b.bosta_id}`, order_id: null, tracking: null, expected: r2(b.after - b.gap), actual: b.after, details: b });
  }
  const rowsByCycle = new Map(), rowsByFeeCycle = new Map();
  for (const r of rows) {
    const c = String(r.cycle_id), f = String(r.fees_cycle_id ?? '');
    rowsByCycle.set(c, (rowsByCycle.get(c) ?? 0) + rowMoney(r));
    if (f) rowsByFeeCycle.set(f, (rowsByFeeCycle.get(f) ?? 0) + num(r.bosta_fees));
  }
  for (const t of recent) {
    const day = cairoDay(t.transaction_date);
    if (day < start) continue;
    if (Number(t.category) === 0 && t.rows_synced !== null && t.rows_synced !== undefined && Number(t.rows_synced) >= Number(t.rows_expected ?? 0)) {
      const sum = r2(rowsByCycle.get(String(t.transaction_id)) ?? 0);
      if (Math.abs(sum - num(t.amount)) > 0.05) add({ kind: 'cycle_mismatch', severity: 'high', key: `cycle_cod:${t.transaction_id}`, order_id: null, tracking: null, expected: sum, actual: num(t.amount), details: { day, line: 'cod' } });
    }
    if (Number(t.category) === 1 && rowsByFeeCycle.has(String(t.transaction_id))) {
      const sum = r2(rowsByFeeCycle.get(String(t.transaction_id)));
      if (Math.abs(sum - num(t.amount)) > 0.05) add({ kind: 'cycle_mismatch', severity: 'high', key: `cycle_fees:${t.transaction_id}`, order_id: null, tracking: null, expected: sum, actual: num(t.amount), details: { day, line: 'fees' } });
    }
  }
  const paidDays = new Set(wallet.filter((t) => Number(t.category) === 2).map((t) => cairoDay(t.transaction_date)));
  const firstDay = wallet.reduce((m, t) => { const d = cairoDay(t.transaction_date); return d && d < m ? d : m; }, '9999');
  const fromDay = firstDay > start ? firstDay : start;          // no ledger yet → nothing to judge
  for (const d of wallet.length ? payoutDays(fromDay, addDays(today, -1)) : []) {
    if (!paidDays.has(d)) add({ kind: 'cashout_skipped', severity: 'low', key: `cashout_skipped:${d}`, order_id: null, tracking: null, expected: null, actual: 0, details: { day: d } });
  }

  /* transfers below what Bosta's own schedule made due */
  for (const c of cashoutsWithExpected(wallet)) {
    if (c.day < start || c.diff === null || c.diff >= -1) continue;
    add({ kind: 'cashout_short', severity: c.caught_up_on ? 'low' : 'high', key: `cashout_short:${c.code}`, order_id: null, tracking: null,
      expected: c.expected, actual: c.amount, details: { day: c.day, code: c.code, held: r2(-c.diff), caught_up_on: c.caught_up_on } });
  }

  /* 4) every shipment's fee vs its zone's price (stage 2) */
  for (const a of feeFindings({ rows, ordersByTrk, start })) add(a);

  return { alerts, needLookup: [...needLookup] };
}

/* ════════════════════════════════════════════════════════════════════════════
   The page: one row per delivery day — what we asked for vs what Bosta credited.
   ════════════════════════════════════════════════════════════════════════════ */
function buildDays({ orders, rows, from, to, today }) {
  const rowsByTrk = indexRows(rows);
  const days = new Map();
  for (const o of orders) {
    if (o.status !== DELIVERED || !o.delivered_at) continue;
    const day = cairoDay(o.delivered_at);
    if (!day || day < from || day > to) continue;
    const d = days.get(day) ?? days.set(day, { day, orders: 0, asked: 0, credited: 0, credited_orders: 0, waiting: 0, waiting_amount: 0, late: 0, late_amount: 0, short: 0, short_amount: 0 }).get(day);
    const asked = askedAmount(o);
    d.orders++; d.asked += asked;
    const cr = creditedRows(o, rowsByTrk);
    if (cr.length) {
      const got = cr.reduce((s, r) => s + rowMoney(r), 0);
      d.credited += got; d.credited_orders++;
      if (got < asked - 0.5) { d.short++; d.short_amount += asked - got; }
    } else if (daysBetween(day, today) >= LATE_DAYS) { d.late++; d.late_amount += asked; }
    else { d.waiting++; d.waiting_amount += asked; }
  }
  return [...days.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).map((d) => ({
    ...d, asked: r2(d.asked), credited: r2(d.credited), waiting_amount: r2(d.waiting_amount), late_amount: r2(d.late_amount), short_amount: r2(d.short_amount),
    state: d.late ? 'late' : d.short ? 'short' : d.waiting ? 'waiting' : 'ok',
  }));
}

/* Month summary: Bosta's side (from its rows + ledger) and ours, plus the wallet equation. */
function monthSummary({ wallet, rows, orders, from, to, today }) {
  const inMonth = (ts) => { const d = cairoDay(ts); return d && d >= from && d <= to; };
  const kinds = {};
  let collected = 0, fees = 0;
  for (const r of rows) {
    if (!inMonth(r.cycle_date)) continue;
    const k = kindOf(r);
    const kk = (kinds[k] ??= { count: 0, fees: 0, money: 0 });
    kk.count++; kk.fees += num(r.bosta_fees); kk.money += rowMoney(r);
    collected += rowMoney(r); fees += num(r.bosta_fees);
  }
  for (const k of Object.keys(kinds)) { kinds[k].fees = r2(kinds[k].fees); kinds[k].money = r2(kinds[k].money); }

  const signed = signedAmounts(wallet);
  const before = signed.filter((t) => (cairoDay(t.transaction_date) ?? '') < from);
  const within = signed.filter((t) => inMonth(t.transaction_date));
  const sumCat = (c) => r2(within.filter((t) => Number(t.category) === c).reduce((s, t) => s + num(t.amount), 0));
  const known = new Set([0, 1, 2, 3, 4, 18]);
  const other = r2(within.filter((t) => !known.has(Number(t.category))).reduce((s, t) => s + t.signed, 0));
  const opening = before.length ? num(before[before.length - 1].balance) : null;
  const closing = within.length ? num(within[within.length - 1].balance) : opening;
  const w = { cod_in: sumCat(0), fees: sumCat(1), cashouts: sumCat(2), compensation: sumCat(3), packing: sumCat(4), transfer_fees: sumCat(18), other,
    cashout_count: within.filter((t) => Number(t.category) === 2).length };
  const equation = opening === null ? null
    : r2(opening + w.cod_in - w.fees - w.cashouts + w.compensation - w.packing - w.transfer_fees + other);

  const days = buildDays({ orders, rows, from, to, today });
  const ours = days.reduce((a, d) => ({
    orders: a.orders + d.orders, asked: a.asked + d.asked, credited: a.credited + d.credited,
    waiting: a.waiting + d.waiting, waiting_amount: a.waiting_amount + d.waiting_amount,
    late: a.late + d.late, late_amount: a.late_amount + d.late_amount, short_amount: a.short_amount + d.short_amount,
  }), { orders: 0, asked: 0, credited: 0, waiting: 0, waiting_amount: 0, late: 0, late_amount: 0, short_amount: 0 });
  for (const k of Object.keys(ours)) ours[k] = r2(ours[k]);

  return {
    bosta: { collected: r2(collected), fees: r2(fees), kinds },
    wallet: { opening, closing, ...w, equation, equation_ok: equation !== null && closing !== null && Math.abs(equation - closing) < 0.05 },
    ours,
    days,
  };
}

/* Cashouts (bank transfers), newest first, with the balance before/after and the fee. */
function cashoutList(wallet, checked = new Map()) {
  const w = [...wallet].sort((a, b) => Number(a.bosta_id) - Number(b.bosta_id));
  const out = [];
  for (let i = 0; i < w.length; i++) {
    const t = w[i];
    if (Number(t.category) !== 2) continue;
    const code = String(t.transaction_id);
    const fee = w.filter((x) => Number(x.category) === 18 && String(x.cashout_id) === code).reduce((s, x) => s + num(x.amount), 0);
    const c = checked.get(code);
    out.push({ code, day: cairoDay(t.transaction_date), amount: num(t.amount), before: i > 0 ? num(w[i - 1].balance) : null, after: num(t.balance),
      transfer_fee: r2(fee), checked_at: c?.checked_at ?? null, checked_by: c?.checked_by ?? null });
  }
  return out.reverse();
}

/* A delivery doc from api.bosta.co → its live state, hub, courier and every COD change
   (who made it). Nothing about the customer is kept. */
function summarizeDelivery(d) {
  const st = d?.state ?? {};
  const hub = st.receivedAtWarehouse?.warehouse?.name ?? d?.assignedHub?.name ?? null;
  const changes = [];
  for (const e of d?.log ?? []) {
    const a = e?.actionsList ?? {};
    const keys = Object.keys(a).filter((k) => /^cod$/i.test(k) || /^cod_/i.test(k));
    if (!keys.length) continue;
    const v = a.cod ?? a[keys[0]];
    changes.push({ key: keys.includes('cod') ? 'cod' : keys[0], time: e.time ?? null, to: typeof v === 'object' ? (v?.after ?? v?.new ?? v?.value ?? JSON.stringify(v).slice(0, 60)) : v,
      from: typeof v === 'object' ? (v?.before ?? v?.old ?? null) : null, role: e.takenBy?.userRole ?? null });
  }
  return { state_code: st.code ?? null, state_value: st.value ?? null, type_code: d?.type?.code ?? null, hub,
    courier: d?.star?.name ?? null, cod: d?.cod ?? null, cod_changes: changes };
}


/* ════════════════════════════════════════════════════════════════════════════
   Stage 3 — token, fixing a fake delivery, the monthly report
   ════════════════════════════════════════════════════════════════════════════ */

/** The stored Bosta bearer's expiry, read from the JWT itself (no network, never the token). */
function tokenInfo(bearer, now = new Date()) {
  const raw = String(bearer || '').replace(/^bearer\s+/i, '').trim();
  const part = raw.split('.')[1];
  if (!part) return null;
  let p;
  try { p = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); } catch { return null; }
  if (!p || !Number.isFinite(Number(p.exp))) return null;
  const exp = new Date(Number(p.exp) * 1000);
  const hours = (exp.getTime() - now.getTime()) / 3.6e6;
  return {
    expires_at: exp.toISOString(),
    issued_at: Number.isFinite(Number(p.iat)) ? new Date(Number(p.iat) * 1000).toISOString() : null,
    hours_left: Math.round(hours * 10) / 10,
    days_left: Math.floor(hours / 24),
    expired: hours <= 0,
  };
}

/* What our order should say when Bosta's live state proves it was NOT delivered.
   null status = don't touch it (really delivered, lost/damaged → talk to Bosta, unknown). */
const RETURNED_TO_US = new Set([46, 60]);
const RETURN_BOUND = new Set([48, 49]);   // terminated / cancelled after dispatch → on its way back
function fixTarget(chk) {
  if (!chk || chk.state_code === null || chk.state_code === undefined) return { status: null, why: 'unknown' };
  const code = Number(chk.state_code);
  if (code === 45) return { status: null, why: 'delivered' };
  if (code >= 100) return { status: null, why: 'lost' };
  if (RETURNED_TO_US.has(code)) return { status: 'تم الإرجاع', why: 'returned', expected_cod: 0 };
  if (Number(chk.type_code) === 20 || RETURN_BOUND.has(code)) return { status: 'جاري الإعادة', why: 'returning', expected_cod: 0 };
  return { status: 'تم الشحن', why: 'in_transit', expected_cod: chk.cod === null || chk.cod === undefined ? null : num(chk.cod) };
}

/* The price our order should carry after the owner cut the COD on Bosta:
   what Bosta collected + the deposit the customer already paid. */
function syncedPrice(order, collected) {
  const deposit = order.has_deposit ? num(order.deposit) : 0;
  return r2(num(collected) + deposit);
}

/** The month a stored alert belongs to (its delivery / Bosta day). */
function alertDay(a) {
  const d = a?.details ?? {};
  return d.delivered_day ?? d.day ?? null;
}

/* The frozen end-of-month report: built from the same numbers the page shows, plus
   what is still open for that month and what was fixed. No customer data. */
function monthReport({ month, payload, alerts = [], fixes = [], now = new Date() }) {
  const from = `${month}-01`, to = payload.to;
  const mine = alerts.filter((a) => { const d = alertDay(a); return d && d >= from && d <= `${month}-31`; });
  const open = mine.filter((a) => !a.resolved_at);
  const pick = (kind) => open.filter((a) => a.kind === kind);
  const money = (list, f) => r2(list.reduce((s, a) => s + f(a), 0));
  const listOf = (list, f) => list.map((a) => ({ order_id: a.order_id, ...f(a) }));
  const notCredited = pick('not_credited'), fake = [...pick('fake_delivery'), ...pick('returned_but_delivered')];
  const cuts = pick('cod_short'), fees = open.filter((a) => a.kind === 'fee_size' || a.kind === 'fee_zone');
  const short = pick('cashout_short').filter((a) => !a.details?.caught_up_on);
  const s = payload.summary;
  const problems = notCredited.length + fake.length + short.length + pick('duplicate').length
    + cuts.filter((a) => a.severity !== 'low').length;
  return {
    month, from, to, generated_at: now.toISOString(),
    delivered: { orders: s.ours.orders, asked: s.ours.asked, credited: s.ours.credited, short_amount: s.ours.short_amount,
      waiting_amount: r2(num(s.ours.waiting_amount) + num(s.ours.late_amount)), late: s.ours.late ?? 0 },
    bosta: { collected: s.bosta.collected, fees: s.bosta.fees, kinds: s.bosta.kinds },
    wallet: s.wallet,
    cashouts: (payload.cashouts ?? []).map((c) => ({ day: c.day, amount: c.amount, expected: c.expected ?? null, diff: c.diff ?? null, caught_up_on: c.caught_up_on ?? null })),
    open: {
      not_credited: { count: notCredited.length, amount: money(notCredited, (a) => num(a.expected)), list: listOf(notCredited, (a) => ({ amount: num(a.expected), day: alertDay(a) })) },
      fake_delivery: { count: fake.length, amount: money(fake, (a) => num(a.expected)), list: listOf(fake, (a) => ({ amount: num(a.expected), day: alertDay(a), state: a.details?.bosta_state ?? null })) },
      cod_cuts: { count: cuts.length, amount: money(cuts, (a) => num(a.expected) - num(a.actual)), by_you: cuts.filter((a) => a.details?.by_business).length },
      fee_extra: { count: fees.length, amount: money(fees, (a) => num(a.details?.extra)) },
      cashout_short: { count: short.length, amount: money(short, (a) => num(a.details?.held)) },
    },
    fixes: fixes.map((f) => ({ kind: f.kind, order_id: f.order_id, before: f.before, after: f.after, by: f.fixed_by, at: f.fixed_at })),
    verdict: problems === 0 ? 'ok' : 'issues',
    problems,
  };
}

/** The report for a month is due once its last day's money has had LATE_DAYS to land. */
function reportDue(month, today) {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  return daysBetween(last, today) > LATE_DAYS;
}
function prevMonth(today) {
  const [y, m] = today.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}


module.exports = {
  START, LATE_DAYS, DELIVERED,
  num, r2, cairoDay, addDays, daysBetween, kindOf, rowMoney, askedAmount,
  feeMathError, ledgerBreaks, signedAmounts, payoutDays, nextPayoutDay,
  computeFindings, buildDays, monthSummary, cashoutList, summarizeDelivery,
  learnZonePrices, feeFindings, priceTable, zoneOf, judgeFee, priceDay, listCheck,
  payoutCutoff, cashoutsWithExpected, nextPayout, transferFee, PAYOUT_SCHEDULES,
  tokenInfo, fixTarget, syncedPrice, alertDay, monthReport, reportDue, prevMonth,
};
