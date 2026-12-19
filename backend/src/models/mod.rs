//! Shared response / query types used by every route module.
//!
//! Envelope: success responses are `{"data": ...}` (single resource) or a
//! [`Paginated`] page; errors are `{"error": {"code", "message"}}`
//! (see `crate::error::ApiError`).

use serde::{Deserialize, Deserializer, Serialize};

use crate::error::ApiError;

pub mod order;
pub mod seller;

pub mod product;
pub mod user;

/// Loop 30 (P2): `page=0` / `per_page=0` / `limit=0` used to be
/// silently clamped to 1, hiding client bugs (a 0-based pager would
/// re-read page 1 forever and never notice). They are now a 400 at
/// deserialization, same contract as unknown `sort` / bad ranges.
/// `normalized()` still clamps for directly-constructed values
/// (internal callers / tests), so no handler can divide by zero.
///
/// Loop 50 (E7 P3-3) empty-value contract, uniform API-wide:
/// an EMPTY (or blank) value means ABSENT for every query param —
/// string params (`sort=`, `department=`, `q=`, `attr_Color=`)
/// already behaved that way since Loop 41/42, and the numeric
/// pagination params now match (`page=` → page 1, `per_page=` /
/// `limit=` → absent) instead of being the lone 400s. A present
/// non-empty value is still strictly validated: `page=0`,
/// `page=-1`, `page=1.5`, `page=abc`, `page=1 ` (trailing space)
/// all stay 400.
pub fn de_page<'de, D>(deserializer: D) -> Result<u32, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(de_optional_nonzero_u32(deserializer, "page")?.unwrap_or(1))
}

pub fn de_per_page<'de, D>(deserializer: D) -> Result<u32, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(de_optional_nonzero_u32(deserializer, "per_page")?.unwrap_or(20))
}

/// Optional `per_page` (Loop 50): `None` when the param is absent
/// or empty, so a handler can tell an explicit `per_page=` apart
/// from the default — required for the precedence contract
/// "explicit `per_page` wins, `limit` is an alias only when
/// `per_page` is absent" (see `routes::products`).
pub fn de_per_page_opt<'de, D>(deserializer: D) -> Result<Option<u32>, D::Error>
where
    D: Deserializer<'de>,
{
    de_optional_nonzero_u32(deserializer, "per_page")
}

pub fn de_limit<'de, D>(deserializer: D) -> Result<Option<u32>, D::Error>
where
    D: Deserializer<'de>,
{
    de_optional_nonzero_u32(deserializer, "limit")
}

fn de_optional_nonzero_u32<'de, D>(
    deserializer: D,
    field: &'static str,
) -> Result<Option<u32>, D::Error>
where
    D: Deserializer<'de>,
{
    struct Visitor(&'static str);
    impl serde::de::Visitor<'_> for Visitor {
        type Value = Option<u32>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            write!(f, "a {} of at least 1, or an empty value", self.0)
        }
        fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
            if v.trim().is_empty() {
                return Ok(None);
            }
            match v.parse::<u32>() {
                Ok(0) => Err(E::custom(format!("{} must be at least 1", self.0))),
                Ok(n) => Ok(Some(n)),
                Err(_) => Err(E::custom(format!(
                    "invalid {} '{v}': expected a whole number of at least 1",
                    self.0
                ))),
            }
        }
        fn visit_string<E: serde::de::Error>(self, v: String) -> Result<Self::Value, E> {
            self.visit_str(&v)
        }
        fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<Self::Value, E> {
            if v == 0 {
                return Err(E::custom(format!("{} must be at least 1", self.0)));
            }
            u32::try_from(v)
                .map(Some)
                .map_err(|_| E::custom(format!("invalid {} '{v}': number too large", self.0)))
        }
        fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<Self::Value, E> {
            if v < 1 {
                return Err(E::custom(format!("{} must be at least 1", self.0)));
            }
            self.visit_u64(v as u64)
        }
        fn visit_f64<E: serde::de::Error>(self, v: f64) -> Result<Self::Value, E> {
            Err(E::custom(format!(
                "invalid {} '{v}': expected a whole number of at least 1",
                self.0
            )))
        }
        fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }
    }
    deserializer.deserialize_any(Visitor(field))
}

/// Optional numeric filter param with the Loop 50 empty=absent
/// contract (`min_price=` → no filter, like `sort=`), while a
/// present value stays strictly parsed (`min_price=abc` → 400).
pub fn de_opt_i64<'de, D>(deserializer: D) -> Result<Option<i64>, D::Error>
where
    D: Deserializer<'de>,
{
    struct Visitor;
    impl serde::de::Visitor<'_> for Visitor {
        type Value = Option<i64>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            write!(f, "a whole number, or an empty value")
        }
        fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
            if v.trim().is_empty() {
                return Ok(None);
            }
            v.parse::<i64>()
                .map(Some)
                .map_err(|_| E::custom(format!("invalid number '{v}': expected a whole number")))
        }
        fn visit_string<E: serde::de::Error>(self, v: String) -> Result<Self::Value, E> {
            self.visit_str(&v)
        }
        fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<Self::Value, E> {
            Ok(Some(v))
        }
        fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<Self::Value, E> {
            i64::try_from(v)
                .map(Some)
                .map_err(|_| E::custom(format!("invalid number '{v}': number too large")))
        }
        fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }
    }
    deserializer.deserialize_any(Visitor)
}

/// [`de_opt_i64`] for float filter params (`min_rating=` → absent).
pub fn de_opt_f64<'de, D>(deserializer: D) -> Result<Option<f64>, D::Error>
where
    D: Deserializer<'de>,
{
    struct Visitor;
    impl serde::de::Visitor<'_> for Visitor {
        type Value = Option<f64>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            write!(f, "a number, or an empty value")
        }
        fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
            if v.trim().is_empty() {
                return Ok(None);
            }
            v.parse::<f64>()
                .map(Some)
                .map_err(|_| E::custom(format!("invalid number '{v}': expected a number")))
        }
        fn visit_string<E: serde::de::Error>(self, v: String) -> Result<Self::Value, E> {
            self.visit_str(&v)
        }
        fn visit_f64<E: serde::de::Error>(self, v: f64) -> Result<Self::Value, E> {
            Ok(Some(v))
        }
        fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<Self::Value, E> {
            Ok(Some(v as f64))
        }
        fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<Self::Value, E> {
            Ok(Some(v as f64))
        }
        fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }
    }
    deserializer.deserialize_any(Visitor)
}

/// Strict query-param contract (Loop 41, E7 silent-param
/// residual): an unknown param — including a silently-ignored
/// `sort=banana`, `bogus=1`, `limit=`/`offset=` on an endpoint
/// that pages by `page`/`per_page`, or bad pagination on a
/// non-paginated endpoint — is a 400 naming the param and the
/// accepted set, never a silent no-op. Same contract the
/// products/stores lists already had (Loop 30/40), now shared.
/// Callers pass exactly the params the frontend sends (verified
/// per endpoint in the Loop 41 report), so nothing it sends is
/// rejected.
/// Known third-party tracking parameters (Loop 51, E7 P3-2):
/// ad/shared links carry these, and when they reach a catalogue
/// API call they must be silently IGNORED — they carry no filter
/// semantics, so honouring the strict unknown-param 400 for them
/// broke every shared/ad catalogue link (`?utm_source=facebook`
/// → 400). `utm_*` (any suffix), `fbclid`, `gclid`, `msclkid`;
/// matched case-insensitively (ad platforms vary the casing, and
/// ignoring a tracking param can never widen a result set the
/// way ignoring a typo'd filter would). Loop 52 (E7 P3-2):
/// applied by the shared strict contract below too, so EVERY
/// endpoint using it (departments, stores, reviews, related,
/// coupons/public, …) ignores tracking params uniformly — the
/// Loop 51 products-only application left those five public
/// GETs 400ing on shared/ad links. Genuinely unknown params
/// (`lang`, typos, near-misses) still 400 wherever they did
/// before. Loop 54: share/referral params join the set (see
/// [`is_tracking_query_param`]).
pub fn is_tracking_query_param(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    // Loop 53 (E7 P3-1): modern ad-platform click ids join the
    // Loop 51/52 set — Google Ads (`gad_source`/`gbraid`/`wbraid`),
    // TikTok (`ttclid`), Instagram (`igshid`), Mailchimp
    // (`mc_cid`/`mc_eid`), GA (`_ga`), Yandex (`yclid`), Google
    // organic (`srsltid`), LinkedIn (`li_fat_id`), X (`twclid`),
    // Pinterest (`epik`), Reddit (`rdt_cid`). Same rationale:
    // no filter semantics, so ignoring can never widen a result.
    key.starts_with("utm_")
        || matches!(
            key.as_str(),
            "fbclid"
                | "gclid"
                | "msclkid"
                | "gad_source"
                | "gbraid"
                | "wbraid"
                | "ttclid"
                | "igshid"
                | "mc_cid"
                | "mc_eid"
                | "_ga"
                | "yclid"
                | "srsltid"
                | "li_fat_id"
                | "twclid"
                | "epik"
                | "rdt_cid"
                // Loop 54 (E7 P3-2): share/referral params —
                // AliExpress/Daraz share links (`spm`/`scm`),
                // generic share ids and referral/campaign
                // markers. Same rationale: no filter semantics
                // on catalogue endpoints, so ignoring them can
                // never widen a result; near-misses (`gad`,
                // `ttclid2`, `gad-source`, `ttclid[]`) still
                // 400. (`from` is a real typed param on the
                // order lists — ignoring it in validation does
                // not remove it from typed extraction there.)
                | "spm"
                | "scm"
                | "share_id"
                | "ref"
                | "source"
                | "campaign"
                | "from"
                | "click_id"
                | "affiliate"
                | "partner"
        )
}

pub fn validate_query_params(
    raw_query: &[(String, String)],
    known: &[&str],
) -> crate::error::Result<()> {
    for (key, _) in raw_query {
        // Loop 52 (E7 P3-2): tracking params ignored everywhere.
        if is_tracking_query_param(key) {
            continue;
        }
        if !known.contains(&key.as_str()) {
            return Err(ApiError::BadRequest(format!(
                "unknown query parameter '{key}': expected {}",
                if known.is_empty() {
                    "no query parameters".to_string()
                } else {
                    format!("one of {}", known.join(", "))
                }
            )));
        }
    }
    Ok(())
}

/// `?page=1&per_page=20` — page is 1-based, per_page defaults to 20, max 100.
/// `page=0` / `per_page=0` are a 400 (see [`de_page`]).
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Pagination {
    #[serde(default = "default_page", deserialize_with = "de_page")]
    pub page: u32,
    #[serde(default = "default_per_page", deserialize_with = "de_per_page")]
    pub per_page: u32,
}

fn default_page() -> u32 {
    1
}

fn default_per_page() -> u32 {
    20
}

impl Default for Pagination {
    fn default() -> Self {
        Self {
            page: 1,
            per_page: 20,
        }
    }
}

impl Pagination {
    /// Clamped page (min 1) and per_page (1..=100).
    pub fn normalized(&self) -> (u32, u32) {
        (self.page.clamp(1, 1_000_000), self.per_page.clamp(1, 100)) // logical scan: cap page, offset overflow mislabelled pages
    }

    pub fn offset(&self) -> u32 {
        let (page, per_page) = self.normalized();
        (page - 1).saturating_mul(per_page)
    }

    pub fn limit(&self) -> u32 {
        self.normalized().1
    }
}

/// A page of list results.
#[derive(Debug, Serialize)]
pub struct Paginated<T> {
    pub items: Vec<T>,
    pub total: u64,
    pub page: u32,
    pub per_page: u32,
    pub total_pages: u32,
    /// Whole-collection counts (L4-B P1-3): e.g. seller product
    /// Active/Draft/Low-stock/Out-of-stock counts over the entire
    /// store, not just the loaded page. `None` on endpoints that do
    /// not compute counts; omitted from the JSON when `None`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub counts: Option<ListCounts>,
}

/// Whole-collection status counts for a paginated list.
#[derive(Debug, Default, Serialize)]
pub struct ListCounts {
    pub active: u64,
    pub draft: u64,
    pub low_stock: u64,
    pub out_of_stock: u64,
    /// 058 QC queue counts (additive).
    #[serde(default)]
    pub pending_review: u64,
    #[serde(default)]
    pub rejected: u64,
}

impl<T> Paginated<T> {
    pub fn new(items: Vec<T>, total: u64, pagination: &Pagination) -> Self {
        let (page, per_page) = pagination.normalized();
        let total_pages = if total == 0 {
            0
        } else {
            total.div_ceil(per_page as u64) as u32
        };
        Self {
            items,
            total,
            page,
            per_page,
            total_pages,
            counts: None,
        }
    }

    pub fn with_counts(mut self, counts: ListCounts) -> Self {
        self.counts = Some(counts);
        self
    }
}

/// Single-resource success envelope: `{"data": ...}`.
#[derive(Debug, Serialize)]
pub struct ApiResponse<T> {
    pub data: T,
}

impl<T> ApiResponse<T> {
    pub fn new(data: T) -> Self {
        Self { data }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_query_params_strict_l41() {
        let raw = |pairs: &[(&str, &str)]| {
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect::<Vec<_>>()
        };
        assert!(validate_query_params(&raw(&[]), &[]).is_ok());
        assert!(validate_query_params(&raw(&[("page", "1")]), &["page", "per_page"]).is_ok());
        // Loop 52 (E7 P3-2): tracking params ignored on every
        // endpoint using the shared contract, any casing, while
        // unknown params below still 400.
        for pairs in [
            vec![("utm_source", "facebook")],
            vec![("UTM_medium", "cpc"), ("fbclid", "x")],
            vec![("gclid", "x"), ("msclkid", "y"), ("page", "1")],
        ] {
            assert!(
                validate_query_params(&raw(&pairs), &["page", "per_page"]).is_ok(),
                "{pairs:?}"
            );
            assert!(validate_query_params(&raw(&pairs[..1]), &[]).is_ok());
        }
        // Loop 53 (E7 P3-1): modern click ids ignored too, any
        // casing; near-misses below still 400.
        for key in [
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
            "GAD_SOURCE",
            "TtClId",
        ] {
            assert!(
                validate_query_params(&raw(&[(key, "x")]), &[]).is_ok(),
                "{key} must be ignored"
            );
        }
        // Loop 54 (E7 P3-2): share/referral params ignored
        // too, any casing; near-misses below still 400.
        for key in [
            "spm",
            "scm",
            "share_id",
            "ref",
            "source",
            "campaign",
            "from",
            "click_id",
            "affiliate",
            "partner",
            "SPM",
            "Share_Id",
        ] {
            assert!(
                validate_query_params(&raw(&[(key, "x")]), &[]).is_ok(),
                "{key} must be ignored"
            );
        }
        for (pairs, known) in [
            (vec![("bogus", "1")], vec![]),
            (vec![("gad", "1")], vec![]),
            (vec![("ttclid2", "1")], vec![]),
            (vec![("gad-source", "1")], vec![]),
            (vec![("gadSource", "1")], vec![]),
            (vec![("ttclid[]", "1")], vec![]),
            (vec![(" spm", "1")], vec![]),
            (vec![("sort", "banana")], vec![]),
            (vec![("limit", "2")], vec!["page", "per_page"]),
            (vec![("offset", "2")], vec!["page", "per_page"]),
        ] {
            let err = validate_query_params(&raw(&pairs), &known).unwrap_err();
            assert!(err.to_string().contains(pairs[0].0), "{err}");
        }
    }

    #[test]
    fn pagination_zero_is_rejected_not_clamped() {
        // Loop 30 (P2): page=0 / per_page=0 → deserialize error
        // (axum Query turns it into a 400), never a silent page 1.
        for json in [
            r#"{"page":0}"#,
            r#"{"per_page":0}"#,
            r#"{"page":0,"per_page":0}"#,
        ] {
            let err = serde_json::from_str::<Pagination>(json).unwrap_err();
            assert!(
                err.to_string().contains("must be at least 1"),
                "{json}: {err}"
            );
        }
        let p: Pagination = serde_json::from_str("{}").unwrap();
        assert_eq!((p.page, p.per_page), (1, 20));
        let p: Pagination = serde_json::from_str(r#"{"page":2,"per_page":5}"#).unwrap();
        assert_eq!((p.page, p.per_page), (2, 5));
    }

    #[test]
    fn empty_pagination_value_means_absent_l50() {
        // Loop 50 (E7 P3-3): empty = absent uniformly — `page=` /
        // `per_page=` take the defaults like `sort=` / `department=`
        // always did, instead of being the lone empty-value 400s.
        // Present-but-invalid values stay errors.
        let p: Pagination = serde_json::from_str(r#"{"page":"","per_page":""}"#).unwrap();
        assert_eq!((p.page, p.per_page), (1, 20));
        let p: Pagination = serde_json::from_str(r#"{"page":"3","per_page":"7"}"#).unwrap();
        assert_eq!((p.page, p.per_page), (3, 7));
        for json in [
            r#"{"page":"0"}"#,
            r#"{"page":"-1"}"#,
            r#"{"page":"1.5"}"#,
            r#"{"page":"abc"}"#,
            r#"{"page":"1 "}"#,
            r#"{"per_page":0}"#,
            r#"{"page":1.5}"#,
            r#"{"page":-1}"#,
        ] {
            assert!(serde_json::from_str::<Pagination>(json).is_err(), "{json}");
        }
    }
}
