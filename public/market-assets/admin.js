// ============================================================
// Nook Admin Dashboard — shell, router, Dashboard + User Mgmt.
// Owner: SHELL+OVERVIEW+USERS specialist. Other specialists add
// module files (admin-catalog.js, admin-orders.js,
// admin-affiliate.js, admin-finance.js, admin-marketing.js,
// admin-support.js) which this shell dynamic-imports AFTER the
// registry below exists; a missing file never breaks the shell.
//
// REGISTRY CONTRACT (exact — code against this):
//   window.NookAdmin = {
//     register(id, renderFn),   // id = route id, e.g. "orders/all"
//                               // renderFn(container, params)
//                               //   container: empty <div> to paint
//                               //   params: URLSearchParams of route
//                               //   may be async; shell shows
//                               //   skeleton until it settles and
//                               //   an error state if it throws
//     api(path, opts),          // api.js client (JWT, JSON, ApiError)
//     esc(value),               // HTML-escape for template strings
//     L(en, bn),                // EN/BN string by current language
//     lang(),                   // "en" | "bn"
//     fmtTk(n),                 // "৳1,234" (Bengali digits in BN)
//     fmtNum(n),                // locale-grouped number
//     fmtDate(s),               // localized date+time, "—" if invalid
//     badge(status),            // semantic status badge HTML
//     toast(msg, type),         // type: "success"|"error"|undefined
//     confirmDialog({title, body, confirmLabel, danger}),
//                               // -> Promise<boolean>
//     pageHeader({title, subtitle, actionsHtml}), // -> HTML string
//     emptyState(msg),          // -> HTML string
//     errorState(err, retryFn), // -> HTML; retry button is wired by
//                               //    the shell via data attributes
//     skeleton(),               // -> loading skeleton HTML
//     pagination({page, perPage, total, onPage}),
//                               // -> HTML; clicks wired by shell,
//                               //    onPage(newPage) is called
//     debounce(fn, ms),
//     navigate(route),          // e.g. navigate("orders/all?q=123")
//   }
//   Extras (additive, safe to use): icon(name), openDrawer(title,
//   html), closeDrawer(), me (current admin user object).
// Shared CSS classes: see the contract comment atop admin.css.
// Routes are hash-based: /admin.html#/orders/all?q=…
// ============================================================

import { api, isLoggedIn, logout, me as fetchMe, getToken, setToken, clearToken } from "/market-assets/api.js";
import { storeLanguage, updateLanguage } from "/market-assets/store-language.js";

/* Google admin login return (2026-12-11): backend redirects to
   <admin-origin>/#auth_token=... (next=admin state). Store the token
   on THIS origin, strip the fragment, then boot() runs signed-in. */
const ADMIN_OTP_PENDING_KEY = "nook-admin-otp-pending";
/* Fix-wave 2: a fragment token is unverified until /auth/me confirms
   it (like auth.js). boot() awaits this promise, so no admin surface
   renders or calls the API with a planted/garbage token; ANY failure
   (401/403 or network error) drops it — never keep an unverified
   token as the stored session. */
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

(function handleAdminSocialReturn() {
  const hash = window.location.hash || "";
  const otp = hash.match(/[#&]admin_otp_pending=([^&]+)/);
  if ((otp || /[#&]auth_token=/.test(hash)) && !consumeOAuthFlow()) {
    // Planted fragment: drop it, keep any existing session.
    try { history.replaceState(null, "", window.location.pathname + window.location.search); } catch {}
    return;
  }
  if (otp) {
    // OTP challenge: this is NOT a session token. Keep it only in
    // sessionStorage for the verify call and drop any older full
    // token so the two can never mix.
    try { sessionStorage.setItem(ADMIN_OTP_PENDING_KEY, decodeURIComponent(otp[1])); } catch {}
    try { clearToken(); } catch {}
    try { history.replaceState(null, "", window.location.pathname + window.location.search); } catch {}
    return;
  }
  const m = hash.match(/[#&]auth_token=([^&]+)/);
  if (!m) return;
  try { history.replaceState(null, "", window.location.pathname + window.location.search); } catch {}
  let token = "";
  try { token = decodeURIComponent(m[1]); } catch {}
  if (!token) return;
  setToken(token);
  fragmentTokenVerify = api("/api/v1/auth/me", { authRequired: false })
    .catch(() => { if (getToken() === token) clearToken(); });
})();

/* ---------------- helpers ---------------- */
export const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const lang = () => (storeLanguage() === "bn" ? "bn" : "en");
const L = (en, bn) => (lang() === "bn" ? bn : en);
const fmtNum = (v) => new Intl.NumberFormat(lang() === "bn" ? "bn-BD" : "en-BD").format(Number(v) || 0);
const fmtTk = (v) => `৳${fmtNum(Math.round(Number(v) || 0))}`;
function fmtDate(s) {
  if (!s) return "—";
  const d = new Date(String(s).replace(" ", "T") + (String(s).includes("T") || String(s).endsWith("Z") ? "" : "Z"));
  if (Number.isNaN(d.getTime())) return esc(s);
  return d.toLocaleString(lang() === "bn" ? "bn-BD" : "en-GB", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
}
function relTime(s) {
  const d = new Date(String(s ?? "").replace(" ", "T") + (String(s ?? "").includes("T") ? "" : "Z"));
  if (Number.isNaN(d.getTime())) return "";
  const mins = Math.max(0, Math.round((Date.now() - d.getTime()) / 60000));
  if (mins < 1) return L("just now", "এইমাত্র");
  if (mins < 60) return L(`${mins} min ago`, `${fmtNum(mins)} মিনিট আগে`);
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return L(`${hrs} hr ago`, `${fmtNum(hrs)} ঘণ্টা আগে`);
  const days = Math.round(hrs / 24);
  if (days < 30) return L(`${days} d ago`, `${fmtNum(days)} দিন আগে`);
  return fmtDate(s);
}
const debounce = (fn, ms = 300) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const pick = (obj, keys, fallback = undefined) => { for (const k of keys) if (obj && obj[k] !== undefined && obj[k] !== null) return obj[k]; return fallback; };
const asList = (res, keys = ["items", "data", "results", "rows"]) => {
  if (Array.isArray(res)) return { items: res, total: res.length };
  for (const k of keys) if (Array.isArray(res?.[k])) return { items: res[k], total: Number(pick(res, ["total", "count", "total_count"], res[k].length)) };
  return { items: [], total: 0 };
};
const maskId = (id) => { const s = String(id ?? ""); return s.length > 12 ? `${s.slice(0, 8)}…${s.slice(-4)}` : s; };
const initials = (name, email) => (String(name || email || "A").trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join("") || "A").toUpperCase();

const BADGE_KIND = {
  approved: "success", active: "success", completed: "success", delivered: "success", paid: "success",
  success: "success", verified: "success", resolved: "success", published: "success", live: "success",
  pending: "warning", under_review: "warning", processing: "warning", awaiting: "warning", open: "warning",
  shipped: "info", in_transit: "info", info: "info", admin: "brand", seller: "info", buyer: "neutral", affiliate: "brand",
  rejected: "danger", suspended: "danger", banned: "danger", cancelled: "danger", canceled: "danger",
  failed: "danger", disputed: "danger", refunded: "neutral", closed: "neutral", inactive: "neutral", draft: "neutral",
};
const BADGE_BN = {
  approved: "অনুমোদিত", active: "সক্রিয়", completed: "সম্পন্ন", delivered: "ডেলিভারি হয়েছে",
  paid: "পরিশোধিত", success: "সফল", verified: "যাচাই করা", resolved: "মীমাংসিত",
  published: "প্রকাশিত", live: "চালু", pending: "অপেক্ষমাণ", under_review: "রিভিউ চলছে",
  processing: "প্রক্রিয়াধীন", awaiting: "অপেক্ষায়", open: "খোলা", shipped: "পাঠানো হয়েছে",
  in_transit: "পথে আছে", info: "তথ্য", admin: "অ্যাডমিন", seller: "বিক্রেতা", buyer: "ক্রেতা",
  affiliate: "অ্যাফিলিয়েট", rejected: "প্রত্যাখ্যাত", suspended: "স্থগিত", banned: "নিষিদ্ধ",
  cancelled: "বাতিল", canceled: "বাতিল", failed: "ব্যর্থ", disputed: "বিরোধপূর্ণ",
  refunded: "ফেরত দেওয়া", closed: "বন্ধ", inactive: "নিষ্ক্রিয়", draft: "ড্রাফট",
  placed: "দেওয়া হয়েছে", confirmed: "নিশ্চিত", returned: "ফেরত এসেছে",
  requested: "অনুরোধ করা", escalated: "বাড়ানো হয়েছে", action_taken: "ব্যবস্থা নেওয়া হয়েছে",
  received: "গৃহীত", unpaid: "অপরিশোধিত", frozen: "স্থগিত রাখা", adjusted: "সমন্বিত",
  reversed: "উল্টানো", available: "উপলব্ধ", unavailable: "অনুপলব্ধ", eligible: "যোগ্য",
  ineligible: "অযোগ্য", paused: "বিরত", ended: "শেষ", expired: "মেয়াদ শেষ",
};
function badge(status) {
  const s = String(status ?? "—");
  const key = s.toLowerCase().replace(/[\s-]/g, "_");
  const kind = BADGE_KIND[key] || "neutral";
  /* Scan 2026-12-18 i18n: badges were raw English in BN mode. */
  const label = lang() === "bn" && BADGE_BN[key] ? BADGE_BN[key] : s.replace(/_/g, " ");
  return `<span class="adm-badge is-${kind}">${esc(label)}</span>`;
}

/* ---------------- icons (inline outline SVG, one family) ---------------- */
const ICON_PATHS = {
  home: '<path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1Z"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.4 3.4-5 6.5-5s5.7 1.6 6.5 5"/><path d="M16 5.2a3.5 3.5 0 0 1 0 5.9M17.8 15.3c2 .7 3.3 2.2 3.7 4.7"/>',
  box: '<path d="M21 8 12 3 3 8v8l9 5 9-5Z"/><path d="m3 8 9 5 9-5M12 13v8"/>',
  cart: '<circle cx="9" cy="20" r="1.4"/><circle cx="17" cy="20" r="1.4"/><path d="M3 3h2l2.4 12.2a1.5 1.5 0 0 0 1.5 1.2h8.9a1.5 1.5 0 0 0 1.5-1.2L21 7H6"/>',
  link: '<path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
  wallet: '<path d="M3 7a2 2 0 0 1 2-2h13a1 1 0 0 1 1 1v2"/><path d="M3 7v11a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1H5a2 2 0 0 1-2-2Z"/><circle cx="16.5" cy="14.5" r="1" fill="currentColor"/>',
  mega: '<path d="m3 11 14-6v14L3 13v-2Z"/><path d="M7 13v5a2 2 0 0 0 4 0v-3.5"/>',
  gear: '<circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1"/>',
  bell: '<path d="M18 9a6 6 0 1 0-12 0c0 6-2.5 7-2.5 7h17S18 15 18 9"/><path d="M10 20a2.2 2.2 0 0 0 4 0"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  chev: '<path d="m9 6 6 6-6 6"/>',
  chevD: '<path d="m6 9 6 6 6-6"/>',
  arrow: '<path d="M4 12h15M13 6l6 6-6 6"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  store: '<path d="M4 7 5.5 3h13L20 7M4 7h16v3a2.7 2.7 0 0 1-5.3 0 2.7 2.7 0 0 1-5.4 0A2.7 2.7 0 0 1 4 10V7Z"/><path d="M5.5 13.5V21h13v-7.5M9.5 21v-5h5v5"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-8M21 20H3"/>',
  bolt: '<path d="M13 2 4 14h6l-1 8 9-12h-6l1-8Z"/>',
  pie: '<path d="M12 3a9 9 0 1 0 9 9h-9V3Z"/><path d="M14.5 2.6A9 9 0 0 1 21.4 9.5H14.5V2.6Z"/>',
  trophy: '<path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4Z"/><path d="M7 6H4a2 2 0 0 0 2 4h1M17 6h3a2 2 0 0 1-2 4h-1"/>',
  grid: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>',
  clip: '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4a3 3 0 0 1 6 0M9 11h6M9 15h4"/>',
  rocket: '<path d="M5 15c-1.5 1.2-2 5-2 5s3.8-.5 5-2M14 4c3-2 7-2 7-2s0 4-2 7l-8 8H5v-6l9-7Z"/><circle cx="14.5" cy="9.5" r="1.8"/>',
  shield: '<path d="M12 3 5 5.5v5c0 4.6 3 8.4 7 10 4-1.6 7-5.4 7-10v-5L12 3Z"/><path d="m9 11.5 2.2 2.2L15.5 9.5"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6 8-6s8 2 8 6"/>',
  userPlus: '<circle cx="10" cy="8" r="3.5"/><path d="M3 20c.8-3.4 3.6-5 7-5 1.6 0 3 .4 4.2 1.2M18 15v6M15 18h6"/>',
  out: '<path d="M9 21H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3M16 17l5-5-5-5M21 12H9"/>',
  alert: '<path d="M12 3 2.5 20h19L12 3Z"/><path d="M12 10v4.5M12 17.5v.1"/>',
  inbox: '<path d="M3 13 5.5 4h13L21 13v6a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 19v-6Z"/><path d="M3 13h6l1.5 2.5h3L15 13h6"/>',
  doc: '<path d="M6 2.5h8L19 7v14.5H6v-19Z"/><path d="M13.5 2.5V7.5H19M9 13h6M9 17h6"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/>',
  check: '<path d="m4.5 12.5 5 5L19.5 7"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.6M20 3v5h-5"/>',
};
const icon = (name, size = 19) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name] || ICON_PATHS.grid}</svg>`;

/* ---------------- navigation (brief §3, 8 groups) ---------------- */
const NAV = [
  { id: "dashboard", icon: "home", en: "Dashboard", bn: "ড্যাশবোর্ড" },
  { id: "users", icon: "users", en: "User Management", bn: "ব্যবহারকারী ব্যবস্থাপনা", children: [
    ["users/buyers", "Buyer Management", "ক্রেতা ব্যবস্থাপনা"],
    ["users/sellers", "Seller Management", "বিক্রেতা ব্যবস্থাপনা"],
    ["users/affiliates", "Affiliate Management", "অ্যাফিলিয়েট ব্যবস্থাপনা"],
    ["users/kyc", "KYC & Verification", "KYC ও যাচাইকরণ"],
    ["users/permissions", "Account Status & Permissions", "অ্যাকাউন্ট অবস্থা ও অনুমতি"],
  ]},
  { id: "products", icon: "box", en: "Product Management", bn: "পণ্য ব্যবস্থাপনা", children: [
    ["products/all", "All Products", "সব পণ্য"],
    ["products/moderation", "Product Approval & Moderation", "পণ্য অনুমোদন ও মডারেশন"],
    ["products/categories", "Categories & Subcategories", "ক্যাটাগরি ও সাবক্যাটাগরি"],
    ["products/brands", "Brands & Product Attributes", "ব্র্যান্ড ও পণ্যের বৈশিষ্ট্য"],
    ["products/attributes", "Category Attribute Builder", "ক্যাটাগরি অ্যাট্রিবিউট বিল্ডার"],
    ["products/reports", "Product Reports & Complaints", "পণ্যের রিপোর্ট ও অভিযোগ"],
  ]},
  { id: "orders", icon: "cart", en: "Order Management", bn: "অর্ডার ব্যবস্থাপনা", children: [
    ["orders/all", "All Orders", "সব অর্ডার"],
    ["orders/seller-wise", "Seller-Wise Orders", "বিক্রেতা অনুযায়ী অর্ডার"],
    ["orders/fulfillment", "Order Status & Fulfillment", "অর্ডারের অবস্থা ও পূরণ"],
    ["orders/shipping", "Shipping & Courier Tracking", "শিপিং ও কুরিয়ার ট্র্যাকিং"],
    ["orders/cancellations", "Cancellation & Returns", "বাতিল ও ফেরত"],
    ["orders/refunds", "Refunds & Disputes", "রিফান্ড ও বিরোধ"],
  ]},
  { id: "affiliate", icon: "link", en: "Affiliate Management", bn: "অ্যাফিলিয়েট ব্যবস্থাপনা", children: [
    ["affiliate/overview", "Affiliate Overview", "অ্যাফিলিয়েট ওভারভিউ"],
    ["affiliate/accounts", "Affiliate Accounts", "অ্যাফিলিয়েট অ্যাকাউন্ট"],
    ["affiliate/commission-settings", "Product-Wise Commission Settings", "পণ্য অনুযায়ী কমিশন সেটিংস"],
    ["affiliate/tracking", "Affiliate Link & Conversion Tracking", "লিংক ও কনভার্সন ট্র্যাকিং"],
    ["affiliate/commission-approval", "Commission Approval", "কমিশন অনুমোদন"],
    ["affiliate/reports", "Affiliate Performance Reports", "অ্যাফিলিয়েট পারফরম্যান্স রিপোর্ট"],
    ["affiliate/kyc-review", "Affiliate KYC Review", "অ্যাফিলিয়েট KYC রিভিউ"],
    ["affiliate/ranking", "Affiliate Ranking & Report", "অ্যাফিলিয়েট র‍্যাংক ও রিপোর্ট"],
    ["affiliate/withdrawals", "Affiliate Withdrawal Queue", "অ্যাফিলিয়েট উত্তোলনের তালিকা"],
    ["affiliate/campaigns", "Affiliate Campaigns", "অ্যাফিলিয়েট ক্যাম্পেইন"],
    ["affiliate/audit-log", "Affiliate Audit Log", "অ্যাফিলিয়েট অডিট লগ"],
    ["affiliate/wallets", "Affiliate Wallets", "অ্যাফিলিয়েট ওয়ালেট"],
    ["affiliate/fraud-signals", "Affiliate Fraud Signals", "অ্যাফিলিয়েট ঝুঁকির সংকেত"],
    ["affiliate/support-tickets", "Affiliate Support Tickets", "অ্যাফিলিয়েট সাপোর্ট টিকেট"],
    ["affiliate/demo-connections", "Affiliate Demo Settings & Connections", "অ্যাফিলিয়েট ডেমো সেটিংস ও সংযোগ"],
  ]},
  { id: "seller", icon: "store", en: "Seller Management", bn: "বিক্রেতা ব্যবস্থাপনা", children: [
    ["seller/overview", "Seller Overview", "বিক্রেতা সারসংক্ষেপ"],
    ["seller/accounts", "Seller Accounts", "বিক্রেতা অ্যাকাউন্ট"],
    ["seller/health", "Seller Account Health", "বিক্রেতা অ্যাকাউন্টের অবস্থা"],
    ["seller/ranking", "Seller Ranking & Report", "বিক্রেতা র‍্যাংক ও রিপোর্ট"],
    ["seller/commission-settings", "Seller Commission Settings", "বিক্রেতা কমিশন সেটিংস"],
    ["seller/withdrawals", "Seller Withdrawal Queue", "বিক্রেতা উত্তোলনের তালিকা"],
  ]},
  { id: "finance", icon: "wallet", en: "Financial Management", bn: "আর্থিক ব্যবস্থাপনা", children: [
    ["finance/payments", "Payment Management", "পেমেন্ট ব্যবস্থাপনা"],
    ["finance/seller-settlements", "Seller Commission & Settlements", "বিক্রেতা কমিশন ও নিষ্পত্তি"],
    ["finance/affiliate-payouts", "Affiliate Commission & Payouts", "অ্যাফিলিয়েট কমিশন ও পেআউট"],
    ["finance/withdrawals", "Withdrawal Requests", "উত্তোলনের অনুরোধ"],
    ["finance/refunds", "Refund Transactions", "রিফান্ড লেনদেন"],
    ["finance/revenue", "Platform Revenue", "প্ল্যাটফর্ম আয়"],
    ["finance/transactions", "Financial Reports & Transaction History", "আর্থিক রিপোর্ট ও লেনদেন ইতিহাস"],
  ]},
  { id: "marketing", icon: "mega", en: "Marketing & Promotions", bn: "মার্কেটিং ও প্রমোশন", children: [
    ["marketing/coupons", "Coupon & Discount Management", "কুপন ও ছাড় ব্যবস্থাপনা"],
    ["marketing/ads", "Advertisement Management", "বিজ্ঞাপন ব্যবস্থাপনা"],
    ["marketing/banners", "Banner Management", "ব্যানার ব্যবস্থাপনা"],
    ["marketing/campaigns", "Promotional Campaigns", "প্রমোশনাল ক্যাম্পেইন"],
  ]},
  { id: "support", icon: "gear", en: "Support & Settings", bn: "সাপোর্ট ও সেটিংস", children: [
    ["support/tickets", "Support Tickets", "সাপোর্ট টিকিট"],
    ["support/reviews", "Review & Rating Moderation", "রিভিউ ও রেটিং মডারেশন"],
    ["support/notifications", "Notification Management", "নোটিফিকেশন ব্যবস্থাপনা"],
    ["support/settings", "Website & Platform Settings", "ওয়েবসাইট ও প্ল্যাটফর্ম সেটিংস"],
    ["support/roles", "Admin Roles & Permissions", "অ্যাডমিন ভূমিকা ও অনুমতি"],
    ["support/logs", "Security & Activity Logs", "নিরাপত্তা ও কার্যকলাপ লগ"],
    ["support/backup", "Database & Backup Management", "ডাটাবেস ও ব্যাকআপ ব্যবস্থাপনা"],
  ]},
];
const ROUTE_LABEL = {};
for (const g of NAV) {
  if (!g.children) ROUTE_LABEL[g.id] = g;
  for (const [id, en, bn] of g.children || []) ROUTE_LABEL[id] = { en, bn, group: g };
}
const routeLabel = (id) => { const r = ROUTE_LABEL[id]; return r ? L(r.en, r.bn) : id; };

/* ---------------- registry + shared components ---------------- */
const registry = new Map();
const state = { user: null, route: "dashboard", params: new URLSearchParams(), openGroups: new Set(), rail: false, overviewCache: null };
let cbSeq = 0;
const callbacks = new Map(); // data-cb id -> fn (pagination / retry)

function toast(msg, type) {
  let wrap = document.querySelector(".adm-toast-wrap");
  if (!wrap) { wrap = document.createElement("div"); wrap.className = "adm-toast-wrap"; wrap.setAttribute("aria-live", "polite"); document.body.append(wrap); }
  const el = document.createElement("div");
  el.className = `adm-toast${type ? ` is-${type}` : ""}`;
  el.innerHTML = `${icon(type === "error" ? "alert" : "check", 17)}<span>${esc(msg)}</span>`;
  wrap.append(el);
  setTimeout(() => el.remove(), 4200);
}

function confirmDialog({ title, body, confirmLabel, danger } = {}) {
  return new Promise((resolve) => {
    const prevFocus = document.activeElement;
    const scrim = document.createElement("div");
    scrim.className = "adm-scrim";
    scrim.innerHTML = `<div class="adm-modal" role="alertdialog" aria-modal="true" aria-label="${esc(title || "")}">
      <h2>${esc(title || L("Are you sure?", "আপনি কি নিশ্চিত?"))}</h2>
      <div class="adm-modal-body">${body ? `<p>${esc(body)}</p>` : ""}</div>
      <div class="adm-modal-actions">
        <button type="button" class="adm-btn adm-btn-secondary" data-act="cancel">${L("Cancel", "বাতিল")}</button>
        <button type="button" class="adm-btn ${danger ? "adm-btn-danger" : "adm-btn-primary"}" data-act="ok">${esc(confirmLabel || L("Confirm", "নিশ্চিত করুন"))}</button>
      </div></div>`;
    document.body.append(scrim);
    const done = (v) => { scrim.remove(); document.removeEventListener("keydown", onKey); prevFocus?.focus?.(); resolve(v); };
    const onKey = (e) => { if (e.key === "Escape") done(false); };
    document.addEventListener("keydown", onKey);
    scrim.addEventListener("click", (e) => { if (e.target === scrim) done(false); });
    scrim.querySelector('[data-act="cancel"]').addEventListener("click", () => done(false));
    scrim.querySelector('[data-act="ok"]').addEventListener("click", () => done(true));
    scrim.querySelector('[data-act="cancel"]').focus();
  });
}

let drawerEl = null;
function closeDrawer() { drawerEl?.remove(); drawerEl = null; document.removeEventListener("keydown", drawerKey); }
function drawerKey(e) { if (e.key === "Escape") closeDrawer(); }
function openDrawer(title, html) {
  closeDrawer();
  const wrap = document.createElement("div");
  wrap.innerHTML = `<div class="adm-drawer-scrim2" data-close></div>
    <aside class="adm-drawer" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="adm-drawer-head"><h2>${esc(title)}</h2>
        <button type="button" class="adm-icon-btn plain" data-close aria-label="${L("Close", "বন্ধ করুন")}">${icon("x")}</button></div>
      <div class="adm-drawer-body">${html}</div>
    </aside>`;
  document.body.append(wrap);
  drawerEl = wrap;
  wrap.querySelectorAll("[data-close]").forEach((el) => el.addEventListener("click", closeDrawer));
  document.addEventListener("keydown", drawerKey);
  wrap.querySelector(".adm-drawer-head button")?.focus();
  return wrap.querySelector(".adm-drawer-body");
}

const skeleton = () => `<div class="adm-skeleton" role="status" aria-label="${L("Loading", "লোড হচ্ছে")}">
  <div class="adm-skel" style="height:34px;width:38%"></div>
  <div class="adm-skel" style="height:110px"></div>
  <div class="adm-skel" style="height:220px"></div></div>`;
const emptyState = (msg) => `<div class="adm-empty">${icon("inbox", 34)}<h3>${esc(msg || L("Nothing here yet", "এখানে এখনো কিছু নেই"))}</h3></div>`;
function errorState(err, retryFn) {
  const id = ++cbSeq;
  if (typeof retryFn === "function") callbacks.set(id, retryFn);
  const msg = err?.status === 403
    ? L("You do not have permission for this data. The server refused the request.", "এই তথ্যের অনুমতি আপনার নেই। সার্ভার অনুরোধটি প্রত্যাখ্যান করেছে।")
    : err?.status === 404
      ? L("This admin API is not available yet (404). The screen will work once the backend endpoint is wired.", "এই অ্যাডমিন API এখনো পাওয়া যাচ্ছে না (404)। ব্যাকএন্ড এন্ডপয়েন্ট যুক্ত হলেই স্ক্রিনটি কাজ করবে।")
      : (err?.message || L("Something went wrong loading this data.", "তথ্য লোড করতে সমস্যা হয়েছে।"));
  return `<div class="adm-error" role="alert">${icon("alert", 34)}
    <h3>${L("Could not load", "লোড করা যায়নি")}</h3><p>${esc(msg)}</p>
    ${typeof retryFn === "function" ? `<button type="button" class="adm-btn adm-btn-secondary" data-cb="${id}">${icon("refresh", 16)}${L("Try again", "আবার চেষ্টা করুন")}</button>` : ""}
  </div>`;
}
function pagination({ page = 1, perPage = 20, total = 0, onPage } = {}) {
  const pages = Math.max(1, Math.ceil(total / perPage));
  if (total <= perPage && page <= 1) return `<div class="adm-pagination"><span class="adm-pg-info">${L(`${fmtNum(total)} result(s)`, `${fmtNum(total)}টি ফলাফল`)}</span></div>`;
  const id = ++cbSeq;
  if (typeof onPage === "function") callbacks.set(id, onPage);
  const nums = [];
  for (let p = 1; p <= pages; p++) if (p === 1 || p === pages || Math.abs(p - page) <= 2) nums.push(p);
  let last = 0; let btns = "";
  for (const p of nums) {
    if (p - last > 1) btns += `<span aria-hidden="true">…</span>`;
    btns += `<button type="button" data-cb="${id}" data-page="${p}" class="${p === page ? "is-active" : ""}" ${p === page ? 'aria-current="page"' : ""}>${fmtNum(p)}</button>`;
    last = p;
  }
  return `<nav class="adm-pagination" aria-label="${L("Pagination", "পেজিনেশন")}">
    <span class="adm-pg-info">${L(`Page ${fmtNum(page)} of ${fmtNum(pages)} · ${fmtNum(total)} result(s)`, `পৃষ্ঠা ${fmtNum(page)} / ${fmtNum(pages)} · ${fmtNum(total)}টি ফলাফল`)}</span>
    <button type="button" data-cb="${id}" data-page="${page - 1}" ${page <= 1 ? "disabled" : ""} aria-label="${L("Previous page", "আগের পৃষ্ঠা")}"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg></button>
    ${btns}
    <button type="button" data-cb="${id}" data-page="${page + 1}" ${page >= pages ? "disabled" : ""} aria-label="${L("Next page", "পরের পৃষ্ঠা")}"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button>
  </nav>`;
}
function pageHeader({ title, subtitle, actionsHtml } = {}) {
  const r = ROUTE_LABEL[state.route];
  const crumb = r?.group ? `<div class="adm-breadcrumb">${esc(L(r.group.en, r.group.bn))} / ${esc(routeLabel(state.route))}</div>` : "";
  return `<div class="adm-page-head"><div>${crumb}
    <h2 class="adm-page-title">${esc(title || routeLabel(state.route))}</h2>
    ${subtitle ? `<p class="adm-page-sub">${esc(subtitle)}</p>` : ""}</div>
    ${actionsHtml ? `<div class="adm-page-actions">${actionsHtml}</div>` : ""}</div>`;
}
function navigate(route) {
  const target = `#/${String(route).replace(/^#?\/?/, "")}`;
  if (location.hash === target) renderRoute();
  else location.hash = target;
}

window.NookAdmin = {
  register(id, renderFn) {
    registry.set(id, renderFn);
    if (state.user && state.route === id) renderRoute();
  },
  api, esc, L, lang, fmtTk, fmtNum, fmtDate, badge, toast,
  confirmDialog, pageHeader, emptyState, errorState, skeleton,
  pagination, debounce, navigate,
  icon, openDrawer, closeDrawer,
  get me() { return state.user; },
};
// Delegated wiring for pagination / retry buttons rendered as HTML.
document.addEventListener("click", (e) => {
  const btn = e.target.closest?.("[data-cb]");
  if (!btn || btn.disabled) return;
  const fn = callbacks.get(Number(btn.dataset.cb));
  if (fn) fn(btn.dataset.page ? Number(btn.dataset.page) : undefined);
});

/* Batch A (hacker F1): sensitive admin actions (settings, coupons,
   payouts, backup, role/suspension, broadcast…) now refuse with
   401 "admin otp reverify required" when the login OTP was
   verified more than 15 minutes ago. api.js keeps the session,
   throws a clear message for the caller toast, and dispatches
   this event; here we explain and route to the EXISTING admin
   re-login flow (Google -> emailed 6-digit code -> OTP gate),
   which mints a fresh OTP-verified session. The refused action
   was NOT saved — the dialog says so, and nothing is retried
   automatically after re-login (the admin redoes it deliberately).
   markOAuthFlow() is required: the return fragment is only
   accepted when this browser started the OAuth flow (login-CSRF
   guard above), and a programmatic redirect fires no anchor click
   to set that marker. No logout() first — that would bump
   token_version and sign the account out on every device; the
   Google flow replaces the token, and the OTP-pending return
   drops the old one. Guarded to the booted shell (state.user):
   at boot the sign-in gate is already the route, no dialog over
   it. One dialog at a time, however many calls refused together. */
let adminReverifyOpen = false;
window.addEventListener("nook:admin-otp-reverify", async (event) => {
  if (adminReverifyOpen || !state.user) return;
  adminReverifyOpen = true;
  try {
    const reverify = Boolean(event?.detail?.reverify);
    const ok = await confirmDialog({
      title: reverify
        ? L("Verify again to continue", "চালিয়ে যেতে আবার যাচাই করুন")
        : L("Admin session expired", "অ্যাডমিন সেশনের মেয়াদ শেষ"),
      body: reverify
        ? L("For security, sensitive admin actions need a login code verified within the last 15 minutes. This action was not saved. Sign in again — a new 6-digit code will be emailed to you — then retry it.",
            "নিরাপত্তার জন্য সংবেদনশীল অ্যাডমিন কাজে ১৫ মিনিটের মধ্যে যাচাই করা লগইন কোড লাগে। এই কাজটি সংরক্ষণ হয়নি। আবার সাইন ইন করুন — নতুন ৬-সংখ্যার কোড ইমেইল করা হবে — তারপর আবার চেষ্টা করুন।")
        : L("Your admin session has expired, so this action was not saved. Sign in again — a new 6-digit code will be emailed to you — then retry it.",
            "আপনার অ্যাডমিন সেশনের মেয়াদ শেষ, তাই এই কাজটি সংরক্ষণ হয়নি। আবার সাইন ইন করুন — নতুন ৬-সংখ্যার কোড ইমেইল করা হবে — তারপর আবার চেষ্টা করুন।"),
      confirmLabel: L("Sign in again", "আবার সাইন ইন করুন"),
      danger: false,
    });
    if (ok) {
      markOAuthFlow();
      location.href = "/api/v1/auth/google?next=admin";
    }
  } finally {
    adminReverifyOpen = false;
  }
});

/* ---------------- shell ---------------- */
const root = document.getElementById("adm-root");

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, "");
  const [path, qs] = raw.split("?");
  return { route: path || "dashboard", params: new URLSearchParams(qs || "") };
}

function sidebarHtml() {
  const u = state.user || {};
  const groups = NAV.map((g) => {
    if (!g.children) {
      return `<div class="adm-nav-group"><a class="adm-nav-item ${state.route === g.id ? "is-active" : ""}" href="#/${g.id}" ${state.route === g.id ? 'aria-current="page"' : ""}>${icon(g.icon)}<span class="adm-nav-label">${esc(L(g.en, g.bn))}</span></a></div>`;
    }
    const activeChild = g.children.some(([id]) => id === state.route || (id === "users/buyers" && state.route.startsWith("users/buyers/")));
    const open = state.openGroups.has(g.id) || activeChild;
    return `<div class="adm-nav-group ${open ? "is-open" : ""} ${activeChild ? "is-active" : ""}">
      <button type="button" class="adm-nav-item" data-group="${g.id}" aria-expanded="${open}" title="${esc(L(g.en, g.bn))}">
        ${icon(g.icon)}<span class="adm-nav-label">${esc(L(g.en, g.bn))}</span>
        <span class="adm-nav-chev">${icon("chev", 15)}</span></button>
      <div class="adm-nav-children">${g.children.map(([id, en, bn]) =>
        `<a class="adm-nav-child ${state.route === id || (id === "users/buyers" && state.route.startsWith("users/buyers/")) ? "is-active" : ""}" href="#/${id}" ${state.route === id ? 'aria-current="page"' : ""}><span class="adm-nav-label">${esc(L(en, bn))}</span></a>`).join("")}
      </div></div>`;
  }).join("");
  return `<aside class="adm-sidebar" aria-label="${L("Admin navigation", "অ্যাডমিন নেভিগেশন")}">
    <div class="adm-brand"><a class="adm-brand-mark" href="#/dashboard">nook<span class="adm-dot">.</span></a>
      <span class="adm-brand-tag">Admin</span></div>
    <nav class="adm-nav">${groups}</nav>
    <div class="adm-sidebar-foot">
      <div class="adm-sidebar-user"><span class="adm-avatar" aria-hidden="true">${esc(initials(u.name, u.email))}</span>
        <div style="min-width:0"><div class="adm-su-name">${esc(u.name || u.email || "Admin")}</div>
        <div class="adm-su-role">${esc(u.role === "admin" ? L("Super Admin", "সুপার অ্যাডমিন") : (u.role || ""))}</div></div></div>
      <div class="adm-sidebar-copy">© ${new Date().getFullYear()} Nook. ${L("All rights reserved.", "সর্বস্বত্ব সংরক্ষিত।")}</div>
    </div></aside>`;
}

function topbarHtml() {
  const u = state.user || {};
  const r = ROUTE_LABEL[state.route] || (state.route.startsWith("users/buyers/") ? ROUTE_LABEL["users/buyers"] : undefined);
  const title = state.route === "dashboard" ? L("Admin Dashboard", "অ্যাডমিন ড্যাশবোর্ড")
    : (r?.group ? L(r.group.en, r.group.bn) : routeLabel(state.route));
  const sub = state.route === "dashboard"
    ? L("Overview of your platform performance and activities.", "আপনার প্ল্যাটফর্মের পারফরম্যান্স ও কার্যকলাপের সারসংক্ষেপ।")
    : routeLabel(state.route);
  return `<header class="adm-topbar">
    <button type="button" class="adm-icon-btn plain" id="adm-menu-btn" aria-label="${L("Toggle navigation", "নেভিগেশন চালু/বন্ধ")}">${icon("menu", 21)}</button>
    <div class="adm-topbar-title"><h1>${esc(title)}</h1>${sub ? `<p>${esc(sub)}</p>` : ""}</div>
    <div class="adm-lang" role="group" aria-label="Language / ভাষা">
      <button type="button" data-lang="en" class="${lang() === "en" ? "is-active" : ""}">EN</button>
      <button type="button" data-lang="bn" class="${lang() === "bn" ? "is-active" : ""}">বাং</button>
    </div>
    <a class="adm-icon-btn" href="#/support/tickets" id="adm-bell" aria-label="${L("Support tickets needing attention", "মনোযোগ প্রয়োজন এমন সাপোর্ট টিকিট")}">${icon("bell", 20)}</a>
    <div class="adm-profile">
      <button type="button" class="adm-profile-btn" id="adm-profile-btn" aria-haspopup="menu" aria-expanded="false">
        <span class="adm-avatar" aria-hidden="true">${esc(initials(u.name, u.email))}</span>
        <span class="adm-profile-meta"><b>${esc(u.name || "Admin")}</b><span>${L("Super Admin", "সুপার অ্যাডমিন")}</span></span>
        ${icon("chevD", 15)}
      </button>
      <div class="adm-menu" id="adm-profile-menu" role="menu" hidden>
        <div class="adm-menu-head"><b>${esc(u.name || "Admin")}</b><span>${esc(u.email || "")}</span></div>
        <a href="/commerce.html" role="menuitem">${icon("store", 17)}${L("Back to storefront", "স্টোরফ্রন্টে ফিরুন")}</a>
        <a href="#/users/permissions" role="menuitem">${icon("shield", 17)}${L("Permissions", "অনুমতি")}</a>
        <button type="button" id="adm-logout" role="menuitem" class="is-danger">${icon("out", 17)}${L("Sign out", "সাইন আউট")}</button>
      </div>
    </div></header>`;
}

function renderShell() {
  const rail = state.rail || (window.innerWidth <= 1024 && window.innerWidth >= 768);
  root.innerHTML = `<div class="adm-shell ${rail ? "is-rail" : ""}" id="adm-shell">
    ${sidebarHtml()}
    <div class="adm-main">${topbarHtml()}<main class="adm-content" id="adm-content" tabindex="-1"></main></div>
  </div>`;
  const shell = document.getElementById("adm-shell");
  document.getElementById("adm-menu-btn").addEventListener("click", () => {
    if (window.innerWidth < 768) {
      const open = shell.classList.toggle("is-drawer-open");
      document.querySelector(".adm-drawer-scrim")?.remove();
      if (open) {
        const scrim = document.createElement("div");
        scrim.className = "adm-drawer-scrim";
        scrim.addEventListener("click", () => { shell.classList.remove("is-drawer-open"); scrim.remove(); });
        shell.append(scrim);
        shell.querySelector(".adm-nav-item.is-active, .adm-nav-child.is-active, .adm-nav-item")?.focus();
      }
    } else {
      state.rail = !shell.classList.contains("is-rail");
      shell.classList.toggle("is-rail", state.rail);
    }
  });
  shell.querySelectorAll("[data-group]").forEach((btn) => btn.addEventListener("click", () => {
    if (shell.classList.contains("is-rail") && window.innerWidth >= 768) {
      state.rail = false; shell.classList.remove("is-rail");
    }
    const id = btn.dataset.group;
    state.openGroups.has(id) ? state.openGroups.delete(id) : state.openGroups.add(id);
    btn.closest(".adm-nav-group").classList.toggle("is-open", state.openGroups.has(id));
    btn.setAttribute("aria-expanded", String(state.openGroups.has(id)));
  }));
  shell.querySelectorAll(".adm-nav a").forEach((a) => a.addEventListener("click", () => {
    shell.classList.remove("is-drawer-open");
    document.querySelector(".adm-drawer-scrim")?.remove();
  }));
  shell.querySelectorAll("[data-lang]").forEach((b) => b.addEventListener("click", () => {
    if (b.dataset.lang === lang()) return;
    updateLanguage(b.dataset.lang);
    state.overviewCache = state.overviewCache; // data unchanged; labels re-render
    renderShell(); renderRoute(); refreshBell();
  }));
  const pBtn = document.getElementById("adm-profile-btn");
  const pMenu = document.getElementById("adm-profile-menu");
  pBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const open = pMenu.hidden;
    pMenu.hidden = !open;
    pBtn.setAttribute("aria-expanded", String(open));
  });
  document.addEventListener("click", () => { if (pMenu.isConnected) { pMenu.hidden = true; pBtn.setAttribute("aria-expanded", "false"); } });
  document.getElementById("adm-logout").addEventListener("click", async () => {
    await logout();
    location.href = "/commerce.html";
  });
}

let renderSeq = 0;
async function renderRoute() {
  closeDrawer(); // QA: detail drawer must not survive route change
  document.querySelectorAll('[data-adm-overlay]').forEach((n) => n.remove());
  const { route, params } = parseHash();
  state.route = route; state.params = params;
  // Refresh sidebar/topbar active states without losing scroll of nav.
  const navScroll = document.querySelector(".adm-nav")?.scrollTop || 0;
  renderShell();
  const nav = document.querySelector(".adm-nav");
  if (nav) nav.scrollTop = navScroll;
  refreshBell();
  const content = document.getElementById("adm-content");
  const seq = ++renderSeq;
  let fn = registry.get(route);
  if (!fn && route.startsWith("users/buyers/")) {
    params.set("id", decodeURIComponent(route.slice("users/buyers/".length)));
    fn = registry.get("users/buyers/detail");
  }
  if (!fn) {
    content.innerHTML = `<div class="adm-page">${pageHeader({})}
      <div class="adm-panel"><div class="adm-empty">${icon("box", 34)}
        <h3>${ROUTE_LABEL[route] ? L("This module is not loaded yet", "এই মডিউলটি এখনো লোড হয়নি") : L("Page not found", "পৃষ্ঠা পাওয়া যায়নি")}</h3>
        <p>${ROUTE_LABEL[route]
          ? L("Its admin module file is missing or still being built. Nothing is broken — check back once it is wired.", "এর অ্যাডমিন মডিউল ফাইলটি নেই অথবা এখনো তৈরি হচ্ছে। কিছুই ভাঙেনি — যুক্ত হলে আবার দেখুন।")
          : L("That admin route does not exist.", "এই অ্যাডমিন রুটটি নেই।")}</p>
        <a class="adm-btn adm-btn-primary" href="#/dashboard">${L("Go to Dashboard", "ড্যাশবোর্ডে যান")}</a>
      </div></div></div>`;
    return;
  }
  content.innerHTML = skeleton();
  const container = document.createElement("div");
  try {
    await fn(container, params);
    if (seq !== renderSeq) return; // superseded by a newer navigation
    content.replaceChildren(container);
  } catch (err) {
    if (seq !== renderSeq) return;
    content.innerHTML = `<div class="adm-page">${pageHeader({})}<div class="adm-panel">${errorState(err, () => renderRoute())}</div></div>`;
  }
}

/* Overview fetch shared by bell + dashboard (30s cache). */
function fetchOverview(days = 30) {
  const now = Date.now();
  if (state.overviewCache && state.overviewCache.days === days && now - state.overviewCache.at < 30000) {
    return state.overviewCache.promise;
  }
  const promise = api(`/api/v1/admin/overview?days=${days}`);
  state.overviewCache = { days, at: now, promise };
  promise.catch(() => { if (state.overviewCache?.promise === promise) state.overviewCache = null; });
  return promise;
}
async function refreshBell() {
  try {
    const ov = await fetchOverview(30);
    const pending = ov?.pending || ov?.pending_tasks || {};
    const count = Number(pending.support_tickets) || 0;
    const bell = document.getElementById("adm-bell");
    if (bell && count > 0) bell.insertAdjacentHTML("beforeend", `<span class="adm-bell-count">${fmtNum(count > 99 ? 99 : count)}</span>`);
  } catch { /* bell stays plain; dashboard surfaces the real error */ }
}

/* ---------------- auth gate ---------------- */
/* P1-4 (2026-12-29): plain-language sign-in failure. The backend
   redirects back with #auth_error=<code>; show WHY instead of
   silently looping to the same gate (Mahin hit exactly that). */
function authErrorBanner() {
  const m = (window.location.hash || "").match(/[#&]auth_error=([^&]+)/);
  if (!m) return "";
  let code = "";
  try { code = decodeURIComponent(m[1]); } catch { code = m[1]; }
  const msgs = {
    token_exchange_failed: L("Google sign-in failed: our server could not reach Google. The admin has been notified — please try again in a few minutes.", "Google সাইন-ইন ব্যর্থ: সার্ভার Google-এর সাথে যোগাযোগ করতে পারেনি। অ্যাডমিনকে জানানো হয়েছে — কয়েক মিনিট পর আবার চেষ্টা করুন।"),
    profile_fetch_failed: L("Google sign-in failed: we could not read your Google profile. Please try again.", "Google সাইন-ইন ব্যর্থ: আপনার Google প্রোফাইল পড়া যায়নি। আবার চেষ্টা করুন।"),
    otp_send_failed: L("Your login code email could not be sent. The admin has been notified — please try again in a few minutes.", "লগইন কোডের ইমেইল পাঠানো যায়নি। অ্যাডমিনকে জানানো হয়েছে — কয়েক মিনিট পর আবার চেষ্টা করুন।"),
    otp_not_configured: L("Admin login codes are not set up on the server right now. The admin has been notified.", "সার্ভারে অ্যাডমিন লগইন কোড এখন সেট আপ নেই। অ্যাডমিনকে জানানো হয়েছে।"),
    admin_login_requires_google: L("Admin sign-in needs a verified Google account. Facebook/password cannot open the Admin Dashboard.", "অ্যাডমিন সাইন-ইনে verified Google অ্যাকাউন্ট লাগবে। Facebook/পাসওয়ার্ড দিয়ে অ্যাডমিন ড্যাশবোর্ড খোলা যায় না।"),
    access_denied: L("Google sign-in was cancelled. Try again and allow access to continue.", "Google সাইন-ইন বাতিল করা হয়েছে। আবার চেষ্টা করে access allow করুন।"),
    account_suspended: L("This account is suspended. Contact Nook Support.", "এই অ্যাকাউন্ট suspend করা আছে। Nook Support-এ যোগাযোগ করুন।"),
  };
  const msg = msgs[code] || L("Sign-in failed. Please try again.", "সাইন-ইন ব্যর্থ হয়েছে। আবার চেষ্টা করুন।");
  return `<div role="alert" style="background:#FDECEC;border:1px solid #F3C2C2;color:#7A1F1A;border-radius:10px;padding:12px 14px;margin:0 0 16px;font-size:14px;line-height:1.55;text-align:left">${msg}</div>`;
}
function gateHtml(kind) {
  const back = encodeURIComponent("/admin.html");
  if (kind === "denied") {
    return `<div class="adm-gate"><div class="adm-gate-card">
      <span class="adm-gate-mark">nook<span class="adm-dot">.</span></span>
      <span class="adm-gate-icon">${icon("shield", 27)}</span>
      <h1>${L("Permission denied", "অনুমতি নেই")}</h1>
      <p>${L("This account does not have admin access. Admin APIs are enforced on the server, so this screen cannot be bypassed from the browser.", "এই অ্যাকাউন্টের অ্যাডমিন অ্যাক্সেস নেই। অ্যাডমিন API সার্ভারে সুরক্ষিত, তাই ব্রাউজার থেকে এটি এড়ানো যায় না।")}</p>
      <a class="adm-btn adm-btn-primary adm-btn-block" href="/commerce.html">${L("Back to storefront", "স্টোরফ্রন্টে ফিরুন")}</a>
      <button type="button" class="adm-btn adm-btn-ghost" id="adm-gate-logout">${L("Sign out and use another account", "সাইন আউট করে অন্য অ্যাকাউন্ট ব্যবহার করুন")}</button>
    </div></div>`;
  }
  return `<div class="adm-gate"><div class="adm-gate-card">
    <span class="adm-gate-mark">nook<span class="adm-dot">.</span></span>
    <span class="adm-gate-icon">${icon("shield", 27)}</span>
    <h1>${L("Admin sign-in required", "অ্যাডমিন সাইন-ইন প্রয়োজন")}</h1>
    ${authErrorBanner()}
    <p>${L("Sign in with the admin Gmail account to open the Nook Admin Dashboard.", "Nook অ্যাডমিন ড্যাশবোর্ড খুলতে অ্যাডমিন Gmail অ্যাকাউন্ট দিয়ে সাইন ইন করুন।")}</p>
    <a class="adm-btn adm-btn-primary adm-btn-block" href="/api/v1/auth/google?next=admin">${L("Continue with Google", "Google দিয়ে চালিয়ে যান")}${icon("arrow", 16)}</a>
    <a class="adm-btn adm-btn-ghost" href="/commerce.html?view=account&next=${back}">${L("Sign in", "সাইন ইন")}</a>
    <a class="adm-btn adm-btn-ghost" href="/commerce.html">${L("Back to storefront", "স্টোরফ্রন্টে ফিরুন")}</a>
  </div></div>`;
}


/* ---------------- admin OTP gate (2026-12-11) ----------------
   After the allowlisted Google login, when OTP is configured the
   backend redirects here with a pending token instead of a
   session; the 6-digit code was emailed to the admin's own email.
   Verify exchanges pending + code for the full admin token. */
function otpPendingToken() {
  try { return sessionStorage.getItem(ADMIN_OTP_PENDING_KEY); } catch { return null; }
}
function clearOtpPending() {
  try { sessionStorage.removeItem(ADMIN_OTP_PENDING_KEY); } catch {}
}
function otpErrorText(err) {
  const msg = String(err?.message || "");
  if (/expired/i.test(msg)) return L("That code has expired. Resend a new code.", "কোডটির মেয়াদ শেষ। নতুন কোড পাঠান।");
  if (/too many/i.test(msg)) return L("Too many wrong attempts. Resend a new code.", "অনেকবার ভুল হয়েছে। নতুন কোড পাঠান।");
  if (/cooldown/i.test(msg)) return L("Please wait before resending.", "আবার পাঠানোর আগে একটু অপেক্ষা করুন।");
  if (/session/i.test(msg)) return L("This sign-in session has expired. Sign in with Google again.", "সাইন-ইন সেশনের মেয়াদ শেষ। আবার Google দিয়ে সাইন ইন করুন।");
  if (/invalid otp/i.test(msg)) return L("Wrong code. Check the email and try again.", "ভুল কোড। ইমেইল দেখে আবার চেষ্টা করুন।");
  return L("Could not verify the code. Try again.", "কোড যাচাই করা যায়নি। আবার চেষ্টা করুন।");
}
function otpRecipientHint() {
  // Pending JWT payload carries the admin's own email; show it
  // masked so an admin with several inboxes checks the right one
  // (2026-12-14 wrong-code report: screen never said which email).
  try {
    const payload = JSON.parse(atob(otpPendingToken().split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    const email = String(payload.email || "");
    const [name, domain] = email.split("@");
    if (!name || !domain) return "";
    return `${name.slice(0, 2)}•••@${domain}`;
  } catch { return ""; }
}
function renderOtpGate() {
  const hint = otpRecipientHint();
  root.innerHTML = `<div class="adm-gate"><div class="adm-gate-card">
    <span class="adm-gate-mark">nook<span class="adm-dot">.</span></span>
    <span class="adm-gate-icon">${icon("shield", 27)}</span>
    <h1>${L("Enter admin login code", "অ্যাডমিন লগইন কোড দিন")}</h1>
    <p>${hint
      ? L(`A 6-digit code was sent to ${hint}. It expires in 5 minutes. Use only the newest email.`, `${hint} ঠিকানায় ৬-সংখ্যার কোড পাঠানো হয়েছে। ৫ মিনিটে মেয়াদ শেষ হবে। শুধু সবচেয়ে নতুন ইমেইলের কোডটি ব্যবহার করুন।`)
      : L("A 6-digit code was sent to your email. It expires in 5 minutes.", "আপনার ইমেইলে ৬-সংখ্যার কোড পাঠানো হয়েছে। ৫ মিনিটে মেয়াদ শেষ হবে।")}</p>
    <form id="adm-otp-form" class="adm-otp-form" autocomplete="off">
      <input id="adm-otp-code" class="adm-input adm-otp-input" inputmode="numeric"
        pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code"
        aria-label="${L("6-digit code", "৬-সংখ্যার কোড")}" placeholder="••••••">
      <p class="adm-field-error" id="adm-otp-error" role="alert" hidden></p>
      <button type="submit" class="adm-btn adm-btn-primary adm-btn-block" id="adm-otp-verify">${L("Verify and open dashboard", "যাচাই করে ড্যাশবোর্ড খুলুন")}</button>
    </form>
    <button type="button" class="adm-btn adm-btn-ghost" id="adm-otp-resend" disabled></button>
    <a class="adm-btn adm-btn-ghost" href="/api/v1/auth/google?next=admin">${L("Sign in with Google again", "আবার Google দিয়ে সাইন ইন করুন")}</a>
  </div></div>`;
  const input = document.getElementById("adm-otp-code");
  const errorEl = document.getElementById("adm-otp-error");
  const verifyBtn = document.getElementById("adm-otp-verify");
  const resendBtn = document.getElementById("adm-otp-resend");
  input?.focus();
  input?.addEventListener("input", () => {
    input.value = input.value.replace(/\D/g, "").slice(0, 6);
  });
  let cooldown = 60;
  const paintResend = () => {
    resendBtn.disabled = cooldown > 0;
    resendBtn.textContent = cooldown > 0
      ? L(`Resend code (${cooldown}s)`, `কোড আবার পাঠান (${fmtNum(cooldown)}s)`)
      : L("Resend code", "কোড আবার পাঠান");
  };
  paintResend();
  const timer = setInterval(() => {
    cooldown -= 1;
    if (cooldown <= 0) { cooldown = 0; clearInterval(timer); }
    if (document.getElementById("adm-otp-resend")) paintResend();
    else clearInterval(timer);
  }, 1000);
  const showError = (err) => {
    errorEl.textContent = otpErrorText(err);
    errorEl.hidden = false;
  };
  document.getElementById("adm-otp-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    errorEl.hidden = true;
    verifyBtn.disabled = true;
    try {
      const res = await api("/api/v1/auth/admin-otp/verify", {
        method: "POST",
        auth: false,
        authRequired: false,
        body: { pending_token: otpPendingToken(), code: input.value },
      });
      if (!res?.token) throw new Error("invalid otp session");
      clearInterval(timer);
      clearOtpPending();
      setToken(res.token);
      boot();
    } catch (err) {
      showError(err);
      verifyBtn.disabled = false;
      input?.select();
    }
  });
  resendBtn.addEventListener("click", async () => {
    errorEl.hidden = true;
    resendBtn.disabled = true;
    try {
      await api("/api/v1/auth/admin-otp/resend", {
        method: "POST",
        auth: false,
        authRequired: false,
        body: { pending_token: otpPendingToken() },
      });
      cooldown = 60;
      paintResend();
      const t2 = setInterval(() => {
        cooldown -= 1;
        if (cooldown <= 0) { cooldown = 0; clearInterval(t2); }
        if (document.getElementById("adm-otp-resend")) paintResend();
        else clearInterval(t2);
      }, 1000);
      input?.focus();
    } catch (err) {
      showError(err);
      cooldown = 0;
      paintResend();
    }
  });
}

async function boot() {
  if (fragmentTokenVerify) { await fragmentTokenVerify; fragmentTokenVerify = null; }
  if (otpPendingToken()) { renderOtpGate(); return; }
  if (!isLoggedIn()) { root.innerHTML = gateHtml("signin"); return; }
  let user;
  try {
    user = await fetchMe();
  } catch (err) {
    root.innerHTML = gateHtml(err?.status === 401 ? "signin" : "denied");
    bindGateLogout();
    return;
  }
  state.user = user;
  if (user?.role && user.role !== "admin") {
    root.innerHTML = gateHtml("denied");
    bindGateLogout();
    return;
  }
  if (!user?.role) {
    // Role not exposed by /auth/me: probe the admin API; the server decides.
    try { await fetchOverview(30); }
    catch (err) {
      if (err?.status === 403 || err?.status === 401) { root.innerHTML = gateHtml("denied"); bindGateLogout(); return; }
      /* 404/network: backend not wired yet — show shell, views surface errors honestly. */
    }
  }
  window.addEventListener("hashchange", renderRoute);
  await loadModules();
  renderRoute();
}
function bindGateLogout() {
  document.getElementById("adm-gate-logout")?.addEventListener("click", async () => {
    await logout();
    location.href = `/commerce.html?view=account&next=${encodeURIComponent("/admin.html")}`;
  });
}

/* Module files from other specialists; missing = honest placeholder. */
const MODULE_FILES = ["admin-catalog.js", "admin-orders.js", "admin-affiliate.js", "admin-seller.js", "admin-finance.js", "admin-marketing.js", "admin-support.js"];
async function loadModules() {
  await Promise.allSettled(MODULE_FILES.map((f) => import(`/market-assets/${f}`)));
}

/* ---------------- dashboard ---------------- */
function sparkline(values, w = 92, h = 34) {
  const nums = values.map(Number).filter((n) => Number.isFinite(n));
  if (nums.length < 3) return "";
  const max = Math.max(...nums), min = Math.min(...nums), span = max - min || 1;
  const pts = nums.map((v, i) => `${(i / (nums.length - 1)) * w},${h - 3 - ((v - min) / span) * (h - 6)}`).join(" ");
  return `<svg class="adm-kpi-spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="var(--red)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
}
function seriesOf(ov) {
  const raw = pick(ov, ["series", "sales_series", "daily", "chart", "timeseries"], []);
  if (!Array.isArray(raw)) return [];
  return raw.map((d) => ({
    label: pick(d, ["date", "day", "label", "bucket"], ""),
    sales: Number(pick(d, ["sales", "revenue", "total_sales", "amount", "gmv"], 0)) || 0,
    orders: Number(pick(d, ["orders", "order_count", "count"], 0)) || 0,
  }));
}
function salesChart(series) {
  if (!series.length) return emptyState(L("No sales data for this period yet.", "এই সময়ের জন্য এখনো বিক্রির তথ্য নেই।"));
  const W = 720, H = 260, padL = 68, padR = 14, padT = 14, padB = 30;
  const iw = W - padL - padR, ih = H - padT - padB;
  const maxSales = Math.max(...series.map((d) => d.sales), 1);
  const maxOrders = Math.max(...series.map((d) => d.orders), 1);
  const x = (i) => padL + (series.length === 1 ? iw / 2 : (i / (series.length - 1)) * iw);
  const yS = (v) => padT + ih - (v / maxSales) * ih;
  const yO = (v) => padT + ih - (v / maxOrders) * ih;
  const line = (fn, key) => series.map((d, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${fn(d[key]).toFixed(1)}`).join(" ");
  const area = `${line(yS, "sales")} L${x(series.length - 1).toFixed(1)},${padT + ih} L${x(0).toFixed(1)},${padT + ih} Z`;
  const ticks = [0, 0.5, 1].map((f) => {
    const y = padT + ih - f * ih;
    return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--line)"/><text x="${padL - 8}" y="${y + 4}" text-anchor="end">${esc(fmtTk(maxSales * f).replace("৳", "৳"))}</text>`;
  }).join("");
  const labelIdx = [...new Set([0, Math.floor((series.length - 1) / 2), series.length - 1])];
  const xLabels = labelIdx.map((i, k) => `<text x="${x(i)}" y="${H - 8}" text-anchor="${k === 0 ? "start" : k === labelIdx.length - 1 ? "end" : "middle"}">${esc(String(series[i].label).slice(0, 12))}</text>`).join("");
  const points = series.map((d, i) =>
    `<circle cx="${x(i)}" cy="${yS(d.sales)}" r="9" fill="transparent"><title>${esc(d.label)} — ${L("Sales", "বিক্রি")}: ${fmtTk(d.sales)} · ${L("Orders", "অর্ডার")}: ${fmtNum(d.orders)}</title></circle>
     <circle cx="${x(i)}" cy="${yS(d.sales)}" r="3" fill="var(--red)"/>`).join("");
  const hasOrders = series.some((d) => d.orders > 0);
  return `<svg class="adm-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${L("Sales overview chart", "বিক্রির সারসংক্ষেপ চার্ট")}">
    ${ticks}${xLabels}
    <path d="${area}" fill="var(--red-soft)" opacity="0.65"/>
    ${hasOrders ? `<path d="${line(yO, "orders")}" fill="none" stroke="var(--muted)" stroke-width="2" stroke-linejoin="round"/>` : ""}
    <path d="${line(yS, "sales")}" fill="none" stroke="var(--red)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>
    ${points}</svg>
    <div class="adm-legend"><span><i style="background:var(--red)"></i>${L("Sales Revenue", "বিক্রির আয়")}</span>
    ${hasOrders ? `<span><i style="background:var(--muted)"></i>${L("Orders (own scale)", "অর্ডার (নিজস্ব স্কেল)")}</span>` : ""}</div>`;
}
function categoryChart(cats) {
  if (!cats.length) return emptyState(L("No category sales for this period yet.", "এই সময়ের জন্য ক্যাটাগরি বিক্রি নেই।"));
  const top = cats.slice(0, 6);
  const max = Math.max(...top.map((c) => c.value), 1);
  const W = 460, H = 240, padB = 44, padT = 22;
  const bw = Math.min(52, (W - 30) / top.length - 16);
  const step = (W - 30) / top.length;
  const bars = top.map((c, i) => {
    const h = Math.max(3, (c.value / max) * (H - padB - padT));
    const x = 15 + i * step + (step - bw) / 2, y = H - padB - h;
    const name = String(c.name).length > 13 ? `${String(c.name).slice(0, 12)}…` : c.name;
    return `<rect x="${x}" y="${y}" width="${bw}" height="${h}" rx="5" fill="var(--red)"><title>${esc(c.name)}: ${fmtTk(c.value)}</title></rect>
      <text x="${x + bw / 2}" y="${y - 6}" text-anchor="middle" font-weight="700">${esc(fmtTk(c.value))}</text>
      <text x="${x + bw / 2}" y="${H - padB + 17}" text-anchor="middle">${esc(name)}</text>`;
  }).join("");
  return `<svg class="adm-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${L("Sales by category chart", "ক্যাটাগরি অনুযায়ী বিক্রির চার্ট")}">
    <line x1="10" y1="${H - padB}" x2="${W - 10}" y2="${H - padB}" stroke="var(--line)"/>${bars}</svg>`;
}
function donut(parts) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  if (!total) return emptyState(L("No user data yet.", "এখনো ব্যবহারকারীর তথ্য নেই।"));
  const R = 62, C = 2 * Math.PI * R;
  let offset = 0;
  const arcs = parts.filter((p) => p.value > 0).map((p) => {
    const frac = p.value / total;
    const seg = `<circle cx="80" cy="80" r="${R}" fill="none" stroke="${p.color}" stroke-width="24"
      stroke-dasharray="${Math.max(0, frac * C - 2)} ${C}" stroke-dashoffset="${-offset * C}" transform="rotate(-90 80 80)"><title>${esc(p.label)}: ${fmtNum(p.value)} (${Math.round(frac * 100)}%)</title></circle>`;
    offset += frac;
    return seg;
  }).join("");
  return `<div class="adm-donut-wrap">
    <svg width="160" height="160" viewBox="0 0 160 160" role="img" aria-label="${L("User composition", "ব্যবহারকারীর গঠন")}">${arcs}
      <text x="80" y="76" text-anchor="middle" font-size="21" font-weight="800" fill="var(--ink)">${esc(fmtNum(total))}</text>
      <text x="80" y="95" text-anchor="middle" font-size="11" fill="var(--muted)">${L("Total users", "মোট ব্যবহারকারী")}</text></svg>
    <div class="adm-donut-legend">${parts.map((p) =>
      `<div><i style="background:${p.color}"></i>${esc(p.label)}<b>${fmtNum(p.value)} · ${total ? Math.round((p.value / total) * 100) : 0}%</b></div>`).join("")}
    </div></div>`;
}
const ACT_ICON = { order: "cart", seller: "store", user: "userPlus", withdrawal: "wallet", payout: "wallet", product: "box", ticket: "clip", support: "clip", kyc: "shield", refund: "refresh", affiliate: "link" };
function activityIcon(type) {
  const t = String(type || "").toLowerCase();
  for (const k of Object.keys(ACT_ICON)) if (t.includes(k)) return ACT_ICON[k];
  return "bolt";
}

async function renderDashboard(container, params) {
  let days = [7, 30, 90, 365].includes(Number(params.get("days"))) ? Number(params.get("days")) : 30;
  const paint = async () => {
    container.innerHTML = `<div class="adm-page"><div class="adm-page-head"><div></div>
      <div class="adm-page-actions"><div class="adm-seg" role="group" aria-label="${L("Period", "সময়কাল")}">
        ${[[7, "7D"], [30, "30D"], [90, "90D"], [365, "1Y"]].map(([d, lbl]) =>
          `<button type="button" data-days="${d}" class="${d === days ? "is-active" : ""}">${lbl}</button>`).join("")}</div></div></div>
    <div id="adm-dash-body">${skeleton()}</div></div>`;
    container.querySelectorAll("[data-days]").forEach((b) => b.addEventListener("click", () => {
      days = Number(b.dataset.days);
      history.replaceState(null, "", `#/dashboard?days=${days}`);
      paint();
    }));
    const body = container.querySelector("#adm-dash-body");
    let ov;
    try {
      ov = await fetchOverview(days);
    } catch (err) {
      body.innerHTML = `<div class="adm-panel">${errorState(err, paint)}</div>`;
      return;
    }
    const kpis = ov?.kpis || ov?.totals || ov || {};
    const totalSales = Number(pick(kpis, ["total_sales", "sales", "revenue", "total_revenue", "gmv"], 0)) || 0;
    const buyers = Number(pick(kpis, ["total_buyers", "buyers", "buyer_count"], 0)) || 0;
    const sellers = Number(pick(kpis, ["total_sellers", "sellers", "seller_count", "stores"], 0)) || 0;
    const affiliates = Number(pick(kpis, ["total_affiliates", "affiliates", "affiliate_count"], 0)) || 0;
    const series = seriesOf(ov);
    const change = (key) => {
      const v = pick(ov?.changes || kpis, [`${key}_change_pct`, `${key}_change`, `${key}_delta_pct`]);
      if (v === undefined || v === null || Number.isNaN(Number(v))) return "";
      const n = Number(v);
      return `<div class="adm-kpi-delta ${n >= 0 ? "is-up" : "is-down"}">${n >= 0 ? "↑" : "↓"} ${fmtNum(Math.abs(n))}% <span>${L("vs prev. period", "আগের সময়ের তুলনায়")}</span></div>`;
    };
    const kpi = (iconName, label, value, changeHtml, spark) => `<div class="adm-kpi">
      <span class="adm-kpi-icon">${icon(iconName, 25)}</span>
      <div style="min-width:0"><div class="adm-kpi-label">${esc(label)}</div>
      <div class="adm-kpi-value">${esc(value)}</div>${changeHtml}</div>${spark || ""}</div>`;
    const activities = pick(ov, ["recent_activities", "activities", "recent_activity"], []);
    const topProducts = pick(ov, ["top_products", "top_performing_products"], []);
    const categories = (pick(ov, ["sales_by_category", "categories", "category_sales"], []) || [])
      .map((c) => ({ name: pick(c, ["name", "category", "label"], "—"), value: Number(pick(c, ["sales", "revenue", "value", "total", "amount"], 0)) || 0 }))
      .sort((a, b) => b.value - a.value);
    const pending = ov?.pending || ov?.pending_tasks || {};
    const taskDefs = [
      ["kyc", "users/kyc", (n) => L(`Verify ${fmtNum(n)} seller KYC submission(s)`, `${fmtNum(n)}টি বিক্রেতা KYC যাচাই করুন`), L("Review", "রিভিউ")],
      ["products_pending", "products/moderation", (n) => L(`Approve ${fmtNum(n)} product listing(s)`, `${fmtNum(n)}টি পণ্যের তালিকা অনুমোদন করুন`), L("Review", "রিভিউ")],
      ["withdrawals", "finance/withdrawals", (n) => L(`Process ${fmtNum(n)} withdrawal request(s)`, `${fmtNum(n)}টি উত্তোলনের অনুরোধ প্রক্রিয়া করুন`), L("Process", "প্রক্রিয়া")],
      ["support_tickets", "support/tickets", (n) => L(`Check ${fmtNum(n)} support ticket(s)`, `${fmtNum(n)}টি সাপোর্ট টিকিট দেখুন`), L("View", "দেখুন")],
      ["contact_new", "support/tickets", (n) => L(`Read ${fmtNum(n)} new contact message(s)`, `${fmtNum(n)}টি নতুন কন্টাক্ট বার্তা পড়ুন`), L("View", "দেখুন")],
      ["disputes", "orders/refunds", (n) => L(`Resolve ${fmtNum(n)} dispute(s)`, `${fmtNum(n)}টি বিরোধ নিষ্পত্তি করুন`), L("View", "দেখুন")],
      ["ipr_open", "products/reports", (n) => L(`Review ${fmtNum(n)} open IPR report(s)`, `${fmtNum(n)}টি খোলা IPR রিপোর্ট রিভিউ করুন`), L("Review", "রিভিউ")],
      ["affiliate_pending", "affiliate/accounts", (n) => L(`Review ${fmtNum(n)} affiliate application(s)`, `${fmtNum(n)}টি অ্যাফিলিয়েট আবেদন রিভিউ করুন`), L("Review", "রিভিউ")],
      ["affiliate_commissions_pending", "affiliate/commission-approval", (n) => L(`Approve ${fmtNum(n)} affiliate commission(s)`, `${fmtNum(n)}টি অ্যাফিলিয়েট কমিশন অনুমোদন করুন`), L("Review", "রিভিউ")],
    ];
    const tasks = taskDefs
      .map(([key, route, label, action]) => ({ route, label, action, n: Number(pending[key]) }))
      .filter((t) => Number.isFinite(t.n));
    const quick = [
      ["users", "users/buyers", L("Manage Users", "ব্যবহারকারী পরিচালনা")],
      ["box", "products/all", L("Manage Products", "পণ্য পরিচালনা")],
      ["cart", "orders/all", L("View Orders", "অর্ডার দেখুন")],
      ["link", "affiliate/accounts", L("Manage Affiliates", "অ্যাফিলিয়েট পরিচালনা")],
      ["chart", "finance/transactions", L("View Reports", "রিপোর্ট দেখুন")],
      ["gear", "support/settings", L("Settings", "সেটিংস")],
    ];
    body.innerHTML = `<div class="adm-stack">
      <div class="adm-kpi-row">
        ${kpi("cart", L("Total Sales", "মোট বিক্রি"), fmtTk(totalSales), change("sales"), sparkline(series.map((d) => d.sales), 58, 28))}
        ${kpi("users", L("Total Buyers", "মোট ক্রেতা"), fmtNum(buyers), change("buyers"))}
        ${kpi("store", L("Total Sellers", "মোট বিক্রেতা"), fmtNum(sellers), change("sellers"))}
        ${kpi("link", L("Total Affiliates", "মোট অ্যাফিলিয়েট"), fmtNum(affiliates), change("affiliates"))}
      </div>
      <div class="adm-dash-main">
        <section class="adm-panel"><div class="adm-panel-head">
          <h3 class="adm-panel-title">${icon("chart", 18)}${L("Sales Overview", "বিক্রির সারসংক্ষেপ")}</h3>
          <span class="adm-small adm-muted">${L(`Last ${fmtNum(days)} days`, `গত ${fmtNum(days)} দিন`)}</span></div>
          <div class="adm-panel-body">${salesChart(series)}</div></section>
        <section class="adm-panel"><div class="adm-panel-head">
          <h3 class="adm-panel-title">${icon("bolt", 18)}${L("Recent Activities", "সাম্প্রতিক কার্যকলাপ")}</h3>
          <a class="adm-panel-link" href="#/support/logs">${L("View All", "সব দেখুন")} ${icon("arrow", 14)}</a></div>
          <div class="adm-panel-body">${Array.isArray(activities) && activities.length
            ? `<div class="adm-activity">${activities.slice(0, 6).map((a) => `<div class="adm-activity-row">
                <span class="adm-activity-icon">${icon(activityIcon(pick(a, ["type", "kind", "action"])), 18)}</span>
                <div class="adm-act-main"><div class="adm-act-title">${esc(pick(a, ["title", "text", "description", "action", "event"], "—"))}</div>
                ${pick(a, ["subtitle", "detail", "actor", "entity"]) ? `<div class="adm-act-sub">${esc(pick(a, ["subtitle", "detail", "actor", "entity"]))}</div>` : ""}</div>
                <time>${esc(relTime(pick(a, ["created_at", "at", "timestamp", "time"])))}</time></div>`).join("")}</div>`
            : emptyState(L("No recent activity recorded.", "সাম্প্রতিক কোনো কার্যকলাপ রেকর্ড হয়নি।"))}
          </div></section>
      </div>
      <div class="adm-dash-lower">
        <section class="adm-panel"><div class="adm-panel-head">
          <h3 class="adm-panel-title">${icon("pie", 18)}${L("Platform Statistics", "প্ল্যাটফর্ম পরিসংখ্যান")}</h3>
          <a class="adm-panel-link" href="#/users/buyers">${L("View Details", "বিস্তারিত")} ${icon("arrow", 14)}</a></div>
          <div class="adm-panel-body">${donut([
            { label: L("Buyers", "ক্রেতা"), value: buyers, color: "var(--red)" },
            { label: L("Sellers", "বিক্রেতা"), value: sellers, color: "var(--ink)" },
            { label: L("Affiliates", "অ্যাফিলিয়েট"), value: affiliates, color: "var(--faint)" },
          ])}</div></section>
        <section class="adm-panel"><div class="adm-panel-head">
          <h3 class="adm-panel-title">${icon("trophy", 18)}${L("Top Performing Products", "সেরা পারফর্মিং পণ্য")}</h3>
          <a class="adm-panel-link" href="#/products/all">${L("View All", "সব দেখুন")} ${icon("arrow", 14)}</a></div>
          <div class="adm-panel-body">${Array.isArray(topProducts) && topProducts.length
            ? topProducts.slice(0, 5).map((p, i) => {
                const name = pick(p, ["name", "title", "product_name"], "—");
                const img = pick(p, ["image", "image_url", "thumb", "thumbnail"]);
                const val = pick(p, ["sales", "revenue", "total", "amount"]);
                const units = pick(p, ["qty", "units", "units_sold", "orders", "quantity"]);
                return `<button type="button" class="adm-top-product" data-product="${esc(name)}">
                  <span class="adm-top-rank">${fmtNum(i + 1)}</span>
                  ${img ? `<img class="adm-thumb" src="${esc(img)}" alt="" loading="lazy">` : `<span class="adm-thumb" style="display:grid;place-items:center;color:var(--faint)">${icon("box", 19)}</span>`}
                  <span style="flex:1;min-width:0"><span class="adm-cell-main">${esc(name)}</span>
                  ${units !== undefined ? `<span class="adm-cell-sub" style="display:block">${fmtNum(units)} ${L("sold", "বিক্রি হয়েছে")}</span>` : ""}</span>
                  ${val !== undefined ? `<b style="font-variant-numeric:tabular-nums">${fmtTk(val)}</b>` : ""}</button>`;
              }).join("")
            : emptyState(L("No product sales in this period yet.", "এই সময়ে এখনো পণ্য বিক্রি হয়নি।"))}
          </div></section>
        <section class="adm-panel"><div class="adm-panel-head">
          <h3 class="adm-panel-title">${icon("grid", 18)}${L("Sales by Category", "ক্যাটাগরি অনুযায়ী বিক্রি")}</h3>
          <span class="adm-small adm-muted">${L(`Last ${fmtNum(days)} days`, `গত ${fmtNum(days)} দিন`)}</span></div>
          <div class="adm-panel-body">${categoryChart(categories)}</div></section>
      </div>
      <div class="adm-dash-actions">
        <section class="adm-panel"><div class="adm-panel-head">
          <h3 class="adm-panel-title">${icon("clip", 18)}${L("Pending Tasks", "অপেক্ষমাণ কাজ")}</h3></div>
          <div class="adm-panel-body">${tasks.length
            ? (tasks.every((t) => t.n === 0)
              ? emptyState(L("All caught up — nothing is waiting for review.", "সব সম্পন্ন — রিভিউয়ের জন্য কিছু অপেক্ষা করছে না।"))
              : tasks.filter((t) => t.n > 0).map((t) => `<div class="adm-task-row">
                  <span class="adm-task-dot" aria-hidden="true"></span>
                  <span class="adm-task-label">${esc(t.label(t.n))}</span>
                  <a class="adm-btn adm-btn-secondary adm-btn-sm" href="#/${t.route}">${esc(t.action)}</a></div>`).join(""))
            : emptyState(L("Pending-task counts are not available from the overview API yet.", "সারসংক্ষেপ API থেকে অপেক্ষমাণ কাজের সংখ্যা এখনো পাওয়া যাচ্ছে না।"))}
          </div></section>
        <section class="adm-panel"><div class="adm-panel-head">
          <h3 class="adm-panel-title">${icon("rocket", 18)}${L("Quick Actions", "দ্রুত অ্যাকশন")}</h3></div>
          <div class="adm-panel-body"><div class="adm-quick-grid">
            ${quick.map(([ic, route, label]) => `<a class="adm-quick" href="#/${route}">${icon(ic, 24)}<span>${esc(label)}</span></a>`).join("")}
          </div></div></section>
      </div>
    </div>`;
    body.querySelectorAll("[data-product]").forEach((el) => el.addEventListener("click", () =>
      navigate(`products/all?q=${encodeURIComponent(el.dataset.product)}`)));
  };
  await paint();
}
registry.set("dashboard", renderDashboard);

/* ---------------- user management ---------------- */
function personCell(name, sub) {
  return `<div class="adm-person"><span class="adm-avatar" aria-hidden="true">${esc(initials(name, sub))}</span>
    <span style="min-width:0"><span class="adm-cell-main">${esc(name || "—")}</span>
    ${sub ? `<span class="adm-cell-sub" style="display:block">${esc(sub)}</span>` : ""}</span></div>`;
}
function kvHtml(pairs) {
  return `<dl class="adm-kv">${pairs.filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("")}</dl>`;
}

/* Generic server-paginated list: search + optional status filter. */
function listView({ title, subtitle, endpoint, columns, rowHtml, onRow, searchPlaceholder, statusOptions, extraParams }) {
  return async (container, params) => {
    let page = Math.max(1, Number(params.get("page")) || 1);
    let q = params.get("q") || "";
    let status = params.get("status") || "";
    const perPage = 20;
    const paint = async () => {
      container.innerHTML = `<div class="adm-page">${pageHeader({ title, subtitle })}
        <div class="adm-panel"><div class="adm-panel-body" style="display:grid;gap:14px">
          <div class="adm-filterbar">
            <div class="adm-search">${icon("search", 17)}
              <input class="adm-input" type="search" id="adm-list-q" value="${esc(q)}"
                placeholder="${esc(searchPlaceholder || L("Search…", "খুঁজুন…"))}" aria-label="${L("Search", "খুঁজুন")}"></div>
            ${statusOptions ? `<select class="adm-select" id="adm-list-status" aria-label="${L("Status filter", "অবস্থা ফিল্টার")}">
              <option value="">${L("All statuses", "সব অবস্থা")}</option>
              ${statusOptions.map(([v, en, bn]) => `<option value="${esc(v)}" ${v === status ? "selected" : ""}>${esc(L(en, bn))}</option>`).join("")}
            </select>` : ""}
            ${q || status ? `<button type="button" class="adm-btn adm-btn-ghost adm-btn-sm" id="adm-list-clear">${L("Clear filters", "ফিল্টার মুছুন")}</button>` : ""}
          </div>
          <div id="adm-list-body">${skeleton()}</div>
        </div></div></div>`;
      const input = container.querySelector("#adm-list-q");
      input.addEventListener("input", debounce(() => { q = input.value.trim(); page = 1; paint(); }, 350));
      if (q) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
      container.querySelector("#adm-list-status")?.addEventListener("change", (e) => { status = e.target.value; page = 1; paint(); });
      container.querySelector("#adm-list-clear")?.addEventListener("click", () => { q = ""; status = ""; page = 1; paint(); });
      const bodyEl = container.querySelector("#adm-list-body");
      const qs = new URLSearchParams({ page, per_page: perPage, ...(q ? { q } : {}), ...(status ? { status } : {}), ...(extraParams || {}) });
      let res;
      try {
        res = await api(`${endpoint}?${qs}`);
      } catch (err) {
        bodyEl.innerHTML = errorState(err, paint);
        return;
      }
      const { items, total } = asList(res, ["items", "users", "stores", "affiliates", "admins", "data", "results"]);
      if (!items.length) {
        bodyEl.innerHTML = emptyState(q || status
          ? L("No results match these filters.", "এই ফিল্টারে কোনো ফলাফল মেলেনি।")
          : L("Nothing here yet.", "এখানে এখনো কিছু নেই।"));
        return;
      }
      bodyEl.innerHTML = `<div class="adm-table-wrap"><table class="adm-table">
        <thead><tr>${columns.map((c) => `<th class="${c.num ? "adm-num" : ""}">${esc(c.label)}</th>`).join("")}</tr></thead>
        <tbody>${items.map((item, i) => `<tr ${onRow ? `class="adm-row-link" data-row="${i}" tabindex="0" role="button" aria-label="${L("View details", "বিস্তারিত দেখুন")}"` : ""}>${rowHtml(item)}</tr>`).join("")}</tbody>
        </table></div>
        ${pagination({ page, perPage, total, onPage: (p) => { page = p; paint(); } })}`;
      if (onRow) bodyEl.querySelectorAll("[data-row]").forEach((tr) => {
        const open = () => onRow(items[Number(tr.dataset.row)], paint);
        tr.addEventListener("click", open);
        tr.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } });
      });
    };
    await paint();
  };
}

async function detailDrawer(title, endpoint, fallback, render) {
  const body = openDrawer(title, skeleton());
  let data = fallback;
  if (endpoint) {
    try { data = await api(endpoint); }
    catch { /* detail endpoint may not exist yet; row data still shown */ }
  }
  body.innerHTML = render(data || fallback || {});
  return body;
}


/* Suspension / warning / strikes (users + stores share the contract:
   PATCH /admin/{users|stores}/:id/suspension {action, reason},
   GET   /admin/{users|stores}/:id/strikes -> {items}). */
function suspensionPanel(kind, item) {
  const suspended = item.status === "suspended";
  return `<div style="display:grid;gap:10px;border-top:1px solid var(--line);padding-top:14px">
    <h3 class="adm-panel-title">${L("Account standing", "অ্যাকাউন্টের অবস্থা")}</h3>
    ${item.suspension_reason ? `<p class="adm-muted adm-small" style="margin:0">${L("Suspension reason:", "স্থগিতের কারণ:")} ${esc(item.suspension_reason)}${item.suspended_at ? ` · ${fmtDate(item.suspended_at)}` : ""}</p>` : ""}
    <div class="adm-field">
      <label class="adm-label" for="adm-susp-reason">${L("Reason", "কারণ")} <span class="adm-req">*</span>
        <span class="adm-help">(${L("recorded with this action", "এই কাজের সাথে রেকর্ড হবে")})</span></label>
      <textarea class="adm-textarea" id="adm-susp-reason" maxlength="500"
        placeholder="${L("Why is this action being taken?", "কেন এই পদক্ষেপ নেওয়া হচ্ছে?")}"></textarea>
      <p class="adm-field-error" id="adm-susp-error" hidden></p>
    </div>
    <div class="adm-actions-row">
      ${suspended
        ? `<button type="button" class="adm-btn adm-btn-primary adm-btn-sm" data-susp="reactivate">${L("Reactivate", "পুনরায় চালু করুন")}</button>`
        : `<button type="button" class="adm-btn adm-btn-danger adm-btn-sm" data-susp="suspend">${L("Suspend", "স্থগিত করুন")}</button>`}
      <button type="button" class="adm-btn adm-btn-secondary adm-btn-sm" data-susp="warning">${L("Send warning", "সতর্কবার্তা পাঠান")}</button>
    </div>
    <div><h3 class="adm-panel-title" style="margin-bottom:8px">${L("Strikes / warnings", "স্ট্রাইক / সতর্কবার্তা")}</h3>
      <div id="adm-strikes">${skeleton()}</div></div>
  </div>`;
}
function wireSuspension(body, kind, item, refresh) {
  const strikesEl = body.querySelector("#adm-strikes");
  if (strikesEl && item.id) {
    api(`/api/v1/admin/${kind}/${encodeURIComponent(item.id)}/strikes`)
      .then((res) => {
        const { items } = asList(res);
        strikesEl.innerHTML = items.length
          ? `<div class="adm-table-wrap"><table class="adm-table" style="min-width:0"><tbody>
            ${items.map((st) => `<tr><td>${badge(pick(st, ["action", "kind", "type"], "warning"))}</td>
              <td>${esc(pick(st, ["reason", "note"], "—"))}</td>
              <td class="adm-muted">${esc(pick(st, ["actor_email", "actor", "created_by"], ""))}</td>
              <td class="adm-muted">${fmtDate(pick(st, ["created_at", "at"]))}</td></tr>`).join("")}
            </tbody></table></div>`
          : `<p class="adm-muted adm-small" style="margin:0">${L("No strikes or warnings recorded.", "কোনো স্ট্রাইক বা সতর্কবার্তা রেকর্ড হয়নি।")}</p>`;
      })
      .catch((err) => { strikesEl.innerHTML = errorState(err, () => wireSuspension(body, kind, item, refresh)); });
  }
  body.querySelectorAll("[data-susp]").forEach((btn) => btn.addEventListener("click", async () => {
    const action = btn.dataset.susp;
    const reason = body.querySelector("#adm-susp-reason").value.trim();
    const errEl = body.querySelector("#adm-susp-error");
    if (!reason) {
      errEl.textContent = L("A reason is required.", "কারণ দেওয়া আবশ্যক।");
      errEl.hidden = false;
      body.querySelector("#adm-susp-reason").focus();
      return;
    }
    const labels = {
      suspend: [L("Suspend this account?", "এই অ্যাকাউন্ট স্থগিত করবেন?"), L("Suspend", "স্থগিত করুন"), true],
      reactivate: [L("Reactivate this account?", "এই অ্যাকাউন্ট পুনরায় চালু করবেন?"), L("Reactivate", "পুনরায় চালু করুন"), false],
      warning: [L("Record a warning?", "সতর্কবার্তা রেকর্ড করবেন?"), L("Send warning", "সতর্কবার্তা পাঠান"), false],
    };
    const [title, confirmLabel, danger] = labels[action];
    const ok = await confirmDialog({ title, body: reason, confirmLabel, danger });
    if (!ok) return;
    btn.disabled = true;
    try {
      await api(`/api/v1/admin/${kind}/${encodeURIComponent(item.id)}/suspension`, {
        method: "PATCH", body: { action, reason },
      });
      toast(action === "suspend" ? L("Account suspended.", "অ্যাকাউন্ট স্থগিত হয়েছে।")
        : action === "reactivate" ? L("Account reactivated.", "অ্যাকাউন্ট পুনরায় চালু হয়েছে।")
        : L("Warning recorded.", "সতর্কবার্তা রেকর্ড হয়েছে।"), "success");
      closeDrawer();
      if (refresh) refresh();
    } catch (err) {
      btn.disabled = false;
      errEl.textContent = err?.message || L("The server refused this action.", "সার্ভার এই কাজটি প্রত্যাখ্যান করেছে।");
      errEl.hidden = false;
    }
  }));
}


/* Admin warning / message mail composer (Mahin 2026-12-25).
   Same component on buyer detail (Admin powers tab) and seller/store
   detail. POST /admin/{users|stores}/:id/message — email + in-app
   notification, optional strike. Delivery result is shown honestly. */
const MSG_TEMPLATES = {
  users: [
    ["cod", () => [L("COD parcel refusal", "COD পার্সেল প্রত্যাখ্যান"),
      L("Our records show a Cash on Delivery parcel was refused at delivery. Refused parcels cost the seller and courier real money, and repeated refusals can restrict COD on your account. If there was a problem with the product, please use the return option instead of refusing the parcel.", "আমাদের রেকর্ডে দেখা যাচ্ছে একটি ক্যাশ অন ডেলিভারি পার্সেল ডেলিভারির সময় প্রত্যাখ্যান করা হয়েছে। প্রত্যাখ্যাত পার্সেলে বিক্রেতা ও কুরিয়ারের ক্ষতি হয়, বারবার হলে আপনার অ্যাকাউন্টে COD সীমিত হতে পারে। পণ্যে সমস্যা থাকলে পার্সেল প্রত্যাখ্যান না করে রিটার্ন অপশন ব্যবহার করুন।")]],
    ["fake", () => [L("Fake / unconfirmed orders", "ভুয়া / অনিশ্চিত অর্ডার"),
      L("We noticed orders from your account that could not be confirmed or were not received. Please place an order only when you are sure, and keep your phone reachable for confirmation. Repeated fake orders can lead to account restriction.", "আপনার অ্যাকাউন্ট থেকে এমন অর্ডার দেখা গেছে যা নিশ্চিত করা যায়নি বা গ্রহণ করা হয়নি। নিশ্চিত হলেই অর্ডার করুন এবং নিশ্চিতকরণের জন্য ফোন সচল রাখুন। বারবার ভুয়া অর্ডারে অ্যাকাউন্ট সীমিত হতে পারে।")]],
    ["policy", () => [L("Policy violation", "নীতিমালা লঙ্ঘন"),
      L("Your recent activity on Nook violated our marketplace policy. Please follow the buyer policy so your account stays in good standing. Further violations can lead to restriction or suspension.", "Nook-এ আপনার সাম্প্রতিক কার্যকলাপ আমাদের মার্কেটপ্লেস নীতিমালা লঙ্ঘন করেছে। অ্যাকাউন্ট ভালো অবস্থায় রাখতে ক্রেতা নীতিমালা মেনে চলুন। আবার লঙ্ঘন হলে সীমাবদ্ধতা বা স্থগিতাদেশ আসতে পারে।")]],
  ],
  stores: [
    ["late", () => [L("Late shipment", "দেরিতে পাঠানো"),
      L("Recent orders from your store were shipped late. Buyers expect dispatch within the promised time; repeated late shipment hurts your store rating and can lead to restriction. Please dispatch confirmed orders on time.", "আপনার স্টোরের সাম্প্রতিক অর্ডার দেরিতে পাঠানো হয়েছে। ক্রেতারা প্রতিশ্রুত সময়ে ডিসপ্যাচ আশা করেন; বারবার দেরি হলে স্টোর রেটিং ক্ষতিগ্রস্ত হবে এবং সীমাবদ্ধতা আসতে পারে। নিশ্চিত অর্ডার সময়মতো পাঠান।")]],
    ["policy", () => [L("Policy violation", "নীতিমালা লঙ্ঘন"),
      L("Your store's recent activity violated Nook seller policy. Please review the seller policy and correct this. Further violations can lead to product removal, restriction or suspension.", "আপনার স্টোরের সাম্প্রতিক কার্যকলাপ Nook বিক্রেতা নীতিমালা লঙ্ঘন করেছে। বিক্রেতা নীতিমালা দেখে সংশোধন করুন। আবার লঙ্ঘন হলে পণ্য সরানো, সীমাবদ্ধতা বা স্থগিতাদেশ আসতে পারে।")]],
    ["fake", () => [L("Order / stock accuracy", "অর্ডার / স্টক নির্ভুলতা"),
      L("We noticed cancelled orders or stock mismatches from your store. Please keep stock accurate and confirm only orders you can fulfil. Repeated cancellations can restrict your store.", "আপনার স্টোর থেকে বাতিল অর্ডার বা স্টক অমিল দেখা গেছে। স্টক নির্ভুল রাখুন এবং পূরণ করতে পারবেন এমন অর্ডারই নিশ্চিত করুন। বারবার বাতিলে স্টোর সীমিত হতে পারে।")]],
  ],
};
function adminMessagePanel(kind, item) {
  const who = kind === "stores"
    ? (pick(item, ["owner_name", "name", "store_name"], "") || L("seller", "বিক্রেতা"))
    : (item.name || item.email || L("buyer", "ক্রেতা"));
  const email = kind === "stores" ? pick(item, ["owner_email", "email"], "") : (item.email || "");
  return `<div class="adm-msg-composer" style="display:grid;gap:12px;border-top:1px solid var(--line);padding-top:14px">
    <h3 class="adm-panel-title">${L("Send mail / message as admin", "অ্যাডমিন হিসেবে মেইল / বার্তা পাঠান")}</h3>
    <p class="adm-muted adm-small" style="margin:0">${L("To", "প্রাপক")}: <strong>${esc(who)}</strong>${email ? ` · ${esc(email)}` : ""}</p>
    <div class="adm-actions-row" role="radiogroup" aria-label="${L("Mode", "ধরন")}">
      <label class="adm-check"><input type="radio" name="adm-msg-mode" value="warning" checked> ${L("Warning", "সতর্কবার্তা")}</label>
      <label class="adm-check"><input type="radio" name="adm-msg-mode" value="message"> ${L("Message", "বার্তা")}</label>
    </div>
    <div class="adm-field">
      <label class="adm-label" for="adm-msg-template">${L("Template", "টেমপ্লেট")}</label>
      <select class="adm-select" id="adm-msg-template">
        <option value="">${L("General — write your own", "সাধারণ — নিজে লিখুন")}</option>
        ${(MSG_TEMPLATES[kind] || []).map(([k, make]) => `<option value="${k}">${esc(make()[0])}</option>`).join("")}
      </select>
    </div>
    <div class="adm-field">
      <label class="adm-label" for="adm-msg-subject">${L("Subject", "বিষয়")} <span class="adm-req">*</span></label>
      <input class="adm-input" id="adm-msg-subject" maxlength="160" placeholder="${L("Email subject", "ইমেইলের বিষয়")}">
    </div>
    <div class="adm-field">
      <label class="adm-label" for="adm-msg-body">${L("Message", "বার্তা")} <span class="adm-req">*</span></label>
      <textarea class="adm-textarea" id="adm-msg-body" maxlength="4000" style="min-height:130px"
        placeholder="${L("Write the warning/message exactly as the user will read it…", "সতর্কবার্তা/বার্তাটি ঠিক যেভাবে ব্যবহারকারী পড়বেন সেভাবে লিখুন…")}"></textarea>
      <p class="adm-field-error" id="adm-msg-error" hidden></p>
    </div>
    <div class="adm-actions-row">
      <label class="adm-check"><input type="checkbox" id="adm-msg-email" checked> ${L("Email", "ইমেইল")}</label>
      <label class="adm-check"><input type="checkbox" id="adm-msg-inapp" checked> ${L("In-app notification", "অ্যাপে নোটিফিকেশন")}</label>
      <label class="adm-check"><input type="checkbox" id="adm-msg-strike" checked> ${L("Record strike", "স্ট্রাইক রেকর্ড করুন")}</label>
    </div>
    <div class="adm-msg-preview" aria-live="polite">
      <p class="adm-muted adm-small" style="margin:0 0 6px">${L("Preview", "পূর্বরূপ")}</p>
      <div style="border:1px solid var(--line);border-radius:10px;padding:14px;background:#fff">
        <strong id="adm-msg-preview-subject">${L("(subject)", "(বিষয়)")}</strong>
        <p id="adm-msg-preview-body" class="adm-muted" style="white-space:pre-wrap;margin:8px 0 0">${L("(message)", "(বার্তা)")}</p>
      </div>
    </div>
    <div class="adm-actions-row">
      <button type="button" class="adm-btn adm-btn-primary adm-btn-sm" id="adm-msg-send">${L("Send", "পাঠান")}</button>
    </div>
    <p class="adm-muted adm-small" style="margin:0">${L("Sent warnings/messages appear in Strikes and Audit history with delivery status.", "পাঠানো সতর্কবার্তা/বার্তা ডেলিভারি অবস্থাসহ স্ট্রাইক ও অডিট ইতিহাসে থাকবে।")}</p>
  </div>`;
}
function wireAdminMessage(body, kind, item, refresh) {
  const root = body.querySelector(".adm-msg-composer");
  if (!root || !item.id) return;
  const $ = (sel) => root.querySelector(sel);
  const preview = () => {
    const mode = root.querySelector('input[name="adm-msg-mode"]:checked').value;
    const subj = $("#adm-msg-subject").value.trim();
    $("#adm-msg-preview-subject").textContent =
      (mode === "warning" ? "[Nook Warning] " : "[Nook] ") + (subj || L("(subject)", "(বিষয়)"));
    $("#adm-msg-preview-body").textContent = $("#adm-msg-body").value.trim() || L("(message)", "(বার্তা)");
  };
  root.querySelectorAll('input[name="adm-msg-mode"]').forEach((r) => r.addEventListener("change", () => {
    $("#adm-msg-strike").checked = r.value === "warning" && r.checked;
    preview();
  }));
  $("#adm-msg-template").addEventListener("change", (e) => {
    const found = (MSG_TEMPLATES[kind] || []).find(([k]) => k === e.target.value);
    if (found) {
      const [subj, text] = found[1]();
      $("#adm-msg-subject").value = subj;
      $("#adm-msg-body").value = text;
    }
    preview();
  });
  ["#adm-msg-subject", "#adm-msg-body"].forEach((sel) =>
    $(sel).addEventListener("input", preview));
  preview();
  $("#adm-msg-send").addEventListener("click", async () => {
    const mode = root.querySelector('input[name="adm-msg-mode"]:checked').value;
    const subject = $("#adm-msg-subject").value.trim();
    const text = $("#adm-msg-body").value.trim();
    const channels = [
      ...($("#adm-msg-email").checked ? ["email"] : []),
      ...($("#adm-msg-inapp").checked ? ["in_app"] : []),
    ];
    const errEl = $("#adm-msg-error");
    const fail = (msg, focusSel) => {
      errEl.textContent = msg; errEl.hidden = false;
      if (focusSel) $(focusSel).focus();
    };
    errEl.hidden = true;
    if (subject.length < 3) return fail(L("Subject is required (min 3 characters).", "বিষয় আবশ্যক (কমপক্ষে ৩ অক্ষর)।"), "#adm-msg-subject");
    if (text.length < 3) return fail(L("Message is required.", "বার্তা আবশ্যক।"), "#adm-msg-body");
    if (!channels.length) return fail(L("Choose Email and/or In-app notification.", "ইমেইল এবং/অথবা অ্যাপে নোটিফিকেশন বেছে নিন।"));
    const ok = await confirmDialog({
      title: mode === "warning"
        ? L("Send this warning?", "এই সতর্কবার্তা পাঠাবেন?")
        : L("Send this message?", "এই বার্তা পাঠাবেন?"),
      body: `${subject}\n\n${text}`,
      confirmLabel: L("Send", "পাঠান"),
      danger: mode === "warning",
    });
    if (!ok) return;
    const btn = $("#adm-msg-send");
    btn.disabled = true;
    try {
      const res = await api(`/api/v1/admin/${kind}/${encodeURIComponent(item.id)}/message`, {
        method: "POST",
        body: { mode, subject, body: text, channels, record_strike: $("#adm-msg-strike").checked },
      });
      const parts = [];
      if (res.email_requested) parts.push(res.email_sent
        ? L("Email sent", "ইমেইল পাঠানো হয়েছে")
        : L(`Email FAILED (${res.email_error || "unknown"})`, `ইমেইল ব্যর্থ (${res.email_error || "unknown"})`));
      if (res.notification_created) parts.push(L("In-app notification created", "অ্যাপে নোটিফিকেশন তৈরি হয়েছে"));
      if (res.strike_recorded) parts.push(L("Strike recorded", "স্ট্রাইক রেকর্ড হয়েছে"));
      toast(parts.join(" · ") || L("Nothing delivered.", "কিছুই পৌঁছায়নি।"),
        res.delivered && (!res.email_requested || res.email_sent) ? "success" : "error");
      if (refresh) refresh();
    } catch (err) {
      fail(err?.message || L("The server refused this action.", "সার্ভার এই কাজটি প্রত্যাখ্যান করেছে।"));
    } finally { btn.disabled = false; }
  });
}

const userStatusOptions = [
  ["active", "Active", "সক্রিয়"], ["suspended", "Suspended", "স্থগিত"],
];
function userDetail(u) {
  const orders = pick(u, ["orders", "recent_orders"], []);
  return `${kvHtml([
    [L("Name", "নাম"), esc(u.name || "—")],
    [L("Email", "ইমেইল"), esc(u.email || "—")],
    [L("Phone", "ফোন"), esc(u.phone || "—")],
    [L("Role", "ভূমিকা"), badge(u.role || "buyer")],
    [L("Status", "অবস্থা"), badge(u.status || "active")],
    [L("User ID", "ব্যবহারকারী আইডি"), esc(maskId(u.id))],
    [L("Joined", "যোগ দিয়েছেন"), fmtDate(u.created_at)],
    [L("Orders", "অর্ডার"), u.order_count !== undefined ? fmtNum(u.order_count) : undefined],
    [L("Total spent", "মোট খরচ"), u.total_spent !== undefined ? fmtTk(u.total_spent) : undefined],
    [L("Last active", "শেষ সক্রিয়"), u.last_active_at ? fmtDate(u.last_active_at) : undefined],
    [L("COD cancelled orders", "COD বাতিল অর্ডার"), u.cod_cancelled_orders !== undefined ? fmtNum(u.cod_cancelled_orders) : undefined],
    [L("Suspended at", "স্থগিত হয়েছে"), u.suspended_at ? fmtDate(u.suspended_at) : undefined],
    [L("Suspension reason", "স্থগিতের কারণ"), u.suspension_reason ? esc(u.suspension_reason) : undefined],
  ])}
  ${Array.isArray(orders) && orders.length ? `<div><h3 class="adm-panel-title" style="margin-bottom:8px">${L("Recent orders", "সাম্প্রতিক অর্ডার")}</h3>
    <div class="adm-table-wrap"><table class="adm-table" style="min-width:0"><tbody>
    ${orders.slice(0, 8).map((o) => `<tr><td class="adm-cell-main">${esc(pick(o, ["id", "order_id", "code"], "—"))}</td>
      <td>${badge(pick(o, ["status"], "—"))}</td>
      <td class="adm-num">${pick(o, ["total", "amount"]) !== undefined ? fmtTk(pick(o, ["total", "amount"])) : "—"}</td>
      <td class="adm-muted">${fmtDate(pick(o, ["created_at", "date"]))}</td></tr>`).join("")}
    </tbody></table></div>
    <p style="margin-top:10px"><a class="adm-panel-link" href="#/orders/all?q=${encodeURIComponent(u.email || u.id || "")}">${L("View all orders", "সব অর্ডার দেখুন")} ${icon("arrow", 14)}</a></p></div>` : ""}`;
}

/* ---- Buyer Management all-out (2026-12-25) ----
   Merge: TS1 Table Standard 1 basic structure + user avatar,
   TS3 Table Standard 3 without dividers (detail/history tables),
   TS4 Table Standard 4 striped (dense order/history rows),
   TB1 Table Basic 1 card framing. Colour Nook orange-white only. */
function buyerAvatar(u, size = 36) {
  if (u.avatar_url) return `<img class="adm-buyer-avatar" width="${size}" height="${size}" src="${esc(u.avatar_url)}" alt="" loading="lazy" onerror="this.outerHTML='<span class=\\'adm-avatar\\' aria-hidden=\\'true\\'>${esc(initials(u.name, u.email))}</span>'">`;
  return `<span class="adm-avatar" aria-hidden="true">${esc(initials(u.name, u.email))}</span>`;
}
function buyerPersonCell(u) {
  return `<div class="adm-person">${buyerAvatar(u)}
    <span style="min-width:0"><span class="adm-cell-main">${esc(u.name || "—")}</span>
    <span class="adm-cell-sub" style="display:block">${esc(u.email || "")}</span>
    ${u.cod_advance_required ? `<span class="adm-chip">${L("COD advance required", "COD অগ্রিম আবশ্যক")}</span>` : ""}</span></div>`;
}
const BUYER_COLS = [
  { key: "buyer", label: () => L("Buyer", "ক্রেতা"), sort: "name", always: true },
  { key: "phone", label: () => L("Phone", "ফোন") },
  { key: "orders", label: () => L("Orders", "অর্ডার"), num: true, sort: "orders" },
  { key: "delivered", label: () => L("Delivered", "ডেলিভারি"), num: true, sort: "delivered" },
  { key: "cod", label: () => L("COD cancelled", "COD বাতিল"), num: true, sort: "cod_cancelled" },
  { key: "spent", label: () => L("Total spent", "মোট খরচ"), num: true, sort: "spent" },
  { key: "status", label: () => L("Status", "অবস্থা") },
  { key: "joined", label: () => L("Joined", "যোগ দিয়েছেন"), sort: "joined" },
  { key: "last", label: () => L("Last order", "শেষ অর্ডার"), sort: "last_order", hideDefault: true },
  { key: "disputes", label: () => L("Disputes", "বিরোধ"), num: true, hideDefault: true },
  { key: "strikes", label: () => L("Strikes", "স্ট্রাইক"), num: true, hideDefault: true },
];
function buyerCell(u, key) {
  switch (key) {
    case "buyer": return buyerPersonCell(u);
    case "phone": return esc(u.phone || "—");
    case "orders": return fmtNum(u.order_count || 0);
    case "delivered": return fmtNum(u.delivered_count || 0);
    case "cod": return (u.cod_cancelled_orders || 0) > 0
      ? `<span class="adm-strong" style="color:var(--error)">${fmtNum(u.cod_cancelled_orders)}</span>` : "0";
    case "spent": return fmtTk(u.total_spent || 0);
    case "status": return `${badge(u.status || "active")}${u.suspension_reason ? `<span class="adm-cell-sub" style="display:block">${esc(u.suspension_reason)}</span>` : ""}`;
    case "joined": return `<span class="adm-muted">${fmtDate(u.created_at)}</span>`;
    case "last": return `<span class="adm-muted">${u.last_order_at ? fmtDate(u.last_order_at) : "—"}</span>`;
    case "disputes": return fmtNum(u.dispute_count || 0);
    case "strikes": return fmtNum((u.strike_count || 0) + (u.chat_strike_count || 0));
    default: return "—";
  }
}
function historyTable(title, head, rows, emptyMsg, striped) {
  return `<section class="adm-history"><h3 class="adm-panel-title">${esc(title)}</h3>
    ${rows.length ? `<div class="adm-table-wrap"><table class="adm-table adm-table-ts3${striped ? " adm-table-ts4" : ""}" style="min-width:0">
      ${head ? `<thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead>` : ""}
      <tbody>${rows.join("")}</tbody></table></div>`
    : `<p class="adm-muted adm-small" style="margin:0">${esc(emptyMsg)}</p>`}</section>`;
}
function buyerHeadHtml(u) {
  return `<div class="adm-buyer-head">${buyerAvatar(u, 52)}
      <div style="min-width:0"><div class="adm-cell-main" style="font-size:16px">${esc(u.name || "—")}</div>
      <div class="adm-cell-sub">${esc(u.email || "")}${u.phone ? ` · ${esc(u.phone)}` : ""}</div>
      <div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap">${badge(u.status || "active")}${badge(u.role || "buyer")}
      ${u.cod_advance_required ? `<span class="adm-chip">${L("COD advance required", "COD অগ্রিম আবশ্যক")}</span>` : ""}</div></div></div>`;
}
function buyerStatsHtml(u) {
  const act = u.activity || {};
  return `<div class="adm-buyer-stats" role="list" aria-label="${L("Buyer summary", "ক্রেতার সারসংক্ষেপ")}">
      ${[[L("Orders", "অর্ডার"), fmtNum(u.order_count || 0)],
         [L("Delivered", "ডেলিভারি"), fmtNum(u.delivered_count || 0)],
         [L("Cancelled", "বাতিল"), fmtNum(u.cancelled_count || 0)],
         [L("COD cancelled", "COD বাতিল"), fmtNum(u.cod_cancelled_orders || 0)],
         [L("Total spent", "মোট খরচ"), fmtTk(u.total_spent || 0)],
         [L("Avg order", "গড় অর্ডার"), fmtTk(u.avg_order_value || 0)],
         [L("Disputes", "বিরোধ"), fmtNum(u.dispute_count || 0)],
         [L("Wishlist / Cart", "উইশলিস্ট / কার্ট"), `${fmtNum(act.wishlist_items || 0)} / ${fmtNum(act.cart_items || 0)}`]]
        .map(([k, v]) => `<div role="listitem"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join("")}
    </div>`;
}
function buyerOverviewHtml(u) {
  const byStatus = u.orders_by_status || {};
  const act = u.activity || {};
  return `${kvHtml([
      [L("User ID", "ব্যবহারকারী আইডি"), esc(maskId(u.id))],
      [L("Joined", "যোগ দিয়েছেন"), fmtDate(u.created_at)],
      [L("Last order", "শেষ অর্ডার"), u.last_order_at ? fmtDate(u.last_order_at) : "—"],
      [L("Chat threads", "চ্যাট থ্রেড"), fmtNum(act.chat_threads || 0)],
      [L("Reviews", "রিভিউ"), fmtNum(act.reviews || 0)],
      [L("Admin note", "অ্যাডমিন নোট"), u.admin_note ? esc(u.admin_note) : undefined],
      [L("Suspended at", "স্থগিত হয়েছে"), u.suspended_at ? fmtDate(u.suspended_at) : undefined],
      [L("Suspension reason", "স্থগিতের কারণ"), u.suspension_reason ? esc(u.suspension_reason) : undefined],
    ])}
    ${Object.keys(byStatus).length ? historyTable(L("Orders by status", "অবস্থা অনুযায়ী অর্ডার"),
      [L("Status", "অবস্থা"), L("Count", "সংখ্যা"), L("Amount", "পরিমাণ")],
      Object.entries(byStatus).map(([st, v]) => `<tr><td>${badge(st)}</td><td class="adm-num">${fmtNum(v.count)}</td><td class="adm-num">${fmtTk(v.amount)}</td></tr>`),
      "", false) : ""}
    ${u.affiliate ? kvHtml([
      [L("Affiliate code", "অ্যাফিলিয়েট কোড"), esc(u.affiliate.code || "—")],
      [L("Affiliate status", "অ্যাফিলিয়েট অবস্থা"), badge(u.affiliate.status || "pending")],
      [L("Affiliate orders", "অ্যাফিলিয়েট অর্ডার"), fmtNum(u.affiliate.orders || 0)],
    ]) : ""}
    ${u.store ? kvHtml([
      [L("Store", "স্টোর"), esc(u.store.name || "—")],
      [L("Store status", "স্টোরের অবস্থা"), badge(u.store.status || "pending")],
      ["KYC", badge(u.store.kyc_status || "pending")],
    ]) : ""}`;
}
function buyerOrdersHtml(u) {
  const orders = Array.isArray(u.recent_orders) ? u.recent_orders : [];
  return `${historyTable(L("Order history", "অর্ডারের ইতিহাস"),
      [L("Order", "অর্ডার"), L("Status", "অবস্থা"), L("Total", "মোট"), L("Date", "তারিখ")],
      orders.map((o) => `<tr><td class="adm-cell-main">${esc(pick(o, ["order_number", "id"], "—"))}</td>
        <td>${badge(o.status || "—")}</td><td class="adm-num">${fmtTk(o.total || 0)}</td>
        <td class="adm-muted">${fmtDate(pick(o, ["placed_at", "created_at"]))}</td></tr>`),
      L("No orders yet.", "এখনো কোনো অর্ডার নেই।"), true)}
    <p style="margin:0"><a class="adm-panel-link" href="#/orders/all?q=${encodeURIComponent(u.email || u.id || "")}">${L("View all orders", "সব অর্ডার দেখুন")} ${icon("arrow", 14)}</a></p>`;
}
function buyerAddressesHtml(u) {
  return historyTable(L("Saved addresses", "সংরক্ষিত ঠিকানা"), null,
      (u.addresses || []).map((a) => `<tr><td><span class="adm-cell-main">${esc(a.recipient)}</span>
        <span class="adm-cell-sub" style="display:block">${esc(a.address_line)}, ${esc(a.city)}${a.phone ? ` · ${esc(a.phone)}` : ""}</span></td>
        <td>${a.is_default ? badge("active") : ""}</td></tr>`),
      L("No saved addresses.", "কোনো সংরক্ষিত ঠিকানা নেই।"), false);
}
function buyerDisputesHtml(u) {
  return historyTable(L("Disputes / returns", "বিরোধ / ফেরত"),
      [L("Order", "অর্ডার"), L("Type", "ধরন"), L("Status", "অবস্থা"), L("Date", "তারিখ")],
      (u.disputes || []).map((d) => `<tr><td class="adm-cell-main">${esc(d.order_number || maskId(d.order_id))}</td>
        <td>${esc(d.type)}</td><td>${badge(d.status)}</td><td class="adm-muted">${fmtDate(d.created_at)}</td></tr>`),
      L("No disputes recorded.", "কোনো বিরোধ রেকর্ড হয়নি।"), true);
}
function buyerStrikesHtml(u) {
  return historyTable(L("Strikes & chat strikes", "স্ট্রাইক ও চ্যাট স্ট্রাইক"), null,
      [...(u.strikes || []).map((st) => `<tr><td>${badge(st.action)}</td><td>${esc(st.reason)}</td><td class="adm-muted">${fmtDate(st.created_at)}</td></tr>`),
       ...(u.chat_strikes || []).map((st) => `<tr><td>${badge(st.status)}</td><td>${esc(st.category)}</td><td class="adm-muted">${fmtDate(st.issued_at)}</td></tr>`)],
      L("No strikes recorded.", "কোনো স্ট্রাইক রেকর্ড হয়নি।"), false);
}
function buyerAuditHtml(u) {
  return historyTable(L("Admin audit trail", "অ্যাডমিন অডিট ইতিহাস"), null,
      (u.audit_trail || []).map((a) => `<tr><td class="adm-cell-main">${esc(a.action)}</td>
        <td>${esc(a.reason || "")}<span class="adm-cell-sub" style="display:block">${esc(a.actor_email || "")}</span></td>
        <td class="adm-muted">${fmtDate(a.created_at)}</td></tr>`),
      L("No admin actions recorded for this buyer.", "এই ক্রেতার জন্য কোনো অ্যাডমিন কাজ রেকর্ড হয়নি।"), true);
}
function buyerHistoryHtml(u) {
  return buyerHeadHtml(u) + buyerStatsHtml(u) + buyerOverviewHtml(u) + buyerOrdersHtml(u)
    + buyerAddressesHtml(u) + buyerDisputesHtml(u) + buyerStrikesHtml(u) + buyerAuditHtml(u);
}
function buyerPowerPanel(u) {
  return `<div class="adm-buyer-power">
    <h3 class="adm-panel-title">${L("Admin powers", "অ্যাডমিন ক্ষমতা")}</h3>
    <div class="adm-field">
      <label class="adm-label" for="adm-power-reason">${L("Reason", "কারণ")} <span class="adm-req">*</span>
        <span class="adm-help">(${L("audit-logged with every action", "প্রতিটি কাজের সাথে অডিট হবে")})</span></label>
      <input class="adm-input" id="adm-power-reason" maxlength="500" placeholder="${L("Why is this action being taken?", "কেন এই পদক্ষেপ নেওয়া হচ্ছে?")}">
      <p class="adm-field-error" id="adm-power-error" hidden></p>
    </div>
    <div class="adm-actions-row">
      <button type="button" class="adm-btn adm-btn-danger adm-btn-sm" data-power="force_logout">${L("Force logout", "জোরপূর্বক লগআউট")}</button>
      <button type="button" class="adm-btn adm-btn-secondary adm-btn-sm" data-power="cod_advance" aria-pressed="${!!u.cod_advance_required}">
        ${u.cod_advance_required ? L("Remove COD advance flag", "COD অগ্রিম ফ্ল্যাগ সরান") : L("Require COD advance", "COD অগ্রিম বাধ্যতামূলক করুন")}</button>
    </div>
    <div class="adm-field">
      <label class="adm-label" for="adm-admin-note">${L("Private admin note", "গোপন অ্যাডমিন নোট")}</label>
      <textarea class="adm-textarea" id="adm-admin-note" maxlength="1000" placeholder="${L("Only admins see this", "শুধু অ্যাডমিনরা দেখবেন")}">${esc(u.admin_note || "")}</textarea>
    </div>
    <div class="adm-actions-row">
      <button type="button" class="adm-btn adm-btn-primary adm-btn-sm" data-power="admin_note">${L("Save note", "নোট সংরক্ষণ")}</button>
    </div>
    <p class="adm-muted adm-small" style="margin:0">${L("Password reset stays buyer-initiated from the login page; admins never see or mint reset tokens.", "পাসওয়ার্ড রিসেট লগইন পেজ থেকে ক্রেতাই শুরু করেন; অ্যাডমিন কখনো রিসেট টোকেন দেখেন বা বানান না।")}</p>
  </div>`;
}
function wireBuyerPower(body, u, refresh) {
  body.querySelectorAll("[data-power]").forEach((btn) => btn.addEventListener("click", async () => {
    const action = btn.dataset.power;
    const reason = body.querySelector("#adm-power-reason").value.trim();
    const errEl = body.querySelector("#adm-power-error");
    if (!reason) {
      errEl.textContent = L("A reason is required.", "কারণ দেওয়া আবশ্যক।");
      errEl.hidden = false;
      body.querySelector("#adm-power-reason").focus();
      return;
    }
    const titles = {
      force_logout: [L("Force logout this buyer?", "এই ক্রেতাকে জোরপূর্বক লগআউট করবেন?"), L("Force logout", "জোরপূর্বক লগআউট"), true],
      cod_advance: [L("Change COD advance flag?", "COD অগ্রিম ফ্ল্যাগ বদলাবেন?"), L("Confirm", "নিশ্চিত করুন"), false],
      admin_note: [L("Save admin note?", "অ্যাডমিন নোট সংরক্ষণ করবেন?"), L("Save note", "নোট সংরক্ষণ"), false],
    };
    const [title, confirmLabel, danger] = titles[action];
    if (!(await confirmDialog({ title, body: reason, confirmLabel, danger }))) return;
    btn.disabled = true;
    try {
      const payload = { action, reason };
      if (action === "cod_advance") payload.value = !u.cod_advance_required;
      if (action === "admin_note") payload.note = body.querySelector("#adm-admin-note").value.trim();
      await api(`/api/v1/admin/users/${encodeURIComponent(u.id)}/power`, { method: "PATCH", body: payload });
      toast(L("Done. Action audit-logged.", "সম্পন্ন। কাজটি অডিট হয়েছে।"), "success");
      closeDrawer();
      if (refresh) refresh();
    } catch (err) {
      btn.disabled = false;
      errEl.textContent = err?.message || L("The server refused this action.", "সার্ভার এই কাজটি প্রত্যাখ্যান করেছে।");
      errEl.hidden = false;
    }
  }));
}
/* Buyer detail: dedicated PAGE with tabs (Mahin 2026-12-25:
   "instead of the bar use page or tab" — no right-side drawer). */
async function buyerDetailPage(container, params) {
  const id = params.get("id") || "";
  const TABS = [
    ["overview", L("Overview", "সারসংক্ষেপ")],
    ["orders", L("Orders", "অর্ডার")],
    ["addresses", L("Addresses", "ঠিকানা")],
    ["disputes", L("Disputes", "বিরোধ")],
    ["strikes", L("Strikes", "স্ট্রাইক")],
    ["audit", L("Audit", "অডিট")],
    ["powers", L("Admin powers", "অ্যাডমিন ক্ষমতা")],
  ];
  let active = TABS.some(([k]) => k === params.get("tab")) ? params.get("tab") : "overview";
  const backHtml = `<a class="adm-panel-link adm-buyer-back" href="#/users/buyers">← ${L("Back to Buyer Management", "ক্রেতা ব্যবস্থাপনায় ফিরুন")}</a>`;
  container.innerHTML = `<div class="adm-page"><div class="adm-breadcrumb">
    ${esc(L("User Management", "ব্যবহারকারী ব্যবস্থাপনা"))} / <a href="#/users/buyers">${esc(L("Buyer Management", "ক্রেতা ব্যবস্থাপনা"))}</a></div>
    ${backHtml}<div class="adm-panel adm-buyers-card"><div class="adm-panel-body">${skeleton()}</div></div></div>`;
  let u;
  try { u = await api(`/api/v1/admin/users/${encodeURIComponent(id)}`); }
  catch (err) {
    container.innerHTML = `<div class="adm-page">${backHtml}
      <div class="adm-panel"><div class="adm-panel-body" id="adm-buyer-err"></div></div></div>`;
    container.querySelector("#adm-buyer-err").innerHTML =
      errorState(err, () => buyerDetailPage(container, params));
    return;
  }
  const paint = () => {
    const panels = {
      overview: buyerOverviewHtml(u),
      orders: buyerOrdersHtml(u),
      addresses: buyerAddressesHtml(u),
      disputes: buyerDisputesHtml(u),
      strikes: buyerStrikesHtml(u),
      audit: buyerAuditHtml(u),
      powers: buyerPowerPanel(u) + adminMessagePanel("users", u) + suspensionPanel("users", u),
    };
    container.innerHTML = `<div class="adm-page adm-buyer-page">
      <nav class="adm-breadcrumb" aria-label="${L("Breadcrumb", "ব্রেডক্রাম্ব")}">
        ${esc(L("User Management", "ব্যবহারকারী ব্যবস্থাপনা"))} /
        <a href="#/users/buyers">${esc(L("Buyer Management", "ক্রেতা ব্যবস্থাপনা"))}</a> /
        <span aria-current="page">${esc(u.name || u.email || L("Buyer", "ক্রেতা"))}</span></nav>
      ${backHtml}
      <div class="adm-panel adm-buyers-card"><div class="adm-panel-body adm-buyer-page-body">
        ${buyerHeadHtml(u)}
        ${buyerStatsHtml(u)}
        <div class="adm-tabs adm-buyer-tabs" role="tablist" aria-label="${L("Buyer detail sections", "ক্রেতার বিস্তারিত বিভাগ")}">
          ${TABS.map(([k, label]) => `<button type="button" role="tab" id="adm-buyer-tab-${k}"
            aria-selected="${k === active}" aria-controls="adm-buyer-panel-${k}"
            tabindex="${k === active ? "0" : "-1"}"
            class="adm-tab ${k === active ? "is-active" : ""}" data-buyer-tab="${k}">${esc(label)}</button>`).join("")}
        </div>
        ${TABS.map(([k]) => `<section role="tabpanel" id="adm-buyer-panel-${k}"
            aria-labelledby="adm-buyer-tab-${k}" tabindex="0"
            class="adm-buyer-tabpanel" ${k === active ? "" : "hidden"}>${panels[k]}</section>`).join("")}
      </div></div></div>`;
    const refresh = async () => {
      try { u = await api(`/api/v1/admin/users/${encodeURIComponent(id)}`); } catch { /* keep shown data */ }
      paint();
    };
    wireBuyerPower(container, u, refresh);
    wireAdminMessage(container, "users", u, refresh);
    wireSuspension(container, "users", u, refresh);
    const tabBtns = [...container.querySelectorAll("[data-buyer-tab]")];
    const select = (btn, focus) => {
      active = btn.dataset.buyerTab;
      tabBtns.forEach((b) => {
        const on = b === btn;
        b.classList.toggle("is-active", on);
        b.setAttribute("aria-selected", String(on));
        b.tabIndex = on ? 0 : -1;
        container.querySelector(`#adm-buyer-panel-${b.dataset.buyerTab}`).hidden = !on;
      });
      history.replaceState(null, "", `#/users/buyers/${encodeURIComponent(id)}?tab=${active}`);
      if (focus) btn.focus();
    };
    tabBtns.forEach((btn, i) => {
      btn.addEventListener("click", () => select(btn, false));
      btn.addEventListener("keydown", (e) => {
        let j = null;
        if (e.key === "ArrowRight") j = (i + 1) % tabBtns.length;
        else if (e.key === "ArrowLeft") j = (i - 1 + tabBtns.length) % tabBtns.length;
        else if (e.key === "Home") j = 0;
        else if (e.key === "End") j = tabBtns.length - 1;
        if (j !== null) { e.preventDefault(); select(tabBtns[j], true); }
      });
    });
  };
  paint();
}
function buyersView(container, params) {
  let page = Math.max(1, Number(params.get("page")) || 1);
  let q = params.get("q") || "";
  let tab = params.get("status") || "";
  let sort = "joined"; let dir = "desc";
  let perPage = 20;
  const visible = new Set(BUYER_COLS.filter((c) => !c.hideDefault).map((c) => c.key));
  const selected = new Map();
  const paint = async () => {
    container.innerHTML = `<div class="adm-page">${pageHeader({
      title: L("Buyer Management", "ক্রেতা ব্যবস্থাপনা"),
      subtitle: L("Every buyer, full history, admin powers — one table.", "প্রতিটি ক্রেতা, পূর্ণ ইতিহাস, অ্যাডমিন ক্ষমতা — এক টেবিলে।"),
    })}
    <div class="adm-panel adm-buyers-card"><div class="adm-panel-body" style="display:grid;gap:14px">
      <div class="adm-tabs" role="tablist" aria-label="${L("Buyer status", "ক্রেতার অবস্থা")}">
        ${[["", L("All", "সব")], ["active", L("Active", "সক্রিয়")], ["suspended", L("Suspended", "স্থগিত")]]
          .map(([v, label]) => `<button type="button" role="tab" aria-selected="${v === tab}" class="adm-tab ${v === tab ? "is-active" : ""}" data-tab="${v}">${esc(label)}</button>`).join("")}
      </div>
      <div class="adm-filterbar">
        <div class="adm-search">${icon("search", 17)}
          <input class="adm-input" type="search" id="adm-buyers-q" value="${esc(q)}"
            placeholder="${L("Search by name, email or phone…", "নাম, ইমেইল বা ফোন দিয়ে খুঁজুন…")}" aria-label="${L("Search buyers", "ক্রেতা খুঁজুন")}"></div>
        <details class="adm-colmenu">
          <summary class="adm-btn adm-btn-secondary adm-btn-sm" aria-label="${L("Choose columns", "কলাম বেছে নিন")}">${L("Columns", "কলাম")}</summary>
          <div class="adm-colmenu-list" role="group" aria-label="${L("Visible columns", "দৃশ্যমান কলাম")}">
            ${BUYER_COLS.filter((c) => !c.always).map((c) => `<label class="adm-check">
              <input type="checkbox" data-col="${c.key}" ${visible.has(c.key) ? "checked" : ""}> ${esc(c.label())}</label>`).join("")}
          </div>
        </details>
        <button type="button" class="adm-btn adm-btn-secondary adm-btn-sm" id="adm-buyers-export" ${selected.size ? "" : "disabled"}>
          ${L(`Export CSV (${fmtNum(selected.size)})`, `CSV রপ্তানি (${fmtNum(selected.size)})`)}</button>
        <label class="adm-small adm-muted">${L("Rows", "সারি")}
          <select class="adm-select" id="adm-buyers-perpage" aria-label="${L("Rows per page", "প্রতি পৃষ্ঠায় সারি")}" style="width:auto;min-height:34px">
            ${[10, 20, 50, 100].map((n) => `<option value="${n}" ${n === perPage ? "selected" : ""}>${fmtNum(n)}</option>`).join("")}
          </select></label>
      </div>
      <div id="adm-buyers-body">${skeleton()}</div>
    </div></div></div>`;
    const input = container.querySelector("#adm-buyers-q");
    input.addEventListener("input", debounce(() => { q = input.value.trim(); page = 1; paint(); }, 350));
    if (q) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
    container.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click", () => { tab = b.dataset.tab; page = 1; paint(); }));
    container.querySelectorAll("[data-col]").forEach((cb) => cb.addEventListener("change", () => {
      if (cb.checked) visible.add(cb.dataset.col); else visible.delete(cb.dataset.col);
      paint();
    }));
    container.querySelector("#adm-buyers-perpage").addEventListener("change", (e) => { perPage = Number(e.target.value); page = 1; paint(); });
    container.querySelector("#adm-buyers-export").addEventListener("click", () => {
      const rows = [["name", "email", "phone", "orders", "delivered", "cod_cancelled", "total_spent", "status", "joined"],
        ...[...selected.values()].map((u) => [u.name || "", u.email || "", u.phone || "", u.order_count || 0,
          u.delivered_count || 0, u.cod_cancelled_orders || 0, u.total_spent || 0, u.status || "", u.created_at || ""])];
      const csv = rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob(["\ufeff" + csv], { type: "text/csv" }));
      a.download = "nook-buyers.csv";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    });
    const bodyEl = container.querySelector("#adm-buyers-body");
    const qs = new URLSearchParams({ page, per_page: perPage, role: "buyer", sort, dir,
      ...(q ? { q } : {}), ...(tab ? { status: tab } : {}) });
    let res;
    try { res = await api(`/api/v1/admin/users?${qs}`); }
    catch (err) { bodyEl.innerHTML = errorState(err, paint); return; }
    const { items, total } = asList(res, ["items", "users", "data", "results"]);
    if (!items.length) {
      bodyEl.innerHTML = emptyState(q || tab
        ? L("No buyers match these filters.", "এই ফিল্টারে কোনো ক্রেতা মেলেনি।")
        : L("No buyers yet.", "এখনো কোনো ক্রেতা নেই।"));
      return;
    }
    const cols = BUYER_COLS.filter((c) => visible.has(c.key));
    const allSelected = items.every((u) => selected.has(u.id));
    bodyEl.innerHTML = `<div class="adm-table-wrap adm-buyers-wrap"><table class="adm-table adm-table-ts1">
      <caption class="adm-sr-only">${L("Buyers", "ক্রেতা")}</caption>
      <thead><tr>
        <th scope="col" class="adm-buyers-check"><input type="checkbox" id="adm-buyers-all" ${allSelected ? "checked" : ""}
          aria-label="${L("Select all buyers on this page", "এই পৃষ্ঠার সব ক্রেতা বেছে নিন")}"></th>
        ${cols.map((c) => `<th scope="col" class="${c.num ? "adm-num" : ""}" ${c.sort && sort === c.sort ? `aria-sort="${dir === "asc" ? "ascending" : "descending"}"` : ""}>
          ${c.sort ? `<button type="button" class="adm-sort-btn" data-sort="${c.sort}"
            aria-label="${L(`Sort by ${c.label()}`, `${c.label()} অনুযায়ী সাজান`)}">${esc(c.label())}${sort === c.sort ? (dir === "asc" ? " ↑" : " ↓") : ""}</button>`
          : esc(c.label())}</th>`).join("")}
        <th scope="col"><span class="adm-sr-only">${L("Actions", "কাজ")}</span></th>
      </tr></thead>
      <tbody>${items.map((u) => `
        <tr class="adm-row-link ${selected.has(u.id) ? "is-selected" : ""}" data-buyer="${esc(u.id)}">
          <td class="adm-buyers-check"><input type="checkbox" data-select="${esc(u.id)}" ${selected.has(u.id) ? "checked" : ""}
            aria-label="${esc(L(`Select ${u.name || u.email}`, `${u.name || u.email} বেছে নিন`))}"></td>
          ${cols.map((c) => `<td class="${c.num ? "adm-num" : ""}">${buyerCell(u, c.key)}</td>`).join("")}
          <td><button type="button" class="adm-btn adm-btn-secondary adm-btn-sm" data-open="${esc(u.id)}">${L("History", "ইতিহাস")}</button></td>
        </tr>
`).join("")}
      </tbody></table></div>
      ${pagination({ page, perPage, total, onPage: (p) => { page = p; paint(); } })}`;
    const byId = new Map(items.map((u) => [u.id, u]));
    bodyEl.querySelectorAll("[data-sort]").forEach((b) => b.addEventListener("click", () => {
      if (sort === b.dataset.sort) dir = dir === "asc" ? "desc" : "asc";
      else { sort = b.dataset.sort; dir = "desc"; }
      page = 1; paint();
    }));
    bodyEl.querySelector("#adm-buyers-all")?.addEventListener("change", (e) => {
      items.forEach((u) => { if (e.target.checked) selected.set(u.id, u); else selected.delete(u.id); });
      paint();
    });
    bodyEl.querySelectorAll("[data-select]").forEach((cb) => cb.addEventListener("change", () => {
      const u = byId.get(cb.dataset.select);
      if (cb.checked) selected.set(u.id, u); else selected.delete(u.id);
      paint();
    }));
    bodyEl.querySelectorAll("[data-open]").forEach((b) => b.addEventListener("click", (e) => {
      e.stopPropagation();
      navigate(`users/buyers/${encodeURIComponent(b.dataset.open)}`);
    }));
    bodyEl.querySelectorAll("tr[data-buyer]").forEach((tr) => {
      tr.addEventListener("click", (e) => {
        if (e.target.closest("button,input,a,select")) return;
        navigate(`users/buyers/${encodeURIComponent(tr.dataset.buyer)}`);
      });
    });
  };
  return paint();
}
registry.set("users/buyers", buyersView);
registry.set("users/buyers/detail", buyerDetailPage);

registry.set("users/sellers", listView({
  title: L("Seller Management", "বিক্রেতা ব্যবস্থাপনা"),
  subtitle: L("Stores, owners, KYC state and selling activity.", "স্টোর, মালিক, KYC অবস্থা ও বিক্রির কার্যকলাপ।"),
  endpoint: "/api/v1/admin/stores",
  searchPlaceholder: L("Search by store, owner or email…", "স্টোর, মালিক বা ইমেইল দিয়ে খুঁজুন…"),
  statusOptions: [
    ["active", "Active", "সক্রিয়"], ["pending", "Pending", "অপেক্ষমাণ"], ["suspended", "Suspended", "স্থগিত"],
  ],
  columns: [
    { label: L("Store", "স্টোর") }, { label: L("Owner", "মালিক") },
    { label: L("Products", "পণ্য"), num: true }, { label: L("Orders", "অর্ডার"), num: true },
    { label: "KYC" }, { label: L("Status", "অবস্থা") },
  ],
  rowHtml: (s) => `<td>${personCell(pick(s, ["name", "store_name"]), pick(s, ["slug", "store_slug"]))}</td>
    <td><span class="adm-cell-main">${esc(pick(s, ["owner_name"], "—"))}</span>
      <span class="adm-cell-sub" style="display:block">${esc(pick(s, ["owner_email", "email"], ""))}</span></td>
    <td class="adm-num">${pick(s, ["product_count", "products"]) !== undefined ? fmtNum(pick(s, ["product_count", "products"])) : "—"}</td>
    <td class="adm-num">${pick(s, ["order_count", "orders"]) !== undefined ? fmtNum(pick(s, ["order_count", "orders"])) : "—"}</td>
    <td>${badge(pick(s, ["kyc_status"], s.kyc?.status) || "pending")}</td>
    <td>${badge(s.status || "active")}${s.suspension_reason ? `<span class="adm-cell-sub" style="display:block">${esc(s.suspension_reason)}</span>` : ""}</td>`,
  onRow: async (s, refresh) => {
    const body = await detailDrawer(pick(s, ["name", "store_name"], L("Store", "স্টোর")),
    s.id ? `/api/v1/admin/stores/${encodeURIComponent(s.id)}` : null, s, (d) => `${kvHtml([
      [L("Store", "স্টোর"), esc(pick(d, ["name", "store_name"], "—"))],
      [L("Slug", "স্লাগ"), esc(pick(d, ["slug", "store_slug"], "—"))],
      [L("Owner", "মালিক"), esc(pick(d, ["owner_name"], "—"))],
      [L("Owner email", "মালিকের ইমেইল"), esc(pick(d, ["owner_email", "email"], "—"))],
      [L("Store ID", "স্টোর আইডি"), esc(maskId(d.id))],
      [L("Status", "অবস্থা"), badge(d.status || "active")],
      ["KYC", badge(pick(d, ["kyc_status"], d.kyc?.status) || "pending")],
      [L("Products", "পণ্য"), pick(d, ["product_count", "products"]) !== undefined ? fmtNum(pick(d, ["product_count", "products"])) : undefined],
      [L("Orders", "অর্ডার"), pick(d, ["order_count", "orders"]) !== undefined ? fmtNum(pick(d, ["order_count", "orders"])) : undefined],
      [L("Total sales", "মোট বিক্রি"), pick(d, ["total_sales", "sales"]) !== undefined ? fmtTk(pick(d, ["total_sales", "sales"])) : undefined],
      [L("Created", "তৈরি হয়েছে"), fmtDate(d.created_at)],
      [L("Suspension reason", "স্থগিতের কারণ"), pick(d, ["suspension_reason"]) ? esc(d.suspension_reason) : undefined],
    ])}
    <div class="adm-actions-row">
      <a class="adm-btn adm-btn-secondary adm-btn-sm" href="#/users/kyc?status=${encodeURIComponent(["pending", "under_review", "approved", "rejected"].includes(pick(d, ["kyc_status"], d.kyc?.status)) ? pick(d, ["kyc_status"], d.kyc?.status) : "pending")}&store=${encodeURIComponent(d.id || s.id || "")}">${L("Review KYC", "KYC রিভিউ")}</a>
      <a class="adm-btn adm-btn-secondary adm-btn-sm" href="#/orders/seller-wise?q=${encodeURIComponent(pick(d, ["name", "store_name"], ""))}">${L("Seller orders", "বিক্রেতার অর্ডার")}</a>
      <a class="adm-btn adm-btn-secondary adm-btn-sm" href="#/products/all?q=${encodeURIComponent(pick(d, ["name", "store_name"], ""))}">${L("Products", "পণ্য")}</a>
    </div>${adminMessagePanel("stores", { ...s, ...d })}${suspensionPanel("stores", { ...s, ...d })}`);
    wireAdminMessage(body, "stores", { ...s }, refresh);
    wireSuspension(body, "stores", s, refresh);
  },
}));

registry.set("users/affiliates", listView({
  title: L("Affiliate Management", "অ্যাফিলিয়েট ব্যবস্থাপনা"),
  subtitle: L("Affiliate accounts at a glance. Full affiliate operations live under Affiliate Management.", "অ্যাফিলিয়েট অ্যাকাউন্টের সারসংক্ষেপ। পূর্ণ কার্যক্রম অ্যাফিলিয়েট ব্যবস্থাপনায় রয়েছে।"),
  endpoint: "/api/v1/admin/affiliates",
  searchPlaceholder: L("Search by name, email or code…", "নাম, ইমেইল বা কোড দিয়ে খুঁজুন…"),
  statusOptions: [
    ["pending", "Pending", "অপেক্ষমাণ"], ["approved", "Approved", "অনুমোদিত"],
    ["rejected", "Rejected", "প্রত্যাখ্যাত"], ["suspended", "Suspended", "স্থগিত"],
  ],
  columns: [
    { label: L("Affiliate", "অ্যাফিলিয়েট") }, { label: L("Code", "কোড") },
    { label: L("Orders", "অর্ডার"), num: true }, { label: L("Commission", "কমিশন"), num: true },
    { label: L("Status", "অবস্থা") }, { label: L("Joined", "যোগ দিয়েছেন") },
  ],
  rowHtml: (a) => `<td>${personCell(a.name, a.email)}</td>
    <td>${esc(a.code || "—")}</td>
    <td class="adm-num">${a.orders !== undefined ? fmtNum(a.orders) : "—"}</td>
    <td class="adm-num">${a.commissions_taka !== undefined ? fmtTk(a.commissions_taka) : "—"}</td>
    <td>${badge(a.status || "pending")}</td>
    <td class="adm-muted">${fmtDate(a.created_at)}</td>`,
  onRow: (a) => detailDrawer(a.name || a.email || L("Affiliate", "অ্যাফিলিয়েট"), null, a, (d) => `${kvHtml([
      [L("Name", "নাম"), esc(d.name || "—")],
      [L("Email", "ইমেইল"), esc(d.email || "—")],
      [L("Code", "কোড"), esc(d.code || "—")],
      [L("Status", "অবস্থা"), badge(d.status || "pending")],
      [L("Clicks", "ক্লিক"), d.clicks !== undefined ? fmtNum(d.clicks) : undefined],
      [L("Orders", "অর্ডার"), d.orders !== undefined ? fmtNum(d.orders) : undefined],
      [L("Total commission", "মোট কমিশন"), d.commissions_taka !== undefined ? fmtTk(d.commissions_taka) : undefined],
      [L("Joined", "যোগ দিয়েছেন"), fmtDate(d.created_at)],
    ])}
    <div class="adm-actions-row"><a class="adm-btn adm-btn-primary adm-btn-sm" href="#/affiliate/accounts?q=${encodeURIComponent(d.email || d.code || "")}">${L("Open in Affiliate Management", "অ্যাফিলিয়েট ব্যবস্থাপনায় খুলুন")}</a></div>`),
}));

/* KYC queue — existing verified backend:
   GET  /api/v1/seller/admin/kyc?status=&page=&per_page=
   GET  /api/v1/seller/admin/kyc/:store_id
   POST /api/v1/seller/admin/kyc/:store_id/review {decision, reason}
   Documents carry no URL; bytes come from the authenticated
   GET /api/v1/seller/kyc/documents/:id/file endpoint. */
async function viewKycDocument(docId, btn) {
  btn.disabled = true;
  try {
    const res = await fetch(`/api/v1/seller/kyc/documents/${encodeURIComponent(docId)}/file`, {
      headers: { Authorization: `Bearer ${getToken()}` },
    });
    if (!res.ok) throw new Error(L(`Document request failed (${res.status}).`, `নথির অনুরোধ ব্যর্থ হয়েছে (${res.status})।`));
    const url = URL.createObjectURL(await res.blob());
    window.open(url, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (err) {
    toast(err.message, "error");
  } finally { btn.disabled = false; }
}

registry.set("users/kyc", async (container, params) => {
  let page = Math.max(1, Number(params.get("page")) || 1);
  let status = params.get("status") || "pending";
  // Deep-link (2026-12-29): Review KYC from a store lands on that
  // store's status tab with its review panel open — never on the
  // Pending tab showing some other store.
  let focusStore = params.get("store") || "";
  const perPage = 20;
  const paint = async () => {
    container.innerHTML = `<div class="adm-page">${pageHeader({
      title: L("KYC & Verification", "KYC ও যাচাইকরণ"),
      subtitle: L("Seller identity review queue. Decisions are recorded with an audit log on the server.", "বিক্রেতার পরিচয় রিভিউয়ের সারি। সিদ্ধান্ত সার্ভারে অডিট লগসহ রেকর্ড হয়।"),
    })}
    <div class="adm-panel"><div class="adm-panel-body" style="display:grid;gap:14px">
      <div class="adm-tabs" role="group" aria-label="${esc(L("KYC status", "KYC অবস্থা"))}">
        ${[["pending", "Pending", "অপেক্ষমাণ"], ["under_review", "Under review", "রিভিউ চলছে"],
           ["approved", "Approved", "অনুমোদিত"], ["rejected", "Rejected", "প্রত্যাখ্যাত"], ["", "All", "সব"]]
          .map(([v, en, bn]) => `<button type="button" aria-pressed="${v === status}" class="adm-tab ${v === status ? "is-active" : ""}" data-kyc-status="${v}">${esc(L(en, bn))}</button>`).join("")}
      </div>
      <div id="adm-kyc-body">${skeleton()}</div>
    </div></div></div>`;
    container.querySelectorAll("[data-kyc-status]").forEach((b) => b.addEventListener("click", () => {
      status = b.dataset.kycStatus; page = 1; paint();
    }));
    const bodyEl = container.querySelector("#adm-kyc-body");
    let res;
    try {
      const qs = new URLSearchParams({ page, per_page: perPage, ...(status ? { status } : {}) });
      res = await api(`/api/v1/seller/admin/kyc?${qs}`);
    } catch (err) {
      bodyEl.innerHTML = errorState(err, paint);
      return;
    }
    const { items, total } = asList(res);
    if (!items.length) {
      bodyEl.innerHTML = emptyState(status === "pending"
        ? L("No KYC submissions are waiting for review.", "রিভিউয়ের জন্য কোনো KYC জমা অপেক্ষা করছে না।")
        : L("No KYC records with this status.", "এই অবস্থায় কোনো KYC রেকর্ড নেই।"));
      return;
    }
    bodyEl.innerHTML = `<div class="adm-table-wrap"><table class="adm-table">
      <thead><tr><th>${L("Store", "স্টোর")}</th><th>${L("Owner email", "মালিকের ইমেইল")}</th>
      <th class="adm-num">${L("Documents", "নথি")}</th><th>${L("Status", "অবস্থা")}</th>
      <th>${L("Submitted", "জমা দেওয়া হয়েছে")}</th><th></th></tr></thead>
      <tbody>${items.map((r, i) => `<tr${focusStore && r.store_id === focusStore ? ' style="background:#FFF4EC;outline:2px solid #F45116;outline-offset:-2px"' : ""}>
        <td>${personCell(r.store_name, r.store_slug)}</td>
        <td>${esc(r.owner_email || "—")}</td>
        <td class="adm-num">${fmtNum((r.documents || []).length)}</td>
        <td>${badge(r.status)}</td>
        <td class="adm-muted">${fmtDate(r.submitted_at)}</td>
        <td class="adm-num"><button type="button" class="adm-btn adm-btn-secondary adm-btn-sm" data-kyc-open="${i}">${L("Review", "রিভিউ")}</button></td>
      </tr>`).join("")}</tbody></table></div>
      ${pagination({ page, perPage, total, onPage: (p) => { page = p; paint(); } })}`;
    bodyEl.querySelectorAll("[data-kyc-open]").forEach((btn) => btn.addEventListener("click", () =>
      openKycDetail(items[Number(btn.dataset.kycOpen)], paint)));
    if (focusStore) {
      const target = items.find((r) => r.store_id === focusStore);
      const storeId = focusStore;
      focusStore = ""; // open once, not on every repaint
      // In-page row, or fetch directly if it is on another page.
      openKycDetail(target || { store_id: storeId }, paint);
    }
  };
  await paint();
});

async function openKycDetail(record, refresh) {
  const body = openDrawer(record.store_name || L("KYC review", "KYC রিভিউ"), skeleton());
  let r = record;
  try { r = await api(`/api/v1/seller/admin/kyc/${encodeURIComponent(record.store_id)}`); }
  catch { /* list row already carries the same fields */ }
  const decidable = r.status === "pending" || r.status === "under_review";
  body.innerHTML = `${kvHtml([
      [L("Store", "স্টোর"), esc(r.store_name || "—")],
      [L("Slug", "স্লাগ"), esc(r.store_slug || "—")],
      [L("Owner email", "মালিকের ইমেইল"), esc(r.owner_email || "—")],
      [L("Store ID", "স্টোর আইডি"), esc(maskId(r.store_id))],
      [L("Status", "অবস্থা"), badge(r.status)],
      [L("Submitted", "জমা দেওয়া হয়েছে"), fmtDate(r.submitted_at)],
      [L("Reviewed", "রিভিউ হয়েছে"), r.reviewed_at ? fmtDate(r.reviewed_at) : undefined],
      [L("Rejection reason", "প্রত্যাখ্যানের কারণ"), r.rejection_reason ? esc(r.rejection_reason) : undefined],
    ])}
    <div><h3 class="adm-panel-title" style="margin-bottom:8px">${icon("doc", 17)}${L("Documents", "নথি")}</h3>
    ${(r.documents || []).length ? `<div class="adm-table-wrap"><table class="adm-table" style="min-width:0"><tbody>
      ${r.documents.map((d) => `<tr>
        <td><span class="adm-cell-main">${esc(String(d.kind || "").replace(/_/g, " "))}</span>
          <span class="adm-cell-sub" style="display:block">${esc(d.file_name || "")} · ${esc(maskId(d.id))}</span></td>
        <td class="adm-muted">${fmtDate(d.created_at)}</td>
        <td class="adm-num"><button type="button" class="adm-btn adm-btn-secondary adm-btn-sm" data-doc="${esc(d.id)}">${icon("eye", 15)}${L("View", "দেখুন")}</button></td>
      </tr>`).join("")}</tbody></table></div>`
      : emptyState(L("No documents uploaded yet. Approval requires the full document set.", "এখনো কোনো নথি আপলোড হয়নি। অনুমোদনের জন্য সম্পূর্ণ নথি সেট প্রয়োজন।"))}
    </div>
    ${decidable ? `<div class="adm-field">
      <label class="adm-label" for="adm-kyc-reason">${L("Rejection reason", "প্রত্যাখ্যানের কারণ")} <span class="adm-req">*</span>
        <span class="adm-help">(${L("required only when rejecting, max 500 characters", "শুধু প্রত্যাখ্যানের ক্ষেত্রে প্রয়োজন, সর্বোচ্চ ৫০০ অক্ষর")})</span></label>
      <textarea class="adm-textarea" id="adm-kyc-reason" maxlength="500" placeholder="${L("Explain what the seller must fix…", "বিক্রেতাকে কী ঠিক করতে হবে তা লিখুন…")}"></textarea>
      <p class="adm-field-error" id="adm-kyc-error" hidden></p>
      <div class="adm-actions-row" style="margin-top:6px">
        <button type="button" class="adm-btn adm-btn-primary" id="adm-kyc-approve">${icon("check", 16)}${L("Approve KYC", "KYC অনুমোদন")}</button>
        <button type="button" class="adm-btn adm-btn-danger" id="adm-kyc-reject">${L("Reject", "প্রত্যাখ্যান")}</button>
      </div></div>`
    : `<p class="adm-muted adm-small">${r.status === "approved"
        ? L("This KYC is approved. No further action is available here.", "এই KYC অনুমোদিত। এখানে আর কোনো অ্যাকশন নেই।")
        : L("This KYC was rejected. The seller must resubmit before it can be approved.", "এই KYC প্রত্যাখ্যাত। অনুমোদনের আগে বিক্রেতাকে পুনরায় জমা দিতে হবে।")}</p>`}`;
  body.querySelectorAll("[data-doc]").forEach((btn) => btn.addEventListener("click", () => viewKycDocument(btn.dataset.doc, btn)));
  if (!decidable) return;
  const decide = async (decision) => {
    const reason = body.querySelector("#adm-kyc-reason").value.trim();
    const errEl = body.querySelector("#adm-kyc-error");
    if (decision === "reject" && !reason) {
      errEl.textContent = L("A rejection reason is required.", "প্রত্যাখ্যানের কারণ প্রয়োজন।");
      errEl.hidden = false;
      body.querySelector("#adm-kyc-reason").focus();
      return;
    }
    const ok = await confirmDialog({
      title: decision === "approve" ? L("Approve this KYC?", "এই KYC অনুমোদন করবেন?") : L("Reject this KYC?", "এই KYC প্রত্যাখ্যান করবেন?"),
      body: decision === "approve"
        ? L(`"${r.store_name}" will be verified and able to publish products.`, `"${r.store_name}" যাচাইকৃত হবে এবং পণ্য প্রকাশ করতে পারবে।`)
        : L(`"${r.store_name}" will be told: ${reason}`, `"${r.store_name}"-কে জানানো হবে: ${reason}`),
      confirmLabel: decision === "approve" ? L("Approve", "অনুমোদন") : L("Reject", "প্রত্যাখ্যান"),
      danger: decision === "reject",
    });
    if (!ok) return;
    const btns = body.querySelectorAll("#adm-kyc-approve, #adm-kyc-reject");
    btns.forEach((b) => { b.disabled = true; });
    try {
      await api(`/api/v1/seller/admin/kyc/${encodeURIComponent(r.store_id)}/review`, {
        method: "POST", body: { decision, ...(reason ? { reason } : {}) },
      });
      toast(decision === "approve" ? L("KYC approved.", "KYC অনুমোদিত হয়েছে।") : L("KYC rejected.", "KYC প্রত্যাখ্যাত হয়েছে।"), "success");
      closeDrawer();
      refresh();
    } catch (err) {
      btns.forEach((b) => { b.disabled = false; });
      errEl.textContent = err?.message || L("The decision could not be saved.", "সিদ্ধান্তটি সংরক্ষণ করা যায়নি।");
      errEl.hidden = false;
    }
  };
  body.querySelector("#adm-kyc-approve").addEventListener("click", () => decide("approve"));
  body.querySelector("#adm-kyc-reject").addEventListener("click", () => decide("reject"));
}

/* Permissions: admin list + role change (server enforces; last-admin
   guard errors are surfaced verbatim). */
registry.set("users/permissions", async (container) => {
  let adminsPage = 1;
  const paint = async () => {
    container.innerHTML = `<div class="adm-page">${pageHeader({
      title: L("Account Status & Permissions", "অ্যাকাউন্ট অবস্থা ও অনুমতি"),
      subtitle: L("Who holds admin access, and role changes. Every change is checked and logged on the server — hiding a button is never the security boundary.", "কার কাছে অ্যাডমিন অ্যাক্সেস আছে এবং ভূমিকা পরিবর্তন। প্রতিটি পরিবর্তন সার্ভারে যাচাই ও লগ হয় — বোতাম লুকানো কখনোই নিরাপত্তার সীমানা নয়।"),
    })}
    <div class="adm-grid-2" style="align-items:start">
      <section class="adm-panel"><div class="adm-panel-head">
        <h3 class="adm-panel-title">${icon("shield", 18)}${L("Current admins", "বর্তমান অ্যাডমিন")}</h3></div>
        <div class="adm-panel-body" id="adm-admins-body">${skeleton()}</div></section>
      <section class="adm-panel"><div class="adm-panel-head">
        <h3 class="adm-panel-title">${icon("userPlus", 18)}${L("Grant or revoke admin", "অ্যাডমিন দিন বা প্রত্যাহার করুন")}</h3></div>
        <div class="adm-panel-body" style="display:grid;gap:12px">
          <div class="adm-search" style="max-width:none">${icon("search", 17)}
            <input class="adm-input" type="search" id="adm-role-q" placeholder="${L("Search users by name or email…", "নাম বা ইমেইল দিয়ে ব্যবহারকারী খুঁজুন…")}" aria-label="${L("Search users", "ব্যবহারকারী খুঁজুন")}"></div>
          <div id="adm-role-results"><p class="adm-muted adm-small">${L("Search for a user, then change their role. A reason is required and recorded.", "ব্যবহারকারী খুঁজে তাদের ভূমিকা বদলান। কারণ প্রয়োজন এবং তা রেকর্ড হয়।")}</p></div>
        </div></section>
    </div></div>`;
    const adminsBody = container.querySelector("#adm-admins-body");
    try {
      const res = await api(`/api/v1/admin/admins?page=${adminsPage}&per_page=20`);
      const { items, total } = asList(res, ["items", "admins", "users", "data"]);
      adminsBody.innerHTML = items.length
        ? `<div class="adm-table-wrap"><table class="adm-table" style="min-width:0"><tbody>
          ${items.map((u) => `<tr><td>${personCell(u.name, u.email)}</td>
            <td>${badge(u.role || "admin")}</td>
            <td class="adm-muted">${fmtDate(u.created_at)}</td></tr>`).join("")}
          </tbody></table></div>
          ${pagination({ page: adminsPage, perPage: 20, total, onPage: (p) => { adminsPage = p; paint(); } })}`
        : emptyState(L("No admins returned by the API.", "API থেকে কোনো অ্যাডমিন পাওয়া যায়নি।"));
    } catch (err) {
      adminsBody.innerHTML = errorState(err, paint);
    }
    const input = container.querySelector("#adm-role-q");
    const results = container.querySelector("#adm-role-results");
    input.addEventListener("input", debounce(async () => {
      const q = input.value.trim();
      if (q.length < 2) return;
      results.innerHTML = skeleton();
      try {
        const res = await api(`/api/v1/admin/users?q=${encodeURIComponent(q)}&page=1&per_page=10`);
        const { items } = asList(res, ["items", "users", "data"]);
        results.innerHTML = items.length
          ? `<div class="adm-table-wrap"><table class="adm-table" style="min-width:0"><tbody>
            ${items.map((u, i) => `<tr><td>${personCell(u.name, u.email)}</td>
              <td>${badge(u.role || "buyer")}</td>
              <td class="adm-num"><button type="button" class="adm-btn ${u.role === "admin" ? "adm-btn-danger" : "adm-btn-primary"} adm-btn-sm" data-role-user="${i}">
                ${u.role === "admin" ? L("Revoke admin", "অ্যাডমিন প্রত্যাহার") : L("Make admin", "অ্যাডমিন করুন")}</button></td></tr>`).join("")}
            </tbody></table></div>`
          : emptyState(L("No users match that search.", "সেই খোঁজে কোনো ব্যবহারকারী মেলেনি।"));
        results.querySelectorAll("[data-role-user]").forEach((btn) =>
          btn.addEventListener("click", () => changeRole(items[Number(btn.dataset.roleUser)], paint)));
      } catch (err) {
        results.innerHTML = errorState(err, () => input.dispatchEvent(new Event("input")));
      }
    }, 350));
  };
  await paint();
});

async function changeRole(user, refresh) {
  const toAdmin = user.role !== "admin";
  const newRole = toAdmin ? "admin" : "buyer";
  const body = openDrawer(
    toAdmin ? L("Make admin", "অ্যাডমিন করুন") : L("Revoke admin", "অ্যাডমিন প্রত্যাহার"),
    `<div style="display:grid;gap:14px">
      ${kvHtml([
        [L("User", "ব্যবহারকারী"), esc(user.name || "—")],
        [L("Email", "ইমেইল"), esc(user.email || "—")],
        [L("Current role", "বর্তমান ভূমিকা"), badge(user.role || "buyer")],
        [L("New role", "নতুন ভূমিকা"), badge(newRole)],
      ])}
      <div class="adm-field">
        <label class="adm-label" for="adm-role-reason">${L("Reason", "কারণ")} <span class="adm-req">*</span></label>
        <textarea class="adm-textarea" id="adm-role-reason" maxlength="500"
          placeholder="${L("Why is this role changing? Recorded in the audit log.", "কেন এই ভূমিকা বদলাচ্ছে? অডিট লগে রেকর্ড হবে।")}"></textarea>
        <p class="adm-field-error" id="adm-role-error" hidden></p>
      </div>
      <div class="adm-actions-row">
        <button type="button" class="adm-btn ${toAdmin ? "adm-btn-primary" : "adm-btn-danger"}" id="adm-role-confirm">
          ${toAdmin ? L("Grant admin access", "অ্যাডমিন অ্যাক্সেস দিন") : L("Revoke admin access", "অ্যাডমিন অ্যাক্সেস প্রত্যাহার করুন")}</button>
        <button type="button" class="adm-btn adm-btn-secondary" id="adm-role-cancel">${L("Cancel", "বাতিল")}</button>
      </div></div>`);
  body.querySelector("#adm-role-cancel").addEventListener("click", closeDrawer);
  body.querySelector("#adm-role-confirm").addEventListener("click", async (e) => {
    const reason = body.querySelector("#adm-role-reason").value.trim();
    const errEl = body.querySelector("#adm-role-error");
    if (!reason) {
      errEl.textContent = L("A reason is required for role changes.", "ভূমিকা পরিবর্তনের জন্য কারণ প্রয়োজন।");
      errEl.hidden = false;
      return;
    }
    const ok = await confirmDialog({
      title: toAdmin ? L("Grant admin access?", "অ্যাডমিন অ্যাক্সেস দেবেন?") : L("Revoke admin access?", "অ্যাডমিন অ্যাক্সেস প্রত্যাহার করবেন?"),
      body: toAdmin
        ? L(`${user.email} will gain full admin access, including finance and user data.`, `${user.email} অর্থ ও ব্যবহারকারীর তথ্যসহ পূর্ণ অ্যাডমিন অ্যাক্সেস পাবেন।`)
        : L(`${user.email} will immediately lose admin access. The server refuses to remove the last admin.`, `${user.email} অবিলম্বে অ্যাডমিন অ্যাক্সেস হারাবেন। শেষ অ্যাডমিনকে সরাতে সার্ভার অস্বীকার করে।`),
      confirmLabel: toAdmin ? L("Grant", "দিন") : L("Revoke", "প্রত্যাহার"),
      danger: !toAdmin,
    });
    if (!ok) return;
    e.currentTarget.disabled = true;
    try {
      await api(`/api/v1/admin/users/${encodeURIComponent(user.id)}/role`, {
        method: "PATCH", body: { role: newRole, reason },
      });
      toast(toAdmin ? L("Admin access granted.", "অ্যাডমিন অ্যাক্সেস দেওয়া হয়েছে।") : L("Admin access revoked.", "অ্যাডমিন অ্যাক্সেস প্রত্যাহার করা হয়েছে।"), "success");
      closeDrawer();
      refresh();
    } catch (err) {
      e.currentTarget.disabled = false;
      errEl.textContent = err?.message || L("The role change was refused by the server.", "সার্ভার ভূমিকা পরিবর্তনটি প্রত্যাখ্যান করেছে।");
      errEl.hidden = false;
    }
  });
}

boot();
