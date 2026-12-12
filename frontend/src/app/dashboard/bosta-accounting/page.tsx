'use client';

/* «محاسبة بوسطة» — every delivered order vs the money Bosta credited, the wallet's
   own arithmetic, the bank transfers, and a list of anything odd. Owner only.
   The data is pulled from Bosta by the server twice a day (03:20 + 12:20 Cairo);
   opening this page calls Bosta zero times. Backend: routes/bostaAccounting.js. */

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  getBostaAccounting, refreshBostaAccounting, reviewBostaAlert, checkBostaCashout,
  fixBostaAlert, syncBostaPrice, undoBostaFix, rebuildBostaReport,
  type BostaAccountingResponse, type BostaAlert, type BostaAccountingDay, type BostaFix,
} from '@/lib/api';

const fmt = (n: number | string | null | undefined) => Math.round(Number(n) || 0).toLocaleString('en-US');
const fmt2 = (n: number | string | null | undefined) =>
  (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtWhen = (iso: string | null | undefined) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? '—' : d.toLocaleString('ar-EG-u-nu-latn', {
    weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Africa/Cairo',
  });
};
const fmtDay = (day: string | null | undefined) => {
  if (!day) return '—';
  const d = new Date(`${day}T12:00:00Z`);
  return d.toLocaleDateString('ar-EG-u-nu-latn', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Africa/Cairo' });
};
const fmtShortDay = (day: string) => {
  const d = new Date(`${day}T12:00:00Z`);
  return d.toLocaleDateString('ar-EG-u-nu-latn', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Africa/Cairo' });
};
const fmtMonth = (m: string) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString('ar-EG-u-nu-latn', { month: 'long', year: 'numeric' });

/* Bosta's English state names → what they mean */
const STATE_AR: Record<string, string> = {
  'Delivered': 'اتسلّم',
  'Exception': 'مشكلة في التسليم',
  'In transit between Hubs': 'في الطريق بين المخازن',
  'Received at warehouse': 'في المخزن',
  'Out for delivery': 'خارج للتسليم',
  'Returned to business': 'رجع لك',
  'Returned to origin': 'راجع لك',
  'Picked up': 'اتاستلم من عندك',
  'Terminated': 'اتلغى',
  'Lost': 'ضاع',
  'Damaged': 'اتكسر',
};
const stateAr = (s: unknown) => (typeof s === 'string' && s ? STATE_AR[s] ?? s : null);
const ROW_KIND_AR: Record<string, string> = { delivered: 'تسليم', returned: 'مرتجع', crp: 'استرجاع من العميل', exchange: 'استبدال' };
const CITY_AR: Record<string, string> = {
  'Cairo': 'القاهرة', 'Giza': 'الجيزة', 'El Kalioubia': 'القليوبية', 'Alexandria': 'الإسكندرية', 'Behira': 'البحيرة',
  'Dakahlia': 'الدقهلية', 'Sharqia': 'الشرقية', 'Gharbia': 'الغربية', 'Monufia': 'المنوفية', 'Kafr Alsheikh': 'كفر الشيخ',
  'Damietta': 'دمياط', 'Ismailia': 'الإسماعيلية', 'Port Said': 'بورسعيد', 'Suez': 'السويس', 'Fayoum': 'الفيوم',
  'Bani Suif': 'بني سويف', 'Menya': 'المنيا', 'Assuit': 'أسيوط', 'Sohag': 'سوهاج', 'Qena': 'قنا', 'Luxor': 'الأقصر',
  'Aswan': 'أسوان', 'Red Sea': 'البحر الأحمر', 'Matrouh': 'مطروح', 'North Coast': 'الساحل الشمالي', 'New Valley': 'الوادي الجديد',
  'South Sinai': 'جنوب سيناء', 'North Sinai': 'شمال سيناء',
};
const cityAr = (c: unknown) => (typeof c === 'string' ? CITY_AR[c] ?? c : '—');
const SIZE_AR: Record<string, string> = { 'Light Bulky': 'حجم كبير (Light Bulky)', 'White Bag': 'كيس كبير (White Bag)', 'X-Large': 'X-Large', 'Large': 'Large', 'Normal': 'عادي' };
const sizeAr = (z: unknown) => (typeof z === 'string' ? SIZE_AR[z] ?? z : '—');

type AlertText = { title: string; body: React.ReactNode };

function alertText(a: BostaAlert): AlertText {
  const d = a.details as Record<string, unknown>;
  const exp = Number(a.expected ?? 0), act = Number(a.actual ?? 0);
  switch (a.kind) {
    case 'fake_delivery':
      return {
        title: 'تسليم وهمي: بوسطة رجّعت التسليم',
        body: <>اتكتب «اتسلّم» يوم {fmtDay(d.delivered_day as string)}، بس حالته عند بوسطة دلوقتي <b>«{stateAr(d.bosta_state) ?? '—'}»</b>
          {d.returning ? ' وراجع لك' : ''}. فلوسه ({fmt(exp)} ج) ما نزلتش، وعندنا لسه مكتوب «تم التوصيل».
          {(d.hub || d.courier) ? <> المخزن: <b>{String(d.hub ?? '—')}</b>{d.courier ? <> · المندوب: {String(d.courier)}</> : null}.</> : null}</>,
      };
    case 'not_credited':
      return {
        title: 'اتسلّم وفلوسه ما نزلتش',
        body: <>اتسلّم {fmtDay(d.delivered_day as string)} (من {String(d.days)} يوم)، وبوسطة لسه ما حطتش الـ {fmt(exp)} ج في المحفظة.
          {d.bosta_state ? <> حالته عند بوسطة: «{stateAr(d.bosta_state)}».</> : null}</>,
      };
    case 'returned_but_delivered':
      return {
        title: 'بوسطة حسبته مرتجع، وعندنا مكتوب «اتسلّم»',
        body: <>بوسطة خصمت رسوم مرتجع ({fmt2(d.return_fee as number)} ج) يوم {fmtDay(d.bosta_day as string)}، ومحطتش فلوسه. عندنا مكتوب «تم التوصيل» من {fmtDay(d.delivered_day as string)}.</>,
      };
    case 'cod_short': {
      const changes = Array.isArray(d.changes) ? (d.changes as { role?: string }[]) : [];
      return {
        title: 'نزل أقل من سعرنا',
        body: <>بعتنا لبوسطة {fmt(exp)} ج ونزل {fmt(act)} ج (<b className="text-red-600 dark:text-red-400">−{fmt(exp - act)}</b>).{' '}
          {d.by_business
            ? 'السعر اتعدّل من حسابك انت على بوسطة (خصم انت اللي عملته).'
            : changes.length
              ? `السعر اتعدّل عند بوسطة بواسطة: ${changes.map((c) => c.role ?? '—').join('، ')}.`
              : 'مش باين في سجل بوسطة مين عدّل السعر — راجعه معاهم.'}</>,
      };
    }
    case 'cod_more':
      return { title: 'نزل أكتر من سعرنا', body: <>بعتنا {fmt(exp)} ج ونزل {fmt(act)} ج (+{fmt(act - exp)}). غالبًا السعر اتزوّد عند بوسطة.</> };
    case 'duplicate':
      return { title: 'متحسب مرتين', body: <>نفس الشحنة ظهرت أكتر من مرة في كشف بوسطة ({Array.isArray(d.days) ? (d.days as string[]).map(fmtShortDay).join(' و ') : ''}).</> };
    case 'fee_math':
      return { title: 'غلط في حساب الرسوم', body: <>حسب أسعار بوسطة نفسها المفروض {fmt2(exp)} ج، واتخصم {fmt2(act)} ج ({ROW_KIND_AR[String(d.kind)] ?? String(d.kind)}، {fmtShortDay(String(d.day))}).</> };
    case 'unmatched':
      return { title: 'شحنة في كشف بوسطة ملهاش أوردر عندنا', body: <>{ROW_KIND_AR[String(d.kind)] ?? String(d.kind)} يوم {fmtShortDay(String(d.day))}، رسومها {fmt2(d.fees as number)} ج{act ? ` وفلوسها ${fmt(act)} ج` : ''}. ابحث عنها برقم الشحنة.</> };
    case 'status_mismatch':
      return { title: 'بوسطة حوّلت فلوسه، وحالته عندنا مختلفة', body: <>بوسطة حطت {fmt(act)} ج على إنه اتسلّم، وعندنا حالته «{String(d.ours)}».</> };
    case 'ledger_break':
      return { title: 'رصيد المحفظة مش راكب', body: <>حركة يوم {fmtShortDay(String(d.day))}: الرصيد قبلها {fmt2(d.before as number)} والمبلغ {fmt2(d.amount as number)}، بس الرصيد بعدها {fmt2(d.after as number)} (فرق {fmt2(d.gap as number)}).</> };
    case 'cycle_mismatch':
      return { title: d.line === 'fees' ? 'رسوم يوم في المحفظة مش مساوية أوردراته' : 'تحصيل يوم في المحفظة مش مساوي أوردراته',
        body: <>يوم {fmtShortDay(String(d.day))}: الأوردرات مجموعها {fmt2(exp)} ج، والمحفظة كاتبة {fmt2(act)} ج.</> };
    case 'cashout_skipped':
      return { title: 'مفيش تحويل في يوم تحويل', body: <>{fmtDay(String(d.day))} عدّى من غير تحويل. لو الفلوس اتحولت في التحويل اللي بعده يبقى اتأخرت بس.</> };
    case 'fee_size':
      return {
        title: 'اتحسب بحجم أكبر وسعر أعلى',
        body: <>{ROW_KIND_AR[String(d.kind)] ?? String(d.kind)} في {cityAr(d.city)} اتحسب <b>«{sizeAr(d.size)}»</b> بسعر شحن {fmt(act)} بدل {fmt(exp)} {d.list ? 'سعر بوسطة الجديد هناك' : 'اللي بتدفعه عادةً هناك'}
          {Number(d.quantity) > 1 ? ` (${String(d.quantity)} قطع)` : ' (قطعة واحدة)'}. الزيادة <b className="text-red-600 dark:text-red-400">{fmt2(d.extra as number)} ج</b> بالضريبة.
          {' '}لو المنتج صغير، اطلب من بوسطة يرجّعوا الفرق.</>,
      };
    case 'fee_zone':
      return {
        title: 'اتحسب بسعر منطقة أبعد',
        body: <>{ROW_KIND_AR[String(d.kind)] ?? String(d.kind)} في {cityAr(d.city)} اتحسب {fmt(act)} بدل {fmt(exp)}{d.list ? ' (سعر بوسطة الجديد)' : ''} (زيادة {fmt2(d.extra as number)} ج بالضريبة). غالبًا العنوان الحقيقي للعميل في منطقة أبعد من المحافظة المكتوبة. لو العنوان فعلًا في {cityAr(d.city)}، يبقى غلط من بوسطة.</>,
      };
    case 'product_size_mixed': {
      const sizes = (d.sizes ?? {}) as Record<string, number>;
      return {
        title: 'نفس المنتج بيتحسب مرة عادي ومرة حجم كبير',
        body: <><b>{String(d.product)}</b>: {Object.entries(sizes).map(([k, v]) => `${sizeAr(k)} ×${v}`).join('، ')}.
          {' '}{String(d.extra_count)} مرة اتحسب أغلى (متوسط الزيادة {fmt2(d.avg_extra as number)} ج)، و{String(d.normal_count)} مرة بالسعر العادي. اسأل بوسطة مقاسه إيه بالظبط عشان يتحسب بسعر واحد.</>,
      };
    }
    case 'cashout_short':
      return {
        title: d.caught_up_on ? 'بوسطة حوّلت أقل من المستحق (واتعوّض بعدين)' : 'بوسطة حوّلت أقل من المستحق',
        body: <>تحويل {fmtDay(String(d.day))} كان المفروض حسب جدول بوسطة نفسها {fmt2(exp)} ج، واتحول {fmt2(act)} ج بس.
          بوسطة احتفظت بـ <b className="text-red-600 dark:text-red-400">{fmt2(d.held as number)} ج</b>.
          {d.caught_up_on ? ` الفلوس دي اتحولت كاملة في تحويل ${fmtDay(String(d.caught_up_on))}.` : ' ولسه ما اتحولتش — كلّم بوسطة.'}</>,
      };
    default:
      return { title: a.kind, body: null };
  }
}

const SEV_STYLE: Record<string, string> = {
  high: 'border-red-200 dark:border-red-900/60 bg-red-50/70 dark:bg-red-950/20',
  medium: 'border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/20',
  low: 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900',
};
const SEV_DOT: Record<string, string> = { high: 'bg-red-500', medium: 'bg-amber-500', low: 'bg-slate-400' };

type AlertAction = (a: BostaAlert, what: 'fix' | 'price') => void;
function AlertCard({ a, onReview, onAction, busy }: { a: BostaAlert; onReview: (a: BostaAlert, undo: boolean) => void; onAction?: AlertAction; busy?: boolean }) {
  const t = alertText(a);
  const done = Boolean(a.resolved_at);
  const reviewed = Boolean(a.reviewed_at);
  const canFix = !done && (a.kind === 'fake_delivery' || a.kind === 'returned_but_delivered') && a.order_status === 'تم التوصيل';
  const canPrice = !done && a.kind === 'cod_short' && Boolean((a.details as Record<string, unknown>)?.by_business);
  return (
    <div className={`rounded-2xl border p-3.5 ${done || reviewed ? 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/50 opacity-75' : SEV_STYLE[a.severity]}`}>
      <div className="flex items-start gap-2.5">
        <span className={`mt-1.5 w-2 h-2 rounded-full shrink-0 ${done ? 'bg-emerald-500' : SEV_DOT[a.severity]}`} />
        <div className="min-w-0 flex-1">
          <div className="font-bold text-sm text-slate-900 dark:text-white">{t.title}</div>
          <div className="text-xs text-slate-600 dark:text-slate-300 mt-1 leading-relaxed">{t.body}</div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1.5 flex flex-wrap gap-x-3 gap-y-1">
            {a.order_id && <span>أوردر <b dir="ltr">#{a.order_id}</b>{a.product ? ` · ${a.product.slice(0, 40)}` : ''}</span>}
            {a.tracking && (
              <a className="underline" dir="ltr" target="_blank" rel="noopener noreferrer"
                href={`https://bosta.co/tracking-shipments?shipment-number=${encodeURIComponent(a.tracking)}`}>{a.tracking}</a>
            )}
            <span>ظهر {fmtWhen(a.first_seen)}</span>
            {done && <span className="text-emerald-700 dark:text-emerald-400">✓ اتحلّت لوحدها {fmtWhen(a.resolved_at)}</span>}
            {reviewed && <span>✓ اتراجعت{a.reviewed_by ? ` (${a.reviewed_by})` : ''} {fmtWhen(a.reviewed_at)}</span>}
          </div>
          {a.review_note && <div className="text-[11px] text-slate-600 dark:text-slate-300 mt-1">ملاحظة: {a.review_note}</div>}
          {onAction && (canFix || canPrice) && (
            <div className="mt-2.5 flex flex-wrap gap-2">
              {canFix && (
                <button type="button" disabled={busy} onClick={() => onAction(a, 'fix')}
                  className="text-xs font-semibold px-3 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-white disabled:opacity-50">
                  {busy ? 'بنسأل بوسطة…' : 'صلّح الأوردر عندنا'}
                </button>
              )}
              {canPrice && (
                <button type="button" disabled={busy} onClick={() => onAction(a, 'price')}
                  className="text-xs font-semibold px-3 py-2 rounded-lg border border-indigo-300 dark:border-indigo-700 text-indigo-700 dark:text-indigo-300 bg-white dark:bg-slate-800 hover:bg-indigo-50 disabled:opacity-50">
                  خلّي المبلغ عندنا {fmt(a.actual)} زي بوسطة
                </button>
              )}
            </div>
          )}
        </div>
        {!done && (
          <button type="button" onClick={() => onReview(a, reviewed)}
            className={`shrink-0 text-xs font-semibold px-2.5 py-1.5 rounded-lg border ${reviewed
              ? 'border-slate-300 dark:border-slate-700 text-slate-500'
              : 'border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 hover:bg-slate-50'}`}>
            {reviewed ? 'رجّعها' : 'اتراجعت'}
          </button>
        )}
      </div>
    </div>
  );
}

function FixRow({ f, onUndo }: { f: BostaFix; onUndo: (f: BostaFix) => void }) {
  const removed = (f.removed ?? []).reduce((s, r) => s + Number(r.amount || 0), 0);
  const who = (f.removed ?? []).map((r) => String(r.agent_email || '').split('@')[0]).filter(Boolean).join(' و ');
  return (
    <div className={`py-2.5 flex items-start justify-between gap-3 ${f.undone_at ? 'opacity-60' : ''}`}>
      <div className="min-w-0 text-sm">
        <div className="text-slate-800 dark:text-slate-200">
          أوردر <b dir="ltr">#{f.order_id}</b>{' — '}
          {f.kind === 'fake_delivery'
            ? <>من «{f.before?.status}» لـ «{f.after?.status}»{removed ? <> · اتشالت عمولة تسليم <b>{fmt2(removed)} ج</b>{who ? ` من ${who}` : ''}</> : ''}</>
            : <>المبلغ من {fmt2(f.before?.price)} لـ {fmt2(f.after?.price)} زي بوسطة</>}
        </div>
        <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
          {f.fixed_by ? `${f.fixed_by} · ` : ''}{fmtWhen(f.fixed_at)}
          {f.bosta?.state_value ? ` · بوسطة كانت بتقول: ${STATE_AR[f.bosta.state_value] ?? f.bosta.state_value}` : ''}
          {f.undone_at ? ` · اترجع ${fmtWhen(f.undone_at)}` : ''}
        </div>
      </div>
      {f.kind === 'price_sync' && !f.undone_at && (
        <button type="button" onClick={() => onUndo(f)}
          className="shrink-0 text-xs font-semibold px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-300">
          رجّع السعر
        </button>
      )}
    </div>
  );
}

const DAY_STATE: Record<BostaAccountingDay['state'], { label: string; cls: string }> = {
  ok:      { label: '✓ كله نزل', cls: 'text-emerald-700 dark:text-emerald-400' },
  waiting: { label: '⏳ لسه هينزل', cls: 'text-slate-500 dark:text-slate-400' },
  short:   { label: '⚠️ ناقص', cls: 'text-amber-700 dark:text-amber-400' },
  late:    { label: '🔴 متأخر', cls: 'text-red-600 dark:text-red-400' },
};

function Stat({ label, value, sub, tone = 'plain' }: { label: string; value: React.ReactNode; sub?: React.ReactNode; tone?: 'plain' | 'good' | 'bad' | 'warn' }) {
  const toneCls = tone === 'good' ? 'text-emerald-700 dark:text-emerald-400' : tone === 'bad' ? 'text-red-600 dark:text-red-400' : tone === 'warn' ? 'text-amber-700 dark:text-amber-400' : 'text-slate-900 dark:text-white';
  return (
    <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-3.5 shadow-sm min-w-0">
      <div className="text-xs text-slate-500 dark:text-slate-400">{label}</div>
      <div className={`text-lg sm:text-xl font-bold tabular-nums mt-0.5 ${toneCls}`}>{value}</div>
      {sub && <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">{sub}</div>}
    </div>
  );
}

function EqLine({ sign, label, value, strong }: { sign: string; label: string; value: number | null; strong?: boolean }) {
  return (
    <div className={`flex items-center justify-between gap-3 py-1.5 ${strong ? 'font-bold text-slate-900 dark:text-white border-t border-slate-200 dark:border-slate-700 mt-1 pt-2' : 'text-slate-700 dark:text-slate-300'}`}>
      <span className="text-sm"><span className="inline-block w-4 text-center text-slate-400">{sign}</span> {label}</span>
      <span dir="ltr" className="tabular-nums text-sm">{value === null ? '—' : fmt2(value)}</span>
    </div>
  );
}

export default function BostaAccountingPage() {
  const [month, setMonth]     = useState<string | undefined>(undefined);
  const [data, setData]       = useState<BostaAccountingResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState('');
  const [notice, setNotice]   = useState('');
  const [showAllDays, setShowAllDays] = useState(false);
  const [showDone, setShowDone] = useState(false);

  const load = useCallback(async (m?: string) => {
    setLoading(true);
    try {
      const { data: d } = await getBostaAccounting(m);
      setData(d);
      setError('');
    } catch (e) {
      const err = e as { response?: { status?: number; data?: { error?: string } } };
      setError(err?.response?.status === 403 ? 'الصفحة دي لصاحب الحساب بس' : (err?.response?.data?.error || 'تعذّر تحميل المحاسبة'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(month); }, [load, month]);

  const refresh = async () => {
    setNotice('');
    try {
      const { data: r } = await refreshBostaAccounting();
      setNotice(r.message);
      setTimeout(() => load(month), 15_000);
    } catch (e) {
      const err = e as { response?: { data?: { error?: string } } };
      setNotice(err?.response?.data?.error || 'تعذّر بدء السحب');
    }
  };

  const onReview = async (a: BostaAlert, undo: boolean) => {
    let note: string | undefined;
    if (!undo) {
      const v = window.prompt('ملاحظة (اختياري) — إيه اللي عرفته؟', '');
      if (v === null) return;
      note = v || undefined;
    }
    try { await reviewBostaAlert(a.id, undo ? { undo: true } : { note }); await load(month); }
    catch { setNotice('تعذّر حفظ المراجعة'); }
  };

  const [busyId, setBusyId] = useState<number | null>(null);
  const errText = (e: unknown, fallback: string) => (e as { response?: { data?: { error?: string } } })?.response?.data?.error || fallback;
  const onAction: AlertAction = async (a, what) => {
    if (what === 'fix') {
      const ok = window.confirm(
        `أوردر #${a.order_id}: السيستم هيسأل بوسطة عنه تاني دلوقتي.\n\n` +
        'لو لسه ما اتسلمش:\n' +
        '• حالته عندنا هتبقى زي بوسطة (مرتجع في الطريق / رجع المخزن / لسه بيتشحن)\n' +
        '• عمولة التسليم هتتشال من البنت\n' +
        '• عمولة التأكيد هتفضل ليها\n\n' +
        'ولو بوسطة سلّمته بجد بعدين، هيرجع «تم التوصيل» لوحده وعمولة التسليم ترجع معاه.');
      if (!ok) return;
    } else {
      const ok = window.confirm(
        `أوردر #${a.order_id}: المبلغ المطلوب من العميل عندنا هيبقى ${fmt2(a.actual)} بدل ${fmt2(a.expected)}، زي ما عدّلته على بوسطة.\n\n` +
        'ده بيظبط الإيراد في التقارير بس. العمولة مش بتتغير، وتقدر ترجّعه من «اللي اتصلح».');
      if (!ok) return;
    }
    setBusyId(a.id);
    setNotice('');
    try {
      if (what === 'fix') {
        const { data: r } = await fixBostaAlert(a.id);
        setNotice(`✓ ${r.note}${r.restocked ? ' — والقطعة رجعت المخزن' : ''}`);
      } else {
        const { data: r } = await syncBostaPrice(a.id);
        setNotice(`✓ المبلغ اتعدّل من ${fmt2(r.before)} لـ ${fmt2(r.after)}`);
      }
      await load(month);
    } catch (e) {
      setNotice(errText(e, 'تعذّر التنفيذ'));
    } finally {
      setBusyId(null);
    }
  };
  const onUndo = async (f: BostaFix) => {
    if (!window.confirm(`ترجّع مبلغ أوردر #${f.order_id} لـ ${fmt2(f.before?.price)}؟`)) return;
    try { await undoBostaFix(f.id); setNotice('✓ السعر رجع زي ما كان'); await load(month); }
    catch (e) { setNotice(errText(e, 'تعذّر الرجوع')); }
  };
  const onBuildReport = async (m: string) => {
    try { await rebuildBostaReport(m); setNotice('✓ التقرير اتعمل'); await load(month); }
    catch (e) { setNotice(errText(e, 'تعذّر عمل التقرير')); }
  };

  const onCheck = async (code: string, checked: boolean) => {
    try { await checkBostaCashout(code, checked); await load(month); }
    catch { setNotice('تعذّر الحفظ'); }
  };

  const alerts = data?.alerts ?? [];
  const open = useMemo(() => alerts.filter((a) => !a.resolved_at && !a.reviewed_at), [alerts]);
  const openHigh = open.filter((a) => a.severity === 'high');
  const openMain = open.filter((a) => a.severity !== 'low');
  const openLow = open.filter((a) => a.severity === 'low');
  const openMoney = openMain.filter((a) => ['fake_delivery', 'not_credited', 'returned_but_delivered', 'cod_short'].includes(a.kind))
    .reduce((s, a) => s + Math.max(0, Number(a.expected ?? 0) - Number(a.actual ?? 0)), 0);
  const [showLow, setShowLow] = useState(false);
  const done = alerts.filter((a) => a.resolved_at || a.reviewed_at);
  const s = data?.summary;
  const neverSynced = data && !data.sync?.last_ok_at && !data.wallet_now;
  const days = data?.days ?? [];
  const shownDays = showAllDays ? days : days.slice(0, 10);
  const returned = s?.bosta.kinds.returned;
  const delivered = s?.bosta.kinds.delivered;

  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-6 sm:py-8 space-y-4" dir="rtl">
      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-white">محاسبة بوسطة</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
            كل أوردر اتسلّم: فلوسه نزلت كاملة ولا لأ، ورسوم كل شحنة، والتحويلات اللي وصلتك.
          </p>
        </div>
        <button type="button" onClick={refresh} disabled={loading}
          className="shrink-0 px-3 py-2 rounded-xl text-sm font-semibold border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50">
          تحديث من بوسطة
        </button>
      </div>

      {data && (
        <div className="text-[11px] text-slate-500 dark:text-slate-400 -mt-2">
          آخر سحب من بوسطة: {fmtWhen(data.sync?.last_ok_at)} · بيتسحب لوحده كل يوم الساعة 3:20 الفجر و12:20 الضهر
          {data.token && !data.token.expired && (
            <span className={data.token.days_left <= 1 ? 'text-amber-700 dark:text-amber-400' : ''}>
              {' '}· مفتاح بوسطة شغال لحد {fmtWhen(data.token.expires_at)} وبيتجدد لوحده
            </span>
          )}
        </div>
      )}
      {data?.token?.expired && (
        <div className={`rounded-2xl border p-3 text-sm leading-relaxed ${data.token.hours_left < -2
          ? 'border-red-200 bg-red-50 dark:bg-red-950/30 dark:border-red-900 text-red-700 dark:text-red-300'
          : 'border-amber-200 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-900 text-amber-800 dark:text-amber-300'}`}>
          مفتاح بوسطة انتهى {fmtWhen(data.token.expires_at)}. فحص الشحنات اللي بيشتغل كل ساعة بيجدده لوحده من الإيميل والباسورد المتسجلين.
          {data.token.hours_left < -2 ? ' عدّى أكتر من ساعتين وما اتجددش — ادخل صفحة ربط بوسطة واتأكد إن الإيميل والباسورد صح.' : ' استنى ساعة.'}
        </div>
      )}
      {notice && <div className="rounded-xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50 dark:bg-indigo-950/30 px-3 py-2 text-sm text-indigo-800 dark:text-indigo-200">{notice}</div>}
      {data?.sync?.last_error && (
        <div className="rounded-2xl border border-red-200 bg-red-50 dark:bg-red-950/30 dark:border-red-900 p-3 text-sm text-red-700 dark:text-red-300">
          آخر محاولة سحب ({fmtWhen(data.sync.last_run_at)}) ما نجحتش: {data.sync.last_error}
        </div>
      )}
      {error && <div className="rounded-2xl border border-red-200 bg-red-50 dark:bg-red-950/30 dark:border-red-900 p-4 text-sm text-red-700 dark:text-red-300">{error}</div>}

      {loading && !data && (
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 py-16 text-center">
          <div className="inline-block w-8 h-8 border-4 border-indigo-200 border-t-indigo-600 rounded-full animate-spin" />
        </div>
      )}

      {neverSynced && (
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
          لسه ما اتسحبش حاجة من بوسطة. دوس «تحديث من بوسطة»: أول مرة بتاخد دقيقتين، لأنها بتجيب من 25 أكتوبر لحد النهارده.
        </div>
      )}

      {data && s && !neverSynced && (
        <>
          {/* Months */}
          {data.months.length > 1 && (
            <div className="flex gap-2 overflow-x-auto pb-1">
              {data.months.map((m) => (
                <button key={m} type="button" onClick={() => setMonth(m)}
                  className={`shrink-0 px-3 py-1.5 rounded-full text-xs font-semibold border ${m === data.month
                    ? 'bg-indigo-600 border-indigo-600 text-white' : 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'}`}>
                  {fmtMonth(m)}
                </button>
              ))}
            </div>
          )}

          {/* Monthly reports */}
          {(data.reports.length > 0 || data.month < data.today.slice(0, 7)) && (
            <div className="flex flex-wrap items-center gap-2">
              {data.reports.map((r) => (
                <Link key={r.month} href={`/dashboard/bosta-accounting/report?month=${r.month}`}
                  className="px-3 py-1.5 rounded-xl text-xs font-semibold border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/30">
                  📄 تقرير {fmtMonth(r.month)}
                </Link>
              ))}
              {data.month < data.today.slice(0, 7) && !data.reports.some((r) => r.month === data.month) && (
                <button type="button" onClick={() => onBuildReport(data.month)}
                  className="px-3 py-1.5 rounded-xl text-xs font-semibold border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200">
                  اعمل تقرير {fmtMonth(data.month)}
                </button>
              )}
            </div>
          )}

          {/* Verdict */}
          <div className={`rounded-2xl p-5 text-white shadow-md bg-gradient-to-br ${openHigh.length ? 'from-red-600 to-red-800' : openMain.length ? 'from-amber-500 to-amber-700' : 'from-emerald-600 to-emerald-800'}`}>
            <div className="text-lg sm:text-xl font-extrabold">
              {openMain.length
                ? `⚠️ ${openMain.length} حاجة محتاجة تبصلها${openMoney ? ` (${fmt(openMoney)} ج)` : ''}`
                : '✓ مفيش فلوس ناقصة'}
            </div>
            <div className="text-sm opacity-90 mt-1 leading-relaxed">
              {openMain.length
                ? 'تحت في «محتاج تبصله» كل واحدة بتفاصيلها.'
                : `كل أوردر اتسلّم في ${fmtMonth(data.month)} فلوسه نزلت بالمبلغ اللي بعتناه، أو لسه في ميعاده.`}
            </div>
            <div className="mt-4 grid grid-cols-2 gap-3">
              <div className="rounded-xl bg-white/10 px-3 py-2">
                <div className="text-xs opacity-80">رصيدك عند بوسطة دلوقتي</div>
                <div className="text-lg font-bold tabular-nums">{fmt(data.wallet_now?.balance)}</div>
              </div>
              <div className="rounded-xl bg-white/10 px-3 py-2">
                <div className="text-xs opacity-80">التحويل الجاي{data.next_payout ? ` — ${fmtShortDay(data.next_payout.day)}` : ''}</div>
                <div className="text-lg font-bold tabular-nums">{data.next_payout ? fmt(data.next_payout.amount) : '—'}</div>
              </div>
            </div>
          </div>

          {/* The month in numbers */}
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            <Stat label="اتسلّم" value={fmt(s.ours.asked)} sub={`${fmt(s.ours.orders)} أوردر بالسعر اللي بعتناه`} />
            <Stat label="نزل في المحفظة" value={fmt(s.ours.credited)} tone="good"
              sub={s.ours.short_amount ? <>أقل من سعرنا بـ {fmt(s.ours.short_amount)} ج</> : 'كل أوردر بمبلغه'} />
            <Stat label="لسه هينزل" value={fmt(s.ours.waiting_amount + s.ours.late_amount)} tone={s.ours.late ? 'bad' : 'plain'}
              sub={s.ours.late ? `${s.ours.waiting} في ميعاده + ${s.ours.late} متأخر` : `${s.ours.waiting} أوردر اتسلّموا آخر يومين`} />
            <Stat label="رسوم بوسطة" value={fmt(s.bosta.fees)} sub={delivered ? `${fmt(delivered.count)} تسليم = ${fmt(delivered.fees)}` : undefined} />
            <Stat label="المرتجعات كلفتك" value={fmt(returned?.fees ?? 0)} tone="warn" sub={`${fmt(returned?.count ?? 0)} مرتجع`} />
            <Stat label="اتحولك" value={fmt(s.wallet.cashouts)} sub={`${s.wallet.cashout_count} تحويل`} />
          </div>

          {/* The next transfer */}
          {data.next_payout && (
            <div className="bg-white dark:bg-slate-900 rounded-2xl border-2 border-emerald-200 dark:border-emerald-900/60 p-4 shadow-sm">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-bold text-slate-900 dark:text-white">التحويل الجاي: {fmtDay(data.next_payout.day)}</div>
                  <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">
                    حسب جدول بوسطة: التلات بيحوّل تحصيل السبت والحد، والخميس بيحوّل تحصيل الاتنين والتلات، والحد بيحوّل تحصيل الأربع والخميس (والجمعة).
                  </div>
                </div>
                <div dir="ltr" className="shrink-0 text-xl sm:text-2xl font-extrabold tabular-nums text-emerald-700 dark:text-emerald-400">{fmt2(data.next_payout.amount)}</div>
              </div>
              <div className="mt-3 border-t border-slate-100 dark:border-slate-800 pt-1">
                {data.next_payout.cycles.map((c) => (
                  <div key={c.day} className="flex items-center justify-between gap-3 py-1.5 text-sm">
                    <span className="text-slate-700 dark:text-slate-300">
                      تحصيل {fmtShortDay(c.day)} <span className="text-[11px] text-slate-500">({c.orders} أوردر: {fmt(c.collected)} − رسوم {fmt(c.fees)})</span>
                    </span>
                    <span dir="ltr" className="tabular-nums">{fmt2(c.net)}</span>
                  </div>
                ))}
                {data.next_payout.carried !== 0 && (
                  <div className="flex items-center justify-between gap-3 py-1.5 text-sm">
                    <span className="text-slate-700 dark:text-slate-300">{data.next_payout.carried > 0 ? 'فلوس متأخرة من تحويلات قبل كده' : 'متخصم من تحويل قبل كده'}</span>
                    <span dir="ltr" className="tabular-nums">{fmt2(data.next_payout.carried)}</span>
                  </div>
                )}
                {data.next_payout.compensation > 0 && (
                  <div className="flex items-center justify-between gap-3 py-1.5 text-sm"><span className="text-slate-700 dark:text-slate-300">+ تعويضات من بوسطة</span><span dir="ltr" className="tabular-nums">{fmt2(data.next_payout.compensation)}</span></div>
                )}
                {data.next_payout.packing > 0 && (
                  <div className="flex items-center justify-between gap-3 py-1.5 text-sm"><span className="text-slate-700 dark:text-slate-300">− أكياس وخامات تغليف</span><span dir="ltr" className="tabular-nums">−{fmt2(data.next_payout.packing)}</span></div>
                )}
                <div className="flex items-center justify-between gap-3 py-1.5 text-sm"><span className="text-slate-700 dark:text-slate-300">− رسوم التحويل</span><span dir="ltr" className="tabular-nums">−{fmt2(data.next_payout.transfer_fee)}</span></div>
              </div>
              {!data.next_payout.complete && (
                <div className="mt-2 text-xs text-amber-700 dark:text-amber-400 leading-relaxed">
                  ⏳ ده لحد دلوقتي. لسه هيزيد عليه تحصيل يوم {fmtShortDay(data.next_payout.cutoff)} لما بوسطة تقفل اليوم الساعة 12 بالليل.
                </div>
              )}
              <div className="mt-2 text-[11px] text-slate-500 dark:text-slate-400">
                الحساب ده جرّبته على كل تحويلات بوسطة من أكتوبر وطلع مظبوط بالقرش، ما عدا المرات اللي بوسطة حوّلت فيها أقل من المستحق (بتطلعلك تحت).
              </div>
            </div>
          )}

          {/* Alerts */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <div className="font-bold text-slate-900 dark:text-white">محتاج تبصله {openMain.length ? `(${openMain.length})` : ''}</div>
              {done.length > 0 && (
                <button type="button" onClick={() => setShowDone((v) => !v)} className="text-xs text-slate-500 underline">
                  {showDone ? 'اخفي اللي اتحل' : `اللي اتحل أو اتراجع (${done.length})`}
                </button>
              )}
            </div>
            {openMain.length === 0 && <p className="text-sm text-slate-500 dark:text-slate-400">مفيش حاجة مفتوحة ✓</p>}
            {openMain.map((a) => <AlertCard key={a.id} a={a} onReview={onReview} onAction={onAction} busy={busyId === a.id} />)}
            {openLow.length > 0 && (
              <button type="button" onClick={() => setShowLow((v) => !v)}
                className="w-full text-right rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3.5 py-2.5 text-sm text-slate-600 dark:text-slate-300">
                {showLow ? '▾' : '◂'} للعلم ({openLow.length}): خصومات عملتها انت، أسعار مناطق أبعد، أيام من غير تحويل، شحنات ملهاش أوردر
              </button>
            )}
            {showLow && openLow.map((a) => <AlertCard key={a.id} a={a} onReview={onReview} onAction={onAction} busy={busyId === a.id} />)}
            {showDone && done.map((a) => <AlertCard key={a.id} a={a} onReview={onReview} />)}
          </div>

          {/* What was fixed */}
          {data.fixes.length > 0 && (
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-sm">
              <div className="font-bold text-slate-900 dark:text-white">اللي اتصلح ({data.fixes.length})</div>
              <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">كل تعديل اتعمل من الصفحة دي: كان إيه، بقى إيه، ومين عمله.</div>
              <div className="mt-1 divide-y divide-slate-100 dark:divide-slate-800">
                {data.fixes.map((f) => <FixRow key={f.id} f={f} onUndo={onUndo} />)}
              </div>
            </div>
          )}

          {/* Day by day */}
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-sm">
            <div className="font-bold text-slate-900 dark:text-white">يوم بيوم</div>
            <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">
              بيوم التسليم للعميل. فلوس اليوم بتنزل المحفظة تاني يوم غالبًا، لأن بوسطة بتحسبها بيوم ما المندوب يسلّم الفلوس للمخزن.
            </div>
            <div className="mt-2 divide-y divide-slate-100 dark:divide-slate-800">
              {shownDays.map((d) => (
                <div key={d.day} className="py-2.5 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-slate-800 dark:text-slate-100">{fmtShortDay(d.day)}</div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">{d.orders} أوردر · المفروض <span className="tabular-nums">{fmt(d.asked)}</span></div>
                  </div>
                  <div className="text-left shrink-0">
                    <div className="text-sm font-semibold tabular-nums text-slate-900 dark:text-white">{fmt(d.credited)}</div>
                    <div className="text-[11px] flex flex-wrap justify-end gap-x-2">
                      {d.state === 'ok' && <span className={DAY_STATE.ok.cls}>{DAY_STATE.ok.label}</span>}
                      {d.late > 0 && <span className={DAY_STATE.late.cls}>{DAY_STATE.late.label} ({d.late})</span>}
                      {d.short > 0 && <span className={DAY_STATE.short.cls}>{DAY_STATE.short.label} {fmt(d.short_amount)}</span>}
                      {d.waiting > 0 && <span className={DAY_STATE.waiting.cls}>{DAY_STATE.waiting.label} ({d.waiting})</span>}
                    </div>
                  </div>
                </div>
              ))}
            </div>
            {days.length > 10 && (
              <button type="button" onClick={() => setShowAllDays((v) => !v)} className="mt-2 text-xs text-indigo-600 dark:text-indigo-400 underline">
                {showAllDays ? 'أقل' : `كل الأيام (${days.length})`}
              </button>
            )}
          </div>

          {/* Cashouts */}
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-sm">
            <div className="font-bold text-slate-900 dark:text-white">التحويلات للبنك</div>
            <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">بوسطة بتحوّل الحد والتلات والخميس (كانت الاتنين والأربع لحد 9 ديسمبر). علّم ✓ على كل تحويل لما تلاقيه في كشف البنك.</div>
            {data.cashouts.length === 0 && <p className="text-xs text-slate-400 mt-3">مفيش تحويلات في الشهر ده لسه</p>}
            <div className="mt-2 divide-y divide-slate-100 dark:divide-slate-800">
              {data.cashouts.map((c) => (
                <label key={c.code} className="py-2.5 flex items-center gap-3 cursor-pointer">
                  <input type="checkbox" checked={Boolean(c.checked_at)} onChange={(e) => onCheck(c.code, e.target.checked)}
                    className="w-5 h-5 rounded accent-emerald-600 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm text-slate-800 dark:text-slate-100">{fmtDay(c.day)}</div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      <span dir="ltr">{c.code}</span> · رسوم تحويل {fmt(c.transfer_fee)} · فضل في المحفظة {fmt(c.after)}
                      {c.checked_at && <span className="text-emerald-700 dark:text-emerald-400"> · ✓ طابقته {fmtWhen(c.checked_at)}</span>}
                    </div>
                    <div className="text-[11px] mt-0.5">
                      {c.diff === null ? null : Math.abs(c.diff) <= 1
                        ? <span className="text-emerald-700 dark:text-emerald-400">✓ نفس المستحق حسب جدول بوسطة</span>
                        : c.diff < 0
                          ? <span className="text-red-600 dark:text-red-400">⚠️ أقل من المستحق ({fmt2(c.expected)}) بـ {fmt2(-c.diff)}{c.caught_up_on ? ` — اتعوّض ${fmtShortDay(c.caught_up_on)}` : ''}</span>
                          : <span className="text-amber-700 dark:text-amber-400">أكتر من المستحق ({fmt2(c.expected)}) بـ {fmt2(c.diff)}</span>}
                    </div>
                  </div>
                  <div dir="ltr" className="font-bold tabular-nums text-slate-900 dark:text-white">{fmt2(c.amount)}</div>
                </label>
              ))}
            </div>
          </div>

          {/* Wallet equation */}
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-sm">
            <div className="flex items-center justify-between gap-2">
              <div className="font-bold text-slate-900 dark:text-white">حساب المحفظة</div>
              <span className={`text-xs font-bold ${s.wallet.equation_ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}>
                {s.wallet.equation_ok ? '✓ مظبوط للقرش' : '⚠️ مش راكب'}
              </span>
            </div>
            <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 mb-2">من أول الشهر لآخره، بأرقام بوسطة نفسها.</div>
            <EqLine sign="" label="رصيد أول الشهر" value={s.wallet.opening} />
            <EqLine sign="+" label="اتحصّل (أوردرات + رسوم رفض)" value={s.wallet.cod_in} />
            <EqLine sign="−" label="رسوم الشحن" value={s.wallet.fees} />
            {s.wallet.packing > 0 && <EqLine sign="−" label="أكياس وخامات تغليف" value={s.wallet.packing} />}
            {s.wallet.compensation > 0 && <EqLine sign="+" label="تعويضات من بوسطة" value={s.wallet.compensation} />}
            <EqLine sign="−" label="رسوم التحويل" value={s.wallet.transfer_fees} />
            {s.wallet.other !== 0 && <EqLine sign={s.wallet.other > 0 ? '+' : '−'} label="تسويات تانية" value={Math.abs(s.wallet.other)} />}
            <EqLine sign="−" label="اتحولك" value={s.wallet.cashouts} />
            <EqLine sign="=" label="الرصيد آخر الشهر" value={s.wallet.closing} strong />
          </div>

          {/* Bosta's prices */}
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-sm">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="font-bold text-slate-900 dark:text-white">أسعار شحن بوسطة</div>
                <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">
                  السعر اللي بوسطة كانت بتحاسبك بيه فعلًا في كل محافظة لحد 12 ديسمبر، وجنبه السعر الجديد من الأحد 13 ديسمبر (زيادة الوقود) لكل شحنة بتخرج للتوصيل من اليوم ده.
                  كل شحنة بتتقارن بسعر يومها، ولو اتحسبت أغلى بتطلعلك فوق.
                  على السعر بيتزود: تأمين 10 + فتح شحنة (5 قبل 13 ديسمبر، 7 بعده) + ضريبة 14%. من 13 ديسمبر كمان: مقاس كبير +6، كبير جدًا +11، كيس أبيض +17، ومناطق القاهرة والجيزة البعيدة +3.
                </div>
              </div>
              <div className="shrink-0 text-left">
                <div className="text-[11px] text-slate-500 dark:text-slate-400">زيادة عن سعر المنطقة</div>
                <div className={`text-lg font-bold tabular-nums ${s.fee_extra.amount > 0 ? 'text-amber-700 dark:text-amber-400' : 'text-emerald-700 dark:text-emerald-400'}`}>{fmt(s.fee_extra.amount)} ج</div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">{s.fee_extra.count} شحنة الشهر ده</div>
              </div>
            </div>
            <div className="mt-3 grid grid-cols-[1fr_auto_auto_auto] gap-x-3 gap-y-1.5 text-sm">
              <div className="text-xs text-slate-500 dark:text-slate-400">المحافظة <span className="text-[10px]">(قديم ← جديد)</span></div>
              <div className="text-xs text-slate-500 dark:text-slate-400 text-left">تسليم</div>
              <div className="text-xs text-slate-500 dark:text-slate-400 text-left">مرتجع</div>
              <div className="text-xs text-slate-500 dark:text-slate-400 text-left">استرجاع</div>
              {data.prices.map((p) => (
                <div key={p.city} className="contents">
                  <div className="text-slate-700 dark:text-slate-300 min-w-0">{cityAr(p.city)}{p.other.length > 0 && <span className="text-[11px] text-slate-500"> (وفيه منطقة بـ {p.other.join(' و ')})</span>}</div>
                  <PriceCell old={p.delivered} now={p.new_delivered} strong />
                  <PriceCell old={p.returned} now={p.new_returned} />
                  <PriceCell old={p.crp} now={p.new_crp} />
                </div>
              ))}
            </div>
            {data.price_check && (
              <div className="mt-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 px-3 py-2 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                {data.price_check.count === 0 ? (
                  <>لسه مفيش شحنات اتحاسبت من 13 ديسمبر. أول ما تيجي هتظهر هنا: اتحسبت بالسعر الجديد ولا أقل (خصم في خطتك) ولا أعلى.</>
                ) : (
                  <>من 13 ديسمبر: <b>{fmt(data.price_check.count)}</b> شحنة — {fmt(data.price_check.at_list)} بالسعر الجديد بالظبط
                    {data.price_check.below > 0 && <>، {fmt(data.price_check.below)} أقل منه ({fmt2(data.price_check.below_sum)} ج وفّرتها{data.price_check.old_price > 0 ? `، منهم ${fmt(data.price_check.old_price)} لسه بالسعر القديم` : ''})</>}
                    {data.price_check.above > 0 && <>، <b className="text-red-600 dark:text-red-400">{fmt(data.price_check.above)} أعلى منه ({fmt2(data.price_check.above_sum)} ج)</b></>}.</>
                )}
              </div>
            )}
          </div>

          {/* Fees by kind */}
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-sm">
            <div className="font-bold text-slate-900 dark:text-white">رسوم بوسطة بالنوع</div>
            <div className="mt-2 divide-y divide-slate-100 dark:divide-slate-800">
              {Object.entries(s.bosta.kinds).sort((a, b) => b[1].fees - a[1].fees).map(([k, v]) => (
                <div key={k} className="py-2 flex items-center justify-between gap-3 text-sm">
                  <span className="text-slate-700 dark:text-slate-300">{ROW_KIND_AR[k] ?? k} <span className="text-xs text-slate-500">({fmt(v.count)} شحنة · متوسط {fmt(v.count ? v.fees / v.count : 0)})</span></span>
                  <span dir="ltr" className="tabular-nums font-semibold">{fmt(v.fees)}</span>
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/* old price → the 13 Dec 2026 list (only the old one when the governorate isn't on it) */
function PriceCell({ old, now, strong = false }: { old: number | null; now?: number | null; strong?: boolean }) {
  return (
    <div className={`tabular-nums text-left whitespace-nowrap ${strong ? '' : 'text-slate-500'}`} dir="ltr">
      {old ?? '—'}
      {now != null && now !== old && <span className="text-amber-700 dark:text-amber-400 font-semibold"> → {now}</span>}
    </div>
  );
}
