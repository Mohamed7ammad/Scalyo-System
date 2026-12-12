'use client';

/* «تيستات / صرف غير مربوط بمنتج» — Meta spend whose campaign name has no product
   SKU (tests, new products, bundles). It is part of the total ad spend and net
   profit on this page, and of no product's numbers; this lists what each such
   campaign cost in the selected range. Hidden when a single product is selected
   or when there is none. Backend: GET /api/analytics/unassigned-spend. */

import { useEffect, useState } from 'react';
import { getUnassignedSpend, type UnassignedSpendResponse } from '@/lib/api';

const egp = (n: number) => `${Math.round(n).toLocaleString('en-US')} ج.م`;

export default function UnassignedSpendCard({ startDate, endDate, mediaBuyer, product }: {
  startDate?: string; endDate?: string; mediaBuyer?: string; product?: string;
}) {
  const [data, setData] = useState<UnassignedSpendResponse | null>(null);
  const [open, setOpen] = useState(false);
  const allProducts = !product || product === 'كل المنتجات';

  useEffect(() => {
    if (!allProducts) { setData(null); return; }
    let alive = true;
    getUnassignedSpend(startDate, endDate, mediaBuyer)
      .then(({ data: d }) => { if (alive) setData(d); })
      .catch(() => { if (alive) setData(null); });
    return () => { alive = false; };
  }, [startDate, endDate, mediaBuyer, allProducts]);

  if (!allProducts || !data || data.total <= 0) return null;
  const list = open ? data.campaigns : data.campaigns.slice(0, 5);

  return (
    <div className="rounded-2xl border border-amber-200 dark:border-amber-900/50 bg-amber-50/60 dark:bg-amber-950/20 p-4 sm:p-5 space-y-3">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="space-y-1 min-w-0">
          <h3 className="text-sm font-bold text-amber-900 dark:text-amber-200">تيستات / صرف غير مربوط بمنتج</h3>
          <p className="text-xs text-amber-800/80 dark:text-amber-300/80 leading-relaxed">
            حملات ميتا اللي اسمها مفيهوش كود منتج. محسوبة في إجمالي الإعلانات وصافي الربح، ومش داخلة في أرقام أي منتج.
          </p>
        </div>
        <div className="text-lg font-extrabold text-amber-900 dark:text-amber-200 tabular-nums whitespace-nowrap">{egp(data.total)}</div>
      </div>
      <ul className="divide-y divide-amber-200/70 dark:divide-amber-900/40">
        {list.map((c) => (
          <li key={c.name} className="flex items-center justify-between gap-3 py-2 text-sm">
            <span className="min-w-0 break-words text-slate-800 dark:text-slate-200" dir="auto">{c.name}</span>
            <span className="shrink-0 text-left tabular-nums">
              <span className="font-bold text-slate-900 dark:text-white">{egp(c.spend)}</span>
              <span className="block text-[11px] text-slate-500">{c.days} يوم</span>
            </span>
          </li>
        ))}
      </ul>
      {data.campaigns.length > 5 && (
        <button type="button" onClick={() => setOpen((v) => !v)}
          className="text-xs font-semibold text-amber-800 dark:text-amber-300 hover:underline">
          {open ? 'أقل' : `كل الحملات (${data.campaigns.length})`}
        </button>
      )}
    </div>
  );
}
