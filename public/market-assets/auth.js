// Nook Market auth UI — W1 (frontend -> backend rewire).
// Login/register modal reusing the page's existing <dialog> and CSS classes
// only (panel-head / panel-body, suite-form, solid, text-button,
// panel-note) — no new styles, no visual redesign.
// Imports api.js; api.js only ever imports this module lazily (inside its
// 401 handler), so there is no static import cycle.
//
// Demo seller login (2026-11-29): the sign-in form — and only the sign-in
// form — also shows a clearly-labelled one-click "Demo seller login"
// button plus the demo credentials in plain sight, so the user can log in
// with one click or type them manually. It logs in through the REAL JWT
// auth API (POST /api/v1/auth/login); there is no demo bypass, no
// hardcoded token and no demo endpoint. After a demo login the browser
// lands on the Seller Center (/commerce.html?view=seller).
//   How to enable the demo account (backend, slice B1 — see
//   backend/BACKEND.md "Demo seller"): run the seed binary with
//   SEED_DEMO_USERS=1 (e.g. `SEED_DEMO_USERS=1 cargo run --bin seed`
//   from backend/). Without that env var the account does not exist and
//   the button's login fails with the normal "invalid email or password"
//   error. Demo only: the account's store/listings are clearly demo data
//   (email demo-seller@nook.demo, store "Demo Store").

import { isLoggedIn, login, register } from "./api.js";

// Demo seller credentials (slice B1). DEMO ONLY — clearly fake `.demo`
// domain; never use in production. Must match backend/src/seed.rs.
const DEMO_SELLER_EMAIL = "demo-seller@nook.demo";
const DEMO_SELLER_PASSWORD = "Demo-Seller-2026!";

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
  if (title) title.textContent = isLogin ? "Sign in to Nook" : "Create your Nook account";
  body.innerHTML =
    `<form class="suite-form" data-auth-form="${mode}">` +
    (isLogin
      ? ""
      : `<label>Full name<input name="name" type="text" autocomplete="name" required maxlength="70" placeholder="Your name"></label>`) +
    `<label>Email<input name="email" type="email" autocomplete="email" required maxlength="120" placeholder="you@example.com"></label>` +
    `<label>Password<input name="password" type="password" autocomplete="${isLogin ? "current-password" : "new-password"}" required minlength="8" maxlength="128" placeholder="At least 8 characters"></label>` +
    (isLogin
      ? ""
      : `<label>Phone (optional)<input name="phone" type="tel" autocomplete="tel" maxlength="20" placeholder="01XXXXXXXXX"></label>`) +
    `<p class="panel-note" role="alert" data-auth-error hidden></p>` +
    `<button class="solid" type="submit">${isLogin ? "Sign in" : "Create account"}</button>` +
    // Demo seller login: sign-in form only, and only when logged out (the
    // modal only opens logged-out, but guard anyway so the button can
    // never appear for an already-logged-in user).
    (isLogin && !isLoggedIn()
      ? `<div data-demo-login><hr><p class="panel-note"><strong>Demo seller login</strong> — demo account, no real data. One click signs in as the demo seller and opens the Seller Center.</p>` +
        `<p class="panel-note">Email: <code>${DEMO_SELLER_EMAIL}</code><br>Password: <code>${DEMO_SELLER_PASSWORD}</code></p>` +
        `<button class="solid" type="button" data-demo-seller-login>Demo seller login — demo account, no real data</button>` +
        `<p class="panel-note">Demo only — this account exists only when the backend was seeded with <code>SEED_DEMO_USERS=1</code>. Its store (“Demo Store”) and listings are demo data.</p></div>`
      : "") +
    `<p class="panel-note">${isLogin ? "New to Nook? " : "Already have an account? "}<button class="text-button" type="button" data-auth-switch>${isLogin ? "Create an account" : "Sign in"}</button></p>` +
    `</form>`;

  const form = body.querySelector("[data-auth-form]");
  const errorEl = body.querySelector("[data-auth-error]");
  const showError = (message) => {
    errorEl.textContent = message;
    errorEl.hidden = false;
  };

  body.querySelector("[data-auth-switch]").addEventListener("click", () => {
    render(isLogin ? "register" : "login");
  });

  // One-click demo seller login: real JWT login with the demo credentials,
  // then straight to the Seller Center. No token is hardcoded and no auth
  // step is skipped — a missing/unseeded demo account fails here with the
  // backend's normal error, shown in the form like any failed sign-in.
  const demoBtn = body.querySelector("[data-demo-seller-login]");
  if (demoBtn) {
    demoBtn.addEventListener("click", async () => {
      if (isLoggedIn()) return;
      errorEl.hidden = true;
      demoBtn.disabled = true;
      try {
        await login(DEMO_SELLER_EMAIL, DEMO_SELLER_PASSWORD);
        dialog.close();
        currentMode = null;
        window.dispatchEvent(new CustomEvent("nook:auth-changed"));
        location.href = "/commerce.html?view=seller";
      } catch (err) {
        showError(err?.message || "Demo login failed. The demo account exists only when the backend was seeded with SEED_DEMO_USERS=1.");
      } finally {
        demoBtn.disabled = false;
      }
    });
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorEl.hidden = true;
    const submit = form.querySelector("[type='submit']");
    submit.disabled = true;
    try {
      const data = new FormData(form);
      const email = String(data.get("email") || "").trim();
      const password = String(data.get("password") || "");
      if (isLogin) {
        await login(email, password);
      } else {
        await register({
          email,
          password,
          name: String(data.get("name") || "").trim(),
          phone: String(data.get("phone") || "").trim() || undefined,
        });
      }
      dialog.close();
      currentMode = null;
      window.dispatchEvent(new CustomEvent("nook:auth-changed"));
    } catch (err) {
      // ApiError carries the backend's message (e.g. "invalid email or
      // password"); network failures carry a plain message too.
      showError(err?.message || "Something went wrong. Please try again.");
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
