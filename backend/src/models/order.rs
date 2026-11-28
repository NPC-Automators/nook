//! Order response models (W4 slice). Plain serde structs — rows are read
//! with runtime `sqlx::query` + `Row::try_get` (see `crate::auth`), never
//! with `query!` macros, so builds need no live DB.

use serde::{Deserialize, Serialize};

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
    pub recipient: Option<String>,
    pub phone: Option<String>,
    pub address: Option<String>,
    pub city: Option<String>,
    pub shipping_method: String,
    pub payment_method: Option<String>,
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
    /// Taka this code contributed to THIS order. `None` when the order
    /// used several coupons: `coupons_redemptions` stores no per-coupon
    /// amount, so only the single-coupon case (amount = discount_total)
    /// is exact; `discount_total` on the invoice is authoritative.
    pub amount: Option<i64>,
}

/// Buyer-protection state for one order.
///
/// Rule (documented here and in the handler): an order is covered while
/// its status is `delivered` (or `completed`) AND the current time is
/// within 7 days of the delivery timestamp recorded in
/// `order_status_history`. Before delivery the order is not yet covered;
/// after the 7-day window it is expired. Cancelled orders are never
/// covered. There is no `delivered_at` column — delivery time is read
/// from the status-history row for `delivered`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProtectionInfo {
    pub order_id: String,
    pub order_number: String,
    pub covered: bool,
    /// "covered" | "not_delivered" | "expired" | "cancelled".
    pub status: String,
    /// End of the 7-day window (RFC 3339 UTC), when the order was delivered.
    pub coverage_ends_at: Option<String>,
    /// Actions the buyer may take now: subset of refund | return | dispute.
    pub eligible_actions: Vec<String>,
    /// Plain-language note for the buyer.
    pub note: String,
}
