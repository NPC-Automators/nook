import { available, ratingFor, stockFor, salesFor, findResults, findResultsRemote, refreshBrands, refreshDepartments, searchState, subResultCounts } from "./discovery.js";
import { icons } from "./icons.js";
import { label as local, t } from "./store-language.js";
import { storefrontHeader, bindStorefrontHeader, deliveryCity, deliveryCities, storefrontPageHTML, bindStorefrontPage, fetchStorePageData } from "./storefront.js";
import { departments, departmentMap } from "./taxonomy.js";
import {
  stores,
  storeFor,
  ensureCatalog,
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
import { fetchCatalogPage, fetchProductDetail, fetchRelatedProducts, fetchProductReviews } from "./catalog.js";

/* ---- Backend commerce layer (W4 rewire; NEW ORDER: no demo data) ----
   Commerce state lives ONLY on the server. There is no local cart,
   order history, coins balance, coupon wallet, wishlist, address book,
   payment list, profile, review store or dispute store in this file any
   more: every one of those used to come from localStorage demo rows,
   and all of them are gone. Empty API responses render the existing
   clean empty states.
   Store functions come from ./suite-data.js (W3 contract) and auth UI
   from ./auth.js (W1 contract); product detail / reviews / related /
   protection / address PATCH use ./api.js directly because the store
   contract has no helpers for them (see merge notes). All three modules
   load dynamically, so a missing contract file degrades to an honest
   "not available" notice instead of breaking the whole page. The
   server is the pricing authority: checkout totals are displayed from
   POST /checkout/preview, never recomputed locally. */
const STORE_FNS = ["ensureCatalog","getCart","addToCart","setCartQty","removeFromCart","clearCart","checkoutPreview","doCheckout","getOrders","getOrder","cancelOrder","getInvoice","getCoins","checkIn","getCoupons","validateCoupon","getWishlist","addWishlist","removeWishlist","getProfile","updateProfile","getAddresses","addAddress","setDefaultAddress","deleteAddress","getPaymentMethods","addPaymentMethod","setDefaultPaymentMethod","deletePaymentMethod","getNotifications","getUnreadCount","markNotificationRead","markAllNotificationsRead","openDispute","getDisputes","getDispute","replyDispute"];
let commerce = null;
let commerceMissing = [];
async function loadCommerce() {
  if (commerce) return commerce;
  let store = null, authMod = null, apiMod = null;
  try { store = await import("./suite-data.js"); } catch { store = null; }
  try { authMod = await import("./auth.js"); } catch { authMod = null; }
  try { apiMod = await import("./api.js"); } catch { apiMod = null; }
  const missing = [];
  for (const fn of STORE_FNS) if (typeof store?.[fn] !== "function") missing.push("suite-data.js:" + fn);
  if (typeof authMod?.requireAuth !== "function") missing.push("auth.js:requireAuth");
  if (typeof authMod?.showLogin !== "function") missing.push("auth.js:showLogin");
  if (typeof apiMod?.api !== "function") missing.push("api.js:api");
  commerce = { store, auth: authMod, api: apiMod?.api ?? null, isLoggedIn: apiMod?.isLoggedIn ?? null };
  commerceMissing = missing;
  return commerce;
}
function apiErrorMessage(err) {
  if (!err) return "Something went wrong.";
  if (typeof err === "string") return err;
  return err.message || err.code || ("Request failed" + (err.status ? " (" + err.status + ")" : ""));
}
function apiErrorStatus(err) { return err?.status ?? null; }
async function isAuthed() {
  const c = await loadCommerce();
  try { return Boolean(c.isLoggedIn?.()); } catch { return false; }
}
async function ensureLoggedIn() {
  const c = await loadCommerce();
  if (typeof c.auth?.requireAuth === "function") return c.auth.requireAuth();
  notify("Sign-in is not available yet — please try again shortly.");
  return false;
}
function showSignIn() {
  void loadCommerce().then((c) => {
    if (typeof c.auth?.showLogin === "function") c.auth.showLogin();
    else notify("Sign-in is not available yet — please try again shortly.");
  });
}
function signInEmpty(title, noteText) {
  return crumb(title) + empty(title, noteText, `<button type="button" class="solid" data-do="sign-in">Sign in</button>`);
}
/* Server state caches (in-memory only — nothing commerce-related is
   persisted locally). `authedNow` is set by prefetchCommerce before
   every render, so the sync render functions can branch on it. */
let authedNow = false;
let serverCart = null, serverOrders = null, serverOrderDetails = {}, serverProfile = null;
let serverAddresses = [], serverPayments = [], serverCoins = null, serverCoupons = null;
let serverWishlist = null, serverNotifications = null, serverUnread = 0, serverDisputes = null;
let serverPreviews = null, serverPreviewError = "";
let serverProductDetail = null, serverReviews = null, serverRelated = null;
let paintSeq = 0;
function syncLocalCart(cartResp) {
  const next = {};
  for (const group of cartResp?.stores ?? []) for (const line of group.lines ?? []) next[line.product_id] = line.qty;
  cart = next;
  paintHeader();
}
function cartLineFor(productId) {
  for (const group of serverCart?.stores ?? []) for (const line of group.lines ?? []) if (line.product_id === productId) return line;
  return null;
}
function checkoutItemsPayload() {
  return Object.entries(cart).map(([key, qty]) => ({ product_id: key.split(":")[0], qty }));
}
function selectedCheckoutAddressId() {
  const sel = $("checkout-address");
  if (sel?.value) return sel.value;
  return (serverAddresses.find((a) => a.is_default) ?? serverAddresses[0])?.id ?? null;
}
function checkoutAddressRecord() {
  const id = selectedCheckoutAddressId();
  return (serverAddresses ?? []).find((a) => a.id === id) ?? (serverAddresses ?? []).find((a) => a.is_default) ?? (serverAddresses ?? [])[0] ?? null;
}
async function fetchPreviewFor(method) {
  const c = await loadCommerce();
  if (typeof c.store?.checkoutPreview !== "function") return null;
  return c.store.checkoutPreview({
    address_id: selectedCheckoutAddressId() ?? undefined,
    city: $("checkout-city")?.value || deliveryCity(),
    shipping_method: method,
    coupon_codes: appliedCoupons,
    use_coins: useCoins,
  });
}
async function fetchCheckoutPreviews() {
  try {
    const [standard, express, economy] = await Promise.all([fetchPreviewFor("standard"), fetchPreviewFor("express"), fetchPreviewFor("economy")]);
    serverPreviews = { standard, express, economy };
    serverPreviewError = "";
  } catch (e) {
    serverPreviews = null;
    serverPreviewError = apiErrorMessage(e);
  }
}
function currentPreview() { return serverPreviews?.[shipOption] ?? serverPreviews?.standard ?? null; }
async function loadProductServerData(id) {
  /* M4: detail / reviews / related come from catalog.js (API-only,
     already normalised to the local shape). Posting a review, a helpful
     vote, protection and address PATCH still use api() directly. */
  let cat = null;
  try { cat = await import("./catalog.js"); } catch { cat = null; }
  if (!cat) { serverReviews = []; serverRelated = []; return; }
  if (!serverProductDetail) {
    try { const d = await cat.fetchProductDetail(id); if (d?.ok && d.item) serverProductDetail = d.item; } catch { /* keep null */ }
  }
  try { const r = await cat.fetchProductReviews(id); serverReviews = r?.items ?? []; } catch { serverReviews = []; }
  try { const rel = await cat.fetchRelatedProducts(id); serverRelated = rel?.items ?? []; } catch { serverRelated = []; }
}
function orderStatusLabel(status) {
  return { placed: "Order placed", confirmed: "Confirmed", shipped: "Shipped", delivered: "Delivered", completed: "Completed", cancelled: "Cancelled" }[status] ?? status;
}
/* Store reputation: the backend has no rating/follower aggregates yet
   (rating null, followers 0 by design) — show that honestly instead of
   the old hash-derived fake feedback. */
function storeRatingText(store) {
  const rating = typeof store.rating === "number" ? store.rating : null;
  const followers = typeof store.followers === "number" ? store.followers : 0;
  return rating === null ? `Not rated yet · ${followers} followers` : `${rating.toFixed(1)} / 5 · ${followers} followers`;
}
function pdpReviewLinkText() {
  const total = item.reviews_count ?? item.reviews;
  const sample = serverProductDetail?.sample_review_summary?.total;
  if (sample !== undefined && sample !== null) return `${sample} sample review${sample === 1 ? "" : "s"}${typeof total === "number" ? ` · ${total} total` : ""}`;
  return `${reviewsFor(item).length} sample review${reviewsFor(item).length === 1 ? "" : "s"}${typeof total === "number" && total > reviewsFor(item).length ? ` · ${total} total` : ""}`;
}
async function prefetchCommerce() {
  const c = await loadCommerce();
  authedNow = await isAuthed();
  serverPreviewError = "";
  if (!authedNow) {
    cart = {}; saved = new Set();
    serverCart = null; serverOrders = null; serverOrderDetails = {};
    serverProfile = null; serverAddresses = []; serverPayments = [];
    serverCoins = null; serverCoupons = null; serverWishlist = null;
    serverNotifications = null; serverUnread = 0; serverDisputes = null;
    serverPreviews = null; serverProductDetail = null; serverReviews = null; serverRelated = null;
    return;
  }
  const s = c.store;
  try {
    if (view === "cart") {
      if (typeof s.getCart === "function") { serverCart = await s.getCart(); syncLocalCart(serverCart); }
    } else if (view === "checkout") {
      if (typeof s.getCart === "function") { serverCart = await s.getCart(); syncLocalCart(serverCart); }
      if (typeof s.getAddresses === "function") { try { serverAddresses = await s.getAddresses(); } catch { serverAddresses = []; } }
      if (typeof s.getCoins === "function") { try { serverCoins = await s.getCoins(); } catch { serverCoins = null; } }
      await fetchCheckoutPreviews();
    } else if (view === "orders") {
      if (typeof s.getOrders === "function") {
        const page = await s.getOrders();
        serverOrders = page?.items ?? page ?? [];
        serverOrderDetails = {};
        await Promise.all((serverOrders || []).map(async (o) => { try { serverOrderDetails[o.id] = await s.getOrder(o.id); } catch { /* items stay hidden; track modal reports it */ } }));
      }
      if (typeof s.getDisputes === "function") { try { const dp = await s.getDisputes(); serverDisputes = Array.isArray(dp) ? dp : (dp?.items ?? []); } catch { serverDisputes = []; } }
    } else if (view === "account") {
      const tab = p.get("tab") || "overview";
      if (typeof s.getProfile === "function") { try { serverProfile = await s.getProfile(); } catch { serverProfile = null; } }
      if (typeof s.getUnreadCount === "function") { try { const u = await s.getUnreadCount(); serverUnread = typeof u === "object" ? (u.unread_count ?? 0) : (u ?? 0); } catch { serverUnread = 0; } }
      if (tab === "saved" || tab === "overview") { if (typeof s.getWishlist === "function") { try { const pg = await s.getWishlist(); serverWishlist = Array.isArray(pg) ? pg : (pg?.items ?? []); saved = new Set(serverWishlist.map((w) => w.product_id)); } catch { serverWishlist = []; } } }
      if (tab === "addresses" || tab === "overview") { if (typeof s.getAddresses === "function") { try { serverAddresses = await s.getAddresses(); } catch { serverAddresses = []; } } }
      if (tab === "payment" || tab === "overview") { if (typeof s.getPaymentMethods === "function") { try { serverPayments = await s.getPaymentMethods(); } catch { serverPayments = []; } } }
      if (tab === "coins" || tab === "overview") { if (typeof s.getCoins === "function") { try { serverCoins = await s.getCoins(); } catch { serverCoins = null; } } }
      if (tab === "coupons" || tab === "overview") { if (typeof s.getCoupons === "function") { try { serverCoupons = await s.getCoupons(); } catch { serverCoupons = []; } } }
      if (tab === "notifications") { if (typeof s.getNotifications === "function") { try { serverNotifications = await s.getNotifications(); } catch { serverNotifications = null; } } }
    } else if (view === "product" && item) {
      await loadProductServerData(item.id);
      if (typeof s.getWishlist === "function") { try { const w = await s.getWishlist(); const wl = Array.isArray(w) ? w : (w?.items ?? []); saved = new Set(wl.map((x) => x.product_id)); } catch { /* keep the in-memory set */ } }
    }
  } catch (e) {
    // Render with whatever was cached; the action that needs the data
    // surfaces the error honestly instead of every paint toasting.
  }
}


const $ = (id) => document.getElementById(id);
const main = $("suite-main"),
  dialog = $("suite-dialog");
const p = new URLSearchParams(location.search),
  view = p.get("view") || "categories";
let item = byId.get(p.get("id"));
/* Phase 4 — also resolve stores created by the Seller Center registration
   flow (nook-market-seller-registered-stores; record shape from seller.js:
   { id: slug, name, slug, city, focus, categories, since, reply, initial,
   type }). Their shape matches the static stores, so storefrontPageHTML
   renders the minimal storefront; they have no listings yet, so the grid
   starts empty until the seller publishes products. */
let merchant = stores.find((store) => store.id === p.get("id"))
  ?? read("seller-registered-stores", []).find(
    (store) => store.id === p.get("id") || store.slug === p.get("id"),
  );
let storePageData = null;
let selectedSuppliers = new Set(read("compared-suppliers", [])
  .filter((id) => stores.some((store) => store.id === id)).slice(0, 3));
let cart = {};
let saved = new Set();
let compared = new Set(
  read("compare", [])
    .filter((id) => byId.has(id))
    .slice(0, 4),
);
const FREE_SHIP_THRESHOLD = 1500;
let shipOption = read("ship-option", "standard");
let useCoins = read("use-coins", false);
/* Drop codes that no longer exist (e.g. a seller discount switched off) so a
   stale code can't occupy one of the 3 stack slots while discounting ৳0. */
let appliedCoupons = [];
const knownStoreIds = () => new Set([
  ...stores.map((s) => s.id),
  ...read("seller-registered-stores", []).map((s) => s.id ?? s.slug),
]);
const storedFollowed = read("followed-stores", []);
let followedStores = new Set(storedFollowed.filter((id) => knownStoreIds().has(id)));
if (followedStores.size !== storedFollowed.length)
  write("followed-stores", [...followedStores]);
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
function todayStr() {
  return new Date(Date.now() + 6 * 3600e3).toISOString().slice(0, 10);
}
function pdpCoupons(entry) {
  /* Coupon lines from the API product detail only: the product's own
     coupon plus the store coupons the detail carries (`apiCoupons`,
     normalised by catalog.js to {code, off, percent?, min}). No
     clip/bookmark — the wallet is the server list, and checkout
     validates each code. */
  const dealText = (c) => `${c.percent ? c.percent + "% off" : cash(c.off || 0) + " off"}${c.min ? " orders over " + cash(c.min) : " on any order"}`;
  const lines = [];
  const seen = new Set();
  const push = (c, label) => {
    if (!c?.code || seen.has(c.code)) return;
    seen.add(c.code);
    lines.push(`<p class="pdp-coupon">${label}: <strong>${esc(c.code)}</strong> — ${dealText(c)}</p>`);
  };
  push(entry.coupon, "Store coupon");
  (entry.apiCoupons ?? []).forEach((c) => push(c, "Store coupon"));
  return lines.join("");
}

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
/* Catalogue sets are empty until ensureCatalog() hydrates `products`
   (M5 boot) — recomputed there, never at module load. */
let topSellingIds = new Set();
let bestPriceIds = new Set();
function recomputeCatalogSets() {
  topSellingIds = new Set(
    [...products].sort((a, b) => salesFor(b) - salesFor(a)).slice(0, 10).map((x) => x.id),
  );
  bestPriceIds = new Set(
    Object.values(
      products.reduce((acc, item) => {
        if (!acc[item.category] || item.price < acc[item.category].price) acc[item.category] = item;
        return acc;
      }, {}),
    ).map((item) => item.id),
  );
}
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
  return `<aside class="surface pad protection-box"><h2>Buyer Protection</h2><p class="muted">Full refund if your order doesn’t arrive or isn’t as described. Coverage lasts 7 days after delivery. No real payment is taken on Nook — payment methods are demo only.</p>${link("Read buyer protection", url("protection"), "quiet")}</aside>`;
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
      return `<section class="surface department-card"><header><h2>${link(label, url("department", { id }))}</h2><small>${count ? count + " items" : "Browse department"}</small></header><div>${sub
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
  const alsoLike = (serverRelated?.length ? serverRelated : products.filter((other) => other.category === item.category && other.id !== item.id)).slice(0, 6);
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
      <div class="review-link">${item.seller && typeof item.rating !== "number" ? `<a href="#product-tabs" data-do="product-tab" data-value="reviews">${local("Customer reviews")}</a>` : `<span class="stars" aria-label="${ratingFor(item).toFixed(1)} out of 5 stars">${stars(ratingFor(item))}</span><strong>${ratingFor(item).toFixed(1)}</strong><a href="#product-tabs" data-do="product-tab" data-value="reviews">${pdpReviewLinkText()}</a>`}<span class="muted">· SKU ${esc(item.id.toUpperCase())}</span></div>
      <div class="pdp-price"><span class="money${item.discount ? " sale" : ""}">${cash(item.price)}</span> ${item.discount ? `<s>${cash(item.original)}</s> ${badge(item.discount + "% off", "red")}` : ""}</div>
      ${saveLine(item) ? `<p class="save-line big">${saveLine(item)}</p>` : ""}
      ${promoTags(item)}
      ${pdpCoupons(item)}
      <div class="pdp-divider"></div>
      <p class="choice-heading">${local(variants.length > 1 ? "Size" : "Variant")} <strong id="selected-variant">${esc(chosen)}</strong></p>
      <div class="variant-row" aria-label="Product variants">${variants.map((variant, i) => `<button class="variant" type="button" data-do="variant" data-value="${esc(variant)}" aria-pressed="${i === 0}">${esc(variant)}</button>`).join("")}</div>
      <p class="choice-heading">${local("Product details")}</p>
      <p class="muted">${item.description ? esc(item.description) : local("Compare delivery, returns and bulk options.")}</p>
      <div class="pdp-shortcuts">${button("See specifications", "product-tab", "specs")}${button(saved.has(item.id) ? "Saved to wishlist" : "Save to wishlist", "save", item.id)}${button(compared.has(item.id) ? "Remove from comparison" : "Compare product", "compare", item.id)}${button("Copy product link", "share")}</div>
    </div>
    <aside class="surface buy-box" aria-label="${local("Purchase options")}">
      <div class="choice-toggle">${["retail", "bulk"].map((mode) => `<button type="button" data-do="buy-mode" data-value="${mode}" aria-pressed="${mode === buyMode}">${local(mode === "bulk" ? "Wholesale" : "Retail")}</button>`).join("")}</div>
      <div id="buy-content">${buyContent()}</div>
      <div class="buy-service"><strong>${local("Delivery to")} <span id="ship-city">${esc(local(deliveryCity()))}</span></strong>${button("Change", "delivery")}<small id="shipping-estimate">${esc(deliveryText(deliveryCity()))}</small></div>
      <div class="buy-service"><strong>${local("Returns & buyer protection")}</strong>${link("View policy", url("protection"))}<small>${local("View applicable terms before placing an order.")}</small></div>
      <div class="buy-service"><strong>${t("Sold by", "বিক্রেতা")} ${link(store.name, url("store", { id: store.id }))}</strong><small>${t("Ships from", "পাঠানো হবে")} ${esc(store.city)}</small></div>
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
  const isF = followedStores.has(store.id);
  const rating = typeof store.rating === "number" ? store.rating : null;
  return `<section class="surface store-card" aria-label="Store information"><div class="store-card-main"><span class="seller-avatar">${store.initial}</span><div><h2>${esc(store.name)}</h2><p class="muted">${esc(store.focus)} · ${esc(store.city)} · Since ${store.since}</p><p class="store-rating-line">${rating === null ? "Not rated yet" : `<span class="stars">${stars(rating)}</span> <strong>${rating.toFixed(1)}</strong>`} · <strong><span class="followers-count">${(store.followers ?? 0) + (isF ? 1 : 0)}</span></strong> followers</p></div></div><div class="pdp-shortcuts">${button(isF ? "Following ✓" : "Follow store", "follow-store", store.id, isF ? "quiet" : "solid")}${actionLink("Visit store", url("store", { id: store.id }))}</div><p class="muted">${rating === null ? "This store has no ratings yet." : `Store rating: ${rating.toFixed(1)} / 5.`} Following a store saves it in your account.</p></section>`;
}

function aiOverview(entry) {
  const store = storeFor(entry);
  const attrs = Object.entries(entry.attributes || {}).map(([k, v]) => `${k}: ${v}`).join(" · ");
  const bullets = [
    `${entry.brand ? esc(entry.brand) + " · " : ""}${esc(entry.name)} in ${esc(categoryName(entry))}, sold by ${esc(store.name)} (${esc(store.city)}).`,
    entry.discount ? `Priced at ${cash(entry.price)}, ${entry.discount}% below the ${cash(entry.original)} list price — you save ${cash(entry.original - entry.price)}.` : `Priced at ${cash(entry.price)}.`,
    `Rated ${ratingFor(entry).toFixed(1)} out of 5 from ${(serverProductDetail?.sample_review_summary?.total ?? reviewsFor(entry).length)} sample reviews, with ${salesFor(entry).toLocaleString()} sold.`,
    attrs ? `Key details — ${esc(attrs)}.` : "",
    entry.freeShipping ? "Free shipping on this item." : `Standard shipping from ${cash(shipping(deliveryCity()))} to ${esc(deliveryCity())}; get it by ${deliveryRange(deliveryCity()).label}.`,
    stockFor(entry) === 0 ? "Currently unavailable." : stockFor(entry) <= 5 ? `Low stock — only ${stockFor(entry)} left.` : `In stock (${stockFor(entry)} units).`,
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
    return `<p class="purchase-price">${money(item.price)}</p><p class="muted">${local("Currently unavailable for retail.")}</p>`;
  const stock = stockFor(item);
  /* F2-04: live subtotal at the effective (bundle-aware) unit price —
     re-rendered from updateAmount() as the qty crosses the bundle
     threshold. */
  return `<p class="purchase-price">${money(item.price)}</p><p class="in-stock">${local("In stock")}</p>${stock > 0 && stock <= 5 ? `<p class="low-stock">Only ${stock} left — order soon</p>` : ""}${item.maxPerShopper ? `<p class="muted">Max ${item.maxPerShopper} pc/shopper at this price</p>` : ""}${activeBundle(item) ? `<p class="bundle-tag">Bundle: buy ${activeBundle(item).qty} for ${cash(activeBundle(item).unit)} each${amount >= activeBundle(item).qty ? " — bundle price applied" : ` — add ${activeBundle(item).qty - amount} more to unlock`}</p>` : ""}${shipOptionsHTML(item)}${quantity()}<p class="muted" id="buy-subtotal">${t("Subtotal: ", "উপমোট: ")}${cash(effectiveUnitPrice(item, amount) * amount)}</p>${button("Add to cart", "add-detail", "", "solid block")}${button("Buy now", "buy-now", "", "quiet block")}`;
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
    return `<h2>Shipping & returns</h2><dl class="facts"><div><dt>Standard delivery</dt><dd>3–5 days to Dhaka; 5–7 days elsewhere.</dd></div><div><dt>Shipping fee</dt><dd>Shown at checkout — the server prices it from your address.</dd></div><div><dt>Returns</dt><dd>Open a dispute from the order within the 7-day buyer-protection window after delivery.</dd></div></dl>${actionLink("Read buyer protection", url("protection"))}`;
  if (which === "reviews")
    return `<div class="small-heading"><div><h2>${local("Customer reviews")}</h2><p class="muted">Reviews from buyers. The catalogue rating above is the display figure; the bars below are from the sample reviews on file.</p></div>${button("Write a review", "review", "", "quiet")}</div>${reviewHistogram()}<label class="inline-field">Rating <select id="review-filter"><option value="all">All ratings</option><option value="5">5 stars</option><option value="4">4 stars</option><option value="3">3 stars</option><option value="2">2 stars</option><option value="1">1 star</option></select></label><div id="review-list">${reviewList()}</div>`;
  if (which === "questions")
    return `<div class="small-heading"><div><h2>${local("Questions & answers")}</h2><p class="muted">${questionsFor(item).length} answered questions from this listing and its department.</p></div></div><div class="qa-list"><details class="qa-item"><summary>Can I order a sample before buying in bulk?</summary><p>Yes. Open the Wholesale purchase option and choose Request a sample.</p></details>${questionsFor(item)
      .map(
        (x) =>
          `<details class="qa-item"><summary>${esc(x.q)}</summary><p>${esc(x.a)}</p></details>`,
      )
      .join("")}</div>`;
  if (which === "supplier")
    return `<h2>${esc(store.name)}</h2><p class="muted">${esc(store.focus)} · ${esc(store.city)}</p><div class="pdp-shortcuts">${actionLink("Visit storefront", url("store", { id: store.id }))}</div>`;
  if (which === "wholesale")
    return `<h2>${local("Volume pricing")}</h2><p class="muted">Sample prices per unit. Minimum order quantity is 20 units.</p>${tiers()}${button("Request a quote", "quote", item.id, "solid")}`;
  return `<h2>${local("About this item")}</h2><p class="muted">${esc(item.name)} is listed in ${esc(categoryName(item))} by ${esc(store.name)}. Select your option above or request a quote for bulk pricing.</p><dl class="facts"><div><dt>Availability</dt><dd>Retail and wholesale</dd></div><div><dt>Purchase options</dt><dd>Single item, bulk quote, or sample request</dd></div><div><dt>Current offer</dt><dd>${item.discount ? item.discount + "% below the sample list price" : "Standard price"}</dd></div></dl>`;
}

function allReviews() {
  /* fetchProductReviews() (catalog.js) already normalises to the local
     review shape {id, stars, title, copy, name, date, helpful}. */
  return serverReviews ?? [];
}

function reviewHistogram() {
  const s = serverProductDetail?.sample_review_summary;
  const entries = allReviews();
  const total = s?.total ?? entries.length;
  if (!total && !entries.length) return `<p class="muted">No reviews yet — be the first to write one.</p>`;
  const counts = [5, 4, 3, 2, 1].map((st) => s?.histogram?.[String(st)] ?? entries.filter((x) => x.stars === st).length);
  const sum = counts.reduce((a, b) => a + b, 0) || 1;
  const mean = s ? s.avg_rating : (entries.reduce((a, x) => a + x.stars, 0) / (entries.length || 1));
  const reviewTotal = item.reviews_count ?? item.reviews ?? total;
  return `<div class="review-histogram" aria-label="Rating breakdown"><div class="hist-summary"><strong>${ratingFor(item).toFixed(1)}</strong><span class="stars">${stars(ratingFor(item))}</span><small>${reviewTotal} total · sample mean ${mean.toFixed(1)} from ${total} sample review${total === 1 ? "" : "s"}</small></div><div class="hist-bars">${counts.map((n, i) => `<button type="button" class="hist-row" data-do="hist-filter" data-value="${5 - i}"><span>${5 - i}★</span><span class="hist-bar"><span style="width:${total ? Math.round((n / sum) * 100) : 0}%"></span></span><span>${n}</span></button>`).join("")}</div></div>`;
}

function reviewList() {
  const entries = allReviews().filter((x) => reviewFilter === "all" || x.stars === Number(reviewFilter));
  return entries.length
    ? entries
        .map((entry) => `<article class="review"><span class="stars" aria-label="${entry.stars} out of 5 stars">${"★".repeat(entry.stars)}${"☆".repeat(5 - entry.stars)}</span><strong>${esc(entry.title)}</strong><p>${esc(entry.copy)}</p><small class="muted">${esc(entry.name)}${entry.date ? " · " + esc(entry.date) : ""}</small>${entry.id ? `<div><button type="button" class="quiet helpful-btn" data-do="helpful" data-value="${esc(entry.id)}">Helpful (${entry.helpful ?? 0})</button></div>` : ""}</article>`)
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
async function searchPage() {
  const state = searchState(p);
  const deptId = state.category === "all" ? "" : state.category;
  const freeShip = p.get("freeship") === "1";
  const onlyChoice = p.get("choice") === "1";
  /* M2: the result set comes from the API via findResultsRemote() — the
     old local pool pre-filter + findResults() is gone. Facets still read
     the hydrated catalogue (products) for their option lists. */
  const res = await findResultsRemote(state, storeFor, { choiceOnly: onlyChoice, freeShipping: freeShip });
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
async function departmentPage() {
  const id = p.get("id") || "";
  const dept = departmentMap[id];
  if (!dept) return crumb("Department") + empty("Department not found", "Browse all departments.", actionLink("All categories", url("categories")));
  const tab = p.get("tab") === "brands" ? "brands" : "recommended";
  const subs = departments.find(([key]) => key === id)[2].split("|");
  const subCounts = subResultCounts(products, storeFor);
  const order = p.get("sort") || "featured";
  const perPage = 18;
  const pageReq = Math.max(1, Math.trunc(Number(p.get("page"))) || 1);
  /* M4: grid rows come from the API. The API has no "discount" sort, so
     fetch the default order and sort the returned page by discount
     locally; an over-range page is re-fetched at the last page instead
     of rendering a false empty page. */
  let fetched = null;
  try { fetched = await fetchCatalogPage({ category: id, page: pageReq, per_page: perPage, sort: order === "discount" ? "featured" : order }); } catch { fetched = null; }
  if (fetched?.ok && fetched.items.length === 0 && fetched.total > 0 && pageReq > fetched.total_pages) {
    try { fetched = await fetchCatalogPage({ category: id, page: Math.max(1, fetched.total_pages), per_page: perPage, sort: order === "discount" ? "featured" : order }); } catch { /* keep the first result */ }
  }
  const total = fetched?.total ?? 0;
  const pages = Math.max(1, fetched?.total_pages ?? 1);
  const page = Math.min(pageReq, pages);
  let rows = fetched?.items ?? [];
  if (order === "discount") rows = [...rows].sort((a, b) => (b.discount || 0) - (a.discount || 0));
  const deptProducts = products.filter((x) => x.category === id);
  const brands = [...new Set(deptProducts.map((x) => x.brand).filter(Boolean))].sort();
  return (
    crumb([categoryName({ category: id }), url("categories")], dept.name) +
    (isSaleLive() ? `<div class="bf-banner"><strong>Black Friday</strong><span>Up to ${maxDiscount()}% off — deals end ${SALE_END.label}</span></div>` : "") +
    heading(dept.name, `${total} items`) +
    `<div class="sub-carousel" role="navigation" aria-label="Subcategories">${subs.filter((child) => (subCounts.get(`${id}|${child}`) ?? 0) > 0).map((child) => `<a class="sub-chip" href="${url("search", { department: id, sub: child })}"><span class="glyph" style="--icon:url('${icons["squares-four"]}')" aria-hidden="true"></span>${esc(child)}</a>`).join("")}</div>` +
    `<div class="section-tabs dept-tabs"><a href="${url("department", { id })}" aria-current="${tab === "recommended" ? "page" : "false"}">Recommended</a><a href="${url("department", { id, tab: "brands" })}" aria-current="${tab === "brands" ? "page" : "false"}">Shop By Brand</a></div>` +
    (tab === "brands"
      ? (brands.length ? `<div class="brand-grid">${brands.map((b) => `<a class="surface brand-tile" href="${url("search", { department: id, q: b })}"><strong>${esc(b)}</strong><span>${deptProducts.filter((x) => x.brand === b).length} items</span></a>`).join("")}</div>` : empty("No brands yet", "Products in this department have no brand listed."))
      : `<div class="search-toolbar"><label>Sort <select id="dept-sort"><option value="featured" ${order === "featured" ? "selected" : ""}>Recommended</option><option value="best" ${order === "best" ? "selected" : ""}>Orders</option><option value="low" ${order === "low" ? "selected" : ""}>Price: low to high</option><option value="high" ${order === "high" ? "selected" : ""}>Price: high to low</option><option value="discount" ${order === "discount" ? "selected" : ""}>Biggest discount</option><option value="rating" ${order === "rating" ? "selected" : ""}>Avg. customer review</option><option value="new" ${order === "new" ? "selected" : ""}>Newest arrivals</option></select></label><span class="muted">${total} items</span></div>${rows.length ? `<div class="suite-grid">${rows.map((entry) => richCard(entry)).join("")}</div>${pages > 1 ? `<nav class="pager" aria-label="Department pages">${Array.from({ length: pages }, (_, i) => `<a href="${url("department", { id, sort: order, page: i + 1 })}" aria-current="${page === i + 1 ? "page" : "false"}">${i + 1}</a>`).join("")}</nav>` : ""}` : empty("No products in this department yet", "Browse another department.", actionLink("All categories", url("categories")))}`)
  );
}

function wholesalePage(global = false) {
  const list = global ? products.filter((x) => x.discount >= 20) : products;
  const name = global ? "Global shopping" : "Wholesale marketplace";
  return (
    crumb(name) +
    `<section class="suite-banner"><div><h1>${name}</h1><p>${global ? "Shop offers with international delivery options." : "Find suppliers, compare volume pricing, and request a sample or quote."}</p></div><div>${actionLink(global ? "View delivery options" : "Request a quote", url(global ? "protection" : "rfq"))} ${link("Browse suppliers", url("suppliers"), "quiet")}</div></section><div class="small-heading suite-block"><h2>${global ? "International offers" : "Products available in bulk"}</h2><label>Category <select id="bulk-filter"><option value="all">All categories</option>${[...new Set(list.map((x) => x.category))].map((id) => `<option value="${id}">${esc(departmentMap[id].name)}</option>`).join("")}</select></label></div><div id="bulk-grid">${tiles(list, !global)}</div>`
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
      ? `<div class="supplier-grid">${entries.map((store) => `<article class="surface supplier-card"><span class="seller-avatar">${store.initial}</span><h2>${esc(store.name)}</h2><p>${esc(store.focus)} · ${esc(store.city)}</p><dl class="facts"><div><dt>In business since</dt><dd>${store.since}</dd></div><div><dt>Example response time</dt><dd>${store.reply}</dd></div></dl>${actionLink("View storefront", url("store", { id: store.id }))} <button type="button" class="quiet" data-do="compare-supplier" data-value="${store.id}" aria-pressed="${selectedSuppliers.has(store.id)}">${selectedSuppliers.has(store.id) ? "Remove from compare" : "Add to compare"}</button></article>`).join("")}</div>`
      : empty("No suppliers found", "Try a different keyword or location.", actionLink("View all suppliers", url("suppliers"))))
  );
}
async function storePage() {
  /* M3: the store and its items come from the API. */
  const { store, items } = await fetchStorePageData(p.get("id"));
  if (!store) return empty("Supplier not found", "Choose a supplier from the directory.", actionLink("Browse suppliers", url("suppliers")));
  storePageData = { store, items };
  return (
    crumb(["Suppliers", url("suppliers")], store.name) +
    `<div id="store-page">${storefrontPageHTML(store, items)}</div>`
  );
}

function storeSection(key) {
  const store = storePageData?.store ?? merchant;
  const items = storePageData?.items ?? products.filter((x) => storeFor(x).id === merchant?.id);
  if (key === "about")
    return `<section class="surface pad"><h2>Company profile</h2>${store.description ? `<p class="store-description">${esc(store.description)}</p>` : ""}<dl class="facts"><div><dt>Location</dt><dd>${esc(store.city)}</dd></div><div><dt>Products</dt><dd>${esc(store.focus)}</dd></div><div><dt>In business since</dt><dd>${store.since}</dd></div></dl></section>`;
  if (key === "policies")
    return `<section class="surface pad"><h2>Shipping & policies</h2><p>Request a shipping quote for larger orders. Sample terms vary by product and destination.</p>${actionLink("Buyer protection", url("protection"))}</section>`;
  return tiles(items);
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
  if (!authedNow) return signInEmpty("Shopping cart", "Sign in to see your cart. Your cart is saved to your account, not this browser.");
  const entries = Object.entries(cart);
  const total = serverCart?.subtotal ?? 0;
  const remaining = Math.max(0, FREE_SHIP_THRESHOLD - total);
  const pct = Math.min(100, Math.round((total / FREE_SHIP_THRESHOLD) * 100));
  const groups = serverCart?.stores ?? [];
  const unavailable = serverCart?.unavailable ?? [];
  const moreToLove = topSellersInAll().slice(0, 12);
  return (
    crumb("Cart") +
    heading("Shopping cart", cartCount() + " items") +
    (entries.length || unavailable.length
      ? `<div class="free-ship-bar"><p>${remaining > 0 ? `Add ${cash(remaining)} more for free shipping` : "You’ve unlocked free shipping on this order"}</p><div class="free-ship-track"><span style="width:${pct}%"></span></div><small>Free shipping on orders over ${cash(FREE_SHIP_THRESHOLD)}</small></div>
      <div class="split summary-split"><div>${groups.map(({ store_id, store_name, store_subtotal, lines }) => `<section class="surface pad cart-store"><div class="small-heading"><h2>${esc(store_name)}</h2><span class="muted">${money(store_subtotal)} · ${lines.length} item${lines.length === 1 ? "" : "s"}</span></div>${lines.map((line) => {
            const x = byId.get(line.product_id);
            const max = Math.min(99, line.max_per_shopper ?? 99, line.stock);
            return `<article class="cart-line">${x ? productImage(x) : `<span class="product-no-image" role="img" aria-label="Image unavailable">Image unavailable</span>`}<div>${link(line.product_name, url("product", { id: line.product_id }))}<small>${esc(store_name)}${line.variant_name ? " · " + esc(line.variant_name) : ""}</small>${x ? superDealBadge(x) : ""}${x ? bundleTag(x) : ""}${x ? bundleUnlockLine(x, line.qty) : ""}<div class="pdp-shortcuts">${button("Remove", "cart-remove", line.product_id)}</div></div><label>Qty <input type="number" min="0" max="${Math.max(0, max)}" value="${line.qty}" data-cart-qty="${esc(line.product_id)}"></label>${money(line.line_total)}</article>`;
          }).join("")}</section>`).join("")}
      ${unavailable.length ? `<section class="surface pad cart-store"><div class="small-heading"><h2>Unavailable</h2><span class="muted">Not included in the subtotal</span></div>${unavailable.map((u) => {
            const x = byId.get(u.product_id);
            return `<article class="cart-line">${x ? productImage(x) : ""}<div><strong>${esc(x?.name ?? u.product_id)}</strong><small>${esc(u.reason)}</small><div class="pdp-shortcuts">${button("Remove", "cart-remove", u.product_id)}</div></div></article>`;
          }).join("")}</section>` : ""}</div><aside class="surface pad order-summary"><h2>${local("Order summary")}</h2><p><span>${local("Subtotal")}</span>${money(total)}</p><p><span>${local("Delivery")}</span><span>${local("Calculated at checkout")}</span></p><p><span>Free-shipping progress</span><strong>${pct}%</strong></p>${actionLink("Proceed to checkout", url("checkout"))}${note("No live payment is collected.")}<div class="summary-trust"><h3>Security &amp; Privacy</h3><p>Safe payments · Secure personal details — no real payment is taken.</p>${unavailable.length ? `<p class="muted"><small>Unavailable items are not included in the subtotal.</small></p>` : ""}</div></aside></div>`
      : `<div class="empty-cart"><svg viewBox="0 0 120 90" width="120" height="90" aria-hidden="true"><circle cx="60" cy="45" r="38" fill="#f5f5f5"/><path d="M35 30h8l6 28h32l6-20H45" fill="none" stroke="#191919" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/><circle cx="52" cy="66" r="5" fill="#191919"/><circle cx="76" cy="66" r="5" fill="#191919"/></svg><h2>Your cart is empty</h2><p class="muted">Add products to see an order summary.</p><div class="pdp-shortcuts"><button type="button" class="quiet" data-do="sign-in">Sign in</button><a class="solid" href="/">Explore items</a></div></div>`) +
    `<section class="suite-block more-to-love"><div class="small-heading"><h2>More to love</h2>${link("Browse products", "/")}</div><div class="suite-grid">${moreToLove.map((entry) => richCard(entry)).join("")}</div></section>`
  );
}

function topSellersInAll() {
  return [...products].sort((a, b) => salesFor(b) - salesFor(a));
}
const shipping = (city) => (city === "Dhaka" ? 60 : 120);
const deliveryText = (city) =>
  (city === "Dhaka" ? t("Estimated 3–5 days", "আনুমানিক ৩–৫ দিন") : t("Estimated 5–7 days", "আনুমানিক ৫–৭ দিন")) +
  " · " +
  cash(shipping(city));
/* Seller Center reads the latest checkout preview from localStorage to
   show an "incomplete checkout" — this is a deliberate cross-file
   handoff, fed with the SERVER preview total, never a local recompute. */
function recordCheckoutPreview(entries, previewTotal) {
  const city = $("checkout-city")?.value ?? deliveryCity();
  write("checkout-preview", {
    id: recordId("CHK"),
    signature: JSON.stringify(entries),
    city,
    updatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    units: entries.reduce((sum, [, quantity]) => sum + quantity, 0),
    total: previewTotal ?? 0,
    items: entries.map(([key, quantity]) => ({
      name: cartItem(key)?.name ?? key,
      variant: "",
      quantity,
    })),
  });
}

/* Applied coupons, rendered from the server preview's per-code
   breakdown — the preview is the authority on what each code pays. */
function appliedCouponsHTML() {
  const preview = currentPreview();
  if (!appliedCoupons.length) return `<p class="muted"><small>No coupons applied — up to 3 can stack.</small></p>`;
  const discounts = preview?.discounts ?? [];
  return `<ul class="applied-coupons">${appliedCoupons.map((code) => {
    const d = discounts.find((x) => x.code === code);
    const off = d?.amount ?? 0;
    const noteText = d ? (d.applies ? "" : (d.reason ?? "doesn't apply")) : "not validated yet";
    return `<li><span>${esc(code)} — ${off ? "−" + cash(off) : cash(0)}${noteText ? " · " + esc(noteText) : ""}</span><button type="button" class="quiet" data-do="remove-coupon" data-value="${esc(code)}">Remove</button></li>`;
  }).join("")}</ul>`;
}

function checkoutPage() {
  if (!authedNow) return signInEmpty("Checkout", "Sign in to check out. Guest checkout isn't available.");
  const entries = Object.entries(cart);
  if (!entries.length)
    return (
      crumb("Checkout") +
      empty(
        "No items to check out",
        "Add an item to your cart first.",
        actionLink("Browse products", "/"),
      )
    );
  const preview = currentPreview();
  const addr = checkoutAddressRecord();
  const checkoutCity = addr?.city && deliveryCities.includes(addr.city) ? addr.city : deliveryCity();
  const coinsBalance = serverCoins?.balance ?? 0;
  const shipOpts = ["standard", "express", "economy"].map((id) => {
    const base = shipOptionsFor(checkoutCity, null).find((o) => o.id === id);
    const pv = serverPreviews?.[id];
    return { id, name: base?.name ?? id, eta: base?.eta ?? "", range: base?.range ?? "", fee: pv ? pv.shipping_fee : null };
  });
  return (
    crumb(["Cart", url("cart")], "Checkout") +
    heading("Checkout", "Preview delivery and review your order.") +
    (preview && preview.placeable === false ? `<p class="demo-note">${esc(preview.placeable_reason ?? "This order can't be placed as shown.")}</p>` : "") +
    (!preview && serverPreviewError ? `<p class="demo-note">Couldn't load the price breakdown: ${esc(serverPreviewError)}</p>` : "") +
    `<div class="split summary-split"><section class="surface pad"><h2>${local("Shipping details")}</h2><form class="suite-form" data-form="checkout">${note("No real payment is taken — payment methods are demo only.")}${serverAddresses.length ? `<label>${local("Delivery address")}<select id="checkout-address" name="address_id">${serverAddresses.map((a) => `<option value="${esc(a.id)}" ${a.id === addr?.id ? "selected" : ""}>${esc((a.label ?? "Address") + " — " + a.recipient + ", " + a.address_line + ", " + a.city)}</option>`).join("")}</select></label>` : `<p class="muted">No saved address yet — ${link("add one in your account", url("account", { tab: "addresses" }), "quiet")} first.</p>`}${field("Recipient name", "recipient", `required maxlength="80" autocomplete="off" value="${esc(addr?.recipient ?? "")}"`)}${field("Phone (optional)", "phone", `type="tel" maxlength="20" autocomplete="off" pattern="01[3-9][0-9]{8}" title="Enter a Bangladeshi mobile number, e.g. 01712345678" value="${esc(addr?.phone ?? "")}"`)}<label>${local("City")}<select id="checkout-city" name="city">${deliveryCities.map((city) => `<option value="${city}" ${city === checkoutCity ? "selected" : ""}>${local(city)}</option>`).join("")}</select></label>${field("Delivery address", "address", `required maxlength="160" autocomplete="off" value="${esc(addr?.address_line ?? "")}"`)}<fieldset class="ship-options-field" id="ship-options-field"><legend>Delivery options</legend>${shipOpts.map((o) => `<label class="ship-option-row"><input type="radio" name="ship-option" value="${o.id}" ${o.id === shipOption ? "checked" : ""}> <span><strong>${o.name}</strong> — ${o.fee === null ? "…" : o.fee ? cash(o.fee) : "Free"} · ${o.eta} · Get it by ${o.range}</span></label>`).join("")}</fieldset><label>${local("Payment method")}<select name="payment"><option value="Cash on delivery (demo)">${local("Cash on delivery (demo)")}</option><option value="Card (simulation)">${local("Card (simulation)")}</option><option value="Mobile wallet (simulation)">${local("Mobile wallet (simulation)")}</option></select></label><button class="solid" ${preview && preview.placeable === false ? "disabled" : ""}>${local("Place order")}</button></form></section><aside class="surface pad order-summary"><h2>${local("Order summary")}</h2>${entries.map(([id, n]) => { const line = cartLineFor(id); const x = cartItem(id); return `<p><span>${esc(line?.product_name ?? x?.name ?? id)}${line?.variant_name ? " · " + esc(line.variant_name) : ""} × ${n}</span>${money(line?.line_total ?? 0)}</p>`; }).join("")}<p><span>${local("Subtotal")}</span><strong>${money(preview?.subtotal ?? 0)}</strong></p><p><span>${local("Delivery")}</span><strong id="checkout-shipping">${preview ? cash(preview.shipping_fee) : "…"}</strong></p><p><span>${local("Discount")}</span><strong id="checkout-discount">${preview?.discount_total ? "−" + cash(preview.discount_total) : cash(0)}</strong></p><p><span>Coins (${coinsBalance} available · 100 = ৳10)</span><strong id="checkout-coins">${preview?.coins_discount ? "−" + cash(preview.coins_discount) : cash(0)}</strong></p><label class="facet-check"><input type="checkbox" id="use-coins" ${useCoins ? "checked" : ""}> Use my coins at checkout</label><p><strong>${local("Total")}</strong><strong id="checkout-total">${preview ? cash(preview.total) : "…"}</strong></p><p class="muted"><small id="checkout-placeable">${preview && preview.placeable === false ? esc(preview.placeable_reason ?? "") : ""}</small></p><form class="suite-form" data-form="coupon"><label>${local("Promo code")}<input name="code" maxlength="20" placeholder="${local("Enter a code")}" value=""></label><button class="quiet">${local("Apply code")}</button><small id="coupon-status" class="muted" role="status"></small></form><div id="applied-coupons">${appliedCouponsHTML()}</div>${protectionBox()}</aside></div>`
  );
}
function fillCheckoutAddress() {
  const addr = checkoutAddressRecord();
  if (!addr) return;
  const form = main.querySelector('[data-form="checkout"]');
  if (!form) return;
  const setVal = (name, val) => { const el = form.querySelector(`[name="${name}"]`); if (el) el.value = val ?? ""; };
  setVal("recipient", addr.recipient);
  setVal("phone", addr.phone ?? "");
  setVal("address", addr.address_line);
  const citySel = $("checkout-city");
  if (citySel && addr.city) citySel.value = addr.city;
}

function justPlacedBanner() {
  const placed = p.get("placed");
  if (!placed) return "";
  return `<p class="demo-note">Order ${esc(placed)} placed — no payment was taken. It appears below.</p>`;
}

function orderPage() {
  if (!authedNow) return signInEmpty("Orders & returns", "Sign in to see your orders.");
  const data = serverOrders ?? [];
  const disputes = serverDisputes ?? [];
  const tab = p.get("tab") === "disputes" ? "disputes" : "orders";
  return (
    crumb("Orders & returns") +
    heading(
      "Orders & returns",
      "Track your orders and manage disputes.",
    ) +
    protectionBox() +
    justPlacedBanner() +
    `<div class="section-tabs"><a href="${url("orders")}" aria-current="${tab === "orders" ? "page" : "false"}">${local("My orders")}</a><a href="${url("orders", { tab: "disputes" })}" aria-current="${tab === "disputes" ? "page" : "false"}">${local("Disputes")}</a></div>` +
    (tab === "disputes"
      ? `<section class="surface pad"><h2>Disputes</h2>${disputes.length
        ? disputes.map((d) => {
            const order = (serverOrders ?? []).find((o) => o.id === d.order_id);
            const canReply = d.status === "open" || d.status === "waiting_seller";
            return `<article class="list-line"><div><strong>${esc(order?.order_number ?? d.order_id)}</strong><small>${esc(d.type)} · ${esc(d.reason)} · ${esc(String(d.created_at ?? "").slice(0, 10))}</small>${d.seller_reply ? `<p class="store-description">Seller reply: ${esc(d.seller_reply)}</p>` : ""}${d.resolution ? `<p class="store-description">Resolution: ${esc(d.resolution)}${d.resolution_note ? " — " + esc(d.resolution_note) : ""}${d.refund_amount != null ? " · Refund " + cash(d.refund_amount) : ""}</p>` : ""}${canReply ? `<form class="suite-form" data-form="dispute-reply"><input type="hidden" name="id" value="${esc(d.id)}"><label>Reply<textarea name="message" required rows="2" maxlength="500" placeholder="Add more detail for the seller"></textarea></label><button class="quiet">Send reply</button></form>` : ""}</div>${badge(d.status, d.status === "open" || d.status === "waiting_seller" ? "red" : "")}</article>`;
          }).join("")
        : "<p class='muted'>No disputes opened. Use “Open dispute” on an order to start one.</p>"}</section>`
      : data.length
        ? `<div class="stack">${data.map((o) => {
          const detail = serverOrderDetails[o.id];
          const status = o.status;
          const isDelivered = status === "delivered" || status === "completed";
          const dispute = disputes.find((d) => d.order_id === o.id);
          const canCancel = status === "placed" || status === "confirmed";
          return `<article class="surface pad"><div class="small-heading"><div><h2>${esc(o.order_number)}</h2><p class="muted">${o.placed_at ? fmtOrderDate(new Date(o.placed_at)) + " · " : ""}${esc(o.city ?? "")} · ${esc(o.payment_method ?? "")}${o.recipient ? ` · ${esc(o.recipient)}` : ""}${o.discount_total ? ` · Discount: −${cash(o.discount_total)}` : ""}${o.coins_discount ? ` · Coins used: −${cash(o.coins_discount)}` : ""}</p></div>${badge(orderStatusLabel(status), status === "cancelled" ? "red" : "")}</div>${detail ? detail.items.map((it) => `<p>${esc(it.name)}${it.variant_name ? " · " + esc(it.variant_name) : ""} × ${it.qty} — ${money(it.line_total)} <small class="muted">(${cash(it.unit_price)} each)</small>${isDelivered ? ` ${link("Review", url("product", { id: it.product_id ?? "" }), "quiet")}` : ""}</p>`).join("") : `<p class="muted">Items couldn't be loaded for this order.</p>`}${o.recipient || o.address ? `<p class="muted"><small>Deliver to ${esc(o.recipient ?? "")}${o.phone ? " · " + esc(o.phone) : ""}${o.address ? " — " + esc(o.address) : ""}, ${esc(o.city ?? "")}</small></p>` : ""}<p class="muted"><small>Delivery: ${esc(o.shipping_method)} · Shipping ${cash(o.shipping_fee)}</small></p>${isDelivered ? `<p class="muted"><small>Delivery coins (+5) are granted by the server when the seller marks the order delivered.</small></p>` : ""}<p class="order-total">${money(o.total)}</p><div class="pdp-shortcuts">${button("Track order", "track", o.id)}${button("Invoice", "invoice", o.id)}${canCancel ? button("Cancel order", "cancel-order", o.id) : ""}${dispute ? badge("Dispute: " + dispute.status, "red") : status === "cancelled" ? "" : button("Open dispute", "dispute", o.id)}${isDelivered ? button("Request a return", "return", o.id) : ""}</div></article>`;
        }).join("")}</div>`
        : empty(
            "No orders yet",
            "Orders you place will appear here.",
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
  const kindText = c.kind === "percent" ? `${c.percent}% off` : `${cash(c.off || 0)} off`;
  const scopeText = c.scope === "product" && c.product_id ? ` · product ${esc(c.product_id)}` : c.scope === "store" && c.store_id ? ` · store ${esc(c.store_id)}` : " · sitewide";
  return `${kindText} · min ${cash(c.min_spend || 0)}${c.max_discount ? " · max " + cash(c.max_discount) + " off" : ""}${scopeText}${c.expires_at ? " · expires " + esc(String(c.expires_at).slice(0, 10)) : ""}${c.already_redeemed ? " · already redeemed" : ""}`;
}

function couponsWallet() {
  const list = serverCoupons ?? [];
  return `<section class="surface pad"><h2>Coupons wallet</h2><p class="muted">Coupons from your account. Apply up to 3 stacked codes at checkout — the server checks each code and the checkout total is the authority.</p>${list.length ? `<ul class="wallet-list">${list.map((c) => `<li><div><strong>${esc(c.code)}</strong><small>${couponTerms(c)}</small></div><div class="pdp-shortcuts">${c.already_redeemed ? badge("Redeemed") : button("Apply at checkout", "apply-coupon", c.code, "solid")}</div></li>`).join("")}</ul>` : `<p class="muted">No coupons in your wallet yet.</p>`}${actionLink("Go to checkout", url("checkout"))}</section>`;
}

function coinsWallet() {
  const balance = serverCoins?.balance ?? 0;
  const ledger = serverCoins?.ledger ?? [];
  const value = Math.floor(balance / 100) * 10;
  return `<section class="surface pad"><h2>My Coins</h2><p class="coins-balance"><strong>${balance}</strong> coins</p><p class="muted">${value ? `Worth ${cash(value)} off at checkout` : "Earn 100 coins to save ৳10 at checkout"} · 100 coins = ৳10 off at checkout.</p><div class="pdp-shortcuts">${button("Daily check-in · +20 coins", "checkin", "", "solid")}</div><h3>How to earn</h3><ul class="earn-list"><li>Daily check-in — +20 coins (once per day)</li><li>Delivery — +5 coins when the seller marks your order delivered</li></ul><h3>Recent activity</h3>${ledger.length ? `<ul class="wallet-list">${ledger.map((h) => `<li><div><strong>${esc(h.reason)}</strong><small>${esc(String(h.at ?? "").slice(0, 10))}</small></div><span>${h.delta > 0 ? "+" : ""}${h.delta}</span></li>`).join("")}</ul>` : `<p class="muted">No coin activity yet.</p>`}</section>`;
}

function paymentTab() {
  const methods = serverPayments ?? [];
  return `<section class="surface pad"><h2>Saved payment methods</h2>${note("Demo only — only the last 4 digits are stored. No real card or wallet is charged.")}${methods.length ? `<ul class="wallet-list">${methods.map((m) => `<li><div><strong>${esc(m.label)}</strong><small>${esc(m.kind)}${m.last4 ? " ···· " + esc(m.last4) : ""}</small></div><div class="pdp-shortcuts">${m.is_default ? badge("Default") : button("Set default", "default-payment", m.id)}${button("Remove", "remove-payment", m.id)}</div></li>`).join("")}</ul>` : `<p class="muted">No payment methods saved yet.</p>`}<h3>Add a method (demo)</h3><form class="suite-form" data-form="payment"><label>Method<select name="kind"><option value="card">Card</option><option value="bkash">bKash</option><option value="nagad">Nagad</option><option value="cod">Cash on delivery</option></select></label>${field("Label (e.g. Visa)", "label", 'required maxlength="40"')}${field("Last 4 digits", "last4", 'maxlength="4" pattern="[0-9]{4}" inputmode="numeric"')}<button class="solid">Save payment method</button></form></section>`;
}

function addressesTab() {
  const list = serverAddresses ?? [];
  return `<section class="surface pad"><h2>Saved addresses</h2>${note("Saved to your account. The default address pre-fills the checkout form.")}${list.length ? `<ul class="wallet-list">${list.map((a) => `<li><div><strong>${esc(a.label ?? "Address")}</strong><small>${esc(a.recipient)} · ${esc(a.address_line)}, ${esc(a.city)}${a.phone ? " · " + esc(a.phone) : ""}</small></div><div class="pdp-shortcuts">${a.is_default ? badge("Default") : button("Set default", "default-address", a.id)}${button("Edit", "edit-address", a.id)}${button("Remove", "remove-address", a.id)}</div></li>`).join("")}</ul>` : `<p class="muted">No addresses saved yet.</p>`}<h3>Add an address</h3><form class="suite-form" data-form="address">${field("Label (e.g. Home)", "label", 'required maxlength="40"')}${field("Recipient name", "recipient", 'required maxlength="80"')}${field("Phone (optional)", "phone", 'type="tel" maxlength="20" pattern="01[3-9][0-9]{8}" title="Enter a Bangladeshi mobile number, e.g. 01712345678"')}<label>City<select name="city">${deliveryCities.map((city) => `<option>${city}</option>`).join("")}</select></label>${field("Address", "address", 'required maxlength="160"')}<label class="facet-check"><input type="checkbox" name="makeDefault"> Make this my default address</label><button class="solid">Save address</button></form></section>`;
}

function accountPage() {
  if (!authedNow) return signInEmpty("Account", "Sign in to manage your account, orders, wishlist, coins and coupons.");
  const tabs = [
    ["overview", "Overview"],
    ["saved", "Wishlist"],
    ["profile", "Profile"],
    ["addresses", "Addresses"],
    ["payment", "Payment"],
    ["notifications", "Notifications"],
    ["coupons", "My Coupons"],
    ["coins", "My Coins"],
    ["followed", "Followed stores"],
    ["recent", "Recently viewed"],
  ];
  const tab = tabs.some((x) => x[0] === p.get("tab"))
    ? p.get("tab")
    : "overview";
  const profile = serverProfile ?? {};
  let content;
  if (tab === "saved")
    content = serverWishlist?.length
      ? wishlistTiles(serverWishlist)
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
    content = `<section class="surface pad"><h2>Profile</h2>${note("Saved to your account.")}<p class="muted">Email: ${esc(profile.email ?? "")} (can't be changed here)</p><form class="suite-form" data-form="profile">${field("Display name", "name", `required maxlength="70" value="${esc(profile.name ?? "")}"`)}${field("Phone (optional)", "phone", `type="tel" maxlength="20" value="${esc(profile.phone ?? "")}"`)}<button class="solid">Save profile</button></form></section>`;
  else if (tab === "payment")
    content = paymentTab();
  else if (tab === "addresses")
    content = addressesTab();
  else if (tab === "notifications")
    content = notificationsTab();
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
          return `<article class="surface supplier-card"><span class="seller-avatar">${esc(store.initial ?? store.name?.slice(0, 1) ?? "?")}</span><h2>${esc(store.name)}</h2><p>${esc(store.focus)} · ${esc(store.city)}</p><p class="muted">${esc(storeRatingText(store))}</p>${actionLink("Visit storefront", url("store", { id: store.id }))} ${button("Unfollow", "follow-store", store.id)}</article>`;
        }).join("")}</div>`
      : empty("No stores followed", "Follow a store from any product page.", actionLink("Browse products", "/"));
  else
    content = `<div class="supplier-grid">${[
      ["Orders & returns", url("orders")],
      ["Wishlist · " + (serverWishlist?.length ?? 0), url("account", { tab: "saved" })],
      ["Sourcing requests", url("rfq")],
      ["Notifications" + (serverUnread ? " · " + serverUnread + " unread" : ""), url("account", { tab: "notifications" })],
      ["Coupons · " + (serverCoupons?.length ?? 0) + " available", url("account", { tab: "coupons" })],
      ["My Coins · " + (serverCoins?.balance ?? 0) + " coins", url("account", { tab: "coins" })],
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
    `<div class="section-tabs account-tabs">${tabs.map(([id, name]) => `<a href="${url("account", { tab: id })}" aria-current="${tab === id ? "page" : "false"}">${name}${id === "notifications" && serverUnread ? " (" + serverUnread + ")" : ""}</a>`).join("")}</div>` +
    content
  );
}
function wishlistTiles(items) {
  return `<div class="suite-grid">${items.map((w) => `<article class="mini-card"><a href="${url("product", { id: w.product_id })}"><div class="mini-image">${w.image_path ? `<img src="${esc(w.image_path)}" alt="" loading="lazy">` : `<span class="product-no-image" role="img" aria-label="Image unavailable">Image unavailable</span>`}</div><div class="mini-copy"><small>${esc(categoryName({ category: w.category }))}</small><h3>${esc(w.name)}</h3><span class="money${w.discount ? " sale" : ""}">${cash(w.price)}</span> ${w.discount ? `<s>${cash(w.original)}</s>` : ""}</div></a><div class="pdp-shortcuts wishlist-actions"><button type="button" class="quiet" data-do="add-quick" data-value="${esc(w.product_id)}">Add to cart</button><button type="button" class="quiet" data-do="unsave" data-value="${esc(w.product_id)}">Remove</button></div></article>`).join("")}</div>`;
}
function notificationsTab() {
  const page = serverNotifications ?? {};
  const list = Array.isArray(page) ? page : (page.items ?? []);
  return `<section class="surface pad"><h2>Notifications</h2>${serverUnread > 0 ? `<div class="pdp-shortcuts">${button("Mark all as read", "notif-read-all", "", "solid")}</div>` : ""}${list.length ? `<ul class="wallet-list">${list.map((n) => `<li><div><strong>${esc(n.title)}</strong><small>${esc(n.body)}${n.created_at ? " · " + esc(String(n.created_at).slice(0, 10)) : ""}</small></div><div class="pdp-shortcuts">${n.read ? badge("Read") : button("Mark read", "notif-read", n.id)}</div></li>`).join("")}</ul>` : `<p class="muted">No notifications yet.</p>`}</section>`;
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
          "Eligible items can be returned within 7 days after delivery. Open a dispute from the order and choose Return request.",
        ],
        [
          "Payments & disputes",
          "No real payment is taken. Buyer protection covers delivered orders for 7 days — open a dispute from the order if something is wrong.",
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
async function paint() {
  const seq = ++paintSeq;
  await prefetchCommerce();
  if (seq !== paintSeq) return;
  paintHeader();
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
  main.innerHTML = await (Object.hasOwn(pages, view)
    ? pages[view]()
    : empty(
        "Page not found",
        "Return to the marketplace.",
        actionLink("Shop now", "/"),
      ));
  document.title =
    (main.querySelector("h1")?.textContent ?? "Nook Market") + " · Nook Market";
  const checkout = main.querySelector('[data-form="checkout"]');
  if (checkout) {
    fillCheckoutAddress();
    const preview = currentPreview();
    if (preview) recordCheckoutPreview(Object.entries(cart), preview.total);
  }
  if (view === "store" && $("store-page") && storePageData)
    bindStorefrontPage($("store-page"), storePageData.store, storePageData.items);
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
async function addCart() {
  if (!available(item)) {
    notify("This item is unavailable.");
    return false;
  }
  if (!(await ensureLoggedIn())) return false;
  const c = await loadCommerce();
  try {
    const prev = cart[item.id] ?? 0;
    const resp = await c.store.addToCart(item.id, amount);
    syncLocalCart(resp);
    const line = cartLineFor(item.id);
    notify(line && line.qty < prev + amount ? `Added ${line.qty - prev} — that's the most available at this price` : "Added to your cart");
    return true;
  } catch (e) {
    notify(apiErrorMessage(e));
    return false;
  }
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
  if (action === "review") {
    modal(
      "Write a review",
      `<form class="suite-form" data-form="review"><label>Rating<select name="stars"><option value="5">5 stars</option><option value="4">4 stars</option><option value="3">3 stars</option><option value="2">2 stars</option><option value="1">1 star</option></select></label>${field("Title", "title", 'required maxlength="80"')}<label>Review<textarea name="copy" required maxlength="400" rows="3"></textarea></label><button class="solid">Post review</button></form>`,
    );
    return;
  }
  if (action === "dispute" || action === "return") {
    const isReturn = action === "return";
    modal(
      isReturn ? "Request a return" : "Open a dispute",
      `<form class="suite-form" data-form="dispute"><input type="hidden" name="order" value="${esc(value)}">${note("One open dispute per order — a second one is refused by the server.")}${isReturn ? `<input type="hidden" name="disputeType" value="return">` : `<label>What went wrong?<select name="disputeType"><option value="not_received">Item not received</option><option value="damaged">Damaged item</option><option value="refund">Item not as described / refund</option><option value="return">Return request</option></select></label>`}<label>Reason<textarea name="reason" rows="3" maxlength="300" required placeholder="Describe the problem"></textarea></label><button class="solid">${isReturn ? "Request return" : "Open dispute"}</button></form>`,
    );
    return;
  }
  if (action === "edit-address") {
    const a = (serverAddresses ?? []).find((x) => x.id === value);
    if (!a) return;
    modal(
      "Edit address",
      `<form class="suite-form" data-form="address"><input type="hidden" name="id" value="${esc(a.id)}">${field("Label (e.g. Home)", "label", `required maxlength="40" value="${esc(a.label ?? "")}"`)}${field("Recipient name", "recipient", `required maxlength="80" value="${esc(a.recipient ?? "")}"`)}${field("Phone (optional)", "phone", `type="tel" maxlength="20" pattern="01[3-9][0-9]{8}" title="Enter a Bangladeshi mobile number, e.g. 01712345678" value="${esc(a.phone ?? "")}"`)}<label>City<select name="city">${deliveryCities.map((city) => `<option ${city === a.city ? "selected" : ""}>${city}</option>`).join("")}</select></label>${field("Address", "address", `required maxlength="160" value="${esc(a.address_line ?? "")}"`)}<label class="facet-check"><input type="checkbox" name="makeDefault" ${a.is_default ? "checked" : ""}> Make this my default address</label><button class="solid">Save address</button></form>`,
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
  if (action === "sign-in") {
    showSignIn();
  } else if (action === "gallery") {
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
  } else if (action === "apply-coupon") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      if (appliedCoupons.includes(value)) { notify(value + " is already applied"); return; }
      if (appliedCoupons.length >= 3) { notify("You can stack up to 3 coupons"); return; }
      const c = await loadCommerce();
      try {
        const res = await c.store.validateCoupon(value, checkoutItemsPayload());
        if (!res?.valid) { notify(res?.reason ?? (value + " doesn't apply to this cart.")); return; }
        appliedCoupons = [...appliedCoupons, value];
        notify(value + " applied — " + cash(res.discount) + " off");
      } catch (e) { notify(apiErrorMessage(e)); return; }
      if (view === "checkout") await refreshCheckoutTotal();
      else location.href = url("checkout");
    })();
  } else if (action === "remove-coupon") {
    appliedCoupons = appliedCoupons.filter((c) => c !== value);
    void refreshCheckoutTotal();
    notify(value + " removed");
  } else if (action === "checkin") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try {
        await c.store.checkIn();
        notify("Checked in · +20 coins");
      } catch (e) {
        notify(apiErrorStatus(e) === 409 ? "Already checked in today" : apiErrorMessage(e));
      }
      paint();
    })();
  } else if (action === "add-quick") {
    void (async () => {
      const entry = byId.get(value);
      if (!entry || !available(entry)) { notify("This item is unavailable."); return; }
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try {
        const resp = await c.store.addToCart(entry.id, 1);
        syncLocalCart(resp);
        notify("Added to your cart");
      } catch (e) { notify(apiErrorMessage(e)); }
    })();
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
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try {
        if (saved.has(value)) {
          await c.store.removeWishlist(value);
          saved.delete(value);
          notify("Removed from wishlist");
        } else {
          await c.store.addWishlist(value);
          saved.add(value);
          notify("Saved to wishlist");
        }
      } catch (e) {
        if (apiErrorStatus(e) === 409 && !saved.has(value)) {
          saved.add(value);
          notify("Already in your wishlist");
        } else notify(apiErrorMessage(e));
      }
      control.textContent = saved.has(value) ? local("Saved to wishlist") : local("Save to wishlist");
    })();
  } else if (action === "unsave") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try { await c.store.removeWishlist(value); }
      catch (e) {
        if (apiErrorStatus(e) !== 404) { notify(apiErrorMessage(e)); return; }
      }
      saved.delete(value);
      paint();
      notify("Removed from wishlist");
    })();
  } else if (action === "remove-payment") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try { await c.store.deletePaymentMethod(value); } catch (e) { notify(apiErrorMessage(e)); return; }
      paint();
      notify("Payment method removed");
    })();
  } else if (action === "default-payment") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try { await c.store.setDefaultPaymentMethod(value); } catch (e) { notify(apiErrorMessage(e)); return; }
      paint();
      notify("Default payment method updated");
    })();
  } else if (action === "remove-address") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try { await c.store.deleteAddress(value); } catch (e) { notify(apiErrorMessage(e)); return; }
      paint();
      notify("Address removed");
    })();
  } else if (action === "default-address") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try { await c.store.setDefaultAddress(value); } catch (e) { notify(apiErrorMessage(e)); return; }
      paint();
      notify("Default address updated");
    })();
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
    void (async () => {
      if (!(await addCart())) return;
      if (action === "buy-now") location.href = url("checkout");
    })();
  } else if (action === "cart-remove") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try {
        const resp = await c.store.removeFromCart(value);
        syncLocalCart(resp);
      } catch (e) { notify(apiErrorMessage(e)); return; }
      paint();
    })();
  } else if (action === "track") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const detail = serverOrderDetails[value];
      const order = (serverOrders ?? []).find((o) => o.id === value);
      if (!detail || !order) { notify("Couldn't load this order — try again."); return; }
      let protectionNote = "";
      const c = await loadCommerce();
      if (typeof c.api === "function") {
        try {
          const prot = await c.api(`/orders/${value}/protection`, { auth: true });
          protectionNote = prot?.note ? `<p class="muted">${esc(prot.note)}</p>` : "";
        } catch { /* protection stays hidden */ }
      }
      const steps = ["placed", "confirmed", "shipped", "delivered", "completed"];
      const labels = { placed: "Order placed", confirmed: "Confirmed", shipped: "Shipped", delivered: "Delivered", completed: "Completed" };
      if (order.status === "cancelled") {
        modal("Track " + order.order_number, `<p>This order was cancelled.</p>`);
        return;
      }
      const current = Math.max(0, steps.indexOf(order.status));
      modal(
        "Track " + order.order_number,
        `${protectionNote}<p class="muted">Delivery: ${esc(order.shipping_method)}${order.phone ? ` · ${esc(order.phone)}` : ""}</p><ol class="timeline">${steps.map((step, i) => `<li class="${i < current ? "done" : i === current ? "current" : ""}">${i === current ? `<strong>${labels[step]}</strong><small>Current status</small>` : labels[step]}</li>`).join("")}</ol>${detail.history?.length ? `<dl class="facts">${detail.history.map((h) => `<div><dt>${esc(orderStatusLabel(h.status))}</dt><dd>${esc(String(h.at ?? "").slice(0, 16).replace("T", " "))}${h.note ? " — " + esc(h.note) : ""}</dd></div>`).join("")}</dl>` : ""}`,
      );
    })();
  } else if (action === "cancel-order") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try { await c.store.cancelOrder(value); notify("Order cancelled"); }
      catch (e) { notify(apiErrorStatus(e) === 409 ? "This order can no longer be cancelled." : apiErrorMessage(e)); return; }
      paint();
    })();
  } else if (action === "invoice") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try {
        const inv = await c.store.getInvoice(value);
        modal("Invoice " + (inv.order_number ?? value),
          `<p class="muted">Invoice data (JSON) — no PDF is available for this order.</p><dl class="facts"><div><dt>Order</dt><dd>${esc(inv.order_number ?? "")}</dd></div><div><dt>Status</dt><dd>${esc(inv.status ?? "")}${inv.cancelled ? " (cancelled — not payable)" : ""}</dd></div><div><dt>Placed</dt><dd>${esc(String(inv.placed_at ?? "").slice(0, 10))}</dd></div><div><dt>Subtotal</dt><dd>${cash(inv.subtotal ?? 0)}</dd></div><div><dt>Discounts</dt><dd>${(inv.discounts ?? []).map((d) => esc(d.code) + (d.amount != null ? " −" + cash(d.amount) : "")).join(", ") || "—"}</dd></div><div><dt>Shipping (${esc(inv.shipping_method ?? "")})</dt><dd>${cash(inv.shipping_fee ?? 0)}</dd></div><div><dt>Coins discount</dt><dd>${inv.coins_discount ? "−" + cash(inv.coins_discount) : cash(0)}</dd></div><div><dt>Total</dt><dd>${cash(inv.total ?? 0)}</dd></div><div><dt>Payment</dt><dd>${esc(inv.payment_method ?? "—")}</dd></div></dl>${(inv.items ?? []).map((it) => `<p>${esc(it.name)} × ${it.qty} — ${cash(it.line_total)}</p>`).join("")}`);
      } catch (e) { notify(apiErrorMessage(e)); }
    })();
  } else if (action === "notif-read") {
    void (async () => {
      const c = await loadCommerce();
      try { await c.store.markNotificationRead(value); } catch (e) { notify(apiErrorMessage(e)); return; }
      paint();
    })();
  } else if (action === "notif-read-all") {
    void (async () => {
      const c = await loadCommerce();
      try { await c.store.markAllNotificationsRead(); } catch (e) { notify(apiErrorMessage(e)); return; }
      paint();
    })();
  } else if (action === "helpful") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      if (typeof c.api !== "function") { notify("Helpful votes aren't available yet."); return; }
      try {
        await c.api(`/reviews/${value}/helpful`, { method: "POST", auth: true });
        notify("Thanks for your feedback");
        await loadProductServerData(item.id);
        selectTab("reviews");
      } catch (e) {
        notify(apiErrorStatus(e) === 409 ? "You already voted this helpful" : apiErrorMessage(e));
      }
    })();
  } else if (action === "hist-filter") {
    reviewFilter = value;
    selectTab("reviews");
  } else if (action === "ship-option") {
    shipOption = value;
    write("ship-option", value);
    document.querySelectorAll(".ship-option").forEach((x) => x.classList.toggle("selected", x === control));
    const feeLine = $("pdp-ship-fee");
    if (feeLine && item) {
      const picked = shipOptionsFor(deliveryCity(), item).find((o) => o.id === value);
      feeLine.textContent = `Shipping ${picked && picked.fee ? "from " + cash(picked.fee) : "Free"} · Get it by ${picked?.range ?? deliveryRange(deliveryCity()).label}`;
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
    const qty = Math.trunc(Number(target.value)) || 0;
    void (async () => {
      if (!(await ensureLoggedIn())) { paint(); return; }
      const c = await loadCommerce();
      try {
        const resp = await c.store.setCartQty(id, qty);
        syncLocalCart(resp);
      } catch (e) { notify(apiErrorMessage(e)); }
      paint();
    })();
  }
  if (target.id === "checkout-address") {
    fillCheckoutAddress();
    void refreshCheckoutTotal();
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
async function refreshCheckoutTotal() {
  const form = main.querySelector('[data-form="checkout"]');
  if (!$("checkout-total") || !form) return;
  await fetchCheckoutPreviews();
  const preview = currentPreview();
  if (!preview) {
    if ($("coupon-status")) $("coupon-status").textContent = serverPreviewError || "Couldn't load the price breakdown.";
    return;
  }
  $("checkout-shipping").textContent = cash(preview.shipping_fee);
  $("checkout-discount").textContent = preview.discount_total
    ? "−" + cash(preview.discount_total)
    : cash(0);
  if ($("checkout-coins")) $("checkout-coins").textContent = preview.coins_discount ? "−" + cash(preview.coins_discount) : cash(0);
  $("checkout-total").textContent = cash(preview.total);
  const placeBtn = form.querySelector("button.solid");
  if (placeBtn) placeBtn.disabled = preview.placeable === false;
  if ($("checkout-placeable")) $("checkout-placeable").textContent = preview.placeable === false ? (preview.placeable_reason ?? "") : "";
  if ($("applied-coupons")) $("applied-coupons").innerHTML = appliedCouponsHTML();
  /* The ship-option radio labels come from the per-method previews, so
     the fee shown is always the fee the server would charge. */
  const fieldset = $("ship-options-field");
  if (fieldset) fieldset.innerHTML = `<legend>Delivery options</legend>${["standard", "express", "economy"].map((id) => {
    const pv = serverPreviews?.[id];
    const base = shipOptionsFor($("checkout-city").value, null).find((o) => o.id === id);
    return `<label class="ship-option-row"><input type="radio" name="ship-option" value="${id}" ${id === shipOption ? "checked" : ""}> <span><strong>${base?.name ?? id}</strong> — ${pv ? (pv.shipping_fee ? cash(pv.shipping_fee) : "Free") : "…"} · ${base?.eta ?? ""} · Get it by ${base?.range ?? ""}</span></label>`;
  }).join("")}`;
  recordCheckoutPreview(Object.entries(cart), preview.total);
}

document.addEventListener("submit", async (event) => {
  const form = event.target,
    type = form.dataset.form;
  if (!type) return;
  event.preventDefault();
  const value = Object.fromEntries(new FormData(form, event.submitter));
  let status = "Saved.";
  const c = await loadCommerce();
  if (type === "coupon") {
    const code = normalizePromoCode(value.code);
    if (!code) { $("coupon-status").textContent = "Enter a code."; return; }
    if (appliedCoupons.includes(code)) { $("coupon-status").textContent = code + " is already applied."; return; }
    if (appliedCoupons.length >= 3) { $("coupon-status").textContent = "You can stack up to 3 coupons."; return; }
    if (!(await ensureLoggedIn())) return;
    try {
      const res = await c.store.validateCoupon(code, checkoutItemsPayload());
      if (!res?.valid) { $("coupon-status").textContent = res?.reason ?? (code + " doesn't apply to this cart."); return; }
      appliedCoupons = [...appliedCoupons, code];
      $("coupon-status").textContent = code + " applied — " + cash(res.discount) + " off.";
    } catch (e) { $("coupon-status").textContent = apiErrorMessage(e); return; }
    await refreshCheckoutTotal();
    return;
  }
  if (type === "dispute") {
    if (!(await ensureLoggedIn())) return;
    const orderId = value.order;
    const disputeType = value.disputeType || "refund";
    if (!["return", "refund", "not_received", "damaged"].includes(disputeType)) { notify("Choose what went wrong."); return; }
    try {
      await c.store.openDispute({ order_id: orderId, type: disputeType, reason: String(value.reason || "").trim() || disputeType, evidence_urls: [] });
      status = "Dispute opened";
    } catch (e) {
      notify(apiErrorMessage(e));
      if (dialog.open) dialog.close();
      return;
    }
    if (dialog.open) dialog.close();
    notify(status);
    location.href = url("orders", { tab: "disputes" });
    return;
  }
  if (type === "dispute-reply") {
    if (!(await ensureLoggedIn())) return;
    try {
      await c.store.replyDispute(value.id, String(value.message || "").trim());
      status = "Reply sent";
    } catch (e) { notify(apiErrorMessage(e)); return; }
    paint();
    if (dialog.open) dialog.close();
    notify(status);
    return;
  }
  if (type === "delivery") {
    write("delivery-city", value.city);
    sharedHeader.querySelector("[data-delivery-label]").textContent = local(value.city);
    $("ship-city").textContent = local(value.city);
    $("shipping-estimate").textContent = deliveryText(value.city);
    status = "Delivery location updated";
  } else if (type === "quote") {
    write("quotes", [{ ...value, id: recordId("RFQ") }, ...read("quotes", [])]);
    status = "Request saved locally";
    if (view === "rfq") paint();
  } else if (type === "buyer-quote") {
    if (!["Accepted", "Declined"].includes(value.decision)) return;
    if (!updateQuote(value.id, { decision: value.decision }, (request) => request.offer && !request.decision)) return;
    paint();
    status = "Offer " + value.decision.toLowerCase();
  } else if (type === "review") {
    if (!(await ensureLoggedIn())) return;
    if (!item) return;
    try {
      await c.api(`/products/${item.id}/reviews`, { method: "POST", body: { rating: Number(value.stars), title: String(value.title || "").trim(), body: String(value.copy || "").trim() }, auth: true });
      status = "Review posted";
    } catch (e) {
      notify(apiErrorMessage(e));
      return;
    }
    await loadProductServerData(item.id);
    selectTab("reviews");
    if (dialog.open) dialog.close();
    notify(status);
    return;
  } else if (type === "payment") {
    if (!(await ensureLoggedIn())) return;
    const kind = String(value.kind || "").toLowerCase();
    const last4 = String(value.last4 || "").trim();
    if (kind !== "cod" && !/^\d{4}$/.test(last4)) {
      notify("Enter the last 4 digits (demo only — never a full number).");
      return;
    }
    if (kind === "cod" && last4) {
      notify("Cash on delivery has no digits.");
      return;
    }
    try {
      await c.store.addPaymentMethod({ kind, label: String(value.label || "").trim(), last4: last4 || undefined });
      status = "Payment method saved (demo)";
    } catch (e) { notify(apiErrorMessage(e)); return; }
    paint();
    if (dialog.open) dialog.close();
    notify(status);
    return;
  } else if (type === "address") {
    if (!(await ensureLoggedIn())) return;
    const body = {
      label: String(value.label || "").trim() || undefined,
      recipient: String(value.recipient || "").trim(),
      phone: String(value.phone || "").trim() || undefined,
      address_line: String(value.address || "").trim(),
      city: String(value.city || "").trim(),
      is_default: value.makeDefault === "on" ? true : undefined,
    };
    try {
      if (value.id) {
        if (typeof c.api !== "function") throw new Error("Address editing isn't available yet.");
        await c.api(`/addresses/${value.id}`, { method: "PATCH", body, auth: true });
        if (body.is_default) await c.store.setDefaultAddress(value.id);
      } else {
        await c.store.addAddress(body);
      }
      status = "Address saved";
    } catch (e) { notify(apiErrorMessage(e)); return; }
    paint();
    if (dialog.open) dialog.close();
    notify(status);
    return;
  } else if (type === "profile") {
    if (!(await ensureLoggedIn())) return;
    try {
      await c.store.updateProfile({ name: String(value.name || "").trim(), phone: String(value.phone || "").trim() || undefined });
      status = "Profile saved";
    } catch (e) { notify(apiErrorMessage(e)); return; }
    paint();
    if (dialog.open) dialog.close();
    notify(status);
    return;
  } else if (type === "checkout") {
    if (!(await ensureLoggedIn())) return;
    const entries = Object.entries(cart);
    if (!entries.length) return;
    if (!(value.recipient || "").trim() || !(value.address || "").trim()) {
      notify("Enter a recipient name and delivery address.");
      return;
    }
    if (value.phone && !/^01[3-9]\d{8}$/.test(String(value.phone).trim())) {
      notify("Enter a Bangladeshi mobile number, e.g. 01712345678.");
      return;
    }
    const addrId = selectedCheckoutAddressId();
    if (!addrId) {
      notify("Add a delivery address first — see Account → Addresses.");
      return;
    }
    /* Keep the saved address in sync with what the buyer typed, so the
       order's address matches the form (PATCH is a backend endpoint). */
    const addr = checkoutAddressRecord();
    try {
      if (addr && ((value.recipient || "").trim() !== addr.recipient || (value.address || "").trim() !== addr.address_line || (value.phone || "").trim() !== (addr.phone ?? ""))) {
        if (typeof c.api === "function") await c.api(`/addresses/${addrId}`, { method: "PATCH", body: { recipient: (value.recipient || "").trim(), address_line: (value.address || "").trim(), phone: (value.phone || "").trim() || undefined }, auth: true });
      }
    } catch (e) { notify("Couldn't save the address change: " + apiErrorMessage(e)); return; }
    let placed;
    try {
      placed = await c.store.doCheckout({ address_id: addrId, phone: String(value.phone || "").trim() || undefined, city: value.city || undefined, shipping_method: shipOption, coupon_codes: appliedCoupons, use_coins: useCoins, payment_method: value.payment });
    } catch (e) { notify(apiErrorMessage(e)); return; }
    appliedCoupons = [];
    useCoins = false;
    write("use-coins", false);
    const numbers = (placed?.orders ?? []).map((o) => o.order_number ?? o.id).filter(Boolean);
    try {
      const fresh = await c.store.getCart();
      syncLocalCart(fresh);
    } catch { cart = {}; paintHeader(); }
    location.href = url("orders", numbers.length ? { placed: numbers.join(",") } : {});
    return;
  } else if (!sellerSubmit(type, value, { notify, paint })) return;
  if (dialog.open) dialog.close();
  notify(status);
});

/* ---- Boot (M5): hydrate the catalogue before the first render, then
   resolve the PDP item / store from the live data. ---- */
(async function boot() {
  try {
    await ensureCatalog();
    refreshBrands();
    await refreshDepartments();
  } catch { /* pages render with whatever catalogue loaded */ }
  recomputeCatalogSets();
  if (view === "product" && p.get("id")) {
    if (byId.get(p.get("id"))) item = byId.get(p.get("id"));
    try {
      const det = await fetchProductDetail(p.get("id"));
      if (det?.ok && det.item) {
        item = det.item;
        serverProductDetail = det.item;
      }
    } catch { /* keep the catalogue row */ }
  }
  merchant =
    stores.find((store) => store.id === p.get("id")) ??
    read("seller-registered-stores", []).find(
      (store) => store.id === p.get("id") || store.slug === p.get("id"),
    );
  paint();
})();
