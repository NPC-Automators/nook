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

/** Store a JWT. Does not dispatch events; callers (login/register) do. */
export function setToken(t) {
  try {
    localStorage.setItem(TOKEN_KEY, t);
  } catch {
    // Storage unavailable (e.g. private mode) — calls will just be unauthenticated.
  }
}

/** Remove the stored JWT. */
export function clearToken() {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Nothing to clear.
  }
}

/** @returns {boolean} true when a token is stored. */
export function isLoggedIn() {
  return Boolean(getToken());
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
 *   the modal.
 *
 * @param {string} path path starting with "/" (e.g. "/api/v1/products")
 * @param {{method?: string, body?: unknown, auth?: boolean, headers?: Record<string, string>, authRequired?: boolean, keepalive?: boolean}} [opts]
 *   `authRequired` (default true, internal): when false, a 401 is thrown
 *   as a plain ApiError without clearing the session or opening the
 *   login UI — used by login/register so a failed sign-in shows its
 *   error in the form instead of reopening the modal.
 *   `keepalive` (default false): pass `keepalive: true` to fetch so a
 *   POST survives an immediately following navigation (e.g. marking a
 *   notification read when its row is a plain link) instead of being
 *   aborted with ERR_ABORTED. Only for small body-less requests.
 */
export async function api(path, { method = "GET", body, auth = true, headers = {}, authRequired = true, keepalive = false } = {}) {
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

  let res;
  try {
    /* P0-SLOW (W5): a stalled tunnel request used to hang forever —
       fetch has no timeout — so a hung /products or /stats call left
       the page on skeletons indefinitely. Bound GETs to 30 s; the
       callers already treat a network error as "empty / placeholder",
       so a timeout degrades to the honest empty state instead of a
       permanent blank. Mutations keep no timeout (a slow upload must
       not be aborted mid-write). */
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers: requestHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(keepalive ? { keepalive: true } : {}),
      ...(method === "GET" ? { signal: AbortSignal.timeout(30000) } : {}),
    });
  } catch (err) {
    // Network failure / backend down — surface as an ApiError (status 0).
    throw new ApiError(0, "network_error", err?.message || "Could not reach the Nook server.");
  }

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
    const message = errBody?.message || res.statusText || `Request failed with status ${res.status}`;
    if (res.status === 401 && authRequired && hadToken) {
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
 * @param {string} kind one of nid_front | nid_back | owner_photo | verification_video | trade_license
 */
export async function uploadKycDocument(kind, file) {
  const form = new FormData();
  form.append("kind", kind);
  form.append("file", file);
  const token = getToken();
  let res;
  try {
    res = await fetch(`${API_BASE}/api/v1/seller/kyc/documents`, {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: form,
    });
  } catch (err) {
    throw new ApiError(0, "network_error", err?.message || "Could not reach the Nook server.");
  }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  if (!res.ok) {
    const errBody = json && typeof json === "object" ? json.error : null;
    const message = errBody?.message || res.statusText || `Upload failed with status ${res.status}`;
    /* Same rule as api(): a 401 with no token is a logged-out probe,
       not an expired session — never pop the sign-in modal for it. */
    if (res.status === 401 && token) {
      clearToken();
      window.dispatchEvent(new CustomEvent("nook:auth-required"));
      import("./auth.js").then((m) => m.showLogin()).catch(() => {});
    }
    throw new ApiError(res.status, errBody?.code || `http_${res.status}`, message);
  }
  return json && typeof json === "object" && "data" in json ? json.data : json;
}

/** Clear the stored token. No backend call. Dispatches "nook:auth-changed". */
export async function logout() {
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
