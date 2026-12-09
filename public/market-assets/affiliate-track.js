/* Nook affiliate journey tracking (buyer storefront).
 *
 * Sends product_view / add_to_cart / checkout_started to
 * POST /api/v1/affiliate/events ONLY for visitors who arrived through
 * an affiliate link: a track cookie set by the server (click
 * attribution) or a ?ref= code on the landing URL. Everyone else
 * sends nothing — no cookie, no event, no noise.
 *
 * Attribution itself is server-side (the cookie); this script never
 * reads a cookie value, it only checks that a track cookie exists.
 * A ?ref= code is kept in sessionStorage for the tab session so the
 * journey survives navigation to cart/checkout (where the URL no
 * longer carries it) and is echoed as `ref` in the payload so the
 * server can attribute/set its cookie from it.
 *
 * Observation only: no storefront code is patched. Page events come
 * from the URL (commerce.html?view=product&id=… / view=checkout),
 * add-to-cart from delegated clicks on the existing buttons:
 *   suite.js  [data-do=add-detail] [data-do=buy-now] (PDP + sticky
 *             bar, product = URL id), [data-do=add-quick][data-value],
 *             [data-do=qv-add] (quick view; id from its View-details
 *             link / save button)
 *   market.js [data-add] product-card button (NOT the cart-drawer
 *             quantity stepper, which reuses data-add inside
 *             .quantity), [data-qv-add] home quick view
 * Buy now counts as add_to_cart: it puts the item in the cart before
 * checkout, and checkout_started fires on the checkout page itself.
 * Quantity steppers (cart-inc, qty-plus, drawer +) never count.
 *
 * Failure is silent by design: a tracking error must never break
 * buying. fetch keepalive, sendBeacon fallback, all errors swallowed.
 */
(function () {
  "use strict";
  if (window.__nookAffTrack) return;
  window.__nookAffTrack = true;

  var ENDPOINT = "/api/v1/affiliate/events";
  var REF_KEY = "nook-aff-ref";
  /* Track-cookie name tokens: nook_affiliate_ref, aff_ref, ref, … —
     token match so an unrelated cookie like "preferred_lang" (which
     contains "ref") never turns tracking on. The cookie must be
     JS-readable (not HttpOnly) for this gate to see it. */
  var COOKIE_TOKEN = /(^|[-_])(aff|affiliate|ref)([-_]|$)/i;

  function cleanRef(value) {
    var v = String(value || "").trim();
    return /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : "";
  }

  function sessionRef() {
    try { return cleanRef(sessionStorage.getItem(REF_KEY)); } catch (e) { return ""; }
  }

  function hasTrackCookie() {
    try {
      var parts = String(document.cookie || "").split(";");
      for (var i = 0; i < parts.length; i++) {
        var name = parts[i].split("=")[0].trim();
        if (name && COOKIE_TOKEN.test(name)) return true;
      }
    } catch (e) { /* no cookie access = not attributed */ }
    return false;
  }

  function attributed() {
    return hasTrackCookie() || !!sessionRef();
  }

  function send(kind, productId) {
    try {
      if (!attributed()) return;
      var payload = { kind: kind };
      if (productId) payload.product_id = String(productId);
      var ref = sessionRef();
      if (ref) payload.ref = ref;
      var body = JSON.stringify(payload);
      if (window.fetch) {
        fetch(ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: body,
          credentials: "same-origin",
          keepalive: true,
        }).catch(function () { /* silent */ });
      } else if (navigator.sendBeacon) {
        navigator.sendBeacon(ENDPOINT, new Blob([body], { type: "application/json" }));
      }
    } catch (e) { /* silent: never break the buyer flow */ }
  }

  /* Landing ?ref= — remember for this tab session only. */
  var params;
  try { params = new URLSearchParams(window.location.search); } catch (e) { params = null; }
  if (params) {
    var landed = cleanRef(params.get("ref"));
    if (landed) {
      try { sessionStorage.setItem(REF_KEY, landed); } catch (e) { /* private mode */ }
    }
  }

  /* Page-view events, once per page load (bfcache restore keeps the
     in-memory guards, so back/forward does not double-count). */
  var viewedProducts = {};
  var checkoutSent = false;
  function pageEvent() {
    if (!params) return;
    var view = params.get("view");
    if (view === "product") {
      var id = params.get("id");
      if (id && !viewedProducts[id]) {
        viewedProducts[id] = true;
        send("product_view", id);
      }
    } else if (view === "checkout" && !checkoutSent) {
      checkoutSent = true;
      send("checkout_started", null);
    }
  }
  pageEvent();

  /* Add-to-cart via click delegation. Same product re-clicked within
     1.5s (double tap, sticky bar + buy box) counts once. */
  var lastAddAt = {};
  function addToCart(productId) {
    if (!productId) return;
    var now = Date.now();
    if (now - (lastAddAt[productId] || 0) < 1500) return;
    lastAddAt[productId] = now;
    send("add_to_cart", productId);
  }

  function productIdFromQuickView(btn) {
    var wrap = btn.closest(".qv-wrap, .qv-right, [class*=qv]") || document;
    var save = wrap.querySelector('[data-do="qv-save"][data-value]');
    if (save) return save.getAttribute("data-value");
    var links = wrap.querySelectorAll('a[href*="view=product"]');
    for (var i = 0; i < links.length; i++) {
      var m = /[?&]id=([^&#]+)/.exec(links[i].getAttribute("href") || "");
      if (m) return decodeURIComponent(m[1]);
    }
    return null;
  }

  document.addEventListener("click", function (event) {
    try {
      var target = event.target;
      if (!target || typeof target.closest !== "function") return;
      if (!attributed()) return;

      var btn = target.closest(
        '[data-do="add-detail"], [data-do="buy-now"], [data-do="add-quick"], ' +
        '[data-do="qv-add"], [data-qv-add], [data-add]'
      );
      if (!btn || btn.disabled || btn.getAttribute("aria-disabled") === "true") return;

      var action = btn.getAttribute("data-do");
      if (action === "add-detail" || action === "buy-now") {
        addToCart(params && params.get("id"));
      } else if (action === "add-quick") {
        addToCart(btn.getAttribute("data-value"));
      } else if (action === "qv-add") {
        addToCart(productIdFromQuickView(btn));
      } else if (btn.hasAttribute("data-qv-add")) {
        addToCart(btn.getAttribute("data-qv-add"));
      } else if (btn.hasAttribute("data-add")) {
        if (btn.closest(".quantity")) return; /* cart-drawer qty + */
        addToCart(btn.getAttribute("data-add"));
      }
    } catch (e) { /* silent */ }
    /* Capture phase: the storefront's own click handlers call
       stopPropagation(), so a bubble-phase document listener never
       sees add-to-cart clicks (verified QA 2026-12-09). */
  }, true);
})();
