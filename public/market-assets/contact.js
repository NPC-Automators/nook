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

/* Inline outline icons (same stroke family as rtn-/hlp- redesigns). */
const svgIcon = (paths) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const CTC_ICONS = {
  headset: svgIcon('<path d="M4 13a8 8 0 0 1 16 0"/><rect x="2.5" y="13" width="4" height="7" rx="2"/><rect x="17.5" y="13" width="4" height="7" rx="2"/><path d="M19.5 20a3 3 0 0 1-3 2h-2.5"/>'),
  chat: svgIcon('<path d="M21 12a8 8 0 0 1-8 8H4l-1 1V12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8z"/><path d="M8.5 12h.01M12 12h.01M15.5 12h.01" stroke-width="2.6"/>'),
  help: svgIcon('<circle cx="12" cy="12" r="9"/><path d="M9.5 9.3A2.6 2.6 0 1 1 12 12.4V14"/><path d="M12 17.2h.01" stroke-width="2.6"/>'),
  package: svgIcon('<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5l8 4.5 8-4.5M12 12v9"/>'),
  shield: svgIcon('<path d="M12 3l7 3v6c0 4.5-3 7.6-7 9-4-1.4-7-4.5-7-9V6z"/><path d="M9 12l2.2 2.2L15.5 10"/>'),
  storefront: svgIcon('<path d="M4 10l1.2-5h13.6L20 10"/><path d="M4 10a2.7 2.7 0 0 0 5.3 0 2.7 2.7 0 0 0 5.4 0 2.7 2.7 0 0 0 5.3 0"/><path d="M5.5 13.5V20h13v-6.5M9.5 20v-4h5v4"/>'),
  user: svgIcon('<circle cx="12" cy="8" r="3.6"/><path d="M5 20a7 7 0 0 1 14 0"/>'),
  mail: svgIcon('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m4 7 8 6 8-6"/>'),
  order: svgIcon('<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 8h6M9 12h6M9 16h4"/>'),
  send: svgIcon('<path d="m21 3-7.5 18-3.7-7.8L2 9.5z"/><path d="M21 3 9.8 13.2"/>'),
};
const glyph = (name) => CTC_ICONS[name] ?? "";

/* ---- Page CSS (layout only; every colour is an existing token) ---- */
let contactCssDone = false;
function ensureContactCSS() {
  if (contactCssDone || !document.head) return;
  contactCssDone = true;
  const style = document.createElement("style");
  style.id = "contact-css";
  style.textContent = [
    /* Contact visual QA V2 2026-12-13: approved-reference geometry,
       supplied hero SVG + transparent support cutout, and a dark
       footer variant scoped to this page only. ctc- prefix. */
    "body.ctc-contact-view #suite-main{padding-top:12px;padding-bottom:22px}",
    ".ctc-page{max-width:1320px;margin:0 auto}",
    ".ctc-page .crumb{margin-bottom:12px}",
    ".ctc-hero{position:relative;display:grid;grid-template-columns:minmax(0,1fr) minmax(300px,520px);align-items:center;gap:24px;min-height:198px;margin-inline:calc(50% - 50vw);padding:12px max(var(--gutter),calc((100vw - 1320px)/2));overflow:hidden;background:radial-gradient(620px 240px at 88% 8%,#FFE7DA 0,rgba(255,231,218,0) 68%),radial-gradient(520px 220px at 58% 115%,#FFEDE4 0,rgba(255,237,228,0) 70%),linear-gradient(100deg,#FFF8F4 0%,#FFF1E9 58%,#FFE9DD 100%)}",
    ".ctc-hero::after{content:'';position:absolute;right:-90px;bottom:-118px;width:520px;height:220px;border-radius:50%;background:rgba(255,255,255,.38);pointer-events:none}",
    ".ctc-hero-copy{position:relative;z-index:1;min-width:0}",
    ".ctc-hero h1{margin:0 0 12px;font-size:clamp(34px,3.2vw,46px);line-height:1.05}",
    ".ctc-hero p{margin:0;color:#4F4F58;font-size:15.5px;line-height:1.5;max-width:620px}",
    ".ctc-hero-art{position:relative;z-index:1;min-width:0;display:flex;justify-content:flex-end}",
    ".ctc-hero-svg{width:min(100%,470px);height:auto;max-height:174px;object-fit:contain;display:block}",
    ".ctc-layout{display:grid;grid-template-columns:minmax(0,40fr) minmax(0,60fr);gap:14px;align-items:stretch;margin-top:16px}",
    ".ctc-card{background:#fff;border:1px solid #EDE3DE;border-radius:14px;padding:24px 26px;min-width:0;box-shadow:0 8px 24px rgba(84,38,18,.035)}",
    ".ctc-card-head{display:flex;gap:14px;align-items:flex-start;margin-bottom:4px}",
    ".ctc-card-icon{flex:none;width:44px;height:44px;color:var(--red);display:grid;place-items:center}",
    ".ctc-card-icon svg{width:36px;height:36px}",
    ".ctc-card h2{margin:3px 0 6px;font-size:22px}",
    ".ctc-card-sub{margin:0;color:var(--muted);font-size:13.5px;line-height:1.5}",
    ".ctc-methods{list-style:none;margin:6px 0 0;padding:0;display:grid}",
    ".ctc-method{display:flex;gap:16px;align-items:center;padding:15px 0;border-top:1px solid var(--line);min-width:0}",
    ".ctc-method:first-child{border-top:0}",
    ".ctc-method:last-child{padding-bottom:0}",
    ".ctc-method-icon{flex:none;width:70px;height:70px;border-radius:50%;background:#FFF0E7;color:var(--red);display:grid;place-items:center}",
    ".ctc-method-icon svg{width:34px;height:34px}",
    ".ctc-method-body{min-width:0;display:grid;gap:3px;justify-items:start}",
    ".ctc-method-body h3{margin:0;font-size:15.5px}",
    ".ctc-method-body p{margin:0;color:var(--muted);font-size:13.5px;line-height:1.5;overflow-wrap:anywhere}",
    ".ctc-method-body a{display:inline-flex;align-items:center;gap:6px;min-height:24px;color:var(--red-text);font-weight:750;text-decoration:none}",
    ".ctc-method-body a:hover{text-decoration:underline}",
    ".ctc-form-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:13px 16px;margin-top:16px}",
    ".ctc-field{display:grid;gap:5px;min-width:0;align-content:start}",
    ".ctc-field-wide{grid-column:1/-1}",
    ".ctc-control{position:relative;display:block;min-width:0}",
    ".ctc-control>svg{position:absolute;left:13px;top:50%;width:18px;height:18px;transform:translateY(-50%);color:#8A8A93;pointer-events:none}",
    ".ctc-form input,.ctc-form select,.ctc-form textarea{border:1px solid #E4E4E7;border-radius:9px;width:100%;background:#fff}",
    ".ctc-form .ctc-control input{padding-left:40px}",
    ".ctc-form textarea{min-height:128px;resize:vertical;padding:12px 14px}",
    ".ctc-form .ctc-submit{justify-self:start;border-radius:999px;padding:13px 30px;font-size:15px;display:inline-flex;align-items:center;gap:9px;min-height:48px;min-width:196px;justify-content:center}",
    ".ctc-submit svg{width:18px;height:18px}",
    ".contact-field-error{color:var(--error);font-weight:700;font-size:13px}",
    ".contact-form [aria-invalid=\"true\"]{border-color:var(--error)}",
    ".contact-status{border:1px solid var(--ax-yellow);background:var(--ax-cream);border-radius:10px;padding:12px 14px;display:grid;gap:8px;justify-items:start}",
    ".contact-status[data-kind=\"success\"]{border-color:var(--ax-green);background:var(--ax-green-soft)}",
    ".contact-status[data-kind=\"error\"]{border-color:var(--error-border);background:var(--error-bg)}",
    ".contact-form button[type=\"submit\"][disabled]{opacity:.6;cursor:wait}",
    ".contact-status p{margin:0;overflow-wrap:anywhere}",
    ".contact-status-links{display:flex;flex-wrap:wrap;gap:8px}",
    ".ctc-support{position:relative;display:flex;align-items:center;gap:24px;min-height:154px;background:linear-gradient(100deg,#FFF3EC,#FFEDE3);border:1px solid #FFE0D0;border-radius:16px;padding:0 28px;margin-top:16px;overflow:hidden}",
    ".ctc-support-icon{flex:none;width:58px;height:58px;color:var(--red);display:grid;place-items:center;margin-bottom:18px}",
    ".ctc-support-icon svg{width:52px;height:52px}",
    ".ctc-support-copy{flex:1;min-width:0;margin-bottom:18px}",
    ".ctc-support-copy h2{margin:0 0 5px;font-size:22px}",
    ".ctc-support-copy p{margin:0;color:#55555F;font-size:14px;line-height:1.5;max-width:430px}",
    ".ctc-support-cta{flex:none;border:1.5px solid var(--red);color:var(--red-text);background:transparent;border-radius:999px;padding:12px 26px;font:inherit;font-weight:800;font-size:14.5px;cursor:pointer;display:inline-flex;align-items:center;gap:8px;min-height:48px;margin-bottom:18px}",
    ".ctc-support-cta:hover{background:#fff}",
    ".ctc-support-agent{flex:none;align-self:flex-end;display:flex;align-items:flex-end;gap:14px;height:154px}",
    ".ctc-support-bubble{position:relative;background:#FFE3D3;border-radius:16px;padding:14px 18px;font-weight:800;font-size:15px;line-height:1.3;color:var(--ink);max-width:132px;margin-bottom:38px}",
    ".ctc-support-bubble::after{content:'';position:absolute;right:-7px;bottom:22px;width:16px;height:16px;background:#FFE3D3;transform:rotate(45deg);border-radius:3px}",
    ".ctc-support-img{height:154px;width:auto;max-width:170px;object-fit:contain;object-position:bottom right;background:transparent;border:0;display:block}",
    ".ctc-page a:focus-visible,.ctc-page button:focus-visible,.ctc-form input:focus-visible,.ctc-form select:focus-visible,.ctc-form textarea:focus-visible{outline:2px solid var(--red);outline-offset:2px}",
    /* Dark footer: contact page only. Existing links are moved, not
       duplicated, by ensureContactFooter(); restore on view change. */
    "body.ctc-contact-view .suite-footer.ctc-dark-footer{background:#202027;color:#C9C9D1;border-top:0;padding:28px max(var(--gutter),calc((100vw - 1320px)/2)) 0;font-size:13px}",
    ".ctc-footer-main{display:grid;grid-template-columns:1.35fr 1fr 1.08fr 1fr 1.02fr 1.12fr;gap:30px;align-items:start;padding-bottom:20px}",
    ".ctc-footer-brand{min-width:0}",
    ".ctc-footer-logo{display:inline-block;color:#fff;font-size:39px;line-height:1;font-weight:850;letter-spacing:-.055em;text-decoration:none}",
    ".ctc-footer-logo span{color:var(--red)}",
    ".ctc-footer-copy{margin:12px 0 0;color:#D8D8DE;font-size:12.5px}",
    ".ctc-dark-footer .footer-seo{max-width:250px;margin:12px 0 0;padding:0;border:0;color:#A9A9B3;font-size:11.5px;line-height:1.55}",
    ".ctc-footer-col{min-width:0}",
    ".ctc-footer-col h2{margin:4px 0 12px;color:#fff;font-size:14px;font-weight:800;letter-spacing:-.01em}",
    ".ctc-footer-col a{display:flex;align-items:center;min-height:28px;color:#C9C9D1;text-decoration:none;line-height:1.35}",
    ".ctc-footer-col a:hover{color:#fff;text-decoration:underline}",
    ".ctc-footer-pay{margin-top:8px}",
    ".ctc-footer-pay h2{margin-bottom:4px}",
    ".ctc-footer-pay span{display:block;color:#A9A9B3;font-size:11.5px;line-height:1.35;padding:1px 0}",
    ".ctc-footer-trending .search-chips{display:flex;flex-wrap:wrap;gap:7px}",
    ".ctc-footer-trending .search-chips a{display:inline-flex;min-height:30px;padding:5px 10px;border:1px solid #3A3A44;border-radius:999px;background:#26262F;color:#D8D8DE;font-size:12px}",
    ".ctc-footer-trending .search-chips a:hover{border-color:#777784;text-decoration:none}",
    ".ctc-footer-badges{display:grid;gap:9px}",
    ".ctc-footer-badges span{display:flex;align-items:center;min-height:40px;padding:8px 12px;border:1px solid #4A4A55;border-radius:8px;background:#17171D;color:#fff;font-size:12.5px;font-weight:700;line-height:1.3}",
    ".ctc-dark-footer .footer-legal{border-top:1px solid #34343E;padding:12px 0 14px;display:flex;gap:8px 22px;flex-wrap:wrap;justify-content:center;align-items:center;color:#C9C9D1}",
    "body.ctc-contact-view .suite-footer.ctc-dark-footer .footer-legal a,body.ctc-contact-view .suite-footer.ctc-dark-footer .footer-legal button{display:inline-flex;align-items:center;min-height:30px;color:#D8D8DE;text-decoration:none;background:none;border:0;font:inherit;cursor:pointer}",
    ".ctc-dark-footer .footer-legal>span{color:#fff;font-weight:750}",
    "body.ctc-contact-view .suite-footer.ctc-dark-footer .footer-legal button{min-height:30px!important;padding:0!important;color:#D8D8DE!important;font-size:13px!important}",
    ".ctc-dark-footer .footer-legal a:hover,.ctc-dark-footer .footer-legal button:hover{color:#fff;text-decoration:underline}",
    "@media (max-width:1099px){.ctc-layout{grid-template-columns:minmax(0,1fr)}.ctc-hero{grid-template-columns:minmax(0,1fr) minmax(240px,380px)}.ctc-footer-main{grid-template-columns:repeat(3,minmax(0,1fr))}.ctc-support{display:grid;grid-template-columns:auto minmax(230px,1fr) auto;gap:18px;padding-top:22px}.ctc-support-icon,.ctc-support-copy,.ctc-support-cta{margin-bottom:0}.ctc-support-agent{grid-column:1/-1;justify-content:flex-end;height:140px}.ctc-support-img{height:140px}.ctc-support-bubble{margin-bottom:30px}}",
    "@media (max-width:767px){body.ctc-contact-view #suite-main{padding-top:8px}.ctc-hero{grid-template-columns:minmax(0,1fr);min-height:0;padding-top:26px;padding-bottom:18px;gap:8px}.ctc-hero h1{font-size:34px}.ctc-hero p{font-size:14px}.ctc-hero-art{justify-content:flex-end}.ctc-hero-svg{width:190px;max-height:110px}.ctc-card{padding:20px 18px}.ctc-method-icon{width:56px;height:56px}.ctc-method-icon svg{width:28px;height:28px}.ctc-form-grid{grid-template-columns:minmax(0,1fr)}.ctc-form .ctc-submit{justify-self:stretch;width:100%}.ctc-support{display:grid;grid-template-columns:auto minmax(0,1fr);gap:14px;padding:20px 18px 0}.ctc-support-icon{width:46px;height:46px;margin:0}.ctc-support-icon svg{width:42px;height:42px}.ctc-support-copy{margin:0}.ctc-support-cta{grid-column:1/-1;justify-content:center;margin:0}.ctc-support-agent{grid-column:1/-1;justify-content:flex-end;height:132px;width:100%}.ctc-support-bubble{margin-bottom:30px}.ctc-support-img{height:132px}.ctc-footer-main{grid-template-columns:repeat(2,minmax(0,1fr));gap:26px 20px}.ctc-footer-brand,.ctc-footer-download{grid-column:1/-1}.ctc-dark-footer .footer-seo{max-width:none}.ctc-footer-col a,.ctc-dark-footer .footer-legal a{min-height:44px}body.ctc-contact-view .suite-footer.ctc-dark-footer .footer-legal button{min-height:44px!important}.ctc-footer-trending .search-chips a{min-height:38px}}",
    "@media (max-width:380px){.ctc-method{gap:12px}.ctc-method-icon{width:48px;height:48px}.ctc-card-head{gap:10px}.ctc-card-icon{width:36px;height:36px}.ctc-support-bubble{font-size:13.5px;padding:11px 13px}}",
    "@media (prefers-reduced-motion:reduce){.ctc-page *{transition:none!important;animation:none!important}}",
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
      icon: "help",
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
      icon: "shield",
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
  return `<section class="ctc-card" aria-labelledby="contact-methods-heading">
    <div class="ctc-card-head"><span class="ctc-card-icon">${CTC_ICONS.headset}</span><div>
    <h2 id="contact-methods-heading">${t("Ways to reach Nook", "Nook-এর কাছে পৌঁছানোর উপায়")}</h2>
    <p class="ctc-card-sub">${t(
      "Find the right option for your question — we're here to help. Nook has no public support email or phone number yet.",
      "আপনার প্রশ্নের জন্য সঠিক পথটি বেছে নিন — আমরা সাহায্যের জন্য আছি। Nook-এর এখনো কোনো প্রকাশ্য সহায়তার ইমেইল বা ফোন নম্বর নেই।",
    )}</p></div></div>
    <ul class="ctc-methods">${methods
      .map(
        (m) => `<li class="ctc-method"><span class="ctc-method-icon">${glyph(m.icon)}</span><div class="ctc-method-body">
          <h3>${esc(m.title)}</h3><p>${esc(m.body)}</p>
          <a href="${m.href}">${esc(m.link)} <svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></a></div></li>`,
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
  const field = (id, labelText, control, hint = "", wide = false, icon = "") => `
    <div class="ctc-field${wide ? " ctc-field-wide" : ""}">
    <label for="contact-${id}">${esc(labelText)}${icon ? `<span class="ctc-control">${glyph(icon)}${control}</span>` : control}</label>
    ${hint ? `<small class="muted" id="contact-${id}-hint">${esc(hint)}</small>` : ""}
    <small class="contact-field-error" id="contact-${id}-error"${lastErrors[id] ? "" : " hidden"}>${esc(lastErrors[id] ?? "")}</small>
    </div>`;
  return `<section class="ctc-card" aria-labelledby="contact-form-heading">
    <div class="ctc-card-head"><span class="ctc-card-icon">${CTC_ICONS.chat}</span><div>
    <h2 id="contact-form-heading">${t("Send a message", "বার্তা পাঠান")}</h2>
    <p class="ctc-card-sub">${t(
      "Your message goes to Nook's contact inbox. If Nook replies, it will be to the email address you give below. For an order problem, a dispute from the order is faster — the seller sees it too.",
      "আপনার বার্তা Nook-এর যোগাযোগ ইনবক্সে যাবে। Nook উত্তর দিলে তা নিচে দেওয়া ইমেইল ঠিকানায় পাঠানো হবে। অর্ডারের সমস্যার জন্য অর্ডার থেকে বিরোধ খোলা দ্রুততর — বিক্রেতাও তা দেখতে পায়।",
    )}</p></div></div>
    <form class="suite-form contact-form ctc-form" data-contact-form novalidate>
      <div class="ctc-form-grid">
      ${field("name", t("Full name *", "পুরো নাম *"),
        `<input id="contact-name" name="name" required maxlength="80" autocomplete="name" placeholder="${esc(t("Your full name", "আপনার পুরো নাম"))}" value="${esc(v.name ?? "")}" aria-describedby="contact-name-error">`, "", false, "user")}
      ${field("email", t("Email address *", "ইমেইল ঠিকানা *"),
        `<input id="contact-email" name="email" type="email" required maxlength="200" autocomplete="email" placeholder="you@example.com" value="${esc(v.email ?? "")}" aria-describedby="contact-email-error">`, "", false, "mail")}
      ${field("topic", t("Topic *", "বিষয় *"),
        `<select id="contact-topic" name="topic" required aria-describedby="contact-topic-error">${TOPICS.map(
          ([id, en, bn]) => `<option value="${id}"${id === topic ? " selected" : ""}>${esc(t(en, bn))}</option>`,
        ).join("")}</select>`)}
      ${field("order", t("Order number (optional)", "অর্ডার নম্বর (ঐচ্ছিক)"),
        `<input id="contact-order" name="order" maxlength="40" autocomplete="off" placeholder="e.g. NK-20260101-0001" value="${esc(v.order ?? "")}" aria-describedby="contact-order-hint contact-order-error">`,
        t("Only if your message is about an order.", "শুধু আপনার বার্তা কোনো অর্ডার নিয়ে হলে।"), false, "order")}
      ${field("message", t("Message *", "বার্তা *"),
        `<textarea id="contact-message" name="message" required rows="6" maxlength="2000" placeholder="${esc(t("Tell us how we can help you…", "বলুন, আমরা কীভাবে সাহায্য করতে পারি…"))}" aria-describedby="contact-message-hint contact-message-error">${esc(v.message ?? "")}</textarea>`,
        t("At least 20 characters. Do not include passwords or payment details.",
          "কমপক্ষে ২০ অক্ষর। পাসওয়ার্ড বা পেমেন্টের তথ্য লিখবেন না।"), true)}
      <div class="contact-status ctc-field-wide" data-contact-status data-kind="${esc(lastStatusKind)}" role="status" aria-live="polite"${lastStatusHTML ? "" : " hidden"}>${lastStatusHTML}</div>
      <div class="ctc-field-wide"><button class="solid ctc-submit" type="submit" data-contact-submit>${CTC_ICONS.send}${t("Send message", "বার্তা পাঠান")} <svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></button></div>
      </div>
    </form>
  </section>`;
}

/* ---- Contact-only dark footer (approved reference) ----
   The shared commerce footer stays untouched on every other view.
   On Contact, its existing link/badge/legal nodes are MOVED into
   the reference's dark column layout (no duplicated or invented
   links, no fake social/store destinations), then restored to
   their exact original parents if the view changes without a
   reload. App badges say "coming soon" because that is the real
   state; there is no separate app strip on this page. */
let contactFooterState = null;

function ensureContactFooter() {
  if (typeof document === "undefined" || !document.body) return;
  if (new URLSearchParams(location.search).get("view") !== "contact") return;
  document.body.classList.add("ctc-contact-view");
  const footer = document.querySelector(".suite-footer");
  if (!footer || contactFooterState) return;

  const moves = [];
  const move = (node, parent) => {
    if (!node || !parent) return;
    moves.push({ node, parent: node.parentNode, next: node.nextSibling });
    parent.append(node);
  };
  const byI18n = (key) => footer.querySelector(`[data-i18n="${CSS.escape(key)}"]`);
  const make = (tag, className, text = "") => {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text) el.textContent = text;
    return el;
  };
  const column = (className = "") => make("div", `ctc-footer-col ${className}`.trim());
  const heading = (text) => make("h2", "", text);

  const main = make("div", "ctc-footer-main");

  const brand = make("div", "ctc-footer-brand");
  const logo = make("a", "ctc-footer-logo");
  logo.href = "/";
  logo.setAttribute("aria-label", t("Nook Market home", "Nook Market হোম"));
  logo.innerHTML = "nook<span>.</span>";
  brand.append(logo, make("p", "ctc-footer-copy", t("© 2026 Nook. All rights reserved.", "© ২০২৬ Nook। সর্বস্বত্ব সংরক্ষিত।")));
  move(footer.querySelector(".footer-seo"), brand);

  const quick = column();
  quick.append(heading(t("Quick Links", "দ্রুত লিঙ্ক")));
  for (const key of ["What is Nook Market?", "Contact", "All categories", "Today's deals", "Wholesale", "Suppliers"]) {
    move(byI18n(key), quick);
  }

  const customer = column();
  move(byI18n("Customer service"), customer);
  for (const key of ["Help center", "Buyer protection", "Shipping Policy", "Return & refund", "Track your order"]) {
    move(byI18n(key), customer);
  }

  const shop = column();
  move(byI18n("Shopping with us"), shop);
  /* storefront.js may already have relabelled the seller link and
     removed its data-i18n; its data-seller-footer hook is stable. */
  move(footer.querySelector("[data-seller-footer]") ?? byI18n("Sell on Nook"), shop);
  for (const key of ["Affiliate programme", "Seller Center"]) {
    move(byI18n(key), shop);
  }
  const pay = make("div", "ctc-footer-pay");
  move(byI18n("Pay with"), pay);
  move(byI18n("Cash on delivery · Card · Mobile wallet"), pay);
  move(byI18n("No live payments are collected."), pay);
  shop.append(pay);

  const trending = column("ctc-footer-trending");
  move(byI18n("Trending searches"), trending);
  move(footer.querySelector(".footer-trending .search-chips"), trending);

  const download = column("ctc-footer-download");
  download.append(heading(t("Download Our App", "আমাদের অ্যাপ ডাউনলোড করুন")));
  const badges = footer.querySelector(".app-promo .footer-app-badges");
  if (badges) badges.classList.add("ctc-footer-badges");
  move(badges, download);

  main.append(brand, quick, customer, shop, trending, download);
  const legal = footer.querySelector(".footer-legal");
  contactFooterState = { footer, moves, originalChildren: [...footer.childNodes] };
  footer.classList.add("ctc-dark-footer");
  footer.replaceChildren(main, ...(legal ? [legal] : []));
}

function restoreContactFooter() {
  document.body?.classList.remove("ctc-contact-view");
  if (!contactFooterState) return;
  const { footer, moves, originalChildren } = contactFooterState;
  contactFooterState = null;
  for (const { node, parent, next } of [...moves].reverse()) {
    if (!parent) continue;
    if (next && next.parentNode === parent) parent.insertBefore(node, next);
    else parent.append(node);
  }
  footer.querySelector(".ctc-footer-badges")?.classList.remove("ctc-footer-badges");
  footer.classList.remove("ctc-dark-footer");
  footer.replaceChildren(...originalChildren);
}

export function contactPage() {
  ensureContactCSS();
  ensureContactFooter();
  return `<div class="ctc-page" data-contact-root>
    <nav class="crumb" aria-label="${esc(local("Breadcrumb"))}"><a href="/">${esc(local("Home"))}</a><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg><span>${t("Contact", "যোগাযোগ")}</span></nav>
    <section class="ctc-hero"><div class="ctc-hero-copy"><h1>${t("Contact Nook", "Nook-এর সঙ্গে যোগাযোগ")}</h1><p>${t(
      "We're here to help! Reach out to us for any questions, support, or feedback.",
      "আমরা সাহায্যের জন্য আছি! যেকোনো প্রশ্ন, সহায়তা বা মতামতের জন্য আমাদের সঙ্গে যোগাযোগ করুন।",
    )}</p></div><div class="ctc-hero-art"><img class="ctc-hero-svg" src="/market-assets/contact-hero-illustration.svg" alt="${esc(t("Support headset, message bubble and envelope illustration", "সাপোর্ট হেডসেট, বার্তা ও খামের ছবি"))}" width="520" height="220"></div></section>
    <div class="ctc-layout">${methodsHTML()}${formHTML()}</div>
    <section class="ctc-support"><span class="ctc-support-icon">${CTC_ICONS.headset}</span>
      <div class="ctc-support-copy"><h2>${t("Need help?", "সাহায্য দরকার?")}</h2><p>${t(
        "For a specific order, opening a dispute from that order is the fastest route. For general questions, send a message using the form above.",
        "নির্দিষ্ট অর্ডারের জন্য সেই অর্ডার থেকে বিরোধ খোলাই সবচেয়ে দ্রুত পথ। সাধারণ প্রশ্নের জন্য উপরের ফর্মে বার্তা পাঠান।",
      )}</p></div>
      <button type="button" class="ctc-support-cta" data-ctc-scroll>${t("Contact Support", "সাপোর্টে যোগাযোগ করুন")} <svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></button>
      <div class="ctc-support-agent"><span class="ctc-support-bubble">${t("We're here to help!", "আমরা সাহায্যের জন্য আছি!")}</span><img class="ctc-support-img" src="/market-assets/contact-support-agent-cutout.webp" alt="${esc(t("Nook customer support agent wearing an orange uniform and headset", "কমলা পোশাক ও হেডসেট পরা Nook গ্রাহক সাপোর্ট এজেন্ট"))}" width="558" height="640" loading="lazy"></div>
    </section>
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
  const buttonLabel = button?.innerHTML;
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
      if (buttonLabel) button.innerHTML = buttonLabel;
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
  document.addEventListener("click", (event) => {
    if (!event.target.closest?.("[data-ctc-scroll]")) return;
    const form = document.querySelector("[data-contact-form]");
    form?.scrollIntoView({ behavior: "smooth", block: "center" });
    form?.querySelector("#contact-name")?.focus({ preventScroll: true });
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
      restoreContactFooter();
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
  ensureContactFooter();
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
