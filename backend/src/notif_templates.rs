//! Notification templates (Loop 2, S-BE-2 — E4 P3).
//!
//! Notification rows store an English `title`/`body` fallback plus a
//! `template_key` and JSON `params`. At read time the list endpoint
//! renders the template in the requested language (`en` / `bn`).
//! Rows without a key (pre-028 rows, or rows whose body is user-authored
//! text that can never be translated) fall back to the stored text.
//!
//! Bangla wording reuses the frontend dictionary
//! (`public/market-assets/store-language.js`) where it exists — e.g.
//! "অর্ডার দেওয়া হয়েছে" (Order placed), "বিরোধ" (Dispute), "রিফান্ড"
//! (Refund), "মধ্যস্থতা" (mediation), "পাল্টা প্রস্তাব" (counter-offer),
//! and the order-status words — and plain careful Bangla elsewhere.
//! Proper nouns (store name, product name, order number, payout
//! method) are substituted verbatim in both languages.
//!
//! Template keys are stable API: never rename one, only add new keys.
//! Params are language-neutral values stored once at write time; the
//! `status` and `resolution` params are translated at render time.

use serde_json::Value;

/// One localisable notification. `body_en` / `body_bn` are `None` when
/// the body is user-authored text (dispute reply, question, resolution
/// note) — then the stored body is rendered verbatim in both languages.
pub struct NotifTemplate {
    pub title_en: &'static str,
    pub title_bn: &'static str,
    pub body_en: Option<&'static str>,
    pub body_bn: Option<&'static str>,
}

const TEMPLATES: &[(&str, NotifTemplate)] = &[
    (
        "order_placed",
        NotifTemplate {
            title_en: "Order {order_number} placed",
            title_bn: "অর্ডার {order_number} দেওয়া হয়েছে",
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "order_new_seller",
        NotifTemplate {
            title_en: "New order {order_number} on {store}",
            title_bn: "{store}-এ নতুন অর্ডার {order_number}",
            body_en: Some("৳{total} · {items} item(s)"),
            body_bn: Some("৳{total} · {items}টি আইটেম"),
        },
    ),
    (
        "order_deleted_by_buyer",
        NotifTemplate {
            title_en: "Order {order_number} was deleted by the buyer",
            title_bn: "ক্রেতা অর্ডার {order_number} মুছে দিয়েছেন",
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "order_cancelled_by_buyer",
        NotifTemplate {
            title_en: "Order {order_number} was cancelled by the buyer",
            title_bn: "ক্রেতা অর্ডার {order_number} বাতিল করেছেন",
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "kyc_re_review",
        NotifTemplate {
            title_en: "KYC documents changed — re-review needed",
            title_bn: "KYC ডকুমেন্ট পরিবর্তন হয়েছে — আবার যাচাই প্রয়োজন",
            body_en: Some(
                "Store {store_id} uploaded new KYC documents after approval; \
                 its verification is back under review.",
            ),
            body_bn: Some(
                "স্টোর {store_id} অনুমোদনের পর নতুন KYC ডকুমেন্ট আপলোড করেছে; \
                 যাচাই আবার চলছে।",
            ),
        },
    ),
    (
        "order_status_changed",
        NotifTemplate {
            title_en: "Order {order_number} is now {status}",
            title_bn: "অর্ডার {order_number} এখন {status}",
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "dispute_new",
        NotifTemplate {
            title_en: "New dispute on order {order_number}",
            title_bn: "অর্ডার {order_number}-এ নতুন বিরোধ",
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "dispute_buyer_replied",
        NotifTemplate {
            title_en: "Buyer replied on dispute for order {order_number}",
            title_bn: "ক্রেতা অর্ডার {order_number}-এর বিরোধে উত্তর দিয়েছেন",
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "dispute_buyer_escalated",
        NotifTemplate {
            title_en: "Buyer escalated the dispute on order {order_number} to mediation",
            title_bn: "ক্রেতা অর্ডার {order_number}-এর বিরোধ মধ্যস্থতায় পাঠিয়েছেন",
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "dispute_counter_offer_accepted",
        NotifTemplate {
            title_en: "Buyer accepted your counter-offer (৳{amount}) on order {order_number}",
            title_bn: "ক্রেতা অর্ডার {order_number}-এর জন্য আপনার পাল্টা প্রস্তাব (৳{amount}) গ্রহণ করেছেন",
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "dispute_seller_replied",
        NotifTemplate {
            title_en: "Seller replied on your dispute for order {order_number}",
            title_bn: "বিক্রেতা অর্ডার {order_number}-এর বিরোধে উত্তর দিয়েছেন",
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "dispute_resolved",
        NotifTemplate {
            title_en: "Your dispute on order {order_number} was resolved ({resolution})",
            title_bn: "অর্ডার {order_number}-এর বিরোধ সমাধান হয়েছে ({resolution})",
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "dispute_seller_escalated",
        NotifTemplate {
            title_en: "Seller escalated the dispute on order {order_number} to mediation",
            title_bn: "বিক্রেতা অর্ডার {order_number}-এর বিরোধ মধ্যস্থতায় পাঠিয়েছেন",
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "dispute_counter_offer",
        NotifTemplate {
            title_en: "Seller proposed a ৳{amount} refund on your dispute for order {order_number}",
            title_bn: "বিক্রেতা অর্ডার {order_number}-এর বিরোধে ৳{amount} রিফান্ডের প্রস্তাব দিয়েছেন",
            body_en: None,
            body_bn: None,
        },
    ),
    // Fix-wave 2: disputes.rs confirm-goods-received emits this key
    // (seller/admin confirms returned goods) but no template existed,
    // so BN buyers got the stored English title.
    (
        "dispute_goods_received",
        NotifTemplate {
            title_en: "Seller received your returned goods for order {order_number}",
            title_bn: "বিক্রেতা অর্ডার {order_number}-এর জন্য আপনার ফেরত পাঠানো পণ্য পেয়েছেন",
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "payout_requested",
        NotifTemplate {
            title_en: "Payout requested: ৳{amount} via {method}",
            title_bn: "পেআউটের অনুরোধ: {method}-এর মাধ্যমে ৳{amount}",
            body_en: Some("Demo only — no real money moves. Arrives in 1–2 working days (demo)."),
            body_bn: Some("শুধু ডেমো — আসল টাকা স্থানান্তর হয় না। ১–২ কর্মদিবসের মধ্যে আসবে (ডেমো)।"),
        },
    ),
    (
        "question_new",
        NotifTemplate {
            title_en: "New question on {product}",
            title_bn: "{product}-এ নতুন প্রশ্ন",
            body_en: None,
            body_bn: None,
        },
    ),
    // --- Lifecycle templates (2026-12-18 scan fix) -------------------
    // `payout_destination_changed` was already emitted by seller.rs
    // with this key but had no template, so BN users got English.
    // Its body carries a masked account that is not in params, so the
    // body stays verbatim (None) and only the title localises.
    (
        "payout_destination_changed",
        NotifTemplate {
            title_en: "Payout destination changed",
            title_bn: "পেআউটের গন্তব্য পরিবর্তন হয়েছে",
            body_en: None,
            body_bn: None,
        },
    ),
    // Emitted by admin.rs with template_key None today; adding the
    // template lets legacy reverse-matching localise the title of
    // existing rows, and the call site can pass the key later.
    (
        "dispute_support_replied",
        NotifTemplate {
            title_en: "Nook support replied to your dispute",
            title_bn: "Nook সাপোর্ট আপনার বিরোধে উত্তর দিয়েছে",
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "kyc_approved",
        NotifTemplate {
            title_en: "Your store {store} is verified",
            title_bn: "আপনার স্টোর {store} যাচাই সম্পন্ন হয়েছে",
            body_en: Some("KYC approved — you can now publish products."),
            body_bn: Some("KYC অনুমোদিত — এখন আপনি পণ্য প্রকাশ করতে পারবেন।"),
        },
    ),
    (
        "kyc_rejected",
        NotifTemplate {
            title_en: "KYC for {store} was not approved",
            title_bn: "{store}-এর KYC অনুমোদিত হয়নি",
            // Body is the admin's rejection reason: verbatim.
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "commission_approved",
        NotifTemplate {
            title_en: "Commission approved: ৳{amount}",
            title_bn: "কমিশন অনুমোদিত: ৳{amount}",
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "commission_reversed",
        NotifTemplate {
            title_en: "Commission reversed: ৳{amount}",
            title_bn: "কমিশন ফেরত নেওয়া হয়েছে: ৳{amount}",
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "commission_paid",
        NotifTemplate {
            title_en: "Commission paid: ৳{amount}",
            title_bn: "কমিশন পরিশোধ হয়েছে: ৳{amount}",
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "payout_approved",
        NotifTemplate {
            title_en: "Payout approved: ৳{amount}",
            title_bn: "পেআউট অনুমোদিত: ৳{amount}",
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "payout_rejected",
        NotifTemplate {
            title_en: "Payout request was not approved: ৳{amount}",
            title_bn: "পেআউটের অনুরোধ অনুমোদিত হয়নি: ৳{amount}",
            // Body is the admin's reason: verbatim.
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "payout_paid",
        NotifTemplate {
            title_en: "Payout paid: ৳{amount}",
            title_bn: "পেআউট পরিশোধ হয়েছে: ৳{amount}",
            // No real payout rail exists yet; "paid" is an admin
            // record, and the body says exactly that.
            body_en: Some("Recorded as paid by Nook."),
            body_bn: Some("Nook পরিশোধ হিসেবে রেকর্ড করেছে।"),
        },
    ),
    (
        "choice_awarded",
        NotifTemplate {
            title_en: "{product} received the Nook Choice badge",
            title_bn: "{product} Nook Choice ব্যাজ পেয়েছে",
            body_en: None,
            body_bn: None,
        },
    ),
    (
        "choice_revoked",
        NotifTemplate {
            title_en: "Nook Choice badge removed from {product}",
            title_bn: "{product} থেকে Nook Choice ব্যাজ সরানো হয়েছে",
            body_en: None,
            body_bn: None,
        },
    ),
    // Live rider tracking (migration 059). {rider} is the rider's
    // display name, {order_number} the order number.
    (
        "delivery_on_the_way",
        NotifTemplate {
            title_en: "Your order {order_number} is on the way",
            title_bn: "আপনার অর্ডার {order_number} ডেলিভারির পথে",
            body_en: Some("{rider} has received your parcel. Track the delivery live."),
            body_bn: Some("{rider} আপনার পার্সেলটি গ্রহণ করেছেন। লাইভ ট্র্যাক করুন।"),
        },
    ),
    (
        "delivery_next",
        NotifTemplate {
            title_en: "Your delivery is next",
            title_bn: "আপনার ডেলিভারি পরবর্তী",
            body_en: Some("{rider} is now heading to you with order {order_number}."),
            body_bn: Some("{rider} এখন অর্ডার {order_number} নিয়ে আপনার দিকে আসছেন।"),
        },
    ),
    (
        "delivery_completed",
        NotifTemplate {
            title_en: "Order {order_number} delivered",
            title_bn: "অর্ডার {order_number} ডেলিভারি সম্পন্ন",
            body_en: Some("Your parcel has been delivered. Thank you for shopping on Nook."),
            body_bn: Some("আপনার পার্সেলটি ডেলিভারি সম্পন্ন হয়েছে। Nook-এ কেনাকাটার জন্য ধন্যবাদ।"),
        },
    ),
    (
        "delivery_failed",
        NotifTemplate {
            title_en: "Delivery attempt failed for order {order_number}",
            title_bn: "অর্ডার {order_number}-এর ডেলিভারি চেষ্টা ব্যর্থ হয়েছে",
            body_en: Some(
                "The rider could not complete this delivery. The seller will contact you.",
            ),
            body_bn: Some("রাইডার এই ডেলিভারি সম্পন্ন করতে পারেননি। বিক্রেতা আপনার সাথে যোগাযোগ করবেন।"),
        },
    ),
    (
        "delivery_assigned_rider",
        NotifTemplate {
            title_en: "New delivery assigned: order {order_number}",
            title_bn: "নতুন ডেলিভারি দেওয়া হয়েছে: অর্ডার {order_number}",
            body_en: Some("Open the rider page to accept the parcel from the seller."),
            body_bn: Some("বিক্রেতার কাছ থেকে পার্সেল গ্রহণ করতে রাইডার পেজ খুলুন।"),
        },
    ),
    (
        "rider_invited",
        NotifTemplate {
            title_en: "{store} invited you to deliver",
            title_bn: "{store} আপনাকে ডেলিভারির জন্য আমন্ত্রণ জানিয়েছে",
            body_en: Some("Accept the invitation to start receiving deliveries."),
            body_bn: Some("ডেলিভারি পেতে আমন্ত্রণটি গ্রহণ করুন।"),
        },
    ),
];

/// Look up a template by key. `None` for an unknown key — callers fall
/// back to the stored title/body.
pub fn template(key: &str) -> Option<&'static NotifTemplate> {
    TEMPLATES.iter().find(|(k, _)| *k == key).map(|(_, t)| t)
}

/// Order-status words, matching the frontend dictionary
/// (`store-language.js`: "Placed" → "অর্ডার হয়েছে", ...).
fn status_bn(status: &str) -> &str {
    match status {
        "placed" => "অর্ডার হয়েছে",
        "confirmed" => "নিশ্চিত করা হয়েছে",
        "shipped" => "পাঠানো হয়েছে",
        "delivered" => "ডেলিভারি হয়েছে",
        "completed" => "সম্পন্ন",
        "cancelled" => "বাতিল করা হয়েছে",
        _ => status,
    }
}

/// Dispute-resolution words ("refund" → "রিফান্ড" per the frontend
/// dictionary; "replace"/"reject" are plain Bangla).
fn resolution_bn(resolution: &str) -> &str {
    match resolution {
        "refund" => "রিফান্ড",
        "replace" => "বদল",
        "reject" => "খারিজ",
        _ => resolution,
    }
}

fn bn_digits(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            '0'..='9' => char::from_u32('০' as u32 + (c as u32 - '0' as u32)).unwrap_or(c),
            _ => c,
        })
        .collect()
}

/// Render one param value for a language. `status` / `resolution`
/// params are translated in BN; numeric amount params
/// (`amount`, `total`, `items`) use Bangla digits in BN. Everything
/// else (order number, store/product name, payout method) is verbatim.
fn param_value(name: &str, value: &Value, bn: bool) -> String {
    let raw = match value {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    };
    if !bn {
        return raw;
    }
    match name {
        "status" => status_bn(&raw).to_string(),
        "resolution" => resolution_bn(&raw).to_string(),
        "amount" | "total" | "items" => bn_digits(&raw),
        _ => raw,
    }
}

fn substitute(pattern: &str, params: &Value, bn: bool) -> String {
    let mut out = String::with_capacity(pattern.len());
    let mut rest = pattern;
    while let Some(start) = rest.find('{') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        match after.find('}') {
            Some(end) => {
                let name = &after[..end];
                let value = params
                    .get(name)
                    .map_or_else(String::new, |v| param_value(name, v, bn));
                out.push_str(&value);
                rest = &after[end + 1..];
            }
            None => {
                out.push('{');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// Render a template in `lang` (`"bn"` or anything else = English).
/// Returns `(title, body)` where `body` is `None` when the template
/// has no body pattern — the caller then keeps the stored body
/// (user-authored text). Returns `None` for an unknown key.
pub fn render_template(key: &str, params: &Value, lang: &str) -> Option<(String, Option<String>)> {
    let t = template(key)?;
    let bn = lang == "bn";
    let title = substitute(if bn { t.title_bn } else { t.title_en }, params, bn);
    let body = if bn {
        t.body_bn.map(|p| substitute(p, params, true))
    } else {
        t.body_en.map(|p| substitute(p, params, false))
    };
    Some((title, body))
}

// ---------------------------------------------------------------------------
// Legacy rows (Loop 23, E6 P2): pre-028 rows have no template_key, only
// the English title/body rendered at insert time. Every insert site in
// the codebase generates that English text from exactly the `title_en` /
// `body_en` patterns above (pinned by `english_rendering_matches_stored_
// fallback`), so at read time we can reverse-match the stored text
// against those patterns, recover the params, and render Bangla —
// no DB backfill. A row whose title matches no known pattern is left
// verbatim (user-authored / unknown text is never invented).
// ---------------------------------------------------------------------------

/// A captured param must look like what the insert sites actually put
/// there, so look-alike user text does not get "translated".
fn valid_capture(name: &str, value: &str) -> bool {
    if value.is_empty() {
        return false;
    }
    match name {
        // Amounts/counts are plain numbers at insert time.
        "amount" | "total" | "items" => value
            .chars()
            .all(|c| c.is_ascii_digit() || c == '.' || c == ','),
        // Order numbers (NK-…) and legacy UUIDs: no spaces, and they
        // always contain a digit (rejects look-alike prose captures).
        "order_number" => {
            value
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                && value.chars().any(|c| c.is_ascii_digit())
        }
        // Status / resolution are lowercase enum words.
        "status" | "resolution" => value.chars().all(|c| c.is_ascii_lowercase() || c == '_'),
        // store / product / method / store_id: proper nouns, verbatim.
        _ => true,
    }
}

/// Match `text` against a template pattern (`"Order {order_number}
/// placed"`), returning the captured params. Backtracking search:
/// a placeholder followed by a literal tries each occurrence of that
/// literal until the rest of the pattern matches.
fn match_pattern(pattern: &str, text: &str) -> Option<Vec<(String, String)>> {
    // Split pattern into alternating literal / {placeholder} segments.
    let mut segments: Vec<(&str, bool)> = Vec::new(); // (text, is_placeholder)
    let mut rest = pattern;
    while let Some(start) = rest.find('{') {
        if start > 0 {
            segments.push((&rest[..start], false));
        }
        let after = &rest[start + 1..];
        let end = after.find('}')?;
        segments.push((&after[..end], true));
        rest = &after[end + 1..];
    }
    if !rest.is_empty() {
        segments.push((rest, false));
    }

    fn go(segments: &[(&str, bool)], text: &str, caps: &mut Vec<(String, String)>) -> bool {
        let Some((seg, is_ph)) = segments.first() else {
            return text.is_empty();
        };
        if !is_ph {
            return text
                .strip_prefix(seg)
                .is_some_and(|t| go(&segments[1..], t, caps));
        }
        // Placeholder: capture up to the next literal (or all the rest).
        match segments.get(1) {
            None => {
                if valid_capture(seg, text) {
                    caps.push((seg.to_string(), text.to_string()));
                    true
                } else {
                    false
                }
            }
            Some((lit, false)) => {
                let mut from = 0;
                while let Some(pos) = text[from..].find(lit) {
                    let pos = from + pos;
                    let value = &text[..pos];
                    if valid_capture(seg, value) {
                        caps.push((seg.to_string(), value.to_string()));
                        if go(&segments[1..], &text[pos..], caps) {
                            return true;
                        }
                        caps.pop();
                    }
                    from = pos + 1;
                }
                false
            }
            // Two placeholders in a row never occur in our templates.
            Some(_) => false,
        }
    }

    let mut caps = Vec::new();
    go(&segments, text, &mut caps).then_some(caps)
}

/// Render a legacy (no template_key) row in Bangla by reverse-matching
/// its stored English title/body against the known template patterns.
/// Returns `None` when the title matches nothing the system generates —
/// the caller then keeps the stored text verbatim. When the title
/// matches but the body does not match that template's body pattern
/// (or the template has no body pattern: user-authored text), the
/// stored body is kept verbatim.
pub fn render_legacy_bn(title: &str, body: &str) -> Option<(String, String)> {
    for (_, t) in TEMPLATES {
        let Some(caps) = match_pattern(t.title_en, title) else {
            continue;
        };
        let params: Value = caps
            .into_iter()
            .map(|(k, v)| (k, Value::String(v)))
            .collect::<serde_json::Map<_, _>>()
            .into();
        let title_bn = substitute(t.title_bn, &params, true);
        let body_bn = match (t.body_en, t.body_bn) {
            (Some(body_en), Some(body_bn_pat)) => match match_pattern(body_en, body) {
                Some(body_caps) => {
                    let body_params: Value = body_caps
                        .into_iter()
                        .map(|(k, v)| (k, Value::String(v)))
                        .collect::<serde_json::Map<_, _>>()
                        .into();
                    substitute(body_bn_pat, &body_params, true)
                }
                None => body.to_string(),
            },
            _ => body.to_string(),
        };
        return Some((title_bn, body_bn));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Every template's English rendering, with representative params.
    /// Call sites store this exact English text as the fallback, so
    /// any drift between template and call site shows up here.
    #[test]
    fn english_rendering_matches_stored_fallback() {
        let cases: &[(&str, Value, &str, Option<&str>)] = &[
            (
                "order_placed",
                json!({"order_number": "NK-1001"}),
                "Order NK-1001 placed",
                None,
            ),
            (
                "order_new_seller",
                json!({"order_number": "NK-1001", "store": "Demo Store", "total": 1199, "items": 2}),
                "New order NK-1001 on Demo Store",
                Some("৳1199 · 2 item(s)"),
            ),
            (
                "order_deleted_by_buyer",
                json!({"order_number": "NK-1001"}),
                "Order NK-1001 was deleted by the buyer",
                None,
            ),
            (
                "order_cancelled_by_buyer",
                json!({"order_number": "NK-1001"}),
                "Order NK-1001 was cancelled by the buyer",
                None,
            ),
            (
                "kyc_re_review",
                json!({"store_id": "demo-store"}),
                "KYC documents changed — re-review needed",
                Some(
                    "Store demo-store uploaded new KYC documents after approval; \
                     its verification is back under review.",
                ),
            ),
            (
                "order_status_changed",
                json!({"order_number": "NK-1001", "status": "shipped"}),
                "Order NK-1001 is now shipped",
                None,
            ),
            (
                "dispute_new",
                json!({"order_number": "NK-1001"}),
                "New dispute on order NK-1001",
                None,
            ),
            (
                "dispute_buyer_replied",
                json!({"order_number": "NK-1001"}),
                "Buyer replied on dispute for order NK-1001",
                None,
            ),
            (
                "dispute_buyer_escalated",
                json!({"order_number": "NK-1001"}),
                "Buyer escalated the dispute on order NK-1001 to mediation",
                None,
            ),
            (
                "dispute_counter_offer_accepted",
                json!({"order_number": "NK-1001", "amount": 500}),
                "Buyer accepted your counter-offer (৳500) on order NK-1001",
                None,
            ),
            (
                "dispute_seller_replied",
                json!({"order_number": "NK-1001"}),
                "Seller replied on your dispute for order NK-1001",
                None,
            ),
            (
                "dispute_resolved",
                json!({"order_number": "NK-1001", "resolution": "refund"}),
                "Your dispute on order NK-1001 was resolved (refund)",
                None,
            ),
            (
                "dispute_seller_escalated",
                json!({"order_number": "NK-1001"}),
                "Seller escalated the dispute on order NK-1001 to mediation",
                None,
            ),
            (
                "dispute_counter_offer",
                json!({"order_number": "NK-1001", "amount": 500}),
                "Seller proposed a ৳500 refund on your dispute for order NK-1001",
                None,
            ),
            (
                "dispute_goods_received",
                json!({"order_number": "NK-1001"}),
                "Seller received your returned goods for order NK-1001",
                None,
            ),
            (
                "payout_requested",
                json!({"amount": 5000, "method": "bKash"}),
                "Payout requested: ৳5000 via bKash",
                Some("Demo only — no real money moves. Arrives in 1–2 working days (demo)."),
            ),
            (
                "question_new",
                json!({"product": "Wireless Mouse"}),
                "New question on Wireless Mouse",
                None,
            ),
            (
                "payout_destination_changed",
                json!({"store_id": "az", "method": "bKash"}),
                "Payout destination changed",
                None,
            ),
            (
                "dispute_support_replied",
                json!({}),
                "Nook support replied to your dispute",
                None,
            ),
            (
                "kyc_approved",
                json!({"store": "AZ Store"}),
                "Your store AZ Store is verified",
                Some("KYC approved — you can now publish products."),
            ),
            (
                "kyc_rejected",
                json!({"store": "AZ Store"}),
                "KYC for AZ Store was not approved",
                None,
            ),
            (
                "commission_approved",
                json!({"amount": 250}),
                "Commission approved: ৳250",
                None,
            ),
            (
                "commission_reversed",
                json!({"amount": 250}),
                "Commission reversed: ৳250",
                None,
            ),
            (
                "commission_paid",
                json!({"amount": 250}),
                "Commission paid: ৳250",
                None,
            ),
            (
                "payout_approved",
                json!({"amount": 5000}),
                "Payout approved: ৳5000",
                None,
            ),
            (
                "payout_rejected",
                json!({"amount": 5000}),
                "Payout request was not approved: ৳5000",
                None,
            ),
            (
                "payout_paid",
                json!({"amount": 5000}),
                "Payout paid: ৳5000",
                Some("Recorded as paid by Nook."),
            ),
            (
                "choice_awarded",
                json!({"product": "Mouse"}),
                "Mouse received the Nook Choice badge",
                None,
            ),
            (
                "choice_revoked",
                json!({"product": "Mouse"}),
                "Nook Choice badge removed from Mouse",
                None,
            ),
            (
                "delivery_on_the_way",
                json!({"order_number": "NK-1001", "rider": "Rahim"}),
                "Your order NK-1001 is on the way",
                Some("Rahim has received your parcel. Track the delivery live."),
            ),
            (
                "delivery_next",
                json!({"order_number": "NK-1001", "rider": "Rahim"}),
                "Your delivery is next",
                Some("Rahim is now heading to you with order NK-1001."),
            ),
            (
                "delivery_completed",
                json!({"order_number": "NK-1001"}),
                "Order NK-1001 delivered",
                Some("Your parcel has been delivered. Thank you for shopping on Nook."),
            ),
            (
                "delivery_failed",
                json!({"order_number": "NK-1001"}),
                "Delivery attempt failed for order NK-1001",
                Some("The rider could not complete this delivery. The seller will contact you."),
            ),
            (
                "delivery_assigned_rider",
                json!({"order_number": "NK-1001"}),
                "New delivery assigned: order NK-1001",
                Some("Open the rider page to accept the parcel from the seller."),
            ),
            (
                "rider_invited",
                json!({"store": "AZ Store"}),
                "AZ Store invited you to deliver",
                Some("Accept the invitation to start receiving deliveries."),
            ),
        ];
        assert_eq!(
            TEMPLATES.len(),
            cases.len(),
            "test must cover every template"
        );
        for (key, params, title_en, body_en) in cases {
            let (title, body) = render_template(key, params, "en")
                .unwrap_or_else(|| panic!("template {key} must exist"));
            assert_eq!(title, *title_en, "EN title for {key}");
            assert_eq!(body.as_deref(), *body_en, "EN body for {key}");
        }
    }

    #[test]
    fn bangla_rendering() {
        let cases: &[(&str, Value, &str, Option<&str>)] = &[
            (
                "order_placed",
                json!({"order_number": "NK-1001"}),
                "অর্ডার NK-1001 দেওয়া হয়েছে",
                None,
            ),
            (
                "order_new_seller",
                json!({"order_number": "NK-1001", "store": "Demo Store", "total": 1199, "items": 2}),
                "Demo Store-এ নতুন অর্ডার NK-1001",
                Some("৳১১৯৯ · ২টি আইটেম"),
            ),
            (
                "order_deleted_by_buyer",
                json!({"order_number": "NK-1001"}),
                "ক্রেতা অর্ডার NK-1001 মুছে দিয়েছেন",
                None,
            ),
            (
                "order_cancelled_by_buyer",
                json!({"order_number": "NK-1001"}),
                "ক্রেতা অর্ডার NK-1001 বাতিল করেছেন",
                None,
            ),
            (
                "kyc_re_review",
                json!({"store_id": "demo-store"}),
                "KYC ডকুমেন্ট পরিবর্তন হয়েছে — আবার যাচাই প্রয়োজন",
                Some(
                    "স্টোর demo-store অনুমোদনের পর নতুন KYC ডকুমেন্ট আপলোড করেছে; \
                     যাচাই আবার চলছে।",
                ),
            ),
            (
                "order_status_changed",
                json!({"order_number": "NK-1001", "status": "shipped"}),
                "অর্ডার NK-1001 এখন পাঠানো হয়েছে",
                None,
            ),
            (
                "dispute_new",
                json!({"order_number": "NK-1001"}),
                "অর্ডার NK-1001-এ নতুন বিরোধ",
                None,
            ),
            (
                "dispute_buyer_replied",
                json!({"order_number": "NK-1001"}),
                "ক্রেতা অর্ডার NK-1001-এর বিরোধে উত্তর দিয়েছেন",
                None,
            ),
            (
                "dispute_buyer_escalated",
                json!({"order_number": "NK-1001"}),
                "ক্রেতা অর্ডার NK-1001-এর বিরোধ মধ্যস্থতায় পাঠিয়েছেন",
                None,
            ),
            (
                "dispute_counter_offer_accepted",
                json!({"order_number": "NK-1001", "amount": 500}),
                "ক্রেতা অর্ডার NK-1001-এর জন্য আপনার পাল্টা প্রস্তাব (৳৫০০) গ্রহণ করেছেন",
                None,
            ),
            (
                "dispute_seller_replied",
                json!({"order_number": "NK-1001"}),
                "বিক্রেতা অর্ডার NK-1001-এর বিরোধে উত্তর দিয়েছেন",
                None,
            ),
            (
                "dispute_resolved",
                json!({"order_number": "NK-1001", "resolution": "refund"}),
                "অর্ডার NK-1001-এর বিরোধ সমাধান হয়েছে (রিফান্ড)",
                None,
            ),
            (
                "dispute_seller_escalated",
                json!({"order_number": "NK-1001"}),
                "বিক্রেতা অর্ডার NK-1001-এর বিরোধ মধ্যস্থতায় পাঠিয়েছেন",
                None,
            ),
            (
                "dispute_counter_offer",
                json!({"order_number": "NK-1001", "amount": 500}),
                "বিক্রেতা অর্ডার NK-1001-এর বিরোধে ৳৫০০ রিফান্ডের প্রস্তাব দিয়েছেন",
                None,
            ),
            (
                "dispute_goods_received",
                json!({"order_number": "NK-1001"}),
                "বিক্রেতা অর্ডার NK-1001-এর জন্য আপনার ফেরত পাঠানো পণ্য পেয়েছেন",
                None,
            ),
            (
                "payout_requested",
                json!({"amount": 5000, "method": "bKash"}),
                "পেআউটের অনুরোধ: bKash-এর মাধ্যমে ৳৫০০০",
                Some("শুধু ডেমো — আসল টাকা স্থানান্তর হয় না। ১–২ কর্মদিবসের মধ্যে আসবে (ডেমো)।"),
            ),
            (
                "question_new",
                json!({"product": "Wireless Mouse"}),
                "Wireless Mouse-এ নতুন প্রশ্ন",
                None,
            ),
            (
                "payout_destination_changed",
                json!({"store_id": "az", "method": "bKash"}),
                "পেআউটের গন্তব্য পরিবর্তন হয়েছে",
                None,
            ),
            (
                "dispute_support_replied",
                json!({}),
                "Nook সাপোর্ট আপনার বিরোধে উত্তর দিয়েছে",
                None,
            ),
            (
                "kyc_approved",
                json!({"store": "AZ Store"}),
                "আপনার স্টোর AZ Store যাচাই সম্পন্ন হয়েছে",
                Some("KYC অনুমোদিত — এখন আপনি পণ্য প্রকাশ করতে পারবেন।"),
            ),
            (
                "kyc_rejected",
                json!({"store": "AZ Store"}),
                "AZ Store-এর KYC অনুমোদিত হয়নি",
                None,
            ),
            (
                "commission_approved",
                json!({"amount": 250}),
                "কমিশন অনুমোদিত: ৳২৫০",
                None,
            ),
            (
                "commission_reversed",
                json!({"amount": 250}),
                "কমিশন ফেরত নেওয়া হয়েছে: ৳২৫০",
                None,
            ),
            (
                "commission_paid",
                json!({"amount": 250}),
                "কমিশন পরিশোধ হয়েছে: ৳২৫০",
                None,
            ),
            (
                "payout_approved",
                json!({"amount": 5000}),
                "পেআউট অনুমোদিত: ৳৫০০০",
                None,
            ),
            (
                "payout_rejected",
                json!({"amount": 5000}),
                "পেআউটের অনুরোধ অনুমোদিত হয়নি: ৳৫০০০",
                None,
            ),
            (
                "payout_paid",
                json!({"amount": 5000}),
                "পেআউট পরিশোধ হয়েছে: ৳৫০০০",
                Some("Nook পরিশোধ হিসেবে রেকর্ড করেছে।"),
            ),
            (
                "choice_awarded",
                json!({"product": "Mouse"}),
                "Mouse Nook Choice ব্যাজ পেয়েছে",
                None,
            ),
            (
                "choice_revoked",
                json!({"product": "Mouse"}),
                "Mouse থেকে Nook Choice ব্যাজ সরানো হয়েছে",
                None,
            ),
            (
                "delivery_on_the_way",
                json!({"order_number": "NK-1001", "rider": "Rahim"}),
                "আপনার অর্ডার NK-1001 ডেলিভারির পথে",
                Some("Rahim আপনার পার্সেলটি গ্রহণ করেছেন। লাইভ ট্র্যাক করুন।"),
            ),
            (
                "delivery_next",
                json!({"order_number": "NK-1001", "rider": "Rahim"}),
                "আপনার ডেলিভারি পরবর্তী",
                Some("Rahim এখন অর্ডার NK-1001 নিয়ে আপনার দিকে আসছেন।"),
            ),
            (
                "delivery_completed",
                json!({"order_number": "NK-1001"}),
                "অর্ডার NK-1001 ডেলিভারি সম্পন্ন",
                Some("আপনার পার্সেলটি ডেলিভারি সম্পন্ন হয়েছে। Nook-এ কেনাকাটার জন্য ধন্যবাদ।"),
            ),
            (
                "delivery_failed",
                json!({"order_number": "NK-1001"}),
                "অর্ডার NK-1001-এর ডেলিভারি চেষ্টা ব্যর্থ হয়েছে",
                Some("রাইডার এই ডেলিভারি সম্পন্ন করতে পারেননি। বিক্রেতা আপনার সাথে যোগাযোগ করবেন।"),
            ),
            (
                "delivery_assigned_rider",
                json!({"order_number": "NK-1001"}),
                "নতুন ডেলিভারি দেওয়া হয়েছে: অর্ডার NK-1001",
                Some("বিক্রেতার কাছ থেকে পার্সেল গ্রহণ করতে রাইডার পেজ খুলুন।"),
            ),
            (
                "rider_invited",
                json!({"store": "AZ Store"}),
                "AZ Store আপনাকে ডেলিভারির জন্য আমন্ত্রণ জানিয়েছে",
                Some("ডেলিভারি পেতে আমন্ত্রণটি গ্রহণ করুন।"),
            ),
        ];
        assert_eq!(
            TEMPLATES.len(),
            cases.len(),
            "test must cover every template"
        );
        for (key, params, title_bn, body_bn) in cases {
            let (title, body) = render_template(key, params, "bn")
                .unwrap_or_else(|| panic!("template {key} must exist"));
            assert_eq!(title, *title_bn, "BN title for {key}");
            assert_eq!(body.as_deref(), *body_bn, "BN body for {key}");
        }
    }

    /// True when `s` contains a UUID-shaped `8-4-4-4-12` hex run.
    fn contains_uuid(s: &str) -> bool {
        let hex = |c: u8| c.is_ascii_hexdigit();
        s.as_bytes().windows(36).any(|w| {
            w[8] == b'-'
                && w[13] == b'-'
                && w[18] == b'-'
                && w[23] == b'-'
                && w[..8].iter().all(|c| hex(*c))
                && w[9..13].iter().all(|c| hex(*c))
                && w[14..18].iter().all(|c| hex(*c))
                && w[19..23].iter().all(|c| hex(*c))
                && w[24..].iter().all(|c| hex(*c))
        })
    }

    #[test]
    fn dispute_escalation_titles_use_order_number_not_uuid() {
        // Loop 3, E4 P2: the escalated-dispute titles showed the raw
        // order UUID ("Seller escalated the dispute on order
        // 85a113dc-…"). The call sites now pass the human order number;
        // the templates render it verbatim in both languages.
        for key in ["dispute_seller_escalated", "dispute_buyer_escalated"] {
            for lang in ["en", "bn"] {
                let (title, _) =
                    render_template(key, &json!({"order_number": "NK-1001"}), lang).unwrap();
                assert!(
                    title.contains("NK-1001"),
                    "{key} [{lang}] must show the order number, got: {title}"
                );
                assert!(
                    !contains_uuid(&title),
                    "{key} [{lang}] must not contain a UUID, got: {title}"
                );
            }
        }
        // Exact wording for the reported template, both languages.
        let (title, _) = render_template(
            "dispute_seller_escalated",
            &json!({"order_number": "NK-1001"}),
            "en",
        )
        .unwrap();
        assert_eq!(
            title,
            "Seller escalated the dispute on order NK-1001 to mediation"
        );
        let (title, _) = render_template(
            "dispute_seller_escalated",
            &json!({"order_number": "NK-1001"}),
            "bn",
        )
        .unwrap();
        assert_eq!(title, "বিক্রেতা অর্ডার NK-1001-এর বিরোধ মধ্যস্থতায় পাঠিয়েছেন");
    }

    /// Loop 23 (E6 P2): legacy rows (no template_key) reverse-match
    /// their stored English text and render Bangla, BN digits included.
    #[test]
    fn legacy_rows_render_bangla() {
        let cases: &[(&str, &str, &str, &str)] = &[
            (
                "New order NK-1042 on Demo Store",
                "৳1459 · 1 item(s)",
                "Demo Store-এ নতুন অর্ডার NK-1042",
                "৳১৪৫৯ · ১টি আইটেম",
            ),
            (
                "Order NK-1042 was deleted by the buyer",
                "",
                "ক্রেতা অর্ডার NK-1042 মুছে দিয়েছেন",
                "",
            ),
            (
                "Order NK-1042 was cancelled by the buyer",
                "",
                "ক্রেতা অর্ডার NK-1042 বাতিল করেছেন",
                "",
            ),
            (
                "Order NK-1042 placed",
                "",
                "অর্ডার NK-1042 দেওয়া হয়েছে",
                "",
            ),
            (
                "Order NK-1042 is now shipped",
                "",
                "অর্ডার NK-1042 এখন পাঠানো হয়েছে",
                "",
            ),
            // Legacy dispute rows carry the raw order UUID — verbatim.
            (
                "New dispute on order 85a113dc-1234-5678-9abc-def012345678",
                "Item arrived damaged",
                "অর্ডার 85a113dc-1234-5678-9abc-def012345678-এ নতুন বিরোধ",
                "Item arrived damaged", // user-authored body kept
            ),
            (
                "Buyer accepted your counter-offer (৳500) on order NK-1042",
                "",
                "ক্রেতা অর্ডার NK-1042-এর জন্য আপনার পাল্টা প্রস্তাব (৳৫০০) গ্রহণ করেছেন",
                "",
            ),
            (
                "Payout requested: ৳5000 via bKash",
                "Demo only — no real money moves. Arrives in 1–2 working days (demo).",
                "পেআউটের অনুরোধ: bKash-এর মাধ্যমে ৳৫০০০",
                "শুধু ডেমো — আসল টাকা স্থানান্তর হয় না। ১–২ কর্মদিবসের মধ্যে আসবে (ডেমো)।",
            ),
            (
                "KYC documents changed — re-review needed",
                "Store demo-store uploaded new KYC documents after approval; its verification is back under review.",
                "KYC ডকুমেন্ট পরিবর্তন হয়েছে — আবার যাচাই প্রয়োজন",
                "স্টোর demo-store অনুমোদনের পর নতুন KYC ডকুমেন্ট আপলোড করেছে; যাচাই আবার চলছে।",
            ),
            (
                "New question on Wireless Mouse",
                "Does it come in black?",
                "Wireless Mouse-এ নতুন প্রশ্ন",
                "Does it come in black?",
            ),
            (
                "Your dispute on order NK-1042 was resolved (refund)",
                "",
                "অর্ডার NK-1042-এর বিরোধ সমাধান হয়েছে (রিফান্ড)",
                "",
            ),
        ];
        for (title, body, title_bn, body_bn) in cases {
            assert_eq!(
                render_legacy_bn(title, body),
                Some((title_bn.to_string(), body_bn.to_string())),
                "legacy {title:?}"
            );
        }
        // Round-trip: every template's stored English renders back to
        // its Bangla form (body only where the template owns the body).
        for (key, t) in TEMPLATES {
            let params = json!({
                "order_number": "NK-1", "store": "Demo Store", "total": 100,
                "items": 2, "store_id": "demo-store", "status": "shipped",
                "amount": 50, "resolution": "refund", "method": "bKash",
                "product": "Mouse", "rider": "Rahim"
            });
            let (title_en, body_en) = render_template(key, &params, "en").unwrap();
            let (title_bn, body_bn) = render_template(key, &params, "bn").unwrap();
            let stored_body = body_en.clone().unwrap_or_default();
            let (got_title, got_body) = render_legacy_bn(&title_en, &stored_body)
                .unwrap_or_else(|| panic!("legacy round-trip must match {key}"));
            assert_eq!(got_title, title_bn, "legacy title {key}");
            assert_eq!(
                got_body,
                body_bn.unwrap_or(stored_body),
                "legacy body {key}"
            );
        }
    }

    #[test]
    fn legacy_unknown_rows_left_verbatim() {
        // Nothing the system generates: no match, caller keeps stored text.
        assert_eq!(render_legacy_bn("Shipped", ""), None);
        assert_eq!(render_legacy_bn("Hello from admin", "Welcome!"), None);
        // Look-alikes with invalid captures must not match.
        assert_eq!(
            render_legacy_bn("Order was placed yesterday by someone", ""),
            None
        );
        assert_eq!(
            render_legacy_bn(
                "Buyer accepted your counter-offer (৳lots) on order NK-1",
                ""
            ),
            None
        );
        // Title matches, body does not: title translates, body verbatim.
        assert_eq!(
            render_legacy_bn("New order NK-1 on Demo Store", "custom note"),
            Some((
                "Demo Store-এ নতুন অর্ডার NK-1".to_string(),
                "custom note".to_string()
            ))
        );
    }

    #[test]
    fn unknown_key_and_status_fallbacks() {
        assert!(render_template("no_such_key", &json!({}), "bn").is_none());
        // Unknown status / resolution pass through verbatim in BN.
        let (title, _) = render_template(
            "order_status_changed",
            &json!({"order_number": "NK-1", "status": "weird"}),
            "bn",
        )
        .unwrap();
        assert_eq!(title, "অর্ডার NK-1 এখন weird");
        let (title, _) = render_template(
            "dispute_resolved",
            &json!({"order_number": "NK-1", "resolution": "other"}),
            "bn",
        )
        .unwrap();
        assert_eq!(title, "অর্ডার NK-1-এর বিরোধ সমাধান হয়েছে (other)");
        // Non-bn lang renders English.
        let (title, _) =
            render_template("order_placed", &json!({"order_number": "NK-1"}), "fr").unwrap();
        assert_eq!(title, "Order NK-1 placed");
        // Missing param renders empty, never leaks the placeholder.
        let (title, _) = render_template("order_placed", &json!({}), "en").unwrap();
        assert_eq!(title, "Order  placed");
    }
}
