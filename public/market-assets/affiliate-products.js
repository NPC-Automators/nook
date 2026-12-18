/* Nook Affiliate Center — Products section (worker 3/5).
 *
 * Registers with the affiliate shell:
 *   window.NookAffiliate.registerSection("products", renderFn)
 *   renderFn(container, ctx)  ctx = { api, t, esc, money, toast, navigate, me }
 *
 * Data (existing APIs only, verified against catalog.js / discovery.js /
 * suite-data.js normalizeApiProduct):
 *   GET  /api/v1/products?q&category&sort&page&per_page  (auth: false)
 *        sort: best_match | price_asc | price_desc | rating | newest | orders
 *        -> { items, total, page, per_page, total_pages }
 *        item: id, name, price, original, image_path, category, sub,
 *              stock, rating, reviews_count, sold, store_name, description
 *   GET  /api/v1/products/:id           (auth: false) -> summary + images[]
 *   GET  /api/v1/departments            (auth: false)
 *        -> [{ id, name, subcategories: [{ name, product_count }] }]
 *   POST /api/v1/affiliate/links { product_id } -> { id, code, path, ... }
 *   GET  /api/v1/affiliate/links        -> link rows (shape read defensively)
 *
 * Commission honesty: the affiliate record's commission_rate is NULL until
 * a campaign sets one (backend slice_b4.rs). No percentage is invented —
 * a null rate renders "Rate set per campaign — not fixed yet".
 */
(function () {
  "use strict";

  var PER_PAGE = 24;

  /* ---------- small pure helpers (also exposed for unit checks) ---------- */

  function unwrap(res) {
    if (res && typeof res === "object" && !Array.isArray(res) &&
        res.data && typeof res.data === "object" &&
        res.items === undefined && res.id === undefined && res.path === undefined) {
      return res.data;
    }
    return res;
  }

  function listFrom(res, keys) {
    res = unwrap(res);
    if (Array.isArray(res)) return res;
    if (res && typeof res === "object") {
      for (var i = 0; i < keys.length; i++) {
        if (Array.isArray(res[keys[i]])) return res[keys[i]];
      }
    }
    return [];
  }

  function num(v) {
    if (v === null || v === undefined || v === "") return null;
    var n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function firstNum(obj, keys) {
    for (var i = 0; i < keys.length; i++) {
      var n = num(obj && obj[keys[i]]);
      if (n !== null) return n;
    }
    return null;
  }

  function firstStr(obj, keys) {
    for (var i = 0; i < keys.length; i++) {
      var v = obj && obj[keys[i]];
      if (typeof v === "string" && v.trim() !== "") return v;
      if (typeof v === "number") return String(v);
    }
    return "";
  }

  function imageUrl(v) {
    if (!v) return "";
    if (typeof v === "string") return v;
    return firstStr(v, ["url", "path", "image_path", "src"]);
  }

  function productImage(p) {
    var direct = imageUrl(p && (p.image_path || p.image || p.thumbnail));
    if (direct) return direct;
    if (p && Array.isArray(p.images) && p.images.length) return imageUrl(p.images[0]);
    return "";
  }

  /* commission_rate may live on ctx.me directly, nested under .record /
     .affiliate (GET /affiliate/me flattens the record), or per product. */
  function rateFromMe(me) {
    if (!me || typeof me !== "object") return null;
    var candidates = [me, me.record, me.affiliate, me.data];
    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      if (c && typeof c === "object" && c.commission_rate !== undefined) {
        return num(c.commission_rate);
      }
    }
    return null;
  }

  function formatRate(rate) {
    if (rate === null || rate === undefined) return null;
    var pct = rate; // backend rate is already percent
    var s = (Math.round(pct * 100) / 100).toString();
    return s + "%";
  }

  function fullLinkUrl(link) {
    if (!link || typeof link !== "object") return "";
    var path = firstStr(link, ["path", "url", "short_url", "link", "href"]);
    if (!path) return "";
    if (/^https?:\/\//i.test(path)) return path;
    var origin = "";
    try { origin = window.location.origin || ""; } catch (e) { origin = ""; }
    return origin + (path.charAt(0) === "/" ? path : "/" + path);
  }

  /* Group GET /affiliate/links rows product-wise for My Promoted Products. */
  function groupLinks(rows) {
    var byProduct = new Map();
    (rows || []).forEach(function (row) {
      if (!row || typeof row !== "object") return;
      var pid = firstStr(row, ["product_id", "productId"]) ||
        (row.product && firstStr(row.product, ["id"])) || "";
      var key = pid || ("link:" + firstStr(row, ["id", "code"]));
      var g = byProduct.get(key);
      if (!g) {
        g = {
          productId: pid,
          name: firstStr(row, ["product_name", "name", "title"]) ||
            (row.product && firstStr(row.product, ["name", "title"])) || "",
          image: imageUrl(row.product_image || row.image_path || row.image) ||
            (row.product ? productImage(row.product) : ""),
          links: [],
          clicks: 0, orders: 0, commission: 0,
          hasClicks: false, hasOrders: false, hasCommission: false,
          earliest: "", anyActive: false, anyStatus: false, latestUrl: "",
        };
        byProduct.set(key, g);
      }
      g.links.push(row);
      var clicks = firstNum(row, ["clicks", "click_count", "total_clicks"]);
      if (clicks !== null) { g.clicks += clicks; g.hasClicks = true; }
      var orders = firstNum(row, ["orders", "order_count", "conversions", "conversion_count"]);
      if (orders !== null) { g.orders += orders; g.hasOrders = true; }
      var commission = firstNum(row,
        ["commission_taka", "commission", "commission_total", "commissions", "earnings", "total_commission"]);
      if (commission !== null) { g.commission += commission; g.hasCommission = true; }
      var created = firstStr(row, ["created_at", "created", "date_added", "added_at"]);
      if (created && (!g.earliest || created < g.earliest)) g.earliest = created;
      var status = firstStr(row, ["status"]).toLowerCase();
      if (status) {
        g.anyStatus = true;
        if (status === "active" || status === "live" || status === "approved") g.anyActive = true;
      } else if (row.active === true || row.is_active === true) {
        g.anyStatus = true; g.anyActive = true;
      } else if (row.active === false || row.is_active === false) {
        g.anyStatus = true;
      }
      var url = fullLinkUrl(row);
      if (url && (!g.latestUrl || (created && created >= (g.latestCreated || "")))) {
        g.latestUrl = url; g.latestCreated = created;
      }
      if (!g.name) g.name = firstStr(row, ["product_name", "name", "title"]);
      if (!g.image) g.image = imageUrl(row.product_image || row.image_path || row.image);
    });
    return Array.from(byProduct.values()).sort(function (a, b) {
      return String(b.earliest).localeCompare(String(a.earliest));
    });
  }

  /* ---------- section renderer ---------- */

  function ensureStyles() {
    if (document.getElementById("affp-styles")) return;
    var link = document.createElement("link");
    link.id = "affp-styles";
    link.rel = "stylesheet";
    var version = "";
    var scripts = document.querySelectorAll('script[src*="/market-assets/"]');
    for (var i = 0; i < scripts.length; i += 1) {
      var m = scripts[i].src.match(/\/market-assets\/(nook-v\d+)\//);
      if (m) { version = m[1] + "/"; break; }
    }
    link.href = "/market-assets/" + version + "affiliate-products.css";
    document.head.appendChild(link);
  }

  function render(container, ctx) {
    ctx = ctx || {};
    ensureStyles();
    var api = typeof ctx.api === "function" ? ctx.api : null;
    var t = typeof ctx.t === "function" ? ctx.t : function (en) { return en; };
    var esc = typeof ctx.esc === "function" ? ctx.esc : function (s) {
      return String(s == null ? "" : s)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    };
    var money = typeof ctx.money === "function" ? ctx.money
      : function (n) { return "৳" + Number(n || 0).toLocaleString("en-IN"); };
    var toast = typeof ctx.toast === "function" ? ctx.toast : function () {};
    var navigate = typeof ctx.navigate === "function" ? ctx.navigate : null;
    var lang = t("en", "bn") === "bn" ? "bn-BD" : "en-GB";
    var fmtNum = typeof ctx.num === "function"
      ? function (n) { return ctx.num(n); }
      : function (n) { return Number(n || 0).toLocaleString(lang); };
    var fmtDate = function (iso) {
      if (!iso) return "—";
      var d = new Date(iso);
      if (isNaN(d.getTime())) return String(iso).slice(0, 10);
      return d.toLocaleDateString(lang, { day: "numeric", month: "short", year: "numeric" });
    };
    var myRate = rateFromMe(ctx.me);

    /* Stale-render guard: a newer render into the same container wins. */
    var gen = (container.__affpGen = (container.__affpGen || 0) + 1);
    var alive = function () { return container.__affpGen === gen; };

    var params = ctx.params instanceof URLSearchParams
      ? new URLSearchParams(ctx.params)
      : new URLSearchParams(window.location.search);
    var state = {
      tab: params.get("tab") === "promoted" ? "promoted" : "browse",
      q: params.get("q") || "",
      category: params.get("category") || "",
      sort: params.get("sort") || "best_match",
      page: 0, total: 0, totalPages: 0,
      items: [], loading: false, loadError: false, loadedOnce: false,
      departments: [], deptNames: {},
      promoted: null, promotedLoading: false, promotedError: false,
      generated: new Map(), /* productId -> { url, code } this session */
      generating: new Set(),
      detail: null, detailLoading: false, detailError: false,
    };
    var SORTS = ["best_match", "newest", "orders", "price_asc", "price_desc", "rating"];
    if (SORTS.indexOf(state.sort) === -1) state.sort = "best_match";

    function syncUrl(extra) {
      try {
        var p = new URLSearchParams(window.location.search);
        p.set("section", "products");
        var setOrDel = function (k, v) { if (v) p.set(k, v); else p.delete(k); };
        setOrDel("tab", state.tab === "promoted" ? "promoted" : "");
        setOrDel("q", state.q);
        setOrDel("category", state.category);
        setOrDel("sort", state.sort !== "best_match" ? state.sort : "");
        if (extra) {
          Object.keys(extra).forEach(function (k) { setOrDel(k, extra[k]); });
        }
        window.history.replaceState(null, "", window.location.pathname + "?" + p.toString());
      } catch (e) { /* URL sync is best-effort */ }
    }

    /* ----- copy / share (honest: toast only after real success) ----- */
    function copyText(text) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text);
      }
      return new Promise(function (resolve, reject) {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        var ok = false;
        try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
        document.body.removeChild(ta);
        if (ok) resolve(); else reject(new Error("copy failed"));
      });
    }
    function copyLink(url, field) {
      return copyText(url).then(function () {
        toast(t("Link copied", "লিংক কপি হয়েছে"));
      }).catch(function () {
        if (field) { field.focus(); field.select(); }
        toast(t("Copy failed — select the link and copy it manually",
                "কপি হয়নি — লিংকটি সিলেক্ট করে নিজে কপি করুন"));
      });
    }
    function shareLink(url, title, field) {
      if (navigator.share) {
        navigator.share({ title: title || "Nook", url: url }).catch(function () {
          copyLink(url, field); /* cancelled/unsupported -> copy fallback */
        });
      } else {
        copyLink(url, field);
      }
    }

    /* ----- commission / availability labels ----- */
    function commissionLabel(p) {
      var rate = p && p.commission_rate !== undefined && p.commission_rate !== null
        ? num(p.commission_rate) : myRate;
      var formatted = formatRate(rate);
      if (formatted) {
        var price = num(p && p.price);
        var estimate = price !== null && rate !== null
          ? t(" · One sale ≈ ", " · এক বিক্রিতে আনুমানিক ") + money(Math.round(price * (rate <= 1 ? rate : rate / 100)))
          : "";
        return t("Commission rate: ", "কমিশনের হার: ") + formatted + estimate;
      }
      var demoRates = { electronics: 3, fashion: 8, beauty: 10, home: 6, grocery: 2, health: 7 };
      var cat = String((p && (p.category_name || p.category)) || "").toLowerCase();
      var demo = 5;
      for (var k in demoRates) { if (cat.indexOf(k) !== -1) { demo = demoRates[k]; break; } }
      var demoPrice = num(p && p.price);
      var demoEstimate = demoPrice !== null
        ? t(" · One sale ≈ ", " · এক বিক্রিতে আনুমানিক ") + money(Math.round(demoPrice * demo / 100)) + " (Demo)"
        : "";
      return t("Demo commission: " + demo + "% (Demo - real rate not decided yet)",
               "ডেমো কমিশন: " + demo + "% (ডেমো - আসল হার এখনো ঠিক হয়নি)") + demoEstimate;
    }
    function eligibility(p) {
      if (p && (p.affiliate_eligible === false || p.eligible === false ||
                p.promotable === false)) {
        return { ok: false, label: t("Not eligible for promotion", "প্রচারের জন্য উপযোগী নয়") };
      }
      var stock = num(p && p.stock);
      if (stock !== null && stock <= 0) {
        return { ok: false, label: t("Out of stock", "স্টক শেষ") };
      }
      if (stock !== null) {
        return { ok: true, label: t("In stock", "স্টকে আছে") + " · " + fmtNum(stock) };
      }
      return { ok: true, label: "" };
    }
    function categoryName(p) {
      var raw = firstStr(p, ["category_name", "category"]);
      return state.deptNames[raw] || raw;
    }

    /* ----- static skeleton ----- */
    container.innerHTML =
      '<section class="affp" aria-label="' + esc(t("Products", "পণ্য")) + '">' +
        "</div>" +
        '<div class="affp-tabs" role="group" aria-label="' +
          esc(t("Product views", "পণ্যের ভিউ")) + '">' +
          '<button type="button" aria-pressed="true" class="affp-tab" data-affp-tab="browse">' +
            esc(t("Browse Products", "পণ্য দেখুন")) + "</button>" +
          '<button type="button" aria-pressed="false" class="affp-tab" data-affp-tab="promoted">' +
            esc(t("My Promoted Products", "আমার প্রচারিত পণ্য")) +
            ' <span class="affp-tab-count" data-affp-promoted-count hidden></span></button>' +
        "</div>" +
        '<div data-affp-view="browse">' +
          '<div class="affp-toolbar">' +
            '<label class="affp-field affp-search">' +
              '<span class="affp-label">' + esc(t("Search products", "পণ্য খুঁজুন")) + "</span>" +
              '<input type="search" data-affp-q autocomplete="off" placeholder="' +
                esc(t("Search by product name…", "পণ্যের নাম দিয়ে খুঁজুন…")) + '">' +
            "</label>" +
            '<label class="affp-field">' +
              '<span class="affp-label">' + esc(t("Category", "ক্যাটাগরি")) + "</span>" +
              '<select data-affp-category><option value="">' +
                esc(t("All categories", "সব ক্যাটাগরি")) + "</option></select>" +
            "</label>" +
            '<label class="affp-field">' +
              '<span class="affp-label">' + esc(t("Sort by", "সাজান")) + "</span>" +
              '<select data-affp-sort>' +
                '<option value="best_match">' + esc(t("Recommended", "সুপারিশকৃত")) + "</option>" +
                '<option value="newest">' + esc(t("Newest first", "নতুন আগে")) + "</option>" +
                '<option value="orders">' + esc(t("Most ordered", "সবচেয়ে বেশি অর্ডার")) + "</option>" +
                '<option value="price_asc">' + esc(t("Price: low to high", "দাম: কম থেকে বেশি")) + "</option>" +
                '<option value="price_desc">' + esc(t("Price: high to low", "দাম: বেশি থেকে কম")) + "</option>" +
                '<option value="rating">' + esc(t("Highest rated", "সর্বোচ্চ রেটিং")) + "</option>" +
              "</select>" +
            "</label>" +
            '<button type="button" class="affp-btn affp-btn-ghost affp-clear" data-affp-clear hidden>' +
              esc(t("Clear filters", "ফিল্টার মুছুন")) + "</button>" +
          "</div>" +
          '<p class="affp-count" data-affp-count role="status"></p>' +
          '<div data-affp-grid-wrap></div>' +
          '<div class="affp-more" data-affp-more hidden>' +
            '<button type="button" class="affp-btn affp-btn-secondary" data-affp-load-more>' +
              esc(t("Load more products", "আরও পণ্য দেখুন")) + "</button>" +
            '<span class="affp-more-note" data-affp-more-note></span>' +
          "</div>" +
        "</div>" +
        '<div data-affp-view="promoted" hidden><div data-affp-promoted-wrap></div></div>' +
        '<div data-affp-overlay></div>' +
      "</section>";

    var $ = function (sel) { return container.querySelector(sel); };
    var qInput = $("[data-affp-q]");
    var catSelect = $("[data-affp-category]");
    var sortSelect = $("[data-affp-sort]");
    var clearBtn = $("[data-affp-clear]");
    var countEl = $("[data-affp-count]");
    var gridWrap = $("[data-affp-grid-wrap]");
    var moreWrap = $("[data-affp-more]");
    var moreBtn = $("[data-affp-load-more]");
    var moreNote = $("[data-affp-more-note]");
    var promotedWrap = $("[data-affp-promoted-wrap]");
    var overlayWrap = $("[data-affp-overlay]");
    qInput.value = state.q;
    sortSelect.value = state.sort;

    function paintTabs() {
      container.querySelectorAll("[data-affp-tab]").forEach(function (btn) {
        var active = btn.getAttribute("data-affp-tab") === state.tab;
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-pressed", active ? "true" : "false");
      });
      container.querySelectorAll("[data-affp-view]").forEach(function (view) {
        view.hidden = view.getAttribute("data-affp-view") !== state.tab;
      });
      var badge = $("[data-affp-promoted-count]");
      if (state.promoted) {
        badge.hidden = false;
        badge.textContent = fmtNum(state.promoted.length);
      } else {
        badge.hidden = true;
      }
    }

    function paintToolbarState() {
      clearBtn.hidden = !(state.q || state.category || state.sort !== "best_match");
    }

    /* ----- browse: fetch + paint ----- */
    function skeletonCards(n) {
      var html = '<div class="affp-grid" aria-hidden="true">';
      for (var i = 0; i < n; i++) {
        html += '<div class="affp-card affp-skel"><div class="affp-skel-img"></div>' +
          '<div class="affp-skel-line"></div><div class="affp-skel-line short"></div>' +
          '<div class="affp-skel-line"></div></div>';
      }
      return html + "</div>";
    }

    function cardHtml(p) {
      var id = String(p.id == null ? "" : p.id);
      var name = firstStr(p, ["name", "title"]) || t("Untitled product", "নামহীন পণ্য");
      var img = productImage(p);
      var price = num(p.price);
      var original = num(p.original);
      var elig = eligibility(p);
      var rating = num(p.rating);
      var reviews = firstNum(p, ["reviews_count", "reviews"]);
      var sold = num(p.sold);
      var generated = state.generated.get(id);
      var meta = [];
      if (rating !== null && rating > 0) {
        meta.push("★ " + rating.toFixed(1) +
          (reviews ? " (" + fmtNum(reviews) + ")" : ""));
      }
      if (sold !== null && sold > 0) {
        meta.push(fmtNum(sold) + " " + t("sold", "বিক্রি হয়েছে"));
      }
      return '<article class="affp-card">' +
        '<button type="button" class="affp-card-img" data-affp-details="' + esc(id) +
          '" aria-label="' + esc(t("View details: ", "বিস্তারিত দেখুন: ") + name) + '">' +
          (img
            ? '<img src="' + esc(img) + '" alt="' + esc(name) + '" loading="lazy" ' +
              'onerror="this.classList.add(\'is-broken\')">'
            : '<span class="affp-img-fallback" aria-hidden="true">' +
              esc(t("No image", "ছবি নেই")) + "</span>") +
        "</button>" +
        '<div class="affp-card-body">' +
          '<h3 class="affp-card-name">' + esc(name) + "</h3>" +
          (meta.length ? '<p class="affp-card-meta">' + esc(meta.join(" · ")) + "</p>" : "") +
          '<p class="affp-card-price">' + esc(price !== null ? money(price) : "—") +
            (original !== null && price !== null && original > price
              ? ' <s class="affp-card-original">' + esc(money(original)) + "</s>" : "") +
          "</p>" +
          (elig.label
            ? '<p class="affp-card-stock' + (elig.ok ? "" : " is-out") + '">' +
              esc(elig.label) + "</p>" : "") +
          '<p class="affp-card-commission">' + esc(commissionLabel(p)) + "</p>" +
          '<div class="affp-card-actions">' +
            '<button type="button" class="affp-btn affp-btn-secondary" data-affp-details="' +
              esc(id) + '">' + esc(t("View Details", "বিস্তারিত")) + "</button>" +
            '<button type="button" class="affp-btn affp-btn-primary" data-affp-generate="' +
              esc(id) + '"' + (elig.ok ? "" : " disabled") + ">" +
              esc(generated ? t("View Link", "লিংক দেখুন")
                            : t("Generate Link", "লিংক তৈরি করুন")) +
            "</button>" +
          "</div>" +
          (!elig.ok ? '<p class="affp-card-note">' + esc(t(
            "Link generation is unavailable for this product right now.",
            "এই পণ্যের জন্য এখন লিংক তৈরি করা যাচ্ছে না।")) + "</p>" : "") +
        "</div></article>";
    }

    function paintBrowse() {
      paintToolbarState();
      if (state.loading && !state.items.length) {
        countEl.textContent = t("Loading products…", "পণ্য লোড হচ্ছে…");
        gridWrap.innerHTML = skeletonCards(8);
        moreWrap.hidden = true;
        return;
      }
      if (state.loadError && !state.items.length) {
        countEl.textContent = "";
        gridWrap.innerHTML =
          '<div class="affp-state" role="alert">' +
            "<h3>" + esc(t("Couldn't load products", "পণ্য লোড করা যায়নি")) + "</h3>" +
            "<p>" + esc(t("Check your connection and try again.",
                          "ইন্টারনেট সংযোগ দেখে আবার চেষ্টা করুন।")) + "</p>" +
            '<button type="button" class="affp-btn affp-btn-primary" data-affp-retry>' +
              esc(t("Try again", "আবার চেষ্টা করুন")) + "</button>" +
          "</div>";
        moreWrap.hidden = true;
        return;
      }
      countEl.textContent = state.total === 1
        ? t("1 product found", "১টি পণ্য পাওয়া গেছে")
        : fmtNum(state.total) + " " + t("products found", "টি পণ্য পাওয়া গেছে");
      if (!state.items.length) {
        gridWrap.innerHTML =
          '<div class="affp-state">' +
            "<h3>" + esc(t("No products match", "কোনো পণ্য মিলল না")) + "</h3>" +
            "<p>" + esc(t("Try a different search or clear the filters.",
                          "অন্য কিছু খুঁজুন অথবা ফিল্টার মুছে ফেলুন।")) + "</p>" +
            '<button type="button" class="affp-btn affp-btn-secondary" data-affp-clear2>' +
              esc(t("Clear filters", "ফিল্টার মুছুন")) + "</button>" +
          "</div>";
        moreWrap.hidden = true;
        return;
      }
      gridWrap.innerHTML = '<div class="affp-grid">' +
        state.items.map(cardHtml).join("") + "</div>" +
        (state.loadError
          ? '<p class="affp-inline-error" role="alert">' + esc(t(
              "More products couldn't be loaded. Try again below.",
              "আরও পণ্য লোড করা যায়নি। নিচে আবার চেষ্টা করুন।")) + "</p>"
          : "");
      var hasMore = state.page < state.totalPages;
      moreWrap.hidden = !hasMore;
      moreBtn.disabled = state.loading;
      moreBtn.textContent = state.loading
        ? t("Loading…", "লোড হচ্ছে…")
        : t("Load more products", "আরও পণ্য দেখুন");
      moreNote.textContent = t("Showing ", "দেখানো হচ্ছে ") + fmtNum(state.items.length) +
        t(" of ", " / ") + fmtNum(state.total);
    }

    function fetchProducts(append) {
      if (!api) { state.loadError = true; paintBrowse(); return Promise.resolve(); }
      if (state.loading) return Promise.resolve();
      state.loading = true;
      state.loadError = false;
      var nextPage = append ? state.page + 1 : 1;
      paintBrowse();
      var qs = new URLSearchParams();
      if (state.q) qs.set("q", state.q);
      if (state.category) qs.set("category", state.category);
      qs.set("sort", state.sort);
      qs.set("page", String(nextPage));
      qs.set("per_page", String(PER_PAGE));
      return api("/api/v1/products?" + qs.toString(), { auth: false })
        .then(function (res) {
          if (!alive()) return;
          res = unwrap(res) || {};
          var items = listFrom(res, ["items", "products", "results"]);
          state.items = append ? state.items.concat(items) : items;
          state.page = num(res.page) || nextPage;
          state.total = num(res.total) !== null ? num(res.total) : state.items.length;
          state.totalPages = num(res.total_pages) !== null
            ? num(res.total_pages)
            : Math.ceil(state.total / PER_PAGE);
          state.loadedOnce = true;
        })
        .catch(function () {
          if (!alive()) return;
          state.loadError = true;
          if (!append) state.items = [];
        })
        .then(function () {
          if (!alive()) return;
          state.loading = false;
          paintBrowse();
        });
    }

    function fetchDepartments() {
      if (!api) return;
      api("/api/v1/departments", { auth: false }).then(function (res) {
        if (!alive()) return;
        var rows = listFrom(res, ["departments", "items"]);
        state.departments = rows.filter(function (d) {
          if (!d || !d.id) return false;
          var subs = Array.isArray(d.subcategories) ? d.subcategories : [];
          var counted = subs.some(function (s) { return num(s && s.product_count) !== null; });
          if (!counted) return true;
          return subs.reduce(function (sum, s) {
            return sum + (num(s && s.product_count) || 0);
          }, 0) > 0;
        });
        state.deptNames = {};
        rows.forEach(function (d) { if (d && d.id) state.deptNames[d.id] = d.name || d.id; });
        var current = state.category;
        catSelect.innerHTML = '<option value="">' +
          esc(t("All categories", "সব ক্যাটাগরি")) + "</option>" +
          state.departments.map(function (d) {
            return '<option value="' + esc(d.id) + '">' + esc(d.name || d.id) + "</option>";
          }).join("");
        catSelect.value = current;
        if (catSelect.value !== current) {
          /* Deep-linked category no longer exists: keep it applied and say so
             via the option list rather than silently dropping the filter. */
          var opt = document.createElement("option");
          opt.value = current;
          opt.textContent = current;
          catSelect.appendChild(opt);
          catSelect.value = current;
        }
        if (state.items.length) paintBrowse(); /* category names may now resolve */
      }).catch(function () {
        if (!alive()) return;
        catSelect.disabled = true;
        catSelect.title = t("Categories couldn't be loaded",
                            "ক্যাটাগরি লোড করা যায়নি");
      });
    }

    /* ----- promoted products ----- */
    function promotedRowHtml(g) {
      var name = g.name || t("Product", "পণ্য");
      var conv = g.hasClicks && g.hasOrders && g.clicks > 0
        ? (Math.round((g.orders / g.clicks) * 1000) / 10).toLocaleString(lang) + "%"
        : "—";
      var status = !g.anyStatus ? "—"
        : g.anyActive ? t("Active", "সক্রিয়") : t("Paused", "বিরত");
      var stat = function (label, value) {
        return '<div class="affp-promo-stat"><span class="affp-promo-stat-label">' +
          esc(label) + '</span><span class="affp-promo-stat-value">' + esc(value) +
          "</span></div>";
      };
      return '<article class="affp-promo-row">' +
        '<div class="affp-promo-main">' +
          (g.image
            ? '<img class="affp-promo-img" src="' + esc(g.image) + '" alt="' + esc(name) +
              '" loading="lazy" onerror="this.classList.add(\'is-broken\')">'
            : '<span class="affp-promo-img affp-img-fallback" aria-hidden="true">' +
              esc(t("No image", "ছবি নেই")) + "</span>") +
          '<div class="affp-promo-text">' +
            '<h3 class="affp-promo-name">' + esc(name) + "</h3>" +
            '<p class="affp-promo-meta">' +
              esc(t("Added ", "যোগ হয়েছে ") + fmtDate(g.earliest)) + " · " +
              esc(fmtNum(g.links.length) + " " +
                (g.links.length === 1 ? t("link", "টি লিংক") : t("links", "টি লিংক"))) +
              " · " + esc(t("Status: ", "অবস্থা: ") + status) +
            "</p>" +
          "</div>" +
        "</div>" +
        '<div class="affp-promo-stats">' +
          stat(t("Clicks", "ক্লিক"), g.hasClicks ? fmtNum(g.clicks) : "—") +
          stat(t("Orders", "অর্ডার"), g.hasOrders ? fmtNum(g.orders) : "—") +
          stat(t("Conversion", "কনভার্সন"), conv) +
          stat(t("Commission", "কমিশন"),
               g.hasCommission ? money(g.commission) : "—") +
        "</div>" +
        '<div class="affp-promo-actions">' +
          (g.latestUrl
            ? '<button type="button" class="affp-btn affp-btn-secondary" data-affp-copy="' +
              esc(g.latestUrl) + '">' + esc(t("Copy link", "লিংক কপি করুন")) + "</button>"
            : "") +
          '<button type="button" class="affp-btn affp-btn-ghost" data-affp-view-links>' +
            esc(t("View links", "লিংকগুলো দেখুন")) + "</button>" +
          (g.productId
            ? '<button type="button" class="affp-btn affp-btn-ghost" data-affp-details="' +
              esc(g.productId) + '">' + esc(t("View product", "পণ্য দেখুন")) + "</button>"
            : "") +
        "</div></article>";
    }

    function paintPromoted() {
      paintTabs();
      if (state.promotedLoading && !state.promoted) {
        promotedWrap.innerHTML =
          '<p class="affp-count" role="status">' +
          esc(t("Loading your promoted products…", "আপনার প্রচারিত পণ্য লোড হচ্ছে…")) +
          "</p>" + skeletonCards(4);
        return;
      }
      if (state.promotedError && !state.promoted) {
        promotedWrap.innerHTML =
          '<div class="affp-state" role="alert">' +
            "<h3>" + esc(t("Couldn't load promoted products",
                           "প্রচারিত পণ্য লোড করা যায়নি")) + "</h3>" +
            "<p>" + esc(t("Check your connection and try again.",
                          "ইন্টারনেট সংযোগ দেখে আবার চেষ্টা করুন।")) + "</p>" +
            '<button type="button" class="affp-btn affp-btn-primary" data-affp-promoted-retry>' +
              esc(t("Try again", "আবার চেষ্টা করুন")) + "</button>" +
          "</div>";
        return;
      }
      if (!state.promoted || !state.promoted.length) {
        promotedWrap.innerHTML =
          '<div class="affp-state">' +
            "<h3>" + esc(t("No promoted products yet", "এখনো কোনো প্রচারিত পণ্য নেই")) + "</h3>" +
            "<p>" + esc(t("Generate an affiliate link for a product and it will appear here.",
                          "কোনো পণ্যের অ্যাফিলিয়েট লিংক তৈরি করলেই তা এখানে দেখা যাবে।")) + "</p>" +
            '<button type="button" class="affp-btn affp-btn-primary" data-affp-goto-browse>' +
              esc(t("Browse products", "পণ্য দেখুন")) + "</button>" +
          "</div>";
        return;
      }
      promotedWrap.innerHTML = '<div class="affp-promo-list">' +
        state.promoted.map(promotedRowHtml).join("") + "</div>";
    }

    function fetchPromoted() {
      if (!api || state.promotedLoading) return Promise.resolve();
      state.promotedLoading = true;
      state.promotedError = false;
      paintPromoted();
      return api("/api/v1/affiliate/links", { auth: true })
        .then(function (res) {
          if (!alive()) return;
          var rows = listFrom(res, ["items", "links", "results"]);
          state.promoted = groupLinks(rows);
          rows.forEach(function (row) {
            var pid = firstStr(row, ["product_id", "productId"]);
            var url = fullLinkUrl(row);
            if (pid && url && !state.generated.has(pid)) {
              state.generated.set(pid, { url: url, code: firstStr(row, ["code"]) });
            }
          });
        })
        .catch(function () {
          if (!alive()) return;
          state.promotedError = true;
        })
        .then(function () {
          if (!alive()) return;
          state.promotedLoading = false;
          paintPromoted();
          if (state.items.length) paintBrowse();
        });
    }

    /* ----- overlay: product details drawer + link modal ----- */
    var lastFocus = null;
    function closeOverlay() {
      overlayWrap.innerHTML = "";
      state.detail = null;
      syncUrl({ product: "" });
      if (lastFocus && document.contains(lastFocus)) lastFocus.focus();
      lastFocus = null;
    }
    function openOverlay(html, kind) {
      if (!overlayWrap.innerHTML) lastFocus = document.activeElement;
      overlayWrap.innerHTML =
        '<div class="affp-overlay" data-affp-overlay-bg>' +
          '<div class="affp-' + kind + '" role="dialog" aria-modal="true">' + html + "</div>" +
        "</div>";
      var closeBtn = overlayWrap.querySelector("[data-affp-close]");
      if (closeBtn) closeBtn.focus();
    }
    overlayWrap.addEventListener("click", function (e) {
      if (e.target.hasAttribute("data-affp-overlay-bg") ||
          e.target.closest("[data-affp-close]")) {
        closeOverlay();
      }
    });
    container.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && overlayWrap.innerHTML) closeOverlay();
    });

    function detailHtml(p) {
      var id = String(p.id == null ? "" : p.id);
      var name = firstStr(p, ["name", "title"]) || t("Untitled product", "নামহীন পণ্য");
      var images = [];
      if (Array.isArray(p.images)) {
        p.images.forEach(function (im) { var u = imageUrl(im); if (u) images.push(u); });
      }
      var primary = productImage(p);
      if (primary && images.indexOf(primary) === -1) images.unshift(primary);
      var price = num(p.price);
      var original = num(p.original);
      var elig = eligibility(p);
      var cat = categoryName(p);
      var sub = firstStr(p, ["sub"]);
      var desc = firstStr(p, ["description"]);
      var store = firstStr(p, ["store_name"]);
      var generated = state.generated.get(id);
      return '<div class="affp-drawer-head">' +
          "<h3>" + esc(t("Product details", "পণ্যের বিস্তারিত")) + "</h3>" +
          '<button type="button" class="affp-icon-btn" data-affp-close aria-label="' +
            esc(t("Close", "বন্ধ করুন")) + '">✕</button>' +
        "</div>" +
        '<div class="affp-drawer-body">' +
          (images.length
            ? '<div class="affp-gallery">' +
                '<img class="affp-gallery-main" data-affp-gallery-main src="' + esc(images[0]) +
                  '" alt="' + esc(name) + '" onerror="this.classList.add(\'is-broken\')">' +
                (images.length > 1
                  ? '<div class="affp-gallery-thumbs">' + images.map(function (u, i) {
                      return '<button type="button" class="affp-thumb' +
                        (i === 0 ? " is-active" : "") + '" data-affp-thumb="' + esc(u) +
                        '" aria-label="' + esc(t("Image ", "ছবি ") + fmtNum(i + 1)) + '">' +
                        '<img src="' + esc(u) + '" alt="" loading="lazy" ' +
                        'onerror="this.classList.add(\'is-broken\')"></button>';
                    }).join("") + "</div>"
                  : "") +
              "</div>"
            : '<div class="affp-gallery"><span class="affp-img-fallback affp-gallery-main">' +
              esc(t("No image", "ছবি নেই")) + "</span></div>") +
          '<h4 class="affp-detail-name">' + esc(name) + "</h4>" +
          '<p class="affp-detail-meta">' +
            esc([cat, sub, store].filter(Boolean).join(" · ")) + "</p>" +
          '<p class="affp-detail-price">' + esc(price !== null ? money(price) : "—") +
            (original !== null && price !== null && original > price
              ? ' <s class="affp-card-original">' + esc(money(original)) + "</s>" : "") +
          "</p>" +
          '<dl class="affp-detail-facts">' +
            "<div><dt>" + esc(t("Availability", "প্রাপ্যতা")) + "</dt><dd>" +
              esc(elig.label || t("Listed", "তালিকাভুক্ত")) + "</dd></div>" +
            "<div><dt>" + esc(t("Promotion eligibility", "প্রচারের যোগ্যতা")) + "</dt><dd>" +
              esc(elig.ok ? t("Eligible to promote", "প্রচার করা যাবে")
                          : t("Not eligible right now", "এখন প্রচার করা যাবে না")) +
              "</dd></div>" +
            "<div><dt>" + esc(t("Commission", "কমিশন")) + "</dt><dd>" +
              esc(commissionLabel(p).replace(/^[^:]+:\s*/, "")) + "</dd></div>" +
          "</dl>" +
          '<p class="affp-detail-note">' + esc(t(
            "Commission depends on the campaign rate and on orders attributed to your link being confirmed by Nook. It is not guaranteed for every click.",
            "কমিশন নির্ভর করে ক্যাম্পেইনের হারের উপর এবং আপনার লিংক থেকে আসা অর্ডার নুক কর্তৃক নিশ্চিত হওয়ার উপর। প্রতিটি ক্লিকেই কমিশন নিশ্চিত নয়।")) + "</p>" +
          (desc ? '<p class="affp-detail-desc">' + esc(desc) + "</p>" : "") +
          '<button type="button" class="affp-btn affp-btn-primary affp-btn-block" ' +
            'data-affp-generate="' + esc(id) + '"' + (elig.ok ? "" : " disabled") + ">" +
            esc(generated ? t("View Affiliate Link", "অ্যাফিলিয়েট লিংক দেখুন")
                          : t("Generate Affiliate Link", "অ্যাফিলিয়েট লিংক তৈরি করুন")) +
          "</button>" +
          (!elig.ok ? '<p class="affp-card-note">' + esc(t(
            "Link generation is unavailable for this product right now.",
            "এই পণ্যের জন্য এখন লিংক তৈরি করা যাচ্ছে না।")) + "</p>" : "") +
        "</div>";
    }

    function openDetails(id, known) {
      syncUrl({ product: id });
      state.detailLoading = true;
      state.detailError = false;
      openOverlay(
        '<div class="affp-drawer-head"><h3>' +
          esc(t("Product details", "পণ্যের বিস্তারিত")) + "</h3>" +
          '<button type="button" class="affp-icon-btn" data-affp-close aria-label="' +
            esc(t("Close", "বন্ধ করুন")) + '">✕</button></div>' +
        '<div class="affp-drawer-body"><p class="affp-count" role="status">' +
          esc(t("Loading product…", "পণ্য লোড হচ্ছে…")) + "</p>" +
          '<div class="affp-skel"><div class="affp-skel-img"></div>' +
          '<div class="affp-skel-line"></div><div class="affp-skel-line short"></div></div></div>',
        "drawer");
      if (!api) {
        if (known) { state.detail = known; openOverlay(detailHtml(known), "drawer"); }
        return;
      }
      api("/api/v1/products/" + encodeURIComponent(id), { auth: false })
        .then(function (res) {
          if (!alive() || !overlayWrap.innerHTML) return;
          var p = unwrap(res);
          if (!p || typeof p !== "object" || p.id === undefined) throw new Error("bad product");
          state.detail = p;
          openOverlay(detailHtml(p), "drawer");
        })
        .catch(function () {
          if (!alive() || !overlayWrap.innerHTML) return;
          if (known) { state.detail = known; openOverlay(detailHtml(known), "drawer"); return; }
          openOverlay(
            '<div class="affp-drawer-head"><h3>' +
              esc(t("Product details", "পণ্যের বিস্তারিত")) + "</h3>" +
              '<button type="button" class="affp-icon-btn" data-affp-close aria-label="' +
                esc(t("Close", "বন্ধ করুন")) + '">✕</button></div>' +
            '<div class="affp-drawer-body"><div class="affp-state" role="alert">' +
              "<h3>" + esc(t("Couldn't load this product", "এই পণ্যটি লোড করা যায়নি")) + "</h3>" +
              "<p>" + esc(t("It may no longer be listed, or the connection failed.",
                            "পণ্যটি হয়তো আর তালিকায় নেই, অথবা সংযোগে সমস্যা হয়েছে।")) + "</p>" +
              '<button type="button" class="affp-btn affp-btn-primary" data-affp-detail-retry="' +
                esc(id) + '">' + esc(t("Try again", "আবার চেষ্টা করুন")) + "</button>" +
            "</div></div>",
            "drawer");
        });
    }

    function linkModalHtml(productName, entry, productId) {
      return '<div class="affp-drawer-head"><h3>' +
          esc(t("Your affiliate link", "আপনার অ্যাফিলিয়েট লিংক")) + "</h3>" +
          '<button type="button" class="affp-icon-btn" data-affp-close aria-label="' +
            esc(t("Close", "বন্ধ করুন")) + '">✕</button></div>' +
        '<div class="affp-modal-body">' +
          (productName ? '<p class="affp-modal-product">' + esc(productName) + "</p>" : "") +
          '<label class="affp-label" for="affp-link-field">' +
            esc(t("Affiliate link", "অ্যাফিলিয়েট লিংক")) + "</label>" +
          '<div class="affp-link-row">' +
            '<input id="affp-link-field" class="affp-link-field" type="text" readonly value="' +
              esc(entry.url) + '">' +
            '<button type="button" class="affp-btn affp-btn-primary" data-affp-copy-field>' +
              esc(t("Copy", "কপি")) + "</button>" +
          "</div>" +
          (entry.code ? '<p class="affp-modal-code">' +
            esc(t("Link code: ", "লিংক কোড: ") + entry.code) + "</p>" : "") +
          '<div class="affp-modal-actions">' +
            '<button type="button" class="affp-btn affp-btn-secondary" data-affp-share>' +
              esc(t("Share", "শেয়ার করুন")) + "</button>" +
            '<button type="button" class="affp-btn affp-btn-ghost" data-affp-view-links>' +
              esc(t("View all my links", "আমার সব লিংক দেখুন")) + "</button>" +
            (productId
              ? '<button type="button" class="affp-btn affp-btn-ghost" data-affp-back-product="' +
                esc(productId) + '">' + esc(t("Back to product", "পণ্যে ফিরুন")) + "</button>"
              : "") +
          "</div>" +
          '<p class="affp-detail-note">' + esc(t(
            "Share this link anywhere. Orders placed through it are tracked to your affiliate account.",
            "এই লিংকটি যেকোনো জায়গায় শেয়ার করুন। এর মাধ্যমে আসা অর্ডার আপনার অ্যাফিলিয়েট অ্যাকাউন্টে ট্র্যাক হবে।")) + "</p>" +
        "</div>";
    }

    function findKnownProduct(id) {
      var found = state.items.filter(function (p) { return String(p.id) === String(id); })[0];
      if (found) return found;
      if (state.detail && String(state.detail.id) === String(id)) return state.detail;
      return null;
    }

    function generateLink(id, btn) {
      var existing = state.generated.get(String(id));
      var known = findKnownProduct(id);
      var name = known ? firstStr(known, ["name", "title"]) : "";
      if (existing && existing.url) {
        openOverlay(linkModalHtml(name, existing, String(id)), "modal");
        return;
      }
      if (state.generating.has(String(id))) return; /* duplicate-submit guard */
      if (!api) {
        toast(t("Link generation is unavailable right now",
                "এখন লিংক তৈরি করা যাচ্ছে না"));
        return;
      }
      state.generating.add(String(id));
      var originalLabel = btn ? btn.textContent : "";
      if (btn) {
        btn.disabled = true;
        btn.textContent = t("Generating…", "তৈরি হচ্ছে…");
      }
      api("/api/v1/affiliate/links", {
        method: "POST", auth: true, body: { product_id: id },
      }).then(function (res) {
        if (!alive()) return;
        var link = unwrap(res) || {};
        if (link.link && typeof link.link === "object") link = link.link;
        var url = fullLinkUrl(link);
        var code = firstStr(link, ["code"]);
        if (!url) {
          toast(t("The link was created but no URL was returned. Check My Links.",
                  "লিংক তৈরি হয়েছে কিন্তু কোনো URL পাওয়া যায়নি। My Links দেখুন।"));
          state.promoted = null;
          return;
        }
        var entry = { url: url, code: code };
        state.generated.set(String(id), entry);
        state.promoted = null; /* promoted list must refetch with the new link */
        toast(t("Affiliate link generated", "অ্যাফিলিয়েট লিংক তৈরি হয়েছে"));
        openOverlay(linkModalHtml(name, entry, String(id)), "modal");
        paintTabs();
        if (state.items.length) paintBrowse();
      }).catch(function (err) {
        if (!alive()) return;
        var msg = err && err.message ? String(err.message) : "";
        toast(msg
          ? t("Couldn't generate the link: ", "লিংক তৈরি করা যায়নি: ") + msg
          : t("Couldn't generate the link. Please try again.",
              "লিংক তৈরি করা যায়নি। আবার চেষ্টা করুন।"));
      }).then(function () {
        state.generating.delete(String(id));
        if (btn && document.contains(btn)) {
          btn.disabled = false;
          if (btn.textContent === t("Generating…", "তৈরি হচ্ছে…")) {
            btn.textContent = originalLabel;
          }
        }
      });
    }

    /* ----- events ----- */
    container.addEventListener("click", function (e) {
      var tabBtn = e.target.closest("[data-affp-tab]");
      if (tabBtn) {
        state.tab = tabBtn.getAttribute("data-affp-tab");
        syncUrl();
        paintTabs();
        if (state.tab === "promoted") {
          if (state.promoted) paintPromoted(); else fetchPromoted();
        }
        return;
      }
      var detailsBtn = e.target.closest("[data-affp-details]");
      if (detailsBtn) {
        var did = detailsBtn.getAttribute("data-affp-details");
        openDetails(did, findKnownProduct(did));
        return;
      }
      var genBtn = e.target.closest("[data-affp-generate]");
      if (genBtn && !genBtn.disabled) {
        generateLink(genBtn.getAttribute("data-affp-generate"), genBtn);
        return;
      }
      if (e.target.closest("[data-affp-retry]")) { fetchProducts(false); return; }
      if (e.target.closest("[data-affp-promoted-retry]")) { fetchPromoted(); return; }
      if (e.target.closest("[data-affp-load-more]")) { fetchProducts(true); return; }
      if (e.target.closest("[data-affp-clear]") || e.target.closest("[data-affp-clear2]")) {
        state.q = ""; state.category = ""; state.sort = "best_match";
        qInput.value = ""; catSelect.value = ""; sortSelect.value = "best_match";
        syncUrl(); fetchProducts(false);
        return;
      }
      if (e.target.closest("[data-affp-goto-browse]")) {
        state.tab = "browse"; syncUrl(); paintTabs();
        return;
      }
      var copyBtn = e.target.closest("[data-affp-copy]");
      if (copyBtn) { copyLink(copyBtn.getAttribute("data-affp-copy")); return; }
      if (e.target.closest("[data-affp-copy-field]")) {
        var field = overlayWrap.querySelector(".affp-link-field");
        if (field) copyLink(field.value, field);
        return;
      }
      if (e.target.closest("[data-affp-share]")) {
        var sField = overlayWrap.querySelector(".affp-link-field");
        if (sField) shareLink(sField.value, t("Nook product", "নুকের পণ্য"), sField);
        return;
      }
      if (e.target.closest("[data-affp-view-links]")) {
        closeOverlay();
        if (navigate) navigate("links");
        else {
          try {
            var p = new URLSearchParams(window.location.search);
            p.set("section", "links");
            p.delete("product");
            window.location.search = p.toString();
          } catch (err) { /* navigation is the shell's job */ }
        }
        return;
      }
      var backBtn = e.target.closest("[data-affp-back-product]");
      if (backBtn) {
        var bid = backBtn.getAttribute("data-affp-back-product");
        openDetails(bid, findKnownProduct(bid));
        return;
      }
      var retryDetail = e.target.closest("[data-affp-detail-retry]");
      if (retryDetail) {
        openDetails(retryDetail.getAttribute("data-affp-detail-retry"), null);
        return;
      }
      var thumb = e.target.closest("[data-affp-thumb]");
      if (thumb) {
        var main = overlayWrap.querySelector("[data-affp-gallery-main]");
        if (main) {
          main.src = thumb.getAttribute("data-affp-thumb");
          main.classList.remove("is-broken");
        }
        overlayWrap.querySelectorAll("[data-affp-thumb]").forEach(function (th) {
          th.classList.toggle("is-active", th === thumb);
        });
      }
    });

    var searchTimer = null;
    qInput.addEventListener("input", function () {
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(function () {
        if (!alive()) return;
        state.q = qInput.value.trim();
        syncUrl();
        fetchProducts(false);
      }, 350);
    });
    qInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        window.clearTimeout(searchTimer);
        state.q = qInput.value.trim();
        syncUrl();
        fetchProducts(false);
      }
    });
    catSelect.addEventListener("change", function () {
      state.category = catSelect.value;
      syncUrl();
      fetchProducts(false);
    });
    sortSelect.addEventListener("change", function () {
      state.sort = sortSelect.value;
      syncUrl();
      fetchProducts(false);
    });

    /* ----- boot ----- */
    paintTabs();
    paintBrowse();
    fetchDepartments();
    fetchProducts(false);
    if (state.tab === "promoted") fetchPromoted();
    var deepProduct = params.get("product");
    if (deepProduct) openDetails(deepProduct, null);
  }

  /* ---------- registration (defensive: shell may load after us) ---------- */
  function register() {
    if (window.NookAffiliate &&
        typeof window.NookAffiliate.registerSection === "function") {
      window.NookAffiliate.registerSection("products", render);
      return true;
    }
    return false;
  }
  if (!register()) {
    var tries = 0;
    var timer = window.setInterval(function () {
      tries += 1;
      if (register() || tries > 100) window.clearInterval(timer);
    }, 100);
  }

  /* Exposed for shell fallback + unit checks; not part of the contract. */
  window.NookAffiliateProducts = {
    render: render,
    _internals: {
      unwrap: unwrap, listFrom: listFrom, rateFromMe: rateFromMe,
      formatRate: formatRate, fullLinkUrl: fullLinkUrl, groupLinks: groupLinks,
      productImage: productImage,
    },
  };
})();
