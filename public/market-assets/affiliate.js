// Nook Affiliate Dashboard — shell, routing, auth gate, Dashboard section.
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

import { api, clearToken, getToken, isLoggedIn, login, logout, register, setToken } from "./api.js";
import { t, storeLanguage, updateLanguage, displayNumber, bnDigits } from "./affiliate-language.js";

/* Social OAuth return: backend redirects to /#auth_token=... on this
   origin when the flow started here (?next=affiliate). Store + strip
   before boot so the dashboard renders signed-in; errors surface in
   the auth card. */
let socialAuthError = false;
let socialAuthErrorCode = "";
/* Fix-wave 2: a fragment token is unverified until /auth/me confirms
   it (like auth.js). boot() awaits this promise, so the dashboard
   never renders or calls the API with a planted/garbage token; ANY
   failure (401/403 or network error) drops it — never keep an
   unverified token as the stored session. */
let fragmentTokenVerify = null;

/* Login-CSRF / session-fixation guard (batch C): a fragment token
   is accepted ONLY when this browser started an OAuth flow in
   the last 10 minutes (marker set on the social-button/anchor
   click, consumed on return). An attacker's own valid token in
   a planted link has no marker and is dropped without touching
   any existing session. */
const OAUTH_FLOW_KEY = "nook-oauth-flow-started";
function markOAuthFlow() {
  try { sessionStorage.setItem(OAUTH_FLOW_KEY, String(Date.now())); } catch {}
}
function consumeOAuthFlow() {
  try {
    const started = Number(sessionStorage.getItem(OAUTH_FLOW_KEY) || 0);
    sessionStorage.removeItem(OAUTH_FLOW_KEY);
    return started > 0 && Date.now() - started < 10 * 60 * 1000;
  } catch { return false; }
}
document.addEventListener("click", (event) => {
  const anchor = event.target?.closest?.('a[href*="/api/v1/auth/"]');
  if (anchor) markOAuthFlow();
}, true);

(function handleSocialReturn() {
  const hash = window.location.hash || "";
  const tokenMatch = hash.match(/[#&]auth_token=([^&]+)/);
  const errorMatch = hash.match(/[#&]auth_error=([^&]+)/);
  if (!tokenMatch && !errorMatch) return;
  try { history.replaceState(null, "", window.location.pathname + window.location.search); } catch {}
  if (!consumeOAuthFlow()) { socialAuthError = true; return; }
  if (!tokenMatch) { socialAuthError = true; try { socialAuthErrorCode = decodeURIComponent(errorMatch[1]); } catch {} return; }
  let token = "";
  try { token = decodeURIComponent(tokenMatch[1]); } catch {}
  if (!token) { socialAuthError = true; return; }
  setToken(token);
  fragmentTokenVerify = api("/api/v1/auth/me", { authRequired: false })
    .catch(() => {
      if (getToken() === token) clearToken();
      socialAuthError = true;
    });
})();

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
  arrow: '<path d="M4 12h15M13 6l6 6-6 6"/>',
  alert: '<path d="M12 3 2.5 20h19Z"/><path d="M12 10v4.5"/><circle cx="12" cy="17.4" r=".6" fill="currentColor"/>',
  out: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5M21 12H9"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.3 2.9-5 6.5-5s6.5 1.7 6.5 5"/><path d="M16 5.2a3.5 3.5 0 0 1 0 6.1M18.5 15.4c1.8.7 3 2.2 3 4.6"/>',
  bolt: '<path d="M13 2 4.5 13.5H11L9.5 22 19 10h-6.5Z"/>',
  shield: '<path d="M12 3l7 2.5V11c0 4.6-3 8.4-7 10-4-1.6-7-5.4-7-10V5.5Z"/><path d="m9 11.5 2.2 2.2L15.5 9.5"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3.5 7 8.5 6 8.5-6"/>',
  lock: '<rect x="4.5" y="11" width="15" height="9.5" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  trophy: '<path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0Z"/><path d="M7 5H4a1 1 0 0 0-1 1c0 2.2 1.8 4 4 4M17 5h3a1 1 0 0 1 1 1c0 2.2-1.8 4-4 4"/>',
  eyeoff: '<path d="M3 3l18 18"/><path d="M10.6 6.1A9.8 9.8 0 0 1 12 6c6.5 0 10 6 10 6a17.6 17.6 0 0 1-3.2 3.5M6.6 6.9A16.9 16.9 0 0 0 2 12s3.5 6 10 6c1.5 0 2.9-.3 4.1-.9"/>',
};
export const icon = (name, cls = "af-ico") =>
  `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;

/* Dark mode: one shared localStorage key. The studio preferences
   checkbox writes the same key ("1"/"0"); affiliate.html applies it
   inline before first paint and this re-applies it on boot, so every
   affiliate page (gate included) matches even before studio loads.
   Accept the common truthy spellings so either writer syncs. */
const DARK_KEY = "nook-affiliate-dark";
function applyDarkMode() {
  let on = false;
  try { on = ["1", "true", "dark", "yes", "on"].includes(String(localStorage.getItem(DARK_KEY) || "").toLowerCase()); } catch {}
  document.body?.classList.toggle("af-dark", on);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", on ? "#10131a" : "#F45116");
  return on;
}
applyDarkMode();
/* Persist any later toggle (e.g. studio prefs flipping body.af-dark)
   back to the shared key, so the choice survives reload/navigation. */
if (document.body && window.MutationObserver) {
  new MutationObserver(() => {
    try { localStorage.setItem(DARK_KEY, document.body.classList.contains("af-dark") ? "1" : "0"); } catch {}
  }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
}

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
/* Order is grouped Earn -> Promote -> Grow -> Account so the group
   headings studio design() injects from data-nav stay contiguous
   (one heading per group, never repeated). Icons are distinct SVGs. */
const SECTIONS = [
  { name: "dashboard", icon: "home", label: () => t("Overview", "ওভারভিউ"), title: () => t("Affiliate Dashboard", "অ্যাফিলিয়েট ড্যাশবোর্ড"), desc: () => t("Track your performance and grow your earnings with Nook.", "আপনার পারফরম্যান্স দেখুন এবং Nook-এর সঙ্গে আয় বাড়ান।") },
  { name: "earnings", icon: "wallet", label: () => t("Earnings", "আয়"), title: () => t("Earnings", "আয়"), desc: () => t("Commission earned, pending, approved and rejected.", "অর্জিত, অপেক্ষমাণ, অনুমোদিত ও প্রত্যাখ্যাত কমিশন।"), module: "affiliate-links.js" },
  { name: "payments", icon: "card", label: () => t("Payments", "পেমেন্ট"), title: () => t("Payments", "পেমেন্ট"), desc: () => t("Payment methods and withdrawal requests.", "পেমেন্ট পদ্ধতি ও উত্তোলনের অনুরোধ।"), module: "affiliate-money.js" },
  { name: "orders", icon: "cart", label: () => t("Orders", "অর্ডার"), title: () => t("Referred Orders", "রেফার করা অর্ডার"), desc: () => t("Orders placed through your links and their commission status.", "আপনার লিংক দিয়ে দেওয়া অর্ডার ও তার কমিশনের অবস্থা।"), module: "affiliate-insights.js" },
  { name: "products", icon: "box", label: () => t("Products", "পণ্য"), title: () => t("Products", "পণ্য"), desc: () => t("Browse products to promote and generate your affiliate links.", "প্রচারের জন্য পণ্য দেখুন এবং অ্যাফিলিয়েট লিংক তৈরি করুন।"), module: "affiliate-products.js" },
  { name: "links", icon: "link", label: () => t("My Links", "আমার লিংক"), title: () => t("My Affiliate Links", "আমার অ্যাফিলিয়েট লিংক"), desc: () => t("Your links and how each one performs.", "আপনার লিংক ও প্রতিটির পারফরম্যান্স।"), module: "affiliate-links.js" },
  { name: "analytics", icon: "chart", label: () => t("Analytics", "অ্যানালিটিক্স"), title: () => t("Analytics", "অ্যানালিটিক্স"), desc: () => t("Clicks, orders, conversion and earnings by product, source and link.", "পণ্য, উৎস ও লিংক অনুযায়ী ক্লিক, অর্ডার, কনভার্সন ও আয়।"), module: "affiliate-insights.js" },
  { name: "leaderboard", icon: "trophy", label: () => t("Leaderboard", "লিডারবোর্ড"), title: () => t("Leaderboard", "লিডারবোর্ড"), desc: () => t("Weekly and monthly affiliate ranking. Champion bonus is not decided yet (Demo).", "সাপ্তাহিক ও মাসিক অ্যাফিলিয়েট র‍্যাংকিং। চ্যাম্পিয়ন বোনাস এখনো ঠিক হয়নি (ডেমো)।"), module: "affiliate-insights.js" },
  { name: "growth", icon: "bolt", label: () => t("Growth", "গ্রোথ"), title: () => t("Growth Tools", "গ্রোথ টুলস"), desc: () => t("Banners, referral, campaigns, API tokens and demo commission tiers.", "ব্যানার, রেফারেল, ক্যাম্পেইন, API টোকেন ও ডেমো কমিশন ধাপ।"), module: "affiliate-growth.js" },
  { name: "guide", icon: "help", label: () => t("Guide", "গাইড"), title: () => t("Affiliate Guide", "অ্যাফিলিয়েট গাইড"), desc: () => t("How to create a link, share it, track results and request a withdrawal.", "কীভাবে লিংক তৈরি, শেয়ার, ফলাফল দেখা ও উত্তোলনের অনুরোধ করবেন।"), module: "affiliate-guide.js" },
  { name: "account", icon: "user", label: () => t("Account", "অ্যাকাউন্ট"), title: () => t("Account", "অ্যাকাউন্ট"), desc: () => t("Profile, KYC, notifications and support.", "প্রোফাইল, KYC, বিজ্ঞপ্তি ও সহায়তা।"), module: "affiliate-account.js" },
];
const sectionOf = (name) => SECTIONS.find((s) => s.name === name) || SECTIONS[0];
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
function shellHTML() {
  const name = state.user?.name || state.me?.name || t("Affiliate Partner", "অ্যাফিলিয়েট পার্টনার");
  const initial = esc((name.trim()[0] || "N").toUpperCase());
  return `
  <div class="af-shell">
    <div class="af-scrim" id="af-scrim"></div>
    <aside class="af-side" id="af-side" aria-label="${t("Affiliate Dashboard navigation", "অ্যাফিলিয়েট ড্যাশবোর্ড নেভিগেশন")}">
      <a class="af-logo" href="https://nook.npcautomators.com/" aria-label="Nook home">nook<span class="af-dot">.</span></a>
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
        <h1>${t("Affiliate Dashboard", "অ্যাফিলিয়েট ড্যাশবোর্ড")}</h1>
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
              <a href="https://nook.npcautomators.com/" role="menuitem">${icon("home")}${t("Back to Nook", "Nook-এ ফিরুন")}</a>
              <button type="button" id="af-signout" role="menuitem">${icon("out")}${t("Sign out", "সাইন আউট")}</button>
            </div>
          </div>
        </div>
      </header>
      <main class="af-content" id="af-content"></main>
    </div>
    <nav class="af-bottom-nav" aria-label="${t("Affiliate menu", "অ্যাফিলিয়েট মেনু")}">
      ${[["dashboard", t("Overview", "ওভারভিউ")], ["products", t("Products", "পণ্য")],
          ["links", t("Links", "লিংক")], ["payments", t("Payments", "পেমেন্ট")],
          ["account", t("Account", "অ্যাকাউন্ট")]]
        .map(([n, short]) => ({ s: SECTIONS.find((x) => x.name === n), short }))
        .filter((x) => x.s)
        .map(({ s, short }) => `<a href="/affiliate.html?section=${s.name}" data-nav="${s.name}" aria-label="${esc(s.label())}">${icon(s.icon)}<span>${esc(short)}</span></a>`).join("")}
    </nav>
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
    location.href = "https://nook.npcautomators.com/";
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
  return `<div class="af-gate"><div class="af-card">${inner}</div></div>`;
}
const GOOGLE_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"/><path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z"/><path fill="#FBBC05" d="M5.27 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.98-3.09z"/><path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.98 3.09C6.22 6.86 8.87 4.75 12 4.75z"/></svg>`;
const FACEBOOK_SVG = `<svg viewBox="0 0 24 24" fill="#1877F2" aria-hidden="true"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>`;
/* Flat affiliate visual: peach disc, link card with rising line,
   megaphone, taka coins. Decorative only. */
const AFA_ART = `<svg viewBox="0 0 340 340" aria-hidden="true" focusable="false">
  <circle cx="205" cy="165" r="140" fill="var(--ax-cream)"/>
  <circle cx="290" cy="300" r="52" fill="var(--red-soft)"/>
  <g transform="rotate(-8 150 160)">
    <rect x="70" y="80" width="165" height="165" rx="18" fill="#fff" stroke="var(--line)"/>
    <text x="92" y="128" font-family="inherit" font-size="30" font-weight="800" fill="var(--ink)">nook<tspan fill="var(--red)">.</tspan></text>
    <polyline points="92,205 128,178 152,190 196,140" fill="none" stroke="var(--red)" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M182 138h16v16" fill="none" stroke="var(--red)" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
  </g>
  <g>
    <path d="M185 235 L285 190 v95 L185 268 Z" fill="#fff" stroke="var(--line)"/>
    <ellipse cx="285" cy="237" rx="20" ry="48" fill="var(--red)"/>
    <ellipse cx="285" cy="237" rx="10" ry="32" fill="var(--red-dark)"/>
    <path d="M185 235 h-18 a10 10 0 0 0 0 33 h18 Z" fill="var(--red)"/>
    <path d="M205 262 l14 52 a10 10 0 0 0 20-4 l-10-44 Z" fill="var(--red)"/>
  </g>
  <g font-family="inherit" font-weight="800" text-anchor="middle">
    <circle cx="262" cy="82" r="30" fill="#F5B81E"/><circle cx="262" cy="82" r="23" fill="none" stroke="#D99A06" stroke-width="3"/>
    <text x="262" y="93" font-size="26" fill="#8A5E00">৳</text>
    <circle cx="52" cy="262" r="34" fill="#F5B81E"/><circle cx="52" cy="262" r="26" fill="none" stroke="#D99A06" stroke-width="3"/>
    <text x="52" y="274" font-size="29" fill="#8A5E00">৳</text>
  </g>
</svg>`;

function signedOutHTML() {
  const bn = storeLanguage() === "bn";
  const benefit = (ic, title, sub) => `
    <div class="afa-benefit"><span class="afa-benefit-ico">${icon(ic)}</span>
      <div><strong>${title}</strong><span>${sub}</span></div></div>`;
  const pwField = (id, label, autocomplete, placeholder) => `
    <div class="afa-field"><label for="${id}">${label}</label>
      <span class="afa-input-wrap">${icon("lock")}
        <input class="afa-input" id="${id}" name="password" type="password" autocomplete="${autocomplete}" required maxlength="128" placeholder="${placeholder}" aria-describedby="${id}-error">
        <button class="afa-pw-toggle" type="button" data-pw-toggle="${id}" aria-label="${t("Show password", "পাসওয়ার্ড দেখান")}" aria-pressed="false">${icon("eyeoff")}</button>
      </span><span class="afa-field-error" id="${id}-error" hidden></span></div>`;
  const emailField = (id) => `
    <div class="afa-field"><label for="${id}">${t("Email Address", "ইমেইল ঠিকানা")}</label>
      <span class="afa-input-wrap">${icon("mail")}
        <input class="afa-input" id="${id}" name="email" type="email" autocomplete="email" required maxlength="120" placeholder="you@example.com" aria-describedby="${id}-error">
      </span><span class="afa-field-error" id="${id}-error" hidden></span></div>`;
  const social = `
    <div class="afa-or">${t("or", "অথবা")}</div>
    <div class="afa-social">
      <a href="/api/v1/auth/google?next=affiliate">${GOOGLE_SVG}${t("Continue with Google", "Google দিয়ে চালিয়ে যান")}</a>
      <a href="/api/v1/auth/facebook?next=affiliate">${FACEBOOK_SVG}${t("Continue with Facebook", "Facebook দিয়ে চালিয়ে যান")}</a>
    </div>`;
  return `
  <div class="afa-page">
    <header class="afa-head"><div class="afa-wrap afa-head-in">
      <a class="afa-logo" href="https://nook.npcautomators.com/" aria-label="Nook home">nook<span class="af-dot">.</span></a>
      <span class="afa-divider" aria-hidden="true"></span>
      <a class="afa-back" href="https://nook.npcautomators.com/">${icon("home")}${t("Back to Nook", "Nook-এ ফিরুন")}</a>
      <div class="afa-head-right">
        <div class="af-lang" role="group" aria-label="${t("Language", "ভাষা")}">
          <button type="button" data-afa-lang="en" aria-pressed="${!bn}">EN</button>
          <button type="button" data-afa-lang="bn" aria-pressed="${bn}">বাংলা</button>
        </div>
        <a class="afa-help" href="/commerce.html?view=help">${icon("help")}<span class="afa-help-text">${t("Need Help?", "সহায়তা দরকার?")}</span></a>
      </div>
    </div></header>
    <main class="afa-wrap afa-main">
      <section class="afa-promo" aria-label="${t("Nook Affiliate Program", "Nook অ্যাফিলিয়েট প্রোগ্রাম")}">
        <span class="afa-badge">${icon("users")}${t("Nook Affiliate Program", "Nook অ্যাফিলিয়েট প্রোগ্রাম")}</span>
        <h1>${bn ? `Nook <span class="afa-accent">অ্যাফিলিয়েট</span> দিয়ে আরও আয় করুন` : `Earn More with<br>Nook <span class="afa-accent">Affiliate</span>`}</h1>
        <p class="afa-lede">${t("Share Nook with your audience and earn commission on eligible successful purchases. Approval is manual and rates are set per campaign — no rate is promised here.", "আপনার দর্শকদের সঙ্গে Nook শেয়ার করুন এবং যোগ্য সফল কেনাকাটায় কমিশন পান। অনুমোদন ম্যানুয়াল এবং হার ক্যাম্পেইন অনুযায়ী ঠিক হয় — এখানে কোনো হারের প্রতিশ্রুতি দেওয়া হয় না।")}</p>
        <div class="afa-benefits">
          ${benefit("chart", t("Earn Commission", "কমিশন পান"), t("On eligible successful sales", "যোগ্য সফল বিক্রিতে"))}
          ${benefit("bolt", t("Easy to Share", "সহজে শেয়ার করুন"), t("Get your unique affiliate links", "আপনার অনন্য অ্যাফিলিয়েট লিংক পান"))}
          ${benefit("shield", t("Trusted Platform", "বিশ্বস্ত প্ল্যাটফর্ম"), t("Invite-only pilot, manual approval", "শুধু আমন্ত্রিতদের পরীক্ষামূলক, ম্যানুয়াল অনুমোদন"))}
        </div>
        <div class="afa-art" aria-hidden="true">${AFA_ART}</div>
      </section>
      <section class="afa-card" aria-labelledby="afa-card-title">
        <h2 id="afa-card-title">${t("Sign in to open the Affiliate Dashboard", "অ্যাফিলিয়েট ড্যাশবোর্ড খুলতে সাইন ইন করুন")}</h2>
        <p class="afa-card-sub">${t("Access your affiliate dashboard to track your own clicks, orders and earnings. It needs your Nook account.", "আপনার নিজের ক্লিক, অর্ডার ও আয় দেখতে অ্যাফিলিয়েট ড্যাশবোর্ডে যান। এর জন্য আপনার Nook অ্যাকাউন্ট দরকার।")}</p>
        <div class="afa-tabs" role="tablist" aria-label="${t("Sign in or create account", "সাইন ইন বা অ্যাকাউন্ট তৈরি")}">
          <button class="afa-tab" type="button" role="tab" id="afa-tab-signin" aria-controls="afa-panel-signin" aria-selected="true" data-afa-tab="signin">${t("Sign In", "সাইন ইন")}</button>
          <button class="afa-tab" type="button" role="tab" id="afa-tab-create" aria-controls="afa-panel-create" aria-selected="false" tabindex="-1" data-afa-tab="create">${t("Create Account", "অ্যাকাউন্ট তৈরি")}</button>
        </div>
        <div class="afa-panel" role="tabpanel" id="afa-panel-signin" aria-labelledby="afa-tab-signin">
          <form class="afa-form" id="afa-signin" novalidate>
            ${emailField("afa-si-email")}
            ${pwField("afa-si-password", t("Password", "পাসওয়ার্ড"), "current-password", t("Enter your password", "আপনার পাসওয়ার্ড লিখুন"))}
            <div class="afa-row"><a class="afa-forgot" href="/commerce.html?view=help&article=acct-password">${t("Forgot password?", "পাসওয়ার্ড ভুলে গেছেন?")}</a></div>
            <p class="af-form-error" id="afa-si-error" role="alert" hidden></p>
            <button class="af-btn afa-submit" type="submit">${icon("out")}${t("Sign In", "সাইন ইন")}</button>
            ${social}
            <p class="afa-switch">${t("Don't have an account?", "অ্যাকাউন্ট নেই?")} <button type="button" data-afa-goto="create">${t("Join Now", "এখনই যোগ দিন")} <svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></button></p>
          </form>
        </div>
        <div class="afa-panel" role="tabpanel" id="afa-panel-create" aria-labelledby="afa-tab-create" hidden>
          <form class="afa-form" id="afa-create" novalidate>
            <div class="afa-grid2">
              <div class="afa-field"><label for="afa-cr-name">${t("Full Name", "পুরো নাম")}</label>
                <input class="afa-input afa-input--plain" id="afa-cr-name" name="name" type="text" autocomplete="name" required maxlength="70" placeholder="${t("Your name", "আপনার নাম")}" aria-describedby="afa-cr-name-error">
                <span class="afa-field-error" id="afa-cr-name-error" hidden></span></div>
              <div class="afa-field"><label for="afa-cr-phone">${t("Phone (optional)", "ফোন (ঐচ্ছিক)")}</label>
                <input class="afa-input afa-input--plain" id="afa-cr-phone" name="phone" type="tel" autocomplete="tel" maxlength="20" placeholder="01XXXXXXXXX" aria-describedby="afa-cr-phone-error">
                <span class="afa-field-error" id="afa-cr-phone-error" hidden></span></div>
            </div>
            ${emailField("afa-cr-email")}
            <div class="afa-grid2">
              ${pwField("afa-cr-password", t("Password", "পাসওয়ার্ড"), "new-password", t("At least 8 characters", "কমপক্ষে ৮ অক্ষর"))}
              ${pwField("afa-cr-confirm", t("Confirm Password", "পাসওয়ার্ড নিশ্চিত করুন"), "new-password", t("Repeat password", "পাসওয়ার্ড আবার লিখুন"))}
            </div>
            <p class="afa-note">${t("Creating a Nook account does not by itself make you an affiliate — after sign-in you register your interest, and approval is manual.", "শুধু Nook অ্যাকাউন্ট তৈরি করলেই আপনি অ্যাফিলিয়েট হবেন না — সাইন ইন করার পর আগ্রহ নিবন্ধন করবেন, এবং অনুমোদন ম্যানুয়াল।")}</p>
            <label class="afa-check"><input type="checkbox" id="afa-cr-terms">
              <span>${t("I agree to the", "আমি সম্মত")} <a href="/terms.html" target="_blank" rel="noopener">${t("Terms of Service", "সেবার শর্তাবলি")}</a> ${t("and", "এবং")} <a href="/privacy.html" target="_blank" rel="noopener">${t("Privacy Policy", "গোপনীয়তা নীতি")}</a>.</span></label>
            <span class="afa-field-error" id="afa-cr-terms-error" hidden></span>
            <p class="af-form-error" id="afa-cr-error" role="alert" hidden></p>
            <button class="af-btn afa-submit" type="submit">${t("Create Account", "অ্যাকাউন্ট তৈরি")}</button>
            ${social}
            <p class="afa-switch">${t("Already have an account?", "ইতিমধ্যে অ্যাকাউন্ট আছে?")} <button type="button" data-afa-goto="signin">${t("Sign In", "সাইন ইন")} <svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></button></p>
          </form>
        </div>
      </section>
    </main>
    <footer class="afa-foot"><div class="afa-wrap afa-foot-in">
      <a class="afa-logo" href="https://nook.npcautomators.com/" aria-label="Nook home">nook<span class="af-dot">.</span></a>
      <span>© ${new Date().getFullYear()} Nook. ${t("All rights reserved.", "সর্বস্বত্ব সংরক্ষিত।")}</span>
      <nav aria-label="${t("Legal and help", "আইনি ও সহায়তা")}">
        <a href="/privacy.html">${t("Privacy Policy", "গোপনীয়তা নীতি")}</a><span aria-hidden="true">|</span>
        <a href="/terms.html">${t("Terms of Service", "সেবার শর্তাবলি")}</a><span aria-hidden="true">|</span>
        <a href="/commerce.html?view=help">${t("Help Center", "হেল্প সেন্টার")}</a>
      </nav>
    </div></footer>
  </div>`;
}

function bindAuthGate() {
  const tabs = [...document.querySelectorAll("[data-afa-tab]")];
  const activate = (name, focusTab = false) => {
    tabs.forEach((tab) => {
      const on = tab.dataset.afaTab === name;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
      document.getElementById(tab.getAttribute("aria-controls")).hidden = !on;
      if (on && focusTab) tab.focus();
    });
  };
  tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => activate(tab.dataset.afaTab));
    tab.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      e.preventDefault();
      const next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
      activate(next.dataset.afaTab, true);
    });
  });
  document.querySelectorAll("[data-afa-goto]").forEach((b) =>
    b.addEventListener("click", () => activate(b.dataset.afaGoto)));
  document.querySelectorAll("[data-afa-lang]").forEach((b) =>
    b.addEventListener("click", () => {
      if (b.dataset.afaLang === storeLanguage()) return;
      updateLanguage(b.dataset.afaLang);
      boot();
    }));
  document.querySelectorAll("[data-pw-toggle]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const input = document.getElementById(btn.dataset.pwToggle);
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      btn.setAttribute("aria-pressed", String(show));
      btn.setAttribute("aria-label", show ? t("Hide password", "পাসওয়ার্ড লুকান") : t("Show password", "পাসওয়ার্ড দেখান"));
      btn.innerHTML = icon(show ? "eye" : "eyeoff");
      input.focus();
    }));

  const fieldError = (id, msg) => {
    const input = document.getElementById(id);
    const err = document.getElementById(`${id}-error`);
    if (err) { err.textContent = msg || ""; err.hidden = !msg; }
    if (input) input.setAttribute("aria-invalid", msg ? "true" : "false");
    return !msg;
  };
  const validEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
  const busy = (form, on, label) => {
    const btn = form.querySelector("button[type=submit]");
    if (on) { btn.dataset.html = btn.innerHTML; btn.disabled = true; btn.innerHTML = `<span class="afa-spinner" aria-hidden="true"></span>${label}`; }
    else { btn.disabled = false; if (btn.dataset.html) btn.innerHTML = btn.dataset.html; }
  };
  if (socialAuthError) {
    const err = document.getElementById("afa-si-error");
    err.textContent = socialAuthErrorCode === "token_exchange_failed"
      ? t("Social sign-in failed: our server could not reach the provider. The admin has been notified — please try again in a few minutes.", "সোশ্যাল সাইন-ইন ব্যর্থ: সার্ভার provider-এর সাথে যোগাযোগ করতে পারেনি। অ্যাডমিনকে জানানো হয়েছে — কয়েক মিনিট পর আবার চেষ্টা করুন।")
      : socialAuthErrorCode === "account_suspended"
        ? t("This account is suspended. Contact Nook Support.", "এই অ্যাকাউন্ট suspend করা আছে। Nook Support-এ যোগাযোগ করুন।")
        : t("Social login failed. Please try again.", "সোশ্যাল লগইন ব্যর্থ হয়েছে। আবার চেষ্টা করুন।");
    err.hidden = false;
    socialAuthError = false;
  }

  document.getElementById("afa-signin").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const err = document.getElementById("afa-si-error");
    const email = document.getElementById("afa-si-email").value.trim();
    const password = document.getElementById("afa-si-password").value;
    let ok = fieldError("afa-si-email", validEmail(email) ? "" : t("Enter a valid email address, e.g. you@example.com.", "সঠিক ইমেইল ঠিকানা লিখুন, যেমন you@example.com।"));
    ok = fieldError("afa-si-password", password ? "" : t("Enter your password.", "আপনার পাসওয়ার্ড লিখুন।")) && ok;
    if (!ok) return;
    err.hidden = true;
    busy(form, true, t("Signing in…", "সাইন ইন হচ্ছে…"));
    try {
      await login(email, password);
      await boot();
    } catch (ex) {
      busy(form, false);
      err.textContent = ex?.status === 401
        ? t("Invalid email or password.", "ভুল ইমেইল বা পাসওয়ার্ড।")
        : (ex?.message || t("Could not sign in right now. Please try again.", "এখন সাইন ইন করা যায়নি। আবার চেষ্টা করুন।"));
      err.hidden = false;
    }
  });

  document.getElementById("afa-create").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const err = document.getElementById("afa-cr-error");
    const name = document.getElementById("afa-cr-name").value.trim();
    const phone = document.getElementById("afa-cr-phone").value.trim();
    const email = document.getElementById("afa-cr-email").value.trim();
    const password = document.getElementById("afa-cr-password").value;
    const confirm = document.getElementById("afa-cr-confirm").value;
    const terms = document.getElementById("afa-cr-terms").checked;
    let ok = fieldError("afa-cr-name", name ? "" : t("Enter your full name.", "আপনার পুরো নাম লিখুন।"));
    ok = fieldError("afa-cr-phone", !phone || /^01[3-9]\d{8}$/.test(phone) ? "" : t("Phone must be a BD mobile number, e.g. 01712345678.", "ফোন বাংলাদেশি মোবাইল নম্বর হতে হবে, যেমন 01712345678।")) && ok;
    ok = fieldError("afa-cr-email", validEmail(email) ? "" : t("Enter a valid email address, e.g. you@example.com.", "সঠিক ইমেইল ঠিকানা লিখুন, যেমন you@example.com।")) && ok;
    ok = fieldError("afa-cr-password", password.length >= 8 && password.length <= 128 ? "" : t("Password must be 8–128 characters.", "পাসওয়ার্ড ৮–১২৮ অক্ষরের হতে হবে।")) && ok;
    ok = fieldError("afa-cr-confirm", confirm === password ? "" : t("Passwords do not match.", "পাসওয়ার্ড দুটি মিলছে না।")) && ok;
    const termsErr = document.getElementById("afa-cr-terms-error");
    termsErr.textContent = terms ? "" : t("Please accept the Terms of Service and Privacy Policy.", "অনুগ্রহ করে সেবার শর্তাবলি ও গোপনীয়তা নীতি মেনে নিন।");
    termsErr.hidden = terms;
    if (!ok || !terms) return;
    err.hidden = true;
    busy(form, true, t("Creating account…", "অ্যাকাউন্ট তৈরি হচ্ছে…"));
    try {
      await register({ email, password, name, phone: phone || undefined });
      toast(t("Nook account created — now register your affiliate interest.", "Nook অ্যাকাউন্ট তৈরি হয়েছে — এখন অ্যাফিলিয়েট আগ্রহ নিবন্ধন করুন।"));
      await boot();
    } catch (ex) {
      busy(form, false);
      err.textContent = ex?.message || t("Could not create the account right now. Please try again.", "এখন অ্যাকাউন্ট তৈরি করা যায়নি। আবার চেষ্টা করুন।");
      err.hidden = false;
    }
  });
}

function applyHTML() {
  return gateHTML(`
    <h2>${t("Join the Nook Affiliate Programme", "Nook অ্যাফিলিয়েট প্রোগ্রামে যোগ দিন")}</h2>
    <p>${t("Nook's product-affiliate programme is an invite-only pilot. Register your interest below — approval is manual, and commission rates are set per campaign, so no rate is promised here.", "Nook-এর পণ্য-অ্যাফিলিয়েট প্রোগ্রাম শুধু আমন্ত্রিতদের জন্য পরীক্ষামূলক। নিচে আগ্রহ নিবন্ধন করুন — অনুমোদন ম্যানুয়াল, এবং কমিশনের হার ক্যাম্পেইন অনুযায়ী ঠিক হয়, তাই এখানে কোনো হারের প্রতিশ্রুতি দেওয়া হয় না।")}</p>
    <form class="af-form" id="af-apply" novalidate>
      <label class="af-field">${t("Your name", "আপনার নাম")}<input class="af-input" name="name" required maxlength="200" autocomplete="name" value="${esc(state.user?.name || "")}"></label>
      <label class="af-field">${t("Contact email", "যোগাযোগের ইমেইল")}<input class="af-input" name="email" type="email" required maxlength="200" autocomplete="email" value="${esc(state.user?.email || "")}"></label>
      <label class="af-field">${t("Primary channel", "প্রধান চ্যানেল")}
        <select class="af-select" name="channel" required>
          ${CHANNELS.map((c) => `<option value="${esc(c)}">${esc(t(c, CHANNEL_BN[c] || c))}</option>`).join("")}
        </select></label>
      <details class="af-optional">
        <summary>${t("Optional details", "ঐচ্ছিক তথ্য")} <span class="af-muted">${t("(social links, followers, note)", "(সোশ্যাল লিংক, ফলোয়ার, নোট)")}</span></summary>
        <div class="af-form af-optional-fields">
      <label class="af-field">${t("Facebook page (optional)", "Facebook page (ঐচ্ছিক)")}<input class="af-input" name="facebook_page" maxlength="300" placeholder="facebook.com/yourpage"></label>
      <label class="af-field">${t("Instagram (optional)", "Instagram (ঐচ্ছিক)")}<input class="af-input" name="instagram" maxlength="300" placeholder="instagram.com/yourname"></label>
      <label class="af-field">${t("YouTube (optional)", "YouTube (ঐচ্ছিক)")}<input class="af-input" name="youtube" maxlength="300" placeholder="youtube.com/@yourchannel"></label>
      <label class="af-field">${t("Website (optional)", "ওয়েবসাইট (ঐচ্ছিক)")}<input class="af-input" name="website" maxlength="300" placeholder="yourwebsite.com"></label>
      <label class="af-field">${t("Followers (optional)", "ফলোয়ার সংখ্যা (ঐচ্ছিক)")}<input class="af-input" name="followers" type="number" min="0"></label>
      <label class="af-field">${t("Anything we should know? (optional)", "আমাদের কি কিছু জানা উচিত? (ঐচ্ছিক)")}
        <textarea class="af-textarea" name="note" rows="3" maxlength="500" placeholder="${t("Your audience, page or site — optional", "আপনার দর্শক, পাতা বা সাইট — ঐচ্ছিক")}"></textarea></label>
        </div>
      </details>
      <p class="af-note">${t("Before joining, read the", "যোগ দেওয়ার আগে পড়ুন")} <a href="/affiliate-terms.html" target="_blank" rel="noopener">${t("Affiliate Terms and Rules", "অ্যাফিলিয়েট শর্ত ও নিয়ম")}</a>. ${t("Demo rates shown anywhere are examples only, not a promise.", "কোথাও দেখানো ডেমো হার শুধু উদাহরণ, প্রতিশ্রুতি নয়।")}</p>
      <p class="af-form-error" id="af-apply-error" role="alert" hidden></p>
      <button class="af-btn" type="submit">${t("Register interest", "আগ্রহ নিবন্ধন করুন")}</button>
    </form>`);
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
    err.hidden = true; btn.disabled = true;
    try {
      const social = {};
      for (const k of ["facebook_page", "instagram", "youtube", "website"]) {
        const v = String(data.get(k) || "").trim();
        if (v) social[k] = v.slice(0, 300);
      }
      const followersRaw = String(data.get("followers") || "").trim();
      if (followersRaw && Number.isFinite(Number(followersRaw))) social.followers = Number(followersRaw);
      const res = await api("/api/v1/affiliate/signup", { method: "POST", body: { name, email, channel, ...social, ...(note ? { note: note.slice(0, 500) } : {}) } });
      state.me = { ...res, already_signed_up: true };
      toast(t("Interest registered — approval is manual.", "আগ্রহ নিবন্ধিত হয়েছে — অনুমোদন ম্যানুয়াল।"));
      boot(false);
    } catch (ex) {
      btn.disabled = false;
      fail(ex?.message || t("Could not register right now. Please try again.", "এখন নিবন্ধন করা যায়নি। আবার চেষ্টা করুন।"));
    }
  });
}
function pendingBanner() {
  if (!state.me?.already_signed_up) return "";
  const status = String(state.me?.status || "").toLowerCase();
  const kyc = String(state.me?.kyc_status || "").toLowerCase();
  // CEO 2026-12-14: dashboard opens at signup; earning and
  // withdrawal stay locked until approval AND KYC are approved.
  if ((status === "approved" || status === "active") && kyc === "approved") return "";
  if (status === "approved" || status === "active") {
    const kycLabel = kyc === "pending"
      ? t("Your account is approved. KYC verification is under review. Commission and withdrawal unlock once KYC is approved.", "আপনার অ্যাকাউন্ট অনুমোদিত। KYC যাচাই চলছে। KYC অনুমোদিত হলে কমিশন ও উত্তোলন খুলবে।")
      : t("Your account is approved. Complete KYC verification to unlock commission and withdrawal.", "আপনার অ্যাকাউন্ট অনুমোদিত। কমিশন ও উত্তোলন খুলতে KYC যাচাই সম্পূর্ণ করুন।");
    return `<div class="af-banner" role="status">${icon("alert")}<p>${kycLabel} <a href="/affiliate.html?section=account&sub=kyc">${t("Open KYC", "KYC খুলুন")}</a></p></div>`;
  }
  const codeEn = state.me?.code ? ` Your code is <strong>${esc(state.me.code)}</strong>.` : "";
  const codeBn = state.me?.code ? ` আপনার কোড <strong>${esc(state.me.code)}</strong>।` : "";
  const label = status === "rejected"
    ? t("Your affiliate application was not approved. Contact support if you think this is a mistake.", "আপনার অ্যাফিলিয়েট আবেদন অনুমোদিত হয়নি। ভুল মনে হলে সহায়তায় যোগাযোগ করুন।")
    : t(`Your affiliate signup is <strong>${esc(state.me?.status || "pending")}</strong> — approval is manual.${codeEn} Clicks on your links are tracked now; commission and withdrawal start once your account and KYC are approved and a campaign rate is in place. Complete KYC in Account.`,
        `আপনার অ্যাফিলিয়েট নিবন্ধন <strong>${esc(state.me?.status || "pending")}</strong> অবস্থায় আছে — অনুমোদন ম্যানুয়াল।${codeBn} আপনার লিংকের ক্লিক এখনই ট্র্যাক হয়; অ্যাকাউন্ট ও KYC অনুমোদিত হলে এবং ক্যাম্পেইনের হার ঠিক হলে কমিশন ও উত্তোলন শুরু হবে। Account থেকে KYC সম্পূর্ণ করুন।`);
  return `<div class="af-banner" role="status">${icon("alert")}<p>${label}</p></div>`;
}
function notEnrolledCard() {
  return `<div class="af-card"><div class="af-empty">${icon("alert")}
    <strong>${t("Register your interest first", "আগে আগ্রহ নিবন্ধন করুন")}</strong>
    <p>${t("You are not an affiliate yet. Register your interest and approval is manual. This section will open with your links and earnings after registration.", "আপনি এখনো অ্যাফিলিয়েট নন। আগ্রহ নিবন্ধন করুন, অনুমোদন ম্যানুয়াল। নিবন্ধনের পর এই বিভাগে আপনার লিংক ও আয় দেখা যাবে।")}</p>
    <button class="af-btn" data-nav="dashboard">${t("Register interest", "আগ্রহ নিবন্ধন করুন")}</button></div></div>`;
}


/* Speed (2026-12-15): section CSS loads with its section, not on
   the gate/login first paint. Relative to this module's URL, so
   a versioned (immutable-cached) affiliate.js pulls the same
   versioned CSS instead of an unversioned revalidating copy. */
const SECTION_CSS = {
  "affiliate-links.js": "affiliate-links.css",
  "affiliate-money.js": "affiliate-money.css",
  "affiliate-account.js": "affiliate-money.css",
  "affiliate-products.js": "affiliate-products.css",
};
const loadedCss = new Set();
function loadSectionCss(moduleName) {
  const file = SECTION_CSS[moduleName];
  if (!file || loadedCss.has(file)) return Promise.resolve();
  return new Promise((resolve) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = new URL(`./${file}`, import.meta.url).href;
    // Only mark loaded on success so a transient failure can
    // retry on the next section open (QA 2026-12-15).
    link.onload = () => { loadedCss.add(file); resolve(); };
    link.onerror = () => { link.remove(); resolve(); };
    document.head.appendChild(link);
  });
}

/* ---------------- route render ---------------- */
async function renderRoute() {
  const params = new URLSearchParams(location.search);
  const section = sectionOf(params.get("section") || "dashboard");
  state.route = section.name;
  state.params = params;
  const seq = ++state.renderSeq;
  document.title = `${section.title()} — Nook Affiliate Dashboard`;
  document.querySelectorAll("[data-nav]").forEach((a) =>
    a.dataset.nav === section.name && !a.dataset.sub ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current"));

  const content = document.getElementById("af-content");
  content.innerHTML = `
    <nav class="af-crumb" aria-label="Breadcrumb"><a href="https://nook.npcautomators.com/">${t("Home", "হোম")}</a><span aria-hidden="true"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></span><span aria-current="page">${t("Affiliate Dashboard", "অ্যাফিলিয়েট ড্যাশবোর্ড")}</span></nav>
    <div class="af-head">
      <div><h2 id="af-page-title">${esc(section.title())}</h2><p id="af-page-desc">${esc(section.desc())}</p></div>
      <div class="af-head-actions" id="af-head-actions"></div>
    </div>
    ${pendingBanner()}
    <div id="af-section"></div>`;
  const container = document.getElementById("af-section");
  if (!state.me?.already_signed_up && !["dashboard", "products", "growth", "guide", "account"].includes(section.name)) {
    container.innerHTML = notEnrolledCard();
    return;
  }
  if (!state.me?.already_signed_up && section.name === "dashboard") {
    container.innerHTML = applyHTML();
    bindApply();
    return;
  }

  if (section.module && !registry.has(section.name) && !loadedModules.has(section.module)) {
    loadedModules.add(section.module);
    try {
      await loadSectionCss(section.module);
      await import(`./${section.module}`);
    }
    catch { loadedModules.delete(section.module); /* retry next visit */ }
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
      <p>${esc(ex?.message || t("Please try again.", "আবার চেষ্টা করুন।"))}</p>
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
      <p>${esc(ex?.message || t("The Nook server could not be reached. No figures are shown instead of real ones.", "Nook সার্ভারে পৌঁছানো যায়নি। আসল সংখ্যার বদলে কোনো সংখ্যা দেখানো হচ্ছে না।"))}</p>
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
  const hasField = (v) => v != null && Number.isFinite(Number(v));
  /* Money first: available balance (when the API carries it) and
     total earnings lead, then clicks/orders/conversion. */
  const kpis = [
    hasField(d?.available_balance_taka) && { icon: "wallet", label: t("Available Balance", "উত্তোলনযোগ্য ব্যালান্স"), value: money(d.available_balance_taka), sub: t("Ready to withdraw", "উত্তোলনের জন্য প্রস্তুত"), spark: "" },
    { icon: "wallet", label: t("Total Earnings", "মোট আয়"), value: money(d?.earnings_taka), sub: rangeLabel(), spark: "" },
    { icon: "click", label: t("Total Clicks", "মোট ক্লিক"), value: num(d?.clicks), sub: rangeLabel(), spark: sparkline(clicksSeries) },
    { icon: "cart", label: t("Total Orders", "মোট অর্ডার"), value: num(d?.orders), sub: rangeLabel(), spark: sparkline(ordersSeries) },
    { icon: "percent", label: t("Conversion Rate", "কনভার্সন হার"), value: pct(d?.conversion_rate), sub: rangeLabel(), spark: "" },
  ].filter(Boolean);
  /* Journey + money metrics: shown only when the dashboard response
     actually carries the field (older backend = no card, never a
     fake 0). Windowed figures get the range label; balance/paid are
     all-time, so they say so instead. */
  const extraKpis = [
    hasField(d?.unique_visitors) && { icon: "user", label: t("Unique Visitors", "অনন্য ভিজিটর"), value: num(d.unique_visitors), sub: rangeLabel() },
    hasField(d?.product_views) && { icon: "eye", label: t("Product Views", "পণ্য দেখা"), value: num(d.product_views), sub: rangeLabel() },
    hasField(d?.delivered_orders) && { icon: "check", label: t("Delivered Orders", "ডেলিভারি হওয়া অর্ডার"), value: num(d.delivered_orders), sub: rangeLabel() },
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
        <div class="af-kpi-sub">${esc(k.sub)}</div></div>${k.spark}</div>`).join("")}
    </div>
    ${isEmpty ? `<div class="af-banner">${icon("link")}<p>${t("No tracked activity yet. Browse products and generate your first affiliate link to start.", "এখনো কোনো ট্র্যাক করা কার্যকলাপ নেই। পণ্য দেখে আপনার প্রথম অ্যাফিলিয়েট লিংক তৈরি করে শুরু করুন।")}
      <button class="af-view-all" data-nav="products">${t("Browse products", "পণ্য দেখুন")} <svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></button></p></div>` : ""}
    ${extraKpis.length ? `<div class="af-kpis" style="grid-template-columns:repeat(auto-fit,minmax(170px,1fr))">
      ${extraKpis.map((k) => `<div class="af-card af-kpi">
        <span class="af-kpi-ico">${icon(k.icon)}</span>
        <div><div class="af-kpi-label">${esc(k.label)}</div><div class="af-kpi-value">${esc(k.value)}</div>
        <div class="af-kpi-sub">${esc(k.sub)}</div></div></div>`).join("")}
    </div>` : ""}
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
          <button class="af-view-all" data-nav="products">${t("View All", "সব দেখুন")} <svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></button></div>
        ${top.length ? top.map((p, i) => `<div class="af-rank-row">
            <span class="af-rank-n">${storeLanguage() === "bn" ? bnDigits(i + 1) : i + 1}</span>
            ${p.image ? `<img class="af-thumb" src="${esc(p.image)}" alt="" loading="lazy" onerror="this.style.display='none'">` : `<span class="af-thumb af-thumb-fallback">${icon("box")}</span>`}
            <div class="af-rank-main"><div class="af-rank-name">${esc(p.name || "")}</div>
            <div class="af-rank-meta">${num(p.clicks)} ${t("clicks", "ক্লিক")} · ${pct(p.conversion_rate)} ${t("conversion", "কনভার্সন")}</div></div>
            <div class="af-rank-amt">${money(p.commission_taka)}</div></div>`).join("")
          : `<div class="af-empty"><p>${t("No promoted products with activity yet.", "কার্যকলাপসহ কোনো প্রচারিত পণ্য এখনো নেই।")}</p>
             <button class="af-btn af-btn-quiet af-btn-sm" data-nav="products">${t("Browse products", "পণ্য দেখুন")}</button></div>`}
      </section>
      <section class="af-card">
        <div class="af-card-head"><h3>${icon("wallet")}${t("Your Earnings", "আপনার আয়")}</h3>
          <button class="af-view-all" data-nav="earnings">${t("View Details", "বিস্তারিত দেখুন")} <svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></button></div>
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
          <button class="af-view-all" data-nav="account" data-sub="notifications">${t("View All", "সব দেখুন")} <svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></button></div>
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
async function boot(fetchIdentity = true) {
  if (fragmentTokenVerify) { await fragmentTokenVerify; fragmentTokenVerify = null; }
  applyDarkMode();
  const root = document.getElementById("af-root");
  document.documentElement.lang = storeLanguage();
  if (fetchIdentity) {
    if (!isLoggedIn()) {
      state.user = null; state.me = null;
      root.innerHTML = signedOutHTML();
      bindAuthGate();
      return;
    }
    try {
      state.user = await api("/api/v1/auth/me");
    } catch (ex) {
      if (ex?.status === 401) { state.user = null; root.innerHTML = signedOutHTML(); bindAuthGate(); return; }
      root.innerHTML = gateHTML(`<h2>${t("Could not load your account", "আপনার অ্যাকাউন্ট লোড করা যায়নি")}</h2>
        <p>${esc(ex?.message || t("Please try again.", "আবার চেষ্টা করুন।"))}</p>
        <button class="af-btn" onclick="location.reload()">${t("Try again", "আবার চেষ্টা করুন")}</button>`);
      return;
    }
    try { state.me = await api("/api/v1/affiliate/me"); }
    catch { state.me = null; }
    if (state.me?.already_signed_up) {
      try { state.me.kyc_status = (await api("/api/v1/affiliate/kyc"))?.status || "not_submitted"; }
      catch { state.me.kyc_status = "not_submitted"; }
    }
  }
  root.innerHTML = shellHTML();
  bindShell();
  renderRoute();
}
boot();
