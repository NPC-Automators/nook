import { api, idempotencyKey } from "./api.js";
import { label as local, departmentLabel, displayNumber, storeLanguage } from "./store-language.js";
import { departments, departmentMap } from "./taxonomy.js";

/* NO DEMO DATA: no hardcoded stores. The store registry starts EMPTY
   (plus any store the user registered in Seller Center) and is hydrated
   from GET /stores by ensureCatalog(). A site with no stores yet simply
   has no stores — nothing is invented here. */
const baseStores = [];
export const sellerStoreId = "urban";
const storefront = read("seller-online-store", [])[0];
/* F4-01: the registry is API stores (hydrated by ensureCatalog()) +
   stores registered in Seller Center (nook-market-seller-registered-
   stores), so storeFor() / the store page / Suppliers / PDP "Sold by"
   all resolve a registered store's own products to that store. */
const registeredStores = read("seller-registered-stores", []).filter(
  (store) => store && (store.id ?? store.slug) && !baseStores.some((b) => b.id === (store.id ?? store.slug)),
).map((store) => ({ ...store, id: store.id ?? store.slug }));
export const stores = [...baseStores, ...registeredStores].map((store) =>
  store.id === sellerStoreId && storefront
    ? {
        ...store,
        name: storefront.f0 || store.name,
        headline: storefront.f1,
        description: storefront.f2,
      }
    : store,
);
/* DEMO-VISUAL-SWEEP 2026-12-06: the seed demo seller's store is named
   "Demo Store" in the backend (backend/src/seed.rs) — the word must never
   render. Mask it at the DISPLAY layer only: strip a leading "Demo " from
   the name as shown, never the stored value. Non-strings pass through. */
export const displayStoreName = (name) =>
  typeof name === "string" ? name.replace(/^Demo\s+/i, "") : name;

/* Never returns undefined: when the store is not in the (possibly
   still empty) registry, synthesize one from the product's own server
   fields so callers can always read `.name`. An empty catalogue means
   an empty store object, never a crash. */
export const storeFor = (item) => {
  const found = stores.find(
    (store) =>
      store.id === item?.seller ||
      (!item?.seller && store.categories.includes(item?.category)),
  );
  if (found) return found;
  return {
    id: item?.seller ?? "",
    name: displayStoreName(item?.store_name ?? item?.seller ?? ""),
    city: "",
    focus: "",
    categories: [],
    since: "",
    reply: "",
    initial: "",
  };
};

export function merchantListings() {
  return read("seller-products", []).map((entry) => {
    const photo = byId.get(entry.photo);
    const category = Object.hasOwn(departmentMap, entry.category) ? entry.category : "general";
    return {
      ...entry,
      category,
      seller: entry.seller ?? sellerStoreId,
      original: entry.price,
      discount: 0,
      published: entry.published === true,
      photo: photo?.id,
    };
  });
}

/* NO DEMO DATA: the catalogue starts EMPTY. It is filled only by
   ensureCatalog() from GET /products. An empty API means an empty
   `products` array — there is no local catalog.js fallback anywhere.
   (merchantListings() below stays exported for Seller Center, which
   reads the seller's own listings — it no longer feeds `products`.) */
export const products = [];
export const byId = new Map();
export const url = (view, extra = {}) =>
  "/commerce.html?" + new URLSearchParams({ view, ...extra });
export const home = (department, sub) =>
  "/?" +
  new URLSearchParams({ department, ...(sub ? { sub } : {}) }) +
  "#catalogue";
export const cash = (value) => {
  const amount = Number(value);
  return "৳" + displayNumber(Number.isFinite(amount) ? amount : 0);
};
export const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (m) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        m
      ],
  );
export const categoryName = (item) =>
  departmentLabel(departmentMap[item.category]?.name ?? "Other", departments.findIndex(([id]) => id === item.category));
/* Phase 4 — an uploaded seller photo (data URL in the product's `photos`
   array, written by Seller Center) wins over the catalogue file path. */
export const image = (item) => {
  const uploaded = (item.photos ?? []).find((photo) =>
    String(photo).startsWith("data:"),
  );
  if (uploaded) return uploaded;
  // API-hydrated products carry the full server image path
  // ("/uploads/<file>" or "/market-assets/products/<id>.webp") or a
  // remote https image URL (Wave 3 catalog: Hugging Face
  // `resolve/main/...` URLs); either wins over the id-derived path.
  if (item.image_path && /^(?:\/|https?:\/\/)/.test(String(item.image_path)))
    return item.image_path;
  /* L10 L1 P2: only a legacy local `photo` filename (e.g. "f10013")
     maps to a real file under /market-assets/products/. Never guess
     a file from the product id: API products carry UUID ids and no
     such file exists, so a photo-less product 404d on
     /market-assets/products/<uuid>.webp. No image source -> "" so
     callers render the honest "Image unavailable" placeholder
     (productImage() / nookImgFallback) instead of a failed request. */
  return item.photo ? "/market-assets/products/" + item.photo + ".webp" : "";
};

/* ---- Product images: failed loads must never render blank ----
   L4-C P1: remote images (454 catalog images are Hugging Face URLs)
   showed blank white card areas when the load failed. Every <img>
   the app renders goes through productImage() or is a raw <img> in
   a template, so the fallback lives in one place: window
   .__nookImgFallback swaps the dead <img> for the same styled
   "Image unavailable" block productImage() renders when there is no
   src at all (.product-no-image, storefront.css). A capture-phase
   document error listener covers raw <img>s too (error events do
   not bubble); the data flag keeps a failed fallback from looping. */
/* Council L2 (S-FE-2): the PDP hero is the one image that must never
   render as a broken glyph in a grey box — when its remote (Hugging
   Face) source fails, it swaps to this LOCAL placeholder image instead
   of the "Image unavailable" text block. A data-URI SVG so it needs no
   new asset file and can never 404 itself. Hero <img>s opt in with
   data-nook-hero="1" (main photo, mobile slides, desktop thumbs, zoom). */
const NOOK_IMG_PLACEHOLDER =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 800 600'%3E%3Crect width='800' height='600' fill='%23F8F8F9'/%3E%3Cg fill='none' stroke='%23C9C9D1' stroke-width='12' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='250' y='140' width='300' height='320' rx='28'/%3E%3Ccircle cx='345' cy='245' r='32'/%3E%3Cpath d='M270 430 L385 315 L455 385 L505 335 L530 360'/%3E%3C/g%3E%3C/svg%3E";
export function nookImgFallback(img) {
  if (!img || img.dataset?.nookFallbackDone) return;
  img.dataset.nookFallbackDone = "1";
  /* Hero: keep a real <img> showing the local placeholder — the
     picture frame stays a picture, never a bare grey box. */
  if (img.dataset?.nookHero) {
    img.alt = local("Image unavailable");
    img.src = NOOK_IMG_PLACEHOLDER;
    return;
  }
  const span = document.createElement("span");
  span.className = "product-no-image";
  span.setAttribute("role", "img");
  /* Loop 17 S2: the fallback block is user-visible copy — translate
     it like the template placeholder below. */
  span.setAttribute("aria-label", local("Image unavailable"));
  span.textContent = local("Image unavailable");
  img.replaceWith(span);
}
if (typeof window !== "undefined" && !window.__nookImgFallbackInstalled) {
  window.__nookImgFallbackInstalled = true;
  window.__nookImgFallback = nookImgFallback;
  document.addEventListener(
    "error",
    (e) => {
      if (e.target?.tagName === "IMG") {
        /* Loop 2 fix-up (FX2-FE): a subcategory tile photo that fails
           (remote HF URL blocked) used to become the "Image unavailable"
           text block — at 72px in a circle that reads as a broken grey
           disc. Tiles keep a real image: swap the dead src for the
           local placeholder (data-URI, can never 404) instead. */
        if (e.target.closest(".tile-thumb-img") && !e.target.dataset.nookTileFallbackDone) {
          e.target.dataset.nookTileFallbackDone = "1";
          e.target.src = NOOK_IMG_PLACEHOLDER;
          return;
        }
        nookImgFallback(e.target);
      }
    },
    true,
  );
}

export function productImage(item, alt = "", options = "") {
  const src = image(item);
  return src
    // 2026-11-29 audit: the URL is seller-controlled data — escape it
    // so a `"` in it cannot break out of the src attribute (stored XSS).
    // onerror swaps a dead image for the "Image unavailable" block
    // (L4-C P1) instead of leaving a blank card area.
    ? `<img src="${esc(src)}" alt="${esc(alt)}" ${options} onerror="window.__nookImgFallback&&window.__nookImgFallback(this)">`
    : `<span class="product-no-image" role="img" aria-label="${local("Image unavailable")}">${local("Image unavailable")}</span>`;
}

/* ---- Phase 4 — seller promotions (nook-market-seller-promotions) ----
   Seller Center → Promotions writes campaign nominations
   { event, products: [{ id, price }], status: "Joined" } and bundle deals
   { id, name, qty, off, products: [ids] }. Buyer pages read them here so a
   nominated product shows a SuperDeals badge and a bundled product shows
   its bundle tag. Campaign/bundle picks are seller listings, so the ids
   match entries in `products` / `byId` once published. */
export function sellerPromotions() {
  return read("seller-promotions", { sales: [], bundles: [], campaigns: [] });
}
export function isSuperDeal(entry) {
  return sellerPromotions().campaigns.some((c) =>
    (c.products ?? []).some((nom) => nom.id === entry.id),
  );
}
export function bundleFor(entry) {
  return sellerPromotions().bundles.find((b) =>
    (b.products ?? []).includes(entry.id),
  );
}
export function bundleUnitPrice(entry, bundle) {
  return Math.max(
    1,
    Math.round((entry.price * (100 - (bundle?.off ?? 0))) / 100),
  );
}
export function superDealBadge(entry) {
  return isSuperDeal(entry)
    ? `<span class="superdeals-badge">${local("SuperDeals")}</span>`
    : "";
}
/* The bundle a shopper can unlock on this product: a seller-promotion
   bundle first, then the product's own bundle. Unit is the price paid
   per item once the bundle quantity is reached. */
export function activeBundle(entry) {
  if (!entry) return null;
  const sellerBundle = bundleFor(entry);
  if (sellerBundle)
    return { qty: sellerBundle.qty || 1, unit: bundleUnitPrice(entry, sellerBundle) };
  if (entry.bundle)
    return {
      qty: entry.bundle.qty || 1,
      // API field is `bundle_unit_price` (round-2 rename — NEVER
      // `effective_price`); the local bundle shape keeps `unit` as well.
      unit: entry.bundle_unit_price ?? entry.bundle.unit,
    };
  return null;
}
export function bundleTag(entry) {
  const bundle = bundleFor(entry);
  if (bundle)
    return `<p class="bundle-tag">Bundle: buy ${bundle.qty} for ${cash(bundleUnitPrice(entry, bundle))} each (${bundle.off}% off)</p>`;
  if (entry?.bundle)
    return `<p class="bundle-tag">Bundle: buy ${entry.bundle.qty} for ${cash(entry.bundle.unit)} each</p>`;
  return "";
}
/* F2-04: "N more to unlock bundle price" while the held qty is below the
   bundle threshold; empty once the bundle price already applies. */
export function bundleUnlockLine(entry, qty = 0) {
  const bundle = activeBundle(entry);
  if (!bundle || qty >= bundle.qty) return "";
  return `<p class="bundle-tag">Add ${bundle.qty - qty} more to unlock bundle price (${cash(bundle.unit)} each)</p>`;
}
/* F2-09: one shared low-stock rule (stock ≤ 5, regardless of discount)
   for grid and strip cards — callers pass the stock they already computed. */
export const isLowStock = (stock) => stock > 0 && stock <= 5;
export function promoTags(entry) {
  const badge = superDealBadge(entry);
  const tag = bundleTag(entry);
  if (!badge && !tag) return "";
  return `<div class="pdp-promos">${badge}${tag}</div>`;
}
/* Sale window, shared by every banner / tile / checkout rule so
   the "Up to X% off" claim can't drift between files. maxDiscount()
   is computed from the live catalogue (40% at the last count) — never
   hardcode a bigger number in a banner.
   L4-C P3 (Loop 4 fix): there is NO backend campaign source and no
   sale end date — the old hardcoded end-date constant was a
   frontend-only value that silently switched the sale UI off after
   its date passed. It is deleted, not replaced: no new date is
   invented. isSaleLive() is therefore always true — the sale UI
   shows the live catalogue discounts, with no deadline claimed
   anywhere. The old event name is likewise retired (its date has
   passed); banners say "Big Sale" / "Sale".
   NOOK10_CAP is kept as an exported constant only (legacy imports);
   NOOK10 itself does not exist in the backend and must not be
   advertised anywhere. */
export const NOOK10_CAP = 500;
export const isSaleLive = () => true;
export const maxDiscount = () => Math.max(0, ...products.map((x) => x.discount || 0));
/* The price a shopper actually pays per unit: a bundle price only applies
   once the bundle quantity is reached (seller-promotion bundle first, then
   the product's own bundle); otherwise the retail price. DISPLAY ESTIMATE
   ONLY — the backend is the pricing authority: cart GET / checkout
   preview / checkout totals come from the server and must be displayed
   as returned, never recomputed here. The bundle unit comes from the
   API's `bundle_unit_price` field (round-2 rename — NEVER
   `effective_price`); `price` is always the qty-1 retail price. */
export function effectiveUnitPrice(entry, qty = 1) {
  if (!entry) return 0;
  let unit = entry.price;
  const sellerBundle = bundleFor(entry);
  if (sellerBundle && qty >= (sellerBundle.qty || 1))
    unit = Math.min(unit, bundleUnitPrice(entry, sellerBundle));
  const ownBundleUnit = entry.bundle_unit_price ?? entry.bundle?.unit;
  if (entry.bundle && qty >= (entry.bundle.qty || 1) && ownBundleUnit != null)
    unit = Math.min(unit, ownBundleUnit);
  return unit;
}
/* read/write (localStorage) are UI-ONLY state now (recent views, prefs,
   language, seller-demo state owned by other flows). Cart, orders, coins,
   coupons and wishlist MUST NOT use read/write — they live in the backend
   via the async stores at the end of this file. */
export function read(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem("nook-market-" + key)) ?? fallback;
  } catch {
    return fallback;
  }
}
export function write(key, value) {
  try {
    localStorage.setItem("nook-market-" + key, JSON.stringify(value));
  } catch {
    // Storage unavailable (private mode) or full: cart/checkout state
    // stays in memory for this page view instead of throwing in the
    // click/submit handler that called write().
  }
}
export function recordId(prefix) {
  return (
    prefix +
    "-" +
    Date.now().toString(36).toUpperCase() +
    "-" +
    Math.random().toString(36).slice(2, 5).toUpperCase()
  );
}
/* Bulk per-unit price — HONEST (Loop 3 W2): only a REAL bundle price
   from the API (`bundle_unit_price`, once its quantity is reached)
   ever beats the listed price. There is no tier formula: the old
   18/27/34% discounts (x0.82 / x0.73 / x0.66 at 20/50/100 units) were
   invented and checkout never honoured them, so they are gone —
   without a bundle the per-unit price is the listed price at any
   quantity. Never used for a charged total; the server is the pricing
   authority for cart / checkout totals. */
export const bulkUnitPrice = (product, quantity) => {
  if (
    product?.bundle &&
    quantity >= (product.bundle.qty || 1) &&
    product.bundle_unit_price != null
  )
    return product.bundle_unit_price;
  return product?.price ?? 0;
};

export const normalizePromoCode = (code) => String(code ?? "").trim().toUpperCase();
export const validPromoCode = (code) => /^[A-Z0-9-]{3,20}$/.test(code);
/* Canonical promo lookup. Shape matches the entries allCoupons() builds in
   suite.js: { code, percent, off, min, cap, source } — `minimum` is kept
   as an alias for the old shape. Covers every per-product coupon
   and every active seller discount; unknown or malformed codes return
   null instead of a half-filled record (a NaN percent used to flow into
   checkout totals as ৳NaN). NOOK10 is NOT synthesised here: it does
   not exist in the backend (validate → "coupon not found"), so
   advertising it would promise a discount checkout cannot pay.
   Store coupons (URBAN5/FORMA8/COMMON5) live in suite.js and are
   intentionally not duplicated here. */
/* F4-02: a seller discount only pays inside its date window and below its
   usage limit. Date-only ends are inclusive through that day; blank
   start/end means no bound; a missing limit means unlimited. */
export function sellerDiscountValid(record, now = Date.now()) {
  if (!record?.active) return false;
  if (record.start) {
    const start = Date.parse(record.start);
    if (Number.isFinite(start) && now < start) return false;
  }
  if (record.end) {
    let end = Date.parse(record.end);
    if (Number.isFinite(end)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(record.end).trim())) end += 864e5 - 1;
      if (now > end) return false;
    }
  }
  const limit = Number(record.limit);
  if (Number.isFinite(limit) && limit >= 0 && (Number(record.used) || 0) >= limit) return false;
  return true;
}
export function promoFor(code) {
  const normalized = normalizePromoCode(code);
  if (!validPromoCode(normalized)) return null;
  const product = products.find(
    (entry) => entry.coupon && normalizePromoCode(entry.coupon.code) === normalized,
  );
  if (product)
    return {
      code: product.coupon.code,
      percent: product.coupon.percent ?? 0,
      off: product.coupon.off ?? 0,
      min: product.coupon.min ?? 0,
      minimum: product.coupon.min ?? 0,
      cap: Infinity,
      source: product.name,
    };
  const record = read("seller-discounts", []).find(
    (entry) => normalizePromoCode(entry.f0) === normalized,
  );
  if (!record || !sellerDiscountValid(record)) return null;
  const percent = Number(record.f1);
  const minimum = Number(record.f2 || 0);
  if (!Number.isFinite(percent) || percent <= 0) return null;
  return {
    code: normalized,
    percent,
    off: 0,
    min: Number.isFinite(minimum) ? minimum : 0,
    minimum: Number.isFinite(minimum) ? minimum : 0,
    cap: Infinity,
    source: "Seller discount",
    /* F3-09: scoped to the store that created the code (r.store, written
       by Seller Center); legacy records without one fall back to the
       currently active store. */
    store: record.store ?? read("seller-active-store", "urban"),
  };
}

export const returnStatuses = ["Requested", "Approved", "Declined", "Received"];
export const returnStatus = (entry) => entry.status || returnStatuses[0];

export const quoteStatus = (request) =>
  request.decision || (request.offer ? "Offer ready" : "Awaiting offer");

export function updateQuote(id, changes, canUpdate) {
  const requests = read("quotes", []);
  const index = requests.findIndex((request) => request.id === id);
  if (index < 0 || !canUpdate(requests[index])) return false;
  requests[index] = { ...requests[index], ...changes };
  write("quotes", requests);
  return true;
}

export const reviews = [];
// NO DEMO DATA (removed 2026-11-28): no sample reviews — real reviews
// come from GET /products/:id/reviews. `reviewsFor` falls back to this
// empty array, so the reviews tab renders an empty state.
export const productReviews = {};
export const reviewsFor = (item) => productReviews[item.id] ?? reviews;
// NO DEMO DATA (merge fix 2026-11-28): Q&A banks are empty — the demo
// questions were deleted with the wipe and these names were left
// referenced but undefined, which threw on every product page.
export const productQuestions = {};
export const departmentQuestions = {};
export const questionsFor = (item) => [
  ...(productQuestions[item.id] ?? []),
  ...(departmentQuestions[item.category] ?? []),
];

export const variantsFor = (item) => {
  /* FX1: a missing product used to throw a raw engine TypeError here
     (`Cannot read properties of undefined (reading 'category')`) that
     reached the user as a toast — never crash on a falsy item. */
  if (!item) return ["As pictured"];
  if (item.category === "footwear")
    return ["EU 39", "EU 40", "EU 41", "EU 42", "EU 43"];
  if (
    ["women", "men"].includes(item.category) &&
    !item.name.toLowerCase().includes("sari")
  )
    return ["S", "M", "L", "XL"];
  return ["As pictured"];
};

// Plain product keys remain compatible with carts saved before variants.
export function cartItem(key) {
  return byId.get(key.split(":")[0]);
}
export function cartVariant(key) {
  const item = cartItem(key),
    suffix = key.split(":")[1];
  return !item ? "" : (variantsFor(item)[Number(suffix ?? 0)] ?? "");
}
export function cartKey(item, variant) {
  const index = variantsFor(item).indexOf(variant);
  return index > 0 ? item.id + ":" + index : item.id;
}
export function validCartKey(key) {
  return Boolean(
    cartItem(key) &&
      cartVariant(key) &&
      cartKey(cartItem(key), cartVariant(key)) === key,
  );
}

/* F2-01/F3-01: one central quantity cap — at most 99, at most the
   per-shopper limit, at most the stock. Stock is computed here with the
   same rule as discovery.js stockFor() (seller-stock override, then
   units/stock, then the catalogue default); suite-data.js cannot import
   stockFor() because discovery.js imports suite-data.js (circular). */
const stockValue = (item) => {
  if (!item) return 0;
  const overrides = read("seller-stock", {});
  return (
    overrides[item.id] ??
    item.units ??
    item.stock ??
    (Number(String(item.id).slice(-2)) % 8 === 0 ? 0 : 32)
  );
};
export function qtyCap(item) {
  if (!item) return 0;
  return Math.max(0, Math.min(99, item.maxPerShopper ?? 99, stockValue(item)));
}
/* Total units of one product held across all its variants, for the
   cross-variant cap. `entries` is any iterable of [cartKey, qty] pairs
   (suite.js's cart object entries or market.js's cart Map). */
export function cartProductTotal(item, entries) {
  if (!item) return 0;
  let total = 0;
  for (const [key, qty] of entries ?? [])
    if (cartItem(key) === item) total += qty;
  return total;
}

/* =====================================================================
   Backend stores (frontend -> backend rewire, W3).
   The backend is the source of truth for pricing, coupons, coins and
   shipping: totals displayed MUST come from server responses (cart GET /
   checkout preview / checkout), never from a frontend recompute.
   All functions below talk to the API via api.js and throw ApiError on
   failure (status 0 = backend unreachable). Nothing here uses
   read/write (localStorage) — cart/orders/coins/coupons/wishlist live
   server-side. Payment methods are DEMO ONLY: kind + label + last4,
   never a full number.
   ===================================================================== */

const API = "/api/v1";

const qs = (params = {}) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params ?? {}))
    if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
};

/* ---- Catalogue hydration ----
   `products` stays a sync array (same object identity, mutated in place
   so every existing importer keeps seeing the live catalogue). It starts
   EMPTY and is filled only by ensureCatalog() from GET /products — an
   empty API means an empty array, and an unreachable API leaves it
   empty too (no local fallback, no demo data); the next call retries. */
/* Map one API ProductSummary onto the local catalogue shape so every
   existing consumer (storeFor, image, bundle/coupon helpers, discovery)
   keeps working unchanged. Field mapping:
   store_id -> seller (+ store_name kept), reviews_count -> reviews,
   free_shipping -> freeShipping, bundle -> bundle (+ bundle_unit_price),
   image_path kept (image() prefers it), created_at -> created.
   Pure API data — nothing is merged in from any local catalogue (there
   is none any more). The API list carries no per-product coupon /
   attributes, so those stay null/empty until the detail endpoint (or
   the coupons wallet) supplies them. */
/* Map one API store row onto the local store shape. Council L1
   (S-BE-4 handoff, FX-FE): city/focus/since now map from the API
   fields when the backend ships them (city, specialties, since) —
   empty / null until then, never invented. "Example response time"
   has no source anywhere and is never rendered (see suppliersPage). */
export function normalizeApiStore(s) {
  return {
    id: s.id,
    name: displayStoreName(s.name),
    slug: s.slug ?? s.id,
    city: s.city ?? "",
    focus: s.specialties ?? "",
    categories: [],
    reply: "",
    initial: String(displayStoreName(s.name) ?? "")
      .split(/\s+/)
      .map((w) => w[0])
      .join("")
      .slice(0, 2)
      .toUpperCase(),
    rating: s.rating ?? null,
    followers: s.followers ?? 0,
    /* L24 W1 (W4-4): the store detail carries the live product total
       under products.total — pass it through so the storefront
       Seller-info card can show a real product count. */
    product_count: s.products?.total ?? s.product_count ?? 0,
    /* Slice B4 (GET /stores/:id detail): real follow count (rows in
       store_follows), tier / since / country — all NULL for existing
       stores, never invented. The list endpoint carries none of these
       except tier/since/country, so follow_count stays undefined there
       and callers fall back to `followers`. */
    follow_count: s.follow_count ?? undefined,
    tier: s.tier ?? null,
    since: s.since ?? null,
    country: s.country ?? null,
    /* Store detail (GET /stores/:id) carries the live feedback
       aggregation (avg_rating / total_feedback / positive / neutral /
       negative / positive_pct / dsr) — pass it through verbatim so
       the store page headline can use feedback.avg_rating instead
       of the stale catalogue `rating`. The list endpoint carries no
       feedback, so this stays null there and callers fall back to
       `rating`. Never invented here. */
    feedback: s.feedback ?? null,
  };
}

export function normalizeApiProduct(p) {
  return {
    id: p.id,
    category: p.category,
    sub: p.sub ?? null,
    name: p.name,
    description: p.description,
    original: p.original,
    price: p.price,
    discount: p.discount,
    rating: p.rating,
    reviews: p.reviews_count,
    sold: p.sold,
    stock: p.stock,
    created: p.created_at,
    brand: p.brand ?? null,
    seller: p.store_id,
    store_name: p.store_name,
    choice: p.choice,
    freeShipping: p.free_shipping,
    bundle: p.bundle ?? null,
    // API bundle unit price (round-2 rename — NEVER `effective_price`).
    bundle_unit_price: p.bundle_unit_price ?? p.bundle?.unit ?? null,
    maxPerShopper: p.max_per_shopper ?? null,
    attributes: {},
    sellerSku: p.seller_sku ?? null,
    warranty_type: p.warranty_type ?? null,
    warranty_months: p.warranty_months ?? null,
    warranty_policy: p.warranty_policy ?? null,
    videoUrl: p.video_url ?? null,
    video: p.video_url && /\.(mp4|webm)(\?|$)/i.test(p.video_url) ? p.video_url : null,
    coupon: null,
    // Batch C: authoritative demo/not-for-sale flag (migration 063).
    is_demo: p.is_demo === true,
    image_path: p.image_path ?? null,
  };
}

let catalogPromise = null;
let catalogLoaded = false;
/* FX1 (W24-M4): the last ensureCatalog() failure, if any — null on
   success or before the first attempt. Callers must show an error
   state when this is set instead of rendering an empty store. */
let catalogErrorMsg = null;
export const catalogLoadError = () => catalogErrorMsg;

/* Loop 11 coordinator: whether ensureCatalog() has finished (successfully,
   even with zero products). renderTodayDeals() needs it to tell "no deals"
   apart from "catalogue not hydrated yet". */
export const isCatalogLoaded = () => catalogLoaded;

/** Hydrate `products` (and `stores`) from the API — GET /products paged
 *  until all are loaded, plus GET /stores. Returns the (mutated-in-place)
 *  `products` array. An empty API is a valid result: `products` stays
 *  `[]` and every store renders its empty state — there is NO local
 *  catalog.js fallback and no demo data of any kind. On API failure the
 *  arrays likewise stay empty (never backfilled with local data); the
 *  next call retries the API. Safe to call repeatedly; concurrent calls
 *  share one in-flight request. */
export async function ensureCatalog() {
  if (catalogLoaded) return products;
  if (catalogPromise) return catalogPromise;
  catalogPromise = (async () => {
    catalogErrorMsg = null;
    try {
      // Stores hydrate alongside the catalogue (fired now, awaited
      // below); a stores failure must not fail the catalogue.
      const storesPromise = (async () => {
        try {
          const storePage = await api(`${API}/stores${qs({ page: 1, per_page: 100 })}`, {
            auth: false,
          });
          const apiStores = (Array.isArray(storePage) ? storePage : (storePage.items ?? [])).map(
            normalizeApiStore,
          );
          for (const s of apiStores)
            if (!stores.some((x) => x.id === s.id)) stores.push(s);
        } catch {
          // Stores stay as they are; products are unaffected.
        }
      })();
      const all = [];
      const perPage = 100;
      const first = await api(`${API}/products${qs({ page: 1, per_page: perPage })}`, {
        auth: false,
      });
      const firstItems = Array.isArray(first) ? first : (first.items ?? []);
      all.push(...firstItems);
      const total = Array.isArray(first) ? firstItems.length : (first.total ?? firstItems.length);
      /* W2-X4: pages 2..N fire concurrently once page 1 reveals the
         total — the old sequential loop took ~9s for 725 products
         (8 pages × ~1.1s) before brands/tiles re-painted. Pages are
         merged back in page order. */
      if (all.length < total && firstItems.length > 0) {
        /* Scan 2026-12-18 (perf P1): bounded download — at most 3 pages
           in flight (was unbounded Promise.all over the whole
           catalogue) and a hard cap of 20 pages / 2000 products per
           boot, so a growing catalogue cannot turn every first load
           into an unbounded background download. Server-side search
           still reaches products beyond the cap. */
        const MAX_CATALOG_PAGES = 20;
        const totalPages = Math.min(Math.ceil(total / perPage), MAX_CATALOG_PAGES);
        const pages = new Array(totalPages - 1);
        let nextPage = 2;
        const worker = async () => {
          while (nextPage <= totalPages) {
            const page = nextPage++;
            pages[page - 2] = await api(
              `${API}/products${qs({ page, per_page: perPage })}`, { auth: false });
          }
        };
        await Promise.all([worker(), worker(), worker()]);
        for (const res of pages) {
          const items = Array.isArray(res) ? res : (res.items ?? []);
          all.push(...items);
          if (all.length >= total) break;
        }
      }
      await storesPromise;
      const hydrated = all.map(normalizeApiProduct);
      products.length = 0;
      products.push(...hydrated);
      byId.clear();
      for (const item of hydrated) byId.set(item.id, item);
      catalogLoaded = true;
      return products;
    } catch (err) {
      // API unreachable — products/stores stay EMPTY (no local fallback,
      // no demo data); a later call retries the API. FX1: record the
      // failure instead of swallowing it silently, so the page can
      // show an honest error state rather than an empty store.
      catalogErrorMsg =
        err?.status === 0 || err?.code === "network_error"
          ? "Could not reach the Nook server."
          : "Could not load the product catalogue.";
      catalogPromise = null;
      return products;
    }
  })();
  return catalogPromise;
}

/* ---- Cart (GET /cart groups lines by store and returns the server
   subtotal plus an `unavailable` list — callers must mark those rows
   unavailable and exclude them from the subtotal; they are NOT in
   `stores`). All cart totals come from the server. ---- */
export async function getCart() {
  return api(`${API}/cart`);
}
export async function addToCart(productId, qty = 1, variantId) {
  return api(`${API}/cart`, {
    method: "POST",
    body: { product_id: productId, variant_id: variantId ?? undefined, qty },
  });
}
export async function setCartQty(productId, qty, variantId) {
  return api(`${API}/cart/${encodeURIComponent(productId)}`, {
    method: "PUT",
    body: { qty, variant_id: variantId ?? undefined },
  });
}
/* ---- Serialised cart writes (Loop 4 fix, L4-A P2) ----
   Rapid `+` clicks each read the qty from local state and fired
   setCartQty(next) concurrently — every in-flight request carried
   the same stale `next`, so 8 clicks landed as +1. Cart writes for
   one line are chained per line key: each op runs only after the
   previous one for that line resolved, and the caller re-reads the
   (server-synced) qty inside the queued op, so `next` is always
   computed from the freshest value. Different lines run in
   parallel; a rejected op never breaks the chain. */
const cartOpChains = new Map();
export function queueCartOp(key, fn) {
  const prev = cartOpChains.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  cartOpChains.set(key, run.catch(() => {}));
  return run;
}
export async function removeFromCart(productId, variantId) {
  const suffix = variantId ? qs({ variant_id: variantId }) : "";
  return api(`${API}/cart/${encodeURIComponent(productId)}${suffix}`, {
    method: "DELETE",
  });
}
export async function clearCart() {
  return api(`${API}/cart`, { method: "DELETE" });
}

/* ---- Checkout & orders ----
   checkoutPreview(payload): POST /checkout/preview, no writes; payload
   {address_id?, city?, shipping_method?, coupon_codes[]?, use_coins?}.
   doCheckout(payload): POST /checkout {address_id, phone, city?,
   shipping_method?, coupon_codes[]?, use_coins?, payment_method?} with
   a STABLE Idempotency-Key per checkout attempt (see checkoutKeyFor
   below) — the backend replays the original orders for a repeated key
   instead of creating a second order. Returns {orders: [...]} (one per store). */
export async function checkoutPreview(payload) {
  return api(`${API}/checkout/preview`, { method: "POST", body: payload });
}
/* FX1 (W12-03/W24-H4): the Idempotency-Key must be STABLE per checkout
   attempt. doCheckout() used to mint a fresh key on every call, so a
   double-click (or a retry after a lost response) created two orders —
   the backend only replays a *repeated* key. One key is kept per
   attempt signature (the checkout payload + the selected cart lines);
   it is reused while the signature is unchanged, so a retry replays
   instead of duplicating, and it is cleared on a confirmed success so
   a later, different checkout mints a fresh key. A changed cart
   mints a new key — replaying an old key against a new cart would
   return the old order. */
let checkoutAttemptKey = null;
let checkoutAttemptSignature = null;
/* Scan 2026-12-18: the key was memory-only — a reload / lost response
   after the server placed the order minted a fresh key and a retry
   could duplicate the order. Persist {key, signature} (24h) so the
   same attempt replays across reloads; cleared on confirmed success
   and purged with sensitive local data on logout (api.js). */
const CHECKOUT_ATTEMPT_STORE = "nook-checkout-attempt";
function persistCheckoutAttempt() {
  try {
    if (checkoutAttemptKey)
      localStorage.setItem(CHECKOUT_ATTEMPT_STORE, JSON.stringify({
        key: checkoutAttemptKey, signature: checkoutAttemptSignature, ts: Date.now(),
      }));
    else localStorage.removeItem(CHECKOUT_ATTEMPT_STORE);
  } catch { /* storage unavailable — memory key still applies */ }
}
function restoreCheckoutAttempt() {
  if (checkoutAttemptKey) return;
  try {
    const saved = JSON.parse(localStorage.getItem(CHECKOUT_ATTEMPT_STORE) || "null");
    if (saved?.key && saved?.signature && Date.now() - (saved.ts || 0) < 24 * 3600 * 1000) {
      checkoutAttemptKey = saved.key;
      checkoutAttemptSignature = saved.signature;
    }
  } catch { /* ignore corrupt entry */ }
}
export function checkoutKeyFor(payload, cartSignature) {
  const signature = JSON.stringify({
    payload: payload ?? {},
    cart: cartSignature ?? null,
  });
  restoreCheckoutAttempt();
  if (!checkoutAttemptKey || checkoutAttemptSignature !== signature) {
    checkoutAttemptKey = idempotencyKey();
    checkoutAttemptSignature = signature;
    persistCheckoutAttempt();
  }
  return checkoutAttemptKey;
}
export function clearCheckoutKey() {
  checkoutAttemptKey = null;
  checkoutAttemptSignature = null;
  persistCheckoutAttempt();
}
export async function doCheckout(payload, cartSignature) {
  return api(`${API}/checkout`, {
    method: "POST",
    body: payload,
    headers: { "Idempotency-Key": checkoutKeyFor(payload, cartSignature) },
  });
}
export async function getOrders(params) {
  return api(`${API}/orders${qs(params)}`);
}
export async function getOrder(id) {
  return api(`${API}/orders/${encodeURIComponent(id)}`);
}
/* GET /orders/details?ids=a,b — flat detail rows (items + history +
   store name) for several own orders in one call. suite.js
   hydrateOrderDetails() has called store.getOrderDetails since
   Council L4, but the export was missing, so hydration silently
   no-oped and order items never rendered on orders/confirmation. */
export async function getOrderDetails(ids) {
  return api(`${API}/orders/details${qs({ ids: (ids ?? []).join(",") })}`);
}
/* DELETE /orders/:id — buyer soft-delete (slice B2). The order is
   hidden from the normal list and shown only under
   GET /orders?deleted=true. Already-deleted → 409. */
export async function deleteOrder(id) {
  return api(`${API}/orders/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}
export async function cancelOrder(id) {
  return api(`${API}/orders/${encodeURIComponent(id)}/cancel`, {
    method: "POST",
    body: {},
  });
}
export async function getInvoice(id) {
  return api(`${API}/orders/${encodeURIComponent(id)}/invoice`);
}
export async function confirmReceipt(id) {
  return api(`${API}/orders/${encodeURIComponent(id)}/confirm-receipt`, {
    method: "POST",
    body: {},
  });
}
export async function getProtection(id) {
  return api(`${API}/orders/${encodeURIComponent(id)}/protection`);
}

/* ---- Coins & coupons ----
   checkIn(): POST /coins/check-in, +20 coins once per Asia/Dhaka day;
   success is 201, a repeat check-in throws ApiError 409
   (already_checked_in). exchangeCoins(): POST /coins/exchange —
   coins must be a multiple of 100, ≥ 100 (100 coins = ৳10 flat
   sitewide coupon, valid 30 days, bound to this user only); 201
   {exchange_id, coins_spent, coupon_code, coupon_value,
   coupon_expires_at, balance}; insufficient balance → 409.
   validateCoupon() is a read-only mirror — checkout is the pricing
   authority. */
export async function getCoins() {
  return api(`${API}/coins`);
}
export async function checkIn() {
  return api(`${API}/coins/check-in`, { method: "POST", body: {} });
}
export async function exchangeCoins(coins) {
  return api(`${API}/coins/exchange`, { method: "POST", body: { coins } });
}
export async function getCoupons() {
  return api(`${API}/coupons`);
}
/* Loop 15 Q2 (P1): GET /api/v1/coupons/public lists the active
   platform coupons with NO auth, so logged-out visitors can see them
   in the Coupon Center too. Same row shape as GET /coupons. */
export async function getPublicCoupons() {
  return api(`${API}/coupons/public`, { auth: false });
}
export async function validateCoupon(code, items) {
  return api(`${API}/coupons/validate`, {
    method: "POST",
    body: { code, items: items ?? [] },
  });
}
export async function collectCoupon(code) {
  return api(`${API}/coupons/${encodeURIComponent(code)}/collect`, {
    method: "POST",
    body: {},
  });
}

/* ---- Slice B4: store follows, IPR, affiliate, public stats,
   service records ---- */
export async function followStore(id) {
  return api(`${API}/stores/${encodeURIComponent(id)}/follow`, {
    method: "POST",
    body: {},
  });
}
export async function unfollowStore(id) {
  return api(`${API}/stores/${encodeURIComponent(id)}/follow`, {
    method: "DELETE",
  });
}
export async function getFollowStatus(id) {
  return api(`${API}/stores/${encodeURIComponent(id)}/follow-status`);
}
export async function getFollowedStores(params) {
  return api(`${API}/users/me/followed-stores${qs(params)}`);
}
/* ---- Store feedback (slice B4) ----
   getStoreFeedbackSummary(): GET /stores/:id/feedback-summary —
   the authoritative counts (avg_rating, total_feedback, positive /
   neutral / negative, positive_pct) computed live from the real
   reviews rows. getStoreFeedback(): GET /stores/:id/feedback —
   the review rows themselves, newest first, paginated. Callers
   must take their COUNTS from the summary, never re-aggregate a
   capped client-side fetch. */
export async function getStoreFeedbackSummary(id) {
  return api(`${API}/stores/${encodeURIComponent(id)}/feedback-summary`, {
    auth: false,
  });
}
export async function getStoreFeedback(id, params) {
  return api(`${API}/stores/${encodeURIComponent(id)}/feedback${qs(params)}`, {
    auth: false,
  });
}
export async function submitIpr(body) {
  return api(`${API}/ipr`, { method: "POST", body });
}
export async function getIpr(ref) {
  return api(`${API}/ipr/${encodeURIComponent(ref)}`);
}
export async function listIpr(params) {
  return api(`${API}/ipr${qs(params)}`);
}
export async function affiliateSignup(body) {
  return api(`${API}/affiliate/signup`, { method: "POST", body });
}
export async function getAffiliateMe() {
  return api(`${API}/affiliate/me`);
}
/* Loop 3 (W4): GET /affiliate/me/stats — the real counters (clicks,
   orders, commissions in ৳) for the signed-in affiliate. The page
   used to never call it, so no stats were ever shown. Counters are
   real and start at 0; there is no click-tracking endpoint yet. */
export async function getAffiliateStats() {
  return api(`${API}/affiliate/me/stats`);
}
export async function getPublicStats() {
  return api(`${API}/public/stats`, { auth: false });
}
export async function getServiceRecords() {
  return api(`${API}/users/me/service-records`);
}

/* ---- Wishlist ---- */
export async function getWishlist() {
  return api(`${API}/wishlist`);
}
/* Batch C — opt-in shared wishlist: the owner mints a revocable
   random token; only that token resolves the public read-only
   view (items only, no owner name/email/id). A bare user id
   no longer works. */
export async function getSharedWishlist(token) {
  return api(`${API}/wishlist/shared/${encodeURIComponent(token)}`, { auth: false, authRequired: false });
}
export async function createWishlistShare() {
  return api(`${API}/wishlist/share`, { method: "POST", body: {} });
}
export async function addWishlist(id) {
  return api(`${API}/wishlist`, { method: "POST", body: { product_id: id } });
}
export async function removeWishlist(id) {
  return api(`${API}/wishlist/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/* ---- Profile, addresses, payment methods ----
   updateProfile(patch): PATCH /auth/me, {name?, phone?} only — the
   backend rejects an email change. Addresses carry the live-form
   fields (slice B1, migration 009): recipient, address_line,
   address_line_2 (optional), city, country, state, postal_code
   (3–20 chars) — country/state/postal_code are required on create
   and on PATCH of a legacy row. Phone, when given, must be a BD
   mobile (01XXXXXXXXX — the API rejects the +880 form with 400).
   Payment methods are DEMO ONLY: kind (bkash|nagad|card|cod) + label +
   last4 (exactly 4 digits when given, never a full number). */
export async function getProfile() {
  return api(`${API}/auth/me`);
}
export async function updateProfile(patch) {
  return api(`${API}/auth/me`, { method: "PATCH", body: patch });
}
/* Batch A: suite.js STORE_FNS has always listed changePassword but
   the export was missing, so the Settings form could never reach
   the backend. POST /auth/change-password {current_password,
   new_password, otp_code?} — otp_code is the emailed confirmation
   code required when current_password is empty (social-only
   account with no password yet); omitted otherwise. Success bumps
   token_version (every session revoked); the caller signs out
   locally and opens sign-in for the new password. */
export async function changePassword(currentPassword, newPassword, otpCode) {
  return api(`${API}/auth/change-password`, {
    method: "POST",
    body: {
      current_password: currentPassword,
      new_password: newPassword,
      ...(otpCode ? { otp_code: otpCode } : {}),
    },
  });
}
export async function getAddresses() {
  return api(`${API}/addresses`);
}
export function addressBody(a) {
  return {
    label: a.label,
    recipient: a.recipient,
    phone: a.phone,
    address_line: a.address_line ?? a.address,
    address_line_2: a.address_line_2 ?? a.apt ?? undefined,
    city: a.city,
    country: a.country ?? "Bangladesh",
    state: a.state,
    postal_code: a.postal_code ?? a.zip,
    is_default: a.is_default,
  };
}
export async function addAddress(a) {
  return api(`${API}/addresses`, {
    method: "POST",
    body: addressBody(a),
  });
}
export async function updateAddress(id, a) {
  return api(`${API}/addresses/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: addressBody(a),
  });
}
export async function setDefaultAddress(id) {
  return api(`${API}/addresses/${encodeURIComponent(id)}/set-default`, {
    method: "POST",
    body: {},
  });
}
export async function deleteAddress(id) {
  return api(`${API}/addresses/${encodeURIComponent(id)}`, { method: "DELETE" });
}
export async function getPaymentMethods() {
  return api(`${API}/payment-methods`);
}
export async function addPaymentMethod(m) {
  // DEMO ONLY — kind + label + last4, never a full card/account number.
  return api(`${API}/payment-methods`, {
    method: "POST",
    body: {
      kind: m.kind,
      label: m.label,
      last4: m.last4,
      is_default: m.is_default,
    },
  });
}
export async function setDefaultPaymentMethod(id) {
  return api(`${API}/payment-methods/${encodeURIComponent(id)}/set-default`, {
    method: "POST",
    body: {},
  });
}
export async function deletePaymentMethod(id) {
  return api(`${API}/payment-methods/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

/* ---- Notifications ---- */
export async function getNotifications(params) {
  return api(`${API}/notifications${qs(params)}`);
}
export async function getUnreadCount() {
  return api(`${API}/notifications/unread-count`);
}
export async function markNotificationRead(id) {
  /* Loop 2 fix-up (FX2-FE, BE-2 handoff): pass ?lang=bn so the backend
     renders the read receipt in Bangla for BN users (defaults to EN). */
  return api(`${API}/notifications/${encodeURIComponent(id)}/read${qs({ lang: storeLanguage() === "bn" ? "bn" : undefined })}`, {
    method: "POST",
    body: {},
  });
}
export async function markAllNotificationsRead() {
  return api(`${API}/notifications/read-all`, { method: "POST", body: {} });
}

/* ---- Disputes ----
   openDispute(payload): {order_id, type: return|refund|not_received|
   damaged, reason, evidence_urls?[]} -> 201 {status: "open"}; at most
   one open dispute per order (second -> 409). replyDispute() works
   while the dispute is open/waiting_seller; resolved/closed -> 409. */
export async function openDispute(payload) {
  return api(`${API}/disputes`, { method: "POST", body: payload });
}
export async function getDisputes(params) {
  return api(`${API}/disputes${qs(params)}`);
}
export async function getDispute(id) {
  return api(`${API}/disputes/${encodeURIComponent(id)}`);
}
export async function getDisputeMessages(id) {
  return api(`${API}/disputes/${encodeURIComponent(id)}/messages`);
}
export async function replyDispute(id, message) {
  return api(`${API}/disputes/${encodeURIComponent(id)}/reply`, {
    method: "POST",
    body: { message },
  });
}

/* Restored missing export (06785b27 frontend import fix, 2026-12-10) */
export function remove(key) {
  try {
    localStorage.removeItem("nook-market-" + key);
  } catch {
    // Nothing stored, or storage unavailable — same tolerance as read().
  }
}
