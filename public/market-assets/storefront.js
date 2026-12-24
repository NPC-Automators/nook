import { departments } from "./taxonomy.js";
import { esc, home as homeUrl, read, write, url, productImage, cash, superDealBadge, normalizeApiProduct, normalizeApiStore, categoryName, isSaleLive, getStoreFeedbackSummary, getStoreFeedback } from "./suite-data.js";
import { ratingFor, ratingLabel, salesFor, fetchBrands, refreshDepartments } from "./discovery.js";
import { fetchSearchSuggestions, fetchCatalogPage, getApi, noteApiError, clearApiBackoff } from "./catalog.js";
import { label, t, storeLanguage, updateLanguage, departmentLabel, displayNumber, bnDigits, itemsLabel, soldLabel } from "./store-language.js";
import { icons } from "./icons.js";
import { api, isLoggedIn, logout } from "./api.js";
import { showLogin, showRegister } from "./auth.js";

/* Portal dead-loop fix (Batch A #4): this chrome also renders on the
   seller landing (seller host), where a root-relative link/form
   (Fashion /?department=fashion, header search /?q=...) bounces back
   to Seller Center with the query dropped. On the seller host only,
   marketplace root destinations point at the main marketplace with
   the query preserved; every other host keeps relative URLs. */
const MARKETPLACE_ORIGIN =
  typeof location !== "undefined" &&
  (location.hostname === "seller.nook.npcautomators.com" ||
    location.hostname === "seller-nook.npcautomators.com")
    ? "https://nook.npcautomators.com"
    : "";
const marketRoot = (path = "/") => MARKETPLACE_ORIGIN + path;
/* Round-2 board fix: Seller Log In must land on the seller portal
   from any host (main host relied on a server redirect; a stale
   shell could bounce to a main-domain 404). Local/dev keeps relative. */
const sellerPortalUrl = () =>
  typeof location !== "undefined" && location.hostname.endsWith(".npcautomators.com") && !location.hostname.startsWith("seller")
    ? "https://seller-nook.npcautomators.com/commerce.html?view=seller"
    : "/commerce.html?view=seller";

/* Filled/empty stars by rounded rating (same helper as suite.js). */
const stars = (rating) =>
  "★".repeat(Math.round(rating)) + "☆".repeat(Math.max(0, 5 - Math.round(rating)));

/* Original camera glyph (inline SVG, not the icon font) for the
   search-by-image button. */
const cameraSvg = `<svg viewBox="0 0 256 256" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M208 56h-24l-16-24a8 8 0 0 0-6.6-3.5H94.6A8 8 0 0 0 88 32L72 56H48a16 16 0 0 0-16 16v128a16 16 0 0 0 16 16h160a16 16 0 0 0 16-16V72a16 16 0 0 0-16-16ZM128 176a48 48 0 1 1 48-48 48 48 0 0 1-48 48Zm0-80a32 32 0 1 0 32 32 32 32 0 0 0-32-32Z"/></svg>`;

/* Account (user) glyph — icons.js has no person icon, so this is inline
   like the camera glyph above. */
const userSvg = `<svg viewBox="0 0 256 256" width="24" height="24" fill="currentColor" aria-hidden="true"><path d="M128 128a48 48 0 1 0-48-48 48 48 0 0 0 48 48Zm0 16c-35.35 0-96 17.71-96 48v16a8 8 0 0 0 8 8h176a8 8 0 0 0 8-8v-16c0-30.29-60.65-48-96-48Z"/></svg>`;

/* Location pin glyph (homepage rebuild 2026-12-06) — icons.js has no
   pin, so this is inline like userSvg above. */
const pinSvg = `<svg viewBox="0 0 256 256" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M128 16a88 88 0 0 0-88 88c0 75.3 80 132.17 83.4 134.6a8 8 0 0 0 9.2 0C136 236.17 216 179.3 216 104a88 88 0 0 0-88-88Zm0 120a32 32 0 1 1 32-32 32 32 0 0 1-32 32Z"/></svg>`;
/* Globe glyph (language button) — icons.js has no globe, so inline
   feather-style like pinSvg above; marks the utility-bar language
   control as a language control instead of plain text. */
const globeSvg = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>`;

/* Loop 21 P3: a product with no image gets a proper visual placeholder
   tile — same footprint as a product image, neutral background, an
   image glyph (Feather "image" icon, inline SVG like the glyphs above)
   — never bare "Image unavailable" text. The words survive only as the
   aria-label for screen readers. Callers that render productImage()
   directly (suite-data.js) still get the old text span; storefront.css
   styles .product-no-image as the same icon tile there (font-size:0 +
   ::before icon) so every surface looks intentional. */
const noImageSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/></svg>`;
export const noImageTile = () =>
  `<span class="product-no-image" role="img" aria-label="${esc(label("Image unavailable"))}">${noImageSvg}</span>`;

/* Render-time wrapper for storefront.js's own productImage() calls
   (store card, mega picks): a photo-less item gets the tile above
   instead of suite-data.js's bare-text span. */
const photoOrTile = (item, alt = "") => {
  const html = productImage(item, alt);
  return html.includes("product-no-image") ? noImageTile() : html;
};

/* Loop 21 P3 (cont.): suite-data.js productImage()/nookImgFallback
   still emit the bare-text span (that file is out of scope here), and
   the fallback also fires when a remote image fails to load — the
   <img> is swapped for the text span after render. This sweep rewrites
   any such span the moment it lands in the DOM: text out, the same
   image glyph in, aria-label kept. Guarded by the <svg> check so a
   rewritten tile is never touched again (the rewrite itself mutates
   the DOM and re-fires the observer). Installed once, at import —
   storefront.js loads on every buyer page. */
const swapNoImageText = (root) => {
  if (!root || root.nodeType !== 1) return;
  const spans = root.classList?.contains("product-no-image")
    ? [root, ...root.querySelectorAll(".product-no-image")]
    : [...root.querySelectorAll(".product-no-image")];
  for (const span of spans) {
    if (span.querySelector("svg")) continue;
    span.textContent = "";
    span.insertAdjacentHTML("beforeend", noImageSvg);
  }
};
if (typeof document !== "undefined" && typeof window !== "undefined" && !window.__nookNoImageSweepInstalled) {
  window.__nookNoImageSweepInstalled = true;
  new MutationObserver((mutations) => {
    for (const m of mutations) for (const node of m.addedNodes) swapNoImageText(node);
  }).observe(document.documentElement, { childList: true, subtree: true });
  swapNoImageText(document);
}

/* Loop 1 W4 — floating-rail Cart count badge. The header cart already
   shows a red count badge (#cart-count); the rail's Cart item had
   none, so a buyer could not tell at a glance whether the cart held
   anything — the single most-reached-for action gave no feedback.
   This mirrors the header count into a badge on the rail Cart button
   (same number, same red). The header renders after this module
   loads, so a MutationObserver watches for #cart-count to appear and
   for its text to change; the badge pops (CSS animation) on increase.
   Rail only exists on the homepage (index.html) — no rail, no badge.
   Read-only mirror: it never writes cart state, and the button's own
   click behaviour (market.js) is untouched. */
const syncRailCartBadge = (() => {
  let badge = null;
  let last = "";
  const sync = () => {
    const railCart = document.querySelector('.floating-rail [data-panel="cart"]');
    if (!railCart) return;
    if (!badge) {
      badge = document.createElement("b");
      badge.className = "rail-cart-count";
      badge.setAttribute("aria-hidden", "true");
      railCart.append(badge);
    }
    const countEl = document.getElementById("cart-count");
    const text = (countEl?.textContent ?? "").trim();
    /* displayNumber() renders Bengali digits in BN mode — normalise
       them before parsing, or the badge would read 0 in Bengali. */
    const ascii = (s) => s.replace(/[০-৯]/g, (d) => "০১২৩৪৫৬৭৮৯".indexOf(d));
    const n = Number(ascii(text).replace(/[^\d]/g, "")) || 0;
    badge.hidden = n === 0;
    if (text !== last) {
      badge.textContent = text;
      if (n > 0 && Number(ascii(last).replace(/[^\d]/g, "")) < n) {
        badge.classList.remove("rail-badge-pop");
        void badge.offsetWidth;
        badge.classList.add("rail-badge-pop");
      }
      last = text;
    }
  };
  return () => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    if (!document.querySelector(".floating-rail")) return;
    if (window.__nookRailBadgeInstalled) return;
    window.__nookRailBadgeInstalled = true;
    sync();
    new MutationObserver(sync).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  };
})();
if (typeof document !== "undefined" && typeof window !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", syncRailCartBadge, { once: true });
  else syncRailCartBadge();
}

/* Rotating search placeholder terms (H-03) + the trending tier in
   suggestions (H-06). Every term is a real Nook subcategory, so a
   placeholder term always runs a real search. */
export const trendingTerms = [
  "Headphones", "Sneakers", "Sarees & Kurtas", "Mobile Phones",
  "Smart Home", "Kitchen & Dining", "Watches", "Luggage",
];

/* Council Loop 1, S-FE-3 (P3): the rotating search placeholder showed
   the English terms above in BN mode. Bangla display-only equivalents
   (same order/length) for the placeholder rotation ONLY — the
   suggestion tier keeps the English terms because those run a real
   search against English product names. */
export const trendingTermsBn = [
  "হেডফোন", "স্নিকার", "শাড়ি ও কুর্তা", "মোবাইল ফোন",
  "স্মার্ট হোম", "রান্নাঘর ও খাবার", "ঘড়ি", "লাগেজ",
];
const trendingPlaceholderTerms = () =>
  storeLanguage() === "bn" ? trendingTermsBn : trendingTerms;

/* Council Loop 18 FE-1 (E5 P3-1): the commerce header squeezes the
   search input to 115.4px @1025 (avail 91.4 vs need 139.5 EN, 71.8 vs
   89.8 BN), clipping "Search: Headphones" to "Search: Hea" through
   ~1070 (longer rotating terms clip further up the band). Shorten to
   plain "Search"/"খুঁজুন" whenever the full placeholder measurably
   does not fit the non-home header at ≥1025px — measured against the
   live input, so every term/width/language that fits keeps the full
   rotating placeholder exactly as before. The home header
   (.home-search) and the stacked ≤1024 header are untouched.
   Council Loop 19 FIX-FE1 (E7 P3): the fit check now runs on every
   header/width, not just non-home ≥1025px. The ≤650px input font is
   16px (iOS focus-zoom fix), so the longest EN term ("Search:
   Kitchen & Dining", ~184px at 16px) no longer fits the 165-171px
   avail at 360px, and it already clipped at 768px home (160.8px need
   vs 142px avail at 14px) before this change. Wherever the full
   placeholder measurably fits it is unchanged — incl. the whole
   1025-1280 band (avail ≥344px home, commerce already fit-checked)
   and 390px (avail 185px ≥ ~184px worst term EN, 150.5px BN). */
let searchPlaceholderAt = 0;
let placeholderMeasureCtx = null;
function searchPlaceholderFor(input, term) {
  const full = t(`Search: ${term}`, `খুঁজুন: ${term}`);
  if (!input) return full;
  const style = getComputedStyle(input);
  const avail = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  if (!(avail > 0)) return full;
  placeholderMeasureCtx ??= document.createElement("canvas").getContext("2d");
  placeholderMeasureCtx.font = style.font;
  return placeholderMeasureCtx.measureText(full).width <= avail ? full : t("Search", "খুঁজুন");
}
function applySearchPlaceholder(input) {
  if (!input || input.value) return;
  if (document.body.classList.contains("rd-home")) { input.placeholder = t("Search for products, brands and more...", "পণ্য, ব্র্যান্ড আরও খুঁজুন..."); return; }
  const terms = trendingPlaceholderTerms();
  input.placeholder = searchPlaceholderFor(input, terms[searchPlaceholderAt % terms.length]);
}

/* AliExpress top-level order, measured live 29 Nov 2026 (slice 02):
   exactly 25 rows. Each row maps to the Nook department that carries it;
   "Motorcycles & Powersports" has no Nook department of its own and
   shares "Automotive & Motorcycle", so it points at automotive.
   The taxonomy-data half (real Motorcycles row, Business/Books merges)
   is PK-C's; this is the render half (H-18). */
export const aeMenuRows = [
  ["automotive", "Automotive"],
  ["appliances", "Appliances"],
  ["women", "Women's Clothing"],
  ["men", "Men's Clothing"],
  ["toys", "Toys & Games"],
  ["beauty", "Beauty & Health"],
  ["home", "Home & Living"],
  ["accessories", "Jewelry & Accessories"],
  ["phones", "Cell Phones & Accessories"],
  ["furniture", "Furniture"],
  ["footwear", "Shoes"],
  ["tech", "Electronics"],
  ["tools", "Tools & Home Improvement"],
  ["sports", "Sports & Outdoors"],
  ["pets", "Pet Supplies"],
  ["hair", "Hair Extensions & Wigs"],
  ["office", "Office & School Supplies"],
  ["luggage", "Bags & Luggage"],
  ["baby", "Baby & Maternity"],
  ["grocery", "Food & Grocery"],
  ["gift", "Novelty & Special Use"],
  ["crafts", "Arts, Crafts & Sewing"],
  ["automotive", "Motorcycles & Powersports"],
  ["business", "Business, Industry & Science"],
  ["books", "Books & Media"],
];
const aeMenuLabel = (deptId) => aeMenuRows.find(([id]) => id === deptId)?.[1] ?? deptId;

/* Mega-menu row click navigates to the wholesale-style category page
   (slice 27: AE click opens /w/wholesale-<Category>.html). The wholesale
   view itself is PK-C's — this route 404s (branded 404 page) until PK-C
   builds it; the pattern is fixed here so PK-C can match it. */
export const wholesaleUrl = (deptId, aeLabel) => {
  const slug = aeLabel === "Motorcycles & Powersports" ? "motorcycles" : deptId;
  return `/w/wholesale-${slug}.html`;
};

/* "More" dropdown (X-14, Loop 1 W4): the departments the top bar does
   NOT show, in AliExpress order. The bar shows AE positions 1–6
   (automotive, appliances, women, men, toys, beauty); More shows the
   next 8 non-empty departments in that order (home, accessories,
   phones, furniture, footwear, tech, sports, office). Skipped: tools,
   pets, hair, gift, books — 0 products each as of 2026-12-01, so a
   link there would land on an empty category page; the full 46 live
   in All Categories. NEVER list a bar-visible department here again:
   the old four-link list duplicated men/toys/beauty (already in the
   bar) and truncated "Cell Phones & Accessories" — the user's 15:31
   screenshot. Rendered through departmentLabel() like the bar links,
   so EN/BN stay in sync. */
const moreDeptIds = ["home", "accessories", "phones", "furniture", "footwear", "tech", "sports", "office"];
const moreLinks = moreDeptIds.map((id) => [aeMenuLabel(id), id]);

/* Flyout grouped sections (H-16). Only Automotive and Women's Clothing
   have live-verified AE group names (slice 02); subs not listed fall
   under a "More …" group, and every other department renders one
   section headed with its own name. Nook's own grouping — not a claim
   that AE groups the other departments this way. */
const flyoutGroups = {
  automotive: [
    ["Car Electronics", ["Car Electronics"]],
    ["Replacement Parts", ["Replacement Parts"]],
    ["More automotive", ["Car Accessories", "Motorcycle Parts", "Tools & Equipment", "Tires & Wheels"]],
  ],
  women: [
    ["Dresses & Occasionwear", ["Dresses"]],
    ["Tops", ["Tops"]],
    ["Bottoms", ["Bottoms"]],
    ["Sleepwear", ["Pajamas & Robes"]],
    ["Swimwear", ["Swimwear"]],
    ["More women's fashion", ["Clothing", "Sarees & Kurtas", "Outerwear", "Shoes", "Handbags"]],
  ],
};

const icon = (name) => `<span class="glyph" style="--icon:url('${icons[name]}')" aria-hidden="true"></span>`;
/* Credit-card glyph (B-P2-10): icons.js ships no card/wallet icon, so the
   Payment menu item uses this inline SVG mask — same .glyph mechanism
   (background currentColor + mask): a card with a stripe cut out. */
const cardIcon = `<span class="glyph" style="--icon:url('data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNTYgMjU2Ij48cGF0aCBmaWxsLXJ1bGU9ImV2ZW5vZGQiIGQ9Ik0yMTYgNDBINDBhMTYgMTYgMCAwIDAtMTYgMTZ2MTQ0YTE2IDE2IDAgMCAwIDE2IDE2aDE3NmExNiAxNiAwIDAgMCAxNi0xNlY1NmExNiAxNiAwIDAgMC0xNi0xNlpNMjQgOTZoMjA4djI0SDI0WiIvPjwvc3ZnPg==')" aria-hidden="true"></span>`;
export const deliveryCities = ["Dhaka", "Chattogram", "Sylhet", "Rajshahi", "Other district"];
export const deliveryCity = () => {
  const stored = read("delivery-city", deliveryCities[0]);
  return deliveryCities.includes(stored) ? stored : deliveryCities[0];
};

// AliExpress top-level order, measured live on aliexpress.com (27 Nov 2026).
// Nook departments are mapped onto it; "Motorcycles & Powersports" shares
// Nook's "Automotive & Motorcycle" department, so it adds no extra row.
// Nook departments with no AliExpress match follow in taxonomy order.
const aliExpressOrder = [
  "automotive", "appliances", "women", "men", "toys", "beauty", "home",
  "accessories", "phones", "furniture", "footwear", "tech", "tools",
  "sports", "pets", "hair", "office", "luggage", "baby", "grocery",
  "gift", "crafts", "business", "books",
];
export const orderedDepartments = [
  ...aliExpressOrder
    .map((id) => departments.find(([key]) => key === id))
    .filter(Boolean),
  ...departments.filter(([id]) => !aliExpressOrder.includes(id)),
];

// Small line icons for the mega-menu rows (existing Phosphor set in icons.js).
const deptIcons = {
  automotive: "lightning", appliances: "house", women: "dress",
  men: "t-shirt", toys: "sparkle", beauty: "heart", home: "storefront",
  accessories: "handbag", phones: "devices", furniture: "house",
  footwear: "sneaker", tech: "lightning", tools: "plus",
  sports: "squares-four", pets: "heart", hair: "sparkle", office: "list",
  luggage: "package", baby: "heart", grocery: "package", gift: "sparkle",
  crafts: "plus", business: "storefront", books: "list", girls: "dress",
  boys: "t-shirt", computers: "devices", lighting: "lightning",
  health: "heart", garden: "house", kindle: "devices", music: "sparkle",
  movies: "devices", prime: "devices", gaming: "lightning",
  software: "list", collectibles: "sparkle", security: "squares-four",
  weddings: "dress", fabric: "squares-four", digital: "devices",
  "food-service": "package", equipment: "squares-four",
  renewable: "lightning", "wholesale-packaging": "package",
  industrial: "squares-four",
};
const deptIcon = (id) => deptIcons[id] ?? "squares-four";

let megaOpen = false;
let headerContainer = null;
/* Council Loop 3 (FX3-FE-B, P3): bindStorefrontHeader() idempotency
   state — see the guard at the top of that function. The delivery
   callback is kept module-level so a re-bind that only refreshes it
   still reaches the drawer's submit handler (which used to close over
   the first call's `onDelivery` parameter). */
let headerBindState = null;
let headerDeliveryCallback = null;

/* The "More" dropdown holds the eight non-bar departments in
   `moreLinks` above (X-14, Loop 1 W4) — no duplicates of the bar, and
   every link goes through departmentLabel() like the bar links. */

export function cachedIsSeller() {
  try {
    const me = read("seller-api-cache", {})?.me;
    if (!me) return false;
    if (Array.isArray(me.roles) && me.roles.some((r) => ["seller", "admin"].includes(r))) return true;
    return ["seller", "admin"].includes(me.account_type) || ["seller", "admin"].includes(me.role);
  } catch { return false; }
}

export function storefrontHeader(container, { count = 0, home = false, department = "all" } = {}) {
  container.classList.add("market-header");
  document.documentElement.lang = storeLanguage();
  /* Simplified header (H-26/H-27): only a page opened with
     ?disableNav=YES (SuperDeals immersive link) — no second nav row.
     The All Categories pill moves into the main row in that mode.
     Cart gets the full header + nav like account (parallel-copy
     D3-02 port). */
  const params = new URLSearchParams(location.search);
  const simpleHeader = params.get("disableNav") === "YES";
  const loggedIn = (() => { try { return isLoggedIn(); } catch { return false; } })();
  /* Seller role from the Seller Center's cached profile (seller.js
     caches GET /auth/me in "seller-api-cache"): only a signed-in
     seller/admin sees "Seller Center" instead of "Seller Log In". */
  /* User rule 2026-12-11: an account that is already a seller never
     sees "Become a Seller" / "Sell on Nook" again — those entries
     read "Seller" (সেলার) and go to the Seller dashboard. Seller
     state from cached /auth/me: roles[] (new account model) with
     account_type/role fallbacks, painted from cache at first render
     so there is no flash of the wrong label. */
  const isSeller = (() => { try { return cachedIsSeller(); } catch { return false; } })();
  /* Profile-icon fix (Mahin 2026-12-22): header repaints on every
     commerce render, but bindStorefrontHeader is idempotent, so
     paintAccountProfile never re-ran on the fresh markup — avatar
     stayed hidden while .authed CSS hid icon+label = invisible
     trigger. Paint the avatar in the markup itself. */
  const cachedMe = loggedIn ? (() => { try { return read("seller-api-cache", {})?.me; } catch { return undefined; } })() : undefined;
  const avatarName = typeof cachedMe?.name === "string" ? cachedMe.name.trim() : "";
  const avatarPic = typeof cachedMe?.avatar_url === "string" ? cachedMe.avatar_url.trim() : "";
  const avatarHTML = loggedIn
    ? (/^(https?:\/\/|\/)/.test(avatarPic)
        ? `<img src="${esc(avatarPic)}" alt="" referrerpolicy="no-referrer" onerror="this.replaceWith(document.createTextNode('${esc(avatarName ? avatarName[0].toUpperCase() : "✓")}'))">`
        : esc(avatarName ? avatarName[0].toUpperCase() : "✓"))
    : "";
  /* F100-L7 W1: compare count for the account-menu entry — read from
     storage (the source of truth, same key syncCompared() derives
     from); shown only when > 0 so an empty set reads as plain
     "Compare". The header re-paints on every paint, so the count
     stays fresh without any new plumbing. */
  const compareCount = (() => { try { return read("compare", []).filter((id) => typeof id === "string").length; } catch { return 0; } })();
  /* Homepage rebuild (2026-12-06): the reference header — utility bar
     + search-only pill + Account / Wishlist / Cart + reference nav
     taxonomy. Only when home:true (index.html) and not the simplified
     header; commerce pages keep the existing header exactly. The
     utility-bar buttons reuse the delegated data-header handlers
     (delivery dialog, language panel), so no new wiring is needed. */
  /* Approved redesign (2026-12-18): the proposal header/nav is the
     shared chrome on EVERY commerce view, not home only. Only the
     disableNav=YES immersive mode keeps the simple header. */
  const homeHeader = !simpleHeader;
  /* Council Loop 3 (S-FE-3, P3): the deals route (/?department=deals)
     is a commerce catalogue view — the same SuperDeals catalogue as
     commerce.html?view=superdeals — so it carries the commerce header
     (Sign in / Register, SuperDeals nav) like every other catalogue
     view, not the homepage header (utility bar, Account / Wishlist,
     Today's-Deals nav). Only the header chrome changes; the route's
     catalogue rendering is untouched. */
  /* "More" holds the reference nav's leftovers: every AE top-level
     department not already in the bar (bar groups cover tech/phones/
     computers/gaming, women/men/footwear/girls/boys, home/furniture/
     lighting/garden, beauty/health, sports, toys). */
  const homeMoreIds = ["automotive", "appliances", "accessories", "pets", "hair", "office", "luggage", "baby", "grocery", "gift", "crafts", "business", "books"];
  const homeMoreLinks = homeMoreIds.map((id) => [aeMenuLabel(id), id]);
  const utilityBarHTML = homeHeader ? `
    <div class="utility-bar">
      <div class="utility-left">
        <button type="button" class="utility-item" data-header="delivery">${pinSvg}<span class="u-full">${esc(label(deliveryCity()))}, ${label("Bangladesh")}</span><span class="u-short">${esc(label(deliveryCity()))}</span><span class="utility-caret" aria-hidden="true"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 9 7 7 7-7"/></svg></span></button>
        <span class="utility-div" aria-hidden="true"></span>
        <button type="button" class="utility-item" data-header="language" aria-label="${t("Change language", "ভাষা বদলান")}">${globeSvg}<span class="u-full">${storeLanguage() === "bn" ? "বাংলা" : "English"}</span><span class="utility-caret" aria-hidden="true"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 9 7 7 7-7"/></svg></span></button>
        <span class="utility-div" aria-hidden="true"></span>
        <button type="button" class="utility-item" data-header="language"><span>৳ BDT</span><span class="utility-caret" aria-hidden="true"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 9 7 7 7-7"/></svg></span></button>
      </div>
      <div class="utility-right">
        <a href="${url("orders")}"><span class="u-full">${label("Track Order")}</span><span class="u-short">${t("Track", "ট্র্যাক")}</span></a>
        <a href="${url("help")}">${label("Help")}</a>
        <a href="${url("seller")}" class="utility-seller" data-seller-cta>${icon("storefront")}<span class="u-full" data-seller-cta-full>${isSeller ? t("Seller", "সেলার") : label("Become a Seller")}</span><span class="u-short" data-seller-cta-short>${isSeller ? t("Seller", "সেলার") : t("Sell", "বিক্রি")}</span></a>
      </div>
    </div>` : "";
  /* Active-tab bar (Mahin order 2026-12-22, mock approved): the tab
     matching the current route gets bold orange text + a sliding
     3px orange bar under it; hover shows a lighter preview bar
     (storefront.css). Active derives from the URL — choice=1 is
     Nook Choice, department=<id> the rest; plain home = no tab. */
  const navDept = params.get("department") || "";
  const navActive = params.get("choice") === "1" ? "choice"
    : ["deals", "fashion", "electronics", "home-living", "beauty-health", "grocery", "sports"].includes(navDept) ? navDept
    : navDept === "beauty" ? "beauty-health"
    : navDept === "home" ? "home-living" : "";
  const navTab = (id) => ` class="nav-tab${navActive === id ? " is-active" : ""}" data-nav-tab="${id}"${navActive === id ? ' aria-current="page"' : ""}`;
  const homeNavHTML = `
    <nav class="market-nav home-nav" aria-label="${label("Marketplace sections")}">
      <button type="button" class="all-categories-btn" data-header="categories" aria-haspopup="true" aria-expanded="${megaOpen}" aria-controls="mega-menu">${icon("list")}<span>${label("All Categories")}</span><span class="nav-caret"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 9 7 7 7-7"/></svg></span></button>
      <a class="nav-super nav-tab${navActive === "deals" ? " is-active" : ""}" data-nav-tab="deals"${navActive === "deals" ? ' aria-current="page"' : ""} href="${marketRoot("/?department=deals#catalogue")}">🔥 ${label("SuperDeals")}</a>
      <a${navTab("choice")} href="${marketRoot("/?choice=1#catalogue")}">${label("Nook Choice")} <span aria-hidden="true">✔</span></a>
      <a${navTab("fashion")} href="${marketRoot(homeUrl("fashion"))}">${label("Fashion")}</a>
      <a${navTab("electronics")} href="${marketRoot(homeUrl("electronics"))}">${label("Electronics")}</a>
      <a${navTab("home-living")} href="${marketRoot(homeUrl("home-living"))}">${label("Home & Living")}</a>
      <a${navTab("beauty-health")} href="${marketRoot(homeUrl("beauty-health"))}">${label("Beauty")}</a>
      <a${navTab("grocery")} href="${marketRoot(homeUrl("grocery"))}">${label("Groceries")}</a>
      <a${navTab("sports")} href="${marketRoot(homeUrl("sports"))}">${label("Sports & Fitness")}</a>
      <span class="nav-tab-bar" aria-hidden="true"></span>
      <span class="nav-spacer"></span>
      <div class="nav-more-menu" hidden>${homeMoreLinks.map(([text, id]) => `<a href="${marketRoot(homeUrl(id))}">${esc(departmentLabel(text, departments.findIndex(([key]) => key === id)))}</a>`).join("")}</div>
    </nav>`;
  /* Search-bar restore (2026-12-08, user order): the 2026-12-06 homepage
     rebuild replaced the home bar with a search-only pill (no department
     select, no image-search camera) against the user's order that the
     search bar stay exactly as it was. Home now renders the same full
     bar as every other page — department select + input + camera +
     submit + suggestions + image panel. The home-search class stays so
     the home header grid placement still applies. */
  const searchFormHTML = `<form id="search-form" class="market-search${homeHeader ? " home-search" : ""}" action="${marketRoot("/")}" role="search">
        <label class="sr-only" for="search-department">${label("Search department")}</label>
        <select id="search-department" name="department">
          <option value="all">${label("All")}</option>
          <option value="deals" ${department === "deals" ? "selected" : ""}>${label("Today's deals")}</option>
          ${departments.map(([key, name], index) => `<option value="${key}" ${key === department ? "selected" : ""}>${esc(departmentLabel(name, index))}</option>`).join("")}
        </select>
        <label class="sr-only" for="search">${label("Search products")}</label>
        <input id="search" type="search" name="q" placeholder="${esc(t("Search for products, brands and more...", "পণ্য, ব্র্যান্ড আরও খুঁজুন..."))}" maxlength="140" autocomplete="off" role="combobox" aria-controls="search-suggest" aria-expanded="false" aria-autocomplete="list">
        <button type="button" class="search-image" data-header="image-search" aria-label="${t("Search by image", "ছবি দিয়ে খুঁজুন")}">${cameraSvg}</button>
        ${homeHeader ? `<button type="button" class="search-deliver" data-header="delivery">◎<span><small>${label("Deliver to")}</small><strong data-delivery-label>${esc(label(deliveryCity()))}</strong></span>⌄</button>` : ""}<button type="submit" aria-label="${label("Search")}">${icon("magnifying-glass")}${homeHeader ? `<span class="search-submit-text">${label("Search")}</span>` : ""}</button>
        <div class="search-suggest" id="search-suggest" role="listbox" aria-label="${label("Search suggestions")}" hidden></div>
        <div class="search-image-panel" id="search-image-panel" hidden>
          <div class="search-image-panel-head"><h2>${t("Search by image", "ছবি দিয়ে খুঁজুন")}</h2><button type="button" data-image-panel="close" aria-label="${label("Close")}">×</button></div>
          <div class="search-image-drop" data-image-panel="drop"><p>${t("Drag an image here", "এখানে একটি ছবি টেনে আনুন")}</p><button type="button" class="search-image-upload" data-image-panel="upload">${t("Upload a photo", "ছবি আপলোড করুন")}</button></div>
          <p class="panel-note">${t("Tip: paste an image with CTRL+V. Image search matches filename keywords only — no image recognition.", "টিপস: CTRL+V দিয়ে ছবি পেস্ট করুন। ছবি দিয়ে খোঁজা শুধু ফাইলের নামের শব্দ দিয়ে হয় — কোনো ছবি শনাক্তকরণ নেই।")}</p>
        </div>
      </form>
      <p class="search-image-note" role="status" hidden></p>`;
  container.innerHTML = `
    ${utilityBarHTML}
    <div class="market-header-main${homeHeader ? " home-header-main" : ""}">
      <a href="${marketRoot("/")}" class="market-logo" aria-label="${label("Nook Market home")}">nook<span>.</span></a>
      ${simpleHeader ? `<button type="button" class="all-categories-btn" data-header="categories" aria-haspopup="true" aria-expanded="${megaOpen}" aria-controls="mega-menu">${icon("list")}<span>${label("All Categories")}</span></button>` : ""}
      ${homeHeader ? "" : `<button type="button" class="market-header-action market-delivery" data-header="delivery">
        ${icon("package")}<span><small>${label("Deliver to")}</small><strong data-delivery-label>${esc(label(deliveryCity()))}</strong></span>
      </button>`}
      ${searchFormHTML}
      ${homeHeader ? "" : `<div class="market-app-wrap">
        <button type="button" class="market-header-action market-app" data-header="app" aria-haspopup="true" aria-expanded="false">${icon("devices")}<span><small>${t("Download the", "ডাউনলোড করুন")}</small><strong>${t("Nook app", "নুক অ্যাপ")}</strong></span></button>
        <div class="header-panel app-panel" hidden>
          <p><strong>${t("Get the Nook app", "নুক অ্যাপ নিন")}</strong></p>
          <p class="panel-note">${t("No published app yet — the Nook app is coming soon.", "এখনো কোনো প্রকাশিত অ্যাপ নেই — নুক অ্যাপ শীঘ্রই আসছে।")}</p>
          <p class="app-badges"><span class="app-badge">App Store — ${t("coming soon", "শীঘ্রই আসছে")}</span><span class="app-badge">Google Play — ${t("coming soon", "শীঘ্রই আসছে")}</span></p>
        </div>
      </div>`}
      <div class="market-language-wrap">
        ${homeHeader ? "" : `<button class="market-header-action market-language" type="button" data-header="language" aria-haspopup="true" aria-expanded="false" aria-label="${t("Change language", "ভাষা বদলান")}"><span class="flag-bd" aria-hidden="true"></span><span><small>${t("Ship to BD · BDT", "ডেলিভারি BD · BDT")}</small><strong>${t("EN · BDT", "বাংলা · BDT")}</strong></span></button>`}
        <div class="header-panel language-panel" hidden>
          <div class="lp-section">
            <div class="lp-row">
              <span class="lp-icon" aria-hidden="true">${pinSvg}</span>
              <span class="lp-label">${t("Ship to", "ডেলিভারি")}</span>
              <span class="lp-value"><span class="flag-bd" aria-hidden="true"></span>${t("Bangladesh", "বাংলাদেশ")}</span>
            </div>
          </div>
          <div class="lp-section">
            <div class="lp-row">
              <span class="lp-icon" aria-hidden="true">${globeSvg}</span>
              <span class="lp-label">${t("Language", "ভাষা")}</span>
            </div>
            <div class="language-choices" role="group" aria-label="${t("Language", "ভাষা")}">
              <button type="button" data-language="en" aria-pressed="${storeLanguage() === "en"}">English</button>
              <button type="button" data-language="bn" aria-pressed="${storeLanguage() === "bn"}">বাংলা</button>
            </div>
          </div>
          <button type="button" class="solid language-save" data-language="save">${t("Save", "সংরক্ষণ করুন")}</button>
        </div>
      </div>
      ${homeHeader ? `<div class="rd-lang" role="group" aria-label="Language"><button type="button" data-language="en" aria-pressed="${storeLanguage() === "en"}">EN</button><span>|</span><button type="button" data-language="bn" aria-pressed="${storeLanguage() === "bn"}">BN</button><span aria-hidden="true">◎</span></div>` : ""}
      <div class="market-account-wrap${loggedIn ? " authed" : ""}">
        <button type="button" class="market-header-action market-account" data-header="account" aria-haspopup="true" aria-expanded="false" aria-label="${label("Account")}">${userSvg}<span class="account-avatar" data-account-avatar${loggedIn ? "" : " hidden"} aria-hidden="true">${avatarHTML}</span>${homeHeader ? `<span data-account-label>${label("Account")}<small>${loggedIn ? label("Welcome back") : t("Hello, Sign in", "হ্যালো, সাইন ইন")}</small></span>` : `<span data-account-text><small data-account-small>${loggedIn ? label("Welcome back") : label("Welcome")}</small><strong data-account-strong>${loggedIn ? label("My Account") : label("Sign in / Register")}</strong></span>`}</button>
        <div class="account-menu" hidden>
          <div class="account-auth">
            <button type="button" class="account-signin" data-account="sign-in">${label("Sign in")}</button>
            <button type="button" class="account-register" data-account="register">${label("Register")}</button>
          </div>
          <hr class="account-div">
          <div class="account-group">
            <a href="${url("orders")}">${icon("package")}<span>${label("My Orders")}</span></a>
            <a href="${url("account", { tab: "coins" })}">${icon("sparkle")}<span>${label("My Coins")}</span></a>
            <a href="${url("account")}">${icon("list")}<span>${label("My Account")}</span></a>
            <a href="${url("account", { tab: "payment" })}">${cardIcon}<span>${label("Payment")}</span></a>
            <a href="${url("account", { tab: "saved" })}">${icon("heart")}<span>${label("Wish List")}</span></a>
            <a href="${url("compare")}">${icon("squares-four")}<span>${label("Compare")}${compareCount ? ` (${displayNumber(compareCount)})` : ""}</span></a>
            <a class="account-authed-only" href="${url("account", { tab: "followed" })}">${icon("storefront")}<span>${label("My Favorite Stores")}</span></a>
            <a href="${url("account", { tab: "coupons" })}">${icon("plus")}<span>${label("My Coupons")}</span></a>
          </div>
          <hr class="account-div">
          <div class="account-group">
            <a href="${url("account", { tab: "settings" })}"><span>${label("Settings")}</span></a>
            <a href="${url("wholesale")}"><span>${label("Nook Business")}</span></a>
            <a href="${url("seller", { tab: "ds-centre" })}"><span>${label("DS Center")}</span></a>
            <a href="${sellerPortalUrl()}" data-seller-login><span data-seller-link>${label(isSeller ? "Seller Center" : "Seller Log In")}</span></a>
          </div>
          <hr class="account-div">
          <div class="account-group">
            <a href="${url("protection")}"><span>${label("Return & refund policy")}</span></a>
            <a href="${url("help")}"><span>${label("Help Center")}</span></a>
            <a href="${url("orders", { tab: "disputes" })}"><span>${label("Disputes & Reports")}</span></a>
            <a href="${url("ipr")}"><span>${label("Report IPR infringement")}</span></a>
            <a href="${url("seller", { tab: "guides" })}"><span>${label("Penalties information")}</span></a>
          </div>
          <button type="button" class="account-signout account-authed-only" data-account="sign-out">${label("Sign out")}</button>
        </div>
      </div>
      <a class="market-header-action market-wishlist" href="${url("account", { tab: "saved" })}" aria-label="${label("Wish List")}">${icon("heart")}${homeHeader ? `<span>${label("Wishlist")}</span>` : ""}</a>
      ${homeHeader ? `<a class="market-header-action market-orders-rd" href="${url("orders")}">${icon("package")}<span>${label("Orders")}<small>${t("Track & returns", "ট্র্যাক ও রিটার্ন")}</small></span></a>` : `<a class="market-header-action market-orders" href="${url("orders")}"><span><small>${label("Returns")}</small><strong>${label("& Orders")}</strong></span></a>`}
      ${homeHeader && home
        ? `<button type="button" class="market-header-action market-cart" id="cart-button" data-panel="cart" aria-label="${t(`Cart, ${count} item${count === 1 ? "" : "s"}`, `কার্ট, ${displayNumber(count)}টি পণ্য`)}">${icon("shopping-cart-simple")}<strong>${label("Cart")}</strong><b id="cart-count" aria-hidden="true">${displayNumber(count)}</b></button>`
        : `<a class="market-header-action market-cart" href="${url("cart")}" aria-label="${t(`Cart, ${count} item${count === 1 ? "" : "s"}`, `কার্ট, ${displayNumber(count)}টি পণ্য`)}">${icon("shopping-cart-simple")}<strong>${label("Cart")}</strong><b id="cart-count" aria-hidden="true">${displayNumber(count)}</b></a>`}
    </div>
    ${simpleHeader ? "" : homeHeader ? homeNavHTML : `
    <nav class="market-nav" aria-label="${label("Marketplace sections")}">
      <button type="button" class="all-categories-btn" data-header="categories" aria-haspopup="true" aria-expanded="${megaOpen}" aria-controls="mega-menu">${icon("list")}<span>${label("All Categories")}</span></button>
      <a class="nav-superdeals" href="${marketRoot("/?department=deals&disableNav=YES#catalogue")}" target="_blank" rel="noopener">${label("SuperDeals")}</a>
      <a href="${url("wholesale")}">${label("Nook Business")}</a>
      ${["automotive", "appliances", "women", "men", "toys", "beauty"].map((id) => `<a href="${marketRoot(homeUrl(id))}">${esc(departmentLabel(aeMenuLabel(id), departments.findIndex(([key]) => key === id)))}</a>`).join("")}
      <button type="button" class="nav-more" data-header="more" aria-haspopup="true" aria-expanded="false">${label("More")} <span class="nav-caret"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 9 7 7 7-7"/></svg></span></button>
      <a href="${url("seller")}" class="market-sell" data-seller-nav>${isSeller ? t("Seller", "সেলার") : label("Sell on Nook")}</a>
      <div class="nav-more-menu" hidden>${moreLinks.map(([text, id]) => `<a href="${marketRoot(homeUrl(id))}">${esc(departmentLabel(text, departments.findIndex(([key]) => key === id)))}</a>`).join("")}</div>
    </nav>`}`;
  /* Loop 18 FE-1: fit the placeholder to the squeezed commerce
     search input on every header (re)paint — see searchPlaceholderFor. */
  applySearchPlaceholder(container.querySelector("#search"));
  renderBottomNav(count);
  syncNavTabBar(container);
}

/* Position the sliding active-tab bar under the active home-nav tab.
   Runs on every header paint; the bar starts transition-free so a
   repaint never animates it in from the left edge, then transitions
   enable so a click slides it to the next tab before navigation.
   Re-syncs after fonts load (tab widths change) and on resize. */
let navTabBarResizeBound = false;
function syncNavTabBar(container) {
  const nav = container.querySelector(".home-nav");
  const bar = nav?.querySelector(".nav-tab-bar");
  if (!nav || !bar) return;
  const place = (animate) => {
    const active = nav.querySelector(".nav-tab.is-active");
    if (!active || !active.offsetWidth) { bar.style.opacity = "0"; return; }
    if (!animate) bar.style.transition = "none";
    bar.style.width = `${active.offsetWidth}px`;
    bar.style.transform = `translateX(${active.offsetLeft}px)`;
    bar.style.opacity = "1";
    if (!animate) requestAnimationFrame(() => { bar.style.transition = ""; });
  };
  place(false);
  /* Phones: the nav scrolls sideways and the active tab can sit
     off-screen (Fashion at 390px) — bring it into view so the bar
     is actually seen. Manual scrollLeft, never scrollIntoView
     (that would also move the page vertically). */
  const activeTab = nav.querySelector(".nav-tab.is-active");
  if (activeTab && nav.scrollWidth > nav.clientWidth) {
    nav.scrollLeft = Math.max(0, activeTab.offsetLeft - 16);
  }
  requestAnimationFrame(() => place(false));
  document.fonts?.ready.then(() => place(false)).catch(() => {});
  nav.addEventListener("click", (event) => {
    const tab = event.target.closest(".nav-tab");
    if (!tab || tab.classList.contains("is-active")) return;
    nav.querySelectorAll(".nav-tab.is-active").forEach((el) => { el.classList.remove("is-active"); el.removeAttribute("aria-current"); });
    tab.classList.add("is-active");
    tab.setAttribute("aria-current", "page");
    place(true);
  });
  if (!navTabBarResizeBound) {
    navTabBarResizeBound = true;
    addEventListener("resize", () => {
      document.querySelectorAll(".home-nav").forEach((n) => {
        const b = n.querySelector(".nav-tab-bar");
        const a = n.querySelector(".nav-tab.is-active");
        if (!b || !a || !a.offsetWidth) return;
        b.style.transition = "none";
        b.style.width = `${a.offsetWidth}px`;
        b.style.transform = `translateX(${a.offsetLeft}px)`;
        requestAnimationFrame(() => { b.style.transition = ""; });
      });
    });
  }
}

/* PK-H (Top-20 #1): mobile bottom navigation — Home / Categories /
   Cart / Account, the core destinations. Rendered once per header
   paint (the header is re-painted on every commerce render, so the
   nav is re-rendered with it); CSS shows it only at ≤760px, so it
   never duplicates the desktop header. Every item goes to a real
   Nook view. No Messages item: Nook has no messages view (the
   account page has no messages tab), so one would be a dead link.
   The header account menu used to link "Message Center" to that
   missing tab too — it now goes to the account page instead.
   The cart badge mirrors the header cart count; hidden at 0. */
function bottomNavActive() {
  const params = new URLSearchParams(location.search);
  if (location.pathname === "/commerce.html") {
    const view = params.get("view") || "";
    if (view === "categories") return "categories";
    if (view === "cart") return "cart";
    if (view === "account") return "account";
    return "";
  }
  return "home";
}
/* F100 L17 W1 (L17W2-NEW-1): hide the fixed bottom nav while the page
   is at the very top — at short heights (390x800) it covers the PDP
   big price (56px) and the home hero strip (43px) at first paint, and
   body padding-bottom only clears the page END. The sticky header
   already carries the same destinations at the top. The nav returns
   as soon as the user scrolls (threshold 8px).
   Council Loop 3 (FX3-FE-B, P2): the toggle used to ALSO require the
   page to be scrollable — on a transiently short page (zero-result
   search before the footer lands) the header nav row collapsed
   (storefront.css:183) and re-expanded when the page grew, a 0.0424
   CLS shift at 390. It now depends on scroll position only: at
   scrollY 0 the user is at the top, so the nav shows. On a page too
   short to scroll the bottom nav stays hidden at the top — the sticky
   header carries the same destinations.
   Synced from renderBottomNav (every repaint), scroll, resize, and a
   ResizeObserver (image loads change scrollHeight after paint). */
let bottomNavAtTopBound = false;
function syncBottomNavAtTop() {
  document.body.classList.toggle("nav-at-top", window.scrollY <= 8);
}
export function renderBottomNav(count = 0) {
  const active = bottomNavActive();
  const state = `${active}:${count}`;
  syncBottomNavAtTop();
  if (!bottomNavAtTopBound) {
    bottomNavAtTopBound = true;
    addEventListener("scroll", syncBottomNavAtTop, { passive: true });
    addEventListener("resize", syncBottomNavAtTop);
    if (typeof ResizeObserver === "function") {
      new ResizeObserver(syncBottomNavAtTop).observe(document.documentElement);
    }
  }
  let nav = document.getElementById("mobile-bottom-nav");
  if (nav && nav.dataset.state === state) return;
  const items = [
    { id: "home", href: marketRoot("/"), label: "Home", glyph: icon("house") },
    { id: "categories", href: url("categories"), label: "Categories", glyph: icon("squares-four") },
    { id: "cart", href: url("cart"), label: "Cart", glyph: icon("shopping-cart-simple") },
    { id: "account", href: url("account"), label: "Account", glyph: userSvg },
  ];
  const html = items
    .map(
      (item) =>
        `<a href="${item.href}" aria-label="${label(item.label)}"${item.id === active ? ' aria-current="page"' : ""}>${item.glyph}<span>${label(item.label)}</span>${item.id === "cart" ? `<b class="bottom-nav-badge" id="bottom-nav-cart-count" aria-hidden="true"${count ? "" : " hidden"}>${displayNumber(count)}</b>` : ""}</a>`,
    )
    .join("");
  if (!nav) {
    nav = document.createElement("nav");
    nav.id = "mobile-bottom-nav";
    nav.className = "mobile-bottom-nav";
    nav.setAttribute("aria-label", label("Quick navigation"));
    document.body.append(nav);
  }
  nav.innerHTML = html;
  nav.dataset.state = state;
}
/* Cart badge sync for pages that update the header count without a
   full header re-paint (homepage countCart). */
export function updateBottomNavCart(count) {
  const badge = document.getElementById("bottom-nav-cart-count");
  if (!badge) {
    renderBottomNav(count);
    return;
  }
  badge.textContent = displayNumber(count);
  badge.hidden = !count;
  const nav = document.getElementById("mobile-bottom-nav");
  if (nav) nav.dataset.state = `${bottomNavActive()}:${count}`;
}

/* PK-H (Top-20 #17): neutral loading skeletons — grey placeholder
   blocks with a fixed aspect-ratio image slot and text-line bars, no
   fake product names, prices or images. Callers replace them with
   real data as soon as the fetch resolves. Cards are aria-hidden;
   the caller marks the grid aria-busy while they show. */
export function skeletonGridHTML(count = 6) {
  return Array.from(
    { length: count },
    () =>
      `<div class="skeleton-card" aria-hidden="true"><span class="skeleton skeleton-media"></span><span class="skeleton skeleton-line"></span><span class="skeleton skeleton-line short"></span><span class="skeleton skeleton-line price"></span></div>`,
  ).join("");
}

/* Council Loop 11 (FE-1, scroll-append CLS P2): commerce infinite
   scroll (search / wholesale-category / superdeals, suite.js
   bindInfiniteScroll) appends each page into #search-grid with no
   reserve, so .seo-results + footer below it are shoved down a page
   height whenever an append lands while they are in the viewport —
   measured wholesale-category BN full-scroll 0.298, superdeals
   scroll 0.42/0.19. suite.js is FE-2's file this loop, so the
   reserve lives here (storefront.js is imported by both shells).
   A one-page reserve + top-up was tried first and measured worse:
   top-ups move seo/footer whenever they are in view, and scroll
   compensation to cancel that is itself counted as shift when the
   growth and the scroll land between the same pair of painted
   frames (jump-to-bottom + instant client-side append cascade:
   0.657; gradual cascade up to 3.88). So instead reserve the
   ESTIMATED FULL height up front: seo/footer sit at their final
   position from first paint and appends only fill the void above
   them — nothing below the grid ever moves. Total cards come from
   the result-count text (BN digits normalised), card height from
   the tallest first-page card; the estimate errs tall, and the
   leftover is released on the last page only while seo is below
   the fold. The sentinel is absolute (market.css) and its top is
   pinned to the actual content end on every update, so suite's
   IntersectionObserver / scroll fallback trigger geometry tracks
   loaded content, not the void bottom — gradual scrolling still
   loads ahead, and a jump to the bottom still cascades.
   Loop 11 round 2 (R1 re-scan, wholesale gradual 390 BN 2/4 FAIL
   0.93/0.56): the reserve itself was never late or under — timeline
   probes show it set before scrolling (7662px) — the shift was the
   RELEASE. Wholesale-cat has no #result-count, so the total falls
   back to totalPages×18 (36 vs the real 25) and the leftover is
   ~2718px; the old release guard only checked seo was below the
   fold BEFORE releasing, so when the delayed last page landed with
   the shopper scrolled deep into the void, releasing yanked
   seo/footer UP into the viewport (prevRect off-screen → in view,
   counted in full). Release was then made partial and post-position
   checked, but Loop 12 (wholesale jump 1280 BN 1/2, CLS 0.656)
   showed a partial release at the bottom still races: the shrink
   was computed against one scroll position and painted against
   another (scroll clamp / a following jump), yanking seo/footer
   into view. Release is now FULL-ONLY and deferred: the whole
   leftover comes off only when seo would still sit ≥200px below
   the fold AFTER the shrink, and only once the scroll position
   has been stable for 120ms (re-checked at fire time). Until then
   the leftover stays as void — scrolling back up eventually makes
   the full release safe off-screen, which is the same end state
   the partial releases reached, without any mid-void shrink. */
let lastSearchReserve = 0;
let reserveReleaseTimer = 0;
function scheduleReserveRelease(grid, old) {
  if (reserveReleaseTimer) return;
  const sy = window.scrollY;
  reserveReleaseTimer = setTimeout(() => {
    reserveReleaseTimer = 0;
    if (!grid.isConnected || document.getElementById("infinite-sentinel")) return;
    if ((parseFloat(grid.style.minHeight) || 0) !== old) return;
    /* Scroll moved since scheduling: re-evaluate from the new
       position instead of painting a shrink computed for the old
       one (the Loop 12 race). */
    if (Math.abs(window.scrollY - sy) > 1) { reserveSearchGridPage(grid); return; }
    const cards = [...grid.children];
    const contentH = cards.length
      ? cards[cards.length - 1].getBoundingClientRect().bottom - grid.getBoundingClientRect().top
      : 0;
    const leftover = old - contentH;
    const below = document.querySelector(".seo-results") || document.querySelector(".suite-footer, footer");
    if (leftover <= 1 || (below && below.getBoundingClientRect().top - window.innerHeight - 200 >= leftover)) {
      grid.style.minHeight = "";
      lastSearchReserve = 0;
    }
  }, 120);
}
/* Council Loop 20 (FIX-FE1, superdeals fast-scroll strand 270/275):
   suite.js disarms its infinite scroll after every page load
   (armed=false) and only re-arms when the IntersectionObserver
   reports the sentinel NOT intersecting. On a fast scroll that
   not-intersecting entry can arrive while the fetch is still in
   flight; loadNext then sets armed=false on completion and no
   further IO transition ever fires (the sentinel stays above the
   viewport), so the last page never loads while parked at the
   bottom — a synthetic scroll event cannot help, suite's fallback
   also goes through the disarmed loadNext. suite's sentinel CLICK
   handler is the one path that re-arms (armed=true) before loading,
   and its loading flag dedupes, so when the sentinel is already
   above the viewport with pages remaining, click it. Checked on
   every reserve update (each append), on scroll, and on a short
   recheck timer while a load is in flight / the click handler is
   not bound yet (capped per page; an error state stops the timer
   because its text matches none of the states below). */
let sentinelNudgeTimer = 0;
let sentinelNudgeTries = 0;
let sentinelNudgeNext = 0;
function nudgePastSentinel() {
  const sentinel = document.getElementById("infinite-sentinel");
  if (!sentinel) return;
  const next = Number(sentinel.dataset.nextPage);
  const total = Number(sentinel.dataset.totalPages);
  if (!(next >= 2 && next <= total)) return;
  if (next !== sentinelNudgeNext) { sentinelNudgeNext = next; sentinelNudgeTries = 0; }
  if (sentinel.getBoundingClientRect().bottom >= 0) { sentinelNudgeTries = 0; return; }
  const txt = sentinel.textContent.trim();
  const ready = txt === "" || txt === "Scroll to load more" || txt === "আরও দেখতে স্ক্রল করুন";
  const loading = txt === "Loading more…" || txt === "আরও লোড হচ্ছে…";
  if (ready) sentinel.click();
  if ((ready || loading) && sentinelNudgeTries < 40 && !sentinelNudgeTimer) {
    sentinelNudgeTries += 1;
    sentinelNudgeTimer = setTimeout(() => { sentinelNudgeTimer = 0; nudgePastSentinel(); }, 300);
  }
}
function searchGridTotalCards(sentinel, loaded) {
  const countEl = document.getElementById("result-count");
  if (countEl) {
    const text = countEl.textContent.replace(/[\u09E6-\u09EF]/g, (d) => String(d.charCodeAt(0) - 0x09e6));
    const nums = (text.match(/\d+/g) || []).map(Number);
    const total = nums.length ? Math.max(...nums) : 0;
    if (total >= loaded && total <= 10000) return total;
  }
  const pages = Number(sentinel.dataset.totalPages) || 0;
  return pages > 0 ? pages * 18 : loaded;
}
function reserveSearchGridPage(grid) {
  /* Suite repaint replaces the grid element mid-scroll: restore the
     prior reserve BEFORE any getBoundingClientRect below forces
     layout on the collapsed page — that forced layout clamps the
     scroll position and seo/footer re-enter the viewport as a
     counted shift. */
  if (!grid.style.minHeight && lastSearchReserve > 0 && window.scrollY > 0) {
    grid.style.minHeight = `${lastSearchReserve}px`;
  }
  const sentinel = document.getElementById("infinite-sentinel");
  const below = document.querySelector(".seo-results") || document.querySelector(".suite-footer, footer");
  if (!sentinel) {
    /* Last page landed: release the leftover estimate FULL-ONLY,
       deferred until the scroll position is stable, and only when
       seo/footer stay ≥200px below the fold AFTER the shrink (see
       header note — partial mid-void shrinks raced the scroll
       position on wholesale jump, Loop 12 CLS 0.656). Otherwise the
       leftover stays as a gap above seo and the scroll listener
       below retries as the shopper scrolls back up. */
    const old = parseFloat(grid.style.minHeight) || 0;
    if (old > 0) {
      lastSearchReserve = Math.max(lastSearchReserve, old);
      const cards = [...grid.children];
      const contentH = cards.length
        ? cards[cards.length - 1].getBoundingClientRect().bottom - grid.getBoundingClientRect().top
        : 0;
      const leftover = old - contentH;
      if (leftover <= 1) {
        grid.style.minHeight = "";
        lastSearchReserve = 0;
      } else if (below && below.getBoundingClientRect().top - window.innerHeight - 200 >= leftover) {
        scheduleReserveRelease(grid, old);
      }
    }
    return;
  }
  const cards = [...grid.children];
  if (!cards.length) return;
  const cs = getComputedStyle(grid);
  const cols = Math.max(1, cs.gridTemplateColumns.split(" ").filter(Boolean).length);
  const gap = parseFloat(cs.rowGap) || 0;
  const cardH = Math.max(...cards.map((c) => c.getBoundingClientRect().height));
  if (!cardH) return;
  const contentH = cards[cards.length - 1].getBoundingClientRect().bottom - grid.getBoundingClientRect().top;
  /* Pin the sentinel to the loaded-content end (see header note).
     Grid and sentinel are siblings sharing an offsetParent. */
  sentinel.style.top = `${Math.round(grid.offsetTop + contentH)}px`;
  /* Loop 15 FE-1 (P3): the old estimate — tallest first-page card ×
     (rows + 2) — systematically over-reserved (superdeals leftover
     1,335px @1280 EN, 3,598px @390 BN), and the one release that
     landed with seo in view shifted 0.033. Estimate from the MEAN
     row height of the loaded page instead (rows grouped by offsetTop,
     row height = tallest card in the row — the grid's own geometry),
     plus ONE safety row: outgrowing the reserve near the end would
     move seo/footer then, and growth cannot be guarded the way
     release can. Measured against the settled superdeals grid this
     lands ~0.7k/2.1k tall instead of 1.3k/3.6k, still never under. */
  const rowHeights = new Map();
  for (const card of cards) {
    const top = card.offsetTop;
    rowHeights.set(top, Math.max(rowHeights.get(top) ?? 0, card.getBoundingClientRect().height));
  }
  const meanRowH = rowHeights.size
    ? [...rowHeights.values()].reduce((sum, h) => sum + h, 0) / rowHeights.size
    : cardH;
  const totalRows = Math.ceil(searchGridTotalCards(sentinel, cards.length) / cols) + 1;
  const estimated = Math.ceil(totalRows * meanRowH + Math.max(0, totalRows - 1) * gap);
  const old = parseFloat(grid.style.minHeight) || 0;
  /* Freeze the estimate after first paint: recomputing it as taller
     cards arrive (or padding a page ahead of content) grows the
     reserve near the end and moves seo/footer in view (measured
     single 0.33/0.25 shift at cascade end). Afterwards the reserve
     grows only by actual content excess over the estimate. */
  const desired = old > 0 && sentinel.dataset.nextPage !== "2"
    ? Math.max(old, Math.ceil(contentH))
    : estimated;
  if (sentinel.dataset.nextPage === "2" && window.scrollY === 0) {
    /* Fresh paint at the top: set the full reserve before seo has
       painted at any other position. */
    if (desired !== old) grid.style.minHeight = `${desired}px`;
    lastSearchReserve = desired;
    return;
  }
  /* Afterwards the reserve only ever grows (estimate refinement);
     shrinking it in view would move seo/footer. */
  if (desired > old + 1) {
    grid.style.minHeight = `${desired}px`;
    lastSearchReserve = desired;
  } else {
    lastSearchReserve = Math.max(lastSearchReserve, old);
  }
  /* Jump-to-bottom stall: with the sentinel pinned to the content
     end, a jump past it leaves it above the viewport — IO never
     intersects and suite's scroll fallback only runs on scroll
     events, which stop firing once parked at the bottom, so loading
     stalls (measured stuck at 36/275, and at 270/275 on Loop 20's
     fast scroll, where the synthetic scroll event this used to send
     hit suite's disarmed loadNext and no-oped). nudgePastSentinel
     re-arms via the sentinel's click handler instead; each append
     re-checks here, cascading to the last page. */
  nudgePastSentinel();
}
if (typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
  /* Loop 15 FE-1: BN search h1 stayed raw English ("Dress Shoes")
     although every sub name is in the dictionary — suite.js renders
     the title from state.sub without label(), and that file is not
     FE-1's this loop. Same DOM-sweep pattern as the reserve below
     (and swapNoImageText above): when the painted .search-title is
     exactly the ?sub= value, swap in its dictionary label; the
     document title (derived from the h1) is fixed the same way.
     The header search box keeps the English term on purpose — it is
     the live query value, and submitting the Bangla label as q=
     would dead-end. */
  const localizeSearchTitle = () => {
    if (storeLanguage() !== "bn") return;
    const sub = new URLSearchParams(location.search).get("sub");
    if (!sub) return;
    const localized = label(sub);
    if (!localized || localized === sub) return;
    const title = document.querySelector(".search-title");
    if (title && title.textContent.trim() === sub)
      title.textContent = localized;
    if (document.title.startsWith(sub + " ·"))
      document.title = localized + document.title.slice(sub.length);
  };
  let lastGrid = null;
  let lastCount = -1;
  const checkSearchGrid = () => {
    localizeSearchTitle();
    const grid = document.getElementById("search-grid");
    if (!grid) { lastGrid = null; lastCount = -1; return; }
    const count = grid.children.length;
    const sentinelGone = !document.getElementById("infinite-sentinel");
    if (grid === lastGrid && count === lastCount && !sentinelGone) return;
    lastGrid = grid;
    lastCount = count;
    reserveSearchGridPage(grid);
  };
  new MutationObserver(checkSearchGrid).observe(document.documentElement, { childList: true, subtree: true });
  /* Release a leftover last-page reserve once it scrolls off-screen.
     While pages remain, a fast scroll that jumps the sentinel above
     the viewport must still load the next page (Loop 20 FIX-FE1) —
     the append-time check in reserveSearchGridPage only runs when a
     page lands, so check on scroll too. */
  window.addEventListener("scroll", () => {
    if (document.getElementById("infinite-sentinel")) { nudgePastSentinel(); return; }
    const grid = document.getElementById("search-grid");
    if (grid?.style.minHeight) reserveSearchGridPage(grid);
  }, { passive: true });
}

export function bindStorefrontHeader(container, onDelivery) {
  if (typeof onDelivery === "function") headerDeliveryCallback = onDelivery;
  /* Council Loop 3 (FX3-FE-B, P3): idempotent — in-place navigation
     into deals re-paints the header via storefrontHeader() and then
     re-binds, and a second bind used to append a second drawer +
     mega-menu (duplicate #mega-menu), a second setInterval, and a
     second copy of every document/window listener, so one click
     toggled menus twice. The listeners are delegated from the
     container / document, so the first bind keeps serving every
     repaint; a re-bind on the same header is a no-op beyond the
     delivery callback above. (A bind on a DIFFERENT container still
     builds fresh nodes, as before — one header per document, so that
     path never runs in practice.) */
  if (headerBindState?.container === container) return;
  headerBindState = { container };
  headerContainer = container;
  const drawer = document.createElement("dialog");
  drawer.className = "market-drawer delivery-dialog";
  drawer.setAttribute("aria-labelledby", "market-drawer-title");
  document.body.append(drawer);
  const menu = document.createElement("div");
  menu.className = "mega-menu";
  menu.id = "mega-menu";
  menu.hidden = true;
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", label("All categories"));
  document.body.append(menu);
  buildMegaMenu(menu);
  /* Hover-open flags: a tap fires mouseenter before click, so a click
     right after a hover-open must not immediately toggle the menu shut
     again. Keyboard clicks (event.detail === 0) always toggle. */
  let hoverOpened = "";
  /* When a hover last opened a panel (ms). A real tap fires
     mouseover just before click; the click guard below only eats a
     click within 350ms of that hover-open. An older hover-open (the
     user read the panel, then clicked to dismiss it) must toggle. */
  let hoverOpenedAt = 0;
  /* Loop 7 (I2): the language pick is kept here (not in the panel
     binding below) because the panel buttons are handled by the
     delegated click listener in this same function. */
  let pickedLanguage = storeLanguage();
  container.addEventListener("click", (event) => {
    const sellerLogin = event.target.closest("[data-seller-login]");
    if (sellerLogin && !isLoggedIn() && new URLSearchParams(location.search).get("view") === "seller") {
      event.preventDefault(); closeAccountMenu(container); showLogin(); return;
    }
    const accountBtn = event.target.closest("[data-account]");
    if (accountBtn) {
      const action = accountBtn.dataset.account;
      if (action === "sign-in") { closeAccountMenu(container); showLogin(); return; }
      if (action === "register") { closeAccountMenu(container); showRegister(); return; }
      if (action === "sign-out") {
        closeAccountMenu(container);
        logout().catch(() => {});
        return;
      }
    }
    /* Loop 7 (I2): language pick / Save — delegated, because the
       panel buttons are re-rendered on every paintHeader() and the
       direct listeners bound at module load never attached (the
       panel did not exist yet), so BN → Save did nothing on commerce
       pages. Picking updates aria-pressed; Save applies + reloads. */
    const langBtn = event.target.closest("[data-language]");
    if (langBtn) {
      if (langBtn.dataset.language === "save") {
        /* Always dismiss the panel on Save — it used to stay open
           when the picked language matched the current one (only a
           change reloaded the page away). */
        setLanguagePanel(container, false);
        if (pickedLanguage !== storeLanguage()) {
          updateLanguage(pickedLanguage);
          location.reload();
        }
        return;
      }
      pickedLanguage = langBtn.dataset.language;
      if (langBtn.closest(".rd-lang") && pickedLanguage !== storeLanguage()) { updateLanguage(pickedLanguage); location.reload(); return; }
      container.querySelectorAll("[data-language]").forEach((other) => {
        if (other.dataset.language !== "save")
          other.setAttribute("aria-pressed", String(other.dataset.language === pickedLanguage));
      });
      return;
    }
    const trigger = event.target.closest("[data-header]");
    if (!trigger) return;
    const kind = trigger.dataset.header;
    if (kind === "categories") {
      /* Owner order 2026-12-19: All Categories click goes to the
         categories page; hover still opens the mega menu. */
      location.href = url("categories");
      return;
    }
    if (kind === "more") {
      if (hoverOpened === "more" && event.detail !== 0) return;
      toggleMoreMenu(container, trigger);
      return;
    }
    if (kind === "account") {
      /* Click pins the menu (2026-12-22 fix): a tap/click right after
         a hover-open used to be eaten forever, so the menu stayed
         hover-only and vanished on mouse-leave before the user could
         reach an item. Within 350ms of the hover-open, the click
         pins it open (click-opened: stays until outside click /
         Escape / item click); a later click toggles it shut. */
      const accountMenu = container.querySelector(".account-menu");
      if (
        accountMenu && !accountMenu.hidden &&
        accountMenu.dataset.openedBy === "hover" &&
        event.detail !== 0 && Date.now() - hoverOpenedAt < 350
      ) {
        accountMenu.dataset.openedBy = "click";
        hoverOpened = "";
        return;
      }
      hoverOpened = "";
      closeMoreMenu(container);
      toggleAccountMenu(container, trigger);
      return;
    }
    if (kind === "image-search") {
      openImagePanel(container);
      return;
    }
    if (kind === "app") {
      /* Loop 7 (I2): same hover guard as account/More/mega — a tap
         fires mouseover before click, so a click right after a
         hover-open must not toggle the panel shut. Keyboard clicks
         (event.detail === 0) always toggle. */
      if (hoverOpened === "app" && event.detail !== 0) return;
      toggleHeaderPanel(container, ".app-panel", trigger);
      return;
    }
    if (kind === "language") {
      /* Hover-then-click guard with a 350ms window (see hoverOpenedAt):
         a tap fires mouseover first, so a click right after a
         hover-open must not toggle shut; a later click closes the
         panel. Without the window the second click was eaten
         forever once the mouse had touched the panel. */
      if (hoverOpened === "language" && event.detail !== 0 && Date.now() - hoverOpenedAt < 350) return;
      hoverOpened = "";
      const langPanel = container.querySelector(".language-panel");
      setLanguagePanel(container, langPanel?.hidden ?? true, trigger, "click");
      return;
    }
    if (kind !== "delivery") return;
    drawer.innerHTML = `
      <header class="market-drawer-title">
        <h2 id="market-drawer-title">${label("Delivery location")}</h2>
        <form method="dialog"><button type="submit" aria-label="${label("Close")}">${icon("x")}</button></form>
      </header>
      <form class="market-destination"><label>${label("City")}<select name="city">${deliveryCities.map((city) => `<option value="${city}" ${city === deliveryCity() ? "selected" : ""}>${label(city)}</option>`).join("")}</select></label><button class="solid">${label("Save location")}</button></form>`;
    drawer.showModal();
  });
  /* Hover-open + mouse-leave close (H-01/H-13/X-12): account, More and
     the mega-menu all open instantly on hover and close on mouse-leave.
     The 150 ms timer bridges the gap between a trigger and its
     body-level panel (mega-menu / More menu). */
  let hoverTimer = 0;
  const later = (fn) => { clearTimeout(hoverTimer); hoverTimer = setTimeout(fn, 150); };
  /* Account menu close delay (2026-12-22): mouse-leave used to close
     instantly, and the 10px gap between trigger and menu meant the
     menu died before the pointer reached it. 300ms + the CSS bridge
     over the gap; click-pinned menus never close on mouse-leave. */
  let accountCloseTimer = 0;
  /* Loop 8 (J2): account / More / mega hover used to hang direct
     listeners on the wrap nodes captured here — the same dead pattern
     Loop 7 (I2) fixed for app/language: this bind runs once at module
     load, before the first paintHeader() renders the header, so those
     queries were null and hover never opened any of the three menus
     (only the delegated click worked). They are delegated from the
     container in the mouseover/mouseout listeners below, exactly like
     app/language. The mega-menu panel itself is body-level and created
     once here, so its own direct listeners stay. */
  menu.addEventListener("mouseenter", () => clearTimeout(hoverTimer));
  menu.addEventListener("mouseleave", () => { hoverOpened = ""; closeMegaMenu(menu); });
  /* Loop 7 (I2): the app/language panels used to hang their hover
     listeners on the wrap nodes captured here — but this bind runs
     once at module load, before the first paintHeader() renders the
     header, so those queries were null and hover never opened either
     panel (only the delegated click above worked); later re-paints
     would detach direct listeners anyway. Delegate from the container
     instead (mouseover/mouseout bubble): the wraps are looked up live
     on every event, so hover opens the panels on every paint, and the
     hoverOpened flag above keeps a hover-then-click from toggling
     them shut. */
  const setHeaderPanel = (selector, triggerSelector, open) => {
    const panel = container.querySelector(selector);
    if (panel) panel.hidden = !open;
    container.querySelector(triggerSelector)?.setAttribute("aria-expanded", String(open));
  };
  container.addEventListener("mouseover", (event) => {
    /* Loop 8 (J2): account / More / mega hover, delegated — see the
       note above. The wraps are looked up live on every event, so
       hover opens the menus on every paint. */
    if (event.target.closest(".market-account-wrap")) {
      clearTimeout(hoverTimer);
      clearTimeout(accountCloseTimer);
      const accountMenu = container.querySelector(".account-menu");
      if (!accountMenu || accountMenu.hidden) {
        hoverOpened = "account";
        hoverOpenedAt = Date.now();
        openAccountMenu(container, "hover");
      }
    } else if (event.target.closest(".nav-more, .nav-more-menu")) {
      clearTimeout(hoverTimer);
      hoverOpened = "more";
      openMoreMenu(container, container.querySelector(".nav-more"));
    } else if (event.target.closest(".all-categories-btn")) {
      clearTimeout(hoverTimer);
      hoverOpened = "mega";
      closeMoreMenu(container);
      openMegaMenu(menu);
    } else if (event.target.closest(".market-app-wrap")) {
      hoverOpened = "app";
      setHeaderPanel(".app-panel", "[data-header='app']", true);
    } else if (event.target.closest(".market-language-wrap")) {
      hoverOpened = "language";
      /* Only open (and anchor) when the panel is shut. If it is
         already open (clicked), moving the mouse onto it must not
         yank it back to the wrap's position. */
      const langPanel = container.querySelector(".language-panel");
      if (!langPanel || langPanel.hidden) {
        hoverOpenedAt = Date.now();
        const wrap = event.target.closest(".market-language-wrap");
        setLanguagePanel(container, true, wrap.querySelector("[data-header='language']") || wrap, "hover");
      }
    }
  });
  container.addEventListener("mouseout", (event) => {
    const accountWrap = event.target.closest(".market-account-wrap");
    if (accountWrap && !accountWrap.contains(event.relatedTarget)) {
      const accountMenu = container.querySelector(".account-menu");
      /* Click-pinned menu: mouse-leave never closes it. */
      if (accountMenu && accountMenu.dataset.openedBy !== "click") {
        clearTimeout(accountCloseTimer);
        accountCloseTimer = setTimeout(() => {
          if (accountWrap.matches(":hover")) return;
          if (hoverOpened === "account") hoverOpened = "";
          closeAccountMenu(container);
        }, 300);
      }
    }
    /* More's trigger and menu are siblings, not a shared wrap: leaving
       the trigger for the menu must not close it (the 150 ms timer
       bridges the gap); leaving the menu itself closes at once. */
    const moreBtn = event.target.closest(".nav-more");
    if (
      moreBtn &&
      !moreBtn.contains(event.relatedTarget) &&
      !event.relatedTarget?.closest?.(".nav-more-menu")
    ) {
      later(() => { if (hoverOpened === "more") hoverOpened = ""; closeMoreMenu(container); });
    }
    const moreMenu = event.target.closest(".nav-more-menu");
    if (moreMenu && !moreMenu.contains(event.relatedTarget)) {
      if (hoverOpened === "more") hoverOpened = "";
      closeMoreMenu(container);
    }
    /* The mega panel is body-level: leaving the button for the panel
       must not close it — the timer re-checks :hover before closing. */
    const catBtn = event.target.closest(".all-categories-btn");
    if (catBtn && !catBtn.contains(event.relatedTarget)) {
      later(() => {
        if (menu.matches(":hover")) return;
        if (hoverOpened === "mega") hoverOpened = "";
        closeMegaMenu(menu);
      });
    }
    const appWrap = event.target.closest(".market-app-wrap");
    if (appWrap && !appWrap.contains(event.relatedTarget)) {
      if (hoverOpened === "app") hoverOpened = "";
      setHeaderPanel(".app-panel", "[data-header='app']", false);
    }
    const langWrap = event.target.closest(".market-language-wrap");
    if (langWrap && !langWrap.contains(event.relatedTarget)) {
      if (hoverOpened === "language") hoverOpened = "";
      /* Mouse-leave only closes a hover-opened panel. A click-opened
         panel stays until an explicit close — otherwise moving the
         mouse off the panel would shut it and the very click meant
         to dismiss it would re-open it. */
      const langPanel = container.querySelector(".language-panel");
      if (langPanel && langPanel.dataset.openedBy === "hover") setLanguagePanel(container, false);
    }
  });
  /* Language panel: pick EN/BN, Save applies it (reload, as before).
     Loop 7 (I2): the clicks are handled by the delegated listener
     above — the direct binding that used to live here ran at module
     load, before the header existed, so picking a language and Save
     did nothing on commerce pages. */
  /* Account trigger follows login state (H-01): "Welcome / Sign in /
     Register" signed out, "Welcome back / My Account" signed in. */
  /* Signed-in profile paint (2026-12-10 user order, revised same
     night): signed in, the header Account button shows ONLY the
     profile picture — avatar_url image when the cached /auth/me
     has one, else an orange circle with the initial. No name, no
     person icon, and never a dropdown caret (CSS hides the icon +
     label under .authed). Signed out: person icon + "Account". */
  const paintAccountProfile = () => {
    const authed = (() => { try { return isLoggedIn(); } catch { return false; } })();
    const me = authed
      ? (() => { try { return read("seller-api-cache", {})?.me; } catch { return undefined; } })()
      : undefined;
    const name = typeof me?.name === "string" ? me.name.trim() : "";
    const avatarEl = container.querySelector("[data-account-avatar]");
    if (avatarEl) {
      avatarEl.hidden = !authed;
      const pic = typeof me?.avatar_url === "string" ? me.avatar_url.trim() : "";
      if (authed && /^(https?:\/\/|\/)/.test(pic)) {
        const img = document.createElement("img");
        img.src = pic;
        img.alt = "";
        img.referrerPolicy = "no-referrer";
        /* Broken/blocked provider pic: fall back to the initial. */
        avatarEl.classList.add("nk-avatar-loading");
        img.addEventListener("load", () => avatarEl.classList.remove("nk-avatar-loading"), { once: true });
        img.addEventListener("error", () => {
          avatarEl.classList.remove("nk-avatar-loading");
          avatarEl.textContent = name ? name[0].toUpperCase() : "✓";
        }, { once: true });
        avatarEl.replaceChildren(img);
      } else {
        avatarEl.textContent = authed ? (name ? name[0].toUpperCase() : "✓") : "";
      }
    }
  };
  const syncAccountTrigger = () => {
    const authed = (() => { try { return isLoggedIn(); } catch { return false; } })();
    /* Loop 8 (J2): the wrap was captured at bind time (before the first
       paint), so this toggle never ran — look it up live like the
       delegated hover above. */
    container.querySelector(".market-account-wrap")?.classList.toggle("authed", authed);
    const small = container.querySelector("[data-account-small]");
    const strong = container.querySelector("[data-account-strong]");
    if (small) small.textContent = authed ? label("Welcome back") : label("Welcome");
    if (strong) strong.textContent = authed ? label("My Account") : label("Sign in / Register");
    paintAccountProfile();
  };
  window.addEventListener("nook:auth-changed", syncAccountTrigger);
  syncAccountTrigger();
  /* Loop 14 (L14-A P3): the seller link above is painted from the
     cached role in "seller-api-cache" — but that cache was only
     invalidated by seller.js, which loads on seller pages. On every
     other page a token swap (buyer -> demo seller, sign-out ->
     buyer sign-in) left the stale role painted forever, even across
     a reload. So the header revalidates the role itself: one
     GET /auth/me per mount (and on every nook:auth-changed), the
     cache is refreshed from the live answer (merged, never wiped —
     seller.js keeps store/dashboard data in the same key), and the
     link label is re-painted live. Logged-out mounts never call
     /auth/me at all, and the check passes authRequired: false so an
     expired token never pops the sign-in modal from a background
     role check. */
  const saveSellerMe = (meValue) => {
    try { write("seller-api-cache", { ...read("seller-api-cache", {}), me: meValue }); } catch { /* storage unavailable — link just keeps the painted value */ }
  };
  const syncSellerLink = () => {
    const seller = cachedIsSeller();
    const span = container.querySelector("[data-seller-link]");
    if (span) span.textContent = label(seller ? "Seller Center" : "Seller Log In");
    /* Become-a-Seller entries (utility bar, commerce nav, footer):
       seller -> "Seller" to the dashboard; anyone else unchanged. */
    const full = container.querySelector("[data-seller-cta-full]");
    if (full) full.textContent = seller ? t("Seller", "সেলার") : label("Become a Seller");
    const short = container.querySelector("[data-seller-cta-short]");
    if (short) short.textContent = seller ? t("Seller", "সেলার") : t("Sell", "বিক্রি");
    const nav = container.querySelector("[data-seller-nav]");
    if (nav) nav.textContent = seller ? t("Seller", "সেলার") : label("Sell on Nook");
    const footer = document.querySelector("[data-seller-footer]");
    if (footer) {
      footer.textContent = seller ? t("Seller", "সেলার") : label("Sell on Nook");
      footer.setAttribute("href", seller ? "/commerce.html?view=seller" : "/commerce.html?view=seller-register");
      footer.removeAttribute("data-i18n");
    }
  };
  let headerMeValidated = false;
  let headerMeLoading = false;
  const revalidateHeaderRole = async () => {
    if (headerMeValidated || headerMeLoading) return;
    if (!isLoggedIn()) { headerMeValidated = true; syncSellerLink(); return; }
    headerMeLoading = true;
    try {
      const user = await api("/api/v1/auth/me", { authRequired: false });
      saveSellerMe(user ? { id: user.id, email: user.email, name: user.name, role: user.role, account_type: user.account_type || user.role, roles: Array.isArray(user.roles) ? user.roles : [user.role], avatar_url: user.avatar_url || null } : null);
      headerMeValidated = true;
    } catch (err) {
      // 401 (expired token): clear the stale role so the link falls
      // back to "Seller Log In". Anything else leaves the cached
      // value, so a transient failure cannot flip the link.
      if (err?.status === 401) {
        saveSellerMe(null);
        headerMeValidated = true;
      }
    } finally {
      headerMeLoading = false;
      syncSellerLink();
      paintAccountProfile();
    }
  };
  window.addEventListener("nook:auth-changed", () => {
    // Token swapped in this page: the cached role belongs to the
    // previous account — drop it, then re-resolve from the live user.
    headerMeValidated = false;
    saveSellerMe(null);
    syncSellerLink();
    void revalidateHeaderRole();
  });
  syncSellerLink();
  void revalidateHeaderRole();
  /* Council Loop 4 (SFE1, deals-header parity): the search department
     <select> is painted at boot from the static taxonomy (42 rows),
     but the API appends 5 more departments (industrial, kindle,
     movies, music, prime) via refreshDepartments() — the commerce
     header re-paints after that merge and carries the full 49, while
     this header kept the boot list. Rebuild the select from the
     merged list once it lands, keeping the current selection, so
     both headers carry the same full 49 options. (Loop 14 used to
     trim this to the 29 non-empty departments; parity requires the
     full list, as commerce already shows it.) departmentLabel()
     takes the TAXONOMY index for its Bangla label — the API rows sit
     at the end of the merged list, in the same order the dictionary
     expects. On a failed fetch the boot list stays — no regression. */
  void (async () => {
    const select = container.querySelector("#search-department");
    if (!select) return;
    let res;
    try { res = await refreshDepartments(); } catch { return; }
    if (!res?.ok) return;
    const current = select.value || department || "all";
    if (select.options.length === departments.length + 2) return; // already full
    /* Whitespace mirrors the storefrontHeader() template exactly (newlines
       + indentation around the static options), so the rebuilt select is
       byte-identical to the commerce header's, not just option-identical. */
    select.innerHTML =
      `\n          <option value="all">${label("All")}</option>\n          <option value="deals" ${current === "deals" ? "selected" : ""}>${label("Today's deals")}</option>\n          ` +
      departments.map(([key, name], index) => `<option value="${key}" ${key === current ? "selected" : ""}>${esc(departmentLabel(name, index))}</option>`).join("") +
      `\n        `;
    select.value = current;
  })();
  /* Keyboard shortcuts (H-07): Alt+/ focuses search, Shift+Alt+C opens
     the cart. Ignored while typing in a field (except Escape paths). */
  document.addEventListener("keydown", (event) => {
    if (!event.altKey || event.target.matches("input, textarea, select")) return;
    if (event.key === "/") {
      event.preventDefault();
      container.querySelector("#search")?.focus();
    } else if (event.shiftKey && (event.key === "C" || event.key === "c")) {
      event.preventDefault();
      const cartBtn = container.querySelector("#cart-button");
      if (cartBtn) cartBtn.click();
      else location.href = url("cart");
    }
  });
  /* Rotating search placeholder (H-03): a real subcategory term, cycled
     while the box is empty and unfocused. Query the input fresh each
     tick — the header re-paints on commerce renders, detaching the
     node captured at bind time. Loop 18 FE-1: applySearchPlaceholder
     shortens the term when it would clip in the commerce band. */
  setInterval(() => {
    const input = container.querySelector("#search");
    if (!input || input.value || document.activeElement === input) return;
    searchPlaceholderAt = (searchPlaceholderAt + 1) % trendingPlaceholderTerms().length;
    applySearchPlaceholder(input);
  }, 4000);
  /* Crossing into/out of the squeezed band restores/shortens at once
     instead of waiting for the next rotation tick. */
  window.addEventListener("resize", () => applySearchPlaceholder(container.querySelector("#search")));
  drawer.addEventListener("click", (event) => {
    if (event.target === drawer) {
      const { left, top, right, bottom } = drawer.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) drawer.close();
    }
  });
  drawer.addEventListener("submit", (event) => {
    if (!event.target.matches(".market-destination")) return;
    event.preventDefault();
    const fields = new FormData(event.target);
    const city = fields.get("city");
    if (!deliveryCities.includes(city)) return;
    write("delivery-city", city);
    container.querySelector("[data-delivery-label]").textContent = label(city);
    headerDeliveryCallback?.(city);
    drawer.close();
  });
  /* Search by image (demo): no image recognition exists — the file name's
     words are used as a keyword search, and the choice is stated in the
     search box. Camera-style filenames (IMG_20261128, DSC_0042) carry no
     meaningful words, so those are announced instead of running a silent
     0-result search. */
  const imageInput = document.createElement("input");
  imageInput.type = "file";
  imageInput.accept = "image/*";
  imageInput.hidden = true;
  imageInput.setAttribute("aria-hidden", "true");
  document.body.append(imageInput);
  /* Search-by-image panel (H-05): ~290px dropdown under the search bar —
     title + X, dashed drop zone, red "Upload a photo" pill, CTRL+V
     footnote. The upload handling itself stays the existing honest
     filename-keyword demo (no visual matching is faked). */
  const imagePanel = container.querySelector("#search-image-panel");
  const closeImagePanel = () => { if (imagePanel) imagePanel.hidden = true; };
  imagePanel?.querySelector("[data-image-panel='close']")?.addEventListener("click", closeImagePanel);
  imagePanel?.querySelector("[data-image-panel='upload']")?.addEventListener("click", () => imageInput.click());
  const imageDrop = imagePanel?.querySelector("[data-image-panel='drop']");
  imageDrop?.addEventListener("dragover", (event) => { event.preventDefault(); imageDrop.classList.add("dragging"); });
  imageDrop?.addEventListener("dragleave", () => imageDrop.classList.remove("dragging"));
  imageDrop?.addEventListener("drop", (event) => {
    event.preventDefault();
    imageDrop.classList.remove("dragging");
    const file = event.dataTransfer?.files?.[0];
    if (file) { closeImagePanel(); runImageSearch(file); }
  });
  document.addEventListener("paste", (event) => {
    if (!imagePanel || imagePanel.hidden) return;
    const file = [...(event.clipboardData?.files ?? [])].find((f) => f.type.startsWith("image/"));
    if (file) { event.preventDefault(); closeImagePanel(); runImageSearch(file); }
  });
  document.addEventListener("click", (event) => {
    if (imagePanel && !imagePanel.hidden && !event.target.closest("#search-image-panel") && !event.target.closest("[data-header='image-search']"))
      closeImagePanel();
  });
  /* One-line note under the search box (role=status so it is announced).
     Shown immediately when a filename yields no keywords, and after the
     next page load (via sessionStorage) when filename keywords were used.
     Council Loop 4 (SFE1, deals-header parity): the note element lives
     in the storefrontHeader() markup now (so a commerce repaint keeps
     it) — bind reuses it, creating one only if the markup lacks it.
     showImageNote re-queries the live element each time: on commerce
     bind runs before the first paintHeader(), so a node captured here
     would be detached after the repaint. */
  const imageNoteEl = () => container.querySelector(".search-image-note");
  if (!imageNoteEl()) {
    const created = document.createElement("p");
    created.className = "search-image-note";
    created.setAttribute("role", "status");
    created.hidden = true;
    container.querySelector("#search-form")?.after(created);
  }
  const showImageNote = (text) => {
    const el = imageNoteEl();
    if (!el) return;
    el.textContent = text;
    el.hidden = false;
  };
  try {
    const pending = sessionStorage.getItem("nook-image-search-note");
    if (pending) {
      sessionStorage.removeItem("nook-image-search-note");
      showImageNote(pending);
    }
  } catch {}
  const GENERIC_IMAGE_WORDS = new Set(["img", "dsc", "pxl", "image", "photo", "screenshot", "pic", "jpeg", "jpg", "whatsapp"]);
  function runImageSearch(file) {
    if (!file) return;
    const words = file.name
      .replace(/\.[^.]+$/, "")
      .split(/[^a-zA-Z0-9]+/)
      .filter((word) => word.length > 2)
      .filter((word) => /[a-zA-Z]/.test(word) && !GENERIC_IMAGE_WORDS.has(word.toLowerCase()))
      .slice(0, 3);
    const search = container.querySelector("#search");
    if (search && words.length) {
      search.value = words.join(" ");
      try {
        sessionStorage.setItem(
          "nook-image-search-note",
          `Image search matched filename keywords only (“${words.join(" ")}”) — no image recognition.`,
        );
      } catch {}
      search.closest("form")?.requestSubmit();
    } else if (search) {
      /* Filename had no usable words — say so instead of submitting a
         silent 0-result search. */
      showImageNote("Couldn't guess keywords from that filename — try typing instead.");
      search.focus();
    }
    imageInput.value = "";
  }
  imageInput.addEventListener("change", () => runImageSearch(imageInput.files?.[0]));
  /* Search suggestions dropdown: product names, brands, departments.
     Keyboard: ArrowUp/ArrowDown move a roving highlight, Enter picks the
     highlighted suggestion, Escape closes. The listbox/option roles and
     aria-expanded / aria-activedescendant keep screen readers in sync. */
  const searchInput = container.querySelector("#search");
  const suggestBox = container.querySelector("#search-suggest");
  let suggestActive = -1;
  const suggestOptions = () => suggestBox ? [...suggestBox.querySelectorAll("[data-suggest],[data-suggest-brand],[data-suggest-dept],[data-suggest-trend]")] : [];
  const closeSuggest = () => {
    if (suggestBox) suggestBox.hidden = true;
    suggestActive = -1;
    searchInput?.removeAttribute("aria-activedescendant");
    searchInput?.setAttribute("aria-expanded", "false");
  };
  const highlightSuggest = (index) => {
    const options = suggestOptions();
    if (!options.length) return;
    suggestActive = (index + options.length) % options.length;
    options.forEach((option, i) => {
      const on = i === suggestActive;
      option.setAttribute("aria-selected", String(on));
      option.classList.toggle("active", on);
      if (on) searchInput?.setAttribute("aria-activedescendant", option.id);
    });
  };
  /* Suggest click must win over input blur: without this, the 150 ms
     blur timer can hide the dropdown before the click dispatches and the
     suggestion is lost. mousedown preventDefault keeps focus on the input. */
  if (suggestBox) {
    suggestBox.addEventListener("mousedown", (event) => event.preventDefault());
    suggestBox.setAttribute("role", "listbox");
    suggestBox.setAttribute("aria-label", label("Search suggestions"));
  }
  if (searchInput && suggestBox) {
    searchInput.setAttribute("role", "combobox");
    searchInput.setAttribute("aria-controls", "search-suggest");
    searchInput.setAttribute("aria-expanded", "false");
    searchInput.setAttribute("aria-autocomplete", "list");
    /* Search suggestions — API-only for product/brand hits (GET
       /search/suggestions + GET /products?q= for names with prices).
       Department rows come from the local taxonomy (navigation, not
       product data). No local product fallback: an unreachable API
       means no product/brand suggestions, and the box simply stays
       closed when nothing matches. Debounced; stale responses are
       ignored. */
    const deptIdForSub = (sub) => {
      const hit = departments.find(([, , children]) =>
        children
          .split("|")
          .some((child) => child.toLowerCase() === String(sub).toLowerCase()),
      );
      return hit?.[0] ?? "";
    };
    const renderSuggest = (nameHits, brandHits, deptIds) => {
      /* Trending tier (H-06): popular searches matching the typed prefix
         sit above product/brand/department hits. */
      const trendingHits = trendingTerms
        .filter((term) => term.toLowerCase().includes(searchInput.value.trim().toLowerCase()))
        .slice(0, 2);
      if (!nameHits.length && !brandHits.length && !deptIds.length && !trendingHits.length) {
        closeSuggest();
        return;
      }
      suggestBox.innerHTML =
        (trendingHits.length
          ? `<p class="suggest-group">${t("Trending", "জনপ্রিয়")}</p>` +
            trendingHits.map((term, i) => `<button type="button" role="option" id="suggest-trend-${i}" aria-selected="false" data-suggest-trend="${esc(term)}">${icon("sparkle")}<span>${esc(term)}</span></button>`).join("")
          : "") +
        nameHits.map((item, i) => `<button type="button" role="option" id="suggest-opt-${i}" aria-selected="false" data-suggest="${esc(item.name)}">${icon("magnifying-glass")}<span>${esc(item.name)}</span><small>${cash(item.price)}</small></button>`).join("") +
        brandHits.map((brand, i) => `<button type="button" role="option" id="suggest-opt-${nameHits.length + i}" aria-selected="false" data-suggest-brand="${esc(brand)}">${icon("storefront")}<span>Brand: ${esc(brand)}</span></button>`).join("") +
        deptIds.map((id, i) => {
          const index = departments.findIndex(([key]) => key === id);
          if (index < 0) return "";
          return `<button type="button" role="option" id="suggest-opt-${nameHits.length + brandHits.length + i}" aria-selected="false" data-suggest-dept="${id}">${icon("squares-four")}<span>${esc(departmentLabel(departments[index][1], index))}</span></button>`;
        }).join("");
      suggestBox.hidden = false;
      suggestActive = -1;
      searchInput.setAttribute("aria-expanded", "true");
      searchInput.removeAttribute("aria-activedescendant");
    };
    let suggestSeq = 0;
    let suggestTimer = 0;
    searchInput.addEventListener("input", () => {
      const q = searchInput.value.trim();
      if (q.length < 2) { closeSuggest(); return; }
      clearTimeout(suggestTimer);
      const seq = ++suggestSeq;
      suggestTimer = setTimeout(async () => {
        const query = q.toLowerCase();
        const deptIds = departments
          .filter(([, name]) => name.toLowerCase().includes(query))
          .map(([id]) => id)
          .slice(0, 2);
        const [sug, page] = await Promise.all([
          fetchSearchSuggestions(query),
          fetchCatalogPage({ q: query, per_page: 5, sort: "best_match" }),
        ]);
        if (seq !== suggestSeq) return;
        const nameHits = (page?.items ?? []).slice(0, 5);
        const brandHits = (sug?.items ?? [])
          .filter((s) => s.type === "brand")
          .map((s) => s.text)
          .slice(0, 2);
        const subDepts = (sug?.items ?? [])
          .filter((s) => s.type === "subcategory")
          .map((s) => deptIdForSub(s.text))
          .filter(Boolean);
        renderSuggest(
          nameHits,
          brandHits,
          [...new Set([...deptIds, ...subDepts])].slice(0, 2),
        );
      }, 150);
    });
    suggestBox.addEventListener("click", (event) => {
      const hit = event.target.closest("[data-suggest],[data-suggest-brand],[data-suggest-dept],[data-suggest-trend]");
      if (!hit) return;
      if (hit.dataset.suggestTrend) {
        searchInput.value = hit.dataset.suggestTrend;
        const dept = container.querySelector("#search-department");
        if (dept) dept.value = "all";
        searchInput.closest("form")?.requestSubmit();
      } else if (hit.dataset.suggest) {
        /* A product suggestion is catalogue-wide, but the submit reads the
           header department select — reset it to "all" so the pick never
           lands on a 0-result page. */
        searchInput.value = hit.dataset.suggest;
        const dept = container.querySelector("#search-department");
        if (dept) dept.value = "all";
        searchInput.closest("form")?.requestSubmit();
      } else if (hit.dataset.suggestBrand) {
        location.href = marketRoot(`/?brand=${encodeURIComponent(hit.dataset.suggestBrand)}#catalogue`);
      } else {
        location.href = marketRoot(`/?department=${hit.dataset.suggestDept}#catalogue`);
      }
    });
    searchInput.addEventListener("blur", () => setTimeout(closeSuggest, 150));
    searchInput.addEventListener("keydown", (event) => {
      if (event.key === "Escape") { closeSuggest(); return; }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (suggestBox.hidden) return;
        event.preventDefault();
        highlightSuggest(suggestActive + (event.key === "ArrowDown" ? 1 : -1));
        return;
      }
      if (event.key === "Enter" && suggestActive >= 0 && !suggestBox.hidden) {
        event.preventDefault();
        suggestOptions()[suggestActive]?.click();
      }
    });
  }
  /* The More menu holds the eight non-bar departments (X-14, Loop 1
     W4) — no overflowed nav links are moved into it. At narrow widths
     the nav row scrolls horizontally; the ≤760px layout is PK-H's (H-25). */
  document.addEventListener("click", (event) => {
    if (!event.target.closest(".market-account-wrap")) closeAccountMenu(container);
    /* The More menu previously stayed open on any outside click (only
       Categories/Account/Escape closed it). */
    if (!event.target.closest(".nav-more-menu") && !event.target.closest(".nav-more")) closeMoreMenu(container);
  });
  document.addEventListener("click", (event) => {
    if (!megaOpen) return;
    if (event.target.closest("#mega-menu") || event.target.closest(".all-categories-btn")) return;
    closeMegaMenu(menu);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (megaOpen) closeMegaMenu(menu, true);
    closeMoreMenu(container);
    closeAccountMenu(container);
    setLanguagePanel(container, false);
  });
  /* Language panel: outside click closes it. Clicks on the panel
     itself or on a language trigger are left to the delegated
     handler above (this listener runs after it in bubble order). */
  document.addEventListener("click", (event) => {
    const panel = container.querySelector(".language-panel");
    if (!panel || panel.hidden) return;
    if (event.target.closest(".language-panel")) return;
    if (event.target.closest("[data-header='language']")) return;
    setLanguagePanel(container, false);
  });
  /* Fixed-positioned panel: a scroll or resize would leave it
     floating away from its trigger, so dismiss it instead. */
  addEventListener("scroll", () => {
    const panel = container.querySelector(".language-panel");
    if (panel && !panel.hidden) setLanguagePanel(container, false);
  }, true);
  addEventListener("resize", () => {
    const panel = container.querySelector(".language-panel");
    if (panel && !panel.hidden) setLanguagePanel(container, false);
  });
  addEventListener("resize", () => {
    if (megaOpen) positionMegaMenu(menu);
  });
  addEventListener("scroll", () => {
    if (!megaOpen) return;
    const nav = container.querySelector(".market-nav");
    if (nav && nav.getBoundingClientRect().bottom < 0) closeMegaMenu(menu);
    else positionMegaMenu(menu);
  }, { passive: true });
}

/* AliExpress-style mega menu: the "All Categories" pill opens a large
   white panel below the header. Its left column (284px, scrollable)
   lists exactly the 25 AliExpress top-level categories in live order
   (H-18 render half); the right area shows the active department's
   Recommended tiles, Shop By Brand tiles and grouped subcategory
   sections. Hovering or focusing a row swaps the flyout instantly;
   CLICKING a row navigates to the wholesale-style category page
   (H-19, slice 27). Escape, outside click or mouse-leave closes it. */
function buildMegaMenu(menu) {
  menu.innerHTML = `
    <div class="mega-list-wrap">
      <ul class="mega-list">
        ${aeMenuRows.map(([id, aeName]) => `<li><button type="button" class="mega-row" data-dept="${id}" data-ae="${esc(aeName)}" aria-expanded="false">${icon(deptIcon(id))}<span class="mega-label">${esc(departmentLabel(aeName, departments.findIndex(([key]) => key === id)))}</span><span class="mega-chevron"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></span></button></li>`).join("")}
      </ul>
      <a class="mega-all" href="${url("categories")}"><strong>${label("Browse all departments")}</strong><svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></a>
      <div class="mega-brands" style="display:none"><h4>${t("Shop by brand", "ব্র্যান্ড অনুযায়ী কিনুন")}</h4><div class="mega-brand-list"></div></div>
    </div>
    <div class="mega-flyout"></div>`;
  /* Loop 2 fix-up (FX2-FE): brands were fetched at build time
     (fillMegaBrands -> fetchBrands -> ensureCatalog = 8 catalogue pages
     on every page load, including account/store pages that never open
     the menu). They now load on first menu open only (openMegaMenu). */
  menu.addEventListener("pointerover", (event) => {
    const row = event.target.closest(".mega-row");
    if (row) activateDept(menu, row.dataset.dept, row);
  });
  menu.addEventListener("focusin", (event) => {
    const row = event.target.closest(".mega-row");
    if (row) activateDept(menu, row.dataset.dept, row);
  });
  menu.addEventListener("click", (event) => {
    const row = event.target.closest(".mega-row");
    if (row) location.href = wholesaleUrl(row.dataset.dept, row.dataset.ae);
  });
  /* Arrow keys move between rows; Home/End jump to the ends; ArrowRight
     moves focus into the flyout (H-23). */
  menu.addEventListener("keydown", (event) => {
    const rows = [...menu.querySelectorAll(".mega-row")];
    const at = rows.indexOf(document.activeElement);
    if (at < 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = rows[(at + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length];
      next.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      rows[0].focus();
    } else if (event.key === "End") {
      event.preventDefault();
      rows[rows.length - 1].focus();
    } else if (event.key === "ArrowRight") {
      const first = menu.querySelector(".mega-flyout a, .mega-flyout button");
      if (first) { event.preventDefault(); first.focus(); }
    }
  });
}

/* ---- Storefront page (live AliExpress layout, PK-G2) ----
   Black bar (circular logo, name, centred rating/followers line, white
   "+ FOLLOW" pill, grey "Search in this store" pill — FE-2: no
   "Contact Now", there is no seller messaging) +
   tabs (Store Home / Products hover dropdown with second-level brand
   panel / Sale / Feedback) + "Discounts & coupons" carousel +
   Recently viewed + "Hot deals →" ranked list + grid blocks with
   "View more deals" + in-store search (all-items tab, numbered
   pagination, loose matching).
   Data honesty: everything renders from the store API (GET /stores/:id:
   id/name/slug/description/rating/followers/follow_count/tier/since/
   country + paginated products), the coupons wallet (GET /coupons,
   signed-in only) and per-product reviews (GET /products/:id/reviews).
   Follow is real (POST /stores/:id/follow + GET /follow-status, slice
   B4) and coupon Collect is real (POST /coupons/:code/collect, slice
   B4). Store-level review aggregation IS real — GET
   /stores/:id/feedback-summary (avg_rating, total_feedback, positive /
   neutral / negative, positive_pct) — and the Feedback tab renders
   from it. Only the 3-dimension DSR breakdown (Item as described /
   Communication / Shipping speed) has no endpoint yet, so that
   renders as an honest null, never an invented figure.
   Store-design fields (banner/logo/announcement/featured/categories)
   exist only in the seller's browser localStorage ("seller-store");
   the seller API has no fields for them (SE-23).
   When present they render, labelled browser-only; otherwise a clean
   fallback — no fake banner (AE's tall blank area is an empty banner
   slot, not a design to copy). Tabs are in-page state inside
   storefrontPageHTML / bindStorefrontPage; suite.js storePage() still
   just calls storefrontPageHTML(store, items) and bindStorefrontPage()
   — the initial tab/SearchText come from the URL
   (?tab=home|blackfriday|feedback|all-items&SearchText=…).
   Reduced footer (D-24): the store view renders inside commerce.html,
   whose footer is static — a reduced store footer needs PK-F's
   commerce.html change, noted as a dependency, not faked here. */
const STORE_PAGE_SIZE = 30;
const STORE_BLOCK_SIZE = 10;
const STORE_FB_PAGE_SIZE = 10;
const storeTabs = ["home", "blackfriday", "feedback", "all-items"];
function storeStateFromUrl() {
  const params = new URLSearchParams(location.search);
  const tab = params.get("tab");
  /* Council Loop 7 (SFE1, E8-P2): the store search lived only in
     in-page state — ?view=store&q=shoe AND ?view=store&SearchText=shoe
     both landed on the home tab with the full 725-product catalogue
     and no search input visible, so a shared/bookmarked store-search
     URL silently did nothing. Accept q= as an alias for the existing
     SearchText param (syncUrl below normalizes back to SearchText),
     and a query forces the all-items tab, the only tab that renders
     the search input. */
  const query = params.get("SearchText") ?? params.get("q") ?? "";
  return {
    tab: query ? "all-items" : storeTabs.includes(tab) ? tab : "home",
    query,
    sort: [...storeSorts.map(([key]) => key), "price_desc"].includes(params.get("sort")) ? params.get("sort") : "best",
    page: Math.max(1, Number(params.get("page")) || 1),
    category: params.get("category") ?? "",
    brand: params.get("brand") ?? "",
    chip: params.get("chip") ?? "",
    fbFilter: "all",
    fbSort: "default",
    fbPage: 1,
    blocks: 1,
  };
}
/* Seller-store extras (SE-23): banner/logo/announcement/featured/
   store-categories live ONLY in this browser's localStorage
   ("seller-store"); the seller API has no fields for them. */
function storeExtras() {
  try { return read("seller-store", {}) ?? {}; } catch { return {}; }
}
const compactCount = (n) => {
  const num = Number(n) || 0;
  if (num >= 1000) return (num / 1000).toFixed(1).replace(/\.0$/, "") + "K";
  return String(num);
};
/* Per-store categories derived from the store's OWN items (Y-03/Y-04:
   the dropdown lists the store's catalogue shape, not the marketplace
   taxonomy), each with its brand list for the second-level panel. */
function storeCategories(items) {
  const byId = new Map();
  for (const item of items) {
    const id = item.category ?? "other";
    if (!byId.has(id)) byId.set(id, { id, name: categoryName(item), count: 0, brands: new Set() });
    const row = byId.get(id);
    row.count += 1;
    if (item.brand) row.brands.add(item.brand);
  }
  return [...byId.values()].map((row) => ({ ...row, brands: [...row.brands].sort() }));
}
/* Seller-defined groupings (SE-23) win over the derived list when the
   seller set them — they carry their own product membership. */
function sellerStoreCategories(items) {
  const cats = storeExtras().storeCategories ?? [];
  if (!cats.length) return null;
  const byId = new Map(items.map((x) => [x.id, x]));
  return cats.map((c) => {
    const members = (c.products ?? []).map((id) => byId.get(id)).filter(Boolean);
    return {
      id: `seller:${c.id}`,
      name: c.name,
      count: members.length,
      brands: [...new Set(members.map((x) => x.brand).filter(Boolean))].sort(),
      productIds: new Set(c.products ?? []),
    };
  });
}
function storeCategoryList(items) {
  return sellerStoreCategories(items) ?? storeCategories(items);
}
function categoryMatches(item, categoryId, cats) {
  if (!categoryId) return true;
  if (categoryId.startsWith("seller:")) {
    const cat = cats.find((c) => c.id === categoryId);
    return Boolean(cat?.productIds?.has(item.id));
  }
  return item.category === categoryId;
}
/* One shared store card (Y-15/Y-17/L-BF7): brand corner badge where the
   product has one, 2-line title, stars + sold, red "Sale" tag
   while the sale is live, red bold sale price, struck old price,
   "Save X" line, "Pay with coins at checkout" for Choice items
   (there is no backend "Extra 5% off with coins" rule, so no 5%
   figure is claimed), "Free shipping" where it applies. "New
   shoppers save X" has no Nook data source either (no Welcome Deal
   pricing) and is omitted — see the PK-G2 report. */
function storeCardHTML(item) {
  const save = item.original > item.price ? item.original - item.price : 0;
  return `<article class="product-card">
    <div class="product-visual">
      <a class="product-photo" href="${url("product", { id: item.id })}">${photoOrTile(item, item.name)}</a>
      ${item.brand ? `<span aria-hidden="true" style="position:absolute;top:7px;right:7px;max-width:70%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;background:#F45116;color:#fff;font-size:11px;font-weight:800;padding:2px 7px;border-radius:4px;">${esc(item.brand)}</span>` : ""}
      ${item.discount ? `<span class="offer">−${displayNumber(item.discount)}%</span>` : ""}
      ${item.choice ? `<span class="choice-badge store-choice" style="${item.discount ? "" : "top:7px"}">${label("Choice")}</span>` : ""}
    </div>
    <div class="product-info">
      ${isSaleLive() ? `<span style="color:#F45116;font-size:12px;font-weight:800;">${label("Sale")}</span>` : ""}
      <h3><a class="product-title" href="${url("product", { id: item.id })}" style="display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;">${esc(item.name)}</a></h3>
      ${superDealBadge(item)}
      <p class="listing-rating"><span aria-hidden="true">${stars(ratingFor(item))}</span> ${ratingLabel(item)} · ${soldLabel(salesFor(item))}</p>
      <div class="product-bottom"><span class="money sale">${cash(item.price)}</span>${item.discount ? `<s class="old-price">${cash(item.original)}</s>` : ""}</div>
      <div class="card-notes">${save ? `<p class="save-line">${t(`Save ${cash(save)}${item.coupon ? ` · ${item.coupon.percent ? item.coupon.percent + "% off" : "Save " + cash(item.coupon.off)} with ${esc(item.coupon.code)}` : ""}`, `সাশ্রয় ${cash(save)}${item.coupon ? ` · ${item.coupon.percent ? displayNumber(item.coupon.percent) + "% ছাড়" : "সাশ্রয় " + cash(item.coupon.off)} ${esc(item.coupon.code)} সহ` : ""}`)}</p>` : ""}
      ${item.choice ? `<p class="coins-note">${label("Pay with coins at checkout")}</p>` : ""}
      ${item.freeShipping ? `<p class="ship-note">${label("Free shipping on orders over ৳1,500")}</p>` : ""}</div>
    </div>
  </article>`;
}
/* Grid in blocks with a "View more deals" button between blocks
   (Y-17). Not a page size — the button just reveals the next block. */
function storeGridBlocksHTML(rows, state) {
  if (!rows.length) return `<p class="empty">${label("No products match this store search.")}</p>`;
  const shown = rows.slice(0, STORE_BLOCK_SIZE * state.blocks);
  let html = "";
  for (let i = 0; i < shown.length; i += STORE_BLOCK_SIZE) {
    html += `<div class="store-grid" data-store-block="${i / STORE_BLOCK_SIZE + 1}" style="grid-template-columns:repeat(auto-fill,minmax(200px,1fr));">${rows.slice(i, i + STORE_BLOCK_SIZE).map(storeCardHTML).join("")}</div>`;
    if (i + STORE_BLOCK_SIZE < rows.length)
      html += `<p style="text-align:center;margin:16px 0;"><button type="button" class="quiet" data-store-more>${label("View more deals")}</button></p>`;
  }
  /* Council Loop 3 (FX3-FE-B, P2): with the catalogue walk on demand,
     the last loaded block is not the end of the store — when more
     pages exist server-side, offer the same View-more button; the
     click handler starts the walk and the nook:store-items-ready
     repaint grows the grid when it lands. */
  if (state._storeHasMore && shown.length >= rows.length)
    html += `<p style="text-align:center;margin:16px 0;"><button type="button" class="quiet" data-store-more>${label("View more deals")}</button></p>`;
  return html;
}
/* Store banner/logo/announcement from the seller's browser-only extras
   (SE-23). No extras → no banner area at all (clean fallback, no fake
   banner); a stored banner style renders as a coloured name banner,
   a stored banner image renders as the image. */
function bannerHTML(store) {
  const extras = storeExtras();
  if (!extras.banner) return "";
  if (String(extras.banner).startsWith("data:image/"))
    return `<div style="margin-bottom:14px;"><img src="${extras.banner}" alt="${esc(store.name)} banner" style="width:100%;border-radius:10px;display:block;"></div>`;
  const colors = { black: "#19191F", red: "#F45116", grey: "#66666F" };
  return `<div style="background:${colors[extras.banner] ?? "#19191F"};color:#fff;border-radius:10px;padding:28px 20px;margin-bottom:14px;font-size:22px;font-weight:800;">${esc(store.name)}</div>`;
}
function announcementHTML() {
  const extras = storeExtras();
  if (!extras.announcement) return "";
  if (extras.announcementUntil && String(extras.announcementUntil).slice(0, 10) < new Date().toISOString().slice(0, 10)) return "";
  return `<p style="background:#FFF7F2;border:1px solid #FFE3D4;border-radius:8px;padding:8px 12px;margin:0 0 14px;">${esc(extras.announcement)}</p>`;
}
function storeLogoHTML(store) {
  const extras = storeExtras();
  if (extras.logo && String(extras.logo).startsWith("data:image/"))
    // 2026-11-29 audit: the logo is seller-controlled — escape it so a
    // `"` cannot break out of the src attribute (stored XSS).
    return `<img src="${esc(extras.logo)}" alt="" style="width:44px;height:44px;flex:none;border-radius:50%;object-fit:cover;background:#fff;">`;
  const bg = extras.logoColor ?? "#ffffff";
  const fg = extras.logoColor ? "#ffffff" : "#19191F";
  return `<span aria-hidden="true" style="width:44px;height:44px;flex:none;border-radius:50%;background:${esc(bg)};color:${fg};display:inline-flex;align-items:center;justify-content:center;font-weight:800;font-size:15px;">${esc(store.initial ?? "?")}</span>`;
}
/* Black bar (ST-01): logo, name, centred rating/followers line (the
   reviews part links to the Feedback tab), "+ FOLLOW" / "✓ FOLLOWING",
   grey "Search in this store" pill — Council Loop 5 (SFE1, E8-P3-6):
   the pill hid the search input behind one extra tap, so it now
   reads as a search box itself (white, bordered, magnifier icon)
   instead of a dark action button; it still switches to the
   all-items tab and focuses the real input on click. (FE-2: the old
   "Contact Now" link is gone — it pointed at the account page and no
   seller messaging exists.) The followers
   figure is the store detail's real follow_count (rows in
   store_follows); tier shows only when the API provides one (NULL
   for existing stores — never invented). FE-1: the headline rating
   is the live feedback.avg_rating (real reviews) when present, not
   the stale catalogue `rating` — a store with real reviews must not
   read "Not rated yet" in its own black bar. */
function storeBarHTML(store, follow) {
  const rating =
    typeof store.feedback?.avg_rating === "number"
      ? store.feedback.avg_rating
      : (store.rating ?? null);
  /* Slice B4: the follow-status response carries the freshest count. */
  const followers = follow?.follow_count ?? store.follow_count ?? store.followers ?? 0;
  /* Loop 6 (H3): "1 followers" is wrong — pluralize. */
  const followersWord = followers === 1 ? "follower" : "followers";
  /* Loop 19 V3 (P2): BN store chrome — the words go through label()
     (dict keys; a missing key falls back to English until V1 adds it)
     and the digits through t()/displayNumber so BN shows Bengali
     digits. EN output is unchanged. */
  const followersBn = t(compactCount(followers), displayNumber(followers));
  const stats = rating === null
    ? `${label("Not rated yet")} · ${followersBn} ${label(followersWord)}`
    : `${t(rating.toFixed(1), bnDigits(rating.toFixed(1)))}★ ${label("store rating")} · ${followersBn} ${label(followersWord)}`;
  const followed = follow?.followed === true;
  return `<section class="store-bar" style="flex-wrap:wrap;">
    <div style="display:flex;align-items:center;gap:12px;min-width:0;">${storeLogoHTML(store)}<h1>${esc(store.name)}</h1>${store.tier ? `<span style="flex:none;border:1px solid #fff;border-radius:999px;padding:2px 8px;font-size:11px;font-weight:800;">${esc(store.tier)}</span>` : ""}</div>
    <p style="margin:0;text-align:center;"><button type="button" data-store-tab="feedback" title="${label("See store feedback")}" style="background:none;border:0;display:inline-block;box-sizing:border-box;min-height:44px;padding:12px 10px;color:#fff;font:inherit;font-size:13px;text-decoration:underline;cursor:pointer;">${esc(stats)}</button></p>
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
      <button type="button" data-store-follow style="flex:none;border:0;border-radius:999px;background:#fff;color:#19191F;min-height:44px;padding:12px 18px;font-size:13px;font-weight:800;cursor:pointer;">${followed ? label("✓ FOLLOWING") : label("+ FOLLOW")}</button>
      <button type="button" data-store-search-pill style="flex:none;display:inline-flex;align-items:center;gap:8px;border:1px solid #8A8A92;border-radius:999px;background:#fff;color:#55555F;min-height:44px;padding:12px 14px;font-size:13px;font-weight:650;cursor:pointer;text-align:left;">${icon("magnifying-glass")}${label("Search in this store")}</button>
    </div>
  </section>
  <p data-store-follow-note hidden role="status" style="background:#FFF7F2;border:1px solid #FFE3D4;border-radius:8px;padding:8px 12px;margin:0 0 14px;font-size:13px;"></p>`;
}
/* Products tab dropdown (Y-03/Y-04): white ~220px panel, thin
   dividers, the store's own categories, ">" sub-arrow where a
   category has brands, second-level brand panel on hover, divider,
   "view all products" (">"). Hover wiring lives in wireStoreHover(). */
function productsDropdownHTML(items) {
  const cats = storeCategoryList(items);
  if (!cats.length) return "";
  return cats.map((cat) => `
    <span data-store-cat-row="${esc(cat.id)}" style="position:relative;display:block;border-top:1px solid #EAEAEA;">
      <button type="button" data-store-cat="${esc(cat.id)}" style="display:flex;width:100%;box-sizing:border-box;min-height:44px;align-items:center;gap:6px;border:0;background:none;padding:12px;font:inherit;font-size:13px;text-align:left;cursor:pointer;">${esc(cat.name)}<span style="margin-left:auto;color:#92929A;">${cat.brands.length ? '<svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>' : ""}</span></button>
      ${cat.brands.length ? `<span data-store-brands hidden style="position:absolute;left:100%;top:0;width:200px;background:#fff;border:1px solid #EAEAEA;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.14);z-index:60;padding:4px 0;">${cat.brands.map((brand) => `<button type="button" data-store-brand="${esc(cat.id)}|${esc(brand)}" style="display:block;width:100%;box-sizing:border-box;min-height:44px;border:0;background:none;padding:12px;font:inherit;font-size:13px;text-align:left;cursor:pointer;">${esc(brand)}</button>`).join("")}</span>` : ""}
    </span>`).join("") +
    `<span style="display:block;border-top:1px solid #EAEAEA;"><button type="button" data-store-view-all style="display:flex;width:100%;box-sizing:border-box;min-height:44px;align-items:center;gap:6px;border:0;background:none;padding:12px;font:inherit;font-size:13px;font-weight:700;text-align:left;cursor:pointer;">${label("view all products")}<span style="margin-left:auto;color:#92929A;"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></span></button></span>`;
}
function storeTabsHTML(tab, items) {
  const btn = (key, labelText, extra = "") => {
    const active = tab === key || (key === "products" && tab === "all-items");
    const style = `border:0;border-bottom:2px solid ${active ? "#19191F" : "transparent"};background:none;min-height:44px;padding:11px 12px;font:inherit;font-size:14px;font-weight:${active ? 800 : 650};color:#19191F;cursor:pointer;${extra}`;
    return `<button type="button" data-store-tab="${key}" aria-current="${active ? "true" : "false"}" style="${style}">${labelText}</button>`;
  };
  /* L18 U3 (F-4): tab labels go through label() so the BN store page
     translates them. "Sale"/"Feedback" already have dictionary keys;
     "Store Home"/"Products" do not yet — label() falls back to the
     English text until U1 adds the keys. */
  return `<nav class="store-tabs" aria-label="${label("Store sections")}" style="display:flex;gap:2px;align-items:flex-end;border-bottom:1px solid #EAEAEA;margin-bottom:14px;">
    ${btn("home", label("Store Home"))}
    <span data-store-products-wrap style="position:relative;">
      <button type="button" data-store-tab="products" aria-haspopup="true" aria-expanded="false" style="border:0;border-bottom:2px solid ${tab === "all-items" ? "#19191F" : "transparent"};background:none;min-height:44px;padding:11px 12px;font:inherit;font-size:14px;font-weight:${tab === "all-items" ? 800 : 650};color:#19191F;cursor:pointer;">${label("Products")} <span data-store-products-caret><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 9 7 7 7-7"/></svg></span></button>
      <span data-store-products-drop hidden style="position:absolute;left:0;top:100%;width:220px;max-height:min(70vh,560px);overflow-y:auto;background:#fff;border:1px solid #EAEAEA;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.14);z-index:50;padding:4px 0;">${productsDropdownHTML(items)}</span>
    </span>
    ${btn("blackfriday", label("Sale"), "color:#F45116;")}
    ${btn("feedback", label("Feedback"))}
  </nav>`;
}
/* Council Loop 2 (S-FE-3, P2): coupons are system-OFF by decision
   (NOOKBF500/370 expired Dec 4, no replace) — the store
   "Discounts & coupons" carousel is REMOVED, not left as a dead
   section promising codes that don't exist. fetchStoreCoupons /
   couponTileHTML / couponCarouselHTML were deleted here; the
   ?coupon= share-link landing (sharedCouponHTML + the
   data-store-collect handler) stays — its 404 path already says
   honestly when a shared code doesn't exist. */
/* Council Loop 11 (FE-1, E8 P3): suite.js paints twice per load, so
   bindStorefrontPage ran twice and each bind's fresh _follow state
   fired its own follow-status GET (measured x2 authed, 4/4). Same
   module-level cache as fetchStoreFeedback below: in-flight promise
   sharing + 10s TTL keyed by store id, so one load costs exactly 1
   call. Failures / signed-out are never cached. Follow/unfollow
   updates the cached entry in place (see the data-store-follow
   handler) so the button state stays fresh within the TTL. */
const storeFollowCache = new Map();
function fetchStoreFollowStatus(store) {
  const cached = storeFollowCache.get(store.id);
  if (cached) {
    if (cached.data && Date.now() - cached.at < 10_000) return Promise.resolve(cached.data);
    if (cached.promise) return cached.promise;
  }
  const promise = fetchStoreFollowStatusUncached(store);
  if (storeFollowCache.size > 20) storeFollowCache.clear();
  storeFollowCache.set(store.id, { at: Date.now(), promise });
  promise.then((data) => {
    if (data.ok) storeFollowCache.set(store.id, { at: Date.now(), data });
    else storeFollowCache.delete(store.id);
  });
  return promise;
}
/* Slice B4: GET /stores/:id/follow-status — {followed, follow_count}
   for this user. Signed out → signedIn:false (the button opens the
   sign-in modal instead of calling the endpoint). */
async function fetchStoreFollowStatusUncached(store) {
  const signedIn = (() => { try { return isLoggedIn(); } catch { return false; } })();
  if (!signedIn) return { ok: false, signedIn: false };
  const apiFn = getApi();
  if (!apiFn) return { ok: false, signedIn: true };
  try {
    const res = await apiFn(`/api/v1/stores/${encodeURIComponent(store.id)}/follow-status`, { auth: true });
    return { ok: true, signedIn: true, followed: Boolean(res?.followed), follow_count: res?.follow_count ?? store.follow_count };
  } catch (error) {
    noteApiError(error);
    return { ok: false, signedIn: true };
  }
}
/* Recently viewed (Y-16): the same localStorage last-12 the homepage
   strip uses, resolved against THIS store's items. Nothing viewed
   from this store → the section is omitted, not faked. */
function recentlyViewedHTML(items) {
  let recent = [];
  try { recent = read("recent", []) ?? []; } catch { recent = []; }
  const byId = new Map(items.map((x) => [x.id, x]));
  const rows = recent.map((id) => byId.get(id)).filter(Boolean).slice(0, 10);
  if (!rows.length) return "";
  return `<section aria-label="${label("Recently viewed")}" style="margin-bottom:20px;">
    <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;"><h2 style="margin:0;font-size:16px;">${label("Recently viewed")}</h2><span style="margin-left:auto;display:flex;gap:4px;"><button type="button" data-store-scroll="recent:-1" aria-label="${label("Previous recently viewed")}" style="min-width:44px;min-height:44px;border:1px solid #EAEAEA;border-radius:6px;background:#fff;cursor:pointer;"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg></button><button type="button" data-store-scroll="recent:1" aria-label="${label("Next recently viewed")}" style="min-width:44px;min-height:44px;border:1px solid #EAEAEA;border-radius:6px;background:#fff;cursor:pointer;"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button></span></div>
    <div data-store-carousel style="display:flex;gap:10px;overflow-x:auto;padding:2px;">${rows.map((item) => `<div style="flex:0 0 200px;">${storeCardHTML(item)}</div>`).join("")}</div>
  </section>`;
}
/* "Hot deals →" (Y-05): top 3 by sold. Council Loop 2 (S-FE-3,
   P3): the old bare numbered text list is now proper product cards
   (thumbnail, name, price, sold — the same storeCardHTML as the
   grids) in a horizontal scroll row. The rank number sits BESIDE
   each card, not overlaid on it: an overlay chip at the photo's
   top-left collides with the card's own discount badge (.offer,
   left:5px top:7px), and top-right collides with the brand badge.
   Same top-3-by-sold, same "Hot deals →" button into the all-items
   Top Selling sort. */
function hotDealsHTML(items) {
  const top = [...items].sort((a, b) => salesFor(b) - salesFor(a)).slice(0, 3);
  if (!top.length) return "";
  return `<section aria-label="${label("Hot deals")}" style="margin-bottom:20px;">
    <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;"><h2 style="margin:0;font-size:16px;"><button type="button" data-store-hot style="border:0;background:none;display:inline-block;box-sizing:border-box;min-height:44px;padding:12px 4px;font:inherit;font-weight:800;cursor:pointer;">${label("Hot deals")} <svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></button></h2><span style="margin-left:auto;display:flex;gap:4px;"><button type="button" data-store-scroll="hot:-1" aria-label="${label("Previous hot deals")}" style="min-width:44px;min-height:44px;border:1px solid #EAEAEA;border-radius:6px;background:#fff;cursor:pointer;"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg></button><button type="button" data-store-scroll="hot:1" aria-label="${label("Next hot deals")}" style="min-width:44px;min-height:44px;border:1px solid #EAEAEA;border-radius:6px;background:#fff;cursor:pointer;"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button></span></div>
    <div data-store-carousel style="display:flex;gap:10px;overflow-x:auto;padding:2px;">${top.map((item, i) => `<div style="flex:0 0 232px;display:flex;gap:8px;align-items:flex-start;"><span aria-hidden="true" style="font-size:20px;font-weight:800;color:#F45116;width:24px;flex:none;text-align:center;padding-top:8px;">${displayNumber(i + 1)}</span><div style="flex:1;min-width:0;">${storeCardHTML(item)}</div></div>`).join("")}</div>
  </section>`;
}
/* Featured products (SE-23 storefront half): the seller's up-to-4
   picks from the browser-only extras, shown first on Store Home and
   labelled browser-only so they are never presented as platform state. */
function featuredHTML(items) {
  const ids = storeExtras().featured ?? [];
  if (!ids.length) return "";
  const rows = ids.map((id) => items.find((x) => x.id === id)).filter(Boolean);
  if (!rows.length) return "";
  return `<section aria-label="${label("Featured products")}" style="margin-bottom:20px;">
    <h2 style="margin:0 0 8px;font-size:16px;">${label("Featured")}</h2>
    <div class="store-grid" style="grid-template-columns:repeat(auto-fill,minmax(200px,1fr));">${rows.map(storeCardHTML).join("")}</div>
    <p class="muted" style="font-size:12px;margin:6px 0 0;">${label("Featured picks set in Seller Center — saved in this browser only.")}</p>
  </section>`;
}
function storeSortRowHTML(state) {
  /* Live AE: Price toggles asc ↔ desc on repeat clicks; the ↑/↓ suffix
     shows the live direction (AE's own arrow icon never changes). */
  return `<div class="store-sorts" role="group" aria-label="${label("Sort store products")}" style="margin-bottom:14px;">
    ${storeSorts.map(([key, name]) => {
      const active = key === "price" ? state.sort === "price" || state.sort === "price_desc" : state.sort === key;
      const arrow = key === "price" && active ? (state.sort === "price_desc" ? " ↓" : " ↑") : "";
      return `<button type="button" data-store-sort="${key}" aria-pressed="${active}">${label(name)}${arrow}</button>`;
    }).join("")}
  </div>`;
}
/* Council Loop 2 (S-FE-3, P1-1): the store page renders after page 1
   of the store's products while pages 2..N load in the background,
   so the count line must stay honest — "Showing 100 of 725
   products — loading the rest…" while partial, the plain total once
   everything is in. The total is the store detail's real
   product_count, never the loaded-so-far length. */
function storeCountLine(store, items, restLoading = true) {
  const total = Number(store?.product_count) || 0;
  const loaded = items.length;
  if (total > 0 && loaded < total)
    /* Council Loop 3 (FX3-FE-B, P2): the "loading the rest…" tail is
       only true while the on-demand walk is actually in flight — with
       the walk deferred, the honest line is just the partial count. */
    return restLoading
      ? t(
          `Showing ${displayNumber(loaded)} of ${displayNumber(total)} products — loading the rest…`,
          `${bnDigits(total)}টি পণ্যের মধ্যে ${bnDigits(loaded)}টি দেখানো হচ্ছে — বাকিগুলো লোড হচ্ছে…`,
        )
      : t(
          `Showing ${displayNumber(loaded)} of ${displayNumber(total)} products`,
          `${bnDigits(total)}টি পণ্যের মধ্যে ${bnDigits(loaded)}টি দেখানো হচ্ছে`,
        );
  return itemsLabel(loaded);
}
function storeHomeHTML(store, items, state) {
  /* Same "N items" count the all-items tab shows (no filters on Home,
     so the total is the store's item count). */
  return `${recentlyViewedHTML(items)}${hotDealsHTML(items)}${featuredHTML(items)}${storeSortRowHTML(state)}<p class="store-count">${storeCountLine(store, items, state._storeRestLoading)}</p>${storeGridBlocksHTML(sortStoreItems(items, state.sort), state)}`;
}
function storeBlackFridayHTML(store, items, state) {
  return `<section aria-label="${label("Big Sale")}" style="background:#19191F;color:#fff;border-radius:10px;padding:18px 20px;margin-bottom:14px;">
    <h2 style="margin:8px 0;font-size:28px;">SHOP YOUR FAVES</h2>
    <p style="margin:0;display:inline-block;background:linear-gradient(135deg,#FF641F,#F45116);color:#FFFFFF;border-radius:8px;padding:10px 16px;font-weight:800;">BIG SALE</p>
  </section>
  ${recentlyViewedHTML(items)}${storeGridBlocksHTML(sortStoreItems(items, "best"), state)}`;
}
/* Windowed page numbers around the current page: 1 … p−1, p, p+1 … N,
   so a large store never renders a wall of page buttons. Gaps render
   as "…"; the current page carries aria-current="page". */
const windowedPageNums = (pages, page) => {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);
  return [...new Set([1, pages, page - 1, page, page + 1])].filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
};
const pageNumButtons = (nums, page, attr) => {
  let out = "";
  let prev = 0;
  for (const n of nums) {
    if (prev && n > prev + 1) out += `<span aria-hidden="true">…</span>`;
    out += `<button type="button" data-${attr}="${n}" aria-current="${page === n ? "page" : "false"}">${n}</button>`;
    prev = n;
  }
  return out;
};
/* Store feedback (Y-06–Y-13, FE-1): counts come from the server
   aggregation — GET /stores/:id/feedback-summary (avg_rating,
   total_feedback, positive/neutral/negative, positive_pct) — and
   the review rows from GET /stores/:id/feedback (paginated, newest
   first). The old implementation re-aggregated per-product reviews
   client-side, capped at 20 products / 300 reviews, so big stores
   were undercounted and the headline (catalogue `rating`) could
   contradict the positive-% below it. The list below is still
   paged client-side over the fetched rows (at most 500, with a note
   when the store has more — the COUNTS above are always the full
   store total from the summary). What the feedback API has no field
   for — photos, reviewer country, variant/attribute lines, follow-up
   comments, DSR dimensions — renders as an honest disabled chip or
   "Not rated yet", never invented. */
/* Council Loop 9 (SFE1, E8-P3-1): suite.js paints twice per load, so
   bindStorefrontPage runs twice and each bind's fresh _fb state fired
   its own feedback-summary + feedback fetch (measured 2+2 every load).
   Same module-level cache as fetchStoreSearchResults below: in-flight
   promise sharing + 10s TTL, so one load costs exactly 1+1 calls.
   Failures are never cached — the next demand retries. */
const storeFeedbackCache = new Map();
function fetchStoreFeedback(store) {
  const cached = storeFeedbackCache.get(store.id);
  if (cached) {
    if (cached.data && Date.now() - cached.at < 10_000) return Promise.resolve(cached.data);
    if (cached.promise) return cached.promise;
  }
  const promise = fetchStoreFeedbackUncached(store);
  if (storeFeedbackCache.size > 20) storeFeedbackCache.clear();
  storeFeedbackCache.set(store.id, { at: Date.now(), promise });
  promise.then((data) => {
    if (data.ok) storeFeedbackCache.set(store.id, { at: Date.now(), data });
    else storeFeedbackCache.delete(store.id);
  });
  return promise;
}
async function fetchStoreFeedbackUncached(store) {
  try {
    const summary = await getStoreFeedbackSummary(store.id);
    const total = summary?.total_feedback ?? 0;
    const reviews = [];
    let page = 1;
    let totalPages = 1;
    do {
      const res = await getStoreFeedback(store.id, { page, per_page: 100 });
      const items = Array.isArray(res) ? res : (res.items ?? []);
      totalPages = Array.isArray(res) ? 1 : (res.total_pages ?? 1);
      for (const r of items)
        reviews.push({
          id: r.id,
          stars: r.rating,
          title: r.title ?? "",
          copy: r.body ?? "",
          name: r.reviewer_name ?? "Anonymous",
          date: String(r.created_at ?? "").slice(0, 10),
          helpful: r.helpful ?? 0,
          product: { id: r.product_id, name: r.product_name },
        });
      page += 1;
    } while (page <= totalPages && reviews.length < total && reviews.length < 500);
    return { ok: true, summary, reviews, truncated: reviews.length < total };
  } catch {
    return { ok: false, summary: store.feedback ?? null, reviews: [] };
  }
}
function storeFeedbackHTML(store, items, state) {
  const fb = state._fb ?? { status: "idle", reviews: [], summary: null };
  /* Council Loop 6 (SFE1, E8-P1-1): this tab printed the raw store
     description — for the seed demo store that is the marker sentence
     "Demo store for Nook — clearly demo data, no real products.",
     which leaked visibly. Scrub at RENDER time only (stored data
     untouched), same display-layer rule as displayStoreName: drop the
     demo-marker sentence; a real description — including any real copy
     after the marker — still renders. Also strips the HF
     catalogue-provenance tail, the same scrub suite.js applies to
     product copy. */
  const displayStoreDescription = (text) =>
    String(text ?? "")
      .replace(/^Demo store for Nook\s*[—–-]\s*clearly demo data, no real products\.?\s*/i, "")
      .replace(/\s*Product from the [^()]*catalogue \(Hugging Face [^)]*, row \d+\)\.?\s*$/, "")
      .trim();
  const desc = displayStoreDescription(store.description);
  /* FE-1: headline rating is the live feedback mean (summary first,
     then the detail's embedded feedback, then the catalogue rating). */
  const summary = fb.summary ?? store.feedback ?? null;
  const rating =
    typeof summary?.avg_rating === "number"
      ? summary.avg_rating
      : (store.rating ?? null);
  const left = `<section aria-label="${label("Store credibility")}" style="flex:0 0 260px;">
    <h2 style="margin:0 0 4px;font-size:18px;">${esc(store.name)}</h2>
    ${desc ? `<p class="muted" style="font-size:13px;">${esc(desc)}</p>` : ""}
    <p style="font-size:13px;"><strong>${label("Store Credibility")}</strong> <span class="muted" title="No credibility-details page exists yet (Phase 3).">${label("Details")}</span></p>
    <p style="margin:8px 0;font-size:28px;font-weight:800;">${rating === null ? label("Not rated yet") : `${t(rating.toFixed(1), bnDigits(rating.toFixed(1)))} ${label("store rating")}`}</p>
    <dl style="margin:0;font-size:13px;">
      <div style="display:flex;justify-content:space-between;padding:4px 0;"><dt>${label("Items as described")}</dt><dd style="margin:0;">${label("Not rated yet")}</dd></div>
      <div style="display:flex;justify-content:space-between;padding:4px 0;"><dt>${label("Communication")}</dt><dd style="margin:0;">${label("Not rated yet")}</dd></div>
      <div style="display:flex;justify-content:space-between;padding:4px 0;"><dt>${label("Shipping speed")}</dt><dd style="margin:0;">${label("Not rated yet")}</dd></div>
    </dl>
    <p class="muted" style="font-size:12px;">${label("Ratings for Item as described, Communication and Shipping speed aren't shown yet — only the overall store rating above.")}</p>
  </section>`;
  if (fb.status === "idle" || fb.status === "loading")
    return `<div style="display:flex;gap:24px;align-items:flex-start;flex-wrap:wrap;">${left}<section style="flex:1;min-width:260px;"><h2 style="margin:0;font-size:16px;">${label("Customer reviews")}</h2><p class="muted">${label("Loading this store's reviews…")}</p></section></div>`;
  if (fb.status === "error")
    return `<div style="display:flex;gap:24px;align-items:flex-start;flex-wrap:wrap;">${left}<section style="flex:1;min-width:260px;"><h2 style="margin:0;font-size:16px;">${label("Customer reviews")}</h2><p class="muted">${label("Couldn't load this store's reviews.")}</p></section></div>`;
  const reviews = fb.reviews;
  /* FE-1: counts come from the feedback SUMMARY (the full store
     total), never from re-counting the fetched rows — the rows may
     be a truncated page set for a big store. Only when the summary
     is unavailable do the rows stand in. */
  const total = summary?.total_feedback ?? reviews.length;
  const pos = summary?.positive ?? reviews.filter((r) => r.stars >= 4).length;
  const neu = summary?.neutral ?? reviews.filter((r) => r.stars === 3).length;
  const neg = summary?.negative ?? reviews.filter((r) => r.stars <= 2).length;
  const pct = summary?.positive_pct ?? (total ? (pos / total * 100).toFixed(1) : null);
  const bar = (count, color) => `<span style="display:inline-block;width:140px;max-width:40vw;height:8px;background:#F8F8F9;border-radius:4px;overflow:hidden;vertical-align:middle;"><span style="display:block;height:8px;width:${total ? (count / total * 100).toFixed(1) : 0}%;background:${color};"></span></span>`;
  const counts = `<div style="margin:12px 0;font-size:13px;">
    <p style="margin:4px 0;font-size:18px;font-weight:800;">${pct === null ? label("No reviews yet") : t(`${pct}% positive reviews${Number(pct) >= 90 ? " Top" : ""}`, `${bnDigits(pct)}% ইতিবাচক রিভিউ${Number(pct) >= 90 ? " · সেরা" : ""}`)}</p>
    <p style="margin:4px 0;">${label("Positive")} ${displayNumber(pos)} ${bar(pos, "#018942")}</p>
    <p style="margin:4px 0;">${label("Neutral")} ${displayNumber(neu)} ${bar(neu, "#FF641F")}</p>
    <p style="margin:4px 0;">${label("Negative")} ${displayNumber(neg)} ${bar(neg, "#E8490B")}</p>
  </div>`;
  const withText = reviews.filter((r) => r.copy.trim()).length;
  const starCount = (n) => reviews.filter((r) => r.stars === n).length;
  /* F100 Loop 30 W1 (L29-W4-4): the Photo (0) / Country pills were
     removed from the row below — dead by construction (disabled, with
     a hover-only tooltip saying the review API has no photo/country
     field, Phase 3). A filter that can never filter is a false
     promise, and the tooltip is invisible on touch. Not rebuilt:
     making them work needs review-API fields that do not exist
     (backend). The empty-state note still says so honestly. */
  const chip = (key, labelText, count, disabled = false, title = "") =>
    `<button type="button" data-store-fb-filter="${key}" aria-pressed="${state.fbFilter === key}" ${disabled ? "disabled" : ""} title="${esc(title)}" style="border:1px solid ${state.fbFilter === key ? "#F45116" : "#EAEAEA"};border-radius:999px;background:#fff;box-sizing:border-box;min-height:44px;padding:12px 14px;font-size:13px;font-weight:${state.fbFilter === key ? 800 : 650};cursor:${disabled ? "not-allowed" : "pointer"};opacity:${disabled ? .55 : 1};">${labelText}${count === null ? "" : ` (${displayNumber(count)})`}</button>`;
  let filtered = reviews;
  if (state.fbFilter === "text") filtered = reviews.filter((r) => r.copy.trim());
  else if (/^star[1-5]$/.test(state.fbFilter)) filtered = reviews.filter((r) => r.stars === Number(state.fbFilter.slice(4)));
  filtered = [...filtered].sort((a, b) =>
    state.fbSort === "newest"
      ? String(b.date).localeCompare(String(a.date))
      : b.stars - a.stars || String(b.date).localeCompare(String(a.date)));
  const pages = Math.max(1, Math.ceil(filtered.length / STORE_FB_PAGE_SIZE));
  const page = Math.min(Math.max(1, Number(state.fbPage) || 1), pages);
  const rows = filtered.slice((page - 1) * STORE_FB_PAGE_SIZE, page * STORE_FB_PAGE_SIZE);
  const pageNums = windowedPageNums(pages, page);
  const right = `<section style="flex:1;min-width:260px;">
    <h2 style="margin:0;font-size:16px;">${label("Customer reviews")} (${displayNumber(total)})</h2>
    ${counts}
    ${fb.truncated ? `<p class="muted" style="font-size:12px;">${t(`Showing the ${reviews.length} most recent reviews below — the counts above are the full store total.`, `নিচে সবচেয়ে সাম্প্রতিক ${bnDigits(reviews.length)}টি রিভিউ দেখানো হচ্ছে — উপরের সংখ্যাগুলো দোকানের মোট সংখ্যা।`)}</p>` : ""}
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">
      ${chip("all", label("All"), total)}
      ${chip("text", label("With text"), withText)}
      ${[5, 4, 3, 2, 1].map((n) => chip(`star${n}`, t(`${n}★`, `${bnDigits(n)}★`), starCount(n))).join("")}
    </div>
    <div style="display:flex;gap:10px;align-items:center;margin-bottom:10px;">
      <label style="font-size:13px;">${label("Sort by")} <select data-store-fb-sort style="font:inherit;padding:6px 8px;border:1px solid #EAEAEA;border-radius:6px;"><option value="default" ${state.fbSort === "default" ? "selected" : ""}>${label("Default")}</option><option value="newest" ${state.fbSort === "newest" ? "selected" : ""}>${label("Newest to oldest")}</option></select></label>
      <span class="muted" title="All reviews are shown as written — there are no translated copies to show the original of." style="font-size:13px;">${label("Show original")}</span>
    </div>
    ${total === 0
      ? `<p class="empty">${label("This store has no reviews yet.")}</p><p class="muted" style="font-size:12px;">Review photos, reviewer country and follow-up comments ("Additional comments after N day(s)") need review-API fields that don't exist yet (Phase 3).</p>`
      : `${rows.map((r) => `<article style="border-top:1px solid #EAEAEA;padding:12px 0;">
          <p style="margin:0 0 4px;"><span aria-hidden="true">${stars(r.stars)}</span> <a href="${url("product", { id: r.product?.id ?? "" })}">${esc(r.product?.name ?? "")}</a></p>
          <p class="muted" style="margin:0 0 4px;font-size:13px;">${esc(r.name)} · ${esc(r.date)}</p>
          ${r.title ? `<p style="margin:0 0 4px;"><strong>${esc(r.title)}</strong></p>` : ""}
          <p style="margin:0;">${esc(r.copy)}</p>
        </article>`).join("")}
        <nav class="store-pages" aria-label="${label("Review pages")}" style="margin-top:14px;">
          ${pageNumButtons(pageNums, page, "store-fb-page")}
          <label class="store-goto">${label("Go to Page")} <input type="number" min="1" max="${pages}" value="${page}" data-store-fb-goto> <button type="button" data-store-fb-goto-go>${label("Go")}</button></label>
        </nav>`}
  </section>`;
  return `<div style="display:flex;gap:24px;align-items:flex-start;flex-wrap:wrap;">${left}${right}</div>`;
}
/* Search in this store — the all-items tab (parent live evidence):
   same store header/tabs (Products active), left "Store categories"
   column (expanded category with brand sub-list + other categories),
   sort row (Best Match / Orders / New / Price, Price ascending-only),
   filter chips (Free shipping over ৳1,500, New Arrivals, Top Selling, Black
   Friday), "N items" top-right, 4-column card grid, NUMBERED
   pagination. Search is LOOSE: the query matches name, brand or
   category, not only exact-type items. */
function storeAllItemsHTML(store, items, state) {
  const cats = storeCategoryList(items);
  const q = (state.query ?? "").toLowerCase();
  /* Council Loop 7 (SFE1, E8-P2): a store search used to filter the
     LOCALLY loaded catalogue — counts were partial until the page
     walk finished, and the match set was language-dependent (EN
     "shoe" matched all 75 footwear items via the display category
     name "Shoes & Footwear"; BN matched only 31 name hits, because
     the Bangla category name holds no Latin "shoe"). When the server
     search below has resolved, its items ARE the result set: the
     server's q= is the same matcher the global search uses (33 for
     shoe, both languages), complete and language-independent. Sort /
     chip / category / brand refinements still apply client-side over
     that set, exactly as they did over the walked catalogue. While
     the server search is still loading (or errored), fall back to
     the old client filter over whatever is loaded — the count line
     then carries the "loading the rest…" suffix, as before. */
  const searchDone = Boolean(q) && state._search?.status === "done" && state._search.query === state.query.trim();
  const searchLoading = Boolean(q) && state._search?.status === "loading";
  const baseItems = searchDone ? state._search.items : items;
  let filtered = baseItems.filter((item) => {
    if (!categoryMatches(item, state.category, cats)) return false;
    if (state.brand && item.brand !== state.brand) return false;
    if (state.chip === "freeship" && !item.freeShipping) return false;
    if (state.chip === "blackfriday" && !item.discount) return false;
    if (!q) return true;
    if (searchDone) return true;
    return item.name.toLowerCase().includes(q)
      || (item.brand ?? "").toLowerCase().includes(q)
      || categoryName(item).toLowerCase().includes(q);
  });
  let sort = state.sort;
  if (state.chip === "topselling") sort = "orders";
  if (state.chip === "new") sort = "new";
  filtered = sortStoreItems(filtered, sort);
  const pages = Math.max(1, Math.ceil(filtered.length / STORE_PAGE_SIZE));
  const page = Math.min(Math.max(1, Number(state.page) || 1), pages);
  const rows = filtered.slice((page - 1) * STORE_PAGE_SIZE, page * STORE_PAGE_SIZE);
  /* Numbered pagination, windowed around the current page (1 … p−1,
     p, p+1 … N) so a large store never renders a wall of page buttons. */
  const pageNums = windowedPageNums(pages, page);
  const chipBtn = (key, labelText) =>
    `<button type="button" data-store-chip="${key}" aria-pressed="${state.chip === key}" style="border:1px solid ${state.chip === key ? "#F45116" : "#EAEAEA"};border-radius:999px;background:#fff;box-sizing:border-box;min-height:44px;padding:12px 14px;font-size:13px;font-weight:${state.chip === key ? 800 : 650};cursor:pointer;">${labelText}</button>`;
  const leftCol = `<aside style="flex:0 0 200px;">
    <h2 style="margin:0 0 8px;font-size:15px;">${label("Store categories")}</h2>
    <div style="border:1px solid #EAEAEA;border-radius:8px;overflow:hidden;">
      <button type="button" data-store-cat="" style="display:block;width:100%;box-sizing:border-box;min-height:44px;border:0;border-bottom:1px solid #EAEAEA;background:${!state.category ? "#F8F8F9" : "#fff"};padding:12px;font:inherit;font-size:13px;font-weight:${!state.category ? 800 : 650};text-align:left;cursor:pointer;">${label("All products")}</button>
      ${cats.map((cat) => {
        const active = state.category === cat.id;
        return `<div style="border-bottom:1px solid #EAEAEA;">
          <button type="button" data-store-cat="${esc(cat.id)}" style="display:block;width:100%;box-sizing:border-box;min-height:44px;border:0;background:${active ? "#F8F8F9" : "#fff"};padding:12px;font:inherit;font-size:13px;font-weight:${active ? 800 : 650};text-align:left;cursor:pointer;">${esc(cat.name)} (${cat.count})</button>
          ${active && cat.brands.length ? `<div style="padding:2px 0 6px 22px;">${cat.brands.map((brand) => `<button type="button" data-store-brand="${esc(cat.id)}|${esc(brand)}" style="display:block;border:0;background:none;padding:4px 0;font:inherit;font-size:13px;font-weight:${state.brand === brand ? 800 : 400};text-align:left;cursor:pointer;">${esc(brand)}</button>`).join("")}</div>` : ""}
        </div>`;
      }).join("")}
    </div>
  </aside>`;
  return `<div class="store-all-items" style="display:flex;gap:20px;align-items:flex-start;">
    ${leftCol}
    <div style="flex:1;min-width:0;">
      <label class="store-search" style="max-width:420px;margin-bottom:12px;"><span class="sr-only">${label("Search in this store")}</span><input type="search" data-store-search value="${esc(state.query ?? "")}" placeholder="${esc(label("Search in this store"))}">${icon("magnifying-glass")}</label>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:12px;">
        <div class="store-sorts" role="group" aria-label="${label("Sort store products")}">
          ${storeSorts.map(([key, name]) => {
            const active = key === "price" ? sort === "price" || sort === "price_desc" : sort === key;
            const arrow = key === "price" && active ? (sort === "price_desc" ? " ↓" : " ↑") : "";
            return `<button type="button" data-store-sort="${key}" aria-pressed="${active}">${label(name)}${arrow}</button>`;
          }).join("")}
        </div>
        ${chipBtn("freeship", label("Free shipping over ৳1,500"))}
        ${chipBtn("new", label("New Arrivals"))}
        ${chipBtn("topselling", label("Top Selling"))}
        ${chipBtn("blackfriday", label("Sale"))}
        <p class="store-count">${itemsLabel(filtered.length)}${(searchLoading || (state._storeRestLoading && items.length < (Number(store?.product_count) || 0))) ? ` · ${t("loading the rest…", "বাকিগুলো লোড হচ্ছে…")}` : ""}</p>
      </div>
      ${rows.length
        ? `<div class="store-grid" style="grid-template-columns:repeat(auto-fill,minmax(240px,1fr));">${rows.map(storeCardHTML).join("")}</div>`
        : `<p class="empty">${label("No products match this store search.")}</p>`}
      <nav class="store-pages" aria-label="${label("Store pages")}">
        ${page > 1 ? `<button type="button" data-store-page="${page - 1}"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg> ${label("Previous")}</button>` : ""}
        ${pageNumButtons(pageNums, page, "store-page")}
        ${page < pages ? `<button type="button" data-store-page="${page + 1}">${label("Next")} <svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button>` : ""}
        <label class="store-goto">${label("Go to Page")} <input type="number" min="1" max="${pages}" value="${page}" data-store-goto> <button type="button" data-store-goto-go>${label("Go")}</button></label>
      </nav>
    </div>
  </div>`;
}
const storeSorts = [
  ["best", "Best Match"],
  ["orders", "Orders"],
  ["new", "New"],
  ["price", "Price"],
];
function sortStoreItems(items, sort) {
  const rows = [...items];
  if (sort === "orders") rows.sort((a, b) => salesFor(b) - salesFor(a));
  else if (sort === "new") rows.sort((a, b) => String(b.created || "").localeCompare(String(a.created || "")));
  else if (sort === "price") rows.sort((a, b) => a.price - b.price);
  else if (sort === "price_desc") rows.sort((a, b) => b.price - a.price);
  return rows;
}
/* FE-2 (S7): Seller Info — tier / since / country from the store
   detail (GET /stores/:id), rendered only when the API provides them;
   NULL fields are never invented. When none are present the section
   says so honestly instead of showing blanks. */
function sellerInfoHTML(store) {
  /* L24 W1 (W4-4): the card used to show a single Country row and
     white space. Fill it with real store facts the detail endpoint
     already carries — product count, followers, live feedback rating
     and positive %. Tier / since stay omitted when null (never
     invented); a store with none of these still gets the honest
     empty line below. */
  const rows = [];
  if (store.tier) rows.push([label("Tier"), esc(store.tier)]);
  if (store.since) rows.push([label("Seller since"), esc(storeLanguage() === "bn" ? bnDigits(String(store.since).slice(0, 10)) : String(store.since).slice(0, 10))]);
  if (store.country) rows.push([label("Country"), esc(label(store.country))]);
  /* Council Loop 1 fix-up (FX1, R4 1c): the API ships city +
     specialties and normalizeApiStore maps them (city / focus), but
     the card never painted them. One row each, omitted when empty —
     never invented. "Specialties" has no store-language key, so t()
     carries the Bangla inline ("বিশেষত্ব"); City uses label() ("শহর").
     Council Loop 4 (SFE1, P3): the VALUES were still Latin in BN
     ("শহর | Dhaka") — run them through label() too, so a known city /
     country renders in Bangla (ঢাকা, বাংলাদেশ); unknown values fall
     back to themselves via label(), never invented. */
  if (store.city) rows.push([label("City"), esc(label(cityOnly(store.city)))]);
  if (store.focus) rows.push([t("Specialties", "বিশেষত্ব"), esc(label(store.focus))]);
  if (typeof store.product_count === "number" && store.product_count > 0)
    rows.push([label("Products"), displayNumber(store.product_count)]);
  const followN =
    typeof store.follow_count === "number" ? store.follow_count : store.followers;
  if (typeof followN === "number" && followN > 0)
    rows.push([label("Followers"), displayNumber(followN)]);
  const fbRating =
    typeof store.feedback?.avg_rating === "number"
      ? store.feedback.avg_rating
      : typeof store.rating === "number"
        ? store.rating
        : null;
  if (fbRating !== null) rows.push([label("Rating"), t(`${fbRating.toFixed(1)} / 5`, bnDigits(`${fbRating.toFixed(1)} / 5`))]);
  if (typeof store.feedback?.positive_pct === "number")
    rows.push([label("Positive feedback"), t(`${Math.round(store.feedback.positive_pct)}%`, `${bnDigits(Math.round(store.feedback.positive_pct))}%`)]);
  return `<section class="surface pad seller-info" aria-label="${label("Seller information")}" style="margin-bottom:14px;"><h2 style="margin:0 0 8px;font-size:16px;">${label("Seller info")}</h2>${rows.length ? `<dl class="facts">${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>` : `<p class="muted">${label("No seller details listed yet.")}</p>`}</section>`;
}
/* Shared-coupon landing (Loop 3, W4): seller Share links carry
   ?coupon=CODE, but nothing ever read it — the parameter was dead.
   The store page now reads it: signed in → GET /coupons/:code shows
   the real coupon (amount, minimum spend, expiry) with a real
   Collect button (the same data-store-collect handler as the coupon
   carousel); signed out → the code is shown with a sign-in prompt
   and the same Collect button opens sign-in; unknown/expired →
   an honest "doesn't exist" line. No discount is promised before
   the server has confirmed the code. */
function sharedCouponHTML(st) {
  const sc = st._sharedCoupon;
  if (!sc || !sc.code) return "";
  const collectBtn = (label, disabled) => `<button type="button" data-store-collect="${esc(sc.code)}" ${disabled ? "disabled" : ""} style="border:0;border-radius:999px;background:linear-gradient(135deg,#FF641F,#F45116);color:#fff;padding:7px 16px;font-size:13px;font-weight:800;${disabled ? "opacity:.55;cursor:default;" : "cursor:pointer;"}">${label}</button>`;
  const wrap = (inner) => `<section aria-label="${label("Shared coupon")}" style="margin-bottom:14px;padding:12px 14px;border:1px solid #FFE3D4;border-radius:10px;background:#FFF7F2;"><p style="margin:0 0 6px;font-size:14px;">${inner}</p><p class="muted" data-store-collect-note style="font-size:12px;margin:6px 0 0;">${esc(st._collectNote ?? "")}</p></section>`;
  if (sc.status === "loading") return wrap(`🎟 Checking coupon <strong>${esc(sc.code)}</strong>…`);
  if (sc.status === "signed-out")
    return wrap(`🎟 You were shared coupon <strong>${esc(sc.code)}</strong> — sign in to see what it's worth and collect it. ${collectBtn(label("Collect"), false)}`);
  if (sc.status === "error")
    return wrap(`🎟 Coupon <strong>${esc(sc.code)}</strong> doesn't exist, has expired, or isn't available for your account.`);
  if (sc.status === "done" && sc.coupon) {
    const c = sc.coupon;
    const amount = c.kind === "percent" ? `${c.percent}% off` : cash(c.off ?? 0);
    const threshold = c.min_spend ? ` · Spend ${cash(c.min_spend)}+` : "";
    const expiry = c.expires_at ? ` · Expires ${String(c.expires_at).slice(0, 10)}` : "";
    /* Loop 7 (I2): after a full reload st._collected is a fresh empty
       Set, so the collected state must come from the server —
       GET /coupons/:code returns already_collected:true. Without it
       the tile reverted to "Collect" on reload. */
    const done = c.already_collected === true || c.already_redeemed === true || (st._collected && st._collected.has(sc.code));
    return wrap(`🎟 Shared coupon <strong>${esc(c.code)}</strong> — ${esc(amount)}${esc(threshold)}${esc(expiry)}. ${done ? "Already in your wallet." : "Collect it to your wallet, then use it at checkout."} ${collectBtn(done ? label("Collected ✓") : label("Collect"), done)}`);
  }
  return "";
}
/* Council Loop 2 (S-FE-3, P1-2): a failed store fetch renders a
   retry state, never "Supplier not found" — the store exists, the
   fetch failed. (A genuine 404 still returns store:null and the
   caller shows not-found.) */
function storeLoadErrorHTML(store) {
  return `<section class="surface pad" role="alert" style="margin-bottom:14px;">
    <h2 style="margin:0 0 8px;font-size:16px;">${label("Couldn't load this store")}</h2>
    <p class="muted">${t("The store couldn't be reached — check your connection and try again. The store itself hasn't gone anywhere.", "দোকানটি লোড করা যায়নি — সংযোগ যাচাই করে আবার চেষ্টা করুন। দোকানটি মুছে যায়নি।")}</p>
    <div class="pdp-shortcuts"><button type="button" class="solid" data-store-retry>${label("Try again")}</button><a class="quiet" href="${url("suppliers")}">${label("Browse suppliers")}</a></div>
  </section>`;
}
export function storefrontPageHTML(store, items, state = {}) {
  if (store?._loadError) return storeLoadErrorHTML(store);
  const st = { ...storeStateFromUrl(), ...state };
  if (!state._fb) st._fb = { status: "idle", reviews: [], summary: null };
  if (!state._follow) st._follow = { status: "idle", signedIn: false, followed: false };
  const body = st.tab === "blackfriday"
    ? storeBlackFridayHTML(store, items, st)
    : st.tab === "feedback"
      ? storeFeedbackHTML(store, items, st)
      : st.tab === "all-items"
        ? storeAllItemsHTML(store, items, st)
        : storeHomeHTML(store, items, st);
  return `${sharedCouponHTML(st)}${storeBarHTML(store, st._follow)}${bannerHTML(store)}${announcementHTML()}${sellerInfoHTML(store)}${storeTabsHTML(st.tab, items)}${body}`;
}
/* Hover-open for the Products dropdown (Y-03: opens on hover, arrow
   ⌄→^) and its second-level brand panels (Y-04). Attached after every
   paint because paint() rebuilds the DOM; mouseenter/mouseleave do not
   bubble, so these are direct listeners, not delegation. */
function wireStoreHover(container) {
  const wrap = container.querySelector("[data-store-products-wrap]");
  const drop = container.querySelector("[data-store-products-drop]");
  const caret = container.querySelector("[data-store-products-caret]");
  const trigger = wrap?.querySelector("[data-store-tab='products']");
  if (!wrap || !drop) return;
  const open = () => {
    drop.hidden = false;
    if (caret) caret.style.transform = "rotate(180deg)";
    trigger?.setAttribute("aria-expanded", "true");
  };
  const close = () => {
    drop.hidden = true;
    if (caret) caret.style.transform = "";
    trigger?.setAttribute("aria-expanded", "false");
  };
  wrap.addEventListener("mouseenter", open);
  wrap.addEventListener("mouseleave", close);
  wrap.addEventListener("focusin", open);
  wrap.addEventListener("focusout", (event) => {
    if (!wrap.contains(event.relatedTarget)) close();
  });
  container.querySelectorAll("[data-store-cat-row]").forEach((row) => {
    const panel = row.querySelector("[data-store-brands]");
    if (!panel) return;
    row.addEventListener("mouseenter", () => { panel.hidden = false; });
    row.addEventListener("mouseleave", () => { panel.hidden = true; });
    row.addEventListener("focusin", () => { panel.hidden = false; });
    row.addEventListener("focusout", (event) => {
      if (!row.contains(event.relatedTarget)) panel.hidden = true;
    });
  });
}
export function bindStorefrontPage(container, store, items) {
  /* Loop 3 (W4): ?coupon=CODE from a seller Share link. Read once
     from the URL; the fetch below resolves it against the server. */
  const sharedCouponCode = (() => {
    try { return (new URLSearchParams(location.search).get("coupon") ?? "").trim().slice(0, 120); } catch { return ""; }
  })();
  let state = {
    ...storeStateFromUrl(),
    _fb: { status: "idle", reviews: [], summary: null },
    _follow: { status: "idle", signedIn: false, followed: false },
    _collected: new Set(),
    _sharedCoupon: sharedCouponCode ? { status: "idle", code: sharedCouponCode } : null,
    /* Council Loop 7 (SFE1, E8-P2): server-side store search —
       GET /api/v1/stores/:id/products?q=… (BE-2 contract, verified
       live: total 33 for q=shoe, same matcher as global search).
       {query, status, items, total, totalPages}; storeAllItemsHTML
       renders from .items once status is "done". */
    _search: { query: "", status: "idle", items: [], total: 0, totalPages: 1 },
  };
  /* Server store search, debounced 300ms from the last keystroke /
     paint so fast typing fires one fetch, not one per key. The fetch
     itself is fetchStoreSearchResults() (module scope, below) — its
     shared cache dedupes the two binds of one load. Stale responses
     (query changed mid-flight) are dropped by the sequence + query
     guard; a failure falls back to the client filter in
     storeAllItemsHTML (status "error" — the render falls back to the
     walked catalogue, never to an empty state). */
  let searchTimer = 0;
  let searchSeq = 0;
  const runStoreSearch = (query) => {
    const seq = ++searchSeq;
    state._search = { query, status: "loading", items: [], total: 0, totalPages: 1 };
    /* Repaint so the count line carries the "loading the rest…"
       suffix while the server search is in flight; the scheduler
       no-ops on this paint (same query, status loading). */
    paint();
    fetchStoreSearchResults(store.id, query)
      .then((res) => {
        if (seq !== searchSeq || state.query.trim() !== query) return;
        state._search = { query, status: "done", items: res.items, total: res.total, totalPages: res.totalPages };
        paint();
      })
      .catch((error) => {
        if (seq !== searchSeq || state.query.trim() !== query) return;
        noteApiError(error);
        state._search = { query, status: "error", items: [], total: 0, totalPages: 1 };
        /* E8-P3-2: the error fallback renders the walked catalogue —
           start the walk now that it is actually needed. */
        ensureStoreItemsLoaded(store.id);
        paint();
      });
  };
  /* Council Loop 9 (SFE1, E8-P3-2): with an active query the server
     search already returns the complete result set and the render
     runs over state._search.items — walking detail pages 2..N then
     is pure waste (deep link measured 9 store calls / 546,585 B vs
     2 calls / 92,978 B search-first). Gate every walk trigger on
     no-active-query; the walk starts lazily when the query clears,
     on all-items with no query, on View-more, or on search error
     (the error fallback renders the walked catalogue). */
  const maybeWalkStoreItems = () => {
    if (!(state.query ?? "").trim() || state._search.status === "error")
      ensureStoreItemsLoaded(store.id);
  };
  const scheduleStoreSearch = () => {
    if (state.tab !== "all-items") return;
    const query = (state.query ?? "").trim();
    if (!query) {
      if (state._search.status !== "idle") state._search = { query: "", status: "idle", items: [], total: 0, totalPages: 1 };
      return;
    }
    if (state._search.query === query && (state._search.status === "done" || state._search.status === "loading")) return;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runStoreSearch(query), 300);
  };
  const syncUrl = () => {
    try {
      const u = new URL(location.href);
      u.searchParams.set("tab", state.tab);
      if (state.tab === "all-items" && state.query) u.searchParams.set("SearchText", state.query);
      else u.searchParams.delete("SearchText");
      /* Council Loop 7 (SFE1, E8-P2): q= is accepted as an input
         alias only — SearchText is the canonical store-search param,
         so drop q= once the URL is synced (a ?view=store&q=shoe deep
         link still loads the search; it just normalizes). */
      u.searchParams.delete("q");
      if (state.category) u.searchParams.set("category", state.category);
      else u.searchParams.delete("category");
      /* Loop 20 W1 (P3): the brand filter was state-only — a reload
         or share lost it (storeStateFromUrl already reads `brand`,
         but syncUrl never wrote it). */
      if (state.brand) u.searchParams.set("brand", state.brand);
      else u.searchParams.delete("brand");
      if (state.sort && state.sort !== "best") u.searchParams.set("sort", state.sort);
      else u.searchParams.delete("sort");
      history.replaceState(null, "", u);
    } catch {}
  };
  const paint = () => {
    /* Council Loop 5 (SFE1, E8-P3-6): the repaint replaces the whole
       storefront DOM — a focused store-search input loses focus to
       <body>. The background items walk (and the coupon resolve
       below) repaint after the "Search in this store" pill has
       already focused the input, so the focus never stuck (measured
       lost at 300ms). Remember + restore it across every repaint.
       Council Loop 8 (SFE1, E1-P1): focus restore alone was NOT
       enough — paint() rebuilt the input node on every keystroke
       (sameNode=false 24/24) and the restored focus put the caret
       at position 0, so the next typed char inserted at the front
       ("sh" + "o" -> "osh", 10/24 scrambled, worst in BN). The
       live input node is therefore NEVER re-created while it has
       focus: it is lifted out before the innerHTML write and
       swapped back in place of the fresh node, so node identity,
       value, caret and focus all survive every repaint (keystroke,
       search resolve, items-walk landing, follow/coupon resolve).
       While focused the live input is the source of truth for the
       query — sync state from it first so the debounced search
       schedules the typed text, not a stale state value. */
    const liveSearch = container.querySelector("[data-store-search]");
    const searchWasFocused = liveSearch === document.activeElement;
    let searchSel = null;
    if (liveSearch) {
      try { searchSel = { start: liveSearch.selectionStart, end: liveSearch.selectionEnd }; } catch { searchSel = null; }
      if (searchWasFocused) state.query = liveSearch.value;
    }
    /* Council Loop 3 (FX3-FE-B, P2): the all-items tab IS the full
       catalogue view — any paint of it (tab switch, deep link with
       ?tab=all-items, search/paging/sort inside it) is a demand for
       the remaining pages, so the on-demand walk starts here. The
       home tab never triggers it: its View-more button is the demand
       there instead. */
    if (state.tab === "all-items") maybeWalkStoreItems();
    /* Council Loop 7 (SFE1, E8-P2): a query in the all-items tab is
       a demand for the server search (debounced inside the
       scheduler; no-op when the same query is already done/loading). */
    scheduleStoreSearch();
    /* Council Loop 3 (FX3-FE-B, P2): the rest of the catalogue loads
       on demand now — refresh the render flags from the walk state on
       every paint, so the count lines stay honest ("Showing 100 of
       725" vs "…loading the rest…") and the grid offers a View-more
       that fetches the remaining pages. */
    const rest = storeRestState(store.id);
    state._storeHasMore = rest.hasMore;
    state._storeRestLoading = rest.loading;
    container.innerHTML = storefrontPageHTML(store, items, state);
    if (searchWasFocused && liveSearch) {
      /* E1-P1: swap the live node back in place of the fresh one —
         same node, same value, same caret. Detaching a focused node
         drops focus to <body>, so re-focus and restore the exact
         selection (not the end — a mid-word edit keeps its place). */
      const fresh = container.querySelector("[data-store-search]");
      if (fresh && fresh !== liveSearch) fresh.replaceWith(liveSearch);
      if (liveSearch.isConnected) {
        if (document.activeElement !== liveSearch) liveSearch.focus();
        if (searchSel) { try { liveSearch.setSelectionRange(searchSel.start, searchSel.end); } catch {} }
      }
    }
    wireStoreHover(container);
    /* Loop 3 (W4): resolve the shared ?coupon=CODE against the
       server (GET /coupons/:code — auth required, 404 for unknown /
       other-user codes). Signed out → show the code with a sign-in
       prompt; the Collect button then opens sign-in. */
    if (state._sharedCoupon && state._sharedCoupon.status === "idle") {
      state._sharedCoupon.status = "loading";
      const signedIn = (() => { try { return isLoggedIn(); } catch { return false; } })();
      if (!signedIn) {
        state._sharedCoupon = { ...state._sharedCoupon, status: "signed-out" };
        paint();
      } else {
        const apiFn = getApi();
        if (!apiFn) {
          state._sharedCoupon = { ...state._sharedCoupon, status: "error" };
          paint();
        } else {
          apiFn(`/api/v1/coupons/${encodeURIComponent(state._sharedCoupon.code)}`, { auth: true })
            .then((coupon) => {
              state._sharedCoupon = { ...state._sharedCoupon, status: "done", coupon };
              paint();
            })
            .catch(() => {
              state._sharedCoupon = { ...state._sharedCoupon, status: "error" };
              paint();
            });
        }
      }
    }
    if (state.tab === "feedback" && state._fb.status === "idle") {
      state._fb.status = "loading";
      fetchStoreFeedback(store).then((res) => {
        state._fb = res.ok
          ? { status: "done", summary: res.summary, reviews: res.reviews, truncated: res.truncated }
          : { status: "error", summary: res.summary ?? null, reviews: [] };
        paint();
      });
    }
    /* Slice B4: the follow button shows the server's follow-status
       (GET /stores/:id/follow-status) — the store page is the source
       of truth for follows, and its follow_count is the count shown
       in the black bar. Signed out → the button opens sign-in. */
    if (state._follow.status === "idle") {
      state._follow.status = "loading";
      fetchStoreFollowStatus(store).then((res) => {
        state._follow = res.ok
          ? { status: "done", signedIn: res.signedIn, followed: res.followed, follow_count: res.follow_count }
          : { status: "done", signedIn: res.signedIn, followed: false };
        paint();
      });
    }
  };
  const goTab = (tab) => {
    state = { ...state, tab, page: 1, blocks: 1, fbPage: 1 };
    if (tab !== "all-items") state = { ...state, category: "", brand: "", chip: "" };
    /* Council Loop 3 (FX3-FE-B, P2): the all-items tab is the full
       catalogue view — switching to it is a demand for the remaining
       pages, so the on-demand walk starts here. */
    if (tab === "all-items") maybeWalkStoreItems();
    syncUrl();
    paint();
  };
  /* Council Loop 2 (S-FE-3, P1-1): pages 2..N of the store's
     products land in the background into the same items array —
     repaint once (tab/sort/page state is preserved) so the full
     list appears without a reload. One-shot per bind, and a no-op
     when nothing new arrived (a later bind already holds the full
     list, or the background fetch failed and the page-1 items are
     all there is). */
  const boundItemCount = items.length;
  window.addEventListener(
    "nook:store-items-ready",
    (event) => {
      if (event.detail?.storeId !== store.id) return;
      if (items.length <= boundItemCount) return;
      paint();
    },
    { once: true },
  );
  container.addEventListener("click", (event) => {
    /* Council Loop 2 (S-FE-3, P1-2): retry the store fetch in
       place — a success swaps in the real storefront, a second
       failure just repaints the error state. NOTE for FE-2:
       suite.js's storePageData still holds the pre-retry sentinel
       until its next paint re-runs storePage(), so the About /
       Policies sub-view reads stale data until then. */
    const retryBtn = event.target.closest("[data-store-retry]");
    if (retryBtn) {
      retryBtn.disabled = true;
      /* The first failure may have tripped the API client's 30s
         back-off (status-0 network errors) — a user-initiated
         retry is one deliberate attempt, not an automatic storm,
         so clear it for this attempt. A fresh failure re-trips it
         via noteApiError in fetchStorePageData. */
      clearApiBackoff();
      fetchStorePageData(store.id, { force: true }).then((res) => {
        if (res.ok && res.store) {
          store = res.store;
          items = res.items;
          state = {
            ...state,
            _fb: { status: "idle", reviews: [], summary: null },
            _follow: { status: "idle", signedIn: false, followed: false },
          };
        }
        paint();
      });
      return;
    }
    const tabBtn = event.target.closest("[data-store-tab]");
    if (tabBtn) {
      const tab = tabBtn.dataset.storeTab;
      if (tab === "products") goTab("all-items");
      else goTab(tab);
      return;
    }
    const catBtn = event.target.closest("[data-store-cat]");
    if (catBtn) {
      state = { ...state, tab: "all-items", category: catBtn.dataset.storeCat, brand: "", page: 1 };
      syncUrl();
      paint();
      return;
    }
    const brandBtn = event.target.closest("[data-store-brand]");
    if (brandBtn) {
      const [cat, ...rest] = brandBtn.dataset.storeBrand.split("|");
      state = { ...state, tab: "all-items", category: cat, brand: rest.join("|"), page: 1 };
      syncUrl();
      paint();
      return;
    }
    if (event.target.closest("[data-store-view-all]")) {
      state = { ...state, tab: "all-items", category: "", brand: "", page: 1 };
      syncUrl();
      paint();
      return;
    }
    if (event.target.closest("[data-store-hot]")) {
      state = { ...state, tab: "all-items", sort: "orders", chip: "topselling", page: 1 };
      syncUrl();
      paint();
      return;
    }
    if (event.target.closest("[data-store-search-pill]")) {
      state = { ...state, tab: "all-items", page: 1 };
      syncUrl();
      paint();
      container.querySelector("[data-store-search]")?.focus();
      return;
    }
    const collectBtn = event.target.closest("[data-store-collect]");
    if (collectBtn && !collectBtn.disabled) {
      /* Slice B4: POST /coupons/:code/collect → 201 first collect,
         200 already_collected, 404 unknown code, 409 inactive /
         expired / already redeemed. Signed out → login modal. The
         result is shown in the coupon note line; the button flips
         to "Collected ✓" on success and stays collected on repaint. */
      if (!isLoggedIn()) { showLogin(); return; }
      const code = collectBtn.dataset.storeCollect;
      const note = container.querySelector("[data-store-collect-note]");
      const apiFn = getApi();
      if (!apiFn) { if (note) note.textContent = t("Couldn't reach the Nook server — try again.", "Nook সার্ভারে পৌঁছানো যায়নি — আবার চেষ্টা করুন।"); return; }
      collectBtn.disabled = true;
      apiFn(`/api/v1/coupons/${encodeURIComponent(code)}/collect`, { method: "POST", auth: true, body: {} })
        .then((res) => {
          state._collected.add(code);
          /* G3 Loop 5: the note must live in state — paint() below
             re-renders the whole section, so a note set only on the
             DOM node was wiped by the repaint. */
          /* F100 Loop 28 W1: collect notes were hardcoded English in BN. */
          state._collectNote = res?.already_collected ? t(`Coupon ${code} was already in your wallet.`, `কুপন ${code} আপনার ওয়ালেটে আগেই ছিল।`) : t(`Coupon ${code} collected — it's in your wallet now.`, `কুপন ${code} সংগ্রহ হয়েছে — এটি এখন আপনার ওয়ালেটে আছে।`);
          if (note) note.textContent = state._collectNote;
          paint();
        })
        .catch((error) => {
          noteApiError(error);
          collectBtn.disabled = false;
          state._collectNote = error?.status === 404 ? t(`Coupon ${code} doesn't exist.`, `কুপন ${code} নেই।`) : (error?.message || t(`Couldn't collect coupon ${code} — try again.`, `কুপন ${code} সংগ্রহ করা যায়নি — আবার চেষ্টা করুন।`));
          if (note) note.textContent = state._collectNote;
        });
      return;
    }
    const followBtn = event.target.closest("[data-store-follow]");
    if (followBtn) {
      /* Slice B4: POST /stores/:id/follow (idempotent) to follow,
         DELETE /stores/:id/follow to unfollow. The button label and
         the black-bar count come from the response's follow_count.
         Signed out → login modal. A failure shows in the note line
         instead of faking the state. */
      if (!isLoggedIn()) { showLogin(); return; }
      const note = container.querySelector("[data-store-follow-note]");
      const showNote = (text) => { if (note) { note.textContent = text; note.hidden = false; } };
      const apiFn = getApi();
      if (!apiFn) { showNote(t("Couldn't reach the Nook server — try again.", "Nook সার্ভারে পৌঁছানো যায়নি — আবার চেষ্টা করুন।")); return; }
      const following = state._follow.followed === true;
      followBtn.disabled = true;
      apiFn(`/api/v1/stores/${encodeURIComponent(store.id)}/follow`, { method: following ? "DELETE" : "POST", auth: true })
        .then((res) => {
          state._follow = { status: "done", signedIn: true, followed: Boolean(res?.followed), follow_count: res?.follow_count };
          /* Loop 11 FE-1: keep the module cache in step so a re-bind
             within the TTL paints the new state, not the stale one. */
          storeFollowCache.set(store.id, {
            at: Date.now(),
            data: { ok: true, signedIn: true, followed: Boolean(res?.followed), follow_count: res?.follow_count },
          });
          if (note) note.hidden = true;
          paint();
        })
        .catch((error) => {
          noteApiError(error);
          /* F100 Loop 28 W1: follow error note was hardcoded English in BN. */
          showNote(t("Couldn't update the follow — ", "ফলো আপডেট করা যায়নি — ") + (error?.message || t("try again.", "আবার চেষ্টা করুন।")));
          followBtn.disabled = false;
        });
      return;
    }
    const copyBtn = event.target.closest("[data-store-copy]");
    if (copyBtn) {
      const code = copyBtn.dataset.storeCopy;
      const done = () => {
        /* F100 Loop 28 W1: "Copied" feedback was hardcoded English in BN. */
        copyBtn.textContent = label("Copied");
        setTimeout(() => { copyBtn.textContent = code; }, 1500);
      };
      if (navigator.clipboard?.writeText) navigator.clipboard.writeText(code).then(done).catch(done);
      else done();
      return;
    }
    const scrollBtn = event.target.closest("[data-store-scroll]");
    if (scrollBtn) {
      const [kind, dir] = scrollBtn.dataset.storeScroll.split(":");
      const row = scrollBtn.closest("section")?.querySelector("[data-store-carousel]");
      row?.scrollBy({ left: 260 * Number(dir), behavior: "smooth" });
      return;
    }
    const chipBtn = event.target.closest("[data-store-chip]");
    if (chipBtn) {
      const chip = chipBtn.dataset.storeChip;
      state = { ...state, chip: state.chip === chip ? "" : chip, page: 1 };
      paint();
      return;
    }
    const fbFilter = event.target.closest("[data-store-fb-filter]");
    if (fbFilter && !fbFilter.disabled) {
      state = { ...state, fbFilter: fbFilter.dataset.storeFbFilter, fbPage: 1 };
      paint();
      return;
    }
    const fbPageBtn = event.target.closest("[data-store-fb-page]");
    if (fbPageBtn) {
      state = { ...state, fbPage: Number(fbPageBtn.dataset.storeFbPage) };
      paint();
      return;
    }
    if (event.target.closest("[data-store-fb-goto-go]")) {
      const input = container.querySelector("[data-store-fb-goto]");
      state = { ...state, fbPage: Number(input?.value) || 1 };
      paint();
      return;
    }
    const sortBtn = event.target.closest("[data-store-sort]");
    if (sortBtn) {
      /* Live AE: Price toggles asc ↔ desc on repeat clicks
         (sortType=price_asc / price_desc); other sorts are single-state.
         A sort click also clears a filter chip, which would otherwise
         override the sort (Top Selling forces Orders, New Arrivals
         forces New). */
      const key = sortBtn.dataset.storeSort;
      const next = key === "price" ? (state.sort === "price" ? "price_desc" : "price") : key;
      state = { ...state, sort: next, chip: "", page: 1 };
      /* Council Loop 3 (FX3-FE-B, P2): a sort is catalogue-wide — it
         must rank the whole store, not just the loaded page. With an
         active query the search set is already complete (E8-P3-2). */
      maybeWalkStoreItems();
      syncUrl();
      paint();
      return;
    }
    const pageBtn = event.target.closest("[data-store-page]");
    if (pageBtn) {
      state = { ...state, page: Number(pageBtn.dataset.storePage) };
      /* Council Loop 3 (FX3-FE-B, P2): paging through the catalogue
         needs the full page count, not just the loaded pages. With an
         active query the search set is already complete (E8-P3-2). */
      maybeWalkStoreItems();
      paint();
      return;
    }
    if (event.target.closest("[data-store-goto-go]")) {
      const input = container.querySelector("[data-store-goto]");
      state = { ...state, page: Number(input?.value) || 1 };
      maybeWalkStoreItems();
      paint();
      return;
    }
    if (event.target.closest("[data-store-more]")) {
      state = { ...state, blocks: state.blocks + 1 };
      /* Council Loop 3 (FX3-FE-B, P2): the last loaded block is
         exhausted — this click is the demand that starts the
         on-demand catalogue walk; the nook:store-items-ready repaint
         grows the grid when the remaining pages land. */
      if (STORE_BLOCK_SIZE * state.blocks >= items.length) ensureStoreItemsLoaded(store.id);
      paint();
      container.querySelector(`[data-store-block="${state.blocks}"]`)?.scrollIntoView({ block: "nearest" });
    }
  });
  container.addEventListener("change", (event) => {
    if (!event.target.matches("[data-store-fb-sort]")) return;
    state = { ...state, fbSort: event.target.value, fbPage: 1 };
    paint();
  });
  container.addEventListener("input", (event) => {
    if (!event.target.matches("[data-store-search]")) return;
    /* Council Loop 8 (SFE1, E1-P1): remember the caret where the
       buyer left it — the old code forced it to the end after every
       keystroke, which breaks mid-word edits. paint() reuses the
       live node and restores the selection; this re-asserts it after
       paint returns, so a repaint from either bind can never move
       the caret. */
    const typed = event.target;
    let caret = null;
    try { caret = { start: typed.selectionStart, end: typed.selectionEnd }; } catch { caret = null; }
    state = { ...state, query: typed.value, page: 1 };
    /* Council Loop 9 (SFE1, E8-P3-2): a typed query is served by the
       server search over the whole catalogue — no walk. Clearing the
       query is the demand for the full all-items catalogue, so the
       walk starts then (once-guarded). */
    if (!typed.value.trim()) ensureStoreItemsLoaded(store.id);
    syncUrl();
    paint();
    const input = container.querySelector("[data-store-search]");
    if (input) {
      if (document.activeElement !== input) input.focus();
      if (caret) { try { input.setSelectionRange(caret.start, caret.end); } catch {} }
    }
  });
  container.addEventListener("keydown", (event) => {
    if (event.target.matches("[data-store-goto]") && event.key === "Enter") {
      event.preventDefault();
      state = { ...state, page: Number(event.target.value) || 1 };
      paint();
    }
    if (event.target.matches("[data-store-fb-goto]") && event.key === "Enter") {
      event.preventDefault();
      state = { ...state, fbPage: Number(event.target.value) || 1 };
      paint();
    }
  });
  paint();
}

/* Top picks for a department, API-only: the API has no discount sort,
   so "best discount first" is applied client-side over the category
   page (cached 60 s per department). Empty API -> no picks. */
const topPicksCache = new Map();
async function fetchTopPicks(id) {
  const cached = topPicksCache.get(id);
  if (cached && Date.now() - cached.at < 60000) return cached.picks;
  const page = await fetchCatalogPage({
    category: id,
    per_page: 100,
    sort: "best_match",
  });
  const picks = [...(page.items ?? [])]
    .sort((a, b) => (b.discount || 0) - (a.discount || 0))
    .slice(0, 4);
  topPicksCache.set(id, { at: Date.now(), picks });
  return picks;
}

/* "Shop by brand" is API-only: brands come from the live catalogue
   (discovery.js fetchBrands). With no brands the whole block hides
   (H-21) instead of rendering a heading over an empty list. */
async function fillMegaBrands(menu) {
  const block = menu.querySelector(".mega-brands");
  const box = menu.querySelector(".mega-brand-list");
  if (!box) return;
  const list = await fetchBrands().catch(() => []);
  if (!list.length) {
    if (block) block.style.display = "none";
    return;
  }
  if (block) block.style.display = "";
  box.innerHTML = list
    .slice(0, 12)
    .map(
      (brand) =>
        `<a href="${marketRoot(`/?brand=${encodeURIComponent(brand)}#catalogue`)}">${esc(brand)}</a>`,
    )
    .join("");
}

/* Group a department's subcategories under bold headings (H-16), using
   the live-verified AE group names where they exist (flyoutGroups) and
   one section headed with the department name everywhere else. */
function flyoutSections(id, subs) {
  const groups = flyoutGroups[id];
  if (!groups) return [[null, subs]];
  const used = new Set();
  const sections = groups.map(([heading, names]) => {
    const rows = names.filter((name) => subs.includes(name));
    rows.forEach((name) => used.add(name));
    return [heading, rows];
  }).filter(([, rows]) => rows.length);
  const rest = subs.filter((sub) => !used.has(sub));
  if (rest.length) sections.push([null, rest]);
  return sections;
}

function flyoutTilesHTML(id, subs) {
  return flyoutSections(id, subs).map(([heading, rows]) => `
    ${heading ? `<h4 class="mega-flyout-group">${esc(heading)}</h4>` : ""}
    <div class="mega-flyout-tiles">
      ${rows.map((child) => `<a class="mega-tile" href="${marketRoot(homeUrl(id, child))}"><span class="mega-tile-img">${icon(deptIcon(id))}</span><span>${esc(child)}</span></a>`).join("")}
    </div>`).join("");
}

/* Flyout (H-14/H-15/H-16/H-17): the subcategory tiles render
   SYNCHRONOUSLY from taxonomy.js, so hovering a different left row
   swaps the flyout instantly — no API round-trip on the critical path.
   (Deliberate change from the old count>0 filter: with the catalogue
   empty every flyout used to render zero links. Sub links land on the
   catalogue view, which renders a proper empty state, so no dead links
   are created.) Top picks + per-category brands fill in async below. */
function renderFlyout(menu, id) {
  const index = departments.findIndex(([key]) => key === id);
  if (index < 0) return;
  const [, name, subs] = departments[index];
  const subList = subs.split("|").filter(Boolean);
  const flyout = menu.querySelector(".mega-flyout");
  flyout.innerHTML = `
    <div class="mega-flyout-head">
      <h3>${esc(departmentLabel(name, index))}</h3>
      <a href="${marketRoot(homeUrl(id))}">${t("Shop all", "সব দেখুন")}<svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></a>
    </div>
    <h4 class="mega-flyout-group">${t("Recommended", "প্রস্তাবিত")}</h4>
    <div class="mega-recommended">
      <a class="mega-tile" href="${marketRoot("/?feed=best#catalogue")}"><span class="mega-tile-img">${icon("sparkle")}</span><span>${label("Best Sellers")}</span></a>
      <a class="mega-tile" href="${marketRoot("/?feed=new#catalogue")}"><span class="mega-tile-img">${icon("plus")}</span><span>${label("New Arrivals")}</span></a>
      <a class="mega-tile" href="${marketRoot("/?department=deals#catalogue")}"><span class="mega-tile-img">${icon("lightning")}</span><span>${label("SuperDeals")}</span></a>
      <a class="mega-tile" href="${marketRoot(homeUrl(id))}"><span class="mega-tile-img">${icon(deptIcon(id))}</span><span>${t("Shop all", "সব দেখুন")}</span></a>
    </div>
    ${flyoutTilesHTML(id, subList)}
    <div class="mega-flyout-brands"><p class="mega-loading">${t("Loading…", "লোড হচ্ছে…")}</p></div>
    <div class="mega-flyout-picks"><p class="mega-loading">${t("Loading…", "লোড হচ্ছে…")}</p></div>`;
  /* Per-category brands + Top picks fill in async (cached 60 s); the
     subs above are already visible, so a slow API never blocks the
     swap. A stale-response guard drops renders for a moved-on hover. */
  fetchTopPicks(id).then((picks) => {
    if (menu.dataset.active !== id) return;
    const brands = [...new Set(picks.map((item) => item.brand).filter(Boolean))].slice(0, 12);
    const brandsBox = flyout.querySelector(".mega-flyout-brands");
    if (brandsBox && brands.length) {
      brandsBox.innerHTML = `<h4 class="mega-flyout-group">${t("Shop By Brand", "ব্র্যান্ড অনুযায়ী কিনুন")}</h4><div class="mega-brand-tiles">${brands.map((brand) => `<a class="mega-brand-tile" href="${marketRoot(`/?brand=${encodeURIComponent(brand)}#catalogue`)}" title="${esc(brand)}"><span>${esc(String(brand).slice(0, 2).toUpperCase())}</span>${esc(brand)}</a>`).join("")}</div>`;
    } else if (brandsBox) {
      /* No brands for this department (empty catalogue) — clear the
         loading line instead of leaving it spinning forever. */
      brandsBox.innerHTML = "";
    }
    const picksBox = flyout.querySelector(".mega-flyout-picks");
    if (picksBox && picks.length) {
      picksBox.innerHTML = `<div class="mega-picks"><h4>${t("Top picks", "সেরা পছন্দ")}</h4><div class="mega-picks-grid">${picks.map((item) => `<a class="mega-pick" href="${url("product", { id: item.id })}"><span class="mega-pick-img">${photoOrTile(item, item.name)}</span><span><span class="mega-pick-name">${esc(item.name)}</span><span class="mega-pick-price">${cash(item.price)}</span></span></a>`).join("")}</div></div>`;
    } else if (picksBox) {
      picksBox.innerHTML = "";
    }
  }).catch(() => {
    flyout.querySelector(".mega-flyout-brands")?.replaceChildren();
    flyout.querySelector(".mega-flyout-picks")?.replaceChildren();
  });
}

function activateDept(menu, id, row) {
  if (!id) return;
  /* Two left rows share one department (Automotive / Motorcycles), so
     the active-row highlight must update even when the flyout does not
     need a re-render. */
  menu.querySelectorAll(".mega-row").forEach((item) => {
    const on = item === row;
    item.classList.toggle("active", on);
    item.setAttribute("aria-expanded", String(on));
  });
  if (menu.dataset.active === id) return;
  menu.dataset.active = id;
  renderFlyout(menu, id);
}

function positionMegaMenu(menu) {
  if (!headerContainer) return;
  const nav = headerContainer.querySelector(".market-nav");
  const button = headerContainer.querySelector(".all-categories-btn");
  if (!button) return;
  const btnRect = button.getBoundingClientRect();
  /* Simple header (cart / disableNav): no nav row — anchor under the
     pill in the main row instead. */
  const anchorBottom = nav ? nav.getBoundingClientRect().bottom : btnRect.bottom;
  const top = Math.max(0, Math.round(anchorBottom) + 4);
  menu.style.top = `${top}px`;
  const left = Math.max(8, Math.round(btnRect.left));
  menu.style.left = `${left}px`;
  /* Clamp the right edge inside the viewport (button sits left today, but
     a scrolled/narrow nav could otherwise push the panel off-screen). */
  const overflow = left + menu.offsetWidth - innerWidth + 8;
  if (overflow > 0) menu.style.left = `${Math.max(8, left - overflow)}px`;
  menu.style.height = `${Math.max(280, Math.min(690, innerHeight - top - 12))}px`;
}

function syncCategoriesButton() {
  headerContainer
    ?.querySelector(".all-categories-btn")
    ?.setAttribute("aria-expanded", String(megaOpen));
}

function openMegaMenu(menu, keyboard = false) {
  megaOpen = true;
  /* Loop 2 fix-up (FX2-FE): lazy-load the brands block on first open
     only — see buildMegaMenu. Once per menu element; ensureCatalog
     caches after the first load, so later opens cost nothing. */
  if (!menu.dataset.brandsLoaded) {
    menu.dataset.brandsLoaded = "1";
    fillMegaBrands(menu);
  }
  menu.hidden = false;
  positionMegaMenu(menu);
  syncCategoriesButton();
  const firstRow = menu.querySelector(".mega-row");
  activateDept(menu, firstRow?.dataset.dept, firstRow);
  /* Only steal focus when opened from the keyboard (click detail === 0);
     a mouse click focusing the first row shows a stray focus ring. */
  if (keyboard) firstRow?.focus({ preventScroll: true });
}

function closeMegaMenu(menu, restoreFocus = false) {
  megaOpen = false;
  menu.hidden = true;
  menu.dataset.active = "";
  syncCategoriesButton();
  /* Escape close only: return focus to the button that opened the menu. */
  if (restoreFocus) headerContainer?.querySelector(".all-categories-btn")?.focus({ preventScroll: true });
}

function toggleMegaMenu(menu, keyboard = false) {
  if (megaOpen) closeMegaMenu(menu);
  else openMegaMenu(menu, keyboard);
}

function syncMoreCaret(trigger, open) {
  const caret = trigger.querySelector(".nav-caret");
  if (caret) caret.style.transform = open ? "rotate(180deg)" : "";
}

function openMoreMenu(container, trigger) {
  const dropdown = container.querySelector(".nav-more-menu");
  if (!dropdown || !dropdown.hidden) return;
  const rect = trigger.getBoundingClientRect();
  /* Unhide first: a [hidden] menu measures offsetWidth 0, so the
     left clamp below needs the laid-out width. All of this runs in
     one task, so no frame ever paints the menu at the wrong spot. */
  dropdown.hidden = false;
  dropdown.style.top = `${Math.round(rect.bottom) + 4}px`;
  /* Loop 1 W4: clamp by the menu's REAL width (it sizes to its longest
     label now), not the old fixed 170px — the old `innerWidth - 190`
     let a 220px menu run 30px past the right edge at 1280. */
  dropdown.style.left = `${Math.max(8, Math.min(Math.round(rect.left), innerWidth - dropdown.offsetWidth - 8))}px`;
  trigger.setAttribute("aria-expanded", "true");
  syncMoreCaret(trigger, true);
}

function toggleMoreMenu(container, trigger) {
  const dropdown = container.querySelector(".nav-more-menu");
  if (!dropdown) return;
  if (dropdown.hidden) openMoreMenu(container, trigger);
  else closeMoreMenu(container);
}

function openAccountMenu(container, by) {
  const menu = container.querySelector(".account-menu");
  if (!menu) return;
  if (menu.hidden) {
    menu.hidden = false;
    menu.dataset.openedBy = by || "hover";
  } else if (by === "click") {
    menu.dataset.openedBy = "click";
  }
  container.querySelector(".market-account")?.setAttribute("aria-expanded", "true");
}

function toggleAccountMenu(container, trigger) {
  const menu = container.querySelector(".account-menu");
  if (!menu) return;
  if (menu.hidden) openAccountMenu(container, "click");
  else closeAccountMenu(container);
}

/* Search-by-image panel (H-05): opened by the camera button; the file
   picker only opens from the panel's "Upload a photo" pill. */
function openImagePanel(container) {
  const panel = container.querySelector("#search-image-panel");
  if (panel) panel.hidden = false;
}

/* Small hover panels in the main row (app download, language). */
function toggleHeaderPanel(container, selector, trigger) {
  const panel = container.querySelector(selector);
  if (!panel) return;
  const willOpen = panel.hidden;
  panel.hidden = !willOpen;
  trigger.setAttribute("aria-expanded", String(willOpen));
}

/* Language panel (homepage locale fix 2026-12-06): the panel lives
   inside .market-language-wrap, which on the homepage is an empty
   zero-width grid track — so a click on the utility-bar language
   button used to open the panel ~600px away from the button (and
   72px off-screen left at 390px), floating over the hero. Anchor
   it under the trigger that opened it instead: fixed positioning
   from the trigger's viewport rect, clamped inside the viewport.
   Also the single close path for every opener (click, hover, Esc,
   outside click, Save, scroll/resize): hides the panel, clears the
   inline geometry, and syncs aria-expanded on ALL language
   triggers (utility bar has two). */
function positionLanguagePanel(container, anchor) {
  const panel = container.querySelector(".language-panel");
  if (!panel || !anchor) return;
  const r = anchor.getBoundingClientRect();
  panel.style.visibility = "hidden";
  panel.hidden = false;
  const w = panel.offsetWidth || 290;
  const top = Math.round(r.bottom + 8);
  /* D1-13: right-aligning to the trigger clamped the panel to x=8
     while the English trigger sits at x=189 — visually detached.
     Left-align under the trigger instead (clamp below still keeps
     it inside the viewport for right-side triggers). */
  let left = Math.round(r.left);
  left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
  /* V2 caret: point the panel's ::before caret at the trigger's
     centre (clamped inside the panel) instead of a fixed offset. */
  const caretX = Math.max(16, Math.min(Math.round(r.left + r.width / 2 - left), w - 16));
  panel.style.setProperty("--lp-caret-x", `${caretX}px`);
  panel.style.position = "fixed";
  panel.style.top = `${top}px`;
  panel.style.left = `${left}px`;
  panel.style.right = "auto";
  panel.style.visibility = "";
}
function setLanguagePanel(container, open, anchor, by) {
  const panel = container.querySelector(".language-panel");
  if (!panel) return;
  if (open) {
    positionLanguagePanel(container, anchor);
    if (by) panel.dataset.openedBy = by;
  } else {
    panel.hidden = true;
    panel.style.position = "";
    panel.style.top = "";
    panel.style.left = "";
    panel.style.right = "";
    panel.style.visibility = "";
    panel.style.removeProperty("--lp-caret-x");
    delete panel.dataset.openedBy;
  }
  container.querySelectorAll("[data-header='language']").forEach((t) => t.setAttribute("aria-expanded", String(open)));
}

function closeAccountMenu(container) {
  const menu = container.querySelector(".account-menu");
  if (menu) { menu.hidden = true; delete menu.dataset.openedBy; }
  container
    .querySelector(".market-account")
    ?.setAttribute("aria-expanded", "false");
}

function closeMoreMenu(container) {
  const dropdown = container.querySelector(".nav-more-menu");
  if (dropdown) dropdown.hidden = true;
  const trigger = container.querySelector(".nav-more");
  trigger?.setAttribute("aria-expanded", "false");
  if (trigger) syncMoreCaret(trigger, false);
}

/* ---- Stores (API-only, W2 rewire) ----
   No local fallback: the store registry is the API. fetchStoresList()
   is GET /stores (active stores + live product counts).
   Council Loop 2 (S-FE-3, P1-1): fetchStorePageData() used to page
   the store's WHOLE list (8 pages for 725 products) before the first
   paint — the store page sat on skeleton until all 8 pages landed,
   on top of boot's 8-page global catalogue prefetch (18 API calls /
   load, first content 2.1-3.8s). It now returns after page 1: the
   store header + first products paint immediately.
   Council Loop 3 (FX3-FE-B, P2): pages 2..N no longer fire in the
   background on every store load (7 extra calls for a buyer who may
   never scroll past page 1). The walk is stored in storeRestWalks
   and started on demand by ensureStoreItemsLoaded() — View more /
   store search / paging / sort — pushing into the SAME items array
   and firing the same "nook:store-items-ready" repaint. Counts stay
   honest while partial (storeCountLine: "Showing 100 of 725
   products", without the "loading the rest…" tail until the walk
   actually starts).
   Council Loop 2 (S-FE-3, P1-2): on failure the two cases are now
   told apart. A 404 means the store genuinely doesn't exist ->
   store:null, and the caller may honestly say "Supplier not found".
   Any other failure (network down, 429, 5xx, API back-off) -> a
   load-error sentinel store (_loadError:true) with loadError:true,
   NEVER store:null — the storefront renders a retry state instead
   of claiming an existing supplier doesn't exist. Page 1 is retried
   on a ladder (800ms, then 2500ms) — see below. Errors are never
   cached.
   Council Loop 3 (S-FE-3, P2): the first load of a MISSING store
   misdiagnosed it as a connection failure. Two causes, both in this
   function. (1) When boot's 8-page catalogue walk failed first it
   tripped the API client's 30s back-off, so getApi() returned null
   and this function returned the load-error sentinel WITHOUT EVER
   ASKING the server whether the store exists — a 404 was never
   attempted. The entry now clears the back-off for ONE deliberate
   attempt at the page's primary data (same justification as the
   user-initiated retry in bindStorefrontPage below: one attempt, not
   a storm; a fresh status-0 failure re-trips the back-off via
   noteApiError in the catch, so storm protection is restored
   immediately). (2) The old single 800ms retry lost to a 429 burst
   that outlasted it — the ladder below retries twice, so a burst
   that clears within ~3.3s still reaches the real 404 (or the real
   store) on the FIRST load. A 404 stays final at every step: it is
   never retried, and a failed ladder still reports load-error, never
   not-found. */
/* City is a city, never a street address: some stores carry the full
   address in the city field ("House 2, Road 2, Banani, Dhaka,
   Bangladesh"). Take the last comma segment, dropping a trailing
   country name first — never invented; a value with no commas (or
   nothing left after the drop) is kept as-is. */
const KNOWN_COUNTRIES = new Set([
  "bangladesh",
  "india",
  "pakistan",
  "nepal",
  "bhutan",
  "sri lanka",
  "myanmar",
]);
function cityOnly(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const parts = raw.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length <= 1) return raw;
  if (KNOWN_COUNTRIES.has(parts[parts.length - 1].toLowerCase())) parts.pop();
  return parts.length ? parts[parts.length - 1] : raw;
}
export async function fetchStoresList() {
  const apiFn = getApi();
  if (!apiFn) return { source: "api", ok: false, stores: [] };
  try {
    const page = await apiFn("/api/v1/stores?per_page=100", { auth: false });
    const items = Array.isArray(page) ? page : (page.items ?? []);
    return {
      source: "api",
      ok: true,
      stores: items.map((s) => {
        const store = normalizeApiStore(s);
        store.city = cityOnly(s.city ?? store.city);
        return store;
      }),
    };
  } catch (error) {
    noteApiError(error);
    return { source: "api", ok: false, stores: [] };
  }
}
const storePageCache = new Map();
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/* Council Loop 7 (SFE1, E8-P2): server store search —
   GET /api/v1/stores/:id/products?q=… (BE-2 contract: the endpoint
   already supports q=, total 33 for q=shoe on demo-store, 0 on
   test-mart-bd proving the scoping; the STORE endpoint itself
   silently ignores q=, so the /products sub-endpoint is the only
   correct call). Fetches ALL matching pages (per_page=100, parallel
   after page 1) so the existing client sort / chip / category / brand
   refinements and numbered pagination keep working over the complete
   result set. Module-level cache, same 10s TTL + in-flight promise
   sharing as storePageCache: suite.js paints twice, so
   bindStorefrontPage runs twice per load and each bind schedules its
   own search — without the shared cache the same q= fetch fired
   twice per deep-linked load (measured 2). A failure clears the
   entry so the next demand retries. */
const storeSearchCache = new Map();
/* Council Loop 8 (SFE1, E1-P1): newest query asked for per store.
   A search the buyer has already typed past must not keep fetching
   its remaining pages (q=s alone is ~7 pages of junk once the buyer
   is at "shoe") — the caller drops the stale response anyway. */
const storeSearchLatest = new Map();
function fetchStoreSearchResults(storeId, query) {
  storeSearchLatest.set(storeId, query);
  const key = `${storeId}\n${query}`;
  const cached = storeSearchCache.get(key);
  if (cached) {
    if (cached.data && Date.now() - cached.at < 10_000) return Promise.resolve(cached.data);
    if (cached.promise) return cached.promise;
  }
  const apiFn = getApi();
  if (!apiFn) return Promise.reject(new Error("no api"));
  const fetchSearchPage = (page) =>
    apiFn(
      `/api/v1/stores/${encodeURIComponent(storeId)}/products?q=${encodeURIComponent(query)}&page=${page}&per_page=100`,
      { auth: false },
    );
  const promise = (async () => {
    const first = await fetchSearchPage(1);
    const totalPages = first.total_pages ?? 1;
    const items = [...(first.items ?? []).map(normalizeApiProduct)];
    /* E1-P1: superseded while page 1 was in flight — stop here.
       The partial result is flagged incomplete and never cached, so
       re-typing the same query later fetches the full set. */
    const superseded = storeSearchLatest.get(storeId) !== query;
    if (totalPages > 1 && !superseded) {
      const rest = await Promise.all(
        Array.from({ length: totalPages - 1 }, (_, i) => fetchSearchPage(i + 2)),
      );
      for (const page of rest) items.push(...(page.items ?? []).map(normalizeApiProduct));
    }
    return { items, total: first.total ?? items.length, totalPages, complete: !superseded || totalPages <= 1 };
  })();
  if (storeSearchCache.size > 20) storeSearchCache.clear();
  storeSearchCache.set(key, { at: Date.now(), promise });
  promise.then((data) => {
    if (data.complete) storeSearchCache.set(key, { at: Date.now(), data });
    else storeSearchCache.delete(key);
  }).catch(() => storeSearchCache.delete(key));
  return promise;
}
/* Council Loop 3 (FX3-FE-B, P2): on-demand store-catalogue walk.
   fetchStorePageData() records pages 2..N here instead of firing
   them — one entry per store: the page-1 items array the walk pushes
   into, the result object whose loadedAll flips when it lands, and
   the starter closure. bindStorefrontPage() reads the state (to
   render the remote View-more button and honest count lines) and
   starts the walk when the buyer asks for more catalogue. */
const storeRestWalks = new Map();
export function storeRestState(storeId) {
  const walk = storeRestWalks.get(storeId);
  if (!walk) return { hasMore: false, loading: false };
  return { hasMore: !walk.result.loadedAll, loading: walk.started && !walk.result.loadedAll };
}
export function ensureStoreItemsLoaded(storeId) {
  const walk = storeRestWalks.get(storeId);
  if (!walk || walk.started || walk.result.loadedAll) return false;
  walk.started = true;
  void walk.loadRest();
  return true;
}
function loadErrorStore(storeId) {
  return {
    id: storeId,
    slug: storeId,
    name: storeId,
    city: "",
    focus: "",
    categories: [],
    reply: "",
    initial: "?",
    rating: null,
    followers: 0,
    product_count: 0,
    _loadError: true,
  };
}
export async function fetchStorePageData(storeId, opts = {}) {
  /* Council Loop 5 (SFE1, E7-P2-2): the store page fires
     GET /api/v1/stores/null → 404, twice per load. The literal "null"
     is a missing id (suite.js storePage() passes p.get("id") — a
     ?view=store&slug=… link has no id param, so it stringifies to
     "null"). Never send that request: a missing/blank/"null" id is a
     not-found, same shape as the API 404 below, so the caller falls
     back to its local merchant exactly as it does today. (The real
     fix for slug links — p.get("id") || p.get("slug") — is a one-liner
     in suite.js:3413, FE-2.) */
  if (
    storeId === null ||
    storeId === undefined ||
    String(storeId).trim() === "" ||
    String(storeId) === "null" ||
    String(storeId) === "undefined"
  ) {
    return { source: "api", ok: false, store: null, items: [], notFound: true };
  }
  /* Council Loop 3 (S-FE-3, P2): never declare a load error without
     asking the server once. A null apiFn means the 30s back-off is
     active (usually tripped by boot's catalogue walk failing first);
     returning the sentinel here misdiagnosed a genuinely-missing
     store as a connection failure. Clear it for one deliberate
     attempt — a fresh status-0 failure re-trips it below. */
  let apiFn = getApi();
  if (!apiFn) {
    clearApiBackoff();
    apiFn = getApi();
  }
  if (!apiFn)
    return { source: "api", ok: false, store: loadErrorStore(storeId), items: [], loadError: true };
  if (opts.force) storePageCache.delete(storeId);
  const cached = storePageCache.get(storeId);
  if (cached) {
    if (cached.data && Date.now() - cached.at < 10_000) return cached.data;
    if (cached.promise) return cached.promise;
  }
  const fetchFirstPage = async () => {
    /* Council Loop 3 (S-FE-3, P2): retry transient failures on a
       ladder — 800ms, then 2500ms (worst case ~3.3s, only while every
       attempt fails). A 404 is final and is never retried; the last
       transient error is what the caller reports. */
    const pageUrl = `/api/v1/stores/${encodeURIComponent(storeId)}?page=1&per_page=100`;
    let lastError;
    for (const delay of [0, 800, 2500]) {
      if (delay) await sleepMs(delay);
      try {
        return await apiFn(pageUrl, { auth: false });
      } catch (error) {
        if (error?.status === 404) throw error;
        lastError = error;
      }
    }
    throw lastError;
  };
  const promise = (async () => {
    const first = await fetchFirstPage();
    let store = {
      ...normalizeApiStore(first),
      description: first.description ?? "",
    };
    store.city = cityOnly(first.city ?? store.city);
    const items = [...(first.products?.items ?? []).map(normalizeApiProduct)];
    const totalPages = first.products?.total_pages ?? 1;
    const total = first.products?.total ?? items.length;
    const result = { source: "api", ok: true, store, items, total, totalPages, loadedAll: totalPages <= 1 };
    if (totalPages > 1) {
      /* Pages 2..N load ON DEMAND into the same items array (same
         order as before — only WHEN they arrive changes), then the
         storefront repaints. The walk is recorded here and started by
         ensureStoreItemsLoaded() when the buyer asks for more
         catalogue (View more / store search / paging / sort). A walk
         failure leaves the page-1 items in place with the honest
         partial count, and clears `started` so the next demand
         retries instead of stranding the store at page 1. */
      const loadRest = async () => {
        try {
          const rest = await Promise.all(
            Array.from({ length: totalPages - 1 }, (_, i) =>
              apiFn(
                `/api/v1/stores/${encodeURIComponent(storeId)}?page=${i + 2}&per_page=100`,
                { auth: false },
              ),
            ),
          );
          for (const page of rest)
            items.push(...(page.products?.items ?? []).map(normalizeApiProduct));
          result.loadedAll = true;
          try {
            window.dispatchEvent(
              new CustomEvent("nook:store-items-ready", { detail: { storeId } }),
            );
          } catch {}
        } catch (error) {
          const walk = storeRestWalks.get(storeId);
          if (walk) walk.started = false;
          noteApiError(error);
        }
      };
      storeRestWalks.set(storeId, { totalPages, items, result, started: false, loadRest });
      if (storeRestWalks.size > 20) {
        const oldest = storeRestWalks.keys().next().value;
        if (oldest !== storeId) storeRestWalks.delete(oldest);
      }
    }
    return result;
  })();
  if (storePageCache.size > 20) storePageCache.clear();
  storePageCache.set(storeId, { at: Date.now(), promise });
  try {
    const data = await promise;
    storePageCache.set(storeId, { at: Date.now(), data });
    return data;
  } catch (error) {
    noteApiError(error);
    if (error?.status === 404) {
      /* Council Loop 7 (SFE1, E8-P3): a 404 is final — cache the
         not-found for the same 10s TTL as a hit, so the second boot
         paint reuses it instead of issuing an identical GET. The old
         delete() here is why the store-404 fetched the endpoint twice
         per load (suite.js paints twice; each paint re-ran the fetch
         because the cache had been cleared). Transient failures still
         delete the entry below, so a retry re-attempts; force:true
         still bypasses via the delete above. */
      const notFound = { source: "api", ok: false, store: null, items: [], notFound: true };
      storePageCache.set(storeId, { at: Date.now(), data: notFound });
      return notFound;
    }
    storePageCache.delete(storeId);
    return { source: "api", ok: false, store: loadErrorStore(storeId), items: [], loadError: true };
  }
}

