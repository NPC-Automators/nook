// Nook Market auth UI — W1 (frontend -> backend rewire).
// Login/register modal reusing the page's existing <dialog> and CSS classes
// only (panel-head / panel-body, suite-form, solid, text-button,
// panel-note) — no new styles, no visual redesign.
// Imports api.js; api.js only ever imports this module lazily (inside its
// 401 handler), so there is no static import cycle.
//
// Demo seller login (2026-11-29): the sign-in form — and only the sign-in
// form — also shows clearly-labelled one-click demo login buttons plus
// the demo credentials in plain sight, so the user can log in with one
// click or type them manually. It logs in through the REAL JWT auth API
// (POST /api/v1/auth/login); there is no demo bypass, no hardcoded token
// and no demo endpoint. After a demo login the browser lands on the
// Seller Center (/commerce.html?view=seller).
//   How to enable the demo accounts (contract §6.5): run the
//   demo-seller runbook (scripts/create-demo-sellers.sh) once against the
//   backend — it creates all three demo sellers through the real
//   registration + KYC + review workflow. Without that run the accounts
//   do not exist and the buttons' logins fail with the normal "invalid
//   email or password" error. Demo only: the accounts' stores/listings
//   are clearly demo data (emails demo-*@nook.demo).

import { isLoggedIn, login, register } from "./api.js";
import { label as local } from "./store-language.js";

// Demo seller credentials (slice B1). DEMO ONLY — clearly fake `.demo`
// domain; never use in production. Must match backend/src/seed.rs.
const DEMO_SELLER_EMAIL = "demo-seller@nook.demo";
const DEMO_SELLER_PASSWORD = "Demo-Seller-2026!";
// Demo sellers #2/#3 (contract §6.5): created through the real
// registration + KYC + review workflow by the demo-seller runbook
// (scripts/create-demo-sellers.sh), never by seed. All three share the
// documented demo password. Until the runbook has been run once against
// a database, these logins fail with "invalid email or password".
const DEMO_DIRECT_EMAIL = "demo-direct-seller@nook.demo";
const DEMO_BUSINESS_EMAIL = "demo-business-seller@nook.demo";
const DEMO_ACCOUNTS = [
  { email: DEMO_SELLER_EMAIL, label: "Demo seller login — Demo Store (verified)", store: "Demo Store" },
  // L15LOGIN: labels shortened — the old "(demo store — no products
  // yet)" parenthetical made buttons 2–3 wrap to 3 lines while button 1
  // wrapped to 2, so the three buttons had uneven heights (50/68/68px).
  // The note below already says the stores/listings are demo data.
  { email: DEMO_DIRECT_EMAIL, label: "Demo direct seller login — Demo Direct Store (pending verification)", store: "Demo Direct Store" },
  { email: DEMO_BUSINESS_EMAIL, label: "Demo business seller login — Demo Business Store (verification rejected)", store: "Demo Business Store" },
];

/** One-click demo seller login, also used by the Seller Center landing
 * (seller.js): real JWT login as a demo seller, then straight to the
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

function render(mode) {
  const found = findDialog();
  if (!found || !found.dialog || !found.body) return false;
  const { dialog, title, body } = found;
  // Already showing this exact form — leave it (and any typed input) alone.
  if (dialog.open && currentMode === mode) return true;
  currentMode = mode;
  const isLogin = mode === "login";
  if (title) title.textContent = isLogin ? local("Sign in to Nook") : local("Create your Nook account");
  body.innerHTML =
    `<form class="suite-form" data-auth-form="${mode}">` +
    (isLogin
      ? ""
      : `<label>${local("Full name")}<input name="name" type="text" autocomplete="name" required maxlength="70" placeholder="${local("Your name")}"></label>`) +
    `<label>${local("Email")}<input name="email" type="email" autocomplete="email" required maxlength="120" placeholder="you@example.com"></label>` +
    `<label>${local("Password")}<input name="password" type="password" autocomplete="${isLogin ? "current-password" : "new-password"}" required minlength="8" maxlength="128" placeholder="${local("At least 8 characters")}"></label>` +
    (isLogin
      ? ""
      : `<label>${local("Phone (optional)")}<input name="phone" type="tel" autocomplete="tel" maxlength="20" placeholder="01XXXXXXXXX"></label>`) +
    `<p class="panel-note" role="alert" data-auth-error hidden></p>` +
    `<button class="solid" type="submit">${isLogin ? local("Sign in") : local("Create account")}</button>` +
    // Demo seller login: sign-in form only, and only when logged out (the
    // modal only opens logged-out, but guard anyway so the button can
    // never appear for an already-logged-in user).
    (isLogin && !isLoggedIn()
      ? `<div data-demo-login><hr><p class="panel-note"><strong>${local("Demo seller login")}</strong>${local(" — demo accounts, no real data. One click signs in as a demo seller and opens the Seller Center.")}</p>` +
        `<p class="panel-note">${local("Password (all demo sellers): ")}<code>${DEMO_SELLER_PASSWORD}</code></p>` +
        `<div class="demo-login-btns">` + DEMO_ACCOUNTS.map((a) => `<button class="solid" type="button" data-demo-login-btn="${a.email}">${local(a.label)}</button>`).join("") + `</div>` +
        `<p class="panel-note">${local("Demo accounts are ready on this site — one click signs in. Their stores and listings are demo data.")}</p></div>`
      : "") +
    `<p class="panel-note">${isLogin ? local("New to Nook? ") : local("Already have an account? ")}<button class="text-button" type="button" data-auth-switch>${isLogin ? local("Create an account") : local("Sign in")}</button></p>` +
    `</form>`;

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

  body.querySelector("[data-auth-switch]").addEventListener("click", () => {
    render(isLogin ? "register" : "login");
  });

  // One-click demo seller logins: real JWT login with the demo
  // credentials, then straight to the Seller Center. No token is
  // hardcoded and no auth step is skipped — a missing demo account fails
  // here with the backend's normal error, shown in the form like any
  // failed sign-in.
  body.querySelectorAll("[data-demo-login-btn]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (isLoggedIn()) return;
      errorEl.hidden = true;
      btn.disabled = true;
      try {
        await demoSellerLogin(btn.getAttribute("data-demo-login-btn"));
        dialog.close();
        currentMode = null;
      } catch (err) {
        showError(err?.message || local("Demo login failed. Please try again."));
      } finally {
        btn.disabled = false;
      }
    });
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorEl.hidden = true;
    const submit = form.querySelector("[type='submit']");
    submit.disabled = true;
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
document.addEventListener("close", (event) => {
  const found = findDialog();
  if (found && event.target === found.dialog) currentMode = null;
}, true);
