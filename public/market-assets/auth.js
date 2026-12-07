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
// shows a small "Social login coming soon" note inside the modal.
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

import { isLoggedIn, login, register } from "./api.js";
import { label as local, storeLanguage } from "./store-language.js";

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
export async function demoSellerLogin(email = DEMO_SELLER_EMAIL) {
  await login(email, DEMO_SELLER_PASSWORD);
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
let lastFocused = null; // element that opened the modal — focus returns here on close.
let backdropBound = false; // backdrop-click handler is attached once per dialog.
let trapBound = false; // Tab-trap handler is attached once per dialog.
let socialNoteTimer = null; // hides the "social login coming soon" note again.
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
  const accountBtn = document.querySelector(".market-account");
  if (accountBtn && accountBtn.getBoundingClientRect().width > 0 && accountBtn.getBoundingClientRect().height > 0) return accountBtn;
  if (lastFocused && document.contains(lastFocused)) {
    const r = lastFocused.getBoundingClientRect?.();
    if (r && r.width > 0 && r.height > 0) return lastFocused;
  }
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

function render(mode) {
  const found = findDialog();
  if (!found || !found.dialog || !found.body) return false;
  const { dialog, title, body } = found;
  // Already showing this exact form — leave it (and any typed input) alone.
  if (dialog.open && currentMode === mode) return true;
  const wasOpen = dialog.open;
  currentMode = mode;
  const isLogin = mode === "login";
  const isBn = storeLanguage() === "bn";
  if (title) title.textContent = isLogin ? local("Sign in to Nook") : local("Create your Nook account");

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
      `<p class="auth-brand-desc">${local("Sign in to continue your shopping journey with the best deals.")}</p>` +
      `<div class="auth-features">` +
        `<div class="auth-feature"><span class="auth-feature-icon">${ICON_BOLT}</span><span>${local("Exclusive Deals")}</span></div>` +
        `<div class="auth-feature"><span class="auth-feature-icon">${ICON_SHIELD}</span><span>${local("Secure & Trusted")}</span></div>` +
        `<div class="auth-feature"><span class="auth-feature-icon">${ICON_HEADSET}</span><span>${local("24/7 Support")}</span></div>` +
      `</div>` +
      `<div class="auth-illustration">${ILLUSTRATION_SVG}</div>` +
    `</aside>` +
    `<div class="auth-form-col">` +
      `<button class="auth-close" type="button" data-auth-close aria-label="${local("Close")}">${ICON_X}</button>` +
      `<h2 class="auth-form-title">${isLogin ? local("Sign in to Nook") : local("Create your Nook account")}</h2>` +
      `<p class="auth-form-sub">${isLogin ? local("Enter your details to continue") : local("Create your account to start shopping")}</p>` +
      `<form class="suite-form" data-auth-form="${mode}">` +
      (isLogin
        ? ""
        : `<label><span class="auth-field-label">${local("Full name")}</span><span class="auth-input-wrap auth-input-wrap--plain"><input name="name" type="text" autocomplete="name" required maxlength="70" placeholder="${local("Your name")}"></span></label>`) +
      `<label><span class="auth-field-label">${ICON_ENVELOPE}${local("Email")}</span><span class="auth-input-wrap">${ICON_ENVELOPE}<input name="email" type="email" autocomplete="email" required maxlength="120" placeholder="you@example.com"></span></label>` +
      `<label><span class="auth-field-label">${ICON_LOCK}${local("Password")}</span><span class="auth-input-wrap">${ICON_LOCK}<input name="password" type="password" autocomplete="${isLogin ? "current-password" : "new-password"}" required minlength="8" maxlength="128" placeholder="${local("At least 8 characters")}"><button class="auth-pw-toggle" type="button" data-auth-pw-toggle aria-label="${local("Show password")}" aria-pressed="false">${ICON_EYE}</button></span></label>` +
      (isLogin
        ? ""
        : `<label><span class="auth-field-label">${local("Phone (optional)")}</span><span class="auth-input-wrap auth-input-wrap--plain"><input name="phone" type="tel" autocomplete="tel" maxlength="20" placeholder="01XXXXXXXXX"></span></label>`) +
      `<p class="panel-note auth-error" role="alert" data-auth-error hidden></p>` +
      `<button class="solid auth-submit" type="submit">${ICON_LOGIN}<span>${isLogin ? local("Sign in") : local("Create account")}</span></button>` +
      `</form>` +
      // Social login (user order 2026-12-06): shown in BOTH modes, same
      // row — sign-in and register share the primary-button position, so
      // the section sits identically after it. Buttons are coming-soon
      // placeholders (no OAuth wired yet): the title/tooltip and the
      // aria-label say "coming soon", click shows the muted note below,
      // never attempts auth. They are deliberately NOT disabled (a
      // disabled button could not be clicked to show the note, and
      // aria-disabled would mislead assistive tech about a button that
      // does act) — the coming-soon affordance is the tooltip + note.
      `<div class="auth-social">` +
        `<div class="auth-divider"><span></span>${local("or continue with")}<span></span></div>` +
        `<div class="auth-social-row">` +
          `<button class="auth-social-btn" type="button" data-social="google" aria-label="${local("Continue with Google")} — ${local("Coming soon")}" title="${local("Continue with Google")} — ${local("Coming soon")}">${ICON_GOOGLE}</button>` +
          `<button class="auth-social-btn" type="button" data-social="github" aria-label="${local("Continue with GitHub")} — ${local("Coming soon")}" title="${local("Continue with GitHub")} — ${local("Coming soon")}">${ICON_GITHUB}</button>` +
          `<button class="auth-social-btn" type="button" data-social="apple" aria-label="${local("Continue with Apple")} — ${local("Coming soon")}" title="${local("Continue with Apple")} — ${local("Coming soon")}">${ICON_APPLE}</button>` +
        `</div>` +
        `<p class="auth-social-note" data-social-note hidden>${local("Social login coming soon")}</p>` +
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
    /* T1 (Loop 17 P3): the backend prefixes auth failures with its
       status ("unauthorized: invalid email or password") — strip that
       prefix so the user-facing error reads like a sentence. */
    const clean = String(message || "").replace(/^[a-z_]+: /, "");
    errorEl.textContent = clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : message;
    errorEl.hidden = false;
  };

  body.querySelector("[data-auth-close]").addEventListener("click", () => dialog.close());

  body.querySelector("[data-auth-switch]").addEventListener("click", () => {
    render(isLogin ? "register" : "login");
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
  // No OAuth is wired, so a click must never attempt auth, navigate, or
  // throw — it shows the small muted note for a few seconds instead.
  // Buttons stay focusable/clickable on purpose (a disabled button could
  // not show the note); the title/tooltip + aria-label say "coming soon".
  body.querySelectorAll("[data-social]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const note = body.querySelector("[data-social-note]");
      if (!note) return;
      note.hidden = false;
      clearTimeout(socialNoteTimer);
      socialNoteTimer = setTimeout(() => { note.hidden = true; }, 2600);
    });
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorEl.hidden = true;
    const submit = form.querySelector("[type='submit']");
    const submitHtml = submit.innerHTML;
    submit.disabled = true;
    submit.classList.add("is-loading");
    submit.innerHTML = `<span class="auth-spinner" aria-hidden="true"></span><span>${isLogin ? local("Signing in…") : local("Creating account…")}</span>`;
    try {
      const data = new FormData(form);
      const email = String(data.get("email") || "").trim();
      const password = String(data.get("password") || "");
      const name = String(data.get("name") || "").trim();
      const phone = String(data.get("phone") || "").trim();
      /* Client-side validation with clear errors — the server re-validates
         everything and is the authority; this only catches typos early. */
      if (!/^\S+@\S+\.\S+$/.test(email)) {
        showError(local("Enter a valid email address, e.g. you@example.com."));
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
      dialog.close();
      currentMode = null;
      window.dispatchEvent(new CustomEvent("nook:auth-changed"));
    } catch (err) {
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
  const first = form.querySelector("input");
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
    document.body.classList.remove("auth-modal-open");
    document.documentElement.classList.remove("auth-modal-open");
    authScrollLockY = null; /* release the scroll guard */
    /* Council L1 F8: restore focus to the VISIBLE trigger — the header
       .market-account button — not the dropdown item that opened the
       modal (hidden after close, so the old lastFocused.focus() fell
       through to <body> and keyboard users lost their place). */
    const target = visibleFocusTarget();
    if (target) target.focus();
    lastFocused = null;
  }
}, true);
