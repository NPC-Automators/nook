/* Nook Market Contact page (view=contact) — info-pages council D1.
 *
 * Pattern: same takeover shape as help.js. This module renders into
 * #suite-main when the URL view is `contact`, re-mounts if suite.js
 * repaints over it, and also exports contactPage() so D5 can register
 * it in suite.js's pages map instead (the data-contact-root guard
 * makes the two routes coexist without double-rendering).
 *
 * Honesty rules, enforced throughout:
 * - The form posts to the real endpoint POST /api/v1/contact
 *   (backend/src/routes/contact.rs, migration 030, landed
 *   2026-12-08), which stores the message in Nook's contact inbox.
 *   The "sent" confirmation shows ONLY on an HTTP 200; any other
 *   outcome says plainly the message has NOT been sent, keeps the
 *   typed text, and offers the explicit "Copy message text"
 *   fallback for pasting into a dispute. Nothing typed is saved to
 *   localStorage or logged. No reply time is promised — none is
 *   known. There is still no verified support email, phone number,
 *   address or hours anywhere in the repo; none are invented here.
 * - Seller support (Seller Center → Guides) is shown only to a
 *   signed-in seller/admin; since 2026-12-09 that form posts to
 *   this same endpoint (topic "selling"), so the note says so.
 *
 * Design: existing system only — .crumb / .suite-heading / .surface
 * .pad / .suite-form / .solid / .quiet / .muted / .policy-divergence
 * from suite.css, Phosphor glyphs from icons.js, tokens from
 * market.css (--red #F45116 family). The small injected <style> is
 * layout for this page's two columns + method rows + field errors,
 * same approach as help.js's ensureHelpTapCSS(). */
import { icons } from "./icons.js";
import { label as local, t, bnDigits } from "./store-language.js";
import { esc, read } from "./suite-data.js";
import { isLoggedIn } from "./api.js";

const $ = (id) => document.getElementById(id);

/* Signed-in seller/admin, from the same cached profile storefront.js
   reads for its Seller Center link. Role cache only — no fetch, so
   buyers/guests never trigger seller probes. */
const isSeller = () => {
  try {
    return isLoggedIn() && ["seller", "admin"].includes(read("seller-api-cache", {})?.me?.role);
  } catch {
    return false;
  }
};

const glyph = (name) =>
  icons[name]
    ? `<span class="glyph contact-method-icon" style="--icon:url('${icons[name]}')" aria-hidden="true"></span>`
    : "";

/* ---- Page CSS (layout only; every colour is an existing token) ---- */
let contactCssDone = false;
function ensureContactCSS() {
  if (contactCssDone || !document.head) return;
  contactCssDone = true;
  const style = document.createElement("style");
  style.id = "contact-css";
  style.textContent = [
    /* 38% methods / 62% form on desktop (brief §4), one column on
       narrow screens with methods first (DOM order). */
    ".contact-layout{display:grid;grid-template-columns:minmax(0,38fr) minmax(0,62fr);gap:16px;align-items:start}",
    "@media (max-width:850px){.contact-layout{grid-template-columns:minmax(0,1fr)}}",
    ".contact-methods{list-style:none;margin:14px 0 0;padding:0;display:grid}",
    ".contact-method{display:flex;gap:12px;padding:14px 0;border-top:1px solid var(--line);min-width:0}",
    ".contact-method:first-child{border-top:0;padding-top:2px}",
    ".contact-method:last-child{padding-bottom:2px}",
    ".contact-method-icon{width:20px;height:20px;color:var(--red-text);background:currentColor;margin-top:2px}",
    ".contact-method-body{min-width:0;display:grid;gap:3px;justify-items:start}",
    ".contact-method-body h3{margin:0}",
    ".contact-method-body p{margin:0;color:var(--muted);overflow-wrap:anywhere}",
    /* Method links are standalone actions, not inline text: 24px floor. */
    ".contact-method-body a{display:inline-flex;align-items:center;min-height:24px;color:var(--red-text);font-weight:750;text-decoration:underline}",
    ".contact-no-channel{margin:0 0 4px}",
    ".contact-form-note{margin:0 0 4px}",
    /* Inline field errors: error token + text (never colour alone). */
    ".contact-field-error{color:var(--error);font-weight:700;font-size:13px}",
    ".contact-form [aria-invalid=\"true\"]{border-color:var(--error)}",
    ".contact-status{border:1px solid var(--ax-yellow);background:var(--ax-cream);border-radius:8px;padding:12px 14px;display:grid;gap:8px;justify-items:start}",
    ".contact-status[data-kind=\"success\"]{border-color:var(--ax-green);background:var(--ax-green-soft)}",
    ".contact-status[data-kind=\"error\"]{border-color:var(--error-border);background:var(--error-bg)}",
    ".contact-form button[type=\"submit\"][disabled]{opacity:.6;cursor:wait}",
    ".contact-status p{margin:0;overflow-wrap:anywhere}",
    ".contact-status-links{display:flex;flex-wrap:wrap;gap:8px}",
    "@media (prefers-reduced-motion:reduce){.contact-layout *{transition:none!important;animation:none!important}}",
  ].join("\n");
  document.head.append(style);
}

/* ---- Content ---- */
const TOPICS = [
  ["", "Choose a topic", "একটি বিষয় বেছে নিন"],
  ["order", "Order or delivery", "অর্ডার বা ডেলিভারি"],
  ["return", "Return or refund", "ফেরত বা রিফান্ড"],
  ["payment", "Payment", "পেমেন্ট"],
  ["account", "My account", "আমার অ্যাকাউন্ট"],
  ["selling", "Selling on Nook", "Nook-এ বিক্রি"],
  ["other", "Something else", "অন্য কিছু"],
];

function methodsHTML() {
  const methods = [
    {
      icon: "list",
      title: t("Help Center", "সহায়তা কেন্দ্র"),
      body: t(
        "Guides and answers for tracking an order, returns, refunds, cancelling and account questions.",
        "অর্ডার ট্র্যাক করা, ফেরত, রিফান্ড, বাতিল ও অ্যাকাউন্টের প্রশ্নের গাইড ও উত্তর।",
      ),
      href: "/commerce.html?view=help",
      link: t("Open the Help Center", "সহায়তা কেন্দ্র খুলুন"),
    },
    {
      icon: "package",
      title: t("Order problem, return or refund", "অর্ডারের সমস্যা, ফেরত বা রিফান্ড"),
      body: t(
        "Open the order and choose Open dispute or Request a return, so the seller and Nook see the order with your message. Once a dispute is open, the seller has 5 days to respond.",
        "অর্ডারটি খুলে বিরোধ খুলুন বা ফেরতের আবেদন করুন বেছে নিন, যাতে বিক্রেতা ও Nook আপনার বার্তার সঙ্গে অর্ডারটিও দেখতে পায়। বিরোধ খোলা হলে বিক্রেতার উত্তর দিতে ৫ দিন সময় থাকে।",
      ),
      href: "/commerce.html?view=orders",
      link: t("Go to my orders", "আমার অর্ডারে যান"),
    },
    {
      icon: "heart",
      title: t("Buyer Protection", "ক্রেতা সুরক্ষা"),
      body: t(
        "What is covered, and for how long: 15 days after delivery for general issues, 90 days if the order never arrives.",
        "কী সুরক্ষিত এবং কতদিন: সাধারণ সমস্যার জন্য ডেলিভারির পর ১৫ দিন, অর্ডার না পৌঁছালে ৯০ দিন।",
      ),
      href: "/commerce.html?view=protection",
      link: t("Read Buyer Protection", "ক্রেতা সুরক্ষা পড়ুন"),
    },
  ];
  if (isSeller()) {
    methods.push({
      icon: "storefront",
      title: t("Seller support", "বিক্রেতা সহায়তা"),
      body: t(
        "The seller support form is in Seller Center, under Guides — it sends to the same Nook contact inbox as the form on this page.",
        "বিক্রেতা সহায়তার ফর্ম Seller Center-এর Guides অংশে আছে — এটি এই পেজের ফর্মের মতোই Nook-এর যোগাযোগ ইনবক্সে পাঠায়।",
      ),
      href: "/commerce.html?view=seller&tab=guides",
      link: t("Open seller support", "বিক্রেতা সহায়তা খুলুন"),
    });
  }
  return `<section class="surface pad" aria-labelledby="contact-methods-heading">
    <h2 id="contact-methods-heading">${t("Ways to reach Nook", "Nook-এর কাছে পৌঁছানোর উপায়")}</h2>
    <p class="muted contact-no-channel">${t(
      "Nook has no support email address or phone number yet — please do not write to any address you find for another marketplace; it will not reach Nook. Use the message form on this page, or the live routes below.",
      "Nook-এর এখনো কোনো সহায়তার ইমেইল ঠিকানা বা ফোন নম্বর নেই — অন্য কোনো মার্কেটপ্লেসের ঠিকানায় লিখবেন না; তা Nook-এ পৌঁছাবে না। এই পেজের বার্তার ফর্ম ব্যবহার করুন, অথবা নিচের চালু পথগুলো।",
    )}</p>
    <ul class="contact-methods">${methods
      .map(
        (m) => `<li class="contact-method">${glyph(m.icon)}<div class="contact-method-body">
          <h3>${esc(m.title)}</h3><p>${esc(m.body)}</p>
          <a href="${m.href}">${esc(m.link)}</a></div></li>`,
      )
      .join("")}</ul>
  </section>`;
}

/* In-memory snapshot so a suite.js repaint (boot, auth change) does
   not wipe typing. Never written to localStorage (brief §4.6). */
let formSnapshot = null;
/* Errors + status survive a suite.js boot repaint the same way the
   typed values do (help.js preserves its search query/focus). */
let lastErrors = {};
let lastStatusHTML = "";
let lastStatusKind = "";
/* In-flight guard: one POST at a time, button disabled meanwhile. */
let contactSubmitting = false;
let lastCopyText = "";

function formHTML() {
  const v = formSnapshot ?? {};
  const topic = TOPICS.some(([id]) => id === v.topic) ? v.topic : "";
  const field = (id, labelText, control, hint = "") => `
    <label for="contact-${id}">${esc(labelText)}${control}</label>
    ${hint ? `<small class="muted" id="contact-${id}-hint">${esc(hint)}</small>` : ""}
    <small class="contact-field-error" id="contact-${id}-error"${lastErrors[id] ? "" : " hidden"}>${esc(lastErrors[id] ?? "")}</small>`;
  return `<section class="surface pad" aria-labelledby="contact-form-heading">
    <h2 id="contact-form-heading">${t("Send a message", "বার্তা পাঠান")}</h2>
    <p class="muted contact-form-note">${t(
      "Your message goes to Nook's contact inbox. If Nook replies, it will be to the email address you give below. For an order problem, a dispute from the order is faster — the seller sees it too.",
      "আপনার বার্তা Nook-এর যোগাযোগ ইনবক্সে যাবে। Nook উত্তর দিলে তা নিচে দেওয়া ইমেইল ঠিকানায় পাঠানো হবে। অর্ডারের সমস্যার জন্য অর্ডার থেকে বিরোধ খোলা দ্রুততর — বিক্রেতাও তা দেখতে পায়।",
    )}</p>
    <form class="suite-form contact-form" data-contact-form novalidate>
      ${field("name", t("Full name *", "পুরো নাম *"),
        `<input id="contact-name" name="name" required maxlength="80" autocomplete="name" value="${esc(v.name ?? "")}" aria-describedby="contact-name-error">`)}
      ${field("email", t("Email address *", "ইমেইল ঠিকানা *"),
        `<input id="contact-email" name="email" type="email" required maxlength="200" autocomplete="email" placeholder="you@example.com" value="${esc(v.email ?? "")}" aria-describedby="contact-email-error">`)}
      ${field("topic", t("Topic *", "বিষয় *"),
        `<select id="contact-topic" name="topic" required aria-describedby="contact-topic-error">${TOPICS.map(
          ([id, en, bn]) => `<option value="${id}"${id === topic ? " selected" : ""}>${esc(t(en, bn))}</option>`,
        ).join("")}</select>`)}
      ${field("order", t("Order number (optional)", "অর্ডার নম্বর (ঐচ্ছিক)"),
        `<input id="contact-order" name="order" maxlength="40" autocomplete="off" value="${esc(v.order ?? "")}" aria-describedby="contact-order-hint contact-order-error">`,
        t("Only if your message is about an order.", "শুধু আপনার বার্তা কোনো অর্ডার নিয়ে হলে।"))}
      ${field("message", t("Message *", "বার্তা *"),
        `<textarea id="contact-message" name="message" required rows="6" maxlength="2000" aria-describedby="contact-message-hint contact-message-error">${esc(v.message ?? "")}</textarea>`,
        t("At least 20 characters. Do not include passwords or payment details.",
          "কমপক্ষে ২০ অক্ষর। পাসওয়ার্ড বা পেমেন্টের তথ্য লিখবেন না।"))}
      <div class="contact-status" data-contact-status data-kind="${esc(lastStatusKind)}" role="status" aria-live="polite"${lastStatusHTML ? "" : " hidden"}>${lastStatusHTML}</div>
      <button class="solid" type="submit" data-contact-submit>${t("Send message", "বার্তা পাঠান")}</button>
    </form>
  </section>`;
}

export function contactPage() {
  ensureContactCSS();
  return `<div data-contact-root>
    <nav class="crumb" aria-label="${esc(local("Breadcrumb"))}"><a href="/">${esc(local("Home"))}</a><span aria-hidden="true">›</span><span>${t("Contact", "যোগাযোগ")}</span></nav>
    <div class="suite-heading"><div><h1>${t("Contact Nook", "Nook-এর সঙ্গে যোগাযোগ")}</h1><p>${t(
      "Find the right route for your question — order problems, returns and refunds are handled from your order, so they reach the seller and Nook with the order attached.",
      "আপনার প্রশ্নের জন্য সঠিক পথটি বেছে নিন — অর্ডারের সমস্যা, ফেরত ও রিফান্ড আপনার অর্ডার থেকেই পরিচালিত হয়, যাতে সেগুলো অর্ডারের তথ্যসহ বিক্রেতা ও Nook-এর কাছে পৌঁছায়।",
    )}</p></div></div>
    <div class="contact-layout">${methodsHTML()}${formHTML()}</div>
  </div>`;
}

/* ---- Validation + real submit (POST /api/v1/contact) ---- */
const validEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);

function setFieldError(form, id, message) {
  if (message) lastErrors[id] = message; else delete lastErrors[id];
  const input = form.querySelector(`#contact-${id}`);
  const error = form.querySelector(`#contact-${id}-error`);
  if (input) {
    if (message) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
  }
  if (error) {
    error.textContent = message ?? "";
    error.hidden = !message;
  }
  return !message;
}

function validate(form) {
  const data = Object.fromEntries(new FormData(form).entries());
  const name = String(data.name ?? "").trim();
  const email = String(data.email ?? "").trim();
  const topic = String(data.topic ?? "");
  const order = String(data.order ?? "").trim();
  const message = String(data.message ?? "").trim();
  const checks = [
    ["name", name ? "" : t("Enter your name.", "আপনার নাম লিখুন।")],
    ["email", !email
      ? t("Enter your email address.", "আপনার ইমেইল ঠিকানা লিখুন।")
      : validEmail(email)
        ? ""
        : t("Enter a valid email address.", "সঠিক ইমেইল ঠিকানা লিখুন।")],
    ["topic", TOPICS.some(([id]) => id && id === topic) ? "" : t("Choose a topic.", "একটি বিষয় বেছে নিন।")],
    ["order", order.length <= 40 ? "" : t("Order number is too long.", "অর্ডার নম্বরটি অনেক লম্বা।")],
    ["message", message.length >= 20
      ? ""
      : t(`Write at least 20 characters (currently ${message.length}).`,
          `কমপক্ষে ২০ অক্ষর লিখুন (এখন ${bnDigits(message.length)} অক্ষর)।`)],
  ];
  let firstBad = null;
  for (const [id, message_] of checks) {
    if (!setFieldError(form, id, message_) && !firstBad) firstBad = id;
  }
  return { ok: !firstBad, firstBad, values: { name, email, topic, order, message } };
}

function showStatus(form, kind, html) {
  lastStatusKind = kind;
  lastStatusHTML = html;
  const status = form.querySelector("[data-contact-status]");
  if (status) {
    status.hidden = false;
    status.dataset.kind = kind;
    status.innerHTML = html;
    status.scrollIntoView?.({ block: "nearest" });
  }
}

async function handleContactSubmit(form) {
  if (contactSubmitting) return; /* duplicate-submit prevention */
  formSnapshot = Object.fromEntries(new FormData(form).entries());
  const { ok, firstBad, values } = validate(form);
  if (!ok) {
    showStatus(form, "error", `<p>${t(
        "Some fields need attention — check the messages under them. Nothing has been sent.",
        "কিছু ঘরে মনোযোগ দরকার — সেগুলোর নিচের বার্তা দেখুন। কিছুই পাঠানো হয়নি।",
      )}</p>`);
    form.querySelector(`#contact-${firstBad}`)?.focus();
    return;
  }
  const button = form.querySelector("[data-contact-submit]");
  const buttonLabel = button?.textContent;
  contactSubmitting = true;
  if (button) {
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.textContent = t("Sending…", "পাঠানো হচ্ছে…");
  }
  let httpStatus = 0;
  try {
    /* Raw fetch, not api(): success must mean exactly HTTP 200 from
       POST /api/v1/contact, with no retry/replay in between. */
    const res = await fetch("/api/v1/contact", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: values.name,
        email: values.email,
        topic: values.topic,
        ...(values.order ? { order_number: values.order } : {}),
        message: values.message,
      }),
      signal: AbortSignal.timeout(30000),
    });
    httpStatus = res.status;
    await res.text().catch(() => ""); /* drain; body not shown */
  } catch {
    httpStatus = 0; /* network failure / timeout — not sent */
  } finally {
    contactSubmitting = false;
    if (button) {
      button.disabled = false;
      button.removeAttribute("aria-busy");
      if (buttonLabel) button.textContent = buttonLabel;
    }
  }
  if (httpStatus === 200) {
    /* Stored in Nook's inbox — the only branch allowed to say so.
       Clear the form (and its in-memory snapshot) so the same
       message is not sent twice by accident. */
    formSnapshot = null;
    lastCopyText = "";
    form.reset();
    showStatus(form, "success", `<p><strong>${t(
        "Message sent — Nook has received it.",
        "বার্তা পাঠানো হয়েছে — Nook তা পেয়েছে।",
      )}</strong> ${t(
        "If Nook replies, it will be to the email address you gave. For an order problem, you can also open a dispute from the order.",
        "Nook উত্তর দিলে তা আপনার দেওয়া ইমেইল ঠিকানায় পাঠানো হবে। অর্ডারের সমস্যার জন্য অর্ডার থেকেও বিরোধ খুলতে পারেন।",
      )}</p>
    <div class="contact-status-links">
      <a class="quiet" href="/commerce.html?view=orders">${t("Go to my orders", "আমার অর্ডারে যান")}</a>
      <a class="quiet" href="/commerce.html?view=help">${t("Open the Help Center", "সহায়তা কেন্দ্র খুলুন")}</a>
    </div>`);
    return;
  }
  /* Any non-200: honest failure, text kept, copy fallback offered. */
  const reason = httpStatus === 429
    ? t("Too many messages from this connection in the last hour — please wait and try again later.",
        "গত এক ঘণ্টায় এই সংযোগ থেকে অনেক বার্তা পাঠানো হয়েছে — অনুগ্রহ করে অপেক্ষা করে পরে আবার চেষ্টা করুন।")
    : httpStatus === 400
      ? t("Nook's server rejected the message — check the fields and try again.",
          "Nook-এর সার্ভার বার্তাটি গ্রহণ করেনি — ঘরগুলো যাচাই করে আবার চেষ্টা করুন।")
      : t("Nook's server could not be reached or did not accept the message — please try again.",
          "Nook-এর সার্ভারে পৌঁছানো যায়নি বা সার্ভার বার্তাটি গ্রহণ করেনি — অনুগ্রহ করে আবার চেষ্টা করুন।");
  const topicLabel = TOPICS.find(([id]) => id === values.topic);
  lastCopyText = [
    `${t("Topic", "বিষয়")}: ${topicLabel ? t(topicLabel[1], topicLabel[2]) : values.topic}`,
    values.order ? `${t("Order number", "অর্ডার নম্বর")}: ${values.order}` : "",
    values.message,
  ].filter(Boolean).join("\n");
  showStatus(form, "error", `<p><strong>${t(
      "Your message has not been sent.",
      "আপনার বার্তা পাঠানো হয়নি।",
    )}</strong> ${esc(reason)} ${t(
      "Your text is still in the form. You can also copy it and paste it into a dispute on your order.",
      "আপনার লেখা এখনো ফর্মেই আছে। চাইলে কপি করে আপনার অর্ডারের বিরোধেও বসাতে পারেন।",
    )}</p>
    <div class="contact-status-links">
      <button type="button" class="quiet" data-contact-copy>${t("Copy message text", "বার্তার লেখা কপি করুন")}</button>
      <a class="quiet" href="/commerce.html?view=orders">${t("Go to my orders", "আমার অর্ডারে যান")}</a>
      <a class="quiet" href="/commerce.html?view=help">${t("Open the Help Center", "সহায়তা কেন্দ্র খুলুন")}</a>
    </div>
    <p class="muted" data-contact-copy-note></p>`);
}

/* Delegated, bound once: survives suite.js repaints and works whether
   D5 registers contactPage() in suite.js or only adds the script tag. */
let bound = false;
function bindContact() {
  if (bound) return;
  bound = true;
  document.addEventListener("submit", (event) => {
    const form = event.target.closest?.("[data-contact-form]");
    if (!form) return;
    event.preventDefault();
    handleContactSubmit(form);
  });
  document.addEventListener("click", async (event) => {
    const btn = event.target.closest?.("[data-contact-copy]");
    if (!btn || !lastCopyText) return;
    const note = btn.closest("[data-contact-status]")?.querySelector("[data-contact-copy-note]");
    try {
      await navigator.clipboard.writeText(lastCopyText);
      if (note) note.textContent = t("Copied — paste it into your dispute or help request.",
        "কপি হয়েছে — আপনার বিরোধ বা সহায়তার আবেদনে বসান।");
    } catch {
      if (note) note.textContent = t("Copy didn't work in this browser — select the message text and copy it manually.",
        "এই ব্রাউজারে কপি কাজ করেনি — বার্তার লেখা বেছে নিজে কপি করুন।");
    }
  });
  document.addEventListener("input", (event) => {
    const form = event.target.closest?.("[data-contact-form]");
    if (!form) return;
    formSnapshot = Object.fromEntries(new FormData(form).entries());
    lastStatusHTML = "";
    lastStatusKind = "";
    /* Clear a field's error as soon as it is being fixed. */
    const id = event.target.id?.replace(/^contact-/, "");
    if (id) setFieldError(form, id, "");
  });
}

/* ---- Take over view=contact after suite.js paints (help.js shape) ---- */
function mountContact() {
  const q = new URLSearchParams(location.search);
  if ((q.get("view") || "") !== "contact") return false;
  const main = $("suite-main");
  if (!main || main.querySelector("[data-contact-root]")) return false;
  main.innerHTML = contactPage();
  for (const id of Object.keys(lastErrors)) {
    main.querySelector(`#contact-${id}`)?.setAttribute("aria-invalid", "true");
  }
  document.title = `${t("Contact Nook", "Nook-এর সঙ্গে যোগাযোগ")} · Nook Market`;
  return true;
}

let watchObs = null;
function watchMain() {
  if (watchObs) return;
  const main = $("suite-main");
  if (!main) return;
  watchObs = new MutationObserver(() => {
    if (new URLSearchParams(location.search).get("view") !== "contact") {
      watchObs.disconnect();
      watchObs = null;
      return;
    }
    mountContact();
  });
  watchObs.observe(main, { childList: true });
}

function boot() {
  bindContact();
  if (new URLSearchParams(location.search).get("view") !== "contact") return;
  ensureContactCSS();
  if (mountContact()) {
    watchMain();
    return;
  }
  let tries = 0;
  const timer = setInterval(() => {
    tries += 1;
    if (mountContact() || tries > 120) {
      clearInterval(timer);
      watchMain();
    }
  }, 250);
  watchMain();
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
}
