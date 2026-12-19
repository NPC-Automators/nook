// NO DEMO DATA (2026-11-28): the catalogue comes ONLY from the backend
// API (GET /api/v1/products …). There is no local product array any more —
// the 91 embedded base products and the 104 extra products are deleted,
// and data/extra-products.js + data/extra-reviews.js are empty stubs.
// `products` below stays an empty array, kept only so the export keeps
// resolving for any importer. The LIVE catalogue is suite-data.js
// `products`, hydrated by ensureCatalog() — the DS Centre (seller.js)
// reads that array directly, never this one. An unreachable or empty
// API means an empty catalogue and clean empty states — never demo
// products, never invented content.

import { api } from "./api.js";
import { normalizeApiProduct } from "./suite-data.js";

/* The live catalogue is suite-data.js `products` (ensureCatalog()).
   This export stays empty by design — see the header. */
export const products = [];

/* ---- API access ----
   getApi() returns the W1 client, or null while the backend is in its
   30-second back-off after a network failure. noteApiError() trips the
   back-off only on status-0 network errors — a 4xx/5xx answer means the
   backend IS up, so no back-off. Callers treat null as "API
   unavailable" and return an empty result, never local data (there is
   none any more). */
let apiDownUntil = 0;
export function getApi() {
  return Date.now() < apiDownUntil ? null : api;
}
export function noteApiError(error) {
  if (error?.status === 0 || error instanceof TypeError)
    apiDownUntil = Date.now() + 30000;
}

/* Loop 13 W2: make the back-off honest instead of silent.
   apiBackoffRemainingMs() lets the home page's Try-again button tell
   "retrying, not now" from "retry now" — the old handler called
   render() unconditionally, and inside the back-off getApi() is null
   so no fetch happens at all (verified Loop 12 + this loop's
   route-abort baseline: zero /products requests, grid unchanged).
   clearApiBackoff() is for the opposite proof: a successful
   ensureCatalog() hydration means the API just answered 8 product
   pages + stores with 200s, so a back-off tripped by an earlier
   network failure is stale — clearing it lets the heal render fetch
   for real instead of erroring once more. Callers must only clear
   after a PROVEN-UP hydration (isCatalogLoaded()), never on a
   failure. A 502 from the frontend proxy does NOT trip the back-off
   (status 502 means the frontend answered; only status-0 network
   errors do) — that behaviour is unchanged. */
export function apiBackoffRemainingMs() {
  return Math.max(0, apiDownUntil - Date.now());
}
export function clearApiBackoff() {
  apiDownUntil = 0;
}

const qs = (params = {}) => {
  const q = new URLSearchParams();
  /* Loop 30 FE-1 (dup fetch): sort keys so the same logical query
     built in different key order by different callers (discovery's
     {…, per_page, page} vs market's {…, page, per_page}) is ONE
     cache key / ONE request, not two identical fetches. */
  for (const [k, v] of Object.entries(params ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  ))
    if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
};

/* ---- Normalisation (API -> local catalogue shape) ----
   The list shape comes from suite-data.js normalizeApiProduct (single
   source of truth — the hydrated catalogue uses it too). Detail adds
   what the list does not carry: attributes, the product's own coupon,
   images, store, and the sample review summary. */
export function normalizeApiCoupon(coupon, price) {
  if (!coupon) return null;
  const percent = coupon.kind === "percent" ? coupon.percent : 0;
  return {
    code: coupon.code,
    /* Loop 8 (J2): keep the wire scope — pdpCoupons() labels by it
       (sitewide = Platform, store = Store, product = Product). */
    scope: coupon.scope ?? null,
    /* Percent coupons carry off: 0 on the wire; the PDP/checkout shape
       expects the flat taka value (10% of the price), as the old
       catalogue did — derived from the live price, never invented. */
    off:
      coupon.kind === "percent"
        ? Math.round((price * coupon.percent) / 100)
        : coupon.off,
    ...(percent ? { percent } : {}),
    min: coupon.min_spend ?? 0,
  };
}

export function normalizeApiDetail(detail) {
  if (!detail || typeof detail !== "object") return null;
  const item = normalizeApiProduct(detail);
  item.attributes = Object.fromEntries(
    (detail.attributes ?? []).map((a) => [a.key, a.value]),
  );
  /* Applicable coupons come back product-scope + store-scope + sitewide
     (ordered by code). The PDP "Save … with CODE" line shows the
     product's OWN coupon; the rest stay on `apiCoupons`. */
  const own =
    (detail.coupons ?? []).find((c) => c.scope === "product") ??
    (detail.coupons ?? [])[0];
  if (own) item.coupon = normalizeApiCoupon(own, item.price);
  /* Normalised like `coupon` above: pdpCoupons / the Quick View strip
     read {code, off, percent?, min} — the raw wire shape carries
     min_spend, so un-normalised rows lost their minimum-spend line. */
  item.apiCoupons = (detail.coupons ?? []).map((c) =>
    normalizeApiCoupon(c, item.price),
  );
  /* PK-D (Phase 2): the API serves the product's REAL variants
     (products.rs:379-383 — id, name, price_delta, stock). Map them
     instead of discarding them (the old `item.variants = []` threw
     away per-variant price/stock, so variant selection could never
     reach the cart). A product with no real variants gets [] here and
     the PDP falls back to the generated names — never invented data. */
  item.variants = (detail.variants ?? []).map((v) => ({
    id: v.id,
    name: v.name,
    /* Absolute per-combination price (2026-12-20 matrix) wins over
       the legacy price_delta; the PDP derives the delta from it. */
    price: typeof v.price === "number" ? v.price : null,
    priceDelta: v.price_delta ?? 0,
    stock: typeof v.stock === "number" ? v.stock : null,
    options: v.options && typeof v.options === "object" && !Array.isArray(v.options) ? v.options : null,
    sku: v.sku ?? null,
    image: v.image_path ?? v.image ?? null,
  }));
  /* Product-upload v2 detail fields (2026-12-20). */
  item.attributeValues = (detail.attribute_values ?? []).map((row) => ({
    attribute_id: row.attribute_id ?? row.id ?? null,
    code: row.code ?? "",
    label_en: row.label_en ?? row.label ?? row.code ?? "",
    label_bn: row.label_bn ?? row.label_en ?? row.label ?? row.code ?? "",
    value: String(row.value ?? row.value_en ?? ""),
    value_bn: row.value_bn ? String(row.value_bn) : "",
    unit: row.unit ?? "",
  })).filter((row) => row.value);
  item.sellerSku = detail.seller_sku ?? null;
  item.condition = detail.condition ?? null;
  item.modelNumber = detail.model_number ?? null;
  item.originCountry = detail.origin_country ?? null;
  item.warranty_type = detail.warranty_type ?? null;
  item.warranty_months = detail.warranty_months ?? null;
  item.warranty_policy = detail.warranty_policy ?? null;
  item.videoUrl = detail.video_url ?? null;
  /* The gallery video thumb plays a direct file; YouTube/Vimeo URLs
     embed in the info column instead (suite.js videoEmbedHTML). */
  if (item.videoUrl && /\.(mp4|webm)(\?|$)/i.test(item.videoUrl)) item.video = item.videoUrl;
  item.images = detail.images ?? [];
  item.store = detail.store ?? null;
  /* Round-2 B2-02/B2-04: `sample_review_summary` is the mean/count over
     the reviews table ONLY (1–3 sample reviews). Display stays on the
     catalogue rating/reviews_count pair above; treat the sample pair as
     "from N sample reviews". NEVER `review_summary`. */
  item.sample_review_summary = detail.sample_review_summary ?? null;
  return item;
}

export function normalizeApiReview(review) {
  if (!review || typeof review !== "object") return null;
  return {
    id: review.id,
    stars: review.rating,
    title: review.title ?? "",
    copy: review.body ?? "",
    name: review.reviewer_name ?? "Anonymous",
    date: String(review.created_at ?? "").slice(0, 10),
    helpful: review.helpful ?? 0,
    /* Loop 8 (J2): the verified-purchase marker comes from the API
       (products.rs computes it from a delivered/completed order) —
       the old shape dropped it, so the PDP could never show it. */
    verified_purchase: review.verified_purchase === true,
    /* Photo reviews: the backend serves no photo field today
       (reviews table: rating/title/body/helpful only), so this is
       always [] until a photo field exists (Phase 3). Passed through
       when present so the photo strip renders real photos, never fakes. */
    photos: Array.isArray(review.photos) ? review.photos : [],
    variant: review.variant_name ?? null,
  };
}

/* ---- Catalogue endpoints (API-only) ----
   Every function returns `{ source: "api", ok, … }`. `ok: false` means
   the API was unreachable (or answered an error): the payload is the
   empty result and the caller renders its empty state. There is no
   local fallback anywhere. */

/* Loop 35 FE-1 (E1): the highest price bound the frontend will ever
   store or send — ৳10,000,000 (1 crore), ~180x the dearest catalogue
   item (৳54,299 live 2026-12-09), so clamping a huge bound to it
   never changes which products match. A bound past it (min=1e21,
   max=99999999999999999999 from a shared link) used to reach the wire
   verbatim: the API's i64 price cannot parse 1e+21 / a 20-digit
   integer, so every render 400'd, the heal poller retried the same
   400, and the shopper got a connection error with no notice.
   discovery.js clamps + notices + chips at parse time; this module
   clamps again on the wire so no caller can 400 on price. */
export const PRICE_CAP = 10_000_000;

/* Loop 37 FE-1 (E1 P3-1): the highest page number the frontend will
   ever store or send. An astronomical page (page=99999999999999999999
   from a shared link) parsed to the JS-rounded 1e20 and reached the
   wire verbatim: the API's offset math overflowed, every render
   failed, and the shopper got a false "Couldn't load products" under
   a banner naming the rounded number. 1,000,000 pages is ~24,000x
   the live catalogue's 41 pages (725 products, 2026-12-09), so
   clamping to it never changes which page a real link lands on —
   discovery.js records the clamp for an honest notice and the
   over-range path then settles on the last page; this module clamps
   again on the wire so no caller can overflow the API. */
export const PAGE_CAP = 1_000_000;

/* GET /api/v1/products — q, category, sub, brand, store, min_price,
   max_price, min_rating, choice, free_shipping, in_stock, sort, page,
   per_page. Sort: best_match, price_asc/desc, rating, newest, orders
   (frontend aliases low/high/best/new/featured also accepted). */
export async function fetchCatalogPage(params = {}) {
  /* Loop 37 FE-1: clamp to PAGE_CAP (see above) — page=1e20 400'd
     the API and rendered as a connection error. */
  const page = Math.min(PAGE_CAP, Math.max(1, Math.trunc(Number(params.page)) || 1));
  const perPage = Math.min(100, Math.max(1, Math.trunc(Number(params.per_page)) || 20));
  /* Loop 34 FE-1 (E1, defence in depth): min_price/max_price are
     integer taka on the wire — a fractional bound (min=10.5 from a
     shared link) 400'd every caller and the heal poller retried
     the same 400. Round min up / max down (the equivalent
     whole-taka bound), drop non-finite/negative bounds, and swap
     a range the rounding reversed, so no caller can 400 on price. */
  if (params.min_price !== undefined || params.max_price !== undefined) {
    params = { ...params };
    const bound = (v, round) => {
      if (v === undefined || v === null || v === "") return undefined;
      const n = Number(v);
      /* Loop 35 FE-1: clamp to PRICE_CAP — 1e21 / 999… overflow the
         API's i64 price and 400 (see PRICE_CAP above). */
      return Number.isFinite(n) && n >= 0 ? Math.min(PRICE_CAP, round(n)) : undefined;
    };
    let minPrice = bound(params.min_price, Math.ceil);
    let maxPrice = bound(params.max_price, Math.floor);
    if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice)
      [minPrice, maxPrice] = [maxPrice, minPrice];
    if (minPrice === undefined) delete params.min_price;
    else params.min_price = minPrice;
    if (maxPrice === undefined) delete params.max_price;
    else params.max_price = maxPrice;
  }
  const empty = {
    source: "api",
    ok: false,
    items: [],
    total: 0,
    page,
    per_page: perPage,
    total_pages: 0,
  };
  /* Loop 30 FE-1 (P2, defence in depth): min_rating/rating outside
     the API's 0–5 contract must never reach the wire — the invalid-
     rating sentinel (9+) did, and every caller 400'd. A threshold
     above 5 honestly matches nothing (ok empty, no request); a
     negative/NaN threshold is no filter at all and is dropped.
     discovery.js findResultsRemote already short-circuits this;
     this guard covers every other present/future caller. */
  const ratingParam = params.min_rating ?? params.rating;
  if (ratingParam !== undefined && ratingParam !== null && ratingParam !== "") {
    const r = Number(ratingParam);
    if (Number.isFinite(r) && r > 5) return { ...empty, ok: true };
    if (!Number.isFinite(r) || r < 0) {
      params = { ...params };
      delete params.min_rating;
      delete params.rating;
    }
  }
  const apiFn = getApi();
  if (!apiFn) return empty;
  /* P0-SLOW (W5): the homepage rendered 3x in quick succession
     (init render, trending render, server-state render) and each
     render re-fetched the identical page-1 query — ~1s TTFB per
     call through the tunnel. Share in-flight requests and reuse a
     successful result for 10 s: the same query within 10 s returns
     the same server data, never a stale or invented figure. Errors
     are never cached. */
  const key = `/api/v1/products${qs({ ...params, page, per_page: perPage })}`;
  const now = Date.now();
  const hit = pageCache.get(key);
  if (hit) {
    if (hit.data && now - hit.at < 10_000) return hit.data;
    if (hit.promise) return hit.promise;
  }
  const promise = (async () => {
    const res = await apiFn(key, { auth: false });
    const items = Array.isArray(res) ? res : (res.items ?? []);
    const total = Array.isArray(res) ? items.length : (res.total ?? items.length);
    return {
      source: "api",
      ok: true,
      items: items.map(normalizeApiProduct),
      total,
      page: Array.isArray(res) ? page : (res.page ?? page),
      per_page: Array.isArray(res) ? perPage : (res.per_page ?? perPage),
      total_pages: Array.isArray(res)
        ? total
          ? Math.ceil(total / perPage)
          : 0
        : (res.total_pages ?? 0),
    };
  })();
  if (pageCache.size > 50) pageCache.clear();
  pageCache.set(key, { at: now, promise });
  try {
    const data = await promise;
    pageCache.set(key, { at: Date.now(), data });
    return data;
  } catch (error) {
    pageCache.delete(key);
    noteApiError(error);
    return empty;
  }
}

/* Short-lived cache for identical /products list queries (see
   fetchCatalogPage): key -> {at, promise} while in flight, then
   {at, data} for 10 s. Module-level on purpose — every importer
   shares it. */
const pageCache = new Map();

/* GET /api/v1/products/:id — detail (flattened summary + variants,
   attributes, images, coupons, store, sample_review_summary).
   F100-L11 W1: the status rides along — a 404 (genuinely missing
   product) must NOT ride the PDP retry ladder in suite.js (up to 5
   wasted fetches over ~62 s for a product that will never appear).
   Callers treat status 404 as final; anything else (0 = back-off /
   network, 5xx = transient) stays retryable. */
export async function fetchProductDetail(id) {
  const apiFn = getApi();
  if (!apiFn) return { source: "api", ok: false, item: null, status: 0 };
  try {
    const detail = await apiFn(
      `/api/v1/products/${encodeURIComponent(id)}`,
      { auth: false },
    );
    return { source: "api", ok: true, item: normalizeApiDetail(detail), status: 200 };
  } catch (error) {
    noteApiError(error);
    return { source: "api", ok: false, item: null, status: error?.status ?? 0 };
  }
}

/* GET /api/v1/products/:id/related — same category+sub, excl. self, ≤ 12. */
export async function fetchRelatedProducts(id) {
  const apiFn = getApi();
  if (!apiFn) return { source: "api", ok: false, items: [] };
  try {
    const items = await apiFn(
      `/api/v1/products/${encodeURIComponent(id)}/related`,
      { auth: false },
    );
    return {
      source: "api",
      ok: true,
      items: (items ?? []).map(normalizeApiProduct),
    };
  } catch (error) {
    noteApiError(error);
    return { source: "api", ok: false, items: [] };
  }
}

/* GET /api/v1/products/:id/reviews — newest first, paginated. */
export async function fetchProductReviews(id, { page = 1, per_page = 20 } = {}) {
  const apiFn = getApi();
  if (!apiFn)
    return {
      source: "api",
      ok: false,
      items: [],
      total: 0,
      page,
      per_page,
      total_pages: 0,
    };
  try {
    const res = await apiFn(
      `/api/v1/products/${encodeURIComponent(id)}/reviews${qs({ page, per_page })}`,
      { auth: false },
    );
    const items = Array.isArray(res) ? res : (res.items ?? []);
    return {
      source: "api",
      ok: true,
      items: items.map(normalizeApiReview).filter(Boolean),
      total: Array.isArray(res) ? items.length : (res.total ?? items.length),
      page: Array.isArray(res) ? page : (res.page ?? page),
      per_page: Array.isArray(res) ? per_page : (res.per_page ?? per_page),
      total_pages: Array.isArray(res) ? 0 : (res.total_pages ?? 0),
    };
  } catch (error) {
    noteApiError(error);
    return {
      source: "api",
      ok: false,
      items: [],
      total: 0,
      page,
      per_page,
      total_pages: 0,
    };
  }
}

/* GET /api/v1/search/suggestions?q= — q >= 2 chars, ≤ 10 suggestions
   of type product | brand | subcategory. */
export async function fetchSearchSuggestions(q) {
  const query = String(q ?? "").trim();
  if (query.length < 2) return { source: "api", ok: true, items: [] };
  const apiFn = getApi();
  if (!apiFn) return { source: "api", ok: false, items: [] };
  try {
    const items = await apiFn(
      `/api/v1/search/suggestions${qs({ q: query })}`,
      { auth: false },
    );
    return {
      source: "api",
      ok: true,
      items: (items ?? []).map((s) => ({ type: s.type, text: s.text })),
    };
  } catch (error) {
    noteApiError(error);
    return { source: "api", ok: false, items: [] };
  }
}
