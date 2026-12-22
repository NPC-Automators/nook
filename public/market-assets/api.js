// Nook Market API client — W1 (frontend -> backend rewire).
// Talks to the Rust backend (Axum, port 3001). JWT auth; the token lives
// in localStorage under "nook-token" only — passwords are never stored.
// Other workers code against this exact contract; do not rename exports.

// LIVE DEPLOYMENT NOTE (2026-11-29, local-only, NOT pushed): the browser
// talks to the backend through the FRONTEND origin (same-origin /api/*),
// not http://<host>:3001. A public tunnel exposes only port 3000, and a
// page served over https may not call an http://host:3001 API (mixed
// content) — so API_BASE is empty and server.mjs proxies /api/* to the
// backend. On a plain localhost run this changes nothing (the proxy
// forwards to http://localhost:3001 as before).
export const API_BASE = "";

const TOKEN_KEY = "nook-token";

/* Council L18 FE-2 (E3 P3): GET /auth/me fired twice on every account
   tab — the commerce header's role revalidation (storefront.js,
   authRequired: false) and the account profile fetch (suite-data
   getProfile). Measured on localhost they are SEQUENTIAL, not
   concurrent: the header request settles ~60 ms in, the profile
   request starts ~170 ms in (EN 1280; BN 390 gap ~400 ms), because
   the suite prefetch waits on module load + cart. Pure in-flight
   dedupe therefore cannot drop the duplicate, so the shared entry
   also stays reusable for a short window after a SUCCESSFUL settle.
   Guards that keep it from ever serving a stale user:
   - the entry is keyed to the exact token string; a different token
     (login / logout / register / demo-seller swap) never joins it;
   - setToken()/clearToken() invalidate it outright, and every
     login/logout/auth-changed path funnels through those two;
   - PATCH /auth/me (and the session-revoking change-password /
     delete-account calls) invalidate before AND after, so a GET
     starting after the mutation always refetches;
   - only successes are reused after settle — a rejection is shared
     only while in flight, never replayed to a later caller;
   - after the window, a sequential GET refetches normally.
   No other endpoint is deduped.
   Council L20 FIX-FE2 (E3 P3): the 1500 ms window still expired
   before the account profile caller arrived on notifications /
   unknown-tab / coupons loads under council load (auth/me x2,
   request order auth/me, departments, cart, auth/me). suite.js now
   kicks the profile fetch in parallel with the cart so it joins
   this entry early; the window also widens to 5000 ms as the belt
   for slow module loads. Staleness stays bounded by the window and
   every same-tab mutation above invalidates outright, so a profile
   PATCH is never served stale; auth/me carries only
   id/email/name/phone/role/created_at (no balances). */
const AUTH_ME_PATH = "/api/v1/auth/me";
const AUTH_ME_REUSE_MS = 5000;
let authMeEntry = null;
function invalidateAuthMe() {
  authMeEntry = null;
}

/** Error thrown for any non-2xx backend response. */
export class ApiError extends Error {
  /**
   * @param {number} status HTTP status code
   * @param {string} code backend error code (e.g. "unauthorized")
   * @param {string} message human-readable message from the backend
   */
  constructor(status, code, message) {
    super(message || `Request failed with status ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/** @returns {string|null} the stored JWT, or null when logged out. */
export function getToken() {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}
/* Seller email OTP step-up (2026-12-20): separate short seller session
   in sessionStorage (tab-scoped, 2h). Buyer token never opens seller APIs. */
const SELLER_TOKEN_KEY = "nook-seller-token";
export function getSellerToken() {
  try {
    const t = sessionStorage.getItem(SELLER_TOKEN_KEY);
    if (!t) return null;
    const exp = decodeJwtExp(t);
    if (exp && exp * 1000 - Date.now() < 30000) { sessionStorage.removeItem(SELLER_TOKEN_KEY); return null; }
    // Must belong to current account
    if (tokenSubject(t) !== tokenSubject(getToken())) return null;
    return t;
  } catch { return null; }
}
export function clearSellerToken() { try { sessionStorage.removeItem(SELLER_TOKEN_KEY); } catch {} }
const isSellerApiPath = (path) => path.startsWith("/api/v1/seller/") &&
  !path.startsWith("/api/v1/seller/register") && !path.startsWith("/api/v1/seller/admin/");
let sellerOtpPromise = null;
export async function ensureSellerToken(force = false) {
  if (!force) { const t = getSellerToken(); if (t) return t; }
  if (!getToken()) return null;
  if (sellerOtpPromise) return sellerOtpPromise;
  sellerOtpPromise = (async () => {
    const bn = (() => { try { return localStorage.getItem("nook-market-store-language") === "bn"; } catch { return false; } })();
    const L = (en, b) => bn ? b : en;
    const req = await fetch("/api/v1/auth/seller-otp/request", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${getToken()}` }, body: "{}" });
    const reqJson = await req.json().catch(() => null);
    if (!req.ok) throw new ApiError(req.status, reqJson?.error?.code || "seller_otp", reqJson?.error?.message || "seller otp required");
    return await new Promise((resolve, reject) => {
      const box = document.createElement("div");
      box.setAttribute("role", "dialog"); box.setAttribute("aria-modal", "true");
      box.style.cssText = "position:fixed;inset:0;z-index:100000;background:rgba(25,25,31,.55);display:flex;align-items:center;justify-content:center;padding:16px";
      box.innerHTML = `<div style="background:#fff;color:#19191F;border-radius:16px;padding:24px;max-width:380px;width:100%;font-family:'Plus Jakarta Sans',system-ui">
        <div style="font-weight:800;font-size:22px">nook<span style="color:#F45116">.</span></div>
        <h2 style="margin:12px 0 8px;font-size:20px">${L("Seller Center verification", "সেলার সেন্টার যাচাই")}</h2>
        <p style="margin:0 0 16px;color:#555">${L("A 6-digit code was sent to your account email. It expires in 5 minutes.", "আপনার অ্যাকাউন্ট ইমেইলে ৬-সংখ্যার কোড পাঠানো হয়েছে। ৫ মিনিটে মেয়াদ শেষ হবে।")}</p>
        <input id="nook-seller-otp" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="••••••" aria-label="${L("6-digit code", "৬-সংখ্যার কোড")}" style="width:100%;box-sizing:border-box;font-size:24px;letter-spacing:8px;text-align:center;padding:12px;border:1px solid #ddd;border-radius:10px">
        <p id="nook-seller-otp-err" role="alert" style="color:#C62828;min-height:20px;margin:8px 0"></p>
        <button id="nook-seller-otp-ok" type="button" style="width:100%;min-height:48px;background:#F45116;color:#fff;border:0;border-radius:10px;font-weight:700">${L("Verify and open Seller Center", "যাচাই করে সেলার সেন্টার খুলুন")}</button>
        <button id="nook-seller-otp-cancel" type="button" style="width:100%;min-height:44px;background:none;border:0;margin-top:6px">${L("Cancel", "বাতিল")}</button></div>`;
      document.body.appendChild(box);
      const input = box.querySelector("#nook-seller-otp");
      const err = box.querySelector("#nook-seller-otp-err");
      input.focus();
      input.addEventListener("input", () => { input.value = input.value.replace(/\D/g, "").slice(0, 6); });
      const done = (fn, v) => { box.remove(); fn(v); };
      box.querySelector("#nook-seller-otp-cancel").onclick = () => done(reject, new ApiError(401, "seller_otp_required", "seller otp required"));
      box.querySelector("#nook-seller-otp-ok").onclick = async () => {
        err.textContent = "";
        try {
          const res = await fetch("/api/v1/auth/seller-otp/verify", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${getToken()}` }, body: JSON.stringify({ code: input.value }) });
          const j = await res.json().catch(() => null);
          if (!res.ok || !j?.data?.token) throw new Error(j?.error?.message || "invalid otp code");
          try { sessionStorage.setItem(SELLER_TOKEN_KEY, j.data.token); } catch {}
          done(resolve, j.data.token);
        } catch (e) { err.textContent = /expired/i.test(e.message) ? L("Code expired. Reload to get a new code.", "কোডের মেয়াদ শেষ। নতুন কোডের জন্য রিলোড করুন।") : L("Wrong code. Check your email and try again.", "ভুল কোড। ইমেইল দেখে আবার চেষ্টা করুন।"); input.select(); }
      };
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") box.querySelector("#nook-seller-otp-ok").click(); });
    });
  })();
  try { return await sellerOtpPromise; } finally { sellerOtpPromise = null; }
}

/* P2 (logical scan): sensitive device data must not survive a session
   end or leak to the next user on a shared device. Seller state
   (register draft with payout/bank details, seller profile/cache,
   draft tokens keyed by email) and buyer cart/checkout state (held
   cart lines, selection, checkout preview/address extras) are purged
   by clearToken() — every logout and 401 path funnels through it —
   and by setToken() when the token's subject changes (account switch
   or demo login without an explicit logout first). Display prefs
   (language, delivery city, recent/followed/compare) are not
   account data and stay. */
const SENSITIVE_LOCAL_KEYS = new Set([
  "nook-market-held-cart-lines", "nook-market-cart-selection",
  "nook-market-cart-selection-known", "nook-market-checkout-address-extras",
  "nook-market-checkout-preview", "nook-market-use-coins",
  "nook-market-ship-option", "nook-market-messages", "nook-market-orders",
  "nook-market-quotes", "nook-market-returns", "nook-market-reviews",
  "nook-market-reports", "nook-market-ipr-reports", "nook-market-feedback",
  "nook-deals-coupons", "nook-deals-bundles", "nook-checkout-attempt",
]);
export function purgeSensitiveLocalData() {
  try {
    const doomed = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      if (SENSITIVE_LOCAL_KEYS.has(key) ||
          key.startsWith("nook-market-seller-") ||
          key.startsWith("seller-register-draft-token:"))
        doomed.push(key);
    }
    for (const key of doomed) localStorage.removeItem(key);
  } catch {
    // Storage unavailable — nothing readable to purge either.
  }
}
/** @returns {string|null} the JWT `sub` (user id), or null. */
export function tokenSubject(token = getToken()) {
  try {
    const part = String(token ?? "").split(".")[1];
    if (!part) return null;
    const payload = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
    return typeof payload.sub === "string" && payload.sub ? payload.sub : null;
  } catch {
    return null;
  }
}

/** Store a JWT. Does not dispatch events; callers (login/register) do. */
export function setToken(t) {
  /* L18 FE-2: a token swap (login/register/demo/refresh) must never
     let a later GET /auth/me join the previous token's shared entry. */
  invalidateAuthMe();
  /* P2: a different user's token replacing the old one (no logout in
     between) must not inherit the previous user's sensitive local
     data. Same-subject refresh keeps it. */
  const prevSubject = tokenSubject();
  const nextSubject = tokenSubject(t);
  if (prevSubject && nextSubject && prevSubject !== nextSubject)
    purgeSensitiveLocalData();
  try {
    localStorage.setItem(TOKEN_KEY, t);
  } catch {
    // Storage unavailable (e.g. private mode) — calls will just be unauthenticated.
  }
}

/** Remove the stored JWT. */
export function clearToken() {
  clearSellerToken();
  /* L18 FE-2: logout / dead-session clear drops any shared
     GET /auth/me entry with the token. */
  invalidateAuthMe();
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Nothing to clear.
  }
  /* FX1 (W24-LOW) + P2 (logical scan): the seller cache (store, KYC
     status, dashboard, …) must not survive a session end — and
     neither may the register draft (payout/bank details), seller
     profile, draft tokens, held cart lines or checkout state. It
     used to be cleared only in seller.js's auth-changed listener —
     but seller.js is NOT loaded on the home page, so a sign-out
     there left the store name and KYC status readable in
     localStorage (verified headless: real Sign out on "/" left
     {store, me:null}). Every session end funnels through
     clearToken() (logout + all 401 paths), so purging here covers
     every page. A later header-role revalidation may re-create the
     seller-api-cache key as {me:null} — that shell carries no store
     data. */
  purgeSensitiveLocalData();
}

/** @returns {boolean} true when a token is stored. */
export function isLoggedIn() {
  return Boolean(getToken());
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* Offline latch (scan 2026-12-18): suite.js listens for
   "nook:network-change" and reads window.__nookNetworkDown, but api.js
   never dispatched it — SW-served offline pages (onLine stays true)
   showed no banner. A network-level fetch failure latches down; any
   HTTP response at all (even 4xx/5xx) proves reachability and clears. */
function setNetworkDown(down) {
  try {
    if (window.__nookNetworkDown === down) return;
    window.__nookNetworkDown = down;
    window.dispatchEvent(new CustomEvent("nook:network-change", { detail: { down } }));
  } catch { /* non-browser context */ }
}

/* FX1 (full scan 2026-12-06, W24-H1): token refresh. The backend offers
   POST /auth/refresh (30-day session cap enforced server-side) but the
   frontend never called it, so every expiry surfaced as a hard 401
   mid-task and the in-flight request was lost. Decode the JWT `exp`
   and refresh proactively when <5 min is left; on a 401, refresh once
   and retry the request once. Concurrent refreshes share one in-flight
   promise. A failed refresh never blocks the original request — the
   old token is sent and the server decides. */
export function decodeJwtExp(token) {
  try {
    const part = String(token ?? "").split(".")[1];
    if (!part) return null;
    const payload = JSON.parse(
      atob(part.replace(/-/g, "+").replace(/_/g, "/")),
    );
    return typeof payload.exp === "number" ? payload.exp : null;
  } catch {
    return null;
  }
}

let refreshPromise = null;
export async function refreshToken() {
  if (refreshPromise) return refreshPromise;
  const startToken = getToken();
  refreshPromise = (async () => {
    const result = await api("/api/v1/auth/refresh", {
      method: "POST",
      body: {},
      auth: true,
      authRequired: false,
      skipProactiveRefresh: true,
    });
    /* Scan 2026-12-18: a logout (or account switch) while the refresh
       was in flight must not be undone by the late response — only
       adopt the fresh token if the session it refreshed still stands. */
    if (result?.token && startToken && getToken() === startToken) {
      setToken(result.token);
      return result.token;
    }
    return null;
  })();
  try {
    return await refreshPromise;
  } catch {
    return null;
  } finally {
    refreshPromise = null;
  }
}

/* Council L6 (S-FE-2, E3-P1-1): not every 401 is a dead session.
   POST /auth/change-password (and DELETE /auth/account) answer 401
   "current password is incorrect" when the SUBMITTED password is
   wrong — the session token is still valid. Treating that like an
   expired session wipes a good token, pops the sign-in modal and
   lies "Your session expired". Only a 401 whose message is NOT a
   credential verdict may clear the session (the genuine session
   messages are "invalid token", "missing or malformed Authorization
   header", "user no longer exists"). */
/* P1 wave 2: the payout-destination step-up 401s are credential
   verdicts too ("current password is required to change the payout
   destination", "set an account password first …") — the session is
   still valid, so they must not clear the token or pop sign-in.
   Batch A (hacker-fix): same for the admin fresh-OTP step-up
   ("admin otp reverify required" / "admin otp required") and the
   social-only account-OTP verdicts ("email otp confirmation
   required…", "invalid otp code", "otp code expired") — the
   session is still valid; only the sensitive action was refused.
   Clearing the token here would sign the admin out locally and pop
   the BUYER sign-in modal over the admin dashboard. The admin
   reverify case additionally dispatches "nook:admin-otp-reverify"
   below so admin.js can route to the admin re-login/OTP flow. */
const CREDENTIAL_401_RE = /current password is incorrect|current password is required to change the payout|set an account password first|seller otp|admin otp|email otp confirmation|invalid otp code|otp code expired/i;

/* Batch A: friendly EN/BN text for the admin fresh-OTP refusal, so
   every caller toast shows a clear message instead of the raw
   backend string. Language read the same way ensureSellerToken
   reads it (store-language localStorage key). */
function adminOtpRefusalMessage(reverify) {
  const bn = (() => { try { return localStorage.getItem("nook-market-store-language") === "bn"; } catch { return false; } })();
  if (reverify)
    return bn
      ? "নিরাপত্তার জন্য এই অ্যাডমিন কাজটির আগে নতুন লগইন কোড যাচাই প্রয়োজন (১৫ মিনিটের মধ্যে যাচাই করা)। কাজটি সংরক্ষণ হয়নি — আবার সাইন ইন করে চেষ্টা করুন।"
      : "For security, this admin action needs a login code verified within the last 15 minutes. It was not saved — sign in again, then retry.";
  return bn
    ? "আপনার অ্যাডমিন সেশনের মেয়াদ শেষ। আবার সাইন ইন করুন — নতুন কোড ইমেইল করা হবে।"
    : "Your admin session has expired. Sign in again — a new code will be emailed to you.";
}

/* Friendly fallback for errors that carry no usable backend message
   (bare `http_<status>` codes / statusText). Real backend messages are
   kept verbatim — only the technical fallbacks are replaced. */
function friendlyStatusMessage(status) {
  if (status === 429)
    return "Too many tries — please wait a moment and try again.";
  if (status >= 500)
    return "Nook is having trouble right now — please try again in a moment.";
  if (status === 0) return "Could not reach the Nook server.";
  return null;
}

/**
 * Core request helper.
 *
 * - Success `{data: ...}` is unwrapped to `data`.
 * - Paginated endpoints return the bare page object
 *   `{items, total, page, per_page, total_pages}` — returned as-is.
 * - Non-2xx throws ApiError (backend envelope `{error: {code, message}}`).
 * - On 401 the token is cleared, a "nook:auth-required" window event is
 *   dispatched, and the login UI is triggered (lazy import of auth.js, so
 *   this module has no static import cycle with it). Pass
 *   `authRequired: false` for the login/register calls themselves, so a
 *   failed sign-in surfaces its error in the form instead of reopening
 *   the modal. Council L6 (E3-P1-1): a 401 whose message is a credential
 *   verdict ("current password is incorrect") is NOT a dead session —
 *   it is thrown as a plain ApiError with the token intact, so the
 *   caller can show the server's message instead of signing the user
 *   out.
 * - Token refresh (FX1): a token with <5 min left is refreshed before
 *   the request; a 401 refreshes once and retries the request once.
 * - Timeouts (FX1, W24-M1): every method is bounded to 30 s (GETs were
 *   already; mutations used to hang forever on a stalled tunnel).
 * - Retry (FX1, W24-M3): safe GETs retry once after 600 ms on a network
 *   error, 429 or 5xx. Mutations never auto-retry.
 *
 * @param {string} path path starting with "/" (e.g. "/api/v1/products")
 * @param {{method?: string, body?: unknown, auth?: boolean, headers?: Record<string, string>, authRequired?: boolean, keepalive?: boolean, skipProactiveRefresh?: boolean}} [opts]
 *   `authRequired` (default true, internal): when false, a 401 is thrown
 *   as a plain ApiError without clearing the session or opening the
 *   login UI — used by login/register so a failed sign-in shows its
 *   error in the form instead of reopening the modal.
 *   `keepalive` (default false): pass `keepalive: true` to fetch so a
 *   POST survives an immediately following navigation (e.g. marking a
 *   notification read when its row is a plain link) instead of being
 *   aborted with ERR_ABORTED. Only for small body-less requests.
 *   `skipProactiveRefresh` (default false, internal): the refresh call
 *   itself sets it so a refresh never tries to refresh itself.
 */
async function apiRequest(path, { method = "GET", body, auth = true, headers = {}, authRequired = true, keepalive = false, skipProactiveRefresh = false, _retried = false } = {}) {
  const requestHeaders = { ...headers };
  if (body !== undefined) requestHeaders["Content-Type"] = "application/json";
  /* P0-SLOW (W5) follow-up: a 401 with NO token stored is a logged-out
     probe (e.g. Seller Center's loadMe() calling GET /auth/me on a
     fresh visit) — not an expired session. It must NOT pop the
     sign-in modal over the page: the modal (showModal) used to cover
     the page's sign-in actions for every fresh visitor (the demo-seller
     button it covered was removed 2026-12-06).
     Only a 401 that carried a token means "session expired" and may
     open sign-in (auth.js documents exactly that rule). Callers that
     need sign-in for a logged-out user already open it explicitly
     via requireAuth(). */
  const hadToken = auth && Boolean(getToken());
  const sellerPath = auth && isSellerApiPath(path);
  if (sellerPath && getToken()) {
    const st = await ensureSellerToken();
    if (st) requestHeaders.Authorization = `Bearer ${st}`;
  } else if (auth) {
    const token = getToken();
    if (token) requestHeaders.Authorization = `Bearer ${token}`;
  }
  /* FX1: proactive refresh — a token with <5 min left is renewed
     before the request, so a long seller session never dies mid-task.
     Best-effort: a failed refresh still sends the old token. */
  if (auth && !sellerPath && !skipProactiveRefresh && getToken()) {
    const exp = decodeJwtExp(getToken());
    if (exp && exp * 1000 - Date.now() < 5 * 60 * 1000) {
      await refreshToken().catch(() => null);
      const fresh = getToken();
      if (fresh) requestHeaders.Authorization = `Bearer ${fresh}`;
    }
  }

  let res;
  /* FX1: every method is bounded to 30 s (a stalled tunnel request
     used to hang a mutation forever with no feedback), and safe GETs
     retry once on a network error, 429 or 5xx. */
  let attempt = 0;
  for (;;) {
    try {
      res = await fetch(`${API_BASE}${path}`, {
        method,
        headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body),
        ...(keepalive ? { keepalive: true } : {}),
        signal: AbortSignal.timeout(30000),
      });
    } catch (err) {
      /* Council L7 (S-FE-2, FE-4 handoff): a timeout-abort is NOT a
         transient network blip — the request already consumed its
         full 30 s budget without an answer (AbortSignal.timeout
         throws TimeoutError; a torn-down page throws AbortError).
         Retrying it doubled a hung stats call to ~62 s of skeleton
         on the affiliate page before the fallback could render.
         Fail fast on aborts; genuine fast failures (network error,
         429, 5xx) still retry once. Error code stays network_error
         so callers' handling is unchanged. */
      const aborted = err?.name === "TimeoutError" || err?.name === "AbortError";
      if (method === "GET" && attempt === 0 && !aborted) {
        attempt++;
        await sleep(600);
        continue;
      }
      // Network failure / backend down — surface as an ApiError (status 0).
      setNetworkDown(true);
      throw new ApiError(0, "network_error", err?.message || "Could not reach the Nook server.");
    }
    if (
      method === "GET" &&
      (res.status === 429 || res.status >= 500) &&
      attempt === 0
    ) {
      attempt++;
      await sleep(600);
      continue;
    }
    break;
  }

  setNetworkDown(false); // any HTTP response proves reachability
  // 204 No Content (e.g. DELETE /wishlist/:id) has no body to parse.
  let json = null;
  const text = await res.text();
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }

  if (!res.ok) {
    const errBody = json && typeof json === "object" ? json.error : null;
    const code = errBody?.code || `http_${res.status}`;
    const message =
      errBody?.message ||
      friendlyStatusMessage(res.status) ||
      res.statusText ||
      `Request failed with status ${res.status}`;
    /* FX1: a 401 with a token is first treated as an expired token,
       not a dead session — refresh once and replay the request once.
       Only if the refresh fails does the session get cleared and the
       sign-in modal open (the old behaviour).
       Council L6 (S-FE-2, E3-P1-1): a credential 401 ("current
       password is incorrect") is NOT an expired token — refreshing
       and replaying would 401 again on a still-valid token, so skip
       both the refresh and the session clear and let the caller show
       the server's message. */
    if (res.status === 401 && sellerPath && /seller otp reverify/i.test(message) && !_retried) {
      clearSellerToken();
      await ensureSellerToken(true);
      return apiRequest(path, { method, body, auth, headers, authRequired, keepalive, skipProactiveRefresh, _retried: true });
    }
    /* Batch A (hacker F1): sensitive admin action with an OTP older
       than 15 min (or a dead admin session) — 401 "admin otp
       reverify required" / "admin otp required". Refreshing cannot
       help (the backend preserves the OTP-verification time across
       refresh) and clearing the token + buyer sign-in modal is the
       wrong surface, so: keep the session, tell admin.js via event
       (it shows the explanation and routes to the existing admin
       Google + emailed-OTP re-login), and throw a clear message
       for whichever caller toast fires. Never silently fail. */
    if (res.status === 401 && /admin otp (reverify )?required/i.test(message)) {
      const reverify = /reverify/i.test(message);
      try {
        window.dispatchEvent(new CustomEvent("nook:admin-otp-reverify", { detail: { reverify } }));
      } catch { /* non-browser context */ }
      throw new ApiError(res.status, code, adminOtpRefusalMessage(reverify));
    }
    const isCredential401 =
      res.status === 401 && CREDENTIAL_401_RE.test(message);
    if (res.status === 401 && authRequired && hadToken && !_retried && !isCredential401) {
      const freshToken = await refreshToken().catch(() => null);
      if (freshToken) {
        return apiRequest(path, {
          method,
          body,
          auth,
          headers,
          authRequired,
          keepalive,
          skipProactiveRefresh,
          _retried: true,
        });
      }
    }
    if (res.status === 401 && authRequired && hadToken && !isCredential401) {
      clearToken();
      window.dispatchEvent(new CustomEvent("nook:auth-required"));
      // Lazy import: api.js must not statically import auth.js.
      import("./auth.js")
        .then((m) => m.showLogin())
        .catch(() => {
          // Login UI unavailable — the event above is the fallback signal.
        });
    }
    throw new ApiError(res.status, code, message);
  }

  if (json && typeof json === "object" && "data" in json) return json.data;
  return json;
}

/**
 * Public request entry point — same contract as apiRequest above,
 * plus the L18 FE-2 GET /auth/me sharing described at AUTH_ME_PATH.
 * The two account-tab callers disagree on 401 handling: the header
 * role check passes authRequired: false (a background check must
 * never pop sign-in or clear the session), the profile fetch uses
 * the default true (a dead session clears + opens sign-in, after a
 * refresh attempt). Sharing one request must not let either caller
 * inherit the other's semantics, so the shared request itself runs
 * with authRequired: false (no clear, no modal, no refresh-retry
 * inside apiRequest) and this wrapper re-applies the strong
 * semantics once, only if at least one joined caller asked for
 * them: refresh once and retry once on 401, else clear the token,
 * dispatch "nook:auth-required" and open sign-in — exactly what
 * apiRequest would have done for that caller alone. A header-only
 * 401 keeps its old behaviour byte for byte (plain ApiError, token
 * untouched). The token-identity re-check before clearing means a
 * login that landed while the shared request was in flight can
 * never be signed out by the previous token's 401.
 */
export async function api(path, opts = {}) {
  const {
    method = "GET",
    body,
    auth = true,
    headers = {},
    authRequired = true,
    keepalive = false,
  } = opts;
  /* Mutations that change what GET /auth/me would answer (or revoke
     the session) are never deduped and drop any shared entry on both
     sides, so no GET starting after them can join a pre-mutation
     entry. PATCH /auth/me is the profile save. */
  const invalidatesAuthMe =
    (path === AUTH_ME_PATH && method === "PATCH") ||
    path === "/api/v1/auth/change-password" ||
    path === "/api/v1/auth/set-password" ||
    path === "/api/v1/auth/email-verification/confirm" ||
    (path === "/api/v1/auth/account" && method === "DELETE");
  if (invalidatesAuthMe) {
    invalidateAuthMe();
    try {
      return await apiRequest(path, opts);
    } finally {
      invalidateAuthMe();
    }
  }
  const dedupeable =
    path === AUTH_ME_PATH &&
    method === "GET" &&
    auth &&
    body === undefined &&
    !keepalive &&
    Object.keys(headers).length === 0;
  if (!dedupeable) return apiRequest(path, opts);

  const token = getToken();
  let entry = authMeEntry;
  const reusable =
    entry &&
    entry.token === token &&
    (entry.settledAt === 0 ||
      (entry.ok && Date.now() - entry.settledAt <= AUTH_ME_REUSE_MS));
  if (!reusable) {
    entry = { token, wantsAuthRequired: false, settledAt: 0, ok: false, promise: null };
    authMeEntry = entry;
    entry.promise = (async () => {
      const sessionDead = () => {
        clearToken();
        window.dispatchEvent(new CustomEvent("nook:auth-required"));
        import("./auth.js")
          .then((m) => m.showLogin())
          .catch(() => {});
      };
      try {
        const result = await apiRequest(path, { ...opts, authRequired: false });
        entry.ok = true;
        return result;
      } catch (err) {
        const isSession401 =
          err?.status === 401 &&
          token &&
          !CREDENTIAL_401_RE.test(err.message ?? "");
        if (!isSession401) throw err;
        /* Strong-semantics caller joined: one refresh + one retry,
           mirroring apiRequest. wantsAuthRequired is read live, so a
           caller that joined during the refresh still counts. */
        if (entry.wantsAuthRequired && getToken() === token) {
          const freshToken = await refreshToken().catch(() => null);
          if (freshToken) {
            try {
              const result = await apiRequest(path, {
                ...opts,
                authRequired: false,
                _retried: true,
              });
              entry.ok = true;
              entry.token = freshToken;
              return result;
            } catch (retryErr) {
              if (
                retryErr?.status === 401 &&
                entry.wantsAuthRequired &&
                getToken() === freshToken
              )
                sessionDead();
              throw retryErr;
            }
          }
        }
        if (entry.wantsAuthRequired && getToken() === token) sessionDead();
        throw err;
      } finally {
        entry.settledAt = Date.now();
      }
    })();
  }
  if (authRequired) entry.wantsAuthRequired = true;
  return entry.promise;
}

/**
 * POST /api/v1/auth/login -> {user, token}; stores the token.
 * @returns {Promise<{user: object, token: string}>}
 */
export async function login(email, password) {
  const result = await api("/api/v1/auth/login", {
    method: "POST",
    body: { email, password },
    auth: false,
    authRequired: false,
  });
  if (result?.token) setToken(result.token);
  return result;
}

/**
 * POST /api/v1/auth/register -> 201 {user, token}; stores the token.
 * @param {{email: string, password: string, name: string, phone?: string}} fields
 * @returns {Promise<{user: object, token: string}>}
 */
export async function register({ email, password, name, phone }) {
  const result = await api("/api/v1/auth/register", {
    method: "POST",
    body: { email, password, name, phone: phone || undefined },
    auth: false,
    authRequired: false,
  });
  if (result?.token) setToken(result.token);
  return result;
}

/**
 * KYC (seller verification) — contract §4.1–4.3, frontend §6.2.
 * The backend worker builds these endpoints to the same contract; the
 * shapes below follow the contract exactly. Files are NOT sent through
 * api() (JSON-only) — uploadKycDocument uses raw fetch multipart,
 * mirroring uploadProductImage in seller.js.
 */

/** GET /api/v1/seller/kyc -> {store_id, status, rejection_reason, submitted_at, reviewed_at, reviewed_by, updated_at, documents, missing_kinds, can_resubmit}. */
export async function getKyc() {
  return api("/api/v1/seller/kyc", { auth: true });
}

/** POST /api/v1/seller/kyc/resubmit (no body) -> the GET /kyc shape. */
export async function resubmitKyc() {
  return api("/api/v1/seller/kyc/resubmit", { method: "POST", body: {}, auth: true });
}

/**
 * POST /api/v1/seller/kyc/documents — multipart fields `kind` + `file`,
 * 201 {id, store_id, kind, file_name, content_type, size_bytes, is_demo,
 * created_at}. No file path or URL is returned (KYC files are private).
 * FX1: bounded to 120 s (a 50 MB verification video on a slow tunnel
 * must not hang forever, but 30 s would abort a legitimate large
 * upload) and shares api()'s 401 handling — refresh once and retry the
 * upload once, else clear the session and open sign-in.
 * @param {string} kind one of nid_front | nid_back | owner_photo | verification_video | trade_license
 */
export async function uploadKycDocument(kind, file) {
  const form = new FormData();
  form.append("kind", kind);
  form.append("file", file);
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await ensureSellerToken().catch(() => null);
    let res;
    try {
      res = await fetch(`${API_BASE}/api/v1/seller/kyc/documents`, {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: form,
        signal: AbortSignal.timeout(120000),
      });
    } catch (err) {
      setNetworkDown(true);
      throw new ApiError(0, "network_error", err?.message || "Could not reach the Nook server.");
    }
    setNetworkDown(false);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    if (!res.ok) {
      const errBody = json && typeof json === "object" ? json.error : null;
      const message =
        errBody?.message ||
        friendlyStatusMessage(res.status) ||
        res.statusText ||
        `Upload failed with status ${res.status}`;
      if (res.status === 401 && /seller otp/i.test(message)) clearSellerToken();
      /* Same rule as api(): a 401 with no token is a logged-out probe,
         not an expired session — never pop the sign-in modal for it. */
      throw new ApiError(res.status, errBody?.code || `http_${res.status}`, message);
    }
    return json && typeof json === "object" && "data" in json ? json.data : json;
  }
  throw new ApiError(0, "network_error", "Could not reach the Nook server.");
}

/* Batch A (hacker F2): sign-out revokes server-side.
   POST /api/v1/auth/logout bumps users.token_version, so the
   presented token — and every other live token for the account,
   all devices — dies at once (a stolen token no longer survives
   sign-out for up to 30 days). Best-effort: the local session is
   cleared even if the call fails (offline, already-revoked token
   after a password change / account deletion, backend down), so
   sign-out never traps the user in a signed-in UI. Raw fetch, not
   api(): a 401 here must not trigger refresh-retry, clear-then-
   login-modal, or any other session machinery — we are ending the
   session on purpose. keepalive lets the POST survive the
   navigation most callers do immediately after awaiting logout();
   the 4 s bound keeps a dead network from hanging sign-out.
   Concurrent calls share one in-flight revocation. */
let logoutPromise = null;
export async function logout() {
  if (logoutPromise) return logoutPromise;
  const token = getToken();
  logoutPromise = (async () => {
    if (token) {
      try {
        await fetch(`${API_BASE}/api/v1/auth/logout`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: "{}",
          keepalive: true,
          signal: AbortSignal.timeout(4000),
        });
      } catch {
        /* Best-effort revocation — local sign-out proceeds anyway. */
      }
    }
    /* Only clear if the session we revoked is still the stored one:
       a fresh login that landed while the POST was in flight must
       not be signed out by the previous session's logout. */
    if (!getToken() || getToken() === token) clearToken();
    window.dispatchEvent(new CustomEvent("nook:auth-changed"));
  })();
  try {
    return await logoutPromise;
  } finally {
    logoutPromise = null;
  }
}

/**
 * POST /api/v1/auth/account-otp/request (signed-in) — Batch A:
 * emails a fresh 6-digit confirmation code (5 min, 60 s resend
 * cooldown) to the account's own email. Required to set/change
 * password or delete the account when there is no current password
 * to prove (social-only Google/Facebook account); the code goes
 * back as `otp_code` on change-password / set-password /
 * DELETE account. -> {ok, cooldown_secs}. authRequired:false — a
 * failure surfaces in the form, never pops sign-in over it.
 */
export async function requestAccountOtp() {
  return api("/api/v1/auth/account-otp/request", {
    method: "POST",
    body: {},
    auth: true,
    authRequired: false,
  });
}

/** GET /api/v1/auth/me -> the current user's profile (incl. email_verified). */
export async function me() {
  return api("/api/v1/auth/me");
}

/**
 * POST /api/v1/auth/email-verification/resend (signed-in) -> emails a
 * fresh verify token to the account's own address.
 * {ok, email_verified, email_sent}. authRequired:false — a failure
 * here must surface in the verification form, never pop sign-in over it.
 */
export async function resendEmailVerification() {
  return api("/api/v1/auth/email-verification/resend", {
    method: "POST",
    body: {},
    auth: true,
    authRequired: false,
  });
}

/**
 * POST /api/v1/auth/email-verification/confirm {email, token, new_password?}
 * -> {ok, email_verified, claimed}. Works signed-out (claim tokens).
 * authRequired:false is load-bearing: a bad/expired token answers 401,
 * which must NOT clear a valid session or open the sign-in modal.
 */
export async function confirmEmailVerification({ email, token, newPassword }) {
  return api("/api/v1/auth/email-verification/confirm", {
    method: "POST",
    body: { email, token, new_password: newPassword || undefined },
    auth: false,
    authRequired: false,
  });
}

/** POST /api/v1/auth/password-reset/request {email} — neutral response,
 *  reset token is emailed (1h, single-use). authRequired:false: a failure
 *  surfaces in the reset form, never pops sign-in. */
export async function requestPasswordReset(email) {
  return api("/api/v1/auth/password-reset/request", {
    method: "POST", body: { email }, auth: false, authRequired: false,
  });
}
/** POST /api/v1/auth/password-reset/confirm {email, token, new_password}. */
export async function confirmPasswordReset({ email, token, newPassword }) {
  return api("/api/v1/auth/password-reset/confirm", {
    method: "POST",
    body: { email, token, new_password: newPassword },
    auth: false, authRequired: false,
  });
}

/** @returns {string} a fresh idempotency key for safe checkout retries. */
export function idempotencyKey() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // Fallback for contexts without crypto.randomUUID (very old browsers).
  return `nook-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${Math.random().toString(36).slice(2, 10)}`;
}
