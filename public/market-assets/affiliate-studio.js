// Affiliate studio: storefront, sub-id, bulk, health, saved/compare,
// opportunity, creative builder (affiliate selects product, design
// auto), dispute, prefs, goal, statement, academy, safety, API.
// Painted at the END of Overview, after earnings/KPIs/chart.
(function () {
  "use strict";
  function lang() {
    try { return localStorage.getItem("nook-market-store-language") === "bn" ? "bn" : "en"; }
    catch (e) { return "en"; }
  }
  function T(en, bn) { return lang() === "bn" ? bn : en; }
  var token = function () { try { return localStorage.getItem("nook-token") || ""; } catch (e) { return ""; } };
  var esc = function (v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  };
  var inflight = {};
  function api(p, o) {
    o = o || {};
    var method = o.method || "GET";
    var key = method === "GET" ? null : method + " " + p + " " + JSON.stringify(o.body || {});
    if (key && inflight[key]) return inflight[key];
    var promise = fetch(p, {
      method: o.method || "GET",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token() },
      body: o.body ? JSON.stringify(o.body) : undefined,
    }).then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok) { var m = (j && j.error && (j.error.message || j.error)) || "failed"; throw new Error(typeof m === "string" ? m : "failed"); }
        return j.data;
      });
    });
    if (key) { inflight[key] = promise; promise.then(function () { delete inflight[key]; }, function () { delete inflight[key]; }); }
    return promise;
  }
  // Inline success/error feedback next to the control that was used.
  function fb(anchor, msg, ok) {
    if (!anchor) return;
    var box = anchor.__afStatus && anchor.__afStatus.isConnected ? anchor.__afStatus : null;
    if (!box) {
      box = document.createElement("span");
      box.className = "af-inline-status";
      box.setAttribute("role", "status");
      box.setAttribute("aria-live", "polite");
      if (anchor.nextSibling) anchor.parentNode.insertBefore(box, anchor.nextSibling);
      else anchor.parentNode.appendChild(box);
      anchor.__afStatus = box;
    }
    box.textContent = msg;
    box.classList.toggle("is-error", !ok);
    box.classList.toggle("is-ok", !!ok);
  }
  function fail(anchor) {
    return function (err) {
      var detail = err && err.message && err.message !== "failed" ? " (" + err.message + ")" : "";
      fb(anchor, T("Could not save. Please try again.", "সংরক্ষণ করা যায়নি। আবার চেষ্টা করুন।") + detail, false);
    };
  }

  var D = null;

  function applyDark() {
    var stored = null;
    try { stored = localStorage.getItem("nook-affiliate-dark"); } catch (e) {}
    if (stored === "1" || stored === "0") {
      document.body.classList.toggle("af-dark", stored === "1");
    } else if (D && D.preferences && typeof D.preferences.dark_mode !== "undefined") {
      document.body.classList.toggle("af-dark", !!D.preferences.dark_mode);
      try { localStorage.setItem("nook-affiliate-dark", D.preferences.dark_mode ? "1" : "0"); } catch (e) {}
    }
  }
  function setDark(on) {
    document.body.classList.toggle("af-dark", !!on);
    try { localStorage.setItem("nook-affiliate-dark", on ? "1" : "0"); } catch (e) {}
  }

  function commissionText(p) {
    return p.commission_taka == null ? T("Demo", "ডেমো") : "৳" + p.commission_taka;
  }
  function productOptions(sel) {
    return (D.products || []).map(function (p) {
      return '<option value="' + esc(p.id) + '"' + (p.id === sel ? " selected" : "") + ">" +
        esc(p.name) + " — ৳" + p.price + " · " + T("commission", "কমিশন") + " " + commissionText(p) + "</option>";
    }).join("");
  }
  function prod(id) { return (D.products || []).find(function (p) { return p.id === id; }) || {}; }

  function html() {
    var s = D.storefront || {}, g = D.goal || {}, f = D.forecast || {}, pr = D.preferences || {};
    var health = (D.link_health_alerts || []).map(function (a) {
      return "<li>" + esc(a.product_name || a.code) + ": " + esc((a.issues || []).join(", ")) +
        " (" + T("price", "দাম") + " ৳" + esc(a.price) + ", " + T("stock", "স্টক") + " " + esc(a.stock) + ")</li>";
    }).join("") || "<li>" + T("All links are healthy.", "সব লিংক ঠিক আছে।") + "</li>";
    var sub = (D.sub_id_report || []).map(function (r) {
      return "<li><b>" + esc(r.sub_id) + "</b>: " + T("clicks", "ক্লিক") + " " + r.clicks + ", " +
        T("orders", "অর্ডার") + " " + r.orders + ", " + T("sales", "বিক্রয়") + " ৳" + r.sales + "</li>";
    }).join("") || "<li>" + T("No Sub-ID data yet.", "এখনো Sub-ID তথ্য নেই।") + "</li>";
    var top = (D.opportunity_top10 || []).map(function (p) {
      return "<li>" + esc(p.name) + ' <span class="af-commission-big">৳' + p.commission_taka + "</span> " +
        T("score", "স্কোর") + " " + p.opportunity_score + "</li>";
    }).join("");
    var links = (D.links || []).map(function (l) {
      return "<li>" + esc(l.code) + " " + esc(l.sub_id || "") + " " + esc(l.folder || "") + " " + esc(l.tag || "") +
        (l.archived ? " (" + T("archived", "আর্কাইভ করা") + ")" : "") +
        ' <button type="button" class="af-btn af-btn-quiet af-btn-sm" data-meta="' + l.id + '">' +
        T("Folder / tag / archive", "ফোল্ডার / ট্যাগ / আর্কাইভ") + "</button>" +
        ' <button type="button" class="af-btn af-btn-quiet af-btn-sm" data-clone="' + l.id + '">' +
        T("Clone", "ক্লোন করুন") + "</button></li>";
    }).join("") || "<li>" + T("No links yet.", "এখনো কোনো লিংক নেই।") + "</li>";
    var prefLabels = {
      notify_order: T("Notify me about new orders", "নতুন অর্ডারের বিজ্ঞপ্তি দিন"),
      notify_approved: T("Notify me when commission is approved", "কমিশন অনুমোদিত হলে বিজ্ঞপ্তি দিন"),
      notify_campaign: T("Notify me about campaigns", "ক্যাম্পেইনের বিজ্ঞপ্তি দিন"),
      notify_price: T("Notify me about price changes", "দাম পরিবর্তনের বিজ্ঞপ্তি দিন"),
      notify_stock: T("Notify me about stock changes", "স্টক পরিবর্তনের বিজ্ঞপ্তি দিন"),
      dark_mode: T("Dark mode", "ডার্ক মোড"),
    };
    var done = function (v) { return v ? T("done", "সম্পন্ন") : T("pending", "বাকি"); };
    var checklist = D.checklist_auto || {};
    return '<div class="af-card af-studio" id="af-studio"><h3>' + T("Affiliate Studio", "অ্যাফিলিয়েট স্টুডিও") + "</h3>" +
      '<p class="muted">' + T("Profile complete", "প্রোফাইল সম্পূর্ণ") + " " + D.profile_complete_percent + "% · " +
      (D.tips || []).map(esc).join(" ") + "</p>" +
      '<div class="af-studio-grid">' +

      "<section><h4>" + T("Personal Storefront", "ব্যক্তিগত স্টোরফ্রন্ট") + "</h4><p>" +
      T("Bio link:", "বায়ো লিংক:") + " <b>" + location.origin + esc(s.path) + "</b></p>" +
      '<form id="st-shop">' +
      '<label>' + T("Storefront address (slug)", "স্টোরফ্রন্ট ঠিকানা (স্লাগ)") +
      '<input name="slug" value="' + esc(s.slug) + '"></label>' +
      '<label>' + T("Title", "শিরোনাম") +
      '<input name="title" value="' + esc(s.title) + '" placeholder="' + T("Storefront title", "স্টোরফ্রন্টের শিরোনাম") + '"></label>' +
      '<label>' + T("Bio", "বায়ো") +
      '<textarea name="bio" placeholder="' + T("Write a short bio", "সংক্ষিপ্ত বায়ো লিখুন") + '">' + esc(s.bio) + "</textarea></label>" +
      '<label>' + T("Cover image URL", "কভার ছবির URL") +
      '<input name="cover_url" value="' + esc(s.cover_url || "") + '" placeholder="https://"></label>' +
      '<label><input type="checkbox" name="published" style="width:auto" ' + (s.published ? "checked" : "") + "> " +
      T("Published", "প্রকাশিত") + '</label><button class="af-btn" type="submit">' +
      T("Save storefront", "স্টোরফ্রন্ট সংরক্ষণ করুন") + "</button></form>" +
      '<form id="st-col"><label>' + T("New collection", "নতুন কালেকশন") +
      '<input name="name" placeholder="' + T("Collection name, e.g. Eid picks / under ৳500", "কালেকশনের নাম, যেমন ঈদ পছন্দ / ৫০০ টাকার নিচে") + '" required></label>' +
      '<button class="af-btn af-btn-quiet" type="submit">' + T("Create collection", "কালেকশন তৈরি করুন") + "</button></form>" +
      '<div id="st-cols">' + (D.collections || []).map(function (c) {
        return "<p><b>" + esc(c.name) + "</b> " + esc(c.product_ids || "") + "</p>";
      }).join("") + "</div></section>" +

      "<section><h4>" + T("Products, saved, compare, opportunity", "পণ্য, সংরক্ষিত, তুলনা, সুযোগ") + "</h4>" +
      '<label>' + T("Search products", "পণ্য খুঁজুন") +
      '<input id="st-q" list="st-sug" type="search" placeholder="' + T("Search products", "পণ্য খুঁজুন") + '"></label>' +
      '<datalist id="st-sug"></datalist>' +
      '<div class="row">' +
      '<input id="st-min" type="number" aria-label="' + T("Minimum price", "সর্বনিম্ন দাম") + '" placeholder="' + T("Min price", "সর্বনিম্ন দাম") + '">' +
      '<input id="st-max" type="number" aria-label="' + T("Maximum price", "সর্বোচ্চ দাম") + '" placeholder="' + T("Max price", "সর্বোচ্চ দাম") + '">' +
      '<select id="st-sort" aria-label="' + T("Sort products", "পণ্য সাজান") + '">' +
      '<option value="">' + T("Opportunity", "সুযোগ অনুযায়ী") + '</option>' +
      '<option value="commission">' + T("Commission amount", "কমিশনের পরিমাণ") + "</option>" +
      '<option value="price_low">' + T("Price: low to high", "দাম: কম থেকে বেশি") + "</option>" +
      '<option value="price_high">' + T("Price: high to low", "দাম: বেশি থেকে কম") + "</option></select>" +
      '<label><input id="st-stock" type="checkbox" style="width:auto"> ' + T("In stock only", "শুধু স্টকে আছে") + "</label>" +
      '<button type="button" class="af-btn af-btn-quiet" id="st-search">' + T("Search", "খুঁজুন") + "</button></div>" +
      '<label>' + T("Choose a product", "পণ্য নির্বাচন করুন") +
      '<select id="st-product" size="6">' + productOptions() + "</select></label>" +
      '<div class="row">' +
      '<button type="button" class="af-btn" id="st-one">' + T("Create my link", "আমার লিংক তৈরি করুন") + "</button>" +
      '<button type="button" class="af-btn af-btn-quiet" id="st-save">' + T("Save product", "পণ্য সংরক্ষণ করুন") + "</button>" +
      '<button type="button" class="af-btn af-btn-quiet" id="st-compare">' + T("Compare", "তুলনা করুন") + "</button></div>" +
      '<div id="st-result"></div>' +
      "<h5>" + T("Today's top 10", "আজকের সেরা ১০") + "</h5><ol>" + top + "</ol>" +
      "<p>" + T("Saved:", "সংরক্ষিত:") + " " + esc((D.saved_product_ids || []).join(", ")) + "<br>" +
      T("Recent:", "সাম্প্রতিক:") + " " + esc((D.recent_product_ids || []).join(", ")) + "</p></section>" +

      "<section><h4>" + T("Bulk links + Sub-ID", "বাল্ক লিংক + Sub-ID") + '</h4><p class="muted">' +
      T("Select products and add a Sub-ID, e.g. fb-post-1, yt-video-3.", "পণ্য নির্বাচন করে Sub-ID দিন, যেমন fb-post-1, yt-video-3।") + "</p>" +
      '<label>' + T("Choose products for bulk links", "বাল্ক লিংকের জন্য পণ্য নির্বাচন করুন") +
      '<select id="st-bulk" multiple size="6">' + productOptions() + "</select></label>" +
      '<input id="st-sub" aria-label="Sub-ID" placeholder="Sub-ID">' +
      '<input id="st-folder" aria-label="' + T("Folder", "ফোল্ডার") + '" placeholder="' + T("Folder", "ফোল্ডার") + '">' +
      '<input id="st-tag" aria-label="' + T("Tag", "ট্যাগ") + '" placeholder="' + T("Tag", "ট্যাগ") + '">' +
      '<button type="button" class="af-btn" id="st-bulk-go">' + T("Create bulk links", "বাল্ক লিংক তৈরি করুন") + "</button>" +
      '<div id="st-bulk-out"></div>' +
      "<h5>" + T("Sub-ID report", "Sub-ID রিপোর্ট") + "</h5><ul>" + sub + "</ul>" +
      "<h5>" + T("Link health", "লিংকের অবস্থা") + "</h5><ul>" + health + "</ul>" +
      "<h5>" + T("Link folders and tags", "লিংকের ফোল্ডার ও ট্যাগ") + "</h5><ul>" + links + "</ul></section>" +

      "<section><h4>" + T("Link A/B test", "লিংক A/B টেস্ট") + '</h4><p class="muted">' +
      T("Compare Sub-ID variants of your links, for example fb-a and fb-b for two posts. Use the same product with a different Sub-ID in each place, then compare clicks, orders and conversion here.",
        "আপনার লিংকের Sub-ID ভ্যারিয়েন্ট তুলনা করুন, যেমন দুটি পোস্টের জন্য fb-a ও fb-b। একই পণ্যে আলাদা Sub-ID ব্যবহার করে এখানে ক্লিক, অর্ডার ও কনভার্সন তুলনা করুন।") +
      '</p><div id="st-ab-test"><div class="af-skeleton af-skeleton-sm" role="status" aria-label="' +
      T("Loading A/B test", "A/B টেস্ট লোড হচ্ছে") + '"></div></div></section>' +

      "<section><h4>" + T("Creative Builder", "ক্রিয়েটিভ বিল্ডার") + '</h4><p class="muted">' +
      T("You select the product and the design is made automatically. The seller does not select it.",
        "আপনি পণ্য নির্বাচন করবেন, ডিজাইন স্বয়ংক্রিয়ভাবে তৈরি হবে। বিক্রেতা নির্বাচন করেন না।") + "</p>" +
      '<label>' + T("Product for the design", "ডিজাইনের জন্য পণ্য") +
      '<select id="st-creative-product">' + productOptions() + "</select></label>" +
      '<label>' + T("Design size", "ডিজাইনের আকার") +
      '<select id="st-size">' +
      '<option value="1080x1080">' + T("Facebook post", "ফেসবুক পোস্ট") + "</option>" +
      '<option value="1080x1920">' + T("Story", "স্টোরি") + "</option>" +
      '<option value="1240x1754">' + T("Poster", "পোস্টার") + "</option></select></label>" +
      '<label>' + T("Caption", "ক্যাপশন") +
      '<input id="st-caption" placeholder="' + T("Caption (leave empty for automatic)", "ক্যাপশন (খালি রাখলে স্বয়ংক্রিয়)") + '"></label>' +
      '<button type="button" class="af-btn" id="st-creative-go">' + T("Create design", "ডিজাইন তৈরি করুন") + "</button>" +
      '<canvas id="st-canvas" width="540" height="540" aria-label="' + T("Design preview", "ডিজাইনের প্রিভিউ") + '"></canvas>' +
      '<div class="row"><button type="button" class="af-btn af-btn-quiet" id="st-download">' + T("Download image", "ছবি ডাউনলোড করুন") + "</button>" +
      '<button type="button" class="af-btn af-btn-quiet" id="st-copy-caption">' + T("Copy caption", "ক্যাপশন কপি করুন") + "</button></div>" +
      '<p id="st-caption-out"></p></section>' +

      "<section><h4>" + T("Goal, forecast, simulator", "লক্ষ্য, পূর্বাভাস, সিমুলেটর") + "</h4><p>" +
      T("Goal", "লক্ষ্য") + " ৳" + esc(g.monthly_goal_taka || 0) + " · " + T("Earned", "আয় হয়েছে") + " ৳" +
      g.earned_this_month + " · " + Math.round(g.progress_percent || 0) + "%</p>" +
      '<progress value="' + (g.progress_percent || 0) + '" max="100" style="width:100%" aria-label="' +
      T("Goal progress", "লক্ষ্যের অগ্রগতি") + '"></progress>' +
      "<p>" + T("Last 30 days:", "গত ৩০ দিনে:") + " " + T("clicks", "ক্লিক") + " " + f.clicks_30d + ", " +
      T("orders", "অর্ডার") + " " + f.orders_30d + ", " + T("conversion", "কনভার্সন") + " " +
      Number(f.conversion_percent || 0).toFixed(1) + "%</p>" +
      '<form id="st-sim">' +
      '<label>' + T("Daily clicks", "প্রতিদিনের ক্লিক") + '<input name="daily_clicks" type="number" value="100"></label>' +
      '<label>' + T("Conversion (%)", "কনভার্সন (%)") + '<input name="conversion_percent" type="number" step="0.1" value="2"></label>' +
      '<label>' + T("Average commission (taka)", "গড় কমিশন (টাকা)") + '<input name="avg_commission_taka" type="number" value="50"></label>' +
      '<button class="af-btn af-btn-quiet" type="submit">' + T("Run simulator", "সিমুলেটর চালান") + "</button></form>" +
      '<div id="st-sim-out"></div>' +
      "<h5>" + T("Statement", "স্টেটমেন্ট") + '</h5><button type="button" class="af-btn af-btn-quiet" id="st-statement">' +
      T("Statement / print PDF", "স্টেটমেন্ট / PDF প্রিন্ট") + "</button> " +
      '<button type="button" class="af-btn af-btn-quiet" id="st-statement-csv">CSV</button><div id="af-statement"></div></section>' +

      "<section><h4>" + T("Dispute, notifications, academy", "বিরোধ, বিজ্ঞপ্তি, একাডেমি") + "</h4>" +
      '<form id="st-dispute">' +
      '<label>' + T("Order ID", "অর্ডার আইডি") + '<input name="order_id" placeholder="' + T("Order ID", "অর্ডার আইডি") + '"></label>' +
      '<label>' + T("Problem", "সমস্যা") + '<input name="reason" placeholder="' +
      T("Describe the commission problem", "কমিশনের সমস্যা লিখুন") + '" required></label>' +
      '<button class="af-btn af-btn-quiet" type="submit">' + T("Send dispute", "বিরোধ পাঠান") + "</button></form>" +
      '<form id="st-prefs">' +
      ["notify_order", "notify_approved", "notify_campaign", "notify_price", "notify_stock", "dark_mode"].map(function (k) {
        return '<label><input type="checkbox" name="' + k + '" style="width:auto" ' + (pr[k] ? "checked" : "") + "> " +
          esc(prefLabels[k]) + "</label><br>";
      }).join("") +
      '<label>' + T("Monthly goal (taka)", "মাসিক লক্ষ্য (টাকা)") +
      '<input name="monthly_goal_taka" type="number" value="' + esc(pr.monthly_goal_taka || "") + '" placeholder="' +
      T("Monthly goal in taka", "মাসিক লক্ষ্য (টাকায়)") + '"></label>' +
      '<button class="af-btn" type="submit">' + T("Save preferences", "পছন্দ সংরক্ষণ করুন") + "</button></form>" +
      "<h5>" + T("Checklist", "চেকলিস্ট") + "</h5><p>" +
      T("First link:", "প্রথম লিংক:") + " " + done(checklist.first_link) + " · KYC: " + done(checklist.kyc_approved) +
      " · " + T("Bio:", "বায়ো:") + " " + done(checklist.storefront_bio) + "</p>" +
      (D.academy || []).map(function (a) { return "<p><b>" + esc(a.title) + "</b><br>" + esc(a.body) + "</p>"; }).join("") +
      (D.faq || []).map(function (a) { return "<p><b>" + esc(a.q) + "</b><br>" + esc(a.a) + "</p>"; }).join("") +
      "</section>" +

      "<section><h4>" + T("Safety, API, webhook", "নিরাপত্তা, API, ওয়েবহুক") + "</h4><p>" + esc(D.api_guide) + "</p>" +
      '<form id="st-webhook"><label>' + T("Webhook URL", "ওয়েবহুক URL") +
      '<input name="url" type="url" placeholder="https://…" required></label>' +
      '<button class="af-btn af-btn-quiet" type="submit">' + T("Add webhook", "ওয়েবহুক যোগ করুন") + "</button></form>" +
      '<div id="st-webhook-out"></div>' +
      '<div class="row"><button type="button" class="af-btn af-btn-quiet" id="st-export">' + T("Export my data", "আমার তথ্য এক্সপোর্ট করুন") + "</button>" +
      '<button type="button" class="af-btn af-btn-quiet" id="st-delete">' + T("Request account deletion", "অ্যাকাউন্ট মুছে ফেলার অনুরোধ") + "</button></div>" +
      "<h5>" + T("Login history", "লগইনের ইতিহাস") + "</h5>" +
      ((D.login_history || []).map(function (h) {
        return "<p>" + esc(h.device_label) + " " + esc(h.seen_at) +
          (h.revoked_at ? " " + T("(revoked)", "(বাতিল করা)") :
            ' <button type="button" class="af-btn af-btn-quiet af-btn-sm" data-revoke="' + h.id + '">' +
            T("Revoke", "বাতিল করুন") + "</button>") + "</p>";
      }).join("") || "<p>" + T("No login history yet.", "এখনো লগইনের ইতিহাস নেই।") + "</p>") +
      "<h5>" + T("Marketing materials", "মার্কেটিং উপকরণ") + "</h5>" +
      ((D.materials || []).map(function (m) {
        return '<p><a href="' + esc(m.url) + '">' + esc(m.title) + "</a></p>";
      }).join("") || "<p>" + T("No materials yet.", "এখনো কোনো উপকরণ নেই।") + "</p>") +
      "</section></div></div>";
  }

  function download(name, text) {
    var a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    a.download = name;
    a.click();
  }

  /* ---- Link A/B test (Part C) ----
     GET /api/v1/affiliate/ab-test is being added separately, so this
     normalises the shapes it may return ({variants|rows|tests|groups}
     or a bare array; variant|sub_id|name|label) and degrades to a
     plain empty state when the endpoint or data is absent. Nothing
     is invented: conversion is shown from the API when present,
     otherwise computed as orders / clicks from the same row. */
  function abRows(d) {
    var list = Array.isArray(d) ? d
      : (d && (d.variants || d.rows || d.tests || d.groups || d.results)) || [];
    return list.map(function (r) {
      var clicks = Number(r.clicks) || 0;
      var orders = Number(r.orders != null ? r.orders : r.conversions) || 0;
      var conv = r.conversion_percent != null ? Number(r.conversion_percent)
        : r.conversion_rate != null ? Number(r.conversion_rate)
        : clicks > 0 ? (orders / clicks) * 100 : null;
      return {
        name: r.variant || r.sub_id || r.name || r.label || r.id || "—",
        clicks: clicks, orders: orders, conv: conv,
        sales: r.sales_taka != null ? r.sales_taka : r.sales != null ? r.sales
          : r.earnings_taka != null ? r.earnings_taka : null,
      };
    });
  }
  function abEmpty(box, failed) {
    box.innerHTML = '<div class="af-empty"><strong>' +
      (failed ? T("A/B test data is not available yet", "A/B টেস্টের তথ্য এখনো পাওয়া যাচ্ছে না")
              : T("No A/B test data yet", "এখনো A/B টেস্টের তথ্য নেই")) +
      "</strong><p>" + T(
        "Create links for the same product with different Sub-IDs, for example fb-a and fb-b, share them in different places, and the comparison will appear here once clicks arrive.",
        "একই পণ্যের জন্য আলাদা Sub-ID দিয়ে লিংক তৈরি করুন, যেমন fb-a ও fb-b, আলাদা জায়গায় শেয়ার করুন; ক্লিক আসলেই তুলনা এখানে দেখা যাবে।") +
      "</p></div>";
  }
  function loadAbTest(el) {
    var box = el.querySelector("#st-ab-test");
    if (!box) return;
    api("/api/v1/affiliate/ab-test").then(function (d) {
      if (!box.isConnected) return;
      var rows = abRows(d);
      if (!rows.length) { abEmpty(box, false); return; }
      var hasSales = rows.some(function (r) { return r.sales != null; });
      var best = null;
      rows.forEach(function (r) {
        if (r.clicks > 0 && r.conv != null && (best === null || r.conv > best)) best = r.conv;
      });
      var tied = rows.filter(function (r) { return r.conv === best && r.clicks > 0; }).length > 1;
      box.innerHTML = '<div class="af-table-wrap"><table class="af-table af-ab-table"><thead><tr>' +
        "<th>" + T("Variant (Sub-ID)", "ভ্যারিয়েন্ট (Sub-ID)") + "</th>" +
        '<th class="af-num">' + T("Clicks", "ক্লিক") + "</th>" +
        '<th class="af-num">' + T("Orders", "অর্ডার") + "</th>" +
        '<th class="af-num">' + T("Conversion", "কনভার্সন") + "</th>" +
        (hasSales ? '<th class="af-num">' + T("Sales", "বিক্রয়") + "</th>" : "") +
        "</tr></thead><tbody>" + rows.map(function (r) {
          var isBest = !tied && best !== null && r.conv === best && r.clicks > 0 && rows.length > 1;
          return "<tr><td><b>" + esc(r.name) + "</b>" +
            (isBest ? ' <span class="af-badge af-badge-ok">' +
              T("Highest conversion so far", "এখন পর্যন্ত সর্বোচ্চ কনভার্সন") + "</span>" : "") +
            '</td><td class="af-num">' + r.clicks + '</td><td class="af-num">' + r.orders +
            '</td><td class="af-num">' + (r.conv == null ? "—" : r.conv.toFixed(1) + "%") + "</td>" +
            (hasSales ? '<td class="af-num">' + (r.sales == null ? "—" : "৳" + esc(r.sales)) + "</td>" : "") +
            "</tr>";
        }).join("") + "</tbody></table></div>" +
        '<p class="muted">' + T(
          "Conversion is orders divided by clicks. With only a few clicks the result can change quickly, so compare again after more clicks before deciding a winner.",
          "কনভার্সন হলো অর্ডার ভাগ ক্লিক। অল্প ক্লিকে ফল দ্রুত বদলাতে পারে, তাই বিজয়ী ঠিক করার আগে আরও ক্লিকের পর আবার তুলনা করুন।") + "</p>";
    }).catch(function () {
      if (box.isConnected) abEmpty(box, true);
    });
  }

  function bind(el) {
    var q = function (s) { return el.querySelector(s); };
    var qa = function (s) { return el.querySelectorAll(s); };
    var saved = function (anchor, en, bn) {
      return function () { fb(anchor, T(en, bn), true); };
    };
    loadAbTest(el);

    q("#st-shop").onsubmit = function (e) {
      e.preventDefault();
      var f = e.target;
      api("/api/v1/affiliate/storefront", {
        method: "PUT",
        body: { slug: f.slug.value, title: f.title.value, bio: f.bio.value, cover_url: f.cover_url.value || null, published: f.published.checked },
      }).then(saved(f, "Storefront saved.", "স্টোরফ্রন্ট সংরক্ষণ করা হয়েছে।")).catch(fail(f));
    };
    q("#st-col").onsubmit = function (e) {
      e.preventDefault();
      var form = e.target;
      api("/api/v1/affiliate/collections", { method: "POST", body: { name: form.name.value } })
        .then(function (c) {
          var pid = q("#st-product").value;
          return api("/api/v1/affiliate/collections/" + c.id + "/items", {
            method: "PUT",
            body: { product_ids: pid ? [pid] : [], pinned_product_id: pid || null },
          });
        })
        .then(function () {
          fb(form, T("Collection created.", "কালেকশন তৈরি করা হয়েছে।"), true);
          form.reset();
        }).catch(fail(form));
    };
    q("#st-search").onclick = function () {
      var btn = this;
      var p = new URLSearchParams({
        q: q("#st-q").value, min_price: q("#st-min").value, max_price: q("#st-max").value,
        sort: q("#st-sort").value, in_stock: q("#st-stock").checked ? "1" : "",
      });
      api("/api/v1/affiliate/studio-products?" + p).then(function (d) {
        D.products = d.products;
        q("#st-product").innerHTML = productOptions();
        q("#st-bulk").innerHTML = productOptions();
        q("#st-creative-product").innerHTML = productOptions();
        q("#st-sug").innerHTML = (d.suggestions || []).map(function (x) {
          return '<option value="' + esc(x) + '">';
        }).join("");
        q("#st-result").innerHTML = d.products.length
          ? d.products.slice(0, 5).map(function (x) {
              return "<p>" + esc(x.name) + " ৳" + x.price + " · " + T("commission", "কমিশন") + " " + commissionText(x) + "</p>";
            }).join("")
          : '<div class="af-empty">' + T("No products found. Try another search to create your first link.",
              "কোনো পণ্য পাওয়া যায়নি। প্রথম লিংক তৈরি করতে অন্য পণ্য খুঁজুন।") + "</div>";
      }).catch(fail(btn));
    };
    q("#st-one").onclick = function () {
      var btn = this, pid = q("#st-product").value;
      if (!pid) { fb(btn, T("Select a product first.", "আগে একটি পণ্য নির্বাচন করুন।"), false); return; }
      api("/api/v1/affiliate/recent-products", { method: "POST", body: { product_id: pid } }).catch(function () {});
      api("/api/v1/affiliate/bulk-links", { method: "POST", body: { product_ids: [pid], sub_id: q("#st-sub").value || null } })
        .then(function (d) {
          var url = location.origin + d.links[0].path;
          if (navigator.clipboard) navigator.clipboard.writeText(url).catch(function () {});
          q("#st-result").innerHTML = "<p>" + T("Link copied:", "লিংক কপি করা হয়েছে:") + " <b>" + esc(url) + "</b></p>";
          fb(btn, T("Link created and copied.", "লিংক তৈরি ও কপি করা হয়েছে।"), true);
        }).catch(fail(btn));
    };
    q("#st-save").onclick = function () {
      var btn = this, pid = q("#st-product").value;
      if (!pid) { fb(btn, T("Select a product first.", "আগে একটি পণ্য নির্বাচন করুন।"), false); return; }
      api("/api/v1/affiliate/saved-products", { method: "POST", body: { product_id: pid } })
        .then(saved(btn, "Product saved.", "পণ্য সংরক্ষণ করা হয়েছে।")).catch(fail(btn));
    };
    q("#st-compare").onclick = function () {
      var ids = Array.from(q("#st-bulk").selectedOptions).map(function (o) { return o.value; });
      if (ids.length < 2) ids = [q("#st-product").value].concat((D.products || []).slice(0, 2).map(function (p) { return p.id; }));
      ids = ids.filter(Boolean);
      if (!ids.length) { fb(this, T("Select a product first.", "আগে একটি পণ্য নির্বাচন করুন।"), false); return; }
      q("#st-result").innerHTML = "<table><thead><tr><th>" + T("Product", "পণ্য") + "</th><th>" + T("Price", "দাম") +
        "</th><th>" + T("Commission", "কমিশন") + "</th><th>" + T("Rating", "রেটিং") + "</th><th>" + T("Sold", "বিক্রি") +
        "</th></tr></thead><tbody>" + ids.map(function (id) {
          var p = prod(id);
          return "<tr><td>" + esc(p.name) + "</td><td>৳" + p.price + "</td><td>" + commissionText(p) +
            "</td><td>" + p.rating + "</td><td>" + p.sold + "</td></tr>";
        }).join("") + "</tbody></table>";
    };
    q("#st-bulk-go").onclick = function () {
      var btn = this;
      var ids = Array.from(q("#st-bulk").selectedOptions).map(function (o) { return o.value; });
      if (!ids.length) { fb(btn, T("Select at least one product.", "কমপক্ষে একটি পণ্য নির্বাচন করুন।"), false); return; }
      api("/api/v1/affiliate/bulk-links", {
        method: "POST",
        body: { product_ids: ids, sub_id: q("#st-sub").value || null, folder: q("#st-folder").value || null, tag: q("#st-tag").value || null },
      }).then(function (d) {
        q("#st-bulk-out").innerHTML = d.links.map(function (l) {
          return "<p>" + location.origin + esc(l.path) + "</p>";
        }).join("");
        download("affiliate-links.csv", d.csv);
        fb(btn, T("Bulk links created. CSV downloaded.", "বাল্ক লিংক তৈরি করা হয়েছে। CSV ডাউনলোড হয়েছে।"), true);
      }).catch(fail(btn));
    };
    qa("[data-meta]").forEach(function (b) {
      b.onclick = function () {
        var folder = prompt(T("Folder name (leave empty to clear)", "ফোল্ডারের নাম (খালি রাখলে মুছে যাবে)"));
        var tag = prompt(T("Tag (leave empty to clear)", "ট্যাগ (খালি রাখলে মুছে যাবে)"));
        var archived = confirm(T("Archive this link?", "এই লিংকটি আর্কাইভ করবেন?"));
        api("/api/v1/affiliate/links/" + b.dataset.meta + "/meta", {
          method: "PATCH", body: { folder: folder, tag: tag, archived: archived },
        }).then(saved(b, "Link updated.", "লিংক হালনাগাদ করা হয়েছে।")).catch(fail(b));
      };
    });
    qa("[data-clone]").forEach(function (b) {
      b.onclick = function () {
        var subId = prompt(T("New Sub-ID for the cloned link", "ক্লোন করা লিংকের জন্য নতুন Sub-ID"));
        if (subId === null) return;
        api("/api/v1/affiliate/links/" + b.dataset.clone + "/clone", {
          method: "POST", body: { sub_id: subId || null },
        }).then(saved(b, "Link cloned.", "লিংক ক্লোন করা হয়েছে।")).catch(fail(b));
      };
    });
    q("#st-creative-go").onclick = function () {
      drawCreative(el);
      fb(this, T("Design created.", "ডিজাইন তৈরি করা হয়েছে।"), true);
    };
    q("#st-download").onclick = function () {
      var a = document.createElement("a");
      a.download = "nook-creative.png";
      a.href = q("#st-canvas").toDataURL("image/png");
      a.click();
      fb(this, T("Image download started.", "ছবি ডাউনলোড শুরু হয়েছে।"), true);
    };
    q("#st-copy-caption").onclick = function () {
      var btn = this, text = q("#st-caption-out").textContent;
      if (!text) { fb(btn, T("Create the design first.", "আগে ডিজাইন তৈরি করুন।"), false); return; }
      if (navigator.clipboard) {
        navigator.clipboard.writeText(text)
          .then(saved(btn, "Caption copied.", "ক্যাপশন কপি করা হয়েছে।")).catch(fail(btn));
      }
    };
    q("#st-sim").onsubmit = function (e) {
      e.preventDefault();
      var f = e.target;
      api("/api/v1/affiliate/simulator", {
        method: "POST",
        body: { daily_clicks: +f.daily_clicks.value, conversion_percent: +f.conversion_percent.value, avg_commission_taka: +f.avg_commission_taka.value },
      }).then(function (d) {
        q("#st-sim-out").textContent = T("Estimated monthly orders: ", "আনুমানিক মাসিক অর্ডার: ") + d.monthly_orders +
          T(", estimated earnings ৳", ", আনুমানিক আয় ৳") + d.monthly_estimate_taka + ". " + (d.note || "");
      }).catch(fail(f));
    };
    q("#st-statement-csv").onclick = function () {
      var btn = this;
      fetch("/api/v1/affiliate/statement.csv", { headers: { Authorization: "Bearer " + token() } })
        .then(function (r) { if (!r.ok) throw new Error("csv"); return r.blob(); })
        .then(function (b) {
          var a = document.createElement("a");
          a.href = URL.createObjectURL(b);
          a.download = "affiliate-statement.csv";
          a.click();
          setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
          fb(btn, T("CSV downloaded.", "CSV ডাউনলোড হয়েছে।"), true);
        }).catch(function () {
          fb(btn, T("CSV could not be downloaded. Please try again.", "CSV ডাউনলোড করা যায়নি। আবার চেষ্টা করুন।"), false);
        });
    };
    q("#st-statement").onclick = function () {
      var btn = this;
      api("/api/v1/affiliate/statement").then(function (d) {
        q("#af-statement").innerHTML = "<h4>" + T("Affiliate statement", "অ্যাফিলিয়েট স্টেটমেন্ট") + "</h4><p>" +
          T("Total", "মোট") + " ৳" + d.total_taka + "</p>" + d.rows.map(function (r) {
            return "<p>" + esc(r.product_name || r.order_ref || "") + " ৳" + r.amount_taka + " " + esc(r.status) + "</p>";
          }).join("");
        window.print();
      }).catch(fail(btn));
    };
    q("#st-dispute").onsubmit = function (e) {
      e.preventDefault();
      var f = e.target;
      api("/api/v1/affiliate/disputes", {
        method: "POST",
        body: { order_id: f.order_id.value || null, reason: f.reason.value },
      }).then(function () {
        fb(f, T("Dispute sent. We will review it.", "বিরোধ পাঠানো হয়েছে। আমরা পর্যালোচনা করব।"), true);
        f.reset();
      }).catch(fail(f));
    };
    var prefsForm = q("#st-prefs");
    var darkBox = prefsForm.dark_mode;
    var storedDark = null;
    try { storedDark = localStorage.getItem("nook-affiliate-dark"); } catch (e) {}
    if (storedDark === "1" || storedDark === "0") darkBox.checked = storedDark === "1";
    darkBox.addEventListener("change", function () { setDark(darkBox.checked); });
    prefsForm.onsubmit = function (e) {
      e.preventDefault();
      var f = e.target;
      var b = { monthly_goal_taka: +f.monthly_goal_taka.value || null, checklist: {} };
      ["notify_order", "notify_approved", "notify_campaign", "notify_price", "notify_stock", "dark_mode"]
        .forEach(function (k) { b[k] = f[k].checked; });
      setDark(b.dark_mode);
      api("/api/v1/affiliate/preferences", { method: "PUT", body: b })
        .then(saved(f, "Preferences saved.", "পছন্দ সংরক্ষণ করা হয়েছে।")).catch(fail(f));
    };
    q("#st-webhook").onsubmit = function (e) {
      e.preventDefault();
      var f = e.target;
      api("/api/v1/affiliate/webhooks", { method: "POST", body: { url: f.url.value } })
        .then(function (d) {
          q("#st-webhook-out").textContent = T("Webhook added. Secret: ", "ওয়েবহুক যোগ করা হয়েছে। সিক্রেট: ") +
            d.secret + " " + (d.note || "");
          fb(f, T("Webhook saved.", "ওয়েবহুক সংরক্ষণ করা হয়েছে।"), true);
        }).catch(fail(f));
    };
    q("#st-export").onclick = function () {
      var btn = this;
      api("/api/v1/affiliate/export").then(function (d) {
        download("affiliate-export.json", JSON.stringify(d, null, 2));
        fb(btn, T("Data export downloaded.", "তথ্যের এক্সপোর্ট ডাউনলোড হয়েছে।"), true);
      }).catch(fail(btn));
    };
    q("#st-delete").onclick = function () {
      var btn = this;
      if (!confirm(T("Send an account deletion request?", "অ্যাকাউন্ট মুছে ফেলার অনুরোধ পাঠাবেন?"))) return;
      api("/api/v1/affiliate/account-requests", { method: "POST", body: { kind: "delete" } })
        .then(saved(btn, "Deletion request sent.", "মুছে ফেলার অনুরোধ পাঠানো হয়েছে।")).catch(fail(btn));
    };
    qa("[data-revoke]").forEach(function (b) {
      b.onclick = function () {
        api("/api/v1/affiliate/login-history/" + b.dataset.revoke + "/revoke", { method: "POST", body: {} })
          .then(function () {
            b.disabled = true;
            fb(b, T("Session revoked.", "সেশন বাতিল করা হয়েছে।"), true);
          }).catch(fail(b));
      };
    });
  }

  function drawCreative(el) {
    var p = prod(el.querySelector("#st-creative-product").value);
    var size = el.querySelector("#st-size").value.split("x").map(Number);
    var c = el.querySelector("#st-canvas");
    c.width = size[0] / 2;
    c.height = size[1] / 2;
    var x = c.getContext("2d");
    x.fillStyle = "#fff7f2"; x.fillRect(0, 0, c.width, c.height);
    x.fillStyle = "#f45116"; x.fillRect(0, 0, c.width, 70);
    x.fillStyle = "#fff"; x.font = "bold 34px sans-serif"; x.fillText("nook.", 28, 46);
    x.fillStyle = "#17202a"; x.font = "bold 34px sans-serif";
    wrap(x, p.name || T("Product", "পণ্য"), 28, 130, c.width - 56, 40);
    x.font = "bold 44px sans-serif"; x.fillStyle = "#f45116";
    x.fillText("৳" + (p.price || 0), 28, c.height - 150);
    if (p.discount) {
      x.font = "bold 28px sans-serif";
      x.fillText(p.discount + T("% off", "% ছাড়"), 28, c.height - 105);
    }
    var link = location.origin + "/shop/" + ((D.storefront || {}).slug || "");
    if (typeof qrcode === "undefined" && !window.__stQrLoading) {
      window.__stQrLoading = 1;
      var sc = document.createElement("script");
      var vm = document.querySelector('script[src*="/market-assets/"]');
      var vv = vm && vm.src.match(/\/market-assets\/(nook-v\d+)\//);
      sc.src = "/market-assets/" + (vv ? vv[1] + "/" : "") + "affiliate-qr-lib.js";
      sc.onload = function () { drawCreative(el); };
      document.head.appendChild(sc);
    }
    try {
      var qr = (window.NookQrCode || qrcode)(0, "M");
      qr.addData(link, "Byte"); qr.make();
      var n = qr.getModuleCount(), cell = 4;
      for (var r = 0; r < n; r++) for (var col = 0; col < n; col++) {
        if (qr.isDark(r, col)) {
          x.fillStyle = "#111";
          x.fillRect(c.width - 150 + col * cell, c.height - 150 + r * cell, cell, cell);
        }
      }
    } catch (e) {}
    var cap = el.querySelector("#st-caption").value || (lang() === "bn"
      ? (p.name || "পণ্য") + " মাত্র ৳" + (p.price || 0) + "! অর্ডার করুন: " + link + " #Nook #Bangladesh"
      : (p.name || "Product") + " for only ৳" + (p.price || 0) + "! Order here: " + link + " #Nook #Bangladesh");
    el.querySelector("#st-caption-out").textContent = cap;
    if (p.image_path) {
      var img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = function () { x.drawImage(img, 28, 210, c.width - 56, Math.min(320, c.height - 420)); };
      img.src = p.image_path;
    }
  }
  function wrap(x, text, px, py, max, lh) {
    var words = String(text).split(" "), line = "";
    words.forEach(function (w) {
      if (x.measureText(line + w).width > max) { x.fillText(line, px, py); py += lh; line = ""; }
      line += w + " ";
    });
    x.fillText(line, px, py);
  }

  function design() {
    applyDark();
    var nav = document.querySelector(".af-nav");
    if (nav) {
      // Dashboard (Overview) stays ungrouped so each heading appears
      // once, in nav order: Earn, Promote, Grow, Account.
      var groups = {
        products: T("Promote", "প্রচার"), links: T("Promote", "প্রচার"),
        earnings: T("Earn", "আয়"), payments: T("Earn", "আয়"), orders: T("Earn", "আয়"),
        analytics: T("Grow", "বৃদ্ধি"), leaderboard: T("Grow", "বৃদ্ধি"),
        growth: T("Grow", "বৃদ্ধি"), guide: T("Grow", "বৃদ্ধি"),
        account: T("Account", "অ্যাকাউন্ট"),
      };
      var links = Array.from(nav.querySelectorAll("a[data-nav]"));
      var sig = lang() + "|" + links.map(function (a) { return a.dataset.nav; }).join(",");
      var existing = nav.querySelectorAll(".af-nav-group");
      var wanted = [];
      var last = "";
      links.forEach(function (a) {
        var g = groups[a.dataset.nav] || "";
        if (g && g !== last) { wanted.push(g); last = g; }
      });
      var current = Array.from(existing).map(function (h) { return h.textContent; });
      if (nav.dataset.groupSig !== sig || current.join("|") !== wanted.join("|")) {
        existing.forEach(function (h) { h.remove(); });
        last = "";
        links.forEach(function (a) {
          var g = groups[a.dataset.nav] || "";
          if (g && g !== last) {
            var h = document.createElement("div");
            h.className = "af-nav-group";
            h.textContent = g;
            nav.insertBefore(h, a);
            last = g;
          }
        });
        nav.dataset.groupSig = sig;
      }
    }
    var top = document.querySelector(".af-top-right");
    if (top) {
      var input = document.getElementById("af-global-search");
      if (!input) {
        input = document.createElement("input");
        input.id = "af-global-search";
        input.className = "af-global-search";
        input.type = "search";
        input.addEventListener("keydown", function (e) {
          if (e.key !== "Enter") return;
          var value = input.value.trim();
          if (!value) return;
          var section = "products";
          if (/nk-?af/i.test(value) || /^[a-z]{2,}-[a-z0-9-]{3,}$/i.test(value) || /\/r\/|ref=/i.test(value)) {
            section = "links";
          } else if (/^#?\d+$/.test(value) || /^(order|ord)[-# ]?\d+/i.test(value)) {
            section = "orders";
          }
          location.href = "/affiliate.html?section=" + section + "&q=" + encodeURIComponent(value);
        });
        top.insertBefore(input, top.firstChild);
      }
      var placeholder = T("Search product, link code or order", "পণ্য, লিংক কোড বা অর্ডার খুঁজুন");
      if (input.placeholder !== placeholder) input.placeholder = placeholder;
      if (input.getAttribute("aria-label") !== placeholder) input.setAttribute("aria-label", placeholder);
      if (input.type !== "search") input.type = "search";
    }
    document.querySelectorAll("table").forEach(function (t) {
      if (!t.classList.contains("af-links-table")) t.classList.add("af-links-table");
    });
  }

  // Keep heading + plus + studio as the last blocks of Overview, so
  // earnings/KPIs/chart painted by the shell always stay above them.
  function ensureOrder(content) {
    var heading = document.getElementById("af-more-tools-heading");
    var plus = document.getElementById("af-plus-holder");
    var studio = document.getElementById("af-studio-holder");
    if (!plus && !studio) return;
    if (!heading) {
      heading = document.createElement("h2");
      heading.id = "af-more-tools-heading";
      heading.className = "af-more-tools-heading";
    }
    var label = T("More tools", "আরও টুলস");
    if (heading.textContent !== label) heading.textContent = label;
    var wanted = [heading, plus, studio].filter(Boolean);
    var kids = Array.from(content.children);
    var tail = kids.slice(kids.length - wanted.length);
    var settled = tail.length === wanted.length && tail.every(function (el, i) { return el === wanted[i]; });
    if (!settled) wanted.forEach(function (el) { content.appendChild(el); });
  }

  var painting = false, studioFailed = false;
  function paint() {
    if (painting) return;
    painting = true;
    try {
      design();
      var content = document.getElementById("af-content") || document.getElementById("af-section");
      if (!content) return;
      ensureOrder(content);
      if (studioFailed || document.getElementById("af-studio") || document.getElementById("af-studio-holder") || !token()) return;
      var section = new URLSearchParams(location.search).get("section") || "dashboard";
      if (section !== "dashboard") return;
      var holder = document.createElement("div");
      holder.id = "af-studio-holder";
      holder.innerHTML = '<div class="af-skeleton" role="status" aria-label="' + T("Loading", "লোড হচ্ছে") + '"></div>';
      content.appendChild(holder);
      ensureOrder(content);
      api("/api/v1/affiliate/studio").then(function (d) {
        D = d;
        holder.innerHTML = html();
        bind(holder);
        design();
        ensureOrder(content);
      }).catch(function () {
        studioFailed = true;
        holder.remove();
        var heading = document.getElementById("af-more-tools-heading");
        if (heading && !document.getElementById("af-plus-holder")) heading.remove();
      });
    } finally {
      painting = false;
    }
  }
  new MutationObserver(paint).observe(document.body, { childList: true, subtree: true });
  paint();
})();
