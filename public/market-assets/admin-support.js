/* Nook Admin — Support & Settings.
   - Support inbox = contact_messages (new|read|resolved) with priority,
     assignment and admin reply (email_sent reported honestly).
   - Reviews can be hidden/restored with a reason, or deleted with one.
   - Notifications: recent list + kind counts + broadcast form.
   - Platform settings are editable (commission %, free-shipping
     threshold, buyer-protection / non-receipt days) via PUT.
   - Roles are exactly buyer/seller/admin — no granular RBAC.
   - Backup: status / create / download via the admin backup API.
     Restore stays a manual server operation (no fake button). */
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
    const items = d?.items || d?.recent || d?.results || d?.rows || [];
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
    const msg = (err && err.message) || L("Something went wrong. Please try again.", "কিছু ভুল হয়েছে। আবার চেষ্টা করুন।");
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
      L("Support inbox: messages from the public contact form. Open one to set priority, assign it, or reply — the reply is emailed when the mail service accepts it.",
        "সাপোর্ট ইনবক্স: পাবলিক কন্টাক্ট ফর্মের বার্তা। অগ্রাধিকার ঠিক করতে, অ্যাসাইন করতে বা উত্তর দিতে একটি খুলুন — মেইল সেবা গ্রহণ করলে উত্তর ইমেইলে যাবে।"));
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
        const qs = new URLSearchParams({ page: String(pageNo), per_page: String(PER_PAGE) });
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
          <span class="adm-muted">${esc(L(`${data.total} message(s)`, `${data.total}টি বার্তা`))}</span>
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
          <th>${esc(L("Priority", "অগ্রাধিকার"))}</th><th>${esc(L("Assigned", "অ্যাসাইন করা"))}</th>
          <th>${esc(L("Status", "স্ট্যাটাস"))}</th><th>${esc(L("Date", "তারিখ"))}</th><th>${esc(L("Action", "অ্যাকশন"))}</th>
          </tr></thead><tbody>${data.items.map((m, i) => `<tr>
            <td><strong>${esc(m.name || "—")}</strong><br><span class="adm-muted">${esc(m.email || "")}</span></td>
            <td>${esc(topicLabel(m.topic))}</td>
            <td>${esc(m.order_number || "—")}</td>
            <td>${esc(trunc(m.message, 90))}</td>
            <td>${m.priority ? A().badge(m.priority) : "—"}</td>
            <td>${esc(m.assigned_to || "—")}</td>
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
        <p>${A().badge(m.status || "new")} ${m.priority ? A().badge(m.priority) : ""}
          ${m.assigned_to ? `<span class="adm-muted">${esc(L("Assigned to", "অ্যাসাইন করা হয়েছে"))} ${esc(m.assigned_to)}</span>` : ""}</p>
        <div class="adm-panel"><p style="white-space:pre-wrap">${esc(m.message || "")}</p></div>
        ${m.admin_reply ? `<div class="adm-panel"><strong>${esc(L("Admin reply", "অ্যাডমিন উত্তর"))}</strong>
          <p style="white-space:pre-wrap">${esc(m.admin_reply)}</p></div>` : ""}
        <div style="display:grid;gap:12px">
          <label>${esc(L("Priority", "অগ্রাধিকার"))}
            <select class="adm-select" data-priority style="width:100%">
              ${["low", "normal", "high", "urgent"].map((v) =>
                `<option value="${v}" ${v === (m.priority || "normal") ? "selected" : ""}>${esc(L(v[0].toUpperCase() + v.slice(1), { low: "কম", normal: "সাধারণ", high: "বেশি", urgent: "জরুরি" }[v]))}</option>`).join("")}
            </select></label>
          <label>${esc(L("Assign to (name or email)", "অ্যাসাইন করুন (নাম বা ইমেইল)"))}
            <input class="adm-input" type="text" data-assigned value="${esc(m.assigned_to || "")}" style="width:100%"></label>
          <label>${esc(L("Reply to sender", "প্রেরককে উত্তর"))}
            <textarea class="adm-input" data-reply rows="4" style="width:100%"
              placeholder="${esc(L("Saved as the admin reply and emailed to the sender when the mail service accepts it…",
                "অ্যাডমিন উত্তর হিসেবে সংরক্ষিত হবে এবং মেইল সেবা গ্রহণ করলে প্রেরককে ইমেইল যাবে…"))}"></textarea></label>
          <p class="adm-muted" data-save-note hidden></p>
          <div class="adm-actions">
            <button type="button" class="adm-btn adm-btn-primary" data-save-ticket>${esc(L("Save / send reply", "সংরক্ষণ / উত্তর পাঠান"))}</button>
          </div>
        </div>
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
      overlay.querySelector("[data-save-ticket]").addEventListener("click", async (ev) => {
        const btn = ev.currentTarget;
        const reply = overlay.querySelector("[data-reply]").value.trim();
        const body = {
          priority: overlay.querySelector("[data-priority]").value,
          assigned_to: overlay.querySelector("[data-assigned]").value.trim() || null,
          ...(reply ? { admin_reply: reply } : {}),
        };
        btn.disabled = true;
        const old = btn.textContent; btn.textContent = L("Saving…", "সংরক্ষণ হচ্ছে…");
        try {
          const res = unwrap(await A().api(`/api/v1/admin/contact-messages/${encodeURIComponent(m.id)}`,
            { method: "PATCH", body }));
          const emailed = res && (res.email_sent === true || res.item?.email_sent === true);
          if (reply) {
            toastOk(emailed
              ? L("Reply saved and emailed to the sender.", "উত্তর সংরক্ষিত হয়েছে এবং প্রেরককে ইমেইল গেছে।")
              : L("Reply saved, but the email was NOT sent — answer from your own mailbox too.",
                  "উত্তর সংরক্ষিত হয়েছে, কিন্তু ইমেইল পাঠানো হয়নি — নিজের মেইলবক্স থেকেও উত্তর দিন।"));
          } else {
            toastOk(L("Ticket updated.", "টিকিট আপডেট হয়েছে।"));
          }
          close(); await load();
        } catch (err) { btn.disabled = false; btn.textContent = old; toastErr(err); }
      });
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
      L("Real product reviews. Hide a review to remove it from the storefront (restorable), or delete it permanently — both need a recorded reason.",
        "আসল প্রোডাক্ট রিভিউ। স্টোরফ্রন্ট থেকে সরাতে রিভিউ লুকান (ফিরিয়ে আনা যায়), অথবা স্থায়ীভাবে মুছুন — দুটোতেই কারণ লিখতে হবে।"));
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
              <td>${r.title ? `<strong>${esc(trunc(r.title, 80))}</strong><br>` : ""}<span class="adm-muted">${esc(trunc(r.body, 140))}</span>
                ${r.hidden ? `<br>${A().badge("hidden")}` : ""}</td>
              <td>${esc(r.created_at ? A().fmtDate(r.created_at) : "—")}</td>
              <td><div class="adm-actions">
                <button type="button" class="adm-btn ${r.hidden ? "adm-btn-primary" : "adm-btn-ghost"}" data-hide="${i}">${esc(r.hidden ? L("Restore", "ফিরিয়ে আনুন") : L("Hide", "লুকান"))}</button>
                <button type="button" class="adm-btn adm-btn-danger" data-del="${i}">${esc(L("Delete", "মুছুন"))}</button></div></td>
            </tr>`; }).join("")}</tbody></table></div>`;
          host.querySelectorAll("[data-del]").forEach((b) =>
            b.addEventListener("click", () => deleteReview(data.items[Number(b.getAttribute("data-del"))])));
          host.querySelectorAll("[data-hide]").forEach((b) =>
            b.addEventListener("click", () => toggleHidden(data.items[Number(b.getAttribute("data-hide"))])));
        }
        mountPagination(body.querySelector("[data-pager]"),
          { page: pageNo, perPage: PER_PAGE, total: data.total },
          (p) => { pageNo = p; load(); });
      } catch (err) { showError(body, err, load); }
    }
    function toggleHidden(r) {
      const hide = !r.hidden;
      document.querySelectorAll(".adm-modal-overlay").forEach((n) => n.remove());
      const overlay = document.createElement("div");
      overlay.className = "adm-modal-overlay";
      overlay.innerHTML = `<div class="adm-modal" role="dialog" aria-modal="true"
          aria-label="${esc(hide ? L("Hide review", "রিভিউ লুকান") : L("Restore review", "রিভিউ ফিরিয়ে আনুন"))}">
        <h3>${esc(hide ? L("Hide this review?", "এই রিভিউ লুকাবেন?") : L("Restore this review?", "এই রিভিউ ফিরিয়ে আনবেন?"))}</h3>
        <p class="adm-muted">${esc(hide
          ? L("It disappears from the storefront but is not deleted — you can restore it later. A reason is required and recorded.",
              "এটি স্টোরফ্রন্ট থেকে অদৃশ্য হবে কিন্তু মুছে যাবে না — পরে ফিরিয়ে আনা যাবে। কারণ দেওয়া বাধ্যতামূলক এবং তা রেকর্ড থাকবে।")
          : L("It becomes visible on the storefront again. A reason is required and recorded.",
              "এটি আবার স্টোরফ্রন্টে দেখা যাবে। কারণ দেওয়া বাধ্যতামূলক এবং তা রেকর্ড থাকবে।"))}</p>
        <div class="adm-panel"><strong>${esc(r.title || L("(no title)", "(শিরোনাম নেই)"))}</strong>
          <p style="white-space:pre-wrap">${esc(r.body || "")}</p></div>
        <label>${esc(L("Reason (required)", "কারণ (বাধ্যতামূলক)"))}
          <textarea class="adm-input" data-reason rows="3"></textarea></label>
        <p class="adm-error" data-err hidden></p>
        <div class="adm-actions">
          <button type="button" class="adm-btn adm-btn-ghost" data-cancel>${esc(L("Cancel", "বাতিল"))}</button>
          <button type="button" class="adm-btn ${hide ? "adm-btn-danger" : "adm-btn-primary"}" data-confirm>${esc(hide ? L("Hide review", "রিভিউ লুকান") : L("Restore review", "রিভিউ ফিরিয়ে আনুন"))}</button>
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
          errEl.textContent = L("A reason is required.", "কারণ দেওয়া বাধ্যতামূলক।");
          reasonEl.focus(); return;
        }
        const btn = ev.currentTarget;
        btn.disabled = true;
        try {
          await A().api(`/api/v1/admin/reviews/${encodeURIComponent(r.id)}`,
            { method: "PATCH", body: { hidden: hide, reason } });
          toastOk(hide ? L("Review hidden.", "রিভিউ লুকানো হয়েছে।") : L("Review restored.", "রিভিউ ফিরিয়ে আনা হয়েছে।"));
          close(); await load();
        } catch (err) { btn.disabled = false; toastErr(err); }
      });
    }
    function deleteReview(r) {
      document.querySelectorAll(".adm-modal-overlay").forEach((n) => n.remove());
      const overlay = document.createElement("div");
      overlay.className = "adm-modal-overlay";
      overlay.innerHTML = `<div class="adm-modal" role="dialog" aria-modal="true"
          aria-label="${esc(L("Delete review", "রিভিউ মুছুন"))}">
        <h3>${esc(L("Delete this review permanently?", "এই রিভিউ স্থায়ীভাবে মুছবেন?"))}</h3>
        <p class="adm-muted">${esc(L("Deletion cannot be undone — hiding is the reversible option. The product rating is recalculated without this review. A reason is required and recorded.",
          "মুছে ফেলা ফেরানো যায় না — লুকানোই ফিরিয়ে আনার মতো বিকল্প। এই রিভিউ ছাড়াই প্রোডাক্ট রেটিং আবার হিসাব হবে। কারণ দেওয়া বাধ্যতামূলক এবং তা রেকর্ড থাকবে।"))}</p>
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
      L("Recent in-app notifications, counts by kind, and a broadcast form. System wording is generated by backend events — there are no editable templates.",
        "সাম্প্রতিক ইন-অ্যাপ নোটিফিকেশন, ধরন অনুযায়ী সংখ্যা ও ব্রডকাস্ট ফর্ম। সিস্টেমের লেখা ব্যাকএন্ড ইভেন্ট থেকে তৈরি হয় — সম্পাদনাযোগ্য টেমপ্লেট নেই।"));
    const body = document.createElement("div"); page.appendChild(body);
    let pageNo = 1;
    async function load() {
      body.innerHTML = ""; mount(body, A().skeleton());
      try {
        const resp = unwrap(await A().api(
          `/api/v1/admin/notifications/recent?page=${pageNo}&per_page=${PER_PAGE}`));
        const data = paged(resp);
        const counts = (resp && Array.isArray(resp.kind_counts)) ? resp.kind_counts : [];
        draw(data, counts);
      } catch (err) { showError(body, err, load); }
    }
    function draw(data, counts) {
      const countHtml = counts.length
        ? `<div class="adm-grid">${counts.map((c) =>
            `<div class="adm-kpi"><span class="adm-muted">${esc(c.kind || "—")}</span>
              <strong class="adm-num">${esc(A().fmtNum(c.count || 0))}</strong>
              <span class="adm-muted">${esc(L(`${A().fmtNum(c.unread || 0)} unread`, `${A().fmtNum(c.unread || 0)} অপঠিত`))}</span></div>`).join("")}</div>`
        : "";
      body.innerHTML = `
        <section class="adm-panel"><h3>${esc(L("Send a broadcast", "ব্রডকাস্ট পাঠান"))}</h3>
          <p class="adm-muted">${esc(L("Creates an in-app notification for the chosen audience. It does not send email, SMS or push.",
            "নির্বাচিত দর্শকদের জন্য ইন-অ্যাপ নোটিফিকেশন তৈরি করে। ইমেইল, SMS বা পুশ পাঠায় না।"))}</p>
          <div style="display:grid;gap:12px">
            <label>${esc(L("Audience", "দর্শক"))}
              <select class="adm-select" data-audience style="width:100%">
                <option value="all">${esc(L("All users", "সব ব্যবহারকারী"))}</option>
                <option value="buyers">${esc(L("Buyers", "ক্রেতা"))}</option>
                <option value="sellers">${esc(L("Sellers", "সেলার"))}</option>
                <option value="affiliates">${esc(L("Affiliates", "অ্যাফিলিয়েট"))}</option>
                <option value="user">${esc(L("One user (by ID)", "একজন ব্যবহারকারী (আইডি দিয়ে)"))}</option>
              </select></label>
            <label data-user-wrap hidden>${esc(L("User ID", "ব্যবহারকারী আইডি"))}
              <input class="adm-input" type="text" data-user-id style="width:100%"></label>
            <label>${esc(L("Title", "শিরোনাম"))}
              <input class="adm-input" type="text" data-title maxlength="160" style="width:100%"></label>
            <label>${esc(L("Message", "বার্তা"))}
              <textarea class="adm-input" data-body rows="4" maxlength="1000" style="width:100%"></textarea></label>
            <div class="adm-actions">
              <button type="button" class="adm-btn adm-btn-primary" data-broadcast>${esc(L("Send broadcast", "ব্রডকাস্ট পাঠান"))}</button>
            </div>
          </div>
        </section>
        <section class="adm-panel">${countHtml}<div data-table></div><div data-pager></div>
          <p class="adm-muted">${esc(L("No delivery analytics (push/email open rates) — this list is the in-app notification record.",
            "ডেলিভারি অ্যানালিটিক্স (পুশ/ইমেইল ওপেন রেট) নেই — এই তালিকা ইন-অ্যাপ নোটিফিকেশনের রেকর্ড।"))}</p>
        </section>`;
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
            <td>${A().badge(n.read || n.read_at ? "read" : "unread")}</td>
            <td>${esc(n.created_at ? A().fmtDate(n.created_at) : "—")}</td>
          </tr>`).join("")}</tbody></table></div>`;
      }
      mountPagination(body.querySelector("[data-pager]"),
        { page: pageNo, perPage: PER_PAGE, total: data.total },
        (p) => { pageNo = p; load(); });
      /* Fix-wave 2: one Idempotency-Key per compose. The backend
         dedupes on (actor, key) and 409s if the same key carries
         different content, so the key is bound to a fingerprint of
         the exact payload: retrying the same broadcast after a
         failure reuses it (no duplicate notifications), editing
         any field mints a fresh key. A successful send redraws
         this form (load()), which resets both. */
      let broadcastKey = null;
      let broadcastKeyFor = "";
      const audEl = body.querySelector("[data-audience]");
      const userWrap = body.querySelector("[data-user-wrap]");
      audEl.addEventListener("change", () => { userWrap.hidden = audEl.value !== "user"; });
      body.querySelector("[data-broadcast]").addEventListener("click", async (ev) => {
        const btn = ev.currentTarget;
        const audience = audEl.value;
        const userId = body.querySelector("[data-user-id]").value.trim();
        const title = body.querySelector("[data-title]").value.trim();
        const text = body.querySelector("[data-body]").value.trim();
        if (!title || !text || (audience === "user" && !userId)) {
          toastErr(new Error(L("Audience, title and message are required (plus user ID for one user).",
            "দর্শক, শিরোনাম ও বার্তা আবশ্যক (একজন ব্যবহারকারীর জন্য আইডিও)।")));
          return;
        }
        const ok = await A().confirmDialog({
          title: L("Send this broadcast?", "এই ব্রডকাস্ট পাঠাবেন?"),
          body: L(`Audience: ${audience}${audience === "user" ? ` (${userId})` : ""}. “${title}” — this creates in-app notifications immediately and cannot be unsent.`,
            `দর্শক: ${audience}${audience === "user" ? ` (${userId})` : ""}। “${title}” — এটি এখনই ইন-অ্যাপ নোটিফিকেশন তৈরি করবে এবং ফেরানো যাবে না।`),
          confirmLabel: L("Send broadcast", "ব্রডকাস্ট পাঠান"), danger: audience === "all",
        });
        if (!ok) return;
        const fingerprint = JSON.stringify([audience, audience === "user" ? userId : "", title, text]);
        if (!broadcastKey || broadcastKeyFor !== fingerprint) {
          broadcastKey = crypto.randomUUID();
          broadcastKeyFor = fingerprint;
        }
        btn.disabled = true;
        const old = btn.textContent; btn.textContent = L("Sending…", "পাঠানো হচ্ছে…");
        try {
          const res = unwrap(await A().api("/api/v1/admin/notifications/broadcast", {
            method: "POST",
            headers: { "Idempotency-Key": broadcastKey },
            body: { audience, ...(audience === "user" ? { user_id: userId } : {}), title, body: text },
          }));
          const sent = res?.sent_count;
          toastOk(sent != null
            ? L(`Broadcast sent to ${A().fmtNum(sent)} user(s).`, `${A().fmtNum(sent)} জন ব্যবহারকারীকে ব্রডকাস্ট পাঠানো হয়েছে।`)
            : L("Broadcast sent.", "ব্রডকাস্ট পাঠানো হয়েছে।"));
          pageNo = 1; await load();
        } catch (err) { btn.disabled = false; btn.textContent = old; toastErr(err); }
      });
    }
    await load();
  }

  /* ---------------- Settings (editable) ---------------- */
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
      return `${A().fmtNum(v)}%`; // percent value (5 = 5%), never rescaled
    if (/tk|amount|threshold|fee|price/i.test(key) && typeof v === "number") return A().fmtTk(v);
    return String(v);
  }

  async function renderSettings(root) {
    root.innerHTML = `<div class="adm-page"></div>`;
    const page = root.firstElementChild;
    header(page, L("Website & Platform Settings", "ওয়েবসাইট ও প্ল্যাটফর্ম সেটিংস"),
      L("Live platform settings. Commission changes apply to new calculations only — existing orders and records keep the rate they were calculated with.",
        "লাইভ প্ল্যাটফর্ম সেটিংস। কমিশন পরিবর্তন শুধু নতুন হিসেবে প্রযোজ্য — আগের অর্ডার ও রেকর্ডে তাদের হিসাবের হারই থাকবে।"));
    const body = document.createElement("div"); page.appendChild(body);
    async function load() {
      body.innerHTML = ""; mount(body, A().skeleton());
      try {
        const s = await fetchSettings();
        draw(s && typeof s === "object" ? s : {});
      } catch (err) { showError(body, err, load); }
    }
    function draw(s) {
      const commission = s.seller_commission_percent ?? s.commission_rate ?? s.commission_percent;
      const fields = [
        ["seller_commission_percent", L("Seller commission (%)", "সেলার কমিশন (%)"), commission, "0.01",
          L("Percent of eligible sales kept by Nook on NEW calculations.", "নতুন হিসেবে যোগ্য বিক্রির যে শতাংশ Nook রাখবে।")],
        ["free_shipping_threshold", L("Free-shipping threshold (৳)", "বিনামূল্যে ডেলিভারির সীমা (৳)"), s.free_shipping_threshold, "1",
          L("Order subtotal at or above which shipping is free.", "অর্ডার সাবটোটাল এই পরিমাণ বা বেশি হলে ডেলিভারি বিনামূল্যে।")],
        ["buyer_protection_days", L("Buyer protection (days)", "ক্রেতা সুরক্ষা (দিন)"), s.buyer_protection_days, "1",
          L("How long buyer protection covers a delivered order.", "ডেলিভারি হওয়া অর্ডারে ক্রেতা সুরক্ষা কতদিন থাকবে।")],
        ["non_receipt_days", L("Non-receipt claim window (days)", "না-পাওয়ার দাবির সময়সীমা (দিন)"), s.non_receipt_days, "1",
          L("Days a buyer has to report an order never arrived.", "অর্ডার পৌঁছায়নি জানাতে ক্রেতা কতদিন পাবেন।")],
      ];
      const knownKeys = ["seller_commission_percent", "commission_rate", "commission_percent",
        "free_shipping_threshold", "buyer_protection_days", "non_receipt_days", "backup", "gaps"];
      const extra = scalarRows(s, knownKeys);
      body.innerHTML = `
        <section class="adm-panel"><h3>${esc(L("Platform settings", "প্ল্যাটফর্ম সেটিংস"))}</h3>
          <div style="display:grid;gap:14px">
            ${fields.map(([key, label, value, step, help]) => `
              <label style="display:grid;gap:6px"><span><strong>${esc(label)}</strong>
                <span class="adm-muted"> — ${esc(help)}</span></span>
                <input class="adm-input" type="number" min="0" step="${step}" data-setting="${key}"
                  value="${esc(value == null ? "" : value)}" style="max-width:280px"></label>`).join("")}
            <label style="display:grid;gap:6px"><span><strong>${esc(L("Reason for change (optional)", "পরিবর্তনের কারণ (ঐচ্ছিক)"))}</strong>
              <span class="adm-muted"> — ${esc(L("Recorded with the change.", "পরিবর্তনের সাথে রেকর্ড হবে।"))}</span></span>
              <input class="adm-input" type="text" data-setting-reason maxlength="500" style="max-width:520px"></label>
            <div class="adm-banner" role="note"><p>${esc(L(
              "Commission applies to new calculations only. The free-shipping threshold is read by checkout from these settings; storefront labels that still print the old ৳1,500 figure in code will lag until they are updated.",
              "কমিশন শুধু নতুন হিসেবে প্রযোজ্য। চেকআউট বিনামূল্যে ডেলিভারির সীমা এই সেটিংস থেকে পড়ে; কোডে এখনো পুরনো ৳১,৫০০ লেখা স্টোরফ্রন্ট লেবেল হালনাগাদ না হওয়া পর্যন্ত পিছিয়ে থাকবে।"))}</p></div>
            <div class="adm-actions">
              <button type="button" class="adm-btn adm-btn-primary" data-save-settings>${esc(L("Save settings", "সেটিংস সংরক্ষণ করুন"))}</button>
            </div>
          </div>
        </section>
        ${extra.length ? `<section class="adm-panel"><h3>${esc(L("Other reported configuration (read-only)", "অন্যান্য জানানো কনফিগারেশন (শুধু পড়া যাবে)"))}</h3>
          <div class="adm-table-wrap"><table class="adm-table"><tbody>
          ${extra.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(fmtSetting(k, v))}</td></tr>`).join("")}
          </tbody></table></div>
          <p class="adm-muted">${esc(L("No secrets are shown here, and none should ever be returned to the browser.",
            "এখানে কোনো গোপন তথ্য দেখানো হয় না, এবং ব্রাউজারে কখনোই পাঠানো উচিত নয়।"))}</p>
        </section>` : ""}`;
      body.querySelector("[data-save-settings]").addEventListener("click", async (ev) => {
        const btn = ev.currentTarget;
        const payload = {};
        const summary = [];
        for (const [key, label] of fields) {
          const raw = body.querySelector(`[data-setting="${key}"]`).value.trim();
          if (raw === "") continue;
          const value = Number(raw);
          if (!isFinite(value) || value < 0 || (key === "seller_commission_percent" && value > 100)) {
            toastErr(new Error(L(`Enter a valid value for ${label}.`, `${label}-এর জন্য বৈধ মান দিন।`)));
            return;
          }
          payload[key] = value;
          summary.push(`${label}: ${key === "seller_commission_percent" ? `${value}%`
            : key === "free_shipping_threshold" ? A().fmtTk(value) : A().fmtNum(value)}`);
        }
        if (!Object.keys(payload).length) {
          toastErr(new Error(L("Nothing to save — all fields are empty.", "সংরক্ষণের কিছু নেই — সব ঘর খালি।")));
          return;
        }
        const reason = body.querySelector("[data-setting-reason]").value.trim();
        if (reason) payload.reason = reason;
        const ok = await A().confirmDialog({
          title: L("Save platform settings?", "প্ল্যাটফর্ম সেটিংস সংরক্ষণ করবেন?"),
          body: summary.join(" · ") + ". " + L("Commission applies to new calculations only.",
            "কমিশন শুধু নতুন হিসেবে প্রযোজ্য হবে।"),
          confirmLabel: L("Save settings", "সেটিংস সংরক্ষণ করুন"), danger: false,
        });
        if (!ok) return;
        btn.disabled = true;
        const old = btn.textContent; btn.textContent = L("Saving…", "সংরক্ষণ হচ্ছে…");
        try {
          await A().api("/api/v1/admin/settings", { method: "PUT", body: payload });
          toastOk(L("Platform settings saved.", "প্ল্যাটফর্ম সেটিংস সংরক্ষিত হয়েছে।"));
          await load();
        } catch (err) { btn.disabled = false; btn.textContent = old; toastErr(err); }
      });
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
    let pageNo = 1;
    async function load() {
      body.innerHTML = ""; mount(body, A().skeleton());
      try {
        const data = paged(await A().api(`/api/v1/admin/admins?page=${pageNo}&per_page=${PER_PAGE}`));
        draw(data);
      } catch (err) { showError(body, err, load); }
    }
    function draw(data) {
      const admins = data.items;
      body.innerHTML = `
        <section class="adm-panel"><h3>${esc(L("Admin accounts", "অ্যাডমিন অ্যাকাউন্ট"))}</h3>
        <div data-table></div><div data-pager></div></section>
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
          <th>${esc(L("Joined", "যোগ দিয়েছেন"))}</th>
          </tr></thead><tbody>${admins.map((u) => `<tr>
            <td><strong>${esc(u.name || "—")}</strong><br><span class="adm-muted">${esc(u.email || u.id || "")}</span></td>
            <td>${A().badge(u.role || "admin")}</td>
            <td>${esc(u.created_at ? A().fmtDate(u.created_at) : "—")}</td>
          </tr>`).join("")}</tbody></table></div>`;
      }
      mountPagination(body.querySelector("[data-pager]"),
        { page: pageNo, perPage: PER_PAGE, total: data.total },
        (p) => { pageNo = p; load(); });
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
    let q = "", pageNo = 1;
    async function load() {
      body.innerHTML = `<section class="adm-panel">
        <div class="adm-filterbar"><input class="adm-input" type="search" data-q value="${esc(q)}"
          placeholder="${esc(L("Search actor, action, target or reason…", "অভিনেতা, অ্যাকশন, লক্ষ্য বা কারণ খুঁজুন…"))}"
          aria-label="${esc(L("Search activity log", "কার্যকলাপ লগ খুঁজুন"))}"></div>
        <div data-table></div><div data-pager></div></section>`;
      const input = body.querySelector("[data-q]");
      input.addEventListener("input", A().debounce(() => { q = input.value.trim(); pageNo = 1; load(); }, 350));
      const host = body.querySelector("[data-table]");
      mount(host, A().skeleton());
      try {
        const qs = new URLSearchParams({ page: String(pageNo), per_page: String(PER_PAGE) });
        if (q) qs.set("q", q);
        const data = paged(await A().api(`/api/v1/admin/audit-log?${qs}`));
        if (!data.items.length) {
          host.innerHTML = "";
          mount(host, A().emptyState(q
            ? L("No log entries match this search.", "এই খোঁজে কোনো লগ এন্ট্রি মিলছে না।")
            : L("No admin actions recorded yet. Entries appear here as admins act; nothing before the audit log existed can be shown.",
                "এখনো কোনো অ্যাডমিন কাজ রেকর্ড হয়নি। অ্যাডমিনরা কাজ করলে এন্ট্রি এখানে আসবে; অডিট লগের আগের কিছু দেখানো যায় না।")));
        } else {
          const fmtVal = (v) => {
            if (v == null || v === "") return "—";
            const s = typeof v === "string" ? v : JSON.stringify(v);
            return trunc(s, 120);
          };
          host.innerHTML = `<div class="adm-table-wrap"><table class="adm-table"><thead><tr>
            <th>${esc(L("Time", "সময়"))}</th><th>${esc(L("Actor", "অভিনেতা"))}</th>
            <th>${esc(L("Action", "অ্যাকশন"))}</th><th>${esc(L("Target", "লক্ষ্য"))}</th>
            <th>${esc(L("Before → after", "আগে → পরে"))}</th><th>${esc(L("Reason", "কারণ"))}</th>
            </tr></thead><tbody>${data.items.map((e) => `<tr>
              <td>${esc(e.created_at || e.timestamp ? A().fmtDate(e.created_at || e.timestamp) : "—")}</td>
              <td>${esc(e.actor_email || e.actor_name || e.actor_id || e.admin_name || e.user_id || "—")}</td>
              <td>${A().badge(e.action || "—")}</td>
              <td>${esc([e.target_type || e.entity_type, e.target_id || e.entity_id].filter(Boolean).join(" · ") || "—")}</td>
              <td>${e.before_status || e.after_status
                  ? `${e.before_status ? A().badge(e.before_status) : "—"} → ${e.after_status ? A().badge(e.after_status) : "—"}`
                  : `<span class="adm-muted">${esc(fmtVal(e.before ?? e.old_value))}</span> → <span>${esc(fmtVal(e.after ?? e.new_value))}</span>`}</td>
              <td>${esc(e.reason ? trunc(e.reason, 140) : "—")}</td>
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
      L("Backup status from the backend, create a backup, and download existing ones. Restoring stays a manual server operation — there is deliberately no restore button.",
        "ব্যাকএন্ড থেকে ব্যাকআপ স্ট্যাটাস, ব্যাকআপ তৈরি ও বিদ্যমান ব্যাকআপ ডাউনলোড। রিস্টোর ম্যানুয়াল সার্ভার কাজই থাকবে — ইচ্ছাকৃতভাবেই কোনো রিস্টোর বাটন নেই।"));
    const body = document.createElement("div"); page.appendChild(body);
    async function load() {
      body.innerHTML = ""; mount(body, A().skeleton());
      try {
        const status = unwrap(await A().api("/api/v1/admin/backup/status"));
        draw(status && typeof status === "object" ? status : {});
      } catch (err) { showError(body, err, load); }
    }
    function fmtSize(v) {
      const n = Number(v);
      if (!isFinite(n)) return String(v ?? "—");
      if (n >= 1048576) return `${A().fmtNum(Math.round(n / 104857.6) / 10)} MB`;
      if (n >= 1024) return `${A().fmtNum(Math.round(n / 102.4) / 10)} KB`;
      return `${A().fmtNum(n)} B`;
    }
    function draw(status) {
      const files = status.backups || status.files || status.items || status.available || [];
      const rows = scalarRows(status, ["backups", "files", "items", "available"]);
      body.innerHTML = `
        <section class="adm-panel"><h3>${esc(L("Backup status (from API)", "ব্যাকআপ স্ট্যাটাস (API থেকে)"))}</h3>
          ${rows.length ? `<div class="adm-table-wrap"><table class="adm-table"><tbody>
            ${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(
              /_at$|date|time/i.test(k) && v ? A().fmtDate(v)
              : /size|bytes/i.test(k) && typeof v === "number" ? fmtSize(v)
              : fmtSetting(k, v))}</td></tr>`).join("")}
            </tbody></table></div>`
          : `<p class="adm-muted">${esc(L("The backup API returned no status fields.", "ব্যাকআপ API কোনো স্ট্যাটাস তথ্য দেয়নি।"))}</p>`}
          <div class="adm-actions">
            <button type="button" class="adm-btn adm-btn-primary" data-create-backup>${esc(L("Create backup now", "এখন ব্যাকআপ তৈরি করুন"))}</button>
            <button type="button" class="adm-btn adm-btn-ghost" data-refresh-backup>${esc(L("Refresh status", "স্ট্যাটাস হালনাগাদ করুন"))}</button>
          </div>
        </section>
        <section class="adm-panel"><h3>${esc(L("Available backups", "উপলব্ধ ব্যাকআপ"))}</h3>
          <div data-backup-list></div>
        </section>
        <section class="adm-panel"><h3>${esc(L("Restore — read this first", "রিস্টোর — আগে এটি পড়ুন"))}</h3>
          <div class="adm-banner" role="alert"><p>${esc(L(
            "Restoring a backup overwrites the live database and uploads. It is destructive, needs downtime, and must be verified afterwards. It is a manual server operation by whoever runs the infrastructure — never a one-click admin button, and never with database credentials in the browser.",
            "ব্যাকআপ রিস্টোর করলে লাইভ ডেটাবেস ও আপলোড ওভাররাইট হয়। এটি ধ্বংসাত্মক, ডাউনটাইম লাগে, এবং পরে যাচাই করতে হয়। এটি অবকাঠামো পরিচালনাকারীর ম্যানুয়াল সার্ভার কাজ — কখনোই এক-ক্লিক অ্যাডমিন বাটন নয়, এবং ব্রাউজারে ডেটাবেস ক্রেডেনশিয়াল দিয়ে কখনোই নয়।"))}</p></div>
        </section>`;
      const listHost = body.querySelector("[data-backup-list]");
      if (!Array.isArray(files) || !files.length) {
        mount(listHost, A().emptyState(L("No backups listed yet. Create the first one above.",
          "এখনো কোনো ব্যাকআপ তালিকায় নেই। উপরে প্রথমটি তৈরি করুন।")));
      } else {
        listHost.innerHTML = `<div class="adm-table-wrap"><table class="adm-table"><thead><tr>
          <th>${esc(L("Name", "নাম"))}</th><th class="adm-num">${esc(L("Size", "আকার"))}</th>
          <th>${esc(L("Created", "তৈরি হয়েছে"))}</th><th>${esc(L("Action", "অ্যাকশন"))}</th>
          </tr></thead><tbody>${files.map((f) => {
            const name = typeof f === "string" ? f : (f.name || f.file_name || f.filename || "—");
            return `<tr><td>${esc(name)}</td>
              <td class="adm-num">${esc(typeof f === "object" && f.size != null ? fmtSize(f.size) : "—")}</td>
              <td>${esc(typeof f === "object" && (f.created_at || f.at) ? A().fmtDate(f.created_at || f.at) : "—")}</td>
              <td><div class="adm-actions"><button type="button" class="adm-btn" data-download="${esc(name)}">${esc(L("Download", "ডাউনলোড"))}</button></div></td></tr>`;
          }).join("")}</tbody></table></div>`;
        listHost.querySelectorAll("[data-download]").forEach((btn) =>
          btn.addEventListener("click", () => downloadBackup(btn.getAttribute("data-download"), btn)));
      }
      body.querySelector("[data-refresh-backup]").addEventListener("click", load);
      body.querySelector("[data-create-backup]").addEventListener("click", async (ev) => {
        const btn = ev.currentTarget;
        const ok = await A().confirmDialog({
          title: L("Create a backup now?", "এখন ব্যাকআপ তৈরি করবেন?"),
          body: L("The backend will snapshot the database. This does not change or restore anything live.",
            "ব্যাকএন্ড ডেটাবেসের স্ন্যাপশট নেবে। এটি লাইভ কিছু বদলাবে বা রিস্টোর করবে না।"),
          confirmLabel: L("Create backup", "ব্যাকআপ তৈরি করুন"), danger: false,
        });
        if (!ok) return;
        btn.disabled = true;
        const old = btn.textContent; btn.textContent = L("Creating…", "তৈরি হচ্ছে…");
        try {
          const res = unwrap(await A().api("/api/v1/admin/backup", { method: "POST" }));
          toastOk(res?.name
            ? L(`Backup created: ${res.name}`, `ব্যাকআপ তৈরি হয়েছে: ${res.name}`)
            : L("Backup created.", "ব্যাকআপ তৈরি হয়েছে।"));
          await load();
        } catch (err) { btn.disabled = false; btn.textContent = old; toastErr(err); }
      });
    }
    async function downloadBackup(name, btn) {
      btn.disabled = true;
      const old = btn.textContent; btn.textContent = L("Downloading…", "ডাউনলোড হচ্ছে…");
      try {
        const token = (() => { try { return localStorage.getItem("nook-token"); } catch { return null; } })();
        const res = await fetch(`/api/v1/admin/backup/download/${encodeURIComponent(name)}`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!res.ok) {
          /* Batch A: backup download is a sensitive admin action —
             a login OTP older than 15 min refuses with 401 "admin
             otp reverify required". This raw fetch bypasses api.js,
             so dispatch the same event api.js does: admin.js shows
             the explanation and routes to admin re-login instead of
             a bare "Download failed (401)". */
          const errJson = await res.json().catch(() => null);
          const errMsg = String(errJson?.error?.message || "");
          if (res.status === 401 && /admin otp (reverify )?required/i.test(errMsg)) {
            try {
              window.dispatchEvent(new CustomEvent("nook:admin-otp-reverify", { detail: { reverify: /reverify/i.test(errMsg) } }));
            } catch { /* toast below still explains */ }
            throw new Error(L("For security, downloading a backup needs a login code verified within the last 15 minutes. Sign in again, then retry.",
              "নিরাপত্তার জন্য ব্যাকআপ ডাউনলোডে ১৫ মিনিটের মধ্যে যাচাই করা লগইন কোড লাগে। আবার সাইন ইন করে চেষ্টা করুন।"));
          }
          throw new Error(L(`Download failed (${res.status}).`, `ডাউনলোড ব্যর্থ হয়েছে (${res.status})।`));
        }
        const url = URL.createObjectURL(await res.blob());
        const a = document.createElement("a");
        a.href = url; a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      } catch (err) { toastErr(err); }
      btn.disabled = false; btn.textContent = old;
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
