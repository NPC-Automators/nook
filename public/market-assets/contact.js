/* Nook Market Contact page (view=contact) — info-pages council D1.
 *
 * Pattern: same takeover shape as help.js. This module renders into
 * #suite-main when the URL view is `contact`, re-mounts if suite.js
 * repaints over it, and also exports contactPage() so D5 can register
 * it in suite.js's pages map instead (the data-contact-root guard
 * makes the two routes coexist without double-rendering).
 *
 * Honesty rules, enforced throughout:
 * - There is NO contact endpoint in the backend (checked 2026-12-08:
 *   backend/src/routes/* has no contact/support route, and
 *   slice_b4.rs states "no help/contact table exists in the backend"),
 *   no verified support email, phone number, address or hours
 *   anywhere in the repo. None are invented here.
 * - The message form therefore never claims delivery. It validates,
 *   then says plainly that the message has NOT been sent and points
 *   to the routes that do work (Help Center, order dispute/return,
 *   Buyer Protection). Nothing typed is saved to localStorage or
 *   logged; the only copy action is an explicit user-clicked
 *   "Copy message text" so the text can be pasted into a dispute.
 * - When a real endpoint lands (e.g. POST /api/v1/contact), replace
 *   the honest-notice branch in handleContactSubmit() with the real
 *   request and only then show a sent confirmation / "Send" label.
 * - Seller support (Seller Center → Guides) is shown only to a
 *   signed-in seller/admin, and with its real limitation stated:
 *   that form currently saves only in the browser (seller.js
 *   seller-support writes localStorage; there is no endpoint).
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
        "The seller support form is in Seller Center, under Guides. Note: it currently saves only in your browser — Nook does not receive it yet.",
        "বিক্রেতা সহায়তার ফর্ম Seller Center-এর Guides অংশে আছে। মনে রাখবেন: এটি এখন শুধু আপনার ব্রাউজারেই সংরক্ষিত হয় — Nook এখনো তা পায় না।",
      ),
      href: "/commerce.html?view=seller&tab=guides",
      link: t("Open seller support", "বিক্রেতা সহায়তা খুলুন"),
    });
  }
  return `<section class="surface pad" aria-labelledby="contact-methods-heading">
    <h2 id="contact-methods-heading">${t("Ways to reach Nook", "Nook-এর কাছে পৌঁছানোর উপায়")}</h2>
    <p class="muted contact-no-channel">${t(
      "Nook has no support email address or phone number yet — please do not write to any address you find for another marketplace; it will not reach Nook. The routes below are live on this site.",
      "Nook-এর এখনো কোনো সহায়তার ইমেইল ঠিকানা বা ফোন নম্বর নেই — অন্য কোনো মার্কেটপ্লেসের ঠিকানায় লিখবেন না; তা Nook-এ পৌঁছাবে না। নিচের পথগুলো এই সাইটে চালু আছে।",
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
    <div class="policy-divergence contact-form-note"><strong>${t("Please read first:", "আগে পড়ুন:")}</strong> ${t(
      "messages from this form can't be delivered yet — Nook has no contact inbox. Nothing you write here is sent or saved, and Nook will not see it. For an order problem, open a dispute from the order; for other questions, start in the Help Center.",
      "এই ফর্মের বার্তা এখনো পৌঁছে দেওয়া যায় না — Nook-এর কোনো যোগাযোগ ইনবক্স নেই। এখানে যা লিখবেন তা পাঠানো বা সংরক্ষণ করা হয় না, Nook তা দেখবে না। অর্ডারের সমস্যার জন্য অর্ডার থেকে বিরোধ খুলুন; অন্য প্রশ্নের জন্য সহায়তা কেন্দ্র থেকে শুরু করুন।",
    )}</div>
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
      <div class="contact-status" data-contact-status role="status" aria-live="polite"${lastStatusHTML ? "" : " hidden"}>${lastStatusHTML}</div>
      <button class="solid" type="submit">${t("Check and prepare message", "যাচাই করে বার্তা প্রস্তুত করুন")}</button>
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

/* ---- Validation + honest submit ---- */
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

function handleContactSubmit(form) {
  formSnapshot = Object.fromEntries(new FormData(form).entries());
  const status = form.querySelector("[data-contact-status]");
  const { ok, firstBad, values } = validate(form);
  if (!ok) {
    lastStatusHTML = `<p>${t(
        "Some fields need attention — check the messages under them. Nothing has been sent.",
        "কিছু ঘরে মনোযোগ দরকার — সেগুলোর নিচের বার্তা দেখুন। কিছুই পাঠানো হয়নি।",
      )}</p>`;
    if (status) { status.hidden = false; status.innerHTML = lastStatusHTML; }
    form.querySelector(`#contact-${firstBad}`)?.focus();
    return;
  }
  /* No endpoint exists, so this is the honest end state — never a
     fake "sent". Replace with a real POST when one lands. */
  if (status) {
    const topicLabel = TOPICS.find(([id]) => id === values.topic);
    status.hidden = false;
    lastStatusHTML = `<p><strong>${t("Your message is ready, but it has not been sent.", "আপনার বার্তা প্রস্তুত, কিন্তু পাঠানো হয়নি।")}</strong> ${t(
      "Nook can't receive contact messages yet, so nobody at Nook will see this. Copy the text and paste it into a dispute on your order, or start in the Help Center.",
      "Nook এখনো যোগাযোগের বার্তা গ্রহণ করতে পারে না, তাই Nook-এর কেউ এটি দেখবে না। লেখাটি কপি করে আপনার অর্ডারের বিরোধে বসান, অথবা সহায়তা কেন্দ্র থেকে শুরু করুন।",
    )}</p>
    <div class="contact-status-links">
      <button type="button" class="quiet" data-contact-copy>${t("Copy message text", "বার্তার লেখা কপি করুন")}</button>
      <a class="quiet" href="/commerce.html?view=orders">${t("Go to my orders", "আমার অর্ডারে যান")}</a>
      <a class="quiet" href="/commerce.html?view=help">${t("Open the Help Center", "সহায়তা কেন্দ্র খুলুন")}</a>
    </div>
    <p class="muted" data-contact-copy-note></p>`;
    status.innerHTML = lastStatusHTML;
    const copyText = [
      `${t("Topic", "বিষয়")}: ${topicLabel ? t(topicLabel[1], topicLabel[2]) : values.topic}`,
      values.order ? `${t("Order number", "অর্ডার নম্বর")}: ${values.order}` : "",
      values.message,
    ].filter(Boolean).join("\n");
    lastCopyText = copyText;
    status.scrollIntoView?.({ block: "nearest" });
  }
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
