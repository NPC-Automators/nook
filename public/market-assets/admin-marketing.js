/* Nook Admin — Marketing & Promotions (coupons / ads / banners / campaigns).
   Honesty rules: ads, banners and campaigns have NO backend in Nook today
   (verified: no tables/endpoints; homepage hero is code-managed in
   market.js), so those views are explicit gap screens — no fake campaigns,
   metrics, or uploads. Platform coupons were switched OFF by the owner
   (NOOKBF500 / NOOKBF370 expired Dec 2026, no replacement); only real
   seller/product coupons from the API are shown and toggled. */
(function () {
  "use strict";
  const A = () => window.NookAdmin;
  const L = (en, bn) => A().L(en, bn);
  const esc = (v) => A().esc(v == null ? "" : String(v));

  function mount(el, value) {
    if (value == null) return;
    if (value instanceof Element) el.appendChild(value);
    else el.insertAdjacentHTML("beforeend", String(value));
  }
  function unwrap(resp) {
    if (resp && typeof resp === "object" && "data" in resp && resp.data != null &&
        !Array.isArray(resp) && !("items" in resp)) return resp.data;
    return resp;
  }
  function paged(resp) {
    const d = unwrap(resp);
    if (Array.isArray(d)) return { items: d, total: d.length, page: 1, perPage: d.length || 20 };
    const items = d?.items || d?.results || d?.rows || [];
    return {
      items: Array.isArray(items) ? items : [],
      total: Number(d?.total ?? d?.count ?? items.length) || 0,
      page: Number(d?.page) || 1,
      perPage: Number(d?.per_page ?? d?.perPage) || 20,
    };
  }
  function is403(err) { return err && (err.status === 403 || err.code === "forbidden"); }
  function showError(root, err, retry) {
    root.innerHTML = "";
    if (is403(err)) {
      root.innerHTML = `<div class="adm-panel adm-error" role="alert"><h3>${esc(L("Permission denied", "অনুমতি নেই"))}</h3>
        <p class="adm-muted">${esc(L("This section needs an admin account. Your current role cannot view it.", "এই অংশের জন্য অ্যাডমিন অ্যাকাউন্ট দরকার। আপনার বর্তমান রোলে এটি দেখা যাবে না।"))}</p></div>`;
      return;
    }
    const holder = document.createElement("div");
    root.appendChild(holder);
    mount(holder, A().errorState(err, retry));
    if (!holder.querySelector("button")) {
      const b = document.createElement("button");
      b.className = "adm-btn"; b.type = "button"; b.textContent = L("Retry", "আবার চেষ্টা করুন");
      b.addEventListener("click", retry); holder.appendChild(b);
    }
  }
  function header(root, title, subtitle, actionsHtml) {
    mount(root, A().pageHeader({ title, subtitle, actionsHtml: actionsHtml || "" }));
  }
  function toastOk(msg) { try { A().toast(msg, "success"); } catch { A().toast(msg); } }
  function toastErr(err) {
    /* L50 P3-17: never verbatim server text (500/EN-in-BN leak). */
    const msg = A().localizedError ? A().localizedError(err)
      : L("Something went wrong. Please try again.", "কিছু ভুল হয়েছে। আবার চেষ্টা করুন।");
    try { A().toast(msg, "error"); } catch { A().toast(msg); }
  }
  function gapPanel({ todayTitle, today, neededTitle, needed }) {
    const li = (arr) => arr.map((s) => `<li>${esc(s)}</li>`).join("");
    return `<div class="adm-grid">
      <section class="adm-panel"><h3>${esc(todayTitle)}</h3><ul>${li(today)}</ul></section>
      <section class="adm-panel"><h3>${esc(neededTitle)}</h3><ul>${li(needed)}</ul></section>
    </div>`;
  }
  function notBuiltBanner(text) {
    return `<div class="adm-banner" role="note"><strong>${esc(L("Not built yet — no backend", "এখনো তৈরি হয়নি — ব্যাকএন্ড নেই"))}</strong>
      <p>${esc(text)}</p></div>`;
  }

  /* ---------------- Coupons ---------------- */
  function couponValue(c) {
    const kind = String(c.kind || c.type || "").toLowerCase();
    if (kind.includes("percent") || (c.percent != null && Number(c.percent) > 0))
      return `${A().fmtNum(c.percent)}% ${L("off", "ছাড়")}`;
    const off = c.off ?? c.amount ?? c.value ?? c.discount_amount;
    return off != null ? `${A().fmtTk(off)} ${L("off", "ছাড়")}` : "—";
  }
  function isExpired(c) {
    const exp = c.expires_at || c.expiry || c.valid_until;
    return !!exp && new Date(exp).getTime() < Date.now();
  }
  function isActive(c) { return c.active === true || c.active === 1 || c.status === "active"; }

  async function renderCoupons(root) {
    root.innerHTML = `<div class="adm-page"></div>`;
    const page = root.firstElementChild;
    header(page, L("Coupon & Discount Management", "কুপন ও ডিসকাউন্ট ব্যবস্থাপনা"),
      L("Real seller/product coupons from the database. Platform coupons are off — see the status panel below.",
        "ডেটাবেস থেকে আসল সেলার/প্রোডাক্ট কুপন। প্ল্যাটফর্ম কুপন বন্ধ আছে — নিচের স্ট্যাটাস প্যানেল দেখুন।"));
    const body = document.createElement("div"); page.appendChild(body);
    mount(body, A().skeleton());

    let coupons = [], platform = null;
    async function load() {
      body.innerHTML = ""; mount(body, A().skeleton());
      try {
        const resp = unwrap(await A().api("/api/v1/admin/coupons"));
        if (Array.isArray(resp)) { coupons = resp; platform = null; }
        else {
          coupons = resp?.product_coupons || resp?.coupons || resp?.items || [];
          platform = resp?.platform ?? resp?.platform_coupons ?? null;
        }
        if (!Array.isArray(coupons)) coupons = [];
        draw();
      } catch (err) { showError(body, err, load); }
    }

    function platformPanel() {
      let detail = "";
      if (platform && typeof platform === "object") {
        const codes = platform.codes || platform.coupons || platform.items;
        if (Array.isArray(codes) && codes.length) {
          detail = `<div class="adm-table-wrap"><table class="adm-table"><thead><tr>
            <th>${esc(L("Code", "কোড"))}</th><th>${esc(L("Status", "স্ট্যাটাস"))}</th><th>${esc(L("Expired / expires", "মেয়াদ শেষ / শেষ হবে"))}</th>
            </tr></thead><tbody>${codes.map((c) => `<tr><td>${esc(c.code || c.id || "—")}</td>
            <td>${A().badge(c.status || (isActive(c) ? "active" : "inactive"))}</td>
            <td>${esc(c.expires_at ? A().fmtDate(c.expires_at) : "—")}</td></tr>`).join("")}</tbody></table></div>`;
        } else if (platform.status || platform.enabled != null || platform.active != null) {
          detail = `<p>${esc(L("API status:", "API স্ট্যাটাস:"))} ${A().badge(platform.status || ((platform.enabled || platform.active) ? "active" : "off"))}</p>`;
        }
      }
      return `<section class="adm-panel">
        <h3>${esc(L("Platform coupons — OFF", "প্ল্যাটফর্ম কুপন — বন্ধ"))}</h3>
        <div class="adm-banner" role="note"><p>${esc(L(
          "Platform-wide coupons were switched off by the owner's decision. NOOKBF500 and NOOKBF370 were left to expire in December 2026 with no extension and no replacement, and the homepage no longer advertises coupon codes. This screen deliberately has no button to resurrect them — turning platform coupons back on is an owner decision plus a backend change, not an admin toggle.",
          "মালিকের সিদ্ধান্তে প্ল্যাটফর্ম-জুড়ে কুপন বন্ধ করা হয়েছে। NOOKBF500 ও NOOKBF370 ডিসেম্বর ২০২৬-এ মেয়াদ শেষ হতে দেওয়া হয়েছে, বাড়ানো বা বদলি করা হয়নি, এবং হোমপেজে আর কুপন কোড দেখানো হয় না। এই স্ক্রিনে ইচ্ছাকৃতভাবেই সেগুলো ফিরিয়ে আনার কোনো বাটন নেই — প্ল্যাটফর্ম কুপন আবার চালু করা মালিকের সিদ্ধান্ত ও ব্যাকএন্ড পরিবর্তনের বিষয়, অ্যাডমিন টগল নয়।"))}</p></div>
        ${detail}</section>`;
    }

    function draw() {
      const activeCount = coupons.filter((c) => isActive(c) && !isExpired(c)).length;
      const expiredCount = coupons.filter(isExpired).length;
      body.innerHTML = `
        <div class="adm-grid">
          <div class="adm-kpi"><span class="adm-muted">${esc(L("Product/store coupons", "প্রোডাক্ট/স্টোর কুপন"))}</span><strong class="adm-num">${esc(A().fmtNum(coupons.length))}</strong></div>
          <div class="adm-kpi"><span class="adm-muted">${esc(L("Active now", "এখন সক্রিয়"))}</span><strong class="adm-num">${esc(A().fmtNum(activeCount))}</strong></div>
          <div class="adm-kpi"><span class="adm-muted">${esc(L("Expired", "মেয়াদ শেষ"))}</span><strong class="adm-num">${esc(A().fmtNum(expiredCount))}</strong></div>
          <div class="adm-kpi"><span class="adm-muted">${esc(L("Platform coupons", "প্ল্যাটফর্ম কুপন"))}</span><strong>${esc(L("OFF", "বন্ধ"))}</strong></div>
        </div>
        ${platformPanel()}
        <section class="adm-panel">
          <h3>${esc(L("Seller / product coupons", "সেলার / প্রোডাক্ট কুপন"))}</h3>
          <p class="adm-muted">${esc(L("Created by sellers for their own store or products. Deactivating stops new redemptions; it does not change orders already placed.",
            "সেলাররা নিজের স্টোর বা প্রোডাক্টের জন্য তৈরি করেছেন। নিষ্ক্রিয় করলে নতুন ব্যবহার বন্ধ হবে; আগের অর্ডার বদলাবে না।"))}</p>
          <div class="adm-filterbar">
            <input class="adm-input" type="search" data-q placeholder="${esc(L("Search code or store…", "কোড বা স্টোর খুঁজুন…"))}" aria-label="${esc(L("Search coupons", "কুপন খুঁজুন"))}">
            <select class="adm-select" data-status aria-label="${esc(L("Filter by status", "স্ট্যাটাস অনুযায়ী ফিল্টার"))}">
              <option value="">${esc(L("All statuses", "সব স্ট্যাটাস"))}</option>
              <option value="active">${esc(L("Active", "সক্রিয়"))}</option>
              <option value="inactive">${esc(L("Inactive", "নিষ্ক্রিয়"))}</option>
              <option value="expired">${esc(L("Expired", "মেয়াদ শেষ"))}</option>
            </select>
          </div>
          <div data-table></div>
        </section>`;
      const qEl = body.querySelector("[data-q]");
      const stEl = body.querySelector("[data-status]");
      const tableHost = body.querySelector("[data-table]");
      const renderTable = () => {
        const q = qEl.value.trim().toLowerCase(), st = stEl.value;
        const rows = coupons.filter((c) => {
          if (st === "active" && !(isActive(c) && !isExpired(c))) return false;
          if (st === "inactive" && isActive(c)) return false;
          if (st === "expired" && !isExpired(c)) return false;
          if (!q) return true;
          return [c.code, c.store_name, c.store_id, c.scope].join(" ").toLowerCase().includes(q);
        });
        if (!rows.length) {
          tableHost.innerHTML = "";
          mount(tableHost, A().emptyState(
            coupons.length ? L("No coupons match this filter.", "এই ফিল্টারে কোনো কুপন মিলছে না।")
                           : L("No seller/product coupons exist yet. Sellers create these from their own store tools.",
                               "এখনো কোনো সেলার/প্রোডাক্ট কুপন নেই। সেলাররা নিজের স্টোর টুল থেকে এগুলো তৈরি করেন।")));
          return;
        }
        const hasUsage = rows.some((c) => c.used_count != null || c.usage_count != null || c.redemptions != null || c.times_used != null);
        tableHost.innerHTML = `<div class="adm-table-wrap"><table class="adm-table"><thead><tr>
          <th>${esc(L("Code", "কোড"))}</th><th>${esc(L("Store / scope", "স্টোর / স্কোপ"))}</th>
          <th>${esc(L("Kind", "ধরন"))}</th><th class="adm-num">${esc(L("Value", "মান"))}</th>
          <th class="adm-num">${esc(L("Min. spend", "সর্বনিম্ন কেনাকাটা"))}</th>
          <th class="adm-num">${esc(L("Max discount", "সর্বোচ্চ ছাড়"))}</th>
          ${hasUsage ? `<th class="adm-num">${esc(L("Used", "ব্যবহৃত"))}</th>` : ""}
          <th>${esc(L("Expiry", "মেয়াদ"))}</th><th>${esc(L("Status", "স্ট্যাটাস"))}</th><th>${esc(L("Action", "অ্যাকশন"))}</th>
          </tr></thead><tbody>${rows.map((c) => {
            const exp = isExpired(c), act = isActive(c);
            const usage = c.used_count ?? c.usage_count ?? c.redemptions ?? c.times_used;
            return `<tr>
              <td><strong>${esc(c.code || "—")}</strong></td>
              <td>${esc(c.store_name || c.store_id || c.scope || "—")}</td>
              <td>${esc(A().statusLabel ? A().statusLabel(c.kind || c.type || c.stacking_type || "—") : (c.kind || c.type || c.stacking_type || "—"))}</td>
              <td class="adm-num">${esc(couponValue(c))}</td>
              <td class="adm-num">${esc(c.min_spend != null ? A().fmtTk(c.min_spend) : "—")}</td>
              <td class="adm-num">${esc(c.max_discount != null ? A().fmtTk(c.max_discount) : "—")}</td>
              ${hasUsage ? `<td class="adm-num">${esc(usage != null ? A().fmtNum(usage) : "—")}</td>` : ""}
              <td>${esc((c.expires_at || c.expiry) ? A().fmtDate(c.expires_at || c.expiry) : L("No expiry", "মেয়াদ নেই"))}</td>
              <td>${A().badge(exp ? "expired" : act ? "active" : "inactive")}</td>
              <td><div class="adm-actions"><button type="button" class="adm-btn ${act ? "adm-btn-danger" : "adm-btn-primary"}"
                data-toggle="${esc(c.id || c.code)}" data-active="${act ? "1" : "0"}" data-code="${esc(c.code || "")}">
                ${esc(act ? L("Deactivate", "নিষ্ক্রিয় করুন") : L("Activate", "সক্রিয় করুন"))}</button></div></td></tr>`;
          }).join("")}</tbody></table></div>`;
        tableHost.querySelectorAll("[data-toggle]").forEach((btn) =>
          btn.addEventListener("click", () => toggle(btn)));
      };
      qEl.addEventListener("input", A().debounce(renderTable, 250));
      stEl.addEventListener("change", renderTable);
      renderTable();
    }

    async function toggle(btn) {
      const id = btn.getAttribute("data-toggle");
      const nowActive = btn.getAttribute("data-active") === "1";
      const code = btn.getAttribute("data-code");
      const ok = await A().confirmDialog({
        title: nowActive ? L("Deactivate this coupon?", "এই কুপন নিষ্ক্রিয় করবেন?")
                         : L("Activate this coupon?", "এই কুপন সক্রিয় করবেন?"),
        body: nowActive
          ? L(`Coupon ${code} will stop working for new orders immediately. Orders already placed keep their discount.`,
              `${code} কুপনটি নতুন অর্ডারের জন্য এখনই বন্ধ হয়ে যাবে। আগের অর্ডারের ছাড় থাকবে।`)
          : L(`Coupon ${code} will start working for new orders again, if it has not expired.`,
              `${code} কুপনটি মেয়াদ শেষ না হয়ে থাকলে নতুন অর্ডারে আবার কাজ করবে।`),
        confirmLabel: nowActive ? L("Deactivate", "নিষ্ক্রিয় করুন") : L("Activate", "সক্রিয় করুন"),
        danger: nowActive,
      });
      if (!ok) return;
      btn.disabled = true;
      const old = btn.textContent;
      btn.textContent = L("Saving…", "সংরক্ষণ হচ্ছে…");
      try {
        await A().api(`/api/v1/admin/coupons/${encodeURIComponent(id)}`,
          { method: "PATCH", body: { active: !nowActive } });
        toastOk(nowActive ? L("Coupon deactivated.", "কুপন নিষ্ক্রিয় করা হয়েছে।")
                          : L("Coupon activated.", "কুপন সক্রিয় করা হয়েছে।"));
        await load();
      } catch (err) {
        btn.disabled = false; btn.textContent = old; toastErr(err);
      }
    }
    await load();
  }

  /* ---------------- Ads (honest gap) ---------------- */
  function renderAds(root) {
    root.innerHTML = `<div class="adm-page"></div>`;
    const page = root.firstElementChild;
    header(page, L("Advertisement Management", "বিজ্ঞাপন ব্যবস্থাপনা"),
      L("No advertising system exists in Nook yet — this page states exactly what is missing instead of showing invented campaigns.",
        "Nook-এ এখনো কোনো বিজ্ঞাপন ব্যবস্থা নেই — বানানো ক্যাম্পেইন দেখানোর বদলে এই পেজে ঠিক কী নেই তা বলা আছে।"));
    page.insertAdjacentHTML("beforeend", notBuiltBanner(L(
      "There is no ad backend: no campaigns table, no placements, no creative upload, no impression/click tracking and no advertiser billing. Nothing on this page can create or run an ad, so there are no create buttons to press.",
      "কোনো বিজ্ঞাপন ব্যাকএন্ড নেই: ক্যাম্পেইন টেবিল নেই, প্লেসমেন্ট নেই, ক্রিয়েটিভ আপলোড নেই, ইমপ্রেশন/ক্লিক ট্র্যাকিং নেই, বিজ্ঞাপনদাতার বিলিং নেই। এই পেজ থেকে বিজ্ঞাপন তৈরি বা চালানো যায় না, তাই কোনো তৈরি বাটনও নেই।")));
    page.insertAdjacentHTML("beforeend", gapPanel({
      todayTitle: L("What exists today", "আজ যা আছে"),
      today: [
        L("No sponsored/paid placements anywhere on the storefront.", "স্টোরফ্রন্টে কোথাও স্পন্সরড/পেইড প্লেসমেন্ট নেই।"),
        L("SuperDeals and discount badges are catalogue merchandising from real product prices — not paid advertising.", "SuperDeals ও ছাড়ের ব্যাজ আসল প্রোডাক্ট দাম থেকে ক্যাটালগ মার্চেন্ডাইজিং — পেইড বিজ্ঞাপন নয়।"),
        L("Seller/product coupons are the only live promotional lever an admin can moderate.", "সেলার/প্রোডাক্ট কুপনই একমাত্র চলমান প্রমোশনাল উপায় যা অ্যাডমিন নিয়ন্ত্রণ করতে পারেন।"),
      ],
      neededTitle: L("Backend needed before this can work", "এটি চালু করতে যে ব্যাকএন্ড লাগবে"),
      needed: [
        L("Advertiser accounts and campaigns/ads tables (placement, schedule, status, budget/spend cap).", "বিজ্ঞাপনদাতা অ্যাকাউন্ট ও ক্যাম্পেইন/বিজ্ঞাপন টেবিল (প্লেসমেন্ট, সময়সূচি, স্ট্যাটাস, বাজেট/খরচের সীমা)।"),
        L("Creative upload with size/type validation and admin moderation before publishing.", "সাইজ/ধরন যাচাইসহ ক্রিয়েটিভ আপলোড ও প্রকাশের আগে অ্যাডমিন মডারেশন।"),
        L("Storefront ad slots that fetch and render approved ads.", "অনুমোদিত বিজ্ঞাপন এনে দেখানোর স্টোরফ্রন্ট অ্যাড স্লট।"),
        L("Impression/click event recording with deduplication, so performance numbers are real.", "ডুপ্লিকেট বাদ দিয়ে ইমপ্রেশন/ক্লিক ইভেন্ট রেকর্ড, যাতে পারফরম্যান্স সংখ্যা আসল হয়।"),
        L("Billing/spend accounting and audit logging of every approval or rejection.", "বিলিং/খরচের হিসাব ও প্রতিটি অনুমোদন/প্রত্যাখ্যানের অডিট লগ।"),
      ],
    }));
    const actions = document.createElement("div"); actions.className = "adm-actions";
    const b = document.createElement("button"); b.type = "button"; b.className = "adm-btn adm-btn-primary";
    b.textContent = L("Go to coupons (live promotions)", "কুপনে যান (চলমান প্রমোশন)");
    b.addEventListener("click", () => A().navigate("marketing/coupons"));
    actions.appendChild(b); page.appendChild(actions);
  }

  /* ---------------- Banners (honest gap + real placements) ---------------- */
  function renderBanners(root) {
    root.innerHTML = `<div class="adm-page"></div>`;
    const page = root.firstElementChild;
    header(page, L("Banner Management", "ব্যানার ব্যবস্থাপনা"),
      L("Homepage placements are managed in code today. There is no banner backend, so nothing here can be uploaded, scheduled or reordered.",
        "হোমপেজের প্লেসমেন্ট আজ কোডে পরিচালিত হয়। ব্যানার ব্যাকএন্ড নেই, তাই এখান থেকে আপলোড, সময়সূচি বা ক্রম বদলানো যায় না।"));
    page.insertAdjacentHTML("beforeend", notBuiltBanner(L(
      "No banners table, upload endpoint or scheduling exists. The read-only list below is verified from the storefront code (market.js); changing any of it currently means a code change and deploy.",
      "ব্যানার টেবিল, আপলোড এন্ডপয়েন্ট বা সময়সূচি কোনোটাই নেই। নিচের শুধু-পড়ার তালিকা স্টোরফ্রন্ট কোড (market.js) থেকে যাচাই করা; এর যেকোনোটি বদলাতে এখন কোড বদলে ডিপ্লয় করতে হয়।")));
    page.insertAdjacentHTML("beforeend", `
      <section class="adm-panel"><h3>${esc(L("Real homepage placements today (read-only)", "আজকের আসল হোমপেজ প্লেসমেন্ট (শুধু পড়া যাবে)"))}</h3>
      <div class="adm-table-wrap"><table class="adm-table"><thead><tr>
        <th>${esc(L("Placement", "প্লেসমেন্ট"))}</th><th>${esc(L("What it shows", "কী দেখায়"))}</th><th>${esc(L("Managed by", "পরিচালিত হয়"))}</th>
      </tr></thead><tbody>
        <tr><td>${esc(L("Homepage hero", "হোমপেজ হিরো"))}</td>
            <td>${esc(L("Fixed headline (“Big Sale, daily deals”) with one large product photo rotating through the top-discounted products; dots only, pauses on hover.",
                         "নির্দিষ্ট হেডলাইন (“Big Sale, daily deals”) সহ সবচেয়ে বেশি ছাড়ের প্রোডাক্টগুলোর একটি করে বড় ছবি ঘুরে ঘুরে দেখায়; শুধু ডট, হোভারে থামে।"))}</td>
            <td>${esc(L("Code (market.js) + live catalogue discounts", "কোড (market.js) + লাইভ ক্যাটালগ ছাড়"))}</td></tr>
        <tr><td>${esc(L("SuperDeals entry", "SuperDeals এন্ট্রি"))}</td>
            <td>${esc(L("Navigation/tile entry into the SuperDeals catalogue view.", "SuperDeals ক্যাটালগ ভিউতে যাওয়ার নেভিগেশন/টাইল এন্ট্রি।"))}</td>
            <td>${esc(L("Code + product discount data", "কোড + প্রোডাক্ট ছাড়ের ডেটা"))}</td></tr>
        <tr><td>${esc(L("Shop-by-category cards", "ক্যাটাগরি অনুযায়ী কেনাকাটার কার্ড"))}</td>
            <td>${esc(L("Four category-group cards whose thumbnails are picked from live catalogue data.", "চারটি ক্যাটাগরি-গ্রুপ কার্ড, যার থাম্বনেইল লাইভ ক্যাটালগ ডেটা থেকে বাছাই হয়।"))}</td>
            <td>${esc(L("Code + live catalogue", "কোড + লাইভ ক্যাটালগ"))}</td></tr>
      </tbody></table></div>
      <p class="adm-muted">${esc(L("Coupon tiles were removed from the hero when platform coupons were switched off; the hero advertises no coupon codes.",
        "প্ল্যাটফর্ম কুপন বন্ধ হওয়ার সময় হিরো থেকে কুপন টাইল সরানো হয়েছে; হিরোতে কোনো কুপন কোডের বিজ্ঞাপন নেই।"))}</p></section>`);
    page.insertAdjacentHTML("beforeend", gapPanel({
      todayTitle: L("What an admin cannot do yet", "অ্যাডমিন এখন যা করতে পারেন না"),
      today: [
        L("Upload or replace a hero/banner image from admin.", "অ্যাডমিন থেকে হিরো/ব্যানার ছবি আপলোড বা বদলানো।"),
        L("Set a banner target URL, schedule, or display order.", "ব্যানারের টার্গেট URL, সময়সূচি বা দেখানোর ক্রম ঠিক করা।"),
        L("Preview desktop/mobile crops before publishing.", "প্রকাশের আগে ডেস্কটপ/মোবাইল ক্রপ প্রিভিউ দেখা।"),
      ],
      neededTitle: L("Backend needed before this can work", "এটি চালু করতে যে ব্যাকএন্ড লাগবে"),
      needed: [
        L("Banners table: placement, desktop/mobile image, target URL, sort order, start/end, active flag.", "ব্যানার টেবিল: প্লেসমেন্ট, ডেস্কটপ/মোবাইল ছবি, টার্গেট URL, ক্রম, শুরু/শেষ, সক্রিয় ফ্ল্যাগ।"),
        L("Safe image upload with type/size/dimension validation.", "ধরন/সাইজ/মাত্রা যাচাইসহ নিরাপদ ছবি আপলোড।"),
        L("Storefront fetch of active banners per placement, with the current code hero as fallback.", "প্লেসমেন্ট অনুযায়ী সক্রিয় ব্যানার স্টোরফ্রন্টে আনা, বর্তমান কোড হিরো ফলব্যাক হিসেবে।"),
        L("Audit log entries for publish/unpublish, and a warning before removing a live banner.", "প্রকাশ/অপ্রকাশের অডিট লগ, ও লাইভ ব্যানার সরানোর আগে সতর্কবার্তা।"),
      ],
    }));
  }

  /* ---------------- Campaigns (honest gap) ---------------- */
  function renderCampaigns(root) {
    root.innerHTML = `<div class="adm-page"></div>`;
    const page = root.firstElementChild;
    header(page, L("Promotional Campaigns", "প্রমোশনাল ক্যাম্পেইন"),
      L("No campaign engine exists in Nook yet. Live promotions are product discounts and seller coupons only.",
        "Nook-এ এখনো কোনো ক্যাম্পেইন ইঞ্জিন নেই। চলমান প্রমোশন শুধু প্রোডাক্ট ছাড় ও সেলার কুপন।"));
    page.insertAdjacentHTML("beforeend", notBuiltBanner(L(
      "There is no campaigns backend: no campaign records, participating-product/seller rules, scheduling, conflict validation, or performance tracking. Showing invented campaigns or metrics here would be fake, so this page lists the real state and what must be built.",
      "কোনো ক্যাম্পেইন ব্যাকএন্ড নেই: ক্যাম্পেইন রেকর্ড নেই, অংশগ্রহণকারী প্রোডাক্ট/সেলারের নিয়ম নেই, সময়সূচি নেই, সংঘাত যাচাই নেই, পারফরম্যান্স ট্র্যাকিং নেই। এখানে বানানো ক্যাম্পেইন বা মেট্রিক দেখানো ভুয়া হতো, তাই এই পেজে আসল অবস্থা ও যা তৈরি করতে হবে তা দেওয়া আছে।")));
    page.insertAdjacentHTML("beforeend", gapPanel({
      todayTitle: L("Promotions that actually exist today", "আজ আসলে যে প্রমোশন আছে"),
      today: [
        L("Product-level discounts set on products (these feed SuperDeals and the hero rotation).", "প্রোডাক্টে দেওয়া ছাড় (এগুলোই SuperDeals ও হিরো রোটেশনে যায়)।"),
        L("Seller/product coupons, moderated from the Coupons page.", "সেলার/প্রোডাক্ট কুপন, কুপন পেজ থেকে নিয়ন্ত্রণ করা যায়।"),
        L("Platform coupons are OFF by owner decision (expired Dec 2026, no replacement).", "মালিকের সিদ্ধান্তে প্ল্যাটফর্ম কুপন বন্ধ (ডিসেম্বর ২০২৬-এ মেয়াদ শেষ, বদলি নেই)।"),
      ],
      neededTitle: L("Backend needed before this can work", "এটি চালু করতে যে ব্যাকএন্ড লাগবে"),
      needed: [
        L("Campaigns table: name, start/end, status, discount/coupon relationship.", "ক্যাম্পেইন টেবিল: নাম, শুরু/শেষ, স্ট্যাটাস, ছাড়/কুপনের সম্পর্ক।"),
        L("Participating products/sellers with enrolment and eligibility rules.", "যোগ্যতার নিয়মসহ অংশগ্রহণকারী প্রোডাক্ট/সেলার তালিকাভুক্তি।"),
        L("Rule precedence and overlap/conflict validation against coupons and product discounts.", "কুপন ও প্রোডাক্ট ছাড়ের বিপরীতে নিয়মের অগ্রাধিকার ও ওভারল্যাপ/সংঘাত যাচাই।"),
        L("Real performance events (views, orders, discount cost) before any metrics are shown.", "কোনো মেট্রিক দেখানোর আগে আসল পারফরম্যান্স ইভেন্ট (ভিউ, অর্ডার, ছাড়ের খরচ)।"),
        L("Audit logging of campaign creation, changes and early termination.", "ক্যাম্পেইন তৈরি, পরিবর্তন ও আগেভাগে বন্ধের অডিট লগ।"),
      ],
    }));
    const actions = document.createElement("div"); actions.className = "adm-actions";
    const b = document.createElement("button"); b.type = "button"; b.className = "adm-btn adm-btn-primary";
    b.textContent = L("Go to coupons (live promotions)", "কুপনে যান (চলমান প্রমোশন)");
    b.addEventListener("click", () => A().navigate("marketing/coupons"));
    actions.appendChild(b); page.appendChild(actions);
  }

  const wrap = (fn) => (el) => {
    const root = el instanceof Element ? el : document.querySelector(el) || document.body;
    return fn(root);
  };
  A().register("marketing/coupons", wrap(renderCoupons));
  A().register("marketing/ads", wrap(renderAds));
  A().register("marketing/banners", wrap(renderBanners));
  A().register("marketing/campaigns", wrap(renderCampaigns));
})();
