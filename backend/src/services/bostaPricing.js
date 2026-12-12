'use strict';

/* Bosta's price list, effective-dated. Pure (no DB, no network).

   Before 2026-12-13 our plan's prices were never written down here: the fee
   checker (services/bostaAccounting.js) learns them from the wallet rows
   themselves. Seen on every Nov–Dec 2026 row, before VAT:
     delivered  Cairo/Giza 64 · Alex+Behira 68 · Delta/Canal 75 · near Upper 87 ·
                far Upper/Red Sea/Matrouh 99 · Sinai/New Valley 121
     returned   10 less than delivered; customer pickup +10; exchange +15
     + insurance 10 + «السماح بفتح الشحنة» 5, all × 1.14 VAT (= bosta_fees).
     Kalioubia had two tiers (64 = the Cairo-side areas, 75 = the rest).

   From 2026-12-13 — Bosta's fuel-cost increase (email «تحديث على أسعار الشحن»,
   12 Dec 2026): it applies to every shipment that goes OUT FOR DELIVERY from
   13 Dec, even one picked up before. Prices up to 3 kg, before 14% VAT. The
   insurance / prepaid bundles / return discount stay as in the account's own
   pricing plan — so the first real charges confirm what we really pay. */

const CUTOVER = '2026-12-13';
const VAT = 1.14;

/* Bosta's zone for each governorate (the English names its wallet rows carry). */
const ZONE_OF = {
  'Cairo': 'cairo', 'Giza': 'cairo',
  'Alexandria': 'alex',
  'Behira': 'delta', 'El Kalioubia': 'delta', 'Dakahlia': 'delta', 'Damietta': 'delta', 'Gharbia': 'delta',
  'Kafr Alsheikh': 'delta', 'Monufia': 'delta', 'Sharqia': 'delta', 'Ismailia': 'delta', 'Port Said': 'delta', 'Suez': 'delta',
  'Fayoum': 'near_upper', 'Bani Suif': 'near_upper', 'Menya': 'near_upper', 'Assuit': 'near_upper', 'Sohag': 'near_upper',
  'Qena': 'far_upper', 'Luxor': 'far_upper', 'Aswan': 'far_upper', 'Red Sea': 'far_upper', 'Matrouh': 'far_upper',
  'North Coast': 'north_coast',
  'South Sinai': 'sinai_nv', 'North Sinai': 'sinai_nv', 'New Valley': 'sinai_nv',
};
const ZONE_LABEL = {
  cairo: 'القاهرة والجيزة', alex: 'الإسكندرية', delta: 'الدلتا والقناة والبحيرة والقليوبية',
  near_upper: 'الصعيد القريب', far_upper: 'الصعيد البعيد ومطروح', north_coast: 'الساحل الشمالي', sinai_nv: 'سيناء والوادي الجديد',
};

/* The 13 Dec 2026 list: [delivered, returned, crp (customer pickup), exchange, bulky light, bulky heavy]. */
const LIST_2026_12_13 = {
  cairo:       [70, 65, 81, 87, 141, 386],
  alex:        [75, 69, 86, 91, 146, 427],
  delta:       [82, 77, 93, 99, 153, 506],
  near_upper:  [95, 90, 106, 112, 166, 636],
  far_upper:   [108, 103, 119, 125, 179, 766],
  north_coast: [112, 106, 123, 128, 183, 797],
  sinai_nv:    [132, 127, 143, 149, 203, 1006],
};
const KIND_COL = { delivered: 0, returned: 1, crp: 2, exchange: 3 };

const PLANS = [{
  from: CUTOVER,
  list: LIST_2026_12_13,
  /* size surcharge until weight billing starts (Small / Medium = Bosta's «Normal») */
  size: { 'Normal': 0, 'Small': 0, 'Medium': 0, 'Large': 6, 'X-Large': 11, 'White Bag': 17 },
  bulky: { 'Light Bulky': 4, 'Heavy Bulky': 5 },
  remote: 3,          // remote Cairo / Giza areas (Shubra El-Kheima, Obour, Khanka, Khusus … are Kalioubia)
  opening: 7,         // «السماح بفتح الشحنة» (was 5)
  insurance: 10,      // unchanged — the account's own plan (10 on every Nov–Dec row)
}];

/* Remote Cairo / Giza areas (+3), as Arabic address fragments (normalised: ا for أإآ, ه for ة, ي for ى). */
const REMOTE_AREAS = [
  'العاصمه الاداريه', 'الشروق', 'مدينه المستقبل', 'المستقبل سيتي', 'العبور', 'المرج', 'مدينه السلام', 'مدينه بدر', 'شبرا الخيمه',
  'الخانكه', 'الخصوص', 'عزبه النخل',
  'الوراق', 'بشتيل', 'البدرشين', 'اوسيم', 'البراجيل', 'برطس', 'سقيل', 'العياط', 'الحوامديه', 'الصف', 'اطفيح', 'كرداسه',
  'المناشي', 'الجلاتمه', 'الرهاوي',
];
const normAr = (s) => String(s || '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[ًٌٍَُِّْـ]/g, '').replace(/\s+/g, ' ');
/* whole words only — «الصف» must not match «الصفا», «المرج» not «المرجان» */
const REMOTE_RE = new RegExp(`(^|[^\\u0621-\\u064A])(${REMOTE_AREAS.join('|')})($|[^\\u0621-\\u064A])`);
/** Best guess from the customer's free-text address (used for cost estimates only;
    the fee checker simply allows the +3 on every Cairo / Giza / Kalioubia shipment). */
function isRemoteArea(address) {
  return REMOTE_RE.test(normAr(address));
}

/** The plan in force on `day` (YYYY-MM-DD), or null before the first written list. */
function planFor(day) {
  if (!day) return null;
  let out = null;
  for (const p of PLANS) if (day >= p.from) out = p;
  return out;
}

/** List price before VAT for one shipment on a written plan, or null when unknown
    (no plan that day, unknown governorate, unknown row kind / size).
    → { zone, normal, price, allowed }: normal = the zone's Normal price for that kind;
      price = with the size surcharge (or the bulky price); allowed = the most Bosta
      may charge (price + the remote-area surcharge where it can apply; Kalioubia's
      Cairo-side areas are priced as Cairo, the rest as Delta). */
function listPrice({ day, kind, city, size = 'Normal' }) {
  const plan = planFor(day);
  const zone = ZONE_OF[city];
  const col = KIND_COL[kind];
  if (!plan || !zone || col === undefined) return null;
  const normal = plan.list[zone][col];
  let price;
  if (plan.bulky[size] !== undefined) price = kind === 'delivered' || kind === 'returned' ? plan.list[zone][plan.bulky[size]] : null;
  else if (plan.size[size] !== undefined) price = normal + plan.size[size];
  else price = null;
  if (price === null) return null;
  const canBeRemote = zone === 'cairo' || city === 'El Kalioubia';
  const allowed = price + (canBeRemote ? plan.remote : 0);
  return { zone, normal, price, allowed };
}

/** What one shipment costs us, VAT included: (list price + insurance + opening) × 1.14.
    `opening` false when the shipment was sent without «السماح بفتح الشحنة». */
function totalCost({ day, kind, city, size = 'Normal', remote = false, opening = true }) {
  const p = listPrice({ day, kind, city, size });
  if (!p) return null;
  const plan = planFor(day);
  const base = p.price + (remote && (p.zone === 'cairo' || city === 'El Kalioubia') ? plan.remote : 0);
  const open = opening && kind !== 'crp' ? plan.opening : 0;
  return Math.round((base + plan.insurance + open) * VAT * 100) / 100;
}

module.exports = { CUTOVER, VAT, ZONE_OF, ZONE_LABEL, PLANS, LIST_2026_12_13, REMOTE_AREAS, isRemoteArea, planFor, listPrice, totalCost };
