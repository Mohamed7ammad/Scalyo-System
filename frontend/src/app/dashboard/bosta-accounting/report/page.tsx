'use client';

/* «تقرير بوسطة الشهري» — the month frozen on the 3rd of the next month (or when the
   owner presses «اعمل التقرير»). Printable / save as PDF. Backend:
   services/bostaAccountingReport.js → GET /api/bosta-accounting/reports/:month. */

import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { getBostaReport, rebuildBostaReport, type BostaMonthReport } from '@/lib/api';

const fmt = (n: number | string | null | undefined) => Math.round(Number(n) || 0).toLocaleString('en-US');
const fmt2 = (n: number | string | null | undefined) =>
  (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const fmtMonth = (m: string) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString('ar-EG-u-nu-latn', { month: 'long', year: 'numeric' });
const fmtDay = (d: string | null | undefined) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString('ar-EG-u-nu-latn', { weekday: 'long', day: 'numeric', month: 'long' }) : '—');
const fmtWhen = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString('ar-EG-u-nu-latn', { timeZone: 'Africa/Cairo', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' }) : '—');

function Line({ label, value, sub, strong, tone }: { label: React.ReactNode; value: React.ReactNode; sub?: React.ReactNode; strong?: boolean; tone?: 'good' | 'bad' | 'warn' }) {
  const toneCls = tone === 'good' ? 'text-emerald-700 dark:text-emerald-400' : tone === 'bad' ? 'text-red-600 dark:text-red-400' : tone === 'warn' ? 'text-amber-700 dark:text-amber-400' : '';
  return (
    <div className={`flex items-start justify-between gap-3 py-2 ${strong ? 'font-bold border-t border-slate-200 dark:border-slate-700 mt-1' : ''}`}>
      <div className="min-w-0 text-sm text-slate-700 dark:text-slate-300">
        {label}
        {sub && <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">{sub}</div>}
      </div>
      <div dir="ltr" className={`shrink-0 tabular-nums text-sm ${toneCls}`}>{value}</div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-sm break-inside-avoid">
      <h2 className="font-bold text-slate-900 dark:text-white mb-1">{title}</h2>
      {children}
    </section>
  );
}

function Report() {
  const params = useSearchParams();
  const month = params.get('month') || '';
  const [r, setR] = useState<BostaMonthReport | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!/^\d{4}-\d{2}$/.test(month)) { setError('الشهر مش صحيح'); return; }
    getBostaReport(month).then(({ data }) => { setR(data); setError(''); })
      .catch((e) => setError(e?.response?.data?.error || 'تعذّر تحميل التقرير'));
  }, [month]);

  const rebuild = async () => {
    if (!window.confirm('تعمل التقرير تاني بالأرقام اللي موجودة دلوقتي؟ (مفيد بعد ما تصلّح حاجة كانت مفتوحة)')) return;
    setBusy(true);
    try { const { data } = await rebuildBostaReport(month); setR({ ...data }); }
    catch (e) { setError((e as { response?: { data?: { error?: string } } })?.response?.data?.error || 'تعذّر عمل التقرير'); }
    finally { setBusy(false); }
  };

  const w = r?.wallet;
  const o = r?.open;
  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-6 sm:py-8 space-y-4" dir="rtl">
      <style>{`@media print { aside, header, nav, .no-print { display: none !important; } body { background: #fff !important; } section { box-shadow: none !important; } }`}</style>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <Link href="/dashboard/bosta-accounting" className="no-print text-xs text-indigo-600 dark:text-indigo-400 underline">← محاسبة بوسطة</Link>
          <h1 className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-white mt-1">تقرير بوسطة — {month ? fmtMonth(month) : ''}</h1>
          {r && <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">اتعمل {fmtWhen(r.generated_at)} · من {fmtDay(r.from)} لـ {fmtDay(r.to)}</p>}
        </div>
        {r && (
          <div className="no-print shrink-0 flex flex-col gap-2">
            <button type="button" onClick={() => window.print()}
              className="px-3 py-2 rounded-xl text-sm font-semibold bg-indigo-600 hover:bg-indigo-700 text-white">اطبع / PDF</button>
            <button type="button" onClick={rebuild} disabled={busy}
              className="px-3 py-1.5 rounded-xl text-xs font-semibold border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 disabled:opacity-50">
              {busy ? '…' : 'اعمله تاني'}
            </button>
          </div>
        )}
      </div>

      {error && <div className="rounded-2xl border border-red-200 bg-red-50 dark:bg-red-950/30 dark:border-red-900 p-4 text-sm text-red-700 dark:text-red-300">{error}</div>}
      {!r && !error && (
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 py-16 text-center">
          <div className="inline-block w-8 h-8 border-4 border-indigo-200 border-t-indigo-600 rounded-full animate-spin" />
        </div>
      )}

      {r && w && o && (
        <>
          <div className={`rounded-2xl p-5 text-white shadow-md bg-gradient-to-br ${r.verdict === 'ok' ? 'from-emerald-600 to-emerald-800' : 'from-amber-500 to-amber-700'}`}>
            <div className="text-lg sm:text-xl font-extrabold">
              {r.verdict === 'ok' ? '✓ كل فلوس الشهر وصلت' : `⚠️ ${r.problems} حاجة كانت لسه مفتوحة وقت التقرير`}
            </div>
            <div className="text-sm opacity-90 mt-1 leading-relaxed">
              اتسلّم {fmt(r.delivered.orders)} أوردر بـ {fmt(r.delivered.asked)} ج، وبوسطة حوّلتلك {fmt(w.cashouts)} ج على {w.cashout_count} تحويل.
              {w.closing !== null && <> فضل عندها {fmt(w.closing)} ج آخر الشهر، وده بيتحوّل في أول الشهر اللي بعده.</>}
            </div>
          </div>

          <Section title="الأوردرات اللي اتسلمت">
            <Line label="اتسلّم بالسعر اللي بعتناه" value={fmt2(r.delivered.asked)} sub={`${fmt(r.delivered.orders)} أوردر`} />
            <Line label="نزل في محفظة بوسطة" value={fmt2(r.delivered.credited)} tone="good" />
            {r.delivered.short_amount > 0 && <Line label="أقل من سعرنا" value={fmt2(r.delivered.short_amount)} tone="warn" sub="خصومات اتعملت على بوسطة (تحت)" />}
            {r.delivered.waiting_amount > 0 && <Line label="لسه ما نزلش وقت التقرير" value={fmt2(r.delivered.waiting_amount)} tone={r.delivered.late ? 'bad' : undefined} />}
          </Section>

          <Section title="حساب المحفظة عند بوسطة">
            <Line label="رصيد أول الشهر" value={w.opening === null ? '—' : fmt2(w.opening)} />
            <Line label="+ تحصيل الشحنات" value={fmt2(w.cod_in)} />
            <Line label="− رسوم الشحن والمرتجعات" value={`−${fmt2(w.fees)}`} />
            {w.compensation > 0 && <Line label="+ تعويضات من بوسطة" value={fmt2(w.compensation)} />}
            {w.packing > 0 && <Line label="− أكياس وخامات تغليف" value={`−${fmt2(w.packing)}`} />}
            <Line label="− اتحولك على البنك" value={`−${fmt2(w.cashouts)}`} sub={`${w.cashout_count} تحويل`} />
            <Line label="− رسوم التحويلات" value={`−${fmt2(w.transfer_fees)}`} />
            {w.other !== 0 && <Line label="± تسويات تانية" value={fmt2(w.other)} />}
            <Line strong label="رصيد آخر الشهر" value={w.closing === null ? '—' : fmt2(w.closing)}
              sub={w.equation_ok ? '✓ الحساب ده مطابق لكشف بوسطة بالقرش' : `⚠️ الحساب بيطلع ${fmt2(w.equation)} — مش مطابق`} tone={w.equation_ok ? 'good' : 'bad'} />
          </Section>

          {r.cashouts.length > 0 && (
            <Section title="التحويلات">
              {r.cashouts.map((c) => (
                <Line key={c.day + c.amount} label={fmtDay(c.day)} value={fmt2(c.amount)}
                  tone={c.diff !== null && c.diff < -1 && !c.caught_up_on ? 'bad' : undefined}
                  sub={c.diff === null ? null : Math.abs(c.diff) <= 1 ? '✓ نفس المستحق حسب جدول بوسطة'
                    : c.diff < 0 ? `أقل من المستحق (${fmt2(c.expected)}) بـ ${fmt2(-c.diff)}${c.caught_up_on ? ` — اتعوّض ${fmtDay(c.caught_up_on)}` : ' — لسه ما اتعوّضش'}`
                    : `أكتر من المستحق بـ ${fmt2(c.diff)}`} />
              ))}
            </Section>
          )}

          <Section title="اللي كان لسه مفتوح وقت التقرير">
            <Line label="أوردرات متعلّمة «تم التوصيل» وبوسطة بتقول ماتسلمتش" value={o.fake_delivery.count ? fmt2(o.fake_delivery.amount) : '0'} tone={o.fake_delivery.count ? 'bad' : 'good'}
              sub={o.fake_delivery.list.length ? o.fake_delivery.list.map((x) => `#${x.order_id} (${fmt(x.amount)} ج)`).join('، ') : 'مفيش'} />
            <Line label="أوردرات اتسلمت وفلوسها ما نزلتش" value={o.not_credited.count ? fmt2(o.not_credited.amount) : '0'} tone={o.not_credited.count ? 'bad' : 'good'}
              sub={o.not_credited.list.length ? o.not_credited.list.map((x) => `#${x.order_id} (${fmt(x.amount)} ج)`).join('، ') : 'مفيش'} />
            <Line label="خصومات على المبلغ" value={fmt2(o.cod_cuts.amount)} tone={o.cod_cuts.count > o.cod_cuts.by_you ? 'bad' : undefined}
              sub={o.cod_cuts.count ? `${o.cod_cuts.count} أوردر${o.cod_cuts.by_you === o.cod_cuts.count ? '، كلها انت اللي عملتها من حسابك على بوسطة' : ` — ${o.cod_cuts.count - o.cod_cuts.by_you} منهم مش منك`}` : 'مفيش'} />
            <Line label="شحن اتحسب أغلى من سعر المنطقة" value={fmt2(o.fee_extra.amount)} tone={o.fee_extra.amount ? 'warn' : undefined}
              sub={o.fee_extra.count ? `${o.fee_extra.count} شحنة (حجم أكبر أو منطقة أبعد)` : 'مفيش'} />
            <Line label="تحويلات أقل من المستحق وما اتعوّضتش" value={o.cashout_short.count ? fmt2(o.cashout_short.amount) : '0'} tone={o.cashout_short.count ? 'bad' : 'good'} />
          </Section>

          {r.fixes.length > 0 && (
            <Section title="اللي اتصلح في الشهر ده">
              {r.fixes.map((f, i) => (
                <Line key={i} label={<>أوردر <span dir="ltr">#{f.order_id}</span></>}
                  value={f.kind === 'fake_delivery' ? `${f.before?.status} ← ${f.after?.status}` : `${fmt2(f.before?.price)} ← ${fmt2(f.after?.price)}`}
                  sub={`${f.kind === 'fake_delivery' ? 'تسليم وهمي اتصلح' : 'المبلغ اتظبط زي بوسطة'} · ${f.by ?? ''} · ${fmtWhen(f.at)}`} />
              ))}
            </Section>
          )}
        </>
      )}
    </div>
  );
}

export default function BostaReportPage() {
  return (
    <Suspense fallback={null}>
      <Report />
    </Suspense>
  );
}
