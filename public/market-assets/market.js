/* Nook Market homepage (market.js) — API-only rewire (W5).
 *
 * The catalogue, cart, wishlist, orders and coupons all come from the
 * Rust backend (port 3001) via api.js (W1) and the shared stores in
 * suite-data.js (W3). There is NO local fallback: if the API has no
 * products (or is unreachable) the page renders clean empty states —
 * never demo products.
 * Pricing/totals always come from server responses; discounts are
 * never computed locally (validateCoupon is the read-only preview,
 * checkout is the authority). Bundle prices use `bundle_unit_price`
 * (never `effective_price`). Payments stay demo-only. */
import { api, isLoggedIn } from "./api.js";
import {
  ensureCatalog,
  isCatalogLoaded,
  products,
  byId,
  stores,
  displayStoreName,
  getCart,
  addToCart,
  setCartQty,
  queueCartOp,
  getOrders,
  getOrder,
  getCoupons,
  getPublicCoupons,
  validateCoupon,
  getWishlist,
  addWishlist,
  removeWishlist,
  productImage,
  image,
  bulkUnitPrice,
  esc,
  storeFor,
  bundleFor,
  bundleTag,
  activeBundle,
  isLowStock,
  read,
  write,
} from "./suite-data.js";
import {
  searchState,
  invalidFilterParams,
  sellerParamValue,
  storeForSellerParam,
  invalidFilterNoticeHTML,
  invalidModifierNoticeHTML,
  urlState,
  stateParams,
  searchFilters,
  filterChips,
  applyFilters,
  findResults,
  findResultsRemote,
  fetchProductsPageRepeated,
  API_ONLY_DEPARTMENTS,
  hasVisibleBrand,
  refreshBrands,
  refreshDepartments,
  pageLinks,
  ratingFor,
  ratingLabel,
  salesFor,
  stockFor,
  available,
  resolveSubName,
  didYouMean,
  typoPartialReserve,
  categoryGroups,
  groupDepartments,
  PRICE_PRESETS,
  brands,
} from "./discovery.js";
import { departments, departmentMap } from "./taxonomy.js";
import { fetchCatalogPage, apiBackoffRemainingMs, clearApiBackoff } from "./catalog.js";
import { showLogin, showRegister } from "./auth.js";
import { icons } from "./icons.js";
import { label as local, t, displayNumber, departmentLabel, pctOffLabel, soldLabel, bnDigits, applyStaticLabels } from "./store-language.js";
import { storefrontHeader, bindStorefrontHeader, skeletonGridHTML, updateBottomNavCart, noImageTile } from "./storefront.js";

const categories = {
  all: ["All products", "squares-four"],
  deals: ["Today’s deals", "lightning"],
  women: ["Women’s fashion", "dress"],
  men: ["Men’s fashion", "t-shirt"],
  footwear: ["Footwear", "sneaker"],
  accessories: ["Accessories", "handbag"],
  beauty: ["Beauty", "sparkle"],
  tech: ["Tech", "devices"],
  home: ["Home & living", "house"],
  /* Homepage rebuild (2026-12-06): reference nav groups — the display
     names the catalogue title + category cards use. */
  electronics: ["Electronics", "devices"],
  fashion: ["Fashion", "t-shirt"],
  "home-living": ["Home & Living", "house"],
  "beauty-health": ["Beauty & Health", "sparkle"],
};
/* Loop 38 FE-1 (F1-6): the tech department's taxonomy name is
   "Electronics" and departmentLabel() maps its index to
   ইলেকট্রনিকস — byte-identical to the electronics group, so BN
   shoppers saw two different departments with one name. Taxonomy /
   store-language are not FE-1 files; this surface helper gives tech
   its distinct identity (Tech / টেক) everywhere market.js renders a
   department name. Other departments keep departmentLabel(). */
const deptDisplayLabel = (id, english) =>
  id === "tech"
    ? t("Tech", "টেক")
    : departmentLabel(english, departments.findIndex(([key]) => key === id));
/* Coupon system OFF (user decision 2026-12-03): NOOKBF500 / NOOKBF370
   are left to expire (2026-12-04 07:59) with no extension and no
   replacement — so the hero no longer advertises any coupon codes.
   The hero coupon tiles + their render call were removed here; the
   coupons wallet page, checkout coupon application and backend are
   untouched. */
/* D-04 DECISION (taken, not silent): the "% OFF" headline figure is
   COMPUTED from live catalogue data — the top discount in the
   catalogue right now — never hard-coded 80%/90%. With no discount
   in the catalogue the headline carries no % figure at all. Same
   topDiscount() the SuperDeals view already uses. */
const topDiscount = () =>
  Math.max(0, ...catalog.map((item) => item.discount || 0));
/* Homepage rebuild (2026-12-06): the reference hero is a fixed
   headline ("Big Sale, / daily deals" — no % claim, so no computed
   headline is needed) with ONE large product photo that rotates
   through the top-discounted local-image products, dots only, no
   arrows. Rotation pauses on hover. */
let heroSlideIdx = 0;
let heroSlides = [];
let heroRotationPaused = false; // hover
let heroUserPaused = false; // Audit U04: explicit Pause button
let heroFocusWithin = false; // Audit U04: keyboard focus inside hero
let heroHoverBound = false;
let heroDotsBound = false;
let heroRotationTimer = null;
/* Homepage rebuild (2026-12-06): the reference's 4 Shop by Category
   cards — group ids (see discovery.js categoryGroups), not single
   departments. renderDepartmentTiles picks each card's 4 thumbnails
   from live data across the group's departments. */
const departmentGroups = [
  ["Electronics", "electronics"],
  ["Fashion", "fashion"],
  ["Home & Living", "home-living"],
  ["Beauty & Health", "beauty-health"],
];
/* API-only catalogue view. `catalog` is [] until the API proves it has
   products — the local demo catalogue is never rendered. After a
   successful hydration it IS the shared `products` array (W3 mutates
   it in place), so it stays live. */
let catalog = [];
let apiCatalogEmpty = true;
/* Loop 1 W2: hydration ATTEMPT finished (success or failure) — the
   hero tiles use this to tell "catalogue still loading" (show
   skeleton tiles) from "catalogue confirmed empty" (show nothing). */
let catalogHydrated = false;
/* Loop 13 W2: NO local byId snapshot any more. market.js used to build
   its own `byId` Map once at boot (buildCatalogDerived) — after a LATE
   hydration (API down at boot, healed on retry) suite-data's catalogue
   was filled but this map stayed empty, so every byIdOf reader
   (coupons, save buttons, cart lines, quick view, the cart +/-
   handler) resolved nothing. suite-data.js already exports
   the LIVE map (imported above; ensureCatalog() mutates it in place),
   and suite.js already reads it directly — this file now does the
   same, so every byIdOf call sees late hydration with no refresh. */
const byIdOf = (id) => byId.get(id);
/* Loop 13 W2: staleness marker for the derived sets below — the
   catalogue length buildCatalogDerived() last ran against. The old
   refreshCatalogDerived() used `byId.size` as its "derived data is
   stale" signal; with the live map that size is always current, so
   the derived catalogue coupons
   would never rebuild after a late hydration. A length change is a
   sufficient signal here: ensureCatalog() only ever replaces the
   whole catalogue (empty -> N), never edits it in place. */
let derivedForCount = -1;
/* Catalogue-derived coupons — built ONLY when the API
   catalogue is non-empty. The API wallet (logged-in) wins over this
   list whenever it has loaded; see displayCoupons(). */
let couponCodes = [];
/* GET /coupons wallet, normalised (null = not loaded / logged out).
   An empty array means the API wallet is genuinely empty. */
let walletCoupons = null;
/* Council Loop 13 (FE-1, deals scroll CLS 0.14455): coupon presence is
   only known after the wallet/public fetch, which used to land in
   refreshServerState AFTER the deals view had painted coupon-less —
   the carousel+link then inserted +122px above the catalogue
   (122/844 = 0.14455 with the catalogue filling the viewport, the
   0.01661 strip detach at the top). couponFetchDone flips when that
   fetch settles (early boot fetch or refreshServerState);
   dealsCouponReserved records that the deals skeleton reserved the
   coupon block, so renderDealsView holds a same-height placeholder
   until the fetch resolves instead of dropping/inserting 122px. */
let couponFetchDone = false;
let dealsCouponReserved = false;
/* Council Loop 18 FE-1: a guest signing in IN PLACE on deals had no
   reserve (guests correctly reserve nothing), so the wallet strip
   inserted +122px 1.65–3.59s after the submit click — outside the
   500ms input-exclusion window, CLS 0.0149 EN / 0.01387 BN @390.
   dealsAuthReserve marks a placeholder pre-reserved at auth submit
   (see reserveDealsWalletForAuth below) until the post-login wallet
   fetch settles and renderDealsView swaps it for the real strip (or
   collapses it for a settled-empty wallet). */
let dealsAuthReserve = false;
/* Loop 15 Q2 (P1): active platform coupons from the PUBLIC endpoint
   (no auth) — the only coupon source a logged-out visitor has. The
   wallet API is auth-gated, so without this the Coupon Center told
   logged-out visitors "No coupons right now" while NOOKBF370/500
   were live. Null = not loaded yet. */
let publicCoupons = null;
let hasDealCards = false;
let hasDeptTiles = false;
let loggedIn = isLoggedIn();
/* Server cart: last GET /cart (or add/set) CartResponse, or null when
   logged out / never loaded. All drawer quantities and totals come
   from here — never recomputed locally. */
let serverCart = null;
/* L12 P2: in-flight Add guard for the home/cart +/- buttons — the
   queue serialises writes but doesn't dedupe them, so two rapid +
   clicks queued two addToCart(1) ops and landed qty 2. */
const pendingCartAdds = new Set();
/* Server wishlist product ids (logged-in only). */
let saved = new Set();
const get = (id) => document.getElementById(id);
const price = (amount) => "৳" + displayNumber(amount);
function buildCatalogDerived() {
  /* Loop 13 W2: byId is NOT built here any more — see the note above:
     suite-data's live map is the single source. This function still
     builds the catalogue coupons that derive from `catalog`. */
  derivedForCount = catalog.length;
  /* Unique threshold coupons from the catalogue, best saving first.
     Percent codes pay their percent at checkout — the baked flat `off`
     in the data is forced to 0 here so the tile can't promise a flat
     amount checkout won't pay. The product scope is carried on each
     code (product + productName) so tiles label it honestly. FE-1:
     NOOK10 is NOT synthesised — it does not exist in the backend, so
     no tile may advertise it. Only coupons the catalogue actually
     carries appear here. On an empty API there are no catalogue
     coupons at all. */
  couponCodes = apiCatalogEmpty
    ? []
    : [
        ...new Map(
          catalog
            .filter((item) => item.coupon?.code)
            .map((item) => [item.coupon.code, { ...item.coupon, off: item.coupon.percent ? 0 : item.coupon.off ?? 0, product: item.id, productName: item.name }]),
        ).values(),
      ].sort((a, b) => (b.off || 0) - (a.off || 0) || (b.percent || 0) - (a.percent || 0)).slice(0, 6);
}
/* Coupons to show: the API wallet when it has loaded (its scope —
   sitewide / store / product — comes from the backend), else the
   public platform coupons + the catalogue-derived list (deduped by
   code, public first), so logged-out visitors see the live platform
   codes too. Either way the tile scope label comes from the
   coupon's own scope, never a blanket "on any order" promise. */
function displayCoupons() {
  if (walletCoupons) return walletCoupons;
  const seen = new Set();
  return [...(publicCoupons ?? []), ...couponCodes].filter((coupon) => {
    if (!coupon?.code || seen.has(coupon.code)) return false;
    seen.add(coupon.code);
    return true;
  });
}
/* Normalise one public-coupon row to the tile shape (same fields the
   wallet mapping in refreshServerState() produces, plus the server
   stacking_type / is_select so couponTypeOf() classifies it right).
   Accepts a bare array or a {items|coupons} page. */
function normalisePublicCoupons(raw) {
  const rows = Array.isArray(raw) ? raw : (raw?.items ?? raw?.coupons ?? []);
  return (Array.isArray(rows) ? rows : [])
    .filter((coupon) => coupon?.code && coupon.active !== false)
    .map((coupon) => ({
      code: coupon.code,
      percent: coupon.kind === "percent" ? coupon.percent || 0 : 0,
      off: coupon.kind === "percent" ? 0 : coupon.off || 0,
      min: coupon.min_spend || 0,
      cap: coupon.max_discount ?? null,
      expires_at: coupon.expires_at ?? null,
      scope: coupon.scope || "sitewide",
      product: coupon.product_id ?? null,
      productName: coupon.product_id
        ? (byIdOf(coupon.product_id)?.name ?? coupon.product_id)
        : null,
      store: coupon.store_id ?? null,
      storeName: coupon.store_id
        ? (stores.find((store) => store.id === coupon.store_id)?.name ?? coupon.store_id)
        : null,
      stacking_type: coupon.stacking_type ?? null,
      is_select: coupon.is_select ?? false,
    }))
    .sort((a, b) => (b.off || 0) - (a.off || 0) || (b.percent || 0) - (a.percent || 0));
}
/* Wallet rows -> tile shape. Shared by refreshServerState() and the
   early boot coupon fetch (Loop 13 FE-1) so both produce identical
   coupons and the second fetch never changes the deals height. */
function normaliseWalletCoupons(wallet) {
  return (Array.isArray(wallet) ? wallet : [])
    .filter((coupon) => coupon.active !== false)
    .map((coupon) => ({
      code: coupon.code,
      /* Percent codes pay their percent; a baked flat `off` on a
         percent code is ignored (same rule as checkout). */
      percent: coupon.kind === "percent" ? coupon.percent || 0 : 0,
      off: coupon.kind === "percent" ? 0 : coupon.off || 0,
      min: coupon.min_spend || 0,
      cap: coupon.max_discount ?? null,
      /* D-07: carry the expiry through so wallet coupons can show
         "Valid until …" like catalogue coupons. */
      expires_at: coupon.expires_at ?? null,
      scope: coupon.scope || "sitewide",
      product: coupon.product_id ?? null,
      productName: coupon.product_id
        ? (byIdOf(coupon.product_id)?.name ?? coupon.product_id)
        : null,
      store: coupon.store_id ?? null,
      storeName: coupon.store_id
        ? (stores.find((store) => store.id === coupon.store_id)?.name ?? coupon.store_id)
        : null,
    }))
    .sort((a, b) => (b.off || 0) - (a.off || 0) || (b.percent || 0) - (a.percent || 0));
}
/* PK-F-B coupon types + Coupon Center tiles. Slice B3: the backend
   DOES carry a type — `stacking_type` ("platform" | "store" |
   "select") and `is_select` on wallet coupons (coupons.rs: a coupon
   is Select when is_select is set or it is product-scoped). Type is
   taken from the server field when present; the store-based
   classification below is only the fallback for catalogue-derived
   coupons, which carry no server type. */
function couponStoreOf(coupon) {
  if (coupon.store) return coupon.store;
  if (coupon.product) return byIdOf(coupon.product)?.seller ?? null;
  return null;
}
function couponTypeOf(coupon) {
  if (coupon.stacking_type === "select" || coupon.stacking_type === "platform" || coupon.stacking_type === "store")
    return coupon.stacking_type;
  if (coupon.is_select) return "select";
  return couponStoreOf(coupon) ? "store" : "platform";
}
/* Departments a coupon belongs to, from real catalogue data only:
   a product coupon lives in its product's department; a store coupon
   lives in every department its store sells in. Sitewide coupons
   belong to no department (they show under "All" only). */
function couponDeptsOf(coupon) {
  if (coupon.product) {
    const item = byIdOf(coupon.product);
    return item?.category ? [item.category] : [];
  }
  const storeId = couponStoreOf(coupon);
  if (!storeId) return [];
  return [...new Set(catalog.filter((item) => item.seller === storeId).map((item) => item.category))];
}
/* Copy-code tile (live AliExpress correction: the Coupon Center has
   NO Claim/Collect button — claiming = copy the code, enter it at
   checkout). The red "Copy" pill reuses the existing [data-copy] /
   copyCode() flow: clipboard + "Copied" feedback + live server
   validation when signed in. Expiry shows as "Valid until <date>"
   wherever expires_at exists (wallet coupons carry it, D-07). */
/* Council L5 (S-FE-2, E6-P3-4): the demo-scrubbed display name of the
   only store is the generic word "Store" — in BN the locative
   "স্টোরে" already says "at the store", so "Store স্টোরে" reads
   doubled. When the name is that generic word, BN shows just the
   locative; a real store name keeps "X স্টোরে". EN is unchanged. */
const storeScopeSuffix = (name) => {
  /* A slug/id ("demo-store") resolves to the store's display name
     first — a slug must never leak into buyer-facing copy. */
  const store = stores.find((s) => s.id === name || s.slug === name);
  const shown = displayStoreName(store?.name ?? name);
  return t(` · at ${esc(shown)}`, shown === "Store" ? " · স্টোরে" : ` · ${esc(shown)} স্টোরে`);
};
function couponTileHTML(coupon) {
  const type = couponTypeOf(coupon);
  const deal = coupon.percent ? pctOffLabel(coupon.percent) : coupon.off ? t(`${price(coupon.off)} OFF`, `${price(coupon.off)} ছাড়`) : "";
  const storeId = couponStoreOf(coupon);
  const storeName = storeId ? (displayStoreName(stores.find((store) => store.id === storeId)?.name) ?? storeId) : null;
  /* Loop 13 W2: resolve the product name LIVE. normalisePublicCoupons()
     and the wallet mapping bake productName at load, when the catalogue
     may still be unhydrated (late hydration) — a baked raw id would
     stick on the tile forever. byIdOf reads suite-data's live map, so
     any render after hydration shows the real name. The baked value
     stays only as a fallback for products since deleted. (No live
     coupon is product-scoped today — 0 catalogue coupons, wallet +
     public are store/sitewide — so this is verified by code + the
     store-scope tile below, not by a live product-scope tile.) */
  const productName = coupon.product ? (byIdOf(coupon.product)?.name ?? coupon.productName ?? coupon.product) : null;
  return `<article class="coupon-tile">
    <div class="coupon-tile-main">
      <span class="coupon-type-badge coupon-type--${type}">${local(type === "store" ? "Store" : type === "select" ? "Select" : "Platform")}</span>
      ${deal ? `<strong>${esc(deal)}</strong>` : ""}
      ${coupon.min ? `<small>${t(`on orders ${price(coupon.min)}+`, `${price(coupon.min)}+ অর্ডারে`)}</small>` : ""}
      ${coupon.product ? `<small>${t(`on ${esc(productName)}`, `${esc(productName)} পণ্যে`)}</small>` : storeName ? `<small>${storeScopeSuffix(storeName)}</small>` : ""}
      ${coupon.cap ? `<small>${t(`max ${price(coupon.cap)} off`, `সর্বোচ্চ ${price(coupon.cap)} ছাড়`)}</small>` : ""}
      ${coupon.expires_at ? `<small>${t(`Valid until ${esc(String(coupon.expires_at).slice(0, 10))}`, `${esc(String(coupon.expires_at).slice(0, 10))} পর্যন্ত বৈধ`)}</small>` : ""}
      <code>${t("Code: ", "কোড: ")}${esc(coupon.code)}</code>
    </div>
    <button type="button" class="coupon-copy" data-copy="${esc(coupon.code)}">${local("Copy")}</button>
  </article>`;
}
let couponCenterDept = "all";
function couponCenterSection() {
  let el = get("coupon-center-view");
  if (!el) {
    el = document.createElement("section");
    el.id = "coupon-center-view";
    el.className = "coupon-center-view";
    const anchor = get("deals-view");
    if (anchor?.after) anchor.after(el);
    else get("main")?.append(el);
  }
  return el;
}
/* PK-F-B — Coupon Center (?view=coupons). Platform coupons list whole;
   store coupons get real filter pills (All + every department that
   actually has a store coupon) with an honest empty state when a
   filter has none. Stacking rule shown honestly: 1 platform + 1 store
   + 1 Select — the server enforces it (preview placeable:false, or a
   checkout 400 naming the bucket). F2-18: no Select coupon exists in
   the live DB yet (is_select=0 on every product coupon), so the
   Select section only renders when a coupon actually carries the
   type — the stacking rule is real, the coupons are not here yet. */
function renderCouponCenterView(show) {
  const el = couponCenterSection();
  el.hidden = !show;
  if (!show) return;
  const coupons = displayCoupons();
  const platform = coupons.filter((coupon) => couponTypeOf(coupon) === "platform");
  const store = coupons.filter((coupon) => couponTypeOf(coupon) === "store");
  const select = coupons.filter((coupon) => couponTypeOf(coupon) === "select");
  const storeDepts = [...new Set(store.flatMap((coupon) => couponDeptsOf(coupon)))];
  if (couponCenterDept !== "all" && !storeDepts.includes(couponCenterDept)) couponCenterDept = "all";
  const shownStore = couponCenterDept === "all" ? store : store.filter((coupon) => couponDeptsOf(coupon).includes(couponCenterDept));
  /* Loop 51 FE-1 round 2 (R item 6 residue): the head h2 is promoted
     to h1 and the coupon sections' h3s to h2 (api.js bridge), so the
     guest/empty state — no sections at all — jumped h1 -> footer h3.
     The empty state now carries its own sr-only h2 section heading
     (a real h2, not h3: the bridge only rewrites section > h3 and
     would drop the sr-only class). No visual change. */
  el.innerHTML = `
    <header class="coupon-center-head">
      <h2>${local("Coupon Center")}</h2>
      <p>${local("Coupons are copy-code tiles — copy a code and enter it at checkout. You can stack up to 3 codes: at most one Platform coupon, one Store coupon and one Select coupon. The server refuses two codes from the same bucket.")}</p>
      <p><a href="/commerce.html?view=account&amp;tab=coupons">${local("Coupons in your wallet")} ›</a></p>
    </header>
    ${!coupons.length ? `<section aria-labelledby="cc-available"><h2 id="cc-available" class="sr-only">${t("Available coupons", "উপলব্ধ কুপন")}</h2><p class="empty">${local("No coupons right now — check back when stores add new codes.")}${loggedIn ? "" : " " + local("Sign in to see the coupons saved to your account.")}</p></section>` : `
    ${platform.length ? `<section aria-labelledby="cc-platform"><h3 id="cc-platform">${local("Platform coupons")}</h3><div class="coupon-tiles">${platform.map(couponTileHTML).join("")}</div></section>` : ""}
    ${select.length ? `<section aria-labelledby="cc-select"><h3 id="cc-select">${local("Select coupons")}</h3><div class="coupon-tiles">${select.map(couponTileHTML).join("")}</div></section>` : ""}
    <section aria-labelledby="cc-store"><h3 id="cc-store">${local("Store coupons")}</h3>
      ${!store.length ? `<p class="empty">${local("No store coupons right now.")}</p>` : `<div class="coupon-pills" role="group" aria-label="${local("Store coupon departments")}">${["all", ...storeDepts].map((key) => `<button type="button" class="coupon-pill" data-coupon-dept="${esc(key)}" aria-pressed="${couponCenterDept === key}">${key === "all" ? local("All") : esc(deptDisplayLabel(key, departmentMap[key]?.name ?? key))}</button>`).join("")}</div>
      ${shownStore.length ? `<div class="coupon-tiles">${shownStore.map(couponTileHTML).join("")}</div>` : `<p class="empty">${local("We couldn't find any coupon codes for this department yet.")}</p>`}`}
    </section>`}`;
}
let choiceOnly = false;
let dealDept = "all";
/* Copy a code, then — when signed in — validate it against the live
   server cart via POST /coupons/validate and announce what the API
   says (discount, or the reason it doesn't apply). Copying never
   blocks on validation, and nothing is claimed without the API. */
async function copyCode(code, button) {
  const done = (note) => {
    button.textContent = local("Copied");
    announce(note ?? `Code ${code} copied`);
    setTimeout(() => { button.textContent = local("Copy"); }, 2000);
  };
  const fail = () => {
    button.textContent = code;
    announce(`Code: ${code}`);
  };
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      fail();
      return;
    }
  } else {
    fail();
    return;
  }
  if (!loggedIn) {
    done();
    return;
  }
  try {
    /* Loop 13 P2: validate must see the variant — without variant_id
       a variant line prices at its base price and the "৳X off your
       cart" toast understates the discount, same bug as the checkout
       manual-apply status (suite.js checkoutItemsPayload). */
    const items = (serverCart?.stores ?? []).flatMap((group) =>
      (group.lines ?? []).map((line) => ({ product_id: line.product_id, ...(line.variant_id ? { variant_id: line.variant_id } : {}), qty: line.qty })),
    );
    const result = await validateCoupon(code, items);
    if (result?.valid)
      done(
        result.discount > 0
          ? `Code ${code} copied · ${price(result.discount)} off your cart`
          : `Code ${code} copied · valid for your cart`,
      );
    else done(`Code ${code} copied · ${result?.reason ?? "not valid for your cart"}`);
  } catch {
    done();
  }
}
const visual = (name) =>
  `<span class="glyph" style="--icon:url('${icons[name]}')" aria-hidden="true"></span>`;
/* L10 L1 P2: never guess a product image path. The old branch built
   `/market-assets/products/<id>.webp` from the product id, a file
   that does not exist for API products (UUID ids), so every
   photo-less product 404d. productImage() renders the real image
   when one exists; a photo-less product gets the Loop 21 visual
   no-image tile (noImageTile, storefront.js) instead of the bare
   "Image unavailable" text span — no failed request either way. */
/* Loop 29 FE-1 (E8 P3-3): card/category/line images carried alt="" and
   no width/height. Alt is the product name (the wrapping button/link
   aria-label still names the control); every photo() surface
   reserves its box in CSS (aspect-ratio / fixed height), so the
   attributes are pure insurance — no geometry change, CLS 0.
   Loop 39 FE-1 (F1-5): declared 384x512 (the catalogue's modal
   natural size, portrait 3:4) instead of the old square 600x600
   claim; boxes stay square/contain, declared aspect now honest. */
const photo = (item, extra = "") =>
  !item || !image(item)
    ? noImageTile()
    : productImage(item, item.name ?? "", 'loading="lazy" decoding="async" width="384" height="512"');
/* Stars that match the numeric rating (cards used to show a fixed ★★★★). */
const stars = (rating) => {
  const filled = Math.max(0, Math.min(5, Math.round(rating)));
  return "★".repeat(filled) + "☆".repeat(5 - filled);
};
document.querySelectorAll("[data-icon]").forEach((el) => {
  el.innerHTML = visual(el.dataset.icon);
});

const panel = get("panel");
const body = get("panel-body");
/* Council Loop 4 (SFE1, P3): #panel-title no longer exists in the static
   markup (empty 0×0 h2 shell at rest) — the panel title is created on
   first open, so the dialog has a real visible title + aria-labelledby
   target when open and no empty heading when closed. */
function panelTitle() {
  let el = get("panel-title");
  if (el) return el;
  el = document.createElement("h2");
  el.id = "panel-title";
  panel.querySelector(".panel-head")?.prepend(el);
  /* Council L6 (FX6-FE-A, E3-P3): the dialog used to carry a static
     aria-labelledby="panel-title" in index.html, but no such element
     exists until this function creates it — a dangling reference at
     page load and after any auth-first-use close. Label the dialog
     here, when the target exists; the h2 persists after creation, so
     the reference stays live for every later panel use. */
  panel.setAttribute("aria-labelledby", "panel-title");
  return el;
}
const compact = matchMedia("(max-width: 760px)");
let state = searchState(new URLSearchParams(location.search));
/* Loop 49 FE-1 (E1 P3-1): an attr-only URL (?attr_Color=Black) is a
   results view like brand/price/rating-alone — every isBrowse copy
   below must include it, or it silently renders the home feed. */
const hasAttrFilter = (st = state) =>
  Object.values(st.attrs ?? {}).some((values) => values.length);
/* SFE1 (Council Loop 2): /?view=seller-register is a commerce view —
   seller.js renders the register flow in commerce.html. On this page
   it silently rendered the homepage, so a shopper following the link
   saw the home feed with no hint the view was ignored. Route it to
   the real view (same query string) before anything paints. */
/* SFE1 (Council Loop 4): /?view=wholesale-category is a commerce view —
   suite.js routes it to wholesaleCategoryPage. On this page it silently
   rendered the homepage, so a shopper following the link saw the home
   feed with no hint the view was ignored. Route it to the real view
   (same query string) before anything paints — same one-line pattern
   as seller-register above. */
/* Council Loop 5 (SFE1, E6-P2-3): the two one-line redirects above
   covered only seller-register + wholesale-category — every other
   commerce view (cart/checkout/account/orders/store/deals/wholesale/
   help, …) still silently rendered the home h1 on this page. Extend
   the pattern to every commerce view suite.js routes (its pages map),
   same query string, before anything paints. Two views are NOT
   redirected: coupons (this page renders the Coupon Center itself,
   PK-F-B) and search (/?view=search&q=… renders real results here —
   verified live 2026-12-08). "deals" has no commerce route
   (suite.js routes SuperDeals as view=superdeals); it goes to this
   page's own deals catalogue instead, /?department=deals#catalogue. */
const COMMERCE_VIEWS = new Set([
  "categories", "superdeals", "wholesale-cat", "wholesale-category",
  "department", "product", "global", "wholesale", "suppliers",
  "samples", "trade", "store", "rfq", "cart", "checkout", "orders",
  "order", "confirmation", "returns-policy", "disputes-reports",
  "ipr", "transparency", "affiliate", "account", "wishlist", "compare",
  "help", "protection", "contact", "seller", "seller-register",
]);
{
  const rootView = new URLSearchParams(location.search).get("view");
  if (rootView === "deals") {
    location.replace("/?department=deals#catalogue");
  } else if (rootView === "stores") {
    /* Loop 51 FE-1 (E1 P3-5): ?view=stores silently rendered home;
       the store directory is view=suppliers — go there, keep params. */
    const params = new URLSearchParams(location.search);
    params.set("view", "suppliers");
    location.replace("/commerce.html?" + params);
  } else if (rootView && COMMERCE_VIEWS.has(rootView)) {
    location.replace("/commerce.html" + location.search);
  }
  /* Loop 51 FE-1 (E6 P3-2): coupons landed with #catalogue (commerce
     redirect + old links), hijacking the Tab starting point to the
     footer. Strip the hash before paint so Tab starts at skip link. */
  if (rootView === "coupons" && location.hash === "#catalogue")
    history.replaceState(null, "", location.pathname + location.search);
}
/* SFE1 (Council Loop 2, zero-result CLS): the catalogue title is set
   in render() only after the first fetch — a long query title wraps
   to two lines at 390 and the head grows ~56px late, shoving the
   sort + filters + facet down (measured 0.16 shift). The title is
   fully determined by state, so compute it here and paint it at boot;
   render() reuses the same helper, so the two can never drift. */
/* Council Loop 3 (SFE1, dept h1 0x0): browse/search pages retitle the
   hero h1 to the catalogue title (Loop 2) but leave it inside the
   hidden hero-row, so the page has no visible h1 — the visible
   heading is the h2 #catalogue-title. Title mode keeps the hero-row
   in layout as a plain page-title band (photo/rail/CTA hidden by
   .hero-row.title-only in market.css), hides the duplicate h2, and
   points the catalogue section's aria-labelledby at the h1. Called
   at boot (before first paint, so no shift) and on every render
   (back/forward + in-place navigation included); the home view
   restores the full hero. */
function applyPageTitleMode(isBrowseView, isCoupons) {
  const heroRow = get("hero-row");
  const titleMode = isBrowseView && !isCoupons;
  heroRow.hidden = isCoupons;
  heroRow.classList.toggle("title-only", titleMode);
  const titleEl = get("catalogue-title");
  if (titleEl) titleEl.hidden = titleMode;
  get("catalogue")?.setAttribute("aria-labelledby", titleMode ? "page-title" : "catalogue-title");
  if (titleMode) {
    const headline = document.querySelector(".sale-hero-headline");
    const lines = headline?.querySelectorAll("span");
    if (lines?.[0]) lines[0].textContent = pageTitleText();
    if (lines?.[1]) lines[1].textContent = "";
  }
}
/* The visible h1 on a browse page: the catalogue title — except the
   deals route, whose catalogue grid is titled "Recommended" while the
   page itself is SuperDeals. */
const pageTitleText = () =>
  state.category === "deals" ? local("SuperDeals") : catalogueTitleText(state);
/* Council Loop 6 (SFE1, E1-P3-3): home/search <title> never
   localized — BN showed the English static title while the h1 was
   Bangla. Commerce pages title from their (localized) h1; mirror
   that here: home titles from the hero headline, browse views from
   the catalogue title, both suffixed with the localized brand.
   EN home keeps the exact static title it always had. */
function syncDocumentTitle(homeVisible) {
  const brand = local("Nook Market");
  document.title = homeVisible
    ? t("Nook Market — Daily deals and everyday finds", `${local("Big Sale — daily deals")} · ${brand}`)
    : `${pageTitleText()} · ${brand}`;
}
/* Loop 31 FE-1 (E8 P3-1, duplicate image fetches): render() runs at
   least twice per cold load (first paint, then the post-hydration
   heal render in initCatalog) and every pass rebuilt the hero /
   deals row / category tiles / deals view / grid with innerHTML —
   even when the markup was byte-identical. Re-inserting an <img>
   whose load failed or is still in flight (the remote HF catalogue
   images) starts a second fetch of the same URL (E8: 4 HF images
   fetched 2x on home-390). Guard every image-bearing container:
   identical markup is never re-inserted, so each unique image is
   fetched once. Changed markup (rotation, filter, language) still
   replaces exactly as before. */
const lastHTML = new WeakMap();
function setHTMLIfChanged(el, html) {
  if (!el || lastHTML.get(el) === html) return false;
  lastHTML.set(el, html);
  el.innerHTML = html;
  return true;
}
/* Council Loop 6 (SFE1, E7-P1): zero-result load CLS 0.45 @390
   (0.23 @1280) — the fallback rail un-hid #deals ABOVE #catalogue
   late (~4–6 s, after the fetch), shoving the whole catalogue down.
   The rail now docks INSIDE the catalogue (appended to
   .catalogue-results, below the empty-state message) when a browse
   view matches nothing: the catalogue head, result count and sort
   never move, and the rail only grows content downward below them.
   Any other render moves the section back to its home spot above
   #shop-by-category and re-applies the normal hidden rules, so the
   home view and with-results browses are unchanged. */
let dealsSectionHome = null;
function placeDealsSection(asFallback) {
  const section = get("deals");
  if (!section) return;
  if (!dealsSectionHome) dealsSectionHome = { parent: section.parentNode, next: section.nextSibling };
  if (asFallback) {
    const results = document.querySelector(".catalogue-results");
    if (results && section.parentNode !== results) results.appendChild(section);
    section.hidden = !hasDealCards;
  } else if (section.parentNode !== dealsSectionHome.parent) {
    dealsSectionHome.parent.insertBefore(section, dealsSectionHome.next);
  }
}
/* Loop 49 FE-1 (E1 P3-4): filter-only results (rating/choice/sale/
   price/freeship/stock/attr, no query/department/brand) headed
   "More to love" — the home rail name — with only the chip explaining
   the filter. The heading now names the active filter(s) EN+BN. */
function filterTitleText(st) {
  const parts = [];
  /* Loop 50 FE-1 (E1 P3-2): bulk-only (?mode=bulk) and seller-only
     (?seller=demo-store) were the two filter-only states Loop 49
     missed — both still headed "More to love" EN+BN. Name them like
     the other filters; seller mirrors the chip's naming (resolved
     store name through local(), generic "Store" pre-hydration,
     raw value only once proven invalid). */
  if (st.seller) {
    const seller = storeForSellerParam(String(st.seller).toLowerCase());
    const provenInvalid = !seller && stores.length > 0 && isCatalogLoaded();
    const shownSeller = String(st.seller).length > 16 ? String(st.seller).slice(0, 16) + "…" : String(st.seller);
    parts.push(
      seller
        ? local(seller.name)
        : provenInvalid
          ? t(`seller: ${shownSeller}`, `বিক্রেতা: ${bnDigits(shownSeller)}`)
          : local("Store"),
    );
  }
  if (st.bulk) parts.push(local("Wholesale results"));
  if (st.choice) parts.push(local("Nook Choice"));
  if (st.deal) parts.push(local("On sale"));
  if (st.rating) {
    const invalidRating = (st.invalid ?? []).find((i) => i.key === "rating");
    parts.push(
      invalidRating
        ? t(`${invalidRating.value}★ & up`, `${bnDigits(invalidRating.value)}★ ও উপরে`)
        : st.rating === 5
          ? "★★★★★"
          : t(`${"★".repeat(st.rating)} & up`, `${"★".repeat(st.rating)} ও উপরে`),
    );
  }
  if (st.freeship) parts.push(local("Free shipping"));
  if (st.stock) parts.push(local("In stock"));
  if (st.min !== "" || st.max !== "") {
    const fmt = (v) => Number(v).toLocaleString("en-US");
    parts.push(
      st.min !== "" && st.max !== ""
        ? t(`৳${fmt(st.min)} – ৳${fmt(st.max)}`, `৳${displayNumber(Number(st.min))} – ৳${displayNumber(Number(st.max))}`)
        : st.min !== ""
          ? t(`Over ৳${fmt(st.min)}`, `৳${displayNumber(Number(st.min))}-এর বেশি`)
          : t(`Under ৳${fmt(st.max)}`, `৳${displayNumber(Number(st.max))}-এর নিচে`),
    );
  }
  for (const [key, values] of Object.entries(st.attrs ?? {}))
    for (const value of values)
      parts.push(`${local(key)}: ${t(value, bnDigits(value))}`);
  return parts.join(" · ");
}
function catalogueTitleText(st) {
  const { query, category, sub } = st;
  /* Loop 34 FE-1: ?department=zzz titled the 0-result view "More
     to love" (category falls back to "all") — the empty-state
     notice named the bad department under a home-feed heading. */
  if ((st.invalid ?? []).some((i) => i.key === "department"))
    return t("No products", "কোনো পণ্য নেই");
  /* Loop 37 FE-1 (E1 P3-5): a 500-char query echoed in full made
     the H1 a single unbroken token clipped mid-glyph at the
     viewport edge (and a ~140-char <title>). The heading/title
     echo caps at 48 chars + ellipsis — the full query stays in
     state and in the search input — and market.css wraps the
     headline anywhere so even a 48-char token cannot clip. */
  const shownQuery = query.length > 48 ? query.slice(0, 48).trimEnd() + "…" : query;
  return query
    ? t(`Results for “${shownQuery}”`, `“${shownQuery}” এর ফলাফল`)
    : category === "deals"
      ? local("Recommended")
      : sub
        ? local(sub)
        : st.brand
          ? st.brand
          : category === "all"
            ? /* Loop 49 FE-1: name the active filter (see above);
                 Loop 33 FE-1: spaces-only q is a browse view over
                 the whole catalogue, not the curated home feed. */
              filterTitleText(st) ||
              ((st.invalid ?? []).some((i) => i.key === "q")
                ? local("All products")
                : local("More to love"))
        : /* Loop 15 FE-1: BN h1/title showed the raw English sub
             ("Dress Shoes"); sub names are in the dictionary. */
          (sub ? local(sub) : "") ||
          /* Loop 33 FE-1: alias groups (electronics/fashion/…) are
             not rows in `departments`, so departmentLabel's index
             lookup fell back to English in BN — visible once a
             padded ?department= electronics link resolved client-
             side instead of via the server title. Group names have
             dictionary entries; use them. */
          (["electronics", "fashion", "home-living", "beauty-health"].includes(category)
            ? local(categories[category][0])
            : deptDisplayLabel(
                category,
                categories[category]?.[0] ??
                  departmentMap[category]?.name ??
                  API_ONLY_DEPARTMENTS[category] ??
                  category,
              ));
}
/* PK-C (S-02): the Choice toggle used to live only in the module
   variable choiceOnly, never in the URL. state.choice is the single
   source of truth now — the toggle writes it and commitResults()
   round-trips it; choiceOnly is kept in sync for the pre-filter
   option findResultsRemote() already merges from state. */
/* Loop 43 FE-1 (E1 P3-4): thin departments (6 with 1 item, 5 more
   with <=4, tech 8) got a bare H1 + filter grid with no depth.
   Department landings now carry an honest selection-size note +
   related-department chips. Painted at boot (total unknown yet:
   neutral wording, same reserved height via market.css) and
   re-synced in render() with the exact total, so the block never
   inserts late above the grid. Related = same nav group siblings,
   else a small curated fallback; every chip is a real department
   landing. Search/sub/brand views and group/all/deals hide it. */
const DEPT_RELATED_FALLBACK = {
  automotive: ["tech", "accessories", "sports", "home"],
  appliances: ["home", "tech", "beauty", "grocery"],
  grocery: ["home", "beauty", "baby", "appliances"],
  baby: ["girls", "boys", "toys", "home"],
  office: ["tech", "accessories", "home", "business"],
  luggage: ["accessories", "women", "men", "sports"],
  accessories: ["women", "men", "footwear", "beauty"],
  sports: ["footwear", "men", "women", "toys"],
  toys: ["girls", "boys", "baby", "sports"],
};
function syncDeptDepth(st, total = null) {
  const box = get("dept-depth");
  if (!box) return;
  const category = st.category;
  const isDept =
    (departmentMap[category] || API_ONLY_DEPARTMENTS[category]) &&
    !categoryGroups[category] &&
    !st.query && !st.sub && !st.brand &&
    !(st.invalid ?? []).some((i) => i.key === "department");
  if (!isDept) { box.hidden = true; box.innerHTML = ""; return; }
  const group = Object.values(categoryGroups).find((ids) => ids.includes(category));
  const related = (group
    ? group.filter((id) => id !== category)
    : DEPT_RELATED_FALLBACK[category] ?? ["women", "men", "home", "beauty"]
  ).filter((id) => departmentMap[id] && id !== category).slice(0, 4);
  /* Loop 44 FE-1 (E1 P3-4): tech (8) promised "more choice" via
     Phones 1 / Computers 4 / Gaming 0. Once counts are known, drop
     plain "Related departments:" unless every target is bigger —
     never promise more than exists. */
  /* Chip set stays identical boot->settled (filtering it shrank the
     chip rows and reintroduced 320 CLS 0.09-0.11, measured); only the
     wording is judged: "more choice" only when EVERY target really
     has more products than this department. */
  let moreChoice = false;
  if (total !== null && products.length && related.length) {
    const counts = new Map();
    for (const item of products) counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
    moreChoice = related.every((id) => (counts.get(id) ?? 0) > total);
  }
  const note =
    total === null
      ? t(
          "Browse this department, or explore related departments below.",
          "এই বিভাগটি দেখুন, অথবা নিচের সম্পর্কিত বিভাগগুলো দেখুন।",
        )
      : total === 0
        ? moreChoice
          ? t(
              "No products here yet — this department is still growing. Related departments with more choice:",
              "এখানে এখনো কোনো পণ্য নেই — এই বিভাগটি এখনো বাড়ছে। আরও পছন্দের সম্পর্কিত বিভাগ:",
            )
          : t(
              "No products here yet — this department is still growing. Related departments:",
              "এখানে এখনো কোনো পণ্য নেই — এই বিভাগটি এখনো বাড়ছে। সম্পর্কিত বিভাগ:",
            )
        : total <= 8
          ? moreChoice
            ? t(
                `Only ${total} product${total === 1 ? "" : "s"} here right now — this department is still growing. Related departments with more choice:`,
                `এখন এখানে মাত্র ${displayNumber(total)}টি পণ্য — এই বিভাগটি এখনো বাড়ছে। আরও পছন্দের সম্পর্কিত বিভাগ:`,
              )
            : t(
                `Only ${total} product${total === 1 ? "" : "s"} here right now — this department is still growing. Related departments:`,
                `এখন এখানে মাত্র ${displayNumber(total)}টি পণ্য — এই বিভাগটি এখনো বাড়ছে। সম্পর্কিত বিভাগ:`,
              )
          : t(
              `${total} products here. Related departments:`,
              `এখানে ${displayNumber(total)}টি পণ্য। সম্পর্কিত বিভাগ:`,
            );
  const html =
    `<p>${esc(note)}</p>` +
    (related.length
      ? `<nav class="dept-depth-links" aria-label="${esc(t("Related departments", "সম্পর্কিত বিভাগ"))}">` +
        related.map((id) =>
          `<a href="/?department=${id}#catalogue">${esc(deptDisplayLabel(id, departmentMap[id].name))}</a>`,
        ).join("") +
        `</nav>`
      : "");
  if (box.innerHTML !== html) box.innerHTML = html;
  box.hidden = false;
}
choiceOnly = state.choice;
const header = get("suite-header");
const searchOptions = new Set([...Object.keys(departmentMap), "deals"]);
/* PK-H (#17): neutral skeleton cards fill the grid while the first
   catalogue fetch is in flight — replaced by real cards (or the
   honest empty state) in render(). Seeded BEFORE storefrontHeader
   below: its renderBottomNav() decides whether the nav row starts
   expanded from the page's scroll height, and a hero-only page reads
   as "not scrollable" (nav collapsed, header 114px) until the
   skeletons land — then the nav expands and the hero jumps 28px
   (Council Loop 1 S-FE-6 residual). With the skeletons already in,
   the page is scrollable at header-paint time and the header lands
   at its full height. */
get("product-grid").innerHTML = skeletonGridHTML(6);
get("product-grid").setAttribute("aria-busy", "true");
/* Council Loop 1 (S-FE-6, home CLS 0.32–0.40 + F2): the Today's Deals
   and Shop-by-Category sections used to pop in from nothing AFTER
   hydration (~1s), shoving the catalogue grid down — measured +0.08.
   Seed their skeletons now, at the same height the real sections
   take, so the sections exist from the first JS paint and the later
   render only swaps skeleton → real cards at (nearly) the same height.
   Only on the home view itself — on a browse/search load the sections
   are hidden, and seeding them would flash grey blocks before render()
   hides them. render() un-hides them only once the catalogue is loaded
   and they are genuinely empty; while loading they stay visible as
   skeletons. */
/* Loop 27 FE-1: keep in sync with render()'s isBrowse — sub/invalid
   params are browse views at boot too, or the home hero paints first
   and collapses late (measured CLS 0.64 @1280 / 0.75 @390). */
const bootIsBrowse = Boolean(state.query || state.category !== "all" || state.sub || state.invalid?.length || state.order !== "featured" ||
  state.page > 1 || state.min !== "" || state.max !== "" || state.brand || state.seller ||
  state.rating || state.deal || state.freeship || state.choice || state.stock || state.bulk ||
  hasAttrFilter());
const bootIsCouponsView = new URLSearchParams(location.search).get("view") === "coupons";
/* Loop 31 FE-1: localize <title> at boot, not after the first
   catalogue fetch — BN home/search/deals showed the English static
   title until render() landed (index.html's head script covers the
   pre-module paint for BN home; this sets the exact browse title). */
syncDocumentTitle(!bootIsBrowse && !bootIsCouponsView);
/* Loop 28 FE-1 (E1 P3-1): invalid sort/min/max/deals notice banner.
   Painted at module scope (pre-paint, validity is deterministic)
   and re-synced every render, so it never inserts late above the
   grid. Hidden + empty when nothing is invalid. */
function syncInvalidModifierNotice() {
  const banner = get("invalid-param-notice");
  if (banner) {
    const html = invalidModifierNoticeHTML(
      state,
      /* Loop 37 FE-1: a huge page rides #page-notice with the
         over-range notice, not this banner. */
      (key, reason) => !(key === "page" && (reason === "over-range" || reason === "huge")),
    );
    banner.innerHTML = html;
    /* Loop 46 FE-1: typo-partial verdict is post-fetch; reserve the
       banner's height from the boot paint for likely candidates so
       filling it does not shove the facet rail + grid down. The
       reserve class also keeps the filled box at the reserved
       height (market.css), and an empty reserve stays invisible. */
    const reserve =
      Boolean(state._typoPartial) ||
      (!state._typoChecked && typoPartialReserve(state.query));
    banner.classList.toggle("typo-reserve", reserve);
    banner.hidden = !html && !reserve;
  }
  /* Loop 34 FE-1: over-range page notice rides #page-notice inside
     the results column (see index.html) — proven only post-fetch,
     so it must not insert above the facet rail late. On any
     page>1 view the box is reserved from boot (CSS min-height)
     and filled with the page position, so swapping in the
     over-range text post-fetch moves nothing (CLS 0); a valid
     page keeps the honest "Page X of Y" instead of collapsing
     the reserve. */
  const pageNotice = get("page-notice");
  if (pageNotice) {
    const html = invalidModifierNoticeHTML(
      state,
      (key, reason) => key === "page" && (reason === "over-range" || reason === "huge"),
    );
    if (html) {
      pageNotice.innerHTML = html;
      pageNotice.hidden = false;
    } else if (state.page > 1) {
      pageNotice.textContent = lastKnownPages > 1
        ? t(`Page ${state.page} of ${lastKnownPages}`, `পৃষ্ঠা ${bnDigits(state.page)} / ${bnDigits(lastKnownPages)}`)
        : t(`Page ${state.page}`, `পৃষ্ঠা ${bnDigits(state.page)}`);
      pageNotice.hidden = false;
    } else {
      pageNotice.innerHTML = "";
      pageNotice.hidden = true;
    }
  }
}
let lastKnownPages = 1;
/* Loop 38 FE-1: last settled catalogue total, so renderDealsView
   can cap/label its rail when the deals search matched nothing. */
let lastCatalogueTotal = null;
syncInvalidModifierNotice();
/* Loop 28 FE-1 round 3 (R FAIL 3): active-filter chips live at the
   top of the facet form (searchFilters), and at <=760px that form
   sits inside the collapsed #facet-shell <details> — so on phones
   the chips (department=zzz, price, rating, …) were in the DOM but
   never rendered, while the empty-state notice above the grid was.
   A second copy of the same filterChips() row sits above
   .catalogue-body (#filter-chips-row in index.html); market.css
   shows it only at <=760px and hides the in-facet copy there, so
   1280 rendering is byte-identical and phones get exactly one
   visible row. Painted here at module scope (pre-paint, chip state
   is deterministic from the URL) and re-synced every render, like
   the invalid-modifier notice, so it never inserts late above the
   grid (CLS). One exception: a ?seller= deep link validates against
   the store list, which is empty until hydration — reserve the
   one-line row height while that verdict is pending so the seller
   chip landing post-hydration does not shove the grid down. */
function syncFilterChipsRow() {
  const row = get("filter-chips-row");
  if (!row) return;
  const params = new URLSearchParams(location.search);
  const html = params.get("view") === "coupons"
    ? ""
    : filterChips(state, (next) => urlState(next));
  /* Loop 29 FE-1: state.seller now carries the stated seller from boot
     (discovery.js), so the chip row paints filtered-from-start at its
     exact one-line height; this reserve only covers a param the state
     somehow dropped, and .chips-pending min-height is the exact
     44px chip + 12px margin row. */
  const sellerPending = Boolean(sellerParamValue(params)) && !state.seller && !catalogHydrated;
  if (row.innerHTML !== html) row.innerHTML = html;
  row.classList.toggle("chips-pending", sellerPending);
  row.hidden = !html && !sellerPending;
}
syncFilterChipsRow();
/* Loop 43 FE-1 (E1 P3-4): dept-depth pre-paint (see syncDeptDepth). */
syncDeptDepth(state);
if (!bootIsBrowse && !bootIsCouponsView) {
  get("deals-row").innerHTML = skeletonGridHTML(6);
  get("category-cards").innerHTML = Array.from(
    { length: 4 },
    () => `<div class="skeleton skeleton-cat-tile" aria-hidden="true"></div>`,
  ).join("");
}
/* Council Loop 1 fix-up (FX1, search CLS 0.57 @1280 / 0.80 @390 — R1):
   on a browse/search load render() hid the hero, Today's Deals and
   Shop-by-Category sections only AFTER the first fetch resolved, so
   the catalogue section jumped up ~900px when results landed — one
   0.57 shift from MAIN/SECTION.catalogue. Hide them NOW, at module
   scope before first paint, so the catalogue is already at its final
   Y when results land. render() re-sets the same flags on every
   render, so client-side navigation (home ↔ search) is unaffected.
   The search-view class goes on just as early: it unhides the sort +
   result-count in the catalogue head and lays the skeleton grid out
   in the browse column count, so none of that pops in with the
   results either. */
if (bootIsBrowse || bootIsCouponsView) {
  applyPageTitleMode(bootIsBrowse, bootIsCouponsView);
  get("deals").hidden = true;
  get("shop-by-category").hidden = true;
  get("catalogue-view-all").hidden = true;
  get("catalogue").hidden = bootIsCouponsView;
  get("purchase-modes").hidden = !bootIsBrowse;
  document.body.classList.add("search-view");
  /* FX1, header-expansion residual: the header nav row collapses
     (body:not(.nav-at-top) .market-nav, storefront.css) when the page
     is not scrollable, and storefrontHeader() below decides from the
     scroll height right now. Six skeletons leave the search page
     exactly viewport-tall (scrollH 900, not scrollable), so the header
     painted collapsed (96px) and expanded to 142px when results
     landed — a ~0.03 shift. Twelve skeletons (two rows) make the
     page scrollable at header-paint time, so the nav starts expanded
     at its final height; render() keeps the count (see below). */
  if (bootIsBrowse) get("product-grid").innerHTML = skeletonGridHTML(12);
}
/* Council Loop 11 (FE-1, deals CLS P2): seed the deals skeleton shell
   NOW, in the same synchronous boot block as the catalogue skeletons,
   so the catalogue's first paint is already below the full-height
   deals block. renderDealsView() later swaps skeleton -> real at the
   same height. See dealsSkeletonHTML for the box-matching rules. */
if (state.category === "deals" && !bootIsCouponsView) seedDealsSkeleton();
/* Council Loop 3 (SFE1, P3): the deals route is a commerce view — its
   sibling view=superdeals renders the commerce header, so the route
   takes it too instead of the home header (utility bar + home nav).
   Deep links repaint at boot; in-place filter navigation inside the
   view keeps the boot header (bindStorefrontHeader is not
   idempotent — re-painting would duplicate its drawer/menu). */
storefrontHeader(header, { home: state.category !== "deals", department: state.category });
bindStorefrontHeader(header);
/* Council Loop 1 (S-FE-6, home CLS): the header reservation is the
   :empty rule in storefront.css — it self-removes the moment this
   paint fills the header, so no js-hdr class is needed any more. */
/* Homepage rebuild (2026-12-06): no hero product tiles any more — the
   hero carries one large photo (renderHeroProducts). */
/* Homepage rebuild (2026-12-06): the Recently-viewed strip is gone
   from the homepage — the reference has none — so no skeletons are
   seeded for it any more. */
/* Loop 12 W2 (reworked Loop 13 W2): the derived sets above are built
   once by buildCatalogDerived() at boot from the then-current
   catalogue. After a LATE hydration (API down at boot, healed on
   retry) they are stale — top sellers / best prices / catalogue
   coupons all derive from the empty boot catalogue — until this
   rebuilds them. Rebuild when the catalogue length moved since the
   last build; a no-op on the normal path. (byId itself no longer
   needs this: it is suite-data's live map now.) */
function refreshCatalogDerived() {
  if (!isCatalogLoaded()) return;
  if (derivedForCount === products.length) return;
  catalog = products;
  /* Same staleness: apiCatalogEmpty was set at boot (empty catalogue)
     and buildCatalogDerived() keys couponCodes off it — sync it so
     the rebuild derives coupons from the real catalogue. */
  apiCatalogEmpty = products.length === 0;
  buildCatalogDerived();
}
/* Homepage rebuild (2026-12-06): the Buy-again strip is gone from the
   homepage — the reference has none — so no skeletons are seeded for
   it any more. */
const facets = get("search-facets");
const facetShell = get("facet-shell");
get("search").value = state.query;
/* SFE1 (Loop 2 CLS): paint the final catalogue title now, not after
   the first fetch — see catalogueTitleText above. */
get("catalogue-title").textContent = catalogueTitleText(state);
get("deals-title").textContent = local("Today’s Deals");
/* Homepage rebuild (2026-12-06): the static copy in index.html now
   carries data-i18n attributes, translated by applyStaticLabels() on
   every render(). Only the bits without that hook are set here.
   Product names/prices stay English by design. */
function translateHomeStatic() {
  const setText = (sel, value) => { const el = document.querySelector(sel); if (el) el.textContent = value; };
  const email = get("newsletter-email");
  if (email) email.placeholder = local("Your email address");
  /* Audit U07/F14: these lines have no dictionary key, so they are set
     here with t() (EN+BN) instead of data-i18n. renderHeroProducts()
     replaces the hero lines with the featured product's real
     name/price once the catalogue lands. */
  setText("#sale-hero-sub", t(
    "Today’s discounted picks from the live catalogue.",
    "লাইভ ক্যাটালগ থেকে আজকের ছাড়ের পণ্য।",
  ));
  setText("#sale-hero-cta-label", t("See today’s deals", "আজকের ডিল দেখুন"));
  setText("#newsletter-availability", t(
    "Newsletter isn’t live yet — subscribing is unavailable and no email is sent.",
    "নিউজলেটার এখনো চালু হয়নি — সাবস্ক্রাইব করা যাচ্ছে না এবং কোনো ইমেইল পাঠানো হয় না।",
  ));
  const newsletterSubmit = get("newsletter-submit");
  if (newsletterSubmit) newsletterSubmit.setAttribute("aria-label", t(
    "Subscribe — unavailable, newsletter isn’t live yet",
    "সাবস্ক্রাইব — এখন পাওয়া যাচ্ছে না, নিউজলেটার চালু হয়নি",
  ));
  syncHeroPauseButton();
  setText("#more-load", local("Load more"));
  setText("#more-loading", local("Loading more…"));
}
translateHomeStatic();
/* Loop 38 FE-1 r2: free-shipping threshold is >=, so EN copy now reads
   "On orders of ৳1,500 or more" (was "over"). That key has no
   store-language.js entry yet (not an FE-1 file), so applyStaticLabels
   would fall back to English in BN mode. Re-apply the subline with t()
   after every applyStaticLabels() call; BN text is byte-identical to
   the old key's translation. Drop this once the dictionary gains the
   "On orders of ৳1,500 or more" key. */
function applyFreeshipSubline() {
  const el = document.querySelector('.freeship-copy span[data-i18n="On orders of ৳1,500 or more"]');
  if (el) el.textContent = t("On orders of ৳1,500 or more", "১,৫০০ টাকা বা তার বেশি অর্ডারে");
}
/* Council Loop 1 (S-FE-6, F15): BN static chrome flashed English for
   18–22s because applyStaticLabels() only ran at the end of render(),
   after the awaited catalogue hydration. Translate the static HTML
   NOW, at module scope, before any fetch — the dictionary is loaded
   with the module, so this is synchronous and costs nothing. render()
   still re-runs it after each render for dynamically-added [data-i18n]. */
applyStaticLabels(document);
applyFreeshipSubline();
/* Loop 51 FE-1 (E6 P3-3/P3-5): seo-toggle aria-expanded w/o controls;
   three identical "View all →" links (deals/categories/best) get
   section-specific accessible names. Static index.html markup. */
get("seo-toggle")?.setAttribute("aria-controls", "footer-seo");
for (const link of document.querySelectorAll("a.view-all")) {
  const href = link.getAttribute("href") || "";
  link.setAttribute("aria-label", href.includes("department=deals")
    ? t("View all deals", "সব অফার দেখুন")
    : href.includes("view=categories")
      ? t("View all categories", "সব বিভাগ দেখুন")
      : t("View all best sellers", "সব সেরা বিক্রিত পণ্য দেখুন"));
}
/* Loop 11 round 2 (R4 authed home CLS 0.00745): settle the welcome
   card NOW, at module scope — loggedIn is known synchronously from
   the stored token, but renderWelcomeCard() only ran via
   renderHero() after the catalogue fetch, so a signed-in shopper
   first painted the guest card (206px) and it resized to the authed
   card (181px) seconds later, shoving freeship/deals up. */
renderWelcomeCard();
/* Council Loop 3 (SFE1): applyStaticLabels() just rewrote the h1
   spans to the home hero copy (they carry data-i18n) — re-apply the
   page title on browse views, so a slow first render never shows the
   wrong title in the band. render() re-titles again after the fetch. */
if (bootIsBrowse) applyPageTitleMode(bootIsBrowse, bootIsCouponsView);
document.querySelector(".skip").textContent = local("Skip to products");
document.querySelector("#facet-shell > summary").textContent = local("Search filters");
document.querySelector(".sort > span").textContent = local("Sort by");
for (const option of get("sort").options) option.textContent = local(option.textContent);
facetShell.open = !compact.matches;
compact.addEventListener("change", (event) => {
  facetShell.open = !event.matches;
});
let mode = "";
let restoreFocus;
let toastTimer;
get("filters").innerHTML = [
  "all",
  "deals",
  "footwear",
  "accessories",
  "women",
  "men",
  "tech",
  "home",
  "beauty",
]
  .map(
    (key) =>
      `<button class="filter" type="button" data-category="${key}">${key === "all" ? local("All") : key === "deals" ? local("On sale") : deptDisplayLabel(key, categories[key][0])}</button>`,
  )
  .join("") +
  `<button class="filter filter-choice" type="button" id="choice-filter" aria-pressed="false">${local("Nook Choice")}</button>`;
const categoryUrl = (key) => "/?department=" + key + "#catalogue";
/* Homepage rebuild (2026-12-06) — hero: one large photo, not tiles.
   Only products with a LOCAL image (/uploads/, /market-assets/ or a
   seller-uploaded data URL) may be the hero photo: a remote image
   that 404s would leave the peach panel empty, and a placeholder
   icon in the hero is the one place the reference never has. Coupon
   tiles stay removed (coupon system OFF, 2026-12-03). */
const hasLocalImage = (item) => {
  const src = image(item);
  return src.startsWith("/uploads/") || src.startsWith("/market-assets/") || src.startsWith("data:");
};
/* Council Loop 3 (SFE1): the lipstick's swatch is baked into its photo
   (dark square, top-right of the lipstick) — it shows on the hero
   slide AND the first Today's Deals card. Exclude the product from
   both hero surfaces until its photo is replaced; the product itself
   stays listed and buyable. */
const HERO_EXCLUDED_IDS = new Set(["c3c39a2d-4e6f-4239-b253-416952cfb1dd"]);
/* Loop 31 FE-1 round 2 (R dup-extra 1, all cells): the duplicated
   /uploads/ image was the hero ROTATION landing on a Today's Deals
   product (slide 2 = deals-row card 2, "Fabindia Boys Printed White
   Kurta") — a second <img> of an already-shown src, counted as a
   second request even when served from cache. The grid never held
   that product (verified DOM probe: hero-row + deals-row only).
   Root fix: no home surface repeats a product/image another home
   surface already shows. The deals pool is computed in ONE place
   (todayDealsPool) so hero, grid and category thumbs all exclude
   exactly the row renderTodayDeals paints; hero additionally
   excludes the grid + thumbs already in the DOM, thumbs exclude
   every hero slide (not just the visible one), and the grid
   excludes deals + hero slides with a same-sub replacement. */
function todayDealsPool() {
  return [...products]
    .filter((item) => item.discount > 0 && stockFor(item) > 0 && hasLocalImage(item) && !HERO_EXCLUDED_IDS.has(item.id))
    .sort((a, b) => (b.discount || 0) - (a.discount || 0) || salesFor(b) - salesFor(a))
    .slice(0, 6);
}
function domShownHomeIds() {
  const ids = new Set(
    [...document.querySelectorAll("#product-grid [data-product]")].map((el) => el.dataset.product),
  );
  document.querySelectorAll(".category-thumb[href]").forEach((a) => {
    const id = new URLSearchParams((a.getAttribute("href") || "").split("?")[1] || "").get("id");
    if (id) ids.add(id);
  });
  return ids;
}
function heroProductPool() {
  const shownIds = domShownHomeIds();
  const shownSrcs = new Set();
  for (const item of todayDealsPool()) { shownIds.add(item.id); shownSrcs.add(image(item)); }
  for (const id of shownIds) { const item = byIdOf(id); if (item) shownSrcs.add(image(item)); }
  const pickedSrcs = new Set();
  return [...catalog]
    .filter((item) => stockFor(item) > 0 && hasLocalImage(item) && !HERO_EXCLUDED_IDS.has(item.id)
      && !shownIds.has(item.id) && !shownSrcs.has(image(item)))
    .sort((a, b) => (b.discount || 0) - (a.discount || 0) || salesFor(b) - salesFor(a))
    .filter((item) => {
      const src = image(item);
      if (pickedSrcs.has(src)) return false;
      pickedSrcs.add(src);
      return true;
    })
    .slice(0, 3);
}
/* Loop 31 FE-1 round 2: one persistent <img> node per hero slide.
   Rotation used to innerHTML a fresh <img> per slide, so revisiting
   a slide (every 18s cycle, or a dot click) issued a second request
   for an already-shown src. Re-inserting the same loaded node
   fetches nothing. Keyed by id+src so a changed product photo
   still gets a fresh node. */
const heroImgCache = new Map();
let heroImgKey = null;
/* Audit U07: hero copy names the actual featured product with its
   real price/discount from catalogue data — no generic promise, no
   invented figure. A slide with no discount shows price only; with
   no slide at all the CTA falls back to today's deals. */
function renderHeroOfferCopy(item) {
  const priceEl = get("hero-offer-price");
  const nameEl = get("hero-offer-name");
  const cta = get("sale-hero-cta");
  const ctaLabel = get("sale-hero-cta-label");
  if (!priceEl || !nameEl || !cta || !ctaLabel) return;
  if (!item) {
    priceEl.textContent = "";
    nameEl.textContent = "";
    cta.href = "/?department=deals#catalogue";
    ctaLabel.textContent = t("See today’s deals", "আজকের ডিল দেখুন");
    return;
  }
  const parts = [];
  if (item.discount > 0) parts.push(`−${displayNumber(item.discount)}%`);
  parts.push(price(item.price));
  if (item.discount > 0 && item.original > item.price) {
    parts.push(t(`was ${price(item.original)}`, `আগে ছিল ${price(item.original)}`));
  }
  /* Loop 47 FE-1 (E6 P2-1): each price part is its own nowrap span
     and the " · " separators are plain text, so the line wraps
     BETWEEN parts on phones instead of one nowrap span forcing the
     grid column wider than its track (clamped price line + hero
     reflow CLS). Parts are numbers/prices only — no catalogue text. */
  priceEl.replaceChildren(
    ...parts.flatMap((part, i) => {
      const span = document.createElement("span");
      span.className = "hero-offer-part";
      span.textContent = part;
      return i ? [document.createTextNode(" · "), span] : [span];
    }),
  );
  nameEl.textContent = `— ${item.name}`;
  cta.href = `/commerce.html?view=product&id=${item.id}`;
  ctaLabel.textContent = t("View this deal", "এই ডিলটি দেখুন");
}
/* Audit U04: pause/play button state + EN/BN label. Hidden when there
   is nothing to rotate (fewer than 2 slides). */
function syncHeroPauseButton() {
  const btn = get("hero-pause");
  if (!btn) return;
  btn.hidden = heroSlides.length < 2;
  btn.setAttribute("aria-pressed", String(heroUserPaused));
  btn.setAttribute("aria-label", heroUserPaused
    ? t("Play sale banner rotation", "ছাড়ের ব্যানার আবার চালান")
    : t("Pause sale banner rotation", "ছাড়ের ব্যানার থামান"));
  btn.textContent = heroUserPaused
    ? `▶ ${t("Play", "চালান")}`
    : `❚❚ ${t("Pause", "থামান")}`;
}
function renderHeroProducts() {
  heroSlides = heroProductPool();
  heroSlideIdx = heroSlides.length ? heroSlideIdx % heroSlides.length : 0;
  const frame = get("sale-hero-photo");
  if (!frame) return;
  const item = heroSlides[heroSlideIdx] ?? null;
  if (!item) {
    /* No local-image product yet (catalogue still hydrating, or an
       empty DB): leave the frame empty — the peach panel + headline
       still render, and the second render fills it in. */
    frame.replaceChildren();
    heroImgKey = null;
    frame.removeAttribute("href");
    renderHeroOfferCopy(null);
    return;
  }
  frame.href = `/commerce.html?view=product&id=${item.id}`;
  renderHeroOfferCopy(item);
  frame.setAttribute("aria-label", t(`Top deal: ${item.name}`, `সেরা ডিল: ${item.name}`));
  /* Loop 29 FE-1 (E8 P3-3): the hero photo is the LCP candidate and
     carried no fetchpriority; CSS width/height 100% (max-height
     262px) reserves its panel box, so priority is the only change —
     no geometry move. Loop 39 FE-1: declared dims 384x512, the
     modal natural portrait size (see photo()). */
  const heroVisible = !get("hero-row")?.hidden && !get("hero-row")?.classList.contains("title-only");
  const key = `${item.id}|${image(item)}`;
  let img = heroImgCache.get(key);
  if (!img) {
    const tpl = document.createElement("template");
    tpl.innerHTML = productImage(item, item.name, `${heroVisible ? 'fetchpriority="high"' : 'loading="lazy"'} decoding="async" width="384" height="512"`);
    img = tpl.content.querySelector("img");
    if (img) heroImgCache.set(key, img);
  }
  if (!img) {
    /* No-image tile fallback (pool requires a local image, so this
       is only a guard): keep the old markup path. */
    setHTMLIfChanged(frame, productImage(item, item.name, 'loading="lazy" decoding="async" width="384" height="512"'));
    heroImgKey = null;
    return;
  }
  img.alt = item.name;
  if (heroImgKey !== key || frame.firstElementChild !== img) {
    frame.replaceChildren(img);
    heroImgKey = key;
  }
}
function ensureHeroControls() {
  syncHeroPauseButton();
  const dots = get("hero-dots");
  if (!dots) return;
  if (!heroDotsBound) {
    heroDotsBound = true;
    dots.addEventListener("click", (event) => {
      const dot = event.target.closest(".hero-dot");
      if (dot) showHeroSlide(Number(dot.dataset.slide));
    });
  }
  if (dots.childElementCount !== heroSlides.length) {
    dots.innerHTML = heroSlides.map((_, i) => `<button type="button" class="hero-dot" data-slide="${i}" aria-label="${t("Sale banner", "ছাড়ের ব্যানার")} ${displayNumber(i + 1)}"><span></span></button>`).join("");
  }
  dots.querySelectorAll(".hero-dot").forEach((dot, i) => {
    const current = i === heroSlideIdx;
    /* D1-23: dots are plain buttons (no tabpanel exists, so the old
       role=tab/aria-selected pattern was invalid). */
    if (current) dot.setAttribute("aria-current", "true");
    else dot.removeAttribute("aria-current");
    dot.classList.toggle("is-active", current);
  });
}
function bindHeroHover() {
  if (heroHoverBound) return;
  const hero = get("sale-hero");
  if (!hero) return;
  heroHoverBound = true;
  hero.addEventListener("mouseenter", () => {
    heroRotationPaused = true;
    stopHeroRotation();
  });
  hero.addEventListener("mouseleave", () => {
    heroRotationPaused = false;
    startHeroRotation();
  });
  /* Audit U04: rotation also stops while keyboard focus is anywhere
     inside the hero (CTA, photo link, dots, pause button), and the
     focused element is never moved or replaced. */
  hero.addEventListener("focusin", () => {
    heroFocusWithin = true;
    stopHeroRotation();
  });
  hero.addEventListener("focusout", (event) => {
    if (hero.contains(event.relatedTarget)) return;
    heroFocusWithin = false;
    startHeroRotation();
  });
  get("hero-pause")?.addEventListener("click", () => {
    heroUserPaused = !heroUserPaused;
    syncHeroPauseButton();
    if (heroUserPaused) stopHeroRotation();
    else startHeroRotation();
  });
}
function showHeroSlide(index) {
  const count = heroSlides.length;
  if (!count) return;
  heroSlideIdx = ((index % count) + count) % count;
  renderHeroProducts();
  ensureHeroControls();
  restartHeroRotation();
}
function renderHero() {
  /* Re-apply t() static lines (hero sub, newsletter availability,
     pause label) so a language switch without reload stays EN/BN
     correct; renderHeroProducts then overwrites the CTA label with
     the featured product's. */
  translateHomeStatic();
  renderHeroProducts();
  ensureHeroControls();
  bindHeroHover();
  renderWelcomeCard();
}
function rotateHero(dir = 1) {
  showHeroSlide(heroSlideIdx + dir);
}
function stopHeroRotation() {
  if (heroRotationTimer) {
    clearInterval(heroRotationTimer);
    heroRotationTimer = null;
  }
}
function restartHeroRotation() {
  stopHeroRotation();
  startHeroRotation();
}
function startHeroRotation() {
  if (heroRotationTimer || reducedMotion.matches || heroRotationPaused || heroUserPaused || heroFocusWithin) return;
  heroRotationTimer = setInterval(() => {
    if (!document.hidden) rotateHero(1);
  }, 6000);
}
/* Homepage rebuild (2026-12-06) — welcome rail: signed-out visitors
   get Sign In (opens the existing auth modal) + Create Account; a
   signed-in shopper gets "My Account" instead and no register
   button. No coupon tile — coupons are OFF (2026-12-03) — the second
   rail card is the real free-shipping promise instead. */
let homeChromeBound = false;
function renderWelcomeCard() {
  const signin = get("welcome-signin");
  const register = get("welcome-register");
  const sub = get("welcome-sub");
  if (!signin || !register) return;
  /* Swap the data-i18n keys with the text (same pattern as
     gateWelcomeTitle in index.html): applyStaticLabels() runs at
     boot and at the top of every render(), and with the guest keys
     left in place it reverted the authed copy, which renderHero()
     then re-applied after the catalogue fetch — the card resized
     206→181px seconds after first paint (authed home CLS 0.00745,
     Loop 11 R4). With keys swapped, every pass writes the same
     final copy and the boot call below settles the card pre-paint. */
  if (loggedIn) {
    signin.dataset.i18n = "My Account";
    signin.textContent = local("My Account");
    if (sub) {
      sub.dataset.i18n = "You're signed in — your orders, coins and wishlist are saved.";
      sub.textContent = local(sub.dataset.i18n);
    }
    register.hidden = true;
  } else {
    signin.dataset.i18n = "Sign In";
    signin.textContent = local("Sign In");
    if (sub) {
      sub.dataset.i18n = "Sign in to get the best deals and offers.";
      sub.textContent = local(sub.dataset.i18n);
    }
    register.hidden = false;
  }
}
function bindHomeChrome() {
  if (homeChromeBound) return;
  homeChromeBound = true;
  get("welcome-signin")?.addEventListener("click", () => {
    if (loggedIn) location.href = "/commerce.html?view=account";
    else showLogin();
  });
  get("welcome-register")?.addEventListener("click", () => showRegister());
  get("freeship-card")?.addEventListener("click", () => {
    /* D1-5 port: dialog strings through i18n (title/Learn more had
       no dictionary key, so BN showed English). */
    const dlg = get("choice-dialog");
    if (dlg) {
      const title = dlg.querySelector("#choice-dialog-title");
      if (title) title.textContent = t("Nook Commitment", "নুকের অঙ্গীকার");
      const strong = dlg.querySelector(".commitment-body strong");
      if (strong) strong.textContent = local("Free shipping");
      const grey = dlg.querySelector(".commitment-grey");
      if (grey) grey.textContent = local("Free shipping on orders of ৳1,500 or more");
      const learn = dlg.querySelector(".commitment-learn");
      if (learn) learn.textContent = t("Learn more", "আরও জানুন");
    }
    dlg?.showModal();
  });
  /* No newsletter backend exists: say so honestly instead of
     pretending the address was subscribed anywhere. Loop 40 FE-1
     (E1 P3-4): empty/invalid addresses got that same not-live note
     with no format feedback — validate first (the form is
     novalidate, so use the input's own type=email validity), mark
     aria-invalid, and only show the not-live note for a
     well-formed address. */
  get("newsletter-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const note = get("newsletter-note");
    const input = get("newsletter-email");
    if (!input || !note) return;
    const value = input.value.trim();
    note.hidden = false;
    if (!value) {
      input.setAttribute("aria-invalid", "true");
      note.textContent = t(
        "Enter your email address first.",
        "আগে আপনার ইমেইল ঠিকানা লিখুন।",
      );
      input.focus();
      return;
    }
    if (!input.checkValidity()) {
      input.setAttribute("aria-invalid", "true");
      note.textContent = t(
        "That doesn't look like a valid email address — check the format (name@example.com).",
        "এটি সঠিক ইমেইল ঠিকানা মনে হচ্ছে না — ফরম্যাটটি দেখুন (name@example.com)।",
      );
      input.focus();
      return;
    }
    input.removeAttribute("aria-invalid");
    note.textContent = t(
      "Newsletter isn't live yet — your email wasn't sent anywhere.",
      "নিউজলেটার এখনো চালু হয়নি — আপনার ইমেইল কোথাও পাঠানো হয়নি।",
    );
  });
  get("newsletter-email")?.addEventListener("input", (event) => {
    event.target.removeAttribute("aria-invalid");
  });
}
/* Department tiles resolve against the live API catalogue; pairs and
   whole tiles with no resolvable product are skipped, and with no
   tiles at all the section hides. */
/* Homepage rebuild (2026-12-06) — Shop by Category: 4 wide peach
   cards, each with the group name + "Explore now →" and a 2×2 grid
   of real product thumbnails. Thumbnails are the best-selling
   in-stock product of each of the group's first 4 distinct
   subcategories, LOCAL images only (a remote image that 404s would
   leave a grey icon in the card). A group with no local-image
   product at all hides its card rather than rendering placeholders. */
function renderDepartmentTiles() {
  /* Loop 31 FE-1: a thumb that duplicates a product already shown
     in the grid / deals row / hero fetched the same image URL a
     second time (measured: category thumb + grid card, 2x200).
     Exclude already-shown products; the distinct-sub filter below
     then picks the next product of the same subcategory, so the
     2x2 still represents the same subs. */
  const shownIds = new Set(
    [...document.querySelectorAll("#product-grid [data-product], #deals-row [data-product]")]
      .map((el) => el.dataset.product),
  );
  const heroId = new URLSearchParams((get("sale-hero-photo")?.getAttribute("href") || "").split("?")[1] || "").get("id");
  if (heroId) shownIds.add(heroId);
  /* Loop 31 FE-1 round 2: exclude EVERY hero slide, not just the
     visible one — rotation must not land on a thumb's image either.
     Same for image srcs: a different product sharing a shown src
     is still a duplicate fetch. */
  for (const item of heroSlides) shownIds.add(item.id);
  const shownSrcs = new Set();
  for (const id of shownIds) { const item = byIdOf(id); if (item) shownSrcs.add(image(item)); }
  const tiles = departmentGroups
    .map(([tileTitle, group]) => {
      const groupCats = groupDepartments(group) ?? [group];
      const seenSubs = new Set();
      const thumbs = [...products]
        .filter((item) => groupCats.includes(item.category) && stockFor(item) > 0 && hasLocalImage(item) && !shownIds.has(item.id) && !shownSrcs.has(image(item)))
        .sort((a, b) => salesFor(b) - salesFor(a))
        .filter((item) => {
          const sub = item.sub || "";
          if (seenSubs.has(sub)) return false;
          seenSubs.add(sub);
          return true;
        })
        .slice(0, 4)
        .map((item) => `<a class="category-thumb" href="/commerce.html?view=product&id=${item.id}" aria-label="${esc(item.name)}">${photo(item)}</a>`);
      if (!thumbs.length) return "";
      /* D1-08: always 4 slots — a group with 3 local-image subs left
         an empty 4th cell (Home & Living). Pad with the shared
         no-image tile, aria-hidden (not a link, no fake product). */
      while (thumbs.length < 4)
        thumbs.push(`<span class="category-thumb" aria-hidden="true">${noImageTile()}</span>`);
      return `
  <article class="category-card" tabindex="0" aria-label="${esc(local(tileTitle))}">
    <div class="category-copy">
      <h3>${local(tileTitle)}</h3>
      <a class="category-explore" href="${categoryUrl(group)}" aria-label="${esc(t(`Explore ${local(tileTitle)} now`, `${local(tileTitle)} এখনই দেখুন`))}">${local("Explore now")} →</a>
    </div>
    <div class="category-thumbs">${thumbs.join("")}</div>
  </article>`;
    })
    .filter(Boolean)
    .join("");
  hasDeptTiles = Boolean(tiles);
  const cardsBox = get("category-cards");
  setHTMLIfChanged(cardsBox, tiles);
  /* D1-08: the whole card is click-handled; make it keyboard
     operable too (Enter/Space follows the card's Explore link,
     same target as the click handler). Bound once. */
  if (!cardsBox.dataset.keyBound) {
    cardsBox.dataset.keyBound = "1";
    cardsBox.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      const card = event.target.closest?.(".category-card");
      if (!card || event.target !== card) return;
      const link = card.querySelector(".category-explore");
      if (link) { event.preventDefault(); location.href = link.href; }
    });
  }
}
/* L22-Y1 (P2): sold counts use the shared translated soldLabel from
   store-language.js ("266 sold" / "৫০০০+ বিক্রি") instead of a local
   hardcoded English one, so home cards translate in Bangla mode. */
/* "Ad" follows the same local seller-marketing rule the commerce
   cards use (suite.js isPromoted): seller-marketing holds ONLY
   label-eligible campaigns (FE-3 filters on save); a campaign
   stamped with its store labels that store's listings, an unstamped
   legacy record labels the active store's — never invented.
   Loop 43 FE-1 r2: aligned with suite/storefront — the old form
   ignored the store stamp and defaulted the active store to the
   legacy "urban" id, so a stamped campaign for another store could
   label (or miss) the wrong cards on home/search. Paused/ineligible
   campaigns live in seller-marketing-archive; the status guard
   additionally ignores a non-Active record if one ever lands here. */
const isPromotedLocal = (item) => {
  const storeId = storeFor(item).id;
  if (!storeId) return false;
  const campaigns = read("seller-marketing", []);
  if (!Array.isArray(campaigns)) return false;
  const todayDhaka = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
  return campaigns.some(
    (c) =>
      (!c?.status || c.status === "Active") &&
      /* Loop 44 addendum: renderer-side date/type/audience check —
         a page left open across expiry/midnight (or a seeded
         expired-Active record bypassing FE-3's load prune) must not
         label. Dhaka today, same rule as auth.js/seller.js. */
      (!c?.type || c.type === "Featured listing") &&
      (!c?.audience || c.audience === "All shoppers") &&
      !(c?.start && todayDhaka < String(c.start).slice(0, 10)) &&
      !(c?.end && todayDhaka > String(c.end).slice(0, 10)) &&
      (c?.store || read("seller-active-store", null)) === storeId,
  );
};
/* Homepage rebuild (2026-12-06) — the ONE product card, used by
   Today's Deals, More to love and the deals view. The reference card:
   white, light border, one orange -% pill top-left, small outline
   heart top-right, 2-line title, orange price + grey strikethrough,
   small peach square cart button in the price row. No category line,
   no stars/sold, no Save line, no free-shipping line, no "Sold by
   Store", no badge stacks. Out-of-stock cards show "Out of stock"
   and no cart button. In wholesale (bulk) mode the price is the
   per-unit price and the button opens wholesale pricing instead. */
function cleanCardHTML(item) {
  const stock = stockFor(item);
  const headline = state.bulk ? bulkUnitPrice(item, 20) : item.price;
  /* Loop 51 FE-1 (E1 P3-4): bulk unit price = listed retail price
     unless a real bundle price applies — say which, and the CTA
     offers a quote instead of implying tiered wholesale pricing. */
  const bulkBundle = state.bulk && headline < item.price;
  const bulkLabel = bulkBundle
    ? t("/ unit bundle price · MOQ 20", "/ পণ্য বান্ডেল দামে · ন্যূনতম ২০টি")
    : t("/ unit at listed price · MOQ 20", "/ পণ্য তালিকাভুক্ত দামে · ন্যূনতম ২০টি");
  /* Council Loop 1 F1: the title is a <button> and -webkit-line-clamp
     does not hold on button elements (scrollHeight 55 > clientHeight
     44 — a sliced 3rd line leaks). The clamp lives on an inner
     <span class="product-title-text"> now; the button itself also
     caps at 44px with overflow hidden, so no line can ever leak. */
  /* Council Loop 1 F12: home cards showed no Nook Choice marker while
     commerce cards show "Pay with coins at checkout". The badge joins
     the photo badge stack (no height impact) and the coins line
     matches the commerce rendering exactly (same dictionary string).
     The coins line renders on EVERY clean card — empty + aria-hidden
     when not Choice — so its 15px slot is reserved and rows stay even
     instead of Choice cards growing their row. */
  /* Council Loop 1 P3 (uneven rows), round 2: the out-of-stock card
     used to add TWO blocks under the price (urgency line + a 44px
     full-width action, ~+60px, stretching its whole row). Both move
     into space that already exists: "Out of stock" becomes a badge on
     the photo, and "Check availability" becomes a text link in the
     coins-note slot below the price — a slot every clean card already
     reserves (15px), so an out-of-stock card is exactly as tall as
     any other card. (First attempt put the action in the price row;
     measured: the price row is only ~158px wide in the search view,
     so "Check availability" wrapped to a second line there.) Bulk
     cards keep their full-width "See wholesale pricing" button: every
     bulk card has it, so bulk rows stay even too. */
  /* Council Loop 7 (SFE1, E1-P2): the home/search card had NO preview
     button — cleanCardHTML never emitted .card-hover, so [data-preview]
     / showQuickView was dead code on index.html (the CSS + handler
     survived the homepage rebuild, the button did not). The span below
     restores it, matching the commerce .rich-card: same .card-hover
     overlay (hover-reveal on desktop, always visible on touch via
     market.css), same "See preview" label, same data-preview
     delegation. No "Similar items" button — index has no similar-items
     handler, so it would be dead. Out-of-stock cards keep it too
     (commerce does); showQuickView reports unavailability instead of
     adding. */
  return `
    <article class="product-card clean-card">
      <div class="product-visual">
        <button class="product-photo" type="button" data-product="${item.id}" aria-label="${t(`View ${esc(item.name)}`, `${esc(item.name)} দেখুন`)}">${photo(item)}</button>
        ${item.discount || item.choice || stock === 0 ? `<span class="card-badges">${item.discount ? `<span class="offer">−${displayNumber(item.discount)}%</span>` : ""}${item.choice ? `<span class="choice-badge">${local("Nook Choice")}</span>` : ""}${stock === 0 ? `<span class="oos-badge">${local("Out of stock")}</span>` : ""}</span>` : ""}
        ${isPromotedLocal(item) ? `<span class="ad-label">${t("Ad", "বিজ্ঞাপন")}</span>` : ""}
        <button class="icon-button save" type="button" data-save="${item.id}" aria-label="${t(`Save ${esc(item.name)}`, `${esc(item.name)} পছন্দের তালিকায় রাখুন`)}">${visual("heart")}</button>
        <span class="card-hover"><button type="button" class="preview-btn" data-preview="${item.id}">${local("See preview")}</button></span>
      </div>
      <div class="product-info">
        <h3><button class="product-title" type="button" data-product="${item.id}"><span class="product-title-text">${esc(item.name)}</span></button></h3>
        <div class="product-bottom"><span class="money${item.discount ? " sale" : ""}">${price(headline)}</span>${state.bulk ? `<span class="product-bulk-label">${bulkLabel}</span>` : item.discount && item.original > item.price ? `<s class="old-price">${price(item.original)}</s>` : ""}${!state.bulk && available(item) ? `<button class="icon-button card-cart" type="button" data-add="${item.id}" aria-label="${t(`Add ${esc(item.name)} to cart`, `${esc(item.name)} কার্টে যোগ করুন`)}">${visual("shopping-cart-simple")}</button>` : ""}</div>
        <p class="coins-note"${(!state.bulk && !available(item)) || item.choice || (state.bulk && stock < 20) ? "" : ` aria-hidden="true"`}>${state.bulk && stock < 20 ? `<span class="moq-stock-note">${stock === 0 ? t("Out of stock — below the 20-unit minimum", "স্টক শেষ — ২০ ইউনিটের ন্যূনতমের নিচে") : t(`Only ${stock} in stock — below the 20-unit minimum`, `স্টকে মাত্র ${displayNumber(stock)}টি — ২০ ইউনিটের ন্যূনতমের নিচে`)}</span>` : !state.bulk && !available(item) ? `<button class="result-action result-action--inline" type="button" data-product="${item.id}">${local("Check availability")}</button>` : item.choice ? local("Pay with coins at checkout") : ""}</p>
        ${state.bulk ? `<button class="result-action result-bulk" type="button" data-product="${item.id}">${bulkBundle ? local("See wholesale pricing") : t("Listed price — request a quote", "তালিকাভুক্ত দাম — কোট চান")}</button>` : ""}
      </div>
    </article>`;
}
/* Homepage rebuild (2026-12-06) — Today's Deals: ONE row of 6 cards,
   the top-discounted in-stock products WITH local images, best
   discount first. Local images only: a remote image that 404s would
   put a grey icon in the row, and the reference is 100% real photos.
   Empty catalogue (or no local-image deals): the section hides. */
async function renderTodayDeals() {
  if (!isCatalogLoaded()) await ensureCatalog().catch(() => {});
  /* Council Loop 1 (S-FE-6, phase-2 flicker): read the LIVE products
     array, not the local `catalog` snapshot — initCatalog syncs the
     snapshot only after render #1 completes, so render #1's phase 2
     saw an empty snapshot and hid both home sections (plus cleared
     the seeded skeletons) for ~30ms until render #2 un-hid them.
     products is the same array the snapshot is assigned from, so
     after the sync above the two are identical. */
  const deals = todayDealsPool();
  hasDealCards = deals.length > 0;
  setHTMLIfChanged(get("deals-row"), deals.map((item) => cleanCardHTML(item)).join(""));
  markSaved();
}
/* Loop 31 FE-1 round 2: the home grid's first page must not repeat
   a deals-row (or hero-slide) product/image. A colliding card is
   swapped for a spare row from the same fetched page (matches
   carries 18, home shows 10), preferring the same subcategory —
   the category-thumb pattern — so card count and layout are
   unchanged. Before hydration the deals pool is unknowable, so the
   first paint keeps the plain slice and syncHomeGridDedupe()
   surgically swaps any collision in phase 2, once the pool is
   known and before the category thumbs render. */
function dedupeHomeGridRows(matches) {
  const shown = matches.slice(0, 10);
  if (!isCatalogLoaded() || matches.length <= shown.length) return shown;
  const excludedIds = new Set();
  const excludedSrcs = new Set();
  for (const item of [...todayDealsPool(), ...heroSlides]) {
    excludedIds.add(item.id);
    excludedSrcs.add(image(item));
  }
  const spares = matches.slice(shown.length);
  const usedIds = new Set();
  const usedSrcs = new Set();
  const usable = (item) => item && !excludedIds.has(item.id) && !usedIds.has(item.id)
    && !(image(item) && (excludedSrcs.has(image(item)) || usedSrcs.has(image(item))));
  return shown.map((item) => {
    let pick = usable(item) ? item : null;
    if (!pick) {
      pick = spares.find((spare) => usable(spare) && spare.sub && spare.sub === item.sub)
        ?? spares.find((spare) => usable(spare))
        ?? item;
    }
    usedIds.add(pick.id);
    if (image(pick)) usedSrcs.add(image(pick));
    return pick;
  });
}
function syncHomeGridDedupe(matches) {
  if (!isCatalogLoaded()) return;
  const grid = get("product-grid");
  const rows = dedupeHomeGridRows(matches);
  const cards = [...grid.querySelectorAll(":scope > .product-card")];
  if (cards.length !== rows.length) return;
  let changed = false;
  rows.forEach((item, i) => {
    const currentId = cards[i].querySelector("[data-product]")?.dataset.product;
    if (currentId === item.id) return;
    const tpl = document.createElement("template");
    tpl.innerHTML = cleanCardHTML(item).trim();
    if (tpl.content.firstElementChild) {
      cards[i].replaceWith(tpl.content.firstElementChild);
      changed = true;
    }
  });
  if (changed) {
    /* Keep the identical-markup cache in step with the surgical
       swap, or the heal render would rebuild the whole grid and
       re-request every card image (the Loop 31 round-1 dup). */
    lastHTML.set(grid, rows.map((item) => cleanCardHTML(item)).join(""));
    markSaved();
  }
}
/* G4 — SuperDeals view (department=deals, discount ≥ 25%). Live AliExpress
   has NO countdown timer here, so none is built: black SuperDeals header,
   coupon carousel with Copy, Today's deals carousel, category pills,
   Recommended grid (the catalogue grid below), static sale-end line.
   With no deals, bundles or coupons the view is a clean empty state —
   never a "Up to 0% off" header. */
function dealPills() {
  const depts = [...new Set(catalog.filter((item) => item.discount >= 25).map((item) => item.category))];
  return ["all", ...depts]
    .map((key) => {
      const name =
        key === "all"
          ? local("Recommended")
          : deptDisplayLabel(key, departmentMap[key]?.name ?? key);
      return `<button type="button" class="deal-pill" data-deal-dept="${key}" aria-pressed="${dealDept === key}">${esc(name)}</button>`;
    })
    .join("");
}
/* Council Loop 11 (FE-1, deals CLS P2: 0.43 @1280 / 0.77 @390):
   #deals-view was empty+hidden (zero reserve) until renderDealsView
   ran after full catalogue hydration, inserting head+pills+rail
   ABOVE the already-painted catalogue and shoving it +673..+1151px.
   Seed a skeleton shell at boot (and on in-place entry in render())
   whose boxes are the real block's boxes: real head/subhead markup
   (height auto-matches; only the % figure is a placeholder), the
   fixed-height single-row pill strip (market.css), and rail skeleton
   cards sized card-width+140/146px like the real clean cards. The
   catalogue therefore paints at its final Y and the swap moves
   nothing.
   Coupon carousel + bundle rail presence is only known after the
   coupon fetch / hydration. Bundles reserve from the previous
   render's localStorage flag. Coupons (Loop 13 FE-1): the wallet
   fetch used to land after this skeleton swapped to the real block
   coupon-less, inserting +122px above the catalogue mid-scroll
   (CLS 0.14455 @390). So while the coupon fetch is unresolved the
   block reserves for a signed-in shopper (wallet may hold coupons)
   or when a previous render proved coupons exist (flag), and
   renderDealsView holds the placeholder until the fetch settles.
   A signed-in shopper whose wallet is empty sees the placeholder
   collapse once when the fetch resolves (scroll-compensated when
   the deals view is above the viewport). Council Loop 14 (FE-1):
   that settled-empty result now persists as flag "0" (known-empty)
   and later loads skip the reserve entirely — before, isLoggedIn()
   bypassed the flag, so a known-empty wallet re-reserved and
   re-collapsed 122px (CLS 0.0156–0.0172 at the top) on every load.
   Flag "1" = known non-empty, absent = first-unknown: both keep
   the reserve above, so non-empty and first-load behaviour is
   unchanged. If a coupon lands in a known-empty wallet between
   loads, the carousel inserts once (+122px, deep-scroll
   compensated by setDealsHTML) and the flag flips back to "1".
   Guests don't reserve — public coupons are empty today; if they
   return, the same compensation covers the deep-scroll insertion. */
function dealsSkeletonHTML() {
  const couponFlag = (() => { try { return localStorage.getItem("nook-deals-coupons"); } catch { return null; } })();
  const reserveCoupons = displayCoupons().length > 0 ||
    (!couponFetchDone && couponFlag !== "0" && (isLoggedIn() || couponFlag === "1"));
  dealsCouponReserved = reserveCoupons;
  /* Loop 49 FE-1 (E1 P2): no rail reserve — the Today's-deals rail
     rendered all 275 deals above the 18-card catalogue slice (293
     cards, 18 duplicated, pager/range lying). The catalogue grid
     below IS the paginated deals list now; the skeleton reserves
     only head + coupon strip + pills, exactly what renderDealsView
     paints, so the swap still moves nothing. */
  return `
    <header class="superdeals-head">
      <h2>${visual("lightning")} ${local("SuperDeals")} <span>— ${t("Up to …% off", "…% পর্যন্ত ছাড়")}</span></h2>
      <p class="superdeals-sub">${local("Limited-time deals")}</p>
    </header>
    ${reserveCoupons ? `<div class="coupon-carousel" aria-hidden="true"><span class="skeleton deals-skel-chip"></span><span class="skeleton deals-skel-chip"></span></div>
    <p class="coupon-center-link" aria-hidden="true"><span class="skeleton deals-skel-link"></span></p>` : ""}
    <div class="deal-pills" aria-hidden="true">${[110, 90, 130, 100, 120, 95].map((w) => `<span class="deal-pill deals-skel-pill skeleton" style="width:${w}px"></span>`).join("")}</div>`;
}
function seedDealsSkeleton() {
  const view = get("deals-view");
  if (!view || view.dataset.state) return;
  view.dataset.state = "skeleton";
  view.hidden = false;
  view.setAttribute("aria-busy", "true");
  lastHTML.delete(view); /* Loop 31 FE-1 */
  view.innerHTML = dealsSkeletonHTML();
}
/* Swap the deals block, compensating the scroll by the height delta
   when the whole block sits above the viewport: the catalogue under
   the shopper's eyes then never moves (Loop 13 FE-1 — the +122px
   coupon insertion / placeholder collapse was CLS 0.14455 deep in
   the catalogue). Same-frame scrollBy is not a layout shift. When
   the block is visible the change paints where the shopper can see
   it and no compensation applies. */
function setDealsHTML(view, html) {
  if (lastHTML.get(view) === html) return; /* Loop 31 FE-1: no re-insert, no image refetch */
  lastHTML.set(view, html);
  const prevH = view.hidden ? 0 : view.getBoundingClientRect().height;
  const prevBottom = view.hidden ? 1 : view.getBoundingClientRect().bottom;
  view.innerHTML = html;
  const delta = view.getBoundingClientRect().height - prevH;
  if (delta && prevBottom <= 0 && window.scrollY > 0) window.scrollBy(0, delta);
}
/* Council Loop 18 FE-1 (guest→authed in-place login on deals, CLS
   0.0149 EN / 0.01387 BN @390): pre-reserve the 122px wallet strip
   when the auth form is SUBMITTED while sitting on deals. auth.js is
   not this file's to edit, so hook from here: a capture-phase submit
   listener sees [data-auth-form] before auth.js's own handler runs,
   and the placeholder insertion lands within the submit click/Enter
   input-exclusion window. The modal covers the page meanwhile; when
   the login round-trip + wallet fetch settle (1.65–3.59s later),
   refreshServerState renders the real carousel into the reserved
   space at the same height — no catalogue shift. A settled-EMPTY
   wallet collapses the placeholder in that same render (no permanent
   void; that one collapse can shift, as the first-load empty-wallet
   collapse already did, and flag "0" then skips the reserve on later
   in-place logins in this browser). A guest who closes the modal
   without signing in (failed/validation/changed mind) gets the
   placeholder removed on dialog close — again inside the close
   click/Esc exclusion window, so no void and no counted shift.
   Register submits reserve too: a new account's wallet is normally
   empty, so it collapses on settle like the empty case above. */
function reserveDealsWalletForAuth() {
  if (dealsAuthReserve || state.category !== "deals" || isLoggedIn()) return;
  if (displayCoupons().length) return; /* strip already painted */
  try {
    if (localStorage.getItem("nook-deals-coupons") === "0") return; /* known-empty */
  } catch { /* private mode: reserve anyway */ }
  const view = get("deals-view");
  if (!view || view.hidden || view.querySelector(".coupon-carousel")) return;
  const head = view.querySelector(".superdeals-head");
  if (!head) return;
  dealsAuthReserve = true;
  dealsCouponReserved = true;
  couponFetchDone = false; /* hold placeholder until wallet settles */
  lastHTML.delete(view); /* Loop 31 FE-1: reserve strip is outside the cached markup */
  head.insertAdjacentHTML("afterend", `<div class="coupon-carousel" aria-hidden="true" data-deals-auth-reserve><span class="skeleton deals-skel-chip"></span><span class="skeleton deals-skel-chip"></span></div>
    <p class="coupon-center-link" aria-hidden="true" data-deals-auth-reserve><span class="skeleton deals-skel-link"></span></p>`);
}
function releaseDealsWalletReserve() {
  if (!dealsAuthReserve) return;
  dealsAuthReserve = false;
  dealsCouponReserved = false;
  couponFetchDone = true; /* guest coupon state was already settled */
  const dv = get("deals-view");
  if (dv) lastHTML.delete(dv); /* Loop 31 FE-1 */
  dv?.querySelectorAll("[data-deals-auth-reserve]").forEach((el) => el.remove());
}
document.addEventListener("submit", (event) => {
  if (event.target?.matches?.("[data-auth-form]")) reserveDealsWalletForAuth();
}, true);
/* "close" does not bubble; capture on document still receives it.
   On successful login the token is already set when auth.js closes
   the dialog, so the reserve survives for the wallet fetch; only a
   still-guest close releases it. */
document.addEventListener("close", (event) => {
  if (event.target?.id === "panel" && !isLoggedIn()) releaseDealsWalletReserve();
}, true);
function renderDealsView() {
  const view = get("deals-view");
  const isDeals = state.category === "deals";
  view.hidden = !isDeals;
  if (!isDeals) return;
  view.dataset.state = "ready";
  view.removeAttribute("aria-busy");
  const deals = catalog.filter((item) => item.discount >= 25 && stockFor(item) > 0);
  /* Loop 49 FE-1 (E1 P2): the Today's-deals + bundle rails rendered
     the whole 275-deal set above the catalogue grid's 18-card page
     slice — 293 cards, 18 duplicated, "1–18 of 275" and the 16-page
     pager both lying, page 2 showing the same set. The grid below
     is the one paginated deals list (18/page, deal pills filter it
     via dealDept in findResultsRemote); this block is now only the
     SuperDeals head + coupon carousel + category pills. A 0-result
     deals search keeps the honest empty grid + fallback deals rail
     inside the catalogue (placeDealsSection), no flood above it. */
  const coupons = displayCoupons().slice(0, 6);
  /* Loop 13 FE-1: coupon presence is unproven until the wallet/public
     fetch settles — hold the skeleton's same-height placeholder
     instead of painting coupon-less and inserting +122px later. */
  const couponPlaceholder = !coupons.length && deals.length > 0 &&
    ((!couponFetchDone && dealsCouponReserved) || (dealsAuthReserve && !isLoggedIn()));
  /* Loop 18 FE-1: wallet settled — the auth-submit reserve has done
     its job (real strip above, or collapse for an empty wallet). A
     still-guest render (modal open, login in flight) must not clear
     it even if a guest refresh flipped couponFetchDone meanwhile. */
  if (couponFetchDone && isLoggedIn()) dealsAuthReserve = false;
  /* Loop 11 FE-1: remember coupon/bundle presence so the next boot's
     skeleton reserves those blocks (see dealsSkeletonHTML). The
     coupon flag only updates once the fetch has settled — the
     pre-wallet render used to clear it, breaking the reserve.
     Loop 14 FE-1: a settled EMPTY wallet persists as "0"
     (known-empty, skip the reserve next load) instead of being
     deleted back to unknown. Only a successful wallet fetch counts
     as known-empty (walletCoupons non-null): a failed fetch or a
     guest-empty render deletes the flag, keeping the first-unknown
     reserve rather than persisting a guess. Loop 18 FE-1 exception:
     a proven "0" survives guest renders — deleting it on the guest
     deals visit before an in-place login defeated the auth-submit
     reserve skip, so a known-empty wallet re-reserved and collapsed
     +122px (CLS 0.0149) on every in-place login. A different account
     with coupons on this browser then inserts once and flips the
     flag back to "1" (same one-time tradeoff as Loop 14). */
  try {
    if (couponFetchDone && !dealsAuthReserve) {
      if (coupons.length) localStorage.setItem("nook-deals-coupons", "1");
      else if (walletCoupons) localStorage.setItem("nook-deals-coupons", "0");
      else if (localStorage.getItem("nook-deals-coupons") !== "0") localStorage.removeItem("nook-deals-coupons");
    }
    localStorage.removeItem("nook-deals-bundles"); /* Loop 49: bundle rail gone */
  } catch { /* private mode: reserve just stays absent-state */ }
  if (!deals.length && !coupons.length && !couponPlaceholder) {
    setDealsHTML(view, `<p class="empty">No deals yet.</p>`);
    return;
  }
  const top = topDiscount();
  setDealsHTML(view, `
    ${deals.length ? `<header class="superdeals-head">
      <h2 id="deals-view-title">${visual("lightning")} ${local("SuperDeals")} <span>— ${t(`Up to ${displayNumber(top)}% off`, `${displayNumber(top)}% পর্যন্ত ছাড়`)}</span></h2>
      <p class="superdeals-sub">${local("Limited-time deals")}</p>
    </header>` : ""}
    ${coupons.length ? `<div class="coupon-carousel" aria-label="${local("Deal coupons")}">
      ${coupons.map((coupon) => `<span class="coupon-chip"><code>${esc(coupon.code)}</code> ${coupon.off ? t(`${price(coupon.off)} OFF`, `${price(coupon.off)} ছাড়`) : pctOffLabel(coupon.percent)}${coupon.product ? t(` · on ${esc(coupon.productName)}`, ` · ${esc(coupon.productName)} পণ্যে`) : coupon.store ? storeScopeSuffix(coupon.storeName ?? coupon.store) : coupon.min ? t(` · over ${price(coupon.min)}`, ` · ${price(coupon.min)}-এর বেশি অর্ডারে`) : coupon.cap ? t(` · max ${price(coupon.cap)} off`, ` · সর্বোচ্চ ${price(coupon.cap)} ছাড়`) : ""}${coupon.expires_at ? t(` · Valid until ${esc(String(coupon.expires_at).slice(0, 10))}`, ` · ${esc(String(coupon.expires_at).slice(0, 10))} পর্যন্ত বৈধ`) : ""} <button type="button" data-copy="${esc(coupon.code)}">${local("Copy")}</button></span>`).join("")}
    </div>
    <p class="coupon-center-link"><a href="/?view=coupons">${local("See all coupons in the Coupon Center")} ›</a></p>` : couponPlaceholder ? `<div class="coupon-carousel" aria-hidden="true"><span class="skeleton deals-skel-chip"></span><span class="skeleton deals-skel-chip"></span></div>
    <p class="coupon-center-link" aria-hidden="true"><span class="skeleton deals-skel-link"></span></p>` : ""}
    ${deals.length ? `<div class="deal-pills" role="group" aria-label="${local("Deal categories")}">${dealPills()}</div>` : ""}`);
}
/* Loop 13 FE-1: start the wallet/public coupon fetch at boot, in
   parallel with catalogue hydration, instead of after two renders in
   refreshServerState — coupon presence is then usually known before
   the deals view first paints, and the placeholder (if still up)
   swaps to the real block at the same height. On failure this stays
   unresolved: refreshServerState owns auth/error state and marks
   couponFetchDone when its own attempt settles, so the placeholder
   never sticks. refreshServerState still re-fetches later; identical
   normalisation means no height change. */
let couponFetchStarted = false;
/* Loop 29 FE-1 (E8 P3-5): home fetched coupons/public twice per cold
   load — fetchCouponsEarly() at boot and refreshServerState()'s guest
   branch after hydration. One shared fetch: concurrent callers join
   the in-flight promise and a result younger than 30s is reused, so
   the cold load makes exactly one request; a later focus/auth refresh
   past the TTL still re-fetches fresh. Failures are not cached. */
let publicCouponsFetch = null;
let publicCouponsFetchedAt = 0;
function fetchPublicCouponsShared() {
  if (publicCouponsFetch) return publicCouponsFetch;
  if (publicCoupons !== null && Date.now() - publicCouponsFetchedAt < 30000)
    return Promise.resolve(publicCoupons);
  publicCouponsFetch = (async () => {
    const rows = normalisePublicCoupons(await getPublicCoupons());
    publicCoupons = rows;
    publicCouponsFetchedAt = Date.now();
    return rows;
  })().finally(() => {
    publicCouponsFetch = null;
  });
  return publicCouponsFetch;
}
async function fetchCouponsEarly() {
  if (couponFetchStarted || couponFetchDone) return;
  couponFetchStarted = true;
  try {
    if (isLoggedIn()) walletCoupons = normaliseWalletCoupons(await getCoupons());
    else await fetchPublicCouponsShared();
  } catch {
    return;
  }
  couponFetchDone = true;
  const view = get("deals-view");
  if (state.category === "deals" && isCatalogLoaded() && view?.dataset.state === "ready")
    renderDealsView();
}
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

function markSaved() {
  document.querySelectorAll("[data-save]").forEach((button) => {
    const item = byIdOf(button.dataset.save);
    if (!item) return;
    const active = saved.has(item.id);
    button.setAttribute("aria-pressed", String(active));
    button.setAttribute(
      "aria-label",
      active
        ? t(`Remove from saved: ${item.name}`, `${item.name} সংরক্ষণ থেকে সরান`)
        : t(`Save ${item.name}`, `${item.name} পছন্দের তালিকায় রাখুন`),
    );
  });
}
/* M1 (W2): search results come from findResultsRemote() — server-side
   GET /products with the same query params (q/category/sub/brand/store/
   price/rating/choice/free-shipping/in-stock/sort/page) where the API
   can express them; the states it cannot (deals scope, discount sort,
   bulk, attribute facets) run the same predicate over the hydrated
   catalogue inside that function. Choice/deals pre-filtering lives
   there now, not here. render() is async; a sequence guard drops
   stale renders when a newer state arrives mid-fetch. */
/* PK-B "More to love" card: image + white circular cart icon
   bottom-right, 2-line title, red bold sale price, struck old price,
   red -% badge, stars + sold, coupon line, extra line, Ad when the
   seller-marketing rule marks it promoted. Hover lifts the card and
   reveals black "See preview" + white "Similar items". */
/* "More to love" endless feed (homepage only — search/browse keeps
   numbered pagination). A sentinel below the grid loads the next
   page and appends it; no pagination controls show in feed mode.
   On the empty DB the grid shows its proper empty state and the
   sentinel never fires. */
/* Loop 7 I3 — "More to love" DOM cap: auto-append stops after
   FEED_AUTO_CAP_PAGES pages (6 x 18 = 108 cards) instead of loading
   all 728 products into the DOM; a "Load more" button then appends
   one page per click. The result counter stays honest ("1–N of
   total") because loadMoreFeed updates it on every page. */
const FEED_AUTO_CAP_PAGES = 6;
let feedPage = 1;
let feedPages = 1;
let feedLoading = false;
let feedObserver = null;
let feedCapped = false;
/* Council Loop 26 FE-1 (E1 P2-1): true only while the sentinel
   observer owns auto-append. stopFeed() (end / cap / error /
   re-render) disarms it, so the scroll fallback + post-append
   chain below can never auto-load past the Load-more cap or
   resurrect a stopped feed; a manual Load-more click stays
   one page per click. */
let feedArmed = false;
/* Loop 34 FE-1 (E1): a manual Load-more click must append exactly
   one page (+18). The button sits by the sentinel, so after a
   manual append the still-armed sentinel was due and chained
   auto-loads to the cap — one click on deals appended +90.
   Once the shopper takes manual control, the sentinel stays
   disarmed for this result set; each click is one page. */
let feedManualOnly = false;
/* Loop 53 FE-1 (E1 P3-2): Back from page 2 to ?q=shoe rendered
   "1–33 of 33 / No more results" instead of page 1 — scroll
   restoration parked the sentinel in its due zone and the
   auto-append immediately re-loaded page 2. After a popstate
   render, auto-append holds until a genuine user gesture
   (wheel/touch/key/pointer); Load more + page links still work,
   and scrolling on resumes the feed. */
let feedPopstateHold = false;
/* Loop 36 FE-1 (E1 P3): deals sentinel batching was non-uniform —
   parked at the bottom, the post-append chain kept the sentinel due
   (reserve fill + footer scroll compensation hold its viewport
   spot), so one scroll gesture appended +36/+54/+90 to the auto cap
   @1280 (18->108 in one step) while a gradual scroll appended +18.
   Mirror suite.js D2-23: after one auto page, hold the chain until
   the sentinel leaves the zone or the shopper scrolls on (scrollY
   moves past the compensation point). Every auto batch is then
   exactly one page (+18); Load more / pagination stay reachable
   while held, and a further scroll re-arms. */
let feedChainHold = false;
let feedChainHoldY = 0;
let feedChainHoldAt = 0;
/* Loop 33 FE-1 (E1 P3-C2): pagination was scroll-only — the numbered
   nav stayed display:none (unfocusable) and Load more only appeared
   after the 6-page auto cap, so a keyboard / no-scroll shopper had
   no path past page 1. On a multi-page browse view both controls
   are now visible from the first paint: Load more (44px, appends
   the next page in place) and the focusable page links. The button
   keeps its reserved box for the whole view — disabled with an
   honest end label on the last page instead of vanishing and
   shoving the footer. paginationVisible is set by render(). */
let paginationVisible = false;
let feedStart = 0;
function syncMoreLoad() {
  const button = get("more-load");
  if (!button) return;
  button.hidden = !paginationVisible;
  const done = feedPage >= feedPages;
  /* aria-disabled, not disabled: disabling the focused button
     mid-load (or on the final page) drops keyboard focus to body.
     The click handler guards loading/done instead. */
  button.disabled = false;
  button.setAttribute("aria-disabled", String(done || feedLoading));
  button.textContent = done
    ? t("No more results", "আর কোনো ফলাফল নেই")
    : local("Load more");
}
function hideMoreLoad() { paginationVisible = false; syncMoreLoad(); }
function showMoreLoad() { paginationVisible = true; syncMoreLoad(); }
function stopFeed(keepPagination = false) {
  feedArmed = false;
  if (feedObserver) feedObserver.disconnect();
  get("more-sentinel").hidden = true;
  get("more-loading").hidden = true;
  if (keepPagination) syncMoreLoad();
  else hideMoreLoad();
}
/* Is the sentinel inside the observer's 400px rootMargin zone
   (or already scrolled past above it)? IntersectionObserver
   only fires on intersection CHANGE: after the page-2 append
   fills the reserve void the sentinel can sit in-viewport
   (measured top 353 @1280, q=bag 55) without ever leaving the
   zone, so no further trigger fired and results 37+ were
   unreachable in one continuous scroll; a jump straight to
   the bottom passed the sentinel entirely and even page 2
   never loaded (18/55 @390). Both are "sentinel at/above the
   zone bottom" — checked explicitly after every append, on
   scroll, and at feed start instead of trusting IO alone. */
function sentinelDue() {
  if (!feedArmed || feedManualOnly || feedPopstateHold || feedChainHold || feedLoading || feedCapped || feedPage >= feedPages) return false;
  const sentinel = get("more-sentinel");
  if (!sentinel || sentinel.hidden) return false;
  return sentinel.getBoundingClientRect().top < window.innerHeight + 400;
}
/* Queue an auto-load two frames out. Hydrated feeds (deals)
   resolve each page in microtasks, so an immediate chain
   loads every remaining page in ONE task: the footer's
   layout Y grows by several reserve pages while scroll
   compensation holds its viewport spot, and Chrome scores
   that single-frame jump as a layout shift (0.31–0.38
   measured @1280 deals jump, footer prev-rect empty from
   before the scroll). Yielding lets each append paint with
   the footer stable in-viewport, like the network-paced
   search feed already does (bag jump CLS 0). */
let feedLoadQueued = false;
function queueFeedLoad() {
  if (feedLoadQueued) return;
  feedLoadQueued = true;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    feedLoadQueued = false;
    if (sentinelDue()) void loadMoreFeed();
  }));
}
/* Council Loop 5 (SFE1, E1-P2-1): scroll-phase CLS 0.29–0.47 @1280.
   The infinite-scroll append grows the grid by a whole page, shoving
   the in-viewport pagination + footer down by that height in one
   frame. Reserve the next page's height on the grid BEFORE the cards
   land, so the footer never moves. The reserve is exactly one page
   ahead — never a multi-page void — and is topped up by the same
   amount on every append. Cards are near-uniform (fixed aspect-ratio
   photo, 2-line title clamp, 90px notes reserve), so the appended
   page fills its reserve; any ≤1-row overshoot on the last partial
   page stays as a small gap rather than a shift (the reserve is
   deliberately never removed at feed end). Two lessons from the
   first attempt (measured CLS 1.27): (1) the grid's default
   align-content:stretch grew every ROW to fill the reserve — fixed by
   align-content:start on .product-grid in market.css; (2) reserving
   in the scroll observer moved the footer while it was already in
   view (0.46) — so the first page is reserved at render time
   (footer still below the fold), and this function only tops up. The
   reserve is always recomputed from the live content height (last
   card's bottom), never stacked on the previous min-height, so an
   over-estimate can't accumulate across pages. */
function reserveNextFeedPage() {
  const grid = get("product-grid");
  const cards = grid.querySelectorAll(".product-card");
  if (!cards.length) return;
  const cs = getComputedStyle(grid);
  const cols = Math.max(1, cs.gridTemplateColumns.split(" ").filter(Boolean).length);
  const gap = parseFloat(cs.rowGap) || 0;
  const cardH = Math.max(...[...cards].map((c) => c.getBoundingClientRect().height));
  if (!cardH) return;
  const rows = Math.ceil(18 / cols); /* 18 = discovery.js page size */
  /* Council Loop 17 (FE-1, item 5): rows*gap, not (rows-1)*gap — the
     appended page also pays the JOINING row-gap between the loaded
     content and its first row. The old math under-reserved by
     exactly one gap (8px): on deals @390 EN (uniform 331px cards)
     the grid outgrew its 6086px reserve to 6094px on the page-2
     append and shoved .site-footer down 8px mid-scroll (CLS
     0.00159 deterministic; BN's taller max-card over-reserve hid
     it). The footer itself never changed height. */
  const pageH = Math.ceil(rows * cardH + rows * gap);
  const contentH = cards[cards.length - 1].getBoundingClientRect().bottom - grid.getBoundingClientRect().top;
  const oldReserve = parseFloat(grid.style.minHeight) || 0;
  const newReserve = Math.ceil(contentH + pageH);
  /* Capture footer visibility BEFORE the reserve grows (afterwards
     it reads as off-screen — the exact case needing compensation). */
  const footerRect = get("site-footer")?.getBoundingClientRect();
  const footerVisible = Boolean(footerRect && footerRect.top < window.innerHeight && footerRect.bottom > 0);
  grid.style.minHeight = `${newReserve}px`;
  /* Council Loop 11 (FE-1, scroll-append CLS): the top-up above moves
     everything below the grid down by the delta. Normally the
     sentinel triggers it while the footer is still below the fold,
     but a fast scroll / jump to the bottom (or a delayed fetch) can
     park the footer in the viewport first — then the top-up itself
     is the shift (deals full-scroll residual 0.11). If the footer is
     visible, compensate the scroll by the same delta in the same
     frame: the footer's viewport position never changes, the reserve
     void grows above it, and the append fills it. Only for top-ups
     (oldReserve > 0, delta ≈ one page), never the first reserve. */
  const delta = newReserve - oldReserve;
  /* Loop 28 FE-1: compensate the first reserve too when the footer
     is already parked in the viewport (End-key jump before the
     first reserve landed) — the old oldReserve>0 guard left that
     one uncompensated. At scrollY 0 / footer below fold this is
     still inert. */
  if (delta > 0 && window.scrollY > 0 && footerVisible) {
    window.scrollBy(0, delta);
  }
}
async function loadMoreFeed(manual = false) {
  if (feedPopstateHold && !manual) return; /* Loop 53 FE-1: see feedPopstateHold */
  if (feedLoading || feedPage >= feedPages) return;
  if (feedCapped && !manual) return;
  /* Loop 34 FE-1: sentinel/IO/scroll triggers never fire after a
     manual click took over (see feedManualOnly). */
  if (feedManualOnly && !manual) return;
  if (feedChainHold && !manual) return; /* Loop 36 FE-1: one auto page per scroll episode */
  reserveNextFeedPage();
  feedLoading = true;
  syncMoreLoad(); /* disabled in place while loading — no vanish/reappear shift */
  get("more-loading").hidden = false;
  try {
    const wantPage = feedPage + 1;
    const res = await findResultsRemote({ ...state, page: wantPage }, storeFor, { choiceOnly, dealDept });
    feedPage += 1;
    if (res.rows.length && wantPage > 1 && res.start === 0) {
      /* SFE1 (Council Loop 2, brand-Apply duplication): findResultsRemote's
         over-range clamp silently re-fetches page 1 when the requested
         page is past the last page — a page-2+ request must never come
         back with start 0. Those rows ARE page 1 again, not the next
         page; appending them duplicates the grid ("1–6 of 3 results").
         Drop them and stop the feed instead. */
      stopFeed(true);
      return;
    }
    if (res.rows.length) {
      /* Loop 28 FE-1 (E1 P3-4): the one-page reserve is sized from
         the tallest card SO FAR — a taller appended page (2-line
         titles, notes) outgrows it and shoves a visible footer
         down (jump/fast-scroll CLS 0.29–0.60 intermittent; wheel
         scrolling never parks the footer there long enough).
         Capture the footer's viewport top before the append and,
         if it was visible, restore it by scroll compensation in
         the same synchronous block — before paint, so no shift is
         ever presented. Footer off-screen: no compensation, the
         reserve void absorbs it as before. */
      const footerEl = get("site-footer");
      const footerTopBefore = footerEl?.getBoundingClientRect().top;
      const footerWasVisible =
        footerTopBefore !== undefined &&
        footerTopBefore < window.innerHeight &&
        footerEl.getBoundingClientRect().bottom > 0 &&
        window.scrollY > 0;
      lastHTML.delete(get("product-grid")); /* Loop 31 FE-1: appended feed cards are not the cached page-1 markup */
      get("product-grid").insertAdjacentHTML("beforeend", res.rows.map(cleanCardHTML).join(""));
      if (footerWasVisible) {
        const delta = footerEl.getBoundingClientRect().top - footerTopBefore;
        if (delta) window.scrollBy(0, delta);
      }
      markSaved();
      /* Loop 6 (H3): the feed appends cards without re-running render(),
         so the "1–18 of N results" line went stale the moment page 2
         landed. Keep it honest about how many cards are actually shown. */
      const shown = get("product-grid").querySelectorAll(".product-card").length;
      /* Loop 33 FE-1: the feed can start past page 1 (?page=2), so
         the range is offset by the first page's start, not 1. */
      get("result-count").textContent = (res.total === 1
        ? t("1 result", "১টি ফলাফল")
        : t(`${feedStart + 1}–${feedStart + shown} of ${res.total} results`, `${displayNumber(res.total)}টি ফলাফলের মধ্যে ${displayNumber(feedStart + 1)}–${displayNumber(feedStart + shown)}`)) +
        (state.bulk ? t(" · stock for MOQ 20 only", " · শুধু ন্যূনতম ২০টির স্টক আছে এমন পণ্য") : "");
    }
    if (feedPage >= feedPages || !res.rows.length) stopFeed(true);
    else if (!manual && feedPage >= FEED_AUTO_CAP_PAGES) {
      /* Auto-append cap reached with more pages left: stop the
         sentinel and hand control to the Load more button. */
      feedCapped = true;
      stopFeed(true);
    }
  } catch {
    /* Keep the button visible + enabled so the shopper can retry. */
    stopFeed(true);
  } finally {
    feedLoading = false;
    syncMoreLoad();
    get("more-loading").hidden = true;
    /* Loop 36 FE-1: no post-append chain (that was the non-uniform
       +36/+90 batching). Hold until the shopper scrolls on or the
       sentinel leaves the zone; the scroll listener / IO below
       re-arm. Manual clicks never chain either: one page per
       click. Capture scrollY AFTER the footer compensation above
       so its own scroll event does not clear the hold. */
    if (!manual) {
      feedChainHold = true;
      feedChainHoldY = window.scrollY;
      feedChainHoldAt = performance.now();
    }
  }
}
function startFeed(pages, currentPage = 1) {
  /* Loop 33 FE-1: start from the page the URL asked for — the old
     feedPage=1 re-appended page 2 under a ?page=2 grid (duplicates)
     and Load more could never reach page 3 from there. */
  feedPages = pages;
  feedPage = Math.min(Math.max(1, currentPage), pages);
  feedCapped = false;
  feedManualOnly = false; /* new result set: sentinel may auto-load again */
  feedChainHold = false; /* Loop 36 FE-1: new result set re-arms the sentinel */
  if (pages <= 1 || feedPage >= pages) {
    stopFeed(paginationVisible);
    syncMoreLoad();
    return;
  }
  syncMoreLoad();
  get("more-sentinel").hidden = false;
  feedArmed = true;
  if (!feedObserver) {
    feedObserver = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadMoreFeed();
      else feedChainHold = false; /* Loop 36 FE-1: sentinel left the zone — re-arm */
    }, { rootMargin: "400px" });
  }
  feedObserver.disconnect();
  feedObserver.observe(get("more-sentinel"));
  /* Loop 26 FE-1: scroll restoration / anchor landing can put
     the sentinel already past the zone before the observer's
     first entry — IO would report not-intersecting and stay
     silent. Load now if it is already due. */
  if (sentinelDue()) queueFeedLoad();
}
/* Loop 26 FE-1 scroll fallback: a jump to the bottom passes
   the sentinel without an IO transition (18/55 @390), and a
   continuous scroll can park it in-zone after an append.
   Any scroll that leaves the sentinel due loads the next
   page; feedLoading dedupes against the observer, and
   feedArmed keeps this inert at the cap / after stopFeed. */
window.addEventListener("scroll", () => {
  /* Loop 36 FE-1: scrolling on past the hold point re-arms one
     more auto page; the compensation scroll itself lands exactly
     on feedChainHoldY and does not clear it. */
  if (feedChainHold && Math.abs(window.scrollY - feedChainHoldY) > 4) feedChainHold = false;
  if (sentinelDue()) queueFeedLoad();
}, { passive: true });
/* Loop 36 FE-1: a shopper parked at the footer cannot scroll on
   (already at max scroll), so a fresh scroll attempt — wheel /
   touch / PageDown / End, >400ms after the hold so the same burst
   that triggered the page does not chain — also re-arms one page.
   The Load more button remains the explicit path while held. */
const feedScrollAttempt = () => {
  if (!feedChainHold || performance.now() - feedChainHoldAt < 400) return;
  feedChainHold = false;
  if (sentinelDue()) queueFeedLoad();
};
window.addEventListener("wheel", (e) => { if (e.deltaY > 0) feedScrollAttempt(); }, { passive: true });
window.addEventListener("touchmove", feedScrollAttempt, { passive: true });
window.addEventListener("keydown", (e) => {
  if (["PageDown", "End", "ArrowDown", " "].includes(e.key)) feedScrollAttempt();
});
/* Loop 53 FE-1: a genuine scroll gesture releases the popstate
   hold (programmatic scroll restoration does not fire these). */
const releasePopstateHold = () => {
  if (!feedPopstateHold) return;
  feedPopstateHold = false;
  if (sentinelDue()) queueFeedLoad();
};
window.addEventListener("wheel", releasePopstateHold, { passive: true });
window.addEventListener("touchmove", releasePopstateHold, { passive: true });
window.addEventListener("pointerdown", releasePopstateHold, { passive: true });
window.addEventListener("keydown", (e) => {
  if (["PageDown", "End", "ArrowDown", " "].includes(e.key)) releasePopstateHold();
});
/* Loop 7 I3: after the auto-append cap, one manual page per click.
   The button stays until the last page lands (loadMoreFeed re-shows
   it after a manual page when more pages remain). */
get("more-load").addEventListener("click", () => {
  if (feedLoading || feedPage >= feedPages) return;
  /* Loop 34 FE-1: disarm the sentinel BEFORE the manual append —
     clearing feedCapped alone re-armed the chain and one deals
     click appended +90 (manual page + sentinel pages to the cap)
     instead of +18. Manual control is sticky for this result set. */
  feedManualOnly = true;
  feedArmed = false;
  if (feedObserver) feedObserver.disconnect();
  get("more-sentinel").hidden = true;
  loadMoreFeed(true); /* one page per click, button stays in place */
});
let renderSeq = 0;
function showCatalogError(grid, restoreRetryFocus = false) {
  lastHTML.delete(grid); /* Loop 31 FE-1: error replaces cached cards */
  grid.innerHTML = `<div class="empty" role="alert"><p>${t("Couldn't load products. Check your connection and try again.", "পণ্য লোড করা যায়নি। আপনার সংযোগ পরীক্ষা করে আবার চেষ্টা করুন।")}</p><button type="button" class="text-button" data-retry-products>${t("Try again", "আবার চেষ্টা করুন")}</button></div>`;
  grid.removeAttribute("aria-busy");
  /* Loop 13 W2: arm the auto-heal poller — a grid error with no
     retry running is exactly the stuck state the poller exists for. */
  scheduleCatalogHeal();
  if (restoreRetryFocus)
    grid.querySelector("[data-retry-products]")?.focus({ preventScroll: true });
}
/* D10-M5 (full scan 2026-12-06): the Brand facet listed ALL 146
   catalogue brands even for a 1-result search ("Show all 146
   brands" for "headphones", jewellery brands included). Scope it to
   the brands of the current result set. discovery.js owns the facet
   HTML, so this runs as a DOM post-pass on the home catalogue only
   (the commerce search page renders the same facet from suite.js and
   needs the same pass there). Skipped until the catalogue is
   hydrated — before that the result set is unknowable — and on the
   unfiltered home view, where the result set IS the catalogue. */
function scopeBrandFacetToResults() {
  const group = facets.querySelector(".facet-brand");
  if (!group) return Promise.resolve();
  if (!isCatalogLoaded() || !products.length) return Promise.resolve();
  const isScopedView =
    state.query ||
    state.category !== "all" ||
    state.sub ||
    state.brand ||
    state.seller ||
    state.rating ||
    state.deal ||
    state.freeship ||
    state.choice ||
    state.stock ||
    state.bulk ||
    state.min !== "" ||
    state.max !== "" ||
    Object.values(state.attrs ?? {}).some((values) => values.length);
  if (!isScopedView) return Promise.resolve();
  /* Council Loop 1 F14 (S-FE-1): the Brand rail listed "Nook Choice"
     #1 with a catalogue-global count (39) although the search only
     returns 16 of them, and Fila/FILA twice. Root cause, proven live:
     the old post-pass re-ranked by a client findResults() walk but
     never excluded programme brands, and its counts drifted from the
     server result set the grid shows (live: Nook Choice 39 / ADIDAS 5
     vs server 16 / 3 for ?q=shoe). Fix: (1) programme brands ("Nook
     Choice", "Generic") are removed from the facet — they are not
     brands; Choice already has its own Deals & discounts checkbox.
     (2) brands merge case-insensitively (Fila + FILA become one
     option with the summed count, best casing kept). (3) counts come
     from the SERVER result set — walk the search pages at per_page=100
     with the same params the grid uses — so the number beside a brand
     is exactly how many results that brand has. States the API cannot
     express (deals / groups / bulk / attribute facets) fall back to
     the client walk, which is the same predicate the grid uses there.
     Fire-and-forget from render(): the grid must not wait on facet
     counts; if the facet re-rendered meanwhile (group detached) the
     run aborts harmlessly. */
  const PROGRAMME_BRANDS = new Set(["nook choice", "generic"]);
  const needsHydrated =
    state.category === "deals" ||
    groupDepartments(state.category) !== null ||
    state.deal ||
    state.bulk ||
    /* Loop 30 FE-1 (P2): invalid-rating sentinel (9+) must not be
       sent as min_rating (API 400); the client walk over the
       sentinel honestly counts 0, same end state. */
    state.rating > 5 ||
    (state.invalid ?? []).some((i) => i.key === "rating");
  /* Loop 44 FE-1: attrs ride the server query below (API-expressible);
     the client walk cannot judge them (list rows: attributes {}). */
  const counts = new Map();
  const rated = { 3: 0, 4: 0, 5: 0 };
  let collected = false;
  const addRows = (rows) => {
    for (const item of rows ?? []) {
      if (!item) continue;
      const r = ratingFor(item);
      if (r >= 3) rated[3] += 1;
      if (r >= 4) rated[4] += 1;
      if (r >= 5) rated[5] += 1;
      if (!item.brand) continue;
      const key = item.brand.toLowerCase();
      const hit = counts.get(key);
      if (hit) {
        hit.count += 1;
        hit.casings.set(item.brand, (hit.casings.get(item.brand) ?? 0) + 1);
        /* Best casing = the variant with the most items (Fila over
           FILA when it has more); ties keep the first-seen casing. */
        const best = [...hit.casings.entries()].sort(
          (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
        )[0][0];
        hit.brand = best;
      } else {
        counts.set(key, {
          brand: item.brand,
          count: 1,
          casings: new Map([[item.brand, 1]]),
        });
      }
    }
  };
  const collect = (async () => {
    if (!needsHydrated) {
      const serverQuery = {
        ...(state.query ? { q: state.query } : {}),
        ...(state.category !== "all" ? { category: state.category } : {}),
        ...(state.sub ? { sub: state.sub } : {}),
        ...(state.brand ? { brand: state.brand } : {}),
        ...(state.seller ? { store: state.seller } : {}),
        ...(state.min !== "" ? { min_price: state.min } : {}),
        ...(state.max !== "" ? { max_price: state.max } : {}),
        ...(state.rating ? { min_rating: state.rating } : {}),
        ...(choiceOnly || state.choice ? { choice: "true" } : {}),
        ...(state.freeship ? { free_shipping: "true" } : {}),
        ...(state.stock ? { in_stock: "true" } : {}),
        ...Object.fromEntries(Object.entries(state.attrs ?? {}).filter(([, v]) => v.length).map(([k, v]) => ["attr_" + k, v[0]])),
        sort: "best_match",
        per_page: 100,
      };
      try {
        let page = 1;
        let pages = 1;
        /* Loop 49 FE-1: multi-value attrs union via repeated params,
           or brand counts describe only the first value's set. */
        const multiAttr = Object.values(state.attrs ?? {}).some((v) => v.length > 1);
        do {
          const res = multiAttr
            ? await fetchProductsPageRepeated([
                ...Object.entries(serverQuery).filter(([key]) => !key.startsWith("attr_")),
                ...Object.entries(state.attrs ?? {}).flatMap(([key, values]) =>
                  values.map((value) => ["attr_" + key, value])),
                ["page", page],
              ])
            : await fetchCatalogPage({ ...serverQuery, page });
          if (!res?.ok) throw new Error("brand facet count page failed");
          addRows(res.items);
          pages = res.total_pages || 1;
          page += 1;
        } while (page <= pages && page <= 10);
        collected = true;
        return;
      } catch {
        counts.clear();
        rated[3] = rated[4] = rated[5] = 0;
      }
    }
    /* Client walk (hydrated states, or server fallback): the same
       findResults() predicate the grid uses, page by page. */
    const first = findResults(products, { ...state, attrs: {}, page: 1 }, storeFor);
    for (let page = 1; page <= first.pages; page++) {
      const res =
        page === 1
          ? first
          : findResults(products, { ...state, attrs: {}, page }, storeFor);
      addRows(res.rows);
    }
    collected = true;
  })();
  return collect.then(() => {
    if (!collected) return;
    if (!group.isConnected) return;
    const brandOf = (opt) => opt.querySelector("input")?.value ?? "";
    const selectedBrand = (state.brand ?? "").toLowerCase();
    let visible = 0;
    const seenKeys = new Set();
    for (const opt of [...group.querySelectorAll("[data-brand-option]")]) {
      const key = brandOf(opt).toLowerCase();
      const entry = counts.get(key);
      if (PROGRAMME_BRANDS.has(key) && key !== selectedBrand) {
        opt.remove();
        continue;
      }
      if (!entry) {
        /* Remove, not hide: discovery.js's brand-search handler
           unhides by query match, which would resurrect scoped-out
           brands mid-search. */
        opt.remove();
        continue;
      }
      if (seenKeys.has(key)) {
        opt.remove();
        continue;
      }
      seenKeys.add(key);
      visible++;
      const textNode = [...opt.childNodes].find(
        (node) => node.nodeType === Node.TEXT_NODE,
      );
      if (textNode)
        textNode.textContent = ` ${entry.brand} (${displayNumber(entry.count)})`;
    }
    if (!visible) {
      group.hidden = true;
      return;
    }
    /* Re-rank Popular by result-set count, programme brands excluded
       (a selected programme brand stays in the list but never tops
       Popular — it is a filter, not a brand). */
    const rest = group.querySelector("[data-brand-rest]");
    const moreBtn = group.querySelector("[data-brand-more]");
    const popLabel = group.querySelector("[data-brand-popular-label]");
    const kept = [...group.querySelectorAll("[data-brand-option]")];
    kept.sort(
      (a, b) =>
        (counts.get(brandOf(b).toLowerCase())?.count ?? 0) -
          (counts.get(brandOf(a).toLowerCase())?.count ?? 0) ||
        brandOf(a).localeCompare(brandOf(b)),
    );
    const popular = kept
      .filter((opt) => !PROGRAMME_BRANDS.has(brandOf(opt).toLowerCase()))
      .slice(0, 8);
    const restOpts = kept.filter((opt) => !popular.includes(opt));
    for (const opt of popular) rest?.before(opt);
    for (const opt of restOpts) rest?.append(opt);
    if (popLabel) popLabel.hidden = !popular.length;
    if (rest && moreBtn) {
      const selected = state.brand
        ? kept.find(
            (opt) => brandOf(opt).toLowerCase() === state.brand.toLowerCase(),
          )
        : null;
      /* A chosen brand must stay visible: if it now sits in the
         collapsed rest, the rest starts expanded (same rule as
         discovery.js, re-applied after the re-rank moved it). */
      const expand = selected ? restOpts.includes(selected) : false;
      if (!restOpts.length) {
        rest.hidden = true;
        moreBtn.hidden = true;
        moreBtn.dataset.showAll = t(
          `Show all ${displayNumber(visible)} brands`,
          `সব ${displayNumber(visible)} ব্র্যান্ড দেখুন`,
        );
        moreBtn.dataset.showLess = t("Show less", "কম দেখুন");
        moreBtn.textContent = moreBtn.dataset.showAll;
      } else {
        moreBtn.hidden = false;
        rest.hidden = !expand;
        rest.dataset.expanded = expand ? "1" : "";
        moreBtn.dataset.showAll = t(
          `Show all ${displayNumber(visible)} brands`,
          `সব ${displayNumber(visible)} ব্র্যান্ড দেখুন`,
        );
        moreBtn.dataset.showLess = t("Show less", "কম দেখুন");
        moreBtn.textContent = expand
          ? moreBtn.dataset.showLess
          : moreBtn.dataset.showAll;
        moreBtn.setAttribute("aria-expanded", String(expand));
      }
    }
    /* Rating facet (E02 P2): only 3/725 products are rated, so
       ★★★★ & up returns 0 results on most scoped searches. Hide the
       "Quality & trust" group when nothing in this result set is
       rated ★★★★ or better — never while a rating filter is active
       (the shopper must see and clear their own filter). */
    if (!state.rating && rated[4] === 0) {
      const ratingGroup = [...facets.querySelectorAll(".facet-group")].find(
        (g) => g.querySelector('input[name="rating"][value="4"]'),
      );
      if (ratingGroup) ratingGroup.hidden = true;
    }
  }).catch(() => {});
}
/* Homepage rebuild (2026-12-06) — the home facet: the reference's
   three groups only (Price Range / Brand / Rating), as square-styled
   single-choice radios sharing the full facet's field names
   (`preset`, `brand`, `rating`) so the existing submit →
   applyFilters → commitResults flow works unchanged. Brand is the
   live top 5 by catalogue count (programme brands "Nook Choice" and
   "Generic" excluded — they are not real brands). Any other active
   filter (seller, deals, free shipping, Choice, in-stock, attribute
   values) is carried in hidden inputs so submitting the home facet
   never silently drops it. */
function homeFiltersHTML(state) {
  /* Council Loop 1 F14: brands merge case-insensitively (Fila + FILA
     are one brand) — counts sum, best casing kept — before the top-5
     cut, so a split brand cannot take two slots. */
  const byLower = new Map();
  for (const item of products) {
    if (!item?.brand) continue;
    const lower = item.brand.toLowerCase();
    const casings = byLower.get(lower) ?? new Map();
    casings.set(item.brand, (casings.get(item.brand) ?? 0) + 1);
    byLower.set(lower, casings);
  }
  const mergedBrands = [...byLower.entries()].map(([lower, casings]) => {
    const total = [...casings.values()].reduce((a, b) => a + b, 0);
    const best = [...casings.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    )[0][0];
    return { brand: best, count: total };
  });
  const topBrands = mergedBrands
    .filter(({ brand }) => !["nook choice", "generic"].includes(brand.toLowerCase()))
    .sort((a, b) => b.count - a.count || a.brand.localeCompare(b.brand))
    .slice(0, 5)
    .map(({ brand }) => brand);
  /* Council Loop 1 F19: preset labels go through t() with
     displayNumber() instead of the dictionary, because the dictionary
     keys for the CURRENT ranges are missing — it still has the old
     "৳1,000 – ৳2,500" / "৳2,500 – ৳5,000" / "Over ৳5,000" keys while
     PRICE_PRESETS now reads "৳1,000 – ৳2,000" / "৳2,000 – ৳5,000" /
     "Above ৳5,000" — so local() fell back to English + Latin digits
     in BN. The discovery.js path (searchFilters) still needs the dict
     keys; see HANDOFFS.md for S-FE-5. */
  const pricePresetLabel = (p) => {
    if (p.value === "all") return local("All prices");
    if (p.value === "0-500")
      return t("Under ৳500", `৳${displayNumber(500)}-এর নিচে`);
    if (p.value === "5000-")
      return t("Above ৳5,000", `৳${displayNumber(5000)}-এর বেশি`);
    return t(
      p.label,
      `৳${displayNumber(p.min)} – ৳${displayNumber(p.max)}`,
    );
  };
  /* Rating filter (E02 P2): only 3/725 products are rated. Offer only
     the thresholds that can actually match something — if none can,
     the group is omitted entirely instead of being a dead control. */
  const ratedAtLeast = (r) =>
    products.filter((item) => ratingFor(item) >= r).length;
  const ratingOptions = [5, 4, 3].filter(
    /* Loop 38 FE-1: an active shared-link threshold stays offered
       (checked) even if the hydrated count momentarily reads 0,
       so Apply can never silently drop it. */
    (r) => ratedAtLeast(r) > 0 || state.rating === r,
  );
  const preset = PRICE_PRESETS.find((p) => String(p.min) === String(state.min ?? "") && String(p.max) === String(state.max ?? ""))?.value ?? "all";
  const hidden = [
    ...(state.seller ? [`<input type="hidden" name="seller" value="${esc(state.seller)}">`] : []),
    ...(state.deal ? [`<input type="hidden" name="deals" value="1">`] : []),
    ...(state.freeship ? [`<input type="hidden" name="freeship" value="1">`] : []),
    ...(state.choice ? [`<input type="hidden" name="choice" value="1">`] : []),
    ...(state.stock ? [`<input type="hidden" name="stock" value="1">`] : []),
    ...Object.entries(state.attrs ?? {}).flatMap(([key, values]) => values.map((value) => `<input type="hidden" name="attr_${esc(key)}" value="${esc(value)}">`)),
  ].join("");
  return `<div class="small-heading"><h3>${local("Filters")}</h3><button type="button" class="text-button" data-search-clear>${local("Clear")}</button></div>
  <p class="facet-pending" data-facet-pending hidden>${t("Selection not applied yet — press Apply filters to update the results.", "নির্বাচন এখনো প্রয়োগ হয়নি — ফলাফল আপডেট করতে ফিল্টার প্রয়োগ করুন চাপুন।")}</p>
  ${hidden}
  <details class="facet-group home-facet-group" open><summary>${local("Price Range")}</summary><div class="facet-options">${PRICE_PRESETS.filter((p) => p.value !== "all").map((p) => `<label class="facet-check"><input type="radio" name="preset" value="${p.value}"${preset === p.value ? " checked" : ""}> ${esc(pricePresetLabel(p))}</label>`).join("")}</div></details>
  ${topBrands.length ? `<details class="facet-group home-facet-group" open><summary>${local("Brand")}</summary><div class="facet-options">${topBrands.map((brand) => `<label class="facet-check"><input type="radio" name="brand" value="${esc(brand)}"${state.brand?.toLowerCase() === brand.toLowerCase() ? " checked" : ""}> ${esc(brand)}</label>`).join("")}</div></details>` : ""}
  ${ratingOptions.length ? `<details class="facet-group home-facet-group" open><summary>${local("Rating")}</summary><div class="facet-options">${ratingOptions.map((r) => `<label class="facet-check"><input type="radio" name="rating" value="${r}"${state.rating === r ? " checked" : ""}> ${"★".repeat(r)}${"☆".repeat(5 - r)} ${t("& Up", "ও উপরে")}</label>`).join("")}</div></details>` : ""}
  <button class="solid">${local("Apply filters")}</button>`;
}
/* Council Loop 26 FE-1 (E1 P3-1): brand-presence probe, run in
   parallel with render()'s page-1 fetch. Before hydration the
   Brand facet is a 440px aria-busy shell (discovery.js); for a
   result set with no visible brand (q=bag: 52 Nook Choice + 3
   Baggit rows the scoped query match excludes) that shell
   painted, then collapsed entirely on settle — a 440px flash
   in the facet rail. The full server set is already fetched
   after paint by scopeBrandFacetToResults (same query below,
   so its pages come from the 10s fetchCatalogPage cache);
   asking it before first paint, with discovery's own
   hasVisibleBrand end-state rule, lets render() hide the
   shell in the same synchronous block that paints the facets.
   Returns true/false only when proven; null = inconclusive
   (already hydrated, selected brand, hydrated-only state,
   home/coupons view, fetch error) and the shell keeps its
   old reserve behaviour. Sale (state.deal) probes the
   unfiltered set: false is still proof (the sale subset can
   only lose brands), true merely keeps the shell. */
async function probeBrandPresence() {
  try {
    if (state.brand) return null;
    if (isCatalogLoaded() && brands.length) return null;
    if (new URLSearchParams(location.search).get("view") === "coupons") return null;
    const isBrowse = Boolean(state.query || state.category !== "all" || state.sub || state.invalid?.length || state.order !== "featured" ||
      state.page > 1 || state.min !== "" || state.max !== "" || state.seller ||
      state.rating || state.deal || state.freeship || state.choice || state.stock || state.bulk ||
      hasAttrFilter());
    if (!isBrowse) return null;
    if (state.category === "deals" || groupDepartments(state.category) !== null ||
      state.bulk || Object.values(state.attrs ?? {}).some((values) => values.length)) return null;
    /* Loop 30 FE-1 (P2): never probe with the invalid-rating
       sentinel as min_rating=9 (API 400, dup of the grid's old
       failing fetch); the honest-0 view needs no brand probe. */
    if (state.rating > 5 || (state.invalid ?? []).some((i) => i.key === "rating")) return null;
    const serverQuery = {
      ...(state.query ? { q: state.query } : {}),
      ...(state.category !== "all" ? { category: state.category } : {}),
      ...(state.sub ? { sub: state.sub } : {}),
      ...(state.seller ? { store: state.seller } : {}),
      ...(state.min !== "" ? { min_price: state.min } : {}),
      ...(state.max !== "" ? { max_price: state.max } : {}),
      ...(state.rating ? { min_rating: state.rating } : {}),
      ...(choiceOnly || state.choice ? { choice: "true" } : {}),
      ...(state.freeship ? { free_shipping: "true" } : {}),
      ...(state.stock ? { in_stock: "true" } : {}),
      sort: "best_match",
      per_page: 100,
    };
    const first = await fetchCatalogPage({ ...serverQuery, page: 1 });
    if (!first?.ok) return null;
    if (hasVisibleBrand(first.items, state.query)) return true;
    const pages = Math.min(first.total_pages || 1, 10);
    if (pages <= 1) return false;
    const rest = await Promise.all(
      Array.from({ length: pages - 1 }, (_, i) =>
        fetchCatalogPage({ ...serverQuery, page: i + 2 })),
    );
    if (rest.some((page) => !page?.ok)) return null;
    return rest.some((page) => hasVisibleBrand(page.items, state.query));
  } catch {
    return null;
  }
}
/* Loop 39 FE-1 (E1 P3-1): did-you-mean on the zero-result grid.
   The correction candidate is computed synchronously from catalogue
   vocabulary (discovery.js) so its slot reserves height in the same
   paint as the empty state — filling it later moves nothing (CLS).
   It is only presented as a link once a real fetch proves the
   corrected query returns results (a taxonomy word can still match
   0 products); until then the slot is empty, and a failed proof
   fills it with a spelling tip at the same height. The verdict is
   cached per query so the heal re-render paints it synchronously.
   The link is a clean search for the corrected term — keeping the
   filters that may have caused the zero would just re-zero it. */
const didYouMeanVerdicts = new Map();
/* Loop 47 FE-1 (E1 P3-2): BN typo zero-results got no did-you-mean —
   discovery.js didYouMean() tokenises on [^a-z0-9], so a Bangla
   query yields no candidate, while the API itself corrects the
   extra-letter class (জুতাা/মোবাইলল suggestions return shoe/phone
   products). Candidates here are single-codepoint deletions of the
   typed tokens (trailing deletion first — the filed class is a
   doubled final letter), each proven against the real API before
   it is presented, exactly like the Latin correction. No BN word
   list is duplicated client-side, so this cannot drift from the
   backend's Bangla map. Verdicts cache true/false (Latin) or the
   proven correction string (BN). */
function bnTypoCandidates(query) {
  if (!/[\u0980-\u09FF]/.test(query)) return [];
  const tokens = query.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length || tokens.length > 4) return [];
  const out = [];
  const seen = new Set([query.trim()]);
  tokens.forEach((token, ti) => {
    const chars = [...token];
    if (chars.length < 3) return;
    for (let i = chars.length - 1; i >= 0 && out.length < 16; i--) {
      const fixed = chars.filter((_, j) => j !== i).join("");
      if ([...fixed].length < 2) continue;
      const candidate = tokens.map((tok, j) => (j === ti ? fixed : tok)).join(" ");
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      out.push(candidate);
    }
  });
  return out;
}
function didYouMeanInnerHTML(correction) {
  return `${t("Did you mean", "আপনি কি বোঝাতে চেয়েছেন")} <a href="/?q=${encodeURIComponent(correction)}#catalogue">${esc(correction)}</a>?`;
}
function didYouMeanSlotHTML(query) {
  if (!query) return "";
  const verdict = didYouMeanVerdicts.get(query.toLowerCase());
  const correction =
    didYouMean(query) || (typeof verdict === "string" ? verdict : "");
  /* BN queries reserve the slot before the async proof lands, same
     as Latin candidates; a BN query with no deletion candidate
     (too short) gets no slot. */
  if (!correction && !bnTypoCandidates(query).length) return "";
  const inner =
    verdict === true || typeof verdict === "string"
      ? didYouMeanInnerHTML(correction)
      : verdict === false
        ? t("Check the spelling, or try a shorter search.", "বানানটি দেখুন, অথবা ছোট করে খুঁজুন।")
        : "";
  return `<p class="did-you-mean" data-did-you-mean="${esc(query)}" data-correction="${esc(correction)}">${inner}</p>`;
}
function verifyDidYouMean(query) {
  if (!query || didYouMeanVerdicts.has(query.toLowerCase())) return;
  const fill = (verdict, correction) => {
    didYouMeanVerdicts.set(query.toLowerCase(), verdict);
    const slot = document.querySelector("[data-did-you-mean]");
    if (!slot || slot.dataset.didYouMean !== query) return;
    slot.innerHTML =
      verdict === false
        ? t("Check the spelling, or try a shorter search.", "বানানটি দেখুন, অথবা ছোট করে খুঁজুন।")
        : didYouMeanInnerHTML(correction);
  };
  const correction = didYouMean(query);
  if (correction) {
    fetchCatalogPage({ q: correction, per_page: 1 })
      .then((page) => {
        if (!page?.ok) return; /* API unreachable: no verdict, retry next render */
        fill(page.total > 0, correction);
      })
      .catch(() => { /* slot stays reserved-empty; empty state already honest */ });
    return;
  }
  const candidates = bnTypoCandidates(query);
  if (!candidates.length) return;
  (async () => {
    for (const candidate of candidates) {
      const page = await fetchCatalogPage({ q: candidate, per_page: 1 }).catch(() => null);
      if (!page?.ok) return; /* API unreachable: no verdict, retry next render */
      if (page.total > 0) return fill(candidate, candidate);
    }
    fill(false, "");
  })();
}
async function render(opts = {}) {
  const seq = ++renderSeq;
  /* SFE1 (Council Loop 2, brand-Apply duplication): the infinite-scroll
     feed (feedPage/feedPages + sentinel observer) belongs to the
     PREVIOUS result set and stays live across this render — while the
     fetch below is in flight the skeleton grid is shorter than the
     old grid, the sentinel enters its 400px rootMargin, and the stale
     observer fires loadMoreFeed with the NEW state. It asks for page 2
     of a 1-page result set, findResultsRemote's over-range clamp
     silently re-fetches page 1, and those rows get appended as
     duplicates ("1–6 of 3 results"). Reset the feed FIRST, before
     any await, so no stale observer can fire mid-render. */
  stopFeed();
  feedPage = 1;
  feedPages = 1;
  /* Loop 34 FE-1: capture the requested page before the fetch —
     findResults/findResultsRemote clamp state.page to the last
     page, erasing the evidence that page 17/999 was asked for. */
  const requestedPage = state.page;
  const restoreRetryFocus = document.activeElement?.matches("[data-retry-products]") ?? false;
  /* PK-H (#17): skeletons replace the previous results while the new
     fetch runs (filter change, sort, paging) — never stale cards
     presented as fresh, never fake content. Council Loop 1 fix-up
     (FX1): keep the placeholder count the grid already shows (cap
     18, the page size) instead of always 6 — the boot seed is 12 in
     browse so the header paints expanded (see module scope), and
     dropping back to 6 here would un-scroll the page, collapse the
     nav, and shift the header twice (collapse, then re-expand when
     results land). Same height in, same height out. */
  const grid = get("product-grid");
  const keepCount = grid.querySelectorAll(".product-card, .skeleton-card").length;
  grid.style.minHeight = ""; /* Loop 5 (SFE1, E1-P2-1): a stale feed reserve from the previous result set would hold the new grid tall. */
  /* Loop 28 FE-1 (E1 P3-3): a re-render over a settled 0-result
     empty state (the post-hydration heal render on brand=nike)
     replaced the short empty box with 6 tall skeletons, shoving
     the fallback deals rail below it down, then back up when the
     empty state re-landed (CLS 0.105, 6/6). Keep the empty box
     during the refetch — aria-busy still announces loading, and
     the settled height never changes. */
  const keepEmpty = !keepCount && grid.querySelector(".empty");
  /* Loop 31 FE-1: the post-hydration heal render (initCatalog) is
     the same view re-rendered — skeletonizing a grid that already
     shows real cards destroyed its <img>s and the identical cards
     re-inserted after the fetch refetched every remote (HF) image
     whose first load had failed/was in flight. Preserve the cards
     through that one render; the final assignment below is
     identical-markup-guarded, and genuinely changed results still
     replace. User-driven renders keep the skeleton behaviour. */
  const preserveGrid = Boolean(opts.preserveGrid) && Boolean(grid.querySelector(".product-card"));
  if (!keepEmpty && !preserveGrid) {
    lastHTML.delete(grid);
    grid.innerHTML = skeletonGridHTML(Math.min(18, Math.max(6, keepCount || 6)));
  }
  grid.setAttribute("aria-busy", "true");
  /* Council Loop 1 (S-FE-6, F15): translate the static chrome before
     the fetch below, not after hydration — the module-scope call
     above already did it once; this covers re-renders (language
     switches, filter changes) at the earliest point in this render. */
  applyStaticLabels(document);
  applyFreeshipSubline();
  /* Council Loop 4 (SFE1, search CLS 0.022–0.030): applyStaticLabels()
     just reset the hero headline spans to the 2-line home copy (they
     carry data-i18n) — and the headline is only retitled to the final
     1-line browse title AFTER the awaited fetch below, so the title
     band collapses 2→1 lines when results land and the catalogue
     jumps up ~18px (measured SECTION.catalogue 0.0209 @390, the same
     shift behind the zero-result remainder). Retitle it NOW, before
     the fetch, so the band is already at its final 1-line height
     while results load; the post-fetch retitle below re-sets the same
     text (no-op). Browse test mirrors render()'s isBrowse below;
     on the home view the hero keeps its 2-line copy untouched. */
  /* Loop 27 FE-1: sub/invalid-only views retitle early too — without
     this the band sat at the 2-line home copy until the fetch landed
     (CLS 0.020 @1280 on ?department=all&sub=zzz). */
  if (state.query || state.category !== "all" || state.sub || state.invalid?.length || state.order !== "featured" ||
    state.page > 1 || state.min !== "" || state.max !== "" || state.brand || state.seller ||
    state.rating || state.deal || state.freeship || state.choice || state.stock || state.bulk ||
    hasAttrFilter()) {
    const earlyHeadline = document.querySelector(".sale-hero-headline");
    const earlyLines = earlyHeadline?.querySelectorAll("span");
    if (earlyLines?.[0]) earlyLines[0].textContent = pageTitleText();
    if (earlyLines?.[1]) earlyLines[1].textContent = "";
  }
  let fetched;
  let brandPresent = null;
  try {
    /* Loop 26 FE-1: brand probe rides in parallel with the
       page-1 fetch, so first paint already knows whether the
       Brand shell would collapse on settle (see probe above). */
    [fetched, brandPresent] = await Promise.all([
      findResultsRemote(state, storeFor, { choiceOnly, dealDept }),
      probeBrandPresence(),
    ]);
  } catch {
    /* Fetch failed: never leave the skeletons up as if still loading. */
    if (seq !== renderSeq) return;
    showCatalogError(grid, restoreRetryFocus);
    return;
  }
  if (fetched?.ok === false) {
    if (seq !== renderSeq) return;
    showCatalogError(grid, restoreRetryFocus);
    return;
  }
  const {
    rows: matches,
    total,
    start,
    pages,
  } = fetched;
  if (seq !== renderSeq) return;
  /* Loop 34 FE-1 (E1): a valid integer page past the last page
     (deals page=17 of 16, page=999 of 41) silently clamped to the
     last page with no notice — the URL claimed one page, the grid
     showed another. Record it as an over-range page invalid entry
     BEFORE the facet/chips/notice paint below, so the modifier
     banner names it in the same synchronous paint as the grid
     (no late insertion). state.page is already clamped by the
     fetch, so the pager marks the real last page and its hrefs
     stay clean (discovery.js pageLinks/stateParams). A heal
     re-render keeps the entry: requestedPage is then the clamped
     page, so only add when freshly over-range and not recorded. */
  if (
    requestedPage > pages &&
    !(state.invalid ?? []).some((i) => i.key === "page")
  ) {
    state.invalid = [
      ...(state.invalid ?? []),
      { key: "page", value: String(requestedPage), reason: "over-range", pages },
    ];
  }
  /* Loop 2 W4: apiCatalogEmpty is the LOCAL hydration flag — it stays
     true until ensureCatalog() finishes, even though the server-side
     search above already returned real results. Hiding the facet on it
     collapsed the sidebar mid-load and the results grid jumped into
     the 215px sidebar column for 2–3 painted frames (rAF-proven).
     The server total is the live truth: results exist ⇒ catalogue
     exists. Hide the facet / show "No products yet." only when BOTH
     agree the catalogue is empty. SFE1 (Loop 2, zero-result CLS):
     the same flag hid the facet on the FIRST render of a zero-result
     search (hydration still pending) and the heal render un-hid it
     ~1.5s later — the facet appearing late shoved the results + footer
     down (measured 0.04 shift). Hide only once hydration has PROVEN
     the catalogue empty (isCatalogLoaded + 0 products); while it is
     still pending the facet stays visible at its final place. */
  const catalogEmpty = isCatalogLoaded() && products.length === 0 && total === 0;
  const { query, category, sub } = state;
  /* Loop 48 FE-1 (E3 P3-3): never overwrite the search box mid-typing
     — an other-tab auth sync re-renders home, and this line wiped the
     shopper's unsubmitted text back to the URL query. */
  if (document.activeElement !== get("search")) get("search").value = query;
  get("sort").value = state.order;
  /* Loop 27 FE-1: sub (and any invalid param) is a browse view too —
     ?department=all&sub=zzz used to render 0 results under the home
     hero/title because sub was missing here. */
  const isBrowse = Boolean(query || category !== "all" || sub || state.invalid?.length || state.order !== "featured" ||
    state.page > 1 || state.min !== "" || state.max !== "" || state.brand || state.seller ||
    state.rating || state.deal || state.freeship || state.choice || state.stock || state.bulk ||
    hasAttrFilter());
  const isDealsView = category === "deals";
  /* PK-F-B: Coupon Center (?view=coupons) — its own page over the
     homepage shell. It is NOT a department (discovery.js searchState
     only accepts known departments + "deals"), so the route is read
     straight from the URL here, fresh on every render (back/forward
     included). Hero, strips and home sections hide like a browse
     view, and the catalogue grid below stays hidden. */
  const isCouponsView = new URLSearchParams(location.search).get("view") === "coupons";
  const homeVisible = !isBrowse && !isCouponsView;
  applyPageTitleMode(isBrowse, isCouponsView);
  syncDocumentTitle(homeVisible);
  renderHero();
  startHeroRotation();
  /* Council Loop 1 (S-FE-6, F3/F2): the grid used to wait for the FULL
     catalogue — renderTodayDeals() awaited ensureCatalog() (8 pages,
     ~570 KB) before the grid painted. Paint the grid FIRST from the
     server-side page-1 result below; the deals row / category tiles /
     deals view fill in afterwards (phase 2) from the background
     hydration, swapping skeleton → real at the same height. */
  get("deals").hidden = !homeVisible;
  get("shop-by-category").hidden = !homeVisible;
  /* Loop 11 FE-1: in-place entry into deals (filter click before
     hydration finished) gets the same skeleton shell in this
     synchronous paint block, before the grid below repaints. */
  if (isDealsView) seedDealsSkeleton();
  get("catalogue").hidden = isCouponsView;
  get("catalogue-view-all").hidden = !homeVisible;
  /* Reduced footer variant on SuperDeals-type pages (homepage footer
     only — the commerce footer lives in commerce.html, PK-F's file). */
  document.body.classList.toggle("reduced-footer", isDealsView);
  /* No catalogue, no filters: the facet form lists demo-only values
     from discovery.js, so it hides with the empty state. Loop 2 W4:
     use catalogEmpty (live server total), not the stale hydration
     flag — see above. */
  facetShell.hidden = catalogEmpty;
  const choiceFilter = get("choice-filter");
  if (choiceFilter) choiceFilter.setAttribute("aria-pressed", String(state.choice));
  const deptSelect = get("search-department");
  if (deptSelect) {
    /* Loop 34 FE-1: the select now carries stocked departments +
       alias groups + the current department (even unstocked /
       invalid, storefront.js), so honour any option that exists
       instead of forcing group/invalid views back to "all". */
    /* Loop 37 FE-1: the select's junk option is lowercased
       (storefront.js), so compare lowercased. */
    const invalidDept = (state.invalid ?? []).find((i) => i.key === "department")?.value?.toLowerCase();
    const wanted = invalidDept ?? category;
    deptSelect.value = [...deptSelect.options].some((o) => o.value === wanted)
      ? wanted
      : searchOptions.has(category) ? category : "all";
  }
  document.body.classList.toggle("search-view", isBrowse || isCouponsView);
  /* PK-C (S-01): active-filter chips render at the top of the facet
     form; each chip links to the same search with that filter removed.
     Homepage rebuild: the home view gets the reference's 3-group
     facet (Price / Brand / Rating, see homeFiltersHTML); a filtered
     or search view keeps the full facet set. */
  /* Loop 21 P3: the "No rated products yet" note is a disclosure for
     the ★★★★ & up filter matching nothing — it only renders when the
     rating filter is active AND matched 0 rows. A plain search must
     never show it. The filter itself stays offered. */
  /* Loop 28 FE-1 round 3 (R FAIL 4): this note was hardcoded English
     on the home facet — BN rating=5.5 leaked it verbatim (the suite
     search copy already goes through t()). Same BN wording as
     suite.js; EN unchanged. */
  const ratingNote = state.rating && matches.length === 0 ? `<p class="muted">${t("No rated products yet — the ★★★★ &amp; up rating filter has nothing to match.", "এখনো রেটিং পাওয়া পণ্য নেই — ★★★★ ও তার বেশি রেটিং ফিল্টারের সঙ্গে কিছু মিলছে না।")}</p>` : "";
  /* homeFiltersHTML (the rebuild's 3-group home facet) is still
     landing — fall back to the full facet set until it exists, so the
     home view never dies on a ReferenceError. The moment the rebuild
     defines it, the home branch picks it up. */
  const homeFacetHTML = typeof homeFiltersHTML === "function" ? homeFiltersHTML(state) : searchFilters(state, { chipsHref: (next) => urlState(next) });
  facets.innerHTML = homeVisible
    ? homeFacetHTML + ratingNote
    : searchFilters(state, { chipsHref: (next) => urlState(next) }) + ratingNote;
  /* Loop 51 FE-1 round 2 (R item 6 note): root search/browse jumped
     h1 (hero title; #catalogue-title h2 hidden in title mode) ->
     h3 Filters/cards. Same sr-only h2 the commerce search page
     carries (suite.js), placed before .catalogue-body — outside the
     facet <details>, so it stays in the heading order on phones
     where the facet collapses. Home keeps its visible catalogue h2
     and deals its SuperDeals h2, so neither gets a duplicate. */
  const catalogueHeading = get("catalogue-filters-heading");
  if (isBrowse && !isDealsView && !isCouponsView) {
    const headingText = t("Filters and products", "ফিল্টার ও পণ্য");
    if (catalogueHeading) {
      if (catalogueHeading.textContent !== headingText) catalogueHeading.textContent = headingText;
    } else {
      get("catalogue")?.querySelector(".catalogue-body")
        ?.insertAdjacentHTML("beforebegin", `<h2 class="sr-only" id="catalogue-filters-heading">${headingText}</h2>`);
    }
  } else {
    catalogueHeading?.remove();
  }
  /* SFE1 (Loop 2, zero-result CLS): total===0 ⇒ the scoped Brand list
     is necessarily empty, and the async scopeBrandFacetToResults pass
     hides the group ~1–2s after paint — the facet shrank ~570px late
     at 1280 and the footer jumped. Hide the group now, in the same
     synchronous block as the facet paint, so the first paint already
     shows the settled facet; the scope pass then finds it hidden and
     changes nothing. (The Rating group is untouched: the scope pass
     early-returns before its rating block when the brand list is
     empty, so the group stays visible — that end state is unchanged.) */
  if (total === 0) {
    const brandGroup = facets.querySelector(".facet-brand");
    if (brandGroup) brandGroup.hidden = true;
  }
  /* Council Loop 26 FE-1 (E1 P3-1): the parallel probe proved
     this set has no visible brand, so the settled facet has
     no Brand group at all — hide the 440px aria-busy shell in
     this same synchronous paint block instead of painting it
     and collapsing the rail on hydration settle. The Rating
     group stays visible, matching the scope pass's no-brand
     early-return end state. */
  if (brandPresent === false && total > 0) {
    const brandGroup = facets.querySelector(".facet-brand");
    if (brandGroup) brandGroup.hidden = true;
  }
  /* Council Loop 10 (FE-1, BN facet CLS residual 0.005): the async
     scope pass below hides the "Quality & trust" (rating) group when
     nothing in the result set is rated ★★★★+, ~0.5–1s after the heal
     render paints it — the Brand group below jumps up 135px
     (measured y755→620 @1280, CLS 0.00504; EN+BN both, intermittent
     only by paint timing). The scope pass only runs once the
     catalogue is hydrated, so at this synchronous paint point the
     client walk can already prove the same end state: scoped view,
     no rating filter active, rated★★★★ count 0, and at least one
     real brand (else the scope pass early-returns and leaves the
     rating group visible — that end state is preserved). Hide now,
     in the same block as the facet paint; the scope pass then finds
     it hidden and moves nothing. If the walk finds a rated product
     the group stays and the scope pass decides as before.
     Council Loop 25 (FE-1, q=watch CLS 0.003494 @1280 EN): the
     hydrated walk above never ran on the FIRST paint — catalogue
     hydration was still pending, so the rating group painted, then
     the scope pass hid it ~2–4s later and the Brand DETAILS below
     jumped up 136px (measured in-viewport prev y192→56, CLS
     0.015165 when scrolled into the rail). But when the server page
     in hand IS the whole result set (start 0, matches cover total —
     q=watch: 5 of 5), those rows are exactly the set the scope
     pass walks, so the same end state is provable pre-hydration.
     States the scope pass serves from the hydrated client walk
     instead (deals/group departments, deal, bulk, attribute facets)
     are excluded — there matches may not equal its set. The same
     proof also covers the brand shell: no visible brand in the full
     set means the scope pass hides the 440px group late, so hide it
     now too (rating then stays visible, per the early-return end
     state above). */
  if (!homeVisible && total > 0 && !state.rating) {
    let rated4 = 0;
    let hasBrand = false;
    let decided = false;
    let brandVisible = false;
    /* Exact server rows first, hydrated or not: the client walk's
       haystack also matches department names (q=watch walks the 62
       "Jewelry, Watches & Accessories" items, some rated ★★★★+), so
       on the heal render it un-hid the rating group the first paint
       had hidden (Brand y706→842) and the scope pass hid it again
       (842→706, CLS 0.003494 @1280 BN measured). The walk remains
       the fallback when the page in hand is not the whole set. */
    if (
      start === 0 &&
      matches.length >= total &&
      state.category !== "deals" &&
      groupDepartments(state.category) === null &&
      !state.deal &&
      !state.bulk &&
      !Object.values(state.attrs ?? {}).some((values) => values.length)
    ) {
      decided = true;
      const selectedBrand = (state.brand ?? "").toLowerCase();
      for (const item of matches) {
        if (ratingFor(item) >= 4) rated4 += 1;
        const brand = (item?.brand ?? "").toLowerCase();
        if (brand && brand !== "nook choice" && brand !== "generic") hasBrand = true;
        /* A selected programme brand stays a visible option in the
           scope pass, so the group (and its rating hide) survives. */
        if (brand && brand === selectedBrand) brandVisible = true;
      }
      brandVisible = brandVisible || hasBrand;
      if (!brandVisible) {
        const brandGroup = facets.querySelector(".facet-brand");
        if (brandGroup) brandGroup.hidden = true;
      }
    } else if (isCatalogLoaded() && products.length) {
      decided = true;
      const firstPage = findResults(products, { ...state, page: 1 }, storeFor);
      for (let page = 1; page <= firstPage.pages && !rated4; page++) {
        const rows = page === 1 ? firstPage.rows : findResults(products, { ...state, page }, storeFor).rows;
        for (const item of rows ?? []) {
          if (ratingFor(item) >= 4) rated4 += 1;
          const brand = (item?.brand ?? "").toLowerCase();
          if (brand && brand !== "nook choice" && brand !== "generic") hasBrand = true;
        }
      }
      brandVisible = hasBrand;
    }
    if (decided && !rated4 && brandVisible) {
      const ratingGroup = [...facets.querySelectorAll(".facet-group")].find(
        (g) => g.querySelector('input[name="rating"][value="4"]'),
      );
      if (ratingGroup) ratingGroup.hidden = true;
    }
  }
  /* D10-M5: scope the Brand facet to the current result set (full
     facet only — the home facet already lists live top brands).
     Async fire-and-forget: the grid must not wait on facet counts. */
  if (!homeVisible) void scopeBrandFacetToResults();
  get("purchase-modes").hidden = !isBrowse;
  get("purchase-modes").innerHTML = [
    ["Retail results", false],
    ["Wholesale results", true],
  ].map(([label, bulk]) => `<a data-result-mode href="${urlState({ ...state, bulk, page: 1 })}" aria-current="${state.bulk === bulk ? "page" : "false"}">${local(label)}</a>`).join("");
  lastKnownPages = pages;
  lastCatalogueTotal = total;
  syncInvalidModifierNotice();
  syncFilterChipsRow();
  get("catalogue-title").textContent = catalogueTitleText(state);
  syncDeptDepth(state, total);
  /* SFE1 (Council Loop 2): department pages used the hero headline
     ("Big Sale, daily deals") as their h1 while the real page title
     sat in an h2. The hero is hidden on browse views, so retitle its
     (hidden) h1 to the catalogue title — one h1 per page, the right
     text — and restore the hero headline on the home view. This runs
     after applyStaticLabels() at the top of this render, which would
     otherwise restore the hero copy. */
  const heroHeadline = document.querySelector(".sale-hero-headline");
  if (heroHeadline) {
    const heroLines = heroHeadline.querySelectorAll("span");
    if (!homeVisible) {
      if (heroLines[0]) heroLines[0].textContent = pageTitleText();
      if (heroLines[1]) heroLines[1].textContent = "";
    } else {
      if (heroLines[0]) heroLines[0].textContent = local("Big Sale,");
      if (heroLines[1]) heroLines[1].textContent = local("daily deals");
    }
  }
  get("result-count").textContent =
    (total === 1
      ? t("1 result", "১টি ফলাফল")
      : total
        ? t(`${start + 1}–${start + matches.length} of ${total} results`, `${displayNumber(total)}টি ফলাফলের মধ্যে ${displayNumber(start + 1)}–${displayNumber(start + matches.length)}`)
        : t("0 results", "কোনো ফলাফল নেই")) +
    /* Loop 51 FE-1 (E1 P3-4): bulk pool excludes stock<MOQ (discovery.js). */
    (state.bulk ? t(" · stock for MOQ 20 only", " · শুধু ন্যূনতম ২০টির স্টক আছে এমন পণ্য") : "");
  get("result-pages").innerHTML = pageLinks(state, pages);
  /* Loop 33 FE-1 (E1 P3-C2, supersedes Loop 5's hidden nav): the
     numbered links + Load more are visible on multi-page browse
     views so keyboard/no-scroll shoppers can get past page 1 —
     scroll-append alone left them stranded (Tab never reached a
     page=2 link). Home (curated grid) and single-page views keep
     both hidden. syncMoreLoad runs after startFeed below, once
     feedPage/feedPages are set. */
  paginationVisible = !homeVisible && !isCouponsView && matches.length > 0 && pages > 1;
  get("result-pages").hidden = !paginationVisible;
  document
    .querySelectorAll(".filter[data-category]")
    .forEach((button) =>
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.category === category),
      ),
    );
  const shownRows = homeVisible ? dedupeHomeGridRows(matches) : matches;
  setHTMLIfChanged(get("product-grid"), matches.length
    ? shownRows.map(cleanCardHTML).join("")
    : catalogEmpty
      ? `<p class="empty">No products yet.</p>`
      : `<p class="empty">${invalidFilterNoticeHTML(state) || local("No products match. Try another search or choose a different category.")} <button type="button" class="text-button" data-clear-filters>${local("Clear filters")}</button></p>${didYouMeanSlotHTML(query)}`);
  if (!matches.length && !catalogEmpty) verifyDidYouMean(query);
  get("product-grid").removeAttribute("aria-busy");
  markSaved();
  feedStart = start;
  if (homeVisible || isCouponsView || !matches.length) stopFeed();
  else startFeed(pages, state.page);
  syncMoreLoad();
  /* Council Loop 5 (SFE1, E1-P2-1): reserve the next feed page NOW,
     at first paint — the footer is still below the fold here, so the
     reserve costs no shift, and the first append then fills
     already-reserved space. Browse views only (the home feed was not
     flagged, and its 10-card grid reserves differently). */
  if (!homeVisible && !isCouponsView && matches.length && pages > 1) reserveNextFeedPage();
  /* Phase 2 (hydration-dependent, after the grid has painted): the
     deals row, category tiles and deals view need the hydrated
     catalogue. They swap skeleton → real cards at the same height, so
     nothing below them moves. The sections hide ONLY once the
     catalogue is proven loaded and empty — hiding them while it is
     still loading would collapse the page and shift the grid up.
     The footer (held by CSS until body.nook-ready) is released here,
     after the last above-fold section has landed. */
  await renderTodayDeals();
  if (seq !== renderSeq) return;
  if (homeVisible) syncHomeGridDedupe(matches);
  renderDepartmentTiles();
  if (homeVisible) {
    get("deals").hidden = isCatalogLoaded() && !hasDealCards;
    get("shop-by-category").hidden = isCatalogLoaded() && !hasDeptTiles;
  }
  /* Council Loop 5 (SFE1, E1-P2-2): a zero-result search is a dead end
     with the suggestion rail hidden — renderTodayDeals() filled
     #deals-row with 6 real cards above, but the section stays hidden
     on every browse view. Show it as the fallback rail when the search
     matched nothing and the rail has cards. (E1-P2-4: on a browse WITH
     results the hidden rail's 6 cards only inflate global
     .product-card counts — "39 cards" for a 33-result grid, "9" for a
     3-result ADIDAS filter — while the grid itself always equals the
     API total, so clear them; the rail serves no purpose while
     hidden.) */
  if (!homeVisible && total === 0) placeDealsSection(true);
  else {
    placeDealsSection(false);
    if (!homeVisible) setHTMLIfChanged(get("deals-row"), "");
  }
  renderDealsView();
  renderCouponCenterView(isCouponsView);
  document.body.classList.add("nook-ready");
}

/* Cart badge count comes from the server cart only. Council Loop 22
   FIX-FE1 (E7 P2): the header badge hides at zero, matching the
   bottom-nav and floating-rail badges; the cart control's aria-label
   below still announces "Cart, 0 items" / "কার্ট, ০টি পণ্য". */
function countCart() {
  const count = serverCart ? Number(serverCart.item_count ?? 0) : 0;
  const badge = get("cart-count");
  if (badge) {
    badge.textContent = displayNumber(count);
    badge.hidden = !count;
  }
  updateBottomNavCart(count);
  /* Council Loop 3 (SFE1): the commerce header (deals route) renders
     the cart as a link with no #cart-button — only the home header's
     button carries the id. Update whichever cart control is present;
     the unguarded lookup used to throw at boot and kill the whole
     module before the first render. */
  const cartLabel = t(`Cart, ${count} item${count === 1 ? "" : "s"}`, `কার্ট, ${displayNumber(count)}টি পণ্য`);
  get("cart-button")?.setAttribute("aria-label", cartLabel);
  document.querySelector("a.market-cart")?.setAttribute("aria-label", cartLabel);
}
/* D1-5 port: toast strings through i18n — known messages map
   EN->BN here (no dictionary keys existed); server messages pass
   through. D1-14 port: visible promptly, stays ~3.5s (was 2s). */
const TOAST_BN = {
  "Sign in to add items to your cart.": "কার্টে পণ্য যোগ করতে সাইন ইন করুন।",
  "Sign in to save products.": "পণ্য সংরক্ষণ করতে সাইন ইন করুন।",
  "This product is unavailable.": "এই পণ্যটি এখন পাওয়া যাচ্ছে না।",
  "Added to your cart": "আপনার কার্টে যোগ হয়েছে",
  "Cart updated": "কার্ট হালনাগাদ হয়েছে",
  "Product saved": "পণ্য সংরক্ষিত হয়েছে",
  "Product removed from saved items": "সংরক্ষিত তালিকা থেকে পণ্য সরানো হয়েছে",
  "That item is no longer in stock": "ওই পণ্যটি আর স্টকে নেই",
  "That's the most available": "এর বেশি পাওয়া যাবে না",
  "Couldn't load this product.": "এই পণ্যটি লোড করা যায়নি।",
  "Couldn't update your cart. Please try again.": "কার্ট হালনাগাদ করা যায়নি। আবার চেষ্টা করুন।",
  "Couldn't update your saved products.": "সংরক্ষিত পণ্য হালনাগাদ করা যায়নি।",
  "Thanks — your feedback was saved on this device.": "ধন্যবাদ — আপনার মতামত এই ডিভাইসে সংরক্ষিত হয়েছে।",
};
function announce(message) {
  const toast = get("toast");
  toast.textContent = TOAST_BN[message] ? t(message, TOAST_BN[message]) : message;
  toast.style.transition = "none";
  toast.style.opacity = "1";
  toast.style.transform = "translate(-50%, 0)";
  toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.remove("visible");
    toast.style.transition = "";
    toast.style.opacity = "";
    toast.style.transform = "";
  }, 3500);
}
function row(item, extra = "", aside = "", unitPrice = null) {
  return `<div class="line-item">${photo(item)}<div><button type="button" class="product-title" data-product="${item.id}">${esc(item.name)}</button><p class="panel-note">${price(unitPrice ?? item.price)}</p>${extra}</div>${aside}</div>`;
}
function cartQtyOf(productId, variantId) {
  let qty = 0;
  for (const group of serverCart?.stores ?? [])
    for (const line of group.lines ?? [])
      if (line.product_id === productId && (line.variant_id ?? null) === (variantId ?? null))
        qty += Number(line.qty ?? 0);
  return qty;
}
/* Cart drawer — quantities, unit prices, line totals and the subtotal
   all come from GET /cart (server-computed, bundle-aware via
   `bundle_unit_price`). Rows in the cart `unavailable` list are marked
   and excluded from the subtotal. The "Checkout uses demo payments"
   note was removed 2026-12-06 (demo-visual sweep); payments still
   take no real money. */
/* Loop 27 FE-1 (E7): guest/empty drawers were a dead end — a sign-in
   note with nowhere to go. Continue-shopping CTA back to the home
   catalogue (full navigation, so the drawer closes with the page). */
const continueShoppingCTA = () =>
  `<a class="solid" href="/">${esc(local("Continue shopping"))}</a>`;
async function renderCart() {
  if (!loggedIn) {
    body.innerHTML = `<p>${local("Sign in to see your cart.")}</p>${continueShoppingCTA()}`;
    return;
  }
  if (!serverCart) body.innerHTML = "<p>Loading your cart…</p>";
  let cart = serverCart;
  try {
    cart = await getCart();
    serverCart = cart;
    countCart();
  } catch (err) {
    if (err?.status === 401) {
      loggedIn = false;
      serverCart = null;
      countCart();
      body.innerHTML = `<p>${local("Sign in to see your cart.")}</p>${continueShoppingCTA()}`;
      return;
    }
    if (!cart) {
      body.innerHTML = "<p>Couldn't load your cart. Please try again.</p>";
      return;
    }
    /* Transient error — render the cached cart instead of blanking. */
  }
  const lines = (cart.stores ?? []).flatMap((group) =>
    (group.lines ?? []).map((line) => ({ ...line, storeName: displayStoreName(group.store_name) })),
  );
  const unavailable = cart.unavailable ?? [];
  if (!lines.length && !unavailable.length) {
    body.innerHTML = `<p>${local("Your cart is empty.")}</p>${continueShoppingCTA()}`;
    return;
  }
  body.innerHTML =
    lines
      .map((line) => {
        const item = byIdOf(line.product_id);
        const display = item ?? {
          id: line.product_id,
          name: line.product_name,
          price: line.unit_price,
          image_path: line.image_path ?? null,
        };
        const variantAttr = line.variant_id ? ` data-variant="${esc(line.variant_id)}"` : "";
        return row(
          display,
          `${line.variant_name ? `<small>${esc(line.variant_name)}</small>` : ""}<div class="quantity"><button type="button" data-minus="${esc(line.product_id)}"${variantAttr} aria-label="${t(`Decrease ${esc(display.name)} quantity`, `${esc(display.name)}-এর পরিমাণ কমান`)}">−</button><span>${displayNumber(line.qty)}</span><button type="button" data-add="${esc(line.product_id)}"${variantAttr} aria-label="${t(`Increase ${esc(display.name)} quantity`, `${esc(display.name)}-এর পরিমাণ বাড়ান`)}">+</button></div>`,
          `<span class="money">${price(line.line_total)}</span>`,
          line.unit_price,
        );
      })
      .join("") +
    unavailable
      .map((line) => {
        const item = byIdOf(line.product_id);
        const display = item ?? { id: line.product_id, name: line.product_id, price: 0, image_path: null };
        return row(
          display,
          `<small> · Unavailable — not included in the subtotal${line.reason ? ` (${esc(line.reason)})` : ""}</small>`,
          `<span class="money">${price(0)}</span>`,
          0,
        );
      })
      .join("") +
    `<div class="panel-total"><span>${local("Subtotal")}</span><span>${price(cart.subtotal ?? 0)}</span></div>${unavailable.length ? `<p class="panel-note">${t("Unavailable items are not included in the subtotal.", "অনুপলব্ধ পণ্য উপমোটে অন্তর্ভুক্ত নয়।")}</p>` : ""}<a class="solid" href="/commerce.html?view=cart">${esc(local("View cart & checkout"))}</a>`;
}
/* Saved drawer — the server wishlist (GET /wishlist). Logged out: a
   sign-in note, never local demo data. */
function renderSaved() {
  if (!loggedIn) {
    body.innerHTML = `<p>${t("Sign in to see your saved products.", "সংরক্ষিত পণ্য দেখতে সাইন ইন করুন।")}</p>${continueShoppingCTA()}`;
    return;
  }
  body.innerHTML = saved.size
    ? [...saved]
        .map((key) => byIdOf(key))
        .filter(Boolean)
        .map((item) =>
          row(
            item,
            "",
            `<button type="button" class="icon-button" data-save="${item.id}">${visual("x")}</button>`,
          ),
        )
        .join("")
    : `<p>${t("No saved products yet.", "এখনো কোনো সংরক্ষিত পণ্য নেই।")}</p>${continueShoppingCTA()}`;
  markSaved();
}
function show(which) {
  if (!panel.open) restoreFocus = document.activeElement;
  mode = which;
  if (which === "cart") {
    panelTitle().textContent = local("Your cart");
    renderCart();
  } else if (which === "orders") {
    panelTitle().textContent = "Orders & returns";
    body.innerHTML =
      '<p>Track your orders, delivery updates and returns.</p><a class="solid" href="/commerce.html?view=orders">View orders</a>';
  } else if (which === "account") {
    panelTitle().textContent = "Your account";
    body.innerHTML = `<p class="panel-note">${loggedIn ? "Your saved products, orders and account settings live here." : "Sign in to save products and see your orders."}</p><div class="detail-actions"><button type="button" class="solid" data-panel="saved">${visual("heart")} Saved products</button><a class="solid" href="/commerce.html?view=account">Account center</a></div>`;
  } else if (which === "saved") {
    panelTitle().textContent = "Saved products";
    renderSaved();
  }
  if (!panel.open) panel.showModal();
  document.body.style.overflow = "hidden";
  panel.querySelector(".panel-head button").focus();
}
/* Loop 26 F1: home "See preview" opens a quick view in the side panel
   instead of navigating to the PDP. The suite catalogue's See preview
   already opens a quick-view modal; home had no equivalent, so the
   button silently navigated away (and a non-hover click timed out in
   Playwright because .card-hover is pointer-events:none until hover).
   Same content as a card, plus qty stepper + Add to cart + View
   details; URL unchanged. Bulk mode shows wholesale pricing instead
   of the retail Add to cart, matching the card. */
let qvHomeQty = 1;
function showQuickView(id) {
  const item = byIdOf(id);
  if (!item) {
    announce("Couldn't load this product.");
    return;
  }
  qvHomeQty = 1;
  const stock = stockFor(item);
  const max = Math.max(1, Math.min(99, stock || 99));
  const store = storeFor(item);
  mode = "quickview";
  panelTitle().textContent = local("Quick view");
  body.innerHTML = `<div class="qv-home">
    <div class="qv-home-photo">${photo(item)}</div>
    <h3 class="qv-home-name">${esc(item.name)}</h3>
    <p class="listing-rating">${item.seller && typeof item.rating !== "number" ? local("New listing") : `<span aria-hidden="true">${stars(ratingFor(item))}</span> ${ratingLabel(item)} · ${soldLabel(salesFor(item))}`}</p>
    <p class="qv-home-price"><span class="money${item.discount ? " sale" : ""}">${price(state.bulk ? bulkUnitPrice(item, 20) : item.price)}</span>${state.bulk ? ` <span class="product-bulk-label">${bulkUnitPrice(item, 20) < item.price ? t("/ unit bundle price · MOQ 20", "/ পণ্য বান্ডেল দামে · ন্যূনতম ২০টি") : t("/ unit at listed price · MOQ 20", "/ পণ্য তালিকাভুক্ত দামে · ন্যূনতম ২০টি")}</span>` : item.discount ? ` <s class="old-price">${price(item.original)}</s>` : ""}</p>
    ${state.bulk && stock < 20 ? `<p class="moq-stock-note">${stock === 0 ? t("Out of stock — below the 20-unit minimum", "স্টক শেষ — ২০ ইউনিটের ন্যূনতমের নিচে") : t(`Only ${stock} in stock — below the 20-unit minimum`, `স্টকে মাত্র ${displayNumber(stock)}টি — ২০ ইউনিটের ন্যূনতমের নিচে`)}</p>` : ""}
    ${item.freeShipping ? `<p class="ship-note">${local("Free shipping on orders of ৳1,500 or more")}</p>` : ""}
    <p class="listing-seller">${t("Sold by", "বিক্রেতা")} <a href="/commerce.html?view=store&id=${esc(store.id)}">${esc(store.name)}</a></p>
    ${state.bulk
      ? `<a class="solid qv-home-add" href="/commerce.html?view=product&id=${encodeURIComponent(item.id)}&mode=bulk">${bulkUnitPrice(item, 20) < item.price ? local("See wholesale pricing") : t("Listed price — request a quote", "তালিকাভুক্ত দাম — কোট চান")}</a>`
      : `<label class="qv-home-qty-label">${local("Quantity")} <span class="qv-home-stepper"><button type="button" class="qv-home-qty-btn" data-qv-qty="-1" aria-label="${local("Decrease quantity")}">−</button><span class="qv-home-qty" aria-live="polite">1</span><button type="button" class="qv-home-qty-btn" data-qv-qty="1" aria-label="${local("Increase quantity")}">+</button></span></label>
    <p class="muted">${t(`${stock} available`, `${bnDigits(stock)}টি উপলব্ধ`)}</p>
    <button type="button" class="solid qv-home-add" data-qv-add="${item.id}">${local("Add to cart")}</button>`}
    <div class="qv-home-foot"><a class="quiet" href="/commerce.html?view=product&id=${encodeURIComponent(item.id)}">${local("View details")}</a><button type="button" class="quiet" data-save="${item.id}">${saved.has(item.id) ? "♥ " + local("Saved") : "♡ " + local("Save")}</button></div>
  </div>`;
  /* Qty stepper + Add to cart are wired here, not via the document
     delegation: the qty is local to this panel, and Add carries it. */
  const qtyEl = body.querySelector(".qv-home-qty");
  body.querySelectorAll("[data-qv-qty]").forEach((btn) =>
    btn.addEventListener("click", () => {
      qvHomeQty = Math.max(1, Math.min(max, qvHomeQty + Number(btn.dataset.qvQty)));
      if (qtyEl) qtyEl.textContent = String(qvHomeQty);
    }),
  );
  const addBtn = body.querySelector("[data-qv-add]");
  if (addBtn) {
    addBtn.addEventListener("click", async () => {
      if (!loggedIn) {
        announce("Sign in to add items to your cart.");
        return;
      }
      if (!available(item)) {
        announce("This product is unavailable.");
        return;
      }
      if (pendingCartAdds.has(item.id + "|")) return;
      pendingCartAdds.add(item.id + "|");
      addBtn.disabled = true;
      await queueCartOp(item.id + "|", async () => {
        try {
          const updated = await addToCart(item.id, qvHomeQty);
          if (updated) serverCart = updated;
          countCart();
          announce("Added to your cart");
        } catch (err) {
          if (err?.status === 401) {
            loggedIn = false;
            serverCart = null;
            countCart();
            announce("Sign in to add items to your cart.");
          } else {
            announce(err?.message || "Couldn't update your cart. Please try again.");
          }
        } finally {
          pendingCartAdds.delete(item.id + "|");
          addBtn.disabled = false;
        }
      });
    });
  }
  if (!panel.open) panel.showModal();
  document.body.style.overflow = "hidden";
  panel.querySelector(".panel-head button").focus();
}
function keepFocus(selector) {
  (
    body.querySelector(selector) ?? panel.querySelector(".panel-head button")
  ).focus();
}
document.addEventListener("click", async (event) => {
  const control = event.target.closest(
    "[data-panel],[data-preview],[data-product],[data-category],[data-save],[data-add],[data-minus]",
  );
  if (!control) {
    /* Council Loop 5 (SFE1, E1-P2-3): cards were clickable only via
       the image / title button — a click on the card body, price row
       or title padding did nothing, with cursor:auto everywhere. The
       whole card navigates to the PDP now. This runs only when the
       click hit no control above, so save / add-to-cart / preview
       buttons keep their own behaviour (closest() finds them first).
       Same destination as the title button, bulk mode included. */
    const card = event.target.closest("#product-grid .product-card, #deals-row .product-card");
    const productBtn = card?.querySelector("[data-product]");
    if (productBtn) {
      location.href = `/commerce.html?view=product&id=${encodeURIComponent(productBtn.dataset.product)}${state.bulk ? "&mode=bulk" : ""}`;
    }
    /* Council Loop 6 (SFE1, E1-P1): home Shop-by-Category cards were
       clickable only via the tiny "Explore now" link / thumbnails —
       a centre or H3 click did nothing, cursor:auto. Same whole-card
       pattern as the product cards above and the categories-page
       .department-card (suite.js): a plain left-click anywhere else
       on the card follows the card's own Explore link. Inner links
       (thumbnails, Explore) keep their own targets — the
       closest("a[href]") guard skips them — and modified clicks are
       left alone. */
    if (
      event.button === 0 &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey
    ) {
      const deptCard = event.target.closest("#category-cards .category-card");
      const deptLink = deptCard?.querySelector(".category-explore");
      if (deptCard && deptLink && !event.target.closest("a[href],button,input,select,textarea")) {
        location.href = deptLink.href;
      }
    }
    return;
  }
  const d = control.dataset;
  if (d.panel) show(d.panel);
  else if (d.preview) showQuickView(d.preview);
  else if (d.product)
    location.href = `/commerce.html?view=product&id=${encodeURIComponent(d.product)}${state.bulk && control.closest(".product-card") ? "&mode=bulk" : ""}`;
  else if (d.category) {
    /* Switching category resets the stale filters from the previous one. */
    state = { ...state, category: d.category, sub: "", query: "", page: 1, brand: "", seller: "", rating: 0, min: "", max: "", deal: false, stock: false, attrs: {}, invalid: (state.invalid ?? []).filter((i) => i.key !== "page") };
    await commitResults(!control.classList.contains("filter"));

  } else if (d.save) {
    /* Server wishlist (POST/DELETE /wishlist). Logged out: sign in
       first — nothing is faked locally. */
    const id = d.save;
    if (!loggedIn) {
      announce("Sign in to save products.");
      return;
    }
    const removing = saved.has(id);
    try {
      if (removing) await removeWishlist(id);
      else await addWishlist(id);
      if (removing) saved.delete(id);
      else saved.add(id);
    } catch (err) {
      if (err?.status === 401) {
        loggedIn = false;
        announce("Sign in to save products.");
        return;
      }
      if (err?.status === 409 && !removing) {
        saved.add(id);
      } else {
        announce(err?.message || "Couldn't update your saved products.");
        return;
      }
    }
    markSaved();
    if (mode === "saved") {
      renderSaved();
      keepFocus("[data-save]");
    }
    announce(removing ? "Product removed from saved items" : "Product saved");
  } else {
    /* Server cart: add merges via POST /cart (server clamps to
       min(99, max-per-shopper, stock)); minus sets the qty via
       PUT /cart/:id (0 removes). The response IS the updated cart.
       L4-A P2 (Loop 4 fix): rapid clicks raced — each click read the
       qty before the previous write landed, so concurrent setCartQty
       calls carried the same stale value. Writes for one line are
       serialised through queueCartOp and `previous` is re-read
       inside the queued op, from the server-synced cart. */
    const key = d.add ?? d.minus;
    const variantId = control.dataset.variant || undefined;
    const item = byIdOf(key);
    if (d.add && (!item || !available(item))) {
      announce("This product is unavailable.");
      return;
    }
    if (!loggedIn) {
      announce("Sign in to add items to your cart.");
      return;
    }
    /* L12 P2: ignore a second add for the same line while one is in
       flight (minus stays queued — it re-reads the synced qty). */
    const addKey = d.add ? key + "|" + (variantId ?? "") : null;
    if (addKey) {
      if (pendingCartAdds.has(addKey)) return;
      pendingCartAdds.add(addKey);
      control.disabled = true;
    }
    await queueCartOp(key + "|" + (variantId ?? ""), async () => {
      const previous = cartQtyOf(key, variantId);
      try {
        let updated;
        if (d.add) updated = await addToCart(key, 1, variantId);
        else updated = await setCartQty(key, Math.max(0, previous - 1), variantId);
        if (updated) serverCart = updated;
        countCart();
        if (mode === "cart") {
          renderCart();
          keepFocus(`[data-${d.add ? "add" : "minus"}="${key}"]`);
        }
        const now = cartQtyOf(key, variantId);
        announce(
          d.add
            ? now > previous
              ? "Added to your cart"
              : now === 0
                ? "That item is no longer in stock"
                : now < previous
                  ? `Quantity updated — only ${now} left`
                  : "That's the most available"
            : "Cart updated",
        );
      } catch (err) {
        if (err?.status === 401) {
          loggedIn = false;
          serverCart = null;
          countCart();
          announce("Sign in to add items to your cart.");
        } else {
          announce(err?.message || "Couldn't update your cart. Please try again.");
        }
        if (mode === "cart") renderCart();
      }
    }).finally(() => {
      /* L12 P2: re-enable the add button once the write settles, after
         a short debounce window — on a fast connection the POST can
         land in under 80ms, so an in-flight-only guard still let a
         rapid second click through as a second add. */
      if (addKey) {
        setTimeout(() => {
          pendingCartAdds.delete(addKey);
          if (control.isConnected) control.disabled = false;
        }, 300);
      }
    });
  }
});
function commitResults(scroll = false) {
  feedPopstateHold = false; /* Loop 53 FE-1: fresh navigation, feed may auto-load */
  /* Loop 51 FE-1 (E1 P3-1): URL synced only after render() settled
     (2-4s lag — share/back copied the old URL). Push first; state
     is already final and render reads state, not location. */
  history.pushState(null, "", urlState(state));
  if (scroll) window.scrollTo({ top: 0, behavior: "instant" });
  return render();
}
get("search-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  state = {
    ...searchState(new URLSearchParams()),
    query: get("search").value.trim().slice(0, 140),
    /* The rebuilt home header has no department <select> (simple
       search form) — catalogue-wide search, same as "all". */
    category: get("search-department")?.value ?? "all",
  };
  await commitResults(true);
});
get("sort").addEventListener("change", async (event) => {
  state = { ...state, order: event.target.value, page: 1, invalid: (state.invalid ?? []).filter((i) => i.key !== "page") };
  await commitResults();
});
facets.addEventListener("submit", async (event) => {
  event.preventDefault();
  state = applyFilters(state, facets);
  await commitResults();
  /* SFE1 (Council Loop 2): after Apply the user sits at the facet's
     scroll position while the grid has collapsed to the filtered
     results — the results sit above the viewport and the user sees
     white space + footer (measured scrollY 941, catalogue top −845).
     On compact widths the facet is a <details> the shopper opened to
     choose; close it on Apply so the results land in view (the
     standard mobile filter pattern — the panel reopens with one tap),
     then bring the results into view. .catalogue carries
     scroll-margin-top for the sticky header. */
  if (compact.matches) facetShell.open = false;
  get("catalogue").scrollIntoView({ behavior: "instant", block: "start" });
});
/* SFE1 (Council Loop 2, staged facet cue): a brand/rating click stages
   a selection that does nothing visible until Apply — show a small cue
   while the staged form differs from the applied state. Compared via
   the URL serialisation (page forced to 1: Apply always resets it, so
   a page difference alone is not a staged change). The cue element
   lives in searchFilters()/homeFiltersHTML(); render() re-renders the
   facet on Apply, so the cue resets to hidden by itself. */
const updateFacetPendingCue = () => {
  const cue = facets.querySelector("[data-facet-pending]");
  if (!cue) return;
  const staged = applyFilters(state, facets);
  cue.hidden =
    stateParams({ ...staged, page: 1 }).toString() ===
    stateParams({ ...state, page: 1 }).toString();
};
facets.addEventListener("change", updateFacetPendingCue);
facets.addEventListener("input", updateFacetPendingCue);
document.addEventListener("click", async (event) => {
  if (event.target.closest("[data-retry-products]")) {
    event.preventDefault();
    const button = event.target.closest("[data-retry-products]");
    /* Loop 13 W2: inside the 30 s catalog.js back-off a plain
       render() is a silent no-op — getApi() is null, so no fetch
       happens at all (verified Loop 12 + this loop's route-abort
       baseline: zero /products requests, grid unchanged, and the
       user gets no feedback). Say so on the button and run the real
       retry when the back-off expires, instead of pretending the
       click did something. aria-disabled (not disabled) keeps the
       button focusable so render()'s focus restore still works;
       data-retrying guards double clicks while one is pending. The
       scheduled render replaces this button, so no state leaks. */
    if (button.dataset.retrying) return;
    const remaining = apiBackoffRemainingMs();
    if (remaining > 0) {
      button.dataset.retrying = "1";
      button.setAttribute("aria-disabled", "true");
      button.textContent = t("Retrying…", "আবার চেষ্টা করা হচ্ছে…");
      setTimeout(() => {
        void render();
      }, remaining + 300);
      return;
    }
    await render();
    return;
  }
  const pageLink = event.target.closest("[data-result-page]");
  if (pageLink && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
    event.preventDefault();
    state.page = Number(pageLink.dataset.resultPage);
    /* Loop 34 FE-1: choosing a real page supersedes any invalid /
       over-range page entry — its notice must not ride along. */
    state.invalid = (state.invalid ?? []).filter((i) => i.key !== "page");
    await commitResults(true);
  }
  if (event.target.closest("[data-search-clear]") || event.target.closest("[data-clear-filters]")) {
    /* A clear clears — the old version kept category/sub/brand/etc., so
       "Clear" could show the same empty grid it was supposed to escape. */
    state = { ...searchState(new URLSearchParams()), query: state.query, bulk: state.bulk };
    await commitResults();
  }
});
window.addEventListener("popstate", async () => {
  /* Loop 53 FE-1 (E1 P3-2): hold auto-append across the
     scroll-restoration landing (see feedPopstateHold). */
  feedPopstateHold = true;
  state = searchState(new URLSearchParams(location.search));
  choiceOnly = state.choice;
  await render();
});
panel.addEventListener("click", (event) => {
  if (event.target === panel) panel.close();
});
panel.addEventListener("close", () => {
  mode = "";
  document.body.style.overflow = "";
  if (restoreFocus?.isConnected) restoreFocus.focus({ preventScroll: true });
});
/* G5 Choice filter + strip dialog; G4 deal pills; G6 copy buttons. */
/* PK-C (S-02): the toggle writes state.choice and goes through
   commitResults() so the Choice filter round-trips in the URL — the
   old handler called render() only, so the URL never carried it. */
get("choice-filter").addEventListener("click", async () => {
  choiceOnly = !choiceOnly;
  state = { ...state, choice: choiceOnly, page: 1, invalid: (state.invalid ?? []).filter((i) => i.key !== "page") };
  await commitResults();
});
document.addEventListener("click", async (event) => {
  const copy = event.target.closest("[data-copy]");
  if (copy) {
    copyCode(copy.dataset.copy, copy);
    return;
  }
  /* PK-F-B: Coupon Center store-coupon filter pills — re-render the
     center only (no full render, so scroll position is kept). */
  const cpill = event.target.closest("[data-coupon-dept]");
  if (cpill) {
    couponCenterDept = cpill.dataset.couponDept;
    renderCouponCenterView(true);
    return;
  }
  const pill = event.target.closest("[data-deal-dept]");
  if (pill) {
    dealDept = pill.dataset.dealDept;
    state.page = 1;
    state.invalid = (state.invalid ?? []).filter((i) => i.key !== "page");
    await render();
    return;
  }
  /* Deal-rail arrows: scroll 3 cards, looping at either end. */
  const arrow = event.target.closest("[data-rail-prev], [data-rail-next]");
  if (arrow) {
    const rail = arrow.closest(".rail");
    const track = rail?.querySelector(".rail-track");
    if (!track) return;
    const card = track.querySelector(".rail-card, .strip-card, .clean-card");
    const step = (card?.getBoundingClientRect().width ?? 190) + 8;
    const max = track.scrollWidth - track.clientWidth;
    if (arrow.hasAttribute("data-rail-next")) {
      if (track.scrollLeft >= max - 2) track.scrollTo({ left: 0, behavior: "smooth" });
      else track.scrollBy({ left: step * 3, behavior: "smooth" });
    } else {
      if (track.scrollLeft <= 2) track.scrollTo({ left: max, behavior: "smooth" });
      else track.scrollBy({ left: -step * 3, behavior: "smooth" });
    }
  }
});
/* G12 — Back-to-top (rail item) + Feedback (stored locally, new key
   nook-market-feedback; nothing is sent anywhere). */
const backToTop = get("rail-top");
/* The floating rail is gone from the rebuilt homepage (no #rail-top /
   #rail-feedback in the markup) — guard so the module does not die. */
addEventListener("scroll", () => {
  if (backToTop) backToTop.hidden = scrollY < 400;
}, { passive: true });
backToTop?.addEventListener("click", () => scrollTo({ top: 0, behavior: "smooth" }));
get("rail-feedback")?.addEventListener("click", () => {
  get("feedback-dialog").showModal();
});
get("footer-feedback")?.addEventListener("click", () => {
  get("feedback-dialog").showModal();
});
/* Footer SEO "View more" expander. */
get("seo-toggle").addEventListener("click", (event) => {
  const seo = get("footer-seo");
  const expanded = seo.classList.toggle("expanded");
  event.currentTarget.textContent = local(expanded ? "View less" : "View more");
  event.currentTarget.setAttribute("aria-expanded", String(expanded));
});
get("feedback-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const message = new FormData(event.target).get("message").trim();
  if (!message) return;
  write("feedback", [...read("feedback", []), { message, at: new Date().toISOString() }]);
  event.target.reset();
  get("feedback-dialog").close();
  announce("Thanks — your feedback was saved on this device.");
});

/* ---- Server state refresh (cart / wishlist / coupons / Buy Again) ----
   Guarded by isLoggedIn(): with no token no authed call is made, so a
   logged-out homepage never trips the central 401 handler (which would
   pop the login modal). A 401 mid-flight means the session died — stop
   making authed calls and let the login UI take it from there. */
let serverRefresh = null;
function refreshServerState() {
  if (serverRefresh) return serverRefresh;
  serverRefresh = (async () => {
    if (!isLoggedIn()) {
      loggedIn = false;
      serverCart = null;
      saved = new Set();
      walletCoupons = null;
      /* Loop 15 Q2 (P1): logged-out visitors still get the public
         platform coupons — a failed fetch just leaves the
         catalogue-derived list (never a login modal: no token, no
         401 handler trip). */
      try {
        await fetchPublicCouponsShared();
      } catch {
        publicCoupons = [];
      }
      couponFetchDone = true; /* Loop 13 FE-1: placeholder may resolve */
      countCart();
      /* Loop 31 FE-1: this is the third boot render (same view,
         coupon/cart state only) — preserve the grid so identical
         cards are not re-inserted and their images not refetched. */
      await render({ preserveGrid: true });
      return;
    }
    loggedIn = true;
    /* Loop 18 FE-1: wallet presence is unproven again until this
       refresh's getCoupons settles — an in-place login's pre-reserved
       deals placeholder (dealsAuthReserve) must hold through it, not
       collapse on a stale guest couponFetchDone=true. */
    couponFetchDone = false;
    try {
      serverCart = await getCart();
    } catch (err) {
      if (err?.status === 401) {
        loggedIn = false;
        serverCart = null;
      }
    }
    countCart();
    try {
      const page = await getWishlist();
      const items = Array.isArray(page) ? page : (page?.items ?? []);
      saved = new Set(items.map((entry) => entry.product_id).filter(Boolean));
    } catch (err) {
      if (err?.status === 401) loggedIn = false;
    }
    markSaved();
    try {
      walletCoupons = normaliseWalletCoupons(await getCoupons());
    } catch (err) {
      if (err?.status === 401) loggedIn = false;
      walletCoupons = null;
    }
    couponFetchDone = true; /* Loop 13 FE-1: placeholder may resolve */
    await render({ preserveGrid: true }); /* Loop 31 FE-1: see guest branch */
    if (mode === "cart") renderCart();
    if (mode === "saved") renderSaved();
  })().finally(() => {
    serverRefresh = null;
  });
  return serverRefresh;
}

/* Loop 13 W2 — auto-heal while the API is down. Before this loop
   there was NO retry at all: a boot-time outage left the grid error
   and the strip skeletons stuck until a user-triggered render, and
   nothing re-ran ensureCatalog() (verified in this loop's baselines:
   12 s after the API recovered, zero /products fetches, grid still
   error; 40 s after a back-off expiry, still error). This poller
   closes that gap:
   - It runs only while the catalogue is unloaded OR the grid shows
     the Try-again error; it stops itself the moment both are healed.
   - It respects the catalog.js back-off honestly: while the back-off
     holds, the backend just failed with a network error, so an
     ensureCatalog() attempt now would only fail again — the tick
     waits it out and re-checks.
   - Attempts back off exponentially (5 s -> 10 s -> 20 s -> 30 s
     cap) so a long outage is not hammered; each attempt is a
     handful of fetches, shared in-flight by ensureCatalog().
   - It does nothing while the tab is hidden.
   - On a proven-up hydration it clears the stale back-off and runs
     the FULL server resync (refreshServerState), not just a grid
     render: the boot failure also left `saved` (wishlist) and the
     wallet coupons empty, so a grid-only heal would still show
     "Save" on saved products and raw store ids on coupon tiles.
   - If the heal does not take (still unloaded, or the grid still
     errors), the ladder keeps trying. */
let catalogHealTimer = null;
let catalogHealDelay = 5000;
function scheduleCatalogHeal() {
  if (catalogHealTimer !== null) return;
  if (isCatalogLoaded() && !document.querySelector("#product-grid [data-retry-products]")) return;
  catalogHealTimer = setTimeout(async () => {
    catalogHealTimer = null;
    if (isCatalogLoaded() && !document.querySelector("#product-grid [data-retry-products]")) return;
    if (document.visibilityState !== "visible") {
      scheduleCatalogHeal();
      return;
    }
    if (apiBackoffRemainingMs() > 0) {
      scheduleCatalogHeal();
      return;
    }
    if (!isCatalogLoaded()) {
      try {
        await ensureCatalog();
      } catch {
        /* Next tick retries on the ladder below. */
      }
      if (!isCatalogLoaded()) {
        catalogHealDelay = Math.min(catalogHealDelay * 2, 30000);
        scheduleCatalogHeal();
        return;
      }
      /* The catalogue just proved the API is up — the 30 s back-off
         from the earlier failure is stale; clear it so the heal
         render below fetches for real instead of erroring again. */
      clearApiBackoff();
    }
    catalogHealDelay = 5000;
    await refreshServerState();
    scheduleCatalogHeal();
  }, catalogHealDelay);
}

/* ---- Catalogue init (API-only) ----
   ensureCatalog() (W3) is API-only by contract: `products` starts
   empty and is filled solely from GET /products — an empty API means
   an empty array, an unreachable API leaves it empty too, and there
   is no local fallback anywhere. M5 boot order: hydrate the catalogue
   first, then refreshBrands() + refreshDepartments() (discovery.js)
   so the brand filter, subcategory counts and departments populate
   before the first render; until then the page renders empty states
   and no demo frame can flash first. */

async function initCatalog() {
  /* P0-SLOW (W5): the first paint used to wait for the FULL catalogue
     — ensureCatalog() pages all 728 products in 8 SEQUENTIAL
     /products calls (~1s TTFB each through the tunnel, ~9s) before
     render() ever ran, so the page sat on grey skeletons; the cloud
     browser's slower path stretched that to 60–120s. Start the
     hydration in the background and paint the first page FIRST: the
     default view is a server-side query (findResultsRemote needs no
     hydrated catalogue), and the derived data (top-selling / best-
     price badges, department tiles, trending chips) fills in on the
     second render once hydration lands. Deals/bulk/attribute views
     still await the shared in-flight hydration via findResultsRemote.
     Nothing here invents data — before hydration the badges/tiles
     are simply absent, and a failed hydration leaves honest empty
     states. */
  const catalogBg = ensureCatalog();
  void fetchCouponsEarly(); /* Loop 13 FE-1: parallel with hydration */
  const deptsBg = refreshDepartments();
  await render();
  try {
    await catalogBg;
  } catch {
    /* Empty catalogue: honest empty states, never demo data. */
  }
  catalogHydrated = true;
  catalog = products;
  apiCatalogEmpty = catalog.length === 0;
  /* M5 follow-through: `state` was built at module load, before the API
     data existed — brand/seller URL params were validated against empty
     lists and dropped. Re-validate them now that brands/stores are
     live, so a branded deep link (?brand= / ?seller=) actually filters. */
  const liveBrands = refreshBrands();
  const params = new URLSearchParams(location.search);
  const brandParam = params.get("brand") || "";
  /* Loop 27 FE-1: an unknown brand now stays applied (empty state +
     notice); a known one canonicalises to catalogue casing. */
  if (brandParam)
    state.brand = liveBrands.find((brand) => brand.toLowerCase() === brandParam.toLowerCase()) ?? state.brand;
  /* Loop 29 FE-1: the stated seller was applied from boot (filtered
     first paint); hydration only canonicalises it (case/slug -> real
     id). An unknown seller stays applied — chip + honest notice, never
     a silent flip back to the unfiltered home feed. */
  const sellerParam = sellerParamValue(params);
  if (sellerParam)
    state.seller = storeForSellerParam(sellerParam)?.id ?? state.seller;
  try {
    await deptsBg;
  } catch {
    /* Department tiles stay on the static taxonomy; the grid is live. */
  }
  /* Loop 27 FE-1: brands/departments are live now — re-judge the
     invalid-param suspects from boot (a valid brand/API-only sub
     clears its notice; a truly unknown one keeps it). */
  /* Loop 34 FE-1: preserve a proven over-range page entry across
     the re-judge — it is not derivable from the URL alone (needs
     the page count), and dropping it removed the notice late
     (insert + remove = BN CLS 0.05–0.08 on page=999). */
  const overRangePage = (state.invalid ?? []).find(
    (i) => i.key === "page" && i.reason === "over-range",
  );
  state.invalid = invalidFilterParams(new URLSearchParams(location.search));
  if (overRangePage && !state.invalid.some((i) => i.key === "page"))
    state.invalid.push(overRangePage);
  buildCatalogDerived();
  renderDepartmentTiles();
  await render({ preserveGrid: true });
  refreshServerState();
  /* Loop 13 W2: arm the auto-heal poller for the boot-down case — the
     grid may look healthy (server search can answer while the
     catalogue hydration failed) while the strips still hold
     skeletons. If everything healed, the call is a no-op. */
  scheduleCatalogHeal();
}

countCart();
bindHomeChrome();
initCatalog();
/* Council Loop 1 (S-FE-6, footer hold): the footer stays display:none
   until the first full render() adds body.nook-ready. If the API is
   down and render() never completes, the footer would stay hidden
   forever — release it after 8s regardless. By then the page is far
   past its first paints, so the late appearance shifts nothing (the
   footer sits below the fold on a rendered page, and on a failed
   load the error state is already painted). */
setTimeout(() => document.body.classList.add("nook-ready"), 8000);
/* Auth can change outside this file (login modal, logout): resync the
   server state instead of polling. */
window.addEventListener("nook:auth-changed", () => {
  if (!isLoggedIn()) write("buyagain", false);
  refreshServerState();
});
window.addEventListener("focus", () => {
  if (isLoggedIn() !== loggedIn) {
    refreshServerState();
  }
});
/* Loop 48 FE-1 (E3 P3-3): other-tab auth sync for home. A token
   removed/set/swapped in another tab fires "storage" here (never in
   the tab that wrote it, so no reload loop); re-dispatch the same
   nook:auth-changed the in-page login/logout paths use — the welcome
   title gate (index.html), header account trigger + seller-role
   revalidation (storefront.js) and refreshServerState above all
   repaint from the live token: logout -> guest card, login/switch ->
   re-booted cart/wishlist/coupons identity. Mid-typing text/focus
   survive (render() no longer overwrites the focused search box).
   If a server refresh is already in flight it captured the
   old token's state, so queue one more pass after it settles. */
window.addEventListener("storage", (event) => {
  if (event.key !== null && event.key !== "nook-token") return;
  if (event.key === "nook-token" && event.oldValue === event.newValue) return;
  const inFlight = serverRefresh;
  window.dispatchEvent(new CustomEvent("nook:auth-changed"));
  if (inFlight) void inFlight.then(() => refreshServerState());
});

