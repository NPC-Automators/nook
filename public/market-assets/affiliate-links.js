/* Nook Affiliate Center — My Links + Earnings (worker 4/5).
   Shell contract: window.NookAffiliate.registerSection("links", fn)
   and registerSection("earnings", fn); fn(container, ctx) with
   ctx = { api, t, esc, money, toast, navigate, me }.
   api(path, { method, body, auth }) -> unwrapped data (api.js contract).
   Backend: GET/POST/DELETE /api/v1/affiliate/links[/:id],
            GET /api/v1/affiliate/earnings?status=&days=
            GET /api/v1/affiliate/earnings/export (CSV download button)
   No invented data: every figure below comes from those responses.
   Conversion rate is orders/clicks from the same row (— when clicks=0);
   there is no daily series in the API, so no chart is drawn. */
(function () {
  "use strict";

  var ICONS = {
    copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    share: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.6 13.5 6.8 4M15.4 6.5l-6.8 4"/></svg>',
    eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>',
    ban: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>',
    link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg>',
    wallet: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12V7H5a2 2 0 0 1 0-4h14v4"/><path d="M3 5v14a2 2 0 0 0 2 2h16v-5"/><path d="M18 12a2 2 0 0 0 0 4h4v-4Z"/></svg>',
    alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>'
  };

  /* ---------- ctx helpers (defensive: shell owns these) ---------- */
  function helpers(ctx) {
    ctx = ctx || {};
    var t = typeof ctx.t === "function" ? ctx.t : function (en) { return en; };
    var esc = typeof ctx.esc === "function" ? ctx.esc : function (v) {
      return String(v == null ? "" : v)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    };
    var locale = function () { return t("en-BD", "bn-BD"); };
    var money = typeof ctx.money === "function" ? ctx.money : function (v) {
      var n = Number(v) || 0;
      return "৳" + n.toLocaleString(locale(), { maximumFractionDigits: 2 });
    };
    return {
      api: ctx.api,
      t: t,
      esc: esc,
      money: money,
      toast: typeof ctx.toast === "function" ? ctx.toast : function () {},
      navigate: typeof ctx.navigate === "function" ? ctx.navigate : function () {},
      num: function (v) { return (Number(v) || 0).toLocaleString(locale()); },
      date: function (v) {
        if (!v) return "—";
        var s = String(v).trim();
        if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s)) s = s.replace(" ", "T");
        var d = new Date(s);
        if (isNaN(d.getTime())) return String(v);
        return d.toLocaleDateString(locale(), { day: "numeric", month: "short", year: "numeric" });
      }
    };
  }

  function fullUrl(link) {
    var path = link && link.path ? String(link.path) : "";
    if (!path) return "";
    var origin = (typeof location !== "undefined" && location.origin) || "";
    // Short link (2026-12-15): /s/<code> redirects to the track
    // endpoint, so shared links stay short on any domain.
    var m = path.match(/track\/([A-Za-z0-9-]+)/);
    if (m) return origin + "/s/" + m[1];
    if (/^https?:\/\//i.test(path)) return path;
    return origin + (path.charAt(0) === "/" ? path : "/" + path);
  }

  function isActive(link) {
    return String((link && link.status) || "").toLowerCase() === "active";
  }

  function conversion(h, link) {
    var clicks = Number(link.clicks) || 0;
    if (!clicks) return "—";
    var pct = ((Number(link.orders) || 0) / clicks) * 100;
    return pct.toLocaleString(h.t("en-BD", "bn-BD"), {
      minimumFractionDigits: 1, maximumFractionDigits: 1
    }) + "%";
  }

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

  function doCopy(h, url) {
    if (!url) return;
    copyText(url).then(function () {
      h.toast(h.t("Link copied.", "লিংক কপি হয়েছে।"));
    }, function () {
      h.toast(h.t("Could not copy. Please copy the link manually.",
                  "কপি করা যায়নি। লিংকটি নিজে কপি করুন।"));
    });
  }

  function doShare(h, url, title) {
    if (!url) return;
    if (navigator.share) {
      navigator.share({ title: title || "Nook", url: url }).catch(function (err) {
        /* User cancelling the share sheet is not an error. */
        if (err && err.name === "AbortError") return;
        doCopy(h, url);
      });
    } else {
      doCopy(h, url);
    }
  }


  /* QR code for offline sharing (CEO 2026-12-13): generated in
     the browser with the vendored MIT qrcode-generator library
     (affiliate-qr-lib.js). No external service is called. */
  var qrLibPromise = null;
  function loadQrLib() {
    if (window.NookQrCode) return Promise.resolve(true);
    if (!qrLibPromise) {
      qrLibPromise = new Promise(function (resolve) {
        // Versioned path when the shell loaded versioned assets,
        // so the QR lib is immutable-cached like the rest.
        var version = "";
        var scripts = document.querySelectorAll('script[src*="/market-assets/"]');
        for (var i = 0; i < scripts.length; i += 1) {
          var m = scripts[i].src.match(/\/market-assets\/(nook-v\d+)\//);
          if (m) { version = m[1] + "/"; break; }
        }
        var script = document.createElement("script");
        script.src = "/market-assets/" + version + "affiliate-qr-lib.js";
        script.onload = function () { resolve(Boolean(window.NookQrCode)); };
        script.onerror = function () { qrLibPromise = null; resolve(false); };
        document.head.appendChild(script);
      });
    }
    return qrLibPromise;
  }
  async function showQr(h, url) {
    if (!url) return;
    await loadQrLib();
    var svg = "";
    try {
      var qr = window.NookQrCode(0, "M");
      qr.addData(url, "Byte");
      qr.make();
      svg = qr.createSvgTag({ cellSize: 6, margin: 16, scalable: true });
    } catch (e) { svg = ""; }
    var old = document.querySelector(".afl-qr-overlay");
    if (old) old.remove();
    var overlay = document.createElement("div");
    overlay.className = "afl-qr-overlay";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.innerHTML =
      '<div class="afl-qr-card">' +
      "<h3>" + h.esc(h.t("Link QR code", "লিংকের QR কোড")) + "</h3>" +
      (svg
        ? '<div class="afl-qr-img">' + svg + "</div>"
        : "<p>" + h.esc(h.t("QR code could not be made. Please copy the link instead.",
            "QR কোড তৈরি করা যায়নি। লিংকটি কপি করে ব্যবহার করুন।")) + "</p>") +
      '<p class="afl-qr-url">' + h.esc(url) + "</p>" +
      "<p>" + h.esc(h.t(
        "Print it or show it on your phone. Anyone who scans it opens your link, and clicks are tracked the same way.",
        "ছাপিয়ে রাখুন বা ফোনে দেখান। স্ক্যান করলে আপনার লিংক খুলবে এবং ক্লিক একইভাবে গণনা হবে।")) + "</p>" +
      '<div class="afl-qr-actions">' +
      (svg ? '<button type="button" class="afl-btn" data-afl-qr-download>' +
        h.esc(h.t("Download QR", "QR ডাউনলোড")) + "</button>" : "") +
      '<button type="button" class="afl-btn afl-btn-primary" data-afl-qr-close>' +
      h.esc(h.t("Close", "বন্ধ করুন")) + "</button></div></div>";
    document.body.appendChild(overlay);
    overlay.addEventListener("click", function (e) {
      if (e.target === overlay || e.target.closest("[data-afl-qr-close]")) {
        overlay.remove();
      } else if (e.target.closest("[data-afl-qr-download]")) {
        var blob = new Blob([svg], { type: "image/svg+xml" });
        var a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "nook-affiliate-qr.svg";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
      }
    });
    var closeBtn = overlay.querySelector("[data-afl-qr-close]");
    if (closeBtn) closeBtn.focus();
  }

  function skeleton(h, label) {
    return '<div class="afl-skeleton" role="status" aria-label="' + h.esc(label) + '">' +
      '<div class="afl-skel"></div><div class="afl-skel"></div>' +
      '<div class="afl-skel"></div><div class="afl-skel"></div></div>';
  }

  function errorState(h, retryAction) {
    return '<div class="afl-state" role="alert">' +
      '<div class="afl-state-icon">' + ICONS.alert + "</div>" +
      "<h3>" + h.esc(h.t("Something went wrong", "কিছু একটা সমস্যা হয়েছে")) + "</h3>" +
      "<p>" + h.esc(h.t("We could not load this data. Check your connection and try again.",
                        "তথ্য লোড করা যায়নি। সংযোগ দেখে আবার চেষ্টা করুন।")) + "</p>" +
      '<div class="afl-state-actions"><button type="button" class="afl-btn afl-btn-primary" data-afl-action="' +
      retryAction + '">' + h.esc(h.t("Try again", "আবার চেষ্টা করুন")) + "</button></div></div>";
  }

  /* ==================================================================
     MY LINKS
     ================================================================== */
  function renderLinks(container, ctx) {
    var h = helpers(ctx);
    var state = {
      links: null, error: false, query: "", status: "all",
      expandedId: null, confirmId: null, busyId: null,
      showCreate: false, creating: false, created: null
    };

    container.innerHTML =
      '<section class="afl" aria-label="' + h.esc(h.t("My Affiliate Links", "আমার অ্যাফিলিয়েট লিংক")) + '">' +
        '<div class="afl-head"><div>' +
          '<p class="afl-desc">' + h.esc(h.t(
            "Share these links and earn commission on orders attributed to them. Product links are created from the Products section.",
            "এই লিংকগুলো শেয়ার করুন এবং এগুলোর মাধ্যমে আসা অর্ডারে কমিশন পান। পণ্যের লিংক Products অংশ থেকে তৈরি হয়।")) + "</p>" +
        "</div>" +
        '<button type="button" class="afl-btn afl-btn-primary" data-afl-action="toggle-create" aria-expanded="false">' +
          ICONS.link.replace("<svg", '<svg width="16" height="16"') +
          h.esc(h.t("Create Link", "লিংক তৈরি করুন")) + "</button></div>" +
        '<div data-afl-region="create"></div>' +
        '<div class="afl-toolbar">' +
          '<div class="afl-search">' + ICONS.search +
            '<label class="afl-sr-only" for="afl-links-search">' +
              h.esc(h.t("Search links", "লিংক খুঁজুন")) + "</label>" +
            '<input class="afl-input" id="afl-links-search" type="search" autocomplete="off" placeholder="' +
              h.esc(h.t("Search by product, code or label…", "পণ্য, কোড বা লেবেল দিয়ে খুঁজুন…")) + '">' +
          "</div>" +
          '<div class="afl-chips" role="group" aria-label="' +
            h.esc(h.t("Filter by status", "অবস্থা অনুযায়ী ছাঁকুন")) + '">' +
            chip("all", h.t("All", "সব")) +
            chip("active", h.t("Active", "সক্রিয়")) +
            chip("inactive", h.t("Inactive", "নিষ্ক্রিয়")) +
          "</div>" +
          '<button type="button" class="afl-btn" data-afl-action="export-csv">' +
            h.esc(h.t("Download CSV", "CSV ডাউনলোড")) + "</button>" +
          '<span class="afl-count" data-afl-region="count" aria-live="polite"></span>' +
        "</div>" +
        '<div class="afl-panel" data-afl-region="body"></div>' +
      "</section>";

    function chip(value, label) {
      return '<button type="button" class="afl-chip" data-afl-action="status" data-value="' +
        value + '" aria-pressed="' + (state.status === value) + '">' + h.esc(label) + "</button>";
    }

    var bodyEl = container.querySelector('[data-afl-region="body"]');
    var createEl = container.querySelector('[data-afl-region="create"]');
    var countEl = container.querySelector('[data-afl-region="count"]');
    var searchEl = container.querySelector("#afl-links-search");
    var toggleBtn = container.querySelector('[data-afl-action="toggle-create"]');
    var linksCsvBtn = container.querySelector('[data-afl-action="export-csv"]');
    if (linksCsvBtn) linksCsvBtn.addEventListener("click", function () {
      var cell = function (v) {
        v = String(v == null ? "" : v).replace(/[\r\n]/g, " ");
        // Leading spaces/tabs do not disarm a formula in Excel/Sheets.
        if (/^\s*[=+\-@\t\r]/.test(v)) v = "'" + v;
        return '"' + v.replace(/"/g, '""') + '"';
      };
      var rows = [["code", "product", "label", "status", "clicks", "orders", "url"]];
      (state.links || []).forEach(function (l) {
        rows.push([l.code, l.product_name || "", l.label || "", l.status || "",
          l.clicks || 0, l.orders || 0,
          location.origin + "/s/" + (l.code || "")]);
      });
      var blob = new Blob([rows.map(function (r) { return r.map(cell).join(","); }).join("\n")],
        { type: "text/csv" });
      var a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "nook-affiliate-links.csv";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
    });

    function filtered() {
      var q = state.query.trim().toLowerCase();
      return (state.links || []).filter(function (link) {
        if (state.status === "active" && !isActive(link)) return false;
        if (state.status === "inactive" && isActive(link)) return false;
        if (!q) return true;
        return [link.product_name, link.code, link.label]
          .some(function (v) { return v && String(v).toLowerCase().indexOf(q) !== -1; });
      });
    }

    function renderCreate() {
      toggleBtn.setAttribute("aria-expanded", String(state.showCreate));
      if (!state.showCreate && !state.created) { createEl.innerHTML = ""; return; }
      var html = '<div class="afl-panel afl-create">';
      if (state.showCreate) {
        html +=
          '<div class="afl-create-row"><div class="afl-create-field">' +
            '<label class="afl-field-label" for="afl-create-label">' +
              h.esc(h.t("Label (optional)", "লেবেল (ঐচ্ছিক)")) + "</label>" +
            '<input class="afl-input" id="afl-create-label" type="text" maxlength="80" placeholder="' +
              h.esc(h.t("e.g. Facebook page post", "যেমন: ফেসবুক পেজের পোস্ট")) + '">' +
            '<label class="afl-field-label" for="afl-create-kind">' +
              h.esc(h.t("Link type", "লিংকের ধরন")) + "</label>" +
            '<select class="afl-input" id="afl-create-kind">' +
              '<option value="general">' + h.esc(h.t("General link", "সাধারণ লিংক")) + '</option>' +
              '<option value="store">' + h.esc(h.t("Store link", "দোকানের লিংক")) + '</option>' +
              '<option value="category">' + h.esc(h.t("Category link", "ক্যাটাগরির লিংক")) + '</option>' +
            '</select>' +
            '<label class="afl-field-label" for="afl-create-target">' +
              h.esc(h.t("Store / Category ID (for store or category link)", "দোকান / ক্যাটাগরি ID (দোকান বা ক্যাটাগরি লিংকের জন্য)")) + "</label>" +
            '<input class="afl-input" id="afl-create-target" type="text" maxlength="120">' +
            '<p class="afl-field-hint">' + h.esc(h.t(
              "General, store and category links all track clicks and orders the same way. To promote a specific product, generate its link from Products.",
              "সাধারণ, দোকান ও ক্যাটাগরি লিংক একইভাবে ক্লিক ও অর্ডার ট্র্যাক করে। নির্দিষ্ট পণ্যের জন্য Products থেকে লিংক তৈরি করুন।")) + "</p>" +
          "</div>" +
          '<button type="button" class="afl-btn afl-btn-primary" data-afl-action="create"' +
            (state.creating ? " disabled" : "") + ">" +
            h.esc(state.creating ? h.t("Creating…", "তৈরি হচ্ছে…")
                                 : h.t("Create general link", "সাধারণ লিংক তৈরি করুন")) + "</button>" +
          '<button type="button" class="afl-btn" data-afl-action="toggle-create">' +
            h.esc(h.t("Cancel", "বাতিল")) + "</button></div>";
      }
      if (state.created) {
        var url = fullUrl(state.created);
        html += '<div class="afl-created"><p>' +
          h.esc(h.t("Your new link is ready:", "আপনার নতুন লিংক তৈরি:")) + "</p>" +
          '<div class="afl-linkfield">' +
            '<input class="afl-input" type="text" readonly value="' + h.esc(url) +
              '" aria-label="' + h.esc(h.t("New affiliate link", "নতুন অ্যাফিলিয়েট লিংক")) + '">' +
            '<button type="button" class="afl-btn afl-btn-sm" data-afl-action="copy-created">' +
              h.esc(h.t("Copy", "কপি")) + "</button>" +
            '<button type="button" class="afl-btn afl-btn-sm" data-afl-action="share-created">' +
              h.esc(h.t("Share", "শেয়ার")) + "</button>" +
          "</div></div>";
      }
      createEl.innerHTML = html + "</div>";
      var labelInput = createEl.querySelector("#afl-create-label");
      if (labelInput && state.showCreate && !state.creating) labelInput.focus();
    }

    function productCell(link) {
      var name = link.product_name || link.label ||
        (link.store_id ? h.t("Store link", "দোকানের লিংক")
          : link.category_id ? h.t("Category link", "ক্যাটাগরির লিংক")
          : h.t("General link", "সাধারণ লিংক"));
      var sub = link.product_name && link.label ? link.label :
        (link.code ? h.t("Code: ", "কোড: ") + link.code : "");
      var thumb = link.product_image
        ? '<img class="afl-thumb" src="' + h.esc(link.product_image) + '" alt="" loading="lazy">'
        : '<span class="afl-thumb afl-thumb-fallback" aria-hidden="true">' +
            h.esc(String(name).trim().charAt(0).toUpperCase() || "N") + "</span>";
      return '<div class="afl-product">' + thumb + "<div>" +
        '<div class="afl-product-name">' + h.esc(name) + "</div>" +
        (sub ? '<div class="afl-product-sub">' + h.esc(sub) + "</div>" : "") +
        "</div></div>";
    }

    function statusBadge(link) {
      return isActive(link)
        ? '<span class="afl-badge afl-badge-active">' + h.esc(h.t("Active", "সক্রিয়")) + "</span>"
        : '<span class="afl-badge">' + h.esc(h.t("Inactive", "নিষ্ক্রিয়")) + "</span>";
    }

    function detailRow(link) {
      var url = fullUrl(link);
      function stat(label, value) {
        return '<div class="afl-detail-stat"><span>' + h.esc(label) +
          "</span><strong>" + h.esc(value) + "</strong></div>";
      }
      return '<tr class="afl-detail"><td colspan="9">' +
        '<div class="afl-detail-grid">' +
          stat(h.t("Clicks", "ক্লিক"), h.num(link.clicks)) +
          stat(h.t("Orders", "অর্ডার"), h.num(link.orders)) +
          stat(h.t("Conversion rate", "কনভার্সন রেট"), conversion(h, link)) +
          stat(h.t("Commission", "কমিশন"), h.money(link.commission_taka)) +
        "</div>" +
        '<div class="afl-linkfield">' +
          '<input class="afl-input" type="text" readonly value="' + h.esc(url) +
            '" aria-label="' + h.esc(h.t("Affiliate link", "অ্যাফিলিয়েট লিংক")) + '">' +
          '<button type="button" class="afl-btn afl-btn-sm" data-afl-action="copy" data-id="' +
            h.esc(link.id) + '">' + h.esc(h.t("Copy", "কপি")) + "</button>" +
          '<button type="button" class="afl-btn afl-btn-sm" data-afl-action="share" data-id="' +
            h.esc(link.id) + '">' + h.esc(h.t("Share", "শেয়ার")) + "</button>" +
        '<button type="button" class="afl-btn afl-btn-sm" data-afl-action="qr" data-id="' +
            h.esc(link.id) + '">' + h.esc(h.t("QR code", "QR কোড")) + "</button>" +
        "</div>" +
        '<p class="afl-detail-note">' + h.esc(h.t(
          "How attribution works: clicks are tracked when someone opens this link. Orders and commission are attributed under the campaign rules set by Nook, so a click does not guarantee commission. Conversion rate here is orders ÷ clicks for this link. A daily breakdown is not available yet, so no chart is shown.",
          "অ্যাট্রিবিউশন যেভাবে কাজ করে: কেউ এই লিংক খুললে ক্লিক ট্র্যাক হয়। অর্ডার ও কমিশন Nook-এর ক্যাম্পেইন নিয়ম অনুযায়ী গণনা হয়, তাই ক্লিক মানেই কমিশন নিশ্চিত নয়। এখানে কনভার্সন রেট হলো এই লিংকের অর্ডার ÷ ক্লিক। দৈনিক বিবরণ এখনো পাওয়া যায় না, তাই কোনো চার্ট দেখানো হয়নি।")) +
        "</p></td></tr>";
    }

    function confirmRow(link) {
      var busy = state.busyId === link.id;
      return '<tr class="afl-confirm"><td colspan="9"><div class="afl-confirm-row">' +
        "<p>" + h.esc(h.t(
          "Deactivate this link? It will stop tracking new clicks. Past clicks, orders and commission records stay as they are.",
          "এই লিংকটি নিষ্ক্রিয় করবেন? নতুন ক্লিক আর ট্র্যাক হবে না। আগের ক্লিক, অর্ডার ও কমিশনের রেকর্ড আগের মতোই থাকবে।")) + "</p>" +
        '<div class="afl-confirm-actions">' +
          '<button type="button" class="afl-btn afl-btn-danger" data-afl-action="deactivate-confirm" data-id="' +
            h.esc(link.id) + '"' + (busy ? " disabled" : "") + ">" +
            h.esc(busy ? h.t("Deactivating…", "নিষ্ক্রিয় হচ্ছে…")
                       : h.t("Yes, deactivate", "হ্যাঁ, নিষ্ক্রিয় করুন")) + "</button>" +
          '<button type="button" class="afl-btn" data-afl-action="deactivate-cancel"' +
            (busy ? " disabled" : "") + ">" + h.esc(h.t("Keep link", "লিংক রাখুন")) + "</button>" +
        "</div></div></td></tr>";
    }

    function renderBody() {
      if (state.error) {
        countEl.textContent = "";
        bodyEl.innerHTML = errorState(h, "retry");
        return;
      }
      if (state.links === null) {
        countEl.textContent = "";
        bodyEl.innerHTML = skeleton(h, h.t("Loading your links…", "আপনার লিংক লোড হচ্ছে…"));
        return;
      }
      var rows = filtered();
      countEl.textContent = h.t(
        rows.length + (rows.length === 1 ? " link" : " links"),
        h.num(rows.length) + "টি লিংক");

      if (!state.links.length) {
        bodyEl.innerHTML = '<div class="afl-state">' +
          '<div class="afl-state-icon">' + ICONS.link + "</div>" +
          "<h3>" + h.esc(h.t("No affiliate links yet", "এখনো কোনো অ্যাফিলিয়েট লিংক নেই")) + "</h3>" +
          "<p>" + h.esc(h.t(
            "Browse products and generate a link for one you want to promote, or create a general Nook link above.",
            "পণ্য দেখুন এবং প্রচার করতে চান এমন পণ্যের লিংক তৈরি করুন, অথবা উপরে একটি সাধারণ Nook লিংক তৈরি করুন।")) + "</p>" +
          '<div class="afl-state-actions">' +
            '<button type="button" class="afl-btn afl-btn-primary" data-afl-action="go-products">' +
              h.esc(h.t("Browse Products", "পণ্য দেখুন")) + "</button>" +
            '<button type="button" class="afl-btn" data-afl-action="toggle-create">' +
              h.esc(h.t("Create general link", "সাধারণ লিংক তৈরি করুন")) + "</button>" +
          "</div></div>";
        return;
      }
      if (!rows.length) {
        bodyEl.innerHTML = '<div class="afl-state">' +
          '<div class="afl-state-icon">' + ICONS.search + "</div>" +
          "<h3>" + h.esc(h.t("No links match", "কোনো লিংক মেলেনি")) + "</h3>" +
          "<p>" + h.esc(h.t("Try a different search or clear the filters.",
                            "অন্য কিছু খুঁজুন অথবা ফিল্টার মুছে ফেলুন।")) + "</p>" +
          '<div class="afl-state-actions">' +
            '<button type="button" class="afl-btn" data-afl-action="clear-filters">' +
              h.esc(h.t("Clear filters", "ফিল্টার মুছুন")) + "</button></div></div>";
        return;
      }

      var head = "<thead><tr>" +
        "<th>" + h.esc(h.t("Product", "পণ্য")) + "</th>" +
        "<th>" + h.esc(h.t("Affiliate Link", "অ্যাফিলিয়েট লিংক")) + "</th>" +
        "<th>" + h.esc(h.t("Date Created", "তৈরির তারিখ")) + "</th>" +
        '<th class="afl-num">' + h.esc(h.t("Clicks", "ক্লিক")) + "</th>" +
        '<th class="afl-num">' + h.esc(h.t("Orders", "অর্ডার")) + "</th>" +
        '<th class="afl-num">' + h.esc(h.t("Conversion Rate", "কনভার্সন রেট")) + "</th>" +
        '<th class="afl-num">' + h.esc(h.t("Commission", "কমিশন")) + "</th>" +
        "<th>" + h.esc(h.t("Status", "অবস্থা")) + "</th>" +
        '<th class="afl-num">' + h.esc(h.t("Actions", "অ্যাকশন")) + "</th>" +
        "</tr></thead>";

      var body = rows.map(function (link) {
        var url = fullUrl(link);
        var expanded = state.expandedId === link.id;
        var html = "<tr>" +
          '<td class="afl-cell-main">' + productCell(link) + "</td>" +
          '<td data-label="' + h.esc(h.t("Affiliate Link", "অ্যাফিলিয়েট লিংক")) + '">' +
            '<span class="afl-urlcell"><span class="afl-url" title="' + h.esc(url) + '">' +
              h.esc(url || "—") + "</span>" +
              '<button type="button" class="afl-icon-btn" data-afl-action="copy" data-id="' +
                h.esc(link.id) + '"' + (url ? "" : " disabled") +
                ' aria-label="' + h.esc(h.t("Copy link", "লিংক কপি করুন")) + '">' +
                ICONS.copy + "</button></span></td>" +
          '<td class="afl-nowrap" data-label="' + h.esc(h.t("Date Created", "তৈরির তারিখ")) + '">' +
            h.esc(h.date(link.created_at)) + "</td>" +
          '<td class="afl-num" data-label="' + h.esc(h.t("Clicks", "ক্লিক")) + '">' +
            h.esc(h.num(link.clicks)) + "</td>" +
          '<td class="afl-num" data-label="' + h.esc(h.t("Orders", "অর্ডার")) + '">' +
            h.esc(h.num(link.orders)) + "</td>" +
          '<td class="afl-num" data-label="' + h.esc(h.t("Conversion Rate", "কনভার্সন রেট")) + '">' +
            h.esc(conversion(h, link)) + "</td>" +
          '<td class="afl-num" data-label="' + h.esc(h.t("Commission", "কমিশন")) + '">' +
            h.esc(h.money(link.commission_taka)) + "</td>" +
          '<td data-label="' + h.esc(h.t("Status", "অবস্থা")) + '">' + statusBadge(link) + "</td>" +
          '<td data-label="' + h.esc(h.t("Actions", "অ্যাকশন")) + '"><span class="afl-actions">' +
            '<button type="button" class="afl-icon-btn" data-afl-action="details" data-id="' +
              h.esc(link.id) + '" aria-expanded="' + expanded + '" aria-label="' +
              h.esc(h.t("Link performance details", "লিংকের পারফরম্যান্স বিবরণ")) + '">' +
              ICONS.eye + "</button>" +
            '<button type="button" class="afl-icon-btn" data-afl-action="share" data-id="' +
              h.esc(link.id) + '"' + (url ? "" : " disabled") + ' aria-label="' +
              h.esc(h.t("Share link", "লিংক শেয়ার করুন")) + '">' + ICONS.share + "</button>" +
            (isActive(link)
              ? '<button type="button" class="afl-icon-btn" data-afl-action="deactivate" data-id="' +
                  h.esc(link.id) + '" aria-label="' +
                  h.esc(h.t("Deactivate link", "লিংক নিষ্ক্রিয় করুন")) + '">' + ICONS.ban + "</button>"
              : '<button type="button" class="afl-btn" data-afl-action="reactivate" data-id="' +
                  h.esc(link.id) + '">' +
                  h.esc(h.t("Reactivate", "আবার চালু করুন")) + "</button>") +
          "</span></td></tr>";
        if (expanded) html += detailRow(link);
        if (state.confirmId === link.id) html += confirmRow(link);
        return html;
      }).join("");

      bodyEl.innerHTML = '<div class="afl-tablewrap"><table class="afl-table">' +
        head + "<tbody>" + body + "</tbody></table></div>";
    }

    function findLink(id) {
      return (state.links || []).filter(function (l) {
        return String(l.id) === String(id);
      })[0];
    }

    function load() {
      state.error = false;
      if (state.links === null) renderBody();
      return h.api("/api/v1/affiliate/links", { auth: true }).then(function (data) {
        state.links = (data && data.links) || [];
        renderBody();
      }, function () {
        state.error = true;
        renderBody();
      });
    }

    searchEl.addEventListener("input", function () {
      state.query = searchEl.value;
      renderBody();
    });

    container.addEventListener("click", function (event) {
      var btn = event.target.closest("[data-afl-action]");
      if (!btn || btn.disabled) return;
      var action = btn.getAttribute("data-afl-action");
      var id = btn.getAttribute("data-id");

      if (action === "toggle-create") {
        state.showCreate = !state.showCreate;
        if (state.showCreate) state.created = null;
        renderCreate();
      } else if (action === "create") {
        if (state.creating) return;
        var input = createEl.querySelector("#afl-create-label");
        var label = input ? input.value.trim() : "";
        var kindEl = createEl.querySelector("#afl-create-kind");
        var targetEl = createEl.querySelector("#afl-create-target");
        var kind = kindEl ? kindEl.value : "general";
        var target = targetEl ? targetEl.value.trim() : "";
        var body = {};
        if (label) body.label = label;
        if (kind === "store" && target) body.store_id = target;
        if (kind === "category" && target) body.category_id = target;
        if ((kind === "store" || kind === "category") && !target) {
          h.toast(h.t("Enter the store / category ID first.", "আগে দোকান / ক্যাটাগরি ID দিন।"));
          return;
        }
        state.creating = true;
        renderCreate();
        h.api("/api/v1/affiliate/links", {
          method: "POST", auth: true, body: body
        }).then(function (link) {
          state.creating = false;
          state.showCreate = false;
          state.created = link || null;
          h.toast(h.t("Link created.", "লিংক তৈরি হয়েছে।"));
          renderCreate();
          load();
        }, function () {
          state.creating = false;
          renderCreate();
          h.toast(h.t("Could not create the link. Please try again.",
                      "লিংক তৈরি করা যায়নি। আবার চেষ্টা করুন।"));
        });
      } else if (action === "copy-created") {
        doCopy(h, fullUrl(state.created));
      } else if (action === "share-created") {
        doShare(h, fullUrl(state.created), h.t("Nook affiliate link", "Nook অ্যাফিলিয়েট লিংক"));
      } else if (action === "status") {
        state.status = btn.getAttribute("data-value");
        container.querySelectorAll('[data-afl-action="status"]').forEach(function (chipEl) {
          chipEl.setAttribute("aria-pressed",
            String(chipEl.getAttribute("data-value") === state.status));
        });
        renderBody();
      } else if (action === "clear-filters") {
        state.query = ""; state.status = "all"; searchEl.value = "";
        container.querySelectorAll('[data-afl-action="status"]').forEach(function (chipEl) {
          chipEl.setAttribute("aria-pressed",
            String(chipEl.getAttribute("data-value") === "all"));
        });
        renderBody();
      } else if (action === "go-products") {
        h.navigate("products");
      } else if (action === "retry") {
        state.links = null;
        renderBody();
        load();
      } else if (action === "copy") {
        var link = findLink(id);
        if (link) doCopy(h, fullUrl(link));
      } else if (action === "share") {
        var shareLink = findLink(id);
        if (shareLink) {
          doShare(h, fullUrl(shareLink),
            shareLink.product_name || h.t("Nook affiliate link", "Nook অ্যাফিলিয়েট লিংক"));
        }
      } else if (action === "qr") {
        var qrLink = findLink(id);
        if (qrLink) showQr(h, fullUrl(qrLink));
      } else if (action === "details") {
        state.expandedId = String(state.expandedId) === String(id) ? null : findLink(id).id;
        renderBody();
      } else if (action === "reactivate") {
        var rTarget = findLink(id);
        if (!rTarget || state.busyId !== null) return;
        state.busyId = rTarget.id;
        h.api("/api/v1/affiliate/links/" + encodeURIComponent(rTarget.id) + "/status",
          { method: "PATCH", auth: true, body: { status: "active" } }).then(function () {
            state.busyId = null;
            rTarget.status = "active";
            h.toast(h.t("Link reactivated.", "লিংক আবার চালু হয়েছে।"));
            renderBody();
            load();
          }, function () {
            state.busyId = null;
            renderBody();
            h.toast(h.t("Could not reactivate the link. Please try again.",
                        "লিংক চালু করা যায়নি। আবার চেষ্টা করুন।"));
          });
      } else if (action === "deactivate") {
        state.confirmId = findLink(id).id;
        renderBody();
      } else if (action === "deactivate-cancel") {
        state.confirmId = null;
        renderBody();
      } else if (action === "deactivate-confirm") {
        var target = findLink(id);
        if (!target || state.busyId !== null) return;
        state.busyId = target.id;
        renderBody();
        h.api("/api/v1/affiliate/links/" + encodeURIComponent(target.id),
          { method: "DELETE", auth: true }).then(function () {
            state.busyId = null;
            state.confirmId = null;
            target.status = "inactive";
            h.toast(h.t("Link deactivated.", "লিংক নিষ্ক্রিয় করা হয়েছে।"));
            renderBody();
            load();
          }, function () {
            state.busyId = null;
            renderBody();
            h.toast(h.t("Could not deactivate the link. Please try again.",
                        "লিংক নিষ্ক্রিয় করা যায়নি। আবার চেষ্টা করুন।"));
          });
      }
    });

    renderCreate();
    renderBody();
    load();
  }

  /* ==================================================================
     EARNINGS
     ================================================================== */
  function renderEarnings(container, ctx) {
    var h = helpers(ctx);
    var state = {
      data: null, error: false, loading: true,
      status: "all", days: "all"
    };

    container.innerHTML =
      '<section class="afl" aria-labelledby="afl-earnings-title">' +
        '<div class="afl-head"><div>' +
          '<h2 class="afl-title" id="afl-earnings-title">' +
            h.esc(h.t("Earnings", "আয়")) + "</h2>" +
          '<p class="afl-desc">' + h.esc(h.t(
            "Commission from orders attributed to your affiliate links.",
            "আপনার অ্যাফিলিয়েট লিংকের মাধ্যমে আসা অর্ডার থেকে কমিশন।")) + "</p>" +
        "</div></div>" +
        '<div data-afl-region="cards"></div>' +
        '<div class="afl-note">' + ICONS.info + "<p>" + h.esc(h.t(
          "Pending commission is still under review and cannot be withdrawn. Only approved commission can move towards payout — see the Payments section for withdrawal.",
          "পেন্ডিং কমিশন এখনো যাচাইয়ে আছে এবং তোলা যাবে না। শুধু অনুমোদিত কমিশনই পেমেন্টের দিকে যেতে পারে — তোলার জন্য Payments অংশ দেখুন।")) +
        "</p></div>" +
        '<div class="afl-toolbar">' +
          '<div class="afl-chips" role="group" aria-label="' +
            h.esc(h.t("Filter by status", "অবস্থা অনুযায়ী ছাঁকুন")) + '">' +
            chip("all", h.t("All", "সব")) +
            chip("pending", h.t("Pending", "পেন্ডিং")) +
            chip("approved", h.t("Approved", "অনুমোদিত")) +
            chip("rejected", h.t("Rejected", "প্রত্যাখ্যাত")) +
          "</div>" +
          '<label class="afl-sr-only" for="afl-earnings-days">' +
            h.esc(h.t("Date range", "তারিখের পরিসর")) + "</label>" +
          '<select class="afl-select" id="afl-earnings-days">' +
            '<option value="7">' + h.esc(h.t("Last 7 days", "গত ৭ দিন")) + "</option>" +
            '<option value="30">' + h.esc(h.t("Last 30 days", "গত ৩০ দিন")) + "</option>" +
            '<option value="90">' + h.esc(h.t("Last 90 days", "গত ৯০ দিন")) + "</option>" +
            '<option value="all" selected>' + h.esc(h.t("All time", "সব সময়")) + "</option>" +
          "</select>" +
          '<span class="afl-count" data-afl-region="count" aria-live="polite"></span>' +
        "</div>" +
        '<div class="afl-panel" data-afl-region="body"></div>' +
      "</section>";

    function chip(value, label) {
      return '<button type="button" class="afl-chip" data-afl-action="status" data-value="' +
        value + '" aria-pressed="' + (state.status === value) + '">' + h.esc(label) + "</button>";
    }

    var cardsEl = container.querySelector('[data-afl-region="cards"]');
    var bodyEl = container.querySelector('[data-afl-region="body"]');
    var countEl = container.querySelector('[data-afl-region="count"]');
    var daysEl = container.querySelector("#afl-earnings-days");
    var exportBtn = container.querySelector('[data-afl-action="export-csv"]');
    if (exportBtn) exportBtn.addEventListener("click", function () {
      exportBtn.disabled = true;
      var token = "";
      try { token = localStorage.getItem("nook-token") || ""; } catch (e) {}
      fetch("/api/v1/affiliate/earnings/export", {
        headers: token ? { "Authorization": "Bearer " + token } : {}
      }).then(function (res) {
        if (!res.ok) throw new Error("export failed");
        return res.blob();
      }).then(function (blob) {
        var a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "nook-affiliate-earnings.csv";
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
        h.toast(h.t("Earnings CSV downloaded.", "আয়ের CSV ডাউনলোড হয়েছে।"));
      }).catch(function () {
        h.toast(h.t("Could not download CSV. Please try again.", "CSV ডাউনলোড করা যায়নি। আবার চেষ্টা করুন।"));
      }).then(function () { exportBtn.disabled = false; });
    });


    function card(dotClass, label, value, help) {
      return '<div class="afl-card"><div class="afl-card-label">' +
        '<span class="afl-dot ' + dotClass + '" aria-hidden="true"></span>' +
        h.esc(label) + '</div><div class="afl-card-value">' + h.esc(value) +
        '</div><p class="afl-card-help">' + h.esc(help) + "</p></div>";
    }

    function renderCards() {
      if (state.error && !state.data) { cardsEl.innerHTML = ""; return; }
      if (!state.data) {
        cardsEl.innerHTML = '<div class="afl-cards" role="status" aria-label="' +
          h.esc(h.t("Loading earnings…", "আয় লোড হচ্ছে…")) + '">' +
          '<div class="afl-skel"></div><div class="afl-skel"></div>' +
          '<div class="afl-skel"></div><div class="afl-skel"></div></div>';
        return;
      }
      /* Summary values are shown exactly as the backend reports them —
         the frontend never re-adds them. */
      var s = state.data.summary || {};
      cardsEl.innerHTML = '<div class="afl-cards">' +
        card("", h.t("Total Commission", "মোট কমিশন"), h.money(s.total_taka),
          h.t("Pending + approved commission. Rejected commission is not included.",
              "পেন্ডিং + অনুমোদিত কমিশন। প্রত্যাখ্যাত কমিশন এতে ধরা হয় না।")) +
        card("afl-dot-pending", h.t("Pending Commission", "পেন্ডিং কমিশন"), h.money(s.pending_taka),
          h.t("Under review. Not withdrawable yet.",
              "যাচাইয়ে আছে। এখনো তোলা যাবে না।")) +
        card("afl-dot-approved", h.t("Approved Commission", "অনুমোদিত কমিশন"), h.money(s.approved_taka),
          h.t("Confirmed commission. Withdrawal is handled in Payments.",
              "নিশ্চিত কমিশন। তোলার ব্যবস্থা Payments অংশে।")) +
        card("afl-dot-rejected", h.t("Rejected Commission", "প্রত্যাখ্যাত কমিশন"), h.money(s.rejected_taka),
          h.t("Not payable. Shown separately and left out of the total.",
              "পরিশোধযোগ্য নয়। আলাদা করে দেখানো হয়েছে এবং মোটে ধরা হয়নি।")) +
        "</div>";
    }

    function statusBadge(status) {
      var key = String(status || "").toLowerCase();
      if (key === "approved") {
        return '<span class="afl-badge afl-badge-approved">' +
          h.esc(h.t("Approved", "অনুমোদিত")) + "</span>";
      }
      if (key === "pending") {
        return '<span class="afl-badge afl-badge-pending">' +
          h.esc(h.t("Pending", "পেন্ডিং")) + "</span>";
      }
      if (key === "rejected") {
        return '<span class="afl-badge afl-badge-rejected">' +
          h.esc(h.t("Rejected", "প্রত্যাখ্যাত")) + "</span>";
      }
      return '<span class="afl-badge">' + h.esc(status || "—") + "</span>";
    }

    function renderBody() {
      if (state.error) {
        countEl.textContent = "";
        bodyEl.innerHTML = errorState(h, "retry");
        return;
      }
      if (!state.data) {
        countEl.textContent = "";
        bodyEl.innerHTML = skeleton(h, h.t("Loading earnings history…", "আয়ের ইতিহাস লোড হচ্ছে…"));
        return;
      }
      var history = state.data.history || [];
      countEl.textContent = h.t(
        history.length + (history.length === 1 ? " record" : " records"),
        h.num(history.length) + "টি রেকর্ড");
      bodyEl.classList.toggle("afl-busy", state.loading);

      if (!history.length) {
        var unfiltered = state.status === "all" && state.days === "all";
        bodyEl.innerHTML = '<div class="afl-state">' +
          '<div class="afl-state-icon">' + ICONS.wallet + "</div>" +
          "<h3>" + h.esc(unfiltered
            ? h.t("No commission records yet", "এখনো কোনো কমিশন রেকর্ড নেই")
            : h.t("No records match", "কোনো রেকর্ড মেলেনি")) + "</h3>" +
          "<p>" + h.esc(unfiltered
            ? h.t("When an order is attributed to one of your links, its commission will appear here. The commission rate is set per campaign by Nook, so no fixed rate is promised.",
                  "আপনার কোনো লিংকের মাধ্যমে অর্ডার এলে তার কমিশন এখানে দেখা যাবে। কমিশনের হার Nook প্রতিটি ক্যাম্পেইনে ঠিক করে, তাই নির্দিষ্ট কোনো হারের প্রতিশ্রুতি দেওয়া হয় না।")
            : h.t("Try a different status or a wider date range.",
                  "অন্য অবস্থা বা বড় তারিখের পরিসর দিয়ে চেষ্টা করুন।")) + "</p>" +
          (unfiltered
            ? '<div class="afl-state-actions">' +
                '<button type="button" class="afl-btn afl-btn-primary" data-afl-action="go-links">' +
                  h.esc(h.t("View My Links", "আমার লিংক দেখুন")) + "</button>" +
                '<button type="button" class="afl-btn" data-afl-action="go-products">' +
                  h.esc(h.t("Browse Products", "পণ্য দেখুন")) + "</button></div>"
            : '<div class="afl-state-actions">' +
                '<button type="button" class="afl-btn" data-afl-action="clear-filters">' +
                  h.esc(h.t("Clear filters", "ফিল্টার মুছুন")) + "</button></div>") +
          "</div>";
        return;
      }

      var head = "<thead><tr>" +
        "<th>" + h.esc(h.t("Date", "তারিখ")) + "</th>" +
        "<th>" + h.esc(h.t("Order Ref", "অর্ডার রেফারেন্স")) + "</th>" +
        "<th>" + h.esc(h.t("Product", "পণ্য")) + "</th>" +
        "<th>" + h.esc(h.t("Link", "লিংক")) + "</th>" +
        '<th class="afl-num">' + h.esc(h.t("Amount", "পরিমাণ")) + "</th>" +
        "<th>" + h.esc(h.t("Status", "অবস্থা")) + "</th>" +
        "</tr></thead>";

      var body = history.map(function (row) {
        return "<tr>" +
          '<td class="afl-cell-main afl-nowrap">' + h.esc(h.date(row.date)) + "</td>" +
          '<td data-label="' + h.esc(h.t("Order Ref", "অর্ডার রেফারেন্স")) + '">' +
            h.esc(row.order_ref || "—") + "</td>" +
          '<td data-label="' + h.esc(h.t("Product", "পণ্য")) + '">' +
            h.esc(row.product_name || "—") + "</td>" +
          '<td data-label="' + h.esc(h.t("Link", "লিংক")) + '">' +
            h.esc(row.link_code || "—") + "</td>" +
          '<td class="afl-num" data-label="' + h.esc(h.t("Amount", "পরিমাণ")) + '">' +
            h.esc(h.money(row.amount_taka)) + "</td>" +
          '<td data-label="' + h.esc(h.t("Status", "অবস্থা")) + '">' +
            statusBadge(row.status) + "</td></tr>";
      }).join("");

      bodyEl.innerHTML = '<div class="afl-tablewrap"><table class="afl-table">' +
        head + "<tbody>" + body + "</tbody></table></div>";
    }

    function render() { renderCards(); renderBody(); }

    function load() {
      state.loading = true;
      state.error = false;
      render();
      /* Backend days is Option<i64> (absent = all time); sending
         days=all fails query parsing with a 400. */
      var qs = "?status=" + encodeURIComponent(state.status) +
               (state.days === "all" ? "" : "&days=" + encodeURIComponent(state.days));
      return h.api("/api/v1/affiliate/earnings" + qs, { auth: true })
        .then(function (data) {
          state.data = data || { summary: {}, history: [] };
          state.loading = false;
          render();
        }, function () {
          state.loading = false;
          state.error = true;
          render();
        });
    }

    daysEl.addEventListener("change", function () {
      state.days = daysEl.value;
      load();
    });

    container.addEventListener("click", function (event) {
      var btn = event.target.closest("[data-afl-action]");
      if (!btn || btn.disabled) return;
      var action = btn.getAttribute("data-afl-action");
      if (action === "status") {
        state.status = btn.getAttribute("data-value");
        container.querySelectorAll('[data-afl-action="status"]').forEach(function (chipEl) {
          chipEl.setAttribute("aria-pressed",
            String(chipEl.getAttribute("data-value") === state.status));
        });
        load();
      } else if (action === "clear-filters") {
        state.status = "all"; state.days = "all"; daysEl.value = "all";
        container.querySelectorAll('[data-afl-action="status"]').forEach(function (chipEl) {
          chipEl.setAttribute("aria-pressed",
            String(chipEl.getAttribute("data-value") === "all"));
        });
        load();
      } else if (action === "retry") {
        load();
      } else if (action === "go-links") {
        h.navigate("links");
      } else if (action === "go-products") {
        h.navigate("products");
      }
    });

    render();
    load();
  }

  /* ---------- registration (shell may load before or after us) ---------- */
  var sections = { links: renderLinks, earnings: renderEarnings };
  window.NookAffiliatePendingSections = window.NookAffiliatePendingSections || {};
  window.NookAffiliatePendingSections.links = renderLinks;
  window.NookAffiliatePendingSections.earnings = renderEarnings;

  var registered = false;
  function tryRegister() {
    if (registered) return true;
    var shell = window.NookAffiliate;
    if (shell && typeof shell.registerSection === "function") {
      shell.registerSection("links", sections.links);
      shell.registerSection("earnings", sections.earnings);
      registered = true;
      return true;
    }
    return false;
  }
  if (!tryRegister()) {
    var tries = 0;
    var timer = setInterval(function () {
      tries += 1;
      if (tryRegister() || tries >= 300) clearInterval(timer);
    }, 100);
  }
})();
