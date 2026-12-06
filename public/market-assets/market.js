/* Nook Market homepage (market.js) — API-only rewire (W5).
 *
 * The catalogue, cart, wishlist, orders and coupons all come from the
 * Rust backend (port 3001) via api.js (W1) and the shared stores in
 * suite-data.js (W3). There is NO local fallback: if the API has no
 * products (or is unreachable) the page renders clean empty states —
 * never demo products. Recently-viewed is the one exception: it stays
 * localStorage-based UI state, and its ids only resolve against the
 * live API catalogue, so stale demo ids simply disappear.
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
  getPublicStats,
  validateCoupon,
  getWishlist,
  addWishlist,
  removeWishlist,
  productImage,
  image,
  bulkUnitPrice,
  esc,
  storeFor,
  superDealBadge,
  bundleFor,
  bundleTag,
  activeBundle,
  isLowStock,
  read,
  write,
  isSaleLive,
} from "./suite-data.js";
import {
  searchState,
  urlState,
  searchFilters,
  applyFilters,
  findResultsRemote,
  refreshBrands,
  refreshDepartments,
  fetchDepartments,
  nonEmptyDepartmentCount,
  pageLinks,
  ratingFor,
  ratingLabel,
  salesFor,
  stockFor,
  available,
  resolveSubName,
} from "./discovery.js";
import { departments, departmentMap } from "./taxonomy.js";
import { fetchCatalogPage, apiBackoffRemainingMs, clearApiBackoff } from "./catalog.js";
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
};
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
/* Rotating hero headline (single slide — the headline and the
   product tiles rotate inside it, per the live AliExpress render).
   D-05 decided: single-slide hero like AE, rotating headline inside,
   no dots / prev-next arrows / slide counter. L18 F-9 OVERRIDES D-05
   (user-ordered Loop 18 fix): the audit found the static hero reads
   as a dead banner next to AE's rotating sale banners, so the hero
   now has dots + prev/next arrows and pauses on hover. The slides
   are still only the existing sale headlines — no new sale claims. */
let heroHeadlineIdx = 0;
let heroHeadlines = [];
let heroRotationPaused = false;
let heroHoverBound = false;
function buildHeroHeadlines() {
  const top = topDiscount();
  /* Loop 25 W1 (L24-W4-3, coupon system OFF 2026-12-03): the "Price
     cut with coupons" variant is gone — no coupon headline ever shows
     now. The rotation is the live top discount + the Big Sale line. */
  heroHeadlines =
    top > 0
      ? [t(`UP TO ${displayNumber(top)}% OFF >`, `${displayNumber(top)}% পর্যন্ত ছাড় >`), `${local("Big Sale — daily deals")} >`]
      : [`${local("Big Sale — daily deals")} >`];
  heroHeadlineIdx %= heroHeadlines.length;
}
let heroTileOffset = 0;
let heroRotationTimer = null;
/* Loop 1 W2: curated department-tile titles + categories only — the
   old third element held hardcoded legacy product IDs (s75, f39524, …)
   that do not exist in the live catalogue; renderDepartmentTiles now
   picks each tile's products from live data, so the dead IDs are gone. */
const departmentGroups = [
  ["Plug in with electronics", "tech"],
  ["Refresh your home", "home"],
  ["Shop shoes and apparel", "footwear"],
  ["Accessories & beauty", "accessories"],
];
/* Trending terms are only shown once the live API confirms them: each
   term is checked against GET /search/suggestions, and unverified terms
   (or a down/empty backend) leave the strip hidden. */
const TRENDING_TERMS = [
  "headphones",
  "sneakers",
  "watches",
  "handbags",
  "perfume",
  "laptop sleeve",
  "lipstick",
  "home décor",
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
   was filled but this map stayed empty, so every byIdOf reader outside
   the home strips (coupons, save buttons, cart lines, quick view, the
   cart +/- handler) resolved nothing until a renderHomeStrips /
   loadBuyAgain refresh happened to run. suite-data.js already exports
   the LIVE map (imported above; ensureCatalog() mutates it in place),
   and suite.js already reads it directly — this file now does the
   same, so every byIdOf call sees late hydration with no refresh. */
const byIdOf = (id) => byId.get(id);
/* Loop 13 W2: staleness marker for the derived sets below — the
   catalogue length buildCatalogDerived() last ran against. The old
   refreshCatalogDerived() used `byId.size` as its "derived data is
   stale" signal; with the live map that size is always current, so
   the derived sets (top sellers, best prices, catalogue coupons)
   would never rebuild after a late hydration. A length change is a
   sufficient signal here: ensureCatalog() only ever replaces the
   whole catalogue (empty -> N), never edits it in place. */
let derivedForCount = -1;
let topSellingIds = new Set();
let bestPriceIds = new Set();
/* Catalogue-derived coupons — built ONLY when the API
   catalogue is non-empty. The API wallet (logged-in) wins over this
   list whenever it has loaded; see displayCoupons(). */
let couponCodes = [];
/* GET /coupons wallet, normalised (null = not loaded / logged out).
   An empty array means the API wallet is genuinely empty. */
let walletCoupons = null;
/* Loop 15 Q2 (P1): active platform coupons from the PUBLIC endpoint
   (no auth) — the only coupon source a logged-out visitor has. The
   wallet API is auth-gated, so without this the Coupon Center told
   logged-out visitors "No coupons right now" while NOOKBF370/500
   were live. Null = not loaded yet. */
let publicCoupons = null;
let hasDealCards = false;
let hasDeptTiles = false;
let hasTrending = false;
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
/* Buy Again items from real order history (null = not loaded yet). */
let buyAgainItems = null;
const get = (id) => document.getElementById(id);
const price = (amount) => "৳" + displayNumber(amount);
/* Card labels (live AliExpress): "Top selling" = the 10 best-selling
   catalogue products by sold count; "Best price" = the cheapest
   product in its own department. Both are computed from catalogue
   data, not hardcoded. Rebuilt after the API catalogue loads. */
function buildCatalogDerived() {
  /* Loop 13 W2: byId is NOT built here any more — see the note above:
     suite-data's live map is the single source. This function still
     builds the sets that derive from `catalog` (top sellers, best
     prices, catalogue coupons). */
  derivedForCount = catalog.length;
  topSellingIds = new Set(
    [...catalog]
      .sort((a, b) => salesFor(b) - salesFor(a))
      .slice(0, 10)
      .map((item) => item.id),
  );
  bestPriceIds = new Set(
    Object.values(
      catalog.reduce((acc, item) => {
        if (!acc[item.category] || item.price < acc[item.category].price)
          acc[item.category] = item;
        return acc;
      }, {}),
    ).map((item) => item.id),
  );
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
      ${coupon.product ? `<small>${t(`on ${esc(productName)}`, `${esc(productName)} পণ্যে`)}</small>` : storeName ? `<small>${t(`at ${esc(storeName)}`, `${esc(storeName)} স্টোরে`)}</small>` : ""}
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
  el.innerHTML = `
    <header class="coupon-center-head">
      <h2>${local("Coupon Center")}</h2>
      <p>${local("Coupons are copy-code tiles — copy a code and enter it at checkout. You can stack up to 3 codes: at most one Platform coupon, one Store coupon and one Select coupon. The server refuses two codes from the same bucket.")}</p>
      <p><a href="/commerce.html?view=account&amp;tab=coupons">${local("Coupons in your wallet")} ›</a></p>
    </header>
    ${!coupons.length ? `<p class="empty">${local("No coupons right now — check back when stores add new codes.")}${loggedIn ? "" : " " + local("Sign in to see the coupons saved to your account.")}</p>` : `
    ${platform.length ? `<section aria-labelledby="cc-platform"><h3 id="cc-platform">${local("Platform coupons")}</h3><div class="coupon-tiles">${platform.map(couponTileHTML).join("")}</div></section>` : ""}
    ${select.length ? `<section aria-labelledby="cc-select"><h3 id="cc-select">${local("Select coupons")}</h3><div class="coupon-tiles">${select.map(couponTileHTML).join("")}</div></section>` : ""}
    <section aria-labelledby="cc-store"><h3 id="cc-store">${local("Store coupons")}</h3>
      ${!store.length ? `<p class="empty">${local("No store coupons right now.")}</p>` : `<div class="coupon-pills" role="group" aria-label="${local("Store coupon departments")}">${["all", ...storeDepts].map((key) => `<button type="button" class="coupon-pill" data-coupon-dept="${esc(key)}" aria-pressed="${couponCenterDept === key}">${key === "all" ? local("All") : esc(departmentLabel(departmentMap[key]?.name ?? key, departments.findIndex(([id]) => id === key)))}</button>`).join("")}</div>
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
const photo = (item, extra = "") =>
  !item || !image(item)
    ? noImageTile()
    : productImage(item, "", 'loading="lazy"');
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
const title = get("panel-title");
const compact = matchMedia("(max-width: 760px)");
let state = searchState(new URLSearchParams(location.search));
/* PK-C (S-02): the Choice toggle used to live only in the module
   variable choiceOnly, never in the URL. state.choice is the single
   source of truth now — the toggle writes it and commitResults()
   round-trips it; choiceOnly is kept in sync for the pre-filter
   option findResultsRemote() already merges from state. */
choiceOnly = state.choice;
const header = get("market-header");
const searchOptions = new Set([...Object.keys(departmentMap), "deals"]);
storefrontHeader(header, { home: true, department: state.category });
bindStorefrontHeader(header);
/* PK-H (#17): neutral skeleton cards fill the grid while the first
   catalogue fetch is in flight — replaced by real cards (or the
   honest empty state) in render(). */
get("product-grid").innerHTML = skeletonGridHTML(6);
get("product-grid").setAttribute("aria-busy", "true");
/* Loop 1 W2: hold the hero's product-tile slots with skeletons from
   the first paint — the first render() runs before the catalogue
   hydrates, so without this the hero's right side is a black void
   until the second render. renderHeroProducts replaces them. */
get("hero-product-tiles").innerHTML = heroSkeletonTilesHTML();
/* Loop 11 coordinator: hold the Recently-viewed strip from the first
   paint for returning users — renderHomeStrips() unhides it late (after
   the deals fetch), which pushed #catalogue down ~460px for returning
   users (fresh profiles measured 0-2px). Skeletons are replaced by real
   cards in renderHomeStrips(); fresh users (no recent ids) keep the
   section hidden, so no void. Edge case: if every recent id is stale
   (resolves to nothing), renderHomeStrips() hides the section again —
   a one-time collapse, only when all recent products are gone. */
/* Loop 13 W2: recently-viewed skeletons use the stored-height
   treatment from buy-again (see buyAgainSkeletonHtml below). The
   strip's skeletons are a FIXED 393px @1280 / 373px @390 (their span
   content — the .hub-row 490/510px rule does not apply here, this
   row is not a hub-row), but real cards grow with their content:
   measured this loop, a long-title discounted mix lands at 398px
   @390, so the skeleton -> card swap pushed #catalogue down 25px.
   Remember the tallest real card per viewport bucket so the next
   visit's skeletons are exactly that tall; the fixed 393/373 stays
   the fallback for a first-ever strip. */
function recentSkeletonHtml(count) {
  const stored = read("recentCardH", {});
  const h = stored[window.innerWidth <= 650 ? "s" : "l"];
  const style = typeof h === "number" && h >= 300 && h <= 700 ? ` style="height:${h}px"` : "";
  return Array.from({ length: count }, () => `<article class="strip-card strip-skeleton-card" aria-hidden="true"${style}><span class="skeleton skeleton-media"></span><span class="skeleton skeleton-line"></span><span class="skeleton skeleton-line short"></span><span class="skeleton skeleton-line price"></span><span class="skeleton skeleton-btn"></span></article>`).join("");
}
const earlyRecent = read("recent", []).filter(Boolean).slice(0, 10);
if (earlyRecent.length) {
  get("recently-viewed").hidden = false;
  get("recently-viewed-row").innerHTML = recentSkeletonHtml(earlyRecent.length);
}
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
/* Loop 12 W2: hold the Buy-again strip from the first paint for
   signed-in users who have ordered before — renderHomeStrips()
   unhides it late (after GET /orders + per-order details), which
   pushed #catalogue down ~530px for buyers with orders (measured
   Loop 12: 530–537px, EN+BN @1280+390; the strip is 566px @1280 /
   597px @390 with 490/510px cards). The flag is set by loadBuyAgain()
   only once it has SEEN non-empty order items, and cleared when it
   resolves empty or 401s — so users with no orders never get
   skeletons and never collapse. The very first visit after a first
   order still jumps once (no flag yet); every later visit is held.
   Loop 12 coordinator: skeleton height = last measured tallest real
   card for this viewport bucket (stored by renderHomeStrips in
   "buyagainCardH"), else the CSS 490/510 — the fixed height left a
   32px @1280 / 68px @390 residual when the strip's tallest card was
   shorter than 490px. */
function buyAgainSkeletonHtml() {
  const stored = read("buyagainCardH", {});
  const h = stored[window.innerWidth <= 650 ? "s" : "l"];
  const style = typeof h === "number" && h >= 300 && h <= 700 ? ` style="height:${h}px"` : "";
  return [0, 1, 2]
    .map(() => `<article class="strip-card strip-skeleton-card" aria-hidden="true"${style}><span class="skeleton skeleton-media"></span><span class="skeleton skeleton-line"></span><span class="skeleton skeleton-line short"></span><span class="skeleton skeleton-line price"></span><span class="skeleton skeleton-btn"></span></article>`)
    .join("");
}
if (loggedIn && read("buyagain", false)) {
  get("buy-again").hidden = false;
  get("buy-again-row").innerHTML = buyAgainSkeletonHtml();
}
const facets = get("search-facets");
const facetShell = get("facet-shell");
get("search").value = state.query;
get("deals-title").textContent = local("Today’s Deals");
/* Loop 15 Q2 (P2): the home page's STATIC copy (index.html) stayed
   English in bn mode — the hero, free-shipping line, SuperBuyer,
   section headings and the floating right rail are plain HTML, so
   translate them here at boot. Product names/prices stay English by
   design. Elements are guarded: a missing node just skips. */
function translateHomeStatic() {
  const setText = (sel, value) => { const el = document.querySelector(sel); if (el) el.textContent = value; };
  setText(".sale-hero-kicker", local("Big Sale"));
  setText(".hero-gift strong", local("Big Sale"));
  const shipStrip = get("hero-shipping-strip");
  if (shipStrip) {
    const first = shipStrip.querySelector("span:first-child");
    if (first) first.innerHTML = `<strong>${local("Free shipping")}</strong><span class="hero-shipping-threshold"> — ${local("On orders over ৳1,500")}</span>`;
    setText(".hero-shipping-more", `${local("Our promise")} ›`);
  }
  const choiceStrip = get("choice-strip");
  if (choiceStrip) {
    const free = choiceStrip.querySelector("span:nth-child(2)");
    if (free) free.innerHTML = `<strong>${local("Free shipping")}</strong> — ${local("On orders over ৳1,500")}`;
    setText(".choice-strip-more", `${local("Our promise")} ›`);
  }
  setText("#superbuyer-title", local("SuperBuyer"));
  document.querySelectorAll(".superbuyer-copy li").forEach((li, i) => {
    li.textContent = local(["Tax exemptions", "Express payment", "Financial support"][i] ?? li.textContent);
  });
  setText(".superbuyer-shop", local("Shop now"));
  document.querySelectorAll(".superbuyer-stats li span").forEach((span, i) => {
    span.textContent = local(["Products listed", "Departments", "Stores"][i] ?? span.textContent);
  });
  setText("#bulk-saver-title", local("Bulk Saver Hub"));
  setText("#buy-again-title", local("Buy again"));
  setText("#recently-viewed-title", local("Recently viewed"));
  setText("#trending-title", local("Popular searches"));
  setText("#more-load", local("Load more"));
  setText("#more-loading", local("Loading more…"));
  setText("#bulk-saver .section-head a", local("Shop wholesale"));
  setText("#buy-again .section-head a", local("View orders"));
  setText("#recently-viewed .section-head a", local("View all"));
  const railLabel = (sel, value, aria) => {
    const el = document.querySelector(sel);
    if (!el) return;
    /* The visible label is the button/link's LAST DIRECT-CHILD span —
       use :last-of-type, NOT :last-child: storefront.js appends a
       <b class="rail-cart-count"> badge to the Cart button, so the
       label span is no longer the last child and :last-child matched
       nothing (Loop 25 W1, L24-W4-4 — Cart stayed English in BN while
       the aria-label translated). :last-of-type still finds it. */
    const span = el.querySelector(":scope > span:last-of-type");
    if (span) span.textContent = value;
    if (aria) el.setAttribute("aria-label", aria);
  };
  railLabel('.floating-rail [data-panel="cart"]', local("Cart"), local("Open cart"));
  railLabel('.floating-rail a[aria-label="Account"]', local("Account"), local("Account"));
  railLabel('.floating-rail a[aria-label="Coupons"]', local("Coupons"), local("Coupons"));
  railLabel("#rail-feedback", local("Feedback"), local("Send feedback"));
  railLabel("#rail-close", local("Close"), local("Hide quick actions"));
  /* Loop 25 W1 (L24-W4-4, same BN rail gap): the Top buttons were
     never translated at all — same defect class as Cart. */
  railLabel("#rail-top", local("Top"), t("Back to top", "উপরে যান"));
  railLabel("#rail-reopen", local("Top"), t("Show quick actions", "দ্রুত অ্যাকশন দেখান"));
  /* Loop 25 W1 (L24-W4-4): the "TOP DEALS / SHOP NOW" left-edge tab
     was never translated — it is static HTML with no translation call. */
  setText("#left-ad strong", local("TOP DEALS"));
  setText("#left-ad a span", local("SHOP NOW"));
}
translateHomeStatic();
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
      `<button class="filter" type="button" data-category="${key}">${key === "all" ? local("All") : key === "deals" ? local("On sale") : departmentLabel(categories[key][0], departments.findIndex(([id]) => id === key))}</button>`,
  )
  .join("") +
  `<button class="filter filter-choice" type="button" id="choice-filter" aria-pressed="false">${local("Nook Choice")}</button>`;
const categoryUrl = (key) => "/?department=" + key + "#catalogue";
/* PK-B sale hero: rotating headline, and rotating product tiles fed
   by real catalogue items. On the empty DB the product tiles hide;
   the hero itself still shows the sale headline (no end-date line —
   L4-C P3). Coupon tiles removed 2026-12-03 (coupon system OFF). */
function heroProductPool() {
  const byDiscount = [...catalog]
    .filter((item) => stockFor(item) > 0)
    .sort((a, b) => (b.discount || 0) - (a.discount || 0));
  const top = byDiscount[0] ?? null;
  const gear = catalog.find((item) => item.category === "tech" && stockFor(item) > 0 && item !== top)
    ?? byDiscount[1] ?? null;
  return { top, gear, pool: byDiscount };
}
function heroTileHTML(item, label) {
  if (!item) return "";
  return `<a class="hero-product-tile" href="/commerce.html?view=product&id=${item.id}">
    <span class="hero-product-photo">${photo(item)}</span>
    <span class="hero-product-copy"><strong>${esc(label)}</strong><span>${price(item.price)}</span></span>
  </a>`;
}
/* Loop 1 W2: neutral skeleton tiles for the hero's product slots
   (market.css .hero-tile-skeleton) — seeded at boot and used by
   renderHeroProducts while the catalogue hydrates. */
function heroSkeletonTilesHTML() {
  return `<span class="hero-tile-skeleton" aria-hidden="true"></span><span class="hero-tile-skeleton" aria-hidden="true"></span>`;
}
function renderHeroProducts() {
  const { top, gear, pool } = heroProductPool();
  const tiles = get("hero-product-tiles");
  if (!top && !gear) {
    /* Loop 1 W2: while the catalogue is still hydrating, hold the two
       tile slots with neutral skeletons instead of leaving the hero's
       right side an empty black void; once hydration is confirmed
       (even an empty catalogue) the slots clear honestly. */
    tiles.innerHTML = catalogHydrated ? "" : heroSkeletonTilesHTML();
    return;
  }
  /* Rotate through the pool two at a time; with fewer than 3 products
     the tiles stay put and only the headline rotates. Negative offsets
     (prev-arrow) wrap the same way as forward ones. */
  const pick = (offset) => pool.length > 2 ? pool[((offset % pool.length) + pool.length) % pool.length] : null;
  const first = pick(heroTileOffset) ?? top;
  const second = pick(heroTileOffset + 1) ?? gear;
  /* Loop 1 W2: the second tile used to be hardcoded "Drive gear" no
     matter what product it showed — the #2-discount pick is any
     category, so a shoe wore a car-accessories label. Label it with
     the product's real department ("Footwear", "Electronics", …). */
  const secondLabel = second
    ? local(departmentMap[second.category]?.name ?? "More deals")
    : "";
  tiles.innerHTML = heroTileHTML(first, local("Top deals")) + heroTileHTML(second, secondLabel);
}
/* L18 F-9 + P3-6: the hero headline renders with its trailing ">"
   chevron wrapped together with the last word in a nowrap span, so
   at 390px the chevron can never wrap onto a line of its own. */
function heroHeadlineHTML(text) {
  const clean = String(text).replace(/\s*>\s*$/, "");
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length < 2) return esc(text);
  const tail = words.pop();
  return `${esc(words.join(" "))} <span class="hero-headline-tail">${esc(tail)} &gt;</span>`;
}
function renderHeroHeadline() {
  get("hero-headline-link").innerHTML = heroHeadlineHTML(heroHeadlines[heroHeadlineIdx]);
}
/* L18 F-9: dots + prev/next arrows for the rotating hero. Built once
   (renderHero runs on every render); dots rebuild only if the slide
   count changes. Manual navigation restarts the 6s timer. */
function ensureHeroControls() {
  const hero = get("sale-hero");
  if (!hero) return;
  let controls = hero.querySelector(".hero-controls");
  if (!controls) {
    controls = document.createElement("div");
    controls.className = "hero-controls";
    controls.innerHTML = `
      <button type="button" class="hero-prev" aria-label="${t("Previous sale banner", "আগের ছাড়ের ব্যানার")}">‹</button>
      <span class="hero-dots" role="tablist" aria-label="${t("Sale banners", "ছাড়ের ব্যানার")}"></span>
      <button type="button" class="hero-next" aria-label="${t("Next sale banner", "পরের ছাড়ের ব্যানার")}">›</button>`;
    hero.append(controls);
    controls.querySelector(".hero-prev").addEventListener("click", () => showHeroSlide(heroHeadlineIdx - 1));
    controls.querySelector(".hero-next").addEventListener("click", () => showHeroSlide(heroHeadlineIdx + 1));
    controls.querySelector(".hero-dots").addEventListener("click", (event) => {
      const dot = event.target.closest(".hero-dot");
      if (dot) showHeroSlide(Number(dot.dataset.slide));
    });
  }
  const dots = controls.querySelector(".hero-dots");
  if (dots.childElementCount !== heroHeadlines.length) {
    dots.innerHTML = heroHeadlines.map((_, i) => `<button type="button" class="hero-dot" role="tab" data-slide="${i}" aria-label="${t("Sale banner", "ছাড়ের ব্যানার")} ${displayNumber(i + 1)}"><span></span></button>`).join("");
  }
  dots.querySelectorAll(".hero-dot").forEach((dot, i) => {
    const current = i === heroHeadlineIdx;
    dot.setAttribute("aria-current", current ? "true" : "false");
    /* Loop 20 W1 (P3): role="tab" dots must carry aria-selected
       tracking the active slide (aria-current alone is not enough). */
    dot.setAttribute("aria-selected", current ? "true" : "false");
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
}
function showHeroSlide(index) {
  const count = heroHeadlines.length;
  if (!count) return;
  heroHeadlineIdx = ((index % count) + count) % count;
  /* Tile offset tracks the slide so a manual jump lands on the same
     product pair the auto-rotation would show for that slide. */
  heroTileOffset = heroHeadlineIdx * 2;
  renderHeroHeadline();
  renderHeroProducts();
  ensureHeroControls();
  restartHeroRotation();
}
function renderHero() {
  /* The static HTML headline is a no-JS fallback with no % claim;
     the live headline is always the computed figure (D-04). No sale
     end-date line: there is no campaign end date (L4-C P3). */
  buildHeroHeadlines();
  renderHeroHeadline();
  renderHeroProducts();
  ensureHeroControls();
  bindHeroHover();
}
function rotateHero(dir = 1) {
  showHeroSlide(heroHeadlineIdx + dir);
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
  if (heroRotationTimer || reducedMotion.matches || heroRotationPaused) return;
  heroRotationTimer = setInterval(() => {
    if (!document.hidden) rotateHero(1);
  }, 6000);
}
/* Department tiles resolve against the live API catalogue; pairs and
   whole tiles with no resolvable product are skipped, and with no
   tiles at all the section hides. */
/* Loop 1 W2: the old code resolved HARDCODED legacy product IDs
   (s75, f39524, …) that do not exist in the live UUID catalogue, so
   every pair resolved to nothing and the whole "Shop featured
   departments" section silently never rendered (measured h=0 on all
   4 home combos). Resolve from LIVE data instead: per curated
   department, the best-selling in-stock product of each of its first
   4 distinct subcategories, labelled with the sub's real display
   name. Titles stay curated; every product + label shown is real. */
function renderDepartmentTiles() {
  const tiles = departmentGroups
    .map(([tileTitle, category]) => {
      const seenSubs = new Set();
      const links = [...catalog]
        .filter((item) => item.category === category && stockFor(item) > 0)
        .sort((a, b) => salesFor(b) - salesFor(a))
        .filter((item) => {
          const sub = item.sub || "";
          if (seenSubs.has(sub)) return false;
          seenSubs.add(sub);
          return true;
        })
        .slice(0, 4)
        .map((item) => {
          const subName = resolveSubName(category, item.sub) || item.sub || "";
          return `<a href="/commerce.html?view=product&id=${item.id}"><span class="department-image">${photo(item)}</span><span>${esc(local(subName))}</span></a>`;
        })
        .join("");
      if (!links) return "";
      return `
  <article class="department-tile">
    <h2><a href="${categoryUrl(category)}">${local(tileTitle)}${visual("arrow-right")}</a></h2>
    <div>${links}</div>
    <a class="department-more" href="${categoryUrl(category)}">${local("Shop this department")}</a>
  </article>`;
    })
    .filter(Boolean)
    .join("");
  hasDeptTiles = Boolean(tiles);
  get("department-tiles").innerHTML = tiles;
}
/* L22-Y1 (P2): sold counts use the shared translated soldLabel from
   store-language.js ("266 sold" / "৫০০০+ বিক্রি") instead of a local
   hardcoded English one, so home cards translate in Bangla mode. */
/* "Ad" follows the same local seller-marketing rule the commerce
   cards use (suite.js isPromoted): only when a seller-marketing
   campaign exists for the active store — never invented. */
const isPromotedLocal = (item) =>
  read("seller-marketing", []).length > 0 && storeFor(item).id === read("seller-active-store", "urban");
/* Footer trending searches — each term is verified against live
   GET /search/suggestions, and only kept when the API returns a
   product or brand hit for it: a subcategory-only hit means the term
   finds no products, so it must not pose as a trending search. An
   empty or unreachable backend leaves the strip hidden. */
let trendingLoading = false;
async function renderTrendingChips() {
  if (trendingLoading) return;
  trendingLoading = true;
  let terms = [];
  try {
    const kept = await Promise.all(
      TRENDING_TERMS.map(async (term) => {
        try {
          const res = await api(`/api/v1/search/suggestions?q=${encodeURIComponent(term)}`, { auth: false });
          const list = Array.isArray(res) ? res : [];
          return list.some((hit) => hit.type === "product" || hit.type === "brand") ? term : null;
        } catch {
          return null;
        }
      }),
    );
    terms = kept.filter(Boolean);
  } catch {
    terms = [];
  }
  hasTrending = terms.length > 0;
  const chips = get("trending-chips");
  const showAll = () => {
    chips.innerHTML = terms
      .map((term) => `<a href="/?q=${encodeURIComponent(term)}#catalogue">${esc(term)}</a>`)
      .join(`<span class="pipe" aria-hidden="true">|</span>`);
  };
  if (terms.length > 5) {
    chips.innerHTML = terms
      .slice(0, 5)
      .map((term) => `<a href="/?q=${encodeURIComponent(term)}#catalogue">${esc(term)}</a>`)
      .join(`<span class="pipe" aria-hidden="true">|</span>`)
      + `<span class="pipe" aria-hidden="true">|</span><button type="button" class="text-button trending-more" id="trending-more">${local("Show more")}</button>`;
    get("trending-more").addEventListener("click", showAll);
  } else {
    showAll();
  }
  trendingLoading = false;
  await render();
}
/* G7 — Recently viewed strip, from the history suite.js already records
   (localStorage nook-market-recent, last 12 product views). UI-only
   state, so it stays local — but ids only resolve against the live API
   catalogue, so stale demo ids never render. */
function stripCard(item, action, tag) {
  const save = item.original > item.price ? item.original - item.price : 0;
  const stock = stockFor(item);
  /* F2-05: on a bundle item the bundle unit is the headline price (retail
     struck through) — the rail sells the bundle, not the retail price.
     The bundle unit comes from the API `bundle_unit_price` (via
     activeBundle), never the old `effective_price` field. */
  const bundle = activeBundle(item);
  const headline = bundle ? bundle.unit : item.price;
  return `<article class="strip-card">
    <a class="strip-photo" href="/commerce.html?view=product&id=${item.id}">${photo(item)}</a>
    ${tag ? `<span class="hub-tag">${esc(tag)}</span>` : ""}
    <h3><a href="/commerce.html?view=product&id=${item.id}">${esc(item.name)}</a></h3>
    <p class="strip-badges">${item.discount ? `<span class="offer">−${item.discount}%</span>` : ""}${item.discount >= 25 ? `<span class="superdeals-badge">${local("SuperDeals")}</span>` : superDealBadge(item)}${item.choice ? `<span class="choice-badge">Choice</span>` : ""}${item.coupon ? `<span class="coupons-eligible">Coupons eligible</span>` : ""}</p>
    <p class="strip-price"><span class="money sale">${price(headline)}</span>${bundle ? `<s>${price(item.price)}</s>` : save ? `<s>${price(item.original)}</s>` : ""}</p>
    ${save ? `<p class="save-line">Save ${price(save)}</p>` : ""}
    ${item.bundle ? `<p class="bundle-tag">Bundle: buy ${item.bundle.qty} for ${price(item.bundle.unit)} each</p>` : bundleTag(item)}
    ${item.seller && typeof item.rating !== "number" ? "" : `<p class="strip-rating"><span aria-hidden="true">${stars(ratingFor(item))}</span> ${ratingLabel(item)} · ${soldLabel(salesFor(item))}</p>`}
    ${item.choice ? `<p class="coins-note">Pay with coins at checkout</p>` : ""}
    ${item.freeShipping ? `<p class="ship-note">${local("Free shipping on orders over ৳1,500")}</p>` : ""}
    ${stock === 0 ? `<p class="urgency-line">Out of stock</p>` : isLowStock(stock) ? `<p class="urgency-line">${visual("lightning")} Only ${stock} left</p>` : ""}
    <p class="strip-actions"><button class="icon-button strip-save" type="button" data-save="${item.id}" aria-label="${t(`Save ${esc(item.name)}`, `${esc(item.name)} পছন্দের তালিকায় রাখুন`)}">${visual("heart")}</button><button class="icon-button strip-add" type="button" data-add="${item.id}" aria-label="${t(`Add ${esc(item.name)} to cart`, `${esc(item.name)} কার্টে যোগ করুন`)}">${visual("shopping-cart-simple")}</button></p>
    ${action === "buy-again"
      ? `<button type="button" class="solid strip-buy" data-add="${item.id}">Buy again</button>`
      : ""}
  </article>`;
}
/* PK-B "Today's deals" rails — two card anatomies, not one shared card:
   Bundle cards carry stars + sold and NO -% badge; SuperDeals cards
   carry the red -% badge and NO stars/sold, with a bold BLACK price.
   Both open the PDP in a new tab. */
function bundleCard(item) {
  const bundle = activeBundle(item);
  const headline = bundle ? bundle.unit : item.price;
  return `<article class="rail-card bundle-card">
    <a class="rail-photo" href="/commerce.html?view=product&id=${item.id}" target="_blank" rel="noopener">${photo(item)}</a>
    <h3><a href="/commerce.html?view=product&id=${item.id}" target="_blank" rel="noopener">${esc(item.name)}</a></h3>
    <p class="rail-price"><span class="money sale">${price(headline)}</span><span class="per-unit">/pc</span>${headline < item.price ? `<s>${price(item.price)}</s>` : item.original > item.price ? `<s>${price(item.original)}</s>` : ""}</p>
    ${item.seller && typeof item.rating !== "number" ? "" : `<p class="rail-rating"><span aria-hidden="true">${stars(ratingFor(item))}</span> ${ratingLabel(item)} · ${soldLabel(salesFor(item))}</p>`}
  </article>`;
}
function superDealCard(item) {
  return `<article class="rail-card superdeal-card">
    <a class="rail-photo" href="/commerce.html?view=product&id=${item.id}" target="_blank" rel="noopener">${photo(item)}</a>
    <h3><a href="/commerce.html?view=product&id=${item.id}" target="_blank" rel="noopener">${esc(item.name)}</a></h3>
    <p class="rail-price"><span class="money rail-price-black">${price(item.price)}</span>${item.original > item.price ? `<s>${price(item.original)}</s>` : ""}${item.discount ? `<span class="offer rail-offer">−${item.discount}%</span>` : ""}</p>
  </article>`;
}
function railHTML(id, pill, sub, items, cardFn, viewAllHref) {
  return `<div class="rail-head"><h3><span class="rail-pill">${esc(pill)}</span> <span class="rail-sub">${esc(sub)}</span></h3><a class="text-button" href="${viewAllHref}">${local("View all")}</a></div>
  <div class="rail-body">
    <button type="button" class="rail-arrow rail-prev" data-rail-prev aria-label="${t(`Previous ${esc(pill)}`, `আগের ${esc(pill)}`)}">‹</button>
    <div class="rail-track">${items.map(cardFn).join("")}</div>
    <button type="button" class="rail-arrow rail-next" data-rail-next aria-label="${t(`Next ${esc(pill)}`, `পরের ${esc(pill)}`)}">›</button>
  </div>`;
}
/* "Today's deals": Bundle deals (3 visible, loop) + SuperDeals
   (3 visible, loop). Both rail subtitles are computed from live
   catalogue data (D-04): the SuperDeals figure is the top discount,
   the Bundle figure is the cheapest bundle unit price. Empty DB: both
   rails hide and the section hides with them — no broken grid. */
async function renderTodayDeals() {
  const bundles = catalog.filter((item) => (item.bundle || bundleFor(item)) && stockFor(item) > 0);
  const supers = catalog.filter((item) => item.discount >= 25 && stockFor(item) > 0);
  /* Loop 4, F4 — "Under ৳500" bargain rail (Dollar Express
     equivalent): server-filtered (GET /products?max_price=499,
     best-selling first), never hardcoded products. */
  const bargain = await loadBargainRail();
  hasDealCards = bundles.length > 0 || supers.length > 0 || bargain.length > 0;
  const bundleUnits = bundles
    .map((item) => activeBundle(item)?.unit ?? item.bundle?.unit)
    .filter((unit) => Number.isFinite(unit));
  const bundleSub = bundleUnits.length
    ? t(`3 from ${price(Math.min(...bundleUnits))} each`, `${price(Math.min(...bundleUnits))} করে ৩টি কিনুন`)
    : t("Buy 3 or more, save on each", "৩টি বা বেশি কিনলে প্রতিটিতে সাশ্রয় করুন");
  get("bundle-rail").innerHTML = bundles.length
    ? railHTML("bundle-rail", local("Bundle deals"), bundleSub, bundles, bundleCard, "/?department=deals#catalogue")
    : "";
  get("superdeals-rail").innerHTML = supers.length
    ? railHTML("superdeals-rail", local("SuperDeals"), t(`Up to ${displayNumber(topDiscount())}% off`, `${displayNumber(topDiscount())}% পর্যন্ত ছাড়`), supers, superDealCard, "/?department=deals#catalogue")
    : "";
  get("bargain-rail").innerHTML = bargain.length
    ? railHTML("bargain-rail", local("Under ৳500"), local("Bargain finds under ৳500"), bargain, superDealCard, "/?max=499#catalogue")
    : "";
  /* Loop 7 I3: an empty rail still occupies layout height (the empty
     bundle rail measured ~288px tall) — hide a rail outright when it
     has no cards. 0 of 728 products carry a bundle, so the bundle
     rail hides; the other two hide the same way when empty. */
  get("bundle-rail").hidden = !bundles.length;
  get("superdeals-rail").hidden = !supers.length;
  get("bargain-rail").hidden = !bargain.length;
}
/* Loop 4, F4 — "Under ৳500" bargain rail data: one server-filtered
   fetch per page load (GET /products?max_price=499&per_page=12,
   best-selling first) through the shared fetchCatalogPage, so the
   items are the live catalogue in the normalised card shape. The
   extra price < 500 guard means a server slip can never put a
   ৳500+ item in an "Under ৳500" rail. A failed fetch hides the rail
   like the other deal rails — never invented content. */
let bargainItems = null, bargainLoading = null;
async function loadBargainRail() {
  if (bargainItems !== null) return bargainItems;
  if (bargainLoading) return bargainLoading;
  bargainLoading = (async () => {
    const page = await fetchCatalogPage({ max_price: 499, per_page: 12, sort: "orders" });
    bargainItems = page.ok ? page.items.filter((item) => item.price < 500) : [];
    return bargainItems;
  })().catch(() => {
    bargainItems = [];
    return bargainItems;
  });
  return bargainLoading;
}
/* Buy Again loads once from REAL order history (GET /orders, then
   GET /orders/:id for line items — the list carries no items). Only
   non-cancelled orders, only items still available. Logged out or no
   orders: the row hides — no fake data, ever. */
let buyAgainLoading = null;
async function loadBuyAgain() {
  if (buyAgainItems !== null) return buyAgainItems;
  if (buyAgainLoading) return buyAgainLoading;
  buyAgainLoading = (async () => {
    if (!loggedIn) {
      buyAgainItems = [];
      return buyAgainItems;
    }
    /* Loop 12 W2: order-item ids only resolve against the hydrated
       catalogue — the first call used to race ensureCatalog() and
       cache a PARTIAL list (measured Loop 12: 1 of 3 orders' items
       on one run, 2 of 3 on the next; the strip showed 1–2 cards at
       random). Await the shared hydration first. If the catalogue
       still isn't loaded (API down), do NOT cache the empty result —
       leave buyAgainItems null so a later render retries instead of
       deciding "no orders" on a failed fetch. NOTE: buyAgainItems is
       assigned ONLY at the end — the old code set [] up front, so a
       render landing mid-load saw a decisive-looking [] and hid the
       section, collapsing the held skeletons (~566px dip measured
       Loop 12 verify) until the load's .then re-rendered. */
    await ensureCatalog();
    if (!isCatalogLoaded()) {
      return buyAgainItems;
    }
    /* Loop 13 W2: the catalogue just proved the API is up — clear
       any stale catalog.js back-off from the earlier failure, so the
       renders this load triggers fetch for real instead of erroring
       once more behind a dead back-off. */
    clearApiBackoff();
    /* Loop 13 W2: refresh the derived sets — after a late hydration
       they still describe the boot-time (empty) catalogue. byId
       itself is live now (suite-data's map), but top sellers / best
       prices / catalogue coupons are not. */
    refreshCatalogDerived();
    let items = [];
    let page;
    try {
      page = await getOrders({ per_page: 20 });
    } catch (err) {
      if (err?.status === 401) {
        loggedIn = false;
        write("buyagain", false);
      }
      buyAgainItems = [];
      return buyAgainItems;
    }
    const orders = Array.isArray(page) ? page : (page?.items ?? []);
    const candidates = orders.filter((order) => order.status !== "cancelled").slice(0, 5);
    for (const order of candidates) {
      let detail;
      try {
        detail = await getOrder(order.id);
      } catch {
        continue;
      }
      for (const line of detail?.items ?? []) {
        const item = byIdOf(line.product_id);
        if (item && available(item) && !items.some((x) => x.id === item.id))
          items.push(item);
      }
      if (items.length >= 10) break;
    }
    /* Loop 12 W2: remember that this user HAS order items, so the
       next visit can hold the strip from the first paint (parse-time
       script + boot seeding above). Written false when a later load
       resolves empty (orders cancelled/deleted or items gone) — a
       user with no orders never carries the flag, so the strip never
       reserves space for them and never collapses. */
    buyAgainItems = items;
    write("buyagain", buyAgainItems.length > 0);
    return buyAgainItems;
  })();
  try {
    return await buyAgainLoading;
  } finally {
    buyAgainLoading = null;
  }
}
function renderHomeStrips() {
  const storedIds = read("recent", []).filter(Boolean);
  const recentSection = get("recently-viewed");
  /* Loop 11 coordinator: while the catalogue has not hydrated yet, `recent`
     resolves to [] even for users WITH recent items — hiding here would
     collapse the strip the parse-time script in index.html (and the boot
     seeding) just held open, re-introducing the ~460px jump. Hold the
     skeletons until ensureCatalog() finishes; a later render() then decides
     honestly (all-stale ids still hide it). If the API is down, the
     catalogue retry in ensureCatalog() is what unblocks this. */
  if (!isCatalogLoaded() && get("recently-viewed-row").querySelector(".strip-skeleton-card")) {
    /* Loop 12 W2: kick the hydration retry — nothing else retries it.
       Verified Loop 12: after a boot-time outage, "Try again" healed
       the grid (default view's findResultsRemote never awaits
       ensureCatalog) but the skeletons stuck for 30s+ with no
       interaction, and stayed stuck 20s after the click. Re-render
       ONLY if the retry actually hydrates, so a still-down API
       cannot loop renders; each user render kicks at most one fresh
       attempt (ensureCatalog shares one in-flight request). */
    void ensureCatalog().then(() => {
      /* Loop 13 W2: the catalogue just proved the API is up — clear
         any stale catalog.js back-off, so this render fetches for
         real instead of erroring once more behind a dead back-off. */
      if (isCatalogLoaded()) clearApiBackoff();
      if (isCatalogLoaded()) render();
    });
    /* hold skeletons; fall through to buy-again below */
  } else {
    /* Loop 12 W2 (reworked Loop 13 W2): refresh the derived sets
       BEFORE resolving — after a late hydration they still describe
       the boot-time (empty) catalogue. byId itself is live now, but
       the prune below must not run against stale derived state. */
    refreshCatalogDerived();
    const recent = storedIds
      .map((id) => byIdOf(id))
      .filter(Boolean)
      .slice(0, 10);
    /* Loop 12 W2: prune ids the live catalogue no longer resolves, so
       the NEXT visit seeds only resolvable ids instead of collapsing
       again (measured: all-stale ids collapse ~454–465px on EVERY
       visit until pruned). Only when the catalogue HAS loaded: an
       unhydrated byId resolves nothing and would wipe the list. The
       collapse itself still happens once — the visit where the
       products are discovered gone — no signal exists before
       hydration. Writes at most once per stale set. */
    if (isCatalogLoaded()) {
      const resolvedIds = storedIds
        .map((id) => byIdOf(id))
        .filter(Boolean)
        .map((item) => item.id);
      if (resolvedIds.length !== storedIds.length) write("recent", resolvedIds);
    }
    recentSection.hidden = !recent.length;
    if (recent.length) {
      get("recently-viewed-row").innerHTML = recent
        .map((item) => stripCard(item))
        .join("");
      /* Loop 13 W2: remember the tallest real card per viewport
         bucket so the next visit's skeletons are exactly that tall
         (same treatment as buy-again). A changed recent set
         re-measures once, then holds again. */
      const recentRow = get("recently-viewed-row");
      const tallestRecentCard = Math.max(0, ...[...recentRow.querySelectorAll(".strip-card")].map((c) => c.offsetHeight));
      if (tallestRecentCard >= 300 && tallestRecentCard <= 700) {
        const bucket = window.innerWidth <= 650 ? "s" : "l";
        const storedCardH = read("recentCardH", {});
        if (storedCardH[bucket] !== tallestRecentCard) write("recentCardH", { ...storedCardH, [bucket]: tallestRecentCard });
      }
    }
  }
  const buySection = get("buy-again");
  if (buyAgainItems === null) {
    /* Loop 12 W2: the load re-renders only on a DECISIVE result
       (non-null: loaded, logged-out, or 401/empty). A still-down
       catalogue leaves buyAgainItems null and does NOT re-render —
       otherwise search-up/catalog-down would loop a failed
       /products fetch + render forever. The skeletons (flagged
       buyers only) simply hold until the next render retries. */
    if (get("buy-again-row").querySelector(".strip-skeleton-card")) {
      /* hold skeletons; the load awaits the shared hydration */
      loadBuyAgain().then(() => {
        if (buyAgainItems !== null) render();
      });
    } else {
      buySection.hidden = true;
      loadBuyAgain().then(() => {
        if (buyAgainItems !== null) render();
      });
    }
    return;
  }
  buySection.hidden = !buyAgainItems.length;
  if (buyAgainItems.length) {
    get("buy-again-row").innerHTML = buyAgainItems
      .slice(0, 3)
      .map((item, index) => stripCard(item, "buy-again", index === 0 ? "Similar items" : "Popular picks"))
      .join("");
    /* Loop 12 coordinator: skeleton cards are a fixed 490/510px, but real
       buy-again cards span 460–490px by product mix — a Spykar-tallest
       strip lands 32px shorter @1280 (68px @390), so the held visit
       still jumped (measured by the coordinator's own verify: 31.9px
       EN 1280, 67.9px BN 390, 3-card strip). Remember the tallest real
       card per viewport bucket so the next visit's skeletons are
       exactly that tall; the CSS 490/510 stays the fallback for a
       first-ever strip. A changed order set re-measures once, then
       holds again. */
    const buyRow = get("buy-again-row");
    const tallestBuyCard = Math.max(0, ...[...buyRow.querySelectorAll(".strip-card")].map((c) => c.offsetHeight));
    if (tallestBuyCard >= 300 && tallestBuyCard <= 700) {
      const bucket = window.innerWidth <= 650 ? "s" : "l";
      const storedCardH = read("buyagainCardH", {});
      if (storedCardH[bucket] !== tallestBuyCard) write("buyagainCardH", { ...storedCardH, [bucket]: tallestBuyCard });
    }
  }
  /* Bulk Saver Hub: white card, 3 products, price + old price only. */
  const bulkItems = catalog.filter((item) => (item.bundle || bundleFor(item)) && stockFor(item) > 0).slice(0, 3);
  const bulkSection = get("bulk-saver");
  bulkSection.hidden = !bulkItems.length;
  if (bulkItems.length)
    get("bulk-saver-row").innerHTML = bulkItems.map((item) => {
      const bundle = activeBundle(item);
      const headline = bundle ? bundle.unit : item.price;
      return `<article class="hub-item">
    <a class="hub-photo" href="/commerce.html?view=product&id=${item.id}">${photo(item)}</a>
    <h3><a href="/commerce.html?view=product&id=${item.id}">${esc(item.name)}</a></h3>
    <p class="hub-price"><span class="money">${price(headline)}</span>${item.original > item.price ? `<s>${price(item.original)}</s>` : ""}</p>
  </article>`;
    }).join("");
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
          : departmentLabel(departmentMap[key]?.name ?? key, departments.findIndex(([id]) => id === key));
      return `<button type="button" class="deal-pill" data-deal-dept="${key}" aria-pressed="${dealDept === key}">${esc(name)}</button>`;
    })
    .join("");
}
function renderDealsView() {
  const view = get("deals-view");
  const isDeals = state.category === "deals";
  view.hidden = !isDeals;
  if (!isDeals) return;
  const deals = catalog.filter((item) => item.discount >= 25 && stockFor(item) > 0);
  const shown = dealDept === "all" ? deals : deals.filter((item) => item.category === dealDept);
  const bundles = catalog.filter((item) => item.bundle || bundleFor(item));
  const coupons = displayCoupons().slice(0, 6);
  if (!deals.length && !bundles.length && !coupons.length) {
    view.innerHTML = `<p class="empty">No deals yet.</p>`;
    return;
  }
  const top = topDiscount();
  view.innerHTML = `
    ${deals.length ? `<header class="superdeals-head">
      <h2 id="deals-view-title">${visual("lightning")} ${local("SuperDeals")} <span>— ${t(`Up to ${displayNumber(top)}% off`, `${displayNumber(top)}% পর্যন্ত ছাড়`)}</span></h2>
      <p class="superdeals-sub">${local("Limited-time deals")}</p>
    </header>` : ""}
    ${coupons.length ? `<div class="coupon-carousel" aria-label="${local("Deal coupons")}">
      ${coupons.map((coupon) => `<span class="coupon-chip"><code>${esc(coupon.code)}</code> ${coupon.off ? t(`${price(coupon.off)} OFF`, `${price(coupon.off)} ছাড়`) : pctOffLabel(coupon.percent)}${coupon.product ? t(` · on ${esc(coupon.productName)}`, ` · ${esc(coupon.productName)} পণ্যে`) : coupon.store ? t(` · at ${esc(displayStoreName(coupon.storeName ?? coupon.store))}`, ` · ${esc(displayStoreName(coupon.storeName ?? coupon.store))} স্টোরে`) : coupon.min ? t(` · over ${price(coupon.min)}`, ` · ${price(coupon.min)}-এর বেশি অর্ডারে`) : coupon.cap ? t(` · max ${price(coupon.cap)} off`, ` · সর্বোচ্চ ${price(coupon.cap)} ছাড়`) : ""}${coupon.expires_at ? t(` · Valid until ${esc(String(coupon.expires_at).slice(0, 10))}`, ` · ${esc(String(coupon.expires_at).slice(0, 10))} পর্যন্ত বৈধ`) : ""} <button type="button" data-copy="${esc(coupon.code)}">${local("Copy")}</button></span>`).join("")}
    </div>
    <p class="coupon-center-link"><a href="/?view=coupons#catalogue">${local("See all coupons in the Coupon Center")} ›</a></p>` : ""}
    ${deals.length ? `<div class="deal-pills" role="group" aria-label="${local("Deal categories")}">${dealPills()}</div>
    <h3 class="deals-subhead">${local("Today's deals")}</h3>
    <div class="rail"><div class="rail-body">
      <button type="button" class="rail-arrow rail-prev" data-rail-prev aria-label="${local("Previous deals")}">‹</button>
      <div class="rail-track deals-carousel">${shown.map((item) => superDealCard(item)).join("") || `<p class="empty">No deals in this category right now.</p>`}</div>
      <button type="button" class="rail-arrow rail-next" data-rail-next aria-label="${local("Next deals")}">›</button>
    </div></div>` : ""}
    ${bundles.length ? `<h3 class="deals-subhead">${local("Bundle deals")}</h3><div class="rail"><div class="rail-body">
      <button type="button" class="rail-arrow rail-prev" data-rail-prev aria-label="${local("Previous bundle deals")}">‹</button>
      <div class="rail-track deals-carousel">${bundles.map((item) => bundleCard(item)).join("")}</div>
      <button type="button" class="rail-arrow rail-next" data-rail-next aria-label="${local("Next bundle deals")}">›</button>
    </div></div>` : ""}`;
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
function couponLine(item) {
  if (!item.coupon) return "";
  const coupon = item.coupon;
  const deal = coupon.percent
    ? pctOffLabel(coupon.percent)
    : coupon.off
      ? t(`${price(coupon.off)} off`, `${price(coupon.off)} ছাড়`)
      : "";
  const scope = coupon.min ? t(` on ${price(coupon.min)}`, ` ${price(coupon.min)}-এর বেশি অর্ডারে`) : "";
  return `<p class="coupon-line">${deal}${scope} · ${t("Code: ", "কোড: ")}${esc(coupon.code)}</p>`;
}
function extraLine(item, stock) {
  if (topSellingIds.has(item.id)) return "Top selling on Nook";
  if (bestPriceIds.has(item.id)) return "Best price in similar deals";
  if (item.bundle || bundleFor(item)) return "Bundle deals";
  if (isLowStock(stock)) return `Early bird deal, only ${stock} left`;
  return "";
}
function productCardHTML(item) {
  /* G2: "save ৳X" (old − current) + explicit discount % badge. Card
     labels: "Top selling" / "Best price", coins-off note, savings note,
     flame "Only X left" urgency on low-stock deal cards. */
  const save = item.discount && item.original > item.price ? item.original - item.price : 0;
  const stock = stockFor(item);
  /* F2-09: the shared low-stock rule (stock ≤ 5, regardless of
     discount) — same as stripCard. F2-02: sold-out cards say so. */
  const lowStock = isLowStock(stock);
  const extra = extraLine(item, stock);
  return `
    <article class="product-card">
      <div class="product-visual">
        <button class="product-photo" type="button" data-product="${item.id}" aria-label="${t(`View ${esc(item.name)}`, `${esc(item.name)} দেখুন`)}">${photo(item)}</button>
        <span class="card-badges">${isSaleLive() && item.discount > 0 ? `<span class="bf-tag">${local("Sale")}</span>` : ""}${item.discount ? `<span class="offer">−${item.discount}%</span>` : ""}${item.choice ? `<span class="choice-badge">Choice</span>` : ""}${item.discount >= 25 ? `<span class="superdeals-badge">${local("SuperDeals")}</span>` : superDealBadge(item)}${topSellingIds.has(item.id) ? `<span class="card-label">Top selling</span>` : ""}${bestPriceIds.has(item.id) ? `<span class="card-label">Best price</span>` : ""}</span>
        ${isPromotedLocal(item) ? `<span class="ad-label">Ad</span>` : ""}
        <button class="icon-button save" type="button" data-save="${item.id}">${visual("heart")}</button>
        ${!state.bulk && available(item) ? `<button class="icon-button card-cart" type="button" data-add="${item.id}" aria-label="${t(`Add ${esc(item.name)} to cart`, `${esc(item.name)} কার্টে যোগ করুন`)}">${visual("shopping-cart-simple")}</button>` : ""}
        <span class="card-hover"><button type="button" class="preview-btn" data-preview="${item.id}">${local("See preview")}</button><a class="similar-btn" href="${categoryUrl(item.category)}">${local("Similar items")}</a></span>
      </div>
      <div class="product-info"><p class="product-category">${esc(departmentLabel(categories[item.category]?.[0] || departmentMap[item.category]?.name || "Other", departments.findIndex(([id]) => id === item.category)))}</p>
        <h3><button class="product-title" type="button" data-product="${item.id}">${esc(item.name)}</button></h3>
        <p class="listing-rating">${item.seller && typeof item.rating !== "number" ? local("New listing") : `<span aria-hidden="true">${stars(ratingFor(item))}</span> ${ratingLabel(item)} · ${soldLabel(salesFor(item))}`}</p>
        <div class="product-bottom"><span class="money${item.discount ? " sale" : ""}">${price(state.bulk ? bulkUnitPrice(item, 20) : item.price)}</span>${state.bulk ? `<span class="product-bulk-label">${t("/ unit · MOQ 20", "/ পণ্য · ন্যূনতম ২০টি")}</span>` : item.discount ? `<s class="old-price">${price(item.original)}</s>` : ""}</div>
        ${!state.bulk && save ? `<p class="save-line">Save ${price(save)}${item.coupon ? ` · ${item.coupon.percent ? item.coupon.percent + "% off" : "Save " + price(item.coupon.off)} with ${esc(item.coupon.code)}` : ""}</p>` : ""}
        ${couponLine(item)}
        ${extra ? `<p class="extra-line">${esc(extra)}</p>` : ""}
        ${item.choice ? `<p class="coins-note">Pay with coins at checkout</p>` : ""}
        ${item.freeShipping ? `<p class="ship-note">${local("Free shipping on orders over ৳1,500")}</p>` : ""}
        ${stock === 0 ? `<p class="urgency-line">Out of stock</p>` : lowStock ? `<p class="urgency-line">${visual("lightning")} Only ${stock} left</p>` : ""}
        <p class="listing-seller">${t("Sold by", "বিক্রেতা")} <a href="/commerce.html?view=store&id=${esc(storeFor(item).id)}">${esc(storeFor(item).name)}</a></p>
        ${state.bulk || !available(item) ? `<button class="result-action${state.bulk ? " result-bulk" : ""}" type="button" ${state.bulk
          ? `data-product="${item.id}">${local("See wholesale pricing")}`
          : `data-product="${item.id}">${local("Check availability")}`}</button>` : ""}
      </div>
    </article>`;
}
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
function hideMoreLoad() { get("more-load").hidden = true; }
function showMoreLoad() { get("more-load").hidden = false; }
function stopFeed() {
  if (feedObserver) feedObserver.disconnect();
  get("more-sentinel").hidden = true;
  get("more-loading").hidden = true;
  hideMoreLoad();
}
async function loadMoreFeed(manual = false) {
  if (feedLoading || feedPage >= feedPages) return;
  if (feedCapped && !manual) return;
  feedLoading = true;
  get("more-loading").hidden = false;
  try {
    const res = await findResultsRemote({ ...state, page: feedPage + 1 }, storeFor, { choiceOnly, dealDept });
    feedPage += 1;
    if (res.rows.length) {
      get("product-grid").insertAdjacentHTML("beforeend", res.rows.map(productCardHTML).join(""));
      markSaved();
      /* Loop 6 (H3): the feed appends cards without re-running render(),
         so the "1–18 of N results" line went stale the moment page 2
         landed. Keep it honest about how many cards are actually shown. */
      const shown = get("product-grid").querySelectorAll(".product-card").length;
      get("result-count").textContent = res.total === 1
        ? t("1 result", "১টি ফলাফল")
        : t(`1–${shown} of ${res.total} results`, `${displayNumber(res.total)}টি ফলাফলের মধ্যে ১–${displayNumber(shown)}`);
    }
    if (feedPage >= feedPages || !res.rows.length) stopFeed();
    else if (!manual && feedPage >= FEED_AUTO_CAP_PAGES) {
      /* Auto-append cap reached with more pages left: stop the
         sentinel and hand control to the Load more button. */
      feedCapped = true;
      stopFeed();
      showMoreLoad();
    } else if (manual) showMoreLoad();
  } catch {
    stopFeed();
  } finally {
    feedLoading = false;
    get("more-loading").hidden = true;
  }
}
function startFeed(pages) {
  feedPage = 1;
  feedPages = pages;
  feedCapped = false;
  hideMoreLoad();
  if (pages <= 1) {
    stopFeed();
    return;
  }
  get("more-sentinel").hidden = false;
  if (!feedObserver) {
    feedObserver = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadMoreFeed();
    }, { rootMargin: "400px" });
  }
  feedObserver.disconnect();
  feedObserver.observe(get("more-sentinel"));
}
/* Loop 7 I3: after the auto-append cap, one manual page per click.
   The button stays until the last page lands (loadMoreFeed re-shows
   it after a manual page when more pages remain). */
get("more-load").addEventListener("click", () => {
  feedCapped = false;
  hideMoreLoad();
  loadMoreFeed(true);
});
let renderSeq = 0;
function showCatalogError(grid, restoreRetryFocus = false) {
  grid.innerHTML = `<div class="empty" role="alert"><p>${t("Couldn't load products. Check your connection and try again.", "পণ্য লোড করা যায়নি। আপনার সংযোগ পরীক্ষা করে আবার চেষ্টা করুন।")}</p><button type="button" class="text-button" data-retry-products>${t("Try again", "আবার চেষ্টা করুন")}</button></div>`;
  grid.removeAttribute("aria-busy");
  /* Loop 13 W2: arm the auto-heal poller — a grid error with no
     retry running is exactly the stuck state the poller exists for. */
  scheduleCatalogHeal();
  if (restoreRetryFocus)
    grid.querySelector("[data-retry-products]")?.focus({ preventScroll: true });
}
async function render() {
  const seq = ++renderSeq;
  const restoreRetryFocus = document.activeElement?.matches("[data-retry-products]") ?? false;
  /* PK-H (#17): skeletons replace the previous results while the new
     fetch runs (filter change, sort, paging) — never stale cards
     presented as fresh, never fake content. */
  const grid = get("product-grid");
  grid.innerHTML = skeletonGridHTML(6);
  grid.setAttribute("aria-busy", "true");
  let fetched;
  try {
    fetched = await findResultsRemote(state, storeFor, { choiceOnly, dealDept });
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
  /* Loop 2 W4: apiCatalogEmpty is the LOCAL hydration flag — it stays
     true until ensureCatalog() finishes, even though the server-side
     search above already returned real results. Hiding the facet on it
     collapsed the sidebar mid-load and the results grid jumped into
     the 215px sidebar column for 2–3 painted frames (rAF-proven).
     The server total is the live truth: results exist ⇒ catalogue
     exists. Hide the facet / show "No products yet." only when BOTH
     agree the catalogue is empty. */
  const catalogEmpty = apiCatalogEmpty && total === 0;
  const { query, category, sub } = state;
  get("search").value = query;
  get("sort").value = state.order;
  const isBrowse = Boolean(query || category !== "all" || state.order !== "featured" ||
    state.page > 1 || state.min !== "" || state.max !== "" || state.brand || state.seller ||
    state.rating || state.deal || state.freeship || state.choice || state.stock || state.bulk);
  const isDealsView = category === "deals";
  /* PK-F-B: Coupon Center (?view=coupons) — its own page over the
     homepage shell. It is NOT a department (discovery.js searchState
     only accepts known departments + "deals"), so the route is read
     straight from the URL here, fresh on every render (back/forward
     included). Hero, strips and home sections hide like a browse
     view, and the catalogue grid below stays hidden. */
  const isCouponsView = new URLSearchParams(location.search).get("view") === "coupons";
  get("sale-hero").hidden = isBrowse || isCouponsView;
  get("hero-shipping-strip").hidden = isBrowse || isCouponsView;
  get("superbuyer").hidden = isBrowse || isCouponsView;
  get("saver-row").hidden = isBrowse || isCouponsView;
  renderHero();
  startHeroRotation();
  await renderTodayDeals();
  get("deals").hidden = isBrowse || isCouponsView || !hasDealCards;
  get("department-tiles").hidden = isBrowse || isCouponsView || !hasDeptTiles;
  renderDealsView();
  renderCouponCenterView(isCouponsView);
  applyStaticLabels(document);
  get("catalogue").hidden = isCouponsView;
  /* Reduced footer variant on SuperDeals-type pages (homepage footer
     only — the commerce footer lives in commerce.html, PK-F's file). */
  document.body.classList.toggle("reduced-footer", isDealsView);
  if (isBrowse || isCouponsView) {
    get("recently-viewed").hidden = true;
    get("buy-again").hidden = true;
    get("bulk-saver").hidden = true;
  } else {
    renderHomeStrips();
  }
  document.querySelector(".trending-searches").hidden = isBrowse || isCouponsView || !hasTrending;
  /* No catalogue, no filters: the facet form lists demo-only values
     from discovery.js, so it hides with the empty state. Loop 2 W4:
     use catalogEmpty (live server total), not the stale hydration
     flag — see above. */
  facetShell.hidden = catalogEmpty;
  const choiceFilter = get("choice-filter");
  if (choiceFilter) choiceFilter.setAttribute("aria-pressed", String(state.choice));
  get("search-department").value = searchOptions.has(category) ? category : "all";
  document.body.classList.toggle("search-view", isBrowse || isCouponsView);
  /* PK-C (S-01): active-filter chips render at the top of the facet
     form; each chip links to the same search with that filter removed. */
  /* Loop 21 P3: the "No rated products yet" note is a disclosure for
     the ★★★★ & up filter matching nothing — it only renders when the
     rating filter is active AND matched 0 rows. A plain search must
     never show it. The filter itself stays offered. */
  facets.innerHTML = searchFilters(state, { chipsHref: (next) => urlState(next) }) + (state.rating && matches.length === 0 ? `<p class="muted">No rated products yet — the ★★★★ &amp; up rating filter has nothing to match.</p>` : "");
  get("purchase-modes").hidden = !isBrowse;
  get("purchase-modes").innerHTML = [
    ["Retail results", false],
    ["Wholesale results", true],
  ].map(([label, bulk]) => `<a data-result-mode href="${urlState({ ...state, bulk, page: 1 })}" aria-current="${state.bulk === bulk ? "page" : "false"}">${local(label)}</a>`).join("");
  get("catalogue-title").textContent = query
    ? t(`Results for “${query}”`, `“${query}” এর ফলাফল`)
    : category === "deals"
      ? local("Recommended")
      : category === "all"
      ? local("More to love")
      : sub || departmentLabel(categories[category]?.[0] ?? departmentMap[category].name, departments.findIndex(([id]) => id === category));
  get("result-count").textContent =
    total === 1
      ? t("1 result", "১টি ফলাফল")
      : total
        ? t(`${start + 1}–${start + matches.length} of ${total} results`, `${displayNumber(total)}টি ফলাফলের মধ্যে ${displayNumber(start + 1)}–${displayNumber(start + matches.length)}`)
        : t("0 results", "কোনো ফলাফল নেই");
  get("result-pages").innerHTML = pageLinks(state, pages);
  get("result-pages").hidden = !isBrowse;
  document
    .querySelectorAll(".filter[data-category]")
    .forEach((button) =>
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.category === category),
      ),
    );
  /* G5 — Choice strip above the grid, opening the commitment dialog. */
  const choiceStrip = get("choice-strip");
  const hasChoice = matches.some((item) => item.choice);
  choiceStrip.hidden = !hasChoice;
  get("product-grid").innerHTML = matches.length
    ? matches.map(productCardHTML).join("")
    : catalogEmpty
      ? `<p class="empty">No products yet.</p>`
      : `<p class="empty">${local("No products match. Try another search or choose a different category.")} <button type="button" class="text-button" data-clear-filters>${local("Clear filters")}</button></p>`;
  get("product-grid").removeAttribute("aria-busy");
  markSaved();
  if (isBrowse || isCouponsView || !matches.length) stopFeed();
  else startFeed(pages);
}

/* Cart badge count comes from the server cart only. */
function countCart() {
  const count = serverCart ? Number(serverCart.item_count ?? 0) : 0;
  get("cart-count").textContent = displayNumber(count);
  updateBottomNavCart(count);
  get("cart-button").setAttribute(
    "aria-label",
    t(`Cart, ${count} item${count === 1 ? "" : "s"}`, `কার্ট, ${displayNumber(count)}টি পণ্য`),
  );
}
function announce(message) {
  get("toast").textContent = message;
  get("toast").classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => get("toast").classList.remove("visible"), 2000);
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
async function renderCart() {
  if (!loggedIn) {
    body.innerHTML = `<p>${local("Sign in to see your cart.")}</p>`;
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
      body.innerHTML = `<p>${local("Sign in to see your cart.")}</p>`;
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
    body.innerHTML = `<p>${local("Your cart is empty.")}</p>`;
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
    body.innerHTML = "<p>Sign in to see your saved products.</p>";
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
    : "<p>No saved products yet.</p>";
  markSaved();
}
function show(which) {
  if (!panel.open) restoreFocus = document.activeElement;
  mode = which;
  if (which === "cart") {
    title.textContent = local("Your cart");
    renderCart();
  } else if (which === "orders") {
    title.textContent = "Orders & returns";
    body.innerHTML =
      '<p>Track your orders, delivery updates and returns.</p><a class="solid" href="/commerce.html?view=orders">View orders</a>';
  } else if (which === "account") {
    title.textContent = "Your account";
    body.innerHTML = `<p class="panel-note">${loggedIn ? "Your saved products, orders and account settings live here." : "Sign in to save products and see your orders."}</p><div class="detail-actions"><button type="button" class="solid" data-panel="saved">${visual("heart")} Saved products</button><a class="solid" href="/commerce.html?view=account">Account center</a></div>`;
  } else if (which === "saved") {
    title.textContent = "Saved products";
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
  title.textContent = local("Quick view");
  body.innerHTML = `<div class="qv-home">
    <div class="qv-home-photo">${photo(item)}</div>
    <h3 class="qv-home-name">${esc(item.name)}</h3>
    <p class="listing-rating">${item.seller && typeof item.rating !== "number" ? local("New listing") : `<span aria-hidden="true">${stars(ratingFor(item))}</span> ${ratingLabel(item)} · ${soldLabel(salesFor(item))}`}</p>
    <p class="qv-home-price"><span class="money${item.discount ? " sale" : ""}">${price(state.bulk ? bulkUnitPrice(item, 20) : item.price)}</span>${state.bulk ? ` <span class="product-bulk-label">${t("/ unit · MOQ 20", "/ পণ্য · ন্যূনতম ২০টি")}</span>` : item.discount ? ` <s class="old-price">${price(item.original)}</s>` : ""}</p>
    ${item.freeShipping ? `<p class="ship-note">${local("Free shipping on orders over ৳1,500")}</p>` : ""}
    <p class="listing-seller">${t("Sold by", "বিক্রেতা")} <a href="/commerce.html?view=store&id=${esc(store.id)}">${esc(store.name)}</a></p>
    ${state.bulk
      ? `<a class="solid qv-home-add" href="/commerce.html?view=product&id=${encodeURIComponent(item.id)}&mode=bulk">${local("See wholesale pricing")}</a>`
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
  if (!control) return;
  const d = control.dataset;
  if (d.panel) show(d.panel);
  else if (d.preview) showQuickView(d.preview);
  else if (d.product)
    location.href = `/commerce.html?view=product&id=${encodeURIComponent(d.product)}${state.bulk && control.closest(".product-card") ? "&mode=bulk" : ""}`;
  else if (d.category) {
    /* Switching category resets the stale filters from the previous one. */
    state = { ...state, category: d.category, sub: "", query: "", page: 1, brand: "", seller: "", rating: 0, min: "", max: "", deal: false, stock: false, attrs: {} };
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
  return render().then(() => {
    history.pushState(null, "", urlState(state));
    if (scroll) window.scrollTo({ top: 0, behavior: "instant" });
  });
}
get("search-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  state = {
    ...searchState(new URLSearchParams()),
    query: get("search").value.trim().slice(0, 140),
    category: get("search-department").value,
  };
  await commitResults(true);
});
get("sort").addEventListener("change", async (event) => {
  state = { ...state, order: event.target.value, page: 1 };
  await commitResults();
});
facets.addEventListener("submit", async (event) => {
  event.preventDefault();
  state = applyFilters(state, facets);
  await commitResults();
});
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
  state = { ...state, choice: choiceOnly, page: 1 };
  await commitResults();
});
get("choice-strip").addEventListener("click", () => {
  get("choice-dialog").showModal();
});
get("hero-shipping-strip").addEventListener("click", () => {
  get("choice-dialog").showModal();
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
    await render();
    return;
  }
  /* Deal-rail arrows: scroll 3 cards, looping at either end. */
  const arrow = event.target.closest("[data-rail-prev], [data-rail-next]");
  if (arrow) {
    const rail = arrow.closest(".rail");
    const track = rail?.querySelector(".rail-track");
    if (!track) return;
    const card = track.querySelector(".rail-card, .strip-card");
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
/* Scroll-triggered sale modal (live AliExpress behaviour):
   once per browser, only while the sale is live and on the homepage.
   L4-A P3 (Loop 4 fix): the old sessionStorage flag showed it on
   every fresh home load (new session = new flag). localStorage
   makes it a first-visit promo, at most once per browser. */
let bfModalShown = false;
try {
  bfModalShown = localStorage.getItem("nook-bf-modal") === "1";
} catch {
  bfModalShown = false;
}
function maybeShowBfModal() {
  if (bfModalShown || !isSaleLive()) return;
  if (scrollY < 500) return;
  /* Homepage feed only — never over search results or another dialog. */
  if (document.body.classList.contains("search-view")) return;
  /* L18 U3 (P3-1): never over the Coupon Center (?view=coupons) — on
     first visit the modal fired as soon as the visitor scrolled and
     covered the Store coupons section + app band. The once-per-browser
     flag still applies everywhere else. */
  if (new URLSearchParams(location.search).get("view") === "coupons") return;
  if (document.querySelector("dialog[open]")) return;
  const modal = get("bf-modal");
  if (modal.open) return;
  bfModalShown = true;
  try {
    localStorage.setItem("nook-bf-modal", "1");
  } catch {
    /* Storage unavailable: the in-memory flag still limits it to once. */
  }
  /* Loop 8 (J2): non-modal. showModal() put the promo in the modal
     top layer, where it intercepted every click on the page underneath
     (including the homepage Load-more button) until dismissed. show()
     keeps the promo visible and dismissible — its own close button
     still works — but clicks outside its box reach the page. */
  modal.show();
}
addEventListener("scroll", () => {
  backToTop.hidden = scrollY < 400;
  maybeShowBfModal();
}, { passive: true });
backToTop.addEventListener("click", () => scrollTo({ top: 0, behavior: "smooth" }));
get("rail-feedback").addEventListener("click", () => {
  get("feedback-dialog").showModal();
});
/* X-19 — floating social rail contents (live AliExpress: Facebook,
   Twitter/X, Pinterest, feedback pencil, X close). The rail keeps
   Nook's working quick actions (Cart / Account / Coupons / Top) and
   gains real share links for this page plus a close X. Share URLs are
   the networks' own share endpoints with this page's URL — no Nook
   social profiles are claimed (there are none yet). Close hides the
   rail for the session; the slim "Top" tab brings it back. */
const floatingRail = document.querySelector(".floating-rail");
const railReopen = get("rail-reopen");
const shareUrl = encodeURIComponent(location.href);
for (const [id, href] of Object.entries({
  "rail-share-fb": `https://www.facebook.com/sharer/sharer.php?u=${shareUrl}`,
  "rail-share-x": `https://twitter.com/intent/tweet?url=${shareUrl}`,
  "rail-share-pin": `https://pinterest.com/pin/create/button/?url=${shareUrl}`,
})) get(id)?.setAttribute("href", href);
const setRailHidden = (hidden) => {
  if (floatingRail) floatingRail.hidden = hidden;
  if (railReopen) railReopen.hidden = !hidden;
  try {
    sessionStorage.setItem("nook-rail-hidden", hidden ? "1" : "0");
  } catch {
    /* Storage unavailable: the choice lasts for this page view only. */
  }
};
try {
  if (sessionStorage.getItem("nook-rail-hidden") === "1") setRailHidden(true);
} catch {
  /* Storage unavailable: the rail simply stays visible. */
}
get("rail-close")?.addEventListener("click", () => setRailHidden(true));
railReopen?.addEventListener("click", () => {
  setRailHidden(false);
  scrollTo({ top: 0, behavior: "smooth" });
});
get("footer-feedback").addEventListener("click", () => {
  get("feedback-dialog").showModal();
});
/* Footer SEO "View more" expander. */
get("seo-toggle").addEventListener("click", (event) => {
  const seo = get("footer-seo");
  const expanded = seo.classList.toggle("expanded");
  event.currentTarget.textContent = local(expanded ? "View less" : "View more");
  event.currentTarget.setAttribute("aria-expanded", String(expanded));
});
/* Pink "TOP DEALS / SHOP NOW" ad pinned to the left edge (dismissible
   for the session). */
const leftAd = get("left-ad");
try {
  if (sessionStorage.getItem("nook-left-ad") === "0") leftAd.hidden = true;
} catch {
  /* Storage unavailable: the ad simply stays visible. */
}
get("left-ad-close").addEventListener("click", () => {
  leftAd.hidden = true;
  try {
    sessionStorage.setItem("nook-left-ad", "0");
  } catch {
    /* Storage unavailable: dismissal lasts for this page view only. */
  }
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
        publicCoupons = normalisePublicCoupons(await getPublicCoupons());
      } catch {
        publicCoupons = [];
      }
      buyAgainItems = [];
      countCart();
      await render();
      return;
    }
    loggedIn = true;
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
      const wallet = await getCoupons();
      walletCoupons = (Array.isArray(wallet) ? wallet : [])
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
    } catch (err) {
      if (err?.status === 401) loggedIn = false;
      walletCoupons = null;
    }
    await loadBuyAgain();
    await render();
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
/* ---- SuperBuyer banner counts (Loop 3 W2) — LIVE, never hardcoded ----
   GET /public/stats for products + stores; GET /departments for the
   departments that actually have products (the taxonomy lists 46 rows
   but 17 are empty — the banner counts only departments with >= 1
   product). On API failure the "—" placeholders stay instead of a
   stale figure. Runs alongside the catalogue init, never blocking it. */
async function renderSuperbuyerStats() {
  const section = document.querySelector(".superbuyer-stats");
  if (!section) return;
  const set = (key, value) => {
    const el = section.querySelector(`[data-superbuyer-stat="${key}"]`);
    if (el && Number.isFinite(value)) el.textContent = value.toLocaleString("en-US");
  };
  try {
    const [stats, deptRes] = await Promise.all([
      getPublicStats(),
      /* P0-SLOW (W5): was a second, independent GET /departments
         next to refreshDepartments() — fetchDepartments() shares the
         one cached 60 s fetch, so the banner can no longer fail on
         its own while the departments call elsewhere succeeds (the
         "728 / 46 / 4" then "—" flakiness). */
      fetchDepartments(),
    ]);
    set("products", stats?.products);
    set("stores", stats?.stores);
    /* A failed departments fetch (ok:false) leaves the "—"
       placeholder — never a "0" for departments that exist. */
    if (deptRes?.ok) {
      /* Loop 13 P4: the non-empty count, shared with pkfCounts
         (suite.js) — one definition everywhere. */
      const n = nonEmptyDepartmentCount(deptRes);
      if (n !== null) set("departments", n);
    }
  } catch {
    /* Placeholders stay — never a stale hardcoded number. */
  }
}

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
  void renderSuperbuyerStats();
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
  if (brandParam && !state.brand)
    state.brand = liveBrands.find((brand) => brand.toLowerCase() === brandParam.toLowerCase()) ?? "";
  const sellerParam = params.get("seller") || "";
  if (sellerParam && !state.seller)
    state.seller = stores.find((store) => store.id === sellerParam)?.id ?? "";
  try {
    await deptsBg;
  } catch {
    /* Department tiles stay on the static taxonomy; the grid is live. */
  }
  buildCatalogDerived();
  renderDepartmentTiles();
  renderTrendingChips();
  await render();
  refreshServerState();
  /* Loop 13 W2: arm the auto-heal poller for the boot-down case — the
     grid may look healthy (server search can answer while the
     catalogue hydration failed) while the strips still hold
     skeletons. If everything healed, the call is a no-op. */
  scheduleCatalogHeal();
}

countCart();
initCatalog();
/* Auth can change outside this file (login modal, logout): resync the
   server state instead of polling. */
window.addEventListener("nook:auth-changed", () => {
  buyAgainItems = null;
  /* Loop 12 W2: logout clears the buy-again flag — otherwise a
     second user signing in on the same browser would inherit the
     first user's strip reservation and collapse (no orders). The
     flag alone never reserves without a token (the parse-time script
     and boot seeding both require one), and a 401 clears it in
     loadBuyAgain(); this covers the normal logout path. */
  if (!isLoggedIn()) write("buyagain", false);
  refreshServerState();
});
window.addEventListener("focus", () => {
  if (isLoggedIn() !== loggedIn) {
    buyAgainItems = null;
    refreshServerState();
  }
});

