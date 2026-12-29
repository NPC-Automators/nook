//! Product browsing + reviews (W3).
//!
//! Mount at `/api/v1` (see [`router`]). Read-only browsing is public;
//! review writes require [`AuthUser`].
//!
//! Frontend semantics mirrored from `public/market-assets/`:
//! departments are `categories` rows with `parent_id IS NULL`,
//! subcategories are their children, and a product's `sub` stores the
//! subcategory NAME (e.g. "Sneakers") — except seller-created rows,
//! which store the subcategory ID verbatim (e.g.
//! "footwear-sneakers"). Reads match EITHER form (see
//! [`resolve_filters`] / [`apply_filters`] and the department counts):
//! old id-stored rows and name-stored rows both resolve. Default sort
//! (`best_match`) is `sold DESC`, matching the frontend's "featured"/"best".

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;
use sqlx::sqlite::SqliteQueryResult;
use sqlx::{QueryBuilder, Row, Sqlite};
use uuid::Uuid;

use super::coins::grant_review_coins;
use super::notifications::{notify, store_owner_id};
use crate::auth::AuthUser;
use crate::error::{ApiError, Result};
use crate::models::product::{
    Department, DsrDimension, ProductCoupon, ProductDetail, ProductImage, ProductRow,
    ProductSummary, ProductVariant, Review, ReviewHistogram, ReviewSummary, StoreDetail, StoreDsr,
    StoreFeedbackItem, StoreFeedbackSummary, StoreRef, StoreSummary, Subcategory, Suggestion,
    PRODUCT_COLUMNS,
};
use crate::models::{
    de_limit, de_opt_f64, de_opt_i64, de_page, de_per_page_opt, ApiResponse, Paginated, Pagination,
};
use crate::ratelimit::{check_rate, check_write_churn, limits::QA_PER_MIN, limits::REVIEW_PER_MIN};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/products", get(list_products))
        // Loop 43 (E7 P3): scoped facet counts. Static segment, so
        // it wins over `/products/:id` ("facets" is a reserved id).
        .route("/products/facets", get(product_facets))
        .route("/products/:id", get(get_product))
        .route("/products/:id/related", get(related_products))
        .route(
            "/products/:id/qa",
            get(list_product_qa).post(create_product_qa),
        )
        .route(
            "/products/:id/reviews",
            get(list_reviews).post(create_review),
        )
        .route("/reviews/:id", patch(update_review))
        .route("/reviews/:id/helpful", post(mark_helpful))
        .route("/departments", get(list_departments))
        .route("/departments/:id", get(get_department))
        .route("/search/suggestions", get(search_suggestions))
        .route("/stores", get(list_stores))
        .route("/stores/:id", get(get_store))
        .route("/stores/:id/products", get(list_store_products))
        .route("/stores/:id/feedback", get(list_store_feedback))
        .route(
            "/stores/:id/feedback-summary",
            get(get_store_feedback_summary),
        )
}

// ---------------------------------------------------------------------------
// Product list
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ProductListQuery {
    pub q: Option<String>,
    pub category: Option<String>,
    /// `?department=` alias for `category` (Council Loop 3, E1 BE note):
    /// dept pages link `/?department=<id>` and the frontend translates it
    /// to `category` before calling the API, but a direct
    /// `?department=appliances` API call silently returned the whole
    /// catalogue. `category` wins when both are given.
    pub department: Option<String>,
    pub sub: Option<String>,
    pub brand: Option<String>,
    pub store: Option<String>,
    // Loop 50: empty numeric filter = absent (`min_price=`),
    // uniform with empty string params (see models::de_page).
    #[serde(default, deserialize_with = "de_opt_i64")]
    pub min_price: Option<i64>,
    #[serde(default, deserialize_with = "de_opt_i64")]
    pub max_price: Option<i64>,
    #[serde(default, deserialize_with = "de_opt_f64")]
    pub min_rating: Option<f64>,
    /// `?rating=` alias for `min_rating` (same note): `?rating=4` means
    /// rating >= 4. `min_rating` wins when both are given.
    #[serde(default, deserialize_with = "de_opt_f64")]
    pub rating: Option<f64>,
    /// Boolean facet: "true"/"1"/"yes" on (case-insensitive);
    /// anything else — including "false"/"0"/"no" — is a 400
    /// (Loop 28, E7 P3-6; Loop 39 B1: an explicit false used to
    /// silently widen to the unfiltered catalogue, so it now fails
    /// closed naming the param; omit the param for no filter).
    pub choice: Option<String>,
    pub free_shipping: Option<String>,
    pub in_stock: Option<String>,
    /// best_match (default) | price_asc | price_desc | rating | newest | orders | discount.
    /// Frontend aliases accepted: featured→best_match, low→price_asc,
    /// high→price_desc, best→orders, new→newest. An unknown value is a
    /// 400 (Council Loop 1, E15 P3) — the frontend only ever sends the
    /// values above (verified against market.js/discovery.js/storefront.js),
    /// so nothing it sends is rejected.
    pub sort: Option<String>,
    /// Pagination (kept flat here, NOT `#[serde(flatten)]` — flattened
    /// structs fail to parse `?page=2&per_page=20` under serde_urlencoded).
    #[serde(default = "default_page", deserialize_with = "de_page")]
    pub page: u32,
    /// Explicit `per_page`, `None` when absent/empty (Loop 50).
    #[serde(default, deserialize_with = "de_per_page_opt")]
    pub per_page: Option<u32>,
    /// `?limit=` alias for `per_page` (FIX-B1), precedence
    /// documented Loop 50 (E7 P3-3): an explicit `per_page`
    /// WINS; `limit` applies only when `per_page` is absent
    /// (or empty). So `?limit=5&per_page=2` pages by 2, while
    /// `?limit=5` alone pages like `?per_page=5`. Neither given
    /// → the default 20. `page=0` / `per_page=0` / `limit=0`
    /// are a 400 (Loop 30 P2); empty values mean absent
    /// (Loop 50, uniform with `sort=` / `department=`).
    #[serde(default, deserialize_with = "de_limit")]
    pub limit: Option<u32>,
}

fn default_page() -> u32 {
    1
}

impl ProductListQuery {
    fn pagination(&self) -> Pagination {
        Pagination {
            page: self.page,
            // Loop 50 precedence: explicit per_page wins; limit
            // is the alias only when per_page is absent.
            per_page: self.per_page.or(self.limit).unwrap_or(20),
        }
    }
}

/// Strip NUL/control characters from a text query param
/// (Loop 50, E7 P3-1). A control byte used to change search
/// semantics three ways: `q=%00shoe` returned the whole
/// catalogue (725 — the token `\0shoe` reached SQLite LIKE,
/// whose pattern effectively truncated at the NUL), while
/// `q=shoe%00black` returned 5 and `q=%00` returned 0.
/// Contract now: control characters (Unicode Cc: NUL, C0/C1,
/// DEL) are REMOVED before any matching, so `%00shoe` searches
/// exactly `shoe` (33) and `shoe%00black` searches `shoeblack`.
/// Whitespace controls (tab/newline/CR/VT/FF) become a plain
/// space — they were already token separators. Applied to `q`
/// on products/facets/suggestions/stores and to every other
/// text param on the same paths (category/department/sub/
/// brand/store/sort/attr keys+values/boolean facets), so no
/// control byte ever reaches a LIKE/GLOB pattern or an
/// equality bind.
fn strip_control_chars(s: &str) -> String {
    s.chars()
        .filter_map(|c| {
            if matches!(c, '\t' | '\n' | '\r' | '\u{b}' | '\u{c}') {
                Some(' ')
            } else if c.is_control() {
                None
            } else {
                Some(c)
            }
        })
        .collect()
}

/// Clean one optional text param: trim, strip control chars
/// ([`strip_control_chars`]), and treat empty/blank as ABSENT
/// (Loop 41/50 empty-value contract). Fail-closed edge: a
/// value made ONLY of control chars (`q=%00`, `department=%00`)
/// is NOT absent — it stays present (raw) so it matches
/// nothing / 400s as an unknown sort, never silently widening
/// to the whole catalogue the way dropping it would. The raw
/// control-only value is safe to bind: as a `q` it tokenizes
/// to no usable token (`1 = 0`), and as a filter/sort it
/// simply never equals a stored value / known sort.
fn clean_text_param(v: &Option<String>) -> Option<String> {
    let raw = v.as_deref()?.trim();
    if raw.is_empty() {
        return None;
    }
    let cleaned = strip_control_chars(raw);
    let cleaned = cleaned.trim();
    if cleaned.is_empty() {
        Some(raw.to_string())
    } else {
        Some(cleaned.to_string())
    }
}

#[derive(Debug, Clone, Default)]
struct ListFilters {
    q: Option<String>,
    category: Option<String>,
    sub_name: Option<String>,
    /// The raw subcategory IDs matching `sub`, when it resolved to one
    /// or more `categories` rows: reads match `p.sub` by name OR by any
    /// of these ids, because seller-created rows store the id verbatim
    /// while catalogue rows store the name. A bare name shared by
    /// several departments resolves to ALL of them (FIX-B1) — the ids
    /// are OR'd, never an arbitrary first row.
    sub_ids: Vec<String>,
    /// Parent department id of the resolved subcategory, set only when
    /// `sub` was given as a subcategory id (round-2 fix B2-13): the
    /// sub filter is then scoped to its own department, so a sub name
    /// shared by several departments cannot leak across departments.
    sub_parent: Option<String>,
    brand: Option<String>,
    store_id: Option<String>,
    min_price: Option<i64>,
    max_price: Option<i64>,
    min_rating: Option<f64>,
    choice: bool,
    free_shipping: bool,
    in_stock: bool,
    sort: String,
    /// Attribute facets (`?attr_Color=Red`, grouped by key; repeated
    /// values for one key are OR, different keys are AND), from
    /// `product_attributes` — see [`apply_filters`].
    attrs: Vec<(String, Vec<String>)>,
}

/// Strict boolean facet param (Loop 28, E7 P3-6): same contract as
/// `sort` — a typo'd value is a 400 naming the accepted values, not
/// a silently widened result set. The frontend only ever sends
/// "true" or omits the param (discovery.js/market.js conditional
/// spreads, verified), so nothing it sends is rejected.
/// Strict numeric range params (Loop 29, E7 P3-8): the remainder of
/// the Loop-28 silent-ignore family. `min_price=-100` used to widen
/// to the whole catalogue, `min_price > max_price` and
/// `rating=5.5` silently returned empty, `rating=-1` silently
/// widened — all now 400 naming the param, same contract as
/// `sort` / the boolean facets. Both rating spellings are validated
/// even when `min_rating` wins over the `rating` alias, so a bad
/// value is never silently dropped. Prices are integer taka >= 0;
/// ratings are 0..=5 (finite — `rating=NaN` parses as f64 NaN and
/// must not slip through as a comparison that matches nothing).
/// Loop 30 (P2): an unknown query param (`?bogus=1`, a typo'd
/// `?categroy=men`) used to be silently ignored, returning the
/// whole catalogue as if no filter was asked for — the same
/// silent-widening family as unknown `sort` / bad ranges. It is
/// now a 400 naming the param. `attr_<key>` facets stay accepted.
/// Applies to `/products` and `/stores/:id/products` (both resolve
/// through [`resolve_filters`]); the frontend only ever sends the
/// names below (verified in market.js/discovery.js/catalog.js).
fn validate_known_params(raw_query: &[(String, String)]) -> Result<()> {
    const KNOWN: &[&str] = &[
        "q",
        "category",
        "department",
        "sub",
        "brand",
        "store",
        "min_price",
        "max_price",
        "min_rating",
        "rating",
        "choice",
        "free_shipping",
        "in_stock",
        "sort",
        "page",
        "per_page",
        "limit",
    ];
    for (key, _) in raw_query {
        if KNOWN.contains(&key.as_str()) {
            continue;
        }
        // Loop 51 (E7 P3-2): tracking params from shared/ad
        // links (`utm_*`, `fbclid`, `gclid`, `msclkid`) are
        // ignored, not a 400 — see
        // [`crate::models::is_tracking_query_param`]. This
        // parser serves /products, /products/facets and
        // /stores/:id/products.
        if crate::models::is_tracking_query_param(key) {
            continue;
        }
        if key
            .strip_prefix("attr_")
            .is_some_and(|k| !k.trim().is_empty())
        {
            continue;
        }
        return Err(ApiError::BadRequest(format!(
            "unknown query parameter '{key}': expected one of {} (or attr_<key>)",
            KNOWN.join(", ")
        )));
    }
    Ok(())
}

fn validate_range_params(q: &ProductListQuery) -> Result<()> {
    if let Some(v) = q.min_price {
        if v < 0 {
            return Err(ApiError::BadRequest(format!(
                "invalid min_price '{v}': expected a price of 0 or more"
            )));
        }
    }
    if let Some(v) = q.max_price {
        if v < 0 {
            return Err(ApiError::BadRequest(format!(
                "invalid max_price '{v}': expected a price of 0 or more"
            )));
        }
    }
    if let (Some(min), Some(max)) = (q.min_price, q.max_price) {
        if min > max {
            return Err(ApiError::BadRequest(format!(
                "invalid price range: min_price '{min}' is greater than max_price '{max}'"
            )));
        }
    }
    for (name, value) in [("min_rating", q.min_rating), ("rating", q.rating)] {
        if let Some(v) = value {
            if !v.is_finite() || !(0.0..=5.0).contains(&v) {
                return Err(ApiError::BadRequest(format!(
                    "invalid {name} '{v}': expected a rating between 0 and 5"
                )));
            }
        }
    }
    Ok(())
}

fn parse_bool_param(name: &str, v: &Option<String>) -> Result<bool> {
    // Loop 50: control chars stripped like every text param
    // (`choice=%00true` = `choice=true`); a control-only value
    // stays present and 400s below, never silently absent.
    let cleaned = clean_text_param(v).map(|s| s.to_ascii_lowercase());
    match cleaned.as_deref() {
        // Loop 41 empty-value consistency: `choice=` is absent,
        // like `q=`/`category=`/`sort=` (but `choice=false`
        // stays a 400, Loop 39).
        None | Some("") => Ok(false),
        Some("true") | Some("1") | Some("yes") => Ok(true),
        // Loop 39 (B1): "false"/"0"/"no" used to mean "no filter",
        // silently widening to the whole catalogue for an API
        // consumer who asked for the complement. Fail closed with a
        // 400 naming the param (same contract as a typo'd value);
        // the frontend only ever sends "true" or omits the param.
        Some(other) => Err(ApiError::BadRequest(format!(
            "unknown {name} '{other}': expected one of true, 1, yes \
             (omit {name} for no filter)"
        ))),
    }
}

/// Escape `%`, `_` and `\` so a user query cannot widen a LIKE pattern.
pub(crate) fn escape_like(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if matches!(c, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// Bangla → Latin alias map for product search (Loop 15 P2). The
/// catalogue's names/brands/descriptions are Latin-script, so a Bangla
/// query (`শাড়ি`) matched nothing while the Latin spelling (`saree`)
/// found the product. Full transliteration is out of scope; this map
/// covers the common shopping nouns (plus colours, so `লাল শাড়ি` →
/// `red saree`) and is deliberately small and reviewable. Unknown
/// Bangla tokens are left as-is — they simply match nothing, exactly
/// as before — and Latin queries never reach this map, so Latin search
/// behaviour is unchanged.
const BANGLA_TO_LATIN: &[(&str, &str)] = &[
    ("শাড়ি", "saree"),
    ("শাড়ী", "saree"),
    // Same words with the precomposed RRA letter (U+09DC) instead of
    // ড + nukta — some keyboards emit the single codepoint.
    ("শা\u{9DC}ি", "saree"),
    ("শা\u{9DC}ী", "saree"),
    ("সালোয়ার", "salwar"),
    ("কামিজ", "kameez"),
    ("কুর্তা", "kurta"),
    ("কুর্তি", "kurti"),
    ("শার্ট", "shirt"),
    ("টি-শার্ট", "t-shirt"),
    ("টিশার্ট", "t-shirt"),
    ("পাঞ্জাবি", "kurta"), // catalogue has no panjabi; kurta is the same garment class (L42)
    ("প্যান্ট", "pant"),
    ("জিন্স", "jeans"),
    ("জুতা", "shoe"),
    ("জুতো", "shoe"),
    ("স্যান্ডেল", "sandal"),
    ("স্নিকার্স", "sneakers"),
    ("হিল", "heel"),
    ("জ্যাকেট", "jacket"),
    ("হুডি", "hoodie"),
    ("সোয়েটার", "sweater"),
    ("ব্লেজার", "blazer"),
    ("টপ", "top"),
    ("স্কার্ট", "skirt"),
    ("শর্টস", "shorts"),
    ("মোজা", "socks"),
    ("টুপি", "cap"),
    ("ঘড়ি", "watch"),
    ("ব্যাগ", "bag"),
    ("চশমা", "sunglasses"), // only eyewear in catalogue; glasses->glass bottles was wrong (L42)
    ("সানগ্লাস", "sunglasses"),
    ("গহনা", "jewellery"),
    ("আংটি", "ring"),
    ("হার", "necklace"),
    ("চুড়ি", "bangle"),
    ("চু\u{9DC}ি", "bangle"),
    ("শাল", "shawl"),
    ("ওড়না", "dupatta"),
    ("ও\u{9DC}না", "dupatta"),
    ("লেহেঙ্গা", "lehenga"),
    ("পারফিউম", "perfume"),
    ("ক্রিম", "cream"),
    ("সাবান", "soap"),
    ("শ্যাম্পু", "shampoo"),
    ("লিপস্টিক", "lipstick"),
    ("মোবাইল", "phone"), // catalogue says phone, never mobile (L42)
    ("ড্রেস", "dress"),
    ("ফোন", "phone"),
    ("ল্যাপটপ", "laptop"),
    ("ক্যামেরা", "camera"),
    ("হেডফোন", "headphone"),
    ("ইয়ারফোন", "earphone"),
    ("স্পিকার", "speaker"),
    ("চার্জার", "charger"),
    ("কীবোর্ড", "keyboard"),
    ("মাউস", "mouse"),
    ("টিভি", "tv"),
    ("ফ্রিজ", "fridge"),
    ("খেলনা", "toy"),
    ("বই", "book"),
    ("চেয়ার", "chair"),
    ("টেবিল", "table"),
    ("বাতি", "lamp"),
    ("বিছানা", "bed"),
    ("কম্বল", "blanket"),
    ("তোয়ালে", "towel"),
    ("বালিশ", "pillow"),
    ("রান্নাঘর", "kitchen"),
    ("গাড়ি", "car"),
    ("সাইকেল", "cycle"),
    ("জামা", "dress"),
    // Loop 46 (E1 P3-1): common BN shopping nouns that returned
    // 0 while their Latin equivalents matched. Each target is a
    // word the catalogue truthfully carries: পোশাক is generic
    // "clothing" (6 clothing items), NOT dress; ফ্রক is the
    // dress garment class (same class mapping as পাঞ্জাবি→kurta);
    // সুগন্ধি→perfume, স্মার্টফোন→phone (as মোবাইল already did),
    // চাল→rice, তেল→oil.
    ("পোশাক", "clothing"),
    ("ফ্রক", "dress"),
    ("সুগন্ধি", "perfume"),
    ("স্মার্টফোন", "phone"),
    ("চাল", "rice"),
    ("তেল", "oil"),
    ("চামড়া", "leather"),
    ("সুতি", "cotton"),
    ("সিল্ক", "silk"),
    ("জর্জেট", "georgette"),
    ("পুরুষ", "men"),
    ("মহিলা", "women"),
    // Loop 41: possessive / gendered forms (মেয়েদের জুতা was 0).
    ("মেয়েদের", "women"),
    ("মেয়ে", "women"),
    ("মহিলাদের", "women"),
    ("ছেলেদের", "men"),
    ("ছেলে", "men"),
    ("পুরুষদের", "men"),
    ("শিশু", "kids"),
    ("বাচ্চা", "baby"),
    ("লাল", "red"),
    ("নীল", "blue"),
    ("সবুজ", "green"),
    ("কালো", "black"),
    ("সাদা", "white"),
    ("হলুদ", "yellow"),
    ("গোলাপি", "pink"),
    ("বেগুনি", "purple"),
    ("কমলা", "orange"),
    ("বাদামি", "brown"),
];

/// Multi-word Bangla phrases that must translate as a unit (checked
/// before per-token mapping): `কানের দুল` is one item ("earring"),
/// not two tokens.
const BANGLA_PHRASES: &[(&str, &str)] = &[
    ("কানের দুল", "earring"),
    ("কানেরদুল", "earring"),
    // Loop 46 (E1 P3-1): টি শার্ট (spaced) returned 0 while
    // টি-শার্ট matched — the spaced form is one garment.
    ("টি শার্ট", "t-shirt"),
];

/// Translate a query containing Bangla tokens to its Latin equivalent.
/// Returns `None` when nothing maps (the caller then searches the raw
/// query only). Phrases are replaced first, then each whitespace token
/// is looked up with surrounding ASCII punctuation trimmed. NOTE: the
/// lookup key must NOT filter with `is_alphanumeric` — Bangla nukta
/// (U+09BC) and vowel signs are combining marks, so that filter strips
/// them and "শাড়ি" would never match its map entry.
fn translate_bangla_query(q: &str) -> Option<String> {
    // Loop 52 (E7 P3-3): same unicode normalization as the
    // parser, so fullwidth parens / ZWSP around a Bangla token
    // do not block the alias lookup.
    let mut out = normalize_search_unicode(q);
    let mut changed = false;
    for (bn, latin) in BANGLA_PHRASES {
        if out.contains(bn) {
            out = out.replace(bn, latin);
            changed = true;
        }
    }
    let translated: Vec<String> = out
        .split_whitespace()
        .map(|tok| {
            let key = tok.trim_matches(|c: char| c.is_ascii_punctuation());
            // Loop 41: Bangla possessive/plural suffixes — জুতার
            // (জুতা+র), মেয়েদের handled by its own entry above, and
            // any known stem + দের/দেরকে/গুলো/র/ের resolves to the
            // stem's Latin word instead of matching nothing.
            let stem = ["দেরকে", "দের", "গুলো", "ের", "র"]
                .iter()
                .find_map(|suf| key.strip_suffix(suf).filter(|st| !st.is_empty()));
            let hit = BANGLA_TO_LATIN
                .iter()
                .find(|(bn, _)| *bn == key)
                .or_else(|| stem.and_then(|st| BANGLA_TO_LATIN.iter().find(|(bn, _)| *bn == st)))
                .or_else(|| {
                    // Loop 42: BN partial typing (`জু`, `শাড়`,
                    // `পাঞ্জা`, `ড্রে`) returned [] from suggestions
                    // while the full word worked — Latin partials
                    // match by word-start, Bangla had no equivalent.
                    // A partial token translates when every map key
                    // it prefixes agrees on the Latin word (জুতা/
                    // জুতো → shoe); an ambiguous partial stays raw.
                    if key.chars().count() < 2 {
                        return None;
                    }
                    let mut agreed: Option<&(&str, &str)> = None;
                    for entry in BANGLA_TO_LATIN.iter().filter(|(bn, _)| bn.starts_with(key)) {
                        match agreed {
                            None => agreed = Some(entry),
                            Some(prev) if prev.1 == entry.1 => {}
                            Some(_) => return None,
                        }
                    }
                    agreed
                });
            match hit {
                Some((_, latin)) => {
                    changed = true;
                    // Loop 49: keep an operator prefix on the
                    // translated token (`-কালো` → `-black`), or
                    // exclusion would silently become inclusion.
                    // Loop 52: keep grouping parens too
                    // (`(জুতা` → `(shoe`, `ঘড়ি)` → `watch)`), or
                    // the translated pattern would flatten the
                    // grouping the raw pattern honours.
                    let prefix_len = tok
                        .find(|c| !matches!(c, '(' | '-' | '+'))
                        .unwrap_or(tok.len());
                    let suffix_len = tok.len() - tok.trim_end_matches(')').len().max(prefix_len);
                    format!(
                        "{}{latin}{}",
                        &tok[..prefix_len],
                        &tok[tok.len() - suffix_len..]
                    )
                }
                None => tok.to_string(),
            }
        })
        .collect();
    if changed {
        Some(translated.join(" "))
    } else {
        None
    }
}

/// Search patterns for a query: the raw query first, plus its Latin
/// translation when one exists. Latin queries yield exactly one
/// pattern, so their behaviour is unchanged.
fn search_patterns(q: &str) -> Vec<String> {
    let mut patterns = vec![q.to_string()];
    if let Some(translated) = translate_bangla_query(q) {
        if translated != q {
            patterns.push(translated);
        }
    }
    patterns
}

fn sort_sql(sort: &str) -> Result<&'static str> {
    // Every arm ends with `p.id ASC`: without a deterministic
    // tiebreaker, LIMIT/OFFSET paging can duplicate/skip rows tied on
    // the sort keys (round-2 fix B2-06).
    // Best Match (FIX-B1) is a blend, NOT the `orders` ranking: sold
    // weighted by rating, then recency — so it orders differently from
    // pure `sold DESC` while still surfacing proven sellers.
    // Council Loop 1, E15 P3: an unknown value is a 400 with the
    // accepted values named, NOT a silent fall back to best_match —
    // the old fallback hid a frontend/backend contract drift (e.g. a
    // typo'd sort silently re-ordering a page). Verified before
    // switching: the frontend only ever sends the values below
    // (discovery.js `apiSortFor`, suite.js `sort: "featured"`,
    // storefront.js `sort: "best_match"`; its `?sort=sold` URL value
    // is normalized to `featured` client-side before any API call).
    match sort {
        "price_asc" | "low" => Ok("p.price ASC, p.sold DESC, p.id ASC"),
        "price_desc" | "high" => Ok("p.price DESC, p.sold DESC, p.id ASC"),
        "rating" => Ok("p.rating DESC, p.sold DESC, p.id ASC"),
        "newest" | "new" => Ok("p.created_at DESC, p.id ASC"),
        "orders" | "best" => Ok("p.sold DESC, p.rating DESC, p.id ASC"),
        "discount" => Ok("p.discount DESC, p.sold DESC, p.id ASC"),
        "best_match" | "featured" => Ok("(p.sold * p.rating) DESC, p.created_at DESC, p.id ASC"),
        other => Err(ApiError::BadRequest(format!(
            "unknown sort '{other}': expected one of best_match, price_asc, \
             price_desc, rating, newest, orders, discount \
             (aliases: featured, low, high, best, new)"
        ))),
    }
}

/// Escape GLOB metacharacters (`*`, `?`, `[`, `]`) so a user term is
/// matched literally by a GLOB pattern.
fn escape_glob(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if matches!(c, '*' | '?' | '[' | ']') {
            out.push('[');
            out.push(c);
            out.push(']');
        } else {
            out.push(c);
        }
    }
    out
}

/// Stopwords dropped from a search query (Loop 40 P2): they appear
/// in nearly every catalogue description ("Product from the Myntra
/// fashion catalogue…"), so AND-ing them only adds noise — `q=the`
/// matched 603/725 and `q=an` 462/725 before this. Dropping them
/// makes `the dress` search for `dress`; a query of ONLY stopwords
/// (or only single characters, below) matches nothing instead of
/// silently widening to the whole catalogue.
// Loop 52 (E7 P3-3): `or` joined the stopwords — standalone it
// is the union operator in any casing ([`parse_search`]), and as
// a punctuation-split piece (`shoe-or-watch`) requiring the
// literal token `or` only ever produced 0.
const SEARCH_STOPWORDS: &[&str] = &["a", "an", "the", "and", "for", "of", "or"];

/// Latin synonym / transliteration map (Loop 41, E1/E7 P3):
/// Banglish spellings shoppers actually type (`juta`, `ghori`)
/// and gender synonyms (`ladies`) returned 0 while জুতা/ঘড়ি/
/// women matched. Deliberately small and explicit — add a row
/// here, never fuzzy-expand. Possessive/gender forms normalize
/// to the stem that word-start-matches both title forms
/// (`men's`/`mens` → `men`, `women's`/`womens` → `women`,
/// Loop 42); generic possessives are stripped in
/// [`search_tokens`].
const SEARCH_SYNONYMS: &[(&str, &str)] = &[
    ("juta", "shoe"),
    ("juto", "shoe"),
    ("ghori", "watch"),
    ("ladies", "women"),
    ("lady", "women"),
    ("womens", "women"),
    // Loop 42: mens/men's normalize to men (`mens perfume` was 0
    // vs `men perfume` 4 — titles say "Men Perfume" but "Mens
    // Shoes", and `men` word-start matches both forms).
    ("mens", "men"),
    ("men's", "men"),
    ("women's", "women"),
    ("sari", "saree"),
    ("panjabi", "kurta"),
    ("mobile", "phone"),
    // Eyewear sense: singularising `glasses` gave `glass`
    // (amber bottles); the catalogue's only eyewear is sunglasses.
    ("glasses", "sunglasses"),
    // Loop 46 (E1 P3-1): vocabulary the catalogue truthfully
    // carries under another word. earbud(s) → the earphone
    // product (its title says "Wired", so nothing is disguised);
    // children/child → kids; tee/tshirt → shirt, exactly what
    // the `t-shirt` query already tokenizes to. Deliberately
    // NOT mapped: wireless/bluetooth — no product mentions
    // either and the only earphone is wired, so mapping them
    // would lie; they stay an honest 0.
    ("earbuds", "earphone"),
    ("earbud", "earphone"),
    ("children", "kids"),
    ("child", "kids"),
    ("tee", "shirt"),
    ("tshirt", "shirt"),
    // Loop 48 (E1 P3-2): pairs that existed only in the FE
    // fallback map, so the API (and facets/suggestions) said 0
    // while the UI silently substituted — `cellphone` was dead
    // everywhere (FE mapped it to `mobile`, which no catalogue
    // text contains; the chain to `phone` was never composed).
    // One provenance now: cellphone→phone (4), gym→fitness (3),
    // trainer(s)→sneaker (18, same token `sneakers`
    // singularises to), television→tv (1), jewelry→jewellery
    // (2). Still deliberately NOT mapped: wireless/bluetooth.
    ("cellphone", "phone"),
    ("gym", "fitness"),
    ("trainer", "sneaker"),
    ("trainers", "sneaker"),
    ("television", "tv"),
    ("jewelry", "jewellery"),
];

/// Usable search tokens of one pattern (Loop 40 P2 — search was
/// exact-phrase substring, so `women shoes` / `leather shoes` /
/// `red dress` / `phone case` all returned 0 while each word alone
/// matched; the fix is token-AND in [`apply_filters`]).
///
/// Rules, deliberately conservative so single-word search keeps its
/// old substring behaviour (`shoe` still matches "Shoes", `dress`
/// still matches "Nightdress", `phone` still matches "Earphones"):
/// - Loop 41: split on whitespace AND punctuation, so
///   `women-shoes`, `women's shoes`, `shoes/bag` tokenize like
///   their spaced forms (was: internal punctuation kept, all 0).
///   Curly apostrophes normalize first; a possessive `'s` is
///   resolved via [`SEARCH_SYNONYMS`] or stripped (`kids'` →
///   `kids`). Bangla combining marks are alphanumeric-adjacent
///   here: the split set is ASCII punctuation + whitespace only,
///   so a Bangla token is never torn apart.
/// - drop tokens shorter than 2 characters (`q=a|e|i` matched all
///   725 products as a substring) and [`SEARCH_STOPWORDS`];
/// - synonyms/transliteration ([`SEARCH_SYNONYMS`]) rewrite the
///   token before matching, and plurals singularise
///   (`shoes` → `shoe`);
/// - dedupe case-insensitively (`shoe shoe` = `shoe`);
/// - matching itself (in [`push_token_match`]): a token of 3 or
///   fewer ASCII alphanumeric characters must match at a WORD
///   START in name/brand and as a WHOLE WORD (or plural) in the
///   description, so `men` no longer matches "Women", `red` no
///   longer matches "Embroidered", and `sh`/`sho` no longer match
///   the description boilerplate "photographed as shown" (Loop 41:
///   that one phrase made `q=sh` = 374). Longer tokens keep plain
///   substring matching.
fn search_tokens_raw(pattern: &str) -> Vec<String> {
    let normalized = pattern.replace(['\u{2019}', '\u{2018}'], "'");
    let mut tokens: Vec<String> = Vec::new();
    // Possessive forms contain an apostrophe, which is also a
    // separator below — resolve `men's`/`women's` per whitespace
    // word BEFORE splitting, or the map could never see them.
    for raw in normalized.split_whitespace() {
        let word = raw.trim_matches(|c: char| c.is_ascii_punctuation() && c != '\'');
        let lower_word = word.to_ascii_lowercase();
        let pieces: Vec<String> =
            if let Some((_, syn)) = SEARCH_SYNONYMS.iter().find(|(k, _)| *k == lower_word) {
                vec![syn.to_string()]
            } else {
                word.split(|c: char| c.is_whitespace() || c.is_ascii_punctuation())
                    .filter(|t| !t.is_empty())
                    .map(|t| {
                        // Generic possessive: `kids'` split to
                        // `kids`; `brand's` splits to `brand`,`s`
                        // and the lone `s` drops as <2 chars.
                        let lower = t.to_ascii_lowercase();
                        SEARCH_SYNONYMS
                            .iter()
                            .find(|(k, _)| *k == lower)
                            .map(|(_, syn)| syn.to_string())
                            .unwrap_or(lower)
                    })
                    .collect()
            };
        for tok in pieces {
            // Plural → singular (`shoes` → `shoe`) so a plural
            // query matches singular titles without depending on
            // the description repeating the plural. (`mens` never
            // reaches here: the synonym map normalizes it to
            // `men`, Loop 42.)
            let tok = if tok == "mens" || !tok.chars().all(|c| c.is_ascii_alphanumeric()) {
                tok
            } else if tok.len() > 4 && (tok.ends_with("ches") || tok.ends_with("shes")) {
                tok[..tok.len() - 2].to_string()
            } else {
                singular_word(&tok)
            };
            if tok.chars().count() < 2 || SEARCH_STOPWORDS.contains(&tok.as_str()) {
                continue;
            }
            if !tokens.contains(&tok) {
                tokens.push(tok);
            }
        }
    }
    tokens
}

/// One OR branch of a parsed search pattern: an AND-group of
/// positive tokens plus the tokens THIS branch excludes.
/// Loop 51 (E7 P3-1): exclusions are scoped to their branch —
/// they used to be global across the whole pattern, so
/// `shoe OR watch -black` also removed black shoes even though
/// `-black` only followed `watch`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
struct SearchGroup {
    /// Positive tokens, AND-ed.
    tokens: Vec<String>,
    /// Tokens a product in this branch must NOT match (same
    /// field rules as positive tokens).
    excluded: Vec<String>,
}

/// A parsed search pattern (Loop 49, E1 P3-5): `OR` splits the
/// pattern into AND-groups whose results union (`shoe OR watch`
/// was 0 — `OR` was AND-ed as a required token), and `-term`
/// excludes (`shoe -black` was 18, all black-titled — the minus
/// was punctuation-split away, making it `shoe black`). `+term`
/// is plain inclusion, as before. Loop 51 (E7 P3-1): `NOT term`
/// (any casing) is the same exclusion as `-term` — it used to
/// be a literal required token, so `shoe NOT black` matched 0;
/// negation is scoped to its OR branch (see [`SearchGroup`]);
/// and repeated leading dashes collapse to ONE negation
/// (`--black`/`---black` mean `-black`, never a double-negation
/// flip back to positive — they used to match `black`, 152).
/// An exclusion-only branch (`-black`, `shoe OR -black`) has no
/// positive token and contributes nothing, the same fail-closed
/// shape as a stopword-only query — never a silently widened
/// catalogue-minus-one-word.
#[derive(Debug, Default, PartialEq, Eq)]
struct ParsedSearch {
    /// OR of AND-groups; empty = no usable positive token
    /// (matches nothing).
    groups: Vec<SearchGroup>,
}

impl ParsedSearch {
    /// Every positive token, deduped, in first-seen order — the
    /// ranking / suggestions view of the pattern.
    #[allow(dead_code)] // kept for ranking/suggestions; not wired yet
    fn positive_tokens(&self) -> Vec<String> {
        // Loop 54 (E7 P2-1): hash dedup — the linear
        // `contains` scan was quadratic in distinct tokens.
        let mut seen: std::collections::HashSet<&String> = std::collections::HashSet::new();
        let mut out: Vec<String> = Vec::new();
        for tok in self.groups.iter().flat_map(|g| &g.tokens) {
            if seen.insert(tok) {
                out.push(tok.clone());
            }
        }
        out
    }
}

/// Loop 52 (E7 P3-3): unicode normalization before tokenising,
/// hand-rolled (no new dependency): fullwidth ASCII folds to
/// ASCII (`ｓｈｏｅ` → `shoe`, `（` → `(`), zero-width space /
/// BOM / word-joiner become separators (`shoe<ZWSP>black` =
/// `shoe black`, `<BOM>shoe` = `shoe`), combining diacritics (U+0300–U+036F, so `shoe`+U+0301 =
/// `shoe`) drop, and precomposed Latin diacritics fold to
/// their base letter (`shoé` → `shoe`, `ß` → `ss`, `æ` → `ae`).
/// Bangla is untouched: its combining marks live in U+09xx,
/// outside every range above. Loop 53 (E7 P3-2): ZWNJ/ZWJ and
/// soft hyphen no longer break search — copied Bangla text and
/// some keyboards insert ZWNJ inside ordinary words
/// (`জু`+ZWNJ+`তা` was 0 vs `জুতা` 33, `কা`+ZWNJ+`লো` 0 vs
/// 152), and `shoe`+ZWNJ/ZWJ/SHY+`black` was 0 vs 18.
/// Loop 54 (E7 P3-1): the full default-ignorable/format set
/// gets the same treatment — combining grapheme joiner
/// U+034F, variation selectors U+FE00–U+FE0F (VS16 from emoji
/// keyboards), Mongolian vowel separator U+180E, Arabic letter
/// mark U+061C, LRM/RLM U+200E/U+200F (copied RTL text), word
/// joiner U+2060 and invisible operators U+2061–U+2064, plus
/// ZWSP/BOM — and the join rule is now script-exact (the
/// Loop 53 "any Bengali neighbour joins" rule merged across
/// script boundaries: `জুতা`+ZWNJ+`black` and
/// `shoe`+ZWNJ+`কালো` were 0 vs 18). Rule: a format char
/// between two Bengali-block characters is DROPPED (joining
/// the word, conjunct behaviour preserved: `জুতা` stays 33);
/// between two other alphanumeric characters (Latin–Latin,
/// or across a script boundary) it is a SEPARATOR
/// (`shoe<ZWNJ>black` = `shoe black`, never the joined
/// non-word `shoeblack`); at an edge or next to
/// space/punctuation it is dropped (`<LRM>shoe` = `shoe`).
fn normalize_search_unicode(pattern: &str) -> String {
    fn is_format(c: char) -> bool {
        matches!(
            c,
            '\u{200b}'
                | '\u{200c}'
                | '\u{200d}'
                | '\u{200e}'
                | '\u{200f}'
                | '\u{00ad}'
                | '\u{034f}'
                | '\u{061c}'
                | '\u{180e}'
                | '\u{2060}'..='\u{2064}'
                | '\u{fe00}'..='\u{fe0f}'
                | '\u{feff}'
        )
    }
    let chars: Vec<char> = pattern.chars().collect();
    let mut out = String::with_capacity(pattern.len());
    for (i, &c) in chars.iter().enumerate() {
        match c {
            '\u{3000}' => out.push(' '),
            c if is_format(c) => {
                // Nearest non-format neighbours on both sides,
                // so a run of format chars decides as one.
                let prev = chars[..i].iter().rev().find(|n| !is_format(**n));
                let next = chars[i + 1..].iter().find(|n| !is_format(**n));
                let bengali =
                    |n: Option<&char>| n.is_some_and(|n| ('\u{0980}'..='\u{09ff}').contains(n));
                let alnum = |n: Option<&char>| n.is_some_and(|n| n.is_alphanumeric());
                if bengali(prev) && bengali(next) {
                    // Join inside one Bangla word: drop.
                } else if alnum(prev) && alnum(next) {
                    out.push(' ');
                }
                // Edge / punctuation neighbour: drop.
            }
            '\u{0300}'..='\u{036f}' => {}
            '\u{ff01}'..='\u{ff5e}' => {
                out.push(char::from_u32(c as u32 - 0xfee0).unwrap_or(c));
            }
            'À'..='Å' | 'à'..='å' | 'Ā'..='Ą' | 'ā'..='ą' => out.push('a'),
            'Æ' | 'æ' => out.push_str("ae"),
            'Ç' | 'ç' | 'Ć'..='Č' | 'ć'..='č' => out.push('c'),
            'Ð' | 'ð' | 'Ď' | 'ď' | 'Đ' | 'đ' => out.push('d'),
            'È'..='Ë' | 'è'..='ë' | 'Ē'..='Ě' | 'ē'..='ě' => out.push('e'),
            'Ĝ'..='Ģ' | 'ĝ'..='ģ' => out.push('g'),
            'Ĥ' | 'ĥ' | 'Ħ' | 'ħ' => out.push('h'),
            'Ì'..='Ï' | 'ì'..='ï' | 'Ĩ'..='İ' | 'ĩ'..='ı' => out.push('i'),
            'Ĵ' | 'ĵ' => out.push('j'),
            'Ķ' | 'ķ' => out.push('k'),
            'Ĺ'..='Ŀ' | 'ĺ'..='ŀ' | 'Ł' | 'ł' => out.push('l'),
            'Ñ' | 'ñ' | 'Ń'..='Ň' | 'ń'..='ň' | 'Ŋ' | 'ŋ' => out.push('n'),
            'Ò'..='Ö' | 'Ø' | 'ò'..='ö' | 'ø' | 'Ō'..='Ő' | 'ō'..='ő' => out.push('o'),
            'Œ' | 'œ' => out.push_str("oe"),
            'Ŕ'..='Ř' | 'ŕ'..='ř' => out.push('r'),
            'Ś'..='Š' | 'ś'..='š' => out.push('s'),
            'ß' => out.push_str("ss"),
            'Ţ'..='Ŧ' | 'ţ'..='ŧ' => out.push('t'),
            'Ù'..='Ü' | 'ù'..='ü' | 'Ũ'..='Ű' | 'ũ'..='ű' => out.push('u'),
            'Ý' | 'ý' | 'ÿ' | 'Ŷ' | 'ŷ' | 'Ÿ' => out.push('y'),
            'Þ' | 'þ' => out.push_str("th"),
            'Ź'..='Ž' | 'ź'..='ž' => out.push('z'),
            _ => out.push(c),
        }
    }
    out
}

/// Cap on distributed DNF groups (Loop 52): `(a OR b) (c OR d)
/// …` multiplies groups, so a pathological query could mint
/// 2^n SQL branches. 256 keeps every realistic query exact
/// (50 flat `OR`s = 51 groups) and bounds the rest.
const SEARCH_MAX_GROUPS: usize = 256;

/// DNF AND: cross-product merge (distributes grouping:
/// `(shoe OR watch) black` → `shoe black OR watch black`).
/// An empty DNF is logical false and absorbs; one empty group
/// is logical true (stopword/empty-parens factor) and is the
/// identity.
fn search_and(a: Vec<SearchGroup>, b: Vec<SearchGroup>) -> Vec<SearchGroup> {
    if a.is_empty() || b.is_empty() {
        return Vec::new();
    }
    // Loop 54 (E7 P2-1): hash dedup. The linear
    // `out.contains(&merged)` scan compared every candidate
    // group against up to 256 stored groups (each comparing
    // token vecs), so distributing `(a0 OR b0) (a1 OR b1) …`
    // was superlinear in the group count — the grouped-search
    // latency DoS. Semantics identical, dedup now O(1).
    let mut seen: std::collections::HashSet<SearchGroup> = std::collections::HashSet::new();
    let mut out: Vec<SearchGroup> = Vec::new();
    for ga in &a {
        for gb in &b {
            let mut merged = ga.clone();
            for tok in &gb.tokens {
                if !merged.tokens.contains(tok) {
                    merged.tokens.push(tok.clone());
                }
            }
            for tok in &gb.excluded {
                if !merged.excluded.contains(tok) {
                    merged.excluded.push(tok.clone());
                }
            }
            if seen.insert(merged.clone()) {
                out.push(merged);
            }
            if out.len() >= SEARCH_MAX_GROUPS {
                return out;
            }
        }
    }
    out
}

/// DNF OR: union, deduped, capped like [`search_and`].
fn search_or(mut a: Vec<SearchGroup>, b: Vec<SearchGroup>) -> Vec<SearchGroup> {
    // Loop 54 (E7 P2-1): hash dedup, as in [`search_and`].
    let mut seen: std::collections::HashSet<SearchGroup> = a.iter().cloned().collect();
    for group in b {
        if seen.insert(group.clone()) {
            a.push(group);
        }
        if a.len() >= SEARCH_MAX_GROUPS {
            break;
        }
    }
    a
}

/// DNF negation (De Morgan): `NOT (a OR b)` = `-a -b`,
/// `NOT (a b)` = `-a OR -b`, `NOT (a -b)` = `-a OR b`.
/// Negating false yields true (one empty group) and vice
/// versa; the top-level filter in [`parse_search`] drops
/// exclusion-only/empty groups, so a bare `NOT black` still
/// matches nothing.
fn search_not(dnf: Vec<SearchGroup>) -> Vec<SearchGroup> {
    if dnf.is_empty() {
        return vec![SearchGroup::default()];
    }
    let mut out = vec![SearchGroup::default()];
    for group in &dnf {
        let mut alternatives: Vec<SearchGroup> = Vec::new();
        for tok in &group.tokens {
            alternatives.push(SearchGroup {
                tokens: Vec::new(),
                excluded: vec![tok.clone()],
            });
        }
        for tok in &group.excluded {
            alternatives.push(SearchGroup {
                tokens: vec![tok.clone()],
                excluded: Vec::new(),
            });
        }
        out = search_and(out, alternatives);
        if out.is_empty() {
            break;
        }
    }
    out
}

#[derive(Debug, PartialEq, Eq)]
enum SearchTok {
    Word(String),
    Or,
    LParen,
    RParen,
}

/// Recursive-descent search parser (Loop 52 grouping).
/// Grammar: `expr := and (OR and)*`, `and := factor+`
/// (implicit AND binds tighter than OR, as before),
/// `factor := [-|NOT|+]* (word | '(' expr ')')`.
struct SearchParser {
    toks: Vec<SearchTok>,
    pos: usize,
}

impl SearchParser {
    fn peek(&self) -> Option<&SearchTok> {
        self.toks.get(self.pos)
    }

    fn parse_expr(&mut self, depth: usize) -> Vec<SearchGroup> {
        let mut out = self.parse_and(depth);
        while matches!(self.peek(), Some(SearchTok::Or)) {
            self.pos += 1;
            let rhs = self.parse_and(depth);
            out = search_or(out, rhs);
        }
        out
    }

    fn parse_and(&mut self, depth: usize) -> Vec<SearchGroup> {
        // Missing branch (`OR shoe`, `shoe OR`, `()`) is false;
        // the first real factor replaces it via the identity.
        let mut out: Option<Vec<SearchGroup>> = None;
        while matches!(
            self.peek(),
            Some(SearchTok::Word(_)) | Some(SearchTok::LParen)
        ) {
            let factor = self.parse_factor(depth);
            out = Some(match out {
                None => factor,
                Some(acc) => search_and(acc, factor),
            });
        }
        out.unwrap_or_default()
    }

    fn parse_factor(&mut self, depth: usize) -> Vec<SearchGroup> {
        let mut negate = false;
        let mut saw_marker = false;
        // Standalone negation markers: `-`, `--`, … or `NOT`
        // (any casing) negate the next factor; repeated markers
        // stay ONE negation, never a flip (Loop 51). A
        // standalone `+` clears a pending negation.
        while let Some(SearchTok::Word(word)) = self.peek() {
            if word.chars().all(|c| c == '-') || word.eq_ignore_ascii_case("not") {
                negate = true;
                saw_marker = true;
                self.pos += 1;
            } else if word == "+" {
                negate = false;
                saw_marker = true;
                self.pos += 1;
            } else {
                break;
            }
        }
        match self.peek() {
            Some(SearchTok::LParen) => {
                self.pos += 1;
                if matches!(self.peek(), Some(SearchTok::RParen)) {
                    // Empty parens are neutral (`() shoe` =
                    // `shoe`), negated or not.
                    self.pos += 1;
                    return vec![SearchGroup::default()];
                }
                if depth >= 32 {
                    // Pathological nesting: flatten instead of
                    // recursing (inner terms AND into the
                    // current branch; stray `)`s are ignored).
                    return vec![SearchGroup::default()];
                }
                let inner = self.parse_expr(depth + 1);
                if matches!(self.peek(), Some(SearchTok::RParen)) {
                    self.pos += 1;
                }
                // Unbalanced `(` parses to end-of-input as the
                // group; a stray `)` ends its branch. Neither
                // errors nor widens.
                if negate {
                    search_not(inner)
                } else {
                    inner
                }
            }
            Some(SearchTok::Word(word)) => {
                let word = word.clone();
                self.pos += 1;
                let (exclude, body) = if negate {
                    // Collapse leading dashes on the negated
                    // word too (`NOT --black` = `-black`).
                    (true, word.trim_start_matches('-'))
                } else if word.starts_with('-') {
                    // `-term` / `--term`: leading dashes collapse
                    // to one negation; the rest must start a
                    // real token, so a stray dash before
                    // punctuation stays punctuation.
                    let rest = word.trim_start_matches('-');
                    if rest.chars().next().is_some_and(|c| c.is_alphanumeric()) {
                        (true, rest)
                    } else {
                        (false, word.as_str())
                    }
                } else if let Some(rest) = word.strip_prefix('+') {
                    (false, rest)
                } else {
                    (false, word.as_str())
                };
                let tokens = search_tokens_raw(body);
                if tokens.is_empty() {
                    // Stopword / punctuation-only word: neutral
                    // (`the shoe` = `shoe`, `shoe -the` = `shoe`);
                    // alone it is dropped at the top level.
                    return vec![SearchGroup::default()];
                }
                vec![if exclude {
                    SearchGroup {
                        tokens: Vec::new(),
                        excluded: tokens,
                    }
                } else {
                    SearchGroup {
                        tokens,
                        excluded: Vec::new(),
                    }
                }]
            }
            // Operator / `)` / end right after a marker
            // (`shoe - OR watch`): the dangling negation is
            // neutral, exactly as the flat parser treated it.
            _ if saw_marker => vec![SearchGroup::default()],
            _ => Vec::new(),
        }
    }
}

/// Parse one pattern's operators (Loop 49; Loop 51 NOT /
/// branch-scoped negation / repeated-dash collapse; Loop 52
/// parenthesis grouping, case-insensitive `or`, unicode
/// normalization). Plain words go through
/// [`search_tokens_raw`], so synonyms, plurals, possessives,
/// stopwords and the <2-char drop are unchanged; a word the
/// raw tokenizer splits (`women-shoes`) contributes each piece
/// to the current group (or to that group's exclusions when
/// negated). `OR` in ANY casing (or a standalone `|`) is the
/// union operator — lowercase `or` used to be a required
/// token, so `shoe or watch` was 0 vs `shoe OR watch` 38;
/// `NOT` is the negation operator in any casing (`shoe not
/// black` = `shoe -black`), as a standalone word only
/// (`shoe-not-black` still tokenizes literally). Parentheses
/// group and distribute into the same OR-of-AND-groups shape
/// (`(shoe OR watch) black` = 19, not the flattened 34;
/// `shoe (black OR brown)` = 24, not 51), including negated
/// groups via De Morgan (`shoe -(black OR brown)` =
/// `shoe -black -brown`). `?`/`*` inside a word JOIN instead
/// of splitting: `sh?e` used to split into `sh`+`e` and
/// explode to 90 results; joined it is the honest token
/// `she` (2), and `shoe?`/`shoe*` keep meaning `shoe`,
/// exactly as their trailing-punctuation forms already did.
fn search_toks(pattern: &str) -> Vec<SearchTok> {
    let joined: String = normalize_search_unicode(pattern)
        .chars()
        .filter(|c| !matches!(c, '?' | '*'))
        .collect::<String>()
        .replace('|', " or ")
        .replace('(', " ( ")
        .replace(')', " ) ");
    joined
        .split_whitespace()
        .map(|word| match word {
            "(" => SearchTok::LParen,
            ")" => SearchTok::RParen,
            // `or` in any casing, optionally wrapped in
            // sentence punctuation (`shoe, or watch`).
            w if w
                .trim_matches(|c: char| matches!(c, ',' | '.' | ';' | ':'))
                .eq_ignore_ascii_case("or") =>
            {
                SearchTok::Or
            }
            w => SearchTok::Word(w.to_string()),
        })
        .collect()
}

fn parse_search(pattern: &str) -> ParsedSearch {
    let mut parser = SearchParser {
        toks: search_toks(pattern),
        pos: 0,
    };
    let groups = parser
        .parse_expr(0)
        .into_iter()
        // Exclusion-only / empty branches contribute nothing
        // (fail-closed, never catalogue-minus-one-word).
        .filter(|g| !g.tokens.is_empty())
        .collect();
    ParsedSearch { groups }
}

/// Usable POSITIVE search tokens of one pattern — the
/// operator-aware view every existing caller (ranking,
/// suggestions, store search, usable-q check) already wanted:
/// `shoe -black` → `[shoe]`, `shoe OR watch` → `[shoe, watch]`,
/// `sh?e` → `[she]`. Matching itself uses [`parse_search`] so
/// exclusions and OR groups are honoured, not flattened.
fn search_tokens(pattern: &str) -> Vec<String> {
    // Loop 54 (E7 P2-1): read the positive tokens off the
    // factored tree, NEVER by distributing DNF. This used to
    // call `parse_search(pattern).positive_tokens()`, so
    // ranking (`search_terms`) and the usable-q check paid
    // the full DNF distribution on every grouped query —
    // 50 OR-groups cost seconds and 200+ timed out even
    // though the SQL itself was factored since Loop 53.
    // Tree positives are the same set DNF branch-dropping
    // produced (exclusion-only branches contribute no
    // positive token either way), in first-seen order.
    let expr = expr_nnf(parse_search_expr(pattern), false);
    let mut leaves: Vec<Vec<String>> = Vec::new();
    expr_positive_leaves(&expr, &mut leaves);
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut out: Vec<String> = Vec::new();
    for tok in leaves.into_iter().flatten() {
        if seen.insert(tok.clone()) {
            out.push(tok);
        }
    }
    out
}

/// Loop 53 (E7 P2-1): factored expression tree for search SQL.
///
/// The Loop 52 parser distributes grouping into DNF
/// (OR-of-AND-groups), so `(a OR b) (c OR d) …` multiplies
/// SQL branches: 12 binary OR-groups hit the 256-group cap
/// with 12 tokens each and returned a deterministic 500
/// (SQLite bind/parser limits) on products/facets/
/// store-products, and 8–11 groups cost 4.3–10.6s of CPU per
/// unauthenticated request (realistic 9-group query 7.02s vs
/// `shoe` 0.30s) — a cheap DoS lever, and silently truncated
/// semantics past 8 groups. The tree below keeps the SAME
/// grammar and token rules but evaluates factored:
/// `(a OR b) AND (c OR d)` is linear in the number of terms,
/// so grouped queries cost like flat ones and nothing is
/// truncated. DNF ([`parse_search`]) remains for suggestions
/// (bounded there) and as the fallback when the raw Bangla
/// pattern and its Latin translation are not isomorphic
/// (e.g. `টি-শার্ট` tokenizes to two raw tokens, `t-shirt`
/// to one) — that fallback is work-capped with an honest
/// 400, never a 500 (see [`validate_search_query`]).
///
/// Semantics parity with DNF: negation is pushed to the
/// leaves (NNF, De Morgan — `shoe -(black OR brown)` =
/// `shoe -black -brown`, `shoe NOT (black brown)` =
/// `shoe AND (NOT black OR NOT brown)`), and the SQL adds a
/// positive-token requirement whenever the tree does not
/// already imply one. That requirement is what makes
/// exclusion-only branches contribute nothing exactly as
/// DNF branch-dropping did: `shoe OR -black` = `shoe`,
/// `-black` / `NOT black` / `the` match nothing, never the
/// catalogue-minus-one-word. Branch-scoped negation is
/// structural (`shoe OR watch -black` keeps black shoes).
#[derive(Debug, Clone, PartialEq, Eq)]
enum SearchExpr {
    True,
    False,
    /// One leaf word: alternative tokens, any of which may
    /// match (raw Bangla token OR its Latin translation —
    /// merged node-by-node so a translated exclusion also
    /// excludes via the raw spelling and vice versa, the
    /// tree form of the old branch-index exclusion union).
    Token(Vec<String>),
    And(Vec<SearchExpr>),
    Or(Vec<SearchExpr>),
    Not(Box<SearchExpr>),
}

fn expr_and(children: Vec<SearchExpr>) -> SearchExpr {
    let mut out: Vec<SearchExpr> = Vec::new();
    for child in children {
        match child {
            SearchExpr::True => {}
            SearchExpr::False => return SearchExpr::False,
            SearchExpr::And(inner) => {
                for c in inner {
                    if !out.contains(&c) {
                        out.push(c);
                    }
                }
            }
            c => {
                if !out.contains(&c) {
                    out.push(c);
                }
            }
        }
    }
    match out.len() {
        0 => SearchExpr::True,
        1 => out.pop().unwrap(),
        _ => SearchExpr::And(out),
    }
}

fn expr_or(children: Vec<SearchExpr>) -> SearchExpr {
    // NOTE: `True` is kept as a child (no absorption): the
    // positive-token requirement at SQL time, not branch
    // dropping, gives `the OR shoe` = `shoe`, while nested
    // `(the OR shoe) black` must stay `black`.
    let mut out: Vec<SearchExpr> = Vec::new();
    for child in children {
        match child {
            SearchExpr::False => {}
            SearchExpr::Or(inner) => {
                for c in inner {
                    if !out.contains(&c) {
                        out.push(c);
                    }
                }
            }
            c => {
                if !out.contains(&c) {
                    out.push(c);
                }
            }
        }
    }
    match out.len() {
        0 => SearchExpr::False,
        1 => out.pop().unwrap(),
        _ => SearchExpr::Or(out),
    }
}

/// Push negation to the leaves (De Morgan), mirroring the
/// DNF parser's `search_not`.
fn expr_nnf(expr: SearchExpr, negate: bool) -> SearchExpr {
    match expr {
        SearchExpr::True => {
            if negate {
                SearchExpr::False
            } else {
                SearchExpr::True
            }
        }
        SearchExpr::False => {
            if negate {
                SearchExpr::True
            } else {
                SearchExpr::False
            }
        }
        SearchExpr::Token(_) if !negate => expr,
        SearchExpr::Token(_) => SearchExpr::Not(Box::new(expr)),
        SearchExpr::Not(inner) => expr_nnf(*inner, !negate),
        SearchExpr::And(children) => {
            let mapped: Vec<SearchExpr> =
                children.into_iter().map(|c| expr_nnf(c, negate)).collect();
            if negate {
                expr_or(mapped)
            } else {
                expr_and(mapped)
            }
        }
        SearchExpr::Or(children) => {
            let mapped: Vec<SearchExpr> =
                children.into_iter().map(|c| expr_nnf(c, negate)).collect();
            if negate {
                expr_and(mapped)
            } else {
                expr_or(mapped)
            }
        }
    }
}

/// Tree parser: same grammar/markers/quirks as
/// [`SearchParser`], building [`SearchExpr`] instead of DNF.
struct ExprParser {
    toks: Vec<SearchTok>,
    pos: usize,
}

impl ExprParser {
    fn peek(&self) -> Option<&SearchTok> {
        self.toks.get(self.pos)
    }

    fn parse_expr(&mut self, depth: usize) -> SearchExpr {
        let mut branches = vec![self.parse_and(depth)];
        while matches!(self.peek(), Some(SearchTok::Or)) {
            self.pos += 1;
            branches.push(self.parse_and(depth));
        }
        expr_or(branches)
    }

    fn parse_and(&mut self, depth: usize) -> SearchExpr {
        let mut factors: Vec<SearchExpr> = Vec::new();
        while matches!(
            self.peek(),
            Some(SearchTok::Word(_)) | Some(SearchTok::LParen)
        ) {
            factors.push(self.parse_factor(depth));
        }
        if factors.is_empty() {
            // Missing branch (`OR shoe`, `shoe OR`) is false.
            SearchExpr::False
        } else {
            expr_and(factors)
        }
    }

    fn parse_factor(&mut self, depth: usize) -> SearchExpr {
        let mut negate = false;
        let mut saw_marker = false;
        while let Some(SearchTok::Word(word)) = self.peek() {
            if word.chars().all(|c| c == '-') || word.eq_ignore_ascii_case("not") {
                negate = true;
                saw_marker = true;
                self.pos += 1;
            } else if word == "+" {
                negate = false;
                saw_marker = true;
                self.pos += 1;
            } else {
                break;
            }
        }
        match self.peek() {
            Some(SearchTok::LParen) => {
                self.pos += 1;
                if matches!(self.peek(), Some(SearchTok::RParen)) {
                    self.pos += 1;
                    return SearchExpr::True;
                }
                if depth >= 32 {
                    return SearchExpr::True;
                }
                let inner = self.parse_expr(depth + 1);
                if matches!(self.peek(), Some(SearchTok::RParen)) {
                    self.pos += 1;
                }
                if negate {
                    SearchExpr::Not(Box::new(inner))
                } else {
                    inner
                }
            }
            Some(SearchTok::Word(word)) => {
                let word = word.clone();
                self.pos += 1;
                let (exclude, body) = if negate {
                    (true, word.trim_start_matches('-'))
                } else if word.starts_with('-') {
                    let rest = word.trim_start_matches('-');
                    if rest.chars().next().is_some_and(|c| c.is_alphanumeric()) {
                        (true, rest)
                    } else {
                        (false, word.as_str())
                    }
                } else if let Some(rest) = word.strip_prefix('+') {
                    (false, rest)
                } else {
                    (false, word.as_str())
                };
                let tokens = search_tokens_raw(body);
                if tokens.is_empty() {
                    return SearchExpr::True;
                }
                let leaves: Vec<SearchExpr> = tokens
                    .into_iter()
                    .map(|t| SearchExpr::Token(vec![t]))
                    .collect();
                let joined = expr_and(leaves);
                if exclude {
                    // `-women-shoes` excludes each piece, the
                    // DNF excluded-list semantics.
                    match joined {
                        SearchExpr::And(children) => expr_and(
                            children
                                .into_iter()
                                .map(|c| SearchExpr::Not(Box::new(c)))
                                .collect(),
                        ),
                        single => SearchExpr::Not(Box::new(single)),
                    }
                } else {
                    joined
                }
            }
            _ if saw_marker => SearchExpr::True,
            _ => SearchExpr::False,
        }
    }
}

fn parse_search_expr(pattern: &str) -> SearchExpr {
    let mut parser = ExprParser {
        toks: search_toks(pattern),
        pos: 0,
    };
    parser.parse_expr(0)
}

/// Merge raw + translated trees node-by-node; `None` when
/// the shapes differ (caller falls back to capped DNF).
fn merge_search_expr(a: SearchExpr, b: SearchExpr) -> Option<SearchExpr> {
    match (a, b) {
        (SearchExpr::True, SearchExpr::True) => Some(SearchExpr::True),
        (SearchExpr::False, SearchExpr::False) => Some(SearchExpr::False),
        (SearchExpr::Token(mut x), SearchExpr::Token(y)) => {
            for t in y {
                if !x.contains(&t) {
                    x.push(t);
                }
            }
            Some(SearchExpr::Token(x))
        }
        (SearchExpr::Not(x), SearchExpr::Not(y)) => {
            Some(SearchExpr::Not(Box::new(merge_search_expr(*x, *y)?)))
        }
        (SearchExpr::And(x), SearchExpr::And(y)) if x.len() == y.len() => {
            let mut out = Vec::with_capacity(x.len());
            for (cx, cy) in x.into_iter().zip(y) {
                out.push(merge_search_expr(cx, cy)?);
            }
            Some(expr_and(out))
        }
        (SearchExpr::Or(x), SearchExpr::Or(y)) if x.len() == y.len() => {
            let mut out = Vec::with_capacity(x.len());
            for (cx, cy) in x.into_iter().zip(y) {
                out.push(merge_search_expr(cx, cy)?);
            }
            Some(expr_or(out))
        }
        _ => None,
    }
}

enum SearchPlan {
    Tree(SearchExpr),
    Dnf(Vec<ParsedSearch>),
}

/// The evaluation plan for one `q`: factored tree when the
/// raw/translated patterns merge (the normal case, incl.
/// every Latin query), capped DNF otherwise.
fn search_plan(q: &str) -> SearchPlan {
    let patterns = search_patterns(q);
    let mut trees = patterns.iter().map(|pat| parse_search_expr(pat));
    let first = trees.next().unwrap_or(SearchExpr::False);
    let merged = trees.try_fold(first, merge_search_expr);
    match merged {
        Some(expr) => SearchPlan::Tree(expr_nnf(expr, false)),
        None => SearchPlan::Dnf(patterns.iter().map(|pat| parse_search(pat)).collect()),
    }
}

/// Leaf-token occurrences in a tree (each `Token` node).
fn expr_leaf_count(expr: &SearchExpr) -> usize {
    match expr {
        SearchExpr::Token(_) => 1,
        SearchExpr::Not(inner) => expr_leaf_count(inner),
        SearchExpr::And(children) | SearchExpr::Or(children) => {
            children.iter().map(expr_leaf_count).sum()
        }
        _ => 0,
    }
}

/// Positive-polarity leaves (after NNF: tokens not under
/// `Not`), deduped — the positive-token requirement set.
fn expr_positive_leaves(expr: &SearchExpr, out: &mut Vec<Vec<String>>) {
    // Loop 54 (E7 P2-1): hash dedup (was a linear scan per
    // leaf — quadratic at the 512-term cap, and this runs on
    // every `And` node while pushing SQL).
    fn walk(
        expr: &SearchExpr,
        seen: &mut std::collections::HashSet<Vec<String>>,
        out: &mut Vec<Vec<String>>,
    ) {
        match expr {
            SearchExpr::Token(alts) => {
                if seen.insert(alts.clone()) {
                    out.push(alts.clone());
                }
            }
            SearchExpr::And(children) | SearchExpr::Or(children) => {
                for c in children {
                    walk(c, seen, out);
                }
            }
            _ => {}
        }
    }
    let mut seen: std::collections::HashSet<Vec<String>> = out.iter().cloned().collect();
    walk(expr, &mut seen, out);
}

/// Negative-polarity leaves (after NNF: tokens under `Not`),
/// deduped — the suggestions exclusion view (Loop 54).
fn expr_negative_leaves(expr: &SearchExpr, out: &mut Vec<Vec<String>>) {
    fn walk(
        expr: &SearchExpr,
        seen: &mut std::collections::HashSet<Vec<String>>,
        out: &mut Vec<Vec<String>>,
    ) {
        match expr {
            SearchExpr::Not(inner) => {
                if let SearchExpr::Token(alts) = inner.as_ref() {
                    if seen.insert(alts.clone()) {
                        out.push(alts.clone());
                    }
                } else {
                    walk(inner, seen, out);
                }
            }
            SearchExpr::And(children) | SearchExpr::Or(children) => {
                for c in children {
                    walk(c, seen, out);
                }
            }
            _ => {}
        }
    }
    let mut seen: std::collections::HashSet<Vec<String>> = out.iter().cloned().collect();
    walk(expr, &mut seen, out);
}

/// Estimated DNF branch count of a tree (capped), for the
/// Loop 54 pre-distribution work bound: `And` multiplies
/// branch counts, `Or` adds them, negation swaps the two
/// (De Morgan). Identical repeated factors over-estimate
/// (dedup collapses them), which is why the bound also
/// requires many DISTINCT tokens before rejecting.
fn expr_dnf_branches(expr: &SearchExpr, negate: bool) -> usize {
    const CAP: usize = 4096;
    match expr {
        SearchExpr::And(children) => {
            if negate {
                children
                    .iter()
                    .map(|c| expr_dnf_branches(c, true))
                    .fold(0usize, |a, b| a.saturating_add(b).min(CAP))
            } else {
                children
                    .iter()
                    .map(|c| expr_dnf_branches(c, false))
                    .fold(1usize, |a, b| a.saturating_mul(b).min(CAP))
            }
        }
        SearchExpr::Or(children) => {
            if negate {
                children
                    .iter()
                    .map(|c| expr_dnf_branches(c, true))
                    .fold(1usize, |a, b| a.saturating_mul(b).min(CAP))
            } else {
                children
                    .iter()
                    .map(|c| expr_dnf_branches(c, false))
                    .fold(0usize, |a, b| a.saturating_add(b).min(CAP))
            }
        }
        SearchExpr::Not(inner) => expr_dnf_branches(inner, !negate),
        _ => 1,
    }
}

/// Does satisfying this tree already guarantee some positive
/// token matched? (Then the requirement arm is redundant —
/// flat/grouped realistic queries skip it entirely.)
fn expr_implies_positive(expr: &SearchExpr) -> bool {
    match expr {
        SearchExpr::Token(_) | SearchExpr::False => true,
        SearchExpr::And(children) => children.iter().any(expr_implies_positive),
        SearchExpr::Or(children) => {
            !children.is_empty() && children.iter().all(expr_implies_positive)
        }
        _ => false,
    }
}

/// Cap on leaf-token occurrences in one search tree
/// (Loop 53): 512 factored terms keep binds (~8 per term)
/// and CPU bounded with huge headroom over realistic
/// queries (flat OR 300 verified clean in Loop 53 E7);
/// beyond it the honest answer is a 400, never a 500.
const SEARCH_MAX_TERMS: usize = 512;
/// Cap on DNF fallback work (groups × tokens+excluded over
/// both patterns) for non-isomorphic Bangla patterns.
const SEARCH_MAX_DNF_WORK: usize = 1024;

/// Reject a `q` whose evaluation would be unbounded, before
/// any SQL is built (products/facets/store-products via
/// [`resolve_filters`], stores, suggestions).
fn validate_search_query(q: &str) -> Result<()> {
    // Loop 54 (E7 P2-1): bound the DNF-fallback distribution
    // BEFORE `search_plan` performs it. The work cap below
    // only fired after distributing, so a non-isomorphic
    // Bangla grouped query with many distinct tokens paid
    // the distribution cost on its way to the 400. Reject up
    // front when the raw/translated trees do not merge AND
    // the estimated branch count × distinct tokens is large;
    // identical repeated factors (few distinct tokens, dedup
    // collapses them — `(টি-শার্ট OR shoe)`×30 stays exact)
    // and every factored-tree query are unaffected.
    {
        let patterns = search_patterns(q);
        if patterns.len() > 1 {
            let trees: Vec<SearchExpr> =
                patterns.iter().map(|pat| parse_search_expr(pat)).collect();
            let mut iter = trees.iter().cloned();
            let merged = iter
                .next()
                .and_then(|first| iter.try_fold(first, merge_search_expr));
            if merged.is_none() {
                let branches = trees
                    .iter()
                    .map(|t| expr_dnf_branches(t, false))
                    .max()
                    .unwrap_or(1);
                let mut distinct: std::collections::HashSet<String> =
                    std::collections::HashSet::new();
                for pat in &patterns {
                    distinct.extend(search_tokens(pat));
                }
                if branches > 32 && distinct.len() > 64 {
                    return Err(ApiError::BadRequest(
                        "search query is too complex: too many grouped alternatives".into(),
                    ));
                }
            }
        }
    }
    match search_plan(q) {
        SearchPlan::Tree(expr) => {
            if expr_leaf_count(&expr) > SEARCH_MAX_TERMS {
                return Err(ApiError::BadRequest(format!(
                    "search query is too complex: expected at most {SEARCH_MAX_TERMS} search terms"
                )));
            }
        }
        SearchPlan::Dnf(patterns) => {
            let work: usize = patterns
                .iter()
                .flat_map(|p| &p.groups)
                .map(|g| g.tokens.len() + g.excluded.len())
                .sum();
            if work > SEARCH_MAX_DNF_WORK {
                return Err(ApiError::BadRequest(
                    "search query is too complex: too many grouped alternatives".into(),
                ));
            }
        }
    }
    Ok(())
}

/// Every search term that can rank a row: the usable tokens of the
/// raw query and of its Latin translation, lowercased for the
/// case-sensitive GLOB word match and deduped. Single-word queries
/// yield exactly their one token, so their ranking is unchanged;
/// multi-word queries now rank on their tokens instead of on a
/// phrase that rarely appears verbatim in a name.
fn search_terms(q: &str) -> Vec<String> {
    let mut terms: Vec<String> = Vec::new();
    // Ranking only: when a Latin translation exists it carries
    // every matchable term; the raw Bangla tokens would only add
    // dead CASE arms (and break the phrase bonus).
    let patterns = search_patterns(q);
    let patterns: &[String] = if patterns.len() > 1 {
        &patterns[1..]
    } else {
        &patterns[..]
    };
    for pat in patterns {
        for tok in search_tokens(pat) {
            let t = tok.to_ascii_lowercase();
            if !terms.contains(&t) {
                terms.push(t);
            }
        }
    }
    terms
}

/// Push `(<field> matches token OR ...)` for one search token
/// across `fields` (Loop 40 P2; see [`search_tokens`] for the
/// rule). Short ASCII tokens use a GLOB prefix-boundary match —
/// the token at the start of the field or right after a
/// non-alphanumeric character — because LIKE has no word-boundary
/// operator; GLOB is case-sensitive, so the field is LOWER()ed and
/// the token lowercased (catalogue text is Latin-script; SQLite
/// LOWER is ASCII-only, matching the data). Every other token is
/// the old plain substring LIKE.
///
/// Loop 41: in a DESCRIPTION field a short token must match a
/// whole word (or its plural), not merely a word start. Diagnosis
/// of `q=sh`=374 / `q=sho`=339: 308 descriptions carry the
/// boilerplate "photographed as shown", so `sh`/`sho` word-start-
/// matched "shown" catalogue-wide, and name-substring ranking
/// then floated Blush/Fresh/Toothpaste to the top. Whole-word in
/// the description keeps the legitimate short-token hits
/// (`bag`/`bags` in a description, `red`, `tv`) while prefix
/// typing still works against name/brand (`sho` → Shoes).
/// One compound exception: `men` also matches description
/// "menswear" (38 products carry their gender only there;
/// dropping it would cut `q=men` 138 → 100).
/// Provenance / photo-disclaimer boilerplate stripped from the
/// description before search matching AND ranking (Loop 42, E7
/// P3): `q=face` matched 251/725 via "Hugging Face" in the
/// Myntra-source attribution, `q=ring` 58 via "Sp**ring** 2017
/// season" + drawstring/earring substrings, `q=demo`/`q=listing`
/// matched the nyris demo-listing disclaimer. The strip is
/// phrase-based and general (not a `face` special case): source
/// attribution and photo disclaimers are not product attributes,
/// while real metadata in the same templates (colour/material
/// VALUES, category/gender in the first sentence) stays
/// searchable — only the `colour:`/`material:` labels go.
/// Longest phrases first so a phrase is removed before its
/// component words.
///
/// Loop 44 (E7 P3): one usage value is NOT noise — "Ethnic
/// wear" is a real shopper category (kurta/saree/lehenga), and
/// stripping it wholesale made its 16 template items unfindable
/// by `ethnic` (0 results). That phrase is therefore rewritten
/// to keep the word `ethnic` (the `wear`/season tail still
/// strips), while casual/formal/sports stay stripped: they are
/// generic styling words whose titles already carry them when
/// real, and keeping them re-inflates `casual`/`wear`.
///
/// Loop 43 (E7 P3): the Myntra template's usage/season clause
/// ("Casual wear, Summer 2012 season.") and its `, row NNN`
/// provenance tail were still indexed, so `wear`=262,
/// `season`/`row`=246, `casual`=242, `summer`=133, `fall`=42 —
/// catalogue-wide noise, not product attributes (a 2012
/// "Summer season" tag says nothing a shopper can act on, and
/// every usage value rides the same clause). The strip below
/// removes that clause as a TEMPLATE GRAMMAR, not word by word:
/// the known usage phrases, any other `<usage> wear,` connector,
/// the `, <season> 20<yy>` season-year fragment (any 20xx year),
/// the trailing ` season`, and the `, row ` tail. Title/brand
/// text is never stripped, so a real "Casual" title still
/// matches `casual`, and legit description uses outside the
/// clause ("casual" in a seller's own copy) survive.
const DESCRIPTION_BOILERPLATE: &[(&str, &str)] = &[
    (
        "demo listing from the nyris/products10k-v1 photo set; photo is the actual item",
        " ",
    ),
    ("product from the myntra fashion catalogue", " "),
    ("ashraq/fashion-product-images-small", " "),
    ("exact style and finish as shown in the photo", " "),
    ("photographed for an online product listing", " "),
    ("as shown in the photo", " "),
    ("hugging face", " "),
    ("myntra fashion catalogue", " "),
    ("nyris/products10k-v1", " "),
    ("demo listing", " "),
    ("photographed as shown", " "),
    ("photographed", " "),
    ("shown", " "),
    ("colour:", " "),
    ("material:", " "),
    // Loop 43: usage/season clause + row tail (see above).
    // Usage phrases first, then the generic connector for any
    ("casual wear", " "),
    ("formal wear", " "),
    ("ethnic wear", " ethnic "),
    ("sports wear", " "),
    (" wear,", " "),
    (", summer 20", " "),
    (", spring 20", " "),
    (", winter 20", " "),
    (", fall 20", " "),
    (" season", " "),
    (", row ", " "),
];

/// Lowercased field expression GLOB/LIKE matching runs
/// against: plain `LOWER(field)`, except a description field,
/// which first has [`DESCRIPTION_BOILERPLATE`] stripped via a
/// REPLACE chain (the stored description itself is untouched —
/// PDP copy still shows provenance).
/// A description field, raw (`p.description`, strip on use) or
/// pre-stripped/lowered (`p._desc`, the Loop 46 materialized
/// column — see [`push_filtered_base_cte`]).
fn is_description_field(field: &str) -> bool {
    field.ends_with(".description") || field.ends_with("._desc")
}

/// The lowercased, boilerplate-stripped expression for a raw
/// description field, as a string so the materialized-base CTE
/// can compute it ONCE per row (Loop 46) instead of once per
/// matching/ranking arm.
fn stripped_description_expr(field: &str) -> String {
    // Loop 43: the provenance parenthetical's row NUMBER
    // ("(Hugging Face …, row 15701)") survives phrase
    // stripping as bare digits — no REPLACE phrase can
    // wildcard them. When the template marker is present,
    // cut the text at its first '(' (the parenthetical is
    // the template tail; everything from there is
    // provenance). Descriptions without the marker are
    // untouched, parentheses included.
    // Loop 44: cut BEFORE stripping and build the chain
    // twice (cut / uncut) instead of embedding it three
    // times in a SUBSTR/INSTR/ELSE — no boilerplate phrase
    // contains or spans '(', so strip-then-cut and
    // cut-then-strip are identical, and the shallower
    // expression keeps SQLite's parser stack (which the
    // prefilter + ranking arms had pushed into overflow:
    // "parser stack overflow" on plain q=wear) in bounds.
    let chain = |inner: String| {
        let mut expr = "REPLACE(".repeat(DESCRIPTION_BOILERPLATE.len());
        expr.push_str(&inner);
        for (phrase, replacement) in DESCRIPTION_BOILERPLATE {
            expr.push_str(&format!(", '{phrase}', '{replacement}')"));
        }
        expr
    };
    let cut = chain(format!(
        "SUBSTR(LOWER({field}), 1, INSTR(LOWER({field}), '(') - 1)"
    ));
    let full = chain(format!("LOWER({field})"));
    format!(
        "(CASE WHEN LOWER({field}) LIKE '%(hugging face%' \
         THEN {cut} ELSE {full} END)"
    )
}

fn push_lower_field<'a>(qb: &mut QueryBuilder<'a, Sqlite>, field: &str) {
    if field.ends_with("._desc") {
        // Already lowercased + stripped by the CTE.
        qb.push(field);
    } else if field.ends_with(".description") {
        qb.push(stripped_description_expr(field));
    } else {
        qb.push("LOWER(");
        qb.push(field);
        qb.push(")");
    }
}

/// Push `(' ' || <lower field>)` (Loop 44): with a space
/// prepended, one GLOB `*[^a-z0-9]{t}...` arm covers both
/// "token at field start" and "token after a boundary" — the
/// two-arm form repeated the description strip expression per
/// arm and, with ranking arms, overflowed SQLite's parser
/// stack. Identical predicate, half the arms.
fn push_lower_field_bounded<'a>(qb: &mut QueryBuilder<'a, Sqlite>, field: &str) {
    qb.push("(' ' || ");
    push_lower_field(qb, field);
    qb.push(")");
}

fn push_token_match<'a>(qb: &mut QueryBuilder<'a, Sqlite>, token: &str, fields: &[&str]) {
    push_token_match_sneaker_sub(qb, token, fields, false);
}

/// [`push_token_match`] plus, when `sneaker_sub` is set, the
/// Loop 46 multi-token sneaker-taxonomy arm (E1 P3-1):
/// `sneakers women` returned 0 — the women's sneakers are
/// titled "… Shoe" and carry their sneaker-ness only in the
/// taxonomy (`footwear-sneakers`). In a MULTI-token query a
/// `sneaker` token therefore also matches the subcategory, so
/// `sneakers women` = the 3 women's taxonomy sneakers and
/// `mens sneakers` reaches the men's ones. Single-token
/// `sneakers` keeps its established title/description
/// semantics (18 live) — widening it to all 28 taxonomy rows
/// is a bigger semantic change than the gap reported, and
/// the L1 ranking fixture pins the single-token behaviour.
/// Only on the product-field shape (name/brand/description),
/// never on brand/subcategory/store name matching.
fn push_token_match_sneaker_sub<'a>(
    qb: &mut QueryBuilder<'a, Sqlite>,
    token: &str,
    fields: &[&str],
    sneaker_sub: bool,
) {
    if sneaker_sub && token == "sneaker" && fields.iter().any(|f| is_description_field(f)) {
        qb.push("((");
        push_token_match_inner(qb, token, fields);
        qb.push(") OR LOWER(p.sub) LIKE '%sneaker%')");
        return;
    }
    push_token_match_inner(qb, token, fields);
}

fn push_token_match_inner<'a>(qb: &mut QueryBuilder<'a, Sqlite>, token: &str, fields: &[&str]) {
    // Loop 44 (E7 P2): cheap substring prefilter before the exact
    // arms. The exact description arms evaluate a 28-phrase
    // REPLACE strip per GLOB arm per row, so `facets?q=dress`
    // (the predicate re-run per facet dimension) took seconds.
    // Every exact arm implies the token is a plain substring of
    // one raw field: name/brand arms are word-start/substring,
    // description arms match inside the stripped text, and
    // stripping only deletes phrases (replaced by spaces, or the
    // kept word `ethnic`) or cuts a tail — it never joins
    // characters into a token that was not already contiguous in
    // the raw text, and the `men`→`menswear` form still contains
    // `men`. So `(raw substring in any field) AND (exact arms)`
    // is the identical predicate, but SQLite short-circuits the
    // AND and the strip only runs for substring candidates.
    if token.chars().all(|c| c.is_ascii_alphanumeric()) && !token.is_empty() {
        qb.push("((");
        for (i, field) in fields.iter().enumerate() {
            if i > 0 {
                qb.push(" OR ");
            }
            qb.push(*field);
            qb.push(" LIKE ");
            qb.push_bind(format!("%{}%", escape_like(token)));
            qb.push(" ESCAPE '\\'");
        }
        qb.push(") AND ");
        push_token_match_exact(qb, token, fields);
        qb.push(")");
        return;
    }
    push_token_match_exact(qb, token, fields);
}

fn push_token_match_exact<'a>(qb: &mut QueryBuilder<'a, Sqlite>, token: &str, fields: &[&str]) {
    let short_ascii =
        token.chars().count() <= 3 && token.chars().all(|c| c.is_ascii_alphanumeric());
    qb.push("(");
    for (i, field) in fields.iter().enumerate() {
        if i > 0 {
            qb.push(" OR ");
        }
        if short_ascii && is_description_field(field) {
            let t = escape_glob(&token.to_ascii_lowercase());
            let mut forms = vec![t.clone(), format!("{t}s"), format!("{t}es")];
            if t == "men" {
                forms.push("menswear".to_string());
            }
            qb.push("(");
            let mut first = true;
            for form in &forms {
                // Whole word: boundary before (the prepended
                // space covers field start); after the form,
                // either end-of-field or a non-letter. GLOB
                // `[^a-z]*` is one non-letter plus a wildcard
                // (not class repetition), so the end-of-field
                // arm is separate. Menswear is a prefix form:
                // one arm allows trailing letters and the end.
                let tails: &[&str] = if form == "menswear" {
                    &["*"]
                } else {
                    &["", "[^a-z]*"]
                };
                for tail in tails {
                    if !first {
                        qb.push(" OR ");
                    }
                    first = false;
                    push_lower_field_bounded(qb, field);
                    qb.push(" GLOB ");
                    qb.push_bind(format!("*[^a-z0-9]{form}{tail}"));
                }
            }
            qb.push(")");
        } else if short_ascii {
            let t = escape_glob(&token.to_ascii_lowercase());
            qb.push("(");
            push_lower_field_bounded(qb, field);
            qb.push(" GLOB ");
            qb.push_bind(format!("*[^a-z0-9]{t}*"));
            qb.push(")");
        } else if is_description_field(field) && token.chars().all(|c| c.is_ascii_alphanumeric()) {
            // Loop 42: a long token in the DESCRIPTION must start
            // a word (or, at 5+ chars, end one — Tshirts/
            // Sweatshirts/Nightdress compounds), never sit
            // mid-word: substring matching made `ring` hit
            // "Spring"/"drawstring" and `face` hit the stripped
            // boilerplate's neighbours. Name/brand keep plain
            // substring (`dress` → Nightdress titles, `phone` →
            // Earphones), so catalogue counts for shoe/women/
            // men/juta are unchanged (verified live).
            let t = token.to_ascii_lowercase();
            qb.push("(");
            push_field_word_start(qb, field, &t);
            if t.chars().count() >= 5 {
                qb.push(" OR ");
                push_field_word_end(qb, field, &t);
            }
            qb.push(")");
        } else {
            qb.push(*field);
            qb.push(" LIKE ");
            qb.push_bind(format!("%{}%", escape_like(token)));
            qb.push(" ESCAPE '\\'");
        }
    }
    qb.push(")");
}

/// Push a GLOB condition: `term` is a WHOLE WORD (or plural) in
/// `field` — boundary before, non-letter/end after. "Nightdress"
/// is not a whole-word "dress"; "Dress Shoes"/"Dresses" are.
/// GLOB is case-sensitive, so the field is LOWER()ed and terms
/// arrive lowercased.
fn push_field_exact_word<'a>(qb: &mut QueryBuilder<'a, Sqlite>, field: &str, term: &str) {
    let t = escape_glob(term);
    qb.push("(");
    let mut first = true;
    for form in [t.clone(), format!("{t}s"), format!("{t}es")] {
        // Two arms per form (Loop 44 bounded-field trick covers
        // field start; GLOB `[^a-z]*` is one non-letter plus a
        // wildcard, so end-of-field needs its own arm).
        for tail in ["", "[^a-z]*"] {
            if !first {
                qb.push(" OR ");
            }
            first = false;
            push_lower_field_bounded(qb, field);
            qb.push(" GLOB ");
            qb.push_bind(format!("*[^a-z0-9]{form}{tail}"));
        }
    }
    qb.push(")");
}

/// Push a GLOB condition: `term` starts a word in `field`
/// (prefix typing: `sho` → Shoes; `men` → Mens but not Women).
fn push_field_word_start<'a>(qb: &mut QueryBuilder<'a, Sqlite>, field: &str, term: &str) {
    let t = escape_glob(term);
    qb.push("(");
    push_lower_field_bounded(qb, field);
    qb.push(" GLOB ");
    qb.push_bind(format!("*[^a-z0-9]{t}*"));
    qb.push(")");
}

/// Push a GLOB condition: `term` ENDS a word in `field`
/// ("Nightdress"/"Handbag" for dress/bag) — a compound whose
/// head noun is the term, stronger than a mere prefix
/// ("Dressing Table" for dress) or substring.
fn push_field_word_end<'a>(qb: &mut QueryBuilder<'a, Sqlite>, field: &str, term: &str) {
    // Loop 44: append a space to the field so one arm per
    // suffix covers both end-of-field ("Nightdress") and a
    // following non-letter ("Nightdress, blue") — GLOB
    // `[^a-z]*` is one non-letter plus a wildcard, so the
    // historical six patterns needed both forms. Three arms,
    // identical predicate. "Dressing" still does not match
    // `dress` (the next character is a letter).
    let t = escape_glob(term);
    qb.push("(");
    let mut first = true;
    for suffix in ["", "s", "es"] {
        if !first {
            qb.push(" OR ");
        }
        first = false;
        qb.push("(");
        push_lower_field(qb, field);
        qb.push(" || ' ') GLOB ");
        qb.push_bind(format!("*{t}{suffix}[^a-z]*"));
    }
    qb.push(")");
}

/// Push `(<field> LIKE ...)` — `term` anywhere in the field.
fn push_field_substring<'a>(qb: &mut QueryBuilder<'a, Sqlite>, field: &str, term: &str) {
    if is_description_field(field) {
        push_lower_field(qb, field);
    } else {
        qb.push(field);
    }
    qb.push(" LIKE ");
    qb.push_bind(format!("%{}%", escape_like(term)));
    qb.push(" ESCAPE '\\'");
}

/// Push the Best-Match ORDER BY for a search query. Loop 41
/// (E1/E7 ranking P3): the old 4-tier order (any name word-end
/// match > name substring > brand > description) floated grocery
/// bags above handbags for `bag`, a perfume into the `shoe`
/// results' upper half, and earphones above the phone battery
/// for `phone case`. Now a per-token relevance SCORE:
/// title whole-word 100, title word-end compound 60
/// (Nightdress/Handbag), title word-start 40, title substring
/// 10, brand whole-word 30 / word-start 15 / substring 5,
/// category-or-subcategory word-start 70 (`bag` → the luggage
/// "…-travel-bags" sub beats grocery; `shoe` → footwear beats a
/// beauty perfume that merely mentions bridal shoes), description
/// whole-word 3 / substring 1 as a post-blend tiebreak; plus a
/// 150 phrase bonus when the
/// full query phrase appears in the title. Within a score the
/// sold×rating blend decides, then recency, then id. Only used
/// for best_match/featured WITH a query; explicit sorts and
/// unfiltered best_match keep their existing ordering. Ranking
/// terms are capped at 8 so a pathological long query cannot
/// build an unbounded ORDER BY (matching still uses every token).
fn push_best_match_order<'a>(qb: &mut QueryBuilder<'a, Sqlite>, q: &str, desc_field: &str) {
    let terms: Vec<String> = search_terms(q).into_iter().take(8).collect();
    if terms.is_empty() {
        qb.push("(p.sold * p.rating) DESC, p.created_at DESC, p.id ASC");
        return;
    }
    qb.push("(");
    // Phrase bonus (multi-token only): exact phrase in the title.
    if terms.len() > 1 {
        qb.push("CASE WHEN ");
        push_field_substring(qb, "p.name", &terms.join(" "));
        qb.push(" THEN 150 ELSE 0 END + ");
    }
    for (i, term) in terms.iter().enumerate() {
        if i > 0 {
            qb.push(" + ");
        }
        // Title: whole word > word start > substring.
        qb.push("CASE WHEN ");
        push_field_exact_word(qb, "p.name", term);
        qb.push(" THEN 100 WHEN ");
        push_field_word_end(qb, "p.name", term);
        qb.push(" THEN 60 WHEN ");
        push_field_word_start(qb, "p.name", term);
        qb.push(" THEN 40 WHEN ");
        push_field_substring(qb, "p.name", term);
        qb.push(" THEN 10 ELSE 0 END + ");
        // Brand.
        qb.push("CASE WHEN ");
        push_field_exact_word(qb, "p.brand", term);
        qb.push(" THEN 30 WHEN ");
        push_field_word_start(qb, "p.brand", term);
        qb.push(" THEN 15 WHEN ");
        push_field_substring(qb, "p.brand", term);
        qb.push(" THEN 5 ELSE 0 END + ");
        // Category / subcategory prior.
        qb.push("CASE WHEN ");
        push_field_word_start(qb, "p.category", term);
        qb.push(" OR ");
        push_field_word_start(qb, "p.sub", term);
        qb.push(" THEN 70 ELSE 0 END");
    }
    // Description relevance is only a tiebreak AFTER the
    // sold×rating blend: as part of the main score it let a
    // description mention outrank a proven seller with the same
    // title match (L1 sneakers fixture).
    qb.push(") DESC, (p.sold * p.rating) DESC, (");
    for (i, term) in terms.iter().enumerate() {
        if i > 0 {
            qb.push(" + ");
        }
        qb.push("CASE WHEN ");
        push_field_exact_word(qb, desc_field, term);
        qb.push(" THEN 3 WHEN ");
        push_field_substring(qb, desc_field, term);
        qb.push(" THEN 1 ELSE 0 END");
    }
    qb.push(") DESC, p.created_at DESC, p.id ASC");
}

fn apply_filters<'a>(qb: QueryBuilder<'a, Sqlite>, f: &'a ListFilters) -> QueryBuilder<'a, Sqlite> {
    apply_filters_desc(qb, f, "p.description")
}

/// Loop 46: same predicate, but the description arm reads
/// `desc_field` — `p.description` (strip per arm, the old shape)
/// or `p._desc` (pre-stripped once per row by
/// [`push_filtered_base_cte`]). Identical semantics either way:
/// `_desc` IS `stripped_description_expr(p.description)`, and
/// the substring prefilter stays implied (an exact description
/// arm matching the stripped text implies the token is a
/// substring of it; name/brand arms are unchanged).
fn apply_filters_desc<'a>(
    mut qb: QueryBuilder<'a, Sqlite>,
    f: &'a ListFilters,
    desc_field: &str,
) -> QueryBuilder<'a, Sqlite> {
    apply_q_filter(&mut qb, f, desc_field);
    apply_non_q_filters(qb, f)
}

/// The `q` token-AND predicate only (Loop 46 split so the
/// materialized-base CTE can apply every OTHER filter first,
/// narrowing the rows whose description gets stripped).
/// Push one factored search tree as SQL (Loop 53). Children
/// of a wide `AND`/`OR` are pushed as a BALANCED binary tree
/// so a flat 512-term chain cannot overflow SQLite's parser
/// stack the way left-nested parentheses could. `multi`
/// carries the Loop 46 sneaker-taxonomy context (a `sneaker`
/// token AND-ed with another positive token also matches the
/// subcategory); it resets under `NOT`, where exclusions
/// always used the plain token match.
fn push_search_expr<'a>(
    qb: &mut QueryBuilder<'a, Sqlite>,
    expr: &SearchExpr,
    fields: &[&str],
    multi: bool,
) {
    match expr {
        SearchExpr::True => {
            qb.push("1 = 1");
        }
        SearchExpr::False => {
            qb.push("1 = 0");
        }
        SearchExpr::Token(alts) => {
            if alts.len() == 1 {
                push_token_match_sneaker_sub(qb, &alts[0], fields, multi);
            } else {
                qb.push("(");
                for (i, alt) in alts.iter().enumerate() {
                    if i > 0 {
                        qb.push(" OR ");
                    }
                    push_token_match_sneaker_sub(qb, alt, fields, multi);
                }
                qb.push(")");
            }
        }
        SearchExpr::Not(inner) => {
            qb.push("NOT (");
            push_search_expr(qb, inner, fields, false);
            qb.push(")");
        }
        SearchExpr::And(children) => {
            let mut positives = Vec::new();
            expr_positive_leaves(expr, &mut positives);
            let multi = multi || positives.len() > 1;
            push_search_children(qb, children, " AND ", fields, multi);
        }
        SearchExpr::Or(children) => {
            push_search_children(qb, children, " OR ", fields, multi);
        }
    }
}

fn push_search_children<'a>(
    qb: &mut QueryBuilder<'a, Sqlite>,
    children: &[SearchExpr],
    op: &str,
    fields: &[&str],
    multi: bool,
) {
    match children.len() {
        0 => {
            qb.push(if op == " AND " { "1 = 1" } else { "1 = 0" });
        }
        1 => push_search_expr(qb, &children[0], fields, multi),
        n => {
            let mid = n / 2;
            qb.push("(");
            push_search_children(qb, &children[..mid], op, fields, multi);
            qb.push(op);
            push_search_children(qb, &children[mid..], op, fields, multi);
            qb.push(")");
        }
    }
}

/// Push ` AND (<tree> [AND (<positive-token requirement>)])`
/// for one factored tree over `fields`. No positive token
/// at all (`-black`, `the`, `NOT (black brown)`) matches
/// nothing — fail-closed, never catalogue-minus-one-word.
fn push_search_tree_filter<'a>(
    qb: &mut QueryBuilder<'a, Sqlite>,
    expr: &SearchExpr,
    fields: &[&str],
) {
    let mut positives: Vec<Vec<String>> = Vec::new();
    expr_positive_leaves(expr, &mut positives);
    if positives.is_empty() {
        qb.push(" AND 1 = 0");
        return;
    }
    qb.push(" AND (");
    push_search_expr(qb, expr, fields, false);
    if !expr_implies_positive(expr) {
        // Exclusion-only branches contribute nothing (the
        // DNF branch-drop rule): some positive token must
        // actually match. The requirement can only restrict,
        // so the sneaker-sub arm is safe to include here.
        let req: Vec<SearchExpr> = positives.into_iter().map(SearchExpr::Token).collect();
        qb.push(" AND ");
        push_search_children(qb, &req, " OR ", fields, true);
    }
    qb.push(")");
}

fn apply_q_filter<'a>(qb: &mut QueryBuilder<'a, Sqlite>, f: &'a ListFilters, desc_field: &str) {
    if let Some(q) = &f.q {
        // Loop 40 P2: token-AND matching. Each pattern (the raw
        // query, plus its Latin translation for a Bangla query —
        // Loop 15 P2, শাড়ি → saree) is split into usable tokens
        // ([`search_tokens`]); a product matches a pattern when
        // EVERY token matches somewhere in name/brand/description
        // (the same fields single-word search always used), and
        // patterns are OR'd. So `women shoes`, `shoes women` and
        // লাল শাড়ি → `red saree` all find products whose words are
        // not contiguous, where the old exact-phrase LIKE found 0.
        // A pattern with no usable tokens (only single characters
        // and/or stopwords, e.g. `q=a`, `q=the`) matches NOTHING —
        // never the whole catalogue.
        // Loop 49 (E1 P3-5): operators via [`parse_search`] —
        // `OR` unions AND-groups, `-term`/`NOT term` excludes
        // with the same field rules as a positive token.
        // Loop 51 (E7 P3-1): negation is scoped to its OR
        // branch (`shoe OR watch -black` keeps black shoes).
        // Across the raw/translated PATTERN pair, exclusions
        // still union per branch INDEX, so a mixed
        // `shoe -কালো` cannot widen back through the raw
        // pattern (whose Bangla exclusion matches no Latin
        // field) while the translated `shoe -black` excludes
        // correctly — without re-globalizing across branches.
        // Loop 53 (E7 P2-1): factored tree evaluation (see
        // [`SearchExpr`]) — grouped queries are linear, never
        // the DNF 500/latency cliff. The DNF shape below is
        // only the capped fallback for raw/translated
        // patterns that do not merge node-by-node.
        match search_plan(q) {
            SearchPlan::Tree(expr) => {
                push_search_tree_filter(
                    qb,
                    &expr,
                    &[
                        "p.name",
                        "p.brand",
                        "COALESCE(p.search_keywords, '')",
                        desc_field,
                    ],
                );
            }
            SearchPlan::Dnf(patterns) => {
                // Branch-index -> union of that branch's exclusions
                // over every pattern (raw + translation).
                let branch_excluded = |g: usize| -> Vec<&String> {
                    let mut out: Vec<&String> = Vec::new();
                    for parsed in &patterns {
                        if let Some(group) = parsed.groups.get(g) {
                            for tok in &group.excluded {
                                if !out.contains(&tok) {
                                    out.push(tok);
                                }
                            }
                        }
                    }
                    out
                };
                qb.push(" AND (");
                for (i, parsed) in patterns.iter().enumerate() {
                    if i > 0 {
                        qb.push(" OR ");
                    }
                    if parsed.groups.is_empty() {
                        qb.push("1 = 0");
                        continue;
                    }
                    qb.push("(");
                    for (g, group) in parsed.groups.iter().enumerate() {
                        if g > 0 {
                            qb.push(" OR ");
                        }
                        qb.push("(");
                        for (j, tok) in group.tokens.iter().enumerate() {
                            if j > 0 {
                                qb.push(" AND ");
                            }
                            push_token_match_sneaker_sub(
                                qb,
                                tok,
                                &[
                                    "p.name",
                                    "p.brand",
                                    "COALESCE(p.search_keywords, '')",
                                    desc_field,
                                ],
                                group.tokens.len() > 1,
                            );
                        }
                        for tok in branch_excluded(g) {
                            qb.push(" AND NOT ");
                            push_token_match(
                                qb,
                                tok,
                                &[
                                    "p.name",
                                    "p.brand",
                                    "COALESCE(p.search_keywords, '')",
                                    desc_field,
                                ],
                            );
                        }
                        qb.push(")");
                    }
                    qb.push(")");
                }
                qb.push(")");
            }
        }
    }
}

/// Every filter except `q` (category/sub/brand/store/price/
/// rating/flags/attrs) — see [`apply_q_filter`].
fn apply_non_q_filters<'a>(
    mut qb: QueryBuilder<'a, Sqlite>,
    f: &'a ListFilters,
) -> QueryBuilder<'a, Sqlite> {
    if let Some(c) = &f.category {
        qb.push(" AND p.category = ");
        qb.push_bind(c.clone());
    }
    if let Some(s) = &f.sub_name {
        // Match `sub` by name OR by any resolved id: catalogue rows
        // store the name ("Sneakers"), seller-created rows store the id
        // verbatim ("footwear-sneakers"). Without the OR, id-stored
        // rows could never match and the filter returned 0 in every
        // form. A bare name shared by several departments matches all
        // of them (every resolved id is OR'd in).
        qb.push(" AND (LOWER(p.sub) = LOWER(");
        qb.push_bind(s.clone());
        qb.push(")");
        for id in &f.sub_ids {
            qb.push(" OR LOWER(p.sub) = LOWER(");
            qb.push_bind(id.clone());
            qb.push(")");
        }
        qb.push(")");
    }
    if let Some(parent) = &f.sub_parent {
        qb.push(" AND p.category = ");
        qb.push_bind(parent.clone());
    }
    if let Some(b) = &f.brand {
        qb.push(" AND LOWER(p.brand) = LOWER(");
        qb.push_bind(b.clone());
        qb.push(")");
    }
    if let Some(s) = &f.store_id {
        qb.push(" AND p.store_id = ");
        qb.push_bind(s.clone());
    }
    if let Some(v) = f.min_price {
        qb.push(" AND p.price >= ");
        qb.push_bind(v);
    }
    if let Some(v) = f.max_price {
        qb.push(" AND p.price <= ");
        qb.push_bind(v);
    }
    if let Some(v) = f.min_rating {
        qb.push(" AND p.rating >= ");
        qb.push_bind(v);
    }
    if f.choice {
        qb.push(" AND p.choice = 1");
    }
    if f.free_shipping {
        qb.push(" AND p.free_shipping = 1");
    }
    if f.in_stock {
        qb.push(" AND p.stock > 0");
    }
    // Attribute facets: `product_attributes` is a (product_id, key,
    // value) table, not a JSON column. One EXISTS per key; repeated
    // values for the same key are OR, different keys are AND.
    for (key, values) in &f.attrs {
        // Legacy free-text specs OR 058 dynamic category attributes
        // (`attr_<code>=<value>`); multiselect values are stored
        // comma-joined, so membership is tested with comma bounds.
        qb.push(" AND (EXISTS (SELECT 1 FROM product_attributes pa WHERE pa.product_id = p.id AND LOWER(pa.key) = LOWER(");
        qb.push_bind(key.clone());
        qb.push(") AND LOWER(pa.value) IN (");
        for (i, v) in values.iter().enumerate() {
            if i > 0 {
                qb.push(", ");
            }
            qb.push("LOWER(");
            qb.push_bind(v.clone());
            qb.push(")");
        }
        qb.push(
            ")) OR EXISTS (SELECT 1 FROM product_attribute_values pav \
                 JOIN category_attributes ca ON ca.id = pav.attribute_id \
                 WHERE pav.product_id = p.id AND LOWER(ca.code) = LOWER(",
        );
        qb.push_bind(key.clone());
        qb.push(") AND (");
        for (i, v) in values.iter().enumerate() {
            if i > 0 {
                qb.push(" OR ");
            }
            qb.push("LOWER(pav.value_text) = LOWER(");
            qb.push_bind(v.clone());
            qb.push(") OR (',' || REPLACE(LOWER(pav.value_text), ', ', ',') || ',') LIKE ('%,' || LOWER(");
            qb.push_bind(v.clone());
            qb.push(") || ',%')");
        }
        qb.push(")))");
    }
    qb
}

/// Normalize a display name for comparison (FIX-B1): lowercase,
/// curly quotes → straight, possessive `'s` dropped, `&` → "and",
/// other punctuation → spaces, whitespace collapsed. So "Men’s
/// Fashion", "Men's Fashion" and "Men Fashion" all normalize to
/// "men fashion".
fn norm_name(s: &str) -> String {
    let lowered = s
        .to_lowercase()
        .replace(['’', '‘'], "'")
        .replace('&', " and ");
    let no_possessive = lowered.replace("'s ", " ").replace("'s", "");
    no_possessive
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

async fn resolve_filters(
    pool: &sqlx::SqlitePool,
    q: &ProductListQuery,
    raw_query: &[(String, String)],
) -> Result<ListFilters> {
    // Loop 29 (E7 P3-8): reject nonsensical numeric ranges up
    // front, before any DB work (shared by /products and
    // /stores/:id/products, which both resolve through here).
    validate_known_params(raw_query)?;
    validate_range_params(q)?;
    // Loop 53 (E7 P2-1): bound search complexity before any
    // SQL — over-cap grouped/flat queries are an honest 400,
    // never the DNF 500. Covers products, facets and
    // store-products (all resolve through here).
    if let Some(q) = clean_text_param(&q.q) {
        validate_search_query(&q)?;
    }
    // Parse attr facets up front (empty value = absent, L42).
    let attrs = attr_filters(raw_query)?;
    // FIX-B1: `category` may be a department id ("men") or its display
    // name ("Men", "Men Fashion" — the stored name is "Men’s Fashion",
    // curly apostrophe included). Resolve a name to its id — the old
    // code passed the raw value straight into `p.category = ?`, so
    // `?category=Men` returned 0 while the id form returned 88. Match
    // order: exact id, normalized full name, then a UNIQUE first word
    // ("Men" → "Men’s Fashion"; first words are unique across the 46
    // departments). An unknown value is kept raw so the list is simply
    // empty (no 404 on a list endpoint).
    // Council Loop 3 (E1 BE note): `?department=` is an alias for
    // `?category=` — `category` wins when both are given.
    // Loop 41 empty-value consistency: an empty/blank string
    // param (`q=`, `category=`, `department=`, `sub=`, `brand=`,
    // `store=`, `sort=`) means ABSENT on every list endpoint —
    // before, `q=` widened to 725 while `category=`/`brand=`
    // returned 0 and products `sort=` 400'd while stores
    // `sort=` defaulted.
    // Loop 50 (E7 P3-1): also strips NUL/control chars from
    // every text param on this path (see clean_text_param).
    let nonempty = clean_text_param;
    let category = nonempty(&q.category).or_else(|| nonempty(&q.department));
    let (dept_id, dept_words): (Option<String>, Option<Vec<String>>) = match &category {
        Some(c) => {
            let by_id: Option<String> =
                sqlx::query_scalar("SELECT id FROM categories WHERE id = ? AND parent_id IS NULL")
                    .bind(c)
                    .fetch_optional(pool)
                    .await?;
            match by_id {
                Some(id) => {
                    let name: Option<String> = sqlx::query_scalar(
                        "SELECT name FROM categories WHERE id = ? AND parent_id IS NULL",
                    )
                    .bind(&id)
                    .fetch_optional(pool)
                    .await?;
                    let words =
                        name.map(|n| norm_name(&n).split(' ').map(str::to_string).collect());
                    (Some(id), words)
                }
                None => {
                    let depts: Vec<(String, String)> =
                        sqlx::query_as("SELECT id, name FROM categories WHERE parent_id IS NULL")
                            .fetch_all(pool)
                            .await?;
                    let want = norm_name(c);
                    let exact = depts.iter().find(|(_, n)| norm_name(n) == want);
                    match exact {
                        Some((id, name)) => (
                            Some(id.clone()),
                            Some(norm_name(name).split(' ').map(str::to_string).collect()),
                        ),
                        None => {
                            let firsts: Vec<&(String, String)> = depts
                                .iter()
                                .filter(|(_, n)| {
                                    norm_name(n).split(' ').next() == Some(want.as_str())
                                })
                                .collect();
                            if firsts.len() == 1 {
                                (
                                    Some(firsts[0].0.clone()),
                                    Some(
                                        norm_name(&firsts[0].1)
                                            .split(' ')
                                            .map(str::to_string)
                                            .collect(),
                                    ),
                                )
                            } else {
                                (Some(c.clone()), None)
                            }
                        }
                    }
                }
            }
        }
        None => (None, None),
    };
    // `sub` may be a subcategory id ("footwear-sneakers") or its name
    // ("Sneakers"). Products store either form (catalogue rows the
    // name, seller-created rows the id verbatim), so resolve ids to
    // names AND keep the raw id: `apply_filters` matches `p.sub`
    // against both. An id match also yields the parent department,
    // which scopes the filter (B2-13). A bare name is resolved WITHIN
    // the requested department when one is present (FIX-B1): the same
    // name under another department no longer wins as an arbitrary
    // first row. Without a department, a name shared by several
    // departments resolves to ALL of them (every id is OR'd in
    // `apply_filters`), never just the first. Names compare
    // normalized (see `norm_name`), and a sub typed with its
    // department's word in front ("Men Clothing" for "Clothing" under
    // Men’s Fashion) is retried with those words stripped.
    let sub_param = nonempty(&q.sub);
    let (sub_name, sub_parent, sub_ids) = match &sub_param {
        Some(s) => {
            let by_id: Option<(String, Option<String>)> =
                sqlx::query_as("SELECT name, parent_id FROM categories WHERE id = ?")
                    .bind(s)
                    .fetch_optional(pool)
                    .await?;
            match by_id {
                Some((name, parent)) => (Some(name), parent, vec![s.clone()]),
                None => {
                    let rows: Vec<(String, String, Option<String>)> = sqlx::query_as(
                        "SELECT id, name, parent_id FROM categories \
                         WHERE parent_id IS NOT NULL ORDER BY id",
                    )
                    .fetch_all(pool)
                    .await?;
                    let want = norm_name(s);
                    let mut matches: Vec<&(String, String, Option<String>)> = rows
                        .iter()
                        .filter(|(_, n, _)| norm_name(n) == want)
                        .collect();
                    // Within-department first: keep only the rows
                    // under the requested department when any exist.
                    if let Some(d) = &dept_id {
                        let scoped: Vec<&(String, String, Option<String>)> = matches
                            .iter()
                            .filter(|(_, _, p)| p.as_deref() == Some(d.as_str()))
                            .copied()
                            .collect();
                        if !scoped.is_empty() {
                            matches = scoped;
                        }
                    }
                    if matches.is_empty() {
                        if let Some(words) = &dept_words {
                            let mut parts: Vec<&str> = want.split(' ').collect();
                            let total = parts.len();
                            while parts.len() > 1 && words.iter().any(|w| w == parts[0]) {
                                parts.remove(0);
                            }
                            if parts.len() < total {
                                let stripped = parts.join(" ");
                                matches = rows
                                    .iter()
                                    .filter(|(_, n, p)| {
                                        p.as_deref() == dept_id.as_deref()
                                            && norm_name(n) == stripped
                                    })
                                    .collect();
                            }
                        }
                    }
                    if matches.is_empty() {
                        (Some(s.clone()), None, Vec::new())
                    } else {
                        let name = matches[0].1.clone();
                        let parent = if matches.len() == 1 {
                            matches[0].2.clone()
                        } else {
                            None
                        };
                        let ids = matches.iter().map(|(id, _, _)| id.clone()).collect();
                        (Some(name), parent, ids)
                    }
                }
            }
        }
        None => (None, None, Vec::new()),
    };
    // `store` may be a store id or slug.
    let store_param = nonempty(&q.store);
    let store_id = match &store_param {
        Some(s) => {
            // Loop 39 (B3): id/slug resolve case-insensitively
            // (exact-case match wins if rows ever differ only by case).
            let id: Option<String> = sqlx::query_scalar(
                "SELECT id FROM stores WHERE id = ? COLLATE NOCASE \
                 OR slug = ? COLLATE NOCASE \
                 ORDER BY (id = ? OR slug = ?) DESC LIMIT 1",
            )
            .bind(s)
            .bind(s)
            .bind(s)
            .bind(s)
            .fetch_optional(pool)
            .await?;
            // Unknown store id/slug: keep the raw value so the list is
            // simply empty (no 404 on a list endpoint).
            Some(id.unwrap_or_else(|| s.clone()))
        }
        None => None,
    };
    Ok(ListFilters {
        q: clean_text_param(&q.q),
        category: dept_id,
        sub_name,
        sub_ids,
        sub_parent,
        brand: nonempty(&q.brand),
        store_id,
        min_price: q.min_price,
        max_price: q.max_price,
        // `?rating=` aliases `?min_rating=` (same Loop 3 note);
        // `min_rating` wins when both are given.
        min_rating: q.min_rating.or(q.rating),
        choice: parse_bool_param("choice", &q.choice)?,
        free_shipping: parse_bool_param("free_shipping", &q.free_shipping)?,
        in_stock: parse_bool_param("in_stock", &q.in_stock)?,
        sort: nonempty(&q.sort).unwrap_or_else(|| "best_match".to_string()),
        attrs,
    })
}

/// Group the raw `attr_<Key>=<value>` query params by key, in
/// first-seen order (repeated values for one key are kept: they are
/// OR'd in `apply_filters`). Non-`attr_` params are ignored here
/// (unknown names are rejected by [`validate_known_params`], which
/// also rejects an empty attr key). Loop 42: an empty/blank
/// attr value (`attr_Color=`) means ABSENT, uniform with every
/// other empty string param since Loop 41 (supersedes the
/// Loop 38 400). The frontend only ever appends non-empty attr
/// values (discovery.js skips `!value`, verified).
fn attr_filters(raw_query: &[(String, String)]) -> Result<Vec<(String, Vec<String>)>> {
    let mut out: Vec<(String, Vec<String>)> = Vec::new();
    for (k, v) in raw_query {
        let Some(key) = k.strip_prefix("attr_") else {
            continue;
        };
        // Loop 50: control chars stripped from attr key/value
        // too; a control-only value stays present (matches
        // nothing) instead of widening as absent.
        let key_owned = strip_control_chars(key);
        let key = if key_owned.trim().is_empty() && !key.trim().is_empty() {
            key.trim()
        } else {
            key_owned.trim()
        };
        let value_owned = strip_control_chars(v);
        let value = if value_owned.trim().is_empty() && !v.trim().is_empty() {
            v.trim()
        } else {
            value_owned.trim()
        };
        if key.is_empty() {
            // Unreachable via resolve_filters (validate_known_params
            // rejects it first); keep skipping rather than guessing.
            continue;
        }
        if value.is_empty() {
            // Loop 42: `attr_Color=` means ABSENT, uniform with
            // every other empty string param (`q=`/`brand=`/
            // `sort=` since Loop 41) — it was the last empty
            // value that 400'd. A repeated key with a real value
            // (`attr_Color=&attr_Color=Red`) still filters.
            continue;
        }
        match out.iter_mut().find(|(k, _)| k == key) {
            Some((_, values)) => {
                if !values.iter().any(|x| x == value) {
                    values.push(value.to_string());
                }
            }
            None => out.push((key.to_string(), vec![value.to_string()])),
        }
    }
    Ok(out)
}

/// Public visibility predicate for products (round-2 fix B2-01):
/// soft-deleted (`deleted = 1`, set by seller DELETE) and non-active
/// (`status != 'active'`, e.g. drafts) products are never served by any
/// public endpoint. The seller side already filters its own lists the
/// same way; the public side must match.
// Suspended stores' products are hidden at suspension time too
// (migration 039); the store-status term is the belt-and-braces
// filter so a suspended store can never surface publicly. Every
// use joins `stores s`.
const PUBLIC_PRODUCT: &str = "p.deleted = 0 AND p.status = 'active' AND s.status <> 'suspended'";

/// Does this filter set carry a `q` with at least one usable
/// token in some pattern? (A stopword/single-char-only query
/// matches nothing via `1 = 0`; materializing for it is waste.)
fn has_usable_q(f: &ListFilters) -> bool {
    f.q.as_deref().is_some_and(|q| {
        search_patterns(q)
            .iter()
            .any(|pat| !search_tokens(pat).is_empty())
    })
}

/// Loop 46 (E7 P3): push `WITH base AS MATERIALIZED (…)` — the
/// public products (store join kept, so orphan-store rows stay
/// invisible exactly as before) with every non-`q` filter
/// applied INSIDE and the boilerplate-stripped lowercased
/// description computed ONCE per surviving row as `_desc`.
/// The caller then selects `FROM base p WHERE 1 = 1` and adds
/// [`apply_q_filter`] with `p._desc` (plus ranking on
/// `p._desc`). Before this, the list ran the full predicate
/// TWICE (COUNT + page) and every token/ranking arm
/// re-evaluated the 28-phrase REPLACE strip per candidate row:
/// `q=mens cotton shirt` 487 ms / `q=' OR 1=1 --` 685 ms
/// app-time medians vs facets' 80/193 after Loop 45
/// materialized the facet sets. Semantics are unchanged —
/// `_desc` is the same expression the arms used to inline,
/// the non-`q` filters are the same AND terms (moved inside
/// the CTE, where they also narrow the strip work), and
/// `store_name` is carried so `PRODUCT_COLUMNS` still resolves
/// (with `s.name` rewritten to `p.store_name`).
fn push_filtered_base_cte<'a>(qb: &mut QueryBuilder<'a, Sqlite>, f: &'a ListFilters) {
    qb.push(format!(
        "WITH base AS MATERIALIZED (SELECT p.*, s.name AS store_name, {} AS _desc \
         FROM products p JOIN stores s ON s.id = p.store_id WHERE {PUBLIC_PRODUCT}",
        stripped_description_expr("p.description")
    ));
    // Take the builder by value through apply_non_q_filters and
    // put it back: QueryBuilder is not Clone, so swap via a
    // placeholder.
    let taken = std::mem::replace(qb, QueryBuilder::new(""));
    *qb = apply_non_q_filters(taken, f);
    qb.push(") ");
}

/// One page row plus the window-count total (Loop 46).
#[derive(Debug, sqlx::FromRow)]
struct ListRow {
    #[sqlx(flatten)]
    product: ProductRow,
    _total: i64,
}

async fn list_products_page(
    pool: &sqlx::SqlitePool,
    filters: &ListFilters,
    pagination: &Pagination,
) -> Result<Paginated<ProductSummary>> {
    let (page, per_page) = pagination.normalized();
    let offset = ((page - 1) * per_page) as i64;
    // Loop 46 (E7 P3): ONE predicate run. The total rides the
    // page query as `COUNT(*) OVER()` instead of a separate
    // COUNT query re-running the whole search predicate, and
    // a usable `q` reads the materialized `_desc` column (see
    // [`push_filtered_base_cte`]) instead of re-stripping the
    // description in every token/ranking arm. Total and order
    // are byte-for-byte the old semantics (parity-probed).
    let materialize = has_usable_q(filters);
    let desc_field = if materialize {
        "p._desc"
    } else {
        "p.description"
    };
    let mut qb = QueryBuilder::new("");
    if materialize {
        push_filtered_base_cte(&mut qb, filters);
        // PRODUCT_COLUMNS names the store join `s.name`; the
        // CTE carries it as `p.store_name`.
        let columns = PRODUCT_COLUMNS.replace("s.name AS store_name", "p.store_name");
        debug_assert!(!columns.contains("s.name"));
        qb.push(format!(
            "SELECT {columns}, COUNT(*) OVER() AS _total FROM base p WHERE 1 = 1"
        ));
        apply_q_filter(&mut qb, filters, desc_field);
    } else {
        qb.push(format!(
            "SELECT {PRODUCT_COLUMNS}, COUNT(*) OVER() AS _total \
             FROM products p JOIN stores s ON s.id = p.store_id WHERE {PUBLIC_PRODUCT}"
        ));
        // No usable q: the q predicate is absent or `1 = 0`
        // (stopword/single-char-only), both cheap inline.
        qb = apply_filters_desc(qb, filters, desc_field);
    }
    // Council Loop 1, F13: with a query, Best Match ranks by
    // relevance tier first (name word-match > name substring > brand >
    // description-only) instead of the bare sold×rating blend, which
    // let a description-only perfume outrank real shoes. Explicit
    // sorts and unfiltered Best Match keep their existing ordering.
    if filters.q.is_some() && matches!(filters.sort.as_str(), "best_match" | "featured") {
        qb.push(" ORDER BY ");
        push_best_match_order(&mut qb, filters.q.as_deref().unwrap(), desc_field);
    } else {
        qb.push(" ORDER BY ");
        qb.push(sort_sql(&filters.sort)?);
    }
    qb.push(" LIMIT ");
    qb.push_bind(per_page as i64);
    qb.push(" OFFSET ");
    qb.push_bind(offset);
    let rows: Vec<ListRow> = qb.build_query_as().fetch_all(pool).await?;
    let total: i64 = match rows.first() {
        Some(row) => row._total,
        // Empty page: total is 0 on the first page; past the
        // end the window count has no row to ride, so count
        // once (the only path that still runs a COUNT, and it
        // uses the same materialized shape when searching).
        None if offset == 0 => 0,
        None => {
            let mut qb = QueryBuilder::new("");
            if materialize {
                push_filtered_base_cte(&mut qb, filters);
                qb.push("SELECT COUNT(*) FROM base p WHERE 1 = 1");
                apply_q_filter(&mut qb, filters, desc_field);
            } else {
                qb.push(format!(
                    "SELECT COUNT(*) FROM products p JOIN stores s \
                     ON s.id = p.store_id WHERE {PUBLIC_PRODUCT}"
                ));
                qb = apply_filters_desc(qb, filters, desc_field);
            }
            qb.build_query_scalar().fetch_one(pool).await?
        }
    };
    let mut items: Vec<ProductSummary> = rows
        .into_iter()
        .map(|row| ProductSummary::from(row.product))
        .collect();
    // 058: dynamic attribute values for the page in one batch query.
    let page_ids: Vec<String> = items.iter().map(|i| i.id.clone()).collect();
    let mut attr_map = crate::product_ext::attribute_values_for_products(pool, &page_ids).await?;
    for item in &mut items {
        item.attribute_values = attr_map.remove(&item.id).unwrap_or_default();
    }
    Ok(Paginated::new(items, total.max(0) as u64, pagination))
}

async fn list_products(
    State(state): State<AppState>,
    Query(query): Query<ProductListQuery>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<Paginated<ProductSummary>>> {
    let filters = resolve_filters(&state.pool, &query, &raw_query).await?;
    Ok(Json(
        list_products_page(&state.pool, &filters, &query.pagination()).await?,
    ))
}

/// One facet value with its product count (Loop 43).
#[derive(Debug, serde::Serialize)]
struct FacetValue {
    value: String,
    count: i64,
}

/// `GET /products/facets` payload (Loop 43, E7 P3): brand and
/// attribute value counts for the SAME scoped set `/products`
/// would list (same `q`/category/sub/store/price/rating/flags/
/// `attr_*` params, same strict-param 400s; `sort` is validated
/// but ordering/pagination params do not affect counts).
#[derive(Debug, serde::Serialize)]
struct ProductFacets {
    /// Products matching every filter (the list `total`).
    total: i64,
    /// Brand counts with the brand filter itself EXCLUDED
    /// (standard faceted-search semantics: selecting a brand
    /// must not collapse the brand facet to that one brand, so
    /// counts answer "how many if I switch/add this brand,
    /// keeping every other filter"). Blank brands are omitted.
    /// Loop 52 (E7 P3-1) reverses the Loop 44 exclusion of
    /// "Nook Choice": it is stored in `brand` for 367/725 rows
    /// and `brand=Nook Choice` filters to exactly 367, so
    /// hiding it left the facet summing 358/725 — half the
    /// catalogue with no brand entry. The facet now covers
    /// every filterable brand with its exact filter count
    /// (case variants merge, matching the case-insensitive
    /// `brand=` filter: `Fila` 4 = Fila 3 + FILA 1, and both
    /// spellings filter to 4). Brand DATA is untouched.
    brands: Vec<FacetValue>,
    /// Attribute value counts per key; each key's counts exclude
    /// that key's own `attr_<key>` filter and keep all others
    /// (same rationale as brands). Keys are the attribute keys
    /// present in the set filtered by everything except attrs.
    attributes: std::collections::BTreeMap<String, Vec<FacetValue>>,
}

/// Caps so a pathological catalogue cannot mint an unbounded
/// facet payload (live: ~146 brands, a handful of attr keys).
const FACET_BRAND_LIMIT: i64 = 500;
const FACET_ATTR_KEY_LIMIT: i64 = 32;
const FACET_ATTR_VALUE_LIMIT: i64 = 100;

/// Loop 45 (E7 P3): materialize each distinct facet filter
/// variant's matching `(id, brand)` rows ONCE and aggregate in
/// Rust, instead of re-running the full search predicate per
/// facet dimension. The old shape ran it 3 + N times (total,
/// brands, attr keys, then once per attr key — 8 runs live);
/// for short/common tokens (`men` ⊂ women/menswear, `wear`,
/// multi-token) the substring prefilter admits huge candidate
/// sets and every run re-evaluates the description-strip arms,
/// so `facets?q=men` cost ~4–10× `facets?q=dress` in the same
/// window even idle-ish. Variants differ only in (brand filter
/// excluded?, which `attr_*` keys are retained), so the common
/// no-brand/no-attr request is ONE predicate run; brand-only
/// is two; each filtered attr key adds at most one. Semantics
/// are the old SQL's, mirrored exactly: brand groups are
/// `GROUP BY brand COLLATE NOCASE` (ASCII-lower key, untrimmed,
/// majority display casing), blank brands are omitted
/// (Loop 52: "Nook Choice" included, see [`ProductFacets`]),
/// attr key/value counts are `COUNT(DISTINCT
/// product)`, ordering is count DESC then value COLLATE
/// NOCASE ASC, and the same caps apply. SQLite `TRIM` strips
/// spaces only, so the blank checks below use
/// `trim_matches(' ')`, not Rust's wider `trim`.
struct FacetSet {
    rows: Vec<(String, Option<String>)>,
    attrs: Option<Vec<(String, String, String)>>,
}

struct FacetSets<'a> {
    pool: &'a sqlx::SqlitePool,
    base: &'a ListFilters,
    cache: Vec<((bool, Vec<String>), FacetSet)>,
}

impl FacetSets<'_> {
    /// Index of the set for one variant, computing it on first
    /// use. `retained` is the ASCII-lowercased attr keys whose
    /// filters stay applied.
    async fn set(&mut self, exclude_brand: bool, retained: &[String]) -> Result<usize> {
        // Excluding an absent brand filter is the same variant.
        let exclude_brand = exclude_brand && self.base.brand.is_some();
        let key = (exclude_brand, retained.to_vec());
        if let Some(idx) = self.cache.iter().position(|(k, _)| *k == key) {
            return Ok(idx);
        }
        let mut filters = self.base.clone();
        if exclude_brand {
            filters.brand = None;
        }
        filters
            .attrs
            .retain(|(k, _)| retained.contains(&k.to_ascii_lowercase()));
        // Loop 46: same materialized `_desc` shape as the list
        // (the facets `or`-token residual rode along with the
        // list tail), so facets/list parity is structural.
        let mut qb = QueryBuilder::new("");
        if has_usable_q(&filters) {
            push_filtered_base_cte(&mut qb, &filters);
            qb.push("SELECT p.id, p.brand FROM base p WHERE 1 = 1");
            apply_q_filter(&mut qb, &filters, "p._desc");
        } else {
            qb.push(format!(
                "SELECT p.id, p.brand FROM products p JOIN stores s \
                 ON s.id = p.store_id WHERE {PUBLIC_PRODUCT}"
            ));
            qb = apply_filters(qb, &filters);
        }
        let rows: Vec<(String, Option<String>)> = qb.build_query_as().fetch_all(self.pool).await?;
        self.cache.push((key, FacetSet { rows, attrs: None }));
        Ok(self.cache.len() - 1)
    }

    /// Attribute rows `(product_id, key, value)` for a set,
    /// fetched once per set (chunked `IN` so a large catalogue
    /// cannot exceed SQLite's bound-parameter limit).
    async fn attrs(&mut self, idx: usize) -> Result<&[(String, String, String)]> {
        if self.cache[idx].1.attrs.is_none() {
            let ids: Vec<String> = self.cache[idx]
                .1
                .rows
                .iter()
                .map(|(id, _)| id.clone())
                .collect();
            let mut attrs = Vec::new();
            for chunk in ids.chunks(400) {
                let mut qb = QueryBuilder::new(
                    "SELECT product_id, key, value FROM product_attributes \
                     WHERE product_id IN (",
                );
                let mut separated = qb.separated(", ");
                for id in chunk {
                    separated.push_bind(id.clone());
                }
                qb.push(")");
                let rows: Vec<(String, String, String)> =
                    qb.build_query_as().fetch_all(self.pool).await?;
                attrs.extend(rows);
            }
            self.cache[idx].1.attrs = Some(attrs);
        }
        Ok(self.cache[idx].1.attrs.as_deref().unwrap_or(&[]))
    }
}

/// Display casing for a case-variant facet group: the most
/// common stored casing (live: `Fila`×3 + `FILA`×1 displays
/// `Fila`, as the old GROUP BY happened to pick), ties broken
/// by byte order. The old pick was scan-order arbitrary; this
/// is deterministic and matches it on live data.
fn majority_casing<'a>(variants: impl Iterator<Item = (&'a str, usize)>) -> String {
    variants
        .max_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.cmp(a.0)))
        .map(|(value, _)| value.to_string())
        .unwrap_or_default()
}

/// Brand facet from a materialized set — see [`FacetSets`].
fn facet_brands(rows: &[(String, Option<String>)]) -> Vec<FacetValue> {
    // lowercased brand -> (total, casing variant -> rows)
    let mut groups: std::collections::BTreeMap<
        String,
        (i64, std::collections::BTreeMap<&str, usize>),
    > = std::collections::BTreeMap::new();
    for (_, brand) in rows {
        let Some(brand) = brand else { continue };
        let trimmed = brand.trim_matches(' ');
        if trimmed.is_empty() {
            continue;
        }
        let entry = groups
            .entry(brand.to_ascii_lowercase())
            .or_insert_with(|| (0, std::collections::BTreeMap::new()));
        entry.0 += 1;
        *entry.1.entry(brand.as_str()).or_insert(0) += 1;
    }
    let mut brands: Vec<FacetValue> = groups
        .into_values()
        .map(|(count, variants)| FacetValue {
            value: majority_casing(variants.into_iter()),
            count,
        })
        .collect();
    brands.sort_by(|a, b| {
        b.count.cmp(&a.count).then_with(|| {
            a.value
                .to_ascii_lowercase()
                .cmp(&b.value.to_ascii_lowercase())
        })
    });
    brands.truncate(FACET_BRAND_LIMIT as usize);
    brands
}

/// Attr keys present in a set, most-products first — the old
/// `GROUP BY pa.key COLLATE NOCASE ORDER BY COUNT(DISTINCT
/// p.id) DESC, pa.key COLLATE NOCASE ASC LIMIT 32`, with blank
/// keys/values excluded.
fn facet_keys(attrs: &[(String, String, String)]) -> Vec<String> {
    // lowercased key -> (distinct products, casing variant -> products)
    type FacetGroups<'a> = std::collections::BTreeMap<
        String,
        (
            std::collections::HashSet<&'a str>,
            std::collections::BTreeMap<&'a str, std::collections::HashSet<&'a str>>,
        ),
    >;
    let mut groups: FacetGroups = std::collections::BTreeMap::new();
    for (product_id, key, value) in attrs {
        if key.trim_matches(' ').is_empty() || value.trim_matches(' ').is_empty() {
            continue;
        }
        let entry = groups.entry(key.to_ascii_lowercase()).or_insert_with(|| {
            (
                std::collections::HashSet::new(),
                std::collections::BTreeMap::new(),
            )
        });
        entry.0.insert(product_id.as_str());
        entry
            .1
            .entry(key.as_str())
            .or_default()
            .insert(product_id.as_str());
    }
    let mut keys: Vec<(String, usize)> = groups
        .into_values()
        .map(|(products, variants)| {
            (
                majority_casing(variants.iter().map(|(k, v)| (*k, v.len()))),
                products.len(),
            )
        })
        .collect();
    keys.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| a.0.to_ascii_lowercase().cmp(&b.0.to_ascii_lowercase()))
    });
    keys.truncate(FACET_ATTR_KEY_LIMIT as usize);
    keys.into_iter().map(|(key, _)| key).collect()
}

/// Value counts for attr keys within a set — the old
/// `GROUP BY pa.value COLLATE NOCASE ORDER BY COUNT(DISTINCT
/// p.id) DESC, pa.value COLLATE NOCASE ASC LIMIT 100` with
/// `LOWER(pa.key) = LOWER(?)` and blank values excluded.
fn facet_values_all(
    attrs: &[(String, String, String)],
    keys: &[String],
) -> std::collections::BTreeMap<String, Vec<FacetValue>> {
    // Loop 49 (E7 P3 latency): ONE pass over the attr rows for
    // every key sharing a filter variant (the common no-attr-
    // filter facets request shares one set across all keys),
    // instead of rescanning the whole attr list per key.
    // Per-key grouping/counting/ordering is byte-identical to
    // the old per-key scan.
    type Groups<'a> = std::collections::BTreeMap<
        String,
        (
            std::collections::HashSet<&'a str>,
            std::collections::BTreeMap<&'a str, std::collections::HashSet<&'a str>>,
        ),
    >;
    let mut by_key: std::collections::BTreeMap<String, Groups> = keys
        .iter()
        .map(|k| (k.to_ascii_lowercase(), Groups::new()))
        .collect();
    for (product_id, attr_key, value) in attrs {
        if value.trim_matches(' ').is_empty() {
            continue;
        }
        let Some(groups) = by_key.get_mut(&attr_key.to_ascii_lowercase()) else {
            continue;
        };
        let entry = groups.entry(value.to_ascii_lowercase()).or_insert_with(|| {
            (
                std::collections::HashSet::new(),
                std::collections::BTreeMap::new(),
            )
        });
        entry.0.insert(product_id.as_str());
        entry
            .1
            .entry(value.as_str())
            .or_default()
            .insert(product_id.as_str());
    }
    let mut out = std::collections::BTreeMap::new();
    for key in keys {
        let Some(groups) = by_key.remove(&key.to_ascii_lowercase()) else {
            continue;
        };
        let mut values: Vec<FacetValue> = groups
            .into_values()
            .map(|(products, variants)| FacetValue {
                value: majority_casing(variants.iter().map(|(k, v)| (*k, v.len()))),
                count: products.len() as i64,
            })
            .collect();
        values.sort_by(|a, b| {
            b.count.cmp(&a.count).then_with(|| {
                a.value
                    .to_ascii_lowercase()
                    .cmp(&b.value.to_ascii_lowercase())
            })
        });
        values.truncate(FACET_ATTR_VALUE_LIMIT as usize);
        out.insert(key.clone(), values);
    }
    out
}

async fn product_facets(
    State(state): State<AppState>,
    Query(query): Query<ProductListQuery>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<ApiResponse<ProductFacets>>> {
    let filters = resolve_filters(&state.pool, &query, &raw_query).await?;
    // Strict like the list: an unknown sort is a 400 even though
    // counts are unordered.
    sort_sql(&filters.sort)?;
    let all_attr_keys: Vec<String> = filters
        .attrs
        .iter()
        .map(|(k, _)| k.to_ascii_lowercase())
        .collect();
    let mut sets = FacetSets {
        pool: &state.pool,
        base: &filters,
        cache: Vec::new(),
    };

    let total_idx = sets.set(false, &all_attr_keys).await?;
    let total = sets.cache[total_idx].1.rows.len() as i64;

    // Brands, excluding the brand dimension itself.
    let brand_idx = sets.set(true, &all_attr_keys).await?;
    let mut brands = facet_brands(&sets.cache[brand_idx].1.rows);
    // Loop 44 (E7 P3): a brand filter naming a brand with no
    // products in the otherwise-scoped set returned total 0
    // alongside the full brand facet — a payload that reads
    // as "these brands are available" for an empty result. The
    // brand-excluded semantics stay for a real brand (switching
    // brands must remain possible), but a nonexistent brand
    // scopes the facet to empty. Loop 52: "Nook Choice" needs
    // no exemption any more — it is in the facet like every
    // other filterable brand. The limit guard keeps a
    // >500-brand catalogue from clearing a real brand that
    // merely fell off the facet page.
    if let Some(want) = &filters.brand {
        let want = want.trim();
        if brands.len() < FACET_BRAND_LIMIT as usize
            && !brands.iter().any(|b| b.value.eq_ignore_ascii_case(want))
        {
            brands.clear();
        }
    }

    // Attribute keys present when every non-attr filter applies.
    let key_idx = sets.set(false, &[]).await?;
    let keys = facet_keys(sets.attrs(key_idx).await?);

    // Loop 49: group keys by their filter variant so each
    // variant's attr rows are aggregated in one pass
    // ([`facet_values_all`]); with no attr filters every key
    // shares the one set.
    let mut keys_by_set: Vec<(usize, Vec<String>)> = Vec::new();
    for key in keys {
        // This key's counts exclude its own filter, keep others.
        let retained: Vec<String> = all_attr_keys
            .iter()
            .filter(|k| !k.eq_ignore_ascii_case(&key))
            .cloned()
            .collect();
        let value_idx = sets.set(false, &retained).await?;
        match keys_by_set.iter_mut().find(|(idx, _)| *idx == value_idx) {
            Some((_, ks)) => ks.push(key),
            None => keys_by_set.push((value_idx, vec![key])),
        }
    }
    let mut attributes = std::collections::BTreeMap::new();
    for (value_idx, ks) in keys_by_set {
        let rows_by_key = facet_values_all(sets.attrs(value_idx).await?, &ks);
        for (key, rows) in rows_by_key {
            // Loop 44 (E7 P3): drop empty attribute groups — keys
            // are scoped by non-attr filters while values keep the
            // other attr filters, so a key could list with zero
            // values (`Fragrance: []`), a dead facet section.
            if !rows.is_empty() {
                attributes.insert(key, rows);
            }
        }
    }

    Ok(Json(ApiResponse::new(ProductFacets {
        total,
        brands,
        attributes,
    })))
}

// ---------------------------------------------------------------------------
// Product detail / related
// ---------------------------------------------------------------------------

async fn product_row_or_404(pool: &sqlx::SqlitePool, id: &str) -> Result<ProductRow> {
    // Loop 39 (B3): product ids (UUIDs) are canonically
    // case-insensitive — an uppercased/copied link resolves instead
    // of 404ing. Exact-case match wins if rows ever differ only by
    // case. Callers must use the returned row's canonical `id` for
    // every follow-up query (variants/reviews/qa/...), never the
    // raw path value.
    sqlx::query_as::<_, ProductRow>(&format!(
        "SELECT {PRODUCT_COLUMNS} FROM products p JOIN stores s ON s.id = p.store_id \
         WHERE {PUBLIC_PRODUCT} AND (p.id = ? COLLATE NOCASE OR p.slug = ?) \
         ORDER BY (p.id = ?) DESC LIMIT 1"
    ))
    .bind(id)
    .bind(id)
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound(format!("product {id} not found")))
}

/// Loop 12 P2: keep the denormalized catalogue `products.rating` /
/// `reviews_count` in step with the `reviews` table, so tiles and the
/// PDP agree. The PDP already serves the live mean/count from
/// `reviews` (`review_summary`); the catalogue columns were stuck at
/// 0 for all 728 products because create/edit never wrote them.
/// Replaces the round-2 B2-02 rule (never recompute): that rule
/// protected seeded catalogue figures (e.g. 5.0 / 237) from being
/// collapsed by 1–3 sample reviews — but the catalogue seed never
/// writes `rating`/`reviews_count` (verified 2026-11-30: live DB has
/// rating 0 on every product, `src/bin/seed.rs` binds no rating), so
/// there is nothing left to protect and the columns are purely
/// derived now. If catalogue ratings are ever imported from an
/// external source again, this helper must be revisited first.
/// `pub(crate)` so `delete_account` can recompute the products whose
/// reviews it deletes (backend phase, audit P1-1).
pub(crate) async fn recompute_product_rating(
    executor: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    product_id: &str,
) -> Result<()> {
    sqlx::query(
        "UPDATE products SET rating = COALESCE((SELECT AVG(rating) FROM reviews WHERE product_id = ? AND hidden = 0), 0), \
         reviews_count = (SELECT COUNT(*) FROM reviews WHERE product_id = ? AND hidden = 0) \
         WHERE id = ?",
    )
    .bind(product_id)
    .bind(product_id)
    .bind(product_id)
    .execute(&mut **executor)
    .await?;
    Ok(())
}

/// Recompute `rating`/`reviews_count` for every drifted product from
/// the live `reviews` rows, in one statement. Self-heal for drift that
/// no write path can see: review create/edit and account-delete already
/// recompute per product, but a review row removed outside the API
/// (direct cleanup) leaves the stored count stale — full-scan 2026-12-06
/// (W05-H1) found Spykar + Black Bow stuck at 2 with 1 live review
/// each. There is no review-delete endpoint, so the only in-API removal
/// is account deletion, which recomputes. Run this after any direct-DB
/// review cleanup, or from a future maintenance sweep. Live rows are
/// truth here — same caveat as [`recompute_product_rating`]: do not run
/// it on a catalogue whose ratings/counts are deliberately imported.
/// Returns the number of products whose stored values changed.
pub(crate) async fn recompute_all_product_ratings(pool: &sqlx::SqlitePool) -> Result<u64> {
    let res = sqlx::query(
        "UPDATE products SET rating = COALESCE((SELECT AVG(rating) FROM reviews WHERE product_id = products.id AND hidden = 0), 0), \
         reviews_count = (SELECT COUNT(*) FROM reviews WHERE product_id = products.id AND hidden = 0) \
         WHERE reviews_count <> (SELECT COUNT(*) FROM reviews WHERE product_id = products.id AND hidden = 0) \
         OR rating <> COALESCE((SELECT AVG(rating) FROM reviews WHERE product_id = products.id AND hidden = 0), 0)",
    )
    .execute(pool)
    .await?;
    Ok(res.rows_affected())
}

async fn review_summary(pool: &sqlx::SqlitePool, product_id: &str) -> Result<ReviewSummary> {
    let rows = sqlx::query(
        "SELECT rating, COUNT(*) AS n FROM reviews WHERE product_id = ? AND hidden = 0 GROUP BY rating",
    )
    .bind(product_id)
    .fetch_all(pool)
    .await?;
    let mut total = 0i64;
    let mut weighted = 0i64;
    let mut hist = ReviewHistogram::default();
    for row in rows {
        let rating: i64 = row.try_get("rating")?;
        let n: i64 = row.try_get("n")?;
        total += n;
        weighted += rating * n;
        match rating {
            1 => hist.one = n,
            2 => hist.two = n,
            3 => hist.three = n,
            4 => hist.four = n,
            5 => hist.five = n,
            _ => {}
        }
    }
    Ok(ReviewSummary {
        avg_rating: if total > 0 {
            weighted as f64 / total as f64
        } else {
            0.0
        },
        total,
        histogram: hist,
    })
}

async fn get_product(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<ApiResponse<ProductDetail>>> {
    // Loop 53 (E7 P3-3): strict like related/reviews — a
    // bogus param is a 400, tracking params still ignored
    // (shared contract). FE sends no params here (verified).
    crate::models::validate_query_params(&raw_query, &[])?;
    let row = product_row_or_404(&state.pool, &id).await?;
    let id = row.id.clone(); // canonical case (Loop 39 B3)
    let mut summary = ProductSummary::from(row);
    summary.attribute_values =
        crate::product_ext::attribute_values_for_product(&state.pool, &id).await?;
    let mut variants: Vec<ProductVariant> = sqlx::query_as(
        "SELECT id, name, price_delta, stock, sku, image_path, \
                options_json AS options_json_raw, weight_g \
         FROM product_variants WHERE product_id = ? ORDER BY name",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    // Council Loop 7, E2-P3-1: a served variant's stock is capped at
    // the product stock — the purchasable quantity is
    // `min(variant, product)` everywhere else (cart
    // `available_stock()`, checkout decrement guards on BOTH rows in
    // orders.rs), so a raw variant stock above the product stock is a
    // number checkout will refuse to honour. Live data has 78 such
    // variant rows on 48 products (e.g. washing machine: product 5,
    // variant "Standard" 37 — the PDP showed "In stock (37 units)"
    // while only 5 could ever be bought). Clamping here makes the
    // served number the purchasable number with no frontend change
    // (the PDP reads `chosenVariant.stock`); correctly-seeded rows
    // (variant stocks summing to the product stock) are untouched.
    // The seller's own inventory view (seller.rs) still serves raw
    // rows, so a seller can see — and fix — the underlying mismatch.
    // This does NOT rewrite the stored rows: which row is "true"
    // inventory is a data decision, not one the read path can make.
    let product_stock = summary.stock;
    for v in &mut variants {
        v.stock = v.stock.min(product_stock);
        // A negative delta larger than the price must not serve a
        // negative variant price (checkout floors unit price at 0).
        v.price_delta = v.price_delta.max(-summary.price.max(0));
        v.options = v
            .options_json_raw
            .as_deref()
            .and_then(|t| serde_json::from_str(t).ok());
        v.price = Some(summary.price + v.price_delta);
    }
    let attributes = sqlx::query_as::<_, crate::models::product::ProductAttribute>(
        "SELECT key, value FROM product_attributes WHERE product_id = ? ORDER BY key",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let images: Vec<ProductImage> = sqlx::query_as(
        "SELECT id, url, position FROM product_images WHERE product_id = ? ORDER BY position, id",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let store_row =
        // Loop 52 (E7 P3-4): live follow count, not the legacy
        // `followers` column that contradicted `follow_count`.
        sqlx::query(
            "SELECT id, name, slug, rating, \
             (SELECT COUNT(*) FROM store_follows WHERE store_id = stores.id) AS followers \
             FROM stores WHERE id = ?",
        )
            .bind(&summary.store_id)
            .fetch_one(&state.pool)
            .await?;
    let store = StoreRef {
        id: store_row.try_get("id")?,
        name: store_row.try_get("name")?,
        slug: store_row.try_get("slug")?,
        rating: store_row.try_get("rating")?,
        followers: store_row.try_get("followers")?,
    };
    // Coupons applicable to this product: its own product-scope and
    // its store's store-scope coupons (active, unexpired). AFF
    // affiliate codes and user-bound coin coupons are never public
    // PDP coupons. While coupons are OFF (owner decision,
    // migration 055; batch C kill switch) NO coupon lists here.
    let platform_coupons_on = super::orders::coupons_enabled(&state.pool).await;
    let coupons: Vec<ProductCoupon> = if !platform_coupons_on {
        Vec::new()
    } else {
        sqlx::query_as(
            "SELECT id, code, kind, percent, off, min_spend, scope, max_discount, expires_at \
         FROM product_coupons WHERE active = 1 \
         AND (expires_at IS NULL OR expires_at > datetime('now')) \
         AND UPPER(code) NOT LIKE 'AFF-%' \
         AND NOT EXISTS (SELECT 1 FROM user_coupons uc \
                         WHERE uc.coupon_id = product_coupons.id) \
         AND ((scope = 'product' AND product_id = ?) \
           OR (scope = 'store' AND store_id = ?) \
           OR (scope = 'sitewide' AND ? = 1)) ORDER BY code",
        )
        .bind(&id)
        .bind(&summary.store_id)
        .bind(1i64)
        .fetch_all(&state.pool)
        .await?
    };
    let summary_review = review_summary(&state.pool, &id).await?;
    Ok(Json(ApiResponse::new(ProductDetail {
        product: summary,
        variants,
        attributes,
        images,
        coupons,
        store,
        sample_review_summary: summary_review,
    })))
}

/// One answered product question (migration 014, FIX-B1).
/// `answer` is NULL until the seller answers; the list shows answered
/// rows only in practice, but the column stays nullable so an
/// unanswered question is representable without inventing an answer.
#[derive(Debug, serde::Serialize, sqlx::FromRow)]
pub struct ProductQa {
    pub id: String,
    pub product_id: String,
    pub question: String,
    pub answer: Option<String>,
    pub created_at: String,
}

/// GET /api/v1/products/:id/qa — the product's questions, answered
/// and unanswered (FIX-B1: Q&A was removed entirely; this restores
/// the read side). No fake questions are ever seeded. An
/// unanswered row has `answer: null`; the frontend renders it as
/// "Awaiting an answer" — there is still NO seller-answer endpoint
/// (no seller reply flow exists to wire), so no answer is ever
/// invented.
/// Loop 53 (E7 P3-3): paginated like reviews (`page`/`per_page`,
/// `Paginated` payload) instead of rejecting pagination and
/// returning an unbounded list. Default `per_page` is 100 (the
/// shared max), not 20, so the current frontend — which sends
/// no params, unwraps `data`, and reads `.items` with its own
/// show-more — keeps seeing the same questions as before.
async fn list_product_qa(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(mut pagination): Query<Pagination>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<ApiResponse<Paginated<ProductQa>>>> {
    crate::models::validate_query_params(&raw_query, &["page", "per_page"])?;
    if !raw_query
        .iter()
        .any(|(k, v)| k == "per_page" && !v.trim().is_empty())
    {
        pagination.per_page = 100;
    }
    let id = product_row_or_404(&state.pool, &id).await?.id;
    let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM product_qa WHERE product_id = ?")
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    let (page, per_page) = pagination.normalized();
    let items: Vec<ProductQa> = sqlx::query_as(
        "SELECT id, product_id, question, answer, created_at FROM product_qa \
         WHERE product_id = ? ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?",
    )
    .bind(&id)
    .bind(per_page as i64)
    .bind(((page - 1) * per_page) as i64)
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(Paginated::new(
        items,
        total.max(0) as u64,
        &pagination,
    ))))
}

/// Max question text size (Loop 8, J3): questions are short by
/// nature; 1000 characters is generous and keeps a multi-MB body
/// from being stored and re-served on every product page. Counts are
/// in characters, matching the review caps above.
pub const MAX_QA_QUESTION_CHARS: usize = 1000;

#[derive(Debug, Deserialize)]
pub struct CreateProductQa {
    pub question: String,
}

/// POST /api/v1/products/:id/qa — ask a question about a product
/// (Loop 8, J3). Signed-in buyers only: the [`AuthUser`] extractor
/// rejects a logged-out caller with 401 before this runs. Any
/// authenticated role may ask (a seller asking about another store's
/// product is a real buyer question); the asker is stored in
/// `product_qa.user_id` (migration 020). The question is stored
/// unanswered (`answer` NULL) — there is no seller-answer endpoint,
/// so the list shows it as awaiting an answer until a seller can
/// reply through a future flow. Unlike reviews, asking needs no
/// delivered order: a buyer asks BEFORE buying.
async fn create_product_qa(
    State(state): State<AppState>,
    Path(product_id): Path<String>,
    auth: AuthUser,
    Json(body): Json<CreateProductQa>,
) -> Result<(StatusCode, Json<ApiResponse<ProductQa>>)> {
    // Abuse cap, same pattern as reviews (2026-11-29 audit).
    check_rate("qa", &auth.user_id, QA_PER_MIN)?;
    let question = body.question.trim().to_string();
    if question.is_empty() {
        return Err(ApiError::BadRequest("question must not be empty".into()));
    }
    if question.chars().count() > MAX_QA_QUESTION_CHARS {
        return Err(ApiError::BadRequest(
            "question must be at most 1000 characters".into(),
        ));
    }
    let product = product_row_or_404(&state.pool, &product_id).await?;
    let product_id = product.id.clone(); // canonical case (Loop 39 B3)
                                         // Seller attack-test 2026-12-29: Q&A had no own-product check
                                         // and no contact-leakage detection (chat blocks phone/WhatsApp,
                                         // Q&A was a public billboard for it).
    if let Ok(Some(owner)) = store_owner_id(&state.pool, &product.store_id).await {
        if owner == auth.user_id {
            return Err(ApiError::Forbidden(
                "you cannot ask a question on your own product".into(),
            ));
        }
    }
    if crate::chat_detect::analyze(&question, &[]).score >= 60 {
        return Err(ApiError::BadRequest(
            "questions cannot contain phone numbers or contact links".into(),
        ));
    }
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO product_qa (id, product_id, user_id, question, answer) \
         VALUES (?, ?, ?, ?, NULL)",
    )
    .bind(&id)
    .bind(&product_id)
    .bind(&auth.user_id)
    .bind(&question)
    .execute(&state.pool)
    .await?;
    let asked: ProductQa = sqlx::query_as(
        "SELECT id, product_id, question, answer, created_at FROM product_qa WHERE id = ?",
    )
    .bind(&id)
    .fetch_one(&state.pool)
    .await?;
    // Loop 9 K1 (stretch): notify the store owner that a buyer asked
    // a question — same best-effort pattern as the Loop 3 order-placed
    // seller notification (orders.rs). The question is already stored,
    // so a notification failure must never fail the ask.
    if let Ok(Some(owner)) = store_owner_id(&state.pool, &product.store_id).await {
        let _ = notify(
            &state.pool,
            &owner,
            "question",
            &format!("New question on {}", product.name),
            &question,
            None,
            Some("/commerce.html?view=seller&tab=qa"),
            Some("question_new"),
            &serde_json::json!({"product": product.name}),
        )
        .await;
    }
    Ok((StatusCode::CREATED, Json(ApiResponse::new(asked))))
}

async fn related_products(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<ApiResponse<Vec<ProductSummary>>>> {
    crate::models::validate_query_params(&raw_query, &[])?;
    let row = product_row_or_404(&state.pool, &id).await?;
    // Same category, and same sub when the product has one; a NULL sub
    // used to match every sub in the category (`? IS NULL OR p.sub = ?`)
    // — now it falls back to plain same-category ordering (B2-13).
    // Only public products, same as the list (B2-01).
    let mut qb = QueryBuilder::new(format!(
        "SELECT {PRODUCT_COLUMNS} FROM products p JOIN stores s ON s.id = p.store_id \
         WHERE {PUBLIC_PRODUCT} AND p.category = "
    ));
    qb.push_bind(&row.category);
    if let Some(sub) = &row.sub {
        qb.push(" AND p.sub = ");
        qb.push_bind(sub);
    }
    qb.push(" AND p.id != ");
    qb.push_bind(&row.id); // canonical case (Loop 39 B3)
    qb.push(" ORDER BY p.sold DESC, p.id ASC LIMIT 12");
    let rows: Vec<ProductRow> = qb.build_query_as().fetch_all(&state.pool).await?;
    let mut items: Vec<ProductSummary> = rows.into_iter().map(ProductSummary::from).collect();
    let page_ids: Vec<String> = items.iter().map(|i| i.id.clone()).collect();
    let mut attr_map =
        crate::product_ext::attribute_values_for_products(&state.pool, &page_ids).await?;
    for item in &mut items {
        item.attribute_values = attr_map.remove(&item.id).unwrap_or_default();
    }
    Ok(Json(ApiResponse::new(items)))
}

// ---------------------------------------------------------------------------
// Departments
// ---------------------------------------------------------------------------

async fn department_with_subs(pool: &sqlx::SqlitePool, dept_id: &str) -> Result<Department> {
    // Loop 40 (E7 P3, L39 residual): department ids resolve
    // case-insensitively like product UUIDs / store slugs /
    // category filters already do — `/departments/MEN` used to 404
    // while `/departments/men` returned 200. Exact-case match wins
    // if rows ever differ only by case, and every follow-up query
    // (and the returned `id`) uses the canonical stored id.
    let dept = sqlx::query(
        "SELECT id, name FROM categories WHERE id = ? COLLATE NOCASE \
         AND parent_id IS NULL ORDER BY (id = ?) DESC LIMIT 1",
    )
    .bind(dept_id)
    .bind(dept_id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound(format!("department {dept_id} not found")))?;
    let canonical_id: String = dept.try_get("id")?;
    let dept_id = canonical_id.as_str();
    let subs: Vec<Subcategory> = sqlx::query_as(
        "SELECT c.id, c.name, COALESCE(SUM(pc.n), 0) AS product_count FROM categories c \
         LEFT JOIN (SELECT category, sub, COUNT(*) AS n FROM products \
         WHERE deleted = 0 AND status = 'active' GROUP BY category, sub) pc \
         ON pc.category = c.parent_id AND (pc.sub = c.id OR pc.sub = c.name) \
         WHERE c.parent_id = ? GROUP BY c.id, c.name ORDER BY c.name",
    )
    .bind(dept_id)
    .fetch_all(pool)
    .await?;
    Ok(Department {
        id: dept.try_get("id")?,
        name: dept.try_get("name")?,
        subcategories: subs,
    })
}

/// One row of the all-subcategories query used by `list_departments`.
#[derive(Debug, sqlx::FromRow)]
struct SubcategoryRow {
    dept_id: String,
    id: String,
    name: String,
    product_count: i64,
}

async fn list_departments(
    State(state): State<AppState>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<ApiResponse<Vec<Department>>>> {
    crate::models::validate_query_params(&raw_query, &[])?;
    // Two queries total, assembled in memory (round-2 fix B2-05): the
    // old loop ran `department_with_subs` per department (~93 sequential
    // queries for 46 departments). Counts exclude soft-deleted / draft
    // products, same as the single-department path (B2-01).
    // Full-scan 2026-12-06 (FX3): the sub-count is pre-aggregated once
    // per (category, sub) pair instead of joining every product row and
    // COUNT(DISTINCT)-ing it — identical counts on the live catalogue
    // (verified row-for-row), one fewer temp b-tree. The `pc.sub = c.id
    // OR pc.sub = c.name` match stays: live data stores the subcategory
    // id in `products.sub`, older/test rows store the name.
    let depts: Vec<(String, String)> =
        sqlx::query_as("SELECT id, name FROM categories WHERE parent_id IS NULL ORDER BY name")
            .fetch_all(&state.pool)
            .await?;
    let subs: Vec<SubcategoryRow> = sqlx::query_as(
        "SELECT c.parent_id AS dept_id, c.id, c.name, COALESCE(SUM(pc.n), 0) AS product_count \
         FROM categories c LEFT JOIN (SELECT category, sub, COUNT(*) AS n FROM products \
         WHERE deleted = 0 AND status = 'active' GROUP BY category, sub) pc \
         ON pc.category = c.parent_id AND (pc.sub = c.id OR pc.sub = c.name) \
         WHERE c.parent_id IS NOT NULL GROUP BY c.parent_id, c.id, c.name \
         ORDER BY c.parent_id, c.name",
    )
    .fetch_all(&state.pool)
    .await?;
    let mut out: Vec<Department> = depts
        .into_iter()
        .map(|(id, name)| Department {
            id,
            name,
            subcategories: Vec::new(),
        })
        .collect();
    for sub in subs {
        if let Some(dept) = out.iter_mut().find(|d| d.id == sub.dept_id) {
            dept.subcategories.push(Subcategory {
                id: sub.id,
                name: sub.name,
                product_count: sub.product_count,
            });
        }
    }
    Ok(Json(ApiResponse::new(out)))
}

async fn get_department(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<ApiResponse<Department>>> {
    crate::models::validate_query_params(&raw_query, &[])?;
    Ok(Json(ApiResponse::new(
        department_with_subs(&state.pool, &id).await?,
    )))
}

// ---------------------------------------------------------------------------
// Search suggestions
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct SuggestionsQuery {
    /// Optional so `q=` / a missing `q` is ABSENT (Loop 42:
    /// uniform empty-value behaviour) — no suggestions, not a
    /// 400 "missing required field".
    #[serde(default)]
    pub q: Option<String>,
}

/// Singularise a vocabulary word the way the frontend
/// did-you-mean does (`discovery.js`): "shoes" → "shoe", the
/// form product titles carry.
fn singular_word(word: &str) -> String {
    if word.len() > 4 && word.ends_with("ies") {
        format!("{}y", &word[..word.len() - 3])
    } else if word.len() > 3 && word.ends_with("sses") {
        word[..word.len() - 2].to_string()
    } else if word.len() > 3 && word.ends_with('s') && !word.ends_with("ss") {
        word[..word.len() - 1].to_string()
    } else {
        word.to_string()
    }
}

/// Damerau (optimal string alignment) edit distance, mirroring
/// the frontend correction (`phnoe` → phone is one transposition).
fn edit_distance(a: &str, b: &str) -> usize {
    // Loop 49: three rotating rows instead of a Vec<Vec<_>> —
    // the typo path runs this over the whole vocabulary, and
    // the per-candidate matrix allocation was pure overhead.
    // Same Damerau (optimal string alignment) recurrence.
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut prev2: Vec<usize> = vec![0; b.len() + 1];
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut cur: Vec<usize> = vec![0; b.len() + 1];
    for i in 1..=a.len() {
        cur[0] = i;
        for j in 1..=b.len() {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            let mut v = (prev[j] + 1).min(cur[j - 1] + 1).min(prev[j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                v = v.min(prev2[j - 2] + 1);
            }
            cur[j] = v;
        }
        std::mem::swap(&mut prev2, &mut prev);
        std::mem::swap(&mut prev, &mut cur);
    }
    prev[b.len()]
}

/// Correct typo'd tokens against real catalogue vocabulary
/// (product-name + brand + subcategory words, singularised,
/// frequency-ranked) — the backend twin of the frontend
/// did-you-mean, so `suggestions?q=shooe|shose` surfaces shoes
/// instead of `[]` (Loop 41). A token already in the vocabulary
/// is never "corrected"; returns `None` when nothing changed.
/// Loop 47 (E7 carried): a ≥4-char strict prefix of a synonym
/// key (`earb` mid-typing `earbuds`) corrects to that synonym's
/// target (`earphone`) — prefix typing against a catalogue word
/// already works by substring (`earp`), only synonym-mediated
/// words broke, and edit distance cannot reach them (`earb`→
/// `earbud` is 2, over the ≤5-char cap of 1). Suggestions-only:
/// the product list for `earb` stays an honest 0. Ambiguous
/// prefixes (keys mapping to different targets) never correct.
/// Catalogue vocabulary for typo correction, cached (Loop 49,
/// E7 P3 latency): rebuilding it fetched every product
/// name/brand + subcategory and re-tokenized the lot on EVERY
/// zero-result suggestion (`bagss`/`bluetooth` paid it per
/// keystroke). One process-wide entry, keyed by a cheap
/// catalogue fingerprint (row counts + name/brand/sub length
/// and edge-char sums + newest created_at, one aggregate query)
/// and a 60 s TTL: a seller edit that slips past the
/// fingerprint is at most a minute stale in TYPO CORRECTION
/// only — the suggestion pass itself always queries live rows.
/// A different database (tests) has a different fingerprint and
/// simply misses.
type Vocab = std::collections::HashMap<String, i64>;

async fn catalogue_vocab(pool: &sqlx::SqlitePool) -> Result<std::sync::Arc<Vocab>> {
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::{Duration, Instant};
    type VocabCache = OnceLock<Mutex<Option<(String, Instant, Arc<Vocab>)>>>;
    static CACHE: VocabCache = OnceLock::new();
    let fingerprint: (i64, i64, i64, i64, i64, String, i64, i64) = sqlx::query_as(
        "SELECT COUNT(*), COALESCE(SUM(LENGTH(name)), 0), \
                COALESCE(SUM(LENGTH(COALESCE(brand, ''))), 0), \
                COALESCE(SUM(LENGTH(COALESCE(sub, ''))), 0), \
                COALESCE(SUM(unicode(substr(name, 1, 1)) + unicode(substr(name, -1, 1))), 0), \
                COALESCE(MAX(created_at), ''), \
                (SELECT COUNT(*) FROM categories WHERE parent_id IS NOT NULL), \
                (SELECT COALESCE(SUM(LENGTH(name)), 0) FROM categories \
                 WHERE parent_id IS NOT NULL) \
         FROM products WHERE deleted = 0 AND status = 'active'",
    )
    .fetch_one(pool)
    .await?;
    let fingerprint = format!("{fingerprint:?}");
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    if let Some((key, at, vocab)) = &*cache.lock().unwrap_or_else(|e| e.into_inner()) {
        if *key == fingerprint && at.elapsed() < Duration::from_secs(60) {
            return Ok(Arc::clone(vocab));
        }
    }
    let mut freq: Vocab = std::collections::HashMap::new();
    let add = |text: &str, weight: i64, freq: &mut Vocab| {
        for raw in text
            .to_ascii_lowercase()
            .split(|c: char| !c.is_ascii_alphanumeric())
        {
            if raw.len() < 3 || raw.chars().all(|c| c.is_ascii_digit()) {
                continue;
            }
            let word = singular_word(raw);
            if word.len() < 3
                || [
                    "and", "the", "for", "with", "from", "your", "our", "per", "all",
                ]
                .contains(&word.as_str())
            {
                continue;
            }
            *freq.entry(word).or_insert(0) += weight;
        }
    };
    let rows: Vec<(String, Option<String>)> =
        sqlx::query_as("SELECT name, brand FROM products WHERE deleted = 0 AND status = 'active'")
            .fetch_all(pool)
            .await?;
    for (name, brand) in &rows {
        add(name, 1, &mut freq);
        if let Some(b) = brand {
            add(b, 3, &mut freq);
        }
    }
    let subs: Vec<String> =
        sqlx::query_scalar("SELECT name FROM categories WHERE parent_id IS NOT NULL")
            .fetch_all(pool)
            .await?;
    for sub in &subs {
        add(sub, 2, &mut freq);
    }
    let vocab = Arc::new(freq);
    *cache.lock().unwrap_or_else(|e| e.into_inner()) =
        Some((fingerprint, Instant::now(), Arc::clone(&vocab)));
    Ok(vocab)
}

async fn correct_tokens(pool: &sqlx::SqlitePool, tokens: &[String]) -> Result<Option<Vec<String>>> {
    // No token can correct (all short / non-ASCII): skip the
    // vocabulary entirely.
    if tokens
        .iter()
        .all(|t| t.len() < 3 || !t.chars().all(|c| c.is_ascii_alphanumeric()))
    {
        return Ok(None);
    }
    let freq = catalogue_vocab(pool).await?;
    let mut changed = false;
    let corrected: Vec<String> = tokens
        .iter()
        .map(|token| {
            if token.len() < 3
                || !token.chars().all(|c| c.is_ascii_alphanumeric())
                || freq.contains_key(token)
                || freq.contains_key(&singular_word(token))
            {
                return token.clone();
            }
            // Loop 48 (E7 P3-10): extra trailing `s` on a stem
            // already ending in `s` (`bagss`). `singular_word`
            // leaves `…ss` alone (so `dress`/`glass` survive),
            // leaving `bagss` at edit distance 2 from vocab
            // `bag` — over the ≤5-char cap of 1, while 6-char
            // `shoess`/`dresss` corrected fine. Dropping one
            // trailing `s` and singularising the result
            // (`bagss`→`bags`→`bag`, `dresss`→`dress`) is the
            // same one-extra-letter typo class; a dropped form
            // that is a synonym key (`earbudss`→`earbuds`)
            // resolves to its target. Suggestions-only: the
            // product list for `bagss` stays an honest 0.
            if token.ends_with("ss") {
                let dropped = &token[..token.len() - 1];
                if let Some((_, target)) = SEARCH_SYNONYMS.iter().find(|(k, _)| *k == dropped) {
                    changed = true;
                    return target.to_string();
                }
                let candidate = singular_word(dropped);
                if freq.contains_key(&candidate) {
                    changed = true;
                    return candidate;
                }
            }
            // Loop 47: synonym-key prefix (see doc comment).
            if token.len() >= 4 {
                let mut targets: Vec<&str> = Vec::new();
                for (key, target) in SEARCH_SYNONYMS {
                    if key.len() > token.len()
                        && key.starts_with(token.as_str())
                        && !targets.contains(target)
                    {
                        targets.push(target);
                    }
                }
                if targets.len() == 1 {
                    changed = true;
                    return targets[0].to_string();
                }
            }
            let max_dist = if token.len() <= 5 { 1 } else { 2 };
            let mut best: Option<(&String, usize, i64)> = None;
            for (word, f) in freq.iter() {
                if word.len().abs_diff(token.len()) > max_dist {
                    continue;
                }
                if word.chars().next() != token.chars().next()
                    && edit_distance(&token[..2.min(token.len())], &word[..2.min(word.len())]) > 1
                {
                    continue;
                }
                let dist = edit_distance(token, word);
                if dist > max_dist || (dist == 2 && word.chars().next() != token.chars().next()) {
                    continue;
                }
                let better = match best {
                    None => true,
                    Some((_, bd, bf)) => dist < bd || (dist == bd && *f > bf),
                };
                if better {
                    best = Some((word, dist, *f));
                }
            }
            match best {
                Some((word, _, _)) => {
                    changed = true;
                    word.clone()
                }
                None => token.clone(),
            }
        })
        .collect();
    Ok(changed.then_some(corrected))
}

/// One suggestions pass for a token set: products token-AND over
/// name/brand/description (Loop 44, E7 P3: name/brand only made
/// `menswear` — 58 search results, gender living in the
/// description's first sentence — and `ethnic` suggest nothing,
/// while search found them; suggestions now match the same
/// fields search does, boilerplate strip included) (Loop 41 — the old whole-phrase LIKE made
/// `women shoes`/`leather bag` return `[]` while product search
/// found 3/39), ranked by the same relevance score as product
/// search; brands/subcategories token-AND within their own name,
/// with the same word-boundary rules, so `q=men` no longer
/// suggests "Women's" brands or "Crystal Statement Ring" and
/// `q=sh` no longer leads with Blush.
async fn suggestion_pass(
    pool: &sqlx::SqlitePool,
    tokens: &[String],
    excluded: &[String],
    out: &mut Vec<Suggestion>,
    seen: &mut Vec<String>,
) -> Result<()> {
    fn push(out: &mut Vec<Suggestion>, seen: &mut Vec<String>, kind: &str, text: String) {
        let key = text.to_ascii_lowercase();
        if !seen.contains(&key) {
            seen.push(key);
            out.push(Suggestion {
                kind: kind.to_string(),
                text,
            });
        }
    }
    if tokens.is_empty() {
        return Ok(());
    }
    // Loop 49 (E7 P3 latency): materialize the boilerplate-
    // stripped description ONCE per row (the Loop 46 list/facets
    // shape), instead of re-running the 28-phrase REPLACE strip
    // in every token/ranking arm over the raw description —
    // the typo path (`bagss` → corrected `bag`, dozens of
    // candidates × ~10 ranking arms) was the suggestions hot
    // spot. `_desc` is the identical expression, so the match
    // set and ranking are unchanged. Loop 49 operators:
    // `-term` exclusions apply here too.
    let mut qb = QueryBuilder::new(format!(
        "WITH base AS MATERIALIZED (SELECT p.*, {} AS _desc FROM products p \
         WHERE p.deleted = 0 AND p.status = 'active') \
         SELECT p.name FROM base p WHERE 1 = 1",
        stripped_description_expr("p.description")
    ));
    for tok in tokens {
        qb.push(" AND ");
        push_token_match_sneaker_sub(
            &mut qb,
            tok,
            &[
                "p.name",
                "p.brand",
                "COALESCE(p.search_keywords, '')",
                "p._desc",
            ],
            tokens.len() > 1,
        );
    }
    for tok in excluded {
        qb.push(" AND NOT ");
        push_token_match(
            &mut qb,
            tok,
            &[
                "p.name",
                "p.brand",
                "COALESCE(p.search_keywords, '')",
                "p._desc",
            ],
        );
    }
    qb.push(" ORDER BY ");
    push_best_match_order(&mut qb, &tokens.join(" "), "p._desc");
    qb.push(" LIMIT 5");
    let products: Vec<String> = qb.build_query_scalar().fetch_all(pool).await?;
    for name in products {
        push(out, seen, "product", name);
    }
    for (kind, sql) in [
        (
            "brand",
            "SELECT DISTINCT p.brand FROM products p WHERE p.deleted = 0              AND p.status = 'active' AND p.brand IS NOT NULL",
        ),
        (
            "subcategory",
            "SELECT c.name FROM categories c WHERE c.parent_id IS NOT NULL",
        ),
    ] {
        let field = if kind == "brand" { "p.brand" } else { "c.name" };
        let mut qb = QueryBuilder::new(sql);
        for tok in tokens {
            qb.push(" AND ");
            push_token_match(&mut qb, tok, &[field]);
        }
        for tok in excluded {
            qb.push(" AND NOT ");
            push_token_match(&mut qb, tok, &[field]);
        }
        qb.push(" ORDER BY ");
        qb.push(field);
        qb.push(" LIMIT 5");
        let rows: Vec<String> = qb.build_query_scalar().fetch_all(pool).await?;
        for row in rows {
            push(out, seen, kind, row);
        }
    }
    Ok(())
}

/// Loop 46 (E1 P3-3): Bangla typo near-misses for the
/// suggestions did-you-mean. EN typos already correct against
/// catalogue vocabulary (`shoez` → shoe products), but
/// `correct_tokens` is ASCII-only, so a BN typo with one extra
/// trailing character (জুতাা, মোবাইলল) suggested `[]` while its
/// EN sibling suggested the product. Dropping the last
/// character of one token at a time and re-translating gives
/// the same correction; the product LIST stays an honest 0
/// for typos in both scripts (no silent fuzzy subset — the
/// correction is offered, not substituted).
fn bangla_typo_translations(q: &str) -> Vec<String> {
    let words: Vec<&str> = q.split_whitespace().collect();
    // Loop 54 (E7 P2-1): each variant rebuilds and
    // re-translates the whole query — quadratic in word
    // count. A typo correction is a short typeahead query;
    // long grouped queries skip it.
    if words.len() > 16 {
        return Vec::new();
    }
    let mut out: Vec<String> = Vec::new();
    for i in 0..words.len() {
        let mut chars = words[i].chars();
        if chars.by_ref().count() < 3 {
            continue;
        }
        let dropped: String = words[i]
            .chars()
            .take(words[i].chars().count() - 1)
            .collect();
        let mut variant: Vec<String> = words.iter().map(|w| w.to_string()).collect();
        variant[i] = dropped;
        if let Some(translated) = translate_bangla_query(&variant.join(" ")) {
            if !out.contains(&translated) {
                out.push(translated);
            }
        }
    }
    out
}

/// Bounded suggestion passes for one pattern (Loop 54,
/// E7 P2-1). Small patterns keep the exact DNF branch
/// passes; a large grouped pattern (the 10–40 unknown-token
/// OR-groups that cost 6–12s) collapses to ONE pass over
/// its first 8 positive / 8 excluded tokens instead of
/// distributing DNF and running dozens of branch queries
/// plus per-branch typo correction. Suggestions are
/// best-effort typeahead capped at 10 rows; product search
/// itself stays exact and factored for the same query.
fn suggestion_groups(pat: &str) -> Vec<SearchGroup> {
    let expr = expr_nnf(parse_search_expr(pat), false);
    if expr_leaf_count(&expr) <= 16 {
        return parse_search(pat).groups;
    }
    let mut positives: Vec<Vec<String>> = Vec::new();
    expr_positive_leaves(&expr, &mut positives);
    let mut negatives: Vec<Vec<String>> = Vec::new();
    expr_negative_leaves(&expr, &mut negatives);
    let take8 = |leaves: Vec<Vec<String>>| -> Vec<String> {
        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
        leaves
            .into_iter()
            .flatten()
            .filter(|t| seen.insert(t.clone()))
            .take(8)
            .collect()
    };
    let tokens = take8(positives);
    if tokens.is_empty() {
        return Vec::new();
    }
    vec![SearchGroup {
        tokens,
        excluded: take8(negatives),
    }]
}

async fn search_suggestions(
    State(state): State<AppState>,
    Query(query): Query<SuggestionsQuery>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<ApiResponse<Vec<Suggestion>>>> {
    // Loop 51 (E7 P3-2): tracking params (`utm_*`, `fbclid`,
    // `gclid`, `msclkid`) are ignored here too, same as
    // products/facets; anything else unknown still 400s.
    let raw_query: Vec<(String, String)> = raw_query
        .into_iter()
        .filter(|(key, _)| !crate::models::is_tracking_query_param(key))
        .collect();
    crate::models::validate_query_params(&raw_query, &["q"])?;
    // Loop 50: strip control chars (`q=%00sh` suggests like
    // `q=sh`); control-only q cleans to the raw value, whose
    // char count / tokens yield no suggestions.
    let q_owned = clean_text_param(&query.q).unwrap_or_default();
    let q = q_owned.as_str();
    // Loop 45 (E7 P3): a 1-char query is the same "not enough
    // typed yet" state as empty — 200 `[]`, not a 400 the
    // frontend pays on the first keystroke. (Search itself
    // drops 1-char tokens, so there is nothing honest to
    // suggest from one character.)
    if q.chars().count() < 2 {
        return Ok(Json(ApiResponse::new(Vec::new())));
    }
    // Loop 53 (E7 P2-1): same complexity bound as products —
    // a grouped suggestions query must not mint hundreds of
    // DNF passes (groups are also capped below).
    validate_search_query(q)?;
    let mut out: Vec<Suggestion> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    // Loop 15 P2: Bangla queries also search their Latin
    // translation (শাড়ি → saree), same as the product list.
    // Loop 41: each pattern is token-AND (multiword works), and
    // a pattern that finds nothing gets one did-you-mean retry
    // (`shooe` → shoe) before honestly returning [].
    for pat in search_patterns(q) {
        // Loop 49: operators — each OR group suggests its own
        // union arm and did-you-mean correction runs on the
        // positive tokens. Loop 51: each branch's exclusions
        // ride only that branch's pass (correction included),
        // never the whole pattern.
        let groups = suggestion_groups(&pat);
        let before = out.len();
        // Loop 53: bounded DNF branch passes; Loop 54 caps
        // them at 8 (was 32 — each pass is 3 queries, and
        // grouped unknown-token queries multiplied that by
        // per-branch typo correction) and stops once the
        // 10-row suggestion cap is already filled.
        for group in groups.iter().take(8) {
            if out.len() >= 10 {
                break;
            }
            suggestion_pass(
                &state.pool,
                &group.tokens,
                &group.excluded,
                &mut out,
                &mut seen,
            )
            .await?;
        }
        if out.len() == before {
            for group in groups.iter().take(8) {
                // Typo correction scans the vocabulary per
                // token; only short groups are realistic
                // typeahead, long ones skip correction.
                if group.tokens.len() > 8 {
                    continue;
                }
                if let Some(corrected) = correct_tokens(&state.pool, &group.tokens).await? {
                    suggestion_pass(
                        &state.pool,
                        &corrected,
                        &group.excluded,
                        &mut out,
                        &mut seen,
                    )
                    .await?;
                }
            }
        }
        // Loop 46: BN typo fallback (জুতাা → shoe), the twin of
        // the EN vocabulary correction above. The translated
        // pattern keeps its operators, so suggest per branch
        // with that branch's exclusions (unioned with the
        // original branch's, by index, like the product list).
        if out.len() == before {
            for translated in bangla_typo_translations(&pat) {
                let typo_groups = suggestion_groups(&translated);
                for (g, group) in typo_groups.iter().take(8).enumerate() {
                    let mut excluded = group.excluded.clone();
                    if let Some(orig) = groups.get(g) {
                        for tok in &orig.excluded {
                            if !excluded.contains(tok) {
                                excluded.push(tok.clone());
                            }
                        }
                    }
                    suggestion_pass(&state.pool, &group.tokens, &excluded, &mut out, &mut seen)
                        .await?;
                }
                if out.len() > before {
                    break;
                }
            }
        }
    }
    out.truncate(10);
    Ok(Json(ApiResponse::new(out)))
}

// ---------------------------------------------------------------------------
// Stores
// ---------------------------------------------------------------------------

async fn store_row_or_404(pool: &sqlx::SqlitePool, id: &str) -> Result<sqlx::sqlite::SqliteRow> {
    // Public store endpoints serve active stores only (round-2 fix
    // B2-11): pending/suspended stores are not listed and their detail
    // / products are not publicly reachable. The pending-store approval
    // decision itself belongs to FX-B4 (seller.rs).
    // Loop 39 (B3): id/slug resolve case-insensitively (uppercased
    // store links resolve; exact-case match wins). Callers already
    // use the returned row's canonical `id` downstream.
    // Council Loop 1 (S-BE-4): public detail also carries city
    // (`stores.address`), enrolled department names (`specialties`),
    // and `since` as the explicit column else the year the store was
    // created on Nook (never invented).
    sqlx::query(
        "SELECT id, name, slug, description, rating, followers, tier, \
         COALESCE(since, CAST(strftime('%Y', created_at) AS INTEGER)) AS since, country, \
         address AS city, \
         (SELECT GROUP_CONCAT(c.name, ', ') FROM json_each(stores.categories) je \
          JOIN categories c ON c.id = je.value) AS specialties, \
         EXISTS(SELECT 1 FROM seller_kyc k WHERE k.store_id = stores.id AND k.status = 'approved') AS verified \
         FROM stores WHERE status = 'active' \
         AND (id = ? COLLATE NOCASE OR slug = ? COLLATE NOCASE) \
         ORDER BY (id = ? OR slug = ?) DESC LIMIT 1",
    )
    .bind(id)
    .bind(id)
    .bind(id)
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound(format!("store {id} not found")))
}

/// Query params for the store list beyond pagination (Loop 40,
/// E7 P3): `q` filters by name/slug/description and `sort` orders
/// the list. Before this both — and ANY unknown param — were
/// silently ignored (`/stores?q=zzzz`, `?sort=banana`,
/// `?unknown=1` all returned the full default list), the same
/// silent-no-op shape the products list 400s on. Now: `q`/`sort`
/// are honoured, an unknown sort value is a 400 naming the
/// accepted values, and an unknown param is a 400 naming it —
/// the products-list contract. The frontend only ever sends
/// `per_page=100` here (storefront.js, verified), so nothing it
/// sends is rejected.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct StoreListQuery {
    pub q: Option<String>,
    /// name (default) | rating | followers | products.
    pub sort: Option<String>,
}

/// Push the store-list `q` filter: token-AND over name/slug
/// ONLY — the fields the list payload actually shows (Loop 41:
/// matching the hidden description made `stores?q=demo` return
/// "Test Mart BD", whose summary contains no "demo" anywhere).
/// Same token rules as product search
/// ([`search_tokens`] / [`push_token_match`]). A `q` with no
/// usable tokens matches nothing, never the whole list. `alias`
/// is the stores-table alias in the query being built.
fn push_store_q_filter<'a>(qb: &mut QueryBuilder<'a, Sqlite>, q: &str, alias: &str) {
    // Loop 49: same operators as product search (`OR` union,
    // `-term`/`NOT term` exclusion, branch-scoped since
    // Loop 51); no positive token matches nothing. Loop 53
    // (E7 P2-1): factored tree like the product list, so a
    // grouped store query cannot mint the DNF branch
    // explosion here either.
    let expr = expr_nnf(parse_search_expr(q), false);
    let fields = [format!("{alias}.name"), format!("{alias}.slug")];
    let field_refs: Vec<&str> = fields.iter().map(String::as_str).collect();
    push_search_tree_filter(qb, &expr, &field_refs);
}

async fn list_stores(
    State(state): State<AppState>,
    Query(pagination): Query<Pagination>,
    Query(query): Query<StoreListQuery>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<Paginated<StoreSummary>>> {
    const KNOWN: &[&str] = &["q", "sort", "page", "per_page"];
    for (key, _) in &raw_query {
        // Loop 52 (E7 P3-2): tracking params ignored uniformly.
        if crate::models::is_tracking_query_param(key) {
            continue;
        }
        if !KNOWN.contains(&key.as_str()) {
            return Err(ApiError::BadRequest(format!(
                "unknown query parameter '{key}': expected one of {}",
                KNOWN.join(", ")
            )));
        }
    }
    // Every arm ends with a deterministic tiebreaker (`s.name`,
    // then `s.id`) so LIMIT/OFFSET paging cannot dup/skip rows.
    // `rating` puts unrated (NULL) stores last; `followers` sorts
    // by the live follow count the payload serves as
    // `follow_count`, not the legacy `followers` column.
    let sort_cleaned = clean_text_param(&query.sort);
    let order_by = match sort_cleaned.as_deref() {
        // Loop 41: name order is case-insensitive ("sumu pro"
        // sorted last, after "Test Store Two", in byte order).
        None | Some("") | Some("name") => "s.name COLLATE NOCASE ASC, s.name ASC, s.id ASC",
        Some("rating") => {
            "s.rating IS NULL ASC, s.rating DESC, s.name COLLATE NOCASE ASC, s.id ASC"
        }
        Some("followers") => "follow_count DESC, s.name COLLATE NOCASE ASC, s.id ASC",
        Some("products") => "product_count DESC, s.name COLLATE NOCASE ASC, s.id ASC",
        Some(other) => {
            return Err(ApiError::BadRequest(format!(
                "unknown sort '{other}': expected one of name, rating, followers, products"
            )))
        }
    };
    let q_owned = clean_text_param(&query.q);
    let q = q_owned.as_deref();
    // Loop 53 (E7 P2-1): same complexity bound as products.
    if let Some(q) = q {
        validate_search_query(q)?;
    }
    let mut count_qb = QueryBuilder::new("SELECT COUNT(*) FROM stores s WHERE s.status = 'active'");
    if let Some(q) = q {
        push_store_q_filter(&mut count_qb, q, "s");
    }
    let total: i64 = count_qb.build_query_scalar().fetch_one(&state.pool).await?;
    let (page, per_page) = pagination.normalized();
    let mut qb = QueryBuilder::new(
        "SELECT s.id, s.name, s.slug, s.rating, s.followers, \
         (SELECT COUNT(*) FROM store_follows f2 WHERE f2.store_id = s.id) AS follow_count, \
         COUNT(p.id) AS product_count, \
         s.tier, COALESCE(s.since, CAST(strftime('%Y', s.created_at) AS INTEGER)) AS since, \
         s.country, s.address AS city, \
         (SELECT GROUP_CONCAT(c.name, ', ') FROM json_each(s.categories) je \
          JOIN categories c ON c.id = je.value) AS specialties, \
         EXISTS(SELECT 1 FROM seller_kyc k WHERE k.store_id = s.id AND k.status = 'approved') AS verified \
         FROM stores s LEFT JOIN products p ON p.store_id = s.id \
         AND p.deleted = 0 AND p.status = 'active' \
         WHERE s.status = 'active'",
    );
    if let Some(q) = q {
        push_store_q_filter(&mut qb, q, "s");
    }
    qb.push(" GROUP BY s.id ORDER BY ");
    qb.push(order_by);
    qb.push(" LIMIT ");
    qb.push_bind(per_page as i64);
    qb.push(" OFFSET ");
    qb.push_bind(((page - 1) * per_page) as i64);
    let mut items: Vec<StoreSummary> = qb.build_query_as().fetch_all(&state.pool).await?;
    // Loop 52 (E7 P3-4): city-only + followers == follow_count.
    for item in &mut items {
        item.sanitize_public();
    }
    Ok(Json(Paginated::new(
        items,
        total.max(0) as u64,
        &pagination,
    )))
}

/// Query params for the store detail page beyond pagination: `sort`
/// (same values as the products list — best_match, price_asc,
/// price_desc, rating, newest, orders — plus the frontend aliases;
/// an unknown value is a 400, same as the products list).
#[derive(Debug, Deserialize, Default)]
struct StoreDetailQuery {
    pub sort: Option<String>,
}

async fn get_store(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(pagination): Query<Pagination>,
    Query(sort_q): Query<StoreDetailQuery>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<ApiResponse<StoreDetail>>> {
    // Loop 53 (E7 P3-3): strict like the store list — bogus
    // params 400 instead of silently ignored; tracking
    // params ignored (shared contract). FE sends only
    // page/per_page here (storefront.js, verified).
    crate::models::validate_query_params(&raw_query, &["page", "per_page", "sort"])?;
    let row = store_row_or_404(&state.pool, &id).await?;
    let store_id: String = row.try_get("id")?;
    let mut filters = ListFilters {
        store_id: Some(store_id.clone()),
        ..ListFilters::default()
    };
    // Empty `sort=` means absent here too (Loop 41).
    filters.sort = clean_text_param(&sort_q.sort).unwrap_or_else(|| "best_match".to_string());
    let products = list_products_page(&state.pool, &filters, &pagination).await?;
    let feedback = store_feedback_summary(&state.pool, &store_id).await?;
    let follow_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM store_follows WHERE store_id = ?")
            .bind(&store_id)
            .fetch_one(&state.pool)
            .await?;
    let mut detail = StoreDetail {
        id: store_id,
        name: row.try_get("name")?,
        slug: row.try_get("slug")?,
        description: row.try_get("description")?,
        rating: row.try_get("rating")?,
        followers: row.try_get("followers")?,
        follow_count,
        tier: row.try_get("tier")?,
        since: row.try_get("since")?,
        country: row.try_get("country")?,
        city: row.try_get("city")?,
        specialties: row.try_get("specialties")?,
        verified: row.try_get("verified")?,
        feedback,
        products,
    };
    // Loop 52 (E7 P3-4): city-only + followers == follow_count.
    detail.sanitize_public();
    Ok(Json(ApiResponse::new(detail)))
}

/// Store-level feedback aggregation (slice B4, PK-G2): computed live
/// from the real `reviews` rows of the store's public products
/// (active, non-deleted). Positive = 4–5★, neutral = 3★, negative =
/// 1–2★. DSR dimensions are all "not rated": the `reviews` table has
/// no per-dimension scores, and no number is invented for them.
async fn store_feedback_summary(
    pool: &sqlx::SqlitePool,
    store_id: &str,
) -> Result<StoreFeedbackSummary> {
    let rows = sqlx::query(
        "SELECT r.rating, COUNT(*) AS n FROM reviews r \
         JOIN products p ON p.id = r.product_id \
         WHERE p.store_id = ? AND p.deleted = 0 AND p.status = 'active' AND r.hidden = 0 \
         GROUP BY r.rating",
    )
    .bind(store_id)
    .fetch_all(pool)
    .await?;
    let mut total = 0i64;
    let mut weighted = 0i64;
    let mut positive = 0i64;
    let mut neutral = 0i64;
    let mut negative = 0i64;
    for row in rows {
        let rating: i64 = row.try_get("rating")?;
        let n: i64 = row.try_get("n")?;
        total += n;
        weighted += rating * n;
        match rating {
            4 | 5 => positive += n,
            3 => neutral += n,
            _ => negative += n,
        }
    }
    Ok(StoreFeedbackSummary {
        avg_rating: if total > 0 {
            Some((weighted as f64 / total as f64 * 100.0).round() / 100.0)
        } else {
            None
        },
        total_feedback: total,
        positive,
        neutral,
        negative,
        positive_pct: if total > 0 {
            Some((positive as f64 * 1000.0 / total as f64).round() / 10.0)
        } else {
            None
        },
        dsr: StoreDsr {
            items_as_described: DsrDimension::not_rated(),
            communication: DsrDimension::not_rated(),
            shipping_speed: DsrDimension::not_rated(),
        },
    })
}

async fn get_store_feedback_summary(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<ApiResponse<StoreFeedbackSummary>>> {
    // Loop 53 (E7 P3-3): strict, tracking ignored.
    crate::models::validate_query_params(&raw_query, &[])?;
    let row = store_row_or_404(&state.pool, &id).await?;
    let store_id: String = row.try_get("id")?;
    Ok(Json(ApiResponse::new(
        store_feedback_summary(&state.pool, &store_id).await?,
    )))
}

async fn list_store_feedback(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(pagination): Query<Pagination>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<Paginated<StoreFeedbackItem>>> {
    // Loop 53 (E7 P3-3): strict, tracking ignored.
    crate::models::validate_query_params(&raw_query, &["page", "per_page"])?;
    let row = store_row_or_404(&state.pool, &id).await?;
    let store_id: String = row.try_get("id")?;
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM reviews r JOIN products p ON p.id = r.product_id \
         WHERE p.store_id = ? AND p.deleted = 0 AND p.status = 'active' AND r.hidden = 0",
    )
    .bind(&store_id)
    .fetch_one(&state.pool)
    .await?;
    let (page, per_page) = pagination.normalized();
    let items: Vec<StoreFeedbackItem> = sqlx::query_as(
        "SELECT r.id, r.product_id, p.name AS product_name, \
         COALESCE(r.reviewer_name, u.name, 'Anonymous') AS reviewer_name, \
         r.rating, r.title, r.body, r.helpful, r.created_at \
         FROM reviews r JOIN products p ON p.id = r.product_id \
         LEFT JOIN users u ON u.id = r.user_id \
         WHERE p.store_id = ? AND p.deleted = 0 AND p.status = 'active' AND r.hidden = 0 \
         ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?",
    )
    .bind(&store_id)
    .bind(per_page as i64)
    .bind(((page - 1) * per_page) as i64)
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(Paginated::new(
        items,
        total.max(0) as u64,
        &pagination,
    )))
}

async fn list_store_products(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<ProductListQuery>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<Paginated<ProductSummary>>> {
    let row = store_row_or_404(&state.pool, &id).await?;
    let store_id: String = row.try_get("id")?;
    let mut filters = resolve_filters(&state.pool, &query, &raw_query).await?;
    filters.store_id = Some(store_id);
    Ok(Json(
        list_products_page(&state.pool, &filters, &query.pagination()).await?,
    ))
}

// ---------------------------------------------------------------------------
// Reviews
// ---------------------------------------------------------------------------

async fn review_row_or_404(pool: &sqlx::SqlitePool, id: &str) -> Result<Review> {
    sqlx::query_as::<_, Review>(
        "SELECT r.id, r.product_id, r.user_id, \
         COALESCE(r.reviewer_name, u.name, 'Anonymous') AS reviewer_name, \
         r.rating, r.title, r.body, r.helpful, r.created_at, \
         EXISTS (SELECT 1 FROM orders o JOIN order_items oi ON oi.order_id = o.id \
          JOIN stores st ON st.id = o.store_id \
          WHERE o.user_id = r.user_id AND oi.product_id = r.product_id \
          AND o.user_id IS NOT st.owner_user_id \
          AND o.status IN ('delivered', 'completed')) AS verified_purchase \
         FROM reviews r LEFT JOIN users u ON u.id = r.user_id WHERE r.id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound(format!("review {id} not found")))
}

// NOTE (Loop 12 P2, reverses round-2 B2-02): the catalogue
// `products.rating` / `reviews_count` ARE recomputed from the
// `reviews` table on create/edit now (`recompute_product_rating`).
// B2-02's no-recompute rule protected seeded catalogue figures from
// collapsing to the 1–3 sample reviews — but the catalogue seed never
// writes those columns (live DB: rating 0 on every product), so the
// columns are purely derived and tiles must match the PDP's live
// mean/count. `ProductDetail::sample_review_summary` still serves the
// same live figures separately.
async fn list_reviews(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(pagination): Query<Pagination>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<Paginated<Review>>> {
    // Loop 41: `limit`/`offset` were silently ignored; FE pages
    // with page/per_page only (catalog.js, suite.js).
    crate::models::validate_query_params(&raw_query, &["page", "per_page"])?;
    let id = product_row_or_404(&state.pool, &id).await?.id;
    let total: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM reviews WHERE product_id = ? AND hidden = 0")
            .bind(&id)
            .fetch_one(&state.pool)
            .await?;
    let (page, per_page) = pagination.normalized();
    let items: Vec<Review> = sqlx::query_as(
        "SELECT r.id, r.product_id, r.user_id, \
         COALESCE(r.reviewer_name, u.name, 'Anonymous') AS reviewer_name, \
         r.rating, r.title, r.body, r.helpful, r.created_at, \
         EXISTS (SELECT 1 FROM orders o JOIN order_items oi ON oi.order_id = o.id \
          JOIN stores st ON st.id = o.store_id \
          WHERE o.user_id = r.user_id AND oi.product_id = r.product_id \
          AND o.user_id IS NOT st.owner_user_id \
          AND o.status IN ('delivered', 'completed')) AS verified_purchase \
         FROM reviews r LEFT JOIN users u ON u.id = r.user_id \
         WHERE r.product_id = ? AND r.hidden = 0 \
         ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?",
    )
    .bind(&id)
    .bind(per_page as i64)
    .bind(((page - 1) * per_page) as i64)
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(Paginated::new(
        items,
        total.max(0) as u64,
        &pagination,
    )))
}

#[derive(Debug, Deserialize)]
pub struct CreateReview {
    pub rating: i64,
    pub title: Option<String>,
    pub body: String,
}

/// Max review text sizes (2026-11-29 audit — previously unbounded,
/// so a multi-MB body could be stored and re-served on every product
/// page). Counts are in characters.
pub const MAX_REVIEW_TITLE_CHARS: usize = 200;
pub const MAX_REVIEW_BODY_CHARS: usize = 5000;

fn validate_review_text(title: Option<&str>, body: Option<&str>) -> Result<()> {
    if let Some(t) = title {
        if t.chars().count() > MAX_REVIEW_TITLE_CHARS {
            return Err(ApiError::BadRequest(
                "review title must be at most 200 characters".into(),
            ));
        }
    }
    if let Some(b) = body {
        if b.chars().count() > MAX_REVIEW_BODY_CHARS {
            return Err(ApiError::BadRequest(
                "review body must be at most 5000 characters".into(),
            ));
        }
    }
    Ok(())
}

/// Best-effort stored store-rating recompute after a review
/// create/edit commits (slice_b4 owns the rating rule; the product
/// rating is already recomputed in-transaction).
async fn recompute_store_rating_for_product(pool: &sqlx::SqlitePool, product_id: &str) {
    if let Ok(Some(store_id)) =
        sqlx::query_scalar::<_, String>("SELECT store_id FROM products WHERE id = ?")
            .bind(product_id)
            .fetch_optional(pool)
            .await
    {
        let _ = super::slice_b4::recompute_store_rating(pool, &store_id).await;
    }
}

async fn create_review(
    State(state): State<AppState>,
    Path(product_id): Path<String>,
    auth: AuthUser,
    Json(body): Json<CreateReview>,
) -> Result<(StatusCode, Json<ApiResponse<Review>>)> {
    // Abuse cap (2026-11-29 audit): review posts had no rate limit.
    check_rate("review", &auth.user_id, REVIEW_PER_MIN)?;
    if !(1..=5).contains(&body.rating) {
        return Err(ApiError::BadRequest(
            "rating must be between 1 and 5".into(),
        ));
    }
    if body.body.trim().is_empty() {
        return Err(ApiError::BadRequest("body must not be empty".into()));
    }
    validate_review_text(body.title.as_deref(), Some(&body.body))?;
    let product_id = product_row_or_404(&state.pool, &product_id).await?.id;
    // Verified-purchase gate: only a buyer with a delivered or
    // completed order containing this product may review it, so store
    // feedback cannot come from someone who never bought it. A merely
    // placed/shipped order does not qualify.
    let purchased: i64 = sqlx::query_scalar(
        // Wash guard: own-store orders never qualify a review
        // (seller + alt/self purchase minting verified reviews).
        "SELECT COUNT(*) FROM orders o JOIN order_items oi ON oi.order_id = o.id \
         JOIN stores st ON st.id = o.store_id \
         WHERE o.user_id = ? AND oi.product_id = ? \
           AND o.user_id IS NOT st.owner_user_id \
           AND o.status IN ('delivered', 'completed')",
    )
    .bind(&auth.user_id)
    .bind(&product_id)
    .fetch_one(&state.pool)
    .await?;
    if purchased == 0 {
        return Err(ApiError::Forbidden(
            "you can only review products from a delivered or completed order".into(),
        ));
    }
    let existing: Option<String> =
        sqlx::query_scalar("SELECT id FROM reviews WHERE product_id = ? AND user_id = ?")
            .bind(&product_id)
            .bind(&auth.user_id)
            .fetch_optional(&state.pool)
            .await?;
    if let Some(existing_id) = existing {
        return Err(ApiError::Conflict(format!(
            "you already reviewed this product (review {existing_id}); \
             PATCH /api/v1/reviews/{existing_id} to update it instead"
        )));
    }
    let id = Uuid::new_v4().to_string();
    // Loop 14 P2 (BE-2): the checks above are only a fast path. Under a
    // parallel double-submit every racer passed them, and the losers
    // were stopped solely by the table's UNIQUE(product_id, user_id)
    // (migration 003) — so they got a generic unique-violation 409
    // instead of the duplicate-review 409 with the PATCH hint (and a
    // deferred read-then-write tx can BUSY_SNAPSHOT-500 under load).
    // BEGIN IMMEDIATE takes the write lock up front (cart.rs Loop 11 /
    // disputes.rs Loop 13 pattern): contenders queue on busy_timeout,
    // then the in-tx re-checks below see the winner's committed review
    // and 409 properly, before any insert or coin grant. The UNIQUE
    // constraint stays as the backstop. Early returns drop `tx`,
    // rolling back.
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let purchased_now: i64 = sqlx::query_scalar(
        // Wash guard: own-store orders never qualify a review
        // (seller + alt/self purchase minting verified reviews).
        "SELECT COUNT(*) FROM orders o JOIN order_items oi ON oi.order_id = o.id \
         JOIN stores st ON st.id = o.store_id \
         WHERE o.user_id = ? AND oi.product_id = ? \
           AND o.user_id IS NOT st.owner_user_id \
           AND o.status IN ('delivered', 'completed')",
    )
    .bind(&auth.user_id)
    .bind(&product_id)
    .fetch_one(&mut *tx)
    .await?;
    if purchased_now == 0 {
        return Err(ApiError::Forbidden(
            "you can only review products from a delivered or completed order".into(),
        ));
    }
    let existing_now: Option<String> =
        sqlx::query_scalar("SELECT id FROM reviews WHERE product_id = ? AND user_id = ?")
            .bind(&product_id)
            .bind(&auth.user_id)
            .fetch_optional(&mut *tx)
            .await?;
    if let Some(existing_id) = existing_now {
        return Err(ApiError::Conflict(format!(
            "you already reviewed this product (review {existing_id}); \
             PATCH /api/v1/reviews/{existing_id} to update it instead"
        )));
    }
    // The review insert and its +5 coin grant commit together (Loop 4,
    // F4): a review that fails to save never pays, and the grant is
    // once-per-review (keyed to the review id — see grant_review_coins),
    // so editing the same review later never pays again.
    sqlx::query(
        "INSERT INTO reviews (id, product_id, user_id, reviewer_name, rating, title, body) \
         VALUES (?, ?, ?, NULL, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&product_id)
    .bind(&auth.user_id)
    .bind(body.rating)
    .bind(body.title.as_deref())
    .bind(body.body.trim())
    .execute(&mut *tx)
    .await?;
    grant_review_coins(&mut tx, &auth.user_id, &id).await?;
    // Loop 12 P2: the review and the catalogue rating/count commit
    // together — a posted review is visible on tiles immediately.
    recompute_product_rating(&mut tx, &product_id).await?;
    tx.commit().await?;
    recompute_store_rating_for_product(&state.pool, &product_id).await;
    let review = review_row_or_404(&state.pool, &id).await?;
    Ok((StatusCode::CREATED, Json(ApiResponse::new(review))))
}

#[derive(Debug, Deserialize)]
pub struct UpdateReview {
    pub rating: Option<i64>,
    pub title: Option<String>,
    pub body: Option<String>,
}

async fn update_review(
    State(state): State<AppState>,
    Path(id): Path<String>,
    auth: AuthUser,
    Json(body): Json<UpdateReview>,
) -> Result<Json<ApiResponse<Review>>> {
    if let Some(r) = body.rating {
        if !(1..=5).contains(&r) {
            return Err(ApiError::BadRequest(
                "rating must be between 1 and 5".into(),
            ));
        }
    }
    if let Some(b) = &body.body {
        if b.trim().is_empty() {
            return Err(ApiError::BadRequest("body must not be empty".into()));
        }
    }
    validate_review_text(body.title.as_deref(), body.body.as_deref())?;
    if body.rating.is_none() && body.title.is_none() && body.body.is_none() {
        return Err(ApiError::BadRequest(
            "nothing to update: provide rating, title or body".into(),
        ));
    }
    let review = review_row_or_404(&state.pool, &id).await?;
    // Seeded reviews have NULL user_id and belong to nobody.
    match &review.user_id {
        Some(owner) if owner == &auth.user_id => {}
        _ => {
            return Err(ApiError::Forbidden(
                "you can only edit your own review".into(),
            ))
        }
    }
    // Loop 19 (E8 §15): own-row PATCH churn cap, after ownership
    // (the recompute below makes each repeat a multi-row write).
    check_write_churn(&auth.user_id)?;
    // The review update and the catalogue recompute commit together
    // (Loop 12 P2), so an edited star rating shows on tiles at once.
    let mut tx = state.pool.begin().await?;
    sqlx::query(
        "UPDATE reviews SET rating = COALESCE(?, rating), title = COALESCE(?, title), \
         body = COALESCE(?, body) WHERE id = ?",
    )
    .bind(body.rating)
    .bind(body.title.as_deref())
    .bind(body.body.as_deref().map(str::trim))
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    recompute_product_rating(&mut tx, &review.product_id).await?;
    tx.commit().await?;
    recompute_store_rating_for_product(&state.pool, &review.product_id).await;
    Ok(Json(ApiResponse::new(
        review_row_or_404(&state.pool, &id).await?,
    )))
}

#[derive(Debug, serde::Serialize)]
pub struct HelpfulResponse {
    pub id: String,
    pub helpful: i64,
}

async fn mark_helpful(
    State(state): State<AppState>,
    Path(id): Path<String>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<HelpfulResponse>>> {
    // One vote per user per review (round-2 fix B2-14): the vote is
    // recorded in `review_helpful` (migration 005, PK (user_id,
    // review_id)); `INSERT OR IGNORE` turns a repeat vote into a 409
    // instead of another increment, even under a race.
    let exists: Option<i64> = sqlx::query_scalar("SELECT 1 FROM reviews WHERE id = ?")
        .bind(&id)
        .fetch_optional(&state.pool)
        .await?;
    if exists.is_none() {
        return Err(ApiError::NotFound(format!("review {id} not found")));
    }
    let voted: SqliteQueryResult =
        sqlx::query("INSERT OR IGNORE INTO review_helpful (user_id, review_id) VALUES (?, ?)")
            .bind(&auth.user_id)
            .bind(&id)
            .execute(&state.pool)
            .await?;
    if voted.rows_affected() == 0 {
        return Err(ApiError::Conflict(
            "you already marked this review helpful".into(),
        ));
    }
    sqlx::query("UPDATE reviews SET helpful = helpful + 1 WHERE id = ?")
        .bind(&id)
        .execute(&state.pool)
        .await?;
    let helpful: i64 = sqlx::query_scalar("SELECT helpful FROM reviews WHERE id = ?")
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(HelpfulResponse { id, helpful })))
}

// ---------------------------------------------------------------------------
// Tests — temp SQLite file + migrations, never the real nook.db.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connect_and_migrate;

    async fn test_pool() -> (sqlx::SqlitePool, std::path::PathBuf) {
        // NOTE: temp DBs live under target/, NOT /tmp — /tmp is a 512M
        // tmpfs on this VM and another worker's scratch fills it.
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("w3-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url).await.expect("migrations");
        (pool, dir)
    }

    async fn fixture(pool: &sqlx::SqlitePool) {
        sqlx::query("INSERT INTO users (id, email, password_hash, name, role) VALUES ('u-buyer', 'b@t.test', 'x', 'Buyer One', 'buyer')")
            .execute(pool).await.unwrap();
        // Review-coin grants require a proven inbox for
        // post-cutoff accounts (P1-15); the fixture buyer is verified.
        sqlx::query("INSERT INTO user_email_verification (user_id, email, verified_at, method) VALUES ('u-buyer', 'b@t.test', datetime('now'), 'email_token')")
            .execute(pool).await.unwrap();
        sqlx::query("INSERT INTO users (id, email, password_hash, name, role) VALUES ('u-other', 'o@t.test', 'x', 'Other One', 'buyer')")
            .execute(pool).await.unwrap();
        sqlx::query("INSERT INTO stores (id, name, slug, status, rating, followers) VALUES ('urban', 'Urban Thread Co.', 'urban', 'active', 4.5, 10)")
            .execute(pool).await.unwrap();
        sqlx::query("INSERT OR IGNORE INTO categories (id, name, parent_id) VALUES ('footwear', 'Shoes & Footwear', NULL), ('men', 'Men Fashion', NULL)")
            .execute(pool).await.unwrap();
        sqlx::query("INSERT OR IGNORE INTO categories (id, name, parent_id) VALUES ('footwear-sneakers', 'Sneakers', 'footwear'), ('footwear-boots', 'Boots', 'footwear'), ('men-tees', 'T-shirts & Polos', 'men'), ('home', 'Home & Kitchen', NULL), ('home-tableware', 'Tableware', 'home')")
            .execute(pool).await.unwrap();
        // 3 products: 2 Puma (one bundled), 1 other brand.
        for (id, name, cat, sub, price, sold, brand, bundle_qty, bundle_unit) in [
            (
                "f9204",
                "Puma Future Cat sneakers",
                "footwear",
                "Sneakers",
                3594i64,
                1240i64,
                "Puma",
                None,
                None,
            ),
            (
                "f53759",
                "Puma grey crew-neck tee",
                "men",
                "T-shirts & Polos",
                1253,
                300,
                "Puma",
                None,
                None,
            ),
            (
                "x1",
                "Tea coaster and pot mat set",
                "home",
                "Tableware",
                999,
                50,
                "PaperLine",
                Some(2i64),
                Some(499i64),
            ),
        ] {
            sqlx::query("INSERT INTO products (id, store_id, category, sub, name, description, price, original, discount, rating, reviews_count, sold, stock, brand, choice, free_shipping, bundle_qty, bundle_unit, image_path, created_at) VALUES (?, 'urban', ?, ?, ?, 'd', ?, ?, 0, 4.0, 0, ?, 10, ?, 0, 0, ?, ?, '/img.webp', '2026-01-01')")
                .bind(id).bind(cat).bind(sub).bind(name).bind(price).bind(price).bind(sold).bind(brand).bind(bundle_qty).bind(bundle_unit)
                .execute(pool).await.unwrap();
        }
        // 'home' department was inserted above, before the products.
        sqlx::query("INSERT INTO reviews (id, product_id, user_id, reviewer_name, rating, title, body, created_at) VALUES ('r-seed', 'f9204', NULL, 'Tanvir Hasan', 5, 'Great', 'Loved it', '2026-09-18')")
            .execute(pool).await.unwrap();
        // f9204 is capped at 1 per shopper (B2-10 fixture value).
        sqlx::query("UPDATE products SET max_per_shopper = 1 WHERE id = 'f9204'")
            .execute(pool)
            .await
            .unwrap();
        // x1055 mirrors the scan's B2-02 live case: catalogue rating 5.0
        // with 237 catalogue reviews, but only 2 seeded sample reviews.
        sqlx::query("INSERT INTO products (id, store_id, category, sub, name, description, price, original, discount, rating, reviews_count, sold, stock, brand, choice, free_shipping, bundle_qty, bundle_unit, image_path, created_at) VALUES ('x1055', 'urban', 'home', 'Tableware', 'Catalogue favourite mug', 'd', 5000, 5000, 0, 5.0, 237, 10, 5, 'TestBrand', 0, 0, NULL, NULL, '/img.webp', '2026-01-01')")
            .execute(pool).await.unwrap();
        sqlx::query("INSERT INTO reviews (id, product_id, user_id, reviewer_name, rating, title, body, created_at) VALUES ('r-x1', 'x1055', NULL, 'Sample One', 5, 'Great', 'Loved it', '2026-09-18'), ('r-x2', 'x1055', NULL, 'Sample Two', 5, 'Great', 'Loved it', '2026-09-18')")
            .execute(pool).await.unwrap();
    }

    fn state(pool: sqlx::SqlitePool) -> AppState {
        AppState {
            pool,
            jwt_secret: "test-secret".into(),
        }
    }

    fn buyer() -> AuthUser {
        AuthUser {
            user_id: "u-buyer".into(),
            email: "b@t.test".into(),
            role: "buyer".into(),
        }
    }

    /// A completed order for `u-buyer` containing `product_id`, so the
    /// buyer passes the verified-purchase review gate.
    async fn seed_completed_order(pool: &sqlx::SqlitePool, product_id: &str) {
        let order_id = format!("o-{product_id}");
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
             VALUES (?, 'u-buyer', 'urban', ?, 'completed', 100, 100)",
        )
        .bind(&order_id)
        .bind(format!("NK-{product_id}"))
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES (?, ?, ?, 'item', 100, 1, 100)",
        )
        .bind(format!("oi-{product_id}"))
        .bind(&order_id)
        .bind(product_id)
        .execute(pool)
        .await
        .unwrap();
    }

    fn list_q() -> ProductListQuery {
        ProductListQuery {
            page: 1,
            per_page: Some(20),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn list_filters_and_pagination_math() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);

        // Brand filter (case-insensitive) + pagination math.
        let mut q = list_q();
        q.brand = Some("puma".into());
        q.page = 1;
        q.per_page = Some(1);
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 2);
        assert_eq!(page.total_pages, 2);
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].brand.as_deref(), Some("Puma"));

        // Price range + sort price_asc.
        let mut q = list_q();
        q.min_price = Some(1000);
        q.max_price = Some(2000);
        q.sort = Some("price_asc".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "f53759");

        // Sub filter by name and by subcategory id both resolve.
        for sub in ["Sneakers", "footwear-sneakers"] {
            let mut q = list_q();
            q.sub = Some(sub.into());
            let page = list_products(State(st.clone()), Query(q), Query(vec![]))
                .await
                .unwrap()
                .0;
            assert_eq!(page.total, 1, "sub={sub}");
            assert_eq!(page.items[0].id, "f9204");
        }

        // Bundle unit price is exposed separately (B2-03): the qty-1
        // retail price stays `price` (999); `bundle_unit_price` is the
        // price that applies only at qty >= bundle qty (2).
        let mut q = list_q();
        q.q = Some("coaster".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].price, 999);
        assert_eq!(page.items[0].bundle_unit_price, Some(499));
        assert_eq!(page.items[0].bundle.as_ref().unwrap().qty, 2);

        // max_per_shopper is exposed (B2-10): f9204 is capped at 1.
        let mut q = list_q();
        q.q = Some("Puma Future".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].max_per_shopper, Some(1));

        // Unknown category yields an empty page, not an error.
        let mut q = list_q();
        q.category = Some("nope".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 0);
        assert_eq!(page.total_pages, 0);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Council Loop 3 (E1 BE note): `?department=` and `?rating=` are
    /// honoured as aliases for `category` / `min_rating` — the API used
    /// to silently ignore both and return the whole catalogue.
    #[tokio::test]
    async fn list_department_and_rating_aliases() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);

        // department= filters by department id (fixture: footwear 1,
        // men 1, home 2 — 4 products total).
        for (dept, want) in [("footwear", 1), ("men", 1), ("home", 2)] {
            let mut q = list_q();
            q.department = Some(dept.into());
            let page = list_products(State(st.clone()), Query(q), Query(vec![]))
                .await
                .unwrap()
                .0;
            assert_eq!(page.total, want, "department={dept}");
        }
        // Unknown department: empty, not the whole catalogue.
        let mut q = list_q();
        q.department = Some("no-such-dept".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 0);

        // rating= is a minimum-rating filter (fixture ratings: 4.0 x3,
        // 5.0 x1 — x1055 is the only 5.0).
        let mut q = list_q();
        q.rating = Some(5.0);
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "x1055");
        let mut q = list_q();
        q.rating = Some(4.0);
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 4);

        // The two aliases compose.
        let mut q = list_q();
        q.department = Some("home".into());
        q.rating = Some(5.0);
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "x1055");

        // Explicit category / min_rating win over the aliases.
        let mut q = list_q();
        q.category = Some("men".into());
        q.department = Some("home".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "f53759");
        let mut q = list_q();
        q.min_rating = Some(5.0);
        q.rating = Some(4.0);
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "x1055");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Wire-level proof that `?department=` / `?rating=` actually parse
    /// out of a real query string (the handler test above builds the
    /// struct directly, so it cannot catch a serde field-name typo).
    #[tokio::test]
    async fn department_and_rating_parse_from_query_string() {
        use axum::extract::{FromRequestParts, Query};
        let req = axum::http::Request::builder()
            .uri("/api/v1/products?department=home&rating=4")
            .body(())
            .unwrap();
        let (mut parts, _) = req.into_parts();
        let Query(q) = Query::<ProductListQuery>::from_request_parts(&mut parts, &())
            .await
            .unwrap();
        assert_eq!(q.department.as_deref(), Some("home"));
        assert_eq!(q.rating, Some(4.0));
        // The old names still parse too.
        let req = axum::http::Request::builder()
            .uri("/api/v1/products?category=men&min_rating=5")
            .body(())
            .unwrap();
        let (mut parts, _) = req.into_parts();
        let Query(q) = Query::<ProductListQuery>::from_request_parts(&mut parts, &())
            .await
            .unwrap();
        assert_eq!(q.category.as_deref(), Some("men"));
        assert_eq!(q.min_rating, Some(5.0));
    }

    #[test]
    fn bangla_alias_translation_l15() {
        // Loop 15 P2: pure translation unit tests — Latin queries
        // translate to nothing, unknown Bangla tokens translate to
        // nothing, known ones map (colours included, so multi-token
        // queries translate as a phrase).
        assert_eq!(translate_bangla_query("শাড়ি").as_deref(), Some("saree"));
        // Precomposed RRA (U+09DC) spells the same word.
        assert_eq!(
            translate_bangla_query("শা\u{9DC}ি").as_deref(),
            Some("saree")
        );
        assert_eq!(
            translate_bangla_query("লাল শাড়ি").as_deref(),
            Some("red saree")
        );
        assert_eq!(
            translate_bangla_query("কানের দুল").as_deref(),
            Some("earring")
        );
        assert_eq!(translate_bangla_query("saree"), None);
        assert_eq!(translate_bangla_query("অজানা"), None);
        assert_eq!(
            search_patterns("saree"),
            vec!["saree".to_string()],
            "Latin search must yield exactly one pattern"
        );
        assert_eq!(
            search_patterns("শাড়ি"),
            vec!["শাড়ি".to_string(), "saree".to_string()]
        );
    }

    #[tokio::test]
    async fn bangla_search_finds_latin_catalogue_l15() {
        // Loop 15 P2, the audit case: q=শাড়ি returned 0 while
        // q=saree returned 1. Both must now find the same product,
        // and Latin search must be unaffected.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        for (id, name) in [
            (
                "saree1",
                "Fabindia Off White Embroidered Traditional Cotton Saree",
            ),
            ("saree2", "Red Cotton Saree"),
            ("shirt1", "Mens Cotton Shirt"),
        ] {
            sqlx::query(
                "INSERT INTO products (id, store_id, category, sub, name, description, price, original, discount, rating, reviews_count, sold, stock, brand, choice, free_shipping, bundle_qty, bundle_unit, image_path, created_at) VALUES (?, 'urban', 'women', 'Sarees', ?, 'd', 2000, 2000, 0, 4.0, 0, 10, 10, 'Fabindia', 0, 0, NULL, NULL, '/img.webp', '2026-01-01')",
            )
            .bind(id)
            .bind(name)
            .execute(&pool)
            .await
            .unwrap();
        }
        let st = state(pool);
        // Audit case: Bangla and Latin find the same products.
        for q in ["শাড়ি", "saree", "SAREE"] {
            let mut query = list_q();
            query.q = Some(q.into());
            let page = list_products(State(st.clone()), Query(query), Query(vec![]))
                .await
                .unwrap()
                .0;
            assert_eq!(page.total, 2, "q={q}");
        }
        // Multi-token Bangla phrase translates as a phrase.
        let mut query = list_q();
        query.q = Some("লাল শাড়ি".into());
        let page = list_products(State(st.clone()), Query(query), Query(vec![]))
            .await
            .unwrap()
            .0;
        // Only the red saree matches token-wise ("red" + "saree"):
        // saree1's "Embroidered" contains "red" mid-word, and since
        // Loop 40 a ≤3-char token must match at a word start, so it
        // no longer counts (q=red does not match "Embroidered").
        assert_eq!(page.total, 1, "লাল শাড়ি must find only the red saree");
        assert!(page.items.iter().any(|p| p.id == "saree2"));
        // Another noun: শার্ট → shirt.
        let mut query = list_q();
        query.q = Some("শার্ট".into());
        let page = list_products(State(st.clone()), Query(query), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 1, "শার্ট must find the shirt");
        assert_eq!(page.items[0].id, "shirt1");
        // Unknown Bangla is an honest empty page, not an error.
        let mut query = list_q();
        query.q = Some("অজানাশব্দ".into());
        let page = list_products(State(st.clone()), Query(query), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 0);
        // Suggestions translate too.
        let sugg = search_suggestions(
            State(st.clone()),
            Query(SuggestionsQuery {
                q: Some("শাড়ি".into()),
            }),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0;
        assert!(
            sugg.data.iter().any(|s| s.text.contains("Saree")),
            "Bangla suggestions must surface the saree: {:?}",
            sugg.data
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn search_token_and_word_boundary_l40() {
        // Loop 40 P2 (E7): search was exact-phrase substring —
        // `women shoes`/`leather shoes`/`red dress`/`phone case`
        // returned 0 while each word alone matched, `q=men` top-50
        // held 13 "Women" products (substring inside the word), and
        // `q=a|e|i` matched all 725. Now: token-AND across
        // name/brand/description, ≤3-char tokens match only at a
        // word start, single-char/stopword-only queries match
        // nothing. Longer tokens keep substring matching (`shoe`
        // still finds "Shoes").
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        for (id, name, desc) in [
            // Loop 48: description says "sneakers", not
            // "trainers" — trainers→sneaker is a synonym
            // rewrite now, so `women trainers` below matches
            // via the rewritten token, still cross-field.
            ("wshoe", "Asics Women Running Shoes", "lightweight sneakers"),
            ("mshirt", "Men Cotton Shirt", "breathable cotton"),
            ("wperf", "Floral Perfume for Women", "rose scent"),
            ("rdress", "Red Rose Nightdress", "soft fabric"),
        ] {
            sqlx::query(
                "INSERT INTO products (id, store_id, category, sub, name, description, price, original, discount, rating, reviews_count, sold, stock, brand, choice, free_shipping, bundle_qty, bundle_unit, image_path, created_at) VALUES (?, 'urban', 'women', 'Sarees', ?, ?, 2000, 2000, 0, 4.0, 0, 10, 10, 'TestBrand', 0, 0, NULL, NULL, '/img.webp', '2026-01-01')",
            )
            .bind(id)
            .bind(name)
            .bind(desc)
            .execute(&pool)
            .await
            .unwrap();
        }
        let st = state(pool);
        let search = |q: &str| {
            let st = st.clone();
            let q = q.to_string();
            async move {
                let mut query = list_q();
                query.q = Some(q);
                list_products(State(st), Query(query), Query(vec![]))
                    .await
                    .unwrap()
                    .0
            }
        };
        // Multi-word token-AND, either order, words need not be
        // contiguous or in the same field.
        for q in ["women shoes", "shoes women", "women trainers"] {
            let page = search(q).await;
            assert_eq!(page.total, 1, "q={q}");
            assert_eq!(page.items[0].id, "wshoe", "q={q}");
        }
        // `red dress`: "dress" (5 chars) still substring-matches
        // "Nightdress"; `red` matches at a word start.
        let page = search("red dress").await;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "rdress");
        // AND is real: no product is both puma and a mug.
        assert_eq!(search("puma mug").await.total, 0);
        assert_eq!(search("puma sneakers").await.total, 1);
        // `men` must not match "Women" (word-start rule), but still
        // matches "Men"; the fixture's men-category tee has no
        // "men" in name/brand/description, so only mshirt hits.
        let page = search("men").await;
        assert_eq!(
            page.total,
            1,
            "q=men: {:?}",
            page.items.iter().map(|p| &p.id).collect::<Vec<_>>()
        );
        assert_eq!(page.items[0].id, "mshirt");
        // Single-char / stopword-only queries match nothing, never
        // the whole catalogue; stopwords beside a real token drop.
        for q in ["a", "e", "the", "an"] {
            assert_eq!(search(q).await.total, 0, "q={q}");
        }
        assert_eq!(search("the puma").await.total, 2);
        assert_eq!(search("a dress").await.total, 1);
        // Normal single-word search unaffected: shoe → Shoes.
        let page = search("shoe").await;
        assert!(page.items.iter().any(|p| p.id == "wshoe"));
        assert_eq!(search("women").await.total, 2);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn stores_q_sort_and_unknown_params_l40() {
        // Loop 40 (E7 P3): /stores silently ignored q/sort/unknown
        // params. Now q filters, sort orders (unknown value 400s),
        // and an unknown param 400s — the products-list contract.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        sqlx::query(
            "INSERT INTO stores (id, name, slug, status, rating, followers, description) \
             VALUES ('alpha-co', 'Alpha Co.', 'alpha-co', 'active', NULL, 0, 'gadgets and gear')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let list = |q: StoreListQuery, raw: Vec<(String, String)>| {
            let st = st.clone();
            async move {
                list_stores(
                    State(st),
                    Query(Pagination::default()),
                    Query(q),
                    Query(raw),
                )
                .await
            }
        };
        // Default: name order, both stores.
        let page = list(StoreListQuery::default(), vec![]).await.unwrap().0;
        assert_eq!(page.total, 2);
        assert_eq!(page.items[0].id, "alpha-co");
        // q filters by name/slug.
        let page = list(
            StoreListQuery {
                q: Some("urban".into()),
                sort: None,
            },
            vec![("q".into(), "urban".into())],
        )
        .await
        .unwrap()
        .0;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "urban");
        let page = list(
            StoreListQuery {
                q: Some("gadgets gear".into()),
                sort: None,
            },
            vec![],
        )
        .await
        .unwrap()
        .0;
        // Loop 41: description is not a list-visible field, so
        // "gadgets gear" (alpha-co's description) matches nothing.
        assert_eq!(page.total, 0);
        let page = list(
            StoreListQuery {
                q: Some("zzzz".into()),
                sort: None,
            },
            vec![],
        )
        .await
        .unwrap()
        .0;
        assert_eq!(page.total, 0);
        // sort=rating: rated urban (4.5) before unrated alpha-co,
        // the reverse of name order.
        let page = list(
            StoreListQuery {
                q: None,
                sort: Some("rating".into()),
            },
            vec![],
        )
        .await
        .unwrap()
        .0;
        assert_eq!(page.items[0].id, "urban");
        // Unknown sort value and unknown param both 400, naming it.
        let err = list(
            StoreListQuery {
                q: None,
                sort: Some("banana".into()),
            },
            vec![],
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err}");
        assert!(err.to_string().contains("banana"), "{err}");
        let err = list(
            StoreListQuery::default(),
            vec![("unknown".into(), "1".into())],
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err}");
        assert!(err.to_string().contains("unknown"), "{err}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn fix_b1_name_resolution_limit_sort_and_qa() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        // Same sub name under a second department, so bare-name
        // resolution is genuinely ambiguous without a department.
        sqlx::query(
            "INSERT INTO categories (id, name, parent_id) VALUES ('men-tableware', 'Tableware', 'men')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO products (id, store_id, category, sub, name, description, price, original, discount, rating, reviews_count, sold, stock, brand, choice, free_shipping, bundle_qty, bundle_unit, image_path, created_at) VALUES ('m1', 'urban', 'men', 'Tableware', 'Men tableware set', 'd', 2000, 2000, 0, 5.0, 0, 1000, 10, 'TestBrand', 0, 0, NULL, NULL, '/img.webp', '2026-01-01')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let st = state(pool);

        // Department display name resolves (was 0 before FIX-B1).
        for cat in ["Men Fashion", "men", "MEN FASHION", "Men", "Men’s Fashion"] {
            let mut q = list_q();
            q.category = Some(cat.into());
            let page = list_products(State(st.clone()), Query(q), Query(vec![]))
                .await
                .unwrap()
                .0;
            assert_eq!(page.total, 2, "category={cat}");
        }
        // Sub typed with its department's word in front resolves too.
        let mut q = list_q();
        q.category = Some("men".into());
        q.sub = Some("Men T-shirts & Polos".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "f53759");
        // Sub display name resolves within the department.
        let mut q = list_q();
        q.category = Some("men".into());
        q.sub = Some("Tableware".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "m1");
        // Same bare sub name WITHOUT a department matches all of them.
        let mut q = list_q();
        q.sub = Some("Tableware".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 3);
        // `?limit=` is an alias for `per_page` when per_page is
        // absent (Loop 50 precedence; explicit per_page wins —
        // pinned in loop50_param_contract).
        let mut q = list_q();
        q.per_page = None;
        q.limit = Some(2);
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 5);
        assert_eq!(page.items.len(), 2);
        assert_eq!(page.per_page, 2);
        // Best Match is NOT the orders ranking: m1 (sold 1000 ×
        // rating 5.0) outranks f9204 (sold 1240 × 4.0) on Best Match,
        // while orders puts f9204 first.
        let mut q = list_q();
        q.sort = Some("best_match".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.items[0].id, "m1");
        let mut q = list_q();
        q.sort = Some("orders".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.items[0].id, "f9204");
        // `discount` sort works.
        sqlx::query("UPDATE products SET discount = 30 WHERE id = 'x1'")
            .execute(&st.pool)
            .await
            .unwrap();
        sqlx::query("UPDATE products SET discount = 10 WHERE id = 'f9204'")
            .execute(&st.pool)
            .await
            .unwrap();
        let mut q = list_q();
        q.sort = Some("discount".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.items[0].id, "x1");
        // Q&A: empty list for a product with no Q&As, no fake rows.
        let qa = list_product_qa(
            State(st.clone()),
            Path("f9204".into()),
            Query(Pagination::default()),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0
        .data;
        assert!(qa.items.is_empty());
        assert_eq!(qa.total, 0);
        sqlx::query(
            "INSERT INTO product_qa (id, product_id, question, answer) VALUES ('qa1', 'f9204', 'Is it waterproof?', 'Yes, the upper is water-resistant.')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let qa = list_product_qa(
            State(st.clone()),
            Path("f9204".into()),
            Query(Pagination::default()),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(qa.total, 1);
        assert_eq!(qa.items.len(), 1);
        assert_eq!(qa.items[0].question, "Is it waterproof?");
        assert_eq!(
            qa.items[0].answer.as_deref(),
            Some("Yes, the upper is water-resistant.")
        );
        // Unknown product → 404.
        let err = list_product_qa(
            State(st.clone()),
            Path("missing".into()),
            Query(Pagination::default()),
            Query(vec![]),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn best_match_ranks_name_word_matches_first_l1() {
        // Council Loop 1, F13: the live catalogue ranked a perfume #1
        // for q=shoe (description "photographed with bridal shoes")
        // and three perfume bottles top for q=dress ("Dressing Table"
        // contains "dress"), because best_match was a bare sold×rating
        // blend over a LIKE match. Name word-matches must outrank name
        // substrings ("Dressing" is not the word "dress"), which
        // outrank brand matches, which outrank description-only
        // matches. The perfumes below are NEWER and better-selling
        // than the real products, so only the tiering can put the real
        // products first.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        for (id, name, desc, price, sold, rating, created) in [
            (
                "perf1",
                "Bridal White Floral Eau de Parfum",
                "photographed with bridal shoes",
                6120i64,
                5000i64,
                5.0f64,
                "2026-02-01",
            ),
            (
                "shoe1",
                "Men Brown Leather Lace-Up Shoes",
                "leather shoes",
                1000,
                10,
                4.0,
                "2026-01-01",
            ),
            (
                "shoedesc",
                "Black Mesh Casual Shoes",
                "sneakers style running shoes",
                2000,
                5000,
                5.0,
                "2026-01-01",
            ),
            (
                "perf2",
                "Designer Perfume Bottles – Dressing Table Collection",
                "perfume bottles for dressing table",
                3000,
                5000,
                5.0,
                "2026-02-01",
            ),
            (
                "vanity",
                "Luxury Perfume Collection – Vanity Edition Eau de Parfum",
                "dressing table vanity perfume",
                4000,
                5000,
                5.0,
                "2026-02-01",
            ),
            (
                "dress1",
                "ONLY Women Pink Dress",
                "cotton dress",
                1500,
                10,
                4.0,
                "2026-01-01",
            ),
            (
                "dress2",
                "White Lace Nightdress",
                "lace nightdress",
                1200,
                10,
                4.0,
                "2026-01-01",
            ),
            (
                "dshoe",
                "Mens Black Leather Dress Shoes",
                "formal dress shoes",
                3000,
                100,
                4.0,
                "2026-01-15",
            ),
            (
                "snk1",
                "Black Chunky Sneakers",
                "chunky sneakers",
                2500,
                10,
                4.0,
                "2026-01-01",
            ),
        ] {
            sqlx::query(
                "INSERT INTO products (id, store_id, category, sub, name, description, price, original, discount, rating, reviews_count, sold, stock, brand, choice, free_shipping, bundle_qty, bundle_unit, image_path, created_at) VALUES (?, 'urban', 'footwear', 'Sneakers', ?, ?, ?, ?, 0, ?, 0, ?, 10, 'TestBrand', 0, 0, NULL, NULL, '/img.webp', ?)",
            )
            .bind(id).bind(name).bind(desc).bind(price).bind(price).bind(rating).bind(sold).bind(created)
            .execute(&pool).await.unwrap();
        }
        let st = state(pool);
        let ids = |page: &Paginated<ProductSummary>| {
            page.items.iter().map(|p| p.id.clone()).collect::<Vec<_>>()
        };
        // q=shoe: real shoes first (name word-match, blend order
        // within the tier), the description-only perfume last.
        let mut q = list_q();
        q.q = Some("shoe".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(
            ids(&page),
            vec!["shoedesc", "dshoe", "shoe1", "perf1"],
            "q=shoe: {:?}",
            ids(&page)
        );
        // q=dress: real dresses + dress shoes (word "Dress") first,
        // "Dressing Table" perfume next (name substring only), the
        // description-only vanity perfume last.
        let mut q = list_q();
        q.q = Some("dress".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(
            ids(&page),
            vec!["dshoe", "dress1", "dress2", "perf2", "vanity"],
            "q=dress: {:?}",
            ids(&page)
        );
        // q=sneakers: name matches first (f9204 is the fixture
        // sneaker, blend 4960 beats snk1's 40), the description-only
        // shoe last.
        let mut q = list_q();
        q.q = Some("sneakers".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(
            ids(&page),
            vec!["f9204", "snk1", "shoedesc"],
            "q=sneakers: {:?}",
            ids(&page)
        );
        // sort=featured is the same ranking as best_match.
        let mut q = list_q();
        q.q = Some("shoe".into());
        q.sort = Some("featured".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(ids(&page), vec!["shoedesc", "dshoe", "shoe1", "perf1"]);
        // An explicit sort still wins over the relevance tiers:
        // price_asc is exactly ascending.
        let mut q = list_q();
        q.q = Some("shoe".into());
        q.sort = Some("price_asc".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(ids(&page), vec!["shoe1", "shoedesc", "dshoe", "perf1"]);
        // An unknown sort is a 400 naming the value, not a silent
        // fall back to best_match (E15 P3).
        let mut q = list_q();
        q.sort = Some("bogus".into());
        let err = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "bogus sort: {err}");
        assert!(
            err.to_string().contains("bogus"),
            "message names the value: {err}"
        );
        // "sold" is not an accepted sort either (the frontend's
        // ?sort=sold URL value is normalized to featured client-side
        // before any API call, so the API never sees it).
        let mut q = list_q();
        q.sort = Some("sold".into());
        let err = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "sold sort: {err}");
        std::fs::remove_dir_all(&dir).ok();
        // Loop 28 (E7 P3-6): a typo'd boolean facet is a 400 naming
        // the param/value, not a silently unfiltered list; the
        // (Loop 39 B1 below: explicit off values are a 400 too.)
        for (name, set) in [
            (
                "choice",
                (|q: &mut ProductListQuery| q.choice = Some("banana".into()))
                    as fn(&mut ProductListQuery),
            ),
            ("free_shipping", |q: &mut ProductListQuery| {
                q.free_shipping = Some("banana".into())
            }),
            ("in_stock", |q: &mut ProductListQuery| {
                q.in_stock = Some("banana".into())
            }),
        ] {
            let mut q = list_q();
            set(&mut q);
            let err = list_products(State(st.clone()), Query(q), Query(vec![]))
                .await
                .unwrap_err();
            assert!(
                matches!(err, ApiError::BadRequest(_)),
                "{name}=banana: {err}"
            );
            assert!(err.to_string().contains(name), "names param: {err}");
            assert!(err.to_string().contains("banana"), "names value: {err}");
        }
        // Loop 39 (B1): explicit false/0/no (any case) is a 400
        // naming the param, not a silently widened catalogue.
        for (name, set, value) in [
            (
                "choice",
                (|q: &mut ProductListQuery, v: &str| q.choice = Some(v.into()))
                    as fn(&mut ProductListQuery, &str),
                "false",
            ),
            (
                "free_shipping",
                |q: &mut ProductListQuery, v: &str| q.free_shipping = Some(v.into()),
                "0",
            ),
            (
                "in_stock",
                |q: &mut ProductListQuery, v: &str| q.in_stock = Some(v.into()),
                "no",
            ),
            (
                "in_stock",
                |q: &mut ProductListQuery, v: &str| q.in_stock = Some(v.into()),
                "FALSE",
            ),
            (
                "choice",
                |q: &mut ProductListQuery, v: &str| q.choice = Some(v.into()),
                "No",
            ),
        ] {
            let mut q = list_q();
            set(&mut q, value);
            let err = list_products(State(st.clone()), Query(q), Query(vec![]))
                .await
                .unwrap_err();
            assert!(
                matches!(err, ApiError::BadRequest(_)),
                "{name}={value}: {err}"
            );
            assert!(err.to_string().contains(name), "names param: {err}");
        }
        // True spellings still list fine.
        let mut q = list_q();
        q.choice = Some("true".into());
        q.free_shipping = Some("1".into());
        q.in_stock = Some("yes".into());
        assert!(list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .is_ok());
    }

    #[test]
    fn range_params_are_strict() {
        // Loop 29 (E7 P3-8): nonsensical numeric ranges are a 400
        // naming the param, not a silently widened/emptied list.
        let bad = |set: fn(&mut ProductListQuery), needle: &str| {
            let mut q = ProductListQuery::default();
            set(&mut q);
            let err = validate_range_params(&q).unwrap_err();
            assert!(matches!(err, ApiError::BadRequest(_)), "{err}");
            assert!(err.to_string().contains(needle), "names {needle}: {err}");
        };
        bad(|q| q.min_price = Some(-100), "min_price");
        bad(|q| q.max_price = Some(-1), "max_price");
        bad(
            |q| {
                q.min_price = Some(5000);
                q.max_price = Some(100);
            },
            "min_price",
        );
        bad(|q| q.rating = Some(-1.0), "rating");
        bad(|q| q.rating = Some(5.5), "rating");
        bad(|q| q.min_rating = Some(5.5), "min_rating");
        bad(|q| q.rating = Some(f64::NAN), "rating");
        // A bad alias is rejected even when min_rating wins.
        bad(
            |q| {
                q.min_rating = Some(4.0);
                q.rating = Some(99.0);
            },
            "rating",
        );
        // Valid edges pass: 0 prices, equal bounds, 0/5 ratings.
        let mut q = ProductListQuery::default();
        q.min_price = Some(0);
        q.max_price = Some(0);
        q.rating = Some(0.0);
        q.min_rating = Some(5.0);
        assert!(validate_range_params(&q).is_ok());
        assert!(validate_range_params(&ProductListQuery::default()).is_ok());
    }

    #[test]
    fn unknown_query_param_is_400() {
        // Loop 30 (P2): ?bogus=1 / typo'd filter names are a 400
        // naming the param, not a silently unfiltered catalogue.
        let raw = |pairs: &[(&str, &str)]| {
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect::<Vec<_>>()
        };
        for pairs in [
            vec![("bogus", "1")],
            vec![("categroy", "men")],
            // Loop 51/54: tracking/share params are ignored
            // (below), but other link params stay strict.
            vec![("q", "shoe"), ("lang", "bn")],
            vec![("attr_", "Red")],
        ] {
            let err = validate_known_params(&raw(&pairs)).unwrap_err();
            assert!(matches!(err, ApiError::BadRequest(_)), "{err}");
            assert!(err.to_string().contains("unknown query parameter"), "{err}");
        }
        // Every documented param + attr facets pass.
        assert!(validate_known_params(&raw(&[
            ("q", "shoe"),
            ("category", "men"),
            ("department", "men"),
            ("sub", "Sneakers"),
            ("brand", "Puma"),
            ("store", "s1"),
            ("min_price", "0"),
            ("max_price", "9"),
            ("min_rating", "4"),
            ("rating", "4"),
            ("choice", "true"),
            ("free_shipping", "true"),
            ("in_stock", "true"),
            ("sort", "best_match"),
            ("page", "1"),
            ("per_page", "20"),
            ("limit", "5"),
            ("attr_Color", "Red"),
        ]))
        .is_ok());
        assert!(validate_known_params(&[]).is_ok());
        // Loop 51 (E7 P3-2): tracking params from shared/ad
        // links are silently ignored on products/facets (this
        // parser), any `utm_*` suffix, any casing, duplicates
        // and empty values included.
        assert!(validate_known_params(&raw(&[
            ("q", "shoe"),
            ("utm_source", "facebook"),
            ("utm_medium", "cpc"),
            ("utm_campaign", ""),
            ("utm_anything_new", "x"),
            ("UTM_SOURCE", "facebook"),
            ("fbclid", "x"),
            ("gclid", "x"),
            ("msclkid", "x"),
            ("fbclid", "y"),
            // Loop 54 (E7 P3-2): share/referral params.
            ("spm", "x"),
            ("scm", "x"),
            ("share_id", "x"),
            ("ref", "x"),
            ("source", "x"),
            ("campaign", "x"),
            ("from", "x"),
            ("click_id", "x"),
            ("affiliate", "x"),
            ("partner", "x"),
        ]))
        .is_ok());
    }

    #[tokio::test]
    async fn detail_404_and_related() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        let err = get_product(State(st.clone()), Path("missing".into()), Query(vec![]))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        // Related: same sub sibling only (the tee is another category).
        let rel = related_products(State(st.clone()), Path("f9204".into()), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        assert!(rel.is_empty(), "no other Sneakers product in fixture");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn uppercase_product_and_store_ids_resolve() {
        // Loop 39 (B3): uppercased product UUID / store slug resolve
        // case-insensitively, and follow-up data (reviews) is read
        // under the canonical id, not the raw path value.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        let detail = get_product(State(st.clone()), Path("F9204".into()), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(detail.product.id, "f9204");
        assert_eq!(detail.sample_review_summary.total, 1);
        let reviews = list_reviews(
            State(st.clone()),
            Path("F9204".into()),
            Query(Pagination::default()),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(reviews.total, 1);
        let store = get_store(
            State(st.clone()),
            Path("URBAN".into()),
            Query(Pagination::default()),
            Query(StoreDetailQuery::default()),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(store.id, "urban");
        assert!(store.products.total >= 3);
        // ?store= filter resolves case-insensitively too.
        let mut q = ProductListQuery::default();
        q.store = Some("URBAN".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert!(page.total >= 3, "store=URBAN total {}", page.total);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn search_punctuation_synonyms_ranking_suggestions_l41() {
        // Loop 41 (E1/E7 P3): punctuation tokenization, BN
        // possessive, transliteration synonyms, `sh`/`sho`
        // description-boilerplate blowup, relevance ranking, and
        // multiword/typo suggestions.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        for (id, name, cat, sub, desc, brand) in [
            (
                "wshoe",
                "Asics Women Running Shoe",
                "footwear",
                "footwear-formal-shoes",
                "lightweight, photographed as shown",
                "Asics Women's",
            ),
            (
                "mshoe",
                "Mens Brown Leather Shoes",
                "footwear",
                "footwear-formal-shoes",
                "everyday menswear, photographed as shown",
                "Rockport Men's",
            ),
            (
                "blush",
                "Blush Compact Set",
                "beauty",
                "beauty-makeup",
                "rosy cheeks, photographed as shown",
                "Glamora",
            ),
            (
                "perf",
                "Bridal White Floral Eau de Parfum",
                "beauty",
                "beauty-fragrance",
                "photographed with bridal shoes",
                "Velvette",
            ),
            (
                "gbag",
                "Roasted Nuts Snack Bag",
                "grocery",
                "grocery-snacks",
                "snack bag",
                "Nook Choice",
            ),
            (
                "hbag",
                "Black Leather Shoulder Bag",
                "luggage",
                "luggage-travel-bags",
                "bags and small leather goods",
                "Nook Choice",
            ),
            (
                "watch1",
                "Maxima Men Black Dial Watch",
                "accessories",
                "accessories-watches",
                "analog watch",
                "Maxima",
            ),
        ] {
            sqlx::query(
                "INSERT INTO products (id, store_id, category, sub, name, description, price, original, discount, rating, reviews_count, sold, stock, brand, choice, free_shipping, bundle_qty, bundle_unit, image_path, created_at) VALUES (?, 'urban', ?, ?, ?, ?, 2000, 2000, 0, 4.0, 0, 10, 10, ?, 0, 0, NULL, NULL, '/img.webp', '2026-01-01')",
            )
            .bind(id).bind(cat).bind(sub).bind(name).bind(desc).bind(brand)
            .execute(&pool).await.unwrap();
        }
        let st = state(pool);
        let search = |q: &str| {
            let st = st.clone();
            let q = q.to_string();
            async move {
                let mut query = list_q();
                query.q = Some(q);
                list_products(State(st), Query(query), Query(vec![]))
                    .await
                    .unwrap()
                    .0
            }
        };
        // Punctuation / possessive tokenization.
        for q in [
            "women's shoes",
            "women-shoes",
            "women shoes",
            "ladies shoes",
            "মেয়েদের জুতা",
        ] {
            let page = search(q).await;
            assert_eq!(page.total, 1, "q={q}");
            assert_eq!(page.items[0].id, "wshoe", "q={q}");
        }
        assert_eq!(search("men's shoes").await.items[0].id, "mshoe");
        assert_eq!(
            search("men's shoes").await.total,
            search("mens shoes").await.total
        );
        // Transliteration synonyms.
        assert!(search("juta").await.items.iter().any(|p| p.id == "wshoe"));
        assert_eq!(search("ghori").await.items[0].id, "watch1");
        assert!(search("ladies").await.items.iter().any(|p| p.id == "wshoe"));
        // `sh`/`sho` must not match "shown" boilerplate or Blush.
        for q in ["sh", "sho"] {
            let page = search(q).await;
            assert!(!page.items.iter().any(|p| p.id == "blush"), "q={q}");
            assert!(page.items.iter().any(|p| p.id == "wshoe"), "q={q}");
        }
        // `men` still reaches menswear descriptions, never Women.
        let page = search("men").await;
        assert!(page.items.iter().any(|p| p.id == "mshoe"));
        assert!(!page.items.iter().any(|p| p.id == "wshoe"));
        // Ranking: luggage bag before grocery bag; perfume last
        // among shoe matches (description-only).
        let page = search("bag").await;
        assert_eq!(page.items[0].id, "hbag");
        let page = search("shoe").await;
        assert_eq!(page.items.last().unwrap().id, "perf");
        // Empty values mean absent (uniform with stores).
        let mut query = list_q();
        query.q = Some("".into());
        query.category = Some("".into());
        query.brand = Some(" ".into());
        query.sort = Some("".into());
        let page = list_products(State(st.clone()), Query(query), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert!(page.total > 5);
        // Suggestions: multiword, typo, and no Women's for men.
        let sugg = |q: &str| {
            let st = st.clone();
            let q = q.to_string();
            async move {
                search_suggestions(
                    State(st),
                    Query(SuggestionsQuery { q: Some(q) }),
                    Query(vec![]),
                )
                .await
                .unwrap()
                .0
                .data
            }
        };
        assert!(sugg("women shoes")
            .await
            .iter()
            .any(|s| s.text.contains("Women")));
        assert!(sugg("leather bag")
            .await
            .iter()
            .any(|s| s.text.contains("Bag")));
        for q in ["shooe", "shose"] {
            assert!(
                sugg(q).await.iter().any(|s| s.text.contains("Shoe")),
                "q={q}"
            );
        }
        assert!(!sugg("men").await.iter().any(|s| s.text.contains("Women")));
        assert!(!sugg("sh").await.iter().any(|s| s.text.contains("Blush")));
        // Strict params on suggestions/qa/related/departments.
        let err = search_suggestions(
            State(st.clone()),
            Query(SuggestionsQuery {
                q: Some("shoe".into()),
            }),
            Query(vec![("bogus".into(), "1".into())]),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn search_boilerplate_bn_synonyms_empty_l42() {
        // Loop 42 (E7/E3 P3): face=251 Hugging-Face boilerplate,
        // ring/glasses substring, BN gaps + partial suggestions,
        // mens≠men, empty attr_/suggestions q=.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        for (id, name, desc) in [
            ("face1", "Face Serum Dropper", "A face serum. Product from the Myntra fashion catalogue (Hugging Face ashraq/fashion-product-images-small, row 1)."),
            ("sweater1", "Spykar Black Sweater", "Sweaters for men. Casual wear, Spring 2017 season. Product from the Myntra fashion catalogue (Hugging Face ashraq/fashion-product-images-small, row 2)."),
            ("ring1", "Twisted Silver Ring", "A twisted silver ring, photographed as shown. Demo listing from the nyris/products10k-v1 photo set; photo is the actual item."),
            ("sun1", "Idee Men Red Sunglasses", "Sunglasses for men, photographed as shown."),
            ("glass1", "Amber Glass Dropper Bottle", "An amber glass bottle."),
            ("kurta1", "Folklore Women Yellow Kurta", "Kurtas for women."),
            ("phone1", "Phone Battery Pack", "Battery for phone."),
            ("saree1", "Fabindia Cotton Saree", "Sarees for women."),
            ("dress1", "ONLY Women Pink Dress", "Dresses for women."),
            ("perf1", "Jaguar Casual Men Perfume", "Perfume and Body Mist for men."),
            ("shoe1", "Asics Women Running Shoe", "Footwear, photographed as shown."),
        ] {
            sqlx::query(
                "INSERT INTO products (id, store_id, category, sub, name, description, price, original, discount, rating, reviews_count, sold, stock, brand, choice, free_shipping, bundle_qty, bundle_unit, image_path, created_at) VALUES (?, 'urban', 'men', 'T-shirts & Polos', ?, ?, 2000, 2000, 0, 4.0, 0, 10, 10, 'Brand', 0, 0, NULL, NULL, '/img.webp', '2026-01-01')",
            )
            .bind(id).bind(name).bind(desc)
            .execute(&pool).await.unwrap();
        }
        let st = state(pool);
        let search = |q: &str| {
            let st = st.clone();
            let q = q.to_string();
            async move {
                let mut query = list_q();
                query.q = Some(q);
                query.per_page = Some(100);
                list_products(State(st), Query(query), Query(vec![]))
                    .await
                    .unwrap()
                    .0
            }
        };
        let ids = |page: &Paginated<ProductSummary>| {
            page.items.iter().map(|p| p.id.clone()).collect::<Vec<_>>()
        };
        // Boilerplate excluded generally, not just `face`.
        assert_eq!(ids(&search("face").await), vec!["face1"]);
        for q in [
            "hugging",
            "myntra",
            "photographed",
            "shown",
            "demo",
            "listing",
            "nyris",
        ] {
            assert_eq!(search(q).await.total, 0, "q={q}");
        }
        // ring: no Spring-season substring; true ring only here.
        assert_eq!(ids(&search("ring").await), vec!["ring1"]);
        // glasses/চশমা are eyewear, glass stays bottles.
        assert_eq!(ids(&search("glasses").await), vec!["sun1"]);
        assert_eq!(ids(&search("চশমা").await), vec!["sun1"]);
        // `glass` substring still reaches Sunglasses titles (live 13 incl. 2 sunglasses).
        assert!(ids(&search("glass").await).contains(&"glass1".to_string()));
        // BN + transliteration gaps.
        assert_eq!(ids(&search("পাঞ্জাবি").await), vec!["kurta1"]);
        assert_eq!(ids(&search("panjabi").await), vec!["kurta1"]);
        assert_eq!(ids(&search("ড্রেস").await), vec!["dress1"]);
        assert_eq!(ids(&search("মোবাইল").await), vec!["phone1"]);
        assert_eq!(ids(&search("mobile").await), vec!["phone1"]);
        assert_eq!(ids(&search("sari").await), vec!["saree1"]);
        assert_eq!(ids(&search("শাড়ি").await), vec!["saree1"]);
        // mens normalizes to men.
        assert_eq!(
            search("mens perfume").await.total,
            search("men perfume").await.total
        );
        assert!(ids(&search("mens perfume").await).contains(&"perf1".to_string()));
        // Empty attr value = absent; empty/missing suggestions q = [].
        let page = list_products(
            State(st.clone()),
            Query(list_q()),
            Query(vec![("attr_Color".into(), "".into())]),
        )
        .await
        .unwrap()
        .0;
        assert!(page.total > 5);
        for q in [Some(String::new()), Some("  ".into()), None] {
            let out = search_suggestions(
                State(st.clone()),
                Query(SuggestionsQuery { q }),
                Query(vec![]),
            )
            .await
            .unwrap()
            .0
            .data;
            assert!(out.is_empty());
        }
        // BN partial suggestions.
        for (q, needle) in [
            ("জু", "Shoe"),
            ("শাড়", "Saree"),
            ("পাঞ্জা", "Kurta"),
            ("ড্রে", "Dress"),
        ] {
            let out = search_suggestions(
                State(st.clone()),
                Query(SuggestionsQuery { q: Some(q.into()) }),
                Query(vec![]),
            )
            .await
            .unwrap()
            .0
            .data;
            assert!(
                out.iter().any(|s| s.text.contains(needle)),
                "q={q} got {out:?}"
            );
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn boilerplate_template_clause_and_facets_l43() {
        // Loop 43 (E7 P3): usage/season clause + row tail no
        // longer indexed (wear/season/row/casual/summer/fall
        // blowup); title/legit matches survive. Facets: scoped
        // brand/attr counts, own dimension excluded.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        for (id, name, desc, brand) in [
            ("tmpl1", "Spykar Grey Sweater", "Sweaters for men in grey. Casual wear, Fall 2011 season. Product from the Myntra fashion catalogue (Hugging Face ashraq/fashion-product-images-small, row 15701).", "Spykar"),
            ("tmpl2", "Pink Romper", "Rompers for girls in pink. Casual wear, Summer 2012 season. Product from the Myntra fashion catalogue (Hugging Face ashraq/fashion-product-images-small, row 37561).", "Madagascar3"),
            ("tmpl3", "Ethnic Kurta", "Kurtas for women. Ethnic wear, Spring 2017 season. Product from the Myntra fashion catalogue (Hugging Face ashraq/fashion-product-images-small, row 9).", "Fabindia"),
            ("cas1", "Jaguar Casual Men Perfume", "Perfume for men. Casual wear, Spring 2017 season. Product from the Myntra fashion catalogue (Hugging Face ashraq/fashion-product-images-small, row 25995).", "Jaguar"),
            ("shoe9", "Women Running Shoe", "Footwear, photographed as shown.", "Asics"),
            ("face9", "Face Serum", "A face serum.", "Glow"),
        ] {
            sqlx::query(
                "INSERT INTO products (id, store_id, category, sub, name, description, price, original, discount, rating, reviews_count, sold, stock, brand, choice, free_shipping, bundle_qty, bundle_unit, image_path, created_at) VALUES (?, 'urban', 'men', 'T-shirts & Polos', ?, ?, 2000, 2000, 0, 4.0, 0, 10, 10, ?, 0, 0, NULL, NULL, '/img.webp', '2026-01-01')",
            )
            .bind(id).bind(name).bind(desc).bind(brand)
            .execute(&pool).await.unwrap();
        }
        for (pid, key, value) in [
            ("tmpl1", "Color", "Grey"),
            ("tmpl2", "Color", "Pink"),
            ("cas1", "Color", "Green"),
            ("shoe9", "Color", "Pink"),
            ("shoe9", "Size", "42"),
        ] {
            sqlx::query("INSERT INTO product_attributes (product_id, key, value) VALUES (?, ?, ?)")
                .bind(pid)
                .bind(key)
                .bind(value)
                .execute(&pool)
                .await
                .unwrap();
        }
        let st = state(pool);
        let search = |q: &str| {
            let st = st.clone();
            let q = q.to_string();
            async move {
                let mut query = list_q();
                query.q = Some(q);
                query.per_page = Some(100);
                list_products(State(st), Query(query), Query(vec![]))
                    .await
                    .unwrap()
                    .0
            }
        };
        // Template clause words match nothing from descriptions.
        for q in [
            "wear", "season", "row", "summer", "fall", "spring", "2011", "15701",
        ] {
            assert_eq!(search(q).await.total, 0, "q={q}");
        }
        // Casual survives only as a real title word.
        let page = search("casual").await;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "cas1");
        // Guards: shoe/women/face unchanged in kind.
        assert!(search("shoe").await.items.iter().any(|p| p.id == "shoe9"));
        assert!(search("women").await.items.iter().any(|p| p.id == "shoe9"));
        assert_eq!(search("face").await.total, 1);

        // Facets scoped by q: only the shoe set.
        let mut query = list_q();
        query.q = Some("shoe".into());
        let facets = product_facets(State(st.clone()), Query(query), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(facets.total, search("shoe").await.total as i64);
        assert!(facets
            .brands
            .iter()
            .any(|b| b.value == "Asics" && b.count >= 1));
        assert!(facets
            .attributes
            .get("Color")
            .is_some_and(|v| v.iter().any(|c| c.value == "Pink" && c.count >= 1)));

        // Brand facet excludes its own filter; attr facet
        // excludes its own key but keeps the brand filter.
        let mut query = list_q();
        query.brand = Some("Spykar".into());
        let facets = product_facets(
            State(st.clone()),
            Query(query),
            Query(vec![("attr_Color".into(), "Grey".into())]),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(facets.total, 1);
        // Other brands still listed (brand dimension excluded),
        // scoped by attr_Color=Grey: only Spykar has Grey here
        // among fixture+seeded rows with that attr.
        assert!(facets
            .brands
            .iter()
            .any(|b| b.value == "Spykar" && b.count == 1));
        // Color counts keep brand=Spykar, drop attr_Color:
        // Grey=1, and no Pink (Pink rows are other brands).
        let colors = facets.attributes.get("Color").expect("Color facet");
        assert!(colors.iter().any(|c| c.value == "Grey" && c.count == 1));
        assert!(!colors.iter().any(|c| c.value == "Pink"));

        // Strict params: unknown param and unknown sort 400.
        let err = product_facets(
            State(st.clone()),
            Query(list_q()),
            Query(vec![("bogus".into(), "1".into())]),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err}");
        let mut query = list_q();
        query.sort = Some("bogus".into());
        let err = product_facets(State(st), Query(query), Query(vec![]))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn facets_and_template_terms_l44() {
        // Loop 44 (E7 P2/P3, E1 P3): q-scoped facet predicate
        // (prefilter + arm collapse, semantics unchanged),
        // Loop 52: "Nook Choice" IN the brand facet; empty attr
        // groups dropped, nonexistent-brand facet scoped empty,
        // ethnic template items findable, menswear/ethnic
        // suggestions (description now searched).
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        for (id, name, desc, brand) in [
            ("eth1", "Fabindia Women Blue Kurta", "Kurtas for women in blue. Ethnic wear, Summer 2012 season. Product from the Myntra fashion catalogue (Hugging Face ashraq/fashion-product-images-small, row 7).", "Fabindia"),
            ("men1", "Grey Pullover Hoodie", "Grey Pullover Hoodie (Hoodies). Everyday menswear, photographed as shown. Colour: grey.", "Nook Choice"),
            ("drs1", "Pink Party Dress", "Dresses for girls in pink. Casual wear, Summer 2012 season.", "Red Rose"),
            ("drs2", "Blue Nightdress", "Nightdress in blue.", "Nook Choice"),
        ] {
            sqlx::query(
                "INSERT INTO products (id, store_id, category, sub, name, description, price, original, discount, rating, reviews_count, sold, stock, brand, choice, free_shipping, bundle_qty, bundle_unit, image_path, created_at) VALUES (?, 'urban', 'men', 'T-shirts & Polos', ?, ?, 2000, 2000, 0, 4.0, 0, 10, 10, ?, 0, 0, NULL, NULL, '/img.webp', '2026-01-01')",
            )
            .bind(id).bind(name).bind(desc).bind(brand)
            .execute(&pool).await.unwrap();
        }
        for (pid, key, value) in [
            ("drs1", "Color", "Pink"),
            ("drs1", "Fragrance", "Rose"),
            ("men1", "Color", "Grey"),
        ] {
            sqlx::query("INSERT INTO product_attributes (product_id, key, value) VALUES (?, ?, ?)")
                .bind(pid)
                .bind(key)
                .bind(value)
                .execute(&pool)
                .await
                .unwrap();
        }
        let st = state(pool);
        let search = |q: &str| {
            let st = st.clone();
            let q = q.to_string();
            async move {
                let mut query = list_q();
                query.q = Some(q);
                query.per_page = Some(100);
                list_products(State(st), Query(query), Query(vec![]))
                    .await
                    .unwrap()
                    .0
            }
        };
        // Ethnic template item findable by `ethnic`; the wear /
        // season tail still strips.
        let page = search("ethnic").await;
        assert!(
            page.items.iter().any(|p| p.id == "eth1"),
            "ethnic: {page:?}"
        );
        assert_eq!(search("season").await.total, 0);
        // dress still reaches Nightdress (substring semantics kept).
        let page = search("dress").await;
        assert!(page.items.iter().any(|p| p.id == "drs1"));
        assert!(page.items.iter().any(|p| p.id == "drs2"));
        // Suggestions see description-only terms now.
        for (q, needle) in [("menswear", "Hoodie"), ("ethnic", "Kurta")] {
            let out = search_suggestions(
                State(st.clone()),
                Query(SuggestionsQuery { q: Some(q.into()) }),
                Query(vec![]),
            )
            .await
            .unwrap()
            .0
            .data;
            assert!(
                out.iter().any(|x| x.text.contains(needle)),
                "q={q} got {out:?}"
            );
        }
        // Facets q=dress: total matches list; Loop 52 (E7
        // P3-1): Nook Choice PRESENT in brands with its exact
        // count (drs2), Red Rose present — facet covers every
        // filterable brand, so brand counts sum to the total.
        let mut query = list_q();
        query.q = Some("dress".into());
        let facets = product_facets(State(st.clone()), Query(query), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(facets.total, search("dress").await.total as i64);
        assert!(facets
            .brands
            .iter()
            .any(|b| b.value == "Nook Choice" && b.count == 1));
        assert!(facets.brands.iter().any(|b| b.value == "Red Rose"));
        assert_eq!(
            facets.brands.iter().map(|b| b.count).sum::<i64>(),
            facets.total,
            "brand facet must cover the whole scoped set"
        );
        // Empty attr groups dropped: attr_Color=Pink keeps
        // Fragrance out (its only row is the Pink product, but
        // the Fragrance key's own counts keep Color=Pink... the
        // Rose row IS Pink, so instead scope by a value with no
        // Fragrance row: attr_Color=Grey).
        let facets = product_facets(
            State(st.clone()),
            Query(list_q()),
            Query(vec![("attr_Color".into(), "Grey".into())]),
        )
        .await
        .unwrap()
        .0
        .data;
        assert!(
            facets.attributes.values().all(|v| !v.is_empty()),
            "empty attr group: {:?}",
            facets.attributes
        );
        assert!(!facets.attributes.contains_key("Fragrance"));
        // Nonexistent brand: total 0 AND brands scoped empty.
        let mut query = list_q();
        query.brand = Some("NoSuchBrand".into());
        let facets = product_facets(State(st.clone()), Query(query), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(facets.total, 0);
        assert!(facets.brands.is_empty(), "brands: {:?}", facets.brands);
        // Real brand still lists alternatives (exclusion kept).
        let mut query = list_q();
        query.brand = Some("Red Rose".into());
        let facets = product_facets(State(st), Query(query), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(facets.total, 1);
        assert!(facets.brands.len() > 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn search_format_chars_and_grouped_bounds_l54() {
        // Loop 54 (E7 P3-1): full format-char set. Latin
        // neighbours separate, Bangla neighbours join,
        // cross-script separates, edges drop.
        for mark in [
            '\u{034f}', '\u{fe0f}', '\u{180e}', '\u{061c}', '\u{200e}', '\u{200f}', '\u{2060}',
            '\u{200c}', '\u{200d}', '\u{00ad}', '\u{200b}', '\u{feff}',
        ] {
            assert_eq!(
                parse_search(&format!("shoe{mark}black")),
                parse_search("shoe black"),
                "U+{:04X} Latin",
                mark as u32
            );
            assert_eq!(
                parse_search(&format!("জু{mark}তা")),
                parse_search("জুতা"),
                "U+{:04X} Bangla",
                mark as u32
            );
            assert_eq!(
                translate_bangla_query(&format!("জু{mark}তা")).as_deref(),
                Some("shoe"),
                "U+{:04X} translate",
                mark as u32
            );
        }
        assert_eq!(parse_search("জুতা\u{200c}black"), parse_search("জুতা black"));
        assert_eq!(parse_search("shoe\u{200c}কালো"), parse_search("shoe কালো"));
        assert_eq!(parse_search("\u{200e}shoe"), parse_search("shoe"));
        assert_eq!(parse_search("shoe\u{fe0f}"), parse_search("shoe"));
        // Loop 54 (E7 P2-1): ranking tokens come off the tree
        // (same positives DNF produced), grouped queries far
        // past the old latency cliff validate, suggestions
        // collapse to one bounded pass, and the non-isomorphic
        // DNF fallback rejects many-distinct-token grouping
        // up front while identical repeats stay exact.
        assert_eq!(
            search_tokens("(shoe OR watch) black"),
            ["shoe", "watch", "black"]
        );
        assert_eq!(search_tokens("shoe OR -black"), ["shoe"]);
        assert!(search_tokens("NOT (black brown)").is_empty());
        let grouped = |n: usize| {
            (0..n)
                .map(|i| format!("(a{i} OR b{i})"))
                .collect::<Vec<_>>()
                .join(" ")
        };
        assert!(validate_search_query(&grouped(200)).is_ok());
        assert_eq!(search_tokens(&grouped(50)).len(), 100);
        let sugg = suggestion_groups(&grouped(40));
        assert_eq!(sugg.len(), 1);
        assert_eq!(sugg[0].tokens.len(), 8);
        assert_eq!(suggestion_groups("(shoe OR watch) black").len(), 2);
        let distinct_bn = (0..40)
            .map(|i| format!("(টি-শার্ট OR a{i})"))
            .collect::<Vec<_>>()
            .join(" ");
        assert!(validate_search_query(&distinct_bn).is_err());
        let repeated_bn = vec!["(টি-শার্ট OR shoe)"; 30].join(" ");
        assert!(validate_search_query(&repeated_bn).is_ok());
    }

    #[test]
    fn facet_aggregation_mirrors_sql_l45() {
        // Loop 45: the materialized-set aggregation must keep
        // the old SQL semantics — NOCASE grouping (case
        // variants merge, majority casing displayed),
        // blank brands omitted, Nook Choice included
        // (Loop 52), DISTINCT product
        // counts for attrs (duplicate rows count once),
        // count-DESC then NOCASE-ASC ordering.
        let rows: Vec<(String, Option<String>)> = [
            ("1", Some("Puma")),
            ("2", Some("puma")),
            ("3", Some("Adidas")),
            ("4", Some("Nook Choice")),
            ("5", Some("  ")),
            ("6", None),
            ("7", Some("adidas")),
            ("8", Some("Bata")),
            ("9", Some("puma")),
        ]
        .iter()
        .map(|(id, b)| (id.to_string(), b.map(str::to_string)))
        .collect();
        let brands = facet_brands(&rows);
        let got: Vec<(&str, i64)> = brands.iter().map(|b| (b.value.as_str(), b.count)).collect();
        assert_eq!(
            got,
            [("puma", 3), ("Adidas", 2), ("Bata", 1), ("Nook Choice", 1)]
        );

        let attrs: Vec<(String, String, String)> = [
            ("1", "Color", "Black"),
            ("1", "Color", "Black"), // duplicate row: DISTINCT
            ("2", "color", "black"),
            ("3", "Color", "White"),
            ("1", "Size", "M"),
            ("2", "Size", " "),
            ("3", " ", "Ghost"),
        ]
        .iter()
        .map(|(p, k, v)| (p.to_string(), k.to_string(), v.to_string()))
        .collect();
        assert_eq!(facet_keys(&attrs), ["Color", "Size"]);
        let all = facet_values_all(&attrs, &["COLOR".to_string(), "Bogus".to_string()]);
        let colors = &all["COLOR"];
        let got: Vec<(&str, i64)> = colors.iter().map(|b| (b.value.as_str(), b.count)).collect();
        assert_eq!(got, [("Black", 2), ("White", 1)]);
        assert!(all["Bogus"].is_empty());
    }

    #[tokio::test]
    async fn search_operators_exclusion_or_question_l49() {
        // Loop 49 (E1 P3-5): `-term` exclusion, `OR` union and
        // `?` joining. Live before: `shoe -black` = 18 all
        // black-titled (= `shoe black`), `shoe OR watch` = 0,
        // `sh?e` = 90 (split into `sh`+`e`).
        // Pure parse shape first.
        let group = |tokens: &[&str], excluded: &[&str]| SearchGroup {
            tokens: tokens.iter().map(|t| t.to_string()).collect(),
            excluded: excluded.iter().map(|t| t.to_string()).collect(),
        };
        assert_eq!(
            parse_search("shoe -black"),
            ParsedSearch {
                groups: vec![group(&["shoe"], &["black"])],
            }
        );
        assert_eq!(
            parse_search("shoe OR watch"),
            ParsedSearch {
                groups: vec![group(&["shoe"], &[]), group(&["watch"], &[])],
            }
        );
        // Loop 51 (E7 P3-1): NOT (any casing) = `-term`;
        // negation scoped per OR branch; repeated dashes
        // collapse to one negation, never flip positive.
        assert_eq!(parse_search("shoe NOT black"), parse_search("shoe -black"));
        assert_eq!(parse_search("shoe not black"), parse_search("shoe -black"));
        assert_eq!(parse_search("shoe Not black"), parse_search("shoe -black"));
        assert_eq!(
            parse_search("shoe OR watch -black"),
            ParsedSearch {
                groups: vec![group(&["shoe"], &[]), group(&["watch"], &["black"])],
            }
        );
        assert_eq!(
            parse_search("shoe -black OR watch"),
            ParsedSearch {
                groups: vec![group(&["shoe"], &["black"]), group(&["watch"], &[])],
            }
        );
        assert_eq!(parse_search("--black"), parse_search("-black"));
        assert_eq!(parse_search("---black"), parse_search("-black"));
        assert_eq!(parse_search("shoe --black"), parse_search("shoe -black"));
        assert_eq!(
            parse_search("shoe NOT --black"),
            parse_search("shoe -black")
        );
        assert!(parse_search("NOT black").groups.is_empty());
        assert!(parse_search("--black").groups.is_empty());
        assert_eq!(search_tokens("sh?e"), ["she"]);
        assert_eq!(search_tokens("shoe?"), ["shoe"]);
        assert_eq!(search_tokens("shoe +black"), ["shoe", "black"]);
        assert_eq!(search_tokens("shoe - black"), ["shoe"]);
        assert!(parse_search("-black").groups.is_empty());
        // Loop 52 (E7 P3-3): `or` is the operator in any
        // casing (was: lowercase required token → 0 live).
        assert_eq!(parse_search("shoe or watch"), parse_search("shoe OR watch"));
        assert_eq!(parse_search("shoe Or watch"), parse_search("shoe OR watch"));
        // Loop 52 grouping distributes into DNF.
        assert_eq!(
            parse_search("(shoe OR watch) black"),
            ParsedSearch {
                groups: vec![
                    group(&["shoe", "black"], &[]),
                    group(&["watch", "black"], &[]),
                ],
            }
        );
        assert_eq!(
            parse_search("shoe (black OR brown)"),
            ParsedSearch {
                groups: vec![
                    group(&["shoe", "black"], &[]),
                    group(&["shoe", "brown"], &[]),
                ],
            }
        );
        assert_eq!(
            parse_search("shoe -(black OR brown)"),
            parse_search("shoe -black -brown")
        );
        assert_eq!(
            parse_search("shoe NOT (black brown)"),
            ParsedSearch {
                groups: vec![group(&["shoe"], &["black"]), group(&["shoe"], &["brown"]),],
            }
        );
        // Unbalanced / empty parens never widen or error.
        assert_eq!(
            parse_search("(shoe OR watch"),
            parse_search("shoe OR watch")
        );
        assert_eq!(parse_search("shoe)"), parse_search("shoe"));
        assert_eq!(parse_search("() shoe"), parse_search("shoe"));
        assert!(parse_search("()").groups.is_empty());
        assert!(parse_search("-(shoe OR watch)").groups.is_empty());
        // Loop 52 unicode normalization.
        assert_eq!(
            parse_search("shoe\u{200b}black"),
            parse_search("shoe black")
        );
        assert_eq!(parse_search("\u{feff}shoe"), parse_search("shoe"));
        assert_eq!(parse_search("ｓｈｏｅ"), parse_search("shoe"));
        assert_eq!(parse_search("shoé"), parse_search("shoe"));
        assert_eq!(parse_search("shoe\u{301}"), parse_search("shoe"));
        assert_eq!(
            parse_search("（shoe OR watch） black"),
            parse_search("(shoe OR watch) black")
        );
        // Bangla grouping survives translation.
        assert_eq!(
            translate_bangla_query("(জুতা OR ঘড়ি) কালো").as_deref(),
            Some("(shoe OR watch) black")
        );
        // Synonyms/plurals still resolve inside operators.
        assert_eq!(
            parse_search("trainers -black").groups,
            [group(&["sneaker"], &["black"])]
        );
        // Bangla exclusion survives translation.
        assert_eq!(
            translate_bangla_query("জুতা -কালো").as_deref(),
            Some("shoe -black")
        );

        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        for (id, name, desc) in [
            ("blkshoe", "Mens Black Leather Shoes", "black formal shoes"),
            ("brnshoe", "Mens Brown Leather Shoes", "brown formal shoes"),
            ("watch1", "Silver Dial Watch", "steel watch"),
            ("blkwatch", "Black Dial Watch", "black steel watch"),
            ("shell1", "Black Hard-Shell Suitcase", "hard shell case"),
        ] {
            sqlx::query(
                "INSERT INTO products (id, store_id, category, sub, name, description, price, original, discount, rating, reviews_count, sold, stock, brand, choice, free_shipping, bundle_qty, bundle_unit, image_path, created_at) VALUES (?, 'urban', 'footwear', 'Sneakers', ?, ?, 1000, 1000, 0, 4.0, 0, 5, 10, 'Nook Choice', 0, 0, NULL, NULL, '/img.webp', '2026-01-01')",
            )
            .bind(id).bind(name).bind(desc)
            .execute(&pool).await.unwrap();
        }
        let st = state(pool);
        let search = |q: &str| {
            let st = st.clone();
            let q = q.to_string();
            async move {
                let mut query = list_q();
                query.per_page = Some(100);
                query.q = Some(q);
                list_products(State(st), Query(query), Query(vec![]))
                    .await
                    .unwrap()
                    .0
            }
        };
        let ids = |page: &Paginated<ProductSummary>| {
            page.items.iter().map(|p| p.id.clone()).collect::<Vec<_>>()
        };
        // Exclusion: black shoe out, brown shoe in, and the
        // excluded set is strictly smaller than `shoe black`.
        let excl = search("shoe -black").await;
        assert!(
            ids(&excl).contains(&"brnshoe".to_string()),
            "{:?}",
            ids(&excl)
        );
        assert!(
            !ids(&excl).contains(&"blkshoe".to_string()),
            "{:?}",
            ids(&excl)
        );
        assert!(excl
            .items
            .iter()
            .all(|p| !p.name.to_ascii_lowercase().contains("black")));
        assert!(excl.total < search("shoe").await.total);
        // Spaced minus and Bangla exclusion mean the same.
        assert_eq!(search("shoe - black").await.total, excl.total);
        assert_eq!(search("জুতা -কালো").await.total, excl.total);
        assert_eq!(search("shoe -কালো").await.total, excl.total);
        // Exclusion-only matches nothing, never the catalogue.
        assert_eq!(search("-black").await.total, 0);
        // Loop 51: NOT = `-term` in any casing; `--term`
        // collapses to one negation (was: NOT literal -> 0,
        // `--black` flipped positive -> all black).
        assert_eq!(search("shoe NOT black").await.total, excl.total);
        assert_eq!(search("shoe not black").await.total, excl.total);
        assert_eq!(search("NOT black").await.total, 0);
        assert_eq!(search("--black").await.total, 0);
        assert_eq!(search("shoe --black").await.total, excl.total);
        assert_eq!(search("shoe ---black").await.total, excl.total);
        // Loop 51: negation scoped to its OR branch — black
        // shoes survive `watch -black`, black watches do not;
        // and symmetrically for the first branch.
        let scoped = search("shoe OR watch -black").await;
        assert!(
            ids(&scoped).contains(&"blkshoe".to_string()),
            "{:?}",
            ids(&scoped)
        );
        assert!(
            ids(&scoped).contains(&"watch1".to_string()),
            "{:?}",
            ids(&scoped)
        );
        assert!(
            !ids(&scoped).contains(&"blkwatch".to_string()),
            "{:?}",
            ids(&scoped)
        );
        assert_eq!(
            scoped.total,
            search("shoe").await.total + search("watch -black").await.total
        );
        let scoped2 = search("shoe -black OR watch").await;
        assert!(
            !ids(&scoped2).contains(&"blkshoe".to_string()),
            "{:?}",
            ids(&scoped2)
        );
        assert!(
            ids(&scoped2).contains(&"blkwatch".to_string()),
            "{:?}",
            ids(&scoped2)
        );
        assert_eq!(
            scoped2.total,
            search("shoe -black").await.total + search("watch").await.total
        );
        // Exclusion-only branch contributes nothing and does
        // not leak into its sibling.
        assert_eq!(
            search("shoe OR -black").await.total,
            search("shoe").await.total
        );
        assert_eq!(
            search("-black OR shoe").await.total,
            search("shoe").await.total
        );
        // OR is the union of both sides (not 0, not AND).
        let union = search("shoe OR watch").await;
        assert!(ids(&union).contains(&"watch1".to_string()));
        assert!(ids(&union).contains(&"blkshoe".to_string()));
        assert_eq!(
            union.total,
            search("shoe").await.total + search("watch").await.total
        );
        // `?` joins: `sh?e` = `she`, no token-split explosion.
        assert_eq!(search("sh?e").await.total, search("she").await.total);
        assert!(ids(&search("sh?e").await).contains(&"shell1".to_string()));
        // Facets parity under operators.
        let mut query = list_q();
        query.q = Some("shoe -black".to_string());
        let facets = product_facets(State(st.clone()), Query(query), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(facets.total, excl.total as i64);
        // Loop 51 (E7 P3-2): tracking params ignored on
        // products/facets/suggestions, results unchanged;
        // unknown params still 400.
        let tracking = vec![
            ("utm_source".to_string(), "facebook".to_string()),
            ("fbclid".to_string(), "x".to_string()),
            ("gclid".to_string(), "x".to_string()),
            ("msclkid".to_string(), "x".to_string()),
        ];
        let mut query = list_q();
        query.per_page = Some(100);
        query.q = Some("shoe".to_string());
        let with_tracking = list_products(State(st.clone()), Query(query), Query(tracking.clone()))
            .await
            .unwrap()
            .0;
        assert_eq!(with_tracking.total, search("shoe").await.total);
        let mut query = list_q();
        query.q = Some("shoe".to_string());
        let facets = product_facets(State(st.clone()), Query(query), Query(tracking.clone()))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(facets.total, search("shoe").await.total as i64);
        let sugg_tracking = search_suggestions(
            State(st.clone()),
            Query(SuggestionsQuery {
                q: Some("shoe".to_string()),
            }),
            Query(tracking),
        )
        .await
        .unwrap()
        .0
        .data;
        assert!(!sugg_tracking.is_empty());
        assert!(search_suggestions(
            State(st.clone()),
            Query(SuggestionsQuery {
                q: Some("shoe".to_string()),
            }),
            Query(vec![("bogus".to_string(), "1".to_string())]),
        )
        .await
        .is_err());
        // Suggestions honour exclusion too.
        let sugg = search_suggestions(
            State(st),
            Query(SuggestionsQuery {
                q: Some("shoe -black".to_string()),
            }),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0
        .data;
        assert!(!sugg.is_empty());
        assert!(
            sugg.iter()
                .all(|s| !s.text.to_ascii_lowercase().contains("black")),
            "{sugg:?}"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn grouped_search_factored_and_strictness_l53() {
        // Loop 53 (E7 P2-1/P3-1/P3-2/P3-3): factored grouped
        // search (was deterministic 500 at 12 OR-groups,
        // seconds at 8-11), modern tracking params, ZWNJ/ZWJ/
        // soft-hyphen normalization, strict store/detail
        // params, QA pagination.
        // ZWNJ/ZWJ/SHY: Bangla-internal marks join, Latin
        // marks separate — never a joined non-word.
        assert_eq!(parse_search("জু\u{200c}তা"), parse_search("জুতা"));
        assert_eq!(parse_search("জুত\u{200c}া"), parse_search("জুতা"));
        assert_eq!(parse_search("কা\u{200c}লো"), parse_search("কালো"));
        assert_eq!(parse_search("জুতা কা\u{200d}লো"), parse_search("জুতা কালো"));
        assert_eq!(
            parse_search("shoe\u{200c}black"),
            parse_search("shoe black")
        );
        assert_eq!(
            parse_search("shoe\u{200d}black"),
            parse_search("shoe black")
        );
        assert_eq!(
            parse_search("shoe\u{00ad}black"),
            parse_search("shoe black")
        );
        assert_eq!(
            translate_bangla_query("জু\u{200c}তা").as_deref(),
            Some("shoe")
        );

        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        for (id, name, desc) in [
            ("blkshoe", "Mens Black Leather Shoes", "black formal shoes"),
            ("brnshoe", "Mens Brown Leather Shoes", "brown formal shoes"),
            ("watch1", "Silver Dial Watch", "steel watch"),
            ("blkwatch", "Black Dial Watch", "black steel watch"),
        ] {
            sqlx::query(
                "INSERT INTO products (id, store_id, category, sub, name, description, price, original, discount, rating, reviews_count, sold, stock, brand, choice, free_shipping, bundle_qty, bundle_unit, image_path, created_at) VALUES (?, 'urban', 'footwear', 'Sneakers', ?, ?, 1000, 1000, 0, 4.0, 0, 5, 10, 'Nook Choice', 0, 0, NULL, NULL, '/img.webp', '2026-01-01')",
            )
            .bind(id).bind(name).bind(desc)
            .execute(&pool).await.unwrap();
        }
        let st = state(pool);
        let search = |q: &str| {
            let st = st.clone();
            let q = q.to_string();
            async move {
                let mut query = list_q();
                query.per_page = Some(100);
                query.q = Some(q);
                list_products(State(st), Query(query), Query(vec![]))
                    .await
                    .unwrap()
                    .0
            }
        };
        // Grouped semantics exact (factored == distributed).
        assert_eq!(
            search("(shoe OR watch) black").await.total,
            search("shoe black OR watch black").await.total
        );
        assert_eq!(
            search("shoe (black OR brown)").await.total,
            search("shoe black OR shoe brown").await.total
        );
        assert_eq!(
            search("shoe OR -black").await.total,
            search("shoe").await.total
        );
        assert_eq!(search("-black").await.total, 0);
        assert_eq!(search("the").await.total, 0);
        assert_eq!(search("NOT (black brown)").await.total, 0);
        assert_eq!(
            search("shoe NOT (black brown)").await.total,
            search("shoe -black OR shoe -brown").await.total
        );
        assert_eq!(
            search("shoe -(black OR brown)").await.total,
            search("shoe -black -brown").await.total
        );
        // The 12-group 500 and realistic 9-group latency hole:
        // both are plain factored queries now.
        let twelve = (0..12)
            .map(|i| format!("(a{i} OR b{i})"))
            .collect::<Vec<_>>()
            .join(" ");
        assert_eq!(search(&twelve).await.total, 0);
        let nine = "(shoe OR watch) (black OR brown) (leather OR cotton) \
                    (men OR women) (red OR blue) (small OR large) \
                    (new OR old) (cheap OR premium) (summer OR winter)";
        let _ = search(nine).await;
        // Facets + store-products share the factored path.
        let mut query = list_q();
        query.q = Some(twelve.clone());
        let facets = product_facets(State(st.clone()), Query(query), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(facets.total, 0);
        let mut query = list_q();
        query.q = Some(twelve);
        let store_page = list_store_products(
            State(st.clone()),
            Path("urban".into()),
            Query(query),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(store_page.total, 0);
        // Over-cap flat query: honest 400, never 500.
        let over = (0..=SEARCH_MAX_TERMS)
            .map(|i| format!("t{i}"))
            .collect::<Vec<_>>()
            .join(" OR ");
        let mut query = list_q();
        query.q = Some(over);
        let err = list_products(State(st.clone()), Query(query), Query(vec![]))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err}");
        // Modern tracking params ignored on the list.
        let tracking: Vec<(String, String)> = [
            "gad_source",
            "gbraid",
            "wbraid",
            "ttclid",
            "igshid",
            "mc_cid",
            "mc_eid",
            "_ga",
            "yclid",
            "srsltid",
            "li_fat_id",
            "twclid",
            "epik",
            "rdt_cid",
        ]
        .iter()
        .map(|k| (k.to_string(), "x".to_string()))
        .collect();
        let mut query = list_q();
        query.per_page = Some(100);
        query.q = Some("shoe".into());
        let with_tracking = list_products(State(st.clone()), Query(query), Query(tracking))
            .await
            .unwrap()
            .0;
        assert_eq!(with_tracking.total, search("shoe").await.total);
        // Strictness: store detail/feedback/summary + product
        // detail reject bogus, ignore tracking.
        let bogus = vec![("bogus".to_string(), "1".to_string())];
        assert!(get_store(
            State(st.clone()),
            Path("urban".into()),
            Query(Pagination::default()),
            Query(StoreDetailQuery::default()),
            Query(bogus.clone()),
        )
        .await
        .is_err());
        assert!(list_store_feedback(
            State(st.clone()),
            Path("urban".into()),
            Query(Pagination::default()),
            Query(bogus.clone()),
        )
        .await
        .is_err());
        assert!(get_store_feedback_summary(
            State(st.clone()),
            Path("urban".into()),
            Query(bogus.clone()),
        )
        .await
        .is_err());
        assert!(
            get_product(State(st.clone()), Path("f9204".into()), Query(bogus))
                .await
                .is_err()
        );
        assert!(get_store(
            State(st.clone()),
            Path("urban".into()),
            Query(Pagination::default()),
            Query(StoreDetailQuery::default()),
            Query(vec![("gad_source".into(), "x".into())]),
        )
        .await
        .is_ok());
        // QA pagination: page/per_page honoured, total honest,
        // bogus still 400, tracking ignored.
        for i in 0..3 {
            sqlx::query(
                "INSERT INTO product_qa (id, product_id, question, answer) VALUES (?, 'f9204', ?, NULL)",
            )
            .bind(format!("qa-l53-{i}"))
            .bind(format!("Question {i}?"))
            .execute(&st.pool)
            .await
            .unwrap();
        }
        let qa = list_product_qa(
            State(st.clone()),
            Path("f9204".into()),
            Query(Pagination {
                page: 1,
                per_page: 2,
            }),
            Query(vec![
                ("page".into(), "1".into()),
                ("per_page".into(), "2".into()),
            ]),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!((qa.total, qa.items.len(), qa.total_pages), (3, 2, 2));
        let qa2 = list_product_qa(
            State(st.clone()),
            Path("f9204".into()),
            Query(Pagination {
                page: 2,
                per_page: 2,
            }),
            Query(vec![
                ("page".into(), "2".into()),
                ("per_page".into(), "2".into()),
                ("ttclid".into(), "x".into()),
            ]),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!((qa2.total, qa2.items.len()), (3, 1));
        assert!(list_product_qa(
            State(st.clone()),
            Path("f9204".into()),
            Query(Pagination::default()),
            Query(vec![("bogus".into(), "1".into())]),
        )
        .await
        .is_err());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn search_vocab_typo_and_materialized_list_l46() {
        // Loop 46 (E1 P3-1/P3-3, E7 P3): truthful synonyms,
        // sneaker taxonomy, BN typo suggestions, and the
        // materialized list shape (window total incl. past-end
        // page, facets parity).
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        for (id, name, cat, sub, desc) in [
            (
                "wsnk",
                "Asics Women Performance Shoe",
                "footwear",
                "footwear-sneakers",
                "Sports Shoes for women",
            ),
            (
                "ear1",
                "White Wired Earphones with Case",
                "tech",
                "tech-headphones",
                "wired earphones",
            ),
            (
                "kid1",
                "Boys Red Winter Coat",
                "boys",
                "boys-clothing",
                "Kids clothing coat",
            ),
            (
                "rice1",
                "White Rice Bag",
                "grocery",
                "grocery-snacks",
                "rice",
            ),
            (
                "oil1",
                "Cooking Oil Bottle",
                "grocery",
                "grocery-snacks",
                "oil",
            ),
            (
                "perf1",
                "Floral Perfume Spray",
                "beauty",
                "beauty-fragrance",
                "perfume",
            ),
            (
                "dress1",
                "Girls Pink Dress",
                "girls",
                "girls-dresses",
                "dress",
            ),
            (
                "shirt1",
                "Navy Polo Shirt",
                "men",
                "men-t-shirts-and-polos",
                "shirt",
            ),
            (
                "phone1",
                "Cordless Home Phone Set",
                "tech",
                "tech-portable",
                "phone",
            ),
            // Loop 48 synonym targets (descriptions deliberately
            // carry only the catalogue word, never the synonym).
            (
                "fit1",
                "Pink Fitness Tracker Band",
                "tech",
                "tech-portable",
                "fitness tracker",
            ),
            (
                "tv1",
                "LED TV 32 inch",
                "tech",
                "tech-portable",
                "led screen",
            ),
            (
                "jewel1",
                "Gold Jewellery Set",
                "women",
                "women-jewellery",
                "jewellery set",
            ),
        ] {
            sqlx::query(
                "INSERT INTO products (id, store_id, category, sub, name, description, price, original, discount, rating, reviews_count, sold, stock, brand, choice, free_shipping, bundle_qty, bundle_unit, image_path, created_at) VALUES (?, 'urban', ?, ?, ?, ?, 1000, 1000, 0, 4.0, 0, 5, 10, 'Nook Choice', 0, 0, NULL, NULL, '/img.webp', '2026-01-01')",
            )
            .bind(id).bind(cat).bind(sub).bind(name).bind(desc)
            .execute(&pool).await.unwrap();
        }
        let st = state(pool);
        let search = |q: &str| {
            let st = st.clone();
            let q = q.to_string();
            async move {
                let mut query = list_q();
                query.per_page = Some(100);
                query.q = Some(q);
                list_products(State(st), Query(query), Query(vec![]))
                    .await
                    .unwrap()
                    .0
            }
        };
        let has =
            |page: &Paginated<ProductSummary>, id: &str| page.items.iter().any(|p| p.id == id);
        // BN vocabulary.
        assert!(has(&search("পোশাক").await, "kid1"));
        assert!(has(&search("ফ্রক").await, "dress1"));
        assert!(has(&search("সুগন্ধি").await, "perf1"));
        assert!(has(&search("স্মার্টফোন").await, "phone1"));
        assert!(has(&search("চাল").await, "rice1"));
        assert!(has(&search("তেল").await, "oil1"));
        assert_eq!(search("টি শার্ট").await.total, search("টি-শার্ট").await.total);
        assert!(has(&search("টি শার্ট").await, "shirt1"));
        // EN vocabulary; wireless/bluetooth stay honest 0 (the
        // only earphone is wired).
        assert!(has(&search("earbuds").await, "ear1"));
        assert!(has(&search("children").await, "kid1"));
        assert_eq!(search("tee").await.total, search("t-shirt").await.total);
        assert_eq!(search("wireless").await.total, 0);
        assert_eq!(search("bluetooth").await.total, 0);
        // Loop 48 (E1 P3-2): FE-only synonym pairs moved into
        // SEARCH_SYNONYMS — each alias returns exactly its
        // catalogue word's set (cellphone was 0 everywhere).
        for (alias, canonical, id) in [
            ("cellphone", "phone", "phone1"),
            ("gym", "fitness", "fit1"),
            ("trainer", "sneakers", "f9204"),
            ("trainers", "sneakers", "f9204"),
            ("television", "tv", "tv1"),
            ("jewelry", "jewellery", "jewel1"),
        ] {
            let got = search(alias).await;
            assert!(has(&got, id), "{alias} must find {id}");
            assert_eq!(
                got.total,
                search(canonical).await.total,
                "{alias} must equal {canonical}"
            );
        }
        // Sneaker taxonomy: titled "Shoe", sub footwear-sneakers.
        assert!(has(&search("sneakers women").await, "wsnk"));
        assert!(has(&search("women sneakers").await, "wsnk"));
        // Typos: list stays honest 0 in both scripts (no silent
        // fuzzy subset); suggestions correct both.
        assert_eq!(search("shoez").await.total, 0);
        assert_eq!(search("জুতাা").await.total, 0);
        let sugg = |q: &str| {
            let st = st.clone();
            let q = q.to_string();
            async move {
                search_suggestions(
                    State(st),
                    Query(SuggestionsQuery { q: Some(q) }),
                    Query(vec![]),
                )
                .await
                .unwrap()
                .0
                .data
            }
        };
        assert!(sugg("shoez").await.iter().any(|x| x.text.contains("Shoe")));
        assert!(
            sugg("জুতাা").await.iter().any(|x| x.text.contains("Shoe")),
            "BN typo must suggest shoes like its EN sibling"
        );
        assert!(sugg("wireless").await.is_empty());
        assert!(sugg("bluetooth").await.is_empty());
        // Loop 47: synonym-key prefix typing — `earb` (mid-typing
        // earbuds) suggests the wired earphone product, while the
        // product LIST stays an honest 0 (suggestions-only
        // correction, same rule as typos). Other synonym families
        // behave the same; nothing is disguised (title says Wired).
        assert_eq!(search("earb").await.total, 0);
        assert!(
            sugg("earb")
                .await
                .iter()
                .any(|x| x.text.contains("Earphones")),
            "earb must suggest the earphone product"
        );
        // Prefix == the full synonym key's suggestions, exactly
        // (rank-proof: same corrected token, same pass). Only
        // synonym words absent from catalogue text were broken
        // (`chil` already substring-matched "Children's").
        let texts = |v: Vec<Suggestion>| v.into_iter().map(|x| x.text).collect::<Vec<_>>();
        assert_eq!(texts(sugg("earb").await), texts(sugg("earbuds").await));
        assert_eq!(texts(sugg("ghor").await), texts(sugg("ghori").await));
        assert!(!texts(sugg("ghor").await).is_empty());
        // Loop 48 (E7 P3-10): `bagss` suggested [] while
        // bag/bags suggested 10 (extra trailing s on an
        // s-ending stem; distance 2 from `bag`, over the
        // 5-char cap). List stays honest 0; suggestions now
        // correct to the same pass as `bags`, exactly.
        assert_eq!(search("bagss").await.total, 0);
        assert_eq!(texts(sugg("bagss").await), texts(sugg("bags").await));
        assert!(
            sugg("bagss").await.iter().any(|x| x.text.contains("Bag")),
            "bagss must suggest bags"
        );
        // Loop 48 (E1 P3-2/P3-3): synonym keys suggest their
        // target's products — `gym` no longer corrects to gum,
        // `cellphone` no longer suggests nothing.
        assert!(
            sugg("gym").await.iter().any(|x| x.text.contains("Fitness")),
            "gym must suggest fitness products"
        );
        assert!(
            sugg("cellphone")
                .await
                .iter()
                .any(|x| x.text.contains("Phone")),
            "cellphone must suggest phone products"
        );
        // Materialized list: past-end page keeps the true total
        // (window-count fallback), facets total == list total.
        let mut query = list_q();
        query.q = Some("women shoe".into());
        query.page = 999;
        let page = list_products(State(st.clone()), Query(query), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert!(page.items.is_empty());
        assert_eq!(page.total, search("women shoe").await.total);
        assert!(page.total >= 1);
        let mut query = list_q();
        query.q = Some("mens cotton shirt".into());
        let facets = product_facets(State(st.clone()), Query(query), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(facets.total, search("mens cotton shirt").await.total as i64);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn suggestions_find_seeded_puma() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        let out = search_suggestions(
            State(st.clone()),
            Query(SuggestionsQuery {
                q: Some("puma".into()),
            }),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0
        .data;
        assert!(
            out.iter()
                .any(|s| s.kind == "product" && s.text.contains("Puma")),
            "expected a Puma product suggestion, got {out:?}"
        );
        assert!(
            out.iter().any(|s| s.kind == "brand" && s.text == "Puma"),
            "expected a Puma brand suggestion, got {out:?}"
        );
        assert!(out.len() <= 10);
        // Loop 45 (E7 P3): 1-char and empty queries agree —
        // both are 200 `[]` ("not enough typed yet"), where
        // 1-char used to 400 while empty returned `[]`.
        for q in ["p", "", " "] {
            let out = search_suggestions(
                State(st.clone()),
                Query(SuggestionsQuery { q: Some(q.into()) }),
                Query(vec![]),
            )
            .await
            .unwrap()
            .0
            .data;
            assert!(out.is_empty(), "q={q:?} got {out:?}");
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn departments_include_zero_count_subs() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        let depts = list_departments(State(st.clone()), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        let fw = depts
            .iter()
            .find(|d| d.id == "footwear")
            .expect("footwear dept");
        let sneakers = fw
            .subcategories
            .iter()
            .find(|s| s.name == "Sneakers")
            .unwrap();
        assert_eq!(sneakers.product_count, 1);
        let boots = fw.subcategories.iter().find(|s| s.name == "Boots").unwrap();
        assert_eq!(
            boots.product_count, 0,
            "zero-count subs are returned, not hidden"
        );
        let err = get_department(State(st.clone()), Path("nope".into()), Query(vec![]))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        // Loop 40 (L39 residual): uppercase department id resolves
        // like every other id, returning the canonical stored id.
        let men = get_department(State(st), Path("MEN".into()), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(men.id, "men");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn departments_counts_match_direct_product_counts() {
        // Full-scan 2026-12-06 (FX3): guards the pre-aggregated count
        // query in list_departments / department_with_subs — every
        // subcategory count must equal a direct count of live products
        // in that (department, sub), for both sub shapes (the fixture
        // stores the subcategory name in products.sub, live data stores
        // the id).
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        let depts = list_departments(State(st.clone()), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        for dept in &depts {
            for sub in &dept.subcategories {
                let direct: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM products WHERE category = ? \
                     AND (sub = ? OR sub = ?) AND deleted = 0 AND status = 'active'",
                )
                .bind(&dept.id)
                .bind(&sub.id)
                .bind(&sub.name)
                .fetch_one(&st.pool)
                .await
                .unwrap();
                assert_eq!(
                    sub.product_count, direct,
                    "count mismatch for {}/{}",
                    dept.id, sub.id
                );
            }
        }
        // The single-department path agrees with the list path.
        let one = get_department(State(st.clone()), Path("footwear".into()), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        let from_list = depts
            .iter()
            .find(|d| d.id == "footwear")
            .expect("footwear dept");
        assert_eq!(one.subcategories.len(), from_list.subcategories.len());
        for (a, b) in one.subcategories.iter().zip(&from_list.subcategories) {
            assert_eq!(a.id, b.id);
            assert_eq!(a.product_count, b.product_count);
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn recompute_all_product_ratings_heals_stale_counts() {
        // Full-scan 2026-12-06 (FX3, W05-H1): a product whose stored
        // count drifted from its live review rows is healed in place;
        // a second run is a no-op for it.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        sqlx::query(
            "INSERT INTO products (id, store_id, category, sub, name, price, original, stock, rating, reviews_count) \
             VALUES ('drift1', 'urban', 'home', 'Tableware', 'Drifted mug', 100, 100, 5, 5.0, 2)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO reviews (id, product_id, user_id, reviewer_name, rating, title, body) \
             VALUES ('r-drift1', 'drift1', NULL, 'Someone', 5, 't', 'b')",
        )
        .execute(&pool)
        .await
        .unwrap();
        recompute_all_product_ratings(&pool).await.unwrap();
        let after: (i64, f64) =
            sqlx::query_as("SELECT reviews_count, rating FROM products WHERE id = 'drift1'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(after, (1, 5.0));
        // No further drift for this product: stored values now match.
        let drifted: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM products WHERE id = 'drift1' \
             AND (reviews_count <> (SELECT COUNT(*) FROM reviews WHERE product_id = 'drift1') \
             OR rating <> COALESCE((SELECT AVG(rating) FROM reviews WHERE product_id = 'drift1'), 0))",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(drifted, 0);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn qa_ask_posts_and_lists_as_awaiting_answer() {
        // Loop 8, J3: POST /products/:id/qa stores the question
        // unanswered (answer NULL, asker recorded) and the GET list
        // shows it — no seller-answer endpoint exists, so nothing is
        // invented as an answer. The 401 for a logged-out caller is
        // enforced by the AuthUser extractor (not reachable from a
        // handler-level test) and is verified live, not here.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        let created = create_product_qa(
            State(st.clone()),
            Path("f9204".into()),
            buyer(),
            Json(CreateProductQa {
                question: "  Is this true to size?  ".into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(created.0, StatusCode::CREATED);
        let asked = created.1 .0.data;
        assert_eq!(asked.question, "Is this true to size?");
        assert_eq!(asked.answer, None, "new question has no answer");
        // Asker recorded (migration 020).
        let asker: Option<String> =
            sqlx::query_scalar("SELECT user_id FROM product_qa WHERE id = ?")
                .bind(&asked.id)
                .fetch_one(&st.pool)
                .await
                .unwrap();
        assert_eq!(asker.as_deref(), Some("u-buyer"));
        // The GET list shows it, unanswered.
        let qa = list_product_qa(
            State(st.clone()),
            Path("f9204".into()),
            Query(Pagination::default()),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(qa.total, 1);
        assert_eq!(qa.items.len(), 1);
        assert_eq!(qa.items[0].id, asked.id);
        assert_eq!(qa.items[0].answer, None);
        // Empty / whitespace-only question is a 400.
        let err = create_product_qa(
            State(st.clone()),
            Path("f9204".into()),
            buyer(),
            Json(CreateProductQa {
                question: "   ".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        // Over the 1000-character cap is a 400.
        let err = create_product_qa(
            State(st.clone()),
            Path("f9204".into()),
            buyer(),
            Json(CreateProductQa {
                question: "x".repeat(MAX_QA_QUESTION_CHARS + 1),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        // Unknown product is a 404, not a stored orphan.
        let err = create_product_qa(
            State(st.clone()),
            Path("missing".into()),
            buyer(),
            Json(CreateProductQa {
                question: "Hello?".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn qa_ask_notifies_store_owner() {
        // Loop 9 K1 (stretch): asking a question notifies the store
        // owner (kind "question") via the same best-effort `notify`
        // pattern as the Loop 3 order-placed seller notification.
        // Uses the second fixture buyer so the per-user QA rate-limit
        // key does not collide with `qa_ask_posts_and_lists_*`.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES ('u-seller', 's@t.test', 'x', 'Seller One', 'seller')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE stores SET owner_user_id = 'u-seller' WHERE id = 'urban'")
            .execute(&pool)
            .await
            .unwrap();
        let st = state(pool);
        let other = AuthUser {
            user_id: "u-other".into(),
            email: "o@t.test".into(),
            role: "buyer".into(),
        };
        let created = create_product_qa(
            State(st.clone()),
            Path("f9204".into()),
            other,
            Json(CreateProductQa {
                question: "Does it ship fast?".into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(created.0, StatusCode::CREATED);
        let notifs: Vec<(String, String)> =
            sqlx::query_as("SELECT kind, title FROM notifications WHERE user_id = 'u-seller'")
                .fetch_all(&st.pool)
                .await
                .unwrap();
        assert_eq!(notifs.len(), 1);
        assert_eq!(notifs[0].0, "question");
        assert!(
            notifs[0].1.contains("Puma Future Cat sneakers"),
            "title names the product: {}",
            notifs[0].1
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn review_patch_write_churn_cap_l19() {
        // Loop 19 (E8 §15): review PATCH (update + rating recompute)
        // draws on the shared 120/min per-user write-churn bucket;
        // the full allowance passes, the next is a clean 429 that
        // writes nothing, and a non-owner still gets 403 (ownership
        // is checked before the cap, so probing burns no quota).
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES ('u-be2-churn', 'be2churn@t.test', 'x', 'Churn', 'buyer')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO reviews (id, product_id, user_id, reviewer_name, rating, title, body) \
             VALUES ('r-be2-churn', 'f9204', 'u-be2-churn', NULL, 4, 'Good', 'Solid')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let st = state(pool.clone());
        let owner = AuthUser {
            user_id: "u-be2-churn".into(),
            email: "be2churn@t.test".into(),
            role: "buyer".into(),
        };
        let patch = |rating: i64| {
            update_review(
                State(st.clone()),
                Path("r-be2-churn".into()),
                owner.clone(),
                Json(UpdateReview {
                    rating: Some(rating),
                    title: None,
                    body: None,
                }),
            )
        };
        for _ in 0..crate::ratelimit::limits::WRITE_CHURN_PER_MIN {
            let _ = patch(4).await.unwrap();
        }
        let err = patch(1).await.unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        let rating: i64 = sqlx::query_scalar("SELECT rating FROM reviews WHERE id = 'r-be2-churn'")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(rating, 4, "blocked patch must not write");
        // Non-owner: still 403, not 429.
        let err = update_review(
            State(st.clone()),
            Path("r-be2-churn".into()),
            buyer(),
            Json(UpdateReview {
                rating: Some(1),
                title: None,
                body: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn review_create_duplicate_409_and_patch() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        seed_completed_order(&pool, "f9204").await;
        let st = state(pool);
        let created = create_review(
            State(st.clone()),
            Path("f9204".into()),
            buyer(),
            Json(CreateReview {
                rating: 4,
                title: Some("Good".into()),
                body: "Solid shoes".into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(created.0, StatusCode::CREATED);
        let review = created.1 .0.data;
        assert_eq!(review.reviewer_name, "Buyer One");
        assert!(
            review.verified_purchase,
            "buyer with a completed order gets the verified marker"
        );
        // Sample summary reflects the reviews table only (seeded 5 + new
        // 4 = 4.5, count 2) — and, since Loop 12 P2, the catalogue
        // figures now match it (f9204's seeded 4.0 / 0 is replaced by
        // the live 4.5 / 2).
        let detail = get_product(State(st.clone()), Path("f9204".into()), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        assert!((detail.product.rating - 4.5).abs() < 1e-9);
        assert_eq!(detail.product.reviews_count, 2);
        assert_eq!(detail.sample_review_summary.total, 2);
        assert!((detail.sample_review_summary.avg_rating - 4.5).abs() < 1e-9);
        assert_eq!(detail.sample_review_summary.histogram.five, 1);
        assert_eq!(detail.sample_review_summary.histogram.four, 1);
        // Second POST by same user -> 409 suggesting PATCH.
        let err = create_review(
            State(st.clone()),
            Path("f9204".into()),
            buyer(),
            Json(CreateReview {
                rating: 5,
                title: None,
                body: "Again".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
        assert!(err.to_string().contains("PATCH"));
        // PATCH by owner works; PATCH by another user is 403.
        let updated = update_review(
            State(st.clone()),
            Path(review.id.clone()),
            buyer(),
            Json(UpdateReview {
                rating: Some(5),
                title: None,
                body: None,
            }),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(updated.rating, 5);
        let other = AuthUser {
            user_id: "u-other".into(),
            email: "o@t.test".into(),
            role: "buyer".into(),
        };
        let err = update_review(
            State(st.clone()),
            Path(review.id.clone()),
            other.clone(),
            Json(UpdateReview {
                rating: Some(1),
                title: None,
                body: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)));
        // Helpful increments once per user (B2-14); a repeat vote 409s.
        let h = mark_helpful(State(st.clone()), Path(review.id.clone()), buyer())
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(h.helpful, 1);
        let err = mark_helpful(State(st.clone()), Path(review.id.clone()), buyer())
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
        // A different user can still vote: count goes to 2.
        let h = mark_helpful(State(st.clone()), Path(review.id.clone()), other)
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(h.helpful, 2);
        // Invalid rating is a 400.
        let err = create_review(
            State(st.clone()),
            Path("f53759".into()),
            buyer(),
            Json(CreateReview {
                rating: 6,
                title: None,
                body: "x".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn review_post_recomputes_catalogue_rating() {
        // Loop 12 P2 (reverses B2-02): posting a genuine review
        // recomputes the catalogue rating/count from the reviews
        // table, so tiles match the PDP's live figures. The fixture
        // product x1055 carries catalogue rating 5.0 / 237 (the old
        // B2-02 case) plus 2 seeded sample reviews; a new 4★ review
        // makes the live mean (5+5+4)/3 and count 3.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        seed_completed_order(&pool, "x1055").await;
        let st = state(pool);
        let created = create_review(
            State(st.clone()),
            Path("x1055".into()),
            buyer(),
            Json(CreateReview {
                rating: 4,
                title: Some("Good".into()),
                body: "Solid mug".into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(created.0, StatusCode::CREATED);
        let detail = get_product(State(st.clone()), Path("x1055".into()), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(
            detail.product.reviews_count, 3,
            "count is the live review count"
        );
        assert!(
            (detail.product.rating - 14.0 / 3.0).abs() < 1e-9,
            "catalogue rating is the live mean, got {}",
            detail.product.rating
        );
        assert_eq!(detail.sample_review_summary.total, 3);
        assert!((detail.sample_review_summary.avg_rating - 14.0 / 3.0).abs() < 1e-9);
        // Editing the review's stars recomputes again (5+5+5)/3 = 5.0.
        let updated = update_review(
            State(st.clone()),
            Path(created.1.data.id.clone()),
            buyer(),
            Json(UpdateReview {
                rating: Some(5),
                title: None,
                body: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(updated.0.data.rating, 5);
        let detail = get_product(State(st.clone()), Path("x1055".into()), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(detail.product.reviews_count, 3);
        assert!((detail.product.rating - 5.0).abs() < 1e-9);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn deleted_and_draft_products_hidden() {
        // B2-01: soft-deleted / draft products vanish from list, detail,
        // related, and department counts.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        sqlx::query("UPDATE products SET deleted = 1, status = 'draft' WHERE id = 'x1'")
            .execute(&st.pool)
            .await
            .unwrap();
        let mut q = list_q();
        q.q = Some("coaster".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 0, "deleted product must not be listed");
        let err = get_product(State(st.clone()), Path("x1".into()), Query(vec![]))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        let depts = list_departments(State(st.clone()), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        let home = depts.iter().find(|d| d.id == "home").expect("home dept");
        let tableware = home
            .subcategories
            .iter()
            .find(|s| s.name == "Tableware")
            .unwrap();
        assert_eq!(
            tableware.product_count, 1,
            "only x1055 still counts in Tableware"
        );
        // x1 was x1055's only same-sub sibling: related is now empty.
        let rel = related_products(State(st.clone()), Path("x1055".into()), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        assert!(rel.is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn sub_filter_scoped_to_parent_department() {
        // B2-13: `sub` given as an id is scoped to its parent
        // department, so combining it with a different department
        // yields nothing instead of leaking across departments.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        let mut q = list_q();
        q.sub = Some("footwear-sneakers".into());
        q.category = Some("men".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 0, "Sneakers belong to footwear, not men");
        let mut q = list_q();
        q.sub = Some("footwear-sneakers".into());
        let page = list_products(State(st.clone()), Query(q), Query(vec![]))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "f9204");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn sub_filter_matches_id_stored_rows_and_counts_them() {
        // Seller-created rows store the subcategory ID verbatim
        // ("footwear-sneakers") while catalogue rows store the name
        // ("Sneakers"): both forms must match, in the list and in the
        // department counts.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        sqlx::query(
            "INSERT INTO products (id, store_id, category, sub, name, description, price, original, discount, rating, reviews_count, sold, stock, brand, choice, free_shipping, image_path, created_at) \
             VALUES ('f-id', 'urban', 'footwear', 'footwear-sneakers', 'ID-stored sneaker', 'd', 1000, 1000, 0, 4.0, 0, 1, 10, 'Puma', 0, 0, '/img.webp', '2026-01-01')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let st = state(pool);
        for sub in ["Sneakers", "footwear-sneakers"] {
            let mut q = list_q();
            q.sub = Some(sub.into());
            let page = list_products(State(st.clone()), Query(q), Query(vec![]))
                .await
                .unwrap()
                .0;
            assert_eq!(page.total, 2, "sub={sub} must find both stored forms");
            let ids: Vec<&str> = page.items.iter().map(|p| p.id.as_str()).collect();
            assert!(ids.contains(&"f9204") && ids.contains(&"f-id"));
        }
        let dept = get_department(State(st.clone()), Path("footwear".into()), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        let sneakers = dept
            .subcategories
            .iter()
            .find(|s| s.name == "Sneakers")
            .unwrap();
        assert_eq!(
            sneakers.product_count, 2,
            "department count must include id-stored rows"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn review_requires_completed_order_and_marks_verified() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool.clone());
        // No order at all: 403.
        let err = create_review(
            State(st.clone()),
            Path("f9204".into()),
            buyer(),
            Json(CreateReview {
                rating: 5,
                title: None,
                body: "Great".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)));
        // A merely placed order does not qualify either.
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
             VALUES ('o-placed', 'u-buyer', 'urban', 'NK-placed', 'placed', 100, 100)",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES ('oi-placed', 'o-placed', 'f9204', 'item', 100, 1, 100)",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let err = create_review(
            State(st.clone()),
            Path("f9204".into()),
            buyer(),
            Json(CreateReview {
                rating: 5,
                title: None,
                body: "Great".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)));
        // After a completed order: 201 with the verified marker, and
        // the list shows it too.
        seed_completed_order(&pool, "f9204").await;
        let created = create_review(
            State(st.clone()),
            Path("f9204".into()),
            buyer(),
            Json(CreateReview {
                rating: 5,
                title: None,
                body: "Great".into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(created.0, StatusCode::CREATED);
        assert!(created.1 .0.data.verified_purchase);
        // Loop 4, F4: the first submitted review pays +5 coins once,
        // keyed to the review id — no second grant for the same review.
        let grants: Vec<(i64, String)> = sqlx::query_as(
            "SELECT delta, reason FROM coins_ledger WHERE user_id = 'u-buyer' AND reason = 'review'",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(grants.len(), 1);
        assert_eq!(grants[0], (5, "review".to_string()));
        let listed = list_reviews(
            State(st.clone()),
            Path("f9204".into()),
            Query(Pagination::default()),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0;
        let mine = listed
            .items
            .iter()
            .find(|r| r.user_id.as_deref() == Some("u-buyer"))
            .unwrap();
        assert!(mine.verified_purchase);
        // Seeded anonymous reviews are never verified.
        assert!(listed
            .items
            .iter()
            .all(|r| r.user_id.is_some() || !r.verified_purchase));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn attr_filter_matches_only_matching_products() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        sqlx::query(
            "INSERT INTO product_attributes (product_id, key, value) VALUES \
             ('f9204', 'Color', 'Red'), ('f53759', 'Color', 'Blue')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let st = state(pool);
        let attr = |v: &str| vec![("attr_Color".to_string(), v.to_string())];
        let page = list_products(State(st.clone()), Query(list_q()), Query(attr("Red")))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "f9204");
        let page = list_products(State(st.clone()), Query(list_q()), Query(attr("Blue")))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "f53759");
        let page = list_products(State(st.clone()), Query(list_q()), Query(attr("Green")))
            .await
            .unwrap()
            .0;
        assert_eq!(page.total, 0, "no product is Green");
        // Case-insensitive key and value.
        let page = list_products(
            State(st.clone()),
            Query(list_q()),
            Query(vec![("attr_color".to_string(), "red".to_string())]),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "f9204");
        // Loop 42: empty/blank attr value means ABSENT (uniform
        // empty-value behaviour, supersedes the Loop 38 400);
        // alongside a valid value for the same key, the valid
        // value still filters.
        for raw in [attr(""), attr(" ")] {
            let page = list_products(State(st.clone()), Query(list_q()), Query(raw))
                .await
                .unwrap()
                .0;
            assert_eq!(page.total, 4, "empty attr = unfiltered");
        }
        let page = list_products(
            State(st.clone()),
            Query(list_q()),
            Query(vec![
                ("attr_Color".to_string(), "Red".to_string()),
                ("attr_Color".to_string(), "".to_string()),
            ]),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "f9204");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn store_detail_honors_sort_param() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        // Default: best_match (sold DESC) → f9204 first.
        let detail = get_store(
            State(st.clone()),
            Path("urban".into()),
            Query(Pagination::default()),
            Query(StoreDetailQuery::default()),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(detail.products.items[0].id, "f9204");
        // price_asc: cheapest first (x1 at ৳999).
        let detail = get_store(
            State(st.clone()),
            Path("urban".into()),
            Query(Pagination::default()),
            Query(StoreDetailQuery {
                sort: Some("price_asc".into()),
            }),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(detail.products.items[0].id, "x1");
        assert_eq!(detail.products.items[0].price, 999);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn store_feedback_aggregation_and_new_fields() {
        // Slice B4 (PK-G2): store detail carries live feedback computed
        // from real per-product reviews, plus tier/since/country which
        // are NULL for existing stores (never invented).
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        // Seeded sample review on f9204 (5★) + one real 3★ review.
        sqlx::query(
            "INSERT INTO reviews (id, product_id, user_id, reviewer_name, rating, title, body, created_at) \
             VALUES ('r-real', 'f9204', 'u-buyer', NULL, 3, 'OK', 'Average', '2026-11-28')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let detail = get_store(
            State(st.clone()),
            Path("urban".into()),
            Query(Pagination::default()),
            Query(StoreDetailQuery::default()),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(detail.tier, None);
        // Council Loop 1 (S-BE-4): `since` is the explicit column
        // else the year the store was created on Nook — the fixture
        // store has no explicit `since`, so it derives the current
        // year from `created_at`. City/specialties stay NULL here:
        // the fixture store has no address or categories.
        let this_year: i64 = chrono::Utc::now().format("%Y").to_string().parse().unwrap();
        assert_eq!(detail.since, Some(this_year));
        assert_eq!(detail.country, None);
        assert_eq!(detail.city, None);
        assert_eq!(detail.specialties, None);
        assert_eq!(detail.follow_count, 0);
        let fb = detail.feedback;
        // Reviews on f9204 only (x1055's 2 seeded 5★ reviews are also
        // urban products, so total = 4: 5,5,5,3).
        assert_eq!(fb.total_feedback, 4);
        assert_eq!(fb.positive, 3);
        assert_eq!(fb.neutral, 1);
        assert_eq!(fb.negative, 0);
        assert!((fb.positive_pct.unwrap() - 75.0).abs() < 1e-9);
        assert!((fb.avg_rating.unwrap() - 4.5).abs() < 1e-9);
        // DSR dimensions have no source data: honestly "not rated".
        assert_eq!(fb.dsr.items_as_described.score, None);
        assert_eq!(fb.dsr.items_as_described.status, "not rated");
        assert_eq!(fb.dsr.communication.status, "not rated");
        assert_eq!(fb.dsr.shipping_speed.status, "not rated");
        // Feedback-history list: newest first, all 4 rows.
        let page = list_store_feedback(
            State(st.clone()),
            Path("urban".into()),
            Query(Pagination::default()),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(page.total, 4);
        assert_eq!(page.items[0].rating, 3);
        assert_eq!(page.items[0].product_id, "f9204");
        // Standalone summary endpoint agrees.
        let summary =
            get_store_feedback_summary(State(st.clone()), Path("urban".into()), Query(vec![]))
                .await
                .unwrap()
                .0
                .data;
        assert_eq!(summary.total_feedback, 4);
        // A store with no reviews: zeros + nulls, not invented numbers.
        sqlx::query(
            "INSERT INTO stores (id, name, slug, status, rating, followers) \
             VALUES ('empty-co', 'Empty Co.', 'empty-co', 'active', NULL, 0)",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let summary =
            get_store_feedback_summary(State(st.clone()), Path("empty-co".into()), Query(vec![]))
                .await
                .unwrap()
                .0
                .data;
        assert_eq!(summary.total_feedback, 0);
        assert_eq!(summary.avg_rating, None);
        assert_eq!(summary.positive_pct, None);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn store_list_and_detail_carry_city_specialties_since() {
        // Council Loop 1 (S-BE-4): public store payload carries the
        // real city (from `stores.address`), enrolled department
        // names (`specialties`), and `since` (explicit column, else
        // the join year from `created_at`). Nothing invented: a store
        // with no address/categories reads null for those fields.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        sqlx::query(
            "INSERT INTO stores (id, name, slug, status, rating, followers, address, categories, since) \
             VALUES ('meta-co', 'Meta Co.', 'meta-co', 'active', NULL, 0, 'Chattogram', '[\"footwear\",\"home\"]', 2019)",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let page = list_stores(
            State(st.clone()),
            Query(Pagination::default()),
            Query(StoreListQuery::default()),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0;
        let meta = page
            .items
            .iter()
            .find(|s| s.id == "meta-co")
            .expect("meta-co listed");
        assert_eq!(meta.city.as_deref(), Some("Chattogram"));
        assert_eq!(meta.since, Some(2019));
        let specs = meta.specialties.clone().unwrap();
        assert!(specs.contains("Shoes & Footwear"), "specialties: {specs}");
        assert!(specs.contains("Home & Kitchen"), "specialties: {specs}");
        // Fixture store: no address/categories → nulls; since derives
        // the current year from created_at.
        let urban = page.items.iter().find(|s| s.id == "urban").unwrap();
        assert_eq!(urban.city, None);
        assert_eq!(urban.specialties, None);
        let this_year: i64 = chrono::Utc::now().format("%Y").to_string().parse().unwrap();
        assert_eq!(urban.since, Some(this_year));
        // Detail endpoint agrees.
        let detail = get_store(
            State(st.clone()),
            Path("meta-co".into()),
            Query(Pagination::default()),
            Query(StoreDetailQuery::default()),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(detail.city.as_deref(), Some("Chattogram"));
        assert_eq!(detail.since, Some(2019));
        assert_eq!(detail.specialties, meta.specialties);
        // Loop 52 (E7 P3-4): a full street address stored in
        // `address` publishes as city only, and `followers`
        // equals the live `follow_count` (legacy column 0 vs
        // one real follow) in list AND detail. Stored row is
        // never rewritten (output sanitization only).
        sqlx::query(
            "INSERT INTO stores (id, name, slug, status, rating, followers, address) \
             VALUES ('leak-co', 'Leak Co.', 'leak-co', 'active', NULL, 0, 'House 3, Road 3, Gulshan, Dhaka, Bangladesh')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO store_follows (user_id, store_id) VALUES ('u-buyer', 'leak-co')")
            .execute(&st.pool)
            .await
            .unwrap();
        let page = list_stores(
            State(st.clone()),
            Query(Pagination::default()),
            Query(StoreListQuery::default()),
            Query(vec![("utm_source".into(), "facebook".into())]),
        )
        .await
        .unwrap()
        .0;
        let leak = page.items.iter().find(|s| s.id == "leak-co").unwrap();
        assert_eq!(leak.city.as_deref(), Some("Dhaka"));
        assert_eq!((leak.followers, leak.follow_count), (1, 1));
        let detail = get_store(
            State(st.clone()),
            Path("leak-co".into()),
            Query(Pagination::default()),
            Query(StoreDetailQuery::default()),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(detail.city.as_deref(), Some("Dhaka"));
        assert_eq!((detail.followers, detail.follow_count), (1, 1));
        let stored: String = sqlx::query_scalar("SELECT address FROM stores WHERE id = 'leak-co'")
            .fetch_one(&st.pool)
            .await
            .unwrap();
        assert_eq!(stored, "House 3, Road 3, Gulshan, Dhaka, Bangladesh");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn pending_store_hidden_from_public_endpoints() {
        // B2-11: pending stores are not listed and their detail 404s.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        sqlx::query(
            "INSERT INTO stores (id, name, slug, status, rating, followers) \
             VALUES ('pending-co', 'Pending Co.', 'pending-co', 'pending', NULL, 0)",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let page = list_stores(
            State(st.clone()),
            Query(Pagination::default()),
            Query(StoreListQuery::default()),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(page.total, 1, "only the active store is listed");
        assert_eq!(page.items[0].id, "urban");
        let err = get_store(
            State(st.clone()),
            Path("pending-co".into()),
            Query(Pagination::default()),
            Query(StoreDetailQuery::default()),
            Query(vec![]),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Council Loop 7, E2-P3-1: the PDP serves each variant's stock
    /// capped at the product stock — the purchasable quantity is
    /// `min(variant, product)` (cart `available_stock()`, checkout
    /// guards), so the live washing-machine case (product 5, variant
    /// 37) must serve 5, not 37. Variants at or below the product
    /// stock are served unchanged.
    #[tokio::test]
    async fn detail_variant_stock_clamped_to_product_stock_l7() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        // f9204 has product stock 10 (fixture): one variant above it,
        // one below, one exactly at it.
        for (id, name, stock) in [
            ("v-over", "Over", 37i64),
            ("v-under", "Under", 3i64),
            ("v-exact", "Exact", 10i64),
        ] {
            sqlx::query(
                "INSERT INTO product_variants (id, product_id, name, price_delta, stock) \
                 VALUES (?, 'f9204', ?, 0, ?)",
            )
            .bind(id)
            .bind(name)
            .bind(stock)
            .execute(&st.pool)
            .await
            .unwrap();
        }
        let detail = get_product(State(st.clone()), Path("f9204".into()), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(detail.product.stock, 10);
        let by_name = |n: &str| {
            detail
                .variants
                .iter()
                .find(|v| v.name == n)
                .unwrap_or_else(|| panic!("variant {n} missing"))
                .stock
        };
        assert_eq!(by_name("Over"), 10, "37 must clamp to the product stock 10");
        assert_eq!(by_name("Under"), 3, "3 stays 3");
        assert_eq!(by_name("Exact"), 10, "10 stays 10");
        // A product with no variants is unaffected.
        let detail = get_product(State(st.clone()), Path("f53759".into()), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        assert!(detail.variants.is_empty());
        assert_eq!(detail.product.stock, 10);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Council Loop 7, E8-P2: `GET /api/v1/stores/:id/products`
    /// already accepts `q=` (via `ProductListQuery`, same filters as
    /// the global list) — this test locks the contract in: the search
    /// is scoped to the store, honours paging, and a no-match query
    /// is an honest empty page, not an error.
    #[tokio::test]
    async fn store_products_search_is_store_scoped_l7() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        // A second store with its own Puma product: a store-scoped
        // search on 'urban' must never leak it in.
        sqlx::query(
            "INSERT INTO stores (id, name, slug, status, rating, followers) \
             VALUES ('other', 'Other Store', 'other', 'active', 4.0, 0)",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO products (id, store_id, category, sub, name, description, price, original, discount, rating, reviews_count, sold, stock, brand, choice, free_shipping, bundle_qty, bundle_unit, image_path, created_at) VALUES ('o1', 'other', 'footwear', 'Sneakers', 'Puma other-store shoe', 'd', 1000, 1000, 0, 4.0, 0, 5, 10, 'Puma', 0, 0, NULL, NULL, '/img.webp', '2026-01-01')",
        )
        .execute(&st.pool)
        .await
        .unwrap();

        // q=puma on 'urban': both fixture Pumas, not the other store's.
        let mut q = list_q();
        q.q = Some("puma".into());
        let page = list_store_products(
            State(st.clone()),
            Path("urban".into()),
            Query(q),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(page.total, 2);
        assert!(page.items.iter().all(|p| p.store_id == "urban"));
        assert!(page.items.iter().any(|p| p.id == "f9204"));
        assert!(page.items.iter().any(|p| p.id == "f53759"));

        // Same query on the other store finds only its own product.
        let mut q = list_q();
        q.q = Some("puma".into());
        let page = list_store_products(
            State(st.clone()),
            Path("other".into()),
            Query(q),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "o1");

        // Paging honours the scoped total (2 Pumas, 1 per page).
        let mut q = list_q();
        q.q = Some("puma".into());
        q.page = 2;
        q.per_page = Some(1);
        let page = list_store_products(
            State(st.clone()),
            Path("urban".into()),
            Query(q),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(page.total, 2);
        assert_eq!(page.total_pages, 2);
        assert_eq!(page.items.len(), 1);

        // No-match query: honest empty page, not an error.
        let mut q = list_q();
        q.q = Some("zzzznomatch".into());
        let page = list_store_products(
            State(st.clone()),
            Path("urban".into()),
            Query(q),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(page.total, 0);
        assert_eq!(page.total_pages, 0);
        assert!(page.items.is_empty());

        // Unknown store still 404s, even with a query.
        let mut q = list_q();
        q.q = Some("puma".into());
        let err = list_store_products(
            State(st.clone()),
            Path("no-such-store".into()),
            Query(q),
            Query(vec![]),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn parallel_create_review_posts_and_pays_once() {
        // Loop 14 P2 (BE-2): parallel double-submit of the same review.
        // The duplicate check used to run only BEFORE a deferred
        // transaction, so every racer passed it and the losers were
        // stopped only by the table's UNIQUE(product_id, user_id)
        // (migration 003) — a generic 409 with no PATCH hint, and a
        // possible BUSY_SNAPSHOT 500 under load. Exactly one racer may
        // win, exactly one review row and one +5 coin grant may land,
        // and every loser must get the same 409 (with the PATCH hint)
        // a sequential duplicate gets.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        // Own user: the review rate bucket is process-global per user
        // id, so reusing 'u-buyer' could trip REVIEW_PER_MIN when the
        // full suite runs tests in parallel.
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES ('u-parallel-review', 'p@t.test', 'x', 'Parallel Buyer', 'buyer')",
        )
        .execute(&pool)
        .await
        .unwrap();
        // Verified inbox, or the review-coin grant is skipped (P1-15).
        sqlx::query(
            "INSERT INTO user_email_verification (user_id, email, verified_at, method) \
             VALUES ('u-parallel-review', 'p@t.test', datetime('now'), 'email_token')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
             VALUES ('o-parallel', 'u-parallel-review', 'urban', 'NK-parallel', 'completed', 100, 100)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES ('oi-parallel', 'o-parallel', 'f9204', 'item', 100, 1, 100)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let st = state(pool.clone());

        let mut handles = Vec::new();
        for _ in 0..8 {
            let st = st.clone();
            handles.push(tokio::spawn(async move {
                create_review(
                    State(st),
                    Path("f9204".into()),
                    AuthUser {
                        user_id: "u-parallel-review".into(),
                        email: "p@t.test".into(),
                        role: "buyer".into(),
                    },
                    Json(CreateReview {
                        rating: 5,
                        title: Some("Great".into()),
                        body: "Solid shoes".into(),
                    }),
                )
                .await
            }));
        }
        let mut wins = 0;
        let mut loser_msgs = Vec::new();
        for h in handles {
            match h.await.expect("create_review task panicked") {
                Ok(created) => {
                    wins += 1;
                    assert_eq!(created.0, StatusCode::CREATED);
                }
                Err(e) => loser_msgs.push(format!("{e:?}")),
            }
        }
        assert_eq!(
            wins, 1,
            "exactly one parallel review may win, losers: {loser_msgs:?}"
        );
        let reviews: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM reviews \
             WHERE product_id = 'f9204' AND user_id = 'u-parallel-review'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(reviews, 1, "exactly one review row may land");
        let grants: Vec<i64> = sqlx::query_scalar(
            "SELECT delta FROM coins_ledger \
             WHERE user_id = 'u-parallel-review' AND reason = 'review'",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(grants, vec![5], "exactly one +5 coin grant may land");
        assert_eq!(loser_msgs.len(), 7);
        assert!(
            loser_msgs
                .iter()
                .all(|m| m.contains("Conflict") && m.contains("PATCH")),
            "losers must get the duplicate-review 409 with the PATCH hint, got: {loser_msgs:?}"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn loop50_param_contract() {
        // Loop 50 (E7 P3-1 + P3-3): control chars stripped from
        // text params; per_page wins over limit; empty = absent.
        // Pure cleaning shape first.
        assert_eq!(strip_control_chars("\u{0}shoe"), "shoe");
        assert_eq!(strip_control_chars("shoe\u{0}black"), "shoeblack");
        assert_eq!(strip_control_chars("a\tb\nc\u{7f}d\u{85}e"), "a b cde");
        assert_eq!(
            clean_text_param(&Some("\u{0}shoe".into())).as_deref(),
            Some("shoe")
        );
        // Control-only stays present (fail-closed), empty absent.
        assert_eq!(
            clean_text_param(&Some("\u{0}".into())).as_deref(),
            Some("\u{0}")
        );
        assert_eq!(clean_text_param(&Some("".into())), None);
        assert_eq!(clean_text_param(&Some("  ".into())), None);
        assert_eq!(clean_text_param(&None), None);
        // Precedence: explicit per_page wins, limit alias only
        // when per_page absent, else default 20.
        let mut q = ProductListQuery::default();
        assert_eq!(q.pagination().per_page, 20);
        q.limit = Some(5);
        assert_eq!(q.pagination().per_page, 5);
        q.per_page = Some(2);
        assert_eq!(q.pagination().per_page, 2);
        // Empty numeric values deserialize as absent (uniform
        // with sort=/department=); invalid present values error.
        let q: ProductListQuery = serde_json::from_str(
            r#"{"page":"","per_page":"","limit":5,"min_price":"","rating":""}"#,
        )
        .unwrap();
        assert_eq!((q.page, q.pagination().per_page), (1, 5));
        assert_eq!((q.min_price, q.rating), (None, None));
        let q: ProductListQuery = serde_json::from_str(r#"{"per_page":2,"limit":5}"#).unwrap();
        assert_eq!(q.pagination().per_page, 2);
        for json in [
            r#"{"page":0}"#,
            r#"{"per_page":0}"#,
            r#"{"limit":0}"#,
            r#"{"min_price":"abc"}"#,
            r#"{"rating":"abc"}"#,
        ] {
            assert!(
                serde_json::from_str::<ProductListQuery>(json).is_err(),
                "{json}"
            );
        }

        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        for (id, name) in [
            ("blkshoe50", "Mens Black Leather Shoes"),
            ("brnshoe50", "Mens Brown Leather Shoes"),
        ] {
            sqlx::query(
                "INSERT INTO products (id, store_id, category, sub, name, description, price, original, discount, rating, reviews_count, sold, stock, brand, choice, free_shipping, bundle_qty, bundle_unit, image_path, created_at) VALUES (?, 'urban', 'footwear', 'Sneakers', ?, 'leather shoes', 1000, 1000, 0, 4.0, 0, 5, 10, 'Nook Choice', 0, 0, NULL, NULL, '/img.webp', '2026-01-01')",
            )
            .bind(id).bind(name)
            .execute(&pool).await.unwrap();
        }
        let st = state(pool);
        let list = |query: ProductListQuery| {
            let st = st.clone();
            async move { list_products(State(st), Query(query), Query(vec![])).await }
        };
        let total_for = |q: &str| {
            let st = st.clone();
            let q = q.to_string();
            async move {
                let mut query = list_q();
                query.per_page = Some(100);
                query.q = Some(q);
                list_products(State(st), Query(query), Query(vec![]))
                    .await
                    .unwrap()
                    .0
                    .total
            }
        };
        // `%00shoe` = `shoe`, never the whole catalogue.
        let shoe = total_for("shoe").await;
        assert!(shoe > 0);
        assert_eq!(total_for("\u{0}shoe").await, shoe);
        assert_eq!(total_for("sh\u{1}oe").await, shoe);
        assert_eq!(
            total_for("shoe\u{0}black").await,
            total_for("shoeblack").await
        );
        // Control-only q matches nothing, never widens.
        assert_eq!(total_for("\u{0}").await, 0);
        // Operators/synonyms intact through the cleaning path.
        assert!(total_for("shoe -black").await < shoe);
        assert_eq!(
            total_for("\u{0}trainers").await,
            total_for("sneakers").await
        );
        // Other text params on the same path: department/brand/
        // sort strip controls; control-only department matches
        // nothing; control-only sort is the unknown-sort 400.
        let mut query = list_q();
        query.department = Some("\u{0}men".into());
        let dept_total = list(query).await.unwrap().0.total;
        let mut query = list_q();
        query.department = Some("men".into());
        assert_eq!(dept_total, list(query).await.unwrap().0.total);
        assert!(dept_total > 0);
        let mut query = list_q();
        query.department = Some("\u{0}".into());
        assert_eq!(list(query).await.unwrap().0.total, 0);
        let mut query = list_q();
        query.sort = Some("\u{0}price_asc".into());
        assert!(list(query).await.is_ok());
        let mut query = list_q();
        query.sort = Some("\u{0}".into());
        assert!(matches!(
            list(query).await.unwrap_err(),
            ApiError::BadRequest(_)
        ));
        // Empty sort/department/page-shape values = absent.
        let mut query = list_q();
        query.sort = Some("".into());
        query.department = Some("".into());
        let all = list(query).await.unwrap().0.total;
        assert_eq!(all, list(list_q()).await.unwrap().0.total);
        // Suggestions strip controls too.
        let sugg = |q: &str| {
            let st = st.clone();
            let q = q.to_string();
            async move {
                search_suggestions(
                    State(st),
                    Query(SuggestionsQuery { q: Some(q) }),
                    Query(vec![]),
                )
                .await
                .unwrap()
                .0
                .data
                .len()
            }
        };
        assert_eq!(sugg("\u{0}sh").await, sugg("sh").await);
        assert!(sugg("sh").await > 0);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn own_store_order_never_qualifies_review_or_verified() {
        // Wash: store owner buying own product (completed) cannot
        // review it, and a legacy own-store review row does not
        // read as verified_purchase.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES ('u-owner', 'owner@t.test', 'x', 'Owner', 'seller')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE stores SET owner_user_id = 'u-owner' WHERE id = 'urban'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
             VALUES ('o-own', 'u-owner', 'urban', 'NK-OWN', 'completed', 100, 100)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES ('oi-own', 'o-own', 'f9204', 'item', 100, 1, 100)",
        ).execute(&pool).await.unwrap();
        let st = state(pool.clone());
        let owner = AuthUser {
            user_id: "u-owner".into(),
            email: "owner@t.test".into(),
            role: "seller".into(),
        };
        let err = create_review(
            State(st.clone()),
            Path("f9204".into()),
            owner,
            Json(CreateReview {
                rating: 5,
                title: None,
                body: "Mine is great".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        sqlx::query(
            "INSERT INTO reviews (id, product_id, user_id, reviewer_name, rating, title, body) \
             VALUES ('r-own', 'f9204', 'u-owner', 'Owner', 5, 't', 'b')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let row = review_row_or_404(&pool, "r-own").await.unwrap();
        assert!(
            !row.verified_purchase,
            "own-store order is not verified purchase"
        );
        std::fs::remove_dir_all(&dir).ok();
    }
}
