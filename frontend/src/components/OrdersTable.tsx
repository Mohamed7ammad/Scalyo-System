'use client';

import { useState, useEffect, useLayoutEffect, useRef, useCallback, memo } from 'react';
import PhoneCall from '@/components/PhoneCall';
import WhatsAppMedia from '@/components/WhatsAppMedia';
import { WhatsAppChatButton, WhatsAppChatHost } from '@/components/WhatsAppChat';
import ProductStopDialog from '@/components/ProductStopDialog';
import AutoGrowTextarea from '@/components/AutoGrowTextarea';
import { serverNow, onServerClockChange } from '@/lib/serverClock';
import { useIsMobile } from '@/lib/useIsMobile';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Order, SiblingOrder, logNoAnswerAttempt } from '@/lib/api';
import { GOVERNORATES, resolveGovernorate, computeLostOrderTotal } from '@/lib/shipping';

/* ── Virtualization (@tanstack/react-virtual) ────────────────────────────────
   The parent page appends keyset pages to `orders` as the user scrolls, so the
   ARRAY may grow into the thousands — but useVirtualizer mounts only the rows
   inside (and just around) the viewport and unmounts everything else. Bounded
   DOM is what prevents the iOS Safari OOM crash; do NOT swap this for a plain
   .map() render or a hand-rolled sentinel (a previous hand-rolled version grew
   its DOM window without bound and crashed production).

   Why tanstack and not react-virtuoso: virtuoso 4.18 mounts an empty item list
   under this Next 16 runtime (verified against a live harness — zero rows even
   in a minimal, uncustomized <TableVirtuoso/>). tanstack is hooks-only with no
   internal store subscription to silently fail.

   Table-specific technique: rows keep native <tr> layout (so columns stay
   aligned with the header); virtualization offsets come from two spacer rows —
   paddingTop above the window and paddingBottom below it — instead of absolute
   positioning, which would break table column layout. Dynamic row heights are
   handled by `measureElement` via each row's ref + data-index.              */

const NO_ANSWER_REQUIRED = 5;

/* No-answer attempts that count for the CURRENT holder: a transferred order's
   log still holds the previous agent's calls (kept as history), but only calls
   logged after `assigned_at` count toward this agent's commission — mirrors
   POST /api/orders/:id/no-answer-attempt. Returns { own, prior }. */
function splitAttempts(logs: string[], assignedAt?: string | null) {
  const since = assignedAt ? new Date(assignedAt).getTime() : NaN;
  if (Number.isNaN(since)) return { own: logs.length, prior: 0 };
  const own = logs.filter((ts) => new Date(ts).getTime() > since).length;
  return { own, prior: logs.length - own };
}

/* Normalise a status string for comparison. Statuses set via the UI dropdown are
   clean literals, but statuses arriving from imports / Taager sync / webhooks can
   differ in Unicode form (NFC vs NFD) or carry stray whitespace. Comparing the
   normalised form makes status checks (e.g. the inline no-answer button) reliable
   for ALL orders regardless of source — and therefore for admins too. */
const normStatus = (s?: string | null) => (s ?? '').normalize('NFC').trim();

/* Normalise any date value to YYYY-MM-DD for <input type="date"> and badges.
   A DATE column comes back from pg as an ISO timestamp ("2026-06-02T00:00:00Z");
   a plain "2026-06-02" passes through unchanged. */
const toDateInput = (v?: string | null) => (v ? String(v).slice(0, 10) : '');

/* «مؤجل» callback dates are compared as Cairo calendar days. Agents may book a
   callback at most POSTPONE_MAX_DAYS ahead (the server enforces it too; admins
   and Team Leaders — canReassign — may go further). */
const POSTPONE_MAX_DAYS = 7;
const cairoYmd = (t: number = Date.now()) => CAIRO_YMD.format(new Date(t));
const addDaysYmd = (ymd: string, n: number) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const daysBetween = (fromYmd: string, toYmd: string) =>
  Math.round((Date.parse(`${toYmd}T00:00:00Z`) - Date.parse(`${fromYmd}T00:00:00Z`)) / 86_400_000);

/* Queue lock: while the agent holds a callback whose date has passed, these
   rows are read-only for her (the server refuses with 409 OVERDUE_CALLBACKS). */
const QUEUE_LOCK_STATUSES = new Set(['جديد', 'مراجعة جديدة', 'لا يرد']);

/* ── New-order cooldown ─────────────────────────────────────────────────────
   The confirmation team must NOT call a customer in the first 15 minutes after
   they place an order. A 'جديد' order younger than this is in cooldown: its
   confirm control is locked and a waiting badge shown until the window passes. */
const NEW_ORDER_COOLDOWN_MIN = 15;

/* Western digits → Arabic-Indic (٠١٢…) so elapsed labels read natively. */
const toArabicNum = (n: number) => Number(n).toLocaleString('ar-EG', { useGrouping: false });

/* Whole minutes elapsed since an ISO timestamp, measured against `now` (ms).
   Returns Infinity for an unparseable/missing date so it never traps a row in
   cooldown. */
const minutesSince = (iso: string | null | undefined, now: number): number => {
  const t = iso ? new Date(iso).getTime() : NaN;
  if (!Number.isFinite(t)) return Infinity;
  return Math.floor((now - t) / 60000);
};

/* Format an ISO timestamp as `DD/MM/YYYY - hh:mm AM/PM` in Egypt local time
   (Africa/Cairo), independent of the viewer's browser timezone. Used for the
   exact "shipped at" stamp. e.g. 04/08/2026 - 02:30 PM. */
const formatShippedAt = (iso: string | null | undefined): string => {
  if (!iso) return '';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Africa/Cairo',
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true,
  }).formatToParts(d);
  const p = (t: string) => parts.find((x) => x.type === t)?.value ?? '';
  return `${p('day')}/${p('month')}/${p('year')} - ${p('hour')}:${p('minute')} ${p('dayPeriod')}`;
};

/* Arabic "time ago" with correct singular/dual/plural grammar and Arabic-Indic
   numerals, e.g. الآن · منذ دقيقة · منذ ٥ دقائق · منذ ٢٠ دقيقة · منذ ساعتين · منذ ٣ أيام. */
const timeAgoArabic = (iso: string | null | undefined, now: number): string => {
  const min = minutesSince(iso, now);
  if (!Number.isFinite(min) || min < 0) return '';
  if (min < 1) return 'الآن';
  const unit = (n: number, one: string, two: string, few: string, many: string) =>
    n === 1 ? one : n === 2 ? two : n <= 10 ? few : many;
  if (min < 60) return `منذ ${toArabicNum(min)} ${unit(min, 'دقيقة', 'دقيقتين', 'دقائق', 'دقيقة')}`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `منذ ${toArabicNum(hr)} ${unit(hr, 'ساعة', 'ساعتين', 'ساعات', 'ساعة')}`;
  const day = Math.floor(hr / 24);
  return `منذ ${toArabicNum(day)} ${unit(day, 'يوم', 'يومين', 'أيام', 'يوم')}`;
};

/* Exact order-creation stamp for admins / team-leaders, in Egypt local time
   (Africa/Cairo — independent of the viewer's device timezone), Latin digits:
     today      → "10:30 ص"
     yesterday  → "أمس 10:30 ص"
     older      → "15 أكتوبر 10:30 ص"   (no year, keeps the cell compact)
   "Today"/"yesterday" are Cairo calendar days, compared against `now` (ms). */
const CAIRO_TIME      = new Intl.DateTimeFormat('ar-EG-u-nu-latn', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', hour12: true });
const CAIRO_DAY_MONTH = new Intl.DateTimeFormat('ar-EG-u-nu-latn', { timeZone: 'Africa/Cairo', day: 'numeric', month: 'long' });
const CAIRO_YMD       = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' });
const formatOrderTimeArabic = (iso: string | null | undefined, now: number): string => {
  const d = iso ? new Date(iso) : null;
  if (!d || !Number.isFinite(d.getTime())) return '';
  const time = CAIRO_TIME.format(d);
  const day  = CAIRO_YMD.format(d);
  if (day === CAIRO_YMD.format(new Date(now)))            return time;
  if (day === CAIRO_YMD.format(new Date(now - 86400000))) return `أمس ${time}`;
  return `${CAIRO_DAY_MONTH.format(d)} ${time}`;
};

// All possible statuses — used in the admin full-edit modal only.
// INVARIANT: this list must contain EVERY status the system can ever write
// (including the webhook-set return states). A <select> whose value is missing
// from its options silently displays the first option ('جديد') — that exact
// fallback made returned orders masquerade as new ones and invited admins to
// overwrite 'تم الإرجاع' with 'جديد' in the DB.
const STATUS_OPTIONS = ['جديد', 'مراجعة جديدة', 'تم التأكيد', 'تم الرفض', 'مؤجل', 'لا يرد', 'معلق حتي الدفع', 'تم الشحن', 'تم التوصيل', 'جاري الإعادة', 'تم الإرجاع', 'ملغي - عدم رد نهائي'];

// Statuses agents AND admins may set from the inline table dropdown.
// Everything from 'تم الشحن' onward is COURIER-OWNED (set by the shipping API /
// Bosta webhook) and renders as a locked badge in the table for everyone —
// admin overrides go through the full edit modal only.
const MANUAL_STATUS_OPTIONS = ['جديد', 'تم التأكيد', 'تم الرفض', 'مؤجل', 'لا يرد', 'معلق حتي الدفع'];

// «ملغي - عدم رد نهائي» is set by the nightly no-answer hand-off after the
// 2 + 2 day cycle. Such an order still gets the inline select (with its own
// value first) so its last holder / a Team Leader / an admin can REOPEN it;
// it is never offered on other orders — the server rejects agents setting it.
// «مراجعة جديدة» is how a review account receives a Team Leader hand-off
// ("still to call"); she moves it on (e.g. to «لا يرد» after a missed call)
// but never sets it herself. Same inline-select treatment as the closed status.
const NO_ANSWER_CLOSED = 'ملغي - عدم رد نهائي';
const REVIEW_NEW       = 'مراجعة جديدة';
const inlineStatusOptions = (s?: string | null) => {
  const cur = normStatus(s);
  return cur === NO_ANSWER_CLOSED || cur === REVIEW_NEW ? [cur, ...MANUAL_STATUS_OPTIONS] : MANUAL_STATUS_OPTIONS;
};

/* Set and lifted by the WhatsApp flow only (backend services/whatsapp/flow.js):
   the order waits for the customer's answer and has no agent yet. It is never
   in a dropdown, so it always renders as a locked badge. */
const WA_HOLD_STATUS = 'بانتظار واتساب';

const STATUS_STYLES: Record<string, string> = {
  [WA_HOLD_STATUS]: 'bg-lime-100 text-lime-800 dark:bg-lime-900/40 dark:text-lime-300',
  'جديد':       'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300',
  // A Team Leader hand-off waiting in a review account ("still to call")
  'مراجعة جديدة': 'bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-300',
  'تم التأكيد': 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300',
  'تم الرفض':   'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300',
  'مؤجل':       'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
  'لا يرد':     'bg-gray-100 text-gray-700 dark:bg-slate-800 dark:text-slate-400',
  // Pending until the customer pays a deposit (low delivery-success customers)
  'معلق حتي الدفع': 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/40 dark:text-yellow-300',
  'تم الشحن':    'bg-teal-100 text-teal-800 dark:bg-teal-900/40 dark:text-teal-300',
  // Set automatically by Bosta webhook — never selectable in the inline dropdown
  'تم التوصيل':  'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300',
  'جاري الإعادة': 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-300',
  'تم الإرجاع':  'bg-purple-100 text-purple-800 dark:bg-purple-900/40 dark:text-purple-300',
  // Closed after the no-answer cycle (2 days with her + 2 review days)
  'ملغي - عدم رد نهائي': 'bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300',
  // Closed by the owner (won't ship) — see CLOSED_CONFIRMED below
  'مغلق - لن يشحن':     'bg-stone-200 text-stone-700 dark:bg-stone-800 dark:text-stone-300',
  'مغلق - منتج متوقف':  'bg-stone-100 text-stone-500 dark:bg-stone-900 dark:text-stone-400',
};

/* «مغلق» — orders the owner closed (backend services/closedStatuses.js).
   CLOSED_CONFIRMED: a confirmed order that won't ship — the agent keeps her
   commission and it still counts as confirmed. CLOSED_PRODUCT: an unconfirmed
   order of a stopped product. Only an admin closes (the «قفل» row action, from
   «تم التأكيد») or reopens; they are never in any status dropdown. */
const CLOSED_CONFIRMED = 'مغلق - لن يشحن';
const CLOSED_PRODUCT   = 'مغلق - منتج متوقف';
const isClosedStatus = (s?: string | null) => {
  const n = normStatus(s);
  return n === CLOSED_CONFIRMED || n === CLOSED_PRODUCT;
};

const DELIVERY_RATE_OPTIONS = ['بدون', 'جديد', 'ضعيف', 'متوسط', 'ممتاز'];

/* Owner-approved 2026-12-08: 8 reasons, built from what agents actually typed
   under «سبب آخر» in Nov 2026 (272 orders) — short enough to pick with the
   customer on the line. A reason is REQUIRED: «رفض بدون سبب» is gone (266 Nov
   rejections had none). Past orders keep their old wording (e.g. «السعر غالي»
   and «اشترى من منافس», now one «السعر / لقى أرخص»). */
const REJECTION_REASONS = [
  'العميل غير رأيه',
  'رفض يدفع العربون',
  'طلب مكرر',
  'مطلبش / اتطلب بالغلط',
  'السعر / لقى أرخص',
  'المنتج مش مناسب له',
  'مش هيقدر يستلم دلوقتي',
  'رقم غلط / مش جاد',
];

/* Owner rule (2026-12-08): ONE list for every product — nothing product-
   specific (no memory card, no installer: a new product would inherit them).
   Anything the list doesn't cover is typed by hand under «سبب آخر».

   «سبب آخر» — the last choice: the agent types the reason herself. The
   statistics group these under 'سبب آخر'; her words go to «الملاحظة» (never
   «ملاحظات شركة الشحن», which is printed on the Bosta AWB). */
const OTHER_REASON = 'سبب آخر';

/* Append the typed reason to the order's note (nothing already noted is lost).
   One line — the inline «الملاحظة» cell is a single-line input. */
const appendRejectionNote = (note: string | null | undefined, text: string) => {
  const line = `سبب الرفض: ${text.replace(/\s+/g, ' ').trim()}`;
  const prev = (note ?? '').trim();
  return prev ? `${prev} — ${line}` : line;
};

const DELIVERY_RATE_STYLES: Record<string, string> = {
  'بدون':  'bg-gray-100 text-gray-500 dark:bg-slate-800 dark:text-slate-400',
  'جديد':  'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300',
  'ضعيف':  'bg-red-200 text-red-900 dark:bg-red-900/40 dark:text-red-300',
  'متوسط': 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
  'ممتاز': 'bg-green-200 text-green-900 dark:bg-green-900/40 dark:text-green-300',
};

/* EasyOrder's own customer rating (orders.easyorder_rate, many couriers) —
   labelled like EasyOrder's dashboard, coloured like the Bosta scale. */
const EASY_RATE: Record<string, { label: string; cls: string }> = {
  high:     { label: 'مرتفعة', cls: DELIVERY_RATE_STYLES['ممتاز'] },
  moderate: { label: 'متوسطة', cls: DELIVERY_RATE_STYLES['متوسط'] },
  low:      { label: 'منخفضة', cls: DELIVERY_RATE_STYLES['ضعيف'] },
  unknown:  { label: 'جديد',   cls: DELIVERY_RATE_STYLES['جديد'] },
};

/* ── Financial helpers ───────────────────────────────────────── */

/**
 * Coerce a value coming from the DB to a plain JS number.
 * pg returns NUMERIC columns as strings like "150.00"; this handles both that
 * and real JS numbers safely.
 */
function asNum(v: string | number | null | undefined): number {
  if (v === null || v === undefined || v === '') return 0;
  return typeof v === 'string' ? parseFloat(v) || 0 : v;
}

/**
 * Format a price as a whole-number string with thousands commas.
 * Always strips decimals (100.00 → "100", 1500 → "1,500").
 */
function fmtNum(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

interface Props {
  orders:           Order[];
  role:             'admin' | 'agent';
  /* ── Capability flags (decoupled from `role`) ──────────────────────────────
     Default to the admin role so existing admin call-sites are unchanged, but a
     team-leader (supervisor) can be granted reassignment WITHOUT the destructive
     admin surface:
       • canReassign → row checkboxes, select-all, and the inline "الموظف المسؤول"
                       reassignment dropdown.
       • canDelete   → the full edit modal + hard-delete row action (admin only). */
  canReassign?:     boolean;
  canDelete?:       boolean;
  /* Queue lock (agents): a callback whose date has passed must be handled first —
     «جديد» / «مراجعة جديدة» / «لا يرد» rows show a lock instead of the status
     control and the attempt logger is disabled. */
  queueLocked?:     boolean;
  /* Inline total-price edit (admin + team-leader). Defaults to role==='admin' so
     existing call-sites are unchanged; pass true to also grant a supervisor. */
  canEditPrice?:    boolean;
  /* The full "تعديل الطلب" edit modal (product/price/status override). Admin-only
     by default; granted to team-leaders via this flag. */
  canEditFullOrder?: boolean;
  /* Show the order's exact creation time ("أمس 10:30 ص") under the status
     instead of the relative "منذ ساعتين". Admins + team-leaders; agents keep
     the relative time. */
  exactOrderTime?:  boolean;
  /* MISSING/lost-orders mode: turns the City cell into a strict governorate
     <select> and enables dynamic base+shipping repricing (the backend recompute
     on save is authoritative). Never set for the normal live queue. */
  lostMode?:        boolean;
  /* Catalogue UNIT selling price for an order (by SKU/name), or null when the
     order isn't linked to a stocked product. Used only in lostMode to preview the
     recomputed total; when null the price is left unchanged. */
  resolveBasePrice?: (order: Order) => number | null;
  onUpdate:         (id: number, data: Partial<Order>) => Promise<void>;
  onDelete:         (id: number) => Promise<void>;
  /* Inline total-price edit callback. Optional — wired when canEditPrice. */
  onPriceChange?:   (id: number, price: number) => Promise<void>;
  /* Bulk-selection props — enabled for reassign-capable users ───────── */
  selectedIds?:     number[];                     // controlled from parent
  onToggleSelect?:  (id: number) => void;         // toggle one row
  onSelectAll?:     (visibleIds: number[]) => void; // toggle all visible rows
  agents?:          string[];
  showProduct?:     boolean;   // true when viewing "كل المنتجات" — renders product badge per row
  emptyMessage?:    string;    // override for the no-results state (e.g. when a search is active)
  onToast?:         (message: string, type?: 'success' | 'error') => void; // optional parent toast
  /* Infinite scroll — virtuoso fires this as the user nears the loaded end;
     the parent appends the next keyset page (guarded + cursor-deduped). */
  onEndReached?:    () => void;
  hasMore?:         boolean;
  loadingMore?:     boolean;
  /* Many orders changed at once (e.g. «إيقاف المنتج») — the parent refetches. */
  onBulkChanged?:   () => void;
}

function OrdersTable({
  orders, role,
  canReassign = role === 'admin',
  canDelete   = role === 'admin',
  queueLocked = false,
  canEditPrice     = role === 'admin',
  canEditFullOrder = role === 'admin',
  exactOrderTime   = false,
  lostMode = false,
  resolveBasePrice,
  onUpdate, onDelete, onPriceChange,
  selectedIds = [], onToggleSelect, onSelectAll,
  agents = [],
  emptyMessage = 'لا توجد طلبات لعرضها',
  onToast,
  onEndReached, hasMore = false, loadingMore = false,
  onBulkChanged,
}: Props) {
  /* Ticking clock (30s) so the "منذ …" labels stay fresh and a new order's
     15-minute cooldown flips to actionable automatically — no refetch needed, so
     pagination/scroll are never disturbed. Only visible (virtualised) rows read
     it, so the re-render cost is a handful of rows. */
  /* By the SERVER's clock (lib/serverClock): a phone set to the wrong time
     must never lock orders in the 15-minute wait or mislabel how old they are.
     Re-reads at once when the first heartbeat measures the device's offset. */
  const [now, setNow] = useState<number>(() => serverNow());
  useEffect(() => {
    const id = setInterval(() => setNow(serverNow()), 30_000);
    const off = onServerClockChange(() => setNow(serverNow()));
    return () => { clearInterval(id); off(); };
  }, []);

  const [savingId,        setSavingId]        = useState<number | null>(null);
  const [editModal,       setEditModal]       = useState<Order | null>(null);
  const [editForm,        setEditForm]        = useState<Partial<Order>>({});
  const [deleteConfirm,   setDeleteConfirm]   = useState<number | null>(null);
  const [pendingRejection, setPendingRejection] = useState<{ id: number; reason: string; otherText: string } | null>(null);
  const [editOtherText,    setEditOtherText]    = useState('');   // «سبب آخر» typed in the edit modal
  const [pendingPostpone,  setPendingPostpone]  = useState<{ id: number; date: string } | null>(null);
  /* «قفل» / «فتح» (admin) — the order awaiting confirmation in the dialog */
  const [pendingClose,     setPendingClose]     = useState<Order | null>(null);
  const [pendingReopen,    setPendingReopen]    = useState<Order | null>(null);
  /* «إيقاف المنتج كله» from the «قفل» dialog — the order whose product to stop */
  const [productStopFor,   setProductStopFor]   = useState<number | null>(null);

  /* ─── Quick-edit (customer/shipping details) modal ─────────── */
  const [quickEdit, setQuickEdit] = useState<Order | null>(null);
  const [quickForm, setQuickForm] = useState<{
    FullName: string; Phone: string; City: string; Address: string;
    quantity: string; hasDeposit: boolean; depositAmount: string;
  }>({ FullName: '', Phone: '', City: '', Address: '', quantity: '1', hasDeposit: false, depositAmount: '' });
  const [quickSaving, setQuickSaving] = useState(false);
  /* No-answer call-attempt log (shown in quick-edit when status is 'لا يرد') */
  const [noAnswerLogs,  setNoAnswerLogs]  = useState<string[]>([]);
  const [loggingAttempt, setLoggingAttempt] = useState(false);
  const [attemptMsg,    setAttemptMsg]    = useState<string>('');
  /* assigned_at of the order open in a modal — see splitAttempts. */
  const [attemptsSince, setAttemptsSince] = useState<string | null>(null);
  /* Inline (in-table) no-answer button: per-order optimistic override of the
     attempt log + which row is mid-request, so the row updates without a modal. */
  const [attemptOverrides, setAttemptOverrides] = useState<Record<number, string[]>>({});
  const [inlineLoggingId,  setInlineLoggingId]  = useState<number | null>(null);

  const openQuickEdit = (order: Order) => {
    setQuickForm({
      FullName: order.FullName ?? '',
      Phone:    order.Phone    ?? '',
      City:     order.City     ?? '',
      Address:  order.Address  ?? '',
      quantity: String(order.quantity ?? 1),
      hasDeposit:    order.hasDeposit ?? false,
      depositAmount: order.depositAmount != null && order.depositAmount !== 0
        ? String(order.depositAmount) : '',
    });
    setNoAnswerLogs(Array.isArray(order.no_answer_logs) ? order.no_answer_logs : []);
    setAttemptsSince(order.assigned_at ?? null);
    setAttemptMsg('');
    setQuickEdit(order);
  };

  const handleLogAttempt = async (orderId: number) => {
    if (!orderId || loggingAttempt) return;
    setLoggingAttempt(true);
    setAttemptMsg('');
    try {
      const { data } = await logNoAnswerAttempt(orderId);
      setNoAnswerLogs(data.no_answer_logs);
      if (data.commissionAwarded) {
        setAttemptMsg(`🎉 تم الوصول إلى ${data.required} محاولات — تم منح عمولة "لا يرد"`);
      } else if (data.count < data.required) {
        setAttemptMsg(`تبقّى ${data.required - data.count} محاولة لاستحقاق العمولة`);
      } else {
        setAttemptMsg(`تم تسجيل المحاولة (${data.count}) — العمولة مُحتسبة بالفعل`);
      }
    } catch (err: unknown) {
      setAttemptMsg((err as { response?: { data?: { error?: string } } })?.response?.data?.error
        || 'تعذّر تسجيل المحاولة، حاول مرة أخرى');
    } finally {
      setLoggingAttempt(false);
    }
  };

  /* Inline one-click attempt logger used directly from a table row (no modal).
     Updates the row counter optimistically and toasts the result. */
  const handleInlineAttempt = async (orderId: number) => {
    if (!orderId || inlineLoggingId === orderId) return;
    setInlineLoggingId(orderId);
    try {
      const { data } = await logNoAnswerAttempt(orderId);
      setAttemptOverrides((prev) => ({ ...prev, [orderId]: data.no_answer_logs }));
      if (data.commissionAwarded) {
        onToast?.(`🎉 ${data.count}/${data.required} محاولات — تم منح عمولة "لا يرد"`, 'success');
      } else if (data.count < data.required) {
        onToast?.(`تم تسجيل المحاولة (${data.count}/${data.required}) — تبقّى ${data.required - data.count}`, 'success');
      } else {
        onToast?.(`تم تسجيل المحاولة (${data.count}) — العمولة مُحتسبة بالفعل`, 'success');
      }
    } catch (err: unknown) {
      onToast?.((err as { response?: { data?: { error?: string } } })?.response?.data?.error
        || 'تعذّر تسجيل المحاولة، حاول مرة أخرى', 'error');
    } finally {
      setInlineLoggingId(null);
    }
  };

  const saveQuickEdit = async () => {
    if (!quickEdit) return;
    if (!quickForm.FullName.trim() || !quickForm.Phone.trim()) return; // name + phone required
    setQuickSaving(true);
    try {
      /* Deposit: when the toggle is on, send the entered amount; when off, send 0
         so the backend treasury hook clears any existing deposit entry. */
      const depositOn  = quickForm.hasDeposit;
      const depositAmt = depositOn ? (parseFloat(quickForm.depositAmount) || 0) : 0;
      await onUpdate(quickEdit.id, {
        FullName: quickForm.FullName.trim(),
        Phone:    quickForm.Phone.trim(),
        City:     quickForm.City.trim(),
        Address:  quickForm.Address.trim(),
        quantity: Math.max(1, parseInt(quickForm.quantity, 10) || 1),
        hasDeposit:    depositOn,
        depositAmount: depositAmt,
      });
      setQuickEdit(null);
    } finally {
      setQuickSaving(false);
    }
  };


  /* ─── Status dropdown ─────────────────────────────────────────
     Strict optimistic: fire-and-forget — NO savingId / transparent state. The
     parent (handleUpdate) mutates local state synchronously before awaiting the
     API and rolls back only on failure, so the row updates instantly.          */
  const handleStatusChange = (order: Order, Status: string) => {
    // Intercept "تم الرفض" to collect a rejection reason before saving
    if (Status === 'تم الرفض') {
      setPendingRejection({ id: order.id, reason: '', otherText: '' });
      return;
    }
    // Intercept "مؤجل" to collect the follow-up date before saving
    if (Status === 'مؤجل') {
      setPendingPostpone({ id: order.id, date: toDateInput(order.PostponedDate) });
      return;
    }
    onUpdate(order.id, { Status });   // optimistic, non-blocking
  };

  /* ─── Delivery Rate dropdown — optimistic, non-blocking ───── */
  const handleDeliveryRateChange = (id: number, DeliveryRate: string) => {
    onUpdate(id, { DeliveryRate });
  };

  /* ─── AssignedTo dropdown (admin only) — optimistic ───────── */
  const handleAssignedToChange = (id: number, AssignedTo: string) => {
    onUpdate(id, { AssignedTo });
  };

  /* ─── Note inline edit (save on blur) — optimistic ────────── */
  const handleNoteBlur = (order: Order, Note: string) => {
    if (Note === (order.Note ?? '')) return;
    onUpdate(order.id, { Note });
  };

  /* ─── Address inline edit (save on blur) — all roles ──────── */
  const handleAddressBlur = async (order: Order, Address: string) => {
    if (Address === (order.Address ?? '')) return;
    setSavingId(order.id);
    await onUpdate(order.id, { Address });
    setSavingId(null);
  };

  /* ─── Governorate inline select (lost mode) — all roles ─────────────────────
     Agents/team-leaders/admins pick a governorate from the strict dropdown; we
     persist ONLY { City } and let the backend authoritatively recompute the
     total (base × qty + shipping) — Rules A/B/C. The value sent is the canonical
     governorate name (or '' for "no governorate" → base-only price). */
  const handleCityChange = async (order: Order, City: string) => {
    if ((City ?? '') === (order.City ?? '')) return;
    setSavingId(order.id);
    try { await onUpdate(order.id, { City }); }
    finally { setSavingId(null); }
  };

  /* ─── Shipping-notes inline edit (save on blur) — all roles ── */
  const handleShippingNotesBlur = async (order: Order, ShippingNotes: string) => {
    if (ShippingNotes === (order.ShippingNotes ?? '')) return;
    setSavingId(order.id);
    await onUpdate(order.id, { ShippingNotes });
    setSavingId(null);
  };

  /* ─── Admin full-edit modal ────────────────────────────────── */
  const openEditModal = (order: Order) => {
    setEditForm({ ...order });
    setEditOtherText('');
    setNoAnswerLogs(Array.isArray(order.no_answer_logs) ? order.no_answer_logs : []);
    setAttemptsSince(order.assigned_at ?? null);
    setAttemptMsg('');
    setEditModal(order);
  };

  const saveEditModal = async () => {
    if (!editModal) return;
    /* Send ONLY the fields this modal can actually edit — never the whole order.
       Read-only columns (tracking code, cost, is_lost_order, frequency counters…)
       must not be echoed back: the backend agent-field guard rejects the WHOLE
       request if a non-admin (team-leader) includes any non-editable field. */
    const EDITABLE_KEYS: (keyof Order)[] = [
      'FullName', 'Phone', 'City', 'Address', 'ProductName', 'ProductPrice',
      'quantity', 'Status', 'PostponedDate', 'rejectionReason',
      'hasDeposit', 'depositAmount',
      /* حالة الاستلام comes from Bosta — only the owner may override it. */
      ...(role === 'admin' ? (['DeliveryRate'] as (keyof Order)[]) : []),
    ];
    const fields: Partial<Order> = {};
    for (const k of EDITABLE_KEYS) {
      if (editForm[k] !== undefined) (fields as Record<string, unknown>)[k] = editForm[k];
    }
    /* «الملاحظة» — sent only when it changed, so a stale copy never overwrites
       an agent's inline note (it was missing from EDITABLE_KEYS, so edits here
       silently didn't save). «سبب آخر» appends the typed reason to it. */
    let note = editForm.Note ?? '';
    if (editForm.Status === 'تم الرفض' && editForm.rejectionReason === OTHER_REASON && editOtherText.trim()) {
      note = appendRejectionNote(note, editOtherText);
    }
    if (note !== (editModal.Note ?? '')) fields.Note = note;
    setSavingId(editModal.id);
    await onUpdate(editModal.id, fields);
    setEditModal(null);
    setSavingId(null);
  };

  /* ─── Delete confirmation ──────────────────────────────────── */
  const confirmDelete = async () => {
    if (deleteConfirm === null) return;
    await onDelete(deleteConfirm);
    setDeleteConfirm(null);
  };

  /* ─── Virtualizer ──────────────────────────────────────────────
     (Hooks — must sit above the empty-state early return.) The scroll
     container is the div wrapping the table; row heights are measured live
     (measureElement) so long addresses / wrapped cells stay accurate.      */
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /* Phones get one card per order, scrolled by the PAGE itself (the dashboard
     <main>) — no box-inside-a-page double scroll. scrollMargin = where the list
     starts inside <main>, re-measured whenever the content above it changes. */
  const isMobile = useIsMobile();
  const [pageScrollEl, setPageScrollEl] = useState<HTMLElement | null>(null);
  const [listMargin, setListMargin] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  const setListNode = useCallback((node: HTMLDivElement | null) => {
    listRef.current = node;
    setPageScrollEl(node ? (node.closest('main') as HTMLElement | null) : null);
  }, []);
  useLayoutEffect(() => {
    if (!isMobile || !pageScrollEl) return;
    const measure = () => {
      const list = listRef.current;
      if (!list) return;
      const top = list.getBoundingClientRect().top - pageScrollEl.getBoundingClientRect().top + pageScrollEl.scrollTop;
      setListMargin((m) => (Math.abs(m - top) > 1 ? top : m));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(pageScrollEl.firstElementChild ?? pageScrollEl);
    window.addEventListener('resize', measure);
    return () => { ro.disconnect(); window.removeEventListener('resize', measure); };
  }, [isMobile, pageScrollEl]);

  const virtualizer = useVirtualizer({
    count: orders.length,
    getScrollElement: () => (isMobile ? pageScrollEl : scrollRef.current),
    estimateSize: () => (isMobile ? 260 : 68),
    overscan: isMobile ? 4 : 10,
    getItemKey: (i) => orders[i].id,
    scrollMargin: isMobile ? listMargin : 0,
  });
  /* Switching layout (rotation / resize) → drop the cached row heights. */
  useEffect(() => { virtualizer.measure(); }, [isMobile, virtualizer]);
  const vItems = virtualizer.getVirtualItems();
  const margin = isMobile ? listMargin : 0;
  const padTop = vItems.length ? vItems[0].start - margin : 0;
  const padBottom = vItems.length
    ? virtualizer.getTotalSize() - (vItems[vItems.length - 1].end - margin)
    : 0;

  /* Infinite scroll: when the render window nears the end of the LOADED rows,
     ask the parent for the next keyset page. The parent no-ops while a page is
     in flight and dedupes by cursor, so this firing repeatedly is harmless. */
  const lastVirtualIndex = vItems.length ? vItems[vItems.length - 1].index : -1;
  useEffect(() => {
    if (lastVirtualIndex < 0) return;
    if (lastVirtualIndex >= orders.length - 15 && hasMore && !loadingMore) {
      onEndReached?.();
    }
  }, [lastVirtualIndex, orders.length, hasMore, loadingMore, onEndReached]);

  /* Live, trimmed status of the order open in each modal — read from the current
     `orders` prop (not the stale snapshot) so the no-answer section always
     reflects the order's real status. */
  const quickLiveStatus = quickEdit
    ? String(orders.find((o) => o.id === quickEdit.id)?.Status ?? quickEdit.Status ?? '').trim()
    : '';
  const editLiveStatus = editModal
    ? String(orders.find((o) => o.id === editModal.id)?.Status ?? editModal.Status ?? '').trim()
    : '';

  /* ─── Empty state ──────────────────────────────────────────── */
  if (!orders.length) {
    const isSearch = emptyMessage.includes('نتائج مطابقة');
    return (
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-gray-200 dark:border-slate-800 text-center py-20 px-6">
        {isSearch ? (
          <>
            <div className="inline-flex items-center justify-center w-14 h-14 rounded-full bg-gray-100 dark:bg-slate-800 mb-4">
              <svg className="w-7 h-7 text-gray-400 dark:text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
                  d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0" />
              </svg>
            </div>
            <p className="text-gray-700 dark:text-slate-300 font-semibold text-sm">{emptyMessage}</p>
            <p className="text-gray-400 dark:text-slate-500 text-xs mt-1">جرّب كلمة مختلفة أو تحقق من التهجئة</p>
          </>
        ) : (
          <>
            <svg className="w-12 h-12 mx-auto mb-3 text-gray-300 dark:text-slate-700" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
                d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
            </svg>
            <p className="text-gray-400 dark:text-slate-500 text-sm">{emptyMessage}</p>
          </>
        )}
      </div>
    );
  }

  /* Same props for the desktop row and the phone card. */
  const rowProps = (order: Order, index: number) => ({
    order, index,
    rowRef: virtualizer.measureElement,
    role, canReassign, queueLocked, canDelete, canEditPrice, canEditFullOrder,
    exactTime: exactOrderTime, lostMode, now,
    selected: selectedIds.includes(order.id),
    saving: savingId === order.id,
    agents,
    attemptLogs: attemptOverrides[order.id],
    inlineLogging: inlineLoggingId === order.id,
    onToggleSelect,
    onStatusChange: handleStatusChange,
    onDeliveryRateChange: handleDeliveryRateChange,
    onAssignedToChange: handleAssignedToChange,
    onNoteBlur: handleNoteBlur,
    onAddressBlur: handleAddressBlur,
    onCityChange: handleCityChange,
    onShippingNotesBlur: handleShippingNotesBlur,
    onInlineAttempt: handleInlineAttempt,
    onQuickEdit: openQuickEdit,
    onEditModal: openEditModal,
    onDelete: setDeleteConfirm,
    onPriceChange,
    onCloseOrder: setPendingClose,
    onReopenOrder: setPendingReopen,
  });

  /* The chat's «تأكيد / مؤجل / رفض» buttons obey the row's own status control:
     same options, same 15-minute wait, same queue lock — and they go through the
     same handler. An order that is not on this screen gets no buttons. */
  const chatActionsFor = (id: number): string[] | null => {
    const o = orders.find((x) => x.id === id);
    if (!o || lostMode) return null;
    const st = normStatus(o.Status);
    if (st === 'جديد' && minutesSince(o.createdAt, now) < NEW_ORDER_COOLDOWN_MIN) return [];
    if (queueLocked && QUEUE_LOCK_STATUSES.has(st)) return [];
    const options = inlineStatusOptions(o.Status);
    if (!options.includes(st)) return [];
    return ['تم التأكيد', 'مؤجل', 'تم الرفض'].filter((s) => s !== st && options.includes(s));
  };
  const chatAct = (id: number, status: string) => {
    const o = orders.find((x) => x.id === id);
    if (o) handleStatusChange(o, status);
  };

  return (
    <>
      <WhatsAppChatHost actionsFor={chatActionsFor} onAct={chatAct} />
      {isMobile ? (
        /* ── Phone: order cards, scrolled by the page (virtualized) ──────── */
        <div>
          {canReassign && onToggleSelect && (
            <label className="flex items-center gap-2 mb-2 px-1 text-sm font-medium text-slate-600 dark:text-slate-300">
              <input
                type="checkbox"
                ref={(el) => {
                  if (!el) return;
                  const all  = orders.every((o) => selectedIds.includes(o.id));
                  const some = orders.some((o)  => selectedIds.includes(o.id));
                  el.checked       = orders.length > 0 && all;
                  el.indeterminate = some && !all;
                }}
                onChange={() => onSelectAll?.(orders.map((o) => o.id))}
                className="w-4 h-4 rounded accent-indigo-600"
              />
              تحديد الكل ({orders.length})
            </label>
          )}
          <div ref={setListNode}>
            {padTop > 0 && <div aria-hidden style={{ height: padTop }} />}
            {vItems.map((vi) => {
              const order = orders[vi.index];
              return <OrderRow key={order.id} {...rowProps(order, vi.index)} layout="card" />;
            })}
            {padBottom > 0 && <div aria-hidden style={{ height: padBottom }} />}
          </div>
          <div className="rounded-2xl border border-gray-200 dark:border-slate-800 overflow-hidden">
        {/* Row count footer */}
        <div className="px-4 py-3 bg-gray-50 dark:bg-slate-800/50 border-t border-gray-100 dark:border-slate-800 text-xs text-gray-400 dark:text-slate-500">
          الطلبات المحمَّلة: <span className="font-semibold text-gray-600 dark:text-slate-300">{orders.length}</span>
          {loadingMore && (
            <span className="mr-2 inline-flex items-center gap-1.5">
              <span className="inline-block w-3 h-3 border-2 border-indigo-200 border-t-indigo-600 rounded-full animate-spin" />
              جارٍ تحميل المزيد...
            </span>
          )}
          {!hasMore && orders.length > 0 && (
            <span className="mr-2 text-gray-300 dark:text-slate-600">· نهاية القائمة</span>
          )}
        </div>
          </div>
        </div>
      ) : (
      /* ── Desktop: Main Table (virtualized) ──────────────────────────────── */
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-gray-200 dark:border-slate-800 overflow-hidden shadow-sm">
        {/* Scroll container — the virtualizer's viewport (vertical) AND the
           horizontal scroller (overflow-auto covers both axes). Fixed height on
           purpose: the row window is computed against this scrollport. */}
        <div
          ref={scrollRef}
          className="overflow-auto overscroll-x-contain"
          style={{ height: 'calc(100dvh - 270px)', minHeight: '420px' }}
        >
          {/* [&_th]/[&_td] nowrap: cells keep one line each. */}
          <table className="w-full text-sm [&_th]:whitespace-nowrap [&_td]:whitespace-nowrap">
            <thead className="sticky top-0 z-10 bg-gray-50 dark:bg-slate-800 border-b border-gray-200 dark:border-slate-700 text-gray-600 dark:text-slate-400">
              <tr>
                {/* Select-all checkbox — reassign-capable users (admin + team-leaders) */}
                {canReassign && onToggleSelect && (
                  <th className="px-4 py-3 w-10 text-right">
                    <input
                      type="checkbox"
                      aria-label="تحديد الكل"
                      ref={(el) => {
                        if (!el) return;
                        const all  = orders.every((o) => selectedIds.includes(o.id));
                        const some = orders.some((o)  => selectedIds.includes(o.id));
                        el.checked       = orders.length > 0 && all;
                        el.indeterminate = some && !all;
                      }}
                      onChange={() => onSelectAll?.(orders.map((o) => o.id))}
                      className="w-4 h-4 rounded accent-indigo-600 cursor-pointer"
                    />
                  </th>
                )}
                <Th>#</Th>
                {canReassign && <Th>الموظف المسؤول</Th>}
                <Th>الاسم الكامل</Th>
                <Th>الهاتف</Th>
                <Th>حالة الاستلام</Th>
                <Th>المدينة</Th>
                <Th>العنوان</Th>
                <Th>الحالة</Th>
                <Th>الدفع</Th>
                <Th>ملاحظات شركة الشحن</Th>
                <Th>الملاحظة</Th>
                <Th>إجراءات</Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-slate-800">
              {/* Spacer rows stand in for everything scrolled out of the
                 window — native table layout stays intact (no absolute
                 positioning, columns keep aligning with the header). */}
              {padTop > 0 && <tr aria-hidden style={{ height: padTop }} />}
              {vItems.map((vi) => {
                const order = orders[vi.index];
                return <OrderRow key={order.id} {...rowProps(order, vi.index)} />;
              })}
              {padBottom > 0 && <tr aria-hidden style={{ height: padBottom }} />}
            </tbody>
          </table>
        </div>

        {/* Row count footer */}
        <div className="px-4 py-3 bg-gray-50 dark:bg-slate-800/50 border-t border-gray-100 dark:border-slate-800 text-xs text-gray-400 dark:text-slate-500">
          الطلبات المحمَّلة: <span className="font-semibold text-gray-600 dark:text-slate-300">{orders.length}</span>
          {loadingMore && (
            <span className="mr-2 inline-flex items-center gap-1.5">
              <span className="inline-block w-3 h-3 border-2 border-indigo-200 border-t-indigo-600 rounded-full animate-spin" />
              جارٍ تحميل المزيد...
            </span>
          )}
          {!hasMore && orders.length > 0 && (
            <span className="mr-2 text-gray-300 dark:text-slate-600">· نهاية القائمة</span>
          )}
        </div>
      </div>
      )}

      {/* ── Quick-edit customer details modal (all roles) ────────── */}
      {quickEdit && (
        <Modal onClose={() => !quickSaving && setQuickEdit(null)}>
          <h2 className="text-lg font-bold mb-1 text-gray-800 dark:text-slate-100">
            تعديل بيانات العميل
            <span className="text-indigo-500 dark:text-indigo-400 mr-2">#{quickEdit.id}</span>
          </h2>
          <p className="text-xs text-gray-400 dark:text-slate-500 mb-5">
            تصحيح الاسم أو رقم الهاتف أو العنوان قبل الشحن
          </p>

          <div className="space-y-4" dir="rtl">
            <div>
              <label className="text-sm font-medium text-gray-700 dark:text-slate-300 block mb-1">الاسم</label>
              <input
                type="text"
                value={quickForm.FullName}
                onChange={(e) => setQuickForm((p) => ({ ...p, FullName: e.target.value }))}
                className="w-full px-3 py-2 border border-gray-300 dark:border-slate-600 rounded-lg text-sm
                  bg-white dark:bg-slate-800 text-gray-900 dark:text-slate-100 outline-none
                  focus:ring-2 focus:ring-indigo-400 focus:border-transparent transition"
              />
            </div>
            <div>
              <label className="text-sm font-medium text-gray-700 dark:text-slate-300 block mb-1">الهاتف</label>
              <input
                type="text"
                value={quickForm.Phone}
                onChange={(e) => setQuickForm((p) => ({ ...p, Phone: e.target.value }))}
                dir="ltr"
                className="w-full px-3 py-2 border border-gray-300 dark:border-slate-600 rounded-lg text-sm text-left
                  bg-white dark:bg-slate-800 text-gray-900 dark:text-slate-100 outline-none
                  focus:ring-2 focus:ring-indigo-400 focus:border-transparent transition"
              />
            </div>
            <div>
              <label className="text-sm font-medium text-gray-700 dark:text-slate-300 block mb-1">المدينة / المحافظة</label>
              {lostMode ? (
                <select
                  value={resolveGovernorate(quickForm.City) ?? (quickForm.City ? '__raw__' : '')}
                  onChange={(e) => { if (e.target.value !== '__raw__') setQuickForm((p) => ({ ...p, City: e.target.value })); }}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-slate-600 rounded-lg text-sm cursor-pointer
                    bg-white dark:bg-slate-800 text-gray-900 dark:text-slate-100 outline-none
                    focus:ring-2 focus:ring-indigo-400 focus:border-transparent transition"
                >
                  <option value="">— بدون محافظة —</option>
                  {quickForm.City && !resolveGovernorate(quickForm.City) && (
                    <option value="__raw__" disabled>{quickForm.City} (غير معروفة)</option>
                  )}
                  {GOVERNORATES.map((g) => (<option key={g} value={g}>{g}</option>))}
                </select>
              ) : (
                <input
                  type="text"
                  value={quickForm.City}
                  onChange={(e) => setQuickForm((p) => ({ ...p, City: e.target.value }))}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-slate-600 rounded-lg text-sm
                    bg-white dark:bg-slate-800 text-gray-900 dark:text-slate-100 outline-none
                    focus:ring-2 focus:ring-indigo-400 focus:border-transparent transition"
                />
              )}
            </div>
            <div>
              <label className="text-sm font-medium text-gray-700 dark:text-slate-300 block mb-1">العنوان التفصيلي</label>
              <textarea
                value={quickForm.Address}
                onChange={(e) => setQuickForm((p) => ({ ...p, Address: e.target.value }))}
                rows={3}
                className="w-full px-3 py-2 border border-gray-300 dark:border-slate-600 rounded-lg text-sm
                  bg-white dark:bg-slate-800 text-gray-900 dark:text-slate-100 outline-none resize-none
                  focus:ring-2 focus:ring-indigo-400 focus:border-transparent transition"
              />
            </div>
            <div>
              <label className="text-sm font-medium text-gray-700 dark:text-slate-300 block mb-1">الكمية</label>
              <input
                type="number"
                min="1"
                step="1"
                value={quickForm.quantity}
                onChange={(e) => setQuickForm((p) => ({ ...p, quantity: e.target.value }))}
                dir="ltr"
                className="w-full px-3 py-2 border border-gray-300 dark:border-slate-600 rounded-lg text-sm text-left
                  bg-white dark:bg-slate-800 text-gray-900 dark:text-slate-100 outline-none
                  focus:ring-2 focus:ring-indigo-400 focus:border-transparent transition"
              />
            </div>

            {/* Deposit (العربون) — toggle + amount */}
            <div className="pt-1 border-t border-gray-100 dark:border-slate-700/60">
              <div className="flex items-center justify-between mt-3">
                <span className="text-sm font-medium text-gray-700 dark:text-slate-300">تم دفع عربون / ديبوزت</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={quickForm.hasDeposit}
                  onClick={() => setQuickForm((p) => ({
                    ...p,
                    hasDeposit: !p.hasDeposit,
                    depositAmount: !p.hasDeposit ? p.depositAmount : '',  // clear amount when turning off
                  }))}
                  className={`relative w-11 h-6 rounded-full transition-colors duration-150 shrink-0
                    ${quickForm.hasDeposit ? 'bg-emerald-500' : 'bg-gray-300 dark:bg-slate-600'}`}
                >
                  <span className={`absolute top-1 w-4 h-4 bg-white rounded-full shadow transition-all duration-150
                    ${quickForm.hasDeposit ? 'translate-x-6' : 'translate-x-1'}`} />
                </button>
              </div>

              {quickForm.hasDeposit && (
                <div className="mt-3">
                  <label className="text-sm font-medium text-gray-700 dark:text-slate-300 block mb-1">مبلغ العربون (ج.م)</label>
                  <input
                    type="number"
                    min="0"
                    value={quickForm.depositAmount}
                    onChange={(e) => setQuickForm((p) => ({ ...p, depositAmount: e.target.value }))}
                    placeholder="0"
                    dir="ltr"
                    className="w-full px-3 py-2 border border-gray-300 dark:border-slate-600 rounded-lg text-sm text-left
                      bg-white dark:bg-slate-800 text-gray-900 dark:text-slate-100 outline-none
                      focus:ring-2 focus:ring-indigo-400 focus:border-transparent transition"
                  />
                  {asNum(quickEdit?.ProductPrice) > 0 && (
                    <p className="text-xs text-gray-400 dark:text-slate-500 mt-1.5">
                      المتبقي للتحصيل (COD):{' '}
                      <span className="font-semibold text-gray-600 dark:text-slate-300" dir="ltr">
                        {fmtNum(Math.max(0, asNum(quickEdit?.ProductPrice) - (parseFloat(quickForm.depositAmount) || 0)))} ج.م
                      </span>
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* ── No-answer call attempts (only for 'لا يرد') ─────────────── */}
          {quickLiveStatus === 'لا يرد' && (
            <div className="mt-4 pt-4 border-t border-gray-100 dark:border-slate-700/60">
              <div className="flex items-center justify-between mb-2">
                <span className="text-sm font-medium text-gray-700 dark:text-slate-300">محاولات الاتصال</span>
                <span className={`text-xs font-bold px-2.5 py-0.5 rounded-full
                  ${splitAttempts(noAnswerLogs, attemptsSince).own >= NO_ANSWER_REQUIRED
                    ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
                    : 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300'}`}>
                  محاولة {splitAttempts(noAnswerLogs, attemptsSince).own} من {NO_ANSWER_REQUIRED}
                  {splitAttempts(noAnswerLogs, attemptsSince).prior > 0 && (
                    <span className="font-medium opacity-75"> (+{splitAttempts(noAnswerLogs, attemptsSince).prior} لموظف سابق)</span>
                  )}
                </span>
              </div>

              {noAnswerLogs.length > 0 && (
                <ul className="mb-3 max-h-28 overflow-y-auto space-y-1 text-xs text-gray-500 dark:text-slate-400 pr-1">
                  {noAnswerLogs.map((ts, i) => (
                    <li key={i} className="flex items-center gap-2">
                      <span className="w-5 text-gray-400 dark:text-slate-600 shrink-0">{i + 1}.</span>
                      <span dir="ltr">
                        {(() => { const d = new Date(ts); return isNaN(d.getTime()) ? String(ts)
                          : d.toLocaleString('ar-EG', { dateStyle: 'short', timeStyle: 'short' }); })()}
                      </span>
                    </li>
                  ))}
                </ul>
              )}

              <button
                type="button"
                onClick={() => handleLogAttempt(quickEdit.id)}
                disabled={loggingAttempt || (queueLocked && QUEUE_LOCK_STATUSES.has(normStatus(quickEdit.Status)))}
                className="w-full inline-flex items-center justify-center gap-2 py-2 rounded-lg text-sm font-semibold
                  bg-amber-500 hover:bg-amber-600 active:bg-amber-700 text-white
                  disabled:opacity-50 disabled:cursor-not-allowed transition active:scale-[0.98]"
              >
                {loggingAttempt ? (
                  <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
                  </svg>
                ) : (
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                      d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z" />
                  </svg>
                )}
                تسجيل محاولة اتصال
              </button>

              {attemptMsg && (
                <p className="text-xs text-center mt-2 text-gray-600 dark:text-slate-400">{attemptMsg}</p>
              )}
            </div>
          )}

          <div className="flex gap-3 mt-6">
            <button
              onClick={saveQuickEdit}
              disabled={quickSaving || !quickForm.FullName.trim() || !quickForm.Phone.trim()}
              className="flex-1 inline-flex items-center justify-center gap-2 py-2.5 rounded-xl text-sm font-semibold
                bg-indigo-600 hover:bg-indigo-700 active:bg-indigo-800 text-white
                disabled:opacity-50 disabled:cursor-not-allowed transition active:scale-[0.98]"
            >
              {quickSaving ? (
                <>
                  <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
                  </svg>
                  جارٍ الحفظ…
                </>
              ) : 'حفظ'}
            </button>
            <button
              onClick={() => setQuickEdit(null)}
              disabled={quickSaving}
              className="px-5 py-2.5 rounded-xl text-sm font-semibold
                bg-gray-100 hover:bg-gray-200 text-gray-700
                dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-300
                disabled:opacity-50 transition"
            >
              إلغاء
            </button>
          </div>
        </Modal>
      )}

      {/* ── Admin Edit Modal ────────────────────────────────────── */}
      {editModal && (
        <Modal onClose={() => setEditModal(null)}>
          <h2 className="text-lg font-bold mb-5 text-gray-800 dark:text-slate-100">
            تعديل الطلب
            <span className="text-indigo-500 dark:text-indigo-400 mr-2">#{editModal.id}</span>
          </h2>

          <div className="space-y-4 max-h-[60vh] overflow-y-auto pl-1">
            {(
              [
                { key: 'FullName', label: 'الاسم الكامل', dir: 'rtl' },
                { key: 'Phone',    label: 'الهاتف',        dir: 'ltr' },
                { key: 'City',     label: 'المدينة',       dir: 'rtl' },
                { key: 'Address',  label: 'العنوان',       dir: 'rtl' },
              ] as { key: keyof Order; label: string; dir: string }[]
            ).map(({ key, label, dir }) => (
              <div key={key}>
                <label className="text-sm font-medium text-gray-700 dark:text-slate-300 block mb-1">{label}</label>
                {key === 'City' && lostMode ? (
                  /* Strict governorate dropdown. Changing it live-previews the new
                     total (base × qty + shipping) into the price field below; the
                     backend recomputes authoritatively on save. */
                  <select
                    value={resolveGovernorate(String(editForm.City ?? '')) ?? (editForm.City ? '__raw__' : '')}
                    onChange={(e) => {
                      if (e.target.value === '__raw__') return;
                      const City = e.target.value;
                      setEditForm((p) => {
                        const next: Partial<Order> = { ...p, City };
                        const base = editModal ? (resolveBasePrice?.(editModal) ?? null) : null;
                        const qty = Math.max(1, Number(p.quantity ?? editModal?.quantity ?? 1) || 1);
                        const total = computeLostOrderTotal(base, qty, City);
                        if (total != null) next.ProductPrice = String(total);
                        return next;
                      });
                    }}
                    dir={dir}
                    className="w-full px-3 py-2 rounded-xl text-sm outline-none cursor-pointer
                      border border-gray-300 dark:border-slate-700
                      bg-white dark:bg-slate-800 text-gray-900 dark:text-slate-200
                      focus:ring-2 focus:ring-indigo-400"
                  >
                    <option value="">— بدون محافظة —</option>
                    {editForm.City && !resolveGovernorate(String(editForm.City)) && (
                      <option value="__raw__" disabled>{String(editForm.City)} (غير معروفة)</option>
                    )}
                    {GOVERNORATES.map((g) => (<option key={g} value={g}>{g}</option>))}
                  </select>
                ) : (
                  <input
                    type="text"
                    value={String(editForm[key] ?? '')}
                    onChange={(e) => setEditForm((p) => ({ ...p, [key]: e.target.value }))}
                    dir={dir}
                    className="w-full px-3 py-2 rounded-xl text-sm outline-none
                      border border-gray-300 dark:border-slate-700
                      bg-white dark:bg-slate-800
                      text-gray-900 dark:text-slate-200
                      focus:ring-2 focus:ring-indigo-400"
                  />
                )}
              </div>
            ))}

            {/* ── Product ────────────────────────────────────────────────
                Editable by ADMINS (e.g. to fix legacy/mismatched names so they
                merge in the UI); LOCKED read-only for agents. ProductName is in
                the backend PATCH whitelist, and agents are separately restricted
                to Status + Note, so this is safe both ways. */}
            {(editForm.ProductName || canEditFullOrder) && (
              <div>
                <label className="text-sm font-medium text-gray-700 dark:text-slate-300 block mb-1">
                  المنتج
                </label>
                {canEditFullOrder ? (
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      dir="rtl"
                      value={editForm.ProductName ?? ''}
                      onChange={(e) => setEditForm((p) => ({ ...p, ProductName: e.target.value }))}
                      placeholder="اسم المنتج"
                      className="flex-1 px-3 py-2 rounded-xl text-sm outline-none
                        border border-gray-300 dark:border-slate-700
                        bg-white dark:bg-slate-800
                        text-gray-900 dark:text-slate-200
                        focus:ring-2 focus:ring-indigo-400"
                    />
                    {editForm.sku && (
                      <span className="shrink-0 font-mono text-[10px] px-1.5 py-0.5 rounded
                        bg-indigo-50 text-indigo-600 border border-indigo-100
                        dark:bg-indigo-900/30 dark:text-indigo-400 dark:border-indigo-800/50">
                        {editForm.sku}
                      </span>
                    )}
                  </div>
                ) : (
                  <div className="flex items-center gap-2 px-3 py-2 rounded-xl
                    border border-gray-200 dark:border-slate-700
                    bg-gray-50 dark:bg-slate-800/60 select-none">
                    <svg className="w-3.5 h-3.5 shrink-0 text-gray-400 dark:text-slate-500"
                      fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                        d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
                    </svg>
                    <span className="flex-1 text-sm text-gray-700 dark:text-slate-300 truncate">
                      {editForm.ProductName}
                    </span>
                    {editForm.sku && (
                      <span className="shrink-0 font-mono text-[10px] px-1.5 py-0.5 rounded
                        bg-indigo-50 text-indigo-600 border border-indigo-100
                        dark:bg-indigo-900/30 dark:text-indigo-400 dark:border-indigo-800/50">
                        {editForm.sku}
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}

            <div>
              <label className="text-sm font-medium text-gray-700 dark:text-slate-300 block mb-1">الكمية</label>
              <input
                type="number"
                min="1"
                step="1"
                value={editForm.quantity ?? 1}
                onChange={(e) => setEditForm((p) => ({ ...p, quantity: Math.max(1, parseInt(e.target.value, 10) || 1) }))}
                dir="ltr"
                className="w-full px-3 py-2 rounded-xl text-sm outline-none
                  border border-gray-300 dark:border-slate-700
                  bg-white dark:bg-slate-800
                  text-gray-900 dark:text-slate-200
                  focus:ring-2 focus:ring-indigo-400"
              />
            </div>

            <div>
              <label className="text-sm font-medium text-gray-700 dark:text-slate-300 block mb-1">حالة الاستلام</label>
              {role === 'admin' ? (
                <select
                  value={editForm.DeliveryRate ?? 'بدون'}
                  onChange={(e) => setEditForm((p) => ({ ...p, DeliveryRate: e.target.value }))}
                  className="w-full px-3 py-2 rounded-xl text-sm outline-none
                    border border-gray-300 dark:border-slate-700
                    bg-white dark:bg-slate-800
                    text-gray-900 dark:text-slate-200
                    focus:ring-2 focus:ring-indigo-400"
                >
                  {DELIVERY_RATE_OPTIONS.map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
              ) : (
                <p className="px-3 py-2 rounded-xl text-sm border border-gray-200 dark:border-slate-700 bg-gray-50 dark:bg-slate-800/60 text-gray-700 dark:text-slate-300">
                  <span className={`inline-block px-2.5 py-0.5 rounded-full text-xs font-semibold ${DELIVERY_RATE_STYLES[editForm.DeliveryRate ?? 'بدون'] ?? 'bg-gray-100 text-gray-500 dark:bg-slate-800 dark:text-slate-400'}`}>
                    {editForm.DeliveryRate ?? 'بدون'}
                  </span>
                  <span className="text-xs text-gray-400 dark:text-slate-500 mr-2">من بوسطة — للعرض بس</span>
                </p>
              )}
            </div>

            <div>
              <label className="text-sm font-medium text-gray-700 dark:text-slate-300 block mb-1">الحالة</label>
              <select
                value={editForm.Status ?? ''}
                onChange={(e) => setEditForm((p) => ({ ...p, Status: e.target.value }))}
                className="w-full px-3 py-2 rounded-xl text-sm outline-none
                  border border-gray-300 dark:border-slate-700
                  bg-white dark:bg-slate-800
                  text-gray-900 dark:text-slate-200
                  focus:ring-2 focus:ring-indigo-400"
              >
                {/* Belt-and-braces: if the order somehow carries a status outside
                    the list, render it as a real option instead of letting the
                    <select> silently display 'جديد'. */}
                {(STATUS_OPTIONS.includes(normStatus(editForm.Status ?? ''))
                  ? STATUS_OPTIONS
                  : [normStatus(editForm.Status ?? ''), ...STATUS_OPTIONS].filter(Boolean)
                ).map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>

            {/* No-answer call attempts — shown only when status is لا يرد.
                NOTE: works on the SAVED status (editModal.Status). Change the
                status to لا يرد and save first, then reopen to log attempts. */}
            {editLiveStatus === 'لا يرد' && (
              <div className="rounded-xl border border-amber-200 dark:border-amber-700/50 p-4 bg-amber-50/50 dark:bg-amber-900/10">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-sm font-semibold text-gray-700 dark:text-slate-300">محاولات الاتصال (لا يرد)</span>
                  <span className={`text-xs font-bold px-2.5 py-0.5 rounded-full
                    ${splitAttempts(noAnswerLogs, attemptsSince).own >= NO_ANSWER_REQUIRED
                      ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
                      : 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300'}`}>
                    محاولة {splitAttempts(noAnswerLogs, attemptsSince).own} من {NO_ANSWER_REQUIRED}
                  {splitAttempts(noAnswerLogs, attemptsSince).prior > 0 && (
                    <span className="font-medium opacity-75"> (+{splitAttempts(noAnswerLogs, attemptsSince).prior} لموظف سابق)</span>
                  )}
                  </span>
                </div>

                {noAnswerLogs.length > 0 && (
                  <ul className="mb-3 max-h-28 overflow-y-auto space-y-1 text-xs text-gray-500 dark:text-slate-400 pr-1">
                    {noAnswerLogs.map((ts, i) => (
                      <li key={i} className="flex items-center gap-2">
                        <span className="w-5 text-gray-400 dark:text-slate-600 shrink-0">{i + 1}.</span>
                        <span dir="ltr">
                          {(() => { const d = new Date(ts); return isNaN(d.getTime()) ? String(ts)
                            : d.toLocaleString('ar-EG', { dateStyle: 'short', timeStyle: 'short' }); })()}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}

                <button
                  type="button"
                  onClick={() => handleLogAttempt(editModal.id)}
                  disabled={loggingAttempt}
                  className="w-full inline-flex items-center justify-center gap-2 py-2 rounded-lg text-sm font-semibold
                    bg-amber-500 hover:bg-amber-600 active:bg-amber-700 text-white
                    disabled:opacity-50 disabled:cursor-not-allowed transition active:scale-[0.98]"
                >
                  {loggingAttempt ? (
                    <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
                    </svg>
                  ) : (
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                        d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z" />
                    </svg>
                  )}
                  تسجيل محاولة اتصال
                </button>

                {attemptMsg && (
                  <p className="text-xs text-center mt-2 text-gray-600 dark:text-slate-400">{attemptMsg}</p>
                )}
              </div>
            )}

            {/* Rejection reason — shown only when status is تم الرفض */}
            {editForm.Status === 'تم الرفض' && (
              <div>
                <label className="text-sm font-medium text-gray-700 dark:text-slate-300 block mb-1">
                  سبب الرفض
                </label>
                <select
                  value={editForm.rejectionReason ?? ''}
                  onChange={(e) => setEditForm((p) => ({ ...p, rejectionReason: e.target.value || undefined }))}
                  className="w-full px-3 py-2 rounded-xl text-sm outline-none
                    border border-red-300 dark:border-red-700/50
                    bg-red-50 dark:bg-red-900/20
                    text-red-800 dark:text-red-300
                    focus:ring-2 focus:ring-red-400"
                >
                  <option value="">— اختاري سبب الرفض —</option>
                  {/* an order's saved reason stays visible even if the
                      list no longer carries it (old wording) */}
                  {[...new Set([
                    ...REJECTION_REASONS,
                    ...(editForm.rejectionReason && editForm.rejectionReason !== OTHER_REASON ? [editForm.rejectionReason] : []),
                  ])].map((r) => <option key={r} value={r}>{r}</option>)}
                  <option value={OTHER_REASON}>سبب آخر (اكتب السبب بنفسك)</option>
                </select>
                {editForm.rejectionReason === OTHER_REASON && (
                  <div className="mt-2">
                    <input
                      type="text"
                      maxLength={300}
                      value={editOtherText}
                      onChange={(e) => setEditOtherText(e.target.value)}
                      placeholder="اكتب سبب الرفض بنفسك…"
                      className="w-full px-3 py-2 rounded-xl text-sm outline-none
                        border border-gray-300 dark:border-slate-700
                        bg-white dark:bg-slate-800
                        text-gray-900 dark:text-slate-200
                        focus:ring-2 focus:ring-red-400"
                    />
                    <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
                      هيتضاف لخانة «الملاحظة» — مش لـ«ملاحظات شركة الشحن».
                    </p>
                  </div>
                )}
              </div>
            )}

            {/* Postponed date — shown only when status is مؤجل */}
            {editForm.Status === 'مؤجل' && (
              <div>
                <label className="text-sm font-medium text-gray-700 dark:text-slate-300 block mb-1">تاريخ التأجيل</label>
                <input
                  type="date"
                  dir="ltr"
                  value={toDateInput(editForm.PostponedDate)}
                  max={canReassign ? undefined : addDaysYmd(cairoYmd(), POSTPONE_MAX_DAYS)}
                  onChange={(e) => setEditForm((p) => ({ ...p, PostponedDate: e.target.value }))}
                  className="w-full px-3 py-2 rounded-xl text-sm outline-none
                    border border-amber-300 dark:border-amber-700/50
                    bg-amber-50 dark:bg-amber-900/20
                    text-amber-800 dark:text-amber-300
                    focus:ring-2 focus:ring-amber-400"
                />
              </div>
            )}

            <div>
              <label className="text-sm font-medium text-gray-700 dark:text-slate-300 block mb-1">الملاحظة</label>
              <textarea
                value={editForm.Note ?? ''}
                onChange={(e) => setEditForm((p) => ({ ...p, Note: e.target.value }))}
                rows={3}
                className="w-full px-3 py-2 rounded-xl text-sm outline-none resize-none
                  border border-gray-300 dark:border-slate-700
                  bg-white dark:bg-slate-800
                  text-gray-900 dark:text-slate-200
                  focus:ring-2 focus:ring-indigo-400"
              />
            </div>

            {/* ── Deposit / Down-payment ─────────────────────────────── */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">

              {/* Toggle row */}
              <div className="flex items-center justify-between px-4 py-3
                bg-slate-50 dark:bg-slate-800/60">
                <span className="text-sm font-semibold text-gray-700 dark:text-slate-300 flex items-center gap-2">
                  <span>💰</span>
                  تم دفع عربون / ديبوزت
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setEditForm((p) => ({
                      ...p,
                      hasDeposit: !p.hasDeposit,
                      ...(!p.hasDeposit ? {} : { depositAmount: 0 }),
                    }))
                  }
                  className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer
                    items-center rounded-full transition-colors duration-200
                    focus:outline-none focus:ring-2 focus:ring-emerald-400 focus:ring-offset-1
                    dark:focus:ring-offset-slate-800
                    ${editForm.hasDeposit ? 'bg-emerald-500' : 'bg-gray-300 dark:bg-slate-600'}`}
                  role="switch"
                  aria-checked={editForm.hasDeposit ?? false}
                >
                  <span
                    className={`inline-block h-4 w-4 rounded-full bg-white shadow-sm
                      transition-transform duration-200
                      ${editForm.hasDeposit ? 'translate-x-6' : 'translate-x-1'}`}
                  />
                </button>
              </div>

              {/* Amount input + live COD breakdown — visible only when deposit is ON */}
              {editForm.hasDeposit && (
                <div className="px-4 py-3 space-y-3 border-t border-slate-200 dark:border-slate-700
                  bg-white dark:bg-slate-900">

                  {/* Amount input */}
                  <div>
                    <label className="text-xs font-medium text-gray-500 dark:text-slate-400 block mb-1.5">
                      مبلغ العربون المدفوع (ج.م)
                    </label>
                    <input
                      type="number"
                      min="0"
                      value={editForm.depositAmount ?? ''}
                      onChange={(e) =>
                        setEditForm((p) => ({ ...p, depositAmount: parseFloat(e.target.value) || 0 }))
                      }
                      placeholder="0"
                      className="w-full px-3 py-2 rounded-xl text-sm outline-none
                        border border-emerald-300 dark:border-emerald-700/50
                        bg-emerald-50 dark:bg-emerald-900/20
                        text-emerald-900 dark:text-emerald-300
                        focus:ring-2 focus:ring-emerald-400"
                    />
                  </div>

                  {/* Live COD breakdown */}
                  {(() => {
                    const productPrice = (parseFloat(editForm.ProductPrice ?? '0') || 0);
                    const deposit      = editForm.depositAmount ?? 0;
                    const remaining    = Math.max(0, productPrice - deposit);
                    return (
                      <div className="rounded-lg border border-slate-200 dark:border-slate-700
                        bg-slate-50 dark:bg-slate-800/60 p-3 space-y-2 text-xs">
                        <div className="flex items-center justify-between text-gray-500 dark:text-slate-400">
                          <span>سعر المنتج</span>
                          <span dir="ltr" className="font-medium text-gray-700 dark:text-slate-300">
                            {productPrice > 0 ? `${productPrice.toLocaleString()} ج.م` : 'غير محدد'}
                          </span>
                        </div>
                        <div className="flex items-center justify-between text-emerald-600 dark:text-emerald-400">
                          <span>المدفوع (عربون)</span>
                          <span dir="ltr" className="font-semibold">
                            − {deposit.toLocaleString()} ج.م
                          </span>
                        </div>
                        <div className="flex items-center justify-between pt-2
                          border-t border-slate-200 dark:border-slate-700">
                          <span className="font-bold text-gray-700 dark:text-slate-300">
                            المتبقي للبوليصة (COD)
                          </span>
                          <span dir="ltr"
                            className="text-base font-extrabold text-rose-600 dark:text-rose-400 tracking-tight">
                            {remaining.toLocaleString()} ج.م
                          </span>
                        </div>
                      </div>
                    );
                  })()}
                </div>
              )}
            </div>
          </div>

          <div className="flex gap-3 mt-6">
            <button
              onClick={saveEditModal}
              disabled={savingId !== null
                /* rejecting here needs a reason (an order already rejected
                   without one can still be edited for other fields) */
                || (editForm.Status === 'تم الرفض' && !editForm.rejectionReason
                    && normStatus(editModal.Status) !== 'تم الرفض')
                /* switching to «سبب آخر» needs the reason typed */
                || (editForm.Status === 'تم الرفض' && editForm.rejectionReason === OTHER_REASON
                    && editModal.rejectionReason !== OTHER_REASON && !editOtherText.trim())}
              className="flex-1 bg-indigo-600 hover:bg-indigo-700 text-white py-2.5 rounded-xl
                text-sm font-semibold transition disabled:opacity-50"
            >
              حفظ التغييرات
            </button>
            <button
              onClick={() => setEditModal(null)}
              className="flex-1 py-2.5 rounded-xl text-sm font-semibold transition
                bg-gray-100 hover:bg-gray-200 text-gray-700
                dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-300"
            >
              إلغاء
            </button>
          </div>
        </Modal>
      )}

      {/* ── Rejection Reason Picker ─────────────────────────────── */}
      {pendingRejection !== null && (
        <Modal onClose={() => setPendingRejection(null)}>
          <div className="flex items-center gap-3 mb-5">
            <div className="w-10 h-10 rounded-xl shrink-0 flex items-center justify-center
              bg-red-100 dark:bg-red-900/30">
              <svg className="w-5 h-5 text-red-600 dark:text-red-400"
                fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            </div>
            <div>
              <h2 className="font-bold text-gray-800 dark:text-slate-100 leading-tight">
                سبب رفض الطلب
              </h2>
              <p className="text-xs text-gray-500 dark:text-slate-400 mt-0.5">
                اختر سبب الرفض لتسجيله في تقارير الإحصاءات
              </p>
            </div>
          </div>

          <select
            value={pendingRejection.reason}
            onChange={(e) => setPendingRejection((p) => p ? { ...p, reason: e.target.value } : null)}
            className="w-full px-3 py-2.5 rounded-xl text-sm outline-none mb-5
              border border-red-300 dark:border-red-700/50
              bg-red-50 dark:bg-red-900/20
              text-red-800 dark:text-red-300
              focus:ring-2 focus:ring-red-400"
          >
            <option value="">— اختر سبب الرفض —</option>
            {REJECTION_REASONS.map((r) => (
              <option key={r} value={r}>{r}</option>
            ))}
            <option value={OTHER_REASON}>سبب آخر (اكتب السبب بنفسك)</option>
          </select>

          {/* «سبب آخر» — the agent writes the reason; it is saved to «الملاحظة» */}
          {pendingRejection.reason === OTHER_REASON && (
            <div className="-mt-2 mb-5">
              <label className="block text-sm font-semibold text-gray-700 dark:text-slate-200 mb-1">
                اكتب سبب الرفض بنفسك
              </label>
              <textarea
                autoFocus
                rows={2}
                maxLength={300}
                value={pendingRejection.otherText}
                onChange={(e) => setPendingRejection((p) => p ? { ...p, otherText: e.target.value } : null)}
                placeholder="مثال: العميل مسافر ومش هيقدر يستلم الشهر ده"
                className="w-full px-3 py-2.5 rounded-xl text-sm outline-none resize-none
                  border border-gray-300 dark:border-slate-600
                  bg-white dark:bg-slate-800
                  text-gray-900 dark:text-slate-100
                  focus:ring-2 focus:ring-red-400"
              />
              <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
                هيتسجّل في خانة «الملاحظة» — مش في «ملاحظات شركة الشحن».
              </p>
            </div>
          )}

          <div className="flex gap-3">
            <button
              onClick={async () => {
                if (!pendingRejection || !pendingRejection.reason) return;
                const isOther = pendingRejection.reason === OTHER_REASON;
                if (isOther && !pendingRejection.otherText.trim()) return;
                const current = orders.find((o) => o.id === pendingRejection.id);
                setSavingId(pendingRejection.id);
                await onUpdate(pendingRejection.id, {
                  Status: 'تم الرفض',
                  ...(pendingRejection.reason ? { rejectionReason: pendingRejection.reason } : {}),
                  ...(isOther ? { Note: appendRejectionNote(current?.Note, pendingRejection.otherText) } : {}),
                });
                setSavingId(null);
                setPendingRejection(null);
              }}
              disabled={savingId !== null || !pendingRejection.reason
                || (pendingRejection.reason === OTHER_REASON && !pendingRejection.otherText.trim())}
              className="flex-1 bg-red-600 hover:bg-red-700 text-white py-2.5 rounded-xl
                text-sm font-semibold transition disabled:opacity-50"
            >
              {!pendingRejection.reason
                ? 'اختاري السبب الأول'
                : pendingRejection.reason === OTHER_REASON && !pendingRejection.otherText.trim()
                  ? 'اكتب السبب الأول'
                  : 'تأكيد الرفض'}
            </button>
            <button
              onClick={() => setPendingRejection(null)}
              className="flex-1 py-2.5 rounded-xl text-sm font-semibold transition
                bg-gray-100 hover:bg-gray-200 text-gray-700
                dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-300"
            >
              إلغاء
            </button>
          </div>
        </Modal>
      )}

      {/* ── «قفل» — confirmed order that won't ship (admin) ───────── */}
      {pendingClose !== null && (
        <Modal onClose={() => setPendingClose(null)}>
          <div className="flex items-center gap-3 mb-4">
            <div className="w-10 h-10 rounded-xl shrink-0 flex items-center justify-center bg-stone-100 dark:bg-stone-800">
              <svg className="w-5 h-5 text-stone-600 dark:text-stone-300" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
              </svg>
            </div>
            <div>
              <h2 className="font-bold text-gray-800 dark:text-slate-100 leading-tight">قفل الأوردر #{pendingClose.id}</h2>
              <p className="text-xs text-gray-500 dark:text-slate-400 mt-0.5">هيبقى «{CLOSED_CONFIRMED}»</p>
            </div>
          </div>
          <ul className="space-y-1.5 text-sm text-gray-700 dark:text-slate-300 mb-4 list-disc pr-5">
            <li>عمولة الموظفة ونسبة التأكيد بتاعتها فاضلين زي ما هما.</li>
            <li>هيختفي من «تم التأكيد» و«بانتظار الشحن» ومن زرار الشحن لبوسطة.</li>
            <li>لو المنتج في المخزن، القطعة اللي كانت محجوزة له بترجع للمخزون.</li>
            <li>تلاقيه في تاب «مغلق» وتقدر تفتحه تاني في أي وقت.</li>
          </ul>
          {/* The whole product — a test product the owner won't stock */}
          <button
            type="button"
            onClick={() => { const id = pendingClose.id; setPendingClose(null); setProductStopFor(id); }}
            className="w-full mb-4 px-3 py-2.5 rounded-xl text-sm font-semibold text-right transition
              border border-dashed border-stone-300 text-stone-700 hover:bg-stone-50
              dark:border-stone-600 dark:text-stone-300 dark:hover:bg-stone-800/60"
          >
            مش الأوردر ده بس؟ <span className="underline">إيقاف المنتج كله</span>
            <span className="block text-xs font-normal text-stone-500 dark:text-stone-400 mt-0.5">
              {pendingClose.ProductName ? `«${pendingClose.ProductName}» — ` : ''}كل أوردراته تتقفل، والجديد يتقفل لوحده
            </span>
          </button>
          {(Number(pendingClose.depositAmount) || 0) > 0 && (
            <p className="mb-4 px-3 py-2 rounded-xl text-sm font-semibold bg-amber-50 text-amber-800 border border-amber-200
              dark:bg-amber-900/20 dark:text-amber-300 dark:border-amber-700/50">
              الأوردر ده عليه عربون {Number(pendingClose.depositAmount).toLocaleString('en-US')} ج.م — افتكر ترجّعه للعميل.
            </p>
          )}
          <div className="flex gap-3">
            <button
              onClick={async () => {
                const o = pendingClose;
                if (!o) return;
                setSavingId(o.id);
                await onUpdate(o.id, { Status: CLOSED_CONFIRMED });
                setSavingId(null);
                setPendingClose(null);
              }}
              disabled={savingId !== null}
              className="flex-1 bg-stone-700 hover:bg-stone-800 text-white py-2.5 rounded-xl text-sm font-semibold transition disabled:opacity-50"
            >
              قفل الأوردر
            </button>
            <button
              onClick={() => setPendingClose(null)}
              className="flex-1 py-2.5 rounded-xl text-sm font-semibold transition
                bg-gray-100 hover:bg-gray-200 text-gray-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-300"
            >
              إلغاء
            </button>
          </div>
        </Modal>
      )}

      {/* ── «إيقاف المنتج كله» — the order's product (components/ProductStopDialog) ── */}
      {productStopFor !== null && (
        <ProductStopDialog
          spec={{ orderId: productStopFor }}
          onClose={() => setProductStopFor(null)}
          onDone={(msg) => { setProductStopFor(null); onToast?.(msg, 'success'); onBulkChanged?.(); }}
        />
      )}

      {/* ── «فتح» — reopen a closed order (admin) ───────────────────── */}
      {pendingReopen !== null && (() => {
        const back = (pendingReopen.closed_from_status ?? '').trim()
          || (normStatus(pendingReopen.Status) === CLOSED_CONFIRMED ? 'تم التأكيد' : 'جديد');
        return (
          <Modal onClose={() => setPendingReopen(null)}>
            <h2 className="font-bold text-gray-800 dark:text-slate-100 leading-tight mb-2">فتح الأوردر #{pendingReopen.id}</h2>
            <p className="text-sm text-gray-600 dark:text-slate-300 mb-5">
              هيرجع «{back}» زي ما كان قبل القفل
              {back === 'تم التأكيد' ? ' — ويرجع في «بانتظار الشحن».' : '.'}
            </p>
            <div className="flex gap-3">
              <button
                onClick={async () => {
                  const o = pendingReopen;
                  if (!o) return;
                  setSavingId(o.id);
                  await onUpdate(o.id, { Status: back });
                  setSavingId(null);
                  setPendingReopen(null);
                }}
                disabled={savingId !== null}
                className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white py-2.5 rounded-xl text-sm font-semibold transition disabled:opacity-50"
              >
                فتح الأوردر
              </button>
              <button
                onClick={() => setPendingReopen(null)}
                className="flex-1 py-2.5 rounded-xl text-sm font-semibold transition
                  bg-gray-100 hover:bg-gray-200 text-gray-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-300"
              >
                إلغاء
              </button>
            </div>
          </Modal>
        );
      })()}

      {/* ── Postpone Date Picker ────────────────────────────────── */}
      {pendingPostpone !== null && (
        <Modal onClose={() => setPendingPostpone(null)}>
          <div className="flex items-center gap-3 mb-5">
            <div className="w-10 h-10 rounded-xl shrink-0 flex items-center justify-center
              bg-amber-100 dark:bg-amber-900/30">
              <svg className="w-5 h-5 text-amber-600 dark:text-amber-400"
                fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
              </svg>
            </div>
            <div>
              <h2 className="font-bold text-gray-800 dark:text-slate-100 leading-tight">
                تأجيل الطلب
              </h2>
              <p className="text-xs text-gray-500 dark:text-slate-400 mt-0.5">
                اختر التاريخ الذي طلب العميل التواصل فيه
                {!canReassign && <> — حتى {POSTPONE_MAX_DAYS} أيام، ومرتين بحد أقصى للأوردر</>}
              </p>
            </div>
          </div>

          <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1.5">
            تاريخ المتابعة
          </label>
          <input
            type="date"
            dir="ltr"
            value={pendingPostpone.date}
            min={cairoYmd()}
            max={canReassign ? undefined : addDaysYmd(cairoYmd(), POSTPONE_MAX_DAYS)}
            onChange={(e) => setPendingPostpone((p) => p ? { ...p, date: e.target.value } : null)}
            className="w-full px-3 py-2.5 rounded-xl text-sm outline-none mb-5
              border border-amber-300 dark:border-amber-700/50
              bg-amber-50 dark:bg-amber-900/20
              text-amber-800 dark:text-amber-300
              focus:ring-2 focus:ring-amber-400"
          />

          <div className="flex gap-3">
            <button
              onClick={async () => {
                if (!pendingPostpone || !pendingPostpone.date) return;
                setSavingId(pendingPostpone.id);
                await onUpdate(pendingPostpone.id, {
                  Status: 'مؤجل',
                  PostponedDate: pendingPostpone.date,
                });
                setSavingId(null);
                setPendingPostpone(null);
              }}
              disabled={savingId !== null || !pendingPostpone.date}
              className="flex-1 bg-amber-600 hover:bg-amber-700 text-white py-2.5 rounded-xl
                text-sm font-semibold transition disabled:opacity-50 disabled:cursor-not-allowed"
            >
              تأكيد التأجيل
            </button>
            <button
              onClick={() => setPendingPostpone(null)}
              className="flex-1 py-2.5 rounded-xl text-sm font-semibold transition
                bg-gray-100 hover:bg-gray-200 text-gray-700
                dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-300"
            >
              إلغاء
            </button>
          </div>
        </Modal>
      )}

      {/* ── Delete Confirmation ─────────────────────────────────── */}
      {deleteConfirm !== null && (
        <Modal onClose={() => setDeleteConfirm(null)}>
          <div className="text-center">
            <div className="inline-flex items-center justify-center w-14 h-14 rounded-full mb-4
              bg-red-100 dark:bg-red-900/30">
              <svg className="w-7 h-7 text-red-600 dark:text-red-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
              </svg>
            </div>
            <h2 className="text-lg font-bold mb-2 text-gray-800 dark:text-slate-100">تأكيد الحذف</h2>
            <p className="text-gray-500 dark:text-slate-400 text-sm mb-6">
              هل أنت متأكد من حذف هذا الطلب؟<br />لا يمكن التراجع عن هذا الإجراء.
            </p>
            <div className="flex gap-3">
              <button
                onClick={confirmDelete}
                className="flex-1 bg-red-600 hover:bg-red-700 text-white py-2.5 rounded-xl
                  text-sm font-semibold transition"
              >
                نعم، احذف
              </button>
              <button
                onClick={() => setDeleteConfirm(null)}
                className="flex-1 py-2.5 rounded-xl text-sm font-semibold transition
                  bg-gray-100 hover:bg-gray-200 text-gray-700
                  dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-300"
              >
                إلغاء
              </button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

/* ═══════════════════════════════════════════════════════════════════════════
   CustomerFrequencyBadge — local-DB customer history under the customer name.
   ═══════════════════════════════════════════════════════════════════════════
   Counts come pre-aggregated from GET /api/orders (per-phone, tenant-scoped,
   zero Bosta calls). First order → subtle "عميل جديد"; returning customer →
   prominent 3-way breakdown. Cancellations (تم الرفض, free — caught on the
   confirmation call) are shown separately from shipping returns
   (تم الإرجاع / جاري الإعادة — parcel shipped & bounced, real fees lost),
   because the latter is the critical red flag. Zero counters are hidden to
   keep the name column tight. Numbers pass through Number() because node-pg
   can return bigint aggregates as strings.                                   */
function CustomerFrequencyBadge({ order }: { order: Order }) {
  const total     = Number(order.total_orders_count ?? 1);
  const delivered = Number(order.delivered_orders_count ?? 0);
  const canceled  = Number(order.canceled_orders_count ?? 0);
  const returned  = Number(order.returned_orders_count ?? 0);

  if (total <= 1) {
    return (
      <span className="mt-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-md
        text-xs font-medium bg-emerald-50 border border-emerald-100 text-emerald-600
        dark:bg-emerald-900/20 dark:border-emerald-800/40 dark:text-emerald-400">
        🆕 عميل جديد
      </span>
    );
  }

  return (
    <span
      dir="rtl"
      className="mt-1 inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 max-w-[220px]
        px-2 py-0.5 rounded-md text-xs font-semibold
        bg-violet-50 border border-violet-200 text-violet-700
        dark:bg-violet-900/30 dark:border-violet-700/50 dark:text-violet-300"
    >
      <span className="whitespace-nowrap">🔁 عميل متكرر ({total} طلبات)</span>
      {delivered > 0 && (
        <span className="whitespace-nowrap text-emerald-600 dark:text-emerald-400">✅ مستلم: {delivered}</span>
      )}
      {canceled > 0 && (
        <span className="whitespace-nowrap text-amber-600 dark:text-amber-400">⚠️ إلغاء: {canceled}</span>
      )}
      {returned > 0 && (
        <span className="whitespace-nowrap text-red-600 dark:text-red-400">❌ مرتجع: {returned}</span>
      )}
    </span>
  );
}

/* ═══════════════════════════════════════════════════════════════════════════
   OpenSiblingOrdersBadge — the SAME customer has another order that is on the
   way (تم الشحن) or confirmed and about to ship (تم التأكيد).
   ═══════════════════════════════════════════════════════════════════════════
   Owner, 2026-12-16: an agent confirmed a second dash cam because the row only
   said «عميل متكرر (2 طلبات)» — nothing said the first one was already out for
   delivery. Solid red, with the other order's number, so it can't be missed
   before calling. The ids come with the row (GET /api/orders, per phone);
   this row's own id is dropped. Hidden on rows that are already closed.    */
const SIBLING_QUIET = ['تم التوصيل', 'تم الإرجاع', 'جاري الإعادة', 'تم الرفض', 'ملغي - عدم رد نهائي', 'مغلق - لن يشحن', 'مغلق - منتج متوقف'];
/* owner, 2026-12-16: the warning must say WHICH product the other order is —
   the same product = probably a duplicate, a different one = maybe a second buy */
const sameProduct = (a?: string | null, b?: string | null) =>
  !!a && !!b && a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();
function OpenSiblingOrdersBadge({ order }: { order: Order }) {
  if (SIBLING_QUIET.includes(String(order.Status ?? '').trim())) return null;
  const others = (list?: SiblingOrder[] | null) => (list ?? []).filter((s) => Number(s.id) !== Number(order.id));
  const rows = [
    ...others(order.shipping_orders).map((s) => ({ ...s, way: 'ship' as const })),
    ...others(order.confirmed_orders).map((s) => ({ ...s, way: 'confirmed' as const })),
  ];
  if (!rows.length) return null;
  return (
    <div className="mt-1 max-w-[260px] space-y-1">
      {rows.map((s) => {
        const same = sameProduct(s.product, order.ProductName);
        return (
          <div key={s.id}
            title={s.way === 'ship'
              ? 'العميل ده عنده أوردر تاني خرج مع بوسطة ولسه في الطريق — اتأكدي إنه مش نفس الطلب قبل ما تأكدي'
              : 'العميل ده عنده أوردر تاني متأكد ولسه ماتشحنش — اتأكدي إنه مش نفس الطلب قبل ما تأكدي'}
            className={`px-2 py-1 rounded-md text-xs leading-snug text-white shadow-sm ${s.way === 'ship' ? 'bg-red-600 dark:bg-red-500' : 'bg-orange-500'}`}>
            <div className="font-bold">
              {s.way === 'ship' ? '🚚 عنده أوردر في الطريق' : '📦 عنده أوردر متأكد لسه ماتشحنش'} #{s.id}
            </div>
            <div className="break-words">
              {s.product || 'منتج غير معروف'}{Number(s.qty) > 1 ? ` × ${s.qty}` : ''}
              <span className="mr-1 inline-block px-1.5 rounded bg-white/25 font-bold whitespace-nowrap">
                {same ? 'نفس المنتج' : 'منتج تاني'}
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/* ═══════════════════════════════════════════════════════════════════════════
   ResendBadge — the returns team sent this returned order back (إعادة إرسال).
   ═══════════════════════════════════════════════════════════════════════════
   Solid orange so the agent can't miss it before calling, plus the returns
   feedback in FULL: the same text is appended to the Note cell, but that cell
   is a one-line input that would clip it. Permanent — stays after the order
   is re-confirmed, shipped or delivered.                                     */
function ResendBadge({ order }: { order: Order }) {
  if (!order.is_resend) return null;
  return (
    <div className="mt-1 max-w-[240px]">
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-bold
        bg-orange-600 text-white shadow-sm dark:bg-orange-500">
        🔁 إعادة إرسال
      </span>
      {order.resend_note && (
        <p className="mt-1 px-2 py-1 rounded-md text-xs leading-relaxed whitespace-pre-wrap break-words
          bg-orange-50 border border-orange-200 text-orange-900
          dark:bg-orange-900/20 dark:border-orange-800/50 dark:text-orange-200">
          <span className="font-bold">ملاحظة المرتجعات: </span>{order.resend_note}
        </p>
      )}
    </div>
  );
}

/* What the customer did on WhatsApp, for whoever handles the order now. The tag
   shows only while it still matters: «عايز يلغي» disappears once the order is
   confirmed or rejected; «داس إلغاء بعد التأكيد» shows only until it ships. */
const WA_OPEN = ['جديد', 'لا يرد', 'مراجعة جديدة', 'مؤجل', WA_HOLD_STATUS];
const WA_MEDIA_MARK = /\[(audio|image|video|document|sticker)\]/;
/* statuses in which «واتساب» stands in for the holder (the confirmation still stands) */
const WA_CONFIRMED_HOLDS = ['تم التأكيد', 'تم الشحن', 'تم التوصيل', 'جاري الإعادة', 'تم الإرجاع', 'مغلق - لن يشحن'];
const WA_TAGS: Record<string, { label: string; hint: string; tone: string; when: (st: string) => boolean }> = {
  deposit: {
    label: 'أكد على واتساب، محتاج عربون',
    hint: 'العميل داس «تأكيد الطلب» على واتساب، بس تقييمه ضعيف — كلميه وخدي العربون',
    tone: 'bg-amber-500 text-white',
    when: (st) => WA_OPEN.includes(st),
  },
  cancel: {
    label: 'عايز يلغي',
    hint: 'العميل داس «إلغاء الطلب» على واتساب — كلميه وحاولي تعرفي السبب',
    tone: 'bg-red-600 text-white',
    when: (st) => WA_OPEN.includes(st),
  },
  support: {
    label: 'طلب الدعم',
    hint: 'العميل طلب حد يكلمه على واتساب',
    tone: 'bg-sky-600 text-white',
    when: (st) => WA_OPEN.includes(st) || st === 'تم التأكيد' || st === 'تم الرفض',
  },
  voice: {
    label: 'بعت رسالة صوتية',
    hint: 'العميل بعت رسالة صوتية على واتساب — اسمعيها قبل ما تتصلي',
    tone: 'bg-violet-600 text-white',
    when: (st) => WA_OPEN.includes(st) || st === 'تم التأكيد',
  },
  reconfirm: {
    label: 'أكد بعد ما طلب دعم أو إلغاء',
    hint: 'العميل طلب حد يكلمه (أو داس إلغاء) وبعدها داس «تأكيد» — كلميه الأول وبعدين أكدي',
    tone: 'bg-amber-500 text-white',
    when: (st) => WA_OPEN.includes(st),
  },
  dup: {
    label: 'أكد، وعنده أوردر تاني',
    hint: 'العميل داس «تأكيد» وعنده أوردر تاني شغال — اتأكدي إنه مش مكرر قبل ما تأكدي',
    tone: 'bg-amber-500 text-white',
    when: (st) => WA_OPEN.includes(st),
  },
  address: {
    label: 'أكد، والعنوان ناقص',
    hint: 'العميل داس «تأكيد» بس المحافظة أو العنوان ناقص — كمّلي العنوان معاه',
    tone: 'bg-amber-500 text-white',
    when: (st) => WA_OPEN.includes(st),
  },
  address_in: {
    label: 'كتب العنوان — راجعيه وأكدي',
    hint: 'العميل داس «تأكيد» وكتب عنوانه على واتساب، والعنوان اتحط في خانة العنوان — راجعيه وأكدي الأوردر',
    tone: 'bg-emerald-600 text-white',
    when: (st) => WA_OPEN.includes(st),
  },
  address_done: {
    label: 'كتب العنوان واتأكد',
    hint: 'العميل داس «تأكيد» وكتب عنوانه على واتساب — العنوان اتحط في الأوردر واتأكد لوحده',
    tone: 'bg-emerald-600 text-white',
    when: (st) => st === 'تم التأكيد',
  },
  lost: {
    label: 'أكد على واتساب — طلب مفقود',
    hint: 'العميل داس «تأكيد» على طلب مفقود — كمّلي المحافظة والعنوان والسعر معاه وبعدين أكدي',
    tone: 'bg-amber-500 text-white',
    when: (st) => WA_OPEN.includes(st),
  },
  confirm_after_close: {
    label: 'رجع داس «تأكيد»',
    hint: 'العميل داس «تأكيد الطلب» على واتساب بعد ما الأوردر اتقفل — ممكن يكون غيّر رأيه',
    tone: 'bg-emerald-600 text-white',
    when: (st) => st === 'تم الرفض' || st === 'مؤجل' || st.startsWith('ملغي'),
  },
  resend_wa: {
    label: 'مرتجع وطلبها تاني على واتساب',
    hint: 'الشحنة رجعت، والعميل داس «عايز أستلم الطلب» على واتساب — كلميه أكدي العنوان والميعاد',
    tone: 'bg-emerald-600 text-white',
    when: (st) => WA_OPEN.includes(st) || st === 'معلق حتي الدفع',
  },
  cancel_after_confirm: {
    label: 'داس «إلغاء» بعد التأكيد',
    hint: 'العميل داس «إلغاء الطلب» على واتساب بعد ما الأوردر اتأكد — راجعيه قبل الشحن',
    tone: 'bg-red-600 text-white',
    when: (st) => st === 'تم التأكيد',
  },
};

function WhatsAppTagBadge({ order }: { order: Order }) {
  const st = normStatus(order.Status);
  const tag = order.wa_tag ? WA_TAGS[order.wa_tag] : undefined;
  const showTag = !!tag && tag.when(st);
  const rawNote = (order.wa_note ?? '').trim();
  const showNote = rawNote !== '' && (showTag || WA_TAGS.support.when(st));
  /* a voice note / picture leaves a marker in the note → offer to play it (fetched only on demand) */
  const hasMedia = showNote && WA_MEDIA_MARK.test(rawNote);
  const note = rawNote.replace(/\[audio\]/g, '🎤 رسالة صوتية').replace(/\[image\]/g, '🖼️ صورة').replace(/\[video\]/g, '🎬 فيديو')
    .replace(/\[document\]/g, '📎 ملف').replace(/\[sticker\]/g, 'ملصق').replace(/\[location\]/g, '📍 لوكيشن');
  if (!showTag && !showNote) return null;
  return (
    <div className="mt-1 max-w-[240px]">
      {showTag && tag && (
        <span title={tag.hint}
          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-bold shadow-sm ${tag.tone}`}>
          واتساب: {tag.label}
        </span>
      )}
      {showNote && (
        <p className="mt-1 px-2 py-1 rounded-md text-xs leading-relaxed whitespace-pre-wrap break-words
          bg-emerald-50 border border-emerald-200 text-emerald-900
          dark:bg-emerald-900/20 dark:border-emerald-800/50 dark:text-emerald-200">
          <span className="font-bold">العميل كتب على واتساب: </span>{note}
        </p>
      )}
      {hasMedia && <WhatsAppMedia orderId={order.id} />}
    </div>
  );
}

/* ═══════════════════════════════════════════════════════════════════════════
   OrderRow — one table row, strictly memoised.
   ═══════════════════════════════════════════════════════════════════════════
   The parent OrdersTable still re-renders & re-maps the array on a status edit,
   but React.memo here means only the ONE row whose `order` reference changed
   actually re-renders its (heavy) cell subtree. Every other row is skipped.
   Callback props are passed raw (page handlers use updater-form setstate + the
   row's own `order`, so identity drift causes no stale-closure bug) and the
   comparator ignores them — it compares only what the row DISPLAYS.            */
interface OrderRowProps {
  order:                Order;
  index:                number;
  /* Virtualizer measureElement — reads data-index off the <tr> to record its
     real height (dynamic row heights). Stable function; comparator ignores it. */
  rowRef:               (node: Element | null) => void;
  role:                 'admin' | 'agent';
  canReassign:          boolean;   // row checkbox + inline reassignment dropdown
  queueLocked:          boolean;   // overdue callback held → queue rows read-only
  canDelete:            boolean;   // full edit modal + hard-delete action (admin)
  canEditPrice:         boolean;   // inline total-price editor (admin + team-leader)
  canEditFullOrder:     boolean;   // "تعديل الطلب" full edit modal (admin + team-leader)
  exactTime:            boolean;   // exact creation time instead of relative (admin + team-leader)
  lostMode:             boolean;   // City → strict governorate <select> + repricing
  now:                  number;    // ticking clock (ms) for elapsed-time + cooldown
  selected:             boolean;
  saving:               boolean;
  agents:               string[];
  attemptLogs?:         string[];
  inlineLogging:        boolean;
  onToggleSelect?:      (id: number) => void;
  onStatusChange:       (order: Order, status: string) => void;
  onDeliveryRateChange: (id: number, rate: string) => void;
  onAssignedToChange:   (id: number, email: string) => void;
  onNoteBlur:           (order: Order, note: string) => void;
  onAddressBlur:        (order: Order, addr: string) => void;
  onCityChange:         (order: Order, city: string) => void;
  onShippingNotesBlur:  (order: Order, notes: string) => void;
  onInlineAttempt:      (id: number) => void;
  onQuickEdit:          (order: Order) => void;
  onEditModal:          (order: Order) => void;
  onDelete:             (id: number) => void;
  onPriceChange?:       (id: number, price: number) => Promise<void>;
  onCloseOrder:         (order: Order) => void;   // admin «قفل» (confirmed → «مغلق - لن يشحن»)
  onReopenOrder:        (order: Order) => void;   // admin «فتح» (back to the status it had)
  /* table = desktop <tr>; card = the phone layout (same cells, stacked) */
  layout?:              'table' | 'card';
}

function areRowPropsEqual(prev: OrderRowProps, next: OrderRowProps) {
  /* The 30s clock only affects the DISPLAY of 'جديد' rows (elapsed label +
     cooldown). Every other row ignores `now` and stays fully memoised, so the
     tick re-renders only the handful of visible new orders. */
  const clockMatters =
    normStatus(prev.order.Status) === 'جديد' || normStatus(next.order.Status) === 'جديد';
  return (
    prev.order === next.order &&          // immutable update → new ref only for the edited row
    prev.layout === next.layout &&
    prev.index === next.index &&
    prev.role === next.role &&
    prev.canReassign === next.canReassign &&
    prev.queueLocked === next.queueLocked &&
    prev.canDelete === next.canDelete &&
    prev.canEditPrice === next.canEditPrice &&
    prev.canEditFullOrder === next.canEditFullOrder &&
    prev.exactTime === next.exactTime &&
    prev.lostMode === next.lostMode &&
    prev.selected === next.selected &&
    prev.saving === next.saving &&
    prev.inlineLogging === next.inlineLogging &&
    prev.attemptLogs === next.attemptLogs &&
    (!clockMatters || prev.now === next.now) &&
    sameRefArray(prev.agents, next.agents)   // string[] → value compare
  );
}

const OrderRow = memo(function OrderRow({
  order, index, rowRef, role, canReassign, queueLocked, canDelete, canEditPrice, canEditFullOrder, exactTime, lostMode, now, selected, saving, agents, attemptLogs, inlineLogging,
  onToggleSelect, onStatusChange, onDeliveryRateChange, onAssignedToChange,
  onNoteBlur, onAddressBlur, onCityChange, onShippingNotesBlur, onInlineAttempt,
  onQuickEdit, onEditModal, onDelete, onPriceChange, onCloseOrder, onReopenOrder, layout = 'table',
}: OrderRowProps) {
  /* ── Admin inline price edit (local row state) ────────────────────────────── */
  const [editingPrice, setEditingPrice] = useState(false);
  const [priceInput,   setPriceInput]   = useState('');
  const [savingPrice,  setSavingPrice]  = useState(false);
  const startEditPrice = () => { setPriceInput(String(asNum(order.ProductPrice) || '')); setEditingPrice(true); };
  const cancelEditPrice = () => { setEditingPrice(false); setSavingPrice(false); };
  const priceValid = (() => { const n = parseFloat(priceInput); return Number.isFinite(n) && n >= 0; })();
  const commitPrice = async () => {
    const n = parseFloat(priceInput);
    if (!Number.isFinite(n) || n < 0 || !onPriceChange) return;
    if (n === asNum(order.ProductPrice)) { setEditingPrice(false); return; }
    setSavingPrice(true);
    try { await onPriceChange(order.id, n); setEditingPrice(false); }
    catch { /* parent already surfaced the error + rolled back; keep editor open */ }
    finally { setSavingPrice(false); }
  };
  /* ── New-order 15-minute cooldown ──────────────────────────────────────────
     A brand-new order ('جديد') placed less than 15 minutes ago is on hold: the
     team must not call yet. `elapsedMin` drives both the elapsed label and the
     lock; once it crosses 15 the 30s clock flips `inCooldown` to false and the
     confirm control unlocks on its own. */
  const isNewOrder   = normStatus(order.Status) === 'جديد';
  const elapsedMin   = minutesSince(order.createdAt, now);
  const inCooldown   = isNewOrder && elapsedMin < NEW_ORDER_COOLDOWN_MIN;
  const remainingMin = Math.max(0, NEW_ORDER_COOLDOWN_MIN - elapsedMin);
  /* Admins / team-leaders see the exact creation time; agents the relative one. */
  const elapsedLabel = exactTime
    ? formatOrderTimeArabic(order.createdAt, now)
    : timeAgoArabic(order.createdAt, now);
  /* Queue lock — an overdue callback is handled before any queue order. */
  const locked = queueLocked && QUEUE_LOCK_STATUSES.has(normStatus(order.Status));
  /* Due callbacks stand out wherever they show: overdue red, today amber. */
  const callbackLate = normStatus(order.Status) === 'مؤجل' && toDateInput(order.PostponedDate)
    ? daysBetween(toDateInput(order.PostponedDate), cairoYmd(now))
    : null;
  const callbackTint = callbackLate === null ? ''
    : callbackLate > 0 ? 'bg-red-50/60 dark:bg-red-950/20'
    : callbackLate === 0 ? 'bg-amber-50/50 dark:bg-amber-950/20' : '';

  /* ── Cell contents — ONE definition, two layouts ────────────────────────────
     The desktop <tr> and the phone card (layout="card") render the very same
     pieces, so every rule (cooldown, queue lock, attempts, price editor, close
     / reopen …) behaves identically on both. Only the arrangement differs. */
  const isCard = layout === 'card';
  /* Inline text fields: borderless in the table (they read as text until
     hovered); framed in the card — a phone has no hover, so an editable field
     must LOOK editable. */
  const cardInputCls = `w-full px-3 py-2 text-sm rounded-xl outline-none transition
    border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60
    focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 focus:bg-white dark:focus:bg-slate-800
    text-gray-700 dark:text-slate-200 placeholder-gray-400 dark:placeholder-slate-500`;

  const checkboxEl = canReassign && onToggleSelect ? (
    <input
      type="checkbox"
      aria-label={`تحديد طلب ${order.id}`}
      checked={selected}
      onChange={() => onToggleSelect(order.id)}
      className="w-4 h-4 rounded accent-indigo-600 cursor-pointer"
    />
  ) : null;

  /* The customer confirmed on WhatsApp themselves — no agent holds the order.
     Only while that confirmation stands: once the order is back to an open
     status it needs an agent, so the normal assign control returns. */
  const viaWhatsApp = order.confirmed_via === 'whatsapp' && !order.AssignedTo
    && WA_CONFIRMED_HOLDS.includes(normStatus(order.Status));
  const assigneeEl = !canReassign ? null : viaWhatsApp ? (
    <span title="العميل أكد الأوردر بنفسه على واتساب — من غير عمولة"
      className="inline-flex items-center px-2 py-1 rounded-lg text-xs font-semibold whitespace-nowrap
        text-emerald-700 bg-emerald-50 border border-emerald-200
        dark:text-emerald-300 dark:bg-emerald-900/30 dark:border-emerald-700/50">
      واتساب
    </span>
  ) : agents.length > 0 ? (
    <select
      value={order.AssignedTo ?? ''}
      onChange={(e) => onAssignedToChange(order.id, e.target.value)}
      className="px-2 py-1 rounded-lg text-xs font-medium
        text-violet-700 bg-violet-50 border border-violet-200
        dark:text-violet-300 dark:bg-violet-900/30 dark:border-violet-700/50
        outline-none focus:ring-2 focus:ring-violet-400 cursor-pointer"
    >
      <option value="">— غير محدد —</option>
      {agents.map((a) => (
        <option key={a} value={a}>{a.split('@')[0]}</option>
      ))}
    </select>
  ) : (
    <span className="text-xs text-violet-600 dark:text-violet-400 whitespace-nowrap font-medium">
      {order.AssignedTo
        ? order.AssignedTo.split('@')[0]
        : <span className="text-gray-300 dark:text-slate-700">—</span>}
    </span>
  );

  const nameEl = (
    <>
      {/* Customer name — truncated so a long value can't stretch the column. */}
      <p
        title={order.FullName}
        className={`font-semibold leading-snug truncate ${isCard
          ? 'text-[15px] text-gray-900 dark:text-white'
          : 'text-gray-800 dark:text-slate-200 max-w-[200px]'}`}
      >
        {order.FullName}
      </p>

      {/* Customer frequency — local delivery-history breakdown (see component) */}
      <CustomerFrequencyBadge order={order} />

      {/* Another order of this customer is on the way / about to ship (see component) */}
      <OpenSiblingOrdersBadge order={order} />

      {/* Sent back by the returns team — badge + their note (see component) */}
      <ResendBadge order={order} />

      {/* What the customer asked for on WhatsApp (see component) */}
      <WhatsAppTagBadge order={order} />

      {/* The written conversation — only on an order that has one (lib/whatsappChatStore) */}
      <WhatsAppChatButton orderId={order.id} />

      {/* Product badge */}
      {order.ProductName && (
        <span
          title={order.ProductName}
          className={`mt-1 inline-flex items-center gap-1 ${isCard ? 'max-w-full' : 'max-w-[200px]'}
            px-2 py-0.5 rounded-md text-xs font-medium
            bg-indigo-50 border border-indigo-100 text-indigo-700
            dark:bg-indigo-900/30 dark:border-indigo-800/50 dark:text-indigo-300`}
        >
          <svg className="w-3 h-3 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4" />
          </svg>
          <span className="truncate">{order.ProductName}</span>
        </span>
      )}

      {/* Quantity badge — shown whenever quantity > 1 */}
      {order.quantity != null && order.quantity > 1 && (
        <span className="mt-1 inline-flex items-center gap-1
          px-2 py-0.5 rounded-md text-xs
          bg-gray-100 text-gray-500 dark:bg-slate-800 dark:text-slate-400 mr-1">
          الكمية:&nbsp;<strong className="text-gray-700 dark:text-slate-300">{order.quantity}</strong>&nbsp;قطعة
        </span>
      )}
    </>
  );

  const phoneEl = <PhoneCall phone={order.Phone} />;

  /* Delivery Rate (حالة الاستلام) — two sources, one small block:
       بوسطة  — Bosta's record of the customer (read-only badge for the team, a
               dropdown only for the owner);
       إيزي   — EasyOrder's rating across many couriers (read-only, shown once
               it has arrived — a few minutes after the order). */
  const rateStyle = DELIVERY_RATE_STYLES[order.DeliveryRate ?? 'بدون'] ?? 'bg-gray-100 text-gray-500 dark:bg-slate-800 dark:text-slate-400';
  const easyRate = order.easyorder_rate ? EASY_RATE[order.easyorder_rate] : undefined;
  /* «طلب عربون»: Bosta says «ضعيف» — or Bosta has no rating and EasyOrder says
     «منخفضة» (EasyOrder stands in whenever Bosta didn't answer). */
  const bostaRate = String(order.DeliveryRate ?? 'بدون').trim();
  const askDeposit = bostaRate === 'ضعيف' || (bostaRate === 'بدون' && order.easyorder_rate === 'low');
  const rateLabelCls = 'w-9 shrink-0 text-[10px] font-semibold text-slate-400 dark:text-slate-500';
  const rateEl = (
    <>
      <div className="flex items-center gap-1.5">
        <span className={rateLabelCls}>بوسطة</span>
      {role === 'admin' ? (
        <select
          value={order.DeliveryRate ?? 'بدون'}
          onChange={(e) => onDeliveryRateChange(order.id, e.target.value)}
          className={`px-2.5 py-1 rounded-full text-xs font-semibold cursor-pointer
            outline-none focus:ring-2 focus:ring-indigo-400 border-0
            [&>option]:bg-white [&>option]:text-slate-900
            dark:[&>option]:bg-slate-800 dark:[&>option]:text-slate-100
            ${rateStyle}`}
        >
          {DELIVERY_RATE_OPTIONS.map((r) => (
            <option key={r} value={r}>{r}</option>
          ))}
        </select>
      ) : (
        <span title="حالة الاستلام من بوسطة" className={`inline-block px-2.5 py-1 rounded-full text-xs font-semibold whitespace-nowrap ${rateStyle}`}>
          {order.DeliveryRate ?? 'بدون'}
        </span>
      )}
      </div>
      {easyRate && (
        <div className="mt-1 flex items-center gap-1.5">
          <span className={rateLabelCls}>إيزي</span>
          <span title="نسبة التسليم للعميل من إيزي أوردر" className={`inline-block px-2.5 py-1 rounded-full text-xs font-semibold whitespace-nowrap ${easyRate.cls}`}>
            {easyRate.label}
          </span>
        </div>
      )}

      {askDeposit && (
        <div className="mt-1 inline-flex items-center gap-1 px-1.5 py-0.5
          rounded bg-red-100 border border-red-300 text-red-700 text-xs font-bold
          dark:bg-red-900/30 dark:border-red-700/50 dark:text-red-400 whitespace-nowrap">
          <svg className="w-3 h-3 shrink-0" fill="currentColor" viewBox="0 0 20 20">
            <path fillRule="evenodd"
              d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213
                2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11
                13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1
                1 0 00-1-1z"
              clipRule="evenodd"
            />
          </svg>
          طلب عربون
        </div>
      )}
    </>
  );

  const cityEl = lostMode ? (() => {
    /* Strict governorate dropdown (all roles). The stored value is matched
       to a canonical governorate so import spelling variants still select
       correctly; an unrecognised non-empty value keeps a one-off option so
       it isn't silently wiped. Changing it reprices server-side. */
    const canonical = resolveGovernorate(order.City);
    const selectVal = canonical ?? (order.City ? '__raw__' : '');
    return (
      <select
        value={selectVal}
        onChange={(e) => { if (e.target.value !== '__raw__') onCityChange(order, e.target.value); }}
        className="min-w-[130px] px-2 py-1 text-sm rounded-lg cursor-pointer
          border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800
          text-gray-700 dark:text-slate-200 outline-none
          focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 transition"
      >
        <option value="">— بدون محافظة —</option>
        {order.City && !canonical && (
          <option value="__raw__" disabled>{order.City} (غير معروفة)</option>
        )}
        {GOVERNORATES.map((g) => (
          <option key={g} value={g}>{g}</option>
        ))}
      </select>
    );
  })() : (
    order.City
  );

  /* Address — inline editable (all roles). On a phone card it shows the WHOLE
     address (wraps and grows); the table keeps its one-line field + tooltip. */
  const addressEl = isCard ? (
    <AutoGrowTextarea
      key={`${order.id}-addr-${order.Address}`}
      defaultValue={order.Address ?? ''}
      onBlur={(e) => onAddressBlur(order, e.target.value)}
      placeholder="أضف العنوان..."
      className={cardInputCls}
    />
  ) : (
    <input
      key={`${order.id}-addr-${order.Address}`}
      type="text"
      defaultValue={order.Address ?? ''}
      onBlur={(e) => onAddressBlur(order, e.target.value)}
      title={order.Address}
      placeholder="أضف العنوان..."
      className={`w-full min-w-[160px] max-w-[220px] px-2 py-1 text-sm rounded-lg
        border border-transparent outline-none bg-transparent
        hover:border-gray-300 dark:hover:border-slate-700
        focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400
        focus:bg-white dark:focus:bg-slate-800
        text-gray-600 dark:text-slate-400
        placeholder-gray-300 dark:placeholder-slate-600 transition`}
    />
  );

  /* Status — courier-owned statuses ('تم الشحن' onward) are a locked badge for
     EVERYONE, admins included. The inline dropdown previously rendered for
     admins on ANY status, and since the return states were missing from its
     options the <select> displayed 'جديد' — making returned orders look new and
     letting one click overwrite the real status in the DB. Admin overrides now
     live in the edit modal only. */
  const statusEl = (
    <>
      {inCooldown ? (
        /* ── 15-minute new-order cooldown — confirm control LOCKED ──────────
           The <select> is intentionally not rendered so the team cannot call /
           confirm yet. It reappears (enabled) the moment `elapsedMin` ≥ 15. */
        <div className="flex flex-col items-start gap-1">
          <span
            title="لا يمكن التأكيد قبل مرور ربع ساعة على تسجيل الطلب"
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold
              bg-amber-100 text-amber-800 border border-amber-200
              dark:bg-amber-900/40 dark:text-amber-300 dark:border-amber-700/50 select-none cursor-not-allowed"
          >
            <span aria-hidden>⏳</span> انتظار ربع ساعة
          </span>
          <span className="text-[10px] text-amber-600 dark:text-amber-400/80 leading-tight">
            {elapsedLabel} · متبقٍ {toArabicNum(remainingMin)} {remainingMin === 2 ? 'دقيقتان' : remainingMin >= 3 && remainingMin <= 10 ? 'دقائق' : 'دقيقة'}
          </span>
        </div>
      ) : locked ? (
        /* ── Queue lock — read-only until the overdue callback is handled ── */
        <div className="flex flex-col items-start gap-1">
          <span
            title="عندك مكالمة مؤجلة فات ميعادها — لازم تتعمل الأول"
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold
              bg-red-50 text-red-700 border border-red-200
              dark:bg-red-900/30 dark:text-red-300 dark:border-red-800/50 select-none cursor-not-allowed"
          >
            <span aria-hidden>🔒</span> {normStatus(order.Status)}
          </span>
          <span className="text-[10px] text-red-600 dark:text-red-400/80 leading-tight">المؤجلات المتأخرة الأول</span>
        </div>
      ) : inlineStatusOptions(order.Status).includes(normStatus(order.Status)) ? (
        <>
          <select
            /* normalized so a stray space / RTL mark in the DB value can never
               unmatch the options and fall back to displaying 'جديد' */
            value={normStatus(order.Status)}
            onChange={(e) => onStatusChange(order, e.target.value)}
            className={`${isCard ? 'px-3.5 py-1.5 min-w-[150px]' : 'px-2.5 py-1'} rounded-full text-xs font-semibold cursor-pointer outline-none
              focus:ring-2 focus:ring-indigo-400 border-0
              [&>option]:bg-white [&>option]:text-slate-900
              dark:[&>option]:bg-slate-800 dark:[&>option]:text-slate-100
              ${STATUS_STYLES[order.Status] ?? 'bg-gray-100 text-gray-700 dark:bg-slate-800 dark:text-slate-400'}`}
          >
            {inlineStatusOptions(order.Status).map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
          {/* Elapsed-since-creation, shown for new orders that have cleared the
              cooldown so the team still sees how long the order has waited. */}
          {isNewOrder && elapsedLabel && (
            <div className="text-[10px] text-slate-400 dark:text-slate-500 mt-1 leading-tight">{elapsedLabel}</div>
          )}
        </>
      ) : (
        <span
          title={isClosedStatus(order.Status)
            ? 'اتقفل بقرار الإدارة — مش هيتشحن (عمولة الموظفة محفوظة)'
            : normStatus(order.Status) === WA_HOLD_STATUS
              ? 'مستني رد العميل على واتساب — هينزل للبنات لوحده'
              : 'هذه الحالة تُضبط تلقائياً عبر شركة الشحن'}
          className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold select-none
            ${STATUS_STYLES[order.Status] ?? 'bg-gray-100 text-gray-700 dark:bg-slate-800 dark:text-slate-400'}`}
        >
          <svg className="w-3 h-3 shrink-0 opacity-60" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
          </svg>
          {order.Status}
        </span>
      )}

      {/* Exact shipping timestamp — shown directly below the 'تم الشحن' badge.
          Independent of the 'جديد' cooldown branch above, so the two never
          interact. Hidden gracefully when shipped_at is absent (historical rows). */}
      {normStatus(order.Status) === 'تم الشحن' && order.shipped_at && (
        <div
          title="وقت شحن الطلب"
          className="mt-1.5 inline-flex items-center gap-1 text-[10px] font-medium
            text-slate-500 dark:text-slate-400 tabular-nums leading-tight"
          dir="ltr"
        >
          <svg className="w-3 h-3 shrink-0 opacity-70" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          {formatShippedAt(order.shipped_at)}
        </div>
      )}

      {order.Status === 'تم الرفض' && order.rejectionReason && (
        <div
          title={order.rejectionReason}
          className={`mt-1.5 px-2 py-1 text-xs text-red-600 dark:text-red-400
            bg-red-50 dark:bg-red-900/20 border border-red-100 dark:border-red-800/40
            rounded leading-snug ${isCard ? 'text-right' : 'text-center max-w-[180px] mx-auto'}`}
        >
          {order.rejectionReason}
        </div>
      )}

      {callbackLate !== null && (() => {
        /* Overdue = red (it turns «لا يرد» the night after its date), today = amber, later = grey. */
        const late = callbackLate;
        const tone = late > 0
          ? 'text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-900/20 border-red-300 dark:border-red-800/50'
          : late === 0
            ? 'text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 border-amber-300 dark:border-amber-800/40'
            : 'text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700';
        return (
        <>
        <div
          title={late > 0 ? `مكالمة متأخرة ${late} يوم — تتحول «لا يرد» الليلة لو متعملتش` : late === 0 ? 'مكالمة مستحقة اليوم' : 'تاريخ المتابعة'}
          className={`mt-1.5 inline-flex items-center gap-1 px-2 py-0.5 text-xs border rounded-md ${isCard ? '' : 'mx-auto'} leading-snug ${tone}`}
          dir="ltr"
        >
          <svg className="w-3 h-3 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
          </svg>
          {toDateInput(order.PostponedDate)}
          {late > 0 && <span dir="rtl" className="font-bold">· متأخر {late} يوم</span>}
          {late === 0 && <span dir="rtl" className="font-bold">· اليوم</span>}
        </div>
        {/* Brought back to its current date by the backlog cleanup — the date it had missed. */}
        {order.postponed_overdue_since && (
          <div
            title="فات ميعادها الأصلي ورجعت لميعاد جديد — آخر فرصة قبل ما تتحول «لا يرد»"
            className="mt-1 text-[10px] font-semibold text-red-600 dark:text-red-400 leading-tight"
          >
            كانت متأخرة منذ {CAIRO_DAY_MONTH.format(new Date(`${order.postponed_overdue_since}T12:00:00Z`))}
          </div>
        )}
        </>
        );
      })()}

      {normStatus(order.Status) === 'لا يرد' && (() => {
        const logs  = attemptLogs ?? (Array.isArray(order.no_answer_logs) ? order.no_answer_logs : []);
        /* Only this holder's own attempts count (see splitAttempts). */
        const { own: count, prior } = splitAttempts(logs, order.assigned_at);
        const done  = count >= NO_ANSWER_REQUIRED;
        return (
          <button
            type="button"
            onClick={() => onInlineAttempt(order.id)}
            disabled={inlineLogging || locked}
            title={locked ? 'عندك مكالمة مؤجلة فات ميعادها — لازم تتعمل الأول'
              : prior > 0 ? `تسجيل محاولة اتصال — و${prior} محاولات سابقة لموظف آخر لا تُحتسب لك` : 'تسجيل محاولة اتصال'}
            className={`mt-1.5 inline-flex items-center gap-1 ${isCard ? 'px-3.5 py-2 text-sm' : 'px-2.5 py-1 text-xs'} rounded-full font-semibold
              transition-all duration-150 active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed
              ${done
                ? 'bg-emerald-100 text-emerald-700 hover:bg-emerald-200 dark:bg-emerald-900/40 dark:text-emerald-300'
                : 'bg-amber-100 text-amber-800 hover:bg-amber-200 dark:bg-amber-900/40 dark:text-amber-300'}`}
          >
            <span>📞</span>
            <span>
              {inlineLogging ? 'جارٍ…' : 'تسجيل محاولة'}
              {' '}({count}/{NO_ANSWER_REQUIRED})
            </span>
          </button>
        );
      })()}
    </>
  );

  /* Financials / Payment */
  const paymentEl = (
    <div className={`flex flex-col ${isCard ? 'items-end' : 'items-center justify-center'} gap-1.5`}>
      {editingPrice ? (
        /* ── Admin inline price editor (total ProductPrice) ── */
        <div className="flex items-center gap-1">
          <input
            type="number" min="0" step="1" autoFocus
            value={priceInput}
            onChange={(e) => setPriceInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') commitPrice(); if (e.key === 'Escape') cancelEditPrice(); }}
            disabled={savingPrice}
            dir="ltr"
            className={`w-24 px-2 py-1 text-sm rounded-lg text-right tabular-nums outline-none
              bg-white dark:bg-slate-800 text-gray-800 dark:text-slate-100
              border ${priceValid ? 'border-indigo-400 focus:ring-2 focus:ring-indigo-400/50' : 'border-red-400 focus:ring-2 focus:ring-red-400/50'}
              [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none`}
          />
          <button onClick={commitPrice} disabled={!priceValid || savingPrice} title="حفظ"
            className="p-1 rounded-md text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-900/30 disabled:opacity-40 disabled:cursor-not-allowed">
            {savingPrice
              ? <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"/></svg>
              : <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7"/></svg>}
          </button>
          <button onClick={cancelEditPrice} disabled={savingPrice} title="إلغاء"
            className="p-1 rounded-md text-slate-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/30 disabled:opacity-40">
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M6 18L18 6M6 6l12 12"/></svg>
          </button>
        </div>
      ) : (
        <>
          {order.hasDeposit ? (
            <>
              <div className="inline-flex items-center justify-center
                rounded-md px-2 py-1 border
                border-rose-200 bg-rose-50
                dark:bg-rose-900/30 dark:border-rose-800/50
                text-rose-700 dark:text-rose-400
                text-xs font-bold whitespace-nowrap">
                COD: {fmtNum(Math.max(0, asNum(order.ProductPrice) - asNum(order.depositAmount)))} ج.م
              </div>
              <div className="flex items-center gap-1 text-[11px] font-medium
                text-emerald-600 dark:text-emerald-400 whitespace-nowrap">
                <span>عربون:</span>
                <span dir="ltr">{fmtNum(asNum(order.depositAmount))} ج.م</span>
                <span>💰</span>
              </div>
            </>
          ) : order.ProductPrice ? (
            <span className={`whitespace-nowrap ${isCard ? 'text-gray-800 dark:text-slate-100 text-base font-bold' : 'text-gray-500 dark:text-gray-400 text-sm'}`}>
              {fmtNum(asNum(order.ProductPrice))} ج.م
            </span>
          ) : (
            <span className="text-gray-300 dark:text-slate-700 text-xs">—</span>
          )}
          {/* Edit affordance — edits the TOTAL price (ProductPrice). Admin +
              team-leader (canEditPrice); agents never see it. */}
          {canEditPrice && onPriceChange && (
            <button onClick={startEditPrice} title="تعديل السعر"
              className="inline-flex items-center gap-1 text-[10px] font-medium
                text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors">
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
              </svg>
              تعديل السعر
            </button>
          )}
        </>
      )}
    </div>
  );

  /* Shipping notes — inline editable; printed on the Bosta AWB */
  const shipNotesEl = isCard ? (
    <AutoGrowTextarea
      key={`${order.id}-ship-${order.ShippingNotes}`}
      defaultValue={order.ShippingNotes ?? ''}
      onBlur={(e) => onShippingNotesBlur(order, e.target.value)}
      placeholder="ملاحظة للشحن..."
      className={cardInputCls}
    />
  ) : (
    <input
      key={`${order.id}-ship-${order.ShippingNotes}`}
      type="text"
      defaultValue={order.ShippingNotes ?? ''}
      onBlur={(e) => onShippingNotesBlur(order, e.target.value)}
      placeholder="ملاحظة للشحن..."
      title="تُطبع على بوليصة الشحن"
      className={`w-full min-w-[150px] px-2 py-1 text-sm rounded-lg
        border border-transparent outline-none bg-transparent
        hover:border-gray-300 dark:hover:border-slate-700
        focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400
        focus:bg-white dark:focus:bg-slate-800
        text-gray-700 dark:text-slate-300
        placeholder-gray-300 dark:placeholder-slate-600 transition`}
    />
  );

  /* Note inline edit — all roles */
  const noteEl = isCard ? (
    <AutoGrowTextarea
      key={`${order.id}-${order.Note}`}
      defaultValue={order.Note ?? ''}
      onBlur={(e) => onNoteBlur(order, e.target.value)}
      placeholder="أضف ملاحظة..."
      className={cardInputCls}
    />
  ) : (
    <input
      key={`${order.id}-${order.Note}`}
      type="text"
      defaultValue={order.Note ?? ''}
      title={order.Note ?? ''}
      onBlur={(e) => onNoteBlur(order, e.target.value)}
      placeholder="أضف ملاحظة..."
      className={`w-full min-w-[150px] px-2 py-1 text-sm rounded-lg
        border border-transparent outline-none bg-transparent
        hover:border-gray-300 dark:hover:border-slate-700
        focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400
        focus:bg-white dark:focus:bg-slate-800
        text-gray-700 dark:text-slate-300
        placeholder-gray-300 dark:placeholder-slate-600 transition`}
    />
  );

  /* Actions — the full "تعديل الطلب" modal is admin + team-leader
     (canEditFullOrder); hard-delete stays admin-only (canDelete). Plain
     agents get the safe quick-edit (customer details, address, governorate). */
  const actBtn = isCard ? 'px-3.5 py-2 text-sm' : 'px-2.5 py-1 text-xs';
  const actionsEl = (
    <div className="flex flex-wrap gap-1.5">
      {canEditFullOrder ? (
        <>
          <button
            onClick={() => onEditModal(order)}
            className={`${actBtn} rounded-lg font-medium transition
              bg-indigo-50 text-indigo-700 hover:bg-indigo-100
              dark:bg-indigo-900/30 dark:text-indigo-300 dark:hover:bg-indigo-900/60`}
          >
            تعديل
          </button>
          {canDelete && (
            <button
              onClick={() => onDelete(order.id)}
              className={`${actBtn} rounded-lg font-medium transition
                bg-red-50 text-red-700 hover:bg-red-100
                dark:bg-red-900/30 dark:text-red-400 dark:hover:bg-red-900/60`}
            >
              حذف
            </button>
          )}
          {/* «قفل» / «فتح» — admin only (canDelete is the admin-only flag) */}
          {canDelete && normStatus(order.Status) === 'تم التأكيد' && (
            <button
              onClick={() => onCloseOrder(order)}
              title="مش هيتشحن — العمولة ونسبة التأكيد محفوظين"
              className={`${actBtn} rounded-lg font-medium transition
                bg-stone-100 text-stone-700 hover:bg-stone-200
                dark:bg-stone-800 dark:text-stone-300 dark:hover:bg-stone-700`}
            >
              قفل
            </button>
          )}
          {canDelete && isClosedStatus(order.Status) && (
            <button
              onClick={() => onReopenOrder(order)}
              title="رجّعه للحالة اللي كان عليها"
              className={`${actBtn} rounded-lg font-medium transition
                bg-emerald-50 text-emerald-700 hover:bg-emerald-100
                dark:bg-emerald-900/30 dark:text-emerald-300 dark:hover:bg-emerald-900/60`}
            >
              فتح
            </button>
          )}
        </>
      ) : (
        <button
          onClick={() => onQuickEdit(order)}
          title="تعديل بيانات العميل"
          className={`inline-flex items-center gap-1 ${actBtn} rounded-lg font-medium transition
            bg-indigo-50 text-indigo-700 hover:bg-indigo-100
            dark:bg-indigo-900/30 dark:text-indigo-300 dark:hover:bg-indigo-900/60`}
        >
          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"/>
          </svg>
          تعديل
        </button>
      )}
    </div>
  );

  /* ── Phone: one card per order — everything visible, nothing sideways ────── */
  if (isCard) {
    return (
      /* The measured element (data-index) carries the gap as PADDING — the
         virtualizer measures height, and margins would be invisible to it. */
      <div ref={rowRef} data-index={index} className="pb-2.5">
        <div className={`rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900
          shadow-sm p-3.5 space-y-3 ${callbackTint} ${saving ? 'opacity-60 pointer-events-none' : ''}`}>
          {/* Who + what */}
          <div className="flex items-start gap-2.5">
            {checkboxEl && <div className="pt-1">{checkboxEl}</div>}
            <div className="flex-1 min-w-0">{nameEl}</div>
            <span className="shrink-0 pt-0.5 text-[11px] text-slate-400 dark:text-slate-500 tabular-nums">#{index + 1}</span>
          </div>
          {/* Call + delivery rating */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-gray-700 dark:text-slate-200">{phoneEl}</div>
            <div className="flex flex-col items-end">{rateEl}</div>
          </div>
          {/* Status — on its own row so the control is easy to hit */}
          <div className="flex flex-col items-start">{statusEl}</div>
          {/* Where — the address wraps to its full length, so the city sits on
              its first line */}
          <div className="flex items-start gap-2">
            {(lostMode || order.City) && (
              <div className={`shrink-0 ${lostMode ? '' : 'pt-2'} text-sm font-medium text-slate-600 dark:text-slate-300`}>{cityEl}</div>
            )}
            <div className="flex-1 min-w-0">{addressEl}</div>
          </div>
          {/* Money */}
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-slate-400 dark:text-slate-500">الدفع</span>
            {paymentEl}
          </div>
          {noteEl}
          {shipNotesEl}
          {/* Assignment + actions */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-slate-100 dark:border-slate-800">
            {assigneeEl ?? <span />}
            {actionsEl}
          </div>
        </div>
      </div>
    );
  }

  /* ── Desktop: the table row — same cells, same classes as before ─────────── */
  return (
    <tr
      ref={rowRef}
      data-index={index}
      className={`hover:bg-gray-50 dark:hover:bg-slate-800/50 transition-colors ${callbackTint} ${saving ? 'opacity-60 pointer-events-none' : ''}`}
    >
      {/* Row checkbox — reassign-capable users (admin + team-leaders) */}
      {checkboxEl && (
        <td className="px-4 py-3 w-10" onClick={(e) => e.stopPropagation()}>{checkboxEl}</td>
      )}
      <td className="px-4 py-3 text-gray-400 dark:text-slate-600 text-xs">{index + 1}</td>
      {canReassign && <td className="px-4 py-3">{assigneeEl}</td>}
      <td className="px-4 py-3">{nameEl}</td>
      <td className="px-4 py-3 text-gray-600 dark:text-slate-400 whitespace-nowrap" dir="ltr">{phoneEl}</td>
      <td className="px-4 py-3">{rateEl}</td>
      <td className="px-4 py-3 text-gray-600 dark:text-slate-400 whitespace-nowrap">{cityEl}</td>
      <td className="px-4 py-3">{addressEl}</td>
      <td className="px-4 py-3">{statusEl}</td>
      <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>{paymentEl}</td>
      <td className="px-4 py-3">{shipNotesEl}</td>
      <td className="px-4 py-3">{noteEl}</td>
      <td className="px-4 py-3">{actionsEl}</td>
    </tr>
  );
}, areRowPropsEqual);

/* ── Memoisation ─────────────────────────────────────────────────────────────
   The dashboard re-renders on many unrelated state changes (background product /
   inventory refetches, search, modals, polls). Without this, the whole 100s-row
   table re-renders every time → the ~3s freeze after a status change.

   We only re-render when the DISPLAYED data actually changes. Callback props
   (onUpdate/onDelete/onToast/onToggleSelect/onSelectAll) are intentionally
   ignored — they're behaviourally stable and refreshed whenever a prop we DO
   compare (orders/selectedIds/agents/…) changes, so no stale-closure risk.    */
/* Shallow element-by-element comparison. `displayOrders` is a fresh array each
   render, but the page mutates orders IMMUTABLY (replaces only the changed order
   object), so unchanged rows keep their reference. Comparing element refs lets us
   skip re-render when nothing the table shows changed (e.g. a background product
   refetch), while still re-rendering on a real status edit. O(n) ref checks. */
function sameRefArray<T>(a: T[] = [], b: T[] = []) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function arePropsEqual(prev: Props, next: Props) {
  return (
    sameRefArray(prev.orders, next.orders) &&    // per-row ref compare
    prev.role === next.role &&
    prev.showProduct === next.showProduct &&
    prev.emptyMessage === next.emptyMessage &&
    /* Pagination state MUST be compared: a hasMore/loadingMore flip re-renders
       the footer AND hands virtuoso the freshest onEndReached closure (whose
       captured cursor changes with every appended page). */
    prev.hasMore === next.hasMore &&
    prev.loadingMore === next.loadingMore &&
    sameRefArray(prev.selectedIds, next.selectedIds) &&
    sameRefArray(prev.agents, next.agents)
  );
}

export default memo(OrdersTable, arePropsEqual);

/* ── Helpers ─────────────────────────────────────────────────── */

function Th({ children }: { children: React.ReactNode }) {
  return (
    <th className="px-4 py-3 text-right font-semibold whitespace-nowrap text-xs uppercase tracking-wide">
      {children}
    </th>
  );
}

function Modal({ children, onClose }: { children: React.ReactNode; onClose: () => void }) {
  return (
    <div
      className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-3 sm:p-4"
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      {/* max-h + overflow keep long modal bodies (edit form, no-answer log)
         scrollable INSIDE the dialog instead of overflowing the phone screen. */}
      <div
        className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-lg
          max-h-[90dvh] overflow-y-auto overscroll-contain p-4 sm:p-6"
        dir="rtl"
      >
        {children}
      </div>
    </div>
  );
}
