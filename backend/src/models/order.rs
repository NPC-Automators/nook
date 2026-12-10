//! Order response models (W4 slice). Plain serde structs — rows are read
//! with runtime `sqlx::query` + `Row::try_get` (see `crate::auth`), never
//! with `query!` macros, so builds need no live DB.

use serde::{Deserialize, Serialize};

fn default_protection_general() -> i64 {
    15
}

fn default_protection_non_receipt() -> i64 {
    90
}

/// One row of `orders` (per-store: one order per store in a checkout).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Order {
    pub id: String,
    pub user_id: String,
    pub store_id: Option<String>,
    pub order_number: String,
    pub status: String,
    pub subtotal: i64,
    pub discount_total: i64,
    pub shipping_fee: i64,
    pub coins_used: i64,
    pub coins_discount: i64,
    pub total: i64,
    /// Taka refunded on this order via a resolved dispute (orders
    /// table, migration 004; updated by the dispute resolve path).
    /// 0 when nothing was refunded. Exposed on the buyer order detail
    /// and invoice (Loop 15 P2) exactly as the seller order view
    /// already maps it — a dispute-refunded order must show its
    /// refund to the buyer, not only to the seller.
    #[serde(default)]
    pub refund_total: i64,
    pub recipient: Option<String>,
    pub phone: Option<String>,
    pub address: Option<String>,
    pub city: Option<String>,
    pub shipping_method: String,
    pub payment_method: Option<String>,
    /// Buyer's gift message / order note from checkout (Loop 44,
    /// migration 033). `None` when no note was given (and on all
    /// pre-033 orders). The frontend field was device-only
    /// before this column existed; the API now persists it.
    #[serde(default)]
    pub buyer_note: Option<String>,
    /// Carrier + tracking number, set by the seller when the order ships
    /// (slice B2, migration 008). `None` until the seller ships it.
    pub carrier: Option<String>,
    pub tracking_number: Option<String>,
    /// Ship-by deadline (placed_at + 3 days, set at checkout; slice B2).
    /// `None` on legacy rows = no deadline, never auto-cancelled.
    pub ship_by: Option<String>,
    /// Buyer soft-delete (slice B2): hidden from the buyer's list/detail.
    #[serde(default)]
    pub deleted: bool,
    pub deleted_at: Option<String>,
    pub placed_at: String,
    pub updated_at: String,
}

/// One row of `order_items`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrderItem {
    pub id: String,
    pub order_id: String,
    pub product_id: Option<String>,
    pub name: String,
    pub variant_name: Option<String>,
    /// The variant this line was bought from, when one was chosen
    /// (B3-11). Cancel restores variant stock by this id; the name
    /// match is only a fallback when it is NULL (pre-006 orders).
    pub variant_id: Option<String>,
    pub unit_price: i64,
    pub qty: i64,
    pub line_total: i64,
}

/// One row of `order_status_history`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrderStatusEntry {
    pub id: String,
    pub order_id: String,
    pub status: String,
    pub note: Option<String>,
    pub at: String,
}

/// Order detail: the order + its items + its status history.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrderDetail {
    #[serde(flatten)]
    pub order: Order,
    pub store_name: Option<String>,
    pub items: Vec<OrderItem>,
    pub history: Vec<OrderStatusEntry>,
}

/// Invoice data (JSON only — no PDF is generated; see `orders::invoice`).
/// Amounts are integer taka; `discounts` lists the coupon codes applied
/// to this order with the taka each contributed.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InvoiceData {
    pub order_number: String,
    pub order_id: String,
    pub status: String,
    /// True when the order was cancelled — a cancelled invoice is not
    /// payable (B3-24). The `status` field also carries this; this flag
    /// exists so clients cannot miss it.
    pub cancelled: bool,
    /// Plain-language note, set for cancelled orders (B3-24).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// Tax/VAT charged on this order. Always 0 for now: no tax is
    /// computed or collected (demo only, no real payments yet) — the
    /// field exists so a future tax step has a place to land, and no
    /// tax number is invented here (B3-24).
    pub tax: i64,
    pub placed_at: String,
    pub buyer: InvoiceBuyer,
    pub store: InvoiceStore,
    pub items: Vec<OrderItem>,
    pub subtotal: i64,
    pub discounts: Vec<InvoiceDiscount>,
    pub discount_total: i64,
    pub shipping_fee: i64,
    pub shipping_method: String,
    pub coins_used: i64,
    pub coins_discount: i64,
    pub total: i64,
    /// Taka refunded on this order via a resolved dispute (Loop 15
    /// P2 — mirrors `Order::refund_total`, which the seller view
    /// already maps). The invoice total stays the amount originally
    /// charged; this field is what came back.
    pub refund_total: i64,
    pub payment_method: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InvoiceBuyer {
    pub name: String,
    pub email: Option<String>,
    pub recipient: Option<String>,
    pub phone: Option<String>,
    pub address: Option<String>,
    pub city: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InvoiceStore {
    pub id: Option<String>,
    pub name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InvoiceDiscount {
    pub code: String,
    /// Taka this code contributed to THIS order, persisted per order
    /// per coupon in `coupons_redemptions.amount` (B3-09). Always
    /// `Some` for redemptions written by checkout; `None` only for
    /// legacy rows written before migration 005 added the column.
    pub amount: Option<i64>,
}

/// Buyer-protection state for one order.
///
/// Rule (documented here and in the handler, slice B2 — AliExpress
/// parity, X-09): the general-issues window is **15 days** after
/// delivery and the non-receipt window is **90 days** after delivery
/// (Bangladesh = "Other countries"). An order is `covered` while its
/// status is `delivered` (or `completed`) AND the current time is
/// within 15 days of the delivery timestamp recorded in
/// `order_status_history`. Between day 15 and day 90 the general
/// window is expired but a non-receipt dispute is still in time.
/// Before delivery the order is not yet covered; after 90 days both
/// windows are over. Cancelled orders are never covered. There is no
/// `delivered_at` column — delivery time is read from the
/// status-history row for `delivered`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProtectionInfo {
    pub order_id: String,
    pub order_number: String,
    pub covered: bool,
    /// "covered" | "not_delivered" | "expired" | "cancelled".
    pub status: String,
    /// End of the 15-day general-issues window (RFC 3339 UTC), when
    /// the order was delivered.
    pub coverage_ends_at: Option<String>,
    /// End of the 90-day non-receipt window (RFC 3339 UTC).
    pub non_receipt_coverage_ends_at: Option<String>,
    /// General-issues window in days (15).
    #[serde(default = "default_protection_general")]
    pub protection_days_general: i64,
    /// Non-receipt window in days (90).
    #[serde(default = "default_protection_non_receipt")]
    pub protection_days_non_receipt: i64,
    /// Actions the buyer may take now: subset of refund | return | dispute.
    pub eligible_actions: Vec<String>,
    /// Plain-language note for the buyer.
    pub note: String,
}
