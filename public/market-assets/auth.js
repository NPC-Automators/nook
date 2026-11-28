// Nook Market auth UI — W1 (frontend -> backend rewire).
// Login/register modal reusing the page's existing <dialog> and CSS classes
// only (panel-head / panel-body, suite-form, solid, text-button,
// panel-note) — no new styles, no visual redesign.
// Imports api.js; api.js only ever imports this module lazily (inside its
// 401 handler), so there is no static import cycle.

import { isLoggedIn, login, register } from "./api.js";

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
