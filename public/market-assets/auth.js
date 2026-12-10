// Nook Market auth UI — W1 (frontend -> backend rewire).
// Login/register modal reusing the page's existing <dialog> and CSS classes
// only (panel-head / panel-body, suite-form, solid, text-button,
// panel-note) — no new styles, no visual redesign.
//
// PREMIUM MODAL (2026-12-06, auth-ui spec §1-16): render() now writes a
// centered split-layout modal (aqua brand panel + white form panel) into
// the SAME shared dialog (#panel / #suite-dialog). All premium styling
// lives in auth-modal.css, scoped to dialog.auth-premium, so every other
// dialog use (cart, quick-view) still renders as the right-side drawer.
// SOCIAL LOGIN (user order 2026-12-06 ~13:30, voice): Google/GitHub/Apple
// buttons ARE rendered, as coming-soon placeholders — OAuth is not wired
// yet (testing phase, implement later). They never attempt auth: click
// shows a small "Social login coming soon" note inside the modal plus
// the page toast with the same message (Council L4 SFE3 P3).
// Imports api.js; api.js only ever imports this module lazily (inside its
// 401 handler), so there is no static import cycle.
//
// Demo seller login (2026-11-29) has NO visible button anywhere since
// the 2026-12-06 demo-visual sweep removed both seller.js entry points;
// demoSellerLogin() below stays for internal testing only.
// REMOVED FROM THIS MODAL 2026-12-06 per the user's order: no demo
// block, no demo button, no demo password is shown in sign-in/register —
// the modal is real login only. The backend demo accounts themselves are
// untouched; only this modal stopped exposing them.

import { api, isLoggedIn, login, register } from "./api.js";
import { label as local, storeLanguage, t } from "./store-language.js";

/* Loop 44 FE-3 (E4 P2-2/P3-1): auth.js loads on every page that can
   show an "Ad" label or a storefront, while seller.js (which used to
   re-sync campaign eligibility only on Marketing render / store
   refresh) does not. So an expired campaign kept labelling home/
   search/storefront until Seller Center was revisited, and one
   store's extras (announcement/banner/categories) leaked onto other
   stores. Both are re-scoped here on load, before the async catalogue
   render paints cards:
   1. Campaigns in "seller-marketing" that are no longer label-eligible
      TODAY (paused/ended/not-started/wrong type/audience) move to
      "seller-marketing-archive" — the renderers (market/suite/
      storefront) only read "seller-marketing", so labels drop with no
      Marketing visit. Store-stamped campaigns stay: renderers match
      the stamp against each product's store.
   2. The "seller-store" extras mirror is re-pointed at the store
      being viewed (per-store copies live in "seller-store-by-store",
      written by seller.js); a mismatch preserves the old mirror under
      its own store instead of showing it on the wrong storefront. */
(function scopeSellerLocalState() {
  try {
    const readKey = (k, fb) => {
      try { return JSON.parse(localStorage.getItem("nook-market-" + k)) ?? fb; } catch { return fb; }
    };
    const writeKey = (k, v) => { try { localStorage.setItem("nook-market-" + k, JSON.stringify(v)); } catch { /* private mode */ } };
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
    const eligible = (c) =>
      c && (!c.status || c.status === "Active") &&
      (!c.type || c.type === "Featured listing") &&
      (!c.audience || c.audience === "All shoppers") &&
      !(c.start && today < String(c.start).slice(0, 10)) &&
      !(c.end && today > String(c.end).slice(0, 10));
    const live = readKey("seller-marketing", []);
    if (Array.isArray(live) && live.length) {
      const keep = live.filter(eligible);
      const moved = live.filter((c) => !eligible(c));
      if (moved.length) {
        const archive = readKey("seller-marketing-archive", []);
        const seen = new Set((Array.isArray(archive) ? archive : []).map((c) => c?.id));
        writeKey("seller-marketing", keep);
        writeKey("seller-marketing-archive", [...moved.filter((c) => !seen.has(c?.id)), ...(Array.isArray(archive) ? archive : [])]);
        /* If cards already painted with labels and nothing eligible
           remains, drop the stale pills too. */
        if (!keep.length) document.querySelectorAll(".ad-label").forEach((el) => el.remove());
      }
    }
    const params = new URLSearchParams(location.search);
    const viewed = params.get("view") === "store" ? params.get("id") : null;
    if (viewed) {
      const mirror = readKey("seller-store", {});
      const map = readKey("seller-store-by-store", {});
      const byStore = map && typeof map === "object" && !Array.isArray(map) ? map : {};
      const mirrorOwner = mirror?.storeId ?? null;
      const mirrorMatches = mirrorOwner === viewed || mirror?.storeSlug === viewed;
      const active = readKey("seller-active-store", null);
      const legacyLeak = !mirrorOwner && mirror && Object.keys(mirror).length && active && active !== viewed;
      /* Loop 45 FE-3 (E4 P3-1): the return trip. Viewing another store
         re-pointed the mirror at {} (ownerless), so coming back to the
         owning store matched neither branch above and its extras
         (announcement/featured/categories) stayed vanished even though
         by-store still held them. An empty/ownerless mirror must
         restore from by-store when the viewed store has extras there. */
      const target = byStore[viewed]
        ?? Object.values(byStore).find((x) => x?.storeSlug === viewed)
        ?? null;
      const mirrorEmpty = !mirror || typeof mirror !== "object" || !Object.keys(mirror).length;
      if ((mirrorOwner && !mirrorMatches) || legacyLeak || (mirrorEmpty && target)) {
        const owner = mirrorOwner ?? active;
        if (owner && !mirrorEmpty && !byStore[owner]) byStore[owner] = { ...mirror, storeId: owner };
        writeKey("seller-store-by-store", byStore);
        writeKey("seller-store", target ?? {});
      }
    }
  } catch { /* never block auth on local-state hygiene */ }
})();

/* Council L19 FIX-FE3 (E7 P3): iOS focus zoom. Auth inputs are 15px
   (auth-modal.css dialog.auth-premium .suite-form input) — under 16px,
   iOS Safari auto-zooms on focus and does not zoom back. The proper
   home for this rule is auth-modal.css, but that file is outside this
   fix wave's ownership and seller-landing.css is not loaded on
   index.html / wholesale pages where this modal also opens, so the
   mobile-only override is injected here (auth.js loads everywhere the
   modal can open, before it is ever rendered — no layout shift; the
   input height is fixed at 56px). Same selector as auth-modal.css, so
   the later-in-head style wins the tie. Move into auth-modal.css as
   @media (max-width: 850px) when that file is next owned. Desktop
   unchanged; no maximum-scale. */
if (!document.getElementById("auth-input-16px")) {
  const authInputStyle = document.createElement("style");
  authInputStyle.id = "auth-input-16px";
  authInputStyle.textContent =
    "@media (max-width: 850px) {" +
    'dialog.auth-premium .suite-form input:not([type="hidden"]),' +
    "dialog.auth-premium .suite-form select," +
    "dialog.auth-premium .suite-form textarea { font-size: 16px; }" +
    "}";
  document.head.appendChild(authInputStyle);
}

/* Loop 51 FE-3 (E6 P3-4): IPR form inputs had no autocomplete
   (WCAG 1.3.5) — contact email 3/3 cells, holder name likewise.
   The form is rendered by suite.js, outside this fix wave's file
   ownership; auth.js loads on commerce.html (the IPR view) before
   the form paints, so stamp the tokens here and re-stamp after
   repaints (the IPR snapshot restore rebuilds the form). Scoped to
   view=ipr only; childList-only observer, attributes untouched by
   the observation so stamping cannot loop. Move the attributes
   into suite.js iprPage() when that file is next owned. */
if (new URLSearchParams(location.search).get("view") === "ipr") {
  const stampIprAutocomplete = () => {
    document.querySelectorAll('form[data-pkf-form="ipr"] input[name="holder_name"]')
      .forEach((el) => { if (!el.getAttribute("autocomplete")) el.setAttribute("autocomplete", "name"); });
    document.querySelectorAll('form[data-pkf-form="ipr"] input[name="contact_email"]')
      .forEach((el) => { if (!el.getAttribute("autocomplete")) el.setAttribute("autocomplete", "email"); });
  };
  stampIprAutocomplete();
  if (document.body) new MutationObserver(stampIprAutocomplete)
    .observe(document.body, { childList: true, subtree: true });
}

// Demo seller credentials (slice B1). DEMO ONLY — clearly fake `.demo`
// domain; never use in production. Must match backend/src/seed.rs.
// Used ONLY by demoSellerLogin() below, kept for internal testing (no
// visible button triggers it since 2026-12-06). The auth modal itself shows NO demo UI anymore
// (removed 2026-12-06 per the user's order).
const DEMO_SELLER_EMAIL = "demo-seller@nook.demo";
const DEMO_SELLER_PASSWORD = "Demo-Seller-2026!";

/* --- Inline stroke icons (auth-modal only). icons.js has no envelope /
   lock / eye / shield / headset glyphs, so small SVGs live here instead
   of inventing icon-library entries. --- */
const IC = (inner, vb = "0 0 24 24") =>
  `<svg viewBox="${vb}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
const ICON_ENVELOPE = IC(`<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/>`);
const ICON_LOCK = IC(`<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>`);
const ICON_EYE = IC(`<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>`);
const ICON_EYE_OFF = IC(`<path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.59 9.59 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/>`);
const ICON_X = IC(`<path d="M18 6 6 18"/><path d="m6 6 12 12"/>`);
const ICON_ARROW_RIGHT = IC(`<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>`);
const ICON_LOGIN = IC(`<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" x2="3" y1="12" y2="12"/>`);
/* Feature icons: filled bolt, shield-check, headset (teal, per reference). */
const ICON_BOLT = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13 2 3 14h7l-1 8 10-12h-7l1-8Z"/></svg>`;
const ICON_SHIELD = IC(`<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1 1 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>`);
const ICON_HEADSET = IC(`<path d="M3 11h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5Zm18 0h-3a2 2 0 0 0-2 2v3a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-5Z"/><path d="M21 11v-1a9 9 0 0 0-18 0v1"/><path d="M21 16v2a4 4 0 0 1-4 4h-5"/>`);

/* Social brand marks (real brand SVGs, standard paths): Google "G"
   (multicolour), GitHub octocat mark, Apple logo. Fill icons, not stroke. */
const ICON_GOOGLE = `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"/><path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z"/><path fill="#FBBC05" d="M5.27 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.98-3.09z"/><path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.98 3.09C6.22 6.86 8.87 4.75 12 4.75z"/></svg>`;
const ICON_GITHUB = `<svg viewBox="0 0 24 24" fill="#181717" aria-hidden="true"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>`;
const ICON_APPLE = `<svg viewBox="0 0 24 24" fill="#000000" aria-hidden="true"><path d="M17.05 20.28c-.98.95-2.05.8-3.08.35-1.09-.46-2.09-.48-3.24 0-1.44.62-2.2.44-3.06-.35C2.79 15.25 3.51 7.59 9.05 7.31c1.35.07 2.29.74 3.08.74.78 0 2.24-.93 3.98-.79 1.71.14 2.9.83 3.71 2.11-3.3 1.96-2.76 6.23.5 7.44-.6 1.57-1.38 3.13-3.27 3.47ZM12.03 7.25c-.15-2.23 1.66-4.07 3.74-4.25.29 2.58-2.34 4.5-3.74 4.25Z"/></svg>`;

/* Left-panel illustration: flat premium white shopping bag with black
   handles + "nook." print, floating cart card, orange % tag. Pure SVG,
   aria-hidden — decor only, no stock imagery. */
const ILLUSTRATION_SVG = `
<svg viewBox="0 0 340 240" aria-hidden="true">
  <ellipse cx="150" cy="222" rx="112" ry="9" fill="#176B78" opacity="0.12"/>
  <ellipse cx="272" cy="196" rx="34" ry="5" fill="#176B78" opacity="0.10"/>
  <path d="M70 92 L250 92 L238 210 Q237 219 227 219 L93 219 Q83 219 82 210 Z" fill="#DFF3F6"/>
  <path d="M80 94 L240 94 L230 210 Q229 219 219 219 L101 219 Q91 219 90 210 Z" fill="#FFFFFF" stroke="#DCEBF0" stroke-width="1.5"/>
  <path d="M122 96 C122 54 152 54 152 96" fill="none" stroke="#121820" stroke-width="5" stroke-linecap="round"/>
  <path d="M168 96 C168 54 198 54 198 96" fill="none" stroke="#121820" stroke-width="5" stroke-linecap="round"/>
  <circle cx="122" cy="98" r="4" fill="#121820"/><circle cx="152" cy="98" r="4" fill="#121820"/>
  <circle cx="168" cy="98" r="4" fill="#121820"/><circle cx="198" cy="98" r="4" fill="#121820"/>
  <text x="160" y="172" text-anchor="middle" font-family="Bricolage, 'Plus Jakarta Sans', sans-serif" font-size="36" font-weight="800" fill="#121820">nook<tspan fill="#FF641F">.</tspan></text>
  <g transform="rotate(-8 274 74)">
    <rect x="238" y="42" width="74" height="64" rx="14" fill="#FFFFFF" stroke="#C8EDF1" stroke-width="1.5"/>
    <g stroke="#176B78" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round">
      <path d="M254 62h24l-3 14h-18Z"/><path d="M256 62l-3-8h-5"/><circle cx="261" cy="82" r="1.6" fill="#176B78"/><circle cx="272" cy="82" r="1.6" fill="#176B78"/>
    </g>
  </g>
  <g transform="rotate(10 268 158)">
    <rect x="242" y="132" width="52" height="52" rx="14" fill="#FF4B18"/>
    <text x="268" y="166" text-anchor="middle" font-family="Bricolage, 'Plus Jakarta Sans', sans-serif" font-size="26" font-weight="800" fill="#FFFFFF">%</text>
  </g>
</svg>`;

/** One-click demo seller login (internal testing only — no visible
 * button triggers it since the 2026-12-06 demo-visual sweep): real JWT login as a demo seller, then straight to the
 * Seller Center. Throws the backend error when the login fails, like
 * any failed sign-in. */
/* Loop 43 FE-3 (E4 P2-1): the buyer-side "Ad" label rule (market.js
   isPromotedLocal / suite.js isPromoted) matches a product's store id
   against localStorage "seller-active-store" — a key only store-switch
   and registration ever wrote, so a demo/real seller login left the
   legacy default ("urban") in place and no Active campaign ever
   labelled anything. Resolve the signed-in seller's real store id at
   login and write it (JSON, the read()/write() format); a buyer login
   clears any stale seller store so labels never follow the wrong
   account. Best-effort: a failed lookup must never block sign-in. */
async function syncSellerActiveStore(user) {
  try {
    if (user?.role === "seller" || user?.role === "admin") {
      const store = await api("/api/v1/seller/store", { auth: true });
      if (store?.id) localStorage.setItem("nook-market-seller-active-store", JSON.stringify(store.id));
      else localStorage.removeItem("nook-market-seller-active-store");
    } else if (user?.role) {
      localStorage.removeItem("nook-market-seller-active-store");
    }
  } catch { /* no store yet / offline — Seller Center refresh retries */ }
}
export async function demoSellerLogin(email = DEMO_SELLER_EMAIL) {
  const result = await login(email, DEMO_SELLER_PASSWORD);
  await syncSellerActiveStore(result?.user ?? { role: "seller" });
  window.dispatchEvent(new CustomEvent("nook:auth-changed"));
  location.href = "/commerce.html?view=seller";
}

// The two pages each ship their own dialog; pick whichever exists.
// index.html:    #panel        (#panel-title / #panel-body)
// commerce.html: #suite-dialog (#modal-title / #modal-content)
function findDialog() {
  const panel = document.getElementById("panel");
  if (panel) return { dialog: panel, title: document.getElementById("panel-title"), body: document.getElementById("panel-body") };
  const suite = document.getElementById("suite-dialog");
  if (suite) return { dialog: suite, title: document.getElementById("modal-title"), body: document.getElementById("modal-content") };
  return null;
}

let currentMode = null; // "login" | "register" | null — guards double-open.
/* Loop 48 FE-3 (E3 observation): the submit handler relied on
   submit.disabled alone, so a second requestSubmit() while a login
   was in flight fired a second POST (a doubled wrong-password would
   burn lockout budget twice). In-flight flag, reset in the handler's
   finally (success, validation return, and error paths alike). */
let authSubmitInFlight = false;
let lastFocused = null; // element that opened the modal — focus returns here on close.
/* Loop 45 FE-3 (E6 P3-1): several invokers disable themselves BEFORE
   the auth gate runs (PDP .pdp-wishlist-btn "save", qv-save,
   follow-store, review "helpful", form submitters via the suite
   double-submit guard, seller submit buttons on a 401). Disabling the
   focused control drops focus to <body>, so render() capturing
   document.activeElement recorded <body> and Esc fell back to the
   header account button instead of the invoker (add-to-cart, which
   does not pre-disable, worked). Remember the last interacted-with
   control outside the auth dialog (capture-phase, so it is noted
   before the click handler disables/hides/removes it) and use it as
   the invoker when activeElement is already <body> at open time. */
let lastInvokerCandidate = null;
let lastInvokerAt = 0;
function noteInvoker(el) {
  if (el && el !== document.body && el.nodeType === 1 && !el.closest?.("dialog.auth-premium")) {
    lastInvokerCandidate = el;
    lastInvokerAt = Date.now();
  }
}
document.addEventListener("focusin", (event) => noteInvoker(event.target), true);
document.addEventListener("pointerdown", (event) => {
  noteInvoker(event.target.closest?.("button, a[href], input, select, textarea, [tabindex]"));
}, true);
document.addEventListener("click", (event) => {
  noteInvoker(event.target.closest?.("button, a[href], input, select, textarea, [tabindex]"));
}, true);
/* Council L5 (SFE3, E8-P3-1): what the shared dialog's labelling was
   BEFORE auth re-pointed it — restored on close. render() empties the
   panel-head title (#panel-title / #modal-title) and sets
   aria-labelledby="auth-form-title"; the old close restore re-pointed
   at the (still empty) panel title, and skipped entirely when no
   #panel-title element existed yet (auth as the first dialog use),
   leaving labelledby stuck at "auth-form-title" — an id that vanishes
   when the next dialog use rewrites the body. Saved only on entry
   into auth (currentMode null → mode), never on a login↔register
   switch while the dialog is already auth. */
let prevDialogLabelledby = null; // null = the dialog carried no aria-labelledby
let prevPanelTitleText = null; // null = no panel-head title element existed
let authLabelSaved = false; // true only between an auth entry and its close
let backdropBound = false; // backdrop-click handler is attached once per dialog.
let trapBound = false; // Tab-trap handler is attached once per dialog.
let socialNoteTimer = null; // hides the "social login coming soon" note again.
let socialToastTimer = null; // hides the social coming-soon toast again.
let socialToastHome = null; // where #toast / #suite-toast lived before the modal borrowed it.
/* Council L4 SFE3 P3: the social click must also fire the page toast
   (#toast on index, #suite-toast on commerce) with the localised
   coming-soon message — the note inside the modal was the only
   feedback, so the click read as a dead button. A modal <dialog>
   paints in the top layer, above the fixed page toast, so while the
   modal is open the toast node is borrowed into the dialog (it paints
   above the backdrop there) and put back where it lived when the
   dialog closes — otherwise the toast would fire invisibly behind the
   scrim. No OAuth is attempted. */
function showSocialSoonToast() {
  const toast = document.getElementById("toast") ?? document.getElementById("suite-toast");
  if (!toast) return;
  const found = findDialog();
  if (found?.dialog?.open && toast.parentElement !== found.dialog) {
    socialToastHome = { parent: toast.parentElement, next: toast.nextSibling };
    found.dialog.appendChild(toast);
  }
  toast.textContent = local("Social login coming soon");
  toast.classList.add("visible");
  clearTimeout(socialToastTimer);
  socialToastTimer = setTimeout(() => {
    toast.classList.remove("visible");
    restoreSocialToast();
  }, 2400);
}
function restoreSocialToast() {
  if (!socialToastHome) return;
  const toast = document.getElementById("toast") ?? document.getElementById("suite-toast");
  if (toast && socialToastHome.parent) {
    if (socialToastHome.next) socialToastHome.parent.insertBefore(toast, socialToastHome.next);
    else socialToastHome.parent.appendChild(toast);
  }
  socialToastHome = null;
}
/* Council L1 P3: overflow:hidden on <html>/<body> blocks wheel/touch
   scrolling but NOT a programmatic window.scrollTo() — Chrome lets JS
   scroll an overflow:hidden document (verified in headless + full
   Chromium). So the lock is enforced by a scroll guard too: while the
   modal is open, any scroll (user or programmatic) is snapped back to
   the position the page had when the modal opened. */
let authScrollLockY = null;
function authScrollGuard() {
  if (authScrollLockY == null) return;
  if (window.scrollY !== authScrollLockY) window.scrollTo(0, authScrollLockY);
}
let scrollGuardBound = false;

/* Council L1 F8/F9: the element that opened the modal is the Sign in /
   Register item inside the Account dropdown — hidden once the modal
   closes, so focusing it drops focus to <body>. Resolve the VISIBLE
   trigger instead: the header .market-account button. */
function visibleFocusTarget() {
  /* Loop 44 FE-3 (E6 P3-2): Esc always landed on the header account
     button, even when sign-in was invoked from e.g. PDP Add-to-cart.
     The invoker wins when it is still visible; the account button is
     only the fallback for invokers inside the (now hidden) account
     dropdown, whose rect collapses / visibility flips on close. */
  if (lastFocused && lastFocused !== document.body && document.contains(lastFocused)) {
    const r = lastFocused.getBoundingClientRect?.();
    const cs = getComputedStyle(lastFocused);
    /* No offsetParent test: position:fixed invokers (sticky buy bars)
       have offsetParent === null in Chrome yet are perfectly visible;
       a hidden-dropdown invoker already collapses to a 0 rect. A
       still-disabled invoker is returned too — the close handler
       retries after the invoker's finally-block re-enables it, then
       falls back to the account button. */
    if (r && r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none")
      return lastFocused;
  }
  const accountBtn = document.querySelector(".market-account");
  if (accountBtn && accountBtn.getBoundingClientRect().width > 0 && accountBtn.getBoundingClientRect().height > 0) return accountBtn;
  return null;
}
/* Council L1 F9: trap Tab inside the open auth dialog — the old code
   let Tab walk out after the last focusable (Google → GitHub → Apple →
   "Create an account" → BODY). Wraps first↔last; ignores keys when
   the dialog is not the open auth modal (the shared dialog also serves
   the cart drawer). */
function trapAuthTab(event) {
  const found = findDialog();
  if (!found || !found.dialog || event.key !== "Tab") return;
  const dialog = found.dialog;
  if (!dialog.open || !dialog.classList.contains("auth-premium")) return;
  const focusables = [...dialog.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
    .filter((el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0);
  if (!focusables.length) { event.preventDefault(); return; }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

/* Council L13 (FE-3, E3 P2): backend auth errors reached the modal as
   raw English ("unauthorized: invalid email or password") even in BN
   mode — showError had no localisation for server messages, only the
   client-side validation strings went through local(). Map every
   message the login/register path can actually return (backend
   routes/auth.rs + auth.rs password policy + error.rs envelope +
   api.js friendly fallbacks) to an EN/BN pair. Keys are the message
   after the envelope prefix is stripped, lowercased. The map lives
   here, not in store-language.js labels, because these strings are
   server wire format, not UI copy keys. Unknown non-5xx messages fall
   through unchanged (capitalised), so a new backend error still shows;
   raw 5xx detail never reaches the user (Loop 28 FE-3, E3 P3-1). */
const AUTH_ERRORS = {
  /* Council L14 (FE-3): a malformed-envelope 401 (no error.message)
     surfaces api.js's statusText fallback, the bare word
     "Unauthorized" — without this key it showed raw English in BN.
     In the sign-in/register modal a bare 401 is a credential verdict,
     so map it to the same copy as the real backend message. */
  "unauthorized": ["Invalid email or password", "ভুল ইমেইল বা পাসওয়ার্ড।"],
  "invalid email or password": ["Invalid email or password", "ভুল ইমেইল বা পাসওয়ার্ড।"],
  "invalid email address": ["Invalid email address.", "সঠিক ইমেইল ঠিকানা লিখুন।"],
  "name must not be empty": ["Name must not be empty.", "নাম খালি রাখা যাবে না।"],
  "password must be at least 8 characters": ["Password must be at least 8 characters.", "পাসওয়ার্ড কমপক্ষে ৮ অক্ষরের হতে হবে।"],
  "password must be at most 128 characters": ["Password must be at most 128 characters.", "পাসওয়ার্ড সর্বোচ্চ ১২৮ অক্ষরের হতে পারে।"],
  "password must not be only whitespace": ["Password cannot be only spaces — use letters, numbers or symbols.", "পাসওয়ার্ড শুধু ফাঁকা জায়গা (স্পেস) হতে পারবে না — অক্ষর, সংখ্যা বা চিহ্ন ব্যবহার করুন।"],
  "password cannot be only whitespace": ["Password cannot be only spaces — use letters, numbers or symbols.", "পাসওয়ার্ড শুধু ফাঁকা জায়গা (স্পেস) হতে পারবে না — অক্ষর, সংখ্যা বা চিহ্ন ব্যবহার করুন।"],
  "password must not be blank": ["Password cannot be only spaces — use letters, numbers or symbols.", "পাসওয়ার্ড শুধু ফাঁকা জায়গা (স্পেস) হতে পারবে না — অক্ষর, সংখ্যা বা চিহ্ন ব্যবহার করুন।"],
  "password is too common; choose a less predictable password": ["Password is too common; choose a less predictable password.", "এই পাসওয়ার্ডটি খুবই সাধারণ; কম অনুমানযোগ্য পাসওয়ার্ড বেছে নিন।"],
  "phone must be a bd mobile number (01xxxxxxxxx)": ["Phone must be a BD mobile number (01XXXXXXXXX).", "ফোন নম্বরটি বাংলাদেশি মোবাইল নম্বর হতে হবে (০১XXXXXXXXX)।"],
  "an account with this email already exists. sign in instead.": ["This email already has an account. Sign in instead.", "এই ইমেইলে ইতিমধ্যে অ্যাকাউন্ট আছে। সাইন ইন করুন।"],
  "could not create the account with the provided details.": ["This email already has an account. Sign in instead.", "এই ইমেইলে ইতিমধ্যে অ্যাকাউন্ট আছে। সাইন ইন করুন।"],
  "a record with that unique value already exists": ["This email already has an account. Sign in instead.", "এই ইমেইলে ইতিমধ্যে অ্যাকাউন্ট আছে। সাইন ইন করুন।"],
  "too many failed attempts; try again later": ["Too many failed attempts; try again later.", "অনেকবার ব্যর্থ চেষ্টা হয়েছে; পরে আবার চেষ্টা করুন।"],
  "too many requests; try again later": ["Too many requests; try again later.", "অনেক বেশি অনুরোধ হয়েছে; পরে আবার চেষ্টা করুন।"],
  "too many tries — please wait a moment and try again.": ["Too many tries — please wait a moment and try again.", "অনেকবার চেষ্টা করা হয়েছে — কিছুক্ষণ অপেক্ষা করে আবার চেষ্টা করুন।"],
  "nook is having trouble right now — please try again in a moment.": ["Nook is having trouble right now — please try again in a moment.", "নুক এখন সমস্যায় আছে — কিছুক্ষণ পর আবার চেষ্টা করুন।"],
  "could not reach the nook server.": ["Could not reach the Nook server.", "নুক সার্ভারে পৌঁছানো যায়নি।"],
  "failed to fetch": ["Could not reach the Nook server.", "নুক সার্ভারে পৌঁছানো যায়নি।"],
  "internal error": ["Internal error.", "অভ্যন্তরীণ ত্রুটি হয়েছে। আবার চেষ্টা করুন।"],
};
function localAuthError(message, status) {
  /* Strip the backend envelope prefix — including the multi-word ones
     ("bad request:", "too many requests:") the old /^[a-z_]+: / missed. */
  const raw = String(message || "").trim();
  const clean = raw
    .replace(/^(unauthorized|bad request|conflict|forbidden|not found|too many requests|method not allowed|internal error):\s*/i, "");
  const pair = AUTH_ERRORS[clean.toLowerCase()];
  /* Known errors keep their exact EN/BN copy, whatever the status. */
  if (pair) return t(pair[0], pair[1]);
  /* Council L37 FE-3 (E3 P3-4): any other 429 (unknown/mock wording)
     is a rate limit, not a connection/server fault — say wait, in
     EN/BN, instead of inviting an immediate retry. */
  if (Number(status) === 429)
    return t("Too many tries — please wait a moment and try again.", "অনেকবার চেষ্টা করা হয়েছে — কিছুক্ষণ অপেক্ষা করে আবার চেষ্টা করুন।");
  /* Loop 28 FE-3 (E3 P3-1): a mocked 500 "internal: db exploded
     secretly" was echoed verbatim in the modal. Any unknown 5xx (or
     an "internal:"-prefixed detail, which is server-side by
     definition) shows only the generic localised line; the detail
     is logged to the console by the submit handler, never rendered. */
  if (Number(status) >= 500 || /^internal\s*:/i.test(raw))
    return local("Something went wrong. Please try again.");
  return clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : message;
}

function render(mode, presetEmail = "") {
  const found = findDialog();
  if (!found || !found.dialog || !found.body) return false;
  const { dialog, title, body } = found;
  // Already showing this exact form — leave it (and any typed input) alone.
  if (dialog.open && currentMode === mode) return true;
  const wasOpen = dialog.open;
  /* Council L5 (SFE3, E8-P3-1): save the dialog's labelling BEFORE
     auth rewrites it — only on entry into auth, so a login↔register
     switch keeps the pre-auth values saved at the first open. */
  if (currentMode === null) {
    prevDialogLabelledby = dialog.getAttribute("aria-labelledby");
    prevPanelTitleText = title ? title.textContent : null;
    authLabelSaved = true;
  }
  currentMode = mode;
  const isLogin = mode === "login";
  const isBn = storeLanguage() === "bn";
  /* Council L3 (S-FE-4): the dialog's panel-head h2 (#panel-title /
     #modal-title) duplicated the visible .auth-form-title text while
     hidden (display:none under .panel-head) — the dialog carried two h2s
     with the same title. The shared dialog still needs the element (the
     cart drawer etc. write into it), so keep it but empty, and label the
     dialog by the visible form title instead. Restored on close. */
  if (title) title.textContent = "";
  dialog.setAttribute("aria-labelledby", "auth-form-title");

  /* Brand heading: BN word order differs ("নুকে আবার স্বাগতম"), so BN
     renders as one plain local() string while EN keeps the reference's
     two-line layout with orange "Nook". */
  const brandHeading = isLogin
    ? (isBn ? local("Welcome Back to Nook") : `Welcome Back<br>to <span class="auth-accent">Nook</span>`)
    : (isBn ? local("Join Nook") : `Join <span class="auth-accent">Nook</span>`);

  body.innerHTML =
    `<div class="auth-modal-inner auth-mode-${mode}">` +
    `<aside class="auth-brand">` +
      `<div class="auth-brand-blob" aria-hidden="true"></div>` +
      `<div class="auth-brand-logo">nook<span class="auth-dot">.</span></div>` +
      `<h2 class="auth-brand-heading">${brandHeading}</h2>` +
      /* Audit U14/F09: no generic "best deals / Exclusive / Secure /
         24/7 Support" promises. The desc says what the account
         actually holds; the support line is honest — automated help
         any time (not a human agent), order problems go through
         Help / the contact form. No response-time claim. */
      `<p class="auth-brand-desc">${isLogin
        ? t("Your orders, wishlist and coins are saved to your account.", "আপনার অর্ডার, উইশলিস্ট ও কয়েন আপনার অ্যাকাউন্টে সংরক্ষিত থাকে।")
        : t("Save your wishlist and track your orders from your account.", "উইশলিস্ট সংরক্ষণ করুন এবং অ্যাকাউন্ট থেকে অর্ডার ট্র্যাক করুন।")}</p>` +
      `<p class="auth-support-note"><span class="auth-feature-icon" aria-hidden="true">${ICON_HEADSET}</span><span>${t(
        "Automated help is available any time — it isn’t a human agent. For an order problem, use Help or the contact form.",
        "স্বয়ংক্রিয় সহায়তা যেকোনো সময় পাওয়া যায় — এটি কোনো মানুষ নয়। অর্ডারের সমস্যায় Help বা যোগাযোগ ফর্ম ব্যবহার করুন।",
      )}</span></p>` +
      `<div class="auth-illustration">${ILLUSTRATION_SVG}</div>` +
    `</aside>` +
    `<div class="auth-form-col">` +
      `<button class="auth-close" type="button" data-auth-close aria-label="${local("Close")}">${ICON_X}</button>` +
      `<h2 class="auth-form-title" id="auth-form-title">${isLogin ? local("Sign in to Nook") : local("Create your Nook account")}</h2>` +
      `<p class="auth-form-sub">${isLogin
        ? t("Use the email and password for your account.", "আপনার অ্যাকাউন্টের ইমেইল ও পাসওয়ার্ড ব্যবহার করুন।")
        : t("Email and a password are all you need to start.", "শুরু করতে শুধু ইমেইল ও একটি পাসওয়ার্ডই যথেষ্ট।")}</p>` +
      /* Council L37 FE-3 (E3 P3-1): novalidate — native bubbles are
         English even in BN mode and intercept before the handler's
         localised checks. The submit handler validates explicitly
         (empty/bad email, name, password length, phone). */
      `<form class="suite-form" data-auth-form="${mode}" novalidate>` +
      (isLogin
        ? ""
        : `<label><span class="auth-field-label">${local("Full name")}</span><span class="auth-input-wrap auth-input-wrap--plain"><input name="name" type="text" autocomplete="name" required maxlength="70" placeholder="${local("Your name")}"></span></label>`) +
      `<label><span class="auth-field-label">${local("Email")}</span><span class="auth-input-wrap">${ICON_ENVELOPE}<input name="email" type="email" autocomplete="email" required maxlength="120" placeholder="you@example.com"></span></label>` +
      /* Audit U05: the length rule is persistent hint text under the
         field (aria-describedby), different for login vs register —
         not a light placeholder that vanishes while typing. */
      `<label><span class="auth-field-label">${local("Password")}</span><span class="auth-input-wrap">${ICON_LOCK}<input name="password" type="password" autocomplete="${isLogin ? "current-password" : "new-password"}" required minlength="8" maxlength="128" aria-describedby="auth-password-hint" placeholder="${isLogin ? t("Your password", "আপনার পাসওয়ার্ড") : t("Create a password", "একটি পাসওয়ার্ড তৈরি করুন")}"><button class="auth-pw-toggle" type="button" data-auth-pw-toggle aria-label="${local("Show password")}" aria-pressed="false">${ICON_EYE}</button></span><span class="auth-field-hint" id="auth-password-hint">${isLogin
        ? t("Use the password you set when you created your account.", "অ্যাকাউন্ট তৈরির সময় যে পাসওয়ার্ড দিয়েছিলেন সেটি ব্যবহার করুন।")
        : t("At least 8 characters.", "কমপক্ষে ৮ অক্ষর।")}</span></label>` +
      (isLogin
        ? ""
        : `<label><span class="auth-field-label">${local("Phone (optional)")}</span><span class="auth-input-wrap auth-input-wrap--plain"><input name="phone" type="tel" autocomplete="tel" maxlength="20" placeholder="01XXXXXXXXX"></span></label>`) +
      `<p class="panel-note auth-error" role="alert" id="auth-form-error" data-auth-error hidden></p>` +
      `<button class="solid auth-submit" type="submit">${ICON_LOGIN}<span>${isLogin ? local("Sign in") : local("Create account")}</span></button>` +
      `</form>` +
      // D4-19 port: forgot-password entry (sign-in only) -> existing
      // help article, which honestly states reset is unavailable
      // (no email configured). No fake reset flow.
      (isLogin
        ? `<p class="panel-note" style="margin:0;text-align:right"><a class="auth-switch-btn" style="text-decoration:none" href="/commerce.html?view=help&article=acct-password">${t("Forgot password?", "পাসওয়ার্ড ভুলে গেছেন?")}</a></p>`
        : "") +
      // Social login (user order 2026-12-06): shown in BOTH modes, same
      // row. Audit F04: no OAuth is wired yet, so the buttons are now
      // genuinely DISABLED with the availability stated up front in
      // the divider + an always-visible note — they no longer look
      // like working provider buttons that only confess on click.
      `<div class="auth-social">` +
        `<div class="auth-divider"><span></span>${t("Social login — coming soon", "সোশ্যাল লগইন — শীঘ্রই আসছে")}<span></span></div>` +
        `<div class="auth-social-row">` +
          `<button class="auth-social-btn" type="button" data-social="google" disabled aria-label="Google — ${t("coming soon, unavailable", "শীঘ্রই আসছে, এখন পাওয়া যাচ্ছে না")}" title="Google — ${local("Coming soon")}">${ICON_GOOGLE}</button>` +
          `<button class="auth-social-btn" type="button" data-social="github" disabled aria-label="GitHub — ${t("coming soon, unavailable", "শীঘ্রই আসছে, এখন পাওয়া যাচ্ছে না")}" title="GitHub — ${local("Coming soon")}">${ICON_GITHUB}</button>` +
          `<button class="auth-social-btn" type="button" data-social="apple" disabled aria-label="Apple — ${t("coming soon, unavailable", "শীঘ্রই আসছে, এখন পাওয়া যাচ্ছে না")}" title="Apple — ${local("Coming soon")}">${ICON_APPLE}</button>` +
        `</div>` +
        `<p class="auth-social-note" data-social-note>${t("Social login isn’t available yet — use your email and password above.", "সোশ্যাল লগইন এখনো পাওয়া যাচ্ছে না — উপরে ইমেইল ও পাসওয়ার্ড ব্যবহার করুন।")}</p>` +
      `</div>` +
      // NO demo seller block in this modal (removed 2026-12-06 per the
      // user's order — real login only). demoSellerLogin() still exists
      // below for the Seller Center landing (seller.js imports it); the
      // backend demo accounts are untouched.
      `<p class="panel-note auth-switch">${isLogin ? local("New to Nook? ") : local("Already have an account? ")}<button class="text-button auth-switch-btn" type="button" data-auth-switch>${isLogin ? local("Create an account") : local("Sign in")}${ICON_ARROW_RIGHT}</button></p>` +
    `</div>` +
    `</div>`;

  // Premium presentation: centered modal instead of the drawer. The class
  // is removed again on close (see the document "close" listener below).
  dialog.classList.add("auth-premium");
  document.body.classList.add("auth-modal-open");
  /* Council L1 P3: body-only overflow lock still lets a programmatic
     window.scrollTo() move the page behind the open modal — lock <html>
     too (released in the close listener below), plus the scroll guard
     (authScrollLockY), which is the part that actually stops JS
     scrolling: overflow:hidden never blocks window.scrollTo(). */
  document.documentElement.classList.add("auth-modal-open");
  authScrollLockY = window.scrollY;
  if (!scrollGuardBound) {
    scrollGuardBound = true;
    window.addEventListener("scroll", authScrollGuard);
  }
  if (!wasOpen) {
    const ae = document.activeElement;
    /* Invoker pre-disabled itself (wishlist/follow/helpful/submitter):
       focus already fell to <body> — use the last interacted control
       noted by the capture listeners above (15 s window covers the
       async loadCommerce()/401 round-trip, rejects stale clicks). */
    lastFocused = ae && ae !== document.body
      ? ae
      : (Date.now() - lastInvokerAt < 15000 ? lastInvokerCandidate : null);
  }
  // Backdrop click closes — attached once, only acts while auth-premium.
  if (!backdropBound) {
    backdropBound = true;
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog && dialog.classList.contains("auth-premium")) dialog.close();
    });
  }
  // Focus trap — attached once per dialog (see trapAuthTab above).
  if (!trapBound) {
    trapBound = true;
    dialog.addEventListener("keydown", trapAuthTab);
  }

  const form = body.querySelector("[data-auth-form]");
  const errorEl = body.querySelector("[data-auth-error]");
  /* Loop 27 FE-3 (E3): the error line was not programmatically tied
     to any field — screen readers got the alert but the offending
     input carried no aria-invalid / aria-describedby, and the stale
     error stayed visible while the user corrected the field.
     showError(message, fields) marks the named inputs (inferred from
     the message for server errors); typing anywhere in the form
     clears the stale error and the invalid marks. */
  const clearError = () => {
    errorEl.hidden = true;
    errorEl.textContent = "";
    form.querySelectorAll("[aria-invalid]").forEach((el) => {
      el.removeAttribute("aria-invalid");
      el.removeAttribute("aria-describedby");
    });
  };
  const inferErrorFields = (message) => {
    const m = String(message || "").toLowerCase();
    if (/invalid email or password|unauthorized/.test(m)) return ["email", "password"];
    if (/already exists|sign in instead/.test(m)) return ["email"];
    if (/email/.test(m)) return ["email"];
    if (/password/.test(m)) return ["password"];
    if (/phone/.test(m)) return ["phone"];
    if (/name/.test(m)) return ["name"];
    return [];
  };
  const showError = (message, fields, status, focusFirst = false) => {
    /* T1 (Loop 17 P3): strip the backend status prefix so the error
       reads like a sentence. Council L13 (FE-3): known backend auth
       errors are also localised via localAuthError (BN in BN mode);
       client-side strings already arrive localised and pass through. */
    errorEl.textContent = localAuthError(message, status);
    errorEl.hidden = false;
    const names = fields?.length ? fields : inferErrorFields(message);
    form.querySelectorAll("input").forEach((el) => {
      if (names.includes(el.name)) {
        el.setAttribute("aria-invalid", "true");
        el.setAttribute("aria-describedby", "auth-form-error");
      } else {
        el.removeAttribute("aria-invalid");
        el.removeAttribute("aria-describedby");
      }
    });
    /* Council L37 FE-3 (E3 P3-2): client-validation errors refocus
       the first invalid field (DOM order) — disabling the submit
       button had dropped focus to <body>. Server login errors keep
       their existing password refocus in the catch below. */
    if (focusFirst) {
      const firstInvalid = [...form.querySelectorAll("input")]
        .find((el) => names.includes(el.name));
      if (firstInvalid) firstInvalid.focus();
    }
  };
  form.addEventListener("input", () => { if (!errorEl.hidden) clearError(); });

  body.querySelector("[data-auth-close]").addEventListener("click", () => dialog.close());

  body.querySelector("[data-auth-switch]").addEventListener("click", () => {
    /* Loop 27 FE-3: register -> login (and back) dropped the typed
       email, forcing a retype after e.g. "account already exists".
       Carry it across; password is never carried. */
    const typedEmail = form.querySelector('input[name="email"]')?.value?.trim() ?? "";
    render(isLogin ? "register" : "login", typedEmail);
  });

  // Password visibility toggle: flips type + icon + aria state.
  const pwInput = form.querySelector('input[name="password"]');
  const pwToggle = body.querySelector("[data-auth-pw-toggle]");
  if (pwToggle && pwInput) {
    pwToggle.addEventListener("click", () => {
      const show = pwInput.type === "password";
      pwInput.type = show ? "text" : "password";
      pwToggle.setAttribute("aria-pressed", String(show));
      pwToggle.setAttribute("aria-label", show ? local("Hide password") : local("Show password"));
      pwToggle.innerHTML = show ? ICON_EYE_OFF : ICON_EYE;
      pwInput.focus();
    });
  }

  // Social buttons: coming-soon placeholders (user order 2026-12-06).
  // Audit F04: they render DISABLED with an always-visible note, so
  // this handler never fires today; it stays as a guard so that if a
  // button is ever re-enabled before OAuth exists, a click still only
  // shows the note/toast and never attempts auth.
  body.querySelectorAll("[data-social]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const note = body.querySelector("[data-social-note]");
      if (note) {
        note.hidden = false;
        clearTimeout(socialNoteTimer);
        socialNoteTimer = setTimeout(() => { note.hidden = true; }, 2600);
      }
      showSocialSoonToast();
    });
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (authSubmitInFlight) return;
    clearError();
    const submit = form.querySelector("[type='submit']");
    const submitHtml = submit.innerHTML;
    submit.disabled = true;
    submit.classList.add("is-loading");
    submit.innerHTML = `<span class="auth-spinner" aria-hidden="true"></span><span>${isLogin ? local("Signing in…") : local("Creating account…")}</span>`;
    try {
      /* Set inside try so the finally below always resets it; the
         handler runs synchronously until the first await, so no
         second submit can slip in before this line. */
      authSubmitInFlight = true;
      const data = new FormData(form);
      const email = String(data.get("email") || "").trim();
      const password = String(data.get("password") || "");
      const name = String(data.get("name") || "").trim();
      /* Loop 52 FE-3 (#18, E3 P3-1): BN-keyboard digits (০১৭…) were
         rejected while the BN error example itself showed BN digits;
         the address form already normalizes. Same BN→ASCII map here,
         so validation and the register POST both see ASCII. */
      const phone = String(data.get("phone") || "").trim().replace(/[০-৯]/g, (d) => "০১২৩৪৫৬৭৮৯".indexOf(d));
      /* Client-side validation with clear errors — the server re-validates
         everything and is the authority; this only catches typos early.
         Council L37 FE-3: with novalidate these checks are the ONLY gate
         for empty fields / short passwords (native required/minlength
         no longer intercept), so they run in DOM field order and each
         refocuses its field. Login also length-checks: a <8 password
         can never be a real one (policy minimum), so it must not burn
         a server attempt. */
      if (!isLogin && !name) {
        showError(local("Enter your full name."), ["name"], undefined, true);
        return;
      }
      if (!/^\S+@\S+\.\S+$/.test(email)) {
        showError(local("Enter a valid email address, e.g. you@example.com."), ["email"], undefined, true);
        return;
      }
      if (!password) {
        showError(local("Enter your password."), ["password"], undefined, true);
        return;
      }
      if (password.length < 8 || password.length > 128) {
        showError(local("Password must be 8–128 characters."), ["password"], undefined, true);
        return;
      }
      /* Loop 53 FE-3 (#11, E3 P3-1): an 8-spaces password passed the
         length check and was POSTed — invisible and unreproducible at
         login. Mirror the backend trim-empty rejection on register
         (login untouched: a spaces password there is just wrong and
         must get the normal wrong-credentials verdict). */
      if (!isLogin && !password.trim()) {
        showError(t("Password cannot be only spaces — use letters, numbers or symbols.", "পাসওয়ার্ড শুধু ফাঁকা জায়গা (স্পেস) হতে পারবে না — অক্ষর, সংখ্যা বা চিহ্ন ব্যবহার করুন।"), ["password"], undefined, true);
        return;
      }
      let authResult;
      if (isLogin) {
        authResult = await login(email, password);
      } else {
        if (phone && !/^01[3-9]\d{8}$/.test(phone)) {
          showError(local("Phone must be a BD mobile number, e.g. 01712345678."), ["phone"], undefined, true);
          return;
        }
        authResult = await register({ email, password, name, phone: phone || undefined });
      }
      await syncSellerActiveStore(authResult?.user);
      dialog.close();
      currentMode = null;
      const next = authReturnTo();
      if (next) {
        location.replace(next);
      } else {
        window.dispatchEvent(new CustomEvent("nook:auth-changed"));
      }
    } catch (err) {
      // ApiError carries the backend's message (e.g. "invalid email or
      // password"); network failures carry a plain message too.
      if (Number(err?.status) >= 500) console.error("[auth] server error", err.status, err?.message);
      showError(err?.message || local("Something went wrong. Please try again."), undefined, err?.status);
      /* Council L33 FIX FE-3 (E3 P3): on a wrong-password 401 the
         typed password stayed in the field and focus was lost to
         <body> (disabling the focused submit button drops focus;
         re-enabling it in finally does not restore it), so keyboard
         / SR users lost their place. Clear the password (the email
         and the localised role=alert + aria-invalid/describedby
         from showError above stay untouched — a programmatic value
         set fires no "input" event, so the error is not cleared),
         re-mask it if the visibility toggle had revealed it, and
         put focus back on the password field ready for a retype.
         Council L34 FIX FE-3 (E3 P3-2): the same applied to every
         other login failure — a mocked 429/500 kept the typed
         password, focus fell to <body>, and typing then went
         nowhere, so the form's input listener never cleared the
         stale error. Any failed login now gets the 401 treatment:
         password cleared + re-masked + refocused, and the first
         keystroke clears the error via that same input listener. */
      if (isLogin && pwInput) {
        pwInput.value = "";
        if (pwInput.type !== "password") {
          pwInput.type = "password";
          if (pwToggle) {
            pwToggle.setAttribute("aria-pressed", "false");
            pwToggle.setAttribute("aria-label", local("Show password"));
            pwToggle.innerHTML = ICON_EYE;
          }
        }
        pwInput.focus();
      }
    } finally {
      authSubmitInFlight = false;
      submit.disabled = false;
      submit.classList.remove("is-loading");
      submit.innerHTML = submitHtml;
    }
  });

  if (presetEmail) {
    const emailInput = form.querySelector('input[name="email"]');
    if (emailInput) emailInput.value = presetEmail;
  }
  if (!dialog.open) dialog.showModal();
  const first = presetEmail && isLogin
    ? form.querySelector('input[name="password"]')
    : form.querySelector("input");
  if (first) first.focus();
  return true;
}

function authReturnTo() {
  const page = new URL(location.href);
  const next = page.searchParams.get("next");
  if (page.pathname !== "/commerce.html" || page.searchParams.get("view") !== "account" || !next?.startsWith("/")) {
    return "";
  }
  try {
    const target = new URL(next, page.origin);
    if (target.origin === page.origin && ["/affiliate.html", "/admin.html"].includes(target.pathname)) {
      return target.pathname + target.search + target.hash;
    }
  } catch {
    // A malformed return path should never interrupt a successful sign-in.
  }
  return "";
}

/** Open the sign-in modal. Safe to call repeatedly; no-ops if already open. */
export function showLogin() {
  return render("login");
}

/** Open the create-account modal. Safe to call repeatedly; no-ops if already open. */
export function showRegister() {
  return render("register");
}

/**
 * Gate for checkout / orders / other authed flows.
 * @returns {boolean} true when logged in; otherwise opens the sign-in
 *   modal and returns false.
 */
export function requireAuth() {
  if (isLoggedIn()) return true;
  showLogin();
  return false;
}

// A 401 from an authed call (expired/revoked token) opens sign-in.
window.addEventListener("nook:auth-required", () => showLogin());

// Reset the open-mode guard when the user closes the dialog themselves.
// Also strips the premium presentation (so the next non-auth dialog use
// is a drawer again), releases the scroll lock and restores focus.
document.addEventListener("close", (event) => {
  const found = findDialog();
  if (found && event.target === found.dialog) {
    currentMode = null;
    found.dialog.classList.remove("auth-premium");
    /* Council L5 (SFE3, E8-P3-1): hand the dialog's labelling back.
       The old restore re-pointed aria-labelledby at the panel-head
       title while it was still empty (render() emptied it and nothing
       put the text back), and skipped entirely when no title element
       existed — leaving labelledby stuck at "auth-form-title", an id
       that vanishes when the next dialog use rewrites the body. So:
       restore the saved title text, then restore the saved labelledby
       — or drop the attribute when the dialog had none (commerce's
       #suite-dialog carries none in its static markup). Runs only
       for a close that follows an auth entry (authLabelSaved), never
       for an unrelated dialog close. */
    if (authLabelSaved) {
      if (found.title && prevPanelTitleText != null) found.title.textContent = prevPanelTitleText;
      /* Council L6 (SFE3, E3-P3): restore the saved labelledby ONLY
         when every id it names still exists in the DOM — index.html's
         #panel carries a static aria-labelledby="panel-title", but
         #panel-title is created lazily by market.js panelTitle() on
         first panel open, so restoring it after an auth-first-use
         close pointed at a missing id (R2's "null" was the same dialog
         on commerce, which carries no static labelledby at all). A
         dangling reference is worse than none: drop ids with no live
         element, and drop the attribute entirely when none survive.
         The next panel use re-derives its own labelling (market.js
         panelTitle() creates the title; suite.js modal() re-derives
         labelledby on every open and clears it on close). */
      const liveIds = String(prevDialogLabelledby ?? "")
        .split(/\s+/)
        .filter((id) => id && document.getElementById(id));
      if (liveIds.length) found.dialog.setAttribute("aria-labelledby", liveIds.join(" "));
      else found.dialog.removeAttribute("aria-labelledby");
      authLabelSaved = false;
    }
    document.body.classList.remove("auth-modal-open");
    document.documentElement.classList.remove("auth-modal-open");
    authScrollLockY = null; /* release the scroll guard */
    /* Council L4 SFE3: put the page toast back where it lived if a
       social click borrowed it into the dialog, so later page toasts
       still show in their normal spot. */
    restoreSocialToast();
    /* Council L1 F8: restore focus to the VISIBLE trigger — the header
       .market-account button — not the dropdown item that opened the
       modal (hidden after close, so the old lastFocused.focus() fell
       through to <body> and keyboard users lost their place). */
    const target = visibleFocusTarget();
    if (target) {
      target.focus();
      if (document.activeElement !== target) {
        /* Invoker still disabled at close (its in-flight finally has
           not re-enabled it yet, or it stays disabled): retry next
           frame, then fall back to the account button rather than
           leaving focus on <body>. Only while focus is unclaimed. */
        requestAnimationFrame(() => {
          if (document.activeElement !== document.body) return;
          if (document.contains(target)) target.focus();
          if (document.activeElement === document.body) {
            const accountBtn = document.querySelector(".market-account");
            if (accountBtn && accountBtn !== target) accountBtn.focus();
          }
        });
      }
    }
    lastFocused = null;
  }
}, true);
