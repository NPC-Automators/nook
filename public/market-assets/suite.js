import { available, ratingFor, stockFor, salesFor, findResults, searchState, subResultCounts } from "./discovery.js";
import { icons } from "./icons.js";
import { label as local, t } from "./store-language.js";
import { storefrontHeader, bindStorefrontHeader, deliveryCity, deliveryCities, storefrontPageHTML, bindStorefrontPage } from "./storefront.js";
import { departments, departmentMap } from "./taxonomy.js";
import {
  stores,
  storeFor,
  byId,
  products,
  productImage,
  url,
  home,
  cash,
  esc,
  categoryName,
  image,
  read,
  write,
  recordId,
  reviews,
  reviewsFor,
  questionsFor,
  variantsFor,
  cartItem,
  cartVariant,
  validCartKey,
  cartKey,
  quoteStatus,
  updateQuote,
  returnStatus,
  bulkUnitPrice,
  normalizePromoCode,
  promoFor,
  sellerDiscountValid,
  qtyCap,
  cartProductTotal,
  activeBundle,
  bundleUnlockLine,
  superDealBadge,
  bundleTag,
  promoTags,
  effectiveUnitPrice,
  NOOK10_CAP,
  SALE_END,
  isSaleLive,
  maxDiscount,
} from "./suite-data.js";
import { sellerPage, sellerRegisterPage, sellerEvent, sellerSubmit } from "./seller.js";

const $ = (id) => document.getElementById(id);
const main = $("suite-main"),
  dialog = $("suite-dialog");
const p = new URLSearchParams(location.search),
  view = p.get("view") || "categories";
const item = byId.get(p.get("id"));
/* Phase 4 — also resolve stores created by the Seller Center registration
   flow (nook-market-seller-registered-stores; record shape from seller.js:
   { id: slug, name, slug, city, focus, categories, since, reply, initial,
   type }). Their shape matches the static stores, so storefrontPageHTML
   renders the minimal storefront; they have no listings yet, so the grid
   starts empty until the seller publishes products. */
const merchant = stores.find((store) => store.id === p.get("id"))
  ?? read("seller-registered-stores", []).find(
    (store) => store.id === p.get("id") || store.slug === p.get("id"),
  );
let selectedSuppliers = new Set(read("compared-suppliers", [])
  .filter((id) => stores.some((store) => store.id === id)).slice(0, 3));
/* F2-01/F3-01: cart load re-clamps every saved line to qtyCap() and to the
   cross-variant total — a qty that became over-stock (or over the
   per-shopper cap) is dropped/clamped instead of loading as-is. */
let cart = (() => {
  const out = {};
  const held = new Map();
  for (const [id, n] of Object.entries(read("cart", {}))) {
    if (!validCartKey(id) || !Number.isInteger(n) || n <= 0) continue;
    const it = cartItem(id);
    const cap = qtyCap(it);
    const already = held.get(it.id) ?? 0;
    const q = Math.max(0, Math.min(n, cap - already));
    held.set(it.id, already + q);
    if (q > 0) out[id] = q;
  }
  return out;
})();
let saved = new Set(read("saved", []).filter((id) => byId.has(id)));
let compared = new Set(
  read("compare", [])
    .filter((id) => byId.has(id))
    .slice(0, 4),
);
function couponValue(total, entries = []) {
  return appliedDiscount(total, entries);
}

/* ---- Phase 3C commerce helpers ---- */
const FREE_SHIP_THRESHOLD = 1500;
const STORE_COUPONS = {
  urban: { code: "URBAN5", percent: 5, min: 1000, source: "Urban Thread Co." },
  forma: { code: "FORMA8", percent: 8, min: 1500, source: "Forma Supply" },
  common: { code: "COMMON5", percent: 5, min: 1000, source: "Common Goods Studio" },
};
let shipOption = read("ship-option", "standard");
let useCoins = read("use-coins", false);
/* Drop codes that no longer exist (e.g. a seller discount switched off) so a
   stale code can't occupy one of the 3 stack slots while discounting ৳0. */
let appliedCoupons = read("applied-coupons", []).filter(
  (c) => typeof c === "string" && Object.hasOwn(allCoupons(), c),
);
const knownStoreIds = () => new Set([
  ...stores.map((s) => s.id),
  ...read("seller-registered-stores", []).map((s) => s.id ?? s.slug),
]);
const storedFollowed = read("followed-stores", []);
let followedStores = new Set(storedFollowed.filter((id) => knownStoreIds().has(id)));
if (followedStores.size !== storedFollowed.length)
  write("followed-stores", [...followedStores]);
let saveLater = read("save-later", []).filter((k) => validCartKey(k));

function hashStr(s) {
  let h = 0;
  for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}
// Demo store reputation, stable per store (no live data exists).
function storeStats(store) {
  const h = hashStr(store.id);
  return { feedback: 82 + (h % 17), followers: 120 + (h % 2300) };
}
function storeRating(store) {
  return (storeStats(store).feedback / 20).toFixed(1);
}
function fmtDay(d) {
  /* Dhaka calendar day: delivery dates must not depend on the server's
     local timezone (the old code used VM-local dates). */
  return d.toLocaleDateString("en-US", { month: "short", day: "2-digit", timeZone: "Asia/Dhaka" });
}
/* F3-11: order history shows year + time (fmtDay stays month/day only —
   delivery ranges must not gain a time). */
function fmtOrderDate(d) {
  return d.toLocaleString("en-US", { month: "short", day: "2-digit", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "Asia/Dhaka" });
}
function deliveryRange(city) {
  const base = city === "Dhaka" ? 3 : 5;
  const start = new Date(Date.now() + base * 864e5);
  const end = new Date(Date.now() + (base + 2) * 864e5);
  return { start: fmtDay(start), end: fmtDay(end), label: fmtDay(start) + " - " + fmtDay(end) };
}
function shipOptionsFor(city, entry) {
  const std = shipping(city);
  const range = deliveryRange(city);
  const fast = new Date(Date.now() + 864e5);
  const fastEnd = new Date(Date.now() + 2 * 864e5);
  const slow = new Date(Date.now() + 6 * 864e5);
  const slowEnd = new Date(Date.now() + 9 * 864e5);
  /* A free-shipping item ships free on Standard; Express is a paid upgrade
     (the ৳90 uplift only) and Economy is cheaper than Standard, so free. */
  const freeItem = Boolean(entry?.freeShipping);
  return [
    { id: "standard", name: "Standard delivery", fee: freeItem ? 0 : std, eta: city === "Dhaka" ? "3–5 days" : "5–7 days", range: range.label },
    { id: "express", name: "Express delivery", fee: freeItem ? 90 : std + 90, eta: "1–2 days", range: fmtDay(fast) + " - " + fmtDay(fastEnd) },
    { id: "economy", name: "Economy delivery", fee: freeItem ? 0 : city === "Dhaka" ? 40 : 80, eta: "6–9 days", range: fmtDay(slow) + " - " + fmtDay(slowEnd) },
  ];
}
/* Fee for one shipping option on a whole cart. Standard is free when every
   item ships free OR the subtotal reaches the free-shipping threshold
   (the cart bar promises this — the old code never applied it). Express is
   a ৳90 upgrade over free Standard; Economy is free when Standard is. */
function shipFeeFor(option, city, entries) {
  const std = shipping(city);
  const allFree = entries.length > 0 && entries.every(([key]) => cartItem(key)?.freeShipping);
  const freeStandard = allFree || subtotal(entries) >= FREE_SHIP_THRESHOLD;
  if (option === "express") return freeStandard ? 90 : std + 90;
  if (option === "economy") return freeStandard ? 0 : city === "Dhaka" ? 40 : 80;
  return freeStandard ? 0 : std;
}
function checkoutShipFee(city, entries) {
  return shipFeeFor(shipOption, city, entries);
}
/* Checkout-form option list: fees from shipFeeFor so the radio labels match
   the fee actually charged (shipOptionsFor only knows one item). */
function checkoutShipOptions(city, entries) {
  return shipOptionsFor(city, entries.length === 1 ? cartItem(entries[0][0]) : null)
    .map((o) => ({ ...o, fee: shipFeeFor(o.id, city, entries) }));
}
/* Coins: 100 coins = ৳10 off, at most half the subtotal. */
function coinsData() {
  return read("coins", { balance: 0, lastCheckin: "", lastVisit: "", history: [] });
}
function addCoins(amount, labelText) {
  const d = coinsData();
  d.balance = (d.balance || 0) + amount;
  d.history = [{ label: labelText, amount, at: todayStr() }, ...(d.history || [])].slice(0, 20);
  write("coins", d);
  return d.balance;
}
function coinsDiscount(sub) {
  if (!useCoins) return 0;
  /* F3-02: floored at 0 on both the result and the input — a negative
     remainder (full-subtotal coupon stack + Choice bonus) used to return
     a negative discount that inflated the total. */
  return Math.max(0, Math.min(Math.floor((coinsData().balance || 0) / 100) * 10, Math.floor(Math.max(0, sub) * 0.5)));
}
/* Choice bonus: 1% off Choice items when paying with coins (balance ≥ 100).
   This makes the "Pay with coins at checkout" note on Choice cards real. It is
   a bonus, not spend — it never deducts from the balance — so the spend
   conversion (100 coins = ৳10) in the checkout submit handler stays exact. */
function choiceBonus(entries) {
  if (!useCoins || (coinsData().balance || 0) < 100) return 0;
  return entries.reduce((total, [key, qty]) => {
    const entry = cartItem(key);
    return total + (entry?.choice ? Math.floor((effectiveUnitPrice(entry, qty) * qty) / 100) : 0);
  }, 0);
}
/* Dhaka calendar day (UTC+6): check-in / daily-visit limits follow the
   shopper's day, not the UTC day (00:00 UTC is 06:00 in Dhaka, so a UTC date
   let one check-in slip in twice per Dhaka day). */
function todayStr() {
  return new Date(Date.now() + 6 * 3600e3).toISOString().slice(0, 10);
}
function dailyVisitAward() {
  const d = coinsData();
  if (d.lastVisit !== todayStr()) {
    d.lastVisit = todayStr();
    write("coins", d);
    addCoins(10, "Daily visit");
  }
}
/* Coupons: NOOK10 + per-product coupons + per-store coupons + seller discounts. */
function allCoupons() {
  const map = { NOOK10: { code: "NOOK10", percent: 10, off: 0, min: 0, cap: NOOK10_CAP, source: "Nook welcome offer" } };
  for (const x of products)
    if (x.coupon)
      /* Percent coupons carry a baked flat `off` (10% of that product's own
         price) in the data; at checkout a percent code must pay its percent
         of the subtotal, so the flat value is forced to 0 here (and in the
         hero tiles). Flat-only coupons keep their off. Scope: a product
         coupon only discounts a cart holding that product. */
      map[x.coupon.code] = { ...x.coupon, off: x.coupon.percent ? 0 : x.coupon.off ?? 0, source: x.name, product: x.id };
  for (const [storeId, s] of Object.entries(STORE_COUPONS)) map[s.code] = { ...s, off: 0, source: s.source + " store coupon", store: storeId };
  for (const r of read("seller-discounts", []))
    /* F3-09: scoped to the store that created the code (r.store, written
       by Seller Center); legacy records without one fall back to the
       currently active store. F4-02: expired / over-limit codes never
       enter the map, so they can't be applied or stack. */
    if (sellerDiscountValid(r)) map[normalizePromoCode(r.f0)] = { code: normalizePromoCode(r.f0), percent: Number(r.f1), off: 0, min: Number(r.f2 || 0), cap: Infinity, source: "Seller discount", store: r.store ?? read("seller-active-store", "urban") };
  return map;
}
function couponDiscountFor(code, sub, entries = []) {
  const c = allCoupons()[code];
  if (!c || sub < (c.min || 0)) return 0;
  /* Scope: a product coupon needs that product in the cart; a store coupon
     needs an item from that store. An unscoped code used to discount any cart. */
  if (c.product && !entries.some(([key]) => cartItem(key)?.id === c.product)) return 0;
  if (c.store && !entries.some(([key]) => storeFor(cartItem(key))?.id === c.store)) return 0;
  if (c.off) return Math.min(c.off, sub);
  return Math.min(c.cap ?? Infinity, Math.floor((sub * (c.percent || 0)) / 100));
}
function appliedDiscount(sub, entries = []) {
  /* Stacked coupons can never take more than the subtotal: without the cap
     three flat codes drove the order total negative. */
  return Math.min(sub, appliedCoupons.reduce((total, code) => total + couponDiscountFor(code, sub, entries), 0));
}
/* F3-06: shared coupon validation for both apply paths (wallet "Apply"
   and the checkout promo form). Returns "" when the code pays, otherwise
   the reason it must be refused — never add a ৳0 code. */
function couponRefusal(code, sub, entries = []) {
  const c = allCoupons()[code];
  if (!c) return code + " is no longer available.";
  if (sub < (c.min || 0)) return "This code requires a subtotal of " + cash(c.min) + ".";
  if (couponDiscountFor(code, sub, entries) === 0) return code + " doesn't apply to this cart.";
  return "";
}
/* F4-02: a checkout that actually discounts with a seller code consumes
   one use of it (used < limit is enforced by sellerDiscountValid()). */
function bumpSellerCouponUsage(codes, sub, entries = []) {
  const discounts = read("seller-discounts", []);
  let changed = false;
  for (const code of codes) {
    if (couponDiscountFor(code, sub, entries) <= 0) continue;
    const rec = discounts.find((r) => normalizePromoCode(r.f0) === code);
    if (!rec) continue;
    rec.used = (Number(rec.used) || 0) + 1;
    changed = true;
  }
  if (changed) write("seller-discounts", discounts);
}
function clippedCoupons() {
  return read("clipped-coupons", []);
}
function clipBtn(code) {
  return clippedCoupons().includes(code)
    ? `<span class="muted clipped-mark">Clipped ✓</span>`
    : `<button type="button" class="quiet" data-do="clip-coupon" data-value="${esc(code)}">Clip</button>`;
}
function pdpCoupons(entry) {
  /* Percent first: a percent coupon's `off` is a baked flat value from its
     own product's price, not what checkout pays; "off orders over ৳0" was
     shown whenever min was 0 — say "on any order" instead. */
  const dealText = (c) => `${c.percent ? c.percent + "% off" : cash(c.off || 0) + " off"}${c.min ? " orders over " + cash(c.min) : " on any order"}`;
  const lines = [];
  if (entry.coupon)
    lines.push(`<p class="pdp-coupon">Store coupon: <strong>${esc(entry.coupon.code)}</strong> — ${dealText(entry.coupon)} ${clipBtn(entry.coupon.code)}</p>`);
  const sc = STORE_COUPONS[storeFor(entry).id];
  if (sc && !(entry.coupon && entry.coupon.code === sc.code))
    lines.push(`<p class="pdp-coupon">Store coupon: <strong>${esc(sc.code)}</strong> — ${dealText(sc)} ${clipBtn(sc.code)}</p>`);
  /* A registered store's own active seller discount has no STORE_COUPONS
     entry — surface it here so its PDP shows a coupon line like the
     built-in stores do (checkout already honours the code). */
  if (!sc && storeFor(entry).id === read("seller-active-store", "urban")) {
    const sellerCoupon = read("seller-discounts", []).find((r) => r.active && r.scope === "Store coupon");
    if (sellerCoupon)
      lines.push(`<p class="pdp-coupon">Store coupon: <strong>${esc(normalizePromoCode(sellerCoupon.f0))}</strong> — ${dealText({ percent: Number(sellerCoupon.f1), min: Number(sellerCoupon.f2 || 0) })} ${clipBtn(normalizePromoCode(sellerCoupon.f0))}</p>`);
  }
  return lines.join("");
}
/* "Ad" = the active seller store has a live marketing campaign
   in Seller Center (nook-market-seller-marketing); its listings are promoted. */
function isPromoted(entry) {
  return read("seller-marketing", []).length > 0 && storeFor(entry).id === read("seller-active-store", "urban");
}
function topSellersIn(category) {
  return products
    .filter((x) => x.category === category)
    .sort((a, b) => salesFor(b) - salesFor(a));
}
/* One definition of "Top selling" / "Best price" everywhere: the same
   top-10-overall and cheapest-per-category sets market.js uses on the
   homepage. (The old per-category top-3 labelled 71% of the catalogue
   "Top selling"; the old cheapest-per-sub hid the label from products
   whose sub has a single item.) */
const topSellingIds = new Set(
  [...products].sort((a, b) => salesFor(b) - salesFor(a)).slice(0, 10).map((x) => x.id),
);
const bestPriceIds = new Set(
  Object.values(
    products.reduce((acc, item) => {
      if (!acc[item.category] || item.price < acc[item.category].price) acc[item.category] = item;
      return acc;
    }, {}),
  ).map((item) => item.id),
);
function isTopSelling(entry) {
  return topSellingIds.has(entry.id);
}
function isBestPrice(entry) {
  return bestPriceIds.has(entry.id);
}
function saveLine(entry) {
  const save = (entry.original || entry.price) - entry.price;
  if (save <= 0) return "";
  const pct = entry.discount || Math.round((save / entry.original) * 100);
  return `Save ${cash(save)} (~${pct}% off)`;
}
function deliveryLine() {
  return `Delivery: ${deliveryRange(deliveryCity()).label}`;
}
function richCard(entry) {
  const save = (entry.original || entry.price) - entry.price;
  const sold = salesFor(entry);
  return `<article class="rich-card"><a href="${url("product", { id: entry.id })}"><div class="rich-image">${productImage(entry, entry.name, 'loading="lazy"')}${isPromoted(entry) ? `<span class="ad-label">Ad</span>` : ""}${entry.choice ? `<span class="choice-label">Choice</span>` : ""}</div><div class="rich-copy"><h3>${esc(entry.name)}</h3><div class="rich-badges">${superDealBadge(entry)}${isTopSelling(entry) ? `<span class="mini-label">Top selling</span>` : ""}${isBestPrice(entry) ? `<span class="mini-label">Best price</span>` : ""}</div><p class="rich-price"><span class="money${entry.discount ? " sale" : ""}">${cash(entry.price)}</span>${entry.discount ? ` <s>${cash(entry.original)}</s> <span class="discount-pct">-${entry.discount}%</span>` : ""}</p><p class="rich-meta"><span class="stars">${stars(ratingFor(entry))}</span> ${ratingFor(entry).toFixed(1)} · ${sold ? sold.toLocaleString() + " sold" : "New listing"}</p>${save > 0 ? `<p class="save-line">Save ${cash(save)}${entry.discount ? ` · ${entry.discount}% off` : ""}</p>` : ""}${entry.choice ? `<p class="coins-note">Pay with coins at checkout</p>` : ""}<p class="muted">${deliveryLine()}${entry.freeShipping ? " · Free shipping" : ""}</p></div></a><button type="button" class="quiet rich-add" data-do="add-quick" data-value="${esc(entry.id)}">Add to cart</button></article>`;
}
function protectionBox() {
  return `<aside class="surface pad protection-box"><h2>Buyer Protection</h2><p class="muted">Full refund if your order doesn’t arrive or isn’t as described. Demo only — no live payment is taken on Nook.</p>${link("Read buyer protection", url("protection"), "quiet")}</aside>`;
}

let chosen = "",
  amount = 1,
  buyMode = "retail",
  reviewFilter = "all";
let previousFocus, toastTimer;
/* Stars that match the numeric rating (cards used to show a fixed ★★★★★). */
const stars = (rating) => {
  const filled = Math.max(0, Math.min(5, Math.round(rating)));
  return "★".repeat(filled) + "☆".repeat(5 - filled);
};
const ico = (name) =>
  icons[name]
    ? `<span class="glyph" style="--icon:url('${icons[name]}')" aria-hidden="true"></span>`
    : "";
const link = (label, path, style = "") =>
  `<a class="${style}" href="${path}">${esc(local(label))}</a>`;
const button = (label, action, value = "", style = "quiet") =>
  `<button type="button" class="${style}" data-do="${action}" data-value="${esc(value)}">${esc(local(label))}</button>`;
const actionLink = (label, path) => link(label, path, "solid");
const badge = (label, style = "") =>
  `<span class="suite-badge ${style}">${esc(label)}</span>`;
const money = (value) => `<span class="money">${cash(value)}</span>`;
const cartCount = () =>
  Object.values(cart).reduce((total, qty) => total + qty, 0);
const sharedHeader = $("suite-header");
function paintHeader() {
  storefrontHeader(sharedHeader, { count: cartCount() });
}
bindStorefrontHeader(sharedHeader, (city) => {
  if ($("ship-city")) {
    $("ship-city").textContent = local(city);
    $("shipping-estimate").textContent = deliveryText(city);
  }
  if ($("checkout-city")) {
    $("checkout-city").value = city;
    refreshCheckoutTotal();
  }
});
const crumb = (...parts) =>
  `<nav class="crumb" aria-label="Breadcrumb">${link("Home", "/")}${parts.map((part) => `<span aria-hidden="true">›</span>${Array.isArray(part) ? link(...part) : `<span>${esc(part)}</span>`}`).join("")}</nav>`;
function heading(title, copy = "", extra = "") {
  return `<div class="suite-heading"><div><h1>${esc(local(title))}</h1>${copy ? `<p>${esc(local(copy))}</p>` : ""}</div>${extra}</div>`;
}
function empty(title, note, cta = "") {
  return `<div class="surface empty-suite"><h2>${esc(local(title))}</h2><p>${esc(local(note))}</p>${cta}</div>`;
}
function card(entry, wholesale = false, wishlist = false) {
  return `<article class="mini-card"><a href="${url("product", { id: entry.id, ...(wholesale ? { mode: "bulk" } : {}) })}"><div class="mini-image">${productImage(entry, "", 'loading="lazy"')}</div><div class="mini-copy"><small>${esc(categoryName(entry))}</small><h3>${esc(entry.name)}</h3>${superDealBadge(entry)}${wholesale ? `${money(bulkUnitPrice(entry, 50))}<small> / unit · MOQ 20</small>` : `<span class="money${entry.discount ? " sale" : ""}">${cash(entry.price)}</span> ${entry.discount ? `<s>${cash(entry.original)}</s>` : ""}`}</div></a>${wishlist ? `<div class="pdp-shortcuts wishlist-actions"><button type="button" class="quiet" data-do="add-quick" data-value="${esc(entry.id)}">Add to cart</button><button type="button" class="quiet" data-do="unsave" data-value="${esc(entry.id)}">Remove</button></div>` : ""}</article>`;
}
function tiles(entries, wholesale = false, wishlist = false) {
  return `<div class="suite-grid">${entries.map((entry) => card(entry, wholesale, wishlist)).join("")}</div>`;
}
function notify(message) {
  const toast = $("suite-toast");
  toast.textContent = message;
  toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("visible"), 2400);
}
function modal(title, content) {
  previousFocus = document.activeElement;
  $("modal-title").textContent = title;
  $("modal-content").innerHTML = content;
  if (!dialog.open) dialog.showModal();
}
dialog.addEventListener("close", () => {
  if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
});
dialog.addEventListener("click", (event) => {
  if (event.target === dialog) dialog.close();
});
const field = (label, name, attrs = "") =>
  `<label>${local(label)}<input name="${name}" ${attrs}></label>`;
const note = (text) => `<p class="demo-note">${esc(local(text))}</p>`;
function categoriesPage() {
  return (
    crumb("All categories") +
    heading("All categories", "Explore departments and their subcategories.") +
    (isSaleLive() ? `<div class="bf-banner"><strong>Black Friday</strong><span>Up to ${maxDiscount()}% off — deals end ${SALE_END.label}</span>${actionLink("Shop deals", "/?department=deals#catalogue")}</div>` : "") +
    `<label class="directory-search"><span>Find a category</span><input type="search" id="department-search" placeholder="Try electronics, fashion, or home"></label><p id="directory-count" class="muted" role="status"></p><div class="directory-grid" id="departments">${departmentCards("")}</div>`
  );
}
function departmentCards(query) {
  const q = query.trim().toLowerCase();
  const subCounts = subResultCounts(products, storeFor);
  const matches = departments.filter(([, label, sub]) =>
    `${label} ${sub}`.toLowerCase().includes(q),
  );
  if (!matches.length)
    return empty(
      "No matching departments",
      "Try a broader term, such as home or fashion.",
    );
  return matches
    .map(([id, label, sub]) => {
      const count = products.filter(
        (product) => product.category === id,
      ).length;
      return `<section class="surface department-card"><header><h2>${link(label, url("department", { id }))}</h2><small>${count ? count + " demo items" : "Browse department"}</small></header><div>${sub
        .split("|")
        /* Empty subcategories are genuine catalogue gaps — don't link to a
           "0 results" dead end (149 of 256 subs are empty). */
        .filter((child) => (subCounts.get(`${id}|${child}`) ?? 0) > 0)
        .map((child) => link(child, url("search", { department: id, sub: child })))
        .join("")}</div></section>`;
    })
    .join("");
}
function productPage() {
  if (!item || item.published === false)
    return (
      crumb("Product") +
      empty(
        "Product not found",
        "Browse the catalogue to find another item.",
        actionLink("Browse products", "/"),
      )
    );
  const store = storeFor(item);
  write(
    "recent",
    [item.id, ...read("recent", []).filter((id) => id !== item.id)].slice(
      0,
      12,
    ),
  );
  const variants = variantsFor(item);
  chosen = variants[0];
  buyMode = p.get("mode") === "bulk" ? "bulk" : "retail";
  amount = buyMode === "bulk" ? 20 : 1;
  /* The two rails used to draw from the same pool, so "Customers also
     viewed" repeated the first rail's products. */
  const alsoLike = products.filter((other) => other.category === item.category && other.id !== item.id).slice(0, 6);
  const alsoViewed = topSellersIn(item.category).filter((other) => other.id !== item.id && !alsoLike.some((x) => x.id === other.id)).slice(0, 6);
  return (
    crumb([categoryName(item), home(item.category)], item.name) +
    `
  <div class="pdp">
    <div class="pdp-media">
      ${image(item) ? `<div class="pdp-thumbs" aria-label="Product gallery"><button type="button" class="pdp-thumb" data-do="gallery" data-value="0" aria-label="Product image 1 of 1 — ${esc(item.name)}" aria-pressed="true">${productImage(item, "")}</button>${item.video ? `<button type="button" class="pdp-thumb pdp-thumb-video" data-do="gallery" data-value="video" aria-label="Product video" aria-pressed="false"><span class="video-thumb-label">▶ Video</span></button>` : ""}</div>
      <div id="pdp-main-media">${mainMediaHTML(item)}</div>` : `<div class="pdp-photo pdp-no-photo">${productImage(item)}</div>`}
    </div>
    <div class="pdp-info">
      <div class="meta-row">${badge(categoryName(item))}${link(store.name, url("store", { id: store.id }))}</div>
      <h1>${esc(item.name)}</h1>
      <div class="review-link">${item.seller && typeof item.rating !== "number" ? `<a href="#product-tabs" data-do="product-tab" data-value="reviews">${local("Customer reviews")}</a>` : `<span class="stars" aria-label="${ratingFor(item).toFixed(1)} out of 5 stars">${stars(ratingFor(item))}</span><strong>${ratingFor(item).toFixed(1)}</strong><a href="#product-tabs" data-do="product-tab" data-value="reviews">${reviewsFor(item).length} sample review${reviewsFor(item).length === 1 ? "" : "s"}${typeof item.reviews === "number" && item.reviews > reviewsFor(item).length ? ` · ${item.reviews} total` : ""}</a>`}<span class="muted">· SKU ${esc(item.id.toUpperCase())}</span></div>
      <div class="pdp-price"><span class="money${item.discount ? " sale" : ""}">${cash(item.price)}</span> ${item.discount ? `<s>${cash(item.original)}</s> ${badge(item.discount + "% off", "red")}` : ""}</div>
      ${saveLine(item) ? `<p class="save-line big">${saveLine(item)}</p>` : ""}
      ${promoTags(item)}
      ${pdpCoupons(item)}
      <div class="pdp-divider"></div>
      <p class="choice-heading">${local(variants.length > 1 ? "Size" : "Variant")} <strong id="selected-variant">${esc(chosen)}</strong></p>
      <div class="variant-row" aria-label="Product variants">${variants.map((variant, i) => `<button class="variant" type="button" data-do="variant" data-value="${esc(variant)}" aria-pressed="${i === 0}">${esc(variant)}</button>`).join("")}</div>
      <p class="choice-heading">${local("Product details")}</p>
      <p class="muted">${item.description ? esc(item.description) : local("Compare delivery, returns and bulk options.")}</p>
      <div class="pdp-shortcuts">${button("See specifications", "product-tab", "specs")}${button("Ask a question", "question")}${button(saved.has(item.id) ? "Saved to wishlist" : "Save to wishlist", "save", item.id)}${button(compared.has(item.id) ? "Remove from comparison" : "Compare product", "compare", item.id)}${button("Copy product link", "share")}</div>
    </div>
    <aside class="surface buy-box" aria-label="${local("Purchase options")}">
      <div class="choice-toggle">${["retail", "bulk"].map((mode) => `<button type="button" data-do="buy-mode" data-value="${mode}" aria-pressed="${mode === buyMode}">${local(mode === "bulk" ? "Wholesale" : "Retail")}</button>`).join("")}</div>
      <div id="buy-content">${buyContent()}</div>
      <div class="buy-service"><strong>${local("Delivery to")} <span id="ship-city">${esc(local(deliveryCity()))}</span></strong>${button("Change", "delivery")}<small id="shipping-estimate">${esc(deliveryText(deliveryCity()))}</small></div>
      <div class="buy-service"><strong>${local("Returns & buyer protection")}</strong>${link("View policy", url("protection"))}<small>${local("View applicable terms before placing a demo order.")}</small></div>
      <div class="buy-service"><strong>${t("Sold by", "বিক্রেতা")} ${link(store.name, url("store", { id: store.id }))}</strong>${button("Contact", "message", store.id)}<small>${t("Ships from", "পাঠানো হবে")} ${esc(store.city)}</small></div>
    </aside>
  </div>
  ${storeCard(item)}
  <section class="surface pdp-tabs" id="product-tabs">
    <div class="section-tabs" aria-label="${local("Product information")}">${Object.entries(
      productTabs,
    )
      .map(
        ([id, label], i) =>
          `<button type="button" data-do="product-tab" data-value="${id}" aria-pressed="${i === 0}">${label}</button>`,
      )
      .join("")}</div>
    <div class="tab-content" id="product-tab-content">${productTab("overview")}</div>
  </section>
  ${aiOverview(item)}
  ${guidesSection(item)}
  ${peopleSearched(item)}
  <section class="suite-block"><div class="small-heading"><h2>${local("You may also like")}</h2>${link("Browse category", home(item.category))}</div>${tiles(alsoLike)}</section>
  <section class="suite-block"><div class="small-heading"><h2>Customers also viewed</h2>${link("Browse category", home(item.category))}</div>${tiles(alsoViewed)}</section>`
  );
}
function mainMediaHTML(entry) {
  return `<button type="button" class="pdp-photo" data-do="zoom" aria-label="Enlarge product photo"><img id="main-photo" src="${image(entry)}" alt="${esc(entry.name)}"><span class="zoom-label">${ico("magnifying-glass")} Enlarge</span></button>`;
}
function storeCard(entry) {
  const store = storeFor(entry);
  const stats = storeStats(store);
  const isF = followedStores.has(store.id);
  return `<section class="surface store-card" aria-label="Store information"><div class="store-card-main"><span class="seller-avatar">${store.initial}</span><div><h2>${esc(store.name)}</h2><p class="muted">${esc(store.focus)} · ${esc(store.city)} · Since ${store.since}</p><p class="store-rating-line"><span class="stars">${stars(storeRating(store))}</span> <strong>${storeRating(store)}</strong> · <strong>${stats.feedback}%</strong> positive feedback · <strong><span class="followers-count">${stats.followers + (isF ? 1 : 0)}</span></strong> followers</p></div></div><div class="pdp-shortcuts">${button(isF ? "Following ✓" : "Follow store", "follow-store", store.id, isF ? "quiet" : "solid")}${actionLink("Visit store", url("store", { id: store.id }))}${button("Message", "message", store.id)}</div><p class="muted">Store rating: ${storeRating(store)} / 5 from demo feedback · ${stats.feedback}% of buyers left positive feedback. Following a store saves it in your account.</p></section>`;
}
/* Rule-based summary from listing fields only — labelled as generated. */
function aiOverview(entry) {
  const store = storeFor(entry);
  const attrs = Object.entries(entry.attributes || {}).map(([k, v]) => `${k}: ${v}`).join(" · ");
  const bullets = [
    `${entry.brand ? esc(entry.brand) + " · " : ""}${esc(entry.name)} in ${esc(categoryName(entry))}, sold by ${esc(store.name)} (${esc(store.city)}).`,
    entry.discount ? `Priced at ${cash(entry.price)}, ${entry.discount}% below the ${cash(entry.original)} list price — you save ${cash(entry.original - entry.price)}.` : `Priced at ${cash(entry.price)}.`,
    `Rated ${ratingFor(entry).toFixed(1)} out of 5 from ${reviewsFor(entry).length} sample reviews, with ${salesFor(entry).toLocaleString()} sold.`,
    attrs ? `Key details — ${esc(attrs)}.` : "",
    entry.freeShipping ? "Free shipping on this item." : `Standard shipping from ${cash(shipping(deliveryCity()))} to ${esc(deliveryCity())}; get it by ${deliveryRange(deliveryCity()).label}.`,
    stockFor(entry) === 0 ? "Currently unavailable in this demo." : stockFor(entry) <= 5 ? `Low stock — only ${stockFor(entry)} left in this demo.` : `In stock in this demo (${stockFor(entry)} units).`,
    entry.bundle ? `Bundle deal: ${entry.bundle.qty} for ${cash(entry.bundle.unit)} each.` : "",
    entry.coupon ? `A store coupon (${esc(entry.coupon.code)}) is available on this item — clip it above.` : "",
  ].filter(Boolean);
  return `<section class="surface ai-overview"><h2>AI overview</h2><p class="muted">Generated summary — put together from this listing’s details (price, rating, sales and options). It is not a buyer review.</p><ul>${bullets.map((b) => `<li>${b}</li>`).join("")}</ul></section>`;
}
function guidesSection(entry) {
  return `<section class="surface guides-section"><h2>Item guides &amp; documents</h2><p class="muted">Demo documents generated from this listing — download a copy for your records.</p><div class="pdp-shortcuts">${button("Download user manual (.txt)", "manual", entry.id, "quiet")}${button("Download specifications (.txt)", "specsheet", entry.id, "quiet")}</div></section>`;
}
function peopleSearched(entry) {
  const terms = [...new Set([entry.sub, entry.brand, categoryName(entry), ...Object.values(entry.attributes || {})].filter(Boolean))].slice(0, 8);
  if (!terms.length) return "";
  return `<section class="suite-block people-searched"><h2>People also searched</h2><div class="search-chips">${terms.map((term) => `<a href="${url("search", { q: term })}">${esc(term)}</a>`).join("")}</div></section>`;
}
const productTabs = {
  overview: "Overview",
  specs: "Specifications",
  shipping: "Shipping & returns",
  reviews: "Reviews",
  questions: "Q&A",
  supplier: "Supplier",
  wholesale: "Wholesale pricing",
};
function tiers() {
  return `<div class="tier-grid">${[
    [20, t("20–49 units", "২০–৪৯টি")],
    [50, t("50–99 units", "৫০–৯৯টি")],
    [100, t("100+ units", "১০০টির বেশি")],
  ]
    .map(
      ([qty, label]) =>
        `<div><small>${label}</small><strong>${cash(bulkUnitPrice(item, qty))}</strong><small>${t("per unit", "প্রতি পণ্য")}</small></div>`,
    )
    .join("")}</div>`;
}
function buyContent() {
  if (buyMode === "bulk")
    return `<p class="purchase-price">${money(bulkUnitPrice(item, amount))} <small>${t("/ unit", "/ পণ্য")}</small></p><p class="muted">${local("Minimum order: 20 units")}</p>${tiers()}${quantity()}<p class="muted" id="buy-estimate">${t("Estimated subtotal: ", "আনুমানিক উপমোট: ")}${cash(bulkUnitPrice(item, amount) * amount)}</p>${button("Request a quote", "quote", item.id, "solid block")}${button("Request a sample", "sample", item.id, "quiet block")}`;
  if (!available(item))
    return `<p class="purchase-price">${money(item.price)}</p><p class="muted">${local("Currently unavailable for retail.")}</p>${button("Contact supplier", "message", storeFor(item).id, "quiet block")}`;
  const stock = stockFor(item);
  /* F2-04: live subtotal at the effective (bundle-aware) unit price —
     re-rendered from updateAmount() as the qty crosses the bundle
     threshold. */
  return `<p class="purchase-price">${money(item.price)}</p><p class="in-stock">${local("In stock · Demo availability")}</p>${stock > 0 && stock <= 5 ? `<p class="low-stock">Only ${stock} left — order soon</p>` : ""}${item.maxPerShopper ? `<p class="muted">Max ${item.maxPerShopper} pc/shopper at this price</p>` : ""}${activeBundle(item) ? `<p class="bundle-tag">Bundle: buy ${activeBundle(item).qty} for ${cash(activeBundle(item).unit)} each${amount >= activeBundle(item).qty ? " — bundle price applied" : ` — add ${activeBundle(item).qty - amount} more to unlock`}</p>` : ""}${shipOptionsHTML(item)}${quantity()}<p class="muted" id="buy-subtotal">${t("Subtotal: ", "উপমোট: ")}${cash(effectiveUnitPrice(item, amount) * amount)}</p>${button("Add to cart", "add-detail", "", "solid block")}${button("Buy now", "buy-now", "", "quiet block")}`;
}
function quantity() {
  const max = buyMode === "bulk" ? 9999 : qtyCap(item);
  return `<label class="quantity-label">${local("Quantity")} <input type="number" id="purchase-qty" min="${buyMode === "bulk" ? 20 : 1}" max="${max}" value="${amount}"></label>`;
}
function shipOptionsHTML(entry) {
  const city = deliveryCity();
  return `<div class="ship-options" role="group" aria-label="Delivery options">${shipOptionsFor(city, entry).map((o) => `<button type="button" class="ship-option${o.id === shipOption ? " selected" : ""}" data-do="ship-option" data-value="${o.id}"><strong>${o.name}</strong><span>${o.fee ? cash(o.fee) : "Free"} · ${o.eta}</span><small>Get it by ${o.range}</small></button>`).join("")}</div><p class="muted ship-fee-line" id="pdp-ship-fee">Shipping ${entry.freeShipping ? "Free" : "from " + cash(shipping(city))} · Get it by ${deliveryRange(city).label}</p>`;
}
function productTab(which) {
  const store = storeFor(item);
  if (which === "specs")
    return `<h2>${local("Specifications")}</h2><dl class="facts"><div><dt>Product</dt><dd>${esc(item.name)}</dd></div><div><dt>Category</dt><dd>${esc(categoryName(item))}</dd></div><div><dt>SKU</dt><dd>${esc(item.id.toUpperCase())}</dd></div><div><dt>Variants</dt><dd>${esc(variantsFor(item).join(", "))}</dd></div><div><dt>Supplier</dt><dd>${esc(store.name)}</dd></div>${Object.entries(item.attributes || {}).map(([k, v]) => `<div><dt>${esc(k[0].toUpperCase() + k.slice(1))}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>`;
  if (which === "shipping")
    return `<h2>Shipping & returns</h2><dl class="facts"><div><dt>Standard delivery</dt><dd>3–5 days to Dhaka; 5–7 days elsewhere.</dd></div><div><dt>Shipping fee</dt><dd>From ৳60. Estimates are for the preview.</dd></div><div><dt>Returns</dt><dd>Example 7-day return window for eligible items.</dd></div></dl>${actionLink("Read buyer protection", url("protection"))}`;
  if (which === "reviews")
    return `<div class="small-heading"><div><h2>${local("Customer reviews")}</h2><p class="muted">Sample reviews and reviews you add in this browser.</p></div>${button("Write a review", "review", "", "quiet")}</div>${reviewHistogram()}<label class="inline-field">Rating <select id="review-filter"><option value="all">All ratings</option><option value="5">5 stars</option><option value="4">4 stars</option><option value="3">3 stars</option><option value="2">2 stars</option><option value="1">1 star</option></select></label><div id="review-list">${reviewList()}</div>`;
  if (which === "questions")
    return `<div class="small-heading"><div><h2>${local("Questions & answers")}</h2><p class="muted">${questionsFor(item).length} answered questions from this listing and its department, plus any you ask here.</p></div>${button("Ask a question", "question")}</div><div class="qa-list"><details class="qa-item"><summary>Can I order a sample before buying in bulk?</summary><p>Yes. Open the Wholesale purchase option and choose Request a sample.</p></details>${questionsFor(item)
      .map(
        (x) =>
          `<details class="qa-item"><summary>${esc(x.q)}</summary><p>${esc(x.a)}</p></details>`,
      )
      .join("")}${read(
      "questions",
      [],
    )
      .filter((x) => x.item === item.id)
      .map(
        (x) =>
          `<details class="qa-item"><summary>${esc(x.text)}</summary><p>Saved locally · Awaiting a response in a connected store.</p></details>`,
      )
      .join("")}</div><p class="muted">Questions you ask are saved in this browser only (demo).</p>`;
  if (which === "supplier")
    return `<h2>${esc(store.name)}</h2><p class="muted">${esc(store.focus)} · ${esc(store.city)}</p><div class="pdp-shortcuts">${actionLink("Visit storefront", url("store", { id: store.id }))}${button("Contact supplier", "message", store.id)}</div>`;
  if (which === "wholesale")
    return `<h2>${local("Volume pricing")}</h2><p class="muted">Sample prices per unit. Minimum order quantity is 20 units.</p>${tiers()}${button("Request a quote", "quote", item.id, "solid")}`;
  return `<h2>${local("About this item")}</h2><p class="muted">${esc(item.name)} is listed in ${esc(categoryName(item))} by ${esc(store.name)}. Select your option above or request a quote for bulk pricing.</p><dl class="facts"><div><dt>Availability</dt><dd>Retail and wholesale</dd></div><div><dt>Purchase options</dt><dd>Single item, bulk quote, or sample request</dd></div><div><dt>Current offer</dt><dd>${item.discount ? item.discount + "% below the sample list price" : "Standard price"}</dd></div></dl>`;
}
function allReviews() {
  return [
    ...read("reviews", []).filter((x) => x.item === item.id),
    ...(item.seller && "published" in item ? [] : reviewsFor(item)),
  ];
}
function reviewHistogram() {
  const entries = allReviews();
  if (!entries.length) return "";
  const counts = [5, 4, 3, 2, 1].map((stars) => entries.filter((x) => x.stars === stars).length);
  const total = entries.length;
  /* The header number is the catalogue rating (blended with reviews you
     wrote); the bars are the samples only — show both, plus the catalogue
     review total, so the two numbers never silently disagree. */
  const mean = entries.reduce((s, x) => s + x.stars, 0) / total;
  const reviewTotal = typeof item.reviews === "number" ? item.reviews : total;
  return `<div class="review-histogram" aria-label="Rating breakdown"><div class="hist-summary"><strong>${ratingFor(item).toFixed(1)}</strong><span class="stars">${stars(ratingFor(item))}</span><small>${total} sample review${total === 1 ? "" : "s"}${reviewTotal > total ? ` · ${reviewTotal} total` : ""} · sample mean ${mean.toFixed(1)}</small></div><div class="hist-bars">${counts.map((n, i) => `<button type="button" class="hist-row" data-do="hist-filter" data-value="${5 - i}"><span>${5 - i}★</span><span class="hist-bar"><span style="width:${total ? Math.round((n / total) * 100) : 0}%"></span></span><span>${n}</span></button>`).join("")}</div></div>`;
}
function reviewList() {
  const entries = allReviews().filter((x) => reviewFilter === "all" || x.stars === Number(reviewFilter));
  const votes = read("review-helpful", {});
  return entries.length
    ? entries
        .map((entry) => {
          const key = `${item.id}|${entry.name}|${entry.title}`;
          return `<article class="review"><span class="stars" aria-label="${entry.stars} out of 5 stars">${"★".repeat(entry.stars)}${"☆".repeat(5 - entry.stars)}</span><strong>${esc(entry.title)}</strong><p>${esc(entry.copy)}</p><small class="muted">${esc(entry.name)}${entry.date ? " · " + esc(entry.date) : ""}</small><div><button type="button" class="quiet helpful-btn" data-do="helpful" data-value="${esc(key)}">Helpful (${votes[key] ?? 0})</button></div></article>`;
        })
        .join("")
    : '<p class="muted">No reviews match this rating.</p>';
}
function selectTab(which, scroll = false) {
  $("product-tab-content").innerHTML = productTab(which);
  document
    .querySelectorAll(".section-tabs button")
    .forEach((b) =>
      b.setAttribute("aria-pressed", String(b.dataset.value === which)),
    );
  if (which === "reviews") $("review-filter").value = reviewFilter;
  if (scroll) $("product-tabs").scrollIntoView({ block: "start" });
}
/* ---- Search results (findings #4): deep attribute facets for the browsed
   category, preset price ranges, sort Best Match / Orders / Price, Ad /
   Top selling / Best price labels, coins-off + savings notes. ---- */
function searchPage() {
  const state = searchState(p);
  const deptId = state.category === "all" ? "" : state.category;
  const attrParams = [...p.entries()].filter(([k]) => k.startsWith("attr_"));
  const freeShip = p.get("freeship") === "1";
  const onlyChoice = p.get("choice") === "1";
  const pool = products.filter((x) => {
    if (deptId && x.category !== deptId) return false;
    if (freeShip && !x.freeShipping) return false;
    if (onlyChoice && !x.choice) return false;
    /* OR within one attribute key, AND across keys — the old every() made
       Color Black + White return 0 (no product equals both). */
    const byKey = new Map();
    for (const [k, v] of attrParams) {
      const list = byKey.get(k) ?? [];
      if (!list.includes(v.toLowerCase())) list.push(v.toLowerCase());
      byKey.set(k, list);
    }
    return [...byKey.entries()].every(([k, values]) => values.includes(String((x.attributes || {})[k.slice(5)] ?? "").toLowerCase()));
  });
  const res = findResults(pool, state, storeFor);
  const deptProducts = deptId ? products.filter((x) => x.category === deptId) : products;
  const attrKeys = [...new Set(deptProducts.flatMap((x) => Object.keys(x.attributes || {})))];
  const facets = attrKeys.map((key) => {
    const values = [...new Set(deptProducts.map((x) => (x.attributes || {})[key]).filter(Boolean))].slice(0, 8);
    if (!values.length) return "";
    return `<fieldset><legend>${esc(key[0].toUpperCase() + key.slice(1))}</legend>${values.map((v) => `<label class="facet-check"><input type="checkbox" name="attr_${esc(key)}" value="${esc(v)}" ${p.getAll("attr_" + key).includes(v) ? "checked" : ""}> ${esc(v)}</label>`).join("")}</fieldset>`;
  }).join("");
  const pricePresets = [
    ["Under ৳500", 0, 500], ["৳500 – ৳1,000", 500, 1000], ["৳1,000 – ৳2,500", 1000, 2500],
    ["৳2,500 – ৳5,000", 2500, 5000], ["৳5,000+", 5000, ""],
  ];
  /* Pager + price presets keep every live filter (brand/seller/rating/
     attrs/freeship/choice/deals) — the old hand-built `keep` dropped them,
     so page 2 lost the search. */
  const keep = { view: "search", ...Object.fromEntries([...p.entries()].filter(([k]) => k !== "page")) };
  if (state.order === "featured") delete keep.sort;
  else keep.sort = state.order;
  const presetLinks = pricePresets.map(([labelText, min, max]) => {
    const active = String(state.min) === String(min) && String(state.max) === String(max);
    return `<a class="preset${active ? " active" : ""}" href="${url("search", { ...keep, min, max })}">${labelText}</a>`;
  }).join("");
  return (
    crumb("Search results") +
    heading(state.query ? `Results for “${state.query}”` : "Search results", `${res.total} item${res.total === 1 ? "" : "s"}${deptId ? " in " + (departmentMap[deptId]?.name ?? deptId) : ""}`) +
    `<div class="search-layout"><form class="surface pad search-facets" action="/commerce.html" method="get"><input type="hidden" name="view" value="search"><input type="hidden" name="q" value="${esc(state.query)}"><input type="hidden" name="department" value="${esc(deptId)}"><input type="hidden" name="sub" value="${esc(state.sub)}"><input type="hidden" name="brand" value="${esc(p.get("brand") ?? "")}"><input type="hidden" name="seller" value="${esc(p.get("seller") ?? "")}"><input type="hidden" name="rating" value="${esc(p.get("rating") ?? "")}"><h2>Filters</h2><fieldset><legend>Price (BDT)</legend><div class="preset-row">${presetLinks}</div><div class="range-input"><input aria-label="Minimum price" name="min" min="0" type="number" placeholder="Min" value="${state.min}"><input aria-label="Maximum price" name="max" min="0" type="number" placeholder="Max" value="${state.max}"></div></fieldset>${facets}<label class="facet-check"><input type="checkbox" name="freeship" value="1" ${freeShip ? "checked" : ""}> Free shipping</label><label class="facet-check"><input type="checkbox" name="choice" value="1" ${onlyChoice ? "checked" : ""}> Choice items only</label><label class="facet-check"><input type="checkbox" name="deals" value="1" ${state.deal ? "checked" : ""}> On sale</label><button class="solid">Apply filters</button><a class="quiet" href="${url("search", { q: state.query })}">Clear</a></form><div><div class="search-toolbar"><label>Sort <select name="sort" form="search-sort-form"><option value="featured" ${state.order === "featured" ? "selected" : ""}>Best Match</option><option value="best" ${state.order === "best" ? "selected" : ""}>Orders</option><option value="low" ${state.order === "low" ? "selected" : ""}>Price: low to high</option><option value="high" ${state.order === "high" ? "selected" : ""}>Price: high to low</option><option value="discount" ${state.order === "discount" ? "selected" : ""}>Biggest discount</option><option value="rating" ${state.order === "rating" ? "selected" : ""}>Avg. customer review</option><option value="new" ${state.order === "new" ? "selected" : ""}>Newest arrivals</option></select></label><form id="search-sort-form" action="/commerce.html" method="get" hidden><input type="hidden" name="view" value="search">${[...p.entries()].filter(([k]) => k !== "sort" && k !== "page").map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("")}</form></div>${res.rows.length ? `<div class="suite-grid search-grid">${res.rows.map((entry) => richCard(entry)).join("")}</div>${searchPager(state, res.pages, keep)}` : empty("No results", "Try a different keyword or clear the filters.", actionLink("Browse all products", "/"))}</div></div>`
  );
}
function searchPager(state, pages, keep) {
  if (pages <= 1) return "";
  return `<nav class="pager" aria-label="Search pages">${Array.from({ length: pages }, (_, i) => `<a href="${url("search", { ...keep, page: i + 1 })}" aria-current="${state.page === i + 1 ? "page" : "false"}">${i + 1}</a>`).join("")}</nav>`;
}
/* ---- Department page (findings #4): icon subcategory carousel,
   Recommended / Shop By Brand tabs, Black Friday banner. ---- */
function departmentPage() {
  const id = p.get("id") || "";
  const dept = departmentMap[id];
  if (!dept) return crumb("Department") + empty("Department not found", "Browse all departments.", actionLink("All categories", url("categories")));
  const tab = p.get("tab") === "brands" ? "brands" : "recommended";
  const subs = departments.find(([key]) => key === id)[2].split("|");
  const entries = products.filter((x) => x.category === id);
  const subCounts = subResultCounts(products, storeFor);
  const order = p.get("sort") || "featured";
  const sorted = [...entries].sort(
    order === "low" ? (a, b) => a.price - b.price
    : order === "high" ? (a, b) => b.price - a.price
    : order === "best" ? (a, b) => salesFor(b) - salesFor(a)
    : order === "rating" ? (a, b) => ratingFor(b) - ratingFor(a)
    : order === "new" ? (a, b) => String(b.created || "").localeCompare(String(a.created || ""))
    : (a, b) => (b.discount || 0) - (a.discount || 0),
  );
  const perPage = 18;
  const pages = Math.max(1, Math.ceil(sorted.length / perPage));
  /* Upper-clamp too: page=999 used to render a false "No products in this
     department yet" for a department that has products. */
  const page = Math.min(Math.max(1, Math.trunc(Number(p.get("page"))) || 1), pages);
  const rows = sorted.slice((page - 1) * perPage, page * perPage);
  const brands = [...new Set(entries.map((x) => x.brand).filter(Boolean))].sort();
  return (
    crumb([categoryName({ category: id }), url("categories")], dept.name) +
    (isSaleLive() ? `<div class="bf-banner"><strong>Black Friday</strong><span>Up to ${maxDiscount()}% off — deals end ${SALE_END.label}</span></div>` : "") +
    heading(dept.name, `${entries.length} demo items`) +
    `<div class="sub-carousel" role="navigation" aria-label="Subcategories">${subs.filter((child) => (subCounts.get(`${id}|${child}`) ?? 0) > 0).map((child) => `<a class="sub-chip" href="${url("search", { department: id, sub: child })}"><span class="glyph" style="--icon:url('${icons["squares-four"]}')" aria-hidden="true"></span>${esc(child)}</a>`).join("")}</div>` +
    `<div class="section-tabs dept-tabs"><a href="${url("department", { id })}" aria-current="${tab === "recommended" ? "page" : "false"}">Recommended</a><a href="${url("department", { id, tab: "brands" })}" aria-current="${tab === "brands" ? "page" : "false"}">Shop By Brand</a></div>` +
    (tab === "brands"
      ? (brands.length ? `<div class="brand-grid">${brands.map((b) => `<a class="surface brand-tile" href="${url("search", { department: id, q: b })}"><strong>${esc(b)}</strong><span>${entries.filter((x) => x.brand === b).length} items</span></a>`).join("")}</div>` : empty("No brands yet", "Products in this department have no brand listed."))
      : `<div class="search-toolbar"><label>Sort <select id="dept-sort"><option value="featured" ${order === "featured" ? "selected" : ""}>Recommended</option><option value="best" ${order === "best" ? "selected" : ""}>Orders</option><option value="low" ${order === "low" ? "selected" : ""}>Price: low to high</option><option value="high" ${order === "high" ? "selected" : ""}>Price: high to low</option><option value="discount" ${order === "discount" ? "selected" : ""}>Biggest discount</option><option value="rating" ${order === "rating" ? "selected" : ""}>Avg. customer review</option><option value="new" ${order === "new" ? "selected" : ""}>Newest arrivals</option></select></label><span class="muted">${sorted.length} items</span></div>${rows.length ? `<div class="suite-grid">${rows.map((entry) => richCard(entry)).join("")}</div>${pages > 1 ? `<nav class="pager" aria-label="Department pages">${Array.from({ length: pages }, (_, i) => `<a href="${url("department", { id, sort: order, page: i + 1 })}" aria-current="${page === i + 1 ? "page" : "false"}">${i + 1}</a>`).join("")}</nav>` : ""}` : empty("No products in this department yet", "Browse another department.", actionLink("All categories", url("categories")))}`)
  );
}
function wholesalePage(global = false) {
  const list = global ? products.filter((x) => x.discount >= 20) : products;
  const name = global ? "Global shopping" : "Wholesale marketplace";
  return (
    crumb(name) +
    `<section class="suite-banner"><div><h1>${name}</h1><p>${global ? "Shop offers with international delivery options in the demo catalogue." : "Find suppliers, compare volume pricing, and request a sample or quote."}</p></div><div>${actionLink(global ? "View delivery options" : "Request a quote", url(global ? "protection" : "rfq"))} ${link("Browse suppliers", url("suppliers"), "quiet")}</div></section><div class="small-heading suite-block"><h2>${global ? "International offers" : "Products available in bulk"}</h2><label>Category <select id="bulk-filter"><option value="all">All categories</option>${[...new Set(list.map((x) => x.category))].map((id) => `<option value="${id}">${esc(departmentMap[id].name)}</option>`).join("")}</select></label></div><div id="bulk-grid">${tiles(list, !global)}</div>`
  );
}
function samplesPage() {
  return (
    crumb("Sample center") +
    heading(
      "Sample center",
      "Explore products you can request before placing a bulk order.",
      actionLink("My sample requests", url("rfq", { kind: "samples" })),
    ) +
    tiles(products.slice(0, 12), true)
  );
}
function tradePage() {
  return (
    crumb("Trade services") +
    heading("Trade services", "Review the steps from sourcing to delivery.") +
    `<div class="supplier-grid">${[
      [
        "Source & negotiate",
        "Find a supplier, compare volume pricing, and record your requirements.",
        url("suppliers"),
        "Find suppliers",
      ],
      [
        "Samples & inspection",
        "Review a product sample and draft packaging or inspection requirements.",
        url("samples"),
        "Browse samples",
      ],
      [
        "Logistics & protection",
        "Review example shipping, returns, and payment protection terms.",
        url("protection"),
        "Read policies",
      ],
    ]
      .map(
        ([title, copy, path, cta]) =>
          `<section class="surface pad"><h2>${title}</h2><p class="muted">${copy}</p><div class="pdp-shortcuts">${actionLink(cta, path)}</div></section>`,
      )
      .join("")}</div>`
  );
}
function suppliersPage() {
  const query = (p.get("q") || "").slice(0, 120);
  const city = p.get("city") || "";
  const cities = [...new Set(stores.map((store) => store.city))];
  const entries = stores.filter((store) =>
    (!cities.includes(city) || store.city === city) &&
    [store.name, store.focus, store.city].some((value) => value.toLowerCase().includes(query.trim().toLowerCase())),
  );
  const compareUrl = url("suppliers", { compare: "1" });
  const comparedStores = stores.filter((store) => selectedSuppliers.has(store.id));
  const selection = comparedStores.length ? comparedStores : stores.slice(0, 3);
  const inCompare = p.get("compare") === "1";
  const supplierCompare = inCompare ? `<section class="surface pad supplier-comparison">
    <div class="small-heading"><h2>Compare suppliers</h2>${link("Back to directory", url("suppliers"), "quiet")}</div>
    <div class="table-wrap"><table class="commerce-table"><thead><tr><th scope="col">Supplier</th>
    ${selection.map((store) => `<th scope="col">${link(store.name, url("store", { id: store.id }))}</th>`).join("")}</tr></thead>
    <tbody>${[
      ["Specialty", (store) => esc(store.focus)],
      ["Location", (store) => esc(store.city)],
      ["In business since", (store) => esc(store.since)],
      ["Example response time", (store) => esc(store.reply)],
      ["Products in Nook", (store) => products.filter((product) => storeFor(product).id === store.id).length],
      ["Sourcing", (store) => link("Request a quote", url("rfq", { supplier: store.id }), "quiet")],
    ].map(([title, cell]) => `<tr><th scope="row">${title}</th>${selection.map((store) => `<td>${cell(store)}</td>`).join("")}</tr>`).join("")}
    </tbody></table></div></section>` : "";
  return (
    crumb("Suppliers") +
    heading(
      "Supplier directory",
      "Browse sample stores by product category.",
      `<div class="pdp-shortcuts">${link("Compare suppliers" + (selectedSuppliers.size ? " (" + selectedSuppliers.size + ")" : ""), compareUrl, "quiet")}${actionLink("Request a quote", url("rfq"))}</div>`,
    ) + supplierCompare +
    `<form class="surface pad seller-filters" role="search" action="/commerce.html">
      <input type="hidden" name="view" value="suppliers"><label>Search suppliers<input type="search" name="q" value="${esc(query)}" placeholder="Company, specialty or city" maxlength="120"></label>
      <label>Location<select name="city"><option value="">All locations</option>${cities.map((name) => `<option ${name === city ? "selected" : ""}>${esc(name)}</option>`).join("")}</select></label>
      <button class="solid">Find suppliers</button>${link("Clear", url("suppliers"), "quiet")}
    </form><div class="small-heading suite-block"><h2>${entries.length === 1 ? "1 supplier" : entries.length + " suppliers"}</h2></div>` +
    (entries.length
      ? `<div class="supplier-grid">${entries.map((store) => `<article class="surface supplier-card"><span class="seller-avatar">${store.initial}</span><h2>${esc(store.name)}</h2><p>${esc(store.focus)} · ${esc(store.city)}</p><dl class="facts"><div><dt>In business since</dt><dd>${store.since}</dd></div><div><dt>Example response time</dt><dd>${store.reply}</dd></div></dl>${actionLink("View storefront", url("store", { id: store.id }))} ${button("Contact supplier", "message", store.id)} <button type="button" class="quiet" data-do="compare-supplier" data-value="${store.id}" aria-pressed="${selectedSuppliers.has(store.id)}">${selectedSuppliers.has(store.id) ? "Remove from compare" : "Add to compare"}</button></article>`).join("")}</div>`
      : empty("No suppliers found", "Try a different keyword or location.", actionLink("View all suppliers", url("suppliers"))))
  );
}
function storePage() {
  if (!merchant)
    return empty(
      "Supplier not found",
      "Choose a supplier from the directory.",
      actionLink("Browse suppliers", url("suppliers")),
    );
  return (
    crumb(["Suppliers", url("suppliers")], merchant.name) +
    `<div id="store-page">${storefrontPageHTML(merchant, products.filter((x) => storeFor(x).id === merchant.id))}</div>`
  );
}
function storeSection(key) {
  if (key === "about")
    return `<section class="surface pad"><h2>Company profile</h2>${merchant.description ? `<p class="store-description">${esc(merchant.description)}</p>` : ""}<dl class="facts"><div><dt>Location</dt><dd>${esc(merchant.city)}</dd></div><div><dt>Products</dt><dd>${esc(merchant.focus)}</dd></div><div><dt>In business since</dt><dd>${merchant.since}</dd></div></dl></section>`;
  if (key === "policies")
    return `<section class="surface pad"><h2>Shipping & policies</h2><p>Request a shipping quote for larger orders. Sample terms vary by product and destination.</p>${actionLink("Buyer protection", url("protection"))}</section>`;
  return tiles(
    products.filter((x) => storeFor(x).id === merchant.id),
  );
}
function quoteForm(product, supplier, sample = false) {
  return `<form class="suite-form" data-form="quote">${note("This saves a request locally. No supplier receives it.")}<input type="hidden" name="kind" value="${sample ? "Sample request" : "Quote request"}">${field("Product or sourcing requirement", "product", `required maxlength="120" value="${esc(product?.name ?? "")}"`)}<label>Supplier<select name="supplier"><option value="">Any supplier</option>${stores.map((s) => `<option value="${s.id}" ${s.id === supplier ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select></label>${field("Quantity", "quantity", `type="number" required min="${sample ? 1 : 20}" max="9999" value="${sample ? 1 : buyMode === "bulk" ? amount : 20}"`)}${field("Destination", "destination", 'required maxlength="80" placeholder="City or country"')}<label>Requirements<textarea name="requirements" rows="3" maxlength="500" placeholder="Packaging, delivery timeline, or customization"></textarea></label><button class="solid">Save ${sample ? "sample" : "quote"} request</button></form>`;
}
function rfqPage() {
  const isSamples = p.get("kind") === "samples";
  const requests = read("quotes", []).filter((request) => isSamples ? request.kind === "Sample request" : request.kind !== "Sample request");
  const requestTabs = `<div class="section-tabs" aria-label="Sourcing request type">${link("Quotes", url("rfq"), isSamples ? "quiet" : "solid")}${link("Samples", url("rfq", { kind: "samples" }), isSamples ? "solid" : "quiet")}</div>`;
  return (
    crumb("Request for quotation") +
    heading(
      "Request for quotation",
      "Describe what you need, then review your saved requests.",
    ) +
    requestTabs + `<div class="split"><section class="surface pad"><h2>New request</h2>${quoteForm(item, p.get("supplier"), isSamples)}</section><section class="surface pad"><h2>My requests</h2>${requests.length ? requests.map((x) => `<article class="list-line"><div><strong>${esc(x.product)}</strong><small>${esc(x.id)} · ${esc(x.kind)} · ${esc(x.quantity)} units</small></div><div class="pdp-shortcuts">${badge(quoteStatus(x), x.offer ? "red" : "")}${x.offer ? button("View offer", "buyer-quote", x.id) : ""}</div></article>`).join("") : "<p class='muted'>No requests saved yet.</p>"}</section></div>`
  );
}
function cartPage() {
  const entries = Object.entries(cart),
    total = subtotal(entries);
  const remaining = Math.max(0, FREE_SHIP_THRESHOLD - total);
  const pct = Math.min(100, Math.round((total / FREE_SHIP_THRESHOLD) * 100));
  const groups = new Map();
  for (const [key, qty] of entries) {
    const x = cartItem(key);
    const store = storeFor(x);
    if (!groups.has(store.id)) groups.set(store.id, { store, lines: [] });
    groups.get(store.id).lines.push([key, qty]);
  }
  const moreToLove = topSellersInAll().slice(0, 12);
  return (
    crumb("Cart") +
    heading("Shopping cart", cartCount() + " items") +
    (entries.length
      ? `<div class="free-ship-bar"><p>${remaining > 0 ? `Add ${cash(remaining)} more for free shipping` : "You’ve unlocked free shipping on this order"}</p><div class="free-ship-track"><span style="width:${pct}%"></span></div><small>Free shipping on orders over ${cash(FREE_SHIP_THRESHOLD)} (demo)</small></div>
      <div class="split summary-split"><div>${[...groups.values()].map(({ store, lines }) => `<section class="surface pad cart-store"><div class="small-heading"><h2>${esc(store.name)}</h2><span class="muted">${money(lines.reduce((t, [key, qty]) => { const x = cartItem(key); return t + (x && available(x) ? effectiveUnitPrice(x, qty) * qty : 0); }, 0))} · ${lines.length} item${lines.length === 1 ? "" : "s"}</span></div>${lines.map(([id, qty]) => {
            const x = cartItem(id);
            return `<article class="cart-line">${productImage(x)}<div>${link(x.name, url("product", { id: x.id }))}<small>${esc(store.name)} · ${esc(cartVariant(id))}${available(x) ? "" : " · Unavailable"}</small>${superDealBadge(x)}${bundleTag(x)}${bundleUnlockLine(x, qty)}<div class="pdp-shortcuts">${button("Save for later", "save-later", id)}${button("Remove", "cart-remove", id)}</div></div><label>Qty <input type="number" min="1" max="${qtyCap(x)}" value="${qty}" data-cart-qty="${id}"></label>${money(effectiveUnitPrice(x, qty) * qty)}</article>`;
          }).join("")}</section>`).join("")}
      ${saveLater.length ? `<section class="surface pad save-later-box"><h2>Saved for later</h2>${saveLater.map((key) => {
            const x = cartItem(key);
            return `<article class="cart-line">${productImage(x)}<div>${link(x.name, url("product", { id: x.id }))}<small>${esc(storeFor(x).name)}</small><div class="pdp-shortcuts">${button("Move to cart", "unsave-later", key)}${button("Remove", "remove-later", key)}</div></div>${money(effectiveUnitPrice(x, 1))}</article>`;
          }).join("")}</section>` : ""}</div><aside class="surface pad order-summary"><h2>${local("Order summary")}</h2><p><span>${local("Subtotal")}</span>${money(total)}</p><p><span>${local("Delivery")}</span><span>${local("Calculated at checkout")}</span></p><p><span>Free-shipping progress</span><strong>${pct}%</strong></p>${actionLink("Proceed to checkout", url("checkout"))}${note("No live payment is collected.")}<div class="summary-trust"><h3>Security &amp; Privacy</h3><p>Safe payments · Secure personal details — your demo order stores nothing real.</p>${entries.some(([key]) => !available(cartItem(key))) ? `<p class="muted"><small>Unavailable items are not included in the subtotal.</small></p>` : ""}</div></aside></div>`
      : `<div class="empty-cart"><svg viewBox="0 0 120 90" width="120" height="90" aria-hidden="true"><circle cx="60" cy="45" r="38" fill="#f5f5f5"/><path d="M35 30h8l6 28h32l6-20H45" fill="none" stroke="#191919" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/><circle cx="52" cy="66" r="5" fill="#191919"/><circle cx="76" cy="66" r="5" fill="#191919"/></svg><h2>Your cart is empty</h2><p class="muted">Add products to see an order summary.</p><div class="pdp-shortcuts"><a class="quiet" href="${url("account")}">Sign in</a><a class="solid" href="/">Explore items</a></div><p class="muted"><small>No account exists in this demo — Sign in opens your account page.</small></p></div>`) +
    `<section class="suite-block more-to-love"><div class="small-heading"><h2>More to love</h2>${link("Browse products", "/")}</div><div class="suite-grid">${moreToLove.map((entry) => richCard(entry)).join("")}</div></section>`
  );
}
function topSellersInAll() {
  return [...products].sort((a, b) => salesFor(b) - salesFor(a));
}
const subtotal = (entries) =>
  entries.reduce((total, [id, qty]) => {
    const x = cartItem(id);
    /* Unavailable items can't be bought, so they don't count toward the
       subtotal (they used to inflate it); bundle prices are charged. */
    return total + (x && available(x) ? effectiveUnitPrice(x, qty) * qty : 0);
  }, 0);
const shipping = (city) => (city === "Dhaka" ? 60 : 120);
const deliveryText = (city) =>
  (city === "Dhaka" ? t("Estimated 3–5 days", "আনুমানিক ৩–৫ দিন") : t("Estimated 5–7 days", "আনুমানিক ৫–৭ দিন")) +
  " · " +
  cash(shipping(city));
function checkoutEntries(form) {
  return form.dataset.direct
    ? [[form.dataset.direct, Number(form.dataset.qty)]]
    : Object.entries(cart);
}
function recordCheckoutPreview(entries) {
  const preview = read("checkout-preview", null);
  const signature = JSON.stringify(entries);
  const city = $("checkout-city").value;
  const sub = subtotal(entries);
  const discount = couponValue(sub, entries);
  const bonus = choiceBonus(entries);
  const coins = coinsDiscount(Math.max(0, sub - discount - bonus));
  write("checkout-preview", {
    id: preview?.signature === signature ? preview.id : recordId("CHK"),
    signature,
    city,
    updatedAt: new Date().toISOString(),
    /* Previews expire after 30 minutes — Seller Center ignores older ones
       instead of showing a stale "incomplete checkout" forever. */
    expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    units: entries.reduce((sum, [, quantity]) => sum + quantity, 0),
    total: Math.max(0, sub + checkoutShipFee(city, entries) - discount - coins - bonus),
    items: entries.map(([key, quantity]) => ({
      name: cartItem(key).name,
      variant: cartVariant(key),
      quantity,
    })),
  });
}
function checkoutStockIssue(entries) {
  const totals = new Map();
  for (const [key, units] of entries) {
    const product = cartItem(key);
    totals.set(product, units + (totals.get(product) ?? 0));
  }
  for (const [product, units] of totals) {
    if (!available(product)) return product.name + " is unavailable.";
    if (units > stockFor(product)) return "Only " + stockFor(product) + " units of " + product.name + " are available.";
    if (product.maxPerShopper && units > product.maxPerShopper) return "Only " + product.maxPerShopper + " pc per shopper for " + product.name + " at this price.";
  }
  return "";
}
function appliedCouponsHTML(sub, entries = []) {
  if (!appliedCoupons.length) return `<p class="muted"><small>No coupons applied — up to 3 can stack in this demo.</small></p>`;
  return `<ul class="applied-coupons">${appliedCoupons.map((code) => {
    const c = allCoupons()[code];
    const off = couponDiscountFor(code, sub, entries);
    const scopedOut = c && ((c.product && !entries.some(([key]) => cartItem(key)?.id === c.product)) || (c.store && !entries.some(([key]) => storeFor(cartItem(key))?.id === c.store)));
    const note = !c
      ? "no longer available"
      : scopedOut
        ? "doesn't apply to this cart"
        : off === 0 && (c.min || 0) > sub
          ? "needs " + cash(c.min) + " subtotal"
          : "";
    return `<li><span>${esc(code)} — ${off ? "−" + cash(off) : cash(0)}${note ? " · " + note : ""}</span><button type="button" class="quiet" data-do="remove-coupon" data-value="${esc(code)}">Remove</button></li>`;
  }).join("")}</ul>`;
}
function checkoutPage() {
  const direct = item && p.get("buy") === "now";
  const entries = direct
    ? [
        [
          /* A crafted ?variant= that isn't one of this product's variants
             used to silently drop the variant; fall back to the first one. */
          cartKey(item, variantsFor(item).includes(p.get("variant")) ? p.get("variant") : variantsFor(item)[0]),
          Math.min(qtyCap(item), Math.trunc(Number(p.get("qty"))) || 1),
        ],
      ]
    : Object.entries(cart);
  const issue = checkoutStockIssue(entries);
  if (issue) {
    return crumb("Checkout") + empty(
      "Check available quantities", issue, direct
        ? actionLink("Back to product", url("product", { id: item.id }))
        : actionLink("View shopping cart", url("cart")),
    );
  }
  if (!entries.length)
    return (
      crumb("Checkout") +
      empty(
        "No items to check out",
        "Add an item to your cart first.",
        actionLink("Browse products", "/"),
      )
    );
  const sub = subtotal(entries);
  const discount = couponValue(sub, entries);
  const bonus = choiceBonus(entries);
  const coins = coinsDiscount(Math.max(0, sub - discount - bonus));
  /* The default saved address (if any) pre-fills the form. F3-03: the
     city select defaults to that address's city (not the header delivery
     city), and the ship options/fees are computed from it. */
  const defaultAddr = (read("addresses", []).find((a) => a.default) ?? read("addresses", [])[0]) ?? null;
  const checkoutCity = defaultAddr?.city && deliveryCities.includes(defaultAddr.city) ? defaultAddr.city : deliveryCity();
  return (
    crumb(["Cart", url("cart")], "Checkout") +
    heading("Checkout", "Preview delivery and review your order.") +
    `<div class="split summary-split"><section class="surface pad"><h2>${local("Shipping details")}</h2><form class="suite-form" data-form="checkout" data-direct="${direct ? entries[0][0] : ""}" data-qty="${direct ? entries[0][1] : ""}">${note("Use sample details. This stores the demo order locally and makes no payment.")}${field("Recipient name", "recipient", `required maxlength="80" autocomplete="off" value="${esc(defaultAddr?.recipient ?? "")}"`)}${field("Phone (optional)", "phone", `type="tel" maxlength="20" autocomplete="off" pattern="01[3-9][0-9]{8}" title="Enter a Bangladeshi mobile number, e.g. 01712345678" value="${esc(defaultAddr?.phone ?? "")}"`)}<label>${local("City")}<select id="checkout-city" name="city">${deliveryCities.map((city) => `<option value="${city}" ${city === checkoutCity ? "selected" : ""}>${local(city)}</option>`).join("")}</select></label>${field("Delivery address", "address", `required maxlength="160" autocomplete="off" value="${esc(defaultAddr?.address ?? "")}"`)}<fieldset class="ship-options-field" id="ship-options-field"><legend>Delivery options</legend>${checkoutShipOptions(checkoutCity, entries).map((o) => `<label class="ship-option-row"><input type="radio" name="ship-option" value="${o.id}" ${o.id === shipOption ? "checked" : ""}> <span><strong>${o.name}</strong> — ${o.fee ? cash(o.fee) : "Free"} · ${o.eta} · Get it by ${o.range}</span></label>`).join("")}</fieldset>${entries.map(([id, n]) => `<label>Note to ${esc(storeFor(cartItem(id)).name)} for “${esc(cartItem(id).name)}”<textarea name="note-${esc(id)}" rows="2" maxlength="200" placeholder="Optional message to the seller"></textarea></label>`).join("")}<label>${local("Payment method")}<select name="payment"><option value="Cash on delivery (demo)">${local("Cash on delivery (demo)")}</option><option value="Card (simulation)">${local("Card (simulation)")}</option><option value="Mobile wallet (simulation)">${local("Mobile wallet (simulation)")}</option></select></label><button class="solid">${local("Place demo order")}</button></form></section><aside class="surface pad order-summary"><h2>${local("Order summary")}</h2>${entries.map(([id, n]) => `<p><span>${esc(cartItem(id).name)} · ${esc(cartVariant(id))} × ${n}</span>${money(effectiveUnitPrice(cartItem(id), n) * n)}</p>`).join("")}<p><span>${local("Subtotal")}</span><strong>${money(sub)}</strong></p><p><span>${local("Delivery")}</span><strong id="checkout-shipping">${cash(checkoutShipFee(checkoutCity, entries))}</strong></p><p><span>${local("Discount")}</span><strong id="checkout-discount">${discount ? "−" + cash(discount) : cash(0)}</strong></p><p><span>Coins (${coinsData().balance} available · 100 = ৳10)</span><strong id="checkout-coins">${coins ? "−" + cash(coins) : cash(0)}</strong></p><p><span>Choice coins bonus (extra 1% off Choice items)</span><strong id="checkout-bonus">${bonus ? "−" + cash(bonus) : cash(0)}</strong></p><label class="facet-check"><input type="checkbox" id="use-coins" ${useCoins ? "checked" : ""}> Use my coins at checkout</label><p><strong>${local("Total")}</strong><strong id="checkout-total" data-subtotal="${sub}">${cash(Math.max(0, sub + checkoutShipFee(checkoutCity, entries) - discount - coins - bonus))}</strong></p><form class="suite-form" data-form="coupon"><label>${local("Promo code")}<input name="code" maxlength="20" placeholder="${local("Enter a code")}" value=""></label><button class="quiet">${local("Apply code")}</button><small id="coupon-status" class="muted" role="status"></small></form><div id="applied-coupons">${appliedCouponsHTML(sub, entries)}</div>${clippedCoupons().some((code) => allCoupons()[code]) ? `<div class="clipped-chips"><small>Your clipped coupons:</small>${clippedCoupons().filter((code) => allCoupons()[code]).map((code) => `<button type="button" class="quiet" data-do="apply-coupon" data-value="${esc(code)}">${esc(code)}</button>`).join("")}</div>` : ""}${protectionBox()}</aside></div>`
  );
}
function justPlacedBanner() {
  const id = read("just-placed-order", "");
  if (!id || !read("orders", []).some((o) => o.id === id)) return "";
  write("just-placed-order", "");
  return `<p class="demo-note">Demo order ${esc(id)} placed — no payment was taken. It appears below.</p>`;
}
function orderPage() {
  const data = read("orders", []);
  const returns = read("returns", []);
  const disputes = read("disputes", []);
  const confirmed = read("delivered-confirmed", {});
  return (
    crumb("Orders & returns") +
    heading(
      "Orders & returns",
      "Track demo orders and manage return requests.",
    ) +
    protectionBox() +
    justPlacedBanner() +
    `<div class="section-tabs"><a href="${url("orders")}" aria-current="${p.get("tab") !== "returns" ? "page" : "false"}">${local("My orders")}</a><a href="${url("orders", { tab: "returns" })}" aria-current="${p.get("tab") === "returns" ? "page" : "false"}">${local("Return requests")}</a></div>` +
    (p.get("tab") === "returns"
      ? `<section class="surface pad"><h2>Return requests</h2>${returns.length
        ? returns
            .map(
              (r) =>
                `<article class="list-line"><div><strong>${esc(r.order)}</strong><small>${esc(r.reason)}${r.at ? ` · ${esc(r.at)}` : ""}</small>${r.note ? `<p class="store-description">${esc(r.note)}</p>` : ""}</div>${badge(returnStatus(r), returnStatus(r) === "Declined" ? "red" : "")}</article>`,
            )
            .join("")
        : "<p class='muted'>No returns requested. You can request a return from a demo order.</p>"}</section><section class="surface pad"><h2>Disputes</h2>${disputes.length
        ? disputes.map((d) => `<article class="list-line"><div><strong>${esc(d.order)}</strong><small>${esc(d.reason)} · ${esc(d.at)}</small>${d.details ? `<p class="store-description">${esc(d.details)}</p>` : ""}${d.sellerReply ? `<p class="store-description">Seller reply: ${esc(d.sellerReply)}</p>` : ""}</div>${badge(d.status || "Opened", "red")}</article>`).join("")
        : "<p class='muted'>No disputes opened. Use “Open dispute” on an order to start one (demo).</p>"}</section>`
      : data.length
        ? `<div class="stack">${data.map((o) => {
          const status = read("seller-order-status", {})[o.id] ?? "Order placed";
          /* Seller Center calls the same state "Unfulfilled"; buyers see
             "Order placed". */
          const displayStatus = status === "Unfulfilled" ? "Order placed" : status;
          const isDelivered = status === "Delivered" || status === "Completed";
          /* F3-05: disputes open once the order has shipped — never on a
             cancelled or not-yet-shipped order. */
          const canDispute = ["Shipped", "Delivered", "Completed"].includes(status);
          const dispute = disputes.find((d) => d.order === o.id);
          const hasReturn = returns.some((entry) => entry.order === o.id);
          /* F3-10: the delivery method (+ ETA) the buyer paid for. */
          const ship = shipOptionsFor(o.city, null).find((s) => s.id === (o.shipOption || "standard"));
          return `<article class="surface pad"><div class="small-heading"><div><h2>${esc(o.id)}</h2><p class="muted">${o.createdAt ? fmtOrderDate(new Date(o.createdAt)) + " · " : ""}${esc(o.city)} · ${esc(o.payment)}${o.recipient ? ` · ${esc(o.recipient)}` : ""}${o.coupon ? ` · Coupon: ${esc(o.coupon)}` : ""}${o.coinsUsed ? ` · Coins used: −${cash(o.coinsUsed)}` : ""}${o.choiceBonus ? ` · Choice bonus: −${cash(o.choiceBonus)}` : ""}</p></div>${badge(displayStatus, status === "Cancelled" ? "red" : "")}</div>${o.items.map(([id, n]) => { const x = cartItem(id); /* F3-07: render the snapshot line total taken at submit time, not a live recomputation (bundle/promotion changes must not rewrite history). */ const line = (o.lines ?? []).find((l) => l.id === id); const lineTotal = line ? line.total : (x ? effectiveUnitPrice(x, n) * n : 0); const unit = line ? line.unit : (x ? effectiveUnitPrice(x, n) : 0); return `<p>${esc(x?.name ?? id)} · ${esc(cartVariant(id))} × ${n} — ${money(lineTotal)}${unit ? ` <small class="muted">(${cash(unit)} each)</small>` : ""}${o.notes?.[id] ? ` <small class="muted">Note to seller: ${esc(o.notes[id])}</small>` : ""}${isDelivered ? ` ${link("Review", url("product", { id: x?.id ?? "" }), "quiet")}` : ""}</p>`; }).join("")}${o.recipient || o.address ? `<p class="muted"><small>Deliver to ${esc(o.recipient ?? "")}${o.phone ? " · " + esc(o.phone) : ""}${o.address ? " — " + esc(o.address) : ""}, ${esc(o.city)}</small></p>` : ""}${ship ? `<p class="muted"><small>Delivery: ${esc(ship.name)} · ${esc(ship.eta)}</small></p>` : ""}<p class="order-total">${money(o.total)}</p><div class="pdp-shortcuts">${button("Track order", "track", o.id)}${isDelivered ? (confirmed[o.id] ? badge("Delivery confirmed") : button("Confirm delivery", "confirm-delivery", o.id, "solid")) : ""}${dispute ? badge("Dispute: " + (dispute.status || "Opened"), "red") : canDispute ? button("Open dispute", "dispute", o.id) : ""}${hasReturn
            ? link("View return status", url("orders", { tab: "returns" }), "quiet")
            : isDelivered ? button("Request a return", "return", o.id) : ""}</div></article>`;
        }).join("")}</div>`
        : empty(
            "No orders yet",
            "Demo orders placed on this device will appear here.",
            actionLink("Browse products", "/"),
          ))
  );
}
function comparisonPage() {
  const rows = [...compared].map((id) => byId.get(id));
  const facts = [
    ["Product", (x) => link(x.name, url("product", { id: x.id }))],
    ["Retail price", (x) => cash(x.price)],
    ["Offer", (x) => x.discount + "% off"],
    ["Category", (x) => categoryName(x)],
    ["Seller", (x) => storeFor(x).name],
    ["Available options", (x) => variantsFor(x).join(", ")],
    ["Bulk price (50 units)", (x) => cash(bulkUnitPrice(x, 50)) + " / unit"],
  ];
  return (
    crumb("Compare") +
    heading("Compare products", "Review up to four products side by side.") +
    (rows.length
      ? `<div class="surface pad table-wrap"><table class="commerce-table compare-table"><thead><tr><th scope="col">Product</th>${rows.map((x) => `<th scope="col">${productImage(x)}${button("Remove", "compare", x.id)}</th>`).join("")}</tr></thead><tbody>${facts.map(([label, read]) => `<tr><th scope="row">${label}</th>${rows.map((x) => `<td>${label === "Product" ? read(x) : esc(read(x))}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
      : empty(
          "No products to compare",
          "Open a product and select Compare product.",
          actionLink("Shop products", "/"),
        ))
  );
}
function couponTerms(c) {
  return `${c.off ? cash(c.off) + " off" : (c.percent || 0) + "% off"} · min ${cash(c.min || 0)}${c.cap && c.cap !== Infinity ? " · max " + cash(c.cap) + " off" : ""} · ${esc(c.source || "")}`;
}
function couponsWallet() {
  const clipped = clippedCoupons();
  const all = allCoupons();
  /* Store coupons first: the old slice(0, 12) over NOOK10 + product coupons
     silently cut URBAN5 / FORMA8 / COMMON5 out of this list entirely. */
  const storeCodes = Object.values(STORE_COUPONS).map((s) => s.code);
  const available = [
    all.NOOK10,
    ...storeCodes.map((code) => all[code]),
    ...Object.values(all).filter((c) => c.code !== "NOOK10" && !storeCodes.includes(c.code)),
  ].filter(Boolean);
  return `<section class="surface pad"><h2>Coupons wallet</h2><p class="muted">Clip coupons here, then apply up to 3 stacked codes at demo checkout. Demo coupons have no expiry date.</p>${clipped.length ? `<ul class="wallet-list">${clipped.map((code) => {
    const c = all[code];
    if (!c) return `<li><div><strong>${esc(code)}</strong><small>No longer available</small></div><div class="pdp-shortcuts">${button("Remove", "unclip-coupon", code)}</div></li>`;
    return `<li><div><strong>${esc(code)}</strong><small>${couponTerms(c)}</small></div><div class="pdp-shortcuts">${button("Apply at checkout", "apply-coupon", code, "solid")}${button("Remove", "unclip-coupon", code)}</div></li>`;
  }).join("")}</ul>` : `<p class="muted">No coupons clipped yet.</p>`}<h3>Available coupons</h3><ul class="wallet-list">${available.map((c) => `<li><div><strong>${esc(c.code)}</strong><small>${couponTerms(c)}</small></div>${clipped.includes(c.code) ? `<span class="muted">Clipped ✓</span>` : button("Clip", "clip-coupon", c.code, "solid")}</li>`).join("")}</ul>${actionLink("Go to checkout", url("checkout"))}</section>`;
}
function coinsWallet() {
  const d = coinsData();
  const checkedIn = d.lastCheckin === todayStr();
  const visitedToday = d.lastVisit === todayStr();
  const value = Math.floor((d.balance || 0) / 100) * 10;
  return `<section class="surface pad"><h2>My Coins</h2><p class="coins-balance"><strong>${d.balance || 0}</strong> coins</p><p class="muted">${value ? `Worth ${cash(value)} off at checkout` : "Earn 100 coins to save ৳10 at checkout"} · 100 coins = ৳10 off (up to half the subtotal). Coins don't expire in this demo.</p><div class="pdp-shortcuts">${checkedIn ? badge("Checked in today ✓") : button("Daily check-in · +20 coins", "checkin", "", "solid")}</div>${visitedToday ? `<p class="muted">Daily visit +10 coins awarded today ✓</p>` : ""}<h3>How to earn</h3><ul class="earn-list"><li>Daily visit — +10 coins (awarded once a day when you open Nook)</li><li>Daily check-in — +20 coins</li><li>Save an item to your wishlist — +5 coins (once per item)</li><li>Confirm a delivery — +5 coins</li><li>Extra 1% off Choice items — when you pay with coins at checkout (needs 100+ coins)</li></ul><h3>Recent activity</h3>${(d.history || []).length ? `<ul class="wallet-list">${d.history.map((h) => `<li><div><strong>${esc(h.label)}</strong><small>${esc(h.at)}</small></div><span>${h.amount > 0 ? "+" : ""}${h.amount}</span></li>`).join("")}</ul>` : `<p class="muted">No coin activity yet.</p>`}</section>`;
}
function paymentTab() {
  const methods = read("payments", []);
  return `<section class="surface pad"><h2>Saved payment methods</h2>${note("Demo only — only the last 4 digits are stored on this device. No real card or wallet is charged.")}${methods.length ? `<ul class="wallet-list">${methods.map((m) => `<li><div><strong>${esc(m.label)}</strong><small>${esc(m.kind)} ···· ${esc(m.last4)}${m.detail ? " · " + esc(m.detail) : ""}</small></div><div class="pdp-shortcuts">${button("Remove", "remove-payment", m.id)}</div></li>`).join("")}</ul>` : `<p class="muted">No payment methods saved yet.</p>`}<h3>Add a method (demo)</h3><form class="suite-form" data-form="payment"><label>Method<select name="kind"><option>Card</option><option>bKash</option><option>Nagad</option><option>Rocket</option></select></label>${field("Label (e.g. Visa)", "label", 'required maxlength="40"')}${field("Last 4 digits", "last4", 'required maxlength="4" pattern="[0-9]{4}" inputmode="numeric"')}${field("Name on method (optional)", "detail", 'maxlength="60"')}<button class="solid">Save payment method</button></form></section>`;
}
function addressesTab() {
  const list = read("addresses", []);
  return `<section class="surface pad"><h2>Saved addresses</h2>${note("Saved on this device only. The default address pre-fills the checkout form.")}${list.length ? `<ul class="wallet-list">${list.map((a) => `<li><div><strong>${esc(a.label)}</strong><small>${esc(a.recipient)} · ${esc(a.address)}${a.postal ? ", " + esc(a.postal) : ""}, ${esc(a.city)}${a.phone ? " · " + esc(a.phone) : ""}</small></div><div class="pdp-shortcuts">${a.default ? badge("Default") : button("Set default", "default-address", a.id)}${button("Edit", "edit-address", a.id)}${button("Remove", "remove-address", a.id)}</div></li>`).join("")}</ul>` : `<p class="muted">No addresses saved yet.</p>`}<h3>Add an address</h3><form class="suite-form" data-form="address">${field("Label (e.g. Home)", "label", 'required maxlength="40"')}${field("Recipient name", "recipient", 'required maxlength="80"')}${field("Phone (optional)", "phone", 'type="tel" maxlength="20" pattern="01[3-9][0-9]{8}" title="Enter a Bangladeshi mobile number, e.g. 01712345678"')}<label>City<select name="city">${deliveryCities.map((city) => `<option>${city}</option>`).join("")}</select></label>${field("Address", "address", 'required maxlength="160"')}${field("Postal code", "postal", 'maxlength="10" inputmode="numeric"')}<label class="facet-check"><input type="checkbox" name="makeDefault"> Make this my default address</label><button class="solid">Save address</button></form></section>`;
}
function accountPage() {
  const tabs = [
    ["overview", "Overview"],
    ["saved", "Wishlist"],
    ["profile", "Profile"],
    ["addresses", "Addresses"],
    ["payment", "Payment"],
    ["messages", "Messages"],
    ["coupons", "My Coupons"],
    ["coins", "My Coins"],
    ["followed", "Followed stores"],
    ["recent", "Recently viewed"],
  ];
  const tab = tabs.some((x) => x[0] === p.get("tab"))
    ? p.get("tab")
    : "overview";
  const profile = read("profile", {});
  let content;
  if (tab === "saved")
    content = saved.size
      ? tiles([...saved].map((id) => byId.get(id)), false, true)
      : empty("Your wishlist is empty", "Save a product to find it here.", actionLink("Browse products", "/"));
  else if (tab === "recent") {
    const visited = read("recent", [])
      .map((id) => byId.get(id))
      .filter(Boolean);
    content = visited.length
      ? tiles(visited)
      : empty(
          "No products viewed",
          "Recently opened product pages will appear here.",
          actionLink("Browse products", "/"),
        );
  } else if (tab === "profile")
    content = `<section class="surface pad"><h2>Local profile</h2>${note("Saved on this device only — there is no Nook account or sign-in.")}<form class="suite-form" data-form="profile">${field("Display name", "name", `required maxlength="70" value="${esc(profile.name ?? "")}"`)}${field("Email (optional)", "email", `type="email" maxlength="120" value="${esc(profile.email ?? "")}"`)}${field("Phone (optional)", "phone", `type="tel" maxlength="20" value="${esc(profile.phone ?? "")}"`)}${field("Preferred city", "city", `maxlength="70" value="${esc(profile.city ?? "")}"`)}<button class="solid">Save profile</button></form></section>`;
  else if (tab === "payment")
    content = paymentTab();
  else if (tab === "addresses")
    content = addressesTab();
  else if (tab === "messages") {
    const drafts = read("messages", []);
    const threads = read("seller-messages", []);
    content = drafts.length
      ? `<section class="surface pad">${drafts
          .map((x) => {
            /* Seller replies live on the matching Seller Center thread
               (TH-DRAFT-<id>); seeded threads are other buyers, never shown. */
            const replies = (threads.find((t) => t.id === "TH-DRAFT-" + x.id)?.messages ?? []).filter((m) => m.from === "seller");
            return `<article class="list-line"><div><strong>${esc(stores.find((s) => s.id === x.supplier)?.name ?? "Supplier")}</strong><small>${esc(x.message)}</small>${x.at ? `<small>${esc(x.at)}</small>` : ""}${replies.map((r) => `<p class="store-description">Seller reply: ${esc(r.text)}${r.at ? ` <small class="muted">${esc(String(r.at).slice(0, 10))}</small>` : ""}</p>`).join("")}</div><div class="pdp-shortcuts">${replies.length ? badge("Seller replied") : badge("Local draft")}${button("Delete", "delete-message", x.id)}</div></article>`;
          })
          .join("")}</section>`
      : empty(
          "No messages",
          "Contact a sample supplier to save a draft.",
          actionLink("Browse suppliers", url("suppliers")),
        );
  }
  else if (tab === "coupons")
    content = couponsWallet();
  else if (tab === "coins")
    content = coinsWallet();
  else if (tab === "followed")
    content = followedStores.length
      ? `<div class="supplier-grid">${[...followedStores].map((id) => {
          const store = stores.find((s) => s.id === id)
            ?? read("seller-registered-stores", []).find((s) => s.id === id || s.slug === id);
          if (!store) return "";
          const stats = storeStats(store);
          return `<article class="surface supplier-card"><span class="seller-avatar">${esc(store.initial ?? store.name?.slice(0, 1) ?? "?")}</span><h2>${esc(store.name)}</h2><p>${esc(store.focus)} · ${esc(store.city)}</p><p class="muted"><span class="stars">${stars(storeRating(store))}</span> <strong>${storeRating(store)}</strong> · <strong>${stats.feedback}%</strong> positive feedback · <strong>${stats.followers + 1}</strong> followers</p>${actionLink("Visit storefront", url("store", { id: store.id }))} ${button("Unfollow", "follow-store", store.id)}</article>`;
        }).join("")}</div>`
      : empty("No stores followed", "Follow a store from any product page.", actionLink("Browse products", "/"));
  else
    content = `<div class="supplier-grid">${[
      ["Orders & returns", url("orders")],
      ["Wishlist · " + saved.size, url("account", { tab: "saved" })],
      ["Sourcing requests", url("rfq")],
      ["Messages", url("account", { tab: "messages" })],
      ["Coupons · " + clippedCoupons().length + " clipped", url("account", { tab: "coupons" })],
      ["My Coins · " + (coinsData().balance || 0) + " coins", url("account", { tab: "coins" })],
      ["Followed stores · " + followedStores.size, url("account", { tab: "followed" })],
      ["Delivery profile", url("account", { tab: "profile" })],
    ]
      .map(
        ([label, path]) =>
          `<a class="surface account-tile" href="${path}"><strong>${label}</strong><span>↗</span></a>`,
      )
      .join("")}</div>`;
  return (
    crumb("Account") +
    heading(
      profile.name ? "Welcome, " + profile.name : "Your account",
      "Manage your shopping and sourcing activity.",
    ) +
    `<div class="section-tabs account-tabs">${tabs.map(([id, name]) => `<a href="${url("account", { tab: id })}" aria-current="${tab === id ? "page" : "false"}">${name}</a>`).join("")}</div>` +
    content
  );
}
function supportPage(protection = false) {
  const entries = protection
    ? [
        [
          "Shipping & delivery",
          "Delivery times and costs are estimates in this preview. Review them before checkout or in your quote request.",
        ],
        [
          "Returns & refunds",
          "Eligible items can be returned within the example seven-day window. Use Orders & returns to try the request flow.",
        ],
        [
          "Payments & disputes",
          "The checkout is simulated. Dispute support, payment protection, and refunds require integration with a live store.",
        ],
      ]
    : [
        [
          "How do I track an order?",
          "Open Orders & returns, select an order, and choose Track order.",
        ],
        [
          "How do I contact a supplier?",
          "Open a supplier storefront and choose Contact supplier to save a local draft.",
        ],
        [
          "How do I buy in bulk?",
          "Open Wholesale or choose the Wholesale tab on a product, then request a quote.",
        ],
        [
          "Can I return a product?",
          "Open Orders & returns to start a demo request.",
        ],
      ];
  return (
    crumb(protection ? "Buyer protection" : "Help center") +
    heading(
      protection ? "Buyer protection" : "How can we help?",
      "Shipping, payments, returns, and sourcing.",
    ) +
    `<section class="surface pad faq">${entries.map(([q, a]) => `<details><summary>${q}</summary><p>${a}</p></details>`).join("")}</section>`
  );
}
function paint() {
  paintHeader();
  dailyVisitAward();
  const pages = {
    categories: categoriesPage,
    search: searchPage,
    department: departmentPage,
    product: productPage,
    global: () => wholesalePage(true),
    wholesale: () => wholesalePage(false),
    suppliers: suppliersPage,
    samples: samplesPage,
    trade: tradePage,
    store: storePage,
    rfq: rfqPage,
    cart: cartPage,
    checkout: checkoutPage,
    orders: orderPage,
    account: accountPage,
    compare: comparisonPage,
    help: () => supportPage(false),
    protection: () => supportPage(true),
    seller: () => sellerPage(p),
    "seller-register": () => sellerRegisterPage(p),
  };
  main.classList.toggle("seller-main", view === "seller" || view === "seller-register");
  main.innerHTML = (
    Object.hasOwn(pages, view)
      ? pages[view]
      : () =>
          empty(
            "Page not found",
            "Return to the marketplace.",
            actionLink("Shop now", "/"),
          )
  )();
  document.title =
    (main.querySelector("h1")?.textContent ?? "Nook Market") + " · Nook Market";
  const checkout = main.querySelector('[data-form="checkout"]');
  if (checkout) recordCheckoutPreview(checkoutEntries(checkout));
  if (view === "store" && merchant && $("store-page"))
    bindStorefrontPage($("store-page"), merchant, products.filter((x) => storeFor(x).id === merchant.id));
  if (view === "categories")
    $("directory-count").textContent = departments.length + " departments";
}
function downloadGuide(entry, specsheet = false) {
  const lines = specsheet
    ? ["NOOK MARKET — PRODUCT SPECIFICATIONS (DEMO)", "", `Product: ${entry.name}`, `SKU: ${entry.id.toUpperCase()}`, `Category: ${categoryName(entry)}`, `Brand: ${entry.brand ?? "—"}`, `Price: ${cash(entry.price)}${entry.discount ? ` (was ${cash(entry.original)}, ${entry.discount}% off)` : ""}`, `Rating: ${ratingFor(entry).toFixed(1)} / 5 · ${salesFor(entry)} sold`, `Variants: ${variantsFor(entry).join(", ")}`, `Attributes: ${Object.entries(entry.attributes || {}).map(([k, v]) => `${k}: ${v}`).join("; ") || "—"}`, `Seller: ${storeFor(entry).name} (${storeFor(entry).city})`, "", "Generated on this device from the listing. Demo document — not an official manufacturer sheet."]
    : ["NOOK MARKET — USER MANUAL (DEMO)", "", `Product: ${entry.name}`, "", "1. Getting started", "   Check the package contents against the listing. Keep the packaging until you have tried the item.", "2. Everyday use", "   Follow the care notes for the material listed in the specifications. If anything feels wrong, stop using it and contact the seller.", "3. Cleaning & care", "   Wipe clean with a dry or slightly damp cloth unless the listing says otherwise.", "4. Returns", "   Eligible items can be returned within the example 7-day window from Orders & returns.", "", "Generated on this device from the listing. Demo document — not an official manufacturer manual."];
  const blob = new Blob([lines.join("\n")], { type: "text/plain" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = entry.id + (specsheet ? "-specifications.txt" : "-user-manual.txt");
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  notify("Demo document downloaded");
}
function addCart() {
  const key = cartKey(item, chosen);
  /* F2-01/F3-01: the cap is per product across variants, not per variant
     key — a 1-pc-capped product can't be added once per size. */
  const cap = qtyCap(item);
  if (cartProductTotal(item, Object.entries(cart)) + amount > cap) {
    notify(`Max ${cap} pc/shopper at this price`);
    return;
  }
  const next = Math.min(cap, (cart[key] ?? 0) + amount);
  if (!available(item)) {
    notify("This item is unavailable.");
    return;
  }
  cart[key] = next;
  write("cart", cart);
  paintHeader();
  notify("Added to your cart");
}
function updateAmount(input) {
  const raw = Number(input.value);
  const min = buyMode === "bulk" ? 20 : 1,
    max = buyMode === "bulk" ? 9999 : qtyCap(item);
  amount = Math.max(min, Math.min(max, Math.trunc(raw) || min));
  input.value = amount;
  if ($("buy-estimate")) {
    $("buy-estimate").textContent =
      t("Estimated subtotal: ", "আনুমানিক উপমোট: ") + cash(bulkUnitPrice(item, amount) * amount);
    document.querySelector(".purchase-price .money").textContent = cash(
      bulkUnitPrice(item, amount),
    );
  }
  /* F2-04: retail live subtotal + unit price follow the bundle threshold. */
  if ($("buy-subtotal")) {
    $("buy-subtotal").textContent =
      t("Subtotal: ", "উপমোট: ") + cash(effectiveUnitPrice(item, amount) * amount);
    document.querySelector(".purchase-price .money").textContent = cash(
      effectiveUnitPrice(item, amount),
    );
  }
}
function showForm(action, value) {
  if (action === "buyer-quote") {
    const request = read("quotes", []).find((entry) => entry.id === value);
    if (!request?.offer) return;
    const { unit, quantity, days, notes } = request.offer;
    modal(
      "Offer for " + request.product,
      `<p class="muted">${esc(request.id)} · ${esc(request.destination)}</p><dl class="facts"><div><dt>${local("Quantity")}</dt><dd>${quantity} units</dd></div><div><dt>Unit price</dt><dd>${cash(unit)}</dd></div><div><dt>Offer total</dt><dd>${cash(unit * quantity)}</dd></div><div><dt>Lead time</dt><dd>${days} days</dd></div></dl>${notes ? `<p class="store-description">${esc(notes)}</p>` : ""}${
        request.decision
          ? badge(request.decision, "red")
          : `<form class="suite-form" data-form="buyer-quote">${note("Save your decision in this demo.")}<input type="hidden" name="id" value="${esc(value)}"><div class="pdp-shortcuts"><button class="solid" name="decision" value="Accepted">Accept offer</button><button class="quiet" name="decision" value="Declined">Decline offer</button></div></form>`
      }`,
    );
    return;
  }
  if (action === "quote" || action === "sample") {
    const target = byId.get(value);
    modal(
      action === "sample" ? "Request a sample" : "Request a quote",
      quoteForm(
        target,
        target ? storeFor(target).id : null,
        action === "sample",
      ),
    );
    return;
  }
  if (action === "message") {
    modal(
      "Contact supplier",
      `<form class="suite-form" data-form="message"><input name="supplier" type="hidden" value="${esc(value)}">${note("Your draft stays on this device.")}<label>Message<textarea name="message" required maxlength="500" rows="5"></textarea></label><button class="solid">Save message draft</button></form>`,
    );
    return;
  }
  if (action === "question") {
    modal(
      "Ask a question",
      `<form class="suite-form" data-form="question"><label>Your question<textarea name="text" required maxlength="300" rows="3"></textarea></label><button class="solid">Save question</button></form>`,
    );
    return;
  }
  if (action === "review") {
    modal(
      "Write a review",
      `<form class="suite-form" data-form="review"><label>Rating<select name="stars"><option value="5">5 stars</option><option value="4">4 stars</option><option value="3">3 stars</option><option value="2">2 stars</option><option value="1">1 star</option></select></label>${field("Title", "title", 'required maxlength="80"')}<label>Review<textarea name="copy" required maxlength="400" rows="3"></textarea></label><button class="solid">Save local review</button></form>`,
    );
    return;
  }
  if (action === "return") {
    modal(
      "Request a return",
      `<form class="suite-form" data-form="return"><input type="hidden" name="order" value="${esc(value)}"><label>Reason for return<select name="reason"><option>Item did not match description</option><option>Wrong size</option><option>Damaged in transit</option><option>Other</option></select></label><label>Details (optional)<textarea name="note" rows="3" maxlength="300" placeholder="What arrived, and what is wrong with it?"></textarea></label><button class="solid">Save return request</button></form>`,
    );
    return;
  }
  if (action === "dispute") {
    modal(
      "Open a dispute",
      `<form class="suite-form" data-form="dispute"><input type="hidden" name="order" value="${esc(value)}">${note("Demo dispute — saved in this browser and shown under Orders → Return requests.")}<label>What went wrong?<select name="reason"><option>Item not received</option><option>Item not as described</option><option>Damaged item</option><option>Refund not received</option></select></label><label>Details<textarea name="details" rows="3" maxlength="300" placeholder="Describe the problem"></textarea></label><button class="solid">Open dispute</button></form>`,
    );
    return;
  }
  if (action === "edit-address") {
    const a = read("addresses", []).find((x) => x.id === value);
    if (!a) return;
    modal(
      "Edit address",
      `<form class="suite-form" data-form="address"><input type="hidden" name="id" value="${esc(a.id)}">${field("Label (e.g. Home)", "label", `required maxlength="40" value="${esc(a.label ?? "")}"`)}${field("Recipient name", "recipient", `required maxlength="80" value="${esc(a.recipient ?? "")}"`)}${field("Phone (optional)", "phone", `type="tel" maxlength="20" pattern="01[3-9][0-9]{8}" title="Enter a Bangladeshi mobile number, e.g. 01712345678" value="${esc(a.phone ?? "")}"`)}<label>City<select name="city">${deliveryCities.map((city) => `<option ${city === a.city ? "selected" : ""}>${city}</option>`).join("")}</select></label>${field("Address", "address", `required maxlength="160" value="${esc(a.address ?? "")}"`)}${field("Postal code", "postal", `maxlength="10" inputmode="numeric" value="${esc(a.postal ?? "")}"`)}<label class="facet-check"><input type="checkbox" name="makeDefault" ${a.default ? "checked" : ""}> Make this my default address</label><button class="solid">Save address</button></form>`,
    );
    return;
  }
  if (action === "delivery") {
    modal(
      "Delivery location",
      `<form class="suite-form" data-form="delivery"><label>${local("City")}<select name="city">${deliveryCities.map((city) => `<option value="${city}" ${city === deliveryCity() ? "selected" : ""}>${local(city)}</option>`).join("")}</select></label><button class="solid">Update estimate</button></form>`,
    );
  }
}
document.addEventListener("click", (event) => {
  const control = event.target.closest("[data-do]");
  if (!control) return;
  const action = control.dataset.do,
    value = control.dataset.value;
  if (action === "gallery") {
    document
      .querySelectorAll(".pdp-thumb")
      .forEach((x) => x.setAttribute("aria-pressed", String(x === control)));
    const media = $("pdp-main-media");
    if (!media) return;
    if (value === "video" && item.video)
      media.innerHTML = `<video class="pdp-video" controls src="${esc(item.video)}" aria-label="Product video"></video><p class="muted">Product video (demo)</p>`;
    else media.innerHTML = mainMediaHTML(item);
  } else if (action === "manual" || action === "specsheet") {
    downloadGuide(item, action === "specsheet");
  } else if (action === "follow-store") {
    const id = value;
    if (followedStores.has(id)) followedStores.delete(id);
    else followedStores.add(id);
    write("followed-stores", [...followedStores]);
    paint();
    notify(followedStores.has(id) ? "Store followed" : "Store unfollowed");
  } else if (action === "clip-coupon") {
    const clipped = clippedCoupons();
    if (!clipped.includes(value)) write("clipped-coupons", [...clipped, value]);
    paint();
    notify(value + " clipped to your coupons wallet");
  } else if (action === "unclip-coupon") {
    write("clipped-coupons", clippedCoupons().filter((c) => c !== value));
    paint();
    notify(value + " removed from your wallet");
  } else if (action === "apply-coupon") {
    if (!allCoupons()[value]) { notify(value + " is no longer available"); return; }
    if (appliedCoupons.includes(value)) { notify(value + " is already applied"); return; }
    if (appliedCoupons.length >= 3) { notify("You can stack up to 3 coupons in this demo"); return; }
    /* F3-06: same min + scope validation as the checkout promo form —
       refuse a ৳0 code with the reason instead of adding it. */
    const entries = Object.entries(cart);
    const refusal = couponRefusal(value, subtotal(entries), entries);
    if (refusal) { notify(refusal); return; }
    appliedCoupons = [...appliedCoupons, value];
    write("applied-coupons", appliedCoupons);
    /* On the checkout page itself, navigating away reloads the page and
       wipes the typed shipping details — refresh the totals in place. */
    if (view === "checkout") {
      refreshCheckoutTotal();
      notify(value + " applied");
    } else {
      location.href = url("checkout");
    }
  } else if (action === "remove-coupon") {
    appliedCoupons = appliedCoupons.filter((c) => c !== value);
    write("applied-coupons", appliedCoupons);
    refreshCheckoutTotal();
    notify(value + " removed");
  } else if (action === "checkin") {
    const d = coinsData();
    if (d.lastCheckin === todayStr()) { notify("Already checked in today"); return; }
    d.lastCheckin = todayStr();
    write("coins", d);
    addCoins(20, "Daily check-in");
    paint();
    notify("Checked in · +20 coins");
  } else if (action === "save-later") {
    if (!saveLater.includes(value)) saveLater = [...saveLater, value];
    delete cart[value];
    write("save-later", saveLater);
    write("cart", cart);
    paintHeader();
    paint();
    notify("Saved for later");
  } else if (action === "unsave-later") {
    const x = cartItem(value);
    if (!x || !available(x)) {
      /* Used to remove the item from Saved for later and still claim it
         moved back to the cart. */
      notify("This item is unavailable right now.");
      return;
    }
    saveLater = saveLater.filter((k) => k !== value);
    write("save-later", saveLater);
    cart[value] = Math.min(qtyCap(x), 1);
    write("cart", cart);
    paintHeader();
    paint();
    notify("Moved back to cart");
  } else if (action === "remove-later") {
    saveLater = saveLater.filter((k) => k !== value);
    write("save-later", saveLater);
    paint();
  } else if (action === "confirm-delivery") {
    const done = read("delivered-confirmed", {});
    if (done[value]) { notify("Delivery already confirmed"); return; }
    done[value] = true;
    write("delivered-confirmed", done);
    addCoins(5, "Confirmed delivery");
    paint();
    notify("Delivery confirmed · +5 coins");
  } else if (action === "helpful") {
    const voted = read("review-helpful-voted", []);
    if (voted.includes(value)) { notify("You already voted this helpful"); return; }
    const votes = read("review-helpful", {});
    votes[value] = (votes[value] ?? 0) + 1;
    write("review-helpful", votes);
    write("review-helpful-voted", [...voted, value]);
    selectTab("reviews");
    notify("Thanks for your feedback");
  } else if (action === "hist-filter") {
    reviewFilter = value;
    selectTab("reviews");
  } else if (action === "ship-option") {
    shipOption = value;
    write("ship-option", value);
    document.querySelectorAll(".ship-option").forEach((x) => x.classList.toggle("selected", x === control));
    /* The PDP fee line used to keep showing the Standard fee after an
       Express/Economy pick. */
    const feeLine = $("pdp-ship-fee");
    if (feeLine && item) {
      const picked = shipOptionsFor(deliveryCity(), item).find((o) => o.id === value);
      feeLine.textContent = `Shipping ${picked && picked.fee ? "from " + cash(picked.fee) : "Free"} · Get it by ${picked?.range ?? deliveryRange(deliveryCity()).label}`;
    }
  } else if (action === "add-quick") {
    const entry = byId.get(value);
    if (!entry || !available(entry)) { notify("This item is unavailable."); return; }
    const key = cartKey(entry, variantsFor(entry)[0]);
    const cap = qtyCap(entry);
    if (cartProductTotal(entry, Object.entries(cart)) >= cap) { notify(`Max ${cap} pc/shopper at this price`); return; }
    cart[key] = Math.min(cap - (cartProductTotal(entry, Object.entries(cart)) - (cart[key] ?? 0)), (cart[key] ?? 0) + 1);
    write("cart", cart);
    paintHeader();
    notify("Added to your cart");
  } else if (action === "zoom")
    modal(
      item.name,
      `<img class="zoom-image" src="${image(item)}" alt="${esc(item.name)}">`,
    );
  else if (action === "variant") {
    chosen = value;
    $("selected-variant").textContent = value;
    document
      .querySelectorAll(".variant")
      .forEach((x) => x.setAttribute("aria-pressed", String(x === control)));
  } else if (action === "buy-mode") {
    buyMode = value;
    amount = value === "bulk" ? 20 : 1;
    document
      .querySelectorAll(".choice-toggle button")
      .forEach((x) => x.setAttribute("aria-pressed", String(x === control)));
    $("buy-content").innerHTML = buyContent();
  } else if (action === "product-tab") {
    event.preventDefault();
    selectTab(
      value,
      control.tagName === "A" || !control.closest(".section-tabs"),
    );
  } else if (action === "store-tab") {
    document
      .querySelectorAll(".store-tabs button")
      .forEach((x) => x.setAttribute("aria-pressed", String(x === control)));
    $("store-content").innerHTML = storeSection(value);
  } else if (action === "save") {
    const existed = saved.delete(value);
    if (!existed) {
      saved.add(value);
      /* +5 coins once per item — without this, save / remove / save re-farmed +5. */
      const awarded = read("coins-wishlist-awarded", []);
      if (!awarded.includes(value)) {
        write("coins-wishlist-awarded", [...awarded, value]);
        addCoins(5, "Saved an item");
      }
    }
    write("saved", [...saved]);
    control.textContent = existed ? local("Save to wishlist") : local("Saved to wishlist");
    notify(existed ? "Removed from wishlist" : "Saved to wishlist");
  } else if (action === "unsave") {
    saved.delete(value);
    write("saved", [...saved]);
    paint();
    notify("Removed from wishlist");
  } else if (action === "delete-message") {
    /* Deletes the buyer's inbox copy only; a thread already surfaced in
       Seller Center stays there (seller-side data, owned by seller.js). */
    write("messages", read("messages", []).filter((x) => x.id !== value));
    paint();
    notify("Message deleted");
  } else if (action === "remove-payment") {
    write("payments", read("payments", []).filter((m) => m.id !== value));
    paint();
    notify("Payment method removed");
  } else if (action === "remove-address") {
    write("addresses", read("addresses", []).filter((a) => a.id !== value));
    paint();
    notify("Address removed");
  } else if (action === "default-address") {
    write("addresses", read("addresses", []).map((a) => ({ ...a, default: a.id === value })));
    paint();
    notify("Default address updated");
  } else if (action === "compare-supplier") {
    if (!stores.some((store) => store.id === value)) return;
    if (!selectedSuppliers.delete(value)) selectedSuppliers.add(value);
    write("compared-suppliers", [...selectedSuppliers]);
    paint();
    document.querySelector(`[data-do="compare-supplier"][data-value="${value}"]`)?.focus({ preventScroll: true });
  } else if (action === "compare") {
    const removed = compared.delete(value);
    if (!removed && compared.size >= 4) {
      notify("You can compare up to four products.");
      return;
    }
    if (!removed) compared.add(value);
    write("compare", [...compared]);
    if (view === "compare") paint();
    else
      control.textContent = removed
        ? "Compare product"
        : "Remove from comparison";
    notify(removed ? "Removed from comparison" : "Added to comparison");
  } else if (action === "share") {
    (navigator.clipboard?.writeText(location.href) ?? Promise.reject())
      .then(() => notify("Product link copied"))
      .catch(() =>
        modal(
          "Product link",
          `<input aria-label="Product URL" readonly value="${esc(location.href)}">`,
        ),
      );
  } else if (action === "add-detail" || action === "buy-now") {
    updateAmount($("purchase-qty"));
    if (action === "buy-now")
      location.href = url("checkout", {
        id: item.id,
        buy: "now",
        qty: amount,
        variant: chosen,
      });
    else addCart();
  } else if (action === "cart-remove") {
    delete cart[value];
    write("cart", cart);
    paint();
  } else if (action === "track") {
    const found = read("orders", []).find((o) => o.id === value);
    if (found) {
      const steps = ["Order placed", "Processing", "Shipped", "Delivered"];
      const status = read("seller-order-status", {})[value] ?? "Order placed";
      /* "Cancelled" and "Completed" are not timeline steps: the old code
         clamped both to "Order placed" as current. */
      if (status === "Cancelled") {
        modal("Track " + value, `<p>This demo order was cancelled.</p>`);
      } else {
        const current = status === "Completed" ? steps.length - 1 : Math.max(0, steps.indexOf(status));
        const ship = shipOptionsFor(found.city, null).find((s) => s.id === (found.shipOption || "standard"));
        modal(
          "Track " + value,
          `${ship ? `<p class="muted">Delivery: ${esc(ship.name)} · ${esc(ship.eta)}${found.phone ? ` · ${esc(found.phone)}` : ""}</p>` : ""}<ol class="timeline">${steps.map((step, i) => `<li class="${i < current ? "done" : i === current ? "current" : ""}">${i === current ? `<strong>${step}</strong><small>Current demo status${status === "Completed" ? " · Completed" : ""}</small>` : step}</li>`).join("")}</ol>`,
        );
      }
    }
  } else if (sellerEvent(action, value, { modal, notify, paint })) return;
  else showForm(action, value);
});
document.addEventListener("input", (event) => {
  if (event.target.id === "department-search") {
    $("departments").innerHTML = departmentCards(event.target.value);
    $("directory-count").textContent =
      $("departments").querySelectorAll(".department-card").length +
      " departments";
  }
});
document.addEventListener("change", (event) => {
  const target = event.target;
  if (target.id === "purchase-qty") updateAmount(target);
  if (target.id === "review-filter") {
    reviewFilter = target.value;
    $("review-list").innerHTML = reviewList();
  }
  if (target.id === "bulk-filter") {
    $("bulk-grid").innerHTML = tiles(
      products.filter(
        (x) =>
          (view !== "global" || x.discount >= 20) &&
          (target.value === "all" || target.value === x.category),
      ),
      view !== "global",
    );
  }
  if (target.dataset.cartQty) {
    const id = target.dataset.cartQty;
    const x = cartItem(id);
    const cap = qtyCap(x);
    /* F3-14: a 0-stock line is removed instead of snapping back to qty 1. */
    if (cap === 0) delete cart[id];
    else cart[id] = Math.max(1, Math.min(cap, Math.trunc(Number(target.value)) || 1));
    write("cart", cart);
    paint();
  }
  if (target.id === "checkout-city") refreshCheckoutTotal();
  if (target.id === "use-coins") {
    useCoins = target.checked;
    write("use-coins", useCoins);
    refreshCheckoutTotal();
  }
  if (target.name === "ship-option") {
    shipOption = target.value;
    write("ship-option", shipOption);
    refreshCheckoutTotal();
  }
  if (target.id === "dept-sort") {
    const params = new URLSearchParams(location.search);
    params.set("sort", target.value);
    location.search = params.toString();
  }
  if (target.name === "sort" && target.getAttribute("form") === "search-sort-form") {
    document.getElementById("search-sort-form").submit();
  }
});
function refreshCheckoutTotal() {
  const form = main.querySelector('[data-form="checkout"]');
  if (!$("checkout-total") || !form) return;
  const sub = Number($("checkout-total").dataset.subtotal),
    entries = checkoutEntries(form),
    fee = checkoutShipFee($("checkout-city").value, entries),
    discount = couponValue(sub, entries),
    bonus = choiceBonus(entries),
    coins = coinsDiscount(Math.max(0, sub - discount - bonus));
  $("checkout-shipping").textContent = cash(fee);
  $("checkout-discount").textContent = discount
    ? "−" + cash(discount)
    : cash(0);
  if ($("checkout-coins")) $("checkout-coins").textContent = coins ? "−" + cash(coins) : cash(0);
  if ($("checkout-bonus")) $("checkout-bonus").textContent = bonus ? "−" + cash(bonus) : cash(0);
  $("checkout-total").textContent = cash(Math.max(0, sub + fee - discount - coins - bonus));
  if ($("applied-coupons")) $("applied-coupons").innerHTML = appliedCouponsHTML(sub, entries);
  /* The ship-option radio labels go stale when the city changes — re-render
     them from the live fees (the checked option is preserved). */
  const fieldset = $("ship-options-field");
  if (fieldset) fieldset.innerHTML = `<legend>Delivery options</legend>${checkoutShipOptions($("checkout-city").value, entries).map((o) => `<label class="ship-option-row"><input type="radio" name="ship-option" value="${o.id}" ${o.id === shipOption ? "checked" : ""}> <span><strong>${o.name}</strong> — ${o.fee ? cash(o.fee) : "Free"} · ${o.eta} · Get it by ${o.range}</span></label>`).join("")}`;
  recordCheckoutPreview(entries);
}
document.addEventListener("submit", (event) => {
  const form = event.target,
    type = form.dataset.form;
  if (!type) return;
  event.preventDefault();
  const value = Object.fromEntries(new FormData(form, event.submitter));
  let status = "Saved locally.";
  if (type === "coupon") {
    const code = normalizePromoCode(value.code);
    const known = allCoupons()[code];
    const sub = Number($("checkout-total").dataset.subtotal);
    const entries = checkoutEntries(form);
    let msg;
    if (!known) msg = "Code not found. Try NOOK10.";
    else if (appliedCoupons.includes(code)) msg = code + " is already applied.";
    else if (appliedCoupons.length >= 3) msg = "You can stack up to 3 coupons in this demo.";
    else if (sub < (known.min || 0)) msg = "This code requires a subtotal of " + cash(known.min) + ".";
    /* F3-06: scope is checked too — a code for a product/store not in
       this cart is refused with the reason, not "applied" at ৳0. */
    else if (couponRefusal(code, sub, entries)) msg = couponRefusal(code, sub, entries);
    else {
      appliedCoupons = [...appliedCoupons, code];
      write("applied-coupons", appliedCoupons);
      msg = code + " applied.";
    }
    $("coupon-status").textContent = msg;
    refreshCheckoutTotal();
    return;
  }
  if (type === "dispute") {
    /* F3-05: submit-side gate matching the order-card button — disputes
       open only once the order has shipped. */
    const orderStatus = read("seller-order-status", {})[value.order] ?? "Order placed";
    if (!["Shipped", "Delivered", "Completed"].includes(orderStatus)) {
      notify("Disputes open once the order has shipped (demo).");
      if (dialog.open) dialog.close();
      return;
    }
    const disputes = read("disputes", []);
    if (!disputes.some((d) => d.order === value.order))
      write("disputes", [{ order: value.order, reason: value.reason, details: value.details || "", at: todayStr(), status: "Opened" }, ...disputes]);
    status = "Dispute opened (demo)";
    paint();
  }
  if (type === "delivery") {
    write("delivery-city", value.city);
    sharedHeader.querySelector("[data-delivery-label]").textContent = local(value.city);
    $("ship-city").textContent = local(value.city);
    $("shipping-estimate").textContent = deliveryText(value.city);
  } else if (type === "quote") {
    write("quotes", [{ ...value, id: recordId("RFQ") }, ...read("quotes", [])]);
    status = "Request saved locally";
    if (view === "rfq") paint();
  } else if (type === "buyer-quote") {
    if (!["Accepted", "Declined"].includes(value.decision)) return;
    if (!updateQuote(value.id, { decision: value.decision }, (request) => request.offer && !request.decision)) return;
    paint();
    status = "Offer " + value.decision.toLowerCase();
  } else if (type === "message") {
    write("messages", [
      { ...value, id: recordId("MSG"), at: todayStr() },
      ...read("messages", []),
    ]);
    status = "Message draft saved";
  } else if (type === "question") {
    write("questions", [{ ...value, item: item.id }, ...read("questions", [])]);
    selectTab("questions");
  } else if (type === "review") {
    write("reviews", [
      {
        ...value,
        item: item.id,
        stars: Number(value.stars),
        name: "Local reviewer",
      },
      ...read("reviews", []),
    ]);
    selectTab("reviews");
  } else if (type === "payment") {
    if (!/^\d{4}$/.test(value.last4 || "")) {
      notify("Enter the last 4 digits.");
      return;
    }
    /* F3-15: dedupe on (kind + last4) — the same card can't be saved twice. */
    if (read("payments", []).some((m) => m.kind === value.kind && m.last4 === value.last4)) {
      notify("That payment method is already saved.");
      return;
    }
    write("payments", [{ ...value, id: recordId("PAY") }, ...read("payments", [])]);
    status = "Payment method saved (demo)";
    paint();
  } else if (type === "address") {
    const list = read("addresses", []);
    const makeDefault = value.makeDefault === "on";
    /* F3-15: edit keeps the record id (and its default unless the box
       says otherwise); a new address can be made default at creation. */
    if (value.id && list.some((a) => a.id === value.id)) {
      write("addresses", list.map((a) => a.id === value.id
        ? { ...a, ...value, default: makeDefault ? true : a.default }
        : { ...a, default: makeDefault ? false : a.default }));
    } else {
      write("addresses", [{ ...value, id: recordId("ADR"), default: makeDefault || !list.length }, ...list.map((a) => ({ ...a, default: makeDefault ? false : a.default }))]);
    }
    status = "Address saved";
    paint();
  } else if (type === "profile") {
    write("profile", value);
    paint();
  } else if (type === "return") {
    const returns = read("returns", []);
    if (!read("orders", []).some((order) => order.id === value.order)) return;
    /* Returns are only for delivered orders — the button is gated too, but
       the form can be opened directly, so enforce it here as well. */
    const orderStatus = read("seller-order-status", {})[value.order] ?? "Order placed";
    if (orderStatus !== "Delivered" && orderStatus !== "Completed") {
      notify("Returns open once the order is delivered (demo).");
      if (dialog.open) dialog.close();
      return;
    }
    if (!returns.some((entry) => entry.order === value.order))
      write("returns", [{ ...value, at: todayStr() }, ...returns]);
    status = "Return request saved";
    paint();
  } else if (type === "checkout") {
    const entries = checkoutEntries(form);
    if (!entries.length) return;
    /* F3-12: HTML `required` treats whitespace-only input as filled —
       reject blank-after-trim recipient/address, and a non-empty phone
       that isn't a Bangladeshi mobile number. */
    if (!(value.recipient || "").trim() || !(value.address || "").trim()) {
      notify("Enter a recipient name and delivery address.");
      return;
    }
    if (value.phone && !/^01[3-9]\d{8}$/.test(String(value.phone).trim())) {
      notify("Enter a Bangladeshi mobile number, e.g. 01712345678.");
      return;
    }
    const issue = checkoutStockIssue(entries);
    if (issue) {
      notify(issue);
      return;
    }
    const notes = {};
    for (const [key, val] of Object.entries(value))
      if (key.startsWith("note-") && String(val).trim()) notes[key.slice(5)] = String(val).trim();
    const sub = subtotal(entries);
    const bonus = choiceBonus(entries);
    const coinsUsed = coinsDiscount(Math.max(0, sub - couponValue(sub, entries) - bonus));
    if (coinsUsed > 0) {
      const d = coinsData();
      d.balance = Math.max(0, (d.balance || 0) - coinsUsed * 10);
      d.history = [{ label: "Spent at checkout", amount: -coinsUsed * 10, at: todayStr() }, ...(d.history || [])].slice(0, 20);
      write("coins", d);
    }
    /* F4-02: a seller code that discounted this order consumes one use. */
    bumpSellerCouponUsage(appliedCoupons, sub, entries);
    const order = {
      id: recordId("NK"),
      items: entries,
      /* F3-07: snapshot per-line unit price + line total at submit time so
         order history never drifts when bundles/promotions change. */
      lines: entries.map(([id, n]) => {
        const x = cartItem(id);
        const unit = x ? effectiveUnitPrice(x, n) : 0;
        return { id, qty: n, unit, total: unit * n };
      }),
      createdAt: new Date().toISOString(),
      recipient: (value.recipient || "").trim(),
      address: (value.address || "").trim(),
      phone: (value.phone || "").trim(),
      city: value.city,
      payment: value.payment,
      shipOption,
      notes,
      coinsUsed,
      choiceBonus: bonus,
      total: Math.max(0, sub + checkoutShipFee(value.city, entries) - couponValue(sub, entries) - coinsUsed - bonus),
      coupon: appliedCoupons.join(", "),
    };
    appliedCoupons = [];
    write("applied-coupons", appliedCoupons);
    useCoins = false;
    write("use-coins", false);
    write("orders", [order, ...read("orders", [])]);
    const preview = read("checkout-preview", null);
    if (preview?.signature === JSON.stringify(entries)) write("checkout-preview", null);
    if (!form.dataset.direct) {
      cart = {};
      write("cart", cart);
    }
    write("just-placed-order", order.id);
    location.href = url("orders");
    return;
  } else if (!sellerSubmit(type, value, { notify, paint })) return;
  if (dialog.open) dialog.close();
  notify(status);
});
paint();
