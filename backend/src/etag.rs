//! ETag / conditional-request validators (Council Loop 27, E8 P3).
//!
//! Uploads and the catalogue list endpoints (`/api/v1/products`,
//! `/api/v1/departments`, plus single product/department detail)
//! previously sent no `ETag`, so every revalidation re-downloaded the
//! full body (departments ~53 KB, products page ~68 KB, each image).
//! Loop 29 (E7 P3-5) adds `/api/v1/stores` (+ single-store detail,
//! mirroring products/departments), which had the same hole.
//! Loop 33 (E7 P3-5) adds `/api/v1/coupons/public`: direct-BE
//! responses carried no Cache-Control/ETag at all (only the FE
//! proxy minted them), leaving the public coupon list
//! heuristically cacheable by any intermediary on :3001.
//! Loop 40 (E7 P3) adds `/api/v1/public/stats`,
//! `/api/v1/search/suggestions` and the public product/store
//! sub-resources (reviews/qa/related, store products/feedback),
//! which had the same BE-direct hole.
//!
//! The validator is a STRONG ETag derived from the exact response
//! body bytes (SHA-256), computed after the handler runs. That makes
//! staleness impossible by construction: any change to the served
//! bytes changes the ETag, and `If-None-Match` only yields 304 when
//! the body the handler just produced is byte-identical to the one
//! the client cached. The trade-off is that the handler/DB work
//! still runs on a revalidation — this saves bandwidth, not queries.
//! (There is no catalogue version column to validate against before
//! running the query, and inventing one risks exactly the stale-304
//! bug this avoids.)
//!
//! Cache policy: catalogue JSON is `no-cache` (store, but revalidate
//! before every reuse — no stale window); uploads keep the FE
//! proxy's existing `public, max-age=3600, must-revalidate` (UUID
//! filenames are immutable, but deletion must still take effect
//! within the hour, so no `immutable`/long-cache here).
//!
//! Requests carrying `Authorization` are skipped entirely: these
//! endpoints are public and ignore auth, but a validator minted for
//! an authenticated request must never invite a shared cache to
//! store/reuse it.
//!
//! Loop 51 (E7 P3-3): `If-Match` / `If-Unmodified-Since` on a
//! GET/HEAD were ignored (`If-Match: "bogus"` and a 2020
//! `If-Unmodified-Since` on `/api/v1/departments` both returned
//! the full 200). They are now evaluated (RFC 9110 §13.2.2
//! precedence: `If-Match` first — when present,
//! `If-Unmodified-Since` is ignored — then
//! `If-Unmodified-Since`, then `If-None-Match`): a failed
//! precondition is a 412 `precondition_failed` envelope, a
//! passing one proceeds to the normal 200/304 handling.
//! `If-Match` uses STRONG comparison against the body-hash
//! ETag (`*` passes: the 200 representation exists; a weak
//! `W/"…"` candidate never strong-matches). The backend sends
//! no `Last-Modified`, so `If-Unmodified-Since` is evaluated
//! against the representation's generation time: a date at or
//! after now passes, a past date fails (the server cannot
//! assert the catalogue was unmodified since then), and an
//! unparseable date is ignored per RFC 9110. Evaluation runs
//! on any GET/HEAD carrying either header (the body hash is
//! computed for the comparison even off the stamped paths),
//! but the ETag/Cache-Control stamp and `If-None-Match` 304
//! stay scoped to the policy paths above, and a non-200
//! handler result (401/404/400…) is returned unchanged —
//! auth/validation/not-found take precedence over the
//! precondition.

use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

use crate::error::ApiError;

/// Cache-Control for catalogue JSON: revalidate before reuse.
const API_CACHE_CONTROL: &str = "no-cache";
/// Cache-Control for uploads (matches the FE proxy's policy).
const UPLOAD_CACHE_CONTROL: &str = "public, max-age=3600, must-revalidate";

/// Which validator policy (if any) applies to a path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Policy {
    Api,
    Upload,
}

fn policy_for(path: &str) -> Option<Policy> {
    if path.starts_with("/uploads/") && path.len() > "/uploads/".len() {
        return Some(Policy::Upload);
    }
    if path == "/api/v1/products"
        || path == "/api/v1/products/facets"
        || path == "/api/v1/departments"
        || path == "/api/v1/stores"
        || path == "/api/v1/coupons/public"
        // Loop 40 (E7 P3): BE-direct stats/suggestions carried no
        // Cache-Control/ETag at all (only the FE proxy minted
        // them), leaving them heuristically cacheable on :3001.
        // Same `no-cache` + body-hash ETag as every other public
        // catalogue GET; the query string is not part of the path
        // and the validator is over the exact body, so different
        // `?q=` suggestions can never 304 against each other.
        || path == "/api/v1/public/stats"
        || path == "/api/v1/search/suggestions"
    {
        return Some(Policy::Api);
    }
    // Single-resource detail: /api/v1/products/:id,
    // /api/v1/departments/:id and /api/v1/stores/:id (one extra
    // segment only).
    for prefix in [
        "/api/v1/products/",
        "/api/v1/departments/",
        "/api/v1/stores/",
    ] {
        if let Some(rest) = path.strip_prefix(prefix) {
            if !rest.is_empty() && !rest.contains('/') {
                return Some(Policy::Api);
            }
        }
    }
    // Loop 40 (E7 P3): the public sub-resources of a product/store
    // (reviews/qa/related, store products/feedback) had the same
    // BE-direct hole as stats/suggestions — related alone is
    // ~8.5 KB. They are public GETs like the detail endpoints;
    // authenticated requests are skipped by the middleware, and
    // writes are not GET/HEAD, so no private body can be stamped.
    for (prefix, suffixes) in [
        ("/api/v1/products/", &["reviews", "qa", "related"][..]),
        (
            "/api/v1/stores/",
            &["products", "feedback", "feedback-summary"][..],
        ),
    ] {
        if let Some(rest) = path.strip_prefix(prefix) {
            if let Some((id, sub)) = rest.split_once('/') {
                if !id.is_empty() && suffixes.contains(&sub) {
                    return Some(Policy::Api);
                }
            }
        }
    }
    None
}

/// Strong ETag for a body: `"<sha256-hex>"`.
pub fn etag_for(body: &[u8]) -> String {
    let digest = sha256(body);
    let mut out = String::with_capacity(66);
    out.push('"');
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out.push('"');
    out
}

/// Weak comparison per RFC 9110 §8.8.3.2 (the comparison
/// `If-None-Match` uses): opaque tags match ignoring any `W/` prefix;
/// `*` matches any current representation. The header may carry a
/// comma-separated list.
pub fn if_none_match_matches(headers: &HeaderMap, etag: &str) -> bool {
    let Some(value) = headers.get(header::IF_NONE_MATCH) else {
        return false;
    };
    let Ok(value) = value.to_str() else {
        return false;
    };
    value.split(',').any(|candidate| {
        let candidate = candidate.trim();
        if candidate == "*" {
            return true;
        }
        let candidate = candidate.strip_prefix("W/").unwrap_or(candidate);
        candidate == etag
    })
}

/// Strong comparison for `If-Match` (RFC 9110 §8.8.3.1): a
/// candidate matches only byte-for-byte, weak `W/` candidates
/// never match, and `*` matches any current representation
/// (the caller only evaluates this on a 200, so one exists).
/// The header may carry a comma-separated list. `None` = the
/// header is absent (no precondition to evaluate).
pub fn if_match_passes(headers: &HeaderMap, etag: &str) -> Option<bool> {
    let value = headers.get(header::IF_MATCH)?;
    let Ok(value) = value.to_str() else {
        return Some(false);
    };
    Some(value.split(',').any(|candidate| {
        let candidate = candidate.trim();
        candidate == "*" || candidate == etag
    }))
}

/// Parse an HTTP-date (RFC 9110 §5.6.7: IMF-fixdate, plus the
/// obsolete RFC 850 and asctime formats recipients must still
/// accept) to Unix seconds. `None` = not a valid HTTP-date.
fn parse_http_date(value: &str) -> Option<i64> {
    let value = value.trim();
    for fmt in [
        "%a, %d %b %Y %H:%M:%S GMT",
        "%A, %d-%b-%y %H:%M:%S GMT",
        "%a %b %e %H:%M:%S %Y",
        "%a %b %d %H:%M:%S %Y",
    ] {
        if let Ok(dt) = chrono::NaiveDateTime::parse_from_str(value, fmt) {
            return Some(dt.and_utc().timestamp());
        }
    }
    None
}

/// `If-Unmodified-Since` evaluation (Loop 51): the backend
/// sends no `Last-Modified`, so the representation's
/// generation time (`now_secs`, Unix seconds) is the
/// modification time it can honestly assert — a date at or
/// after it passes, a past date fails. `None` = header absent
/// or not a valid HTTP-date (ignored, per RFC 9110).
pub fn if_unmodified_since_passes(headers: &HeaderMap, now_secs: i64) -> Option<bool> {
    let value = headers.get(header::IF_UNMODIFIED_SINCE)?;
    let date = parse_http_date(value.to_str().ok()?)?;
    Some(date >= now_secs)
}

/// Middleware: stamp ETag + Cache-Control on eligible 200 GET/HEAD
/// responses, and answer 304 (empty body, validator headers kept)
/// when `If-None-Match` matches the body just produced.
pub async fn etag_middleware(req: axum::http::Request<Body>, next: Next) -> Response {
    let method_ok = matches!(*req.method(), Method::GET | Method::HEAD);
    if !method_ok {
        return next.run(req).await;
    }
    // Loop 51: If-Match / If-Unmodified-Since are evaluated on
    // ANY GET/HEAD carrying them; the ETag stamp + 304 stay
    // scoped to the unauthenticated policy paths.
    // Scoped to API/uploads paths.
    let path = req.uri().path();
    let has_precondition = (path.starts_with("/api/") || path.starts_with("/uploads/"))
        && (req.headers().contains_key(header::IF_MATCH)
            || req.headers().contains_key(header::IF_UNMODIFIED_SINCE));
    let policy = if !req.headers().contains_key(header::AUTHORIZATION) {
        policy_for(req.uri().path())
    } else {
        None
    };
    if policy.is_none() && !has_precondition {
        return next.run(req).await;
    }
    let req_headers = req.headers().clone();
    let res = next.run(req).await;
    if res.status() != StatusCode::OK {
        // Auth/validation/not-found take precedence: a 401/404
        // is never masked by (or turned into) a 412.
        return res;
    }
    let (mut parts, body) = res.into_parts();
    // Bodies here are bounded (catalogue JSON, <=5 MB images already
    // held in memory by serve_upload); usize::MAX mirrors the
    // envelope middleware in main.rs.
    let bytes = match axum::body::to_bytes(body, usize::MAX).await {
        Ok(bytes) => bytes,
        Err(_) => {
            // Body stream failed mid-read: there is no honest
            // validator for a partial body. Return what we have
            // without one rather than minting a wrong ETag.
            return Response::from_parts(parts, Body::empty());
        }
    };
    let etag = etag_for(&bytes);
    // RFC 9110 §13.2.2 precedence: If-Match, else
    // If-Unmodified-Since, else If-None-Match (304 below).
    let precondition_failure = match if_match_passes(&req_headers, &etag) {
        Some(false) => Some("If-Match precondition failed"),
        Some(true) => None,
        None => {
            let now_secs = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            match if_unmodified_since_passes(&req_headers, now_secs) {
                Some(false) => Some("If-Unmodified-Since precondition failed"),
                _ => None,
            }
        }
    };
    if let Some(message) = precondition_failure {
        let mut res = ApiError::PreconditionFailed(message.to_string()).into_response();
        // The current validator rides the 412 on stamped paths
        // so the client can retry against it; off-policy (incl.
        // authenticated) paths mint no validator, as before.
        if policy.is_some() {
            res.headers_mut().insert(
                header::ETAG,
                HeaderValue::from_str(&etag).expect("hex etag is a valid header value"),
            );
        }
        res.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return res;
    }
    let Some(policy) = policy else {
        // Precondition passed off-policy: serve the handler's
        // response untouched (no stamp, no 304 handling).
        return Response::from_parts(parts, Body::from(bytes));
    };
    let cache_control = match policy {
        Policy::Api => API_CACHE_CONTROL,
        Policy::Upload => UPLOAD_CACHE_CONTROL,
    };
    if if_none_match_matches(&req_headers, &etag) {
        parts.status = StatusCode::NOT_MODIFIED;
        // A 304 carries the validator headers a 200 would, and no
        // body. Content-Type/Content-Length describe the (absent)
        // body, so they go; hyper/the FE proxy will frame the empty
        // body themselves.
        parts.headers.remove(header::CONTENT_TYPE);
        parts.headers.remove(header::CONTENT_LENGTH);
        parts.headers.insert(
            header::ETAG,
            HeaderValue::from_str(&etag).expect("hex etag is a valid header value"),
        );
        parts.headers.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static(cache_control),
        );
        return Response::from_parts(parts, Body::empty());
    }
    parts.headers.insert(
        header::ETAG,
        HeaderValue::from_str(&etag).expect("hex etag is a valid header value"),
    );
    parts.headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(cache_control),
    );
    Response::from_parts(parts, Body::from(bytes))
}

// ---------------------------------------------------------------------------
// SHA-256 (FIPS 180-4), self-contained: the backend has no hash crate
// dependency and an ETag does not justify adding one. Verified against
// the standard test vectors below.
// ---------------------------------------------------------------------------

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    // Padding: 0x80, zeros, then the 64-bit big-endian bit length,
    // to a multiple of 64 bytes.
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(data.len() + 72);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh) =
            (h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]);
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        for (slot, value) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(value);
        }
    }
    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(digest: [u8; 32]) -> String {
        digest.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn sha256_standard_vectors() {
        // FIPS 180-4 / NIST examples.
        assert_eq!(
            hex(sha256(b"")),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            hex(sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            hex(sha256(
                b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"
            )),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        // Multi-block (>64 bytes) input.
        assert_eq!(
            hex(sha256(&vec![b'a'; 1_000_000])),
            "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
        );
    }

    #[test]
    fn etag_changes_with_body() {
        assert_eq!(etag_for(b"same"), etag_for(b"same"));
        assert_ne!(etag_for(b"same"), etag_for(b"diff"));
        assert!(etag_for(b"x").starts_with('"') && etag_for(b"x").ends_with('"'));
    }

    #[test]
    fn if_none_match_weak_list_and_star() {
        let etag = etag_for(b"body");
        let check = |value: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(header::IF_NONE_MATCH, value.parse().unwrap());
            if_none_match_matches(&headers, &etag)
        };
        assert!(check(&etag));
        assert!(check(&format!("W/{etag}")));
        assert!(check(&format!("\"other\", {etag}")));
        assert!(check("*"));
        assert!(!check("\"other\""));
        assert!(!check(""));
        assert!(!if_none_match_matches(&HeaderMap::new(), &etag));
    }

    #[tokio::test]
    async fn middleware_304_only_on_exact_match() {
        use axum::routing::get;
        use axum::Router;
        use tower::ServiceExt;

        async fn handler() -> &'static str {
            "catalogue-body"
        }
        let app = Router::new()
            .route("/api/v1/departments", get(handler))
            .route("/api/v1/coins", get(handler))
            .layer(axum::middleware::from_fn(etag_middleware));

        let get_req = |uri: &str, inm: Option<&str>, auth: bool| {
            let mut builder = axum::http::Request::builder().method("GET").uri(uri);
            if let Some(inm) = inm {
                builder = builder.header(header::IF_NONE_MATCH, inm);
            }
            if auth {
                builder = builder.header(header::AUTHORIZATION, "Bearer x");
            }
            builder.body(Body::empty()).unwrap()
        };

        // First fetch: 200 + strong ETag + no-cache.
        let res = app
            .clone()
            .oneshot(get_req("/api/v1/departments", None, false))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let etag = res
            .headers()
            .get(header::ETAG)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert_eq!(etag, etag_for(b"catalogue-body"));
        assert_eq!(
            res.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-cache"
        );

        // Revalidation with the current validator: 304, empty body,
        // validator headers retained, no content framing headers.
        let res = app
            .clone()
            .oneshot(get_req("/api/v1/departments", Some(&etag), false))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(res.headers().get(header::ETAG).unwrap(), etag.as_str());
        assert!(res.headers().get(header::CONTENT_TYPE).is_none());
        let body = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(body.is_empty());

        // Stale/foreign validator: full 200 (never a stale 304).
        let res = app
            .clone()
            .oneshot(get_req(
                "/api/v1/departments",
                Some("\"0000deadbeef\""),
                false,
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        // Authenticated request: no validator minted at all.
        let res = app
            .clone()
            .oneshot(get_req("/api/v1/departments", Some(&etag), true))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(res.headers().get(header::ETAG).is_none());

        // Out-of-scope path: untouched.
        let res = app
            .oneshot(get_req("/api/v1/coins", Some(&etag), false))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(res.headers().get(header::ETAG).is_none());
    }

    #[test]
    fn if_match_strong_list_and_star_l51() {
        let etag = etag_for(b"body");
        let check = |value: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(header::IF_MATCH, value.parse().unwrap());
            if_match_passes(&headers, &etag)
        };
        assert_eq!(check(&etag), Some(true));
        assert_eq!(check("*"), Some(true));
        assert_eq!(check(&format!("\"other\", {etag}")), Some(true));
        assert_eq!(check("\"bogus\""), Some(false));
        // Weak candidates never strong-match.
        assert_eq!(check(&format!("W/{etag}")), Some(false));
        assert_eq!(check(""), Some(false));
        assert_eq!(if_match_passes(&HeaderMap::new(), &etag), None);
    }

    #[test]
    fn if_unmodified_since_dates_l51() {
        // 2020-01-01T00:00:00Z = 1577836800.
        let now = 1_800_000_000; // 2027-01-15
        let check = |value: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(header::IF_UNMODIFIED_SINCE, value.parse().unwrap());
            if_unmodified_since_passes(&headers, now)
        };
        // Past dates fail in every HTTP-date format.
        assert_eq!(check("Wed, 01 Jan 2020 00:00:00 GMT"), Some(false));
        assert_eq!(check("Wednesday, 01-Jan-20 00:00:00 GMT"), Some(false));
        assert_eq!(check("Wed Jan  1 00:00:00 2020"), Some(false));
        // Future dates pass.
        assert_eq!(check("Fri, 01 Jan 2038 00:00:00 GMT"), Some(true));
        // Invalid date: ignored (None), never a spurious 412.
        assert_eq!(check("not a date"), None);
        assert_eq!(if_unmodified_since_passes(&HeaderMap::new(), now), None);
        // Exact generation second passes.
        let mut headers = HeaderMap::new();
        headers.insert(
            header::IF_UNMODIFIED_SINCE,
            "Fri, 15 Jan 2027 08:00:00 GMT".parse().unwrap(),
        );
        assert_eq!(
            if_unmodified_since_passes(&headers, 1_800_000_000),
            Some(true)
        );
    }

    #[tokio::test]
    async fn middleware_preconditions_412_and_pass_l51() {
        use axum::routing::get;
        use axum::Router;
        use tower::ServiceExt;

        async fn handler() -> &'static str {
            "catalogue-body"
        }
        async fn missing() -> (StatusCode, &'static str) {
            (StatusCode::NOT_FOUND, "nope")
        }
        let app = Router::new()
            .route("/api/v1/departments", get(handler))
            .route("/api/v1/coins", get(handler))
            .route("/api/v1/products/missing", get(missing))
            .layer(axum::middleware::from_fn(etag_middleware));

        let req = |uri: &str, headers: &[(&str, &str)]| {
            let mut builder = axum::http::Request::builder().method("GET").uri(uri);
            for (k, v) in headers {
                builder = builder.header(*k, *v);
            }
            builder.body(Body::empty()).unwrap()
        };
        let etag = etag_for(b"catalogue-body");

        // Bogus If-Match on a stamped path: 412 envelope +
        // current ETag, no catalogue body.
        let res = app
            .clone()
            .oneshot(req("/api/v1/departments", &[("if-match", "\"bogus\"")]))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::PRECONDITION_FAILED);
        assert_eq!(res.headers().get(header::ETAG).unwrap(), etag.as_str());
        let body = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["error"]["code"], "precondition_failed");

        // Passing If-Match (exact, `*`, list): normal 200.
        for value in [etag.as_str(), "*", &format!("\"x\", {etag}")] {
            let res = app
                .clone()
                .oneshot(req("/api/v1/departments", &[("if-match", value)]))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK, "if-match {value}");
        }
        // Weak If-Match never strong-matches: 412.
        let res = app
            .clone()
            .oneshot(req(
                "/api/v1/departments",
                &[("if-match", &format!("W/{etag}"))],
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::PRECONDITION_FAILED);

        // If-Unmodified-Since: past -> 412, future -> 200,
        // invalid -> ignored 200.
        let res = app
            .clone()
            .oneshot(req(
                "/api/v1/departments",
                &[("if-unmodified-since", "Wed, 01 Jan 2020 00:00:00 GMT")],
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::PRECONDITION_FAILED);
        for value in ["Fri, 01 Jan 2038 00:00:00 GMT", "garbage"] {
            let res = app
                .clone()
                .oneshot(req(
                    "/api/v1/departments",
                    &[("if-unmodified-since", value)],
                ))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK, "ius {value}");
        }
        // Precedence: passing If-Match ignores a past
        // If-Unmodified-Since; failing If-Match beats a
        // matching If-None-Match (412, not 304).
        let res = app
            .clone()
            .oneshot(req(
                "/api/v1/departments",
                &[
                    ("if-match", etag.as_str()),
                    ("if-unmodified-since", "Wed, 01 Jan 2020 00:00:00 GMT"),
                ],
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let res = app
            .clone()
            .oneshot(req(
                "/api/v1/departments",
                &[("if-match", "\"bogus\""), ("if-none-match", etag.as_str())],
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::PRECONDITION_FAILED);
        // Passing If-Match + matching If-None-Match: 304.
        let res = app
            .clone()
            .oneshot(req(
                "/api/v1/departments",
                &[
                    ("if-match", etag.as_str()),
                    ("if-none-match", etag.as_str()),
                ],
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_MODIFIED);

        // Off-policy GET: precondition still evaluated, but no
        // validator is minted on the 412 or the 200.
        let res = app
            .clone()
            .oneshot(req("/api/v1/coins", &[("if-match", "\"bogus\"")]))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::PRECONDITION_FAILED);
        assert!(res.headers().get(header::ETAG).is_none());
        let res = app
            .clone()
            .oneshot(req("/api/v1/coins", &[("if-match", "*")]))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(res.headers().get(header::ETAG).is_none());

        // Non-200 handler result is never masked by a 412.
        let res = app
            .oneshot(req(
                "/api/v1/products/missing",
                &[("if-match", "\"bogus\"")],
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn policy_scope_is_exact() {
        assert_eq!(policy_for("/api/v1/products"), Some(Policy::Api));
        assert_eq!(policy_for("/api/v1/departments"), Some(Policy::Api));
        assert_eq!(policy_for("/api/v1/products/abc"), Some(Policy::Api));
        assert_eq!(
            policy_for("/api/v1/departments/footwear"),
            Some(Policy::Api)
        );
        assert_eq!(policy_for("/uploads/abc.webp"), Some(Policy::Upload));
        // Loop 40 (E7 P3): stats, suggestions and the public
        // product/store sub-resources are in scope (BE-direct had
        // no Cache-Control/ETag); other API stays out.
        assert_eq!(policy_for("/api/v1/public/stats"), Some(Policy::Api));
        assert_eq!(policy_for("/api/v1/search/suggestions"), Some(Policy::Api));
        assert_eq!(
            policy_for("/api/v1/products/abc/reviews"),
            Some(Policy::Api)
        );
        assert_eq!(policy_for("/api/v1/products/abc/qa"), Some(Policy::Api));
        assert_eq!(
            policy_for("/api/v1/products/abc/related"),
            Some(Policy::Api)
        );
        assert_eq!(policy_for("/api/v1/products/abc/helpful"), None);
        assert_eq!(policy_for("/api/v1/products//reviews"), None);
        assert_eq!(policy_for("/api/v1/coins"), None);
        // Loop 29 (E7 P3-5): stores list + detail are in scope;
        // Loop 40 adds their public sub-resources.
        assert_eq!(policy_for("/api/v1/stores"), Some(Policy::Api));
        assert_eq!(policy_for("/api/v1/stores/demo-store"), Some(Policy::Api));
        assert_eq!(
            policy_for("/api/v1/stores/demo-store/products"),
            Some(Policy::Api)
        );
        assert_eq!(
            policy_for("/api/v1/stores/demo-store/feedback"),
            Some(Policy::Api)
        );
        assert_eq!(
            policy_for("/api/v1/stores/demo-store/feedback-summary"),
            Some(Policy::Api)
        );
        assert_eq!(policy_for("/api/v1/stores/demo-store/follow"), None);
        // Loop 33 (E7 P3-5): public coupon list is in scope;
        // the authed list and single-coupon paths are not.
        assert_eq!(policy_for("/api/v1/coupons/public"), Some(Policy::Api));
        assert_eq!(policy_for("/api/v1/coupons"), None);
        assert_eq!(policy_for("/api/v1/coupons/CODE1"), None);
        assert_eq!(policy_for("/api/v1/coupons/public/"), None);
        assert_eq!(policy_for("/api/v1/auth/me"), None);
        assert_eq!(policy_for("/uploads/"), None);
        assert_eq!(policy_for("/health"), None);
    }
}
