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
use crate::models::{ApiResponse, Paginated, Pagination};
use crate::ratelimit::{check_rate, check_write_churn, limits::QA_PER_MIN, limits::REVIEW_PER_MIN};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/products", get(list_products))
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
    pub min_price: Option<i64>,
    pub max_price: Option<i64>,
    pub min_rating: Option<f64>,
    /// `?rating=` alias for `min_rating` (same note): `?rating=4` means
    /// rating >= 4. `min_rating` wins when both are given.
    pub rating: Option<f64>,
    /// Accepts "true"/"1"/"yes" (case-insensitive).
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
    #[serde(default = "default_page")]
    pub page: u32,
    #[serde(default = "default_per_page")]
    pub per_page: u32,
    /// `?limit=` alias for `per_page` (FIX-B1): when present it wins
    /// over `per_page`, so `?limit=5` pages like `?per_page=5`.
    #[serde(default)]
    pub limit: Option<u32>,
}

fn default_page() -> u32 {
    1
}

fn default_per_page() -> u32 {
    20
}

impl ProductListQuery {
    fn pagination(&self) -> Pagination {
        Pagination {
            page: self.page,
            per_page: self.limit.unwrap_or(self.per_page),
        }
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

fn parse_bool(v: &Option<String>) -> bool {
    matches!(
        v.as_deref().map(str::to_ascii_lowercase).as_deref(),
        Some("true") | Some("1") | Some("yes")
    )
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
    ("পাঞ্জাবি", "panjabi"),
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
    ("চশমা", "glasses"),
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
    ("মোবাইল", "mobile"),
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
    ("চামড়া", "leather"),
    ("সুতি", "cotton"),
    ("সিল্ক", "silk"),
    ("জর্জেট", "georgette"),
    ("পুরুষ", "men"),
    ("মহিলা", "women"),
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
const BANGLA_PHRASES: &[(&str, &str)] = &[("কানের দুল", "earring"), ("কানেরদুল", "earring")];

/// Translate a query containing Bangla tokens to its Latin equivalent.
/// Returns `None` when nothing maps (the caller then searches the raw
/// query only). Phrases are replaced first, then each whitespace token
/// is looked up with surrounding ASCII punctuation trimmed. NOTE: the
/// lookup key must NOT filter with `is_alphanumeric` — Bangla nukta
/// (U+09BC) and vowel signs are combining marks, so that filter strips
/// them and "শাড়ি" would never match its map entry.
fn translate_bangla_query(q: &str) -> Option<String> {
    let mut out = q.to_string();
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
            match BANGLA_TO_LATIN.iter().find(|(bn, _)| *bn == key) {
                Some((_, latin)) => {
                    changed = true;
                    latin.to_string()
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

/// Every search term that can rank a row: the phrase patterns (raw
/// query + Latin translation) plus the individual translated tokens,
/// lowercased for the case-sensitive GLOB word match and deduped.
/// Latin queries yield exactly their own phrase, so their ranking
/// terms are unchanged.
fn search_terms(q: &str) -> Vec<String> {
    let mut terms: Vec<String> = Vec::new();
    for pat in search_patterns(q) {
        let t = pat.to_ascii_lowercase();
        if !t.is_empty() && !terms.contains(&t) {
            terms.push(t);
        }
    }
    if let Some(translated) = translate_bangla_query(q) {
        for tok in translated.split_whitespace() {
            let t = tok.to_ascii_lowercase();
            if !t.is_empty() && !terms.contains(&t) {
                terms.push(t);
            }
        }
    }
    terms
}

/// Push `(LOWER(<field>) GLOB ... OR ...)` — true when any term ends
/// a word in the field: the term is followed by a non-letter, by
/// end-of-string, or by a plural `s`/`es` then a non-letter/end.
/// "Dressing" does NOT word-match "dress" (followed by `i`);
/// "Nightdress", "Dresses" and "Dress Shoes" do. GLOB is
/// case-sensitive, so the field is LOWER()ed and the terms arrive
/// lowercased; `[^a-z]` is the word boundary (catalogue text is
/// Latin-script; SQLite LOWER is ASCII-only, matching the data).
fn push_field_word_match<'a>(qb: &mut QueryBuilder<'a, Sqlite>, field: &str, terms: &[String]) {
    qb.push("(");
    let mut first = true;
    for term in terms {
        let t = escape_glob(term);
        for suffix in ["", "s", "es"] {
            for tail in ["", "[^a-z]*"] {
                if !first {
                    qb.push(" OR ");
                }
                first = false;
                qb.push("LOWER(");
                qb.push(field);
                qb.push(") GLOB ");
                qb.push_bind(format!("*{t}{suffix}{tail}"));
            }
        }
    }
    qb.push(")");
}

/// Push `(<field> LIKE ... OR ...)` — true when any term appears
/// anywhere in the field (plain substring, the old match semantics).
fn push_field_substring_match<'a>(
    qb: &mut QueryBuilder<'a, Sqlite>,
    field: &str,
    terms: &[String],
) {
    qb.push("(");
    for (i, term) in terms.iter().enumerate() {
        if i > 0 {
            qb.push(" OR ");
        }
        qb.push(field);
        qb.push(" LIKE ");
        qb.push_bind(format!("%{}%", escape_like(term)));
        qb.push(" ESCAPE '\\'");
    }
    qb.push(")");
}

/// Push the Best-Match ORDER BY for a search query (Council Loop 1,
/// F13): a name word-match outranks a name substring-match
/// ("Dressing Table" is a substring, not a word, so the perfume
/// bottles drop below real dresses), a brand match outranks a
/// description-only match ("bridal shoes" in a perfume description
/// no longer beats real shoes), and within a tier the existing
/// sold×rating blend decides, then recency, then id. Only used when
/// the caller asked for best_match/featured WITH a query; explicit
/// sorts (price, ...) and unfiltered best_match keep their existing
/// ordering. A query that matches only via the token-wise branch
/// still ranks: its tokens are in `search_terms`, so a token that is
/// a word in the name lands in tier 0.
fn push_best_match_order<'a>(qb: &mut QueryBuilder<'a, Sqlite>, q: &str) {
    let terms = search_terms(q);
    if terms.is_empty() {
        qb.push("(p.sold * p.rating) DESC, p.created_at DESC, p.id ASC");
        return;
    }
    qb.push("CASE WHEN ");
    push_field_word_match(qb, "p.name", &terms);
    qb.push(" THEN 0 WHEN ");
    push_field_substring_match(qb, "p.name", &terms);
    qb.push(" THEN 1 WHEN ");
    push_field_substring_match(qb, "p.brand", &terms);
    qb.push(" THEN 2 ELSE 3 END, (p.sold * p.rating) DESC, p.created_at DESC, p.id ASC");
}

fn apply_filters<'a>(
    mut qb: QueryBuilder<'a, Sqlite>,
    f: &'a ListFilters,
) -> QueryBuilder<'a, Sqlite> {
    if let Some(q) = &f.q {
        // Loop 15 P2: a Bangla query also searches its Latin
        // translation (শাড়ি → saree) — each pattern is OR'd across
        // name/brand/description. Latin queries yield one pattern, so
        // their behaviour is unchanged.
        let patterns = search_patterns(q);
        // A multi-token Bangla translation also matches token-wise:
        // লাল শাড়ি → "red saree" must find "Red Cotton Saree", where
        // the words are not contiguous. Latin queries stay phrase-only.
        let translated_tokens: Vec<String> = translate_bangla_query(q)
            .map(|t| t.split_whitespace().map(str::to_string).collect())
            .unwrap_or_default();
        qb.push(" AND (");
        for (i, pat) in patterns.iter().enumerate() {
            if i > 0 {
                qb.push(" OR ");
            }
            let like = format!("%{}%", escape_like(pat));
            qb.push("(p.name LIKE ");
            qb.push_bind(like.clone());
            qb.push(" ESCAPE '\\' OR p.brand LIKE ");
            qb.push_bind(like.clone());
            qb.push(" ESCAPE '\\' OR p.description LIKE ");
            qb.push_bind(like);
            qb.push(" ESCAPE '\\')");
        }
        if translated_tokens.len() > 1 {
            qb.push(" OR (");
            for (i, tok) in translated_tokens.iter().enumerate() {
                if i > 0 {
                    qb.push(" AND ");
                }
                let like = format!("%{}%", escape_like(tok));
                qb.push("(p.name LIKE ");
                qb.push_bind(like.clone());
                qb.push(" ESCAPE '\\' OR p.brand LIKE ");
                qb.push_bind(like.clone());
                qb.push(" ESCAPE '\\' OR p.description LIKE ");
                qb.push_bind(like);
                qb.push(" ESCAPE '\\')");
            }
            qb.push(")");
        }
        qb.push(")");
    }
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
        qb.push(" AND EXISTS (SELECT 1 FROM product_attributes pa WHERE pa.product_id = p.id AND LOWER(pa.key) = LOWER(");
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
        qb.push("))");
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
    let category = q.category.clone().or(q.department.clone());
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
    let (sub_name, sub_parent, sub_ids) = match &q.sub {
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
    let store_id = match &q.store {
        Some(s) => {
            let id: Option<String> =
                sqlx::query_scalar("SELECT id FROM stores WHERE id = ? OR slug = ?")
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
        q: q.q
            .as_ref()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        category: dept_id,
        sub_name,
        sub_ids,
        sub_parent,
        brand: q.brand.clone(),
        store_id,
        min_price: q.min_price,
        max_price: q.max_price,
        // `?rating=` aliases `?min_rating=` (same Loop 3 note);
        // `min_rating` wins when both are given.
        min_rating: q.min_rating.or(q.rating),
        choice: parse_bool(&q.choice),
        free_shipping: parse_bool(&q.free_shipping),
        in_stock: parse_bool(&q.in_stock),
        sort: q.sort.clone().unwrap_or_else(|| "best_match".to_string()),
        attrs: attr_filters(raw_query),
    })
}

/// Group the raw `attr_<Key>=<value>` query params by key, in
/// first-seen order (repeated values for one key are kept: they are
/// OR'd in `apply_filters`). Non-`attr_` params and empty values are
/// ignored.
fn attr_filters(raw_query: &[(String, String)]) -> Vec<(String, Vec<String>)> {
    let mut out: Vec<(String, Vec<String>)> = Vec::new();
    for (k, v) in raw_query {
        let Some(key) = k.strip_prefix("attr_") else {
            continue;
        };
        let key = key.trim();
        let value = v.trim();
        if key.is_empty() || value.is_empty() {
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
    out
}

/// Public visibility predicate for products (round-2 fix B2-01):
/// soft-deleted (`deleted = 1`, set by seller DELETE) and non-active
/// (`status != 'active'`, e.g. drafts) products are never served by any
/// public endpoint. The seller side already filters its own lists the
/// same way; the public side must match.
const PUBLIC_PRODUCT: &str = "p.deleted = 0 AND p.status = 'active'";

async fn list_products_page(
    pool: &sqlx::SqlitePool,
    filters: &ListFilters,
    pagination: &Pagination,
) -> Result<Paginated<ProductSummary>> {
    let total: i64 = apply_filters(
        QueryBuilder::new(format!(
            "SELECT COUNT(*) FROM products p JOIN stores s ON s.id = p.store_id WHERE {PUBLIC_PRODUCT}"
        )),
        filters,
    )
    .build_query_scalar()
    .fetch_one(pool)
    .await?;
    let (page, per_page) = pagination.normalized();
    let mut qb = apply_filters(
        QueryBuilder::new(format!(
            "SELECT {PRODUCT_COLUMNS} FROM products p JOIN stores s ON s.id = p.store_id WHERE {PUBLIC_PRODUCT}"
        )),
        filters,
    );
    // Council Loop 1, F13: with a query, Best Match ranks by
    // relevance tier first (name word-match > name substring > brand >
    // description-only) instead of the bare sold×rating blend, which
    // let a description-only perfume outrank real shoes. Explicit
    // sorts and unfiltered Best Match keep their existing ordering.
    if filters.q.is_some() && matches!(filters.sort.as_str(), "best_match" | "featured") {
        qb.push(" ORDER BY ");
        push_best_match_order(&mut qb, filters.q.as_deref().unwrap());
    } else {
        qb.push(" ORDER BY ");
        qb.push(sort_sql(&filters.sort)?);
    }
    qb.push(" LIMIT ");
    qb.push_bind(per_page as i64);
    qb.push(" OFFSET ");
    qb.push_bind(((page - 1) * per_page) as i64);
    let rows: Vec<ProductRow> = qb.build_query_as().fetch_all(pool).await?;
    Ok(Paginated::new(
        rows.into_iter().map(ProductSummary::from).collect(),
        total.max(0) as u64,
        pagination,
    ))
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

// ---------------------------------------------------------------------------
// Product detail / related
// ---------------------------------------------------------------------------

async fn product_row_or_404(pool: &sqlx::SqlitePool, id: &str) -> Result<ProductRow> {
    sqlx::query_as::<_, ProductRow>(&format!(
        "SELECT {PRODUCT_COLUMNS} FROM products p JOIN stores s ON s.id = p.store_id WHERE {PUBLIC_PRODUCT} AND p.id = ?"
    ))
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
        "UPDATE products SET rating = COALESCE((SELECT AVG(rating) FROM reviews WHERE product_id = ?), 0), \
         reviews_count = (SELECT COUNT(*) FROM reviews WHERE product_id = ?) \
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
        "UPDATE products SET rating = COALESCE((SELECT AVG(rating) FROM reviews WHERE product_id = products.id), 0), \
         reviews_count = (SELECT COUNT(*) FROM reviews WHERE product_id = products.id) \
         WHERE reviews_count <> (SELECT COUNT(*) FROM reviews WHERE product_id = products.id) \
         OR rating <> COALESCE((SELECT AVG(rating) FROM reviews WHERE product_id = products.id), 0)",
    )
    .execute(pool)
    .await?;
    Ok(res.rows_affected())
}

async fn review_summary(pool: &sqlx::SqlitePool, product_id: &str) -> Result<ReviewSummary> {
    let rows = sqlx::query(
        "SELECT rating, COUNT(*) AS n FROM reviews WHERE product_id = ? GROUP BY rating",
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
) -> Result<Json<ApiResponse<ProductDetail>>> {
    let row = product_row_or_404(&state.pool, &id).await?;
    let summary = ProductSummary::from(row);
    let mut variants: Vec<ProductVariant> = sqlx::query_as(
        "SELECT id, name, price_delta, stock FROM product_variants \
         WHERE product_id = ? ORDER BY name",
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
        sqlx::query("SELECT id, name, slug, rating, followers FROM stores WHERE id = ?")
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
    // Coupons applicable to this product: its own product-scope coupons,
    // its store's store-scope coupons, and sitewide ones (active, unexpired).
    let coupons: Vec<ProductCoupon> = sqlx::query_as(
        "SELECT id, code, kind, percent, off, min_spend, scope, max_discount, expires_at \
         FROM product_coupons WHERE active = 1 \
         AND (expires_at IS NULL OR expires_at > datetime('now')) \
         AND ((scope = 'product' AND product_id = ?) \
           OR (scope = 'store' AND store_id = ?) \
           OR scope = 'sitewide') ORDER BY code",
    )
    .bind(&id)
    .bind(&summary.store_id)
    .fetch_all(&state.pool)
    .await?;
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
/// the read side). Returns an empty array when the product has no
/// Q&As — no fake questions are ever seeded. An unanswered row has
/// `answer: null`; the frontend renders it as "Awaiting an answer" —
/// there is still NO seller-answer endpoint (no seller reply flow
/// exists to wire), so no answer is ever invented.
async fn list_product_qa(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Vec<ProductQa>>>> {
    product_row_or_404(&state.pool, &id).await?;
    let items: Vec<ProductQa> = sqlx::query_as(
        "SELECT id, product_id, question, answer, created_at FROM product_qa \
         WHERE product_id = ? ORDER BY created_at ASC, id ASC",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(items)))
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
) -> Result<Json<ApiResponse<Vec<ProductSummary>>>> {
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
    qb.push_bind(&id);
    qb.push(" ORDER BY p.sold DESC, p.id ASC LIMIT 12");
    let rows: Vec<ProductRow> = qb.build_query_as().fetch_all(&state.pool).await?;
    Ok(Json(ApiResponse::new(
        rows.into_iter().map(ProductSummary::from).collect(),
    )))
}

// ---------------------------------------------------------------------------
// Departments
// ---------------------------------------------------------------------------

async fn department_with_subs(pool: &sqlx::SqlitePool, dept_id: &str) -> Result<Department> {
    let dept = sqlx::query("SELECT id, name FROM categories WHERE id = ? AND parent_id IS NULL")
        .bind(dept_id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| ApiError::NotFound(format!("department {dept_id} not found")))?;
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
) -> Result<Json<ApiResponse<Vec<Department>>>> {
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
) -> Result<Json<ApiResponse<Department>>> {
    Ok(Json(ApiResponse::new(
        department_with_subs(&state.pool, &id).await?,
    )))
}

// ---------------------------------------------------------------------------
// Search suggestions
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct SuggestionsQuery {
    pub q: String,
}

async fn search_suggestions(
    State(state): State<AppState>,
    Query(query): Query<SuggestionsQuery>,
) -> Result<Json<ApiResponse<Vec<Suggestion>>>> {
    let q = query.q.trim();
    if q.chars().count() < 2 {
        return Err(ApiError::BadRequest(
            "q must be at least 2 characters".into(),
        ));
    }
    let mut out: Vec<Suggestion> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    let mut push = |kind: &str, text: String| {
        let key = text.to_ascii_lowercase();
        if !seen.contains(&key) {
            seen.push(key);
            out.push(Suggestion {
                kind: kind.to_string(),
                text,
            });
        }
    };
    // Loop 15 P2: Bangla queries also search their Latin translation
    // (শাড়ি → saree), same as the product list — each pattern runs
    // the three lookups, results deduped by `push`.
    for pat in search_patterns(q)
        .iter()
        .map(|p| format!("%{}%", escape_like(p)))
    {
        let products: Vec<String> = sqlx::query_scalar(
            "SELECT name FROM products WHERE deleted = 0 AND status = 'active' \
         AND name LIKE ? ESCAPE '\\' ORDER BY sold DESC LIMIT 5",
        )
        .bind(&pat)
        .fetch_all(&state.pool)
        .await?;
        for p in products {
            push("product", p);
        }
        let brands: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT brand FROM products WHERE deleted = 0 AND status = 'active' \
         AND brand IS NOT NULL \
         AND brand LIKE ? ESCAPE '\\' ORDER BY brand LIMIT 5",
        )
        .bind(&pat)
        .fetch_all(&state.pool)
        .await?;
        for b in brands {
            push("brand", b);
        }
        let subs: Vec<String> = sqlx::query_scalar(
            "SELECT name FROM categories WHERE parent_id IS NOT NULL \
         AND name LIKE ? ESCAPE '\\' ORDER BY name LIMIT 5",
        )
        .bind(&pat)
        .fetch_all(&state.pool)
        .await?;
        for s in subs {
            push("subcategory", s);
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
    // Council Loop 1 (S-BE-4): public detail also carries city
    // (`stores.address`), enrolled department names (`specialties`),
    // and `since` as the explicit column else the year the store was
    // created on Nook (never invented).
    sqlx::query(
        "SELECT id, name, slug, description, rating, followers, tier, \
         COALESCE(since, CAST(strftime('%Y', created_at) AS INTEGER)) AS since, country, \
         address AS city, \
         (SELECT GROUP_CONCAT(c.name, ', ') FROM json_each(stores.categories) je \
          JOIN categories c ON c.id = je.value) AS specialties \
         FROM stores WHERE status = 'active' AND (id = ? OR slug = ?)",
    )
    .bind(id)
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound(format!("store {id} not found")))
}

async fn list_stores(
    State(state): State<AppState>,
    Query(pagination): Query<Pagination>,
) -> Result<Json<Paginated<StoreSummary>>> {
    let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM stores WHERE status = 'active'")
        .fetch_one(&state.pool)
        .await?;
    let (page, per_page) = pagination.normalized();
    let items: Vec<StoreSummary> = sqlx::query_as(
        "SELECT s.id, s.name, s.slug, s.rating, s.followers, \
         (SELECT COUNT(*) FROM store_follows f2 WHERE f2.store_id = s.id) AS follow_count, \
         COUNT(p.id) AS product_count, \
         s.tier, COALESCE(s.since, CAST(strftime('%Y', s.created_at) AS INTEGER)) AS since, \
         s.country, s.address AS city, \
         (SELECT GROUP_CONCAT(c.name, ', ') FROM json_each(s.categories) je \
          JOIN categories c ON c.id = je.value) AS specialties \
         FROM stores s LEFT JOIN products p ON p.store_id = s.id \
         AND p.deleted = 0 AND p.status = 'active' \
         WHERE s.status = 'active' \
         GROUP BY s.id ORDER BY s.name LIMIT ? OFFSET ?",
    )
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
) -> Result<Json<ApiResponse<StoreDetail>>> {
    let row = store_row_or_404(&state.pool, &id).await?;
    let store_id: String = row.try_get("id")?;
    let mut filters = ListFilters {
        store_id: Some(store_id.clone()),
        ..ListFilters::default()
    };
    filters.sort = sort_q.sort.unwrap_or_else(|| "best_match".to_string());
    let products = list_products_page(&state.pool, &filters, &pagination).await?;
    let feedback = store_feedback_summary(&state.pool, &store_id).await?;
    let follow_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM store_follows WHERE store_id = ?")
            .bind(&store_id)
            .fetch_one(&state.pool)
            .await?;
    Ok(Json(ApiResponse::new(StoreDetail {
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
        feedback,
        products,
    })))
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
         WHERE p.store_id = ? AND p.deleted = 0 AND p.status = 'active' \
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
) -> Result<Json<ApiResponse<StoreFeedbackSummary>>> {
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
) -> Result<Json<Paginated<StoreFeedbackItem>>> {
    let row = store_row_or_404(&state.pool, &id).await?;
    let store_id: String = row.try_get("id")?;
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM reviews r JOIN products p ON p.id = r.product_id \
         WHERE p.store_id = ? AND p.deleted = 0 AND p.status = 'active'",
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
         WHERE p.store_id = ? AND p.deleted = 0 AND p.status = 'active' \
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
          WHERE o.user_id = r.user_id AND oi.product_id = r.product_id \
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
) -> Result<Json<Paginated<Review>>> {
    product_row_or_404(&state.pool, &id).await?;
    let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM reviews WHERE product_id = ?")
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    let (page, per_page) = pagination.normalized();
    let items: Vec<Review> = sqlx::query_as(
        "SELECT r.id, r.product_id, r.user_id, \
         COALESCE(r.reviewer_name, u.name, 'Anonymous') AS reviewer_name, \
         r.rating, r.title, r.body, r.helpful, r.created_at, \
         EXISTS (SELECT 1 FROM orders o JOIN order_items oi ON oi.order_id = o.id \
          WHERE o.user_id = r.user_id AND oi.product_id = r.product_id \
          AND o.status IN ('delivered', 'completed')) AS verified_purchase \
         FROM reviews r LEFT JOIN users u ON u.id = r.user_id \
         WHERE r.product_id = ? ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?",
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
    product_row_or_404(&state.pool, &product_id).await?;
    // Verified-purchase gate: only a buyer with a delivered or
    // completed order containing this product may review it, so store
    // feedback cannot come from someone who never bought it. A merely
    // placed/shipped order does not qualify.
    let purchased: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM orders o JOIN order_items oi ON oi.order_id = o.id \
         WHERE o.user_id = ? AND oi.product_id = ? AND o.status IN ('delivered', 'completed')",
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
        "SELECT COUNT(*) FROM orders o JOIN order_items oi ON oi.order_id = o.id \
         WHERE o.user_id = ? AND oi.product_id = ? AND o.status IN ('delivered', 'completed')",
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
            per_page: 20,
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
        q.per_page = 1;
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
        // Both sarees match token-wise ("red" + "saree"): saree2 by
        // its name, saree1 because "Embroidered" contains "red" as a
        // substring — the same substring property Latin search has
        // always had (q=red matches "Embroidered" too).
        assert_eq!(page.total, 2, "লাল শাড়ি must find both sarees");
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
                q: "শাড়ি".into()
            }),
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
        // `?limit=` is an alias for `per_page`.
        let mut q = list_q();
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
        let qa = list_product_qa(State(st.clone()), Path("f9204".into()))
            .await
            .unwrap()
            .0
            .data;
        assert!(qa.is_empty());
        sqlx::query(
            "INSERT INTO product_qa (id, product_id, question, answer) VALUES ('qa1', 'f9204', 'Is it waterproof?', 'Yes, the upper is water-resistant.')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let qa = list_product_qa(State(st.clone()), Path("f9204".into()))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(qa.len(), 1);
        assert_eq!(qa[0].question, "Is it waterproof?");
        assert_eq!(
            qa[0].answer.as_deref(),
            Some("Yes, the upper is water-resistant.")
        );
        // Unknown product → 404.
        let err = list_product_qa(State(st.clone()), Path("missing".into()))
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
    }

    #[tokio::test]
    async fn detail_404_and_related() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        let err = get_product(State(st.clone()), Path("missing".into()))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        // Related: same sub sibling only (the tee is another category).
        let rel = related_products(State(st.clone()), Path("f9204".into()))
            .await
            .unwrap()
            .0
            .data;
        assert!(rel.is_empty(), "no other Sneakers product in fixture");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn suggestions_find_seeded_puma() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        let out = search_suggestions(
            State(st.clone()),
            Query(SuggestionsQuery { q: "puma".into() }),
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
        // Too-short query is a 400.
        let err = search_suggestions(State(st), Query(SuggestionsQuery { q: "p".into() }))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn departments_include_zero_count_subs() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        let depts = list_departments(State(st.clone())).await.unwrap().0.data;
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
        let err = get_department(State(st), Path("nope".into()))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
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
        let depts = list_departments(State(st.clone())).await.unwrap().0.data;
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
        let one = get_department(State(st.clone()), Path("footwear".into()))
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
        let qa = list_product_qa(State(st.clone()), Path("f9204".into()))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(qa.len(), 1);
        assert_eq!(qa[0].id, asked.id);
        assert_eq!(qa[0].answer, None);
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
        assert!(matches!(err, ApiError::TooManyRequests(_)));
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
        let detail = get_product(State(st.clone()), Path("f9204".into()))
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
        let detail = get_product(State(st.clone()), Path("x1055".into()))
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
        let detail = get_product(State(st.clone()), Path("x1055".into()))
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
        let err = get_product(State(st.clone()), Path("x1".into()))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        let depts = list_departments(State(st.clone())).await.unwrap().0.data;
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
        let rel = related_products(State(st.clone()), Path("x1055".into()))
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
        let dept = get_department(State(st.clone()), Path("footwear".into()))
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
        )
        .await
        .unwrap()
        .0;
        assert_eq!(page.total, 4);
        assert_eq!(page.items[0].rating, 3);
        assert_eq!(page.items[0].product_id, "f9204");
        // Standalone summary endpoint agrees.
        let summary = get_store_feedback_summary(State(st.clone()), Path("urban".into()))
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
        let summary = get_store_feedback_summary(State(st.clone()), Path("empty-co".into()))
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
        let page = list_stores(State(st.clone()), Query(Pagination::default()))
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
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(detail.city.as_deref(), Some("Chattogram"));
        assert_eq!(detail.since, Some(2019));
        assert_eq!(detail.specialties, meta.specialties);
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
        let page = list_stores(State(st.clone()), Query(Pagination::default()))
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
        let detail = get_product(State(st.clone()), Path("f9204".into()))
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
        let detail = get_product(State(st.clone()), Path("f53759".into()))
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
        q.per_page = 1;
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
}
