// Nook Affiliate Center — shell, routing, auth gate, Dashboard section.
//
// SECTION MODULE API (affiliate-products.js / affiliate-links.js /
// affiliate-money.js / affiliate-account.js):
//   Each file is an ES module loaded lazily by this shell the first
//   time its section is opened. Register exactly once:
//     window.NookAffiliate.registerSection("products", renderFn);
//   renderFn(container, ctx) — paint into `container` (an empty
//   <div> inside the shell content area). May be async. The shell
//   owns: sidebar/topbar, breadcrumb+title header (pass your own via
//   ctx.setHeader({title, description, actionsHTML}) if the default
//   section title is not enough — call it before/after painting),
//   auth + enrolment gating, pending banner, help strip is NOT
//   auto-added outside Dashboard.
//   ctx = {
//     api(path, opts)      // api.js client: JWT, JSON, ApiError
//     t(en, bn)            // store-language translator
//     esc(value)           // HTML-escape for template strings
//     money(taka)          // "৳1,234" (bn digits in BN)
//     num(value)           // locale-grouped number
//     toast(message)       // accessible toast
//     navigate(section, params?)  // SPA nav, e.g. navigate("links")
//                                 // or navigate("account",{sub:"kyc"})
//     me                   // affiliate record from GET /affiliate/me
//     user                 // account from GET /auth/me
//     params               // URLSearchParams of current route
//     icon(name)           // inline outline SVG (see ICONS below)
//   }
//   Shared styles live in affiliate.css (.af-card/.af-btn/.af-table/
//   .af-badge/.af-empty/.af-tabs/.af-seg/.af-field/.af-input…).
//   Links+Earnings register from affiliate-links.js; Payments from affiliate-money.js
//   (registerSection("earnings",…) and ("payments",…)).

import { api, isLoggedIn, logout } from "/market-assets/api.js";
import { t, storeLanguage, updateLanguage, displayNumber, bnDigits } from "/market-assets/store-language.js";

/* ---------------- helpers ---------------- */
export const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const num = (v) => displayNumber(Number(v) || 0);
export const money = (v) => `৳${num(Math.round(Number(v) || 0))}`;
const pct = (v) => {
  const n = Number(v) || 0;
  const s = n.toFixed(n % 1 ? 1 : 0);
  return `${storeLanguage() === "bn" ? bnDigits(s) : s}%`;
};

const ICONS = {
  home: '<path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1Z"/>',
  box: '<path d="M21 8 12 3 3 8v8l9 5 9-5Z"/><path d="m3 8 9 5 9-5M12 13v8"/>',
  link: '<path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
  wallet: '<path d="M3 7a2 2 0 0 1 2-2h13a1 1 0 0 1 1 1v2"/><path d="M3 7v11a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1H5a2 2 0 0 1-2-2Z"/><circle cx="16.5" cy="14.5" r="1" fill="currentColor"/>',
  card: '<rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M2.5 10h19M6 15h4"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6 8-6s8 2 8 6"/>',
  bell: '<path d="M18 9a6 6 0 1 0-12 0c0 6-2.5 7-2.5 7h17S18 15 18 9"/><path d="M10 20a2.2 2.2 0 0 0 4 0"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  chev: '<path d="m6 9 6 6 6-6"/>',
  click: '<path d="m9 9 5 12 1.8-5.2L21 14Z"/><path d="M7.2 2.2 8 5.1M5.1 8l-2.9-.8M14 4.1 12 6M6 12l-1.9 2"/>',
  cart: '<circle cx="9" cy="20" r="1.4"/><circle cx="17" cy="20" r="1.4"/><path d="M3 3h2l2.4 12.2a1.5 1.5 0 0 0 1.5 1.2h8.9a1.5 1.5 0 0 0 1.5-1.2L21 7H6"/>',
  percent: '<path d="M19 5 5 19"/><circle cx="7" cy="7" r="2.6"/><circle cx="17" cy="17" r="2.6"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/>',
  check: '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.2 2.4 2.4 4.6-5"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.3A2.6 2.6 0 1 1 12 12.6V14"/><circle cx="12" cy="17.2" r=".6" fill="currentColor"/>',
  headset: '<path d="M4 13a8 8 0 0 1 16 0"/><rect x="2.5" y="13" width="4" height="7" rx="2"/><rect x="17.5" y="13" width="4" height="7" rx="2"/><path d="M20 20a3 3 0 0 1-3 2h-3"/>',
  arrow: '<path d="M4 12h15m-6-7 7 7-7 7"/>',
  alert: '<path d="M12 3 2.5 20h19Z"/><path d="M12 10v4.5"/><circle cx="12" cy="17.4" r=".6" fill="currentColor"/>',
  out: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5M21 12H9"/>',
};
export const icon = (name, cls = "af-ico") =>
  `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;

let toastTimer = 0;
export function toast(message) {
  let el = document.querySelector(".af-toast");
  if (!el) {
    el = document.createElement("div");
    el.className = "af-toast";
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
}

/* ---------------- routing ---------------- */
const SECTIONS = [
  { name: "dashboard", icon: "home", label: () => t("Overview", "ওভারভিউ"), title: () => t("Affiliate Dashboard", "অ্যাফিলিয়েট ড্যাশবোর্ড"), desc: () => t("Track your performance and grow your earnings with Nook.", "আপনার পারফরম্যান্স দেখুন এবং Nook-এর সঙ্গে আয় বাড়ান।") },
  { name: "products", icon: "box", label: () => t("Products", "পণ্য"), title: () => t("Products", "পণ্য"), desc: () => t("Browse products to promote and generate your affiliate links.", "প্রচারের জন্য পণ্য দেখুন এবং অ্যাফিলিয়েট লিংক তৈরি করুন।"), module: "affiliate-products.js" },
  { name: "links", icon: "link", label: () => t("My Links", "আমার লিংক"), title: () => t("My Affiliate Links", "আমার অ্যাফিলিয়েট লিংক"), desc: () => t("Your links and how each one performs.", "আপনার লিংক ও প্রতিটির পারফরম্যান্স।"), module: "affiliate-links.js" },
  { name: "earnings", icon: "wallet", label: () => t("Earnings", "আয়"), title: () => t("Earnings", "আয়"), desc: () => t("Commission earned, pending, approved and rejected.", "অর্জিত, অপেক্ষমাণ, অনুমোদিত ও প্রত্যাখ্যাত কমিশন।"), module: "affiliate-links.js" },
  { name: "payments", icon: "card", label: () => t("Payments", "পেমেন্ট"), title: () => t("Payments", "পেমেন্ট"), desc: () => t("Payment methods and withdrawal requests.", "পেমেন্ট পদ্ধতি ও উত্তোলনের অনুরোধ।"), module: "affiliate-money.js" },
  { name: "account", icon: "user", label: () => t("Account", "অ্যাকাউন্ট"), title: () => t("Account", "অ্যাকাউন্ট"), desc: () => t("Profile, KYC, notifications and support.", "প্রোফাইল, KYC, বিজ্ঞপ্তি ও সহায়তা।"), module: "affiliate-account.js" },
];
const sectionOf = (name) => SECTIONS.find((s) => s.name === name) || SECTIONS[0];
/* L53 P3-21: ?section=bogus53 silently rendered dashboard/gate with
   the bogus URL left in place. Canonicalize unknown section -> 
   dashboard (dropping its sub) and unknown account sub -> profile,
   via replaceState so Back is not polluted. Runs before gates too,
   so guest/apply URLs are honest as well. Other params preserved. */
const ACCOUNT_SUBS = ["profile", "kyc", "notifications", "support"];
function canonicalizeRoute() {
  const params = new URLSearchParams(location.search);
  const rawSection = params.get("section");
  let changed = false;
  if (rawSection && !SECTIONS.some((s) => s.name === rawSection)) {
    params.set("section", "dashboard");
    params.delete("sub");
    changed = true;
  } else if (rawSection === "account") {
    const sub = params.get("sub");
    if (sub && !ACCOUNT_SUBS.includes(sub)) { params.set("sub", "profile"); changed = true; }
  } else if (params.has("sub") && rawSection !== "account") {
    /* sub is only meaningful for account; a stray sub on another
       section describes nothing on screen. */
    params.delete("sub");
    changed = true;
  }
  if (changed) history.replaceState(null, "", `${location.pathname}?${params}`);
  return params;
}
const registry = new Map();
const loadedModules = new Set();
let state = { user: null, me: null, route: "dashboard", params: new URLSearchParams(), renderSeq: 0 };

export function navigate(section, params = {}) {
  const qs = new URLSearchParams({ section, ...params });
  history.pushState(null, "", `/affiliate.html?${qs}`);
  renderRoute();
}

window.NookAffiliate = {
  registerSection(name, renderFn) { registry.set(name, renderFn); },
  navigate, toast, t, esc, money, num, icon, api,
};

function ctx() {
  return {
    api, t, esc, money, num, toast, navigate, icon,
    me: state.me, user: state.user, params: state.params,
    setHeader({ title, description, actionsHTML } = {}) {
      if (title) document.getElementById("af-page-title").textContent = title;
      if (description != null) document.getElementById("af-page-desc").textContent = description;
      if (actionsHTML != null) document.getElementById("af-head-actions").innerHTML = actionsHTML;
    },
  };
}

/* ---------------- shell paint ---------------- */
/* L50 P3-22: skip link (gate + shell) and localized document title. */
const skipLink = () => `<a class="skip" href="#af-content">${t("Skip to content", "কন্টেন্টে যান")}</a>`;
const syncGateTitle = () => { document.title = t("Affiliate Center — Nook", "অ্যাফিলিয়েট সেন্টার — Nook"); };
function shellHTML() {
  const name = state.user?.name || state.me?.name || t("Affiliate Partner", "অ্যাফিলিয়েট পার্টনার");
  const initial = esc((name.trim()[0] || "N").toUpperCase());
  return `${skipLink()}
  <div class="af-shell">
    <div class="af-scrim" id="af-scrim"></div>
    <aside class="af-side" id="af-side" aria-label="${t("Affiliate Center navigation", "অ্যাফিলিয়েট সেন্টার নেভিগেশন")}">
      <a class="af-logo" href="/" aria-label="Nook home">nook<span class="af-dot">.</span></a>
      <nav class="af-nav">
        ${SECTIONS.map((s) => `<a href="/affiliate.html?section=${s.name}" data-nav="${s.name}">${icon(s.icon)}${esc(s.label())}</a>`).join("")}
      </nav>
      <div class="af-side-foot">
        <a class="af-side-help" href="/affiliate.html?section=account&sub=support" data-nav="account" data-sub="support">
          ${icon("headset")}<span><strong>${t("Need Help?", "সহায়তা দরকার?")}</strong><span>${t("Visit Help Center", "হেল্প সেন্টারে যান")}</span></span>
        </a>
        <div class="af-copy">© ${new Date().getFullYear()} Nook.<br>${t("All rights reserved.", "সর্বস্বত্ব সংরক্ষিত।")}</div>
      </div>
    </aside>
    <div class="af-main">
      <header class="af-top">
        <button class="af-icon-btn af-burger" id="af-burger" aria-label="${t("Open menu", "মেনু খুলুন")}" aria-expanded="false">${icon("menu")}</button>
        <h1>${t("Affiliate Center", "অ্যাফিলিয়েট সেন্টার")}</h1>
        <div class="af-top-right">
          <div class="af-lang" role="group" aria-label="${t("Language", "ভাষা")}">
            <button type="button" data-lang="en" aria-pressed="${storeLanguage() === "en"}">EN</button>
            <button type="button" data-lang="bn" aria-pressed="${storeLanguage() === "bn"}">বাংলা</button>
          </div>
          <button class="af-icon-btn" id="af-bell" aria-label="${t("Notifications", "বিজ্ঞপ্তি")}">${icon("bell")}<span class="af-badge-dot" id="af-bell-badge" hidden></span></button>
          <div class="af-profile">
            <button class="af-profile-btn" id="af-profile-btn" aria-haspopup="menu" aria-expanded="false">
              <span class="af-avatar" aria-hidden="true">${initial}</span>
              <span class="af-profile-name">${esc(name)}</span>${icon("chev")}
            </button>
            <div class="af-menu" id="af-menu" role="menu" hidden>
              <div class="af-menu-head"><strong>${esc(name)}</strong><span>${esc(state.user?.email || state.me?.email || "")}</span></div>
              <a href="/affiliate.html?section=account" data-nav="account" role="menuitem">${icon("user")}${t("Account", "অ্যাকাউন্ট")}</a>
              <a href="/" role="menuitem">${icon("home")}${t("Back to Nook", "Nook-এ ফিরুন")}</a>
              <button type="button" id="af-signout" role="menuitem">${icon("out")}${t("Sign out", "সাইন আউট")}</button>
            </div>
          </div>
        </div>
      </header>
      <main class="af-content" id="af-content" tabindex="-1"></main>
    </div>
  </div>`;
}

function bindShell() {
  const side = document.getElementById("af-side");
  const scrim = document.getElementById("af-scrim");
  const burger = document.getElementById("af-burger");
  const closeDrawer = () => { side.classList.remove("open"); scrim.classList.remove("show"); burger.setAttribute("aria-expanded", "false"); };
  burger.addEventListener("click", () => {
    const open = side.classList.toggle("open");
    scrim.classList.toggle("show", open);
    burger.setAttribute("aria-expanded", String(open));
    if (open) side.querySelector("a")?.focus();
  });
  scrim.addEventListener("click", () => { closeDrawer(); burger.focus(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeDrawer(); closeMenu(); } });

  document.getElementById("af-root").addEventListener("click", (e) => {
    const a = e.target.closest("[data-nav]");
    if (!a) return;
    e.preventDefault();
    closeDrawer(); closeMenu();
    navigate(a.dataset.nav, a.dataset.sub ? { sub: a.dataset.sub } : {});
  });
  document.querySelectorAll("[data-lang]").forEach((b) => b.addEventListener("click", () => {
    if (b.dataset.lang === storeLanguage()) return;
    updateLanguage(b.dataset.lang);
    boot(false);
  }));
  document.getElementById("af-bell").addEventListener("click", () => navigate("account", { sub: "notifications" }));

  const menu = document.getElementById("af-menu");
  const profileBtn = document.getElementById("af-profile-btn");
  function closeMenu() { menu.hidden = true; profileBtn.setAttribute("aria-expanded", "false"); }
  profileBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    menu.hidden = !menu.hidden;
    profileBtn.setAttribute("aria-expanded", String(!menu.hidden));
    if (!menu.hidden) menu.querySelector("a,button")?.focus();
  });
  document.addEventListener("click", (e) => { if (!menu.hidden && !e.target.closest(".af-profile")) closeMenu(); });
  document.getElementById("af-signout").addEventListener("click", async () => {
    await logout();
    location.href = "/";
  });
  loadUnread();
}

async function loadUnread() {
  try {
    const u = await api("/api/v1/notifications/unread-count", { noRetry: true });
    const count = typeof u === "object" ? Number(u?.unread_count) || 0 : Number(u) || 0;
    const badge = document.getElementById("af-bell-badge");
    if (badge && count > 0) {
      badge.hidden = false;
      badge.textContent = count > 99 ? "99+" : String(count);
      document.getElementById("af-bell")?.setAttribute("aria-label",
        t(`Notifications, ${count} unread`, `বিজ্ঞপ্তি, ${bnDigits(count)}টি অপঠিত`));
    }
  } catch { /* no badge — unknown is not shown as a number */ }
}

/* ---------------- gates: signed-out / apply / pending ---------------- */
const CHANNELS = ["Influencer", "Chat groups", "Content / blog sites", "Coupon sites", "Price comparison sites", "Cashback sites", "Networks and agencies", "Deal sites"];
const CHANNEL_BN = { "Influencer": "ইনফ্লুয়েন্সার", "Chat groups": "চ্যাট গ্রুপ", "Content / blog sites": "কনটেন্ট / ব্লগ সাইট", "Coupon sites": "কুপন সাইট", "Price comparison sites": "দাম তুলনার সাইট", "Cashback sites": "ক্যাশব্যাক সাইট", "Networks and agencies": "নেটওয়ার্ক ও এজেন্সি", "Deal sites": "ডিল সাইট" };

function gateHTML(inner) {
  /* U06: gate = same identity as shell (nook. + Affiliate Center),
     one visible h1 in main; drop affiliate.html's sr-only static h1
     so it does not duplicate the visible one.
     L52 P3-23: brand row moved out of the card into gateBannerHTML()
     (top-level <header> = banner landmark; inside <main> it was 0).
     The apply gate renders inside the shell, whose af-top header is
     already the banner, so it needs no banner of its own. */
  document.getElementById("af-static-h1")?.remove();
  return `<div class="af-gate"><div class="af-card">${inner}</div></div>`;
}
function gateBannerHTML() {
  return `<header class="af-top af-gate-top"><a class="af-gate-logo" href="/" aria-label="${t("Nook home", "Nook হোম")}">nook<span class="af-dot">.</span></a><span class="af-gate-top-label">${t("Affiliate Center", "অ্যাফিলিয়েট সেন্টার")}</span></header>`;
}
function signedOutHTML() {
  const back = encodeURIComponent(location.pathname + location.search);
  return gateHTML(`
    <h1 style="font-size:22px;margin:0 0 6px">${t("Sign in to open the Affiliate Center", "অ্যাফিলিয়েট সেন্টার খুলতে সাইন ইন করুন")}</h1>
    <p>${t("Sign in with your Nook account to see your affiliate clicks, orders and earnings.", "আপনার অ্যাফিলিয়েট ক্লিক, অর্ডার ও আয় দেখতে Nook অ্যাকাউন্ট দিয়ে সাইন ইন করুন।")}</p>
    <p><a class="af-btn" href="/commerce.html?view=account&next=${back}">${t("Sign in to Affiliate Center", "অ্যাফিলিয়েট সেন্টারে সাইন ইন করুন")}${icon("arrow")}</a>
    <a class="af-btn af-btn-quiet" href="/commerce.html?view=affiliate">${t("About the programme", "প্রোগ্রাম সম্পর্কে")}</a></p>`);
}
function applyHTML() {
  return gateHTML(`
    <h2 style="font-size:22px;margin:0 0 6px">${t("Join the Nook Affiliate Programme", "Nook অ্যাফিলিয়েট প্রোগ্রামে যোগ দিন")}</h2>
    <p>${t("Nook's product-affiliate programme is an invite-only pilot. Register your interest below — approval is manual, and commission rates are set per campaign, so no rate is promised here.", "Nook-এর পণ্য-অ্যাফিলিয়েট প্রোগ্রাম শুধু আমন্ত্রিতদের জন্য পরীক্ষামূলক। নিচে আগ্রহ নিবন্ধন করুন — অনুমোদন ম্যানুয়াল, এবং কমিশনের হার ক্যাম্পেইন অনুযায়ী ঠিক হয়, তাই এখানে কোনো হারের প্রতিশ্রুতি দেওয়া হয় না।")}</p>
    <form class="af-form" id="af-apply" novalidate>
      <label class="af-field">${t("Your name", "আপনার নাম")}<input class="af-input" name="name" required maxlength="200" autocomplete="name" value="${esc(state.user?.name || "")}"></label>
      <label class="af-field">${t("Contact email", "যোগাযোগের ইমেইল")}<input class="af-input" name="email" type="email" required maxlength="200" autocomplete="email" value="${esc(state.user?.email || "")}"></label>
      <label class="af-field">${t("Primary channel", "প্রধান চ্যানেল")}
        <select class="af-select" name="channel" required>
          <option value="" selected>${t("Choose your primary channel", "আপনার প্রধান চ্যানেল বেছে নিন")}</option>
          ${CHANNELS.map((c) => `<option value="${esc(c)}">${esc(t(c, CHANNEL_BN[c] || c))}</option>`).join("")}
        </select></label>
      <label class="af-field">${t("Anything we should know? (optional)", "আমাদের কি কিছু জানা উচিত? (ঐচ্ছিক)")}
        <textarea class="af-textarea" name="note" rows="3" maxlength="500" placeholder="${t("Your audience, page or site — optional", "আপনার দর্শক, পাতা বা সাইট — ঐচ্ছিক")}"></textarea></label>
      <p class="af-form-error" id="af-apply-error" role="alert" hidden></p>
      <button class="af-btn" type="submit">${t("Register interest", "আগ্রহ নিবন্ধন করুন")}</button>
    </form>`);
}
/* L49 P3-18: apply-submit errors are localized copy, never the raw
   server text (EN validation strings leaked into the BN form, and a
   5xx body like "internal error" was shown verbatim). Known BE
   validation messages (slice_b4.rs affiliate_signup) map to EN+BN;
   429 gets its own line; everything else (5xx/network/unknown) is
   one generic localized fallback. */
function applyErrorMessage(ex) {
  const msg = String(ex?.message || "").trim().toLowerCase();
  if (msg === "name is required (max 200 chars)")
    return t("Enter your name (max 200 characters).", "আপনার নাম লিখুন (সর্বোচ্চ ২০০ অক্ষর)।");
  if (msg === "email must be a valid email address")
    return t("Enter a valid contact email.", "সঠিক যোগাযোগের ইমেইল লিখুন।");
  if (msg === "channel must be one of the listed affiliate channels")
    return t("Choose your primary channel.", "আপনার প্রধান চ্যানেল বেছে নিন।");
  if (msg === "note must be at most 500 chars")
    return t("Your note must be at most 500 characters.", "আপনার নোট সর্বোচ্চ ৫০০ অক্ষর হতে পারে।");
  if (ex?.status === 429)
    return t("Too many tries — please wait a moment and try again.", "অনেকবার চেষ্টা করা হয়েছে — কিছুক্ষণ অপেক্ষা করে আবার চেষ্টা করুন।");
  return t("Could not register right now. Please try again.", "এখন নিবন্ধন করা যায়নি। আবার চেষ্টা করুন।");
}
function bindApply() {
  const form = document.getElementById("af-apply");
  if (!form) return;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = document.getElementById("af-apply-error");
    const btn = form.querySelector("button[type=submit]");
    const data = new FormData(form);
    const name = String(data.get("name") || "").trim();
    const email = String(data.get("email") || "").trim();
    const channel = String(data.get("channel") || "");
    const note = String(data.get("note") || "").trim();
    const fail = (msg) => { err.textContent = msg; err.hidden = false; };
    if (!name) return fail(t("Enter your name.", "আপনার নাম লিখুন।"));
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(t("Enter a valid contact email.", "সঠিক যোগাযোগের ইমেইল লিখুন।"));
    if (!CHANNELS.includes(channel)) return fail(t("Choose your primary channel.", "আপনার প্রধান চ্যানেল বেছে নিন।"));
    if (form.dataset.submitting) return;
    form.dataset.submitting = "1";
    err.hidden = true; btn.disabled = true;
    try {
      const res = await api("/api/v1/affiliate/signup", { method: "POST", body: { name, email, channel, ...(note ? { note: note.slice(0, 500) } : {}) } });
      state.me = res;
      toast(t("Interest registered — approval is manual.", "আগ্রহ নিবন্ধিত হয়েছে — অনুমোদন ম্যানুয়াল।"));
      boot(false);
    } catch (ex) {
      delete form.dataset.submitting;
      btn.disabled = false;
      fail(applyErrorMessage(ex));
    }
  });
}
/* L49 P3-19: status words are localized labels, never the raw BE
   status interpolated into a sentence ("pending" leaked into BN). */
function statusLabel(status) {
  const map = {
    pending: t("pending", "অপেক্ষমাণ"),
    approved: t("approved", "অনুমোদিত"),
    active: t("active", "সক্রিয়"),
    rejected: t("rejected", "প্রত্যাখ্যাত"),
    suspended: t("suspended", "স্থগিত"),
    inactive: t("inactive", "নিষ্ক্রিয়"),
    paused: t("paused", "বিরত"),
    processing: t("processing", "প্রক্রিয়াধীন"),
    paid: t("paid", "পরিশোধিত"),
    completed: t("completed", "সম্পন্ন"),
    reversed: t("reversed", "ফেরত নেওয়া"),
    cancelled: t("cancelled", "বাতিল"),
    canceled: t("cancelled", "বাতিল"),
    failed: t("failed", "ব্যর্থ"),
  };
  return map[String(status || "").toLowerCase()] || t("in review", "পর্যালোচনাধীন");
}
function pendingBanner() {
  const status = String(state.me?.status || "").toLowerCase();
  if (status === "approved" || status === "active") return "";
  const label = status === "rejected"
    ? t("Your affiliate application was not approved. Contact support if you think this is a mistake.", "আপনার অ্যাফিলিয়েট আবেদন অনুমোদিত হয়নি। ভুল মনে হলে সহায়তায় যোগাযোগ করুন।")
    : t(`Your affiliate signup is <strong>${esc(statusLabel(status || "pending"))}</strong> — approval is manual. Your code is <strong>${esc(state.me?.code || "")}</strong>. Clicks on your links are tracked now; commission starts once approval and a campaign rate are in place.`,
        `আপনার অ্যাফিলিয়েট নিবন্ধন <strong>${esc(statusLabel(status || "pending"))}</strong> অবস্থায় আছে — অনুমোদন ম্যানুয়াল। আপনার কোড <strong>${esc(state.me?.code || "")}</strong>। আপনার লিংকের ক্লিক এখনই ট্র্যাক হয়; অনুমোদন ও ক্যাম্পেইনের হার ঠিক হলে কমিশন শুরু হবে।`);
  return `<div class="af-banner" role="status">${icon("alert")}<p>${label}</p></div>`;
}

/* ---------------- route render ---------------- */
async function renderRoute() {
  const params = canonicalizeRoute();
  const section = sectionOf(params.get("section") || "dashboard");
  state.route = section.name;
  state.params = params;
  const seq = ++state.renderSeq;
  document.title = `${section.title()} — ${t("Nook Affiliate Center", "Nook অ্যাফিলিয়েট সেন্টার")}`;
  document.querySelectorAll("[data-nav]").forEach((a) =>
    a.dataset.nav === section.name && !a.dataset.sub ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current"));

  const content = document.getElementById("af-content");
  content.innerHTML = `
    <nav class="af-crumb" aria-label="Breadcrumb"><a href="/">${t("Home", "হোম")}</a><span aria-hidden="true">›</span><span aria-current="page">${t("Affiliate Center", "অ্যাফিলিয়েট সেন্টার")}</span></nav>
    <div class="af-head">
      <div><h2 id="af-page-title">${esc(section.title())}</h2><p id="af-page-desc">${esc(section.desc())}</p></div>
      <div class="af-head-actions" id="af-head-actions"></div>
    </div>
    ${pendingBanner()}
    <div id="af-section"></div>`;
  const container = document.getElementById("af-section");

  if (section.module && !registry.has(section.name) && !loadedModules.has(section.module)) {
    loadedModules.add(section.module);
    try { await import(`/market-assets/${section.module}`); }
    catch { /* module not shipped yet — honest state below */ }
    if (seq !== state.renderSeq) return;
  }
  const renderFn = registry.get(section.name);
  if (!renderFn) {
    container.innerHTML = `<div class="af-card"><div class="af-empty">${icon("alert")}
      <strong>${t("This section is not available yet", "এই বিভাগ এখনো উপলব্ধ নয়")}</strong>
      <p>${t("It is still being built. Your dashboard and account data are unaffected.", "এটি এখনো তৈরি হচ্ছে। আপনার ড্যাশবোর্ড ও অ্যাকাউন্টের তথ্যে কোনো প্রভাব পড়বে না।")}</p>
      <button class="af-btn af-btn-quiet" data-nav="dashboard">${t("Back to Overview", "ওভারভিউতে ফিরুন")}</button></div></div>`;
    return;
  }
  try { await renderFn(container, ctx()); }
  catch (ex) {
    if (seq !== state.renderSeq) return;
    container.innerHTML = `<div class="af-card"><div class="af-empty">${icon("alert")}
      <strong>${t("Could not load this section", "এই বিভাগ লোড করা যায়নি")}</strong>
      <p>${esc(t("Please try again.", "আবার চেষ্টা করুন।"))}</p>
      <button class="af-btn" id="af-retry">${t("Try again", "আবার চেষ্টা করুন")}</button></div></div>`;
    document.getElementById("af-retry")?.addEventListener("click", renderRoute);
  }
}
window.addEventListener("popstate", () => { if (state.user && state.me?.already_signed_up) renderRoute(); });

/* ---------------- Dashboard section ---------------- */
let dashDays = 30;

function relTime(iso) {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return "";
  const mins = Math.max(0, Math.round((Date.now() - then) / 60000));
  if (mins < 1) return t("just now", "এইমাত্র");
  if (mins < 60) return t(`${mins} min ago`, `${bnDigits(mins)} মিনিট আগে`);
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return t(`${hrs} hour${hrs > 1 ? "s" : ""} ago`, `${bnDigits(hrs)} ঘণ্টা আগে`);
  const days = Math.round(hrs / 24);
  return t(`${days} day${days > 1 ? "s" : ""} ago`, `${bnDigits(days)} দিন আগে`);
}

function sparkline(values) {
  const vals = values.filter((v) => Number.isFinite(v));
  if (vals.length < 2 || vals.every((v) => v === 0)) return "";
  const w = 76, h = 30, max = Math.max(...vals, 1);
  const pts = vals.map((v, i) => `${(i / (vals.length - 1)) * w},${h - 3 - (v / max) * (h - 7)}`).join(" ");
  return `<svg class="af-kpi-spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="var(--red)" stroke-width="1.8" stroke-linejoin="round"/></svg>`;
}

function chartSVG(series) {
  const w = 760, h = 250, padL = 44, padR = 34, padT = 14, padB = 30;
  const iw = w - padL - padR, ih = h - padT - padB;
  const max = Math.max(1, ...series.map((d) => Math.max(Number(d.clicks) || 0, Number(d.orders) || 0)));
  const niceMax = Math.pow(10, Math.ceil(Math.log10(max)));
  const x = (i) => padL + (series.length === 1 ? iw / 2 : (i / (series.length - 1)) * iw);
  const y = (v) => padT + ih - ((Number(v) || 0) / niceMax) * ih;
  const line = (key) => series.map((d, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(d[key]).toFixed(1)}`).join(" ");
  const area = `${line("clicks")} L${x(series.length - 1).toFixed(1)},${padT + ih} L${x(0).toFixed(1)},${padT + ih} Z`;
  const fmtAxis = (v) => (v >= 1000 ? `${v / 1000}k` : String(v));
  const dateLabel = (iso) => {
    const d = new Date(`${iso}T00:00:00`);
    return Number.isNaN(d) ? String(iso) : d.toLocaleDateString(storeLanguage() === "bn" ? "bn-BD" : "en-GB", { day: "numeric", month: "short" });
  };
  const ticks = [0, .25, .5, .75, 1].map((f) => {
    const v = niceMax * f, yy = y(v);
    return `<line x1="${padL}" x2="${w - padR}" y1="${yy}" y2="${yy}" stroke="var(--line)"/><text x="${padL - 8}" y="${yy + 4}" text-anchor="end">${storeLanguage() === "bn" ? bnDigits(fmtAxis(v)) : fmtAxis(v)}</text>`;
  }).join("");
  const labelIdx = [...new Set([0, Math.floor((series.length - 1) / 3), Math.floor(2 * (series.length - 1) / 3), series.length - 1])];
  const labels = labelIdx.map((i) => `<text x="${x(i)}" y="${h - 8}" text-anchor="middle">${esc(dateLabel(series[i].date))}</text>`).join("");
  const points = series.map((d, i) => `<circle cx="${x(i)}" cy="${y(d.clicks)}" r="7" fill="transparent"><title>${esc(dateLabel(d.date))} — ${t("Clicks", "ক্লিক")}: ${num(d.clicks)}, ${t("Orders", "অর্ডার")}: ${num(d.orders)}</title></circle>`).join("");
  const summary = t(`Chart of clicks and orders over the last ${dashDays} days. Total clicks ${num(series.reduce((a, d) => a + (Number(d.clicks) || 0), 0))}, total orders ${num(series.reduce((a, d) => a + (Number(d.orders) || 0), 0))}.`,
    `গত ${bnDigits(dashDays)} দিনের ক্লিক ও অর্ডারের চার্ট। মোট ক্লিক ${num(series.reduce((a, d) => a + (Number(d.clicks) || 0), 0))}, মোট অর্ডার ${num(series.reduce((a, d) => a + (Number(d.orders) || 0), 0))}।`);
  return `<svg class="af-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(summary)}">
    ${ticks}<path d="${area}" fill="var(--red-soft)"/>
    <path d="${line("orders")}" fill="none" stroke="var(--muted)" stroke-width="2" stroke-linejoin="round"/>
    <path d="${line("clicks")}" fill="none" stroke="var(--red)" stroke-width="2.2" stroke-linejoin="round"/>
    ${points}${labels}</svg>`;
}

function dashSkeleton() {
  const kpi = `<div class="af-card af-kpi"><div class="af-skel" style="width:44px;height:44px;border-radius:50%"></div><div style="flex:1;display:grid;gap:8px"><div class="af-skel" style="height:12px;width:55%"></div><div class="af-skel" style="height:22px;width:75%"></div></div></div>`;
  return `<div aria-busy="true" aria-label="${t("Loading dashboard", "ড্যাশবোর্ড লোড হচ্ছে")}">
    <div class="af-kpis">${kpi.repeat(4)}</div>
    <div class="af-dash-mid"><div class="af-card"><div class="af-skel" style="height:250px"></div></div><div class="af-card"><div class="af-skel" style="height:250px"></div></div></div>
    <div class="af-dash-low">${`<div class="af-card"><div class="af-skel" style="height:150px"></div></div>`.repeat(3)}</div></div>`;
}

async function renderDashboard(container, c) {
  const rangeLabel = () => t(`Last ${dashDays} Days`, `গত ${bnDigits(dashDays)} দিন`);
  c.setHeader({ actionsHTML: `
    <label class="af-field" style="display:flex;align-items:center;gap:8px">
      <span class="af-muted" style="font-size:12.5px">${t("Date range", "তারিখের পরিসর")}</span>
      <select class="af-select" id="af-range" style="width:auto;padding:8px 12px" aria-label="${t("Date range", "তারিখের পরিসর")}">
        ${[7, 30, 90].map((d) => `<option value="${d}"${d === dashDays ? " selected" : ""}>${t(`Last ${d} Days`, `গত ${bnDigits(d)} দিন`)}</option>`).join("")}
      </select></label>` });
  document.getElementById("af-range").addEventListener("change", (e) => {
    dashDays = Number(e.target.value) || 30;
    renderDashboard(container, c);
  });

  container.innerHTML = dashSkeleton();
  let d;
  try {
    d = await c.api(`/api/v1/affiliate/dashboard?days=${dashDays}`, { noRetry: true });
  } catch (ex) {
    container.innerHTML = `<div class="af-card"><div class="af-empty">${icon("alert")}
      <strong>${t("Dashboard data could not be loaded", "ড্যাশবোর্ডের তথ্য লোড করা যায়নি")}</strong>
      <p>${esc(t("The Nook server could not be reached. No figures are shown instead of real ones.", "Nook সার্ভারে পৌঁছানো যায়নি। আসল সংখ্যার বদলে কোনো সংখ্যা দেখানো হচ্ছে না।"))}</p>
      <button class="af-btn" id="af-dash-retry">${t("Try again", "আবার চেষ্টা করুন")}</button></div></div>${helpStrip()}`;
    document.getElementById("af-dash-retry").addEventListener("click", () => renderDashboard(container, c));
    bindHelpStrip();
    return;
  }

  const series = Array.isArray(d?.series) ? d.series : [];
  const clicksSeries = series.map((s) => Number(s.clicks) || 0);
  const ordersSeries = series.map((s) => Number(s.orders) || 0);
  const isEmpty = !(Number(d?.clicks) || Number(d?.orders) || Number(d?.earnings_taka)
    || Number(d?.unique_visitors) || Number(d?.product_views));
  const kpis = [
    { icon: "click", label: t("Total Clicks", "মোট ক্লিক"), value: num(d?.clicks), spark: sparkline(clicksSeries) },
    { icon: "cart", label: t("Total Orders", "মোট অর্ডার"), value: num(d?.orders), spark: sparkline(ordersSeries) },
    { icon: "wallet", label: t("Total Earnings", "মোট আয়"), value: money(d?.earnings_taka), spark: "" },
    { icon: "percent", label: t("Conversion Rate", "কনভার্সন হার"), value: pct(d?.conversion_rate), spark: "" },
  ];
  /* Journey + money metrics: shown only when the dashboard response
     actually carries the field (older backend = no card, never a
     fake 0). Windowed figures get the range label; balance/paid are
     all-time, so they say so instead. */
  const hasField = (v) => v != null && Number.isFinite(Number(v));
  const extraKpis = [
    hasField(d?.unique_visitors) && { icon: "user", label: t("Unique Visitors", "অনন্য ভিজিটর"), value: num(d.unique_visitors), sub: rangeLabel() },
    hasField(d?.product_views) && { icon: "eye", label: t("Product Views", "পণ্য দেখা"), value: num(d.product_views), sub: rangeLabel() },
    hasField(d?.delivered_orders) && { icon: "check", label: t("Delivered Orders", "ডেলিভারি হওয়া অর্ডার"), value: num(d.delivered_orders), sub: rangeLabel() },
    hasField(d?.available_balance_taka) && { icon: "wallet", label: t("Available Balance", "উত্তোলনযোগ্য ব্যালান্স"), value: money(d.available_balance_taka), sub: t("Ready to withdraw", "উত্তোলনের জন্য প্রস্তুত") },
    hasField(d?.paid_taka) && { icon: "card", label: t("Paid Out", "পরিশোধিত"), value: money(d.paid_taka), sub: t("All time", "সর্বমোট") },
  ].filter(Boolean);
  const top = Array.isArray(d?.top_products) ? d.top_products.slice(0, 5) : [];
  const earn = d?.earnings || {};
  const activity = Array.isArray(d?.recent_activity) ? d.recent_activity.slice(0, 6) : [];
  const hasSeries = series.length > 0 && (clicksSeries.some(Boolean) || ordersSeries.some(Boolean));

  container.innerHTML = `
    <div class="af-kpis">
      ${kpis.map((k) => `<div class="af-card af-kpi">
        <span class="af-kpi-ico">${icon(k.icon)}</span>
        <div><div class="af-kpi-label">${esc(k.label)}</div><div class="af-kpi-value">${esc(k.value)}</div>
        <div class="af-kpi-sub">${esc(rangeLabel())}</div></div>${k.spark}</div>`).join("")}
    </div>
    ${extraKpis.length ? `<div class="af-kpis" style="grid-template-columns:repeat(auto-fit,minmax(170px,1fr))">
      ${extraKpis.map((k) => `<div class="af-card af-kpi">
        <span class="af-kpi-ico">${icon(k.icon)}</span>
        <div><div class="af-kpi-label">${esc(k.label)}</div><div class="af-kpi-value">${esc(k.value)}</div>
        <div class="af-kpi-sub">${esc(k.sub)}</div></div></div>`).join("")}
    </div>` : ""}
    ${isEmpty ? `<div class="af-banner">${icon("link")}<p>${t("No tracked activity yet. Browse products and generate your first affiliate link to start.", "এখনো কোনো ট্র্যাক করা কার্যকলাপ নেই। পণ্য দেখে আপনার প্রথম অ্যাফিলিয়েট লিংক তৈরি করে শুরু করুন।")}
      <button class="af-view-all" data-nav="products">${t("Browse products", "পণ্য দেখুন")} →</button></p></div>` : ""}
    <div class="af-dash-mid">
      <section class="af-card" aria-label="${t("Performance Overview", "পারফরম্যান্স ওভারভিউ")}">
        <div class="af-card-head"><h3>${icon("chart")}${t("Performance Overview", "পারফরম্যান্স ওভারভিউ")}</h3>
          <div class="af-seg" style="margin-left:auto" role="group" aria-label="${t("Chart period", "চার্টের সময়কাল")}">
            ${[7, 30, 90].map((n) => `<button type="button" data-days="${n}" aria-pressed="${n === dashDays}">${storeLanguage() === "bn" ? bnDigits(n) : n}D</button>`).join("")}
          </div></div>
        <div class="af-chart-legend"><span><i style="background:var(--red)"></i>${t("Clicks", "ক্লিক")}</span><span><i style="background:var(--muted)"></i>${t("Orders", "অর্ডার")}</span></div>
        ${hasSeries ? chartSVG(series) : `<div class="af-empty"><strong>${t("No activity in this period", "এই সময়ে কোনো কার্যকলাপ নেই")}</strong>
          <p>${t("Clicks and orders from your links will appear here once tracking records them.", "আপনার লিংক থেকে ক্লিক ও অর্ডার ট্র্যাক হলেই এখানে দেখা যাবে।")}</p></div>`}
      </section>
      <section class="af-card af-cta">
        <span class="af-badge">${t("Grow with Nook", "Nook-এর সঙ্গে বাড়ুন")}</span>
        <h3>${t("Promote products your audience will love", "আপনার দর্শকদের পছন্দের পণ্য প্রচার করুন")}</h3>
        <p>${t("Pick products from the Nook catalogue, generate your link, and share it in your channel. Commission is set per campaign — check each product before you promote it.", "Nook ক্যাটালগ থেকে পণ্য বেছে লিংক তৈরি করে আপনার চ্যানেলে শেয়ার করুন। কমিশন ক্যাম্পেইন অনুযায়ী ঠিক হয় — প্রচারের আগে প্রতিটি পণ্য দেখে নিন।")}</p>
        <button class="af-btn" data-nav="products">${t("Browse Products", "পণ্য দেখুন")}${icon("arrow")}</button>
      </section>
    </div>
    <div class="af-dash-low">
      <section class="af-card">
        <div class="af-card-head"><h3>${icon("box")}${t("Top Performing Products", "সেরা পারফর্মিং পণ্য")}</h3>
          <button class="af-view-all" data-nav="products">${t("View All", "সব দেখুন")} →</button></div>
        ${top.length ? top.map((p, i) => `<div class="af-rank-row">
            <span class="af-rank-n">${storeLanguage() === "bn" ? bnDigits(i + 1) : i + 1}</span>
            ${p.image ? `<img class="af-thumb" src="${esc(p.image)}" alt="" loading="lazy" onerror="this.outerHTML='<span class=\\'af-thumb af-thumb-fallback\\'>${icon("box")}</span>'">` : `<span class="af-thumb af-thumb-fallback">${icon("box")}</span>`}
            <div class="af-rank-main"><div class="af-rank-name">${esc(p.name || "")}</div>
            <div class="af-rank-meta">${num(p.clicks)} ${t("clicks", "ক্লিক")} · ${pct(p.conversion_rate)} ${t("conversion", "কনভার্সন")}</div></div>
            <div class="af-rank-amt">${money(p.commission_taka)}</div></div>`).join("")
          : `<div class="af-empty"><p>${t("No promoted products with activity yet.", "কার্যকলাপসহ কোনো প্রচারিত পণ্য এখনো নেই।")}</p>
             <button class="af-btn af-btn-quiet af-btn-sm" data-nav="products">${t("Browse products", "পণ্য দেখুন")}</button></div>`}
      </section>
      <section class="af-card">
        <div class="af-card-head"><h3>${icon("wallet")}${t("Your Earnings", "আপনার আয়")}</h3>
          <button class="af-view-all" data-nav="earnings">${t("View Details", "বিস্তারিত দেখুন")} →</button></div>
        <div class="af-earn-total">${money(earn.total_taka ?? d?.earnings_taka)}</div>
        <div class="af-muted" style="font-size:13px">${t("Total Commission", "মোট কমিশন")}</div>
        <div class="af-earn-rows">
          <div><i style="background:var(--ax-green)"></i>${t("Approved Commission", "অনুমোদিত কমিশন")}<b>${money(earn.approved_taka)}</b></div>
          <div><i style="background:var(--red)"></i>${t("Pending Commission", "অপেক্ষমাণ কমিশন")}<b>${money(earn.pending_taka)}</b></div>
          <div><i style="background:var(--faint)"></i>${t("Rejected Commission", "প্রত্যাখ্যাত কমিশন")}<b>${money(earn.rejected_taka)}</b></div>
        </div>
      </section>
      <section class="af-card">
        <div class="af-card-head"><h3>${icon("clock")}${t("Recent Activity", "সাম্প্রতিক কার্যকলাপ")}</h3>
          <button class="af-view-all" data-nav="account" data-sub="notifications">${t("View All", "সব দেখুন")} →</button></div>
        ${activity.length ? activity.map((a) => `<div class="af-act-row"><span class="af-act-dot"></span>
            <div class="af-act-main">${esc(a.text || a.kind || "")}</div>
            <span class="af-act-time">${esc(relTime(a.created_at))}</span></div>`).join("")
          : `<div class="af-empty"><p>${t("Nothing yet — orders and commission updates from your links will show here.", "এখনো কিছু নেই — আপনার লিংক থেকে অর্ডার ও কমিশনের আপডেট এখানে দেখা যাবে।")}</p></div>`}
      </section>
    </div>
    ${helpStrip()}`;
  container.querySelectorAll("[data-days]").forEach((b) => b.addEventListener("click", () => {
    dashDays = Number(b.dataset.days) || 30;
    renderDashboard(container, c);
  }));
  bindHelpStrip();
}
function helpStrip() {
  return `<div class="af-help-strip">${icon("headset")}
    <div><strong>${t("Need help or have questions?", "সহায়তা দরকার বা প্রশ্ন আছে?")}</strong>
    <span>${t("Visit our Help Center or contact our support team.", "আমাদের হেল্প সেন্টারে যান বা সহায়তা দলের সঙ্গে যোগাযোগ করুন।")}</span></div>
    <button class="af-btn af-btn-quiet" id="af-help-go">${t("Go to Help Center", "হেল্প সেন্টারে যান")}${icon("arrow")}</button></div>`;
}
function bindHelpStrip() {
  document.getElementById("af-help-go")?.addEventListener("click", () => navigate("account", { sub: "support" }));
}
registry.set("dashboard", renderDashboard);

/* ---------------- boot ---------------- */
let bootSeq = 0;
/* Which gate is on screen ("guest" | "trouble" | "apply" | null =
   signed-up shell). The storage listener below uses it so an
   other-tab login only repaints a pure guest gate (nothing typed to
   lose), while an account switch always re-boots. */
let gateKind = null;

function paintGuest() {
  gateKind = "guest";
  state.user = null; state.me = null;
  const root = document.getElementById("af-root");
  syncGateTitle();
  if (root) root.innerHTML = `${skipLink()}<div class="af-shell" style="grid-template-columns:1fr;grid-template-rows:auto minmax(0,1fr)">${gateBannerHTML()}<main class="af-content" id="af-content" tabindex="-1">${signedOutHTML()}</main></div>`;
}

/* L48 P3-4/P3-5: honest trouble gate, same treatment as admin (L47)
   and account — friendly localized copy, never the raw backend
   message (a 5xx/network body is not user copy, and in BN it leaked
   verbatim English under a Bangla heading). Token is kept: a
   transient failure proves nothing about the session. */
function paintTrouble(kind, status) {
  gateKind = "trouble";
  state.user = null; state.me = null;
  const heading = kind === "affiliate"
    ? t("Couldn't load the Affiliate Center", "অ্যাফিলিয়েট সেন্টার লোড করা যায়নি")
    : t("Couldn't load your account", "আপনার অ্যাকাউন্ট লোড করা যায়নি");
  const body = status === 429
    ? t("Too many tries — please wait a moment and try again.", "অনেকবার চেষ্টা করা হয়েছে — কিছুক্ষণ অপেক্ষা করে আবার চেষ্টা করুন।")
    : kind === "affiliate"
      ? t("We could not check your affiliate signup, so nothing was changed. Check your connection and try again.", "আপনার অ্যাফিলিয়েট নিবন্ধন যাচাই করা যায়নি, তাই কিছুই বদলায়নি। আপনার সংযোগ পরীক্ষা করে আবার চেষ্টা করুন।")
      : t("Check your connection and try again.", "আপনার সংযোগ পরীক্ষা করে আবার চেষ্টা করুন।");
  const root = document.getElementById("af-root");
  if (!root) return;
  syncGateTitle();
  root.innerHTML = `${skipLink()}<div class="af-shell" style="grid-template-columns:1fr;grid-template-rows:auto minmax(0,1fr)">${gateBannerHTML()}<main class="af-content" id="af-content" tabindex="-1">${gateHTML(`
    <h1 style="font-size:22px;margin:0 0 6px">${heading}</h1>
    <p>${body}</p>
    <p><button type="button" class="af-btn" id="af-trouble-retry">${t("Try again", "আবার চেষ্টা করুন")}</button></p>`)}</main></div>`;
  document.getElementById("af-trouble-retry")?.addEventListener("click", (e) => {
    e.currentTarget.disabled = true;
    /* Account kind: api.js reuses a transient /auth/me failure for
       30s in-tab, so re-booting would replay it — clean reload, as
       admin's trouble gate does. Affiliate kind: /affiliate/me is
       not cached, so a plain re-boot recovers without a reload. */
    if (kind === "account") location.reload();
    else boot(true);
  });
}

/* Multi-tab session sync. L47 E3: token cleared / storage cleared in
   another tab -> drop identity and paint the signed-out gate here
   without reload, so no name/email or prefilled apply form lingers.
   L48 P3-7/8: a token appearing while this tab sits on the guest
   gate (other-tab login) re-boots into the account; token ->
   different-token (other-tab account switch, incl. refresh rotation)
   always re-boots, so a stale prefill/identity never submits as the
   new account. boot() bumps bootSeq, invalidating in-flight paints. */
window.addEventListener("storage", (event) => {
  if (event.key === null || (event.key === "nook-token" && event.oldValue && !event.newValue)) {
    bootSeq += 1; /* invalidate any in-flight boot paint */
    state.renderSeq += 1; /* and any in-flight section paint */
    paintGuest();
    return;
  }
  if (event.key !== "nook-token" || !event.newValue) return;
  if (event.oldValue && event.oldValue !== event.newValue) { boot(true); return; }
  if (!event.oldValue && gateKind === "guest") boot(true);
});

async function boot(fetchIdentity = true) {
  canonicalizeRoute(); /* L53 P3-21: honest URL even on guest/apply gates */
  const seq = ++bootSeq;
  const root = document.getElementById("af-root");
  document.getElementById("af-static-h1")?.remove(); /* U06: shell/gate h1 is the one h1 */
  document.documentElement.lang = storeLanguage();
  if (fetchIdentity) {
    if (!isLoggedIn()) { paintGuest(); return; }
    try {
      const user = await api("/api/v1/auth/me");
      if (seq !== bootSeq) return;
      state.user = user;
    } catch (ex) {
      if (seq !== bootSeq) return;
      if (ex?.status === 401) { paintGuest(); return; }
      paintTrouble("account", ex?.status);
      return;
    }
    try {
      const me = await api("/api/v1/affiliate/me");
      if (seq !== bootSeq) return;
      state.me = me;
    } catch (ex) {
      if (seq !== bootSeq) return;
      /* L48 P3-5: only a definitive not-signed-up answer (404, or
         the real backend's 200 already_signed_up:false above) may
         show the apply form. Any other failure (5xx/network/429…)
         is unknown enrolment — a signed-up affiliate must not be
         told to register interest again — so trouble + retry. */
      if (ex?.status !== 404) { paintTrouble("affiliate", ex?.status); return; }
      state.me = null;
    }
  }
  root.innerHTML = shellHTML();
  bindShell();
  if (!state.me?.already_signed_up) {
    gateKind = "apply";
    syncGateTitle();
    document.querySelectorAll("[data-nav]").forEach((a) => a.removeAttribute("aria-current"));
    document.getElementById("af-content").innerHTML = applyHTML();
    bindApply();
    return;
  }
  gateKind = null;
  renderRoute();
}
boot();
