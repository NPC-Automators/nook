// Admin affiliate studio controls (scan 2026-12-18 P1 #30: adm-* styling,
// real labels, EN/BN copy, inline status, submit guards).
(function () {
  "use strict";
  function lang() { try { return localStorage.getItem("nook-market-store-language") === "bn" ? "bn" : "en"; } catch (e) { return "en"; } }
  function L(en, bn) { return lang() === "bn" ? bn : en; }
  function token() { try { return localStorage.getItem("nook-token") || ""; } catch (e) { return ""; } }
  function esc(v) { return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function api(p, o) {
    o = o || {};
    return fetch(p, { method: o.method || "GET", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token() }, body: o.body ? JSON.stringify(o.body) : undefined })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var m = (j && j.error && (j.error.message || j.error)) || L("Request failed.", "অনুরোধ ব্যর্থ হয়েছে।");
          /* Batch A: this raw fetch bypasses api.js — an admin
             fresh-OTP refusal ("admin otp reverify required") must
             still route to admin re-login via the same event
             admin.js listens for, with a clear message here. */
          if (r.status === 401 && typeof m === "string" && /admin otp (reverify )?required/i.test(m)) {
            try { window.dispatchEvent(new CustomEvent("nook:admin-otp-reverify", { detail: { reverify: /reverify/i.test(m) } })); } catch (e) {}
            throw new Error(L("For security, this admin action needs a login code verified within the last 15 minutes. It was not saved — sign in again, then retry.", "নিরাপত্তার জন্য এই অ্যাডমিন কাজটির আগে নতুন লগইন কোড যাচাই প্রয়োজন (১৫ মিনিটের মধ্যে যাচাই করা)। কাজটি সংরক্ষণ হয়নি — আবার সাইন ইন করে চেষ্টা করুন।"));
          }
          throw new Error(typeof m === "string" ? m : L("Request failed.", "অনুরোধ ব্যর্থ হয়েছে।")); }
        return j.data; }); });
  }
  function field(id, label, input) { return '<div class="adm-field"><label class="adm-label" for="' + id + '">' + esc(label) + "</label>" + input + "</div>"; }
  function inp(id, name, value, extra) { return '<input class="adm-input" id="' + id + '" name="' + name + '" value="' + esc(value == null ? "" : value) + '"' + (extra || "") + ">"; }
  function sel(id, name, options, current) {
    return '<select class="adm-select" id="' + id + '" name="' + name + '">' + options.map(function (o) {
      return '<option value="' + o[0] + '"' + (o[0] === current ? " selected" : "") + ">" + esc(L(o[1], o[2])) + "</option>"; }).join("") + "</select>";
  }
  function check(name, label, checked) { return '<div class="adm-field"><label class="adm-check"><input type="checkbox" name="' + name + '"' + (checked ? " checked" : "") + "> " + esc(label) + "</label></div>"; }
  function form(id, title, fields, submit) {
    return '<form id="' + id + '" class="adm-panel"><div class="adm-panel-head"><h3 class="adm-panel-title">' + esc(title) +
      '</h3></div><div class="adm-panel-body"><div class="adm-grid-2">' + fields + '</div><div class="adm-actions-row" style="margin-top:12px">' +
      '<button type="submit" class="adm-btn adm-btn-primary">' + esc(submit) + '</button><span class="adm-muted" role="status" data-aas-status></span></div></div></form>';
  }
  function panel(title, rows) {
    return '<div class="adm-panel"><div class="adm-panel-head"><h3 class="adm-panel-title">' + esc(title) +
      '</h3></div><div class="adm-panel-body">' + rows + "</div></div>";
  }
  function paint() {
    if (document.getElementById("admin-aff-studio") || !location.hash.includes("affiliate")) return;
    var main = document.querySelector("main") || document.body;
    var box = document.createElement("section");
    box.id = "admin-aff-studio"; box.className = "adm-stack";
    box.innerHTML = panel(L("Affiliate Studio Admin", "অ্যাফিলিয়েট স্টুডিও অ্যাডমিন"), '<p class="adm-muted">' + esc(L("Loading…", "লোড হচ্ছে…")) + "</p>");
    main.appendChild(box);
    api("/api/v1/admin/affiliate-studio").then(function (d) {
      var c = d.controls || {};
      box.innerHTML =
        panel(L("Affiliate Studio Admin", "অ্যাফিলিয়েট স্টুডিও অ্যাডমিন"),
          '<p class="adm-muted">' + esc(L("Programme", "প্রোগ্রাম")) + ": " + esc(c.enabled ? L("on", "চালু") : L("off", "বন্ধ")) +
          " · " + esc(L("Approval", "অনুমোদন")) + ": " + esc(c.approval_mode) +
          " · " + esc(L("Max withdrawal", "সর্বোচ্চ উত্তোলন")) + ": " + esc(c.max_withdrawal_taka || L("not set", "সেট করা হয়নি")) + "</p>") +
        form("aas-controls", L("Programme controls", "প্রোগ্রাম নিয়ন্ত্রণ"),
          check("enabled", L("Programme on", "প্রোগ্রাম চালু"), c.enabled) +
          field("aas-approval", L("Approval mode", "অনুমোদনের ধরন"), sel("aas-approval", "approval_mode", [["manual", "Manual", "ম্যানুয়াল"], ["auto", "Automatic", "স্বয়ংক্রিয়"]], c.approval_mode)) +
          field("aas-maxw", L("Max withdrawal (taka)", "সর্বোচ্চ উত্তোলন (টাকা)"), inp("aas-maxw", "max_withdrawal_taka", c.max_withdrawal_taka || "", ' type="number" min="0"')) +
          field("aas-terms", L("Terms text", "শর্তের লেখা"), inp("aas-terms", "terms_text", c.terms_text || "")),
          L("Save controls", "নিয়ন্ত্রণ সংরক্ষণ করুন")) +
        form("aas-elig", L("Product/category eligibility", "পণ্য/বিভাগের যোগ্যতা"),
          field("aas-scope-id", L("Product/category ID", "পণ্য/বিভাগের আইডি"), inp("aas-scope-id", "scope_id", "", " required")) +
          field("aas-scope", L("Scope", "পরিধি"), sel("aas-scope", "scope", [["product", "Product", "পণ্য"], ["category", "Category", "বিভাগ"]], "product")) +
          check("eligible", L("Eligible", "যোগ্য"), true),
          L("Save eligibility", "যোগ্যতা সংরক্ষণ করুন")) +
        form("aas-note", L("Affiliate note/tag", "অ্যাফিলিয়েট নোট/ট্যাগ"),
          field("aas-note-aff", L("Affiliate ID", "অ্যাফিলিয়েট আইডি"), inp("aas-note-aff", "affiliate_id", "", " required")) +
          field("aas-note-text", L("Admin note", "অ্যাডমিন নোট"), inp("aas-note-text", "note", "", " required")) +
          field("aas-note-tag", L("Tag", "ট্যাগ"), inp("aas-note-tag", "tag", "")),
          L("Save note/tag", "নোট/ট্যাগ সংরক্ষণ করুন")) +
        form("aas-adj", L("Commission adjustment", "কমিশন সমন্বয়"),
          field("aas-adj-comm", L("Commission ID", "কমিশন আইডি"), inp("aas-adj-comm", "commission_id", "", " required")) +
          field("aas-adj-kind", L("Kind", "ধরন"), sel("aas-adj-kind", "kind", [["adjust", "Adjust", "সমন্বয়"], ["freeze", "Freeze", "স্থগিত"], ["unfreeze", "Unfreeze", "স্থগিত তুলুন"]], "adjust")) +
          field("aas-adj-amount", L("Amount (taka)", "পরিমাণ (টাকা)"), inp("aas-adj-amount", "amount_taka", "0", ' type="number"')) +
          field("aas-adj-reason", L("Reason", "কারণ"), inp("aas-adj-reason", "reason", "", " required")),
          L("Apply adjustment", "সমন্বয় প্রয়োগ করুন")) +
        form("aas-kyc", L("Request KYC document", "KYC নথি চান"),
          field("aas-kyc-aff", L("Affiliate ID", "অ্যাফিলিয়েট আইডি"), inp("aas-kyc-aff", "affiliate_id", "", " required")) +
          field("aas-kyc-doc", L("Extra document", "অতিরিক্ত নথি"), inp("aas-kyc-doc", "document_kind", "")),
          L("Request document", "নথি চান")) +
        form("aas-mat", L("Marketing material", "বিপণন উপকরণ"),
          field("aas-mat-title", L("Material title", "উপকরণের শিরোনাম"), inp("aas-mat-title", "title", "", " required")) +
          field("aas-mat-url", L("Material URL", "উপকরণের URL"), inp("aas-mat-url", "url", "", ' type="url" required')),
          L("Add material link", "উপকরণের লিংক যোগ করুন")) +
        form("aas-fraud", L("Fraud case", "জালিয়াতির মামলা"),
          field("aas-fraud-aff", L("Affiliate ID", "অ্যাফিলিয়েট আইডি"), inp("aas-fraud-aff", "affiliate_id", "")) +
          field("aas-fraud-signal", L("Fraud signal", "জালিয়াতির সংকেত"), inp("aas-fraud-signal", "signal", "", " required")) +
          field("aas-fraud-assignee", L("Assignee", "দায়িত্বপ্রাপ্ত"), inp("aas-fraud-assignee", "assignee", "")),
          L("Open fraud case", "জালিয়াতির মামলা খুলুন")) +
        panel(L("Affiliate timeline", "অ্যাফিলিয়েট টাইমলাইন"), (d.affiliate_timeline || []).map(function (a) {
          return '<p class="adm-muted">' + esc(a.name) + " " + esc(a.code) + " " + esc(a.status) + " KYC " + esc(a.kyc_status || L("none", "নেই")) +
            " · " + esc(L("links", "লিংক")) + " " + esc(a.links) + " · " + esc(L("orders", "অর্ডার")) + " " + esc(a.orders) +
            " · " + esc(L("tickets", "টিকিট")) + " " + esc(a.tickets) + "</p>"; }).join("")) +
        panel(L("Campaign budget/eligibility/pause", "ক্যাম্পেইন বাজেট/যোগ্যতা/বিরতি"), (d.campaigns || []).map(function (cp) {
          return '<p class="adm-muted">' + esc(cp.name) + " · " + esc(L("budget", "বাজেট")) + " " + esc(cp.budget_taka || L("none", "নেই")) +
            " · " + esc(cp.eligibility) + (cp.paused ? " · " + esc(L("paused", "বিরত")) : "") + "</p>"; }).join("")) +
        panel(L("Fraud cases", "জালিয়াতির মামলা"), (d.fraud_cases || []).map(function (fc) {
          return '<p class="adm-muted">' + esc(fc.signal) + " " + esc(fc.status) + " " + esc(fc.assignee || "") + "</p>"; }).join("")) +
        panel(L("Disputes", "বিরোধ"), (d.disputes || []).map(function (x) {
          return '<p class="adm-muted">' + esc(x.reason) + " " + esc(x.status) + "</p>"; }).join(""));
      var bind = function (id, fn) {
        var formEl = box.querySelector(id); if (!formEl) return;
        formEl.onsubmit = function (e) {
          e.preventDefault();
          if (formEl.dataset.busy) return;
          formEl.dataset.busy = "1";
          var btn = formEl.querySelector('[type="submit"]');
          var status = formEl.querySelector("[data-aas-status]");
          if (btn) btn.disabled = true;
          if (status) status.textContent = L("Saving…", "সংরক্ষণ করা হচ্ছে…");
          fn(e.target).then(function () {
            if (status) status.textContent = L("Saved.", "সংরক্ষণ হয়েছে।");
            location.reload();
          }).catch(function (err) {
            if (status) { status.setAttribute("role", "alert"); status.textContent = L("Could not save: ", "সংরক্ষণ করা যায়নি: ") + err.message; }
          }).then(function () { delete formEl.dataset.busy; if (btn) btn.disabled = false; });
        };
      };
      bind("#aas-controls", function (f) { return api("/api/v1/admin/affiliate-program-controls", { method: "PUT", body: { enabled: f.enabled.checked, approval_mode: f.approval_mode.value, max_withdrawal_taka: +f.max_withdrawal_taka.value || null, terms_text: f.terms_text.value } }); });
      bind("#aas-elig", function (f) { return api("/api/v1/admin/affiliate-eligibility", { method: "PUT", body: { scope: f.scope.value, scope_id: f.scope_id.value, eligible: f.eligible.checked } }); });
      bind("#aas-note", function (f) { return api("/api/v1/admin/affiliate-notes", { method: "POST", body: { affiliate_id: f.affiliate_id.value, note: f.note.value, tag: f.tag.value } }); });
      bind("#aas-adj", function (f) { return api("/api/v1/admin/affiliate-commission-adjustments", { method: "POST", body: { commission_id: f.commission_id.value, kind: f.kind.value, amount_taka: +f.amount_taka.value, reason: f.reason.value } }); });
      bind("#aas-kyc", function (f) { return api("/api/v1/admin/affiliate-kyc-requests", { method: "POST", body: { affiliate_id: f.affiliate_id.value, document_kind: f.document_kind.value } }); });
      bind("#aas-mat", function (f) { return api("/api/v1/admin/affiliate-marketing-materials", { method: "POST", body: { title: f.title.value, url: f.url.value } }); });
      bind("#aas-fraud", function (f) { return api("/api/v1/admin/affiliate-fraud-cases", { method: "POST", body: { affiliate_id: f.affiliate_id.value || null, signal: f.signal.value, assignee: f.assignee.value } }); });
    }).catch(function () { box.remove(); });
  }
  new MutationObserver(paint).observe(document.body, { childList: true, subtree: true });
  paint();
})();
