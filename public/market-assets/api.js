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
/* Council L33 FE-2 (E3 P2): a 5xx/429/network failure of GET
   /auth/me was replayed by every sequential caller (header probe,
   profile job, boot repaint) and each logical call auto-retried
   once — auth/me x4 and 22 API calls on one account load. A
   transient failure now backs off like a success: the same
   rejection is shared for this window (token untouched — a 5xx
   is not a dead session), the shared request itself never
   auto-retries, and Try again (a clean reload) or a token swap
   (setToken/clearToken invalidate) always refetches. 401s are
   never cached: refresh/login semantics stay exact. */
const AUTH_ME_FAIL_REUSE_MS = 30000;
let authMeEntry = null;
/* L35 FE-2 (E8 P2 PDP-500 storm): in-flight PDP reads
   (detail/reviews/related) share ONE request — concurrent callers
   (boot + paint prefetch + secondary repaint) join it instead of
   each firing their own. Entries delete on settle; failures are
   never cached here (suite.js owns the retry cap/backoff). */
const pdpReadInFlight = new Map();
/* L38 FE-2 (F2-9): SW-served offline pages report
   navigator.onLine === true (measured cart/checkout/search,
   reload-offline + load->offline->navigate), so onLine alone
   missed the offline banner on exactly those sequences. Latch
   real network failure here: any fetch that throws (non-abort)
   sets it, any HTTP response (even 500 — server reachable)
   clears it. suite.js reads window.__nookNetworkDown and the
   nook:network-change event to sync its banner. */
let networkDown = false;
export function isNetworkDown() { return networkDown; }
try { window.addEventListener("online", () => setNetworkDown(false)); } catch { /* non-browser */ }
function setNetworkDown(down) {
  if (networkDown === down) return;
  networkDown = down;
  try {
    window.__nookNetworkDown = down;
    window.dispatchEvent(new CustomEvent("nook:network-change", { detail: { down } }));
  } catch { /* non-browser */ }
}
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

/* Council L27 FE-2 (dead-token storm): a token the server has
   already rejected (session 401 after a failed refresh, or the
   refresh call itself 401ing) is latched here. Every later authed
   call carrying that exact token — and, once it has been cleared,
   every auth-required call (plus the header's auth/me probe) made
   before the next login — fails locally with the same 401 instead
   of hitting the network. Measured before: BN account overview with
   a dead token fired 16 authed 401s (auth/me x2, orders x5, cart,
   wishlist, addresses, payment, coins, coupons, disputes,
   followed-stores, unread-count, refresh). A fresh guest (no latch)
   is unaffected, credential 401s ("current password is incorrect")
   never latch, and setToken() (login/register/refresh) clears it. */
let deadToken = null;
/* A background (authRequired: false) 401 only makes the token
   SUSPECT: it blocks duplicate network calls, but an expired-yet-
   refreshable token must still get its one refresh attempt from
   the first auth-required caller before anyone clears it. Only a
   refresh 401 / post-refresh session 401 proves it dead. */
let suspectToken = null;
let sessionDeadNotifiedFor = null;
function latchDeadToken(token) {
  if (token) deadToken = token;
  if (suspectToken === token) suspectToken = null;
}
/* One session-dead side-effect set per dead token: clear (only if
   it is still the stored token — a login that landed meanwhile is
   never signed out), dispatch, open sign-in. Concurrent 401s from
   jobs already in flight used to each clear + dispatch + reopen
   the modal. auth.js localises the modal from storeLanguage() at
   open time, so BN gets the Bangla sign-in. */
function handleSessionDead(token) {
  latchDeadToken(token);
  /* L48 FE-2 (E3 P2): the dead session is no longer the stored one
     (other-tab logout removed it, or an account switch replaced it
     while this request/refresh was in flight) — latch it so it is
     never replayed, but do not clear the current token, dispatch,
     or pop sign-in over the guest gate / new account. */
  if (!token || getToken() !== token) return;
  clearToken();
  if (sessionDeadNotifiedFor === token) return;
  sessionDeadNotifiedFor = token;
  window.dispatchEvent(new CustomEvent("nook:auth-required"));
  import("./auth.js")
    .then((m) => m.showLogin())
    .catch(() => {
      // Login UI unavailable — the event above is the fallback signal.
    });
}
function isDeadSessionCall(path, auth, authRequired) {
  if (!auth || (!deadToken && !suspectToken)) return false;
  const token = getToken();
  if (token) return token === deadToken || token === suspectToken;
  /* Token already cleared for this dead session: auth-required
     calls (account/cart/orders jobs starting after the clear) and
     the header auth/me probe fail locally; optional-auth public
     reads (authRequired: false, non-auth/me) still go out. */
  return authRequired || path === AUTH_ME_PATH;
}

/** Store a JWT. Does not dispatch events; callers (login/register) do. */
export function setToken(t) {
  /* L18 FE-2: a token swap (login/register/demo/refresh) must never
     let a later GET /auth/me join the previous token's shared entry. */
  invalidateAuthMe();
  /* L27 FE-2: a newly stored token is a live session again. */
  deadToken = null;
  suspectToken = null;
  sessionDeadNotifiedFor = null;
  try {
    localStorage.setItem(TOKEN_KEY, t);
  } catch {
    // Storage unavailable (e.g. private mode) — calls will just be unauthenticated.
  }
}

/** Remove the stored JWT. */
export function clearToken() {
  /* L18 FE-2: logout / dead-session clear drops any shared
     GET /auth/me entry with the token. */
  invalidateAuthMe();
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Nothing to clear.
  }
  /* FX1 (W24-LOW): the seller cache (store, KYC status, dashboard,
     …) must not survive a session end. It used to be cleared only in
     seller.js's auth-changed listener — but seller.js is NOT loaded
     on the home page, so a sign-out there left the store name and
     KYC status readable in localStorage (verified headless: real
     Sign out on "/" left {store, me:null}). Every session end funnels
     through clearToken() (logout + all 401 paths), so clearing here
     covers every page. A later header-role revalidation may re-create
     the key as {me:null} — that shell carries no store data. */
  try {
    localStorage.removeItem("nook-market-seller-api-cache");
  } catch {
    // Nothing to clear.
  }
  /* L50 FE-2 (E3 P2): sign-out / dead-session sweep. The seller
     cache above was the only residue cleared, so address extras
     (recipient + phone + street), the order note, EVA history,
     messages, search recents, cart selection and the active-store
     pointer all survived sign-out on a shared device (census
     EN+BN). Every session end funnels through clearToken()
     (logout, 401 paths, delete-account, password change), so the
     sweep lives here and covers home/admin/affiliate/seller pages
     that never load suite.js. List mirrors suite.js
     LOCAL_DATA_KEYS (+ seller-active-store, cart-sync) under the
     "nook-market-" prefix, the raw non-prefixed keys, and legacy
     unprefixed rows. Kept: language (nook-market-store-language)
     and the seller workspace (drafts/registered stores — a session
     expiry must not destroy an in-progress registration). */
  try {
    const prefixed = ["cart-selection", "cart-selection-known", "cart-sync", "checkout-address-extras", "checkout-form", "checkout-preview", "compare", "compared-suppliers", "delivery-city", "feedback", "followed-stores", "held-cart-lines", "messages", "notif-prefs", "order-note", "orders", "quotes", "recent", "reports", "returns", "reviews", "saved-for-later", "search-history", "seller-active-store", "ship-option", "use-coins", "ipr-reports", "buyagain"];
    for (const key of prefixed) {
      localStorage.removeItem("nook-market-" + key);
      localStorage.removeItem(key);
    }
    for (const key of ["nook-search-recents", "nook-eva-history", "nook-eva-rating", "nook-deals-bundles", "nook-deals-coupons", "nook-bf-modal"])
      localStorage.removeItem(key);
  } catch {
    // Storage unavailable — nothing readable to leak either.
  }
}

/** @returns {boolean} true when a token is stored. */
export function isLoggedIn() {
  return Boolean(getToken());
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

/* L48 FE-2: identity claim of a JWT (backend payload: sub/email/
   role/exp/iss/aud/iat/jti/ver), or null when undecodable. Lets a
   same-account token rotation be told apart from an account switch. */
export function decodeJwtSubject(token) {
  try {
    const part = String(token ?? "").split(".")[1];
    if (!part) return null;
    const payload = JSON.parse(
      atob(part.replace(/-/g, "+").replace(/_/g, "/")),
    );
    return typeof payload.sub === "string" && payload.sub ? payload.sub : null;
  } catch {
    return null;
  }
}

let refreshPromise = null;
export async function refreshToken() {
  if (refreshPromise) return refreshPromise;
  const tokenAtStart = getToken();
  /* L48 FE-2: nothing to refresh when signed out — never POST
     /auth/refresh unauthenticated, and never store a token a
     stray response might carry into a signed-out tab. */
  if (!tokenAtStart) return null;
  /* L27 FE-2: never re-refresh a token already proven dead —
     sequential 401s each used to POST /auth/refresh again. */
  if (tokenAtStart === deadToken) return null;
  refreshPromise = (async () => {
    const result = await api("/api/v1/auth/refresh", {
      method: "POST",
      body: {},
      auth: true,
      authRequired: false,
      skipProactiveRefresh: true,
    });
    if (result?.token) {
      /* L48 FE-2 (E3 P2): store the refreshed token ONLY if the
         stored token is still the one that was refreshed. An
         other-tab logout (token removed) or account switch (token
         replaced) landing mid-refresh wins: dropping the result
         keeps the session signed out / keeps the new account, and
         skipping setToken also avoids clearing the dead-token
         latch (resurrecting auth state). Callers get null, so no
         retry replays under the dropped token either. */
      if (getToken() !== tokenAtStart) return null;
      setToken(result.token);
      return result.token;
    }
    return null;
  })();
  try {
    return await refreshPromise;
  } catch (err) {
    /* A 401 from refresh itself proves the session dead; latch it
       so the caller (and every later job) stops instead of
       replaying the original request and refreshing again.
       Transient failures (network/5xx) do not latch. */
    if (err?.status === 401) latchDeadToken(tokenAtStart);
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
const CREDENTIAL_401_RE = /current password is incorrect/i;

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
async function apiRequest(path, { method = "GET", body, auth = true, headers = {}, authRequired = true, keepalive = false, skipProactiveRefresh = false, noRetry = false, _retried = false } = {}) {
  /* Council L28 FE-2 (E3 P2): noRetry opts a GET out of the FX1
     auto-retry — coins/ledger surface their failure immediately
     with a user retry button instead of firing x2 on a 500. */
  /* L27 FE-2: dead-token latch — fail locally, no network, no
     repeat clear/modal. The refresh call itself is exempt only
     while its token is not yet latched (refreshToken guards). */
  if (path !== "/api/v1/auth/refresh" && isDeadSessionCall(path, auth, authRequired)) {
    const latched = getToken();
    if (authRequired && latched && latched === suspectToken && latched !== deadToken) {
      /* Suspect only (background 401): this auth-required caller
         owes the token its one refresh attempt. Success stores a
         fresh token (clearing the latches) and the request below
         proceeds with it; a refresh 401 proves it dead; a
         transient refresh failure falls through to the network
         exactly as before the latch existed. */
      const fresh = await refreshToken().catch(() => null);
      if (!fresh && deadToken === latched) {
        handleSessionDead(latched);
        throw new ApiError(401, "unauthorized", "invalid token");
      }
      if (!fresh) suspectToken = null;
    } else {
      /* Proven dead (or background caller): fail locally. The
         first auth-required caller still gets the clear + sign-in
         handling (once), just without a network 401. */
      if (authRequired && latched && latched === deadToken) handleSessionDead(deadToken);
      throw new ApiError(401, "unauthorized", "invalid token");
    }
  }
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
  if (auth) {
    const token = getToken();
    if (token) requestHeaders.Authorization = `Bearer ${token}`;
  }
  /* FX1: proactive refresh — a token with <5 min left is renewed
     before the request, so a long seller session never dies mid-task.
     Best-effort: a failed refresh still sends the old token. */
  if (auth && !skipProactiveRefresh && getToken()) {
    const tokenBeforeRefresh = getToken();
    const exp = decodeJwtExp(tokenBeforeRefresh);
    if (exp && exp * 1000 - Date.now() < 5 * 60 * 1000) {
      const refreshed = await refreshToken().catch(() => null);
      /* L27 FE-2: refresh 401 latched this token dead — do not send
         the original request just to collect a second 401 (and a
         second refresh). Surface the session-dead handling once. */
      if (isDeadSessionCall(path, auth, authRequired)) {
        if (authRequired && hadToken) handleSessionDead(deadToken);
        throw new ApiError(401, "unauthorized", "invalid token");
      }
      /* L48 FE-2 (E3 P2): the header was stamped with the pre-refresh
         token. Use the refreshed token, or the stored token when it
         is unchanged / a same-account rotation from another tab.
         After an other-tab logout or account switch mid-refresh,
         send NO Authorization: acting as the signed-out account
         would resurrect it, acting as the new account would run
         this tab's old-identity request under the wrong identity
         (the storage-sync repaint re-boots the UI instead). */
      const current = getToken();
      const subjectBefore = decodeJwtSubject(tokenBeforeRefresh);
      if (refreshed) requestHeaders.Authorization = `Bearer ${refreshed}`;
      else if (
        current &&
        (current === tokenBeforeRefresh ||
          (subjectBefore && decodeJwtSubject(current) === subjectBefore))
      )
        requestHeaders.Authorization = `Bearer ${current}`;
      else delete requestHeaders.Authorization;
    }
  }
  /* L27 FE-2: the exact token this request carries — session-dead
     handling keys on it, never on whatever is stored later. */
  const sentToken = requestHeaders.Authorization?.slice("Bearer ".length) ?? null;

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
      if (method === "GET" && attempt === 0 && !aborted && !noRetry) {
        attempt++;
        await sleep(600);
        continue;
      }
      // Network failure / backend down — surface as an ApiError (status 0).
      if (!aborted) setNetworkDown(true);
      throw new ApiError(0, "network_error", err?.message || "Could not reach the Nook server.");
    }
    if (
      method === "GET" &&
      (res.status === 429 || res.status >= 500) &&
      attempt === 0 &&
      !noRetry
    ) {
      attempt++;
      await sleep(600);
      continue;
    }
    break;
  }
  setNetworkDown(false);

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
          noRetry,
          _retried: true,
        });
      }
    }
    if (res.status === 401 && authRequired && hadToken && !isCredential401) {
      /* L27 FE-2: latch + clear + notify exactly once per dead
         token (concurrent in-flight 401s join the same handling). */
      handleSessionDead(sentToken);
    } else if (res.status === 401 && hadToken && !isCredential401 && path !== "/api/v1/auth/refresh") {
      /* Background (authRequired: false) session 401: mark the
         token suspect so later jobs stop hitting the network,
         but keep the old semantics — no clear, no modal, and the
         refresh attempt is still owed (see apiRequest entry). */
      if (sentToken && sentToken !== deadToken) suspectToken = sentToken;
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
    (path === "/api/v1/auth/account" && method === "DELETE");
  if (invalidatesAuthMe) {
    invalidateAuthMe();
    try {
      return await apiRequest(path, opts);
    } finally {
      invalidateAuthMe();
    }
  }
  /* L35 FE-2 (E8 P2 / E2 P3): PDP detail/reviews/related are
     noRetry — the FX1 600 ms auto-retry doubled every 500 and,
     compounded by repaint refetches, flooded the API (58 hits/20 s
     mocked). One attempt per call; suite.js caps re-calls with a
     single-flight guard + long backoff and the honest alert +
     manual Try again. Concurrent identical reads single-flight. */
  if (
    method === "GET" &&
    body === undefined &&
    !keepalive &&
    /^\/api\/v1\/products\/[^/?]+(?:\/(?:reviews|related))?(?:\?|$)/.test(path)
  ) {
    const key = `${path}|${auth ? getToken() ?? "" : ""}`;
    let shared = pdpReadInFlight.get(key);
    if (!shared) {
      shared = apiRequest(path, { ...opts, noRetry: true }).finally(() => {
        if (pdpReadInFlight.get(key) === shared) pdpReadInFlight.delete(key);
      });
      pdpReadInFlight.set(key, shared);
    }
    return shared;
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
      (entry.ok && Date.now() - entry.settledAt <= AUTH_ME_REUSE_MS) ||
      (entry.failedTransient &&
        Date.now() - entry.settledAt <= AUTH_ME_FAIL_REUSE_MS));
  if (!reusable) {
    entry = { token, wantsAuthRequired: false, settledAt: 0, ok: false, failedTransient: false, promise: null };
    authMeEntry = entry;
    entry.promise = (async () => {
      /* L27 FE-2: shared once-per-dead-token handling. */
      const sessionDead = (deadTok) => handleSessionDead(deadTok);
      try {
        const result = await apiRequest(path, { ...opts, authRequired: false, noRetry: true });
        entry.ok = true;
        return result;
      } catch (err) {
        /* L33 FE-2: 5xx/429/network (status 0) backs off — see
           AUTH_ME_FAIL_REUSE_MS. Token is kept; no clear/modal. */
        if (err?.status === 0 || err?.status === 429 || err?.status >= 500)
          entry.failedTransient = true;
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
                noRetry: true,
                _retried: true,
              });
              entry.ok = true;
              entry.token = freshToken;
              return result;
            } catch (retryErr) {
              if (retryErr?.status === 0 || retryErr?.status === 429 || retryErr?.status >= 500)
                entry.failedTransient = true;
              if (
                retryErr?.status === 401 &&
                entry.wantsAuthRequired &&
                getToken() === freshToken
              )
                sessionDead(freshToken);
              throw retryErr;
            }
          }
        }
        if (entry.wantsAuthRequired && getToken() === token) sessionDead(token);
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
  let result;
  try {
    result = await api("/api/v1/auth/register", {
      method: "POST",
      body: { email, password, name, phone: phone || undefined },
      auth: false,
      authRequired: false,
    });
  } catch (err) {
    /* Council L31 FE-2 (E3-P3-1): a duplicate-email 409 could reach
       the auth dialog as raw English ("Email already registered")
       inside an otherwise Bangla form, because auth.js localises
       only the exact backend sentence. Normalise every duplicate-
       email shape (409 / email_taken / already-registered wording)
       to that one sentence, which auth.js maps to BN
       ("এই ইমেইলে ইতিমধ্যে অ্যাকাউন্ট আছে। সাইন ইন করুন।") and
       ties to the email field. Other errors pass through. */
    const message = String(err?.message || "");
    if (
      err?.status === 409 ||
      err?.code === "email_taken" ||
      /email already registered|already exists|email.*taken/i.test(message)
    ) {
      throw new ApiError(
        409,
        "email_taken",
        "An account with this email already exists. Sign in instead.",
      );
    }
    throw err;
  }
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
    const token = getToken();
    /* L27 FE-2: latched dead session — no upload attempt. */
    if (deadToken && (!token || token === deadToken)) {
      if (token) handleSessionDead(token);
      throw new ApiError(401, "unauthorized", "invalid token");
    }
    let res;
    try {
      res = await fetch(`${API_BASE}/api/v1/seller/kyc/documents`, {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: form,
        signal: AbortSignal.timeout(120000),
      });
    } catch (err) {
      throw new ApiError(0, "network_error", err?.message || "Could not reach the Nook server.");
    }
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
      if (res.status === 401 && token && attempt === 0) {
        const freshToken = await refreshToken().catch(() => null);
        if (freshToken) continue;
      }
      /* Same rule as api(): a 401 with no token is a logged-out probe,
         not an expired session — never pop the sign-in modal for it. */
      if (res.status === 401 && token) handleSessionDead(token);
      throw new ApiError(res.status, errBody?.code || `http_${res.status}`, message);
    }
    return json && typeof json === "object" && "data" in json ? json.data : json;
  }
  throw new ApiError(0, "network_error", "Could not reach the Nook server.");
}

/** Clear the stored token. No backend call. Dispatches "nook:auth-changed". */
export async function logout() {
  /* L51 FE-2 (E3 P3-4): EXPLICIT sign-out also sweeps the
     seller-register draft (name/email/phone PII) and every
     seller-register-draft-token:<email> credential, so the next user
     on a shared device inherits neither. Deliberately NOT in
     clearToken(): a 401 session expiry must not destroy an
     in-progress registration. Registered stores/products stay. */
  try {
    const doomed = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && (key === "nook-market-seller-register-draft" || key === "seller-register-draft" || key.startsWith("seller-register-draft-token:") || key.startsWith("nook-market-seller-register-draft-token:")))
        doomed.push(key);
    }
    for (const key of doomed) localStorage.removeItem(key);
  } catch { /* storage unavailable */ }
  clearToken();
  window.dispatchEvent(new CustomEvent("nook:auth-changed"));
}

/** GET /api/v1/auth/me -> the current user's profile. */
export async function me() {
  return api("/api/v1/auth/me");
}

/** @returns {string} a fresh idempotency key for safe checkout retries. */
export function idempotencyKey() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // Fallback for contexts without crypto.randomUUID (very old browsers).
  return `nook-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${Math.random().toString(36).slice(2, 10)}`;
}

/* L50 FE-2 (E6 P3): Coupon Center (?view=coupons on the home page)
   had no visible h1 — "Coupon Center" was an h2, the only h1 was
   the hidden hero headline, and the document title read
   "More to love". The markup/title live in market.js (FE-1), so
   until that file promotes the heading itself this bridge (api.js
   is imported by market.js, hence runs on the home page) promotes
   the rendered h2 to h1 and retitles, EN+BN. Guarded to the
   coupons view only; equality checks make the observer converge
   (market.js re-renders recreate the h2 — the observer re-promotes;
   our own title write is a no-op next pass). */
try {
  if (new URLSearchParams(location.search).get("view") === "coupons") {
    const fixCouponCenterHeading = () => {
      const bn = (() => { try { return localStorage.getItem("nook-market-store-language") === "bn"; } catch { return false; } })();
      const title = bn ? "কুপন সেন্টার · নুক মার্কেট" : "Coupon Center · Nook Market";
      if (document.title !== title) document.title = title;
      const h2 = document.querySelector(".coupon-center-head h2");
      if (h2) {
        const h1 = document.createElement("h1");
        h1.textContent = h2.textContent;
        h2.replaceWith(h1);
      }
      /* L51 FE-2 (E6 P3-1): with the head promoted to h1, the coupon
         sections (Platform/Select/Store) were h3 with no h2 anywhere
         — promote them to h2, keeping ids for aria-labelledby. */
      for (const h3 of document.querySelectorAll(".coupon-center-view section > h3")) {
        const promoted = document.createElement("h2");
        promoted.id = h3.id;
        promoted.textContent = h3.textContent;
        h3.replaceWith(promoted);
      }
    };
    fixCouponCenterHeading();
    new MutationObserver(fixCouponCenterHeading).observe(document.documentElement, { childList: true, subtree: true });
  }
} catch { /* non-browser / storage unavailable */ }
