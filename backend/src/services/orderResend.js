/* ── Resend (إعادة إرسال) — the order goes back to its confirmation agent ────
   One UPDATE, shared by the returns team's button (routes/returnCollections.js,
   POST /:id/resend) and the customer's own «عايز أستلم الطلب» on WhatsApp
   (services/whatsapp/returns.js). The caller holds the transaction and has
   already checked, under FOR UPDATE, that the order may be resent.

   Deliberately a direct UPDATE, NOT orderStatus / the orders PATCH route: their
   status hooks would VOID the agent's original confirmation commission on the
   move to «جديد» and could move stock. Here nothing financial changes:
     • commission — the original comm_confirmed stays; re-confirming later can't
       double it (unique index per order + source);
     • stock — stock_deducted is kept as-is, which is right either way:
         «تم الإرجاع»   → already restocked (false) → re-confirming deducts again;
         «جاري الإعادة» → unit still out (true) and comes back to be re-sent, so
                          re-confirming must NOT deduct again.
   The bounced parcel's tracking code moves to resend_previous_tracking and is
   cleared: otherwise Bosta webhooks for that OLD parcel would overwrite the new
   status, and shipping skips orders that already carry a tracking code. */
'use strict';

/* Order states a resend may start from. «تم الشحن» is included because Bosta can
   list a parcel as returning before our own status catches up. */
const RESENDABLE_ORDER_STATUSES = ['جاري الإعادة', 'تم الإرجاع', 'تم الشحن'];

/**
 * @param db        a client inside the caller's transaction (or the pool)
 * @param note      kept in resend_note ('' = none) — shown in full on the row
 * @param noteLine  one line appended to "Note" ('' = nothing appended)
 * @returns the updated row { id, Status, AssignedTo, is_resend } or null
 */
async function resendOrder(db, { businessId, orderId, note = '', noteLine = '' }) {
  const { rows: [row] } = await db.query(
    `UPDATE orders
        SET "Status"                 = 'جديد',
            is_resend                = TRUE,
            resend_at                = NOW(),
            resend_note              = NULLIF($1, ''),
            resend_previous_tracking = COALESCE("BostaTrackingCode", resend_previous_tracking),
            "BostaTrackingCode"      = NULL,
            shipped_at               = NULL,
            delivered_at             = NULL,
            bosta_action_required    = FALSE,
            is_bosta_delayed         = FALSE,
            "Note" = CASE
                       WHEN $2 = ''                          THEN "Note"
                       WHEN COALESCE(btrim("Note"), '') = '' THEN $2
                       ELSE "Note" || ' | ' || $2
                     END
      WHERE id = $3 AND business_id = $4
      RETURNING id, "Status", "AssignedTo", is_resend`,
    [String(note ?? ''), String(noteLine ?? ''), orderId, businessId]
  );
  return row || null;
}

module.exports = { RESENDABLE_ORDER_STATUSES, resendOrder };
