/* Nook Admin — Marketing & Promotions (coupons / ads / banners / campaigns).
   Ads (hero carousel campaigns) have a real backend since 2026-12-20
   (migration 061, routes/ads.rs): advertiser campaigns with schedule,
   position, pause and deduped impression/click CTR. Banners/campaigns
   remain explicit gap screens — no fake metrics. Platform coupons were switched OFF by the owner
   (NOOKBF500 / NOOKBF370 expired Dec 2026, no replacement); only real
   seller/product coupons are managed here; sitewide create/reactivate
   is gated behind an explicit owner-decision warning. */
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
    const msg = (err && err.message) || L("Something went wrong. Please try again.", "কিছু ভুল হয়েছে। আবার চেষ্টা করুন।");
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
    if (!exp) return false;
    // expires_at is stored UTC ("YYYY-MM-DD HH:MM:SS" or date-only);
    // parse it as UTC, not browser-local, or expiry shifts by the
    // viewer's offset. Date-only = end of that UTC day, matching
    // the backend parser (pricing::parse_expires_at).
    const raw = String(exp);
    const iso = /^\d{4}-\d{2}-\d{2}$/.test(raw)
      ? raw + "T23:59:59Z"
      : raw.replace(" ", "T") + (/Z$|[+-]\d{2}:?\d{2}$/.test(raw) ? "" : "Z");
    const t = new Date(iso).getTime();
    return !Number.isNaN(t) && t < Date.now();
  }
  function isActive(c) { return c.active === true || c.active === 1 || c.status === "active"; }

  async function renderCoupons(root) {
    root.innerHTML = `<div class="adm-page"></div>`;
    const page = root.firstElementChild;
    header(page, L("Coupon & Discount Management", "কুপন ও ডিসকাউন্ট ব্যবস্থাপনা"),
      L("Seller/product coupons from the database. Platform (sitewide) coupons are OFF by owner decision — see the status panel below.",
        "ডেটাবেস থেকে সেলার/প্রোডাক্ট কুপন। মালিকের সিদ্ধান্তে প্ল্যাটফর্ম (সাইটজুড়ে) কুপন বন্ধ — নিচের স্ট্যাটাস প্যানেল দেখুন।"));
    const body = document.createElement("div"); page.appendChild(body);
    const PER_PAGE = 20;
    let coupons = [], platformCoupons = [], total = 0, pageNo = 1, q = "", statusFilter = "";

    async function load() {
      body.innerHTML = ""; mount(body, A().skeleton());
      try {
        const qs = new URLSearchParams({ page: String(pageNo), per_page: String(PER_PAGE) });
        if (q) qs.set("q", q);
        const resp = unwrap(await A().api(`/api/v1/admin/coupons?${qs}`));
        if (Array.isArray(resp)) { coupons = resp; platformCoupons = []; total = resp.length; }
        else {
          coupons = Array.isArray(resp?.product_coupons) ? resp.product_coupons : [];
          platformCoupons = Array.isArray(resp?.platform_coupons) ? resp.platform_coupons : [];
          total = Number(resp?.total ?? (coupons.length + platformCoupons.length)) || 0;
        }
        draw();
      } catch (err) { showError(body, err, load); }
    }

    function couponRows(list) {
      const rows = list.filter((c) => {
        if (statusFilter === "active") return isActive(c) && !isExpired(c);
        if (statusFilter === "inactive") return !isActive(c);
        if (statusFilter === "expired") return isExpired(c);
        return true;
      });
      if (!rows.length) return "";
      const hasUsage = rows.some((c) => c.used_count != null || c.usage_count != null || c.redemptions != null || c.times_used != null);
      return `<div class="adm-table-wrap"><table class="adm-table"><thead><tr>
        <th>${esc(L("Code", "কোড"))}</th><th>${esc(L("Store / scope", "স্টোর / স্কোপ"))}</th>
        <th>${esc(L("Kind", "ধরন"))}</th><th class="adm-num">${esc(L("Value", "মান"))}</th>
        <th class="adm-num">${esc(L("Min. spend", "সর্বনিম্ন কেনাকাটা"))}</th>
        <th class="adm-num">${esc(L("Max discount", "সর্বোচ্চ ছাড়"))}</th>
        ${hasUsage ? `<th class="adm-num">${esc(L("Used", "ব্যবহৃত"))}</th>` : ""}
        <th>${esc(L("Expiry", "মেয়াদ"))}</th><th>${esc(L("Status", "স্ট্যাটাস"))}</th><th>${esc(L("Actions", "অ্যাকশন"))}</th>
        </tr></thead><tbody>${rows.map((c) => {
          const exp = isExpired(c), act = isActive(c);
          const usage = c.used_count ?? c.usage_count ?? c.redemptions ?? c.times_used;
          const idx = `${c.scope === "sitewide" ? "p" : "s"}:${c.id ?? c.code}`;
          return `<tr>
            <td><strong>${esc(c.code || "—")}</strong></td>
            <td>${esc(c.store_name || c.store_id || c.scope || "—")}${c.product_id ? `<br><span class="adm-muted">${esc(L("Product", "প্রোডাক্ট"))}: ${esc(c.product_id)}</span>` : ""}</td>
            <td>${esc(c.kind || c.type || c.stacking_type || "—")}</td>
            <td class="adm-num">${esc(couponValue(c))}</td>
            <td class="adm-num">${esc(c.min_spend != null ? A().fmtTk(c.min_spend) : "—")}</td>
            <td class="adm-num">${esc(c.max_discount != null ? A().fmtTk(c.max_discount) : "—")}</td>
            ${hasUsage ? `<td class="adm-num">${esc(usage != null ? A().fmtNum(usage) : "—")}</td>` : ""}
            <td>${esc((c.expires_at || c.expiry) ? A().fmtDate(c.expires_at || c.expiry) : L("No expiry", "মেয়াদ নেই"))}</td>
            <td>${A().badge(exp ? "expired" : act ? "active" : "inactive")}</td>
            <td><div class="adm-actions">
              <button type="button" class="adm-btn adm-btn-ghost" data-edit="${esc(idx)}">${esc(L("Edit", "সম্পাদনা"))}</button>
              <button type="button" class="adm-btn ${act ? "adm-btn-danger" : "adm-btn-primary"}" data-toggle="${esc(idx)}">
                ${esc(act ? L("Deactivate", "নিষ্ক্রিয় করুন") : L("Activate", "সক্রিয় করুন"))}</button>
              <button type="button" class="adm-btn adm-btn-danger" data-delete="${esc(idx)}">${esc(L("Delete", "মুছুন"))}</button>
            </div></td></tr>`;
        }).join("")}</tbody></table></div>`;
    }
    function findCoupon(idx) {
      const [kind, id] = [idx.slice(0, 1), idx.slice(2)];
      const list = kind === "p" ? platformCoupons : coupons;
      return list.find((c) => String(c.id ?? c.code) === id)
        || [...coupons, ...platformCoupons].find((c) => String(c.id ?? c.code) === id);
    }

    function platformPanel() {
      const table = couponRows(platformCoupons);
      return `<section class="adm-panel">
        <h3>${esc(L("Platform coupons — OFF", "প্ল্যাটফর্ম কুপন — বন্ধ"))}</h3>
        <div class="adm-banner" role="note"><p>${esc(L(
          "Platform-wide coupons were switched off by the owner's decision. NOOKBF500 and NOOKBF370 were left to expire in December 2026 with no extension and no replacement, and the homepage no longer advertises coupon codes. Existing sitewide records are listed below for housekeeping only — do not create or reactivate a sitewide promo without the owner's explicit decision.",
          "মালিকের সিদ্ধান্তে প্ল্যাটফর্ম-জুড়ে কুপন বন্ধ করা হয়েছে। NOOKBF500 ও NOOKBF370 ডিসেম্বর ২০২৬-এ মেয়াদ শেষ হতে দেওয়া হয়েছে, বাড়ানো বা বদলি করা হয়নি, এবং হোমপেজে আর কুপন কোড দেখানো হয় না। বিদ্যমান সাইটজুড়ে রেকর্ড শুধু গৃহস্থালির জন্য নিচে আছে — মালিকের স্পষ্ট সিদ্ধান্ত ছাড়া সাইটজুড়ে প্রোমো তৈরি বা আবার চালু করবেন না।"))}</p></div>
        ${table || `<p class="adm-muted">${esc(L("No platform coupons on this page.", "এই পৃষ্ঠায় কোনো প্ল্যাটফর্ম কুপন নেই।"))}</p>`}
      </section>`;
    }

    function draw() {
      const loaded = [...coupons, ...platformCoupons];
      const activeCount = loaded.filter((c) => isActive(c) && !isExpired(c)).length;
      const expiredCount = loaded.filter(isExpired).length;
      const pages = Math.max(1, Math.ceil(total / PER_PAGE));
      body.innerHTML = `
        <div class="adm-grid">
          <div class="adm-kpi"><span class="adm-muted">${esc(L("Coupons (all pages)", "কুপন (সব পৃষ্ঠা)"))}</span><strong class="adm-num">${esc(A().fmtNum(total))}</strong></div>
          <div class="adm-kpi"><span class="adm-muted">${esc(L("Active on this page", "এই পৃষ্ঠায় সক্রিয়"))}</span><strong class="adm-num">${esc(A().fmtNum(activeCount))}</strong></div>
          <div class="adm-kpi"><span class="adm-muted">${esc(L("Expired on this page", "এই পৃষ্ঠায় মেয়াদ শেষ"))}</span><strong class="adm-num">${esc(A().fmtNum(expiredCount))}</strong></div>
          <div class="adm-kpi"><span class="adm-muted">${esc(L("Platform coupons", "প্ল্যাটফর্ম কুপন"))}</span><strong>${esc(L("OFF", "বন্ধ"))}</strong></div>
        </div>
        ${platformPanel()}
        <section class="adm-panel">
          <h3>${esc(L("Seller / product coupons", "সেলার / প্রোডাক্ট কুপন"))}</h3>
          <p class="adm-muted">${esc(L("Created by sellers for their own store or products, or by an admin below (product scope by default). Deactivating stops new redemptions; it does not change orders already placed.",
            "সেলাররা নিজের স্টোর বা প্রোডাক্টের জন্য তৈরি করেছেন, অথবা নিচে অ্যাডমিন তৈরি করতে পারেন (ডিফল্ট প্রোডাক্ট স্কোপ)। নিষ্ক্রিয় করলে নতুন ব্যবহার বন্ধ হবে; আগের অর্ডার বদলাবে না।"))}</p>
          <div class="adm-filterbar">
            <input class="adm-input" type="search" data-q value="${esc(q)}" placeholder="${esc(L("Search code or store…", "কোড বা স্টোর খুঁজুন…"))}" aria-label="${esc(L("Search coupons", "কুপন খুঁজুন"))}">
            <select class="adm-select" data-status aria-label="${esc(L("Filter by status (loaded page)", "স্ট্যাটাস অনুযায়ী ফিল্টার (লোড করা পৃষ্ঠা)"))}">
              <option value="">${esc(L("All statuses (this page)", "সব স্ট্যাটাস (এই পৃষ্ঠা)"))}</option>
              <option value="active">${esc(L("Active", "সক্রিয়"))}</option>
              <option value="inactive">${esc(L("Inactive", "নিষ্ক্রিয়"))}</option>
              <option value="expired">${esc(L("Expired", "মেয়াদ শেষ"))}</option>
            </select>
            <button type="button" class="adm-btn adm-btn-primary" data-create>${esc(L("Create coupon", "কুপন তৈরি করুন"))}</button>
          </div>
          <div data-table></div>
          <div class="adm-pagination">
            <span class="adm-muted">${esc(L(`Page ${A().fmtNum(pageNo)} of ${A().fmtNum(pages)} · ${A().fmtNum(total)} coupon(s)`,
              `পৃষ্ঠা ${A().fmtNum(pageNo)} / ${A().fmtNum(pages)} · ${A().fmtNum(total)}টি কুপন`))}</span>
            <button type="button" class="adm-btn adm-btn-ghost" data-page="prev" ${pageNo <= 1 ? "disabled" : ""}>${esc(L("Previous", "আগের"))}</button>
            <button type="button" class="adm-btn adm-btn-ghost" data-page="next" ${pageNo >= pages ? "disabled" : ""}>${esc(L("Next", "পরের"))}</button>
          </div>
        </section>`;
      const tableHost = body.querySelector("[data-table]");
      const rowsHtml = couponRows(coupons);
      if (rowsHtml) tableHost.innerHTML = rowsHtml;
      else mount(tableHost, A().emptyState(coupons.length || q
        ? L("No seller/product coupons match this filter.", "এই ফিল্টারে কোনো সেলার/প্রোডাক্ট কুপন মিলছে না।")
        : L("No seller/product coupons exist yet. Sellers create these from their own store tools, or create one above.",
            "এখনো কোনো সেলার/প্রোডাক্ট কুপন নেই। সেলাররা নিজের স্টোর টুল থেকে তৈরি করেন, অথবা উপরে একটি তৈরি করুন।")));
      const qEl = body.querySelector("[data-q]");
      qEl.addEventListener("input", A().debounce(() => { q = qEl.value.trim(); pageNo = 1; load(); }, 350));
      const stEl = body.querySelector("[data-status]");
      stEl.value = statusFilter;
      stEl.addEventListener("change", () => { statusFilter = stEl.value; draw(); });
      body.querySelector("[data-create]").addEventListener("click", () => couponForm(null));
      body.querySelectorAll("[data-page]").forEach((btn) => btn.addEventListener("click", () => {
        pageNo += btn.getAttribute("data-page") === "next" ? 1 : -1;
        load();
      }));
      body.querySelectorAll("[data-toggle]").forEach((btn) =>
        btn.addEventListener("click", () => toggle(findCoupon(btn.getAttribute("data-toggle")), btn)));
      body.querySelectorAll("[data-edit]").forEach((btn) =>
        btn.addEventListener("click", () => couponForm(findCoupon(btn.getAttribute("data-edit")))));
      body.querySelectorAll("[data-delete]").forEach((btn) =>
        btn.addEventListener("click", () => deleteCoupon(findCoupon(btn.getAttribute("data-delete")), btn)));
    }

    function couponForm(existing) {
      const c = existing || {};
      const isEdit = !!existing;
      document.querySelectorAll(".adm-modal-overlay").forEach((n) => n.remove());
      const overlay = document.createElement("div");
      overlay.className = "adm-modal-overlay";
      const scope = c.scope || "product";
      const kind = (c.kind || c.type || (Number(c.percent) > 0 ? "percent" : "flat")).toLowerCase();
      overlay.innerHTML = `<div class="adm-modal" role="dialog" aria-modal="true"
          aria-label="${esc(isEdit ? L("Edit coupon", "কুপন সম্পাদনা") : L("Create coupon", "কুপন তৈরি করুন"))}">
        <h3>${esc(isEdit ? L("Edit coupon", "কুপন সম্পাদনা") : L("Create coupon", "কুপন তৈরি করুন"))}</h3>
        <div style="display:grid;gap:12px">
          <label>${esc(L("Code", "কোড"))} *
            <input class="adm-input" type="text" data-f="code" value="${esc(c.code || "")}" ${isEdit ? "disabled" : ""} style="width:100%"></label>
          <label>${esc(L("Scope", "স্কোপ"))}
            <select class="adm-select" data-f="scope" style="width:100%">
              <option value="product" ${scope === "product" ? "selected" : ""}>${esc(L("Product", "প্রোডাক্ট"))}</option>
              <option value="store" ${scope === "store" ? "selected" : ""}>${esc(L("Store", "স্টোর"))}</option>
              <option value="sitewide" ${scope === "sitewide" ? "selected" : ""}>${esc(L("Sitewide (platform) — OFF by owner decision", "সাইটজুড়ে (প্ল্যাটফর্ম) — মালিকের সিদ্ধান্তে বন্ধ"))}</option>
            </select></label>
          <div class="adm-banner" role="alert" data-sitewide-warn hidden><p>${esc(L(
            "Warning: sitewide/platform coupons are OFF by the owner's decision. Only continue if the owner has explicitly decided to turn them back on.",
            "সতর্কবার্তা: মালিকের সিদ্ধান্তে সাইটজুড়ে/প্ল্যাটফর্ম কুপন বন্ধ আছে। মালিক স্পষ্টভাবে আবার চালু করার সিদ্ধান্ত দিলেই কেবল এগিয়ে যান।"))}</p></div>
          <label data-product-wrap>${esc(L("Product ID", "প্রোডাক্ট আইডি"))}
            <input class="adm-input" type="text" data-f="product_id" value="${esc(c.product_id || "")}" style="width:100%"></label>
          <label data-store-wrap>${esc(L("Store ID", "স্টোর আইডি"))}
            <input class="adm-input" type="text" data-f="store_id" value="${esc(c.store_id || "")}" style="width:100%"></label>
          <label>${esc(L("Kind", "ধরন"))}
            <select class="adm-select" data-f="kind" style="width:100%">
              <option value="percent" ${kind === "percent" ? "selected" : ""}>${esc(L("Percent off", "শতাংশ ছাড়"))}</option>
              <option value="flat" ${kind === "flat" ? "selected" : ""}>${esc(L("Flat amount off (৳)", "নির্দিষ্ট পরিমাণ ছাড় (৳)"))}</option>
            </select></label>
          <label>${esc(L("Percent off", "শতাংশ ছাড়"))}
            <input class="adm-input" type="number" min="0" max="100" step="0.01" data-f="percent" value="${esc(c.percent ?? "")}" style="width:100%"></label>
          <label>${esc(L("Flat amount off (৳)", "নির্দিষ্ট পরিমাণ ছাড় (৳)"))}
            <input class="adm-input" type="number" min="0" step="1" data-f="off" value="${esc(c.off ?? c.amount ?? "")}" style="width:100%"></label>
          <label>${esc(L("Minimum spend (৳)", "সর্বনিম্ন কেনাকাটা (৳)"))}
            <input class="adm-input" type="number" min="0" step="1" data-f="min_spend" value="${esc(c.min_spend ?? 0)}" style="width:100%"></label>
          <label>${esc(L("Max discount (৳, 0 = no cap)", "সর্বোচ্চ ছাড় (৳, ০ = সীমা নেই)"))}
            <input class="adm-input" type="number" min="0" step="1" data-f="max_discount" value="${esc(c.max_discount ?? 0)}" style="width:100%"></label>
          <label>${esc(L("Expires at (optional)", "মেয়াদ শেষ (ঐচ্ছিক)"))}
            <input class="adm-input" type="date" data-f="expires_at" value="${esc(String(c.expires_at || c.expiry || "").slice(0, 10))}" style="width:100%"></label>
          <label style="display:flex;gap:8px;align-items:center">
            <input type="checkbox" data-f="active" ${!isEdit || isActive(c) ? "checked" : ""}>
            ${esc(L("Active", "সক্রিয়"))}</label>
          <p class="adm-error" data-err hidden></p>
          <div class="adm-actions">
            <button type="button" class="adm-btn adm-btn-ghost" data-cancel>${esc(L("Cancel", "বাতিল"))}</button>
            <button type="button" class="adm-btn adm-btn-primary" data-save>${esc(isEdit ? L("Save coupon", "কুপন সংরক্ষণ করুন") : L("Create coupon", "কুপন তৈরি করুন"))}</button>
          </div>
        </div></div>`;
      document.body.appendChild(overlay);
      const close = () => { overlay.remove(); document.removeEventListener("keydown", onKey); };
      const onKey = (e) => { if (e.key === "Escape") close(); };
      document.addEventListener("keydown", onKey);
      overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
      overlay.querySelector("[data-cancel]").addEventListener("click", close);
      const scopeEl = overlay.querySelector('[data-f="scope"]');
      const syncScope = () => {
        overlay.querySelector("[data-sitewide-warn]").hidden = scopeEl.value !== "sitewide";
        overlay.querySelector("[data-product-wrap]").hidden = scopeEl.value !== "product";
        overlay.querySelector("[data-store-wrap]").hidden = scopeEl.value !== "store";
      };
      scopeEl.addEventListener("change", syncScope);
      syncScope();
      overlay.querySelector("[data-save]").addEventListener("click", async (ev) => {
        const btn = ev.currentTarget;
        const val = (name) => overlay.querySelector(`[data-f="${name}"]`).value.trim();
        const errEl = overlay.querySelector("[data-err]");
        const fail = (msg) => { errEl.hidden = false; errEl.textContent = msg; };
        const code = val("code");
        const scopeVal = scopeEl.value;
        const kindVal = val("kind");
        const percent = Number(val("percent") || 0);
        const off = Number(val("off") || 0);
        if (!isEdit && !code) return fail(L("A coupon code is required.", "কুপন কোড আবশ্যক।"));
        if (scopeVal === "product" && !val("product_id"))
          return fail(L("Product scope needs a product ID.", "প্রোডাক্ট স্কোপে প্রোডাক্ট আইডি লাগবে।"));
        if (scopeVal === "store" && !val("store_id"))
          return fail(L("Store scope needs a store ID.", "স্টোর স্কোপে স্টোর আইডি লাগবে।"));
        if (kindVal === "percent" && !(percent > 0 && percent <= 100))
          return fail(L("Percent must be between 1 and 100.", "শতাংশ ১ থেকে ১০০-এর মধ্যে হতে হবে।"));
        if (kindVal === "flat" && !(off > 0))
          return fail(L("Flat amount must be more than 0.", "নির্দিষ্ট পরিমাণ ০-এর বেশি হতে হবে।"));
        if (scopeVal === "sitewide") {
          const ok = await A().confirmDialog({
            title: L("Sitewide coupon — owner decision required", "সাইটজুড়ে কুপন — মালিকের সিদ্ধান্ত প্রয়োজন"),
            body: L("Platform coupons are OFF by the owner's decision. Continue only if the owner has explicitly decided to turn them back on.",
              "মালিকের সিদ্ধান্তে প্ল্যাটফর্ম কুপন বন্ধ আছে। মালিক স্পষ্টভাবে আবার চালু করার সিদ্ধান্ত দিলেই কেবল এগিয়ে যান।"),
            confirmLabel: L("Owner approved — continue", "মালিক অনুমোদন দিয়েছেন — এগিয়ে যান"), danger: true,
          });
          if (!ok) return;
        }
        const payload = {
          scope: scopeVal, kind: kindVal,
          percent: kindVal === "percent" ? percent : 0,
          off: kindVal === "flat" ? off : 0,
          min_spend: Number(val("min_spend") || 0),
          max_discount: Number(val("max_discount") || 0),
          active: overlay.querySelector('[data-f="active"]').checked,
          ...(scopeVal === "product" ? { product_id: val("product_id") } : {}),
          ...(scopeVal === "store" ? { store_id: val("store_id") } : {}),
          ...(val("expires_at") ? { expires_at: val("expires_at") } : {}),
        };
        btn.disabled = true;
        try {
          if (isEdit) {
            await A().api(`/api/v1/admin/coupons/${encodeURIComponent(c.id ?? c.code)}`,
              { method: "PATCH", body: payload });
            toastOk(L("Coupon saved.", "কুপন সংরক্ষিত হয়েছে।"));
          } else {
            await A().api("/api/v1/admin/coupons", { method: "POST", body: { code, ...payload } });
            toastOk(L("Coupon created.", "কুপন তৈরি হয়েছে।"));
          }
          close(); await load();
        } catch (err) { btn.disabled = false; fail(err.message || L("Could not save the coupon.", "কুপন সংরক্ষণ করা যায়নি।")); }
      });
      overlay.querySelector('[data-f="code"]').focus();
    }

    async function toggle(c, btn) {
      if (!c) return;
      const nowActive = isActive(c);
      if (!nowActive && c.scope === "sitewide") {
        const okSite = await A().confirmDialog({
          title: L("Reactivate a sitewide coupon?", "সাইটজুড়ে কুপন আবার চালু করবেন?"),
          body: L("Platform coupons are OFF by the owner's decision. Continue only if the owner has explicitly decided to turn them back on.",
            "মালিকের সিদ্ধান্তে প্ল্যাটফর্ম কুপন বন্ধ আছে। মালিক স্পষ্টভাবে আবার চালু করার সিদ্ধান্ত দিলেই কেবল এগিয়ে যান।"),
          confirmLabel: L("Owner approved — continue", "মালিক অনুমোদন দিয়েছেন — এগিয়ে যান"), danger: true,
        });
        if (!okSite) return;
      }
      const ok = await A().confirmDialog({
        title: nowActive ? L("Deactivate this coupon?", "এই কুপন নিষ্ক্রিয় করবেন?")
                         : L("Activate this coupon?", "এই কুপন সক্রিয় করবেন?"),
        body: nowActive
          ? L(`Coupon ${c.code} will stop working for new orders immediately. Orders already placed keep their discount.`,
              `${c.code} কুপনটি নতুন অর্ডারের জন্য এখনই বন্ধ হয়ে যাবে। আগের অর্ডারের ছাড় থাকবে।`)
          : L(`Coupon ${c.code} will start working for new orders again, if it has not expired.`,
              `${c.code} কুপনটি মেয়াদ শেষ না হয়ে থাকলে নতুন অর্ডারে আবার কাজ করবে।`),
        confirmLabel: nowActive ? L("Deactivate", "নিষ্ক্রিয় করুন") : L("Activate", "সক্রিয় করুন"),
        danger: nowActive,
      });
      if (!ok) return;
      btn.disabled = true;
      try {
        await A().api(`/api/v1/admin/coupons/${encodeURIComponent(c.id ?? c.code)}`,
          { method: "PATCH", body: { active: !nowActive } });
        toastOk(nowActive ? L("Coupon deactivated.", "কুপন নিষ্ক্রিয় করা হয়েছে।")
                          : L("Coupon activated.", "কুপন সক্রিয় করা হয়েছে।"));
        await load();
      } catch (err) { btn.disabled = false; toastErr(err); }
    }

    async function deleteCoupon(c, btn) {
      if (!c) return;
      const ok = await A().confirmDialog({
        title: L("Delete this coupon?", "এই কুপন মুছে ফেলবেন?"),
        body: L(`Coupon ${c.code} will be deleted permanently. Orders already placed keep their discount. Deactivating is the reversible option.`,
          `${c.code} কুপনটি স্থায়ীভাবে মুছে যাবে। আগের অর্ডারের ছাড় থাকবে। নিষ্ক্রিয় করা ফিরিয়ে আনার মতো বিকল্প।`),
        confirmLabel: L("Delete permanently", "স্থায়ীভাবে মুছুন"), danger: true,
      });
      if (!ok) return;
      btn.disabled = true;
      try {
        await A().api(`/api/v1/admin/coupons/${encodeURIComponent(c.id ?? c.code)}`, { method: "DELETE" });
        toastOk(L("Coupon deleted.", "কুপন মুছে ফেলা হয়েছে।"));
        await load();
      } catch (err) { btn.disabled = false; toastErr(err); }
    }
    await load();
  }

  /* ---------------- Ads: hero carousel campaigns (live backend) ---------------- */
  async function renderAds(root) {
    root.innerHTML = `<div class="adm-page"></div>`;
    const page = root.firstElementChild;
    header(page, L("Advertisement Management — Hero Carousel", "বিজ্ঞাপন ব্যবস্থাপনা — হিরো ক্যারোসেল"),
      L("Advertiser campaigns (e.g. bKash) shown as slides in the homepage hero carousel, Daraz/Amazon/AliExpress style. Active + in-schedule ads replace the default slides; with none live, the default hero shows.",
        "হোমপেজ হিরো ক্যারোসেলে স্লাইড হিসেবে দেখানো বিজ্ঞাপনদাতার ক্যাম্পেইন (যেমন বিকাশ), দারাজ/অ্যামাজন/আলিএক্সপ্রেস ধাঁচে। সক্রিয় ও সময়সূচির মধ্যে থাকা বিজ্ঞাপন ডিফল্ট স্লাইডের জায়গা নেয়; কোনোটা লাইভ না থাকলে ডিফল্ট হিরো দেখায়।"));
    const body = document.createElement("div"); page.appendChild(body);
    let ads = [], editing = null;

    const toLocal = (ts) => {
      if (!ts) return "";
      const d = new Date(ts * 1000), p = (n) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
    };
    const fromLocal = (v) => v ? Math.floor(new Date(v).getTime() / 1000) : null;
    const stateOf = (a) => {
      const t = Math.floor(Date.now() / 1000);
      if (a.status === "paused") return ["paused", L("Paused", "বিরত")];
      if (a.status === "draft") return ["draft", L("Draft", "ড্রাফট")];
      if (a.starts_at && a.starts_at > t) return ["pending", L("Scheduled", "সময়সূচিতে আছে")];
      if (a.ends_at && a.ends_at < t) return ["expired", L("Ended", "শেষ")];
      return ["live", L("Live now", "এখন লাইভ")];
    };

    async function load() {
      body.innerHTML = ""; mount(body, A().skeleton());
      try {
        const resp = unwrap(await A().api("/api/v1/admin/ads"));
        ads = Array.isArray(resp) ? resp : (resp?.items || []);
        draw();
      } catch (err) { showError(body, err, load); }
    }

    function previewHtml(a) {
      const img = a.image_url
        ? `<img src="${esc(a.image_url)}" alt="" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover">` : "";
      return `<div style="position:relative;border-radius:14px;overflow:hidden;background:#FFF3EC;min-height:150px;border:1px solid var(--line)">
        ${img}
        <div style="position:relative;padding:18px;max-width:62%">
          ${a.chip ? `<span style="display:inline-block;background:#fff;border-radius:999px;padding:3px 10px;font-size:11px;font-weight:700">${esc(a.chip)}</span>` : ""}
          <div style="font-size:22px;font-weight:800;line-height:1.15;margin:8px 0 4px;color:#19191F">${esc(a.title || L("Your headline", "আপনার হেডলাইন"))}</div>
          <div style="font-size:13px;color:#444">${esc(a.subtitle || "")}</div>
          ${a.cta_label ? `<span style="display:inline-block;margin-top:10px;background:#F45116;color:#fff;border-radius:999px;padding:7px 16px;font-size:13px;font-weight:700">${esc(a.cta_label)} →</span>` : ""}
        </div>
        <span style="position:absolute;top:10px;right:10px;background:rgba(25,25,31,.75);color:#fff;border-radius:6px;padding:2px 8px;font-size:11px">${esc(L("Sponsored", "স্পন্সরড"))} · ${esc(a.advertiser || "")}</span>
      </div>`;
    }

    function formHtml(a) {
      const v = (k) => esc(a?.[k] || "");
      const field = (name, en, bn, attrs = "") =>
        `<label class="adm-field"><span class="adm-label">${esc(L(en, bn))}</span>
         <input class="adm-input" name="${name}" value="${v(name)}" ${attrs}></label>`;
      return `<form data-ad-form>
        <div class="adm-form-grid">
          ${field("advertiser", "Advertiser * (e.g. bKash)", "বিজ্ঞাপনদাতা * (যেমন বিকাশ)", "required maxlength=120")}
          ${field("campaign_name", "Campaign name", "ক্যাম্পেইনের নাম", "maxlength=200")}
          ${field("chip", "Badge (EN)", "ব্যাজ (EN)", "maxlength=80")}
          ${field("chip_bn", "Badge (BN)", "ব্যাজ (BN)", "maxlength=80")}
          ${field("title", "Headline (EN) *", "হেডলাইন (EN) *", "required maxlength=200")}
          ${field("title_bn", "Headline (BN)", "হেডলাইন (BN)", "maxlength=200")}
          ${field("subtitle", "Subtitle (EN)", "সাবটাইটেল (EN)", "maxlength=400")}
          ${field("subtitle_bn", "Subtitle (BN)", "সাবটাইটেল (BN)", "maxlength=400")}
          ${field("cta_label", "Button text (EN)", "বাটনের লেখা (EN)", "maxlength=80")}
          ${field("cta_label_bn", "Button text (BN)", "বাটনের লেখা (BN)", "maxlength=80")}
          ${field("link_url", "Link (https://… or /path)", "লিংক (https://… বা /path)", "maxlength=2048 placeholder='https://www.bkash.com'")}
          <label class="adm-field"><span class="adm-label">${esc(L("Status", "স্ট্যাটাস"))}</span>
            <select class="adm-select" name="status">
              ${[["draft", L("Draft", "ড্রাফট")], ["active", L("Active", "সক্রিয়")], ["paused", L("Paused", "বিরত")]]
                .map(([s, t]) => `<option value="${s}" ${(a?.status || "draft") === s ? "selected" : ""}>${esc(t)}</option>`).join("")}
            </select></label>
          <label class="adm-field"><span class="adm-label">${esc(L("Starts (blank = now)", "শুরু (খালি = এখনই)"))}</span>
            <input class="adm-input" type="datetime-local" name="starts_at" value="${toLocal(a?.starts_at)}"></label>
          <label class="adm-field"><span class="adm-label">${esc(L("Ends (blank = no end)", "শেষ (খালি = শেষ নেই)"))}</span>
            <input class="adm-input" type="datetime-local" name="ends_at" value="${toLocal(a?.ends_at)}"></label>
          <label class="adm-field"><span class="adm-label">${esc(L("Position (0 = first slide)", "অবস্থান (0 = প্রথম স্লাইড)"))}</span>
            <input class="adm-input" type="number" name="position" min="0" max="999" value="${a?.position ?? ads.length}"></label>
          <label class="adm-field"><span class="adm-label">${esc(L("Slide image (jpg/png/webp, max 5 MB)", "স্লাইডের ছবি (jpg/png/webp, সর্বোচ্চ 5 MB)"))}</span>
            <input class="adm-input" type="file" name="image_file" accept="image/jpeg,image/png,image/webp">
            <input type="hidden" name="image_url" value="${v("image_url")}">
            <span class="adm-help">${esc(L("Wide image works best; headline text sits on the left.", "চওড়া ছবি সবচেয়ে ভালো; হেডলাইন বাম দিকে থাকে।"))}</span></label>
        </div>
        <div data-preview style="margin:14px 0">${previewHtml(a || {})}</div>
        <div class="adm-actions">
          <button type="submit" class="adm-btn adm-btn-primary">${esc(editing ? L("Save changes", "পরিবর্তন সংরক্ষণ") : L("Create campaign", "ক্যাম্পেইন তৈরি"))}</button>
          ${editing ? `<button type="button" class="adm-btn" data-cancel>${esc(L("Cancel edit", "সম্পাদনা বাতিল"))}</button>` : ""}
        </div>
      </form>`;
    }

    function draw() {
      const live = ads.filter((a) => stateOf(a)[0] === "live");
      const imp = ads.reduce((s, a) => s + (a.impressions || 0), 0);
      const clk = ads.reduce((s, a) => s + (a.clicks || 0), 0);
      const ctr = imp ? (clk * 100 / imp).toFixed(2) : "0.00";
      body.innerHTML = `
        <div class="adm-kpi-row">
          <div class="adm-kpi"><div><div class="adm-kpi-label">${esc(L("Campaigns", "ক্যাম্পেইন"))}</div><div class="adm-kpi-value">${esc(A().fmtNum(ads.length))}</div></div></div>
          <div class="adm-kpi"><div><div class="adm-kpi-label">${esc(L("Live in hero now", "এখন হিরোতে লাইভ"))}</div><div class="adm-kpi-value">${esc(A().fmtNum(live.length))}</div></div></div>
          <div class="adm-kpi"><div><div class="adm-kpi-label">${esc(L("Impressions", "ইমপ্রেশন"))}</div><div class="adm-kpi-value">${esc(A().fmtNum(imp))}</div></div></div>
          <div class="adm-kpi"><div><div class="adm-kpi-label">${esc(L("Clicks · CTR", "ক্লিক · CTR"))}</div><div class="adm-kpi-value">${esc(A().fmtNum(clk))} · ${esc(ctr)}%</div></div></div>
        </div>
        <section class="adm-panel"><div class="adm-panel-body">
          <h3>${esc(editing ? L("Edit campaign", "ক্যাম্পেইন সম্পাদনা") : L("New hero campaign", "নতুন হিরো ক্যাম্পেইন"))}</h3>
          ${formHtml(editing)}
        </div></section>
        <section class="adm-panel"><div class="adm-panel-body">
          <h3>${esc(L("All campaigns (hero order)", "সব ক্যাম্পেইন (হিরোর ক্রমে)"))}</h3>
          ${ads.length ? `<div class="adm-table-wrap"><table class="adm-table"><thead><tr>
            <th>#</th><th>${esc(L("Advertiser / campaign", "বিজ্ঞাপনদাতা / ক্যাম্পেইন"))}</th>
            <th>${esc(L("Headline", "হেডলাইন"))}</th><th>${esc(L("Schedule", "সময়সূচি"))}</th>
            <th class="adm-num">${esc(L("Impr.", "ইমপ্রে."))}</th><th class="adm-num">${esc(L("Clicks", "ক্লিক"))}</th>
            <th class="adm-num">CTR</th><th>${esc(L("State", "অবস্থা"))}</th><th>${esc(L("Actions", "অ্যাকশন"))}</th>
            </tr></thead><tbody>
            ${ads.map((a, i) => { const [key, label] = stateOf(a); return `<tr>
              <td>${esc(A().fmtNum(a.position))}</td>
              <td><strong>${esc(a.advertiser)}</strong>${a.campaign_name ? `<br><span class="adm-muted">${esc(a.campaign_name)}</span>` : ""}</td>
              <td>${esc(a.title)}${a.link_url ? `<br><span class="adm-muted">${esc(a.link_url)}</span>` : ""}</td>
              <td>${a.starts_at ? esc(A().fmtDate(new Date(a.starts_at * 1000).toISOString())) : esc(L("Now", "এখন"))} → ${a.ends_at ? esc(A().fmtDate(new Date(a.ends_at * 1000).toISOString())) : esc(L("No end", "শেষ নেই"))}</td>
              <td class="adm-num">${esc(A().fmtNum(a.impressions || 0))}</td>
              <td class="adm-num">${esc(A().fmtNum(a.clicks || 0))}</td>
              <td class="adm-num">${esc((a.ctr_percent ?? (a.impressions ? a.clicks * 100 / a.impressions : 0)).toFixed(2))}%</td>
              <td>${A().badge(key)} <span class="adm-muted">${esc(label)}</span></td>
              <td><div class="adm-actions">
                <button type="button" class="adm-btn adm-btn-ghost" data-up="${i}" ${i === 0 ? "disabled" : ""} aria-label="Move up"><svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20V5M6 11l6-6 6 6"/></svg></button>
                <button type="button" class="adm-btn adm-btn-ghost" data-down="${i}" ${i === ads.length - 1 ? "disabled" : ""} aria-label="Move down"><svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v15M6 13l6 6 6-6"/></svg></button>
                <button type="button" class="adm-btn adm-btn-ghost" data-edit="${esc(a.id)}">${esc(L("Edit", "সম্পাদনা"))}</button>
                <button type="button" class="adm-btn ${a.status === "active" ? "adm-btn-danger" : "adm-btn-primary"}" data-toggle="${esc(a.id)}">${esc(a.status === "active" ? L("Pause", "বিরত") : L("Activate", "সক্রিয়"))}</button>
                <button type="button" class="adm-btn adm-btn-danger" data-delete="${esc(a.id)}">${esc(L("Delete", "মুছুন"))}</button>
              </div></td></tr>`; }).join("")}
            </tbody></table></div>`
          : `<p class="adm-muted">${esc(L("No campaigns yet — the default hero slides are showing. Create one above (e.g. advertiser bKash), set it Active, and it appears in the hero carousel.", "এখনো কোনো ক্যাম্পেইন নেই — ডিফল্ট হিরো স্লাইড দেখাচ্ছে। উপরে একটি তৈরি করুন (যেমন বিজ্ঞাপনদাতা বিকাশ), সক্রিয় করুন, হিরো ক্যারোসেলে দেখা যাবে।"))}</p>`}
        </div></section>`;
      wire();
    }

    async function uploadImage(file) {
      const form = new FormData(); form.append("image", file);
      const token = localStorage.getItem("nook-token");
      const res = await fetch("/api/v1/admin/ads/image", {
        method: "POST", body: form,
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.error?.message || `Upload failed (${res.status})`);
      return json.data.url;
    }

    function wire() {
      const form = body.querySelector("[data-ad-form]");
      const refreshPreview = () => {
        const fd = new FormData(form), o = {};
        for (const k of ["advertiser", "chip", "title", "subtitle", "cta_label", "image_url"]) o[k] = fd.get(k) || "";
        const file = form.querySelector("[name=image_file]").files[0];
        if (file) o.image_url = URL.createObjectURL(file);
        form.querySelector("[data-preview]").innerHTML = previewHtml(o);
      };
      form.addEventListener("input", refreshPreview);
      form.querySelector("[data-cancel]")?.addEventListener("click", () => { editing = null; draw(); });
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const btn = form.querySelector("[type=submit]"); btn.disabled = true;
        try {
          const fd = new FormData(form);
          let imageUrl = fd.get("image_url") || "";
          const file = form.querySelector("[name=image_file]").files[0];
          if (file) imageUrl = await uploadImage(file);
          const payload = {
            advertiser: fd.get("advertiser"), campaign_name: fd.get("campaign_name"),
            chip: fd.get("chip"), chip_bn: fd.get("chip_bn"),
            title: fd.get("title"), title_bn: fd.get("title_bn"),
            subtitle: fd.get("subtitle"), subtitle_bn: fd.get("subtitle_bn"),
            cta_label: fd.get("cta_label"), cta_label_bn: fd.get("cta_label_bn"),
            link_url: fd.get("link_url"), image_url: imageUrl,
            status: fd.get("status"), position: Number(fd.get("position") || 0),
            starts_at: fromLocal(fd.get("starts_at")), ends_at: fromLocal(fd.get("ends_at")),
          };
          if (editing) await A().api(`/api/v1/admin/ads/${encodeURIComponent(editing.id)}`, { method: "PATCH", body: payload });
          else await A().api("/api/v1/admin/ads", { method: "POST", body: payload });
          toastOk(L("Campaign saved.", "ক্যাম্পেইন সংরক্ষিত হয়েছে।"));
          editing = null; await load();
        } catch (err) { btn.disabled = false; toastErr(err); }
      });
      const swap = async (i, j) => {
        const a = ads[i], b = ads[j];
        try {
          await A().api(`/api/v1/admin/ads/${encodeURIComponent(a.id)}`, { method: "PATCH", body: { position: b.position } });
          await A().api(`/api/v1/admin/ads/${encodeURIComponent(b.id)}`, { method: "PATCH", body: { position: a.position === b.position ? a.position + (j > i ? 1 : -1) : a.position } });
          await load();
        } catch (err) { toastErr(err); }
      };
      body.querySelectorAll("[data-up]").forEach((b) => b.addEventListener("click", () => swap(Number(b.dataset.up), Number(b.dataset.up) - 1)));
      body.querySelectorAll("[data-down]").forEach((b) => b.addEventListener("click", () => swap(Number(b.dataset.down), Number(b.dataset.down) + 1)));
      body.querySelectorAll("[data-edit]").forEach((b) => b.addEventListener("click", () => {
        editing = ads.find((a) => a.id === b.dataset.edit) || null; draw();
        body.scrollIntoView({ behavior: "smooth" });
      }));
      body.querySelectorAll("[data-toggle]").forEach((b) => b.addEventListener("click", async () => {
        const a = ads.find((x) => x.id === b.dataset.toggle); if (!a) return;
        b.disabled = true;
        try {
          await A().api(`/api/v1/admin/ads/${encodeURIComponent(a.id)}`,
            { method: "PATCH", body: { status: a.status === "active" ? "paused" : "active" } });
          await load();
        } catch (err) { b.disabled = false; toastErr(err); }
      }));
      body.querySelectorAll("[data-delete]").forEach((b) => b.addEventListener("click", async () => {
        const a = ads.find((x) => x.id === b.dataset.delete); if (!a) return;
        const ok = await A().confirmDialog({
          title: L("Delete campaign?", "ক্যাম্পেইন মুছবেন?"),
          body: L(`“${a.advertiser} — ${a.title}” and its impression/click counts will be deleted.`,
                  `“${a.advertiser} — ${a.title}” ও এর ইমপ্রেশন/ক্লিক সংখ্যা মুছে যাবে।`),
          confirmLabel: L("Delete", "মুছুন"), danger: true,
        });
        if (!ok) return;
        try {
          await A().api(`/api/v1/admin/ads/${encodeURIComponent(a.id)}`, { method: "DELETE" });
          toastOk(L("Campaign deleted.", "ক্যাম্পেইন মুছে ফেলা হয়েছে।"));
          if (editing?.id === a.id) editing = null;
          await load();
        } catch (err) { toastErr(err); }
      }));
    }
    await load();
  }

  /* ---------------- Banners (honest gap + real placements) ---------------- */
  function renderBanners(root) {
    root.innerHTML = `<div class="adm-page"></div>`;
    const page = root.firstElementChild;
    header(page, L("Banner Management", "ব্যানার ব্যবস্থাপনা"),
      L("Hero carousel slides are managed in Advertisement Management. Other placements are still code-managed.",
        "হিরো ক্যারোসেল স্লাইড বিজ্ঞাপন ব্যবস্থাপনায় পরিচালিত হয়। অন্য প্লেসমেন্ট এখনো কোডে পরিচালিত।"));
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
