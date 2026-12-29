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
// SOCIAL LOGIN (user order 2026-12-06 ~13:30, voice): Google/Facebook/Apple
// buttons ARE rendered, as coming-soon placeholders — OAuth is not wired
// yet (testing phase, implement later). They never attempt auth: click
// shows a small "Social login coming soon" note inside the modal plus
// the page toast with the same message (Council L4 SFE3 P3).
// Imports api.js; api.js only ever imports this module lazily (inside its
// 401 handler), so there is no static import cycle.
//
// Demo seller login removed entirely 2026-12-18 (scan): no demo
// credential ships in public JS.
// REMOVED FROM THIS MODAL 2026-12-06 per the user's order: no demo
// block, no demo button, no demo password is shown in sign-in/register —
// the modal is real login only. The backend demo accounts themselves are
// untouched; only this modal stopped exposing them.

import { clearToken, confirmEmailVerification, confirmPasswordReset, isLoggedIn, login, me, register, requestPasswordReset, resendEmailVerification, setToken } from "./api.js";
import { label as local, storeLanguage, t } from "./store-language.js";

/* Social OAuth return (2026-12-10): backend redirects to
   /#auth_token=<jwt> on success or /#auth_error=<code> on failure.
   Store the token via api.js setToken(), strip the fragment so the
   token never sits in the URL/history, then reload so every header/
   account surface re-renders signed-in. Errors toast after reload. */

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
  if (!tokenMatch && !errorMatch) {
    try {
      const savedError = sessionStorage.getItem("nook-auth-error");
      if (savedError) {
        sessionStorage.removeItem("nook-auth-error");
        window.addEventListener("DOMContentLoaded", () => {
          const toast = document.getElementById("toast") ?? document.getElementById("suite-toast");
          if (!toast) return;
          const plain = {
            token_exchange_failed: "Google/Facebook sign-in failed: our server could not reach the provider. The admin has been notified — please try again in a few minutes.",
            profile_fetch_failed: "Social sign-in failed: we could not read your profile. Please try again.",
            access_denied: "Social sign-in was cancelled. Try again and allow access to continue.",
            email_already_registered: "This email already has a Nook account. Sign in with your password, or verify the email first.",
            account_suspended: "This account is suspended. Contact Nook Support.",
          }[savedError];
          toast.textContent = local(plain || "Social login failed. Please try again.");
          toast.classList.add("visible");
          setTimeout(() => toast.classList.remove("visible"), 3200);
        });
      }
    } catch {}
    return;
  }
  try { history.replaceState(null, "", window.location.pathname + window.location.search); } catch {}
  if (!consumeOAuthFlow()) {
    // Planted fragment (no flow started here): drop it, keep any
    // existing session exactly as it was.
    try { sessionStorage.setItem("nook-auth-error", "invalid_token"); } catch {}
    return;
  }
  if (tokenMatch) {
    /* Scan 2026-12-18 (login CSRF hardening): never store a fragment
       token unverified — confirm it against /auth/me first and drop
       it on 401/403. (The real binding is server-side: OAuth state
       nonce cookie. This stops garbage/expired planted tokens from
       becoming the stored session.) A network error keeps the token:
       it was just issued by our own callback. */
    let token = "";
    try { token = decodeURIComponent(tokenMatch[1]); } catch {}
    if (token) setToken(token);
    me()
      .catch((err) => {
        if (err?.status === 401 || err?.status === 403) {
          clearToken();
          try { sessionStorage.setItem("nook-auth-error", "invalid_token"); } catch {}
        }
      })
      .finally(() => window.location.reload());
    return;
  }
  try { sessionStorage.setItem("nook-auth-error", decodeURIComponent(errorMatch[1])); } catch {}
  window.location.reload();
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
   (multicolour), Facebook "f" mark, Apple logo. Fill icons, not stroke. */
const ICON_GOOGLE = `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"/><path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z"/><path fill="#FBBC05" d="M5.27 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.98-3.09z"/><path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.98 3.09C6.22 6.86 8.87 4.75 12 4.75z"/></svg>`;
const ICON_FACEBOOK = `<svg viewBox="0 0 24 24" fill="#1877F2" aria-hidden="true"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>`;
const ICON_APPLE = `<svg viewBox="0 0 24 24" fill="#000000" aria-hidden="true"><path d="M17.05 20.28c-.98.95-2.05.8-3.08.35-1.09-.46-2.09-.48-3.24 0-1.44.62-2.2.44-3.06-.35C2.79 15.25 3.51 7.59 9.05 7.31c1.35.07 2.29.74 3.08.74.78 0 2.24-.93 3.98-.79 1.71.14 2.9.83 3.71 2.11-3.3 1.96-2.76 6.23.5 7.44-.6 1.57-1.38 3.13-3.27 3.47ZM12.03 7.25c-.15-2.23 1.66-4.07 3.74-4.25.29 2.58-2.34 4.5-3.74 4.25Z"/></svg>`;

/* Left-panel illustration: flat premium white shopping bag with black
   handles + "nook." print, floating cart card, orange % tag. Pure SVG,
   aria-hidden — decor only, no stock imagery. */
const ILLUSTRATION_SVG = `
<svg viewBox="0 0 340 240" aria-hidden="true">
  <ellipse cx="150" cy="222" rx="112" ry="9" fill="#F45116" opacity="0.12"/>
  <ellipse cx="272" cy="196" rx="34" ry="5" fill="#F45116" opacity="0.10"/>
  <path d="M70 92 L250 92 L238 210 Q237 219 227 219 L93 219 Q83 219 82 210 Z" fill="#FFE9DD"/>
  <path d="M80 94 L240 94 L230 210 Q229 219 219 219 L101 219 Q91 219 90 210 Z" fill="#FFFFFF" stroke="#FFD2BD" stroke-width="1.5"/>
  <path d="M122 96 C122 54 152 54 152 96" fill="none" stroke="#121820" stroke-width="5" stroke-linecap="round"/>
  <path d="M168 96 C168 54 198 54 198 96" fill="none" stroke="#121820" stroke-width="5" stroke-linecap="round"/>
  <circle cx="122" cy="98" r="4" fill="#121820"/><circle cx="152" cy="98" r="4" fill="#121820"/>
  <circle cx="168" cy="98" r="4" fill="#121820"/><circle cx="198" cy="98" r="4" fill="#121820"/>
  <text x="160" y="172" text-anchor="middle" font-family="Bricolage, 'Plus Jakarta Sans', sans-serif" font-size="36" font-weight="800" fill="#121820">nook<tspan fill="#FF641F">.</tspan></text>
  <g transform="rotate(-8 274 74)">
    <rect x="238" y="42" width="74" height="64" rx="14" fill="#FFFFFF" stroke="#FFD2BD" stroke-width="1.5"/>
    <g stroke="#F45116" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round">
      <path d="M254 62h24l-3 14h-18Z"/><path d="M256 62l-3-8h-5"/><circle cx="261" cy="82" r="1.6" fill="#F45116"/><circle cx="272" cy="82" r="1.6" fill="#F45116"/>
    </g>
  </g>
  <g transform="rotate(10 268 158)">
    <rect x="242" y="132" width="52" height="52" rx="14" fill="#FF4B18"/>
    <text x="268" y="166" text-anchor="middle" font-family="Bricolage, 'Plus Jakarta Sans', sans-serif" font-size="26" font-weight="800" fill="#FFFFFF">%</text>
  </g>
</svg>`;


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

let currentMode = null; // "login" | "register" | "verify" | null — guards double-open.
/* P1 wave 2: email verification/claim form state, set before
   render("verify"): prefilled email, whether this is a claim (new
   password required), and an optional notice line (e.g. the register
   claim message). Emails carry the raw token; the user pastes it. */
let verifyState = { email: "", claim: false, notice: "" };
let resetState = { email: "" }; // password-reset mode prefill
let lastFocused = null; // element that opened the modal — focus returns here on close.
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
function showAuthToast(message) {
  const toast = document.getElementById("toast") ?? document.getElementById("suite-toast");
  if (!toast) return;
  const found = findDialog();
  if (found?.dialog?.open && toast.parentElement !== found.dialog) {
    socialToastHome = { parent: toast.parentElement, next: toast.nextSibling };
    found.dialog.appendChild(toast);
  }
  toast.textContent = message;
  toast.classList.add("visible");
  clearTimeout(socialToastTimer);
  socialToastTimer = setTimeout(() => {
    toast.classList.remove("visible");
    restoreSocialToast();
  }, 2400);
}
function showSocialSoonToast() {
  showAuthToast(local("Social login coming soon"));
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
let authBodyLock = null;
function lockAuthScroll() {
  if (authBodyLock) return;
  const y = window.scrollY;
  const scrollbar = Math.max(0, window.innerWidth - document.documentElement.clientWidth);
  authBodyLock = { y, style: document.body.getAttribute("style") };
  authScrollLockY = y;
  Object.assign(document.body.style, {
    position: "fixed", top: `-${y}px`, left: "0", right: "0", width: "100%",
    overflow: "hidden", paddingRight: scrollbar ? `${scrollbar}px` : ""
  });
}
function unlockAuthScroll() {
  if (!authBodyLock) return;
  const { y, style } = authBodyLock;
  authBodyLock = null; authScrollLockY = null;
  if (style == null) document.body.removeAttribute("style");
  else document.body.setAttribute("style", style);
  window.scrollTo({ top: y, left: 0, behavior: "instant" });
}

/* Council L1 F8/F9: the element that opened the modal is the Sign in /
   Register item inside the Account dropdown — hidden once the modal
   closes, so focusing it drops focus to <body>. Resolve the VISIBLE
   trigger instead: the header .market-account button. */
function visibleFocusTarget() {
  const accountBtn = document.querySelector(".market-account");
  if (accountBtn && accountBtn.getBoundingClientRect().width > 0 && accountBtn.getBoundingClientRect().height > 0) return accountBtn;
  if (lastFocused && document.contains(lastFocused)) {
    const r = lastFocused.getBoundingClientRect?.();
    if (r && r.width > 0 && r.height > 0) return lastFocused;
  }
  return null;
}
/* Council L1 F9: trap Tab inside the open auth dialog — the old code
   let Tab walk out after the last focusable (Google → Facebook → Apple →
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
   server wire format, not UI copy keys. Unknown messages fall through
   unchanged (capitalised), so a new backend error still shows. */
const AUTH_ERRORS = {
  /* Council L14 (FE-3): a malformed-envelope 401 (no error.message)
     surfaces api.js's statusText fallback, the bare word
     "Unauthorized" — without this key it showed raw English in BN.
     In the sign-in/register modal a bare 401 is a credential verdict,
     so map it to the same copy as the real backend message. */
  "unauthorized": ["Invalid email or password", "ভুল ইমেইল বা পাসওয়ার্ড।"],
  "invalid email or password": ["Invalid email or password", "ভুল ইমেইল বা পাসওয়ার্ড।"],
  "password did not match; if you signed up with google, use the google button": ["Password did not match. If you signed up with Google, use the Google button below.", "পাসওয়ার্ড মেলেনি। Google দিয়ে অ্যাকাউন্ট খুলে থাকলে নিচের Google বাটন ব্যবহার করুন।"],
  "invalid email address": ["Invalid email address.", "সঠিক ইমেইল ঠিকানা লিখুন।"],
  "name must not be empty": ["Name must not be empty.", "নাম খালি রাখা যাবে না।"],
  "password must be at least 8 characters": ["Password must be at least 8 characters.", "পাসওয়ার্ড কমপক্ষে ৮ অক্ষরের হতে হবে।"],
  "password must be at most 128 characters": ["Password must be at most 128 characters.", "পাসওয়ার্ড সর্বোচ্চ ১২৮ অক্ষরের হতে পারে।"],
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
  /* P1 wave 2: email verification / claim errors. */
  "invalid or expired verification token": ["That verification token is invalid or has expired. Request a new one and try again.", "এই যাচাই টোকেনটি ভুল বা মেয়াদ শেষ। নতুন টোকেন চেয়ে আবার চেষ্টা করুন।"],
  "new_password is required to claim this account": ["Set a new password to claim this account.", "অ্যাকাউন্টটি দাবি করতে নতুন পাসওয়ার্ড সেট করুন।"],
  "new_password is required: enter your current password to verify, or set a new password to claim this account": ["Enter your current password to verify and keep your account, or set a new password to claim it.", "অ্যাকাউন্ট রাখতে বর্তমান পাসওয়ার্ড দিয়ে যাচাই করুন, অথবা দাবি করতে নতুন পাসওয়ার্ড সেট করুন।"],
  "an unverified account with this email already exists. we emailed a claim token to this address; use it to claim the account and set your password, or sign in if it is yours.": ["An unverified account with this email already exists. We emailed a claim token to this address — enter it below and set your password, or sign in if the account is yours.", "এই ইমেইলে একটি যাচাই-না-করা অ্যাকাউন্ট ইতিমধ্যে আছে। আমরা এই ঠিকানায় একটি দাবি টোকেন পাঠিয়েছি — নিচে টোকেনটি দিয়ে আপনার পাসওয়ার্ড সেট করুন, অথবা অ্যাকাউন্টটি আপনার হলে সাইন ইন করুন।"],
};
function localAuthError(message) {
  /* Strip the backend envelope prefix — including the multi-word ones
     ("bad request:", "too many requests:") the old /^[a-z_]+: / missed. */
  const clean = String(message || "").trim()
    .replace(/^(unauthorized|bad request|conflict|forbidden|not found|too many requests|method not allowed|internal error):\s*/i, "");
  const pair = AUTH_ERRORS[clean.toLowerCase()];
  if (pair) return t(pair[0], pair[1]);
  return clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : message;
}

function render(mode) {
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
  const isVerify = mode === "verify";
  const isReset = mode === "reset";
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
  const brandHeading = isReset
    ? (isBn ? t("Reset your password", "পাসওয়ার্ড রিসেট করুন") : `Reset your<br><span class="auth-accent">password</span>`)
    : isVerify
    ? (isBn ? t("Verify your email", "আপনার ইমেইল যাচাই করুন") : `Verify your<br><span class="auth-accent">email</span>`)
    : isLogin
    ? (isBn ? local("Welcome Back to Nook") : `Welcome Back<br>to <span class="auth-accent">Nook</span>`)
    : (isBn ? local("Join Nook") : `Join <span class="auth-accent">Nook</span>`);

  body.innerHTML =
    `<div class="auth-modal-inner auth-mode-${mode}">` +
    `<aside class="auth-brand">` +
      `<div class="auth-brand-blob" aria-hidden="true"></div>` +
      `<div class="auth-brand-logo">nook<span class="auth-dot">.</span></div>` +
      `<h2 class="auth-brand-heading">${brandHeading}</h2>` +
      `<p class="auth-brand-desc">${isReset ? t("We email a one-time reset token to your account address. It expires in 1 hour.", "আমরা আপনার অ্যাকাউন্টের ঠিকানায় একবার ব্যবহারের রিসেট টোকেন ইমেইল করি। এটি ১ ঘণ্টায় মেয়াদ শেষ হয়।") : isVerify ? t("Seller, affiliate and money-benefit features need a verified email. The token we emailed you proves this inbox is yours.", "বিক্রেতা, অ্যাফিলিয়েট ও অর্থ-সুবিধার ফিচারের জন্য যাচাই করা ইমেইল লাগবে। আমরা যে টোকেনটি ইমেইল করেছি, সেটাই প্রমাণ করে এই ইনবক্সটি আপনার।") : isLogin ? local("Sign in to continue your shopping journey with the best deals.") : (isBn ? "সেরা ডিলসহ আপনার কেনাকাটার যাত্রা শুরু করতে অ্যাকাউন্ট তৈরি করুন।" : "Create your account to start your shopping journey with the best deals.")}</p>` +
      `<div class="auth-features">` +
        `<div class="auth-feature"><span class="auth-feature-icon">${ICON_BOLT}</span><span>${local("Exclusive Deals")}</span></div>` +
        `<div class="auth-feature"><span class="auth-feature-icon">${ICON_SHIELD}</span><span>${local("Secure & Trusted")}</span></div>` +
        `<div class="auth-feature"><span class="auth-feature-icon">${ICON_HEADSET}</span><span>${local("Help center")}</span></div>` +
      `</div>` +
      `<div class="auth-illustration">${ILLUSTRATION_SVG}</div>` +
    `</aside>` +
    `<div class="auth-form-col">` +
      `<button class="auth-close" type="button" data-auth-close aria-label="${local("Close")}">${ICON_X}</button>` +
      `<h2 class="auth-form-title" id="auth-form-title">${isReset ? t("Reset your password", "পাসওয়ার্ড রিসেট করুন") : isVerify ? (verifyState.claim ? t("Claim your account", "আপনার অ্যাকাউন্ট দাবি করুন") : t("Verify your email", "আপনার ইমেইল যাচাই করুন")) : isLogin ? local("Sign in to Nook") : local("Create your Nook account")}</h2>` +
      `<p class="auth-form-sub">${isReset ? t("Enter your email, request a reset token, then paste it here with a new password.", "ইমেইল লিখুন, রিসেট টোকেন চান, তারপর নতুন পাসওয়ার্ডসহ এখানে পেস্ট করুন।") : isVerify ? t("Enter the token from the email we sent you. It expires in 24 hours and can be used once.", "আমরা যে ইমেইল পাঠিয়েছি, সেখানকার টোকেনটি লিখুন। এটি ২৪ ঘণ্টায় মেয়াদ শেষ হয় এবং একবারই ব্যবহার করা যায়।") : isLogin ? local("Enter your details to continue") : local("Create your account to start shopping")}</p>` +
      (isVerify ? `<p class="panel-note" data-auth-notice hidden></p>` : "") +
      `<form class="suite-form" data-auth-form="${mode}">` +
      (isLogin || isVerify || isReset
        ? ""
        : `<label><span class="auth-field-label">${local("Full name")}</span><span class="auth-input-wrap auth-input-wrap--plain"><input name="name" type="text" autocomplete="name" required maxlength="70" placeholder="${local("Your name")}"></span></label>`) +
      `<label><span class="auth-field-label">${local("Email")}</span><span class="auth-input-wrap">${ICON_ENVELOPE}<input name="email" type="email" autocomplete="email" required maxlength="120" placeholder="you@example.com"></span></label>` +
      (isVerify || isReset
        ? `<label><span class="auth-field-label">${isReset ? t("Reset token", "রিসেট টোকেন") : t("Verification token", "যাচাই টোকেন")}</span><span class="auth-input-wrap auth-input-wrap--plain"><input name="token" type="text" autocomplete="one-time-code" required maxlength="200" placeholder="${t("Paste the token from your email", "ইমেইল থেকে টোকেনটি পেস্ট করুন")}"></span></label>` +
          `<label><span class="auth-field-label">${isReset ? t("New password", "নতুন পাসওয়ার্ড") : t("Password", "পাসওয়ার্ড")}</span><span class="auth-input-wrap">${ICON_LOCK}<input name="new_password" type="password" autocomplete="${isReset ? "new-password" : "current-password"}" required minlength="8" maxlength="128" placeholder="${isReset ? local("At least 8 characters") : t("The password you registered with", "নিবন্ধনের পাসওয়ার্ড")}"></span></label>` +
          (isReset
            ? `<p class="panel-note" style="margin:0">${t("Resetting signs out every existing session.", "রিসেট করলে সব বিদ্যমান সেশন সাইন আউট হয়ে যাবে।")}</p>` +
              `<p class="panel-note" style="margin:0"><button class="text-button auth-switch-btn" type="button" data-auth-reset-request>${t("Email me a reset token", "আমাকে রিসেট টোকেন ইমেইল করুন")}</button></p>` +
              `<p class="panel-note" data-auth-reset-note role="status" hidden></p>`
            : `<p class="panel-note" style="margin:0">${t("Enter the password you registered with to verify and keep your account and store. A different password claims the account instead: it removes any sign-in and store set before verification and signs out other sessions.", "অ্যাকাউন্ট ও দোকান রাখতে নিবন্ধনের পাসওয়ার্ড দিয়ে যাচাই করুন। ভিন্ন পাসওয়ার্ড দিলে অ্যাকাউন্ট দাবি হবে: যাচাইয়ের আগের সাইন-ইন ও দোকান মুছে যাবে এবং অন্য সেশন সাইন আউট হবে।")}</p>`)
        : `<label><span class="auth-field-label">${local("Password")}</span><span class="auth-input-wrap">${ICON_LOCK}<input name="password" type="password" autocomplete="${isLogin ? "current-password" : "new-password"}" required minlength="8" maxlength="128" placeholder="${local("At least 8 characters")}"><button class="auth-pw-toggle" type="button" data-auth-pw-toggle aria-label="${local("Show password")}" aria-pressed="false">${ICON_EYE}</button></span></label>`) +
      (isLogin || isVerify || isReset
        ? ""
        : `<label><span class="auth-field-label">${local("Phone (optional)")}</span><span class="auth-input-wrap auth-input-wrap--plain"><input name="phone" type="tel" autocomplete="tel" maxlength="20" placeholder="01XXXXXXXXX"></span></label>`) +
      `<p class="panel-note auth-error" role="alert" data-auth-error hidden></p>` +
      `<button class="solid auth-submit" type="submit">${ICON_LOGIN}<span>${isReset ? t("Reset password", "পাসওয়ার্ড রিসেট করুন") : isVerify ? (verifyState.claim ? t("Claim account", "অ্যাকাউন্ট দাবি করুন") : t("Verify email", "ইমেইল যাচাই করুন")) : isLogin ? local("Sign in") : local("Create account")}</span></button>` +
      `</form>` +
      (isVerify
        ? `<p class="panel-note auth-switch">` +
          (isLoggedIn() ? `<button class="text-button auth-switch-btn" type="button" data-auth-resend>${t("Resend verification email", "যাচাই ইমেইল আবার পাঠান")}</button>` : "") +
          `<button class="text-button auth-switch-btn" type="button" data-auth-verify-later>${t("Verify later", "পরে যাচাই করব")}</button></p>` +
          `<p class="panel-note" data-auth-resend-note hidden></p>`
        : "") +
      // Forgot password (scan 2026-12-18): backend reset is wired
      // (request + confirm, token by email) — open the reset form.
      (isLogin
        ? `<p class="panel-note auth-link-row auth-link-row--first"><button class="text-button auth-switch-btn" type="button" data-auth-forgot>${t("Forgot password?", "পাসওয়ার্ড ভুলে গেছেন?")}</button></p>` +
          /* P1 wave 2: returning claim/verify users enter their emailed
             token here without registering again. */
          `<p class="panel-note auth-link-row"><button class="text-button auth-switch-btn" type="button" data-auth-verify-link>${t("Have a verification or claim token?", "যাচাই বা দাবি টোকেন আছে?")}</button></p>`
        : "") +
      // Social login (user order 2026-12-06): shown in BOTH modes, same
      // row — sign-in and register share the primary-button position, so
      // the section sits identically after it. Buttons are coming-soon
      // placeholders (no OAuth wired yet): the title/tooltip and the
      // aria-label say "coming soon", click shows the muted note below
      // plus the page toast, never attempts auth. They are deliberately NOT disabled (a
      // disabled button could not be clicked to show the note, and
      // aria-disabled would mislead assistive tech about a button that
      // does act) — the coming-soon affordance is the tooltip + note.
      (isVerify || isReset ? "" :
      `<div class="auth-social">` +
        `<div class="auth-divider"><span></span>${local("or continue with")}<span></span></div>` +
        `<div class="auth-social-row">` +
          `<button class="auth-social-btn" type="button" data-social="google" aria-label="${local("Continue with Google")}" title="${local("Continue with Google")}">${ICON_GOOGLE}</button>` +
          `<button class="auth-social-btn" type="button" data-social="facebook" aria-label="${local("Continue with Facebook")}" title="${local("Continue with Facebook")}">${ICON_FACEBOOK}</button>` +
          `<button class="auth-social-btn" type="button" data-social="apple" aria-label="${local("Continue with Apple")} — ${local("Coming soon")}" title="${local("Continue with Apple")} — ${local("Coming soon")}">${ICON_APPLE}</button>` +
        `</div>` +
        `<p class="auth-social-note" data-social-note hidden>${local("Social login coming soon")}</p>` +
      `</div>`) +
      // NO demo seller block in this modal (removed 2026-12-06 per the
      // user's order — real login only). demoSellerLogin() is a
      // throwing stub since 2026-12-18 (credential was in public JS).
      `<p class="panel-note auth-switch">${isVerify || isReset ? "" : isLogin ? local("New to Nook? ") : local("Already have an account? ")}<button class="text-button auth-switch-btn" type="button" data-auth-switch>${isVerify || isReset ? t("Back to sign in", "সাইন ইনে ফিরুন") : isLogin ? local("Create an account") : local("Sign in")}${ICON_ARROW_RIGHT}</button></p>` +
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
lockAuthScroll();
  if (!wasOpen) lastFocused = document.activeElement;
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
  const showError = (message) => {
    /* T1 (Loop 17 P3): strip the backend status prefix so the error
       reads like a sentence. Council L13 (FE-3): known backend auth
       errors are also localised via localAuthError (BN in BN mode);
       client-side strings already arrive localised and pass through. */
    errorEl.textContent = localAuthError(message);
    errorEl.hidden = false;
  };

  body.querySelector("[data-auth-close]").addEventListener("click", () => dialog.close());

  body.querySelector("[data-auth-switch]").addEventListener("click", () => {
    render(isVerify || isReset ? "login" : isLogin ? "register" : "login");
  });

  /* P1 wave 2: verification/claim wiring. Email + notice are set via
     DOM properties (never interpolated into HTML), so a typed email
     cannot break out of the value attribute. */
  if (isVerify) {
    const emailInput = form.querySelector('input[name="email"]');
    if (emailInput && verifyState.email) emailInput.value = verifyState.email;
    const noticeEl = body.querySelector("[data-auth-notice]");
    if (noticeEl && verifyState.notice) {
      noticeEl.textContent = verifyState.notice;
      noticeEl.hidden = false;
    }
    body.querySelector("[data-auth-verify-later]")?.addEventListener("click", () => dialog.close());
    const resendBtn = body.querySelector("[data-auth-resend]");
    resendBtn?.addEventListener("click", async () => {
      const note = body.querySelector("[data-auth-resend-note]");
      resendBtn.disabled = true;
      try {
        const result = await resendEmailVerification();
        if (note) {
          note.textContent = result?.email_verified
            ? t("Your email is already verified.", "আপনার ইমেইল ইতিমধ্যে যাচাই করা আছে।")
            : result?.email_sent
              ? t("A new verification token was emailed to you.", "নতুন যাচাই টোকেন আপনার ইমেইলে পাঠানো হয়েছে।")
              : t("A fresh token was emailed recently — check your inbox, or wait a minute before resending.", "সম্প্রতি নতুন টোকেন ইমেইল করা হয়েছে — ইনবক্স দেখুন, অথবা আবার পাঠানোর আগে এক মিনিট অপেক্ষা করুন।");
          note.hidden = false;
        }
      } catch (err) {
        showError(err?.message || t("Could not resend the verification email. Please try again.", "যাচাই ইমেইল আবার পাঠানো যায়নি। আবার চেষ্টা করুন।"));
      } finally {
        resendBtn.disabled = false;
      }
    });
  }
  body.querySelector("[data-auth-verify-link]")?.addEventListener("click", () => {
    const typed = form.querySelector('input[name="email"]')?.value?.trim() || "";
    verifyState = { email: typed, claim: false, notice: "" };
    render("verify");
  });
  body.querySelector("[data-auth-forgot]")?.addEventListener("click", () => {
    resetState = { email: form.querySelector('input[name="email"]')?.value?.trim() || "" };
    render("reset");
  });
  if (isReset) {
    const emailInput = form.querySelector('input[name="email"]');
    if (emailInput && resetState.email) emailInput.value = resetState.email;
    const reqBtn = body.querySelector("[data-auth-reset-request]");
    reqBtn?.addEventListener("click", async () => {
      const email = form.querySelector('input[name="email"]')?.value?.trim() || "";
      const note = body.querySelector("[data-auth-reset-note]");
      if (!/^\S+@\S+\.\S+$/.test(email)) { showError(local("Enter a valid email address, e.g. you@example.com.")); return; }
      reqBtn.disabled = true;
      try {
        await requestPasswordReset(email);
        if (note) {
          /* Neutral wording: never reveal whether the account exists. */
          note.textContent = t("If an account exists for this email, a reset token is on its way — it expires in 1 hour. Paste it above with a new password.", "এই ইমেইলে অ্যাকাউন্ট থাকলে রিসেট টোকেন পাঠানো হচ্ছে — এটি ১ ঘণ্টায় মেয়াদ শেষ হবে। নতুন পাসওয়ার্ডসহ উপরে পেস্ট করুন।");
          note.hidden = false;
        }
        form.querySelector('input[name="token"]')?.focus();
      } catch (err) {
        showError(err?.message || t("Could not request a reset token. Please try again.", "রিসেট টোকেন চাওয়া যায়নি। আবার চেষ্টা করুন।"));
      } finally { reqBtn.disabled = false; }
    });
  }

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
  // No OAuth is wired, so a click must never attempt auth, navigate, or
  // throw — it shows the small muted note for a few seconds and fires
  // the page toast with the same localised message instead.
  // Buttons stay focusable/clickable on purpose (a disabled button could
  // not show the note); the title/tooltip + aria-label say "coming soon".
  body.querySelectorAll("[data-social]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const provider = btn.getAttribute("data-social");
      if (provider === "google" || provider === "facebook") {
        markOAuthFlow();
        window.location.href = `/api/v1/auth/${provider}` + (location.hostname.startsWith("seller") ? "?next=seller" : "");
        return;
      }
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
    errorEl.hidden = true;
    const submit = form.querySelector("[type='submit']");
    const submitHtml = submit.innerHTML;
    submit.disabled = true;
    let submittedEmail = "";
    submit.classList.add("is-loading");
    submit.innerHTML = `<span class="auth-spinner" aria-hidden="true"></span><span>${isReset ? t("Resetting…", "রিসেট করা হচ্ছে…") : isVerify ? t("Verifying…", "যাচাই করা হচ্ছে…") : isLogin ? local("Signing in…") : local("Creating account…")}</span>`;
    try {
      const data = new FormData(form);
      const email = String(data.get("email") || "").trim();
      submittedEmail = email;
      const password = String(data.get("password") || "");
      const name = String(data.get("name") || "").trim();
      const phone = String(data.get("phone") || "").trim();
      /* Client-side validation with clear errors — the server re-validates
         everything and is the authority; this only catches typos early. */
      if (!/^\S+@\S+\.\S+$/.test(email)) {
        showError(local("Enter a valid email address, e.g. you@example.com."));
        return;
      }
      if (isReset) {
        const token = String(data.get("token") || "").trim();
        const newPassword = String(data.get("new_password") || "");
        if (!token) { showError(t("Enter the reset token from your email — or request one above.", "ইমেইল থেকে রিসেট টোকেন লিখুন — অথবা উপরে চান।")); return; }
        if (newPassword.length < 8 || newPassword.length > 128) { showError(local("Password must be 8–128 characters.")); return; }
        await confirmPasswordReset({ email, token, newPassword });
        clearToken();
        dialog.close();
        currentMode = null;
        window.dispatchEvent(new CustomEvent("nook:auth-changed"));
        render("login");
        const loginEmail = body.querySelector('[data-auth-form] input[name="email"]');
        if (loginEmail) loginEmail.value = email;
        showAuthToast(t("Password reset — sign in with your new password.", "পাসওয়ার্ড রিসেট হয়েছে — নতুন পাসওয়ার্ড দিয়ে সাইন ইন করুন।"));
        return;
      }
      if (isVerify) {
        const token = String(data.get("token") || "").trim();
        const newPassword = String(data.get("new_password") || "");
        if (!token) {
          showError(t("Enter the verification token from your email.", "আপনার ইমেইল থেকে যাচাই টোকেনটি লিখুন।"));
          return;
        }
        if (!newPassword) {
          showError(t("Enter the password you registered with to verify, or a new password to claim this account.", "যাচাই করতে নিবন্ধনের পাসওয়ার্ড দিন, অথবা দাবি করতে নতুন পাসওয়ার্ড দিন।"));
          return;
        }
        if (newPassword && (newPassword.length < 8 || newPassword.length > 128)) {
          showError(local("Password must be 8–128 characters."));
          return;
        }
        const result = await confirmEmailVerification({ email, token, newPassword: newPassword || undefined });
        try { localStorage.removeItem("nook-market-seller-email-verify-pending"); } catch {}
        if (result?.claimed || result?.password_changed) {
          /* Claim (or a password set here) revokes every prior
             session server-side — drop the local token and send the
             user to sign in with the new password. */
          clearToken();
          dialog.close();
          currentMode = null;
          window.dispatchEvent(new CustomEvent("nook:auth-changed"));
          render("login");
          const loginEmail = body.querySelector('[data-auth-form] input[name="email"]');
          if (loginEmail) loginEmail.value = email;
          showAuthToast(result?.claimed
            ? t("Account claimed and email verified — sign in with your new password.", "অ্যাকাউন্ট দাবি ও ইমেইল যাচাই সম্পন্ন — নতুন পাসওয়ার্ড দিয়ে সাইন ইন করুন।")
            : t("Email verified and password changed — sign in again.", "ইমেইল যাচাই ও পাসওয়ার্ড পরিবর্তন সম্পন্ন — আবার সাইন ইন করুন।"));
        } else {
          dialog.close();
          currentMode = null;
          window.dispatchEvent(new CustomEvent("nook:auth-changed"));
          showAuthToast(t("Email verified. Thank you!", "ইমেইল যাচাই সম্পন্ন। ধন্যবাদ!"));
        }
        return;
      }
      if (isLogin) {
        if (!password) {
          showError(local("Enter your password."));
          return;
        }
        await login(email, password);
      } else {
        if (!name) {
          showError(local("Enter your full name."));
          return;
        }
        if (password.length < 8 || password.length > 128) {
          showError(local("Password must be 8–128 characters."));
          return;
        }
        if (phone && !/^01[3-9]\d{8}$/.test(phone)) {
          showError(local("Phone must be a BD mobile number, e.g. 01712345678."));
          return;
        }
        await register({ email, password, name, phone: phone || undefined });
      }
      /* P1 wave 2: a signed-in but email-unverified account (new
         password/Facebook signup) gets the verification form right
         away instead of a silent close — seller/affiliate/money
         features stay gated until the token is confirmed. A failed
         /me check never blocks the sign-in that just succeeded. */
      let emailUnverified = false;
      try {
        const profile = await me();
        emailUnverified = profile?.email_verified === false;
      } catch {}
      window.dispatchEvent(new CustomEvent("nook:auth-changed"));
      if (emailUnverified) {
        verifyState = {
          email,
          claim: false,
          notice: t("You're signed in, but your email is not verified yet. We emailed you a verification token — enter it here, or verify later.", "আপনি সাইন ইন করেছেন, কিন্তু ইমেইল এখনো যাচাই হয়নি। আমরা যাচাই টোকেন ইমেইল করেছি — এখানে লিখুন, অথবা পরে যাচাই করুন।"),
        };
        render("verify");
        return;
      }
      dialog.close();
      currentMode = null;
    } catch (err) {
      // Google-style existing-account flow: register with an email
      // that already has an account (409 = password did not verify;
      // a correct password signs in server-side) switches straight
      // to the sign-in form, email prefilled, password empty.
      /* P1 wave 2 claim path: register against an UNVERIFIED existing
         account emails a claim token instead of signing in — route
         straight to the claim form (token + new password), not to
         sign-in with a password the claimant may not own. */
      if (!isLogin && !isVerify && !isReset && err?.status === 409 && /claim token/i.test(err?.message || "")) {
        verifyState = { email: submittedEmail, claim: true, notice: localAuthError(err.message) };
        render("verify");
        return;
      }
      if (!isLogin && !isVerify && !isReset && err?.status === 409) {
        render("login");
        const loginForm = body.querySelector("[data-auth-form]");
        const emailInput = loginForm?.querySelector('input[name="email"]');
        const passwordInput = loginForm?.querySelector('input[name="password"]');
        const loginError = body.querySelector("[data-auth-error]");
        if (emailInput) emailInput.value = submittedEmail;
        if (loginError) {
          loginError.textContent = localAuthError(err?.message || "An account with this email already exists. Sign in instead.");
          loginError.hidden = false;
        }
        if (passwordInput) passwordInput.focus();
        return;
      }
      // ApiError carries the backend's message (e.g. "invalid email or
      // password"); network failures carry a plain message too.
      showError(err?.message || local("Something went wrong. Please try again."));
    } finally {
      submit.disabled = false;
      submit.classList.remove("is-loading");
      submit.innerHTML = submitHtml;
    }
  });

  if (!dialog.open) dialog.showModal();
  const first = isReset && resetState.email
    ? form.querySelector('input[name="token"]')
    : isVerify && verifyState.email
    ? form.querySelector('input[name="token"]')
    : form.querySelector("input");
  if (first) first.focus();
  return true;
}

/** Open the sign-in modal. Safe to call repeatedly; no-ops if already open. */
export function showLogin() {
  return render("login");
}

/** Open the create-account modal. Safe to call repeatedly; no-ops if already open. */
export function showRegister() {
  return render("register");
}

/** Open the email verification/claim form (P1 wave 2). */
export function showEmailVerification({ email = "", claim = false, notice = "" } = {}) {
  verifyState = { email, claim, notice };
  return render("verify");
}

/** Open the password-reset form (request token + confirm). */
export function showPasswordReset({ email = "" } = {}) {
  resetState = { email };
  return render("reset");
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
    unlockAuthScroll();
    /* Council L4 SFE3: put the page toast back where it lived if a
       social click borrowed it into the dialog, so later page toasts
       still show in their normal spot. */
    restoreSocialToast();
    /* Council L1 F8: restore focus to the VISIBLE trigger — the header
       .market-account button — not the dropdown item that opened the
       modal (hidden after close, so the old lastFocused.focus() fell
       through to <body> and keyboard users lost their place). */
    const target = visibleFocusTarget();
    if (target) target.focus();
    lastFocused = null;
  }
}, true);
