/* Nook Admin — Support & Settings.
   Honesty rules (verified against the codebase):
   - No ticket system: the support inbox IS contact_messages (contact.rs),
     statuses new|read|resolved. No assignment/priority/threading/replies.
   - Reviews have no moderation state (reviews table: rating/title/body);
     the only moderation action is delete-with-reason.
   - Notifications are system-generated per user; no templates, no mass-send.
   - Settings are read-only config; there is no editable settings backend.
   - Roles are exactly buyer/seller/admin — no granular RBAC.
   - No automated backup service is exposed; no fake trigger/restore. */
(function () {
  "use strict";
  const A = () => window.NookAdmin;
  const L = (en, bn) => A().L(en, bn);
  const esc = (v) => A().esc(v == null ? "" : String(v));
  const PER_PAGE = 20;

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
    if (Array.isArray(d)) return { items: d, total: d.length, page: 1, perPage: d.length || PER_PAGE };
    const items = d?.items || d?.results || d?.rows || [];
    return {
      items: Array.isArray(items) ? items : [],
      total: Number(d?.total ?? d?.count ?? items.length) || 0,
      page: Number(d?.page) || 1,
      perPage: Number(d?.per_page ?? d?.perPage) || PER_PAGE,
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
  function mountPagination(host, state, onPage) {
    const holder = document.createElement("div");
    holder.className = "adm-pagination";
    host.appendChild(holder);
    mount(holder, A().pagination({ page: state.page, perPage: state.perPage, total: state.total, onPage }));
    if (!holder.querySelector("button, a")) {
      const pages = Math.max(1, Math.ceil(state.total / state.perPage));
      holder.innerHTML = `<span class="adm-muted">${esc(L(`Page ${state.page} of ${pages} · ${state.total} total`,
        `পৃষ্ঠা ${state.page} / ${pages} · মোট ${state.total}`))}</span>`;
      const prev = document.createElement("button");
      prev.type = "button"; prev.className = "adm-btn adm-btn-ghost"; prev.textContent = L("Previous", "আগের");
      prev.disabled = state.page <= 1;
      prev.addEventListener("click", () => onPage(state.page - 1));
      const next = document.createElement("button");
      next.type = "button"; next.className = "adm-btn adm-btn-ghost"; next.textContent = L("Next", "পরের");
      next.disabled = state.page >= pages;
      next.addEventListener("click", () => onPage(state.page + 1));
      holder.append(prev, next);
    }
  }
  function gapList(items) {
    return `<ul>${items.map((s) => `<li>${esc(s)}</li>`).join("")}</ul>`;
  }
  const trunc = (s, n) => { s = String(s || ""); return s.length > n ? s.slice(0, n) + "…" : s; };

  /* ---------------- Support inbox (contact messages) ---------------- */
  const TOPIC_LABELS = {
    order: ["Order", "অর্ডার"], return: ["Return / refund", "রিটার্ন / রিফান্ড"],
    payment: ["Payment", "পেমেন্ট"], account: ["Account", "অ্যাকাউন্ট"],
    selling: ["Selling on Nook", "Nook-এ বিক্রি"], other: ["Other", "অন্যান্য"],
  };
  const topicLabel = (t) => { const v = TOPIC_LABELS[t]; return v ? L(v[0], v[1]) : (t || "—"); };

  async function renderTickets(root) {
    root.innerHTML = `<div class="adm-page"></div>`;
    const page = root.firstElementChild;
    header(page, L("Customer & Seller Support", "ক্রেতা ও সেলার সাপোর্ট"),
      L("Support inbox: messages from the public contact form. Nook has no ticket system yet — no assignment, priority, threading or in-system replies; reply by email from the message detail.",
        "সাপোর্ট ইনবক্স: পাবলিক কন্টাক্ট ফর্মের বার্তা। Nook-এ এখনো টিকিট ব্যবস্থা নেই — অ্যাসাইনমেন্ট, অগ্রাধিকার, থ্রেডিং বা সিস্টেমের ভেতরে উত্তর নেই; বার্তার বিস্তারিতে ইমেইলে উত্তর দিন।"));
    const disputeHost = document.createElement("div"); page.appendChild(disputeHost);
    const body = document.createElement("div"); page.appendChild(body);

    // Disputes summary (non-fatal if it fails).
    (async () => {
      try {
        const d = paged(await A().api(`/api/v1/admin/disputes?page=1&per_page=1`));
        disputeHost.innerHTML = `<section class="adm-panel"><div class="adm-grid">
          <div class="adm-kpi"><span class="adm-muted">${esc(L("Dispute cases (all)", "বিরোধের কেস (সব)"))}</span>
            <strong class="adm-num">${esc(A().fmtNum(d.total))}</strong></div>
          <div><p class="adm-muted">${esc(L("Order disputes and refunds are handled in Order Management, not in this inbox.",
            "অর্ডারের বিরোধ ও রিফান্ড অর্ডার ব্যবস্থাপনায় হয়, এই ইনবক্সে নয়।"))}</p>
            <div class="adm-actions"><button type="button" class="adm-btn" data-go-disputes>${esc(L("Open refunds & disputes", "রিফান্ড ও বিরোধ খুলুন"))}</button></div></div>
        </div></section>`;
        disputeHost.querySelector("[data-go-disputes]")
          .addEventListener("click", () => A().navigate("orders/refunds"));
      } catch { disputeHost.innerHTML = ""; }
    })();

    let status = "", pageNo = 1;
    async function load() {
      body.innerHTML = ""; mount(body, A().skeleton());
      try {
        const qs = new URLSearchParams({ limit: String(PER_PAGE), offset: String((pageNo - 1) * PER_PAGE) }); // backend: limit/offset only, page/per_page -> 400
        if (status) qs.set("status", status);
        const data = paged(await A().api(`/api/v1/admin/contact-messages?${qs}`));
        draw(data);
      } catch (err) { showError(body, err, load); }
    }
    function draw(data) {
      body.innerHTML = `<section class="adm-panel">
        <div class="adm-filterbar">
          <select class="adm-select" data-status aria-label="${esc(L("Filter by status", "স্ট্যাটাস অনুযায়ী ফিল্টার"))}">
            <option value="">${esc(L("All statuses", "সব স্ট্যাটাস"))}</option>
            <option value="new">${esc(L("New", "নতুন"))}</option>
            <option value="read">${esc(L("Read", "পড়া হয়েছে"))}</option>
            <option value="resolved">${esc(L("Resolved", "সমাধান হয়েছে"))}</option>
          </select>
          <span class="adm-muted">${esc(L(`${data.total} message(s)`, `${A().fmtNum(data.total)}টি বার্তা`))}</span>
        </div><div data-table></div><div data-pager></div></section>`;
      const sel = body.querySelector("[data-status]");
      sel.value = status;
      sel.addEventListener("change", () => { status = sel.value; pageNo = 1; load(); });
      const host = body.querySelector("[data-table]");
      if (!data.items.length) {
        mount(host, A().emptyState(status
          ? L("No messages with this status.", "এই স্ট্যাটাসে কোনো বার্তা নেই।")
          : L("No contact messages yet. When someone writes via the contact form, it appears here.",
              "এখনো কোনো কন্টাক্ট বার্তা নেই। কেউ কন্টাক্ট ফর্মে লিখলে এখানে আসবে।")));
      } else {
        host.innerHTML = `<div class="adm-table-wrap"><table class="adm-table"><thead><tr>
          <th>${esc(L("From", "প্রেরক"))}</th><th>${esc(L("Topic", "বিষয়"))}</th>
          <th>${esc(L("Order", "অর্ডার"))}</th><th>${esc(L("Message", "বার্তা"))}</th>
          <th>${esc(L("Status", "স্ট্যাটাস"))}</th><th>${esc(L("Date", "তারিখ"))}</th><th>${esc(L("Action", "অ্যাকশন"))}</th>
          </tr></thead><tbody>${data.items.map((m, i) => `<tr>
            <td><strong>${esc(m.name || "—")}</strong><br><span class="adm-muted">${esc(m.email || "")}</span></td>
            <td>${esc(topicLabel(m.topic))}</td>
            <td>${esc(m.order_number || "—")}</td>
            <td>${esc(trunc(m.message, 90))}</td>
            <td>${A().badge(m.status || "new")}</td>
            <td>${esc(m.created_at ? A().fmtDate(m.created_at) : "—")}</td>
            <td><div class="adm-actions"><button type="button" class="adm-btn" data-view="${i}">${esc(L("View", "দেখুন"))}</button></div></td>
          </tr>`).join("")}</tbody></table></div>`;
        host.querySelectorAll("[data-view]").forEach((b) =>
          b.addEventListener("click", () => openDrawer(data.items[Number(b.getAttribute("data-view"))])));
      }
      mountPagination(body.querySelector("[data-pager]"),
        { page: pageNo, perPage: PER_PAGE, total: data.total },
        (p) => { pageNo = p; load(); });
    }

    function openDrawer(m) {
      document.querySelectorAll(".adm-drawer-overlay").forEach((n) => n.remove());
      const overlay = document.createElement("div");
      overlay.className = "adm-drawer-overlay";
      overlay.innerHTML = `<aside class="adm-drawer" role="dialog" aria-modal="true"
          aria-label="${esc(L("Support message", "সাপোর্ট বার্তা"))}">
        <div class="adm-actions"><button type="button" class="adm-btn adm-btn-ghost" data-close>${esc(L("Close", "বন্ধ করুন"))}</button></div>
        <h3>${esc(m.name || "—")}</h3>
        <p class="adm-muted">${esc(m.email || "")} · ${esc(topicLabel(m.topic))}
          ${m.order_number ? `· ${esc(L("Order", "অর্ডার"))} ${esc(m.order_number)}` : ""}
          · ${esc(m.created_at ? A().fmtDate(m.created_at) : "")}</p>
        <p>${A().badge(m.status || "new")}</p>
        <div class="adm-panel"><p style="white-space:pre-wrap">${esc(m.message || "")}</p></div>
        <p class="adm-muted">${esc(L("There is no in-system reply. Answer from your own mailbox so the sender gets a real email.",
          "সিস্টেমের ভেতরে উত্তর দেওয়ার ব্যবস্থা নেই। নিজের মেইলবক্স থেকে উত্তর দিন যাতে প্রেরক আসল ইমেইল পান।"))}</p>
        <div class="adm-actions">
          ${m.email ? `<a class="adm-btn" href="mailto:${esc(m.email)}?subject=${encodeURIComponent("Re: Nook support — " + topicLabel(m.topic))}">${esc(L("Reply by email", "ইমেইলে উত্তর দিন"))}</a>` : ""}
          ${m.status === "new" ? `<button type="button" class="adm-btn" data-set="read">${esc(L("Mark read", "পড়া হয়েছে করুন"))}</button>` : ""}
          ${m.status !== "resolved" ? `<button type="button" class="adm-btn adm-btn-primary" data-set="resolved">${esc(L("Mark resolved", "সমাধান হয়েছে করুন"))}</button>` : ""}
        </div></aside>`;
      document.body.appendChild(overlay);
      const close = () => { overlay.remove(); document.removeEventListener("keydown", onKey); };
      const onKey = (e) => { if (e.key === "Escape") close(); };
      document.addEventListener("keydown", onKey);
      overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
      overlay.querySelector("[data-close]").addEventListener("click", close);
      overlay.querySelectorAll("[data-set]").forEach((btn) =>
        btn.addEventListener("click", async () => {
          const next = btn.getAttribute("data-set");
          if (next === "resolved") {
            const ok = await A().confirmDialog({
              title: L("Mark as resolved?", "সমাধান হয়েছে হিসেবে চিহ্নিত করবেন?"),
              body: L("Use this only after the sender has actually been answered. It can be filtered later, but there is no reopen action in this inbox.",
                "প্রেরককে আসলে উত্তর দেওয়ার পরই এটি ব্যবহার করুন। পরে ফিল্টার করা যাবে, কিন্তু এই ইনবক্সে আবার খোলার ব্যবস্থা নেই।"),
              confirmLabel: L("Mark resolved", "সমাধান হয়েছে করুন"), danger: false,
            });
            if (!ok) return;
          }
          btn.disabled = true;
          const old = btn.textContent; btn.textContent = L("Saving…", "সংরক্ষণ হচ্ছে…");
          try {
            await A().api(`/api/v1/admin/contact-messages/${encodeURIComponent(m.id)}`,
              { method: "PATCH", body: { status: next } });
            toastOk(next === "resolved" ? L("Message marked resolved.", "বার্তা সমাধান হয়েছে হিসেবে চিহ্নিত।")
                                         : L("Message marked read.", "বার্তা পড়া হয়েছে হিসেবে চিহ্নিত।"));
            close(); await load();
          } catch (err) { btn.disabled = false; btn.textContent = old; toastErr(err); }
        }));
    }
    await load();
  }

  /* ---------------- Review moderation ---------------- */
  async function renderReviews(root) {
    root.innerHTML = `<div class="adm-page"></div>`;
    const page = root.firstElementChild;
    header(page, L("Review & Rating Moderation", "রিভিউ ও রেটিং মডারেশন"),
      L("Real product reviews. Reviews have no approve/hide state in Nook today — the only moderation action is permanent deletion with a recorded reason.",
        "আসল প্রোডাক্ট রিভিউ। Nook-এ আজ রিভিউ অনুমোদন/লুকানোর অবস্থা নেই — একমাত্র মডারেশন অ্যাকশন কারণ লিখে স্থায়ীভাবে মুছে ফেলা।"));
    const body = document.createElement("div"); page.appendChild(body);
    let q = "", pageNo = 1;
    async function load() {
      body.innerHTML = `<section class="adm-panel">
        <div class="adm-filterbar"><input class="adm-input" type="search" data-q
          value="${esc(q)}" placeholder="${esc(L("Search product, reviewer or text…", "প্রোডাক্ট, রিভিউয়ার বা লেখা খুঁজুন…"))}"
          aria-label="${esc(L("Search reviews", "রিভিউ খুঁজুন"))}"></div>
        <div data-table></div><div data-pager></div></section>`;
      const input = body.querySelector("[data-q]");
      input.addEventListener("input", A().debounce(() => { q = input.value.trim(); pageNo = 1; load(); }, 350));
      const host = body.querySelector("[data-table]");
      mount(host, A().skeleton());
      try {
        const qs = new URLSearchParams({ page: String(pageNo), per_page: String(PER_PAGE) });
        if (q) qs.set("q", q);
        const data = paged(await A().api(`/api/v1/admin/reviews?${qs}`));
        if (!data.items.length) {
          host.innerHTML = "";
          mount(host, A().emptyState(q
            ? L("No reviews match this search.", "এই খোঁজে কোনো রিভিউ মিলছে না।")
            : L("No reviews yet.", "এখনো কোনো রিভিউ নেই।")));
        } else {
          host.innerHTML = `<div class="adm-table-wrap"><table class="adm-table"><thead><tr>
            <th>${esc(L("Product", "প্রোডাক্ট"))}</th><th>${esc(L("Reviewer", "রিভিউয়ার"))}</th>
            <th>${esc(L("Rating", "রেটিং"))}</th><th>${esc(L("Review", "রিভিউ"))}</th>
            <th>${esc(L("Date", "তারিখ"))}</th><th>${esc(L("Action", "অ্যাকশন"))}</th>
            </tr></thead><tbody>${data.items.map((r, i) => {
              const rating = Math.max(0, Math.min(5, Number(r.rating) || 0));
              const seeded = r.user_id === null || r.seeded === true;
              return `<tr>
              <td>${esc(r.product_name || r.product_title || r.product_id || "—")}</td>
              <td>${esc(r.reviewer_name || r.user_name || r.reviewer || "—")}
                ${seeded ? `<br><span class="adm-muted">${esc(L("Seeded/imported sample", "সিড/আমদানি করা নমুনা"))}</span>` : ""}</td>
              <td aria-label="${esc(L(`Rated ${rating} of 5`, `৫-এর মধ্যে ${rating}`))}">${"★".repeat(rating)}${"☆".repeat(5 - rating)} <span class="adm-num">${esc(A().fmtNum(rating))}</span></td>
              <td>${r.title ? `<strong>${esc(trunc(r.title, 80))}</strong><br>` : ""}<span class="adm-muted">${esc(trunc(r.body, 140))}</span></td>
              <td>${esc(r.created_at ? A().fmtDate(r.created_at) : "—")}</td>
              <td><div class="adm-actions"><button type="button" class="adm-btn adm-btn-danger" data-del="${i}">${esc(L("Delete", "মুছুন"))}</button></div></td>
            </tr>`; }).join("")}</tbody></table></div>`;
          host.querySelectorAll("[data-del]").forEach((b) =>
            b.addEventListener("click", () => deleteReview(data.items[Number(b.getAttribute("data-del"))])));
        }
        mountPagination(body.querySelector("[data-pager]"),
          { page: pageNo, perPage: PER_PAGE, total: data.total },
          (p) => { pageNo = p; load(); });
      } catch (err) { showError(body, err, load); }
    }
    function deleteReview(r) {
      document.querySelectorAll(".adm-modal-overlay").forEach((n) => n.remove());
      const overlay = document.createElement("div");
      overlay.className = "adm-modal-overlay";
      overlay.innerHTML = `<div class="adm-modal" role="dialog" aria-modal="true"
          aria-label="${esc(L("Delete review", "রিভিউ মুছুন"))}">
        <h3>${esc(L("Delete this review permanently?", "এই রিভিউ স্থায়ীভাবে মুছবেন?"))}</h3>
        <p class="adm-muted">${esc(L("There is no hide/undo. The product rating is recalculated without this review. A reason is required and recorded.",
          "লুকানো/ফিরিয়ে আনা যায় না। এই রিভিউ ছাড়াই প্রোডাক্ট রেটিং আবার হিসাব হবে। কারণ দেওয়া বাধ্যতামূলক এবং তা রেকর্ড থাকবে।"))}</p>
        <div class="adm-panel"><strong>${esc(r.title || L("(no title)", "(শিরোনাম নেই)"))}</strong>
          <p style="white-space:pre-wrap">${esc(r.body || "")}</p>
          <p class="adm-muted">${esc(r.reviewer_name || r.user_name || "")} · ${esc(r.product_name || r.product_title || r.product_id || "")}</p></div>
        <label>${esc(L("Reason for deletion (required)", "মুছে ফেলার কারণ (বাধ্যতামূলক)"))}
          <textarea class="adm-input" data-reason rows="3" placeholder="${esc(L("e.g. abusive language, spam, fake review…", "যেমন: অশালীন ভাষা, স্প্যাম, ভুয়া রিভিউ…"))}"></textarea></label>
        <p class="adm-error" data-err hidden></p>
        <div class="adm-actions">
          <button type="button" class="adm-btn adm-btn-ghost" data-cancel>${esc(L("Cancel", "বাতিল"))}</button>
          <button type="button" class="adm-btn adm-btn-danger" data-confirm>${esc(L("Delete permanently", "স্থায়ীভাবে মুছুন"))}</button>
        </div></div>`;
      document.body.appendChild(overlay);
      const close = () => { overlay.remove(); document.removeEventListener("keydown", onKey); };
      const onKey = (e) => { if (e.key === "Escape") close(); };
      document.addEventListener("keydown", onKey);
      overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
      overlay.querySelector("[data-cancel]").addEventListener("click", close);
      const reasonEl = overlay.querySelector("[data-reason]");
      reasonEl.focus();
      overlay.querySelector("[data-confirm]").addEventListener("click", async (ev) => {
        const reason = reasonEl.value.trim();
        const errEl = overlay.querySelector("[data-err]");
        if (!reason) {
          errEl.hidden = false;
          errEl.textContent = L("A reason is required before deleting.", "মুছার আগে কারণ দেওয়া বাধ্যতামূলক।");
          reasonEl.focus(); return;
        }
        const btn = ev.currentTarget;
        btn.disabled = true; const old = btn.textContent; btn.textContent = L("Deleting…", "মুছা হচ্ছে…");
        try {
          await A().api(`/api/v1/admin/reviews/${encodeURIComponent(r.id)}`,
            { method: "DELETE", body: { reason } });
          toastOk(L("Review deleted.", "রিভিউ মুছে ফেলা হয়েছে।"));
          close(); await load();
        } catch (err) { btn.disabled = false; btn.textContent = old; toastErr(err); }
      });
    }
    await load();
  }

  /* ---------------- Notifications ---------------- */
  async function renderNotifications(root) {
    root.innerHTML = `<div class="adm-page"></div>`;
    const page = root.firstElementChild;
    header(page, L("Notification Management", "নোটিফিকেশন ব্যবস্থাপনা"),
      L("Recent system notifications sent to users. There are no editable templates and no mass-send/broadcast in Nook today.",
        "ব্যবহারকারীদের পাঠানো সাম্প্রতিক সিস্টেম নোটিফিকেশন। Nook-এ আজ সম্পাদনাযোগ্য টেমপ্লেট বা মাস-সেন্ড/ব্রডকাস্ট নেই।"));
    const body = document.createElement("div"); page.appendChild(body);
    let pageNo = 1;
    async function load() {
      body.innerHTML = ""; mount(body, A().skeleton());
      try {
        const resp = unwrap(await A().api(
          `/api/v1/admin/notifications/recent?page=${pageNo}&per_page=${PER_PAGE}`));
        const data = paged(resp);
        const counts = (resp && typeof resp === "object" && !Array.isArray(resp))
          ? (resp.kind_counts || resp.counts_by_kind || null) : null;
        draw(data, counts);
      } catch (err) { showError(body, err, load); }
    }
    function draw(data, counts) {
      let countHtml = "";
      if (counts && typeof counts === "object") {
        countHtml = `<div class="adm-grid">${Object.entries(counts).map(([k, v]) =>
          `<div class="adm-kpi"><span class="adm-muted">${esc(A().statusLabel ? A().statusLabel(k) : k)}</span><strong class="adm-num">${esc(A().fmtNum(v))}</strong></div>`).join("")}</div>`;
      } else if (data.items.length) {
        const byKind = {};
        data.items.forEach((n) => { const k = n.kind || "—"; byKind[k] = (byKind[k] || 0) + 1; });
        countHtml = `<p class="adm-muted">${esc(L("Kinds on this page: ", "এই পৃষ্ঠায় ধরন: "))}${
          Object.entries(byKind).map(([k, v]) => `${esc(A().statusLabel ? A().statusLabel(k) : k)} (${esc(A().fmtNum(v))})`).join(" · ")}</p>`;
      }
      body.innerHTML = `<section class="adm-panel">${countHtml}<div data-table></div><div data-pager></div></section>
        <section class="adm-panel"><h3>${esc(L("What does not exist yet", "যা এখনো নেই"))}</h3>
        ${gapList([
          L("No notification templates to edit — wording is generated by backend events (orders, disputes, account).", "সম্পাদনার মতো নোটিফিকেশন টেমপ্লেট নেই — লেখা ব্যাকএন্ড ইভেন্ট (অর্ডার, বিরোধ, অ্যাকাউন্ট) থেকে তৈরি হয়।"),
          L("No mass-send or marketing broadcast, so there is no way to message all users from admin — deliberately, until preferences and consent exist.", "মাস-সেন্ড বা মার্কেটিং ব্রডকাস্ট নেই, তাই অ্যাডমিন থেকে সব ব্যবহারকারীকে বার্তা পাঠানোর উপায় নেই — পছন্দ ও সম্মতির ব্যবস্থা না আসা পর্যন্ত ইচ্ছাকৃতভাবেই।"),
          L("Notifications go only to the user involved in the event. Any future broadcast must respect user notification preferences and opt-outs before it ships.", "নোটিফিকেশন শুধু সংশ্লিষ্ট ব্যবহারকারীর কাছেই যায়। ভবিষ্যতের যেকোনো ব্রডকাস্ট চালুর আগে ব্যবহারকারীর নোটিফিকেশন পছন্দ ও অপ্ট-আউট মানতে হবে।"),
          L("No delivery analytics (push/email open rates) — this list is the in-app notification record.", "ডেলিভারি অ্যানালিটিক্স (পুশ/ইমেইল ওপেন রেট) নেই — এই তালিকা ইন-অ্যাপ নোটিফিকেশনের রেকর্ড।"),
        ])}</section>`;
      const host = body.querySelector("[data-table]");
      if (!data.items.length) {
        mount(host, A().emptyState(L("No notifications have been sent yet.", "এখনো কোনো নোটিফিকেশন পাঠানো হয়নি।")));
      } else {
        host.innerHTML = `<div class="adm-table-wrap"><table class="adm-table"><thead><tr>
          <th>${esc(L("Kind", "ধরন"))}</th><th>${esc(L("Notification", "নোটিফিকেশন"))}</th>
          <th>${esc(L("Recipient", "প্রাপক"))}</th><th>${esc(L("Read", "পড়া"))}</th><th>${esc(L("Date", "তারিখ"))}</th>
          </tr></thead><tbody>${data.items.map((n) => `<tr>
            <td>${A().badge(n.kind || "—")}</td>
            <td><strong>${esc(trunc(n.title, 80))}</strong><br><span class="adm-muted">${esc(trunc(n.body, 140))}</span></td>
            <td>${esc(n.user_name || n.recipient_name || n.user_email || n.email || n.user_id || "—")}</td>
            <td>${A().badge(n.read ? "read" : "unread")}</td>
            <td>${esc(n.created_at ? A().fmtDate(n.created_at) : "—")}</td>
          </tr>`).join("")}</tbody></table></div>`;
      }
      mountPagination(body.querySelector("[data-pager]"),
        { page: pageNo, perPage: PER_PAGE, total: data.total },
        (p) => { pageNo = p; load(); });
    }
    await load();
  }

  /* ---------------- Settings (read-only) ---------------- */
  async function fetchSettings() {
    return unwrap(await A().api("/api/v1/admin/settings"));
  }
  function scalarRows(obj, skip) {
    if (!obj || typeof obj !== "object") return [];
    return Object.entries(obj)
      .filter(([k, v]) => !skip.includes(k) && (v === null || ["string", "number", "boolean"].includes(typeof v)))
      .map(([k, v]) => [k, v]);
  }
  function fmtSetting(key, v) {
    if (v === null || v === undefined || v === "") return L("Not configured", "কনফিগার করা নেই");
    if (typeof v === "boolean") return v ? L("Yes", "হ্যাঁ") : L("No", "না");
    if (/percent|rate|commission/i.test(key) && typeof v === "number")
      return v <= 1 ? `${A().fmtNum(v * 100)}%` : `${A().fmtNum(v)}%`;
    if (/tk|amount|threshold|fee|price/i.test(key) && typeof v === "number") return A().fmtTk(v);
    return String(v);
  }

  async function renderSettings(root) {
    root.innerHTML = `<div class="adm-page"></div>`;
    const page = root.firstElementChild;
    header(page, L("Website & Platform Settings", "ওয়েবসাইট ও প্ল্যাটফর্ম সেটিংস"),
      L("Read-only view of live platform configuration. There is no editable settings backend yet, so there is deliberately no Save button.",
        "লাইভ প্ল্যাটফর্ম কনফিগারেশনের শুধু-পড়ার ভিউ। সম্পাদনাযোগ্য সেটিংস ব্যাকএন্ড এখনো নেই, তাই ইচ্ছাকৃতভাবেই কোনো সংরক্ষণ বাটন নেই।"));
    const body = document.createElement("div"); page.appendChild(body);
    async function load() {
      body.innerHTML = ""; mount(body, A().skeleton());
      try {
        const s = await fetchSettings();
        draw(s && typeof s === "object" ? s : {});
      } catch (err) { showError(body, err, load); }
    }
    function draw(s) {
      const commission = s.commission_rate ?? s.commission_percent ?? s.commission ?? s.seller_commission_rate;
      const currency = s.currency ?? s.currency_code;
      const gateway = s.payment_gateway ?? s.gateway ?? s.payment_provider;
      const known = [
        [L("Seller commission", "সেলার কমিশন"), commission != null ? fmtSetting("commission", commission) : L("Not reported by API", "API জানায়নি")],
        [L("Currency", "মুদ্রা"), currency || L("Not reported by API", "API জানায়নি")],
        [L("Payment gateway", "পেমেন্ট গেটওয়ে"), gateway || L("None connected — no live gateway is configured", "কোনোটিই সংযুক্ত নেই — লাইভ গেটওয়ে কনফিগার করা নেই")],
      ];
      const extra = scalarRows(s, ["commission_rate", "commission_percent", "commission",
        "seller_commission_rate", "currency", "currency_code", "payment_gateway", "gateway",
        "payment_provider", "backup"]);
      const gaps = Array.isArray(s.gaps) ? s.gaps.map(String) : [];
      body.innerHTML = `
        <section class="adm-panel"><h3>${esc(L("Live configuration (read-only)", "লাইভ কনফিগারেশন (শুধু পড়া যাবে)"))}</h3>
          <div class="adm-table-wrap"><table class="adm-table"><tbody>
          ${known.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join("")}
          ${extra.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(fmtSetting(k, v))}</td></tr>`).join("")}
          </tbody></table></div>
          ${extra.length ? "" : `<p class="adm-muted">${esc(L("The API returned no further settings.", "API আর কোনো সেটিংস দেয়নি।"))}</p>`}
        </section>
        <section class="adm-panel"><h3>${esc(L("Why nothing here is editable", "এখানে কিছু সম্পাদনা করা যায় না কেন"))}</h3>
          <div class="adm-banner" role="note"><p>${esc(L(
            "These values live in backend code/configuration. Changing commission, currency or payment settings affects every order and payout, so it must never be a casual form save: it needs a validated settings backend, confirmation, an audit entry with old/new values, and ideally a second approver. Until that exists, changes are made by a developer deploy — this page only reports the truth.",
            "এই মানগুলো ব্যাকএন্ড কোড/কনফিগারেশনে থাকে। কমিশন, মুদ্রা বা পেমেন্ট সেটিংস বদলালে প্রতিটি অর্ডার ও পেআউটে প্রভাব পড়ে, তাই এটি কখনোই সাধারণ ফর্ম সংরক্ষণ হতে পারে না: যাচাই করা সেটিংস ব্যাকএন্ড, নিশ্চিতকরণ, পুরনো/নতুন মানসহ অডিট এন্ট্রি এবং সম্ভব হলে দ্বিতীয় অনুমোদনকারী লাগবে। তা না আসা পর্যন্ত পরিবর্তন ডেভেলপার ডিপ্লয়ে হয় — এই পেজ শুধু সত্যটা জানায়।"))}</p></div>
          ${gapList(gaps.length ? gaps : [
            L("No editable platform-settings store or validation rules.", "সম্পাদনাযোগ্য প্ল্যাটফর্ম-সেটিংস স্টোর বা যাচাইয়ের নিয়ম নেই।"),
            L("No secrets are shown here, and none should ever be returned to the browser.", "এখানে কোনো গোপন তথ্য দেখানো হয় না, এবং ব্রাউজারে কখনোই পাঠানো উচিত নয়।"),
            L("Shipping, refund and retention rules are likewise code/config today, not admin-editable policy.", "শিপিং, রিফান্ড ও রিটেনশন নিয়মও আজ কোড/কনফিগ, অ্যাডমিন-সম্পাদনাযোগ্য নীতি নয়।"),
          ])}
        </section>`;
    }
    await load();
  }

  /* ---------------- Roles ---------------- */
  async function renderRoles(root) {
    root.innerHTML = `<div class="adm-page"></div>`;
    const page = root.firstElementChild;
    header(page, L("Admin Roles & Permissions", "অ্যাডমিন রোল ও অনুমতি"),
      L("Nook has exactly three roles today — buyer, seller, admin. There is one admin role with full access; granular permissions do not exist yet.",
        "Nook-এ আজ ঠিক তিনটি রোল আছে — ক্রেতা, সেলার, অ্যাডমিন। পূর্ণ অ্যাক্সেসসহ একটিই অ্যাডমিন রোল; সূক্ষ্ম অনুমতি এখনো নেই।"));
    const body = document.createElement("div"); page.appendChild(body);
    async function load() {
      body.innerHTML = ""; mount(body, A().skeleton());
      try {
        const data = paged(await A().api("/api/v1/admin/admins"));
        draw(data.items);
      } catch (err) { showError(body, err, load); }
    }
    function draw(admins) {
      body.innerHTML = `
        <section class="adm-panel"><h3>${esc(L("Admin accounts", "অ্যাডমিন অ্যাকাউন্ট"))}</h3>
        <div data-table></div></section>
        <section class="adm-panel"><h3>${esc(L("Role model — the truth today", "রোল মডেল — আজকের সত্য"))}</h3>
          <div class="adm-table-wrap"><table class="adm-table"><thead><tr>
            <th>${esc(L("Role", "রোল"))}</th><th>${esc(L("Can do", "কী করতে পারে"))}</th></tr></thead><tbody>
            <tr><td>${A().badge("buyer")}</td><td>${esc(L("Shop, order, review, open disputes.", "কেনাকাটা, অর্ডার, রিভিউ, বিরোধ খোলা।"))}</td></tr>
            <tr><td>${A().badge("seller")}</td><td>${esc(L("Run a store, list products, fulfil orders (after KYC).", "স্টোর চালানো, প্রোডাক্ট তালিকা, অর্ডার পূরণ (KYC-এর পর)।"))}</td></tr>
            <tr><td>${A().badge("admin")}</td><td>${esc(L("Everything in this dashboard. All admins are equal — no super-admin, no scoped roles.", "এই ড্যাশবোর্ডের সবকিছু। সব অ্যাডমিন সমান — সুপার-অ্যাডমিন নেই, সীমিত রোল নেই।"))}</td></tr>
          </tbody></table></div>
          <p class="adm-muted">${esc(L("Permissions are enforced on the server per role; hiding a button in this UI is never the security boundary.",
            "অনুমতি সার্ভারে রোল অনুযায়ী প্রয়োগ হয়; এই UI-তে বাটন লুকানো কখনোই নিরাপত্তার সীমানা নয়।"))}</p>
          <div class="adm-actions"><button type="button" class="adm-btn adm-btn-primary" data-go-users>
            ${esc(L("Change a user's role (User Management)", "ব্যবহারকারীর রোল বদলান (ব্যবহারকারী ব্যবস্থাপনা)"))}</button></div>
        </section>
        <section class="adm-panel"><h3>${esc(L("Least-privilege gaps", "সর্বনিম্ন-অধিকারের ঘাটতি"))}</h3>
          ${gapList([
            L("No granular permission matrix (e.g. support-only or finance-only admins).", "সূক্ষ্ম অনুমতির ম্যাট্রিক্স নেই (যেমন শুধু-সাপোর্ট বা শুধু-ফাইন্যান্স অ্যাডমিন)।"),
            L("No super-admin tier, so any admin can perform the most sensitive actions.", "সুপার-অ্যাডমিন স্তর নেই, তাই যেকোনো অ্যাডমিন সবচেয়ে সংবেদনশীল কাজ করতে পারেন।"),
            L("Role changes must be audited with actor and reason — see Security & Activity Logs.", "রোল পরিবর্তন অভিনেতা ও কারণসহ অডিট হতে হবে — নিরাপত্তা ও কার্যকলাপ লগ দেখুন।"),
            L("Guard needed: never allow removing the last remaining admin.", "সুরক্ষা দরকার: শেষ অবশিষ্ট অ্যাডমিনকে কখনো সরানো যাবে না।"),
          ])}
          <div class="adm-actions"><button type="button" class="adm-btn" data-go-logs>
            ${esc(L("Open activity logs", "কার্যকলাপ লগ খুলুন"))}</button></div>
        </section>`;
      const host = body.querySelector("[data-table]");
      if (!admins.length) {
        mount(host, A().emptyState(L("The API returned no admin accounts.", "API কোনো অ্যাডমিন অ্যাকাউন্ট দেয়নি।")));
      } else {
        host.innerHTML = `<div class="adm-table-wrap"><table class="adm-table"><thead><tr>
          <th>${esc(L("Admin", "অ্যাডমিন"))}</th><th>${esc(L("Role", "রোল"))}</th>
          <th>${esc(L("Joined", "যোগ দিয়েছেন"))}</th><th>${esc(L("Last login", "শেষ লগইন"))}</th>
          </tr></thead><tbody>${admins.map((u) => `<tr>
            <td><strong>${esc(u.name || "—")}</strong><br><span class="adm-muted">${esc(u.email || u.id || "")}</span></td>
            <td>${A().badge(u.role || "admin")}</td>
            <td>${esc(u.created_at ? A().fmtDate(u.created_at) : "—")}</td>
            <td>${esc(u.last_login_at ? A().fmtDate(u.last_login_at) : "—")}</td>
          </tr>`).join("")}</tbody></table></div>`;
      }
      body.querySelector("[data-go-users]").addEventListener("click", () => A().navigate("users/permissions"));
      body.querySelector("[data-go-logs]").addEventListener("click", () => A().navigate("support/logs"));
    }
    await load();
  }

  /* ---------------- Audit logs ---------------- */
  async function renderLogs(root) {
    root.innerHTML = `<div class="adm-page"></div>`;
    const page = root.firstElementChild;
    header(page, L("Security & Activity Logs", "নিরাপত্তা ও কার্যকলাপ লগ"),
      L("Append-only record of admin actions. The log starts when admin actions are recorded — actions from before the audit log existed will not appear here.",
        "অ্যাডমিন কাজের শুধু-যোগ-হওয়া রেকর্ড। অ্যাডমিন কাজ রেকর্ড হওয়া শুরু হলেই লগ শুরু — অডিট লগ থাকার আগের কাজ এখানে আসবে না।"));
    const body = document.createElement("div"); page.appendChild(body);
    let action = "", pageNo = 1;
    async function load() {
      body.innerHTML = `<section class="adm-panel">
        <div class="adm-filterbar"><input class="adm-input" type="search" data-action value="${esc(action)}"
          placeholder="${esc(L("Filter by action, e.g. coupon.update…", "অ্যাকশন অনুযায়ী ফিল্টার, যেমন coupon.update…"))}"
          aria-label="${esc(L("Filter by action", "অ্যাকশন অনুযায়ী ফিল্টার"))}"></div>
        <div data-table></div><div data-pager></div></section>`;
      const input = body.querySelector("[data-action]");
      input.addEventListener("input", A().debounce(() => { action = input.value.trim(); pageNo = 1; load(); }, 350));
      const host = body.querySelector("[data-table]");
      mount(host, A().skeleton());
      try {
        const qs = new URLSearchParams({ page: String(pageNo), per_page: String(PER_PAGE) });
        if (action) qs.set("action", action);
        const data = paged(await A().api(`/api/v1/admin/audit-log?${qs}`));
        if (!data.items.length) {
          host.innerHTML = "";
          mount(host, A().emptyState(action
            ? L("No log entries match this action filter.", "এই অ্যাকশন ফিল্টারে কোনো লগ এন্ট্রি মিলছে না।")
            : L("No admin actions recorded yet. Entries appear here as admins act; nothing before the audit log existed can be shown.",
                "এখনো কোনো অ্যাডমিন কাজ রেকর্ড হয়নি। অ্যাডমিনরা কাজ করলে এন্ট্রি এখানে আসবে; অডিট লগের আগের কিছু দেখানো যায় না।")));
        } else {
          const fmtVal = (v) => {
            if (v == null || v === "") return "—";
            const s = typeof v === "string" ? v : JSON.stringify(v);
            /* L53 P3-17: before/after enum values (pending -> completed)
               localize like status cells; free-form/JSON stays verbatim. */
            if (typeof v === "string" && /^[a-z][a-z0-9_.-]*$/i.test(s.trim()) && A().statusLabel) {
              const label = A().statusLabel(s.trim());
              if (label && label !== "অন্যান্য অবস্থা") return label;
            }
            return trunc(s, 120);
          };
          host.innerHTML = `<div class="adm-table-wrap"><table class="adm-table"><thead><tr>
            <th>${esc(L("Time", "সময়"))}</th><th>${esc(L("Actor", "অভিনেতা"))}</th>
            <th>${esc(L("Action", "অ্যাকশন"))}</th><th>${esc(L("Target", "লক্ষ্য"))}</th>
            <th>${esc(L("Before → after", "আগে → পরে"))}</th>
            </tr></thead><tbody>${data.items.map((e) => `<tr>
              <td>${esc(e.created_at || e.timestamp ? A().fmtDate(e.created_at || e.timestamp) : "—")}</td>
              <td>${esc(e.actor_name || e.actor_email || e.actor_id || e.admin_name || e.user_id || "—")}</td>
              <td>${A().badge(e.action || "—")}</td>
              <td>${esc([(e.target_type || e.entity_type) && A().statusLabel ? A().statusLabel(e.target_type || e.entity_type) : (e.target_type || e.entity_type), e.target_id || e.entity_id].filter(Boolean).join(" · ") || "—")}</td>
              <td><span class="adm-muted" title="${esc(fmtVal(e.before ?? e.old_value))}">${esc(fmtVal(e.before ?? e.old_value))}</span>
                  → <span title="${esc(fmtVal(e.after ?? e.new_value))}">${esc(fmtVal(e.after ?? e.new_value))}</span>
                  ${e.reason ? `<br><span class="adm-muted">${esc(L("Reason:", "কারণ:"))} ${esc(trunc(e.reason, 100))}</span>` : ""}</td>
            </tr>`).join("")}</tbody></table></div>
            <p class="adm-muted">${esc(L("Passwords, tokens and secret keys are never written to this log.",
              "পাসওয়ার্ড, টোকেন ও গোপন কী কখনোই এই লগে লেখা হয় না।"))}</p>`;
        }
        mountPagination(body.querySelector("[data-pager]"),
          { page: pageNo, perPage: PER_PAGE, total: data.total },
          (p) => { pageNo = p; load(); });
      } catch (err) { showError(body, err, load); }
    }
    await load();
  }

  /* ---------------- Backup ---------------- */
  async function renderBackup(root) {
    root.innerHTML = `<div class="adm-page"></div>`;
    const page = root.firstElementChild;
    header(page, L("Database & Backup Management", "ডেটাবেস ও ব্যাকআপ ব্যবস্থাপনা"),
      L("Backup status as reported by the backend. There is no automated backup service exposed to admin today, so there are no trigger or restore buttons to fake.",
        "ব্যাকএন্ডের জানানো ব্যাকআপ স্ট্যাটাস। আজ অ্যাডমিনের জন্য কোনো স্বয়ংক্রিয় ব্যাকআপ সেবা উন্মুক্ত নেই, তাই ভুয়া ট্রিগার বা রিস্টোর বাটনও নেই।"));
    const body = document.createElement("div"); page.appendChild(body);
    async function load() {
      body.innerHTML = ""; mount(body, A().skeleton());
      let backup = null, settingsErr = null;
      try {
        const s = await fetchSettings();
        backup = (s && typeof s === "object") ? (s.backup ?? null) : null;
      } catch (err) {
        if (is403(err)) { showError(body, err, load); return; }
        settingsErr = err;
      }
      draw(backup, settingsErr);
    }
    function draw(backup, settingsErr) {
      let statusHtml;
      if (backup && typeof backup === "object" && Object.keys(backup).length) {
        const rows = [
          [L("Status", "স্ট্যাটাস"), backup.status || "—"],
          [L("Last successful backup", "শেষ সফল ব্যাকআপ"),
            (backup.last_backup_at || backup.last_success_at) ? A().fmtDate(backup.last_backup_at || backup.last_success_at) : L("Not reported", "জানানো হয়নি")],
          [L("Schedule", "সময়সূচি"), backup.schedule || L("Not reported", "জানানো হয়নি")],
          [L("Retention", "সংরক্ষণের মেয়াদ"), backup.retention || L("Not reported", "জানানো হয়নি")],
          [L("Storage", "স্টোরেজ"), backup.destination || backup.storage || L("Not reported", "জানানো হয়নি")],
          [L("Size", "আকার"), backup.size != null ? String(backup.size) : L("Not reported", "জানানো হয়নি")],
        ];
        statusHtml = `<section class="adm-panel"><h3>${esc(L("Backup status (from API)", "ব্যাকআপ স্ট্যাটাস (API থেকে)"))}</h3>
          <div class="adm-table-wrap"><table class="adm-table"><tbody>
          ${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join("")}
          </tbody></table></div></section>`;
      } else {
        statusHtml = `<section class="adm-panel"><h3>${esc(L("Backup status", "ব্যাকআপ স্ট্যাটাস"))}</h3>
          <div class="adm-banner" role="note"><p>${esc(settingsErr
            ? L("The settings API did not answer, so backup status cannot be confirmed from here. Treat backup state as unknown — not as healthy.",
                "সেটিংস API উত্তর দেয়নি, তাই এখান থেকে ব্যাকআপ স্ট্যাটাস নিশ্চিত করা যায় না। ব্যাকআপের অবস্থা অজানা ধরুন — সুস্থ নয়।")
            : L("The backend reports no automated backup service: no schedule, retention policy or last-backup record is exposed. Backups today are a manual, server-side operation, so this page cannot confirm when the last one ran.",
                "ব্যাকএন্ড কোনো স্বয়ংক্রিয় ব্যাকআপ সেবার কথা জানায় না: সময়সূচি, সংরক্ষণ নীতি বা শেষ ব্যাকআপের রেকর্ড উন্মুক্ত নেই। আজ ব্যাকআপ ম্যানুয়াল, সার্ভার-পক্ষের কাজ, তাই শেষ ব্যাকআপ কখন হয়েছে এই পেজ নিশ্চিত করতে পারে না।"))}</p></div>
          ${settingsErr ? `<div class="adm-actions"><button type="button" class="adm-btn" data-retry>${esc(L("Retry", "আবার চেষ্টা করুন"))}</button></div>` : ""}
        </section>`;
      }
      body.innerHTML = `${statusHtml}
        <section class="adm-panel"><h3>${esc(L("Restore — read this first", "রিস্টোর — আগে এটি পড়ুন"))}</h3>
          <div class="adm-banner" role="alert"><p>${esc(L(
            "Restoring a backup overwrites the live database and uploads. It is destructive, needs downtime, and must be verified afterwards. It is a manual server operation by whoever runs the infrastructure — never a one-click admin button, and never with database credentials in the browser.",
            "ব্যাকআপ রিস্টোর করলে লাইভ ডেটাবেস ও আপলোড ওভাররাইট হয়। এটি ধ্বংসাত্মক, ডাউনটাইম লাগে, এবং পরে যাচাই করতে হয়। এটি অবকাঠামো পরিচালনাকারীর ম্যানুয়াল সার্ভার কাজ — কখনোই এক-ক্লিক অ্যাডমিন বাটন নয়, এবং ব্রাউজারে ডেটাবেস ক্রেডেনশিয়াল দিয়ে কখনোই নয়।"))}</p></div>
        </section>
        <section class="adm-panel"><h3>${esc(L("Backend needed for real backup management", "আসল ব্যাকআপ ব্যবস্থাপনার জন্য যে ব্যাকএন্ড লাগবে"))}</h3>
          ${gapList([
            L("Scheduled automated backups (database + uploads) with success/failure records.", "সফলতা/ব্যর্থতার রেকর্ডসহ নির্ধারিত স্বয়ংক্রিয় ব্যাকআপ (ডেটাবেস + আপলোড)।"),
            L("A defined retention policy and off-server storage destination.", "নির্ধারিত সংরক্ষণ নীতি ও সার্ভারের বাইরে স্টোরেজ গন্তব্য।"),
            L("Status reporting to this page (last success, size, next run) from the backup service itself.", "ব্যাকআপ সেবা থেকেই এই পেজে স্ট্যাটাস রিপোর্ট (শেষ সফলতা, আকার, পরের রান)।"),
            L("Restore only as an elevated, confirmed, audited operation — and only once the service confirms completion.", "রিস্টোর শুধু উচ্চ-অধিকার, নিশ্চিতকরণ ও অডিটসহ — এবং সেবা সম্পন্ন নিশ্চিত করার পরই।"),
          ])}
        </section>`;
      const retry = body.querySelector("[data-retry]");
      if (retry) retry.addEventListener("click", load);
    }
    await load();
  }

  const wrap = (fn) => (el) => {
    const root = el instanceof Element ? el : document.querySelector(el) || document.body;
    return fn(root);
  };
  A().register("support/tickets", wrap(renderTickets));
  A().register("support/reviews", wrap(renderReviews));
  A().register("support/notifications", wrap(renderNotifications));
  A().register("support/settings", wrap(renderSettings));
  A().register("support/roles", wrap(renderRoles));
  A().register("support/logs", wrap(renderLogs));
  A().register("support/backup", wrap(renderBackup));
})();
