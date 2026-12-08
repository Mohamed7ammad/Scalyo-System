'use client';

/* «رسالة الشحنات اللي رجعت» — the owner's switch + results for the WhatsApp
   message to customers whose parcel came back (backend services/whatsapp/returns.js).
   Off until Meta approves the template AS UTILITY; «جرّب على رقمي» sends the real
   message about a real returned order to a test number without touching it. */

import { useCallback, useEffect, useState } from 'react';
import {
  getWhatsAppReturns, saveWhatsAppReturns, testWhatsAppReturns,
  type WhatsAppReturnsMode, type WhatsAppReturnsReport, type WhatsAppReturnsRow,
} from '@/lib/api';

const card = 'bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-6 space-y-4 shadow-sm';
const primaryBtn = `inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl text-sm font-semibold
  bg-emerald-600 hover:bg-emerald-700 text-white transition disabled:opacity-50`;

const errMsg = (e: unknown, fallback: string) =>
  (e as { response?: { data?: { error?: string } } })?.response?.data?.error || fallback;

const MODES: [WhatsAppReturnsMode, string, string][] = [
  ['off',  'متوقف',                 'مفيش رسايل بتطلع.'],
  ['test', 'تجربة على أرقام التجربة', 'الرسالة بتطلع بس لأرقام التجربة اللي في خطوة 5.'],
  ['on',   'شغال لكل المرتجعات',     'كل شحنة ترجع من النهارده، صاحبها بتوصله الرسالة.'],
];

const fmtWhen = (iso: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? '' : d.toLocaleString('ar-EG-u-nu-latn', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Africa/Cairo' });
};

function rowText(r: WhatsAppReturnsRow, labels: WhatsAppReturnsReport['labels']): { text: string; cls: string } {
  if (r.state === 'skipped') return { text: labels.skips[r.skip_reason ?? ''] ?? 'متبعتلوش', cls: 'text-slate-400' };
  if (r.state === 'failed') return { text: 'الرسالة متبعتتش', cls: 'text-red-600 dark:text-red-400' };
  if (r.state === 'pending' || r.state === 'sending') return { text: 'مستنية تتبعت', cls: 'text-slate-500' };
  if (r.resent) return { text: 'طلب يستلم تاني — راح للبنات', cls: 'text-emerald-700 dark:text-emerald-300 font-semibold' };
  const parts: string[] = [];
  if (r.answer) parts.push(labels.answers[r.answer] ?? r.answer);
  if (r.reason) parts.push(`السبب: ${labels.reasons[r.reason] ?? r.reason}`);
  if (!parts.length) return { text: 'اتبعتت — لسه مردّش', cls: 'text-slate-500' };
  return { text: parts.join(' · '), cls: r.answer === 'courier' ? 'text-amber-700 dark:text-amber-300' : 'text-slate-700 dark:text-slate-200' };
}

export default function WhatsAppReturnsCard({ showToast }: { showToast: (message: string, type: 'success' | 'error') => void }) {
  const [data, setData]   = useState<WhatsAppReturnsReport | null>(null);
  const [mode, setMode]   = useState<WhatsAppReturnsMode>('off');
  const [busy, setBusy]   = useState<'' | 'save' | 'test'>('');
  const [error, setError] = useState('');

  const load = useCallback(async (syncMode: boolean) => {
    try {
      const { data: d } = await getWhatsAppReturns();
      setData(d);
      if (syncMode) setMode(d.mode);
    } catch (e) {
      setError(errMsg(e, 'تعذّر تحميل رسالة المرتجعات'));
    }
  }, []);
  useEffect(() => { load(true); }, [load]);
  useEffect(() => {                       // answers arrive by themselves while the page is open
    const t = setInterval(() => { if (!document.hidden) load(false); }, 30000);
    return () => clearInterval(t);
  }, [load]);

  const save = async () => {
    setError('');
    if (mode === 'on' && data?.mode !== 'on' && !window.confirm(
      'نشغّل رسالة الشحنات اللي رجعت لكل العملاء؟\n\n'
      + '• كل شحنة ترجع من دلوقتي، صاحبها بتوصله رسالة واحدة (من 10 الصبح لـ 12 بالليل).\n'
      + '• الشحنات اللي رجعت قبل كده مش هيتبعتلها حاجة.\n'
      + '• اللي يدوس «عايز أستلم الطلب» الأوردر بتاعه بيرجع للبنت اللي كانت ماسكاه كـ«إعادة إرسال».\n'
      + '• الرسايل دي لعملاء حقيقيين ومينفعش تترجع.')) return;
    setBusy('save');
    try {
      const { data: d } = await saveWhatsAppReturns(mode);
      setData((old) => ({ ...(old ?? d), ...d }));
      setMode(d.mode);
      showToast(d.mode === 'off' ? 'رسالة المرتجعات اتقفلت' : 'اتحفظ ✓', 'success');
    } catch (e) {
      setError(errMsg(e, 'تعذّر الحفظ'));
    } finally {
      setBusy('');
    }
  };

  const test = async () => {
    setError('');
    setBusy('test');
    try {
      const { data: d } = await testWhatsAppReturns();
      setData((old) => ({ ...(old ?? d), ...d }));
      showToast('اتبعتت لرقم التجربة — جرّب الزراير من تليفونك', 'success');
    } catch (e) {
      setError(errMsg(e, 'تعذّر إرسال التجربة'));
    } finally {
      setBusy('');
    }
  };

  const c = data?.counts;
  const labels = data?.labels;
  const stat = (label: string, value: number, tone = '') => (
    <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 px-3 py-2">
      <div className={`text-lg font-bold tabular-nums ${tone || 'text-slate-900 dark:text-white'}`}>{value}</div>
      <div className="text-[11px] text-slate-500 dark:text-slate-400 leading-tight">{label}</div>
    </div>
  );
  const problem = data?.template_problem || null;

  return (
    <div className={card}>
      <h2 className="text-base font-bold text-slate-900 dark:text-white">8 · رسالة الشحنات اللي رجعت</h2>
      <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
        أول ما شحنة ترجع من غير ما العميل يستلمها، بنبعتله نسأله إيه اللي حصل بـ 3 زراير:
        «عايز أستلم الطلب» (الأوردر بيرجع للبنت كإعادة إرسال)، «المندوب ماوصلنيش»، «مش محتاج الطلب» (وبعدها بنسأله السبب).
        رده بيتكتب كمان في ملاحظات المرتجع عند فريق المرتجعات.
      </p>

      {problem && (
        <p className="text-sm text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 rounded-xl p-3 leading-relaxed">
          {problem}
        </p>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        {MODES.map(([k, title, desc]) => (
          <label key={k} className={`flex items-start gap-3 p-3 rounded-xl border cursor-pointer transition-colors
            ${mode === k ? 'border-emerald-300 bg-emerald-50/60 dark:border-emerald-700 dark:bg-emerald-950/30'
              : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/50'}`}>
            <input type="radio" name="wa-returns-mode" checked={mode === k} onChange={() => setMode(k)} className="mt-1 w-4 h-4 accent-emerald-600 shrink-0" />
            <span>
              <span className="block text-sm font-semibold text-slate-800 dark:text-slate-100">{title}</span>
              <span className="block text-xs text-slate-500 dark:text-slate-400 mt-0.5">{desc}</span>
            </span>
          </label>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={save} disabled={!data || busy !== '' || mode === data.mode || (mode !== 'off' && !!problem)} className={primaryBtn}>
          {busy === 'save' ? 'بيتحفظ…' : 'احفظ'}
        </button>
        <button type="button" onClick={test} disabled={!data || busy !== '' || !!problem || !data.test_phones?.length}
          className="px-5 py-2.5 rounded-xl text-sm font-semibold border border-slate-300 dark:border-slate-700
            text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50">
          {busy === 'test' ? 'بيتبعت…' : 'جرّب على رقمي'}
        </button>
      </div>
      <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
        «جرّب على رقمي» بتبعت الرسالة الحقيقية عن آخر أوردر رجع لأول رقم تجربة في خطوة 5. الزراير بتشتغل عادي، بس الأوردر نفسه مش بيتلمس.
      </p>
      {error && <p className="text-sm text-red-600 dark:text-red-400 leading-relaxed">{error}</p>}

      {c && labels && (c.found > 0 || data.recent.length > 0) && (
        <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-3">
          <h3 className="text-sm font-bold text-slate-900 dark:text-white">آخر 30 يوم</h3>
          <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
            {stat('شحنات رجعت', c.found)}
            {stat('اتبعتلهم', c.sent)}
            {stat('ردّوا', c.answered)}
            {stat('عايزين يستلموا', c.resent, 'text-emerald-700 dark:text-emerald-300')}
            {stat('المندوب ماوصلهمش', c.courier, 'text-amber-700 dark:text-amber-300')}
            {stat('مش محتاجينه', c.not_needed)}
          </div>
          {data.reasons.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-xs font-semibold text-slate-600 dark:text-slate-300">ليه مش محتاجينه</div>
              <div className="flex flex-wrap gap-1.5">
                {data.reasons.map((r) => (
                  <span key={r.key} className="text-xs px-2.5 py-1 rounded-full bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                    {labels.reasons[r.key] ?? r.key}: <b className="tabular-nums">{r.n}</b>
                  </span>
                ))}
              </div>
            </div>
          )}
          {data.resend_outcome.length > 0 && (
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              الأوردرات اللي طلبوا يستلموها تاني دلوقتي:{' '}
              {data.resend_outcome.map((o) => `${o.status} ${o.n}`).join(' · ')}
            </p>
          )}
          {data.skipped.length > 0 && (
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              متبعتلهمش: {data.skipped.map((s) => `${labels.skips[s.key] ?? s.key} (${s.n})`).join('، ')}
            </p>
          )}
          {data.recent.length > 0 && (
            <ul className="divide-y divide-slate-100 dark:divide-slate-800 text-sm">
              {data.recent.map((r) => {
                const t = rowText(r, labels);
                return (
                  <li key={r.id} className="py-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                    <span className="min-w-0 text-slate-800 dark:text-slate-100">
                      <b className="tabular-nums">#{r.order_id}</b> {r.name ?? ''}
                      <span className="text-slate-400"> · {r.product ?? ''}</span>
                      {r.is_test && <span className="mr-1 text-[10px] px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 dark:bg-violet-900/40 dark:text-violet-300">تجربة</span>}
                    </span>
                    <span className={`text-xs ${t.cls}`}>{t.text} <span className="text-slate-400">{fmtWhen(r.sent_at)}</span></span>
                    {r.reason_text && <span className="basis-full text-xs text-slate-500 dark:text-slate-400 break-words">«{r.reason_text}»</span>}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
