import axios from 'axios';
import { noteServerTime } from './serverClock';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000';

const api = axios.create({ baseURL: API_URL });

api.interceptors.request.use((config) => {
  if (typeof window !== 'undefined') {
    const token = localStorage.getItem('token');
    if (token) config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

export interface Order {
  id: number;
  FullName: string;
  Phone: string;
  DeliveryRate: string;
  /** 'whatsapp' when the customer confirmed the order themselves on WhatsApp (no agent, no commission). */
  confirmed_via?: string | null;
  /** What the customer asked for on WhatsApp: deposit | cancel | support | confirm_after_close | cancel_after_confirm. */
  wa_tag?: string | null;
  /** What the customer wrote on WhatsApp. */
  wa_note?: string | null;
  /** EasyOrder's customer rating (high / moderate / low / unknown), null until it arrives. */
  easyorder_rate?: string | null;
  City: string;
  Address: string;
  Status: string;
  Note: string | null;
  ShippingNotes?: string | null;   // courier note — printed on the Bosta AWB
  createdAt: string;
  ProductName?: string;
  ProductPrice?: string;
  quantity?: number;            // number of units in the order (DB column, default 1)
  AssignedTo?: string;
  PostponedDate?: string;
  postpone_count?: number;     // how many times it was postponed (max 2 for agents)
  /* «كانت متأخرة منذ …» — the callback date it originally missed, when the
     backlog cleanup moved it to its current (due) date. Computed by GET /orders. */
  postponed_overdue_since?: string | null;
  BostaTrackingCode?: string;   // set after successful Bosta shipment
  shipped_at?: string | null;   // exact ISO timestamp the order first reached 'تم الشحن'
  rejectionReason?: string;     // set when Status is 'تم الرفض'
  sku?: string;                 // SKU Shield: links order to inventory product for precise deduction
  hasDeposit?: boolean;         // true when a deposit / down-payment was collected
  depositAmount?: number;       // amount already paid (العربون / الديبوزت) in EGP
  unit_cost_price?: number;     // WAC locked at confirmation — used for accurate historical COGS
  no_answer_logs?: string[];    // ISO timestamps of logged call attempts (لا يرد)
  is_lost_order?: boolean;      // true = bulk-imported lost/historical order, isolated from the live queue
  /* Resend (إعادة إرسال) — the returns team sent this returned order back to its
     confirmation agent. Permanent flag; resend_note is the returns feedback. */
  is_resend?: boolean;
  resend_note?: string | null;
  resend_at?: string | null;
  /* When the CURRENT holder got the order (set on every reassignment). Only
     no-answer attempts logged after it count toward HER commission. */
  assigned_at?: string | null;
  /* «مغلق» (closed by the owner): the status a reopen restores, and when. */
  closed_from_status?: string | null;
  closed_at?: string | null;
  /* Customer frequency — per-phone history computed locally by GET /api/orders
     (digits-only phone match, scoped to the tenant; zero Bosta calls).
     Cancellations and returns are separate: a confirmation-call cancellation
     costs nothing, a shipped-then-returned parcel costs real shipping fees. */
  total_orders_count?: number;     // all orders ever placed by this phone
  delivered_orders_count?: number; // of those, Status = 'تم التوصيل'
  canceled_orders_count?: number;  // of those, Status = 'تم الرفض' (confirmation-call cancel)
  returned_orders_count?: number;  // of those, Status = 'تم الإرجاع' or 'جاري الإعادة' (shipped & bounced)
  /* this phone's orders that are on the way (تم الشحن) / confirmed and about to
     ship (تم التأكيد) — this row's own order included; null when none */
  shipping_orders?: SiblingOrder[] | null;
  confirmed_orders?: SiblingOrder[] | null;
}

export interface SiblingOrder { id: number; product: string | null; qty: number | null }

export interface ShippingResultRow {
  orderId:      number;
  name:         string;
  phone:        string;
  trackingCode?: string;   // present on success
  error?:        string;   // present on failure
}

export interface ShippingResult {
  message: string;
  success: ShippingResultRow[];
  failed:  ShippingResultRow[];
  /* Defensive batch cap (BOSTA_DISPATCH_MAX_BATCH): when more orders were pending
     than the cap, the overflow is reported here so the UI can prompt to continue. */
  total_pending?: number;
  processed?:     number;
  remaining?:     number;
  /* Distinct product names Bosta rejected for a missing image (open-package on). */
  blocked_products?: string[];
}

export type PlanType = 'affiliate' | 'ecommerce';

/** Every role the system recognises. 'supervisor' (تيم ليدر) is the middle
    tier between agent and admin — authorised entirely through `permissions`. */
export type UserRole = 'agent' | 'admin' | 'media_buyer' | 'supervisor' | 'after_sales' | 'moderator' | 'returns_reviewer';

export interface User {
  id:          number;
  email:       string;
  /** Primary (most-privileged) role — kept in sync with `roles` for display and
   *  backward-compat single-field checks. Prefer `roles` for gating. */
  role:        UserRole;
  roles?:      UserRole[];   // all roles the user holds (source of truth)
  permissions?: string[];   // e.g. ['orders', 'analytics', 'reassign_orders', 'manage_staff']
  business_id?: number | null;
  plan_type?:  PlanType;
}

/** Read a user's roles tolerantly (falls back to the legacy single `role`). */
export function userRoles(u: { roles?: UserRole[]; role?: UserRole } | null | undefined): UserRole[] {
  if (!u) return [];
  if (Array.isArray(u.roles) && u.roles.length) return u.roles;
  return u.role ? [u.role] : [];
}
export function userHasRole(u: { roles?: UserRole[]; role?: UserRole } | null | undefined, r: UserRole): boolean {
  return userRoles(u).includes(r);
}

export type AgentUpdate = Pick<Order, 'Status' | 'Note' | 'DeliveryRate'>;
export type AdminUpdate = Partial<Omit<Order, 'id' | 'createdAt'>>;

export const login = (email: string, password: string) =>
  api.post<{ token: string; user: User }>('/api/auth/login', { email, password });

/** Shape returned (HTTP 403) when the account must verify its email via OTP. */
export interface RequiresOtp {
  requires_otp: true;
  email:        string;
  message:      string;
}

/** Verify the 6-digit OTP for an unverified staff account → returns login payload. */
export const verifyOtp = (email: string, otp: string) =>
  api.post<{ token: string; user: User }>('/api/auth/verify-otp', { email, otp });

export interface RegisterPayload {
  email:      string;
  password:   string;
  brand_name: string;
  plan_type:  PlanType;
}

export const register = (payload: RegisterPayload) =>
  api.post<{ token: string; user: User }>('/api/auth/register', payload);

/** Queue lock: callbacks the caller holds whose date has passed (live + lost
 *  queues). While any remain, her «جديد» / «مراجعة جديدة» / «لا يرد» orders
 *  are locked server-side (409 OVERDUE_CALLBACKS). Admins / Team Leaders: exempt. */
export interface CallbackGate {
  exempt:  boolean;
  overdue: { id: number; date: string; lost: boolean }[];
}

/** Paginated response shape from GET /api/orders when `limit` is passed. */
export interface PaginatedOrders {
  orders:     Order[];
  nextCursor: string | null;
  hasMore:    boolean;
  /* Only with `pinDue` on page 1, for agents (own-queue callers): every due
     callback she holds in this queue + the queue-lock state. */
  pinned?:       Order[];
  callbackGate?: CallbackGate;
  /* Page 1 only: order count per full ProductName in the SAME scope as the
     list (tab / agent / dates / search) but every product — feeds the
     product-filter pills so each shows its true count, not just loaded rows. */
  productCounts?: { name: string; n: number }[];
  /* Page 1 only: products with an order in the last 7 days in the caller's
     scope (+ their latest order time) — the only ones the filter pills show. */
  activeProducts?: { name: string; last_at: string }[];
}

/** Server-side filters shared by getOrders and getOrderStats. Every field is
 *  optional — omitted fields don't constrain the query. The cursor a page
 *  returns is only valid for the exact filter set that produced it. */
export interface OrderListQuery {
  lost?:      boolean;
  limit:      number;
  cursor?:    string | null;
  search?:    string;   // name / phone / order id / Bosta tracking code
  status?:    string;   // exact status (btrim'd server-side)
  agent?:     string;   // AssignedTo email — admins only (agents are fenced server-side)
  product?:   string;   // short product name → ILIKE containment on ProductName
  dateFrom?:  string;   // YYYY-MM-DD inclusive
  dateTo?:    string;   // YYYY-MM-DD inclusive
  reconfirm?: boolean;  // due callbacks: «مؤجل» dated today or earlier (Cairo)
  resend?:    boolean;  // orders the returns team sent back (is_resend)
  pinDue?:    boolean;  // page 1 also returns `pinned` + `callbackGate` (agents only)
}

/** Fetch a page of the tenant's orders (keyset pagination + server-side
 *  filtering — see orders.js). `lost` omitted/false → LIVE confirmation queue
 *  (excludes bulk-imported lost orders); `lost: true` → ONLY the isolated lost
 *  batch (the dedicated "تأكيد الطلبات المفقودة" page). `cursor` omitted →
 *  first page.
 *
 *  DEPLOY-SKEW GUARD: a backend process that predates the pagination contract
 *  ignores `limit` and answers with the legacy bare array — every consumer
 *  reads `res.data.orders`, so that shape would break the whole dashboard
 *  until the backend is restarted. Normalise it into a single unpaginated
 *  "page" so the UI degrades gracefully instead of failing to load. */
export const getOrders = (q: OrderListQuery) =>
  api.get<PaginatedOrders | Order[]>('/api/orders', {
    params: {
      limit: q.limit,
      ...(q.lost      ? { lost: true }           : {}),
      ...(q.cursor    ? { cursor: q.cursor }     : {}),
      ...(q.search    ? { search: q.search }     : {}),
      ...(q.status    ? { status: q.status }     : {}),
      ...(q.agent     ? { agent: q.agent }       : {}),
      ...(q.product   ? { product: q.product }   : {}),
      ...(q.dateFrom  ? { dateFrom: q.dateFrom } : {}),
      ...(q.dateTo    ? { dateTo: q.dateTo }     : {}),
      ...(q.reconfirm ? { reconfirm: true }      : {}),
      ...(q.resend    ? { resend: true }         : {}),
      ...(q.pinDue    ? { pin_due: true }        : {}),
    },
  }).then((res) => {
    if (Array.isArray(res.data)) {
      res.data = { orders: res.data, nextCursor: null, hasMore: false };
    }
    return res as typeof res & { data: PaginatedOrders };
  });

/** Lightweight aggregate counters for the stat cards + filter-pill badges —
 *  computed server-side via GROUP BY over the WHOLE tenant history, so they
 *  stay exact no matter how many order rows have been paged in.
 *  - named counters + byStatus: scoped by agent/product/date (NOT status/search)
 *  - byAgent/agentTotal: whole queue, ignoring all filters (team-pill counts)
 *  - reconfirm: postponed orders due for re-confirmation within 3 days
 *  - resend / resendPending: resent orders (all) / still awaiting a call ('جديد') */
export interface OrderStats {
  total: number; new: number; confirmed: number; rejected: number;
  postponed: number; noAnswer: number; shipped: number; confirmedCumulative: number;
  shippedCumulative: number;
  reconfirm: number;
  resend: number;
  resendPending: number;
  byStatus: Record<string, number>;
  byAgent: Record<string, number>;
  agentTotal: number;
}
export const getOrderStats = (q: Pick<OrderListQuery, 'lost' | 'agent' | 'product' | 'dateFrom' | 'dateTo'>) =>
  api.get<OrderStats>('/api/orders/stats', {
    params: {
      ...(q.lost     ? { lost: true }           : {}),
      ...(q.agent    ? { agent: q.agent }       : {}),
      ...(q.product  ? { product: q.product }   : {}),
      ...(q.dateFrom ? { dateFrom: q.dateFrom } : {}),
      ...(q.dateTo   ? { dateTo: q.dateTo }     : {}),
    },
  });

/* ── Manual order creation (WhatsApp / Facebook / phone) ────────────────────── */
export interface CreateOrderPayload {
  FullName:      string;
  Phone:         string;
  Address?:      string;
  City?:         string;
  ProductName?:  string;
  sku?:          string;                 // SKU of the selected product
  ProductPrice?: string | number;        // Total / COD amount
  quantity?:     number;                  // number of units (default 1)
  chat_source?:  ChatSource | null;       // channel the moderator sourced it from
  ShippingNotes?: string | null;          // courier note → printed on the Bosta AWB (Bosta `notes`)
}

/* ── Order source (chat channel) — for moderator commission tracking ────────── */
export type ChatSource = 'messenger' | 'whatsapp' | 'instagram' | 'tiktok' | 'phone' | 'other';
export const CHAT_SOURCES: ChatSource[] = ['messenger', 'whatsapp', 'instagram', 'tiktok', 'phone', 'other'];
export const CHAT_SOURCE_LABELS: Record<ChatSource, string> = {
  messenger: 'ماسنجر',
  whatsapp:  'واتساب',
  instagram: 'إنستجرام',
  tiktok:    'تيك توك',
  phone:     'هاتف',
  other:     'أخرى',
};

export interface OrderSourceRow {
  source:    string;   // ChatSource value (or 'unset')
  total:     number;   // orders received
  confirmed: number;   // reached confirmed or beyond
  delivered: number;   // تم التوصيل — the commission driver
}
export interface OrderSourceAnalytics {
  startDate: string | null;
  endDate:   string | null;
  totals:    { total: number; confirmed: number; delivered: number };
  sources:   OrderSourceRow[];
}
/** Per-source funnel (total → confirmed → delivered), date-filtered. Admin/analytics. */
export const getOrderSourceAnalytics = (startDate?: string, endDate?: string) =>
  api.get<OrderSourceAnalytics>('/api/analytics/order-sources', {
    params: { ...(startDate ? { startDate } : {}), ...(endDate ? { endDate } : {}) },
  });

/** Create a manual order (status 'جديد', tenant-scoped). Admins + agents. */
export const createOrder = (data: CreateOrderPayload) =>
  api.post<Order>('/api/orders', data);

/** `expectedStatus` = the status this screen showed: a status change only lands
 *  while the order is still in it — otherwise 409 { code: 'STATUS_CONFLICT',
 *  error, current } with the order as it is now (another agent, a Team Leader,
 *  the WhatsApp bot got there first). */
export const updateOrder = (id: number, data: AgentUpdate | AdminUpdate, expectedStatus?: string) =>
  api.patch<Order>(`/api/orders/${id}`, data,
    expectedStatus ? { params: { expected_status: expectedStatus } } : undefined);

/** ADMIN-ONLY: update just an order's total price (the "الدفع" column). Backend
    enforces requireAdmin + positive-number validation. */
export const updateOrderPrice = (id: number, price: number) =>
  api.patch<{ id: number; ProductPrice: string; oldPrice: string | null }>(
    `/api/orders/${id}/price`, { price });

export const deleteOrder = (id: number) =>
  api.delete(`/api/orders/${id}`);

/* ── No-answer call-attempt logging (5-attempt commission rule) ─────────────── */
export interface NoAnswerAttemptResult {
  no_answer_logs:    string[];   // updated array of ISO timestamps
  count:             number;     // attempts so far
  required:          number;     // attempts needed for the commission (5)
  commissionAwarded: boolean;    // true if THIS attempt unlocked the commission
}

/** Log one call attempt for a 'لا يرد' order. Awards comm_no_answer at 5 attempts. */
export const logNoAnswerAttempt = (id: number) =>
  api.post<NoAnswerAttemptResult>(`/api/orders/${id}/no-answer-attempt`);

/** Bulk-delete orders by id. Admin only. Tenant-scoped server-side. */
export const bulkDeleteOrders = (ids: number[]) =>
  api.delete<{ message: string; deleted: number }>('/api/orders/bulk', { data: { ids } });

export const bulkTransfer = (fromAgent: string, toAgent: string) =>
  api.post<{ message: string; transferred: number }>('/api/orders/bulk-transfer', { fromAgent, toAgent });

export interface AutoDistributeResult {
  message:     string;
  distributed: number;
  agentsCount: number;
}

export interface TransferResult {
  message:     string;
  transferred: number;
  skipped?:    number;    // orders left untouched because they were already committed
  skippedIds?: number[];  // their ids — so the UI never optimistically reassigns them
  targetEmail: string;
}

/* ── Flexible order distribution (equal or custom %) ─────────────────────────── */
export interface DistributionAllocation {
  agentId:    number;
  percentage: number;   // 0–100; for custom mode the set must sum to exactly 100
}

export interface DistributeResult {
  message:     string;
  distributed: number;
  mode:        'equal' | 'custom';
  breakdown:   { email: string; count: number }[];
}

/**
 * Distribute all 'جديد' orders across agents. The backend owns the exact math
 * (largest-remainder), so counts always sum precisely to the order total.
 *   • Equal  → distributeOrders('equal')
 *   • Custom → distributeOrders('custom', [{ agentId, percentage }, …])
 * Admin only.
 */
export const distributeOrders = (
  mode: 'equal' | 'custom',
  allocations?: DistributionAllocation[],
) =>
  api.post<DistributeResult>('/api/orders/distribute', { mode, allocations });

/** Distribute all unassigned 'جديد' orders evenly across present agents.
 *  `lost: true` scopes the round-robin to the isolated lost-order queue ONLY
 *  (the dedicated "تأكيد الطلبات المفقودة" page); omitted/false → live queue only. */
export const autoDistributeOrders = (lost = false) =>
  api.post<AutoDistributeResult>('/api/orders/auto-distribute', lost ? { lost: true } : {});

/** Transfer specific orders to a target agent (by their DB user id). */
export const transferOrders = (orderIds: number[], targetAgentId: number) =>
  api.post<TransferResult>('/api/orders/transfer', { orderIds, targetAgentId });

/* «توزيع بالأعداد» — split the «لا يرد» orders of the current filter by exact
   counts; an order never goes back to the girl (person) holding it. */
export interface SplitFilters {
  status?: string; dateFrom?: string; dateTo?: string; product?: string; agent?: string; search?: string; lost?: boolean;
}
export interface SplitAgent {
  id: string; name: string; email: string; track: string | null; is_absent: boolean;
  person: string; person_name: string; held: number;
}
export interface SplitPlanRow { id: string; name: string; count: number; from: Record<string, number> }
export interface SplitResult {
  dryRun: boolean;
  total?: number;
  other_status?: number;
  statuses?: string[];
  holders?: { key: string; name: string; count: number }[];
  agents?: SplitAgent[];
  count?: number;
  plan?: SplitPlanRow[];
  moved?: number;
  raced?: number;
}
export const splitOrders = (body: {
  filters: SplitFilters; count?: number; newest?: boolean;
  allocations?: { agentId: string; count: number }[]; dryRun: boolean;
}) => api.post<SplitResult>('/api/orders/split', body);

export interface InventoryItem {
  id: number;
  ProductName: string;
  StockQuantity: number;
  updatedAt: string;
}

export const getInventory = () =>
  api.get<InventoryItem[]>('/api/inventory');

/* ── In-transit inventory summary — stock currently with the courier ────────── */
export interface InTransitRow {
  product: string;
  count:   number;   // units in transit (Σ quantity) for this product
  orders:  number;   // number of orders
}
export interface InTransitSummary {
  status:       string;
  total_orders: number;
  total_units:  number;
  breakdown:    InTransitRow[];
}
/** Admin-only: aggregate of live Bosta 'قيد التنفيذ' parcels grouped by product. */
export const getInTransitInventory = () =>
  api.get<InTransitSummary>('/api/inventory/in-transit');

/* Full order rows for the in-transit orders page. */
export interface InTransitOrderRow {
  id:              number;
  customer_name:   string;
  phone:           string;
  product_name:    string | null;
  quantity:        number;
  tracking_number: string | null;
  status:          string;
  created_at:      string;
}
export interface InTransitDetailsResponse {
  total_orders: number;                 // Bosta's authoritative count (e.g. 298)
  matched:      number;                 // local rows resolved from those trackings
  orders:       InTransitOrderRow[];
  cached?:      boolean;
}
/** Admin-only: the full order rows behind the in-transit summary (shares cache). */
export const getInTransitDetails = () =>
  api.get<InTransitDetailsResponse>('/api/inventory/in-transit/details');

/* ── Incoming Returns forecast (المرتجعات القادمة) — Bosta return-leg parcels
   not yet received in the warehouse, per product, by expected arrival day. */
export interface IncomingReturnArrival {
  date:  string | null;   // 'YYYY-MM-DD' (Cairo) — Bosta's expected date; null = unknown
  units: number;
}
export interface IncomingReturnProduct {
  key:           string;
  name:          string;
  sku:           string | null;
  source:        'orders' | 'bosta';   // 'bosta' = parcel not in local orders; label from Bosta
  current_stock: number | null;        // products.stock_quantity (can be negative); null = not in catalogue
  total_units:   number;
  parcels:       number;
  arrivals:      IncomingReturnArrival[];   // ascending by date, unknown last
}
export interface IncomingReturnsResponse {
  source:     'bosta';
  today:      string;   // Cairo 'YYYY-MM-DD' — reference for "today / tomorrow / overdue"
  fetched_at: string;
  cached:     boolean;
  totals: {
    parcels: number; units: number; products: number;
    bosta_parcels: number;
    received_excluded: number;   // Bosta still lists them, warehouse already logged them
    unmatched_parcels: number;
  };
  products: IncomingReturnProduct[];
}
/** Admin-only. `fresh` forces a live Bosta pull (otherwise served from a short cache). */
export const getIncomingReturns = (fresh = false) =>
  api.get<IncomingReturnsResponse>('/api/inventory/incoming-returns', { params: fresh ? { fresh: 1 } : {} });

export const upsertInventory = (ProductName: string, StockQuantity: number) =>
  api.post<InventoryItem>('/api/inventory', { ProductName, StockQuantity });

/* ── Business Profile ───────────────────────────────────────────── */
export interface BusinessProfile {
  id:            number;
  brand_name:    string;
  contact_email: string;
  phone_number:  string;
  industry:      string;
  logo_url:      string;
  plan_type?:    PlanType;
  /** URL-safe business slug used in the public webhook URL (…/easyorder/<slug>). */
  slug?:         string;
  updated_at:    string;
}

export const getBusinessProfile = () =>
  api.get<BusinessProfile>('/api/business-profile');

/** Public API origin — used to build copyable webhook URLs for the user. */
export const API_ORIGIN = API_URL;

export const updateBusinessProfile = (id: number, data: Partial<Omit<BusinessProfile, 'id' | 'updated_at'>>) =>
  api.patch<BusinessProfile>(`/api/business-profile/${id}`, data);

/* ── Products (Inventory) ────────────────────────────────────────── */
export interface Product {
  id:             string;         // UUID
  name:           string;
  sku:            string;
  cost_price?:    number | string; // pg returns NUMERIC as string — use parseFloat(). Admin-only.
  selling_price:  number | string;
  // Admins receive the exact `stock_quantity`. Non-admins (employees) receive a
  // 3-tier `stock_status` instead; the exact number is exposed via
  // `low_stock_count` ONLY in the LOW_STOCK band (1–5 units).
  stock_quantity?:  number;
  stock_status?:    'IN_STOCK' | 'LOW_STOCK' | 'OUT_OF_STOCK';
  low_stock_count?: number | null;
  image_url:      string | null;
  aliases:        string[];        // external campaign codes that map to this product
  created_at:     string;
  /* «إيقاف المنتج» — set while the owner has stopped it (admins only receive it). */
  stopped_at?:    string | null;
}

// The create/update payload always carries the full admin-editable shape.
export type ProductPayload = {
  name:           string;
  sku:            string;
  cost_price:     number | string;
  selling_price:  number | string;
  stock_quantity: number;
  image_url:      string | null;
  aliases:        string[];
};

export const getProducts = () =>
  api.get<Product[]>('/api/products');

export const createProduct = (data: ProductPayload) =>
  api.post<Product>('/api/products', data);

export const updateProduct = (id: string, data: Partial<ProductPayload>) =>
  api.patch<Product>(`/api/products/${id}`, data);

export const deleteProduct = (id: string) =>
  api.delete(`/api/products/${id}`);

/* ── «إيقاف المنتج» (admin) ─────────────────────────────────────────
   Stop: its confirmed orders → «مغلق - لن يشحن» (agents keep commission and
   confirmation credit), open ones → «مغلق - منتج متوقف», new ones born closed
   until reopened. Reopen can restore the orders the stop closed.
   The product is named by ONE handle: an inventory productId, an orderId
   ("this order's product" — works for products not in inventory), or the
   stoppedId of a stopped non-inventory product. */
export type ProductStopSpec = { productId: string } | { orderId: number } | { stoppedId: number };
export interface ProductStopPreview {
  target:         { kind: 'inventory' | 'name'; name: string; productId: string | null; stoppedId: number | null };
  stopped:        boolean;
  stopped_at:     string | null;
  confirmed:      number;                  // → «مغلق - لن يشحن»
  open:           number;                  // → «مغلق - منتج متوقف»
  openByStatus:   Record<string, number>;
  commissionKept: number;                  // EGP the agents keep on those orders
  deposits:       { count: number; total: number };
  closedByStop:   number;                  // orders a reopen can restore
}
export interface StoppedProduct { kind: 'inventory' | 'name'; id: string; name: string; stopped_at: string }
export const getStoppedProducts = () =>
  api.get<StoppedProduct[]>('/api/products/stopped');
export const getProductStopPreview = (spec: ProductStopSpec) =>
  api.get<ProductStopPreview>('/api/products/stop/preview', { params: spec });
export const stopProduct = (spec: ProductStopSpec) =>
  api.post<{ ok: boolean; closedConfirmed: number; closedOpen: number; skipped: number }>('/api/products/stop', spec);
export const reopenProduct = (spec: ProductStopSpec, restoreOrders: boolean) =>
  api.post<{ ok: boolean; restored: number; skipped: number }>('/api/products/reopen', { ...spec, restoreOrders });

/* ── Shipping (Bosta) ────────────────────────────────────────────── */
export const getShippingPending = () =>
  api.get<{ count: number }>('/api/shipping/pending');

/**
 * Forward specific confirmed orders to Bosta ("Send What You See").
 * @param allowOpen  Allow package opening on delivery (Bosta flag).
 * @param orderIds   The exact ids of the confirmed orders to dispatch — the
 *                   rows the user has filtered/sliced in the UI. The backend
 *                   ships these verbatim (ignoring any stale tracking code so
 *                   reverted orders can be re-sent), guarded by status.
 */
export const forwardToShipping = (allowOpen: boolean, orderIds: number[], payWithPoints = false) =>
  api.post<ShippingResult>('/api/shipping/forward', { allowOpen, orderIds, payWithPoints });

/* ── Returns Log ─────────────────────────────────────────────────── */
export interface DailyReturn {
  product_name: string;
  sku:          string;
  quantity:     number;
  return_date:  string;
  note:         string | null;   // 'Reconciliation Auto-Fix' for internal stock adjustments
}

/** Fetch returns for a specific date (YYYY-MM-DD). Defaults to today on the server if omitted. */
export const getDailyReturns = (date: string) =>
  api.get<DailyReturn[]>(`/api/returns/daily?date=${date}`);

export interface ReconciliationRow {
  product_id:   string | null;   // resolved catalog product (null when unresolved)
  product_name: string;
  sku:          string;
  missing_qty:  number;
  return_date:  string;
  resolved:     boolean;   // true → mapped to a real product (recoverable top-up)
}
export interface ReconciliationReport {
  totalMissingQty:  number;
  affectedProducts: number;
  rows:             ReconciliationRow[];
}

/** Admin-only. Reports returns that were logged but never restocked (old matching bug). */
export const getReturnsReconciliation = (params: { startDate?: string; endDate?: string } = {}) => {
  const q = new URLSearchParams();
  if (params.startDate) q.set('startDate', params.startDate);
  if (params.endDate)   q.set('endDate',   params.endDate);
  const qs = q.toString();
  return api.get<ReconciliationReport>(`/api/returns/reconciliation${qs ? `?${qs}` : ''}`);
};

export interface ReconcileFixResult {
  ok:        boolean;
  corrected: number;
  newStock:  number;
  product:   string;
  message?:  string;
}

/** Admin-only. Auto-corrects one reconciliation row: tops up stock for a product/date. */
export const reconcileFix = (payload: { productId: string; returnDate?: string }) =>
  api.post<ReconcileFixResult>('/api/returns/reconcile-fix', payload);

export interface ManualReturnPayload {
  productId:  string;
  quantity:   number;
  returnDate: string;   // YYYY-MM-DD
}

export interface ManualReturnResult {
  message:  string;
  product:  string;
  newStock: number;
}

/** Log a manual (backfill) return. Admin only. */
export const postManualReturn = (data: ManualReturnPayload) =>
  api.post<ManualReturnResult>('/api/returns/manual', data);

/* ── Bosta returns sync (backfill physically-returned orders) ─────── */
export interface SyncReturnsResult {
  message:      string;
  mode:         'explicit' | 'auto' | 'date';
  date:         string | null;
  scanned:      number;
  matchedLocal: number;
  processed:    number;   // orders newly status→returned + logged
  restocked:    number;   // of those, how many incremented product stock
  notFound:     string[]; // Bosta tracking numbers with no local order
  details:      unknown[];
}

/** Sync physically-returned Bosta orders. Pass { date:'YYYY-MM-DD' } to sync one
    day, { trackingNumbers:[…] } for specific ones, or {} for a full sweep. Admin only. */
export const syncBostaReturns = (payload: { date?: string; trackingNumbers?: string[] } = {}) =>
  api.post<SyncReturnsResult>('/api/bosta/sync-returns', payload);

/* ── Purchase Batches (Supply / WAC) ─────────────────────────────── */
export interface PurchasePayload {
  productId:    string;    // products.id (UUID)
  quantity:     number;    // incoming units (integer > 0)
  unitCost:     number;    // cost per incoming unit (EGP)
  purchaseDate?: string;   // YYYY-MM-DD — defaults to today on the server
}

export interface PurchaseResult {
  message:       string;
  product:       Product;   // updated product row (new WAC in cost_price)
  previousCost:  number;
  newCost:       number;    // new WAC cost_price after the batch
  addedQuantity: number;
  newStock:      number;
}

/** Record a supply batch and recompute WAC. Admin only. */
export const postPurchase = (data: PurchasePayload) =>
  api.post<PurchaseResult>('/api/products/purchases', data);

/* ── Staff Management ────────────────────────────────────────────── */
export interface StaffMember {
  id:              number;
  name:            string;
  email:           string;
  role:            UserRole;               // primary role (admin-wins priority) — kept for back-compat
  roles?:          UserRole[];             // all roles the user holds (source of truth)
  is_active:       boolean;
  is_absent:       boolean;
  permissions:     string[];
  commission_rate: number;       // legacy single-rate (kept for backward compat)
  comm_confirmed:  number;       // payout per confirmed order
  comm_delivered:  number;       // bonus per delivered order
  comm_rejected:   number;       // payout per rejected order
  comm_no_answer:  number;       // payout per no-answer / postponed order
  /** Delivery-bonus plan start (ISO); null = the plan is off for this agent. */
  delivery_bonus_since?: string | null;
  distribution_percentage?: number;  // saved auto-distribution weight (%)
  allowed_products?: string[];       // product-routing restriction ([] = all products)
  last_active_at?: string | null;    // presence heartbeat timestamp (ISO)
  referral_code?:  string | null;    // media-buyer UTM/Sub-ID (agency model)
  created_at:      string;
}

export interface CreateStaffPayload {
  name?:            string;
  email:            string;
  password:         string;
  role?:            UserRole;      // legacy single role; prefer `roles`
  roles?:           UserRole[];    // multi-role assignment (source of truth)
  permissions?:     string[];
  commission_rate?: number;
  comm_confirmed?:  number;
  comm_delivered?:  number;
  comm_rejected?:   number;
  comm_no_answer?:  number;
  allowed_products?: string[];   // product-routing restriction ([] = all)
  /* Agency model (media_buyer only): referral code + assigned ad-account ids. */
  referral_code?:   string | null;
  ad_account_ids?:  number[];
}

export interface UpdateStaffPayload {
  name?:            string;
  email?:           string;
  password?:        string;
  role?:            UserRole;      // legacy single role; prefer `roles`
  roles?:           UserRole[];    // multi-role assignment (source of truth)
  is_active?:       boolean;
  permissions?:     string[];
  commission_rate?: number;
  comm_confirmed?:  number;
  comm_delivered?:  number;
  comm_rejected?:   number;
  comm_no_answer?:  number;
  allowed_products?: string[];   // product-routing restriction ([] = all)
  /* Agency model (media_buyer only): referral code + assigned ad-account ids. */
  referral_code?:   string | null;
  ad_account_ids?:  number[];
}

export interface ToggleAttendanceResult {
  user:               StaffMember;
  redistributed:      number;
  presentAgentsCount: number;
}

export const getStaff = () =>
  api.get<StaffMember[]>('/api/staff');

export const createStaff = (data: CreateStaffPayload) =>
  api.post<StaffMember>('/api/staff', data);

export const updateStaff = (id: number, data: UpdateStaffPayload) =>
  api.patch<StaffMember>(`/api/staff/${id}`, data);

export const toggleAttendance = (id: number, isAbsent: boolean) =>
  api.post<ToggleAttendanceResult>(`/api/staff/${id}/toggle-attendance`, { isAbsent });

/** Presence heartbeat — stamps the current user's last_active_at = NOW().
    Pinged on an interval while logged in. Any role. */
export const sendHeartbeat = async () => {
  const sentAt = Date.now();
  const res = await api.post<{ ok: boolean; at: string }>('/api/staff/heartbeat');
  /* The reply carries the server's time — it corrects a wrong phone clock
     for every on-screen timer (lib/serverClock.ts). */
  noteServerTime(res.data?.at, sentAt, Date.now());
  return res;
};

/** Persist per-agent auto-distribution weights (%). Drives weighted round-robin
    assignment of incoming EasyOrder webhook orders. Admin only. */
export const saveDistributionConfig = (allocations: DistributionAllocation[]) =>
  api.post<{ message: string; agents: StaffMember[] }>(
    '/api/staff/distribution',
    { allocations },
  );

/** Delete a staff member. Admin only. Server protects self + founding admin. */
export const deleteStaff = (id: number) =>
  api.delete<{ message: string; id: string }>(`/api/staff/${id}`);

/* ── Purchase History ────────────────────────────────────────────── */
export interface PurchaseHistoryItem {
  id:            number;
  product_name:  string;
  sku:           string;
  quantity:      number;
  cost_price:    number | string;   // pg NUMERIC → string; use parseFloat()
  purchase_date: string;            // YYYY-MM-DD
  created_at:    string;
}

/** Fetch all supply batches (newest first). Admin only. */
export const getPurchaseHistory = () =>
  api.get<PurchaseHistoryItem[]>('/api/products/purchases');

/* ── Team Analytics ──────────────────────────────────────────────── */
export interface AgentAnalytics {
  agent_id:         number;
  agent_name:       string;
  agent_email:      string;
  is_active:        boolean;

  /** Granular commission matrix (pg NUMERIC → string; use parseFloat()) */
  comm_confirmed:   number | string;
  comm_delivered:   number | string;
  comm_rejected:    number | string;
  comm_no_answer:   number | string;

  /** Delivery-bonus plan start (ISO); null = off. */
  delivery_bonus_since?: string | null;

  total_assigned:   number;

  status_new:       number;
  status_no_answer:  number;   // لا يرد only
  status_postponed:  number;   // مؤجل only
  status_cancelled:  number;
  status_confirmed: number;
  status_delivered: number;
  status_returned:  number;

  /** Forward-pipeline orders (تم الشحن/تم التأكيد) older than 10 days — stuck
   *  "ghosts" (missed webhook or never dispatched), not genuine in-transit.
   *  pg COUNT → string; use toN(). */
  stale_in_transit?: number | string;

  /** Non-Delivery Rate = returned / (delivered + returned) × 100.
   *  Null when the agent has no post-delivery data for the period.  */
  ndr_pct:          string | null;

  /** (confirmed × comm_confirmed) + (delivered × comm_delivered) + (rejected × comm_rejected)
   *  — PERIOD earnings: respects the active date filter. */
  earned_commission: string | number;

  /* ── Employee Ledger (all-time GLOBAL balance, ignores the date filter) ──
     lifetime_commission = same formula over ALL orders;
     total_paid          = Σ logged payouts;
     outstanding_balance = lifetime_commission − total_paid (what is owed now). */
  lifetime_commission?: number;
  total_paid?:          number;
  outstanding_balance?: number;
}

export interface EmployeePayout {
  id:         number;
  amount:     number;
  note:       string | null;
  paid_by?:   string | null;
  paid_at:    string;
  created_at: string;
}

export interface EmployeeLedger {
  employee:            string;
  lifetime_commission: number;
  total_paid:          number;
  outstanding_balance: number;
  payouts:             EmployeePayout[];
}

function buildAnalyticsQS(startDate?: string, endDate?: string, product?: string, mediaBuyer?: string) {
  const qs = new URLSearchParams();
  if (startDate) qs.set('startDate', startDate);
  if (endDate)   qs.set('endDate',   endDate);
  /* Product filter — the dropdown's selected product NAME. 'كل المنتجات' / empty
     means "all", so we omit it (backend treats absence as no filter). */
  if (product && product !== 'كل المنتجات') qs.set('product', product);
  /* Media-Buyer impersonation (admin only) — the selected buyer's user id. Empty
     means "all buyers"; the backend ignores it for non-admins (strict self-scope). */
  if (mediaBuyer) qs.set('mediaBuyer', mediaBuyer);
  const q = qs.toString();
  return q ? `?${q}` : '';
}

/**
 * Fetch per-agent performance aggregation for the given date range.
 * Admin only — server enforces 403 for non-admins.
 */
export const getAgentAnalytics = (startDate?: string, endDate?: string) =>
  api.get<AgentAnalytics[]>(`/api/analytics/agents${buildAnalyticsQS(startDate, endDate)}`);

/* ── Employee Ledger / payouts (admin) ───────────────────────────────────── */
/** Full payout history + current global balance for one employee. */
export const getEmployeePayouts = (id: string | number) =>
  api.get<EmployeeLedger>(`/api/staff/${id}/payouts`);

/** Log a cash settlement against an employee's earned commission.
 *  Server validates 0 < amount ≤ current outstanding balance. */
export const createEmployeePayout = (id: string | number, amount: number, note?: string) =>
  api.post<{
    message:             string;
    payout:              EmployeePayout;
    lifetime_commission: number;
    total_paid:          number;
    outstanding_balance: number;
  }>(`/api/staff/${id}/payout`, { amount, note });

/* ── Dashboard Financial Overview (legacy — kept for backward compat) ── */
export interface DashboardOverview {
  total_expenses:        number;
  total_sales_delivered: number;
  net_profit:            number;
}

export const getDashboardOverview = (startDate?: string, endDate?: string) =>
  api.get<DashboardOverview>(`/api/analytics/overview${buildAnalyticsQS(startDate, endDate)}`);

/* ── Unified Dashboard Stats (new) ──────────────────────────────────── */

export interface DashboardOverviewStats {
  /** Authoritative Total Orders — a direct COUNT of the internal `orders` table for
   *  the selected date range (includes manual orders; NOT pixel-dependent). */
  total_orders:    number;
  /** Meta-reported purchases (SUM of meta_purchases where meta_sync=true). Used ONLY
   *  for ad-efficiency metrics (CPP/CPA) — never the Total Orders KPI. */
  meta_orders?:    number;
  /** Orders that reached تم التأكيد or beyond. */
  total_confirmed: number;
  /** Orders in status تم التوصيل. */
  total_delivered: number;
  /** Orders in status تم الرفض. */
  total_rejected:  number;
  /** Orders returned (جاري الإعادة + تم الإرجاع). */
  total_returned:  number;
  /** Orders still pending (جديد + لا يرد). */
  total_pending:   number;
  /** Sum of ProductPrice for delivered orders. */
  total_revenue:   number;
  /** Money paid back after delivery on these orders (placement-day cohort). */
  total_refunds?:  number;
  /** Delivered orders in the window with at least one refund. */
  refunded_orders?: number;
  /** Logistics pipeline (LIVE snapshot, not date-bound): forward-moving orders
   *  physically in Bosta toward the customer (Status = 'تم الشحن'). */
  in_transit_count?: number;
  /** Expected COD (price − deposit) for those in-transit orders — cash on the road. */
  outstanding_cash?: number;
  /** Sum of ALL expense rows in the date range. */
  total_expenses:  number;
  /** Sum of Meta-synced expense rows only. */
  meta_spend:      number;
  /** TRUE-net-profit operating expenses from the treasury ledger (commissions,
   *  shipping, packaging, fixed/SaaS) — ad spend excluded to avoid double count.
   *  Business-wide total. */
  operating_expenses?: number;
  /** Per-source OPEX breakdown for the cost-stack tooltip. */
  opex_breakdown?:     { source: string; label: string; amount: number }[];
  /** Path A+ split inputs. commissions_total is attributed EXACTLY per product
   *  via opex_commission_by_product; shared_total is split by delivered-order
   *  count on the client. */
  opex_commissions_total?:     number;
  opex_shared_total?:          number;
  opex_commission_by_product?: Record<string, number>;
}

export interface DailyChartStat {
  /** YYYY-MM-DD in Egypt local time. */
  date:       string;
  /** Meta-reported purchases for this date (authoritative order count). */
  orders:     number;
  /** ERP-internal order count for this date (used for pixel efficiency). */
  erp_orders?: number;
  confirmed:  number;
  delivered:  number;
  /** Sum of ProductPrice for delivered orders on this day. */
  revenue:    number;
  /** Refunds paid after delivery on this day's orders (whenever paid). */
  refunds?:   number;
  /** Sum of Meta expense rows for this date. */
  ads_spend:  number;
}

export interface GovernorateStats {
  governorate:  string;
  total_orders: number;
  confirmed:    number;
  delivered:    number;
  returned:     number;
  /** Sum of ProductPrice for delivered orders in this governorate. */
  revenue:      number;
}

export interface RejectionReason {
  reason: string;
  count:  number;
}

/* ── External Affiliate Networks (affiliate plan exclusive) ───────────────── */
export interface ExternalNetworkStat {
  /** True when this network has saved credentials for the tenant. */
  connected:     boolean;
  revenue:       number;
  orders:        number;
  /** Absolute confirmed-order count (derived from confirmedRate). */
  confirmed:     number;
  /** Absolute delivered-order count (derived from deliveredRate). */
  delivered:     number;
  /** Confirmation percentage (0–100). */
  confirmedRate: number;
  /** Delivery percentage (0–100). */
  deliveredRate: number;
  /** Rejected/returned order count (Safqa: returned1/2, declined, ask_to_return…). */
  returned?:     number;
  /** Affiliate commission/profits — Safqa = Σ `total` of delivered orders. */
  commission?:   number;
  /** Non-Delivery Rate = returned ÷ (delivered + returned) × 100. */
  ndr?:          number;
  /** True when the live API call failed (numbers degraded to zero). */
  error?:        boolean;

  /* ── 20-metric affiliate dashboard contract (Safqa) ─────────────────────
     All "profit" fields are Σ Safqa `total` over the relevant status bucket.
     Money rounded to whole EGP; CPP/MAX CPP/AVG PROFIT to 2 decimals; rates %. */
  /** PROFIT — Σ total of ALL orders. */
  profit?:               number;
  /** PROFIT (CONFIRMED) — Σ total of confirmed (incl. delivered) orders. */
  profitConfirmed?:      number;
  /** PROFIT (DELIVERED) — Σ total of delivered orders. */
  profitDelivered?:      number;
  /** ORDERS (IN PROGRESS) — confirmed − delivered − returned. */
  inProgressOrders?:     number;
  /** PENDING CONFIRMATION — status_class = 'pending'. */
  pending?:              number;
  /** معلق مؤقتاً (On Hold) — raw status = 'holding'. */
  onHold?:               number;
  /** PROFIT (IN PROGRESS) — Σ total of confirmed-not-delivered orders. */
  profitInProgress?:     number;
  /** CR — confirmation rate % (confirmed ÷ orders × 100). */
  cr?:                   number;
  /** DR — delivery rate % (100 − NDR). */
  dr?:                   number;
  /** F.B (IN PROGRESS) — Future Balance = profitInProgress × DR. */
  futureBalance?:        number;
  /** AVG PROFIT — profitDelivered ÷ delivered. */
  avgProfit?:            number;
  /** MAX CPP — max allowable cost-per-purchase = avgProfit × DR. */
  maxCpp?:               number;
  /** ADS — total Meta ad spend (expenses.meta_sync). */
  ads?:                  number;
  /** CPP — ads ÷ orders. */
  cpp?:                  number;
  /** NET PROFIT — profitDelivered − ads. */
  netProfit?:            number;
  /** FORECASTED NET PROFIT — netProfit + Future Balance. */
  forecastedNetProfit?:  number;
}

export interface ExternalStats {
  /** True when at least one external network is connected for this tenant. */
  enabled:       boolean;
  taagerRevenue: number;
  safqaRevenue:  number;
  /** taagerRevenue + safqaRevenue */
  totalRevenue:  number;
  /** taager.orders + safqa.orders */
  totalOrders:   number;
  taager:        ExternalNetworkStat;
  safqa:         ExternalNetworkStat;
}

export interface DashboardStats {
  overview:           DashboardOverviewStats;
  daily_chart_stats:  DailyChartStat[];
  governorates_stats: GovernorateStats[];
  rejection_reasons:  RejectionReason[];
  /** Present only for affiliate-plan tenants with connected networks (mock for now). */
  externalStats?:     ExternalStats;
}

/**
 * Fetch the unified analytics dashboard payload.
 * Returns overview, daily chart, governorates breakdown, and rejection reasons
 * — all strictly filtered by the given date range.
 * Admin only.
 */
export const getDashboardStats = (startDate?: string, endDate?: string, product?: string, mediaBuyer?: string) =>
  api.get<DashboardStats>(`/api/analytics/dashboard${buildAnalyticsQS(startDate, endDate, product, mediaBuyer)}`);

/* ── Team Management (Agency model) ──────────────────────────────────────────
   The media buyers in the tenant, for the admin's "filter by buyer" dropdown.
   Admin only (the backend 403s everyone else). */
export interface MediaBuyer {
  id:             string;
  name:           string;
  email:          string;
  referral_code:  string | null;
  ad_account_ids: string[];
}
export const getMediaBuyers = () =>
  api.get<MediaBuyer[]>('/api/analytics/media-buyers');

/* ── Product Profitability ───────────────────────────────────────── */
export interface ProductProfitability {
  product_id:          string;
  product_name:        string;
  sku:                 string;
  cost_price:          number;
  /** Delivered orders count matched via orders.sku = products.sku. */
  units_delivered:     number;
  /** Orders actually shipped to the courier (تم الشحن/تم التوصيل/جاري الإعادة/تم الإرجاع).
   *  The Delivery-Rate denominator — excludes confirmed-not-shipped & new orders. */
  units_shipped:       number;
  /** Product Delivery Rate = units_delivered ÷ units_shipped × 100 (0 when none shipped). */
  delivery_rate:       number;
  /** Authoritative DB order count for this product — a COUNT of the internal
   *  orders table (ALL statuses) for the selected date range. Matches the
   *  dashboard total_orders source; NOT the Meta pixel count. */
  total_orders:        number;
  /** Confirmed-and-beyond order count (CR numerator) for this product. */
  confirmed_orders?:   number;
  /** ERP-internal confirmed order count (alias of confirmed_orders) — kept for
   *  the pixel-efficiency calc: erp_orders / meta_orders × 100. */
  erp_orders?:         number;
  /** Sum of ProductPrice for delivered orders. */
  delivered_revenue:   number;
  /** Sum of Meta-synced expense rows whose sku matches this product. */
  attributed_ad_spend: number;
  /** cost_price × units_delivered */
  cogs:                number;
  /** Cost of units that came back to the shelf after delivery (already
   *  subtracted from `cogs`). */
  cogs_recovered?:     number;
  /** Money paid back to customers after delivery (on the orders' own day). */
  refunds?:            number;
  /** Delivered orders of this product with at least one refund. */
  refunded_orders?:    number;
  /** Exact per-AWB Bosta shipping (Σ orders.actual_shipping_fee) for delivered
   *  orders — the real shipping cost folded into this product's margin.
   *  Includes return pickups / exchanges (return_shipping_cost). */
  shipping_cost?:      number;
  /** Of shipping_cost: Bosta pickup / exchange fees net of COD collected. */
  return_shipping_cost?: number;
  /** Path A+ OPEX allocated to this product (exact commission + shared OPEX split
   *  by delivered-order count) — folded into net_profit, mirroring the dashboard. */
  opex_allocated?:     number;
  /** Affiliate only: Actual CPP = attributed ad spend ÷ total orders. */
  actual_cpp?:         number;
  /** Affiliate only: MAX CPP (break-even) = avg commission × CR × DR. */
  max_cpp?:            number;
  /** delivered_revenue − refunds − cogs − attributed_ad_spend − shipping_cost − opex_allocated.
   *  Matches the top KPI Net Profit card for the same product/date range. */
  net_profit:          number;
  /** Affiliate only: Σ commission of confirmed-not-delivered orders (in-pipeline). */
  profit_in_progress?: number;
  /** Affiliate only: Future Balance = profit_in_progress × DR (expected to convert). */
  future_balance?:     number;
  /** Affiliate only: Forecasted Net = net_profit + future_balance. */
  forecasted_net?:     number;
  /** attributed_ad_spend / total_orders  (null when no Meta orders) */
  cpa:                 number | null;
  /** Meta-reported purchase conversions (same as total_orders — kept for compat). */
  meta_orders:         number;
}

/**
 * Fetch per-product profitability metrics for the given date range.
 * Matches orders and ad spend via product SKU.  Admin only.
 */
export const getProductsProfitability = (startDate?: string, endDate?: string, product?: string, mediaBuyer?: string) =>
  api.get<ProductProfitability[]>(
    `/api/analytics/products-profitability${buildAnalyticsQS(startDate, endDate, product, mediaBuyer)}`
  );

/* «تيستات / صرف غير مربوط بمنتج» — Meta spend with no product SKU (counted in the
   total ad spend, in no product). Same range / buyer scope as the dashboard. */
export interface UnassignedSpendCampaign { name: string; spend: number; days: number; first_day: string; last_day: string }
export interface UnassignedSpendResponse { total: number; campaigns: UnassignedSpendCampaign[] }
export const getUnassignedSpend = (startDate?: string, endDate?: string, mediaBuyer?: string) =>
  api.get<UnassignedSpendResponse>(`/api/analytics/unassigned-spend${buildAnalyticsQS(startDate, endDate, undefined, mediaBuyer)}`);

/* ── Delivered Orders (detailed list, grouped by delivery day) ──────────── */
export interface DeliveredOrderRow {
  id:           number;
  name:         string;
  phone:        string;
  product:      string;
  /** Egypt-local delivery datetime, 'YYYY-MM-DD HH:MM'. */
  delivered_at: string;
  /** Order value (ProductPrice) in EGP. */
  value:        number;
}
export interface DeliveredDay {
  date:        string;   // YYYY-MM-DD (Egypt-local delivery day)
  count:       number;
  day_revenue: number;
  orders:      DeliveredOrderRow[];
}
export interface DeliveredOrdersResponse {
  total: number;
  days:  DeliveredDay[];
}

/**
 * Fetch the detailed list of DELIVERED orders, grouped by actual delivery day
 * (delivered_at), optionally scoped to a product. Admin + Media Buyer.
 */
export const getDeliveredOrders = (startDate?: string, endDate?: string, product?: string, mediaBuyer?: string) =>
  api.get<DeliveredOrdersResponse>(
    `/api/analytics/delivered-orders${buildAnalyticsQS(startDate, endDate, product, mediaBuyer)}`
  );

/**
 * Fetch the requesting user's own performance for the given date range.
 * Available to all authenticated users.
 */
export const getMyPerformance = (startDate?: string, endDate?: string) =>
  api.get<AgentAnalytics>(`/api/analytics/my-performance${buildAnalyticsQS(startDate, endDate)}`);

/* ── Delivery-bonus plan ───────────────────────────────────────────────────────
   Agents the owner switches on earn confirmation × pieces, plus a bonus per
   piece when the order is delivered — only on orders confirmed after the switch. */
export type DeliveryBonusGroup = 'delivered' | 'returned' | 'pending' | 'cancelled';

export interface DeliveryBonusRow {
  id:            number;
  customer:      string | null;
  phone:         string | null;
  product:       string | null;
  status:        string;
  group:         DeliveryBonusGroup;
  tracking:      string | null;
  pieces:        number;          // pieces the bonus counts (order quantity)
  confirmPieces: number | null;   // pieces counted at confirmation
  bonusPerPiece: number;
  bonusFlat:     number | null;   // lost order: flat bonus for the whole order
  confirmAmount: number;          // what she got on confirmation
  bonusAmount:   number | null;   // the delivery bonus (null until delivered)
  confirmedAt:   string;
  deliveredAt:   string | null;
}

export interface DeliveryBonusResponse {
  agent:       { id: number; name: string; email: string };
  enabled:     boolean;
  since:       string | null;
  confirmRate: number;
  perPiece:    number;
  lostBonus?:  number;
  summary: {
    orders: number; delivered: number; returned: number; pending: number; cancelled: number;
    confirmEarned: number; bonusEarned: number; bonusPossible: number;
  };
  rows: DeliveryBonusRow[];
}

/** An agent's own plan list; the owner (admin) may pass `agent` (email). */
export const getDeliveryBonus = (opts: { startDate?: string; endDate?: string; agent?: string } = {}) => {
  const qs = new URLSearchParams();
  if (opts.startDate) qs.set('startDate', opts.startDate);
  if (opts.endDate)   qs.set('endDate',   opts.endDate);
  if (opts.agent)     qs.set('agent',     opts.agent);
  const q = qs.toString();
  return api.get<DeliveryBonusResponse>(`/api/analytics/delivery-bonus${q ? `?${q}` : ''}`);
};

/** Owner only: switch the plan on (starts now) or off for one agent. */
export const setDeliveryBonusPlan = (userId: number, enabled: boolean) =>
  api.post<{ id: number; email: string; delivery_bonus_since: string | null; comm_delivered: number | string }>(
    `/api/staff/${userId}/delivery-bonus`, { enabled });

/* ── In-transit drill-down (behind the 'طلبات في الطريق' card) ───────────────── */
export interface InTransitOrderDetail {
  id:              number;
  phone:           string;
  customer_name:   string | null;
  tracking_number: string | null;   // Bosta AWB — copy → cross-reference in Bosta portal
  cod:             number | string;  // pg NUMERIC → parseFloat() before math
  created_at:      string;
  shipped_at:      string | null;
}
export interface InTransitOrdersResponse {
  startDate: string | null;
  endDate:   string | null;
  count:     number;   // ALWAYS equals the dashboard's in_transit_count for the same filters
  totalCod:  number;   // ALWAYS equals outstanding_cash for the same filters
  orders:    InTransitOrderDetail[];
}
/** The exact orders behind the 'طلبات في الطريق' count — same FORWARD_PIPELINE +
 *  date/product/campaign scope as the dashboard card, so count matches perfectly. */
export const getInTransitOrders = (startDate?: string, endDate?: string, product?: string, mediaBuyer?: string) =>
  api.get<InTransitOrdersResponse>(
    `/api/analytics/in-transit-orders${buildAnalyticsQS(startDate, endDate, product, mediaBuyer)}`
  );

/* ── Generic status drill-down (Confirmed / Delivered / Returned cards) ──────── */
export interface OrdersByStatusRow extends InTransitOrderDetail {
  status?: string;   // the order's current status (shipped_at is absent here)
  /** The order price — what the revenue card sums. */
  order_value?:  number | string;
  /** Paid in advance (treasury «عربون»). */
  deposit?:      number | string;
  /** Bosta payment type when paid electronically at the door (e.g. 'flash'). */
  payment_type?: string | null;
  /** Paid electronically at the door (Bosta zeroes the cash amount for these). */
  electronic?:   number | string;
  /** Delivered, but Bosta collected less than price − deposit with no electronic payment on record. */
  cash_gap?:     number | string;
}
export interface OrdersByStatusResponse {
  startDate: string | null;
  endDate:   string | null;
  count:     number;   // ALL matching orders — matches the card's overview count (rows are capped at 1,000)
  /** Rows actually returned (≤ 1,000); totals below always cover all `count` orders. */
  shown?:    number;
  totalCod:  number;
  /** Σ order_value — equals «إجمالي الإيرادات» for the delivered card. */
  totalValue?:      number;
  totalDeposit?:    number;
  totalElectronic?: number;
  /** deposits + electronic payments. */
  totalPrepaid?:    number;
  totalCashGap?:    number;
  orders:    OrdersByStatusRow[];
}
/** Orders matching a set of statuses, with the SAME date/product/campaign/agency
 *  scope as the overview cards — so the modal count equals the card. */
export const getOrdersByStatus = (
  statuses: string[], startDate?: string, endDate?: string, product?: string, mediaBuyer?: string,
) => {
  const base = buildAnalyticsQS(startDate, endDate, product, mediaBuyer);
  const sep  = base ? '&' : '?';
  const qs   = `statuses=${encodeURIComponent(statuses.join(','))}`;
  return api.get<OrdersByStatusResponse>(`/api/analytics/orders-by-status${base}${sep}${qs}`);
};

/** Drill-down for the 'تحليل مصادر الطلبات' funnel. Replicates GET /order-sources'
 *  scope exactly (chat_source set, not lost, Egypt-local date), so a modal count
 *  equals its funnel cell. `source` omitted → all sources; `statuses` omitted →
 *  the "received" total. */
export const getSourceOrders = (
  source?: string, statuses?: string[], startDate?: string, endDate?: string,
) => {
  const qs = new URLSearchParams();
  if (startDate)          qs.set('startDate', startDate);
  if (endDate)            qs.set('endDate',   endDate);
  if (source)             qs.set('source',    source);
  if (statuses?.length)   qs.set('statuses',  statuses.join(','));
  const s = qs.toString();
  return api.get<OrdersByStatusResponse>(`/api/analytics/source-orders${s ? `?${s}` : ''}`);
};

/* ── Delayed shipments (الشحنات المتأخرة) — Bosta compensation-claim tracker ─── */
export interface DelayedOrderRow {
  id:              number;
  phone:           string;
  customer_name:   string | null;
  tracking_number:  string | null;   // Bosta AWB — copy → file a claim in Bosta
  city:             string | null;
  status:           string;
  shipped_at:       string | null;
  created_at:       string;
  is_bosta_delayed: boolean;         // Type A — Bosta's strict «متأخر» flag (delivery.isDelayed)
  overdue_by_time:  boolean;         // Type B — shipped_at more than `minDays` days ago
  days_elapsed:     number;          // days since it shipped
}
export interface DelayedOrdersResponse {
  count:   number;
  minDays: number;                                  // the time-overdue threshold (days)
  counts:  { bosta: number; overdue: number };      // per-tab totals
  orders:  DelayedOrderRow[];
}
/** In-transit parcels that are EITHER Bosta-flagged «متأخر» (Type A) OR shipped
 *  more than minDays days ago (Type B). Each row carries both booleans so the UI
 *  can split them into two tabs. Tenant/role-scoped like GET /api/orders. */
export const getDelayedShipments = () =>
  api.get<DelayedOrdersResponse>('/api/orders/delayed');

/* ── Accounting / Financial Overview ────────────────────────────── */
export interface AccountingOverview {
  /** Sum of all collected deposit amounts across every order (cash in hand). */
  total_deposits:         number;
  /** Number of orders that have a deposit > 0. */
  count_with_deposit:     number;
  /** Net COD (price − deposit) for orders in status 'تم التوصيل'.
   *  Cash the courier collected but hasn't remitted yet. */
  bosta_receivables:      number;
  /** Number of delivered orders contributing to bosta_receivables. */
  count_delivered:        number;
  /** Net COD for orders in status 'تم الشحن' — still with couriers. */
  cash_in_transit:        number;
  /** Number of in-transit orders contributing to cash_in_transit. */
  count_in_transit:       number;
  /** Gross product price sum for all delivered orders (top-line revenue). */
  total_sales_delivered:  number;
  /** Net COD for confirmed orders not yet dispatched to Bosta. */
  confirmed_pending_ship: number;
  /** Number of confirmed-but-not-shipped orders. */
  count_confirmed:        number;
  /** Sum of all logged operational expenses. */
  total_expenses:         number;
}

/** Fetch financial overview aggregates. Admin only. */
export const getAccountingOverview = () =>
  api.get<AccountingOverview>('/api/accounting/overview');

/* ── Expenses ────────────────────────────────────────────────────── */
export interface Expense {
  id:           number;
  amount:       number | string;   // pg NUMERIC → string; use parseFloat()
  category:     string;
  description:  string | null;
  expense_date: string;            // YYYY-MM-DD
  created_at:   string;
}

export interface ExpensePayload {
  amount:        number;
  category:      string;
  description?:  string;
  expense_date?: string;           // YYYY-MM-DD; defaults to today on server
}

/** Fetch all logged expenses (newest first). Admin only. */
export const getExpenses = () =>
  api.get<Expense[]>('/api/accounting/expenses');

/** Log a new expense entry. Admin only. */
export const addExpense = (data: ExpensePayload) =>
  api.post<Expense>('/api/accounting/expenses', data);

/* ── Meta Ads Integration ────────────────────────────────────────── */

export interface MetaConfig {
  /** Ad Account ID without the "act_" prefix. */
  adAccountId:  string;
  /** Partially masked token for safe display (first 6 + ••• + last 4). */
  tokenPreview: string;
  /** True when both adAccountId and accessToken are saved in settings. */
  isConfigured: boolean;
  /** Length of the stored token (so the UI can show "token configured"). */
  tokenLength:  number;
}

export interface MetaConfigPayload {
  adAccountId:  string;
  accessToken:  string;
}

export interface MetaSyncResult {
  message:              string;
  startDate:            string;   // YYYY-MM-DD
  endDate:              string;   // YYYY-MM-DD
  totalSpend:           number;   // sum of all inserted spend values
  daysInserted:         number;   // unique dates with at least one inserted row
  daysReceived:         number;   // unique dates returned by Meta API
  campaignRowsInserted: number;   // total campaign-day rows written to DB
  synced_at:            string;   // ISO timestamp
}

/** Fetch currently saved Meta credentials (token is masked). Admin only. */
export const getMetaConfig = () =>
  api.get<MetaConfig>('/api/meta/config');

/** Save (upsert) Meta ad account credentials. Admin only. */
export const saveMetaConfig = (data: MetaConfigPayload) =>
  api.post<{ message: string; adAccountId: string; tokenLength: number }>('/api/meta/config', data);

/**
 * Sync Meta Ads spend for a custom date range into the expenses table.
 * Both dates are YYYY-MM-DD. If omitted, the server defaults both to today.
 * Admin only.
 */
export const syncMetaSpend = (startDate?: string, endDate?: string) =>
  api.post<MetaSyncResult>('/api/meta/sync', { startDate, endDate });

/** Result of a token-validity probe (GET /api/meta/test-token). Always HTTP 200
    when the probe ran; `success` carries the outcome and `meta_*` the exact
    Graph error for display. */
export interface MetaTokenTestResult {
  success:        boolean;
  account_id:     number;
  ad_account_id?: string;
  account_name?:  string | null;
  token_length?:  number;
  message?:       string;   // set on success
  meta_code?:     number | null;
  meta_subcode?:  number | null;
  meta_type?:     string | null;
  meta_message?:  string | null;
  error?:         string;   // Arabic, set on failure
}

/** Probe whether an ad account's saved token is valid, before trusting the cron. */
export const testMetaToken = (accountId: number) =>
  api.get<MetaTokenTestResult>('/api/meta/test-token', { params: { account_id: accountId } });

/* ── Order verification lookup (After-Sales role — read-only, no financials) ── */
export type OrderLookupBy = 'phone' | 'order_id' | 'tracking';

export interface OrderLookupRow {
  id:              number;
  customer_name:   string;
  phone:           string;
  status:          string;
  product_name:    string | null;
  tracking_number: string | null;
  created_at:      string;
}

/** Read-only order search by customer phone, Order ID, or Bosta tracking number.
    Returns ONLY name/phone/status/product/tracking/date — never any financial
    field. Backend: GET /api/orders/lookup?q=…&by=… */
export const lookupOrders = (q: string, by: OrderLookupBy = 'phone') =>
  api.get<OrderLookupRow[]>('/api/orders/lookup', { params: { q, by } });

/* ── Multi-account Meta integration (agency mode) ────────────────────────── */

/** One Meta ad account row. Token is never exposed — only a masked preview. */
export interface MetaAccount {
  id:                  number;
  account_name:        string;
  ad_account_id:       string;   // without the "act_" prefix
  token_preview:       string;   // first 6 + ••• + last 4
  token_length:        number;
  assigned_user_id:    number | null;
  assigned_user_name:  string | null;
  assigned_user_email: string | null;
  is_active:           boolean;
  created_at:          string;
  updated_at:          string;
}

export interface CreateMetaAccountPayload {
  account_name:      string;
  ad_account_id:     string;          // numeric, no act_ prefix
  access_token:      string;
  assigned_user_id?: number | null;   // null/omit = admin / unassigned
}

export interface UpdateMetaAccountPayload {
  account_name?:     string;
  ad_account_id?:    string;
  access_token?:     string;          // omit/empty = keep existing token
  assigned_user_id?: number | null;
  is_active?:        boolean;
}

/** List all Meta ad accounts (masked tokens). Admin only. */
export const getMetaAccounts = () =>
  api.get<MetaAccount[]>('/api/meta/accounts');

/** Add a new Meta ad account. Admin only. */
export const createMetaAccount = (data: CreateMetaAccountPayload) =>
  api.post<{ message: string; id: number }>('/api/meta/accounts', data);

/** Update a Meta ad account (assign to a media buyer, toggle active, etc). Admin only. */
export const updateMetaAccount = (id: number, data: UpdateMetaAccountPayload) =>
  api.patch<{ message: string }>(`/api/meta/accounts/${id}`, data);

/** Delete a Meta ad account. Admin only. */
export const deleteMetaAccount = (id: number) =>
  api.delete<{ message: string }>(`/api/meta/accounts/${id}`);

/* ── Bosta Shipping Integration ──────────────────────────────────── */

/**
 * Shape returned by GET /api/shipping/settings/bosta.
 * Credentials are partially masked (first N chars + ****) so the UI can
 * confirm a value is configured without exposing the full secret.
 */
export interface BostaSettings {
  provider_name:    string;
  /** true when at least one row exists in shipping_settings for 'bosta' */
  configured:       boolean;
  is_active:        boolean;
  updated_at?:      string;
  /** Masked: first 6 chars + 20 stars. null when not set. */
  api_key?:         string | null;
  /** Masked: first 10 chars + 20 stars. null when not set. */
  bearer_token?:    string | null;
  /** Masked: first 4 chars + 12 stars. null when not set. */
  webhook_secret?:  string | null;
  /** Login email for dashboard auto-login — returned in full (not secret). */
  email?:           string | null;
  /** true when a login password is stored (the password itself is never returned). */
  password_set?:    boolean;
}

export interface BostaSettingsPayload {
  provider_name:    string;
  /** Pass '' to keep the existing value; pass a new value to update. */
  api_key?:         string;
  bearer_token?:    string;
  webhook_secret?:  string;
  /** Dashboard login email — powers auto-refresh of the bearer token. */
  email?:           string;
  /** Dashboard login password — stored to auto-refresh the bearer token. */
  password?:        string;
  is_active?:       boolean;
}

/** Fetch current Bosta credentials (masked). Admin only. */
export const getBostaSettings = () =>
  api.get<BostaSettings>('/api/shipping/settings/bosta');

/** Save (upsert) Bosta credentials. Admin only. */
export const saveBostaSettings = (data: BostaSettingsPayload) =>
  api.post<{ provider_name: string; is_active: boolean; updated_at: string }>(
    '/api/shipping/settings',
    data,
  );

/* ── EasyOrder integration (per-tenant) ──────────────────────────── */
export interface EasyorderSettings {
  business_id:    number;
  connected:      boolean;
  api_token:      string | null;   // masked (first 6 chars + stars), null when unset
  webhook_secret: string;          // shown in full so it can be pasted into EasyOrder
  webhook_url:    string;          // the unique URL the tenant pastes into EasyOrder
}

export interface EasyorderSettingsPayload {
  api_token?:         string;      // pass a new token to save; '' keeps existing
  regenerate_secret?: boolean;     // true → rotate the webhook secret
}

/** Get the tenant's EasyOrder settings (generates a webhook secret on first call). Admin only. */
export const getEasyorderSettings = () =>
  api.get<EasyorderSettings>('/api/integrations/easyorder');

/** Save the tenant's EasyOrder API token (and optionally rotate the secret). Admin only. */
export const saveEasyorderSettings = (data: EasyorderSettingsPayload) =>
  api.post<EasyorderSettings & { message: string }>('/api/integrations/easyorder', data);

/* ── «مفاتيح API» — read-only keys for other systems (/api/v1) ─────── */
export type ApiKeyScope = 'products' | 'summary' | 'orders';

export interface ApiKeyRow {
  id:            number;
  name:          string;
  key_hint:      string;          // e.g. scalyo_Ab12cd…wxyz — the full key is shown once only
  scopes:        ApiKeyScope[];
  created_by:    string | null;
  created_at:    string;
  last_used_at:  string | null;
  request_count: number;
  revoked_at:    string | null;
  revoked_by:    string | null;
  active:        boolean;
}

export interface ApiKeysResponse {
  base_url:            string;    // https://…/api/v1
  scopes:              ApiKeyScope[];
  max_active:          number;
  requests_per_minute: number;
  keys:                ApiKeyRow[];
}

/** List this business's API keys. Admin only. */
export const getApiKeys = () => api.get<ApiKeysResponse>('/api/api-keys');

/** Create a read-only key — the response carries the full `key` ONCE. Admin only. */
export const createApiKey = (data: { name: string; scopes: ApiKeyScope[] }) =>
  api.post<ApiKeyRow & { key: string }>('/api/api-keys', data);

/** Stop a key for good (it is kept in the list as «متوقف», never deleted). Admin only. */
export const revokeApiKey = (id: number) => api.post<ApiKeyRow>(`/api/api-keys/${id}/revoke`);

/* ── «رأس المال» — money + goods at cost (owner only) ─────────────── */
export interface CapitalItem {
  product_id: string | null;
  name:       string;
  units:      number;
  orders?:    number;
  unit_cost:  number;
  cost:       number;
  /** a below-zero product: its line cancels confirmed units that have no goods */
  negative?:  boolean;
}

export interface CapitalBucket {
  orders: number;
  units:  number;
  cost:   number;
  items:  CapitalItem[];
  stale:  { orders: number; cost: number };
  status?: string;
  oldest?: string;
  order_ids?: number[];
}

export interface CapitalResponse {
  generated_at: string;
  stale_days:   number;
  old_days:     number;
  total:        { money: number; goods: number; capital: number; complete: boolean };
  /** confirmed orders whose product is out of stock — the goods don't exist (NOT counted anywhere) */
  confirmed_unbacked: CapitalBucket;
  /** shipments / returns whose status hasn't moved for old_days (NOT counted) */
  old_shipments: { in_transit: CapitalBucket; returning: CapitalBucket };
  stock_gaps: { product_id: string; name: string; units_below_zero: number }[];
  wallet:       { ok: boolean; balance: number | null; error: string | null };
  treasury:     { balance: number; last_entry_at: string | null; entries: number };
  warehouse:    { products: number; units: number; cost: number; items: CapitalItem[];
                  missing_cost: { product_id: string; name: string; units: number }[];
                  negative: { product_id: string; name: string; units: number; unit_cost: number; cost: number; no_goods_confirmed: number; gap: number }[];
                  /** Σ stock × cost incl. negatives = the inventory page «إجمالي التكلفة» */
                  inventory_page_total: number };
  confirmed:    CapitalBucket;
  in_transit:   CapitalBucket;
  returning:    CapitalBucket & { avg_return_fee: number | null; expected_return_fees: number | null };
  other:        CapitalBucket[];
  missing_cost: { orders: { order_id: number; product: string | null; status: string }[];
                  products: { product_id: string; name: string; units: number }[] };
  history:      { day: string; capital: number; money: number; goods: number }[];
}

/** The owner's capital right now: Bosta wallet + treasury + goods at cost. Admin only. */
export const getCapital = () => api.get<CapitalResponse>('/api/capital');

/* ── «محاسبة بوسطة» — daily Bosta wallet reconciliation (owner only) ─── */
export type BostaAlertKind =
  | 'not_credited' | 'fake_delivery' | 'returned_but_delivered' | 'cod_short' | 'cod_more' | 'duplicate'
  | 'fee_math' | 'unmatched' | 'status_mismatch' | 'ledger_break' | 'cycle_mismatch' | 'cashout_skipped'
  | 'fee_size' | 'fee_zone' | 'product_size_mixed' | 'cashout_short';
export interface BostaAlert {
  id: number; kind: BostaAlertKind; severity: 'high' | 'medium' | 'low';
  order_id: number | null; tracking: string | null; expected: string | number | null; actual: string | number | null;
  details: Record<string, unknown>; first_seen: string; last_seen: string;
  resolved_at: string | null; reviewed_at: string | null; reviewed_by: string | null; review_note: string | null;
  product: string | null; order_status: string | null;
}
export interface BostaAccountingDay {
  day: string; orders: number; asked: number; credited: number; credited_orders: number;
  waiting: number; waiting_amount: number; late: number; late_amount: number; short: number; short_amount: number;
  state: 'ok' | 'waiting' | 'short' | 'late';
}
export interface BostaCashout {
  code: string; day: string; amount: number; before: number | null; after: number; transfer_fee: number;
  checked_at: string | null; checked_by: string | null;
  /** what Bosta's own schedule made due (balance at the cutoff − the transfer fee) */
  expected: number | null; diff: number | null; caught_up_on: string | null;
}
export interface BostaNextPayout {
  day: string; cutoff: string; amount: number; complete: boolean;
  cycles: { day: string; collected: number; fees: number; net: number; orders: number }[];
  packing: number; compensation: number; transfer_fee: number; carried: number;
}
export interface BostaAccountingResponse {
  month: string; from: string; to: string; today: string; months: string[];
  sync: { last_run_at: string | null; last_ok_at: string | null; last_error: string | null; running_since: string | null; last_calls: number | null } | null;
  wallet_now: { balance: number; as_of: string } | null;
  next_payout: BostaNextPayout | null;
  summary: {
    bosta: { collected: number; fees: number; kinds: Record<string, { count: number; fees: number; money: number }> };
    wallet: { opening: number | null; closing: number | null; cod_in: number; fees: number; cashouts: number; compensation: number;
              packing: number; transfer_fees: number; other: number; cashout_count: number; equation: number | null; equation_ok: boolean };
    ours: { orders: number; asked: number; credited: number; waiting: number; waiting_amount: number; late: number; late_amount: number; short_amount: number };
    fee_extra: { count: number; amount: number };
  };
  /** Bosta's base price per governorate (learned from the last 90 days), before insurance / opening / VAT */
  prices: { city: string; delivered: number | null; returned: number | null; crp: number | null; other: number[]; count: number;
            /* Bosta's written list from 13 Dec 2026 (fuel increase), before VAT */
            new_delivered?: number | null; new_returned?: number | null; new_crp?: number | null }[];
  /* shipments charged since 13 Dec 2026 vs Bosta's new list */
  price_check?: { from: string; count: number; at_list: number; below: number; above: number; old_price: number; below_sum: number; above_sum: number };
  days: BostaAccountingDay[];
  cashouts: BostaCashout[];
  alerts: BostaAlert[];
  /** the stored Bosta token's expiry (the token itself never reaches the browser) */
  token: { expires_at: string; issued_at: string | null; hours_left: number; days_left: number; expired: boolean } | null;
  reports: { month: string; generated_at: string }[];
  fixes: BostaFix[];
}
export interface BostaFix {
  id: number; alert_id: number | null; kind: 'fake_delivery' | 'price_sync'; order_id: number | null;
  before: { status?: string; price?: number; expected_cod?: number | null } | null;
  after: { status?: string; price?: number; expected_cod?: number | null } | null;
  removed: { source: string; amount: number; agent_email: string | null }[] | null;
  bosta: { state_code: number | null; state_value: string | null; hub: string | null } | null;
  fixed_by: string | null; fixed_at: string; undone_at: string | null; undone_by: string | null;
}
export interface BostaMonthReport {
  month: string; from: string; to: string; generated_at: string;
  delivered: { orders: number; asked: number; credited: number; short_amount: number; waiting_amount: number; late: number };
  bosta: { collected: number; fees: number; kinds: Record<string, { count: number; fees: number; money: number }> };
  wallet: BostaAccountingResponse['summary']['wallet'];
  cashouts: { day: string; amount: number; expected: number | null; diff: number | null; caught_up_on: string | null }[];
  open: {
    not_credited: { count: number; amount: number; list: { order_id: number; amount: number; day: string }[] };
    fake_delivery: { count: number; amount: number; list: { order_id: number; amount: number; day: string; state: string | null }[] };
    cod_cuts: { count: number; amount: number; by_you: number };
    fee_extra: { count: number; amount: number };
    cashout_short: { count: number; amount: number };
  };
  fixes: { kind: BostaFix['kind']; order_id: number | null; before: BostaFix['before']; after: BostaFix['after']; by: string | null; at: string }[];
  verdict: 'ok' | 'issues'; problems: number;
}
export const getBostaAccounting = (month?: string) =>
  api.get<BostaAccountingResponse>('/api/bosta-accounting', { params: month ? { month } : {} });
export const refreshBostaAccounting = () =>
  api.post<{ started: boolean; message: string }>('/api/bosta-accounting/refresh');
export const reviewBostaAlert = (id: number, body: { note?: string; undo?: boolean }) =>
  api.post<{ ok: true }>(`/api/bosta-accounting/alerts/${id}/review`, body);
export const checkBostaCashout = (code: string, checked: boolean) =>
  api.post<{ ok: true }>(`/api/bosta-accounting/cashouts/${encodeURIComponent(code)}/check`, { checked });
export const fixBostaAlert = (id: number) =>
  api.post<{ ok: true; status: string; note: string; restocked: boolean | null; removed: { amount: number; agent_email: string | null }[] }>(`/api/bosta-accounting/alerts/${id}/fix`);
export const syncBostaPrice = (id: number) =>
  api.post<{ ok: true; before: number; after: number }>(`/api/bosta-accounting/alerts/${id}/sync-price`);
export const undoBostaFix = (id: number) =>
  api.post<{ ok: true; price: number }>(`/api/bosta-accounting/fixes/${id}/undo`);
export const getBostaReport = (month: string) =>
  api.get<BostaMonthReport>(`/api/bosta-accounting/reports/${month}`);
export const rebuildBostaReport = (month: string) =>
  api.post<BostaMonthReport>(`/api/bosta-accounting/reports/${month}`);
export const getBostaAccountingStatus = () =>
  api.get<{ red: boolean; count: number; reasons: string[] }>('/api/bosta-accounting/status');

/* ── «الربط مع واتساب» — WhatsApp Cloud API connection (owner only) ─── */
/** What the page may know about the saved keys — never the token or the app secret themselves. */
export interface WhatsAppSettings {
  configured:       boolean;
  phone_number_id:  string | null;
  waba_id:          string | null;
  has_token:        boolean;
  token_hint:       string | null;   // "…ab12"
  has_app_secret:   boolean;
  app_secret_hint:  string | null;
  verify_token:     string | null;   // goes into Meta's webhook settings
  display_phone:    string | null;
  verified_name:    string | null;
  quality_rating:   string | null;   // GREEN | YELLOW | RED | UNKNOWN
  last_check_at:    string | null;
  last_check_error: string | null;
  last_webhook_at:  string | null;
  updated_at:       string | null;
  updated_by:       string | null;
}

export type WhatsAppMessageStatus = 'sending' | 'sent' | 'delivered' | 'read' | 'failed' | 'received';

export interface WhatsAppMessage {
  id:            number;
  order_id:      number | null;
  direction:     'out' | 'in';
  kind:          string;            // test | confirm | reminder | button | text | …
  phone:         string;            // "2010…"
  template:      string | null;
  wa_message_id: string | null;
  status:        WhatsAppMessageStatus;
  error_code:    number | null;
  error_text:    string | null;
  reply:         string | null;     // what the customer tapped / typed
  created_by:    string | null;
  created_at:    string;
  status_at:     string | null;
}

export interface WhatsAppSettingsResponse {
  settings:      WhatsAppSettings;
  webhook_url:   string;
  graph_version: string;
  test_per_hour: number;
  test_template: string;
  messages:      WhatsAppMessage[];
}

export interface WhatsAppSettingsInput {
  phone_number_id: string;
  waba_id:         string;
  access_token:    string;   // '' = keep the saved one
  app_secret:      string;   // '' = keep the saved one
}

export const getWhatsAppSettings  = () => api.get<WhatsAppSettingsResponse>('/api/whatsapp/settings');
export const saveWhatsAppSettings = (data: WhatsAppSettingsInput) =>
  api.put<WhatsAppSettingsResponse>('/api/whatsapp/settings', data);
export const checkWhatsApp        = () => api.post<{ ok: true; settings: WhatsAppSettings }>('/api/whatsapp/check');
export const sendWhatsAppTest     = (phone: string) =>
  api.post<{ ok: true; message: WhatsAppMessage }>('/api/whatsapp/test', { phone });

/* ── WhatsApp order confirmation — the automation switch + the flow diary ── */
export type WhatsAppAutoMode = 'off' | 'test' | 'on';
export interface WhatsAppFlowRow {
  order_id:         number;
  phone:            string;
  state:            'pending' | 'sending' | 'waiting' | 'released' | 'done';
  variant:          string;
  is_test:          boolean;
  kind?:            'new' | 'recontact';
  send_at:          string;
  sent_at:          string | null;
  hold_until:       string | null;
  reminders_done:   number;
  messages_sent:    number;
  customer_replied: boolean;
  released_at:      string | null;
  release_reason:   string | null;
  tag:              string | null;
  customer_text:    string | null;
  outcome:          string | null;
  last_error:       string | null;
  created_at:       string;
  order_status:     string | null;
  product:          string | null;
  holder:           string | null;
  confirmed_via:    string | null;
}
export interface WhatsAppAutoResponse {
  auto_mode:      WhatsAppAutoMode;
  test_phones:    string[];      // "2010…"
  split_test:     boolean;
  control_half?:  boolean;       // live on HALF the customers (the trial)
  live_since?:    string | null;
  live_until?:    string | null;
  configured:     boolean;
  live_mode_open: boolean;
  live_all_open?: boolean;
  daily_limit?:   { tier: string | null; meta: number; new_orders: number; recontact: number; recontact_live: number; used: number };
  rules: { hold_status: string; send_delay_min: number; send_delay_b_min: number; hold_min: number;
           reminder1_min: number; reminder2_min: number; quiet_until_hour: number };
  tags:  Record<string, string>;
  flows: WhatsAppFlowRow[];
  /** confirmed by WhatsApp and the customer wrote something — to read before shipping */
  to_review?: { order_id: number; customer_text: string; tag: string | null; outcome_at: string | null; updated_at: string; product: string | null }[];
}
export const getWhatsAppAuto  = () => api.get<WhatsAppAutoResponse>('/api/whatsapp/auto');
export const saveWhatsAppAuto = (data: { auto_mode: WhatsAppAutoMode; test_phones: string[]; split_test: boolean; control_half?: boolean }) =>
  api.put<WhatsAppAutoResponse>('/api/whatsapp/auto', data);

/* What the customer sent besides text (voice notes, pictures) — for whoever works the order. */
export interface WhatsAppMediaItem {
  id: number; kind: 'audio' | 'image' | 'video' | 'document' | 'sticker';
  mime: string | null; size: number | null; status: 'pending' | 'done' | 'failed'; created_at: string;
}
export const getWhatsAppOrderMedia = (orderId: number) =>
  api.get<{ items: WhatsAppMediaItem[] }>(`/api/whatsapp/media/order/${orderId}`);
export const getWhatsAppMediaBlob = (id: number) =>
  api.get<Blob>(`/api/whatsapp/media/${id}`, { responseType: 'blob' });

/* ── The conversation on the order: the agent answers the customer in writing ──
   Everything goes out from the one business number; only the agent holding the
   order may write (the server decides and says why not). */
export interface WhatsAppChatMessage {
  id: number; dir: 'in' | 'out'; at: string; order_id: number | null;
  type: 'text' | 'system' | 'tap' | 'reaction' | 'media' | 'other';
  text: string; status: string | null; by: string | null; tapped: string | null;
  media: { id: number; kind: WhatsAppMediaItem['kind']; status: WhatsAppMediaItem['status'] } | null;
  error?: boolean;
}
export interface WhatsAppQuickReply {
  id: number; title: string; body: string; category: string; for_tags: string[];
  product?: boolean;                 // true = shown only for the product in this order
  product_match?: string | null; sort?: number; active?: boolean; updated_by?: string | null; updated_at?: string;
}
export type WhatsAppChatWhy = 'unconfigured' | 'closed' | 'not_holder' | 'other_order' | 'window' | 'never_wrote';
export interface WhatsAppChatThread {
  order: { id: number; status: string; holder: string | null; name: string; product: string; amount: string;
    quantity: number | null; city: string; tag: string | null };
  messages: WhatsAppChatMessage[];
  window: { open: boolean; until: string | null };
  can_reply: boolean; why: WhatsAppChatWhy | null; reply_order_id: number | null;
  replies?: WhatsAppQuickReply[]; suggested?: number[]; vars?: Record<string, string>;
}
export interface WhatsAppInboxItem { order_id: number; unread: number; last_in_at: string | null; name: string; tag: string | null }
export const getWhatsAppChat = (orderId: number, opts: { seen?: boolean; light?: boolean } = {}) =>
  api.get<WhatsAppChatThread>(`/api/whatsapp/chat/${orderId}`, {
    params: { ...(opts.seen ? { seen: 1 } : {}), ...(opts.light ? { light: 1 } : {}) } });
export const sendWhatsAppChat = (orderId: number, text: string) =>
  api.post<{ message: WhatsAppChatMessage }>(`/api/whatsapp/chat/${orderId}/send`, { text });
export const getWhatsAppInbox = () => api.get<{ items: WhatsAppInboxItem[] }>('/api/whatsapp/chat/inbox');
/* the owner's own list of ready replies */
export type WhatsAppQuickReplyInput = Pick<WhatsAppQuickReply, 'title' | 'body' | 'category' | 'for_tags'> &
  { product_match?: string | null; sort?: number; active?: boolean };
export const getWhatsAppQuickReplies = () =>
  api.get<{ replies: WhatsAppQuickReply[]; tags: Record<string, string> }>('/api/whatsapp/chat/replies');
export const saveWhatsAppQuickReply = (id: number | null, body: WhatsAppQuickReplyInput) =>
  id ? api.put<{ replies: WhatsAppQuickReply[] }>(`/api/whatsapp/chat/replies/${id}`, body)
     : api.post<{ replies: WhatsAppQuickReply[] }>('/api/whatsapp/chat/replies', body);
export const deleteWhatsAppQuickReply = (id: number) =>
  api.delete<{ replies: WhatsAppQuickReply[] }>(`/api/whatsapp/chat/replies/${id}`);

/* The half-and-half trial: the WhatsApp half against the agents-only half, since the flow went live. */
export interface WhatsAppTrialGroup {
  orders: number; confirmed: number; wa_confirmed: number; rejected: number; no_answer: number; open: number;
  shipped: number; in_transit: number; delivered: number; returned: number;
}
export interface WhatsAppTrialReport {
  started: boolean; live?: boolean; control_half?: boolean; since?: string; until?: string | null;
  wa?: WhatsAppTrialGroup; control?: WhatsAppTrialGroup; no_mobile?: number;
}
export const getWhatsAppTrial = () => api.get<WhatsAppTrialReport>('/api/whatsapp/trial');

/* One message to OLD no-answer orders: count first (GET), then the owner's own click queues them (POST). */
export interface WhatsAppRecontactResults {
  total: number; queued: number; sent: number; delivered: number; read: number; failed: number; not_sent: number;
  confirmed: number; deposit: number; cancel: number; support: number; last_at: string | null;
}
export interface WhatsAppRecontactPreview {
  results:       WhatsAppRecontactResults;
  max_days_back: number;
  today:         string;                       // YYYY-MM-DD, Cairo
  from?:         string;
  to?:           string;
  status?:       'no_answer' | 'new';          // which waiting orders were counted
  quiet_until?:  string | null;                // batches wait until then (10:00) unless sent "now"
  found?:        number;                       // waiting orders in the range
  eligible?:     number;                       // customers we may message
  weak?:         number;
  by_day?:       { day: string; n: number }[];
  skipped?:      { bad_number: number; already_messaged: number; other_order: number; same_customer: number; no_amount: number; control_group?: number };
  cap?:          { limit: number; safe: number; used: number; room: number };
  max_batch?:    number;
  can_send?:     number;
}
export interface WhatsAppRecontactQueued {
  from: string; to: string; queued: number; asked: number; first_at: string; last_at: string;
  results: WhatsAppRecontactResults;
}
export type WhatsAppRecontactKind = 'no_answer' | 'new';
export const getWhatsAppRecontact = (range?: { from: string; to: string; status?: WhatsAppRecontactKind }) =>
  api.get<WhatsAppRecontactPreview>('/api/whatsapp/recontact', { params: range });
export const sendWhatsAppRecontact = (data: { from: string; to: string; count: number; status?: WhatsAppRecontactKind; send_now?: boolean }) =>
  api.post<WhatsAppRecontactQueued>('/api/whatsapp/recontact', data);

/** The returned-parcel message (backend services/whatsapp/returns.js). */
export type WhatsAppReturnsMode = 'off' | 'test' | 'on';
export interface WhatsAppReturnsRow {
  id: number; order_id: number; is_test: boolean; state: string; skip_reason: string | null; sent_at: string | null;
  answer: string | null; reason: string | null; reason_text: string | null; resent: boolean;
  name: string | null; product: string | null; order_status: string | null;
}
export interface WhatsAppReturnsReport {
  mode: WhatsAppReturnsMode;
  since: string | null;
  counts: { found: number; sent: number; waiting: number; failed: number; answered: number; resent: number; courier: number; not_needed: number; wrote: number };
  skipped: { key: string; n: number }[];
  reasons: { key: string; n: number }[];
  resend_outcome: { status: string; n: number }[];
  recent: WhatsAppReturnsRow[];
  labels: { reasons: Record<string, string>; answers: Record<string, string>; skips: Record<string, string> };
  template?: { status: string | null; category: string | null; rejected_reason: string | null } | null;
  template_problem?: string | null;
  test_phones?: string[];
}
export const getWhatsAppReturns  = () => api.get<WhatsAppReturnsReport>('/api/whatsapp/returns');
export const saveWhatsAppReturns = (mode: WhatsAppReturnsMode) => api.put<WhatsAppReturnsReport>('/api/whatsapp/returns', { mode });
export const testWhatsAppReturns = () => api.post<WhatsAppReturnsReport>('/api/whatsapp/returns/test', {});

/** One of our message templates + what Meta says about it (null = not submitted yet). */
export interface WhatsAppTemplate {
  key:      string;
  name:     string;
  title:    string;
  when:     string;
  language: string;
  category: string;
  body:     string;
  preview:  string;      // the body with example values filled in
  example:  string[];
  buttons:  string[];
  group?:   'confirm' | 'returns';   // which switch uses it
  meta:     { status: string | null; category: string | null; rejected_reason: string | null } | null;
}
export interface WhatsAppTemplatesResponse { error: string | null; templates: WhatsAppTemplate[] }
export const getWhatsAppTemplates   = () => api.get<WhatsAppTemplatesResponse>('/api/whatsapp/templates');
export const submitWhatsAppTemplate = (key: string) =>
  api.post<WhatsAppTemplatesResponse>(`/api/whatsapp/templates/${key}/submit`);

/** Is the WhatsApp account linked to our Meta app, so Meta sends us its real events? */
export interface WhatsAppAccountLink {
  linked: boolean | null;   // is OUR Meta app subscribed to the account?
  app:    string | null;    // our app's name
  apps:   string[];         // other apps subscribed to it (e.g. Meta's own test app)
  error:  string | null;
}
export const getWhatsAppAccountLink  = () => api.get<WhatsAppAccountLink>('/api/whatsapp/account-link');
export const linkWhatsAppAccount     = () => api.post<WhatsAppAccountLink>('/api/whatsapp/account-link');

/* ── Treasury ────────────────────────────────────────────────────── */
export interface TreasuryTransaction {
  id:               number;
  order_id:         number | null;
  amount:           number;
  type:             'revenue' | 'expense' | string;
  source:           string;
  description:      string | null;
  /** Set for system-posted inventory purchases (linked to a supply batch).
   *  Non-null ⇒ the row is locked (no manual edit/delete). */
  purchase_order_id?: string | null;
  transaction_date: string;   // YYYY-MM-DD
  /** «يخص شهر» ('YYYY-MM') — only on monthly / distribution categories. */
  period_month?:    string | null;
  created_at:       string;   // ISO timestamp
}

export interface TreasurySummary {
  /* ── Totals ─────────────────────────────────────────────────── */
  total_revenue:      number;
  total_expenses:     number;
  net_balance:        number;
  /** النقد الفعلي للشركة — Current Total Balance (net cash in the vault):
   *  Σ opening balances + all incomes − all expenses/payouts. */
  current_total_balance: number;
  /** Σ of all OPENING_BALANCE (seed-capital) entries. */
  opening_balance:    number;
  count:              number;
  /* ── Revenue sub-breakdown ────────────────────────────────── */
  bosta_cod_revenue:  number;   // COD collected via Bosta webhook
  deposits_revenue:   number;   // العربونات logged via order-hook
  /* ── Expense sub-breakdown ────────────────────────────────── */
  total_commissions:  number;   // staff commission expenses (all comm_* sources)
  /* ── Live from orders table (pre-hook history) ────────────── */
  deposits_live:         number;   // SUM(depositAmount) across all orders
  count_with_deposit:    number;   // orders with depositAmount > 0
  /** Net COD for orders in 'تم الشحن' — cash still with couriers.
   *  NOT included in net_balance (unrealised). */
  pending_bosta_cash: number;
}

/* ── Commissions breakdown ───────────────────────────────────────────── */
export interface CommissionBreakdownAgent {
  agent_email:    string;
  total:          number;
  comm_confirmed: number;
  comm_delivered: number;
  comm_rejected:  number;
  comm_no_answer: number;
}

export interface CommissionBreakdownDay {
  date:       string;   // YYYY-MM-DD
  date_total: number;
  agents:     CommissionBreakdownAgent[];
}

/** Fetch commission expense entries grouped by date → agent. Admin only. */
export const getCommissionsBreakdown = () =>
  api.get<CommissionBreakdownDay[]>('/api/treasury/commissions-breakdown');

/* ── Manual treasury entry ───────────────────────────────────────────── */

/** Where a category counts in profit (mirrors services/pnl.js):
 *  daily → «ربح الطلبات» on the payment day · monthly → the monthly statement
 *  in the month it belongs to · distribution → monthly statement, below
 *  operating profit · excluded → cash only (capital, stock, ads via Meta). */
export type PnlTreatment = 'daily' | 'monthly' | 'distribution' | 'excluded';

/** Known manual-entry categories (mirrors MANUAL_CATEGORIES in
 *  backend/src/services/pnl.js). The category code is stored in `source`
 *  and dictates whether the entry is income (revenue) or expense — the server
 *  derives the sign, so the client need only send the code — and where it
 *  counts in profit. */
export const MANUAL_CATEGORIES: Record<
  string,
  { type: 'revenue' | 'expense'; label: string; treatment: PnlTreatment }
> = {
  OPENING_BALANCE:               { type: 'revenue', label: 'رصيد افتتاحي',        treatment: 'excluded'     },
  OPERATIONAL_EXPENSE:           { type: 'expense', label: 'مصاريف تشغيل يومية',   treatment: 'daily'        },
  PACKAGING_COST:                { type: 'expense', label: 'تغليف',               treatment: 'daily'        },
  SHIPPING_PACKAGE_SUBSCRIPTION: { type: 'expense', label: 'باقة شحن',            treatment: 'daily'        },
  SALARIES:                      { type: 'expense', label: 'رواتب',               treatment: 'monthly'      },
  SUBSCRIPTIONS:                 { type: 'expense', label: 'اشتراكات وسيستمات',    treatment: 'monthly'      },
  FIXED_OPEX:                    { type: 'expense', label: 'مصاريف ثابتة أخرى',    treatment: 'monthly'      },
  PROFIT_DISTRIBUTION:           { type: 'expense', label: 'توزيع أرباح',          treatment: 'distribution' },
  AD_SPEND:                      { type: 'expense', label: 'مصاريف إعلانات',       treatment: 'excluded'     },
  /* Stock CapEx: deducts drawer cash but is excluded from the dashboard P&L OPEX
     (becomes COGS on delivery). */
  INVENTORY_PURCHASE:            { type: 'expense', label: 'شراء مخزون',           treatment: 'excluded'     },
};
export type ManualCategory = keyof typeof MANUAL_CATEGORIES;

/** Categories that carry «يخص شهر». */
export const usesPeriodMonth = (code: string) => {
  const t = MANUAL_CATEGORIES[code]?.treatment;
  return t === 'monthly' || t === 'distribution';
};

export interface AddTreasuryEntryPayload {
  amount:             number;
  /** Optional for known categories (server derives it); required for custom. */
  type?:              'revenue' | 'expense';
  source:             string;
  description?:       string;
  transaction_date?:  string;   // YYYY-MM-DD; defaults to today on server
  /** «يخص شهر» 'YYYY-MM' — monthly / distribution categories only
   *  (default: the payment month). Ignored for every other category. */
  period_month?:      string | null;
}

/* ── Reclassification review («مراجعة التصنيفات») ─────────────────────── */
export interface ReclassifySuggestion {
  id:                     number;
  amount:                 number;
  source:                 string;   // current (daily) category
  description:            string | null;
  transaction_date:       string;   // YYYY-MM-DD
  suggested_source:       string;
  suggested_period_month: string;   // YYYY-MM
  reason:                 string;
}
/** A past manual expense that is really a customer refund — link it to its order. */
export interface RefundCandidate {
  id:               number;
  amount:           number;
  source:           string;
  description:      string | null;
  transaction_date: string;
}
export const getReclassifySuggestions = () =>
  api.get<{ suggestions: ReclassifySuggestion[]; refund_candidates?: RefundCandidate[] }>('/api/treasury/reclassify-suggestions');
/** All-or-nothing: a 400 carries `problems` and changes nothing. */
export const applyReclassification = (items: { id: number; source: string; period_month?: string | null }[]) =>
  api.post<{ updated: number }>('/api/treasury/reclassify', { items });

/* ── Monthly statement («التقرير الشهري») ──────────────────────────────── */
export interface MonthlyStatementEntry {
  id:               number;
  transaction_date: string;
  amount:           number;
  description:      string | null;
  /** true when no «يخص شهر» was set (the payment month was used). */
  period_defaulted: boolean;
}
export interface MonthlyStatementLine {
  source:  string;
  label:   string;
  amount:  number;
  count:   number;
  entries: MonthlyStatementEntry[];
}
export interface MonthlyStatement {
  month:       string;   // YYYY-MM
  start:       string;   // YYYY-MM-DD
  end:         string;
  /** Late deliveries / late entries can still move the numbers. */
  provisional: boolean;
  final_from:  string;   // YYYY-MM-DD
  fixed:         { total: number; lines: MonthlyStatementLine[] };
  distributions: { total: number; count: number; entries: MonthlyStatementEntry[] };
  /** Daily-category rows paid this month that look like fixed costs. */
  review:        { count: number; amount: number };
}
export const getMonthlyStatement = (month?: string) =>
  api.get<MonthlyStatement>('/api/monthly-statement', { params: month ? { month } : {} });

/* ── Post-delivery refunds («رد فلوس مرتجع») — finance only ─────────────── */
export interface RefundOrder {
  id:             number;
  customer:       string | null;
  phone:          string | null;
  status:         string;
  product:        string | null;
  quantity:       number;
  price:          number;
  deposit:        number;
  tracking:       string | null;
  placed_on:      string;          // YYYY-MM-DD (Cairo) — the day the refund lands on
  delivered_on:   string | null;
  refunded_total: number;
  refunds_count:  number;
  refundable:     boolean;         // delivered
}
export interface CreateRefundPayload {
  order_id:        number;
  amount?:         number;         // omitted when linking an existing row
  refunded_on?:    string;         // YYYY-MM-DD
  note?:           string;
  request_id?:     number;         // after-sales «استرجاع» request
  treasury_tx_id?: number;         // link an EXISTING manual expense row instead of a new one
}
export interface RefundResult {
  refund: { id: number; order_id: number; refund_amount: number; refunded_on: string; treasury_tx_id: number; converted_from_source: string | null };
  order:  { id: number; product: string | null; placed_on: string };
}
export const searchRefundOrders = (q: string) =>
  api.get<{ orders: RefundOrder[] }>('/api/refunds/order-search', { params: { q } });
export const createRefund = (data: CreateRefundPayload) =>
  api.post<RefundResult>('/api/refunds', data);
/** Undo a refund, addressed by its treasury row. */
export const undoRefundByTreasury = (txId: number) =>
  api.delete<{ id: number; treasury_tx_id: number; restored_source: string | null }>(`/api/refunds/by-treasury/${txId}`);

/* ── Bosta pickups / exchanges received back (physical restock) ──────────── */
export interface PickupCandidate {
  id: number; product: string | null; quantity: number; placed_on: string; customer: string | null;
}
export interface ReturnPickup {
  id:              number;
  tracking_number: string;
  kind:            'pickup' | 'exchange';
  state_code:      number | null;
  received_at:     string | null;
  customer_phone:  string | null;
  customer_name:   string | null;
  return_desc:     string | null;
  return_qty:      number;
  forward_desc:    string | null;
  forward_qty:     number;
  pickup_fee:      number | null;
  collected_cod:   number;
  order_id:        number | null;
  link_method:     'auto' | 'manual' | null;
  linked_by:       string | null;
  restocked_at:    string | null;
  ignored_at:      string | null;
  note:            string | null;
  unit_cost:       number | null;
  details_fetched_at: string | null;
  order_product:   string | null;
  order_customer:  string | null;
  order_placed_on: string | null;
  return_product:  string | null;
  forward_product: string | null;
  candidates?:     PickupCandidate[];
}
export type PickupStatus = 'review' | 'done' | 'transit' | 'ignored' | 'all';
export interface PickupList {
  pickups: ReturnPickup[];
  counts:  { review: number; done: number; transit: number; ignored: number };
}
export const getReturnPickups = (status: PickupStatus = 'review') =>
  api.get<PickupList>('/api/return-pickups', { params: { status } });
export const linkReturnPickup = (id: number, orderId: number, forwardProductId?: string | null) =>
  api.post<{ id: number; order_id: number; applied?: boolean; reason?: string }>(
    `/api/return-pickups/${id}/link`, { order_id: orderId, forward_product_id: forwardProductId || undefined });
export const unlinkReturnPickup = (id: number) =>
  api.post<{ id: number; reversed: boolean }>(`/api/return-pickups/${id}/unlink`);
export const ignoreReturnPickup = (id: number, note?: string) =>
  api.post<{ id: number }>(`/api/return-pickups/${id}/ignore`, { note });
export const refreshReturnPickup = (id: number) =>
  api.post<{ id: number; order_id: number | null; restocked_at: string | null; note: string | null }>(
    `/api/return-pickups/${id}/refresh`);

/** A manual expense that is really a customer refund — mirrors pnl.looksLikeRefund. */
export const looksLikeRefund = (description?: string | null) => {
  const d = String(description || '');
  return /(مرتجع|مررتجع|استرجاع|استرداد)/.test(d) && !/(راتب|عمول)/.test(d);
};

/** Manually add a revenue or expense entry (order_id = NULL). Admin only. */
export const addTreasuryEntry = (data: AddTreasuryEntryPayload) =>
  api.post<TreasuryTransaction>('/api/treasury', data);

/** Edit a MANUAL treasury entry. Admin only. The server rejects auto-generated
 *  rows (commissions / deposits / Bosta COD). */
export const updateTreasuryEntry = (id: number, data: AddTreasuryEntryPayload) =>
  api.put<TreasuryTransaction>(`/api/treasury/${id}`, data);

/** Delete a MANUAL treasury entry. Admin only. Auto-generated rows are rejected. */
export const deleteTreasuryEntry = (id: number) =>
  api.delete<{ success: boolean; id: number }>(`/api/treasury/${id}`);

/** Fetch a PAGE of treasury transactions + (on the first page) the SQL-computed
 *  summary. Admin only. Keyset-paginated (createdAt DESC, id DESC) and filtered
 *  server-side, so the browser never loads the whole ledger.
 *    • summary — present ONLY when no cursor (first page); reused thereafter.
 *    • nextCursor — pass back as `cursor` for the next page; null = no more. */
export interface TreasuryQuery {
  limit?:  number;
  cursor?: string | null;
  search?: string;
  type?:   'all' | 'revenue' | 'expense';
  source?: string;   // 'all' | 'commission' | a specific source code
}
export interface TreasuryPage {
  summary?:    TreasurySummary;
  transactions: TreasuryTransaction[];
  nextCursor:  string | null;
  hasMore:     boolean;
}
export const getTreasury = (q: TreasuryQuery = {}) =>
  api.get<TreasuryPage>('/api/treasury', {
    params: {
      limit: q.limit ?? 50,
      ...(q.cursor              ? { cursor: q.cursor } : {}),
      ...(q.search?.trim()      ? { search: q.search.trim() } : {}),
      ...(q.type && q.type !== 'all'     ? { type: q.type }   : {}),
      ...(q.source && q.source !== 'all' ? { source: q.source } : {}),
    },
  });

/** Download bulk Air Waybill PDF for a list of order IDs. Admin only.
 *  Returns a Blob (application/pdf) or, if Bosta returns a URL, a JSON blob. */
export const getBulkAwb = (orderIds: number[]) =>
  api.get<Blob>('/api/shipping/bulk-awb', {
    params:       { ids: orderIds.join(',') },
    responseType: 'blob',
  });

/* ── Live Bosta wallet (business dashboard API) ──────────────────────────── */
export interface BostaWalletTransaction {
  id:          string;
  date:        string | null;
  amount:      number;
  type:        string;
  description: string;
  status:      string;
}

export interface BostaWallet {
  balance:         number | null;
  currency:        string;
  source_endpoint: string | null;
  transactions:    BostaWalletTransaction[];
}

/** Fetch the live Bosta wallet balance + recent transactions. Admin only. */
export const getBostaWallet = () =>
  api.get<BostaWallet>('/api/bosta/wallet');

/* ── Bosta follow-ups (orders needing attention / being returned) ────────── */
export interface BostaFollowUpOrder {
  trackingNumber: string;
  status:         string;
  customer:       string;
  phone:          string;
  cod:            number;
  city:           string;
  updatedAt:      string | null;
  /** Comma-separated product name(s) from the matching local order(s); '' when unmatched. */
  product:             string;
  /** Local order id (null when no matching order in our DB). */
  order_id:            number | null;
  /** Merchant follow-up note saved locally. */
  return_note:         string;
  /** Fee charged for the return leg (drives a treasury revenue entry). */
  return_shipping_fee: number;
}

export interface BostaFollowUps {
  action_required: BostaFollowUpOrder[];
  counts:          { action_required: number };
}

/** Fetch Bosta shipments needing action (في انتظار متابعتك). Returned parcels now
    live exclusively on the Return-Collection page. Admin / shipping_followups. */
export const getBostaFollowUps = () =>
  api.get<BostaFollowUps>('/api/bosta/follow-ups');

export interface FollowUpActionResult {
  message:             string;
  trackingNumber:      string;
  order_id:            number;
  return_note:         string;
  return_shipping_fee: number;
}

/**
 * Save a follow-up action (note + return shipping fee) against the local order
 * matching a Bosta tracking number. A non-zero fee posts a treasury revenue
 * entry; zeroing it removes that entry. Admin only.
 */
export const saveFollowUpAction = (
  trackingNumber: string,
  data: { return_note?: string; return_shipping_fee?: number },
) =>
  api.patch<FollowUpActionResult>(
    `/api/bosta/follow-ups/${encodeURIComponent(trackingNumber)}`,
    data,
  );

/* ── Return Collection Management (إدارة تحصيل المرتجعات) ───────────────────── */
/* 'reason_known' (تم معرفة السبب) replaced the legacy 'follow_up' bucket.
   'resend' is set only by resendReturnCollection (never via PATCH). */
export type ReturnCollectionStatus = 'pending' | 'no_answer' | 'reason_known' | 'paid' | 'refused' | 'resend';

export interface ReturnCollection {
  id:                  number;
  order_id:            number | null;
  customer_name:       string | null;
  phone:               string | null;
  tracking_number:     string | null;
  product_name:        string | null;
  status:              ReturnCollectionStatus;
  collected_amount:    number | string;   // pg NUMERIC may arrive as string
  employee_commission: number | string;
  notes:               string | null;
  handled_by:          string | null;     // users.id
  handler_name:        string | null;     // joined display name
  handler_email:       string | null;
  /* When the customer originally placed the order (orders."createdAt"). Shown to
     everyone (incl. reviewers) as 'تاريخ الطلب'. Null for unmatched parcels. */
  order_created_at?:         string | null;
  /* LIVE status of the original order — tracks what happened to a resent order. */
  order_status?:             string | null;
  /* Accountability — the agent who ORIGINALLY confirmed the returned order
     (orders."AssignedTo"). Present for ADMINS ONLY; undefined for reviewers. */
  confirmation_agent_name?:  string | null;
  confirmation_agent_email?: string | null;
  /* Returns-Reviewer flat commission (immediate treasury expense). */
  reviewer_id?:              string | null;
  reviewer_commission?:      number | string;
  /* Reviewer flag: customer says nobody called them to confirm → possible fake
     confirmation (accountability for the confirmation team). */
  unconfirmed_claim?:        boolean;
  /* Team Leader's investigation reply to that complaint (e.g. a Google Drive
     link to the confirmation call). Written by admins / Team Leaders only. */
  team_leader_reply?:        string | null;
  created_at:          string;
  updated_at:          string;
}

export interface ReturnAnalyticsRow {
  agent_user_id:           string;
  agent_name:              string | null;
  agent_email:             string | null;
  total_collected:         number;
  total_commission_earned: number;
  total_paid:              number;
  remaining_balance:       number;
}

export interface ReturnAnalytics {
  is_admin: boolean;
  agents:   ReturnAnalyticsRow[];
  totals:   Omit<ReturnAnalyticsRow, 'agent_user_id' | 'agent_name' | 'agent_email'>
            & { total_reviewer_commission?: number };
}

/** List return-collection records, optionally filtered by workflow status and/or
    (admin only) by the confirmation agent (orders."AssignedTo" email). */
export const getReturnCollections = (
  opts?: { status?: ReturnCollectionStatus; confirmation_agent?: string },
) =>
  api.get<ReturnCollection[]>('/api/return-collections', { params: opts ?? {} });

/** Move a record through pending → no_answer → follow_up and/or edit notes. */
export const updateReturnCollection = (
  id: number,
  data: { status?: Exclude<ReturnCollectionStatus, 'paid' | 'resend'>; notes?: string; unconfirmed_claim?: boolean; team_leader_reply?: string },
) =>
  api.patch<ReturnCollection>(`/api/return-collections/${id}`, data);

/** Mark a return collected: 100% → treasury, 40% accrued as agent commission. */
export const payReturnCollection = (id: number, collected_amount: number) =>
  api.post<ReturnCollection>(`/api/return-collections/${id}/pay`, { collected_amount });

/** Send a returned order back to its original confirmation agent (إعادة إرسال):
 *  the order returns to 'جديد' flagged is_resend with `notes` appended; the
 *  return row moves to 'resend'. `unassigned` → the order has no agent. */
export const resendReturnCollection = (id: number, notes: string) =>
  api.post<{ record: ReturnCollection; order: { id: number; Status: string; AssignedTo: string | null }; unassigned: boolean }>(
    `/api/return-collections/${id}/resend`, { notes },
  );

/** Pull/refresh returned parcels from the Bosta returning bucket. */
export const syncReturnCollections = () =>
  api.post<{ synced: number; fetched: number }>('/api/return-collections/sync');

/** The CALLER's own Returns-Reviewer earnings (scoped server-side to req.user). */
export interface MyReturnStats {
  paid_count:       number;   // returns this user marked 'تم الدفع'
  total_collected:  number;   // Σ EGP collected from customers
  total_commission: number;   // Σ commission booked (30% of each collection)
  commission_rate:  number;   // e.g. 0.30
}
export const getMyReturnStats = () =>
  api.get<MyReturnStats>('/api/return-collections/my-stats');

/** Per-agent collection + commission settlement analytics. */
export const getReturnAnalytics = () =>
  api.get<ReturnAnalytics>('/api/return-collections/analytics');

/** Admin: pay an agent against their accrued return commission (partial allowed). */
export const settleAgentCommission = (data: { agent_user_id: string; amount: number; notes?: string }) =>
  api.post<{ remaining_after: number }>('/api/return-collections/settle', data);

/** Permanently delete a return-collection record (e.g. customer refused to pay). */
export const deleteReturnCollection = (id: number) =>
  api.delete<{ message: string; id: number }>(`/api/return-collections/${id}`);

/* ── External Affiliate Network credentials (affiliate plan exclusive) ─────── */
export type AffiliateNetworkId = 'taager' | 'safqa';

export interface AffiliateNetworkSetting {
  /** True once a merchant id or token is saved for this network. */
  configured:    boolean;
  /** Per-tenant API endpoint URL (not secret — full value to prefill). '' when unset. */
  api_url:       string;
  /** Merchant ID (not secret — full value to prefill). '' when unset. */
  merchant_id:   string;
  /** Masked token preview (first 4 chars + bullets). null when not set. */
  token_preview: string | null;
}

export interface AffiliateSettings {
  taager: AffiliateNetworkSetting;
  safqa:  AffiliateNetworkSetting;
}

export interface AffiliateSettingsPayload {
  /** Omit or send '' to keep the existing value untouched. */
  taager_api_url?:     string;
  taager_merchant_id?: string;
  taager_api_token?:   string;
  safqa_api_url?:      string;
  safqa_merchant_id?:  string;
  safqa_api_token?:    string;
}

/** Fetch saved Taager / Safqa config (token masked). Admin + affiliate plan only. */
export const getAffiliateSettings = () =>
  api.get<AffiliateSettings>('/api/affiliate/settings');

/** Save (upsert) Taager / Safqa config. Admin + affiliate plan only. */
export const saveAffiliateSettings = (data: AffiliateSettingsPayload) =>
  api.post<{ message: string; saved: string[] }>('/api/affiliate/settings', data);

/** Disconnect a network — wipes its URL + Merchant ID + Token. Admin + affiliate plan only. */
export const disconnectAffiliate = (network: AffiliateNetworkId) =>
  api.post<{ message: string; network: string; removed: number }>(
    '/api/affiliate/disconnect',
    { network },
  );

export interface TaagerSyncResult {
  message:          string;
  fetched:          number;   // raw orders pulled from Taager
  upserted:         number;   // orders written/updated in our DB
  productsCreated:  number;   // new product stubs created during order sync
  skipped:          number;   // orders with no usable id
  /* Product-catalog backfill (best-effort; 0 if the catalog endpoint failed). */
  productsFetched?:  number;  // products pulled from Taager's catalog
  productsUpserted?: number;  // catalog rows enriched (cost / price / image)
  productsSkipped?:  number;  // catalog rows with no usable SKU
}

/** Deep-sync the tenant's Taager orders into the internal DB. Admin + affiliate plan only.
 *  Uses the authenticated `api` instance (JWT auto-attached via the request interceptor).
 *  Generous timeout — a full sync paginates Taager + writes many rows in a transaction. */
export const syncTaagerOrders = () =>
  api.post<TaagerSyncResult>('/api/affiliate/taager/sync', undefined, {
    timeout: 120_000, // 2 min — overrides the instance default for this long-running op
  });

/* ── Safqa historical CSV import (affiliate plan, self-serve upload) ── */
export interface SafqaImportResult {
  ok:              boolean;
  dryRun:          boolean;
  detectedColumns: Record<string, string | null>;
  dateColumnFound: boolean;
  dayFirst:        boolean;
  sampleDates:     { raw: string; parsed: string | null }[];
  statusHistogram: Record<string, number>;
  unmapped:        Record<string, number>;
  dataRowCount:    number;
  processed:       number;
  inserted:        number;
  updated:         number;
  skippedNoId:     number;
  failed:          number;
  dated:           number;
  pruned:          number;
  totalAfter:      number | null;
}

/** Upload a Safqa export — CSV or Excel (.xlsx/.xls). Multipart field name is
 *  "file" (the backend auto-detects the format). Pass dryRun=true to preview
 *  (column detection + counts) without writing. */
export const importSafqaCsv = (file: File, dryRun = false) => {
  const fd = new FormData();
  fd.append('file', file);
  return api.post<SafqaImportResult>(
    `/api/safqa/import-csv${dryRun ? '?dry=1' : ''}`,
    fd,
    { timeout: 120_000 }, // large exports — allow up to 2 min
  );
};

/* ── Bulk CSV Import ─────────────────────────────────────────────── */
export interface BulkImportResult {
  success:       boolean;
  importedCount: number;
  skippedCount:  number;
}

/** Import an array of pre-parsed orders. Phone-number deduplication is enforced
 *  server-side: any row whose phone already exists in the tenant is silently skipped.
 *  `isLost` tags the whole batch as lost/historical orders (is_lost_order = true) so
 *  they stay isolated from the live confirmation queue. Admin only. */
export const bulkImportOrders = (orders: Partial<Order>[], isLost = false) =>
  api.post<BulkImportResult>('/api/orders/bulk', { orders, is_lost_order: isLost });

/* ── After-Sales Service (خدمة ما بعد البيع) ─────────────────────── */
/** The fixed status set — must mirror ALLOWED_STATUSES in routes/afterSales.js. */
export const AFTER_SALES_STATUSES = [
  'جاري العمل',
  'تم حل المشكلة',
  'استبدال',
  'استرجاع',
  'العميل لم يرد',
  'المشكلة من العميل',
] as const;
export type AfterSalesStatus = (typeof AFTER_SALES_STATUSES)[number];

export interface AfterSalesIssue {
  id:                number;
  customer_name:     string;
  customer_phone:    string;
  product_id:        string | null;   // UUID soft link to products
  product_name:      string | null;   // snapshot — survives product rename/delete
  issue_description: string | null;   // the Confirmation team's complaint text
  status:            AfterSalesStatus;
  after_sales_notes: string | null;   // the After-Sales team's resolution notes
  created_by:        string | null;
  created_by_name?:  string | null;   // resolved display name (GET join)
  created_by_email?: string | null;
  created_at:        string;
  updated_at:        string;
}

export interface CreateAfterSalesPayload {
  customer_name:     string;
  customer_phone:    string;
  product_id?:       string | null;
  product_name?:     string | null;
  issue_description: string;
}

export type UpdateAfterSalesPayload = Partial<
  Pick<AfterSalesIssue,
    'status' | 'after_sales_notes' | 'issue_description' |
    'customer_name' | 'customer_phone' | 'product_id' | 'product_name'>
>;

/** List the tenant's issues, optionally narrowed to one product and/or status. */
export const getAfterSalesIssues = (filters?: { product_id?: string; status?: AfterSalesStatus }) =>
  api.get<AfterSalesIssue[]>('/api/after-sales', filters ? { params: filters } : undefined);

export const createAfterSalesIssue = (data: CreateAfterSalesPayload) =>
  api.post<AfterSalesIssue>('/api/after-sales', data);

export const updateAfterSalesIssue = (id: number, data: UpdateAfterSalesPayload) =>
  api.patch<AfterSalesIssue>(`/api/after-sales/${id}`, data);

/** Admin only — agents close issues via status instead of deleting. */
export const deleteAfterSalesIssue = (id: number) =>
  api.delete<{ message: string; id: number }>(`/api/after-sales/${id}`);

/* ── Exchange & Returns (الاستبدال والاسترجاع) ───────────────────── */
/** The fixed request types — must mirror ALLOWED_TYPES in routes/exchangeReturns.js. */
export const EXCHANGE_RETURN_TYPES = ['استبدال', 'استرجاع'] as const;
export type ExchangeReturnType = (typeof EXCHANGE_RETURN_TYPES)[number];

/** The fixed status set — must mirror ALLOWED_STATUSES in routes/exchangeReturns.js. */
export const EXCHANGE_RETURN_STATUSES = [
  'قيد المراجعة',
  'تمت الموافقة',
  'مرفوض',
  'مكتمل',
] as const;
export type ExchangeReturnStatus = (typeof EXCHANGE_RETURN_STATUSES)[number];

export interface ExchangeReturnRequest {
  id:                number;
  customer_name:     string;
  customer_phone:    string;
  request_type:      ExchangeReturnType;
  product_id:        string | null;   // UUID soft link to products
  product_name:      string | null;   // snapshot — survives product rename/delete
  reason:            string | null;
  video_link:        string | null;   // evidence video URL supplied by the customer
  notes:             string | null;   // team follow-up log (actions taken, unresponsive customer…)
  /* ── 200 EGP deposit / insurance ── */
  deposit_screenshot_url: string | null;   // URL of the transfer-receipt screenshot
  refund_phone_number:    string | null;   // customer's receiving number for the refund
  refund_method:          RefundMethod | null;   // 'vodafone_cash' | 'instapay'
  status:            ExchangeReturnStatus;
  created_by:        string | null;
  created_by_name?:  string | null;   // resolved display name (GET join)
  created_by_email?: string | null;
  created_at:        string;
  updated_at:        string;
}

/** Deposit-refund transfer method — canonical values; UI shows Arabic labels. */
export type RefundMethod = 'vodafone_cash' | 'instapay';
export const REFUND_METHOD_LABELS: Record<RefundMethod, string> = {
  vodafone_cash: 'فودافون كاش',
  instapay:      'إنستاباي',
};

export interface CreateExchangeReturnPayload {
  customer_name:  string;
  customer_phone: string;
  request_type:   ExchangeReturnType;
  product_id?:    string | null;   // required server-side: product_id OR product_name
  product_name?:  string | null;
  reason:         string;
  video_link?:    string | null;
  deposit_screenshot_url?: string | null;
  refund_phone_number?:    string | null;
  refund_method?:          RefundMethod | null;
}

export type UpdateExchangeReturnPayload = Partial<
  Pick<ExchangeReturnRequest,
    'status' | 'request_type' | 'reason' | 'video_link' | 'notes' |
    'customer_name' | 'customer_phone' | 'product_id' | 'product_name' |
    'deposit_screenshot_url' | 'refund_phone_number' | 'refund_method'>
>;

/** List the tenant's requests, optionally narrowed to one type and/or status. */
export const getExchangeReturnRequests = (filters?: { request_type?: ExchangeReturnType; status?: ExchangeReturnStatus }) =>
  api.get<ExchangeReturnRequest[]>('/api/exchange-returns', filters ? { params: filters } : undefined);

export const createExchangeReturnRequest = (data: CreateExchangeReturnPayload) =>
  api.post<ExchangeReturnRequest>('/api/exchange-returns', data);

export const updateExchangeReturnRequest = (id: number, data: UpdateExchangeReturnPayload) =>
  api.patch<ExchangeReturnRequest>(`/api/exchange-returns/${id}`, data);

/** Admin only — agents close requests via status instead of deleting. */
export const deleteExchangeReturnRequest = (id: number) =>
  api.delete<{ message: string; id: number }>(`/api/exchange-returns/${id}`);

/* ── Confirmation-team discipline (/api/discipline) ───────────────────────────
   Checkpoint check-in, breaks and the 13-minute "still here" prompt (agents);
   live board, enrolment and reinstatement (admin / Team Leader). Every time is
   an ISO instant; render in Africa/Cairo. */
export type DisciplineDayStatus = 'pending' | 'active' | 'break' | 'withdrawn' | 'off';
export type CheckpointOutcome  = 'open' | 'on_time' | 'late' | 'missed';
export type DisciplineTrack    = 'confirmation' | 'review' | 'both';
/** Does an agent on `track` do `needed` work? 'both' covers each. Gate every
    track-specific UI (e.g. the review follow-up queue tab) with this. */
export const trackCovers = (track: DisciplineTrack | null | undefined, needed: 'confirmation' | 'review') =>
  track === needed || track === 'both';

export interface DisciplineCheckpoint {
  code:          string;
  label_ar:      string;
  due_at:        string;
  grace_minutes: number;
  opens_at:      string;          // check-in opens (30 min before due)
  deadline_at:   string;          // last moment to check in (due + grace + 1 min)
  checked_in_at: string | null;
  checked_in_via?: 'button' | 'work' | null;   // 'work' = auto check-in from order activity
  outcome:       CheckpointOutcome;
  late_minutes:  number;
}

export interface DisciplineBreak {
  max_sessions:      number;
  sessions_used:     number;
  sessions_left:     number;
  allowance_minutes: number;
  used_seconds:      number;
  remaining_seconds: number;
  remaining_minutes: number;
  active:            { started_at: string; ends_at: string } | null;
  can_start:         boolean;
  blocked_reason:    string | null;
}

export interface DisciplineState {
  enrolled:              boolean;
  track?:                DisciplineTrack;
  scheduled_today?:      boolean;
  is_absent?:            boolean;
  work_date?:            string;
  status?:               DisciplineDayStatus;
  started_at?:           string | null;
  withdrawn_at?:         string | null;
  withdrawn_checkpoint?: string | null;
  orders_withdrawn?:     number;
  reinstated_at?:        string | null;
  checkpoints?:          DisciplineCheckpoint[];
  next_checkpoint?:      DisciplineCheckpoint | null;
  enforce_from?:         string;          // 'YYYY-MM-DD HH:MM' Cairo
  seconds_since_action?: number | null;   // since her last real action (display only)
  /* Idle clock: accrues only inside her shift AND while she has workable 'جديد'
     orders. null = paused (no new orders / outside shift / not active). */
  idle_seconds?:         number | null;
  idle_paused_reason?:   string | null;   // 'no_new_orders' | 'outside_window' | day status
  idle_watch?:           boolean;         // show the inactivity prompt at all?
  idle_warning_minutes?: number;          // prompt + sound (18)
  idle_minutes?:         number;          // idle on the Team Leader board (20)
  new_orders?:           number;          // workable 'جديد' orders right now
  current_window?:       { start: string; end: string } | null;   // the work window she's in now
  postponed_due?:        number;   // her «مؤجل» callbacks dated today or earlier
  postponed_overdue?:    number;   // …of which before today (they turn «لا يرد» tonight)
  work_windows?:         { start: string; end: string }[];       // idle tracking only runs inside these
  break?:                DisciplineBreak;
  server_time?:          string;
}

export const getDisciplineMe = () =>
  api.get<DisciplineState>('/api/discipline/me');
export const disciplineCheckIn = (code?: string) =>
  api.post<{ checkpoint: string; outcome: CheckpointOutcome; state: DisciplineState }>(
    '/api/discipline/checkin', code ? { code } : {});
export const disciplineBreak = (action: 'start' | 'end') =>
  api.post<{ state: DisciplineState; session_no?: number; ends_at?: string }>('/api/discipline/break', { action });
export const disciplineStillHere = () =>
  api.post<DisciplineState>('/api/discipline/still-here');

export interface DisciplineBoardCheckpoint {
  code:          string;
  due_at:        string;
  grace_minutes: number;
  checked_in_at: string | null;
  checked_in_via?: 'button' | 'work' | null;
  outcome:       CheckpointOutcome;
  late_minutes:  number;
}
export interface DisciplineBoardAgent {
  id:                   string;
  name:                 string;
  email:                string;
  track:                DisciplineTrack | null;
  is_absent:            boolean;
  main_account_id?:     string | null;   // review account → the same girl's main account
  scheduled_today:      boolean;
  status:               DisciplineDayStatus | null;
  started_at:           string | null;
  withdrawn_at:         string | null;
  withdrawn_checkpoint: string | null;
  orders_withdrawn:     number;
  reinstated_at:        string | null;
  reinstated_by:        string | null;
  seconds_since_action: number | null;
  idle_seconds:         number | null;    // null = clock paused
  idle_paused_reason:   string | null;    // 'no_new_orders' | 'outside_window'
  new_orders:           number;           // workable 'جديد' orders right now
  still_here_today:     number;
  postponed_due:        number;   // «مؤجل» callbacks dated today or earlier
  postponed_overdue:    number;
  checkpoints:          DisciplineBoardCheckpoint[];
  break:                { sessions_used: number; used_minutes: number; active_until: string | null };
}
export interface DisciplineBoard {
  server_time:  string;
  enforce_from: string;
  idle_minutes: number;
  checkpoints:  { code: string; label_ar: string; due_time: string; grace_minutes: number; tracks: ('confirmation' | 'review')[] }[];
  agents:       DisciplineBoardAgent[];
}
export interface DisciplineAlertAgent {
  id:               string;
  name:             string;
  status:           DisciplineDayStatus;
  withdrawn_at:     string | null;   // set while withdrawn — the event id
  withdrawn_label:  string | null;
  orders_withdrawn: number;
  idle:             boolean;         // ≥ idle threshold with workable 'جديد', in shift
  idle_since:       string | null;   // start of this idle stretch — the event id
  idle_minutes:     number | null;
}
export interface DisciplineAlerts { server_time: string; idle_minutes: number; agents: DisciplineAlertAgent[] }
/** Tiny snapshot polled by the dashboard-wide SupervisorAlerts (admin / TL). */
export const getDisciplineAlerts = () =>
  api.get<DisciplineAlerts>('/api/discipline/alerts');

export const getDisciplineLive = () =>
  api.get<DisciplineBoard>('/api/discipline/live');
export const setDisciplineTrack = (userId: string, track: DisciplineTrack | null) =>
  api.patch(`/api/discipline/agents/${userId}/track`, { track });
/* A review account → the same girl's main account (null = none). */
export const setAgentMainAccount = (userId: string, mainAccountId: string | null) =>
  api.patch(`/api/discipline/agents/${userId}/main-account`, { main_account_id: mainAccountId });
export const reinstateDisciplineAgent = (userId: string) =>
  api.post<DisciplineState>('/api/discipline/reinstate', { user_id: userId });

/* Schedule settings (admin / TL) — edited in the team-monitor schedule editor. */
export interface DisciplineCheckpointDef {
  code:          string;
  label_ar:      string;
  due_time:      string;                         // "HH:MM" Cairo
  grace_minutes: number;
  tracks:        ('confirmation' | 'review')[];
  sort_order:    number;
  is_active:     boolean;
  day_type?:     DisciplineDayType;
}
/** 'friday' rows apply on Cairo Fridays (no shipping), 'regular' every other day. */
export type DisciplineDayType = 'regular' | 'friday';
export interface DisciplineWorkWindow { start: string; end: string }   // "HH:MM" Cairo
/** How an edit landed on today's rows: moved now / dropped / new time already passed (from tomorrow). */
export interface DisciplineTodayEffect { retimed: number; removed: number; kept: number }

export const getDisciplineCheckpointDefs = () =>
  api.get<DisciplineCheckpointDef[]>('/api/discipline/checkpoints');
export const updateDisciplineCheckpoint = (code: string, patch: Partial<Pick<DisciplineCheckpointDef, 'label_ar' | 'due_time' | 'grace_minutes' | 'tracks' | 'is_active'>>) =>
  api.put<{ checkpoint: DisciplineCheckpointDef; today: DisciplineTodayEffect }>(`/api/discipline/checkpoints/${encodeURIComponent(code)}`, patch);
/* «لا يرد» review queue — the Team Leader's «توزيع طابور المراجعة» (manual). */
export interface ReviewQueueReviewer { id: string; name: string; email: string; is_absent: boolean; review_load: number }
export interface ReviewQueueCounts {
  to_review: number;   // the owner's 2 days are done → first review day
  redeal:    number;   // review day 1 done → a different reviewer, round 2
  rescue:    number;   // holder absent / unassigned → another reviewer, same round
  close:     number;   // review day 2 done → «ملغي - عدم رد نهائي»
}
/** The queues a press can act on (she ticks which). */
export type ReviewQueueKey = keyof ReviewQueueCounts;
export interface ReviewQueueResult extends ReviewQueueCounts {
  today:   string;
  queues?: ReviewQueueKey[];          // the queues this press acted on
  dryRun?: boolean;
  raced?:  number;
  kept?:   number;                    // already with the chosen reviewer → round advanced, not moved
  skipped: { product: number };       // reviewer restricted to other products
  to:      Record<string, number>;   // reviewer email → orders for this round
}
export interface ReviewQueueSummary {
  today:     string;
  ready:     ReviewQueueCounts;
  open:      { owner: number; review: number };
  reviewers: ReviewQueueReviewer[];
  last:      { created_at: string; actor_email: string | null; targets: string[]; summary: ReviewQueueResult } | null;
}
export const getReviewQueue = () =>
  api.get<ReviewQueueSummary>('/api/discipline/review-queue');
export const distributeReviewQueue = (agentIds: string[], dryRun = false, queues?: ReviewQueueKey[]) =>
  api.post<ReviewQueueResult>('/api/discipline/review-queue/distribute', { agent_ids: agentIds, dry_run: dryRun, queues });

export const getDisciplineWorkWindows = (dayType: DisciplineDayType = 'regular') =>
  api.get<DisciplineWorkWindow[]>('/api/discipline/work-windows', { params: { day_type: dayType } });
export const setDisciplineWorkWindows = (windows: DisciplineWorkWindow[], dayType: DisciplineDayType = 'regular') =>
  api.put<DisciplineWorkWindow[]>('/api/discipline/work-windows', { windows, day_type: dayType });

export default api;
