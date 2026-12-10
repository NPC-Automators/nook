import { api, ApiError, API_BASE, getToken, setToken, clearToken, logout, me, getKyc, resubmitKyc, uploadKycDocument, refreshToken } from "./api.js";
import { showLogin, showRegister, requireAuth, demoSellerLogin } from "./auth.js";
/* DS Centre reads the LIVE catalogue — suite-data.js `products`,
   hydrated by ensureCatalog() before suite.js paints — NOT catalog.js,
   whose `products` export is an empty array by design (see its header)
   and left the DS Centre with no products at all. */
import { products as catalogProducts } from "./suite-data.js";
import { departments, departmentMap } from "./taxonomy.js";
/* Loop 17 S2: the product-thumbnail placeholder is user-visible copy,
   so it goes through the Bangla dictionary (aliased — `label` and
   `local` are both taken as parameter names in this file). */
import { label as storeLabel, t, bnDigits, storeLanguage, updateLanguage, displayNumber, itemsLabel, soldLabel, departmentLabel, reviewsLabel, followersLabel, variantNameLabel, specKeyLabel, tierLabel, removeImageLabel, totalSalesLabel, lastDaysPlacedLabel, aovNoteLabel, conversionNoteLabel, showingBuyersLabel, showingQuestionsLabel, showingReviewsLabel, helpfulLabel, businessDaysLabel, photosHintLabel, uploadedSuffixLabel, joinedProductsLabel } from "./store-language.js";
import {
  esc,
  url,
  cash,
  image,
  productImage,
  read,
  write,
  remove,
  recordId,
  categoryName,
  stores as baseStores,
  displayStoreName,
  quoteStatus,
  returnStatus,
  returnStatuses,
  normalizePromoCode,
  validPromoCode,
} from "./suite-data.js";

/* ---------- real seller API (W6 rewire) ----------
   Seller Center talks to the Rust backend on port 3001 via api.js
   (W1: `api(path, {method, body, auth})`, unwrapped `data`, ApiError on
   failure). Renderers stay synchronous (suite.js paints with innerHTML),
   so API payloads are cached in localStorage (`seller-api-cache`) and
   every seller render kicks off a background refresh + repaint when
   fresh data lands. The cache holds REAL API responses only — no demo
   or seeded data anywhere in this file. */
const SELLER_API = "/api/v1/seller";
/* Product-image upload (W8 contract, LANDED 2026-11-28, live-verified by
   W8): POST /api/v1/seller/products/:id/images, multipart field "image",
   jpg/png/webp only, max 5 MB -> 201 {url, filename, size_bytes,
   content_type}. The upload call lives ONLY in uploadProductImage() below.
   Products can also carry an image URL via the `images` field on
   create/update (see sellerSubmit "seller-product"). */
const PRODUCT_IMAGE_UPLOAD = { method: "POST", path: "/api/v1/seller/products/:id/images", field: "image" };
const apiCache = () => read("seller-api-cache", {});
const saveApiCache = (patch) =>
  write("seller-api-cache", { ...apiCache(), ...patch, updatedAt: new Date().toISOString() });
/* FX1 (W12-02): the register draft must NEVER persist a password.
   sellerSubmit builds the draft from the submitted FormData, which
   includes password/passwordConfirm — the server path scrubs them
   (scrubDraft above), but the local write used to bypass it, leaving
   the plaintext password in localStorage until registration completed
   (the field's own help text already promises "never in a saved
   draft"). Every local draft write goes through this helper, which
   strips password keys first. The in-memory `draft` object still
   carries the password for step-5 validation and the register POST. */
const writeRegisterDraft = (d) => {
  const clean = { ...(d ?? {}) };
  delete clean.password;
  delete clean.passwordConfirm;
  write("seller-register-draft", clean);
};
const cacheReady = (key) => Object.hasOwn(apiCache(), key);
/* FX1 (W12-10/W24-M4): same friendly-error mapping as suite.js —
   technical strings (engine TypeErrors, serde text, bare http codes,
   "Failed to fetch", UUIDs) never reach a seller as a toast. Backend
   messages that already read as plain language pass through. */
const TECHNICAL_ERROR_RE =
  /cannot read propert|failed to (fetch|deserialize)|missing field|request failed with status|http_\d+|networkerror|load failed|timed out|operation timed out|typeerror/i;
/* Loop 25 FE-3 (E4 P2 / E6-1+E6-2): seller toasts + server errors in
   Bangla. EN output is byte-identical to before: known server messages
   are mapped only in BN, the backend's "bad request:"/"conflict:" (etc.)
   Display prefixes are stripped only on the BN path before mapping,
   and an unmapped server message falls back to a generic Bangla line
   instead of leaking English into a BN toast. */
const SERVER_ERROR_BN = {
  "seller verification (kyc) is required before publishing products": "পণ্য প্রকাশের আগে বিক্রেতা যাচাই (KYC) প্রয়োজন।",
  "coupon code already exists": "এই কুপন কোডটি ইতিমধ্যে আছে।",
  "coupon not found": "কুপন পাওয়া যায়নি।",
  "product not found": "পণ্যটি পাওয়া যায়নি।",
  "order not found": "অর্ডারটি পাওয়া যায়নি।",
  "order is already cancelled": "এই অর্ডারটি ইতিমধ্যে বাতিল করা হয়েছে।",
  "order is already deleted": "এই অর্ডারটি ইতিমধ্যে মুছে ফেলা হয়েছে।",
  "dispute not found": "বিরোধটি পাওয়া যায়নি।",
  "dispute is already resolved": "বিরোধটি ইতিমধ্যে মীমাংসা হয়ে গেছে।",
  "document not found": "নথিটি পাওয়া যায়নি।",
  "store not found": "দোকানটি পাওয়া যায়নি।",
  "withdrawal not found": "পেআউটের অনুরোধটি পাওয়া যায়নি।",
  "record not found": "রেকর্ডটি পাওয়া যায়নি।",
  "notification not found": "বিজ্ঞপ্তিটি পাওয়া যায়নি।",
  "variant not found": "ভ্যারিয়েন্টটি পাওয়া যায়নি।",
  "draft not found": "খসড়াটি পাওয়া যায়নি।",
  "user not found": "ব্যবহারকারীকে পাওয়া যায়নি।",
  "user no longer exists": "ব্যবহারকারী আর নেই।",
  "address not found": "ঠিকানাটি পাওয়া যায়নি।",
  "cart line not found": "কার্টের আইটেমটি পাওয়া যায়নি।",
  "payment method not found": "পেমেন্টের মাধ্যমটি পাওয়া যায়নি।",
  "image too large (max 5 mb)": "ছবিটি খুব বড় (সর্বোচ্চ ৫ MB)।",
  "video too large (max 50 mb)": "ভিডিওটি খুব বড় (সর্বোচ্চ ৫০ MB)।",
  "uploaded file is empty": "আপলোড করা ফাইলটি খালি।",
  "uploaded image is empty": "আপলোড করা ছবিটি খালি।",
  "kyc already approved": "যাচাই (KYC) ইতিমধ্যে অনুমোদিত হয়েছে।",
  "kyc already rejected": "যাচাই (KYC) ইতিমধ্যে প্রত্যাখ্যান করা হয়েছে।",
  "kyc already under review": "যাচাই (KYC) ইতিমধ্যে পর্যালোচনায় আছে।",
  "an account with those details already exists": "ওই তথ্য দিয়ে একটি অ্যাকাউন্ট ইতিমধ্যে আছে।",
  "a record with that unique value already exists": "ওই অনন্য মান দিয়ে একটি রেকর্ড ইতিমধ্যে আছে।",
  "store slug is immutable after creation": "দোকান তৈরির পর দোকানের স্লাগ বদলানো যায় না।",
  "invalid email address": "ইমেইল ঠিকানাটি সঠিক নয়।",
  "a valid email is required": "একটি বৈধ ইমেইল ঠিকানা প্রয়োজন।",
  "email is required": "ইমেইল ঠিকানা প্রয়োজন।",
  "account email is invalid": "অ্যাকাউন্টের ইমেইল ঠিকানাটি সঠিক নয়।",
  "account name is required": "অ্যাকাউন্টের নাম প্রয়োজন।",
  "name must not be empty": "নাম খালি রাখা যাবে না।",
  "message is required": "বার্তা প্রয়োজন।",
  "reason is required": "কারণ প্রয়োজন।",
  "category is required": "বিভাগ প্রয়োজন।",
  "city is required": "শহর প্রয়োজন।",
  "country is required": "দেশ প্রয়োজন।",
  "code is required": "কোড প্রয়োজন।",
  "kind is required": "ধরন প্রয়োজন।",
  "invalid kind field": "ধরনটি সঠিক নয়।",
  "stock is required": "মজুতের পরিমাণ প্রয়োজন।",
  "payout method is required": "পেআউটের মাধ্যম প্রয়োজন।",
  "payment_method is required": "পেমেন্টের মাধ্যম প্রয়োজন।",
  "recipient is required": "প্রাপকের নাম প্রয়োজন।",
  "address_line is required": "ঠিকানা প্রয়োজন।",
  "postal_code is required": "পোস্টাল কোড প্রয়োজন।",
  "delivery address is required": "ডেলিভারির ঠিকানা প্রয়োজন।",
  "variant name is required": "ভ্যারিয়েন্টের নাম প্রয়োজন।",
  "amount must be > 0": "পরিমাণ ০-এর বেশি হতে হবে।",
  "flat coupon needs off > 0": "নির্দিষ্ট পরিমাণের কুপনে ছাড়ের পরিমাণ ০-এর বেশি হতে হবে।",
  "discount must be 0–100": "ছাড় ০–১০০-এর মধ্যে হতে হবে।",
  "stock must be 0–999,999": "মজুত ০–৯৯৯,৯৯৯-এর মধ্যে হতে হবে।",
  "variant stock must be >= 0": "ভ্যারিয়েন্টের মজুত ০ বা তার বেশি হতে হবে।",
  "original price must be >= 0": "মূল দাম ০ বা তার বেশি হতে হবে।",
  "at most 10 images": "সর্বোচ্চ ১০টি ছবি দেওয়া যাবে।",
  "at most 20 variants": "সর্বোচ্চ ২০টি ভ্যারিয়েন্ট দেওয়া যাবে।",
  "at most 50 attributes": "সর্বোচ্চ ৫০টি বৈশিষ্ট্য দেওয়া যাবে।",
  "at most 10 evidence urls": "সর্বোচ্চ ১০টি প্রমাণের লিঙ্ক দেওয়া যাবে।",
  "max_discount must be >= 0": "সর্বোচ্চ ছাড় ০ বা তার বেশি হতে হবে।",
  "min_spend must be >= 0": "সর্বনিম্ন কেনাকাটা ০ বা তার বেশি হতে হবে।",
  "max_per_shopper must be 1–99": "প্রতি ক্রেতার সর্বোচ্চ পরিমাণ ১–৯৯ হতে হবে।",
  "step must be 1–5": "ধাপ ১–৫-এর মধ্যে হতে হবে।",
  "days must be between 1 and 90": "দিনের সংখ্যা ১–৯০-এর মধ্যে হতে হবে।",
  "days must be a number between 1 and 90": "দিনের সংখ্যা ১–৯০-এর মধ্যে একটি সংখ্যা হতে হবে।",
  "qty must be at least 1": "পরিমাণ কমপক্ষে ১ হতে হবে।",
  "insufficient coins balance": "আপনার কয়েনের ব্যালেন্স যথেষ্ট নয়।",
  "already checked in today": "আজ ইতিমধ্যে চেক-ইন করা হয়েছে।",
  "cart is empty": "কার্ট খালি।",
  "this item is out of stock": "এই আইটেমটি মজুতে নেই।",
  "products must not be empty": "পণ্যের তালিকা খালি রাখা যাবে না।",
  "product_id is required for scope 'product'": "পণ্য-ভিত্তিক কুপনের জন্য একটি পণ্য বেছে নিন।",
  "invalid draft data": "খসড়ার তথ্য সঠিক নয়।",
  "invalid token": "আপনার সেশনের মেয়াদ শেষ হয়েছে — অনুগ্রহ করে আবার সাইন ইন করুন।",
  "missing or malformed authorization header": "আপনার সেশনের মেয়াদ শেষ হয়েছে — অনুগ্রহ করে আবার সাইন ইন করুন।",
  "body must not be empty": "তথ্য খালি পাঠানো যাবে না।",
  "data must be a json object": "পাঠানো তথ্য সঠিক নয়।",
  "from must not be after to": "শুরুর তারিখ শেষের তারিখের পরে হতে পারবে না।",
  "an address field is too long": "ঠিকানার একটি তথ্য খুব লম্বা।",
  "payment_method is too long": "পেমেন্টের মাধ্যমের নাম খুব লম্বা।",
};
const localizeServerError = (msg) => {
  if (storeLanguage() !== "bn") return msg;
  const stripped = String(msg).replace(/^(bad request|conflict|forbidden|not found|unauthorized|internal error|too many requests|method not allowed):\s*/i, "");
  const key = stripped.trim().toLowerCase();
  if (SERVER_ERROR_BN[key]) return SERVER_ERROR_BN[key];
  if (/^coupon not found:/.test(key)) return "কুপন পাওয়া যায়নি।";
  if (/^product( .+)? not found$/.test(key)) return "পণ্যটি পাওয়া যায়নি।";
  if (/^store .+ not found$/.test(key)) return "দোকানটি পাওয়া যায়নি।";
  if (/^cannot approve kyc/.test(key)) return "যাচাই (KYC) অনুমোদন করা যায়নি — কিছু নথি বাকি আছে।";
  if (/^unknown status/.test(key)) return "অর্ডারের অবস্থাটি সঠিক নয়।";
  return "কিছু ভুল হয়েছে — অনুগ্রহ করে আবার চেষ্টা করুন।";
};
const apiErrMessage = (err) => {
  const fallback = t("Seller API request failed.", "বিক্রেতার অনুরোধটি ব্যর্থ হয়েছে।");
  if (!err) return fallback;
  if (typeof err === "string") return localizeServerError(err);
  const status = err.status ?? err.statusCode ?? null;
  if (status === 0 || err.code === "network_error")
    return t("Couldn't reach Nook — check your connection and try again.", "Nook-এ পৌঁছানো যায়নি — আপনার সংযোগ যাচাই করে আবার চেষ্টা করুন।");
  if (status === 429)
    return t("Too many tries — please wait a moment and try again.", "অনেকবার চেষ্টা করা হয়েছে — অনুগ্রহ করে একটু অপেক্ষা করে আবার চেষ্টা করুন।");
  if (status === 401) return t("Your session expired — please sign in again.", "আপনার সেশনের মেয়াদ শেষ হয়েছে — অনুগ্রহ করে আবার সাইন ইন করুন।");
  if (status >= 500)
    return t("Nook is having trouble right now — please try again in a moment.", "Nook-এ এখন সমস্যা হচ্ছে — অনুগ্রহ করে একটু পরে আবার চেষ্টা করুন।");
  const msg = err.message || err.code || fallback;
  /* Council L39 FE-3 (E4 P3-4): bad filter enums came back raw
     ("bad request: unknown status filter 'banana'
     (active|draft|out_of_stock|low_stock)") — internal names that
     don't match the UI values. Map the whole class to one honest,
     localized line in EN and BN; the Retry + filter controls stay. */
  if (/unknown .*?(status|sort|filter)|invalid .*?(status|sort|filter)/i.test(msg))
    return t("That filter isn't valid — choose one of the listed options and try again.", "এই ফিল্টারটি সঠিক নয় — তালিকার একটি অপশন বেছে আবার চেষ্টা করুন।");
  /* Council L41 FE-3 (E4 P3-4): orders from=banana leaked the raw
     backend "bad request: from must be a date (YYYY-MM-DD)". */
  if (/must be a date|invalid date/i.test(msg))
    return t("That date isn't valid — enter dates as YYYY-MM-DD and try again.", "ওই তারিখটি সঠিক নয় — তারিখ YYYY-MM-DD আকারে দিয়ে আবার চেষ্টা করুন।");
  if (/from must not be after to/i.test(msg))
    return t("The start date must not be after the end date.", "শুরুর তারিখ শেষের তারিখের পরে হতে পারবে না।");
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(msg))
    return t("Something went wrong — please try again.", "কিছু ভুল হয়েছে — অনুগ্রহ করে আবার চেষ্টা করুন।");
  if (TECHNICAL_ERROR_RE.test(msg))
    return t("Something went wrong — please try again.", "কিছু ভুল হয়েছে — অনুগ্রহ করে আবার চেষ্টা করুন।");
  return localizeServerError(msg);
};
const apiErrStatus = (err) => err?.status ?? err?.statusCode ?? null;
/* Re-render the seller view in place (suite.js's paint() is not exported).
   Skipped while a modal dialog is open so a refresh never wipes typed input. */
function repaintSeller() {
  const mainEl = document.getElementById("suite-main");
  if (!mainEl) return;
  /* An open dialog (e.g. the sign-in modal the API 401 handler opens)
     must not freeze the page on the "Checking your account…" placeholder:
     dialogs live outside #suite-main, so replacing the main content
     cannot close one. Only skip the repaint when a dialog is open AND the
     main already shows real content (a form the user may be filling in). */
  if (document.querySelector("dialog[open]") && !document.getElementById("seller-gate-loading")) return;
  const params = new URLSearchParams(location.search);
  const view = params.get("view");
  try {
    if (view === "seller") mainEl.innerHTML = sellerPage(params);
    else if (view === "seller-register") mainEl.innerHTML = sellerRegisterPage(params);
    /* Council Loop 1 (S-FE-6, footer hold): suite.js paint() holds the
       footer while the "Checking your account…" gate is up — the gate
       is a placeholder for a much taller layout. Release it here, once
       the real seller layout has landed (gate gone); the footer then
       sits below the tall content and appears without shifting it. */
    if (!document.getElementById("seller-gate-loading"))
      document.body.classList.add("nook-ready");
    /* F100-L5 W2 (X2 precise): sync the mask-fade toggle on every repaint. */
    document.querySelectorAll(".table-wrap").forEach(syncTableWrapEnd);
  } catch { /* leave the current paint up; next navigation re-renders */ }
}
/* --- current user / role gating --- */
let meRole = apiCache().me?.role ?? null; // cached role; null = unknown
let meLoading = false;
/* Loop 13 P1: the cached role above is STALE after any token swap in a
   previous page load (e.g. buyer -> demo-seller login, which navigates
   away before the new role is ever fetched). Until the cache is
   revalidated against GET /auth/me it must not be trusted as final:
   sellerGate() kicks off one revalidation per page load, and the
   nook:auth-changed listener below invalidates it on every login /
   logout in this page. meValidated flips true only on a real answer
   (success or 401); other failures leave it false so a later paint
   retries, throttled to one attempt per 5 s. */
let meValidated = false;
let lastMeAttempt = 0;
async function loadMe() {
  if (meLoading) return;
  /* Loop 14 (L14-C cosmetic): with no token stored there is no
     session to check — calling GET /auth/me anyway 401s, and the
     browser logs the failed request as a console error on every
     logged-out Seller Center visit. Resolve locally instead. */
  if (!getToken()) {
    /* T1 (Loop 17 P1): repaint only when the role actually changed.
       The old code repainted unconditionally, and the seller-register
       step-6 render calls loadMe() on every paint — so a logged-out
       step-6 visit recursed loadMe -> repaintSeller -> sellerRegisterPage
       -> loadMe ... synchronously until "Maximum call stack size exceeded". */
    const changed = meRole !== "logged-out";
    meRole = "logged-out";
    saveApiCache({ me: null });
    meValidated = true;
    if (changed) repaintSeller();
    return;
  }
  meLoading = true;
  lastMeAttempt = Date.now();
  try {
    const user = await me();
    meRole = user?.role ?? null;
    saveApiCache({ me: user ? { id: user.id, email: user.email, name: user.name, role: user.role } : null });
    meValidated = true;
    if (meRole === "seller" || meRole === "admin") void refreshSellerStore();
    repaintSeller();
  } catch (err) {
    if (apiErrStatus(err) === 401) {
      meRole = "logged-out";
      saveApiCache({ me: null });
      meValidated = true;
      repaintSeller();
    }
  } finally {
    meLoading = false;
  }
}
/* Loop 13 P1: a login/logout (incl. the demo-seller login, which
   logs a buyer out first) swaps the token — the cached `me` belongs
   to the previous account. Drop it and re-resolve the role; a fresh
   page load revalidates via sellerGate() instead, since this
   listener cannot run across a navigation. */
window.addEventListener("nook:auth-changed", () => {
  meValidated = false;
  saveApiCache({ me: null });
  if (getToken()) {
    meRole = null; /* unknown — loadMe() resolves it */
    void loadMe();
  } else {
    /* FX1 (W24-LOW): the seller cache (store, KYC status, dashboard,
       …) survived logout — a shared-device logout left the store name
       and KYC status readable in localStorage. Drop the whole cache;
       a fresh login rehydrates it. */
    try { localStorage.removeItem("nook-market-seller-api-cache"); } catch { /* ignore */ }
    meRole = "logged-out";
    repaintSeller();
  }
});
/* F100-L5 W2 (X2 precise): the CSS mask fade on .table-wrap (suite.css)
   also fades the last column at max scroll. Toggle .scrolled-end exactly
   at max scroll so the fade disappears there and returns on scroll-back.
   Scroll events don't bubble, so listen in the capture phase and filter
   to .table-wrap targets; repaintSeller() syncs every wrap after each
   repaint since seller tables are re-rendered. The <= 1px slack absorbs
   sub-pixel rounding; a non-overflowing wrap never gets the class.
   F100-L7 W1: exported so suite.js paint() can run the same initial
   sync for non-seller tables (notably the compare table) — paint()
   never did. */
export const syncTableWrapEnd = (wrap) => {
  if (!wrap) return;
  const atEnd = wrap.scrollWidth - wrap.clientWidth - wrap.scrollLeft <= 1;
  wrap.classList.toggle("scrolled-end", atEnd && wrap.scrollWidth > wrap.clientWidth);
};
document.addEventListener("scroll", (e) => {
  const wrap = e.target?.closest?.(".table-wrap");
  if (wrap) syncTableWrapEnd(wrap);
}, true);
/* "seller" | "buyer" | "logged-out" | "unknown" (unknown kicks off loadMe). */
function sellerGate() {
  /* Loop 13 P1: a cached role is a first-paint hint only — revalidate
     it once against /auth/me so a stale buyer role can never pin the
     buyer landing after a token swap. The cached gate is still
     returned immediately; loadMe()'s repaint corrects it when the
     live role lands. */
  if (!meValidated && !meLoading && Date.now() - lastMeAttempt > 5000) void loadMe();
  if (meRole === "seller" || meRole === "admin") return "seller";
  if (meRole === "buyer") return "buyer";
  if (meRole === "logged-out") return "logged-out";
  void loadMe();
  return "unknown";
}
const isSellerRole = () => meRole === "seller" || meRole === "admin";
/* Loop 18 (L18-C P3-7): seller endpoints 403 for buyers — correct
   gating, but every such fetch logs "Failed to load resource: 403"
   in the console, and fetch() cannot suppress that: the browser logs
   any non-2xx response whether or not the caller catches it. So a
   seller probe must never be ISSUED unless the role is a LIVE-
   validated seller/admin. Two paths fired them for buyers: (a) a
   buyer at register step 6 (has a token, no seller role) hit
   refreshSellerStore/refreshKyc; (b) a buyer whose cached role was
   still "seller" from a previous session rendered the seller shell
   and fired dashboard/finances/analytics/store/kyc before loadMe()
   revalidated. A cached role is only a first-paint hint — loadMe()
   revalidates and repaints, so a real seller's fetches just wait for
   that repaint (and register step 5 sets meRole directly, with step
   6 kicking off loadMe()). */
const sellerFetchesAllowed = () => meValidated && isSellerRole();
/* --- background refresh (throttled: at most once per 30 s per key) --- */
const lastFetch = {};
const shouldRefresh = (key) => !lastFetch[key] || Date.now() - lastFetch[key] > 30_000;
/* Wave 1 (D1 §5.3): Overview chart ranges are 7/30/90 days (the
   analytics API takes ?days=1..90); old ?days=14 links map to 30. */
const overviewDays = (params) => {
  const n = Number(params?.get?.("days"));
  return [7, 30, 90].includes(n) ? n : 30;
};
/* Wave 3 (D4 §6.3): Analytics ranges are 7/14/30/90, wired to the real
   ?days= API (1-90). The cache is stamped with the fetched window
   (analyticsDays) so a shorter cached series is never labelled as a
   longer range; Overview keeps its own overviewAnalytics keys and is
   never clobbered by an Analytics range. */
const analyticsDays = (params) => {
  const n = Number(params?.get?.("days"));
  return [7, 14, 30, 90].includes(n) ? n : 14;
};
/* Council L5 (SFE3, E4-P1 follow-up, BE-2 handoff): the throttle above
   is keyed by tab only — a same-tab repaint with changed filter params
   inside 30 s skipped the refetch entirely and kept painting stale
   rows. lastFetchParams records the params the last products fetch
   ran with; a params change always refetches, whatever the clock
   says. Same-params repaints inside 30 s still skip (no fetch storm
   during boot), and the existing `lastFetch["tab:products"] = 0`
   resets (post-mutation) still force a refetch via the clock. */
const lastFetchParams = {};
/* Council L5 (SFE3, E4-P1): the ONE mapping from the Products URL
   params (q/cat/status/sort/page) to the GET /seller/products query —
   refreshSellerTab fetches with it and productsPage compares the
   cached stamp against it. A single helper so the two can never drift:
   the backend takes `category` (not `cat`) and `search` (not `q`), and
   status values map to the backend's low_stock / out_of_stock. */
const productsApiQuery = (sp) => {
  const qs = new URLSearchParams();
  const q = (sp.get("q") ?? "").trim();
  if (q) qs.set("search", q.slice(0, 100));
  const cat = sp.get("cat") ?? "";
  if (cat) qs.set("category", cat);
  const st = sp.get("status") ?? "";
  if (st) qs.set("status", { active: "active", draft: "draft", low: "low_stock", out: "out_of_stock" }[st] ?? st);
  const sort = sp.get("sort") ?? "";
  if (sort) qs.set("sort", sort);
  const pageNum = Math.max(1, Number(sp.get("page") ?? 1) || 1);
  qs.set("page", String(pageNum));
  qs.set("per_page", "20");
  return qs;
};
/* Council L5 (SFE3, E4 P3-3): typing in the Products search did
   nothing until Enter — live-filter with a 700 ms debounce (the form
   submits on pause, so the URL stays the source of truth and the
   pager keeps the query). The isConnected guard stops a stale timer
   firing after an Enter-submit already navigated away. */
window.nookSellerFilterType = (input) => {
  clearTimeout(window.nookSellerFilterTimer);
  window.nookSellerFilterTimer = setTimeout(() => {
    if (input.isConnected) input.form?.requestSubmit();
  }, 700);
};
/* Council L40 FE-3 (E6 P3-2): the Guides support char counter was
   hardcoded Latin ("0 / 2000") in BN mode, initial render and oninput
   alike. displayNumber renders BN digits in BN, Latin in EN. */
window.nookSellerCharCount = (textarea) => {
  const counter = textarea.closest("label")?.querySelector("[data-char-count]");
  if (counter) counter.textContent = `${displayNumber(textarea.value.length)} / ${displayNumber(2000)}`;
};
/* Council L6 (SFE3, E4-P3-1): the Products filter form was a plain GET
   form, so every filter change was a full page load — the new page's
   boot (role check, store fetch) left .seller-content empty for
   ~0.4–3 s before the skeleton painted, and the change fired two
   identical seller/products requests (the first aborted by the
   navigation). Filter changes now navigate in-page, the same pattern
   suite.js spaTabGo uses for tab links: pushState + repaintSeller()
   paints the skeleton synchronously inside the submit task, and
   sellerPage's refreshSellerTab fires exactly one fetch for the new
   params (its paramsKey guard also dedupes repaints while in flight).
   Only the Products filter form is intercepted — the bulk-action form
   (data-form) and the Orders/Inventory filters keep their existing
   behaviour. Back/forward is handled by suite.js's popstate handler
   (same view → paint()). */
document.addEventListener(
  "submit",
  (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (form.dataset.form) return; /* data-form submits belong to suite.js */
    if (new URLSearchParams(location.search).get("view") !== "seller") return;
    if (form.querySelector('input[name="tab"]')?.value !== "products") return;
    if (!form.querySelector('select[name="cat"]')) return;
    event.preventDefault();
    const next = new URLSearchParams();
    for (const [k, v] of new FormData(form).entries()) {
      if (String(v).trim() !== "") next.set(k, String(v));
    }
    if (!next.get("view")) next.set("view", "seller");
    if (!next.get("tab")) next.set("tab", "products");
    /* Same params (e.g. Apply right after the select's auto-submit):
       no new history entry — otherwise Back would land on the identical
       URL and look broken. Repaint anyway (a no-op: the fetch guard
       skips the refetch and the rows still match). */
    const nextUrl = "/commerce.html?" + next.toString();
    if (nextUrl !== location.pathname + location.search) history.pushState(null, "", nextUrl);
    window.scrollTo(0, 0);
    repaintSeller();
  },
  true,
);
async function refreshSellerStore() {
  if (!sellerFetchesAllowed()) return; /* Loop 18 P3-7: never probe seller endpoints on a buyer / unvalidated role — a 403 logs console noise. */
  if (!shouldRefresh("store")) return;
  lastFetch.store = Date.now();
  try {
    /* Loop 7 (I1): GET /seller/store carries only the stale catalogue
       `followers` (0) — the live count is the public store detail's
       `follow_count` (rows in store_follows). Merge it in so the
       sidebar / profile / reviews show the real number. */
    const store = await api(`${SELLER_API}/store`, { auth: true });
    try {
      const pub = await api(`/api/v1/stores/${encodeURIComponent(store.id)}`, { auth: false });
      if (typeof pub?.follow_count === "number") store.follow_count = pub.follow_count;
      /* F100 L26 W1 (L25-W4-3): same merge as follow_count — the public
         detail carries the live `feedback` aggregation (avg_rating),
         which GET /seller/store does not; the sidebar / profile rating
         reads it via storeLiveRating(). */
      if (pub?.feedback && typeof pub.feedback.avg_rating === "number") store.feedback = pub.feedback;
    } catch { /* keep the catalogue figure */ }
    saveApiCache({ store });
    /* Loop 43 FE-3 (E4 P2-1): keep the buyer-side Ad-label store key
       pointed at THIS seller's store on every store refresh, not only
       on store-switch/registration, and re-evaluate which campaigns
       may label (store/type/audience/dates) against it. */
    if (store?.id) write("seller-active-store", store.id);
    syncMarketingLabels();
    repaintSeller();
  } catch (err) {
    if (apiErrStatus(err) === 401) void loadMe(); /* 404 = no store yet; leave cache */
  }
}
/* Council L39 FE-3 (E4 P3-2): a beyond-range ?page= (42 of 37,
   999 of 4) stranded the seller on 0 rows with a false "No products
   yet" and Prev walking back one empty page at a time. When the
   server reports total_pages below the requested page, refetch the
   LAST page (page 1 when the set is empty) and replaceState the URL
   to match, so rows, pager label and URL all tell the same truth.
   Returns the clamped response (or the original when in range). */
async function clampSellerPage(tab, qs, pageNum, page, fetchPage) {
  const totalPages = page?.total_pages;
  if (typeof totalPages !== "number" || pageNum <= Math.max(1, totalPages)) return page;
  const last = Math.max(1, totalPages);
  qs.set("page", String(last));
  const clamped = await fetchPage(qs);
  const sp = new URLSearchParams(location.search);
  if (sp.get("view") === "seller" && (sp.get("tab") ?? "overview") === tab
      && Math.max(1, Number(sp.get("page") ?? 1) || 1) === pageNum) {
    sp.set("page", String(last));
    history.replaceState(null, "", location.pathname + "?" + sp.toString());
    lastFetchParams["tab:" + tab] = tab === "products"
      ? productsApiQuery(sp).toString()
      : ["q", "status", "from", "to", "filter", "page"].map((k) => sp.get(k) ?? "").join("|");
  }
  return clamped;
}
/* Council L41 FE-3 (E4 P2-1): orders status chips counted the loaded
   20-row page (sum 20 vs pager 67). The orders API has no counts
   field, so fetch each status's true total (per_page=1, same
   search/from/to filters as the list; the page-local payment filter
   is excluded). Memoised 30 s per filter key — status-chip clicks
   reuse it; any failed total yields null (chips show a loading
   ellipsis, never a page-only number dressed as a store total). */
let ordersCountsMemo = { key: null, counts: null, at: 0 };
const ordersCountsKey = (q, from, to) => [q, from, to].join("|");
async function fetchOrdersStatusCounts(q, from, to) {
  const key = ordersCountsKey(q, from, to);
  if (ordersCountsMemo.key === key && ordersCountsMemo.counts
      && Date.now() - ordersCountsMemo.at < 30_000)
    return { key, counts: ordersCountsMemo.counts };
  const totals = await Promise.all(ORDER_STATUSES.map(async (st) => {
    const qs = new URLSearchParams();
    if (q) qs.set("search", q.slice(0, 100));
    qs.set("status", st);
    if (from) qs.set("from", from);
    if (to) qs.set("to", to);
    qs.set("page", "1");
    qs.set("per_page", "1");
    try {
      const res = await api(`${SELLER_API}/orders?${qs}`, { auth: true });
      return typeof res?.total === "number" ? res.total : null;
    } catch { return null; }
  }));
  if (totals.some((v) => v == null)) return { key, counts: null };
  const counts = Object.fromEntries(ORDER_STATUSES.map((st, i) => [st, totals[i]]));
  ordersCountsMemo = { key, counts, at: Date.now() };
  return { key, counts };
}
async function refreshSellerTab(tab) {
  if (!sellerFetchesAllowed()) return; /* Loop 18 P3-7: see sellerFetchesAllowed — a stale cached seller role must not fire seller fetches for a buyer. */
  const key = "tab:" + tab;
  /* Council L5 (SFE3, E4-P1 follow-up): the 30 s throttle is per-tab,
     so a params change inside 30 s must still refetch — otherwise a
     same-tab repaint keeps the previous filter's rows. paramsKey is
     null for every tab except products and overview (chart range). */
  /* Wave 2: orders/inventory joins products — status chips, segmented
     stock filters and pagers navigate in-page (SPA), so a params
     change inside the 30 s throttle must still refetch (D2 §6.1). */
  const paramsKey = tab === "products" ? productsApiQuery(new URLSearchParams(location.search)).toString()
    : tab === "overview" ? "days:" + overviewDays(new URLSearchParams(location.search))
    : tab === "orders" || tab === "inventory" ? (() => { const sp = new URLSearchParams(location.search); return ["q","status","from","to","filter","page"].map((k) => sp.get(k) ?? "").join("|"); })()
    : tab === "analytics" ? "days:" + analyticsDays(new URLSearchParams(location.search))
    : null;
  if (!shouldRefresh(key) && (paramsKey == null || lastFetchParams[key] === paramsKey)) return;
  lastFetch[key] = Date.now();
  /* Record the params when the fetch STARTS, not after it lands — a
     repaint while the fetch is in flight must not fire a duplicate
     (lastFetchParams is still the previous params until then, so the
     params-change check would otherwise pass and double-fetch). A
     failed fetch keeps the pre-existing 30 s throttle either way. */
  if (paramsKey != null) lastFetchParams[key] = paramsKey;
  try {
    if (tab === "overview") {
      /* Wave 1 (D1 §5.3/§5.6): the chart needs the selected window
         PLUS the prior window for the vs-prior-period line, so fetch
         2x days (90 max — the API cap, so 90D has no prior window).
         Top products get their OWN fetch at exactly `days` so their
         "Last N days" label is true, and both live under overview*
         keys: the Analytics tab's `analytics` cache (14-day view) is
         never clobbered by an Overview range. Low-stock rows are the
         real inventory endpoint (low_stock_only), 5 rows for the
         panel; a failed fetch caches null so the panel falls back to
         the dashboard count alert instead of a false empty state. */
      const days = overviewDays(new URLSearchParams(location.search));
      const fetchedDays = days <= 30 ? days * 2 : 90;
      const [dashboard, analytics, topAnalytics, finances, notifications, unreadCount, ordersPage1, lowStock] = await Promise.all([
        api(`${SELLER_API}/dashboard`, { auth: true }),
        api(`${SELLER_API}/analytics?days=${fetchedDays}`, { auth: true }).catch(() => null),
        days <= 30 ? api(`${SELLER_API}/analytics?days=${days}`, { auth: true }).catch(() => null) : Promise.resolve(null),
        api(`${SELLER_API}/finances`, { auth: true }).catch(() => null),
        /* Loop 3 W3: keep the sidebar unread badge live from the real feed.
           Loop 2 fix-up (FX2-FE, BE-2 handoff): ?lang=bn so the backend
           renders templates in Bangla for BN users (defaults to EN).
           Council L6 (FX6-FE-A): re-fetch pages 1..sellerNotifPage, not
           page 1 only — a page-1 overwrite here collapsed a loaded tail
           (665 -> 100) on every Overview visit. */
        fetchSellerNotificationsFeed().catch(() => null),
        /* Loop 20 P3: the badge must show the TRUE unread count, not the
           unread rows inside one loaded page (the feed caps at 100/page,
           so the old badge saturated). GET /unread-count is the source. */
        api(`/api/v1/notifications/unread-count`, { auth: true }).catch(() => null),
        /* Council L6 (SFE3, E4-P1): the Overview's recent orders are the
           same orders the Manage drawer needs — fetch page 1 here too,
           so every Overview action (Manage, ship, confirm, cancel,
           print slip) works in a cold session without an Orders-tab
           visit first. Only when the Orders cache is still empty: never
           overwrite a live filtered/paged Orders cache with unfiltered
           page 1 (that would flash wrong-filter rows on the Orders tab
           until its own refetch lands). */
        api(`${SELLER_API}/orders?page=1&per_page=20`, { auth: true }).catch(() => null),
        api(`${SELLER_API}/inventory?low_stock_only=true&per_page=5`, { auth: true }).catch(() => null),
      ]);
      saveApiCache({ dashboard,
        ...(analytics ? { overviewAnalytics: analytics, overviewAnalyticsDays: fetchedDays } : {}),
        ...((topAnalytics ?? (days > 30 ? analytics : null)) ? { overviewTopAnalytics: topAnalytics ?? analytics, overviewTopDays: days } : {}),
        ...(finances ? { finances } : {}),
        ...(notifications ? { notifications } : {}),
        ...(unreadCount ? { notificationsUnreadCount: unreadCount.unread_count ?? null } : {}),
        lowStockItems: lowStock ? (lowStock.items ?? []) : null,
        lowStockTotal: lowStock ? (lowStock.total ?? null) : null,
        ...(ordersPage1 && !cacheReady("orders") ? { orders: ordersPage1?.items ?? ordersPage1 ?? [], ordersTotal: ordersPage1?.total ?? null, ordersPage: ordersPage1?.page ?? 1, ordersTotalPages: ordersPage1?.total_pages ?? null } : {}) });
    } else if (tab === "products") {
      /* L4-B P1-3: paginated like Orders (20/page, `page` from the
         URL) and filtered on the SERVER (search/department/status/
         sort go to GET /seller/products) — the old code fetched
         per_page=100 once and filtered client-side, so only the
         first 100 of 725 ever showed and the chips counted the
         loaded page, not the store. `counts` is the whole-store
         Active/Draft/Low-stock/Out-of-stock from the same response. */
      const sp = new URLSearchParams(location.search);
      const qs = productsApiQuery(sp);
      const pageNum = Math.max(1, Number(sp.get("page") ?? 1) || 1);
      const page = await clampSellerPage(tab, qs, pageNum,
        await api(`${SELLER_API}/products?${qs}`, { auth: true }),
        (q2) => api(`${SELLER_API}/products?${q2}`, { auth: true }));
      saveApiCache({
        products: page?.items ?? page ?? [],
        productsTotal: page?.total ?? null,
        productsPage: page?.page ?? pageNum,
        productsTotalPages: page?.total_pages ?? null,
        productsCounts: page?.counts ?? null,
        /* Council L5 (SFE3, E4-P1): stamp the rows with the exact
           query they were fetched for — productsPage renders cached
           rows only when the stamp matches the current URL, so a
           filtered page never paints the previous filter's rows
           while its own fetch is still in flight. */
        productsQuery: qs.toString(),
        productsError: null,
      });
    } else if (tab === "inventory") {
      /* L4-B P1-3: same pagination as Orders; low/out filters run on
         the server (GET /seller/inventory supports low_stock_only /
         out_of_stock_only), so a filtered page is the real filtered
         set, not a slice of one loaded page. Loop 15 Q3: name/SKU
         search goes to GET /seller/inventory?q= (Loop 15 Q1 backend)
         — the `q` is sent only when non-empty, so unfiltered loads
         behave exactly as before. */
      const sp = new URLSearchParams(location.search);
      const qs = new URLSearchParams();
      const q = (sp.get("q") ?? "").trim();
      if (q) qs.set("q", q.slice(0, 100));
      const filter = sp.get("filter") ?? "";
      if (filter === "low") qs.set("low_stock_only", "true");
      if (filter === "out") qs.set("out_of_stock_only", "true");
      const pageNum = Math.max(1, Number(sp.get("page") ?? 1) || 1);
      qs.set("page", String(pageNum));
      qs.set("per_page", "20");
      const page = await clampSellerPage(tab, qs, pageNum,
        await api(`${SELLER_API}/inventory?${qs}`, { auth: true }),
        (q2) => api(`${SELLER_API}/inventory?${q2}`, { auth: true }));
      saveApiCache({
        inventory: page?.items ?? page ?? [],
        inventoryTotal: page?.total ?? null,
        inventoryPage: page?.page ?? pageNum,
        inventoryTotalPages: page?.total_pages ?? null,
        inventoryQuery: qs.toString(),
        inventoryError: null,
      });
    } else if (tab === "customers") {
      /* L4-B P2-1: customers are derived from the seller's real
         orders (GET /seller/orders) — the tab used to read only
         localStorage `seller-customers`, which nothing ever wrote,
         so it was permanently empty. Kept under its own cache key
         so it never disturbs the Orders tab's paginated cache. */
      const res = await api(`${SELLER_API}/orders?per_page=100`, { auth: true });
      saveApiCache({ customerOrders: res?.items ?? res ?? [], customerOrdersTotal: res?.total ?? null, customersError: null });
    } else if (tab === "orders") {
      /* FE-2 (S5): search / dates / status / page go to the server
         (GET /seller/orders supports search, from, to, status, page,
         per_page) — no more client-side filtering over max 100 rows. */
      const sp = new URLSearchParams(location.search);
      const qs = new URLSearchParams();
      const q = (sp.get("q") ?? "").trim();
      if (q) qs.set("search", q.slice(0, 100));
      const st = sp.get("status") ?? "";
      if (st) qs.set("status", st);
      const from = sp.get("from") ?? "";
      const to = sp.get("to") ?? "";
      if (from) qs.set("from", from);
      if (to) qs.set("to", to);
      const pageNum = Math.max(1, Number(sp.get("page") ?? 1) || 1);
      qs.set("page", String(pageNum));
      qs.set("per_page", "20");
      const res = await clampSellerPage(tab, qs, pageNum,
        await api(`${SELLER_API}/orders?${qs}`, { auth: true }),
        (q2) => api(`${SELLER_API}/orders?${q2}`, { auth: true }));
      const statusCounts = await fetchOrdersStatusCounts(q, from, to)
        .catch(() => ({ key: ordersCountsKey(q, from, to), counts: null }));
      saveApiCache({
        orders: res?.items ?? res ?? [],
        ordersTotal: res?.total ?? null,
        ordersPage: res?.page ?? pageNum,
        ordersTotalPages: res?.total_pages ?? null,
        ordersQuery: qs.toString(),
        ordersStatusCounts: statusCounts.counts,
        ordersStatusCountsKey: statusCounts.key,
        ordersError: null,
      });
    } else if (tab === "returns") {
      /* Loop 16 R2 P2: Returns lists the seller's real return-type
         disputes (GET /seller/returns) — the old code read browser
         localStorage `returns`, which no buyer flow ever writes, so
         the tab could never list a real return. Disputes are still
         fetched for the Disputes sub-tab + open count. */
      const [returnsPageRes, disputesPageRes] = await Promise.all([
        api(`${SELLER_API}/returns?per_page=100`, { auth: true }),
        api(`${SELLER_API}/disputes?per_page=100`, { auth: true }),
      ]);
      saveApiCache({
        returns: returnsPageRes?.items ?? returnsPageRes ?? [],
        disputes: disputesPageRes?.items ?? disputesPageRes ?? [],
        /* Wave 2 (D2 §7.2): keep totals so the 100-row cap is honest. */
        returnsTotal: returnsPageRes?.total ?? null,
        disputesTotal: disputesPageRes?.total ?? null,
        returnsError: null,
      });
    } else if (tab === "reviews") {
      /* Loop 9 K2: real reviews (GET /seller/reviews) — the tab used
         to render the static suite-data.js demo list and a NULL store
         rating, so it showed "Not rated yet / No reviews yet" while
         the storefront reported real reviews. */
      const res = await api(`${SELLER_API}/reviews?per_page=20`, { auth: true });
      saveApiCache({
        sellerReviews: res?.reviews ?? [],
        sellerReviewsTotal: res?.total ?? null,
        sellerStoreRating: res?.store_rating ?? null,
        sellerReviewCount: res?.review_count ?? null,
        reviewsError: null,
      });
    } else if (tab === "qa") {
      /* Loop 9 K2: buyer questions on the seller's own products
         (GET /seller/qa). No seller-answer flow exists — answers are
         always null today — so the tab lists questions and says so
         plainly instead of building a reply UI. */
      const res = await api(`${SELLER_API}/qa?per_page=20`, { auth: true });
      saveApiCache({ sellerQuestions: res?.questions ?? [], sellerQuestionsTotal: res?.total ?? null, qaError: null });
    } else if (tab === "performance") {
      /* Loop 9 K2: Recent feedback reads the same live reviews
         endpoint (recent 5) — it used to render the static demo list. */
      const res = await api(`${SELLER_API}/reviews?per_page=5`, { auth: true });
      saveApiCache({
        sellerReviews: res?.reviews ?? [],
        sellerReviewsTotal: res?.total ?? null,
        sellerStoreRating: res?.store_rating ?? null,
        sellerReviewCount: res?.review_count ?? null,
        performanceError: null,
      });
    } else if (tab === "promotions" || tab === "discounts") {
      saveApiCache({ coupons: (await api(`${SELLER_API}/coupons`, { auth: true })) ?? [], promotionsError: null, discountsError: null });
    } else if (tab === "analytics") {
      const days = analyticsDays(new URLSearchParams(location.search));
      saveApiCache({ analytics: await api(`${SELLER_API}/analytics?days=${days}`, { auth: true }), analyticsDays: days, analyticsError: null });
    } else if (tab === "finances") {
      const [finances, withdrawals] = await Promise.all([
        api(`${SELLER_API}/finances`, { auth: true }),
        /* Loop 3 W3: withdrawal history (GET /seller/finances/withdrawals). */
        api(`${SELLER_API}/finances/withdrawals?per_page=100`, { auth: true }).catch(() => null),
      ]);
      saveApiCache({ finances, financesError: null, ...(withdrawals ? { withdrawals, withdrawalsTotal: withdrawals?.total ?? null } : {}) });
    } else if (tab === "notifications") {
      /* Loop 3 W3: the real feed (GET /api/v1/notifications) — the tab
         used to render localStorage-only notes and was always empty.
         Loop 20 P3: also fetch the true unread count (the feed is
         paged at 100/page, so counting loaded rows saturates). */
      const [feed, unreadCount, notifOrders, notifDisputes] = await Promise.all([
        /* Loop 2 fix-up (FX2-FE, BE-2 handoff): ?lang=bn (see above).
           Council L6 (FX6-FE-A): re-fetch pages 1..sellerNotifPage, not
           page 1 only — a page-1 overwrite here collapsed a loaded tail
           (665 -> 100) on every tab revisit / mark-read refetch. */
        fetchSellerNotificationsFeed(),
        api(`/api/v1/notifications/unread-count`, { auth: true }).catch(() => null),
        /* Loop 23 F2: the feed's titles embed raw order UUIDs (order_id
           is null on the feed), so resolving them to NK numbers needs
           the order + dispute lists. Separate keys — never the
           paginated Orders cache (same pattern as the customers tab). */
        api(`${SELLER_API}/orders?per_page=100`, { auth: true }).catch(() => null),
        api(`${SELLER_API}/disputes?per_page=100`, { auth: true }).catch(() => null),
      ]);
      saveApiCache({ notifications: feed, ...(unreadCount ? { notificationsUnreadCount: unreadCount.unread_count ?? null } : {}), ...(notifOrders ? { notifOrders: notifOrders?.items ?? notifOrders ?? [] } : {}), ...(notifDisputes ? { notifDisputes: notifDisputes?.items ?? notifDisputes ?? [] } : {}) });
    } else if (tab === "store-profile") {
      await refreshSellerStore();
      return;
    } else if (tab === "verification") {
      await refreshKyc();
      return;
    } else if (tab === "settings") {
      /* Loop 3 (W4): the Settings toggles read the real user-scoped
         notification prefs (GET /users/me/notifications) so a saved
         choice survives a reload and another device. */
      saveApiCache({ notifPrefs: await api("/api/v1/users/me/notifications", { auth: true }), settingsError: null });
    } else return;
    repaintSeller();
  } catch (err) {
    if (apiErrStatus(err) === 401) void loadMe();
    /* Wave 2 (D2 §6.6): a failed Wave-2 tab fetch records an honest
       error + Retry instead of skeleton/empty forever. Other tabs
       keep their existing behaviour untouched. */
    else if (["orders", "returns", "products", "inventory", "finances", "analytics", "promotions", "discounts", "customers", "reviews", "qa", "performance", "settings"].includes(tab)) {
      saveApiCache({ [tab + "Error"]: apiErrMessage(err) });
      repaintSeller();
    }
  }
}
/* --- view-model adapters: backend rows -> the shapes the renderers use --- */
const API_ORDER_LABEL = { placed: "Placed", confirmed: "Confirmed", shipped: "Shipped", delivered: "Delivered", completed: "Completed", cancelled: "Cancelled" };
/* L4-B P3: withdrawal statuses render capitalized like every other
   badge — the old code passed the raw stored value through, so a
   `failed` row showed lowercase "failed" next to "Cancelled". */
const WITHDRAWAL_STATUS_LABEL = { pending: "Pending", completed: "Completed", failed: "Failed", cancelled: "Cancelled" };
/* Loop 7 (I1): backend allows placed→shipped (models/seller.rs,
   test-asserted) — the old mirror omitted it, so a Placed order
   could not be shipped from the Manage dropdown. */
/* Loop 23 F2: shipped -> "delivered" ONLY. AliExpress forbids cancelling
   once shipped (refund/dispute only) — the old mirror offered Cancelled
   for shipped orders in the Manage dropdown AND let the submit guard
   through. The backend still permits shipped -> cancelled (backend-
   deferred to the backend phase); this frontend mirror is what the
   dropdown and the seller-order submit guard read, so the UI no longer
   offers or accepts it. */
const API_ORDER_TRANSITIONS = { placed: ["confirmed", "shipped", "cancelled"], confirmed: ["shipped", "cancelled"], shipped: ["delivered"], delivered: ["completed"], completed: [], cancelled: [] };
const apiOrderLabel = (s) => storeLabel(API_ORDER_LABEL[s] ?? s ?? "—");
/* Subcategory ids are `{department}-{slugified sub name}` in the backend
   catalogue (e.g. "T-shirts & Polos" under men -> "men-t-shirts-and-polos"). */
const subIdFor = (category, subName) =>
  category + "-" + String(subName || "").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const mapApiProduct = (p) => ({
  id: p.id, name: p.name, category: p.category, subcategory: p.sub ?? "",
  price: p.price, original: p.original > p.price ? p.original : 0,
  stock: p.stock, units: p.stock, sold: p.sold ?? 0,
  published: p.status === "active", status: p.status,
  freeShipping: !!p.free_shipping, choice: !!p.choice,
  brand: p.brand ?? "", rating: p.rating ?? 0, createdAt: p.created_at ?? "",
  /* L4-B P1-2: the list endpoint now carries the product's first real
     image (`image_url` — /uploads/ or remote URL). Without it the
     thumbnail fell back to `/market-assets/products/<uuid>.webp`,
     which does not exist, so every Products-tab thumbnail 404d. */
  image_path: p.image_url ?? null,
  photos: p.image_url ? [p.image_url] : [],
  description: "", variants: [], specs: [], _api: true,
});
const mapApiOrder = (o) => ({
  id: o.id, number: o.order_number, buyer: o.recipient ?? "Buyer", city: o.city ?? "",
  phone: "", address: "", items: [], total: o.total, subtotal: o.subtotal,
  payment: o.payment_method ?? "—", status: o.status, createdAt: o.placed_at ?? "",
  /* Loop 44 r2: buyer gift/order note (migration 033) rides the
     seller order row too — keep it so the drawer/packing-slip
     fallback (row-only) can show it without the detail fetch. */
  buyerNote: o.buyer_note ?? "",
  itemCount: o.item_count ?? 0, refundTotal: o.refund_total ?? 0, _api: true,
});
/* Council L6 (SFE3, E6-P2-3): order city in BN — "Dhaka" renders as
   ঢাকা. Segments are localised individually so "Dhaka, Bangladesh"
   becomes "ঢাকা, বাংলাদেশ"; unknown values fall back to themselves
   via storeLabel(). */
const localCity = (city) =>
  String(city ?? "")
    .split(",")
    .map((s) => storeLabel(s.trim()))
    .filter(Boolean)
    .join(", ");
/* Council L7 (SFE3, E4-P3-1 / E6-P3-1): stored payment codes ("cod")
   rendered raw in the seller orders table + drawer. Mirror of
   suite.js:809 paymentMethodLabel — seller.js can't import it (suite.js
   imports seller.js; circular). Same mapping, same dictionary keys. */
const sellerPaymentMethodLabel = (m) => ({ cod: storeLabel("Cash on delivery"), bkash: "bKash", nagad: "Nagad", card: storeLabel("Card") })[String(m ?? "").toLowerCase()] ?? storeLabel(String(m ?? "—"));
const mapApiOrderDetail = (d) => ({
  id: d.id, number: d.order_number, buyer: d.recipient ?? "Buyer", city: d.city ?? "",
  phone: d.phone ?? "", address: d.address ?? d.city ?? "",
  items: (d.items ?? []).map((it) => ({ id: it.product_id ?? it.name, name: it.name, qty: it.qty, unitPrice: it.unit_price })),
  total: d.total, shippingFee: d.shipping_fee ?? 0, subtotal: d.subtotal,
  payment: d.payment_method ?? "—", status: d.status, createdAt: d.placed_at ?? "",
  carrier: d.carrier ?? "", trackingNumber: d.tracking_number ?? "",
  buyerNote: d.buyer_note ?? "",
  history: d.history ?? [], _api: true,
});
const sellerDisputeTypeLabel = (t) => ({ refund: storeLabel("Refund"), return: storeLabel("Return & refund"), not_received: storeLabel("Not received"), damaged: storeLabel("Damaged item") })[t] ?? String(t ?? "—");
/* L14 W1: counter-offer status + resolution enums printed raw in the
   dispute modal on BN pages (same class as the buyer-side helpers). */
const sellerCounterOfferStatusLabel = (s) => ({ pending: storeLabel("Pending"), accepted: storeLabel("Accepted"), rejected: storeLabel("Rejected") })[String(s ?? "").toLowerCase()] ?? String(s ?? "—");
const sellerDisputeResolutionLabel = (r) => ({ refund: storeLabel("Refund"), return: storeLabel("Return & refund"), replacement: storeLabel("Replacement") })[String(r ?? "").toLowerCase()] ?? String(r ?? "—");
/* Council L26 FE-3 (E6-2): mirror of suite.js disputeReasonLabel —
   dispute reasons store the buyer's own words plus structured EN
   segments appended at open time ("Claim: … | Refund requested: ৳N |
   Items: … | Return method: …"). BN display translates only those
   structured segments (BN digits in amounts); the buyer's text and
   item names stay verbatim. EN is unchanged. seller.js can't import
   suite.js (circular), so the pattern map is duplicated here. */
/* Loop 29 FE-3 (E4 P3-2): server notification/dispute text carries
   ungrouped taka amounts (৳১৪৫৯ / ৳1459) while every cash() amount
   elsewhere is grouped (৳১,৪৫৯). Regroup 4+-digit ৳ amounts in place
   via displayNumber (bn-BD / en-BD, same formatter cash() uses);
   already-grouped amounts never match (comma breaks the digit run),
   and non-৳ numbers (order codes, dates) are untouched. */
const BN_DIGIT_CHARS = "০১২৩৪৫৬৭৮৯";
const groupTakaAmounts = (text) =>
  String(text ?? "").replace(/৳([0-9]{4,}|[০-৯]{4,})(?:\.([0-9]+|[০-৯]+))?/g, (_, int, frac) => {
    const toLatin = (s) => s.replace(/[০-৯]/g, (d) => BN_DIGIT_CHARS.indexOf(d));
    const grouped = displayNumber(Number(toLatin(int)));
    if (!frac) return "৳" + grouped;
    const fracLatin = toLatin(frac);
    return "৳" + grouped + "." + (storeLanguage() === "bn" ? bnDigits(fracLatin) : fracLatin);
  });
function sellerDisputeReasonLabel(reason) {
  const raw = String(reason ?? "");
  if (storeLanguage() !== "bn" || !raw) return raw;
  return raw.split(" | ").map((seg, i) => {
    let m;
    if (i === 0 && ["refund", "return", "not_received", "damaged"].includes(seg)) return sellerDisputeTypeLabel(seg);
    if ((m = seg.match(/^Claim: (Return & Refund|Refund Only)$/)))
      return "দাবি: " + storeLabel(m[1] === "Return & Refund" ? "Return & refund" : "Refund Only");
    if ((m = seg.match(/^Refund requested: (.+)$/))) return "ফেরতের আবেদন: " + groupTakaAmounts(bnDigits(m[1]));
    if ((m = seg.match(/^Items: (.+)$/))) return "পণ্য: " + m[1];
    if ((m = seg.match(/^Return method: (Return the item|No return required)$/)))
      return "ফেরতের পদ্ধতি: " + storeLabel(m[1]);
    return seg;
  }).join(" | ");
}
const mapApiDispute = (d) => ({
  id: d.id, orderId: d.order_id, orderNumber: d.order_number ?? null,
  buyer: d.buyer_name ?? "Buyer", reason: d.reason, type: d.type ?? d.dispute_type,
  status: d.status === "open" ? "Open" : d.status === "waiting_seller" ? "Waiting on buyer" : d.status === "resolved" ? "Resolved" : d.status === "closed" ? "Closed" : d.status === "escalated" ? "Escalated" : d.status,
  apiStatus: d.status, sellerReply: d.seller_reply ?? "", resolution: d.resolution ?? "",
  resolutionNote: d.resolution_note ?? "", refundAmount: d.refund_amount ?? null,
  /* FE-2: 5-day seller-response clock + counter-offer, straight from
     the API — both are rendered in the dispute modal. */
  responseDueAt: d.response_due_at ?? null,
  counterOfferAmount: d.counter_offer_amount ?? null,
  counterOfferBy: d.counter_offer_by ?? null,
  counterOfferStatus: d.counter_offer_status ?? null,
  escalatedAt: d.escalated_at ?? null,
  createdAt: d.created_at ?? "", updatedAt: d.updated_at ?? "",
  messages: d.seller_reply ? [{ from: "seller", text: d.seller_reply, at: d.updated_at }] : [],
});
const mapApiCoupon = (c) => ({
  id: c.id, f0: c.code, kind: c.kind, f1: c.kind === "percent" ? c.percent : c.off,
  percent: c.percent, off: c.off, f2: c.min_spend ?? 0, minSpend: c.min_spend ?? 0,
  scope: c.scope === "product" ? "Product coupon" : "Store coupon", apiScope: c.scope,
  productId: c.product_id ?? null, maxDiscount: c.max_discount ?? null,
  start: "", end: c.expires_at ?? "", expiresAt: c.expires_at ?? null,
  active: !!c.active, used: c.used ?? 0, isSelect: !!c.is_select, limit: null, _api: true,
});
const cachedStore = () => apiCache().store ?? null;
const cachedDashboard = () => apiCache().dashboard ?? null;
const cachedProducts = () => (apiCache().products ?? []).map(mapApiProduct);
const cachedInventory = () => apiCache().inventory ?? [];
const cachedOrders = () => (apiCache().orders ?? []).map(mapApiOrder);
/* L4-B P2-1: the Customers tab's own copy of the order list (same
   rows as the Orders tab, but the full first 100, not one page). */
const cachedCustomerOrders = () => (apiCache().customerOrders ?? []).map(mapApiOrder);
const cachedDisputes = () => (apiCache().disputes ?? []).map(mapApiDispute);
/* Loop 16 R2 P2: real return requests — GET /seller/returns lists the
   seller's return-type disputes (same DisputeRow shape as disputes). */
const cachedReturns = () => (apiCache().returns ?? []).map(mapApiDispute);
const cachedFinances = () => apiCache().finances ?? null;
const cachedWithdrawals = () => apiCache().withdrawals?.items ?? apiCache().withdrawals ?? [];
/* Loop 3 W3: real notifications feed (GET /api/v1/notifications,
   paginated) — replaces the localStorage-only notes the tab used to
   render, which were never written by anything and always empty. */
const cachedNotifications = () => apiCache().notifications?.items ?? null;
const cachedAnalytics = () => apiCache().analytics ?? null;
const cachedCoupons = () => (apiCache().coupons ?? []).map(mapApiCoupon);
/* Loop 9 K2: live seller reviews / Q&A (GET /seller/reviews, GET
   /seller/qa) — null until the first fetch lands, so renderers can
   tell "loading" apart from "truly empty". */
const cachedSellerReviews = () => apiCache().sellerReviews ?? null;
const cachedSellerQuestions = () => apiCache().sellerQuestions ?? null;
/* Strip anything that must never leave the browser in a registration draft:
   password-like keys, file uploads and data: URLs (the draft cap is 64 KB). */
const scrubDraft = (obj) => {
  const out = {};
  for (const [k, v] of Object.entries(obj ?? {})) {
    const lk = k.toLowerCase();
    if (lk.includes("password") || lk === "pass" || lk === "pwd" || lk === "licensedata" || lk === "photodata") continue;
    if (typeof v === "string" && v.startsWith("data:")) continue;
    if (v instanceof File) continue;
    out[k] = v;
  }
  return out;
};
/* Council L1 F10: save the register draft AND confirm it round-trips.
   Returns { ok, confirmed, lost?, reason? } — never throws. The old
   fire-and-forget save could lose its response (backend restart between
   step-1 and step-2 saves): the server row existed under a token the
   browser never learned, every later save 404'd, and the user only saw
   a scary "draft expired" banner. Now:
   - the POST must return a token AND a GET with that token must read
     the draft back (confirmRegisterDraft) — otherwise the save is
     treated as failed and the caller stays on the step with a retry;
   - a 404 retries ONCE with no token and the full local draft, so a
     save whose request never landed (no row yet) re-creates the server
     draft from the local answers and mints a fresh token. A 404 after
     that means the row exists under an unknown token (lost response) —
     unrecoverable without a backend change (open decision: the token
     design stays), so the draft falls back to local-only mode with a
     soft banner + a retry action instead of the "expired" dead end.
     Registration itself never needs the draft token (step-5 POST
     creates the account directly), so a local-only draft can still
     finish. */
async function saveRegisterDraft(step, email, data) {
  const clean = scrubDraft(data);
  if (!email || !/^\S+@\S+\.\S+$/.test(email)) return { ok: false, reason: "no-email" };
  const attempt = async (token) => {
    const saved = await api(`${SELLER_API}/register/draft`, { method: "POST", body: { step, email: email.trim().toLowerCase(), token, data: clean } });
    if (saved?.token) saveDraftToken(email, saved.token);
    if (saved?.data) saveApiCache({ registerDraft: { email: saved.email ?? email.trim().toLowerCase(), step: saved.step ?? step, data: saved.data } });
    return saved;
  };
  /* FX1 (W12-05): a 404 means a server draft EXISTS for this email but
     this browser's token no longer matches it (token lost on another
     device / cleared storage / lost save response) — the draft is
     orphaned and every later save will 404 too. Retry once with no
     token: if the row never landed, the backend mints a fresh token
     and the local answers re-create the server draft. If that 404s
     too, the row exists under an unknown token — unrecoverable without
     a backend change (open decision: the token design stays) — so the
     draft falls back to local-only mode (soft banner + retry action,
     never the old "expired" dead end). Other failures stay
     best-effort (the local draft is the fallback); a missing server
     draft self-heals — the next save mints a fresh token. */
  const handle404 = async () => {
    try {
      clearDraftToken(email);
      const saved = await attempt(null);
      if (saved?.token) {
        if (!(await confirmRegisterDraft(email, saved.token))) return { ok: false, reason: "unconfirmed" };
        clearRegisterDraftLost();
        return { ok: true, confirmed: true, recovered: true };
      }
    } catch (err2) {
      if (apiErrStatus(err2) === 404) {
        markRegisterDraftLost();
        return { ok: false, reason: "orphaned", lost: true };
      }
      return { ok: false, reason: "network" };
    }
    markRegisterDraftLost();
    return { ok: false, reason: "orphaned", lost: true };
  };
  let saved;
  try {
    saved = await attempt(readDraftToken(email));
  } catch (err) {
    if (apiErrStatus(err) === 404) return handle404();
    /* One immediate retry for a transient failure (response lost to a
       blip / restart): a retry that lands mints or confirms normally,
       a retry that 404s proves the first save actually landed under
       an unknown token and falls into the orphaned path above. */
    try {
      saved = await attempt(readDraftToken(email));
    } catch (err2) {
      if (apiErrStatus(err2) === 404) return handle404();
      return { ok: false, reason: "network" };
    }
  }
  if (saved?.token) {
    if (!(await confirmRegisterDraft(email, saved.token))) return { ok: false, reason: "unconfirmed" };
    return { ok: true, confirmed: true };
  }
  if (readDraftToken(email)) return { ok: true, confirmed: true };
  return { ok: false, reason: "no-token" };
}
/* Council L1 F10: read the draft back with the token the save just
   returned — proves the token the browser holds is the one the server
   stored, before the wizard advances to the next step. */
async function confirmRegisterDraft(email, token) {
  if (!email || !token) return false;
  try {
    const draft = await api(`${SELLER_API}/register/draft?email=${encodeURIComponent(email.trim().toLowerCase())}&token=${encodeURIComponent(token)}`, {});
    return Boolean(draft?.token);
  } catch { return false; }
}
/* FX1 (W12-05): the draft-token-loss flag. The marker in localStorage
   survives the navigation to the next step, so the banner below
   renders there; the module flag covers the current page. */
let registerDraftLost = false;
const markRegisterDraftLost = () => {
  registerDraftLost = true;
  try { write("seller-register-draft-lost", true); } catch { /* ignore */ }
  repaintSeller();
};
const clearRegisterDraftLost = () => {
  registerDraftLost = false;
  try { remove("seller-register-draft-lost"); } catch { /* ignore */ }
};
/* Council L4 SFE3 P3: the draft-lost banner had no dismiss — the ×
   hides it for this tab session (sessionStorage). The draft itself is
   untouched; registration continues from the saved answers. */
const draftLostBannerDismissed = () => {
  try { return sessionStorage.getItem("seller-register-draft-lost-dismissed") === "1"; } catch { return false; }
};
const draftLostBanner = () => {
  if (draftLostBannerDismissed()) return "";
  if (!registerDraftLost && !read("seller-register-draft-lost", false)) return "";
  /* Council L1 F10: the old copy said the draft "expired" and offered
     only a restart that wiped everything typed. The server row is not
     expired — this browser just lost the token — and the local draft
     still holds every answer, so registration can finish here. Offer a
     re-sync first; restart stays as the escape hatch. */
  return `<p class="demo-note" role="alert">${t("Nook couldn't sync your saved draft — your answers are still saved in this browser, and you can finish registration here.", "Nook আপনার সংরক্ষিত খসড়া সিঙ্ক করতে পারেনি — আপনার উত্তরগুলো এখনো এই ব্রাউজারে সংরক্ষিত আছে, আর আপনি এখানেই নিবন্ধন শেষ করতে পারবেন।")} <button class="solid" type="button" data-do="seller-register-retry-sync" data-value="">${t("Try syncing again", "আবার সিঙ্ক করার চেষ্টা করুন")}</button> <button class="quiet" type="button" data-do="seller-register-restart" data-value="">${t("Restart registration", "আবার শুরু করুন")}</button> <button class="quiet" type="button" data-do="seller-register-dismiss-draft-banner" data-value="" aria-label="${t("Dismiss", "বন্ধ করুন")}" title="${t("Dismiss", "বন্ধ করুন")}">×</button></p>`;
};
async function loadRegisterDraft(email) {
  if (!email) return;
  try {
    const token = readDraftToken(email);
    // Backend phase, F-01: without a stored token there is no draft
    // this browser can prove ownership of — skip the fetch instead
    // of 404ing on every first visit / after registration.
    if (!token) return;
    const qs = `&token=${encodeURIComponent(token)}`;
    const draft = await api(`${SELLER_API}/register/draft?email=${encodeURIComponent(email.trim().toLowerCase())}${qs}`, {});
    if (draft?.token) saveDraftToken(email, draft.token);
    if (draft?.data) saveApiCache({ registerDraft: { email: draft.email, step: draft.step ?? 0, data: draft.data } });
  } catch { /* no server draft yet — local draft stands */ }
}
/* Backend phase, F-01: the server draft is keyed by email AND a secret
   token minted by the backend on first save. The token lives in
   localStorage (one per email) and is sent on every draft read/write;
   without it the server answers 404. Registration spends the draft,
   so the token is cleared on success (see sellerSubmit). */
const draftTokenKey = (email) => `seller-register-draft-token:${email.trim().toLowerCase()}`;
const readDraftToken = (email) => { try { return localStorage.getItem(draftTokenKey(email)); } catch { return null; } };
const saveDraftToken = (email, token) => { try { if (token) localStorage.setItem(draftTokenKey(email), token); } catch {} };
const clearDraftToken = (email) => { try { if (email) localStorage.removeItem(draftTokenKey(email)); } catch {} };
/* Upload a product image file. The endpoint contract is final and live
   (W8, landed 2026-11-28, verified): POST
   /api/v1/seller/products/:id/images, multipart field "image", jpg/png/webp
   only, max 5 MB -> 201 {url, filename, size_bytes, content_type}.
   This is the single integration point — do not call any other upload
   URL from this file. */
async function uploadProductImage(productId, file) {
  if (!PRODUCT_IMAGE_UPLOAD) {
    throw new Error(t("Image upload is not available yet. The product was saved; add an image URL in the product form for now.", "ছবি আপলোড এখনো পাওয়া যাচ্ছে না। পণ্যটি সংরক্ষিত হয়েছে; আপাতত পণ্যের ফর্মে ছবির লিঙ্ক যোগ করুন।"));
  }
  /* NOTE: api.js is JSON-only (it stringifies every body), so a multipart
     upload cannot go through api() — it goes through raw fetch here, with
     the same Bearer token and the same {data}-unwrap / ApiError shape. */
  const form = new FormData();
  form.append(PRODUCT_IMAGE_UPLOAD.field, file);
  const path = PRODUCT_IMAGE_UPLOAD.path.replace(":id", encodeURIComponent(productId));
  /* FX1 (W24-M2): the upload used to bypass api()'s 401 handling —
     an expired token threw a raw error and left a dead token behind,
     so the user saw two failures for one expired session. Refresh
     once and retry the upload once on 401, else clear the session
     and open sign-in like api(). Bounded to 60 s (images are ≤5 MB). */
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = getToken();
    let res;
    try {
      res = await fetch(`${API_BASE}${path}`, {
        method: PRODUCT_IMAGE_UPLOAD.method,
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: form,
        signal: AbortSignal.timeout(60000),
      });
    } catch (err) {
      throw new ApiError(0, "network_error", err?.message || "Could not reach the Nook server.");
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    if (!res.ok) {
      const errBody = json && typeof json === "object" ? json.error : null;
      if (res.status === 401 && token && attempt === 0) {
        const freshToken = await refreshToken().catch(() => null);
        if (freshToken) continue;
      }
      if (res.status === 401 && token) {
        clearToken();
        window.dispatchEvent(new CustomEvent("nook:auth-required"));
        showLogin();
      }
      throw new ApiError(res.status, errBody?.code || `http_${res.status}`, errBody?.message || res.statusText || `Upload failed with status ${res.status}`);
    }
    return json && typeof json === "object" && "data" in json ? json.data : json;
  }
  throw new ApiError(0, "network_error", "Could not reach the Nook server.");
}
/* ---------- KYC (seller verification, contract §3–§4, frontend §6.1–6.2)
   Five document kinds, all required for a complete set. Images
   jpg/png/webp ≤ 5 MB; verification video mp4/webm ≤ 50 MB (frontend
   advises ≤ 60 s and shows the duration when the browser can read it).
   No NID number is ever collected, displayed or logged — verification is
   document-image based only (contract §3.4). Uploads go through
   uploadKycDocument() in api.js (raw fetch multipart, fields kind+file);
   they never go through the draft system (scrubDraft strips files). */
const KYC_KINDS = [
  { kind: "nid_front", label: "NID card — front", accept: "image/jpeg,image/png,image/webp", acceptAttr: "image/*", maxBytes: 5 * 1024 * 1024, maxLabel: "5 MB", type: "image" },
  { kind: "nid_back", label: "NID card — back", accept: "image/jpeg,image/png,image/webp", acceptAttr: "image/*", maxBytes: 5 * 1024 * 1024, maxLabel: "5 MB", type: "image" },
  { kind: "owner_photo", label: "Owner photo", accept: "image/jpeg,image/png,image/webp", acceptAttr: "image/*", maxBytes: 5 * 1024 * 1024, maxLabel: "5 MB", type: "image" },
  { kind: "verification_video", label: "Verification video", accept: "video/mp4,video/webm", acceptAttr: "video/mp4,video/webm", maxBytes: 50 * 1024 * 1024, maxLabel: "50 MB", type: "video" },
  { kind: "trade_license", label: "Store certificate / trade license", accept: "image/jpeg,image/png,image/webp", acceptAttr: "image/*", maxBytes: 5 * 1024 * 1024, maxLabel: "5 MB", type: "image" },
];
const KYC_KIND_LABEL = Object.fromEntries(KYC_KINDS.map((k) => [k.kind, k.label]));
const KYC_GATE_MESSAGE = "seller verification (KYC) is required before publishing products";
const kycKindMeta = (kind) => KYC_KINDS.find((k) => k.kind === kind);
/* Client-side type/size check before any upload — the server re-checks
   by magic bytes and is the authority; this only saves a wasted upload. */
function validateKycFile(kind, file) {
  const meta = kycKindMeta(kind);
  if (!meta) return t("Unknown document type.", "অজানা নথির ধরন।");
  if (!file || file.size === 0) return t("Choose a file first — empty files are not accepted.", "প্রথমে একটি ফাইল বেছে নিন — খালি ফাইল গ্রহণ করা হয় না।");
  if (file.size > meta.maxBytes) return t(`${meta.label} is too large (max ${meta.maxLabel}) — pick a smaller file.`, `${storeLabel(meta.label)} খুব বড় (সর্বোচ্চ ${bnDigits(meta.maxLabel)}) — ছোট একটি ফাইল বেছে নিন।`);
  if (meta.type === "image" && !/^image\/(jpeg|png|webp)$/.test(file.type || "")) return t(`${meta.label} must be a JPG, PNG or WebP image.`, `${storeLabel(meta.label)} JPG, PNG বা WebP ছবি হতে হবে।`);
  if (meta.type === "video" && !/^video\/(mp4|webm)$/.test(file.type || "")) return t(`${storeLabel("Verification video")} must be MP4 or WebM.`, `${storeLabel("Verification video")} MP4 বা WebM হতে হবে।`);
  return null;
}
/* Council L13 (FE-3, E4 P3): KYC file sizes leaked Latin digits in BN
   (document rows + upload status notes) — Bangla digits in BN, EN
   unchanged. bnDigits is a plain digit map, so "1.5" → "১.৫". */
const fmtBytes = (n) => {
  const num = n >= 1024 * 1024 ? (n / (1024 * 1024)).toFixed(1) : String(Math.max(1, Math.round(n / 1024)));
  return t(num, bnDigits(num)) + (n >= 1024 * 1024 ? " MB" : " KB");
};
const cachedKyc = () => apiCache().kyc ?? cachedStore()?.kyc ?? null;
const kycStatus = () => cachedKyc()?.status ?? "pending";
const kycApproved = () => kycStatus() === "approved";
/* Council L32 FE-3 (E4 P3-2): a failed GET /seller/kyc with NO cached
   status used to leave the verification tab on "Pending / Loading…"
   forever, asserting all 5 documents missing — false for an approved
   seller on a cold cache hitting a transient 500. Remember the
   failure so the tab can show an honest error + retry instead.
   401 keeps the session path (loadMe) and 404 means no store yet —
   neither is a status-load error. A cached status is never replaced
   by the error state: stale-but-real beats unknown. */
let kycLoadError = false;
async function refreshKyc() {
  if (!sellerFetchesAllowed()) return; /* Loop 18 P3-7: a buyer at register step 6 has a token but no seller role — GET /seller/kyc would 403 and log console noise. */
  if (!shouldRefresh("kyc")) return;
  lastFetch.kyc = Date.now();
  try {
    const kyc = await getKyc();
    kycLoadError = false;
    saveApiCache({ kyc });
    repaintSeller();
  } catch (err) {
    const status = apiErrStatus(err);
    if (status === 401) void loadMe(); /* 404 = no store yet; leave cache */
    else if (status !== 404 && !cachedKyc() && !kycLoadError) {
      kycLoadError = true;
      repaintSeller();
    }
  }
}
/* Per-kind upload state shown next to each file input (uploading / done /
   error). Keyed by kind so the verification tab and the step-6 form share
   the same state object. */
const kycUploadState = {};
/* Called from inline onchange handlers on KYC file inputs (the modal /
   step-6 form is rendered by innerHTML, so the handler lives on window).
   Validates, uploads, then refreshes the KYC cache so the banner, the
   step-6 list and the verification tab all show the new document. */
window.nookKycUpload = async (input) => {
  const kind = input?.dataset?.kycKind;
  const file = input?.files?.[0];
  const statusEl = input?.closest("[data-kyc-row]")?.querySelector("[data-kyc-status]");
  const setStatus = (text) => { if (statusEl) statusEl.textContent = text; };
  if (!kind || !file) return;
  const err = validateKycFile(kind, file);
  if (err) {
    kycUploadState[kind] = { state: "error", message: err };
    setStatus(storeLabel("Error — ") + err);
    input.value = "";
    return;
  }
  kycUploadState[kind] = { state: "uploading", name: file.name };
  let note = `${storeLabel("Uploading ")}${file.name} (${fmtBytes(file.size)})…`;
  if (kycKindMeta(kind)?.type === "video") {
    /* Show the selected video's duration when the browser can read it
       (advisory only — no duration check server-side in v1). */
    try {
      const url = URL.createObjectURL(file);
      const dur = await new Promise((resolve) => {
        const v = document.createElement("video");
        v.preload = "metadata";
        v.onloadedmetadata = () => { const d = v.duration; URL.revokeObjectURL(url); resolve(Number.isFinite(d) ? d : null); };
        v.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
        v.src = url;
      });
      if (dur != null) note += ` ${storeLabel("Duration")} ${Math.round(dur)}s${dur > 60 ? storeLabel(" — over the advised 60 s, keep it short") : ""}.`;
    } catch { /* duration is advisory; upload anyway */ }
  }
  setStatus(note);
  try {
    const doc = await uploadKycDocument(kind, file);
    kycUploadState[kind] = { state: "done", name: shortFileName(doc?.file_name ?? file.name) };
    /* textContent (setStatus) is safe as-is — no HTML escaping here. */
    setStatus(`${storeLabel("Uploaded — ")}${shortFileName(doc?.file_name ?? file.name)} (${fmtBytes(doc?.size_bytes ?? file.size)}).`);
    lastFetch.kyc = 0;
    await refreshKyc();
  } catch (e) {
    const msg = apiErrMessage(e);
    kycUploadState[kind] = { state: "error", message: msg };
    setStatus(storeLabel("Error — ") + msg);
    input.value = "";
  }
};
const kycStatusChip = (kyc) => {
  const status = kyc?.status ?? "pending";
  const map = {
    pending: ["Pending", "Upload your documents to get verified."],
    under_review: ["Under review", "We are reviewing your documents."],
    approved: ["Verified seller", "Verification approved — you can publish products."],
    rejected: ["Rejected", "Verification was rejected — see the reason and resubmit."],
    /* Loop 49 FE-3 (E4 P3-6): not_submitted and unknown statuses used
       to fall through to "Pending". Map them honestly instead. */
    not_submitted: [t("Not submitted", "জমা দেওয়া হয়নি"), t("You have not submitted your verification documents yet — upload them below.", "আপনি এখনো যাচাইকরণের নথি জমা দেননি — নিচে আপলোড করুন।")],
  };
  const [label, hint] = map[status] ?? [t("Unknown status", "অজানা অবস্থা"), t("We could not recognise your verification status — something may be wrong on our side. Please try again later, or contact support if it stays like this.", "আপনার যাচাইকরণের অবস্থা চেনা যায়নি — আমাদের দিকে কিছু সমস্যা থাকতে পারে। অনুগ্রহ করে পরে আবার চেষ্টা করুন, অথবা এমনই থাকলে সহায়তায় যোগাযোগ করুন।")];
  return { label, hint, status };
};
/* Loop 49 FE-3 (E4 P3-6): missing kinds are computed from the actual
   documents[] list, so "Missing: none — complete" can never sit next
   to "No documents uploaded yet." Falls back to missing_kinds only
   when the payload carries no documents array at all. */
const kycMissingKinds = (kyc) => Array.isArray(kyc?.documents)
  ? KYC_KINDS.map((k) => k.kind).filter((kind) => !kyc.documents.some((d) => d?.kind === kind))
  : (kyc?.missing_kinds ?? []);
function kycBannerHTML() {
  const kyc = cachedKyc();
  /* F100 L2 W1: kycStatus() defaults unknown to "pending", so the old
     guard showed a "Verification: Pending seller" banner on every tab
     while GET /seller/kyc was still in flight - a false warning for an
     approved seller. No banner until the status is known. */
  if (!kyc) return "";
  const { label, hint, status } = kycStatusChip(kyc);
  /* F100 L1 W1: a VERIFIED seller saw this banner on every one of the
     38 Seller Center tabs (and on the Verification tab it linked to
     itself). Approved needs no banner — the Verification tab shows
     the status. Pending / under-review / rejected still get it. */
  if (status === "approved") return "";
  const reason = status === "rejected" && kyc?.rejection_reason ? ` ${storeLabel("Reason:")} ${esc(kyc.rejection_reason)}` : "";
  const missingKinds = kycMissingKinds(kyc);
  const missing = missingKinds.length ? ` ${storeLabel("Missing:")} ${missingKinds.map((k) => esc(storeLabel(KYC_KIND_LABEL[k] ?? k))).join(", ")}.` : "";
  return `<section class="surface pad kyc-banner seller-w3-kyc-banner seller-w3-kyc-${esc(status)}"><p><strong>${storeLabel("Verification")}: ${esc(storeLabel(label))}</strong> — ${esc(storeLabel(hint))}${reason}${missing} <a class="quiet" href="${route("verification")}">${storeLabel("Verification (KYC)")} ›</a></p></section>`;
}
const shortFileName = (name) => {
  /* Loop 25: server-assigned filenames are raw UUIDs — show a short
     prefix + extension instead of the full UUID. User filenames pass through. */
  const m = /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.([A-Za-z0-9]+)$/.exec(String(name ?? ""));
  return m ? `${m[1]}….${m[2]}` : (name ?? "—");
};
function kycDocRow(doc) {
  /* Wave 3 (D5 §5): shortFileName only — never a thumbnail, full UUID,
     storage path or plain file link. View stays the authed blob flow. */
  return `<tr><td>${esc(storeLabel(KYC_KIND_LABEL[doc.kind] ?? doc.kind))}</td><td>${esc(shortFileName(doc.file_name))}</td><td class="seller-ops-num">${fmtBytes(doc.size_bytes ?? 0)}</td><td>${doc.created_at ? fmtDate(doc.created_at) : "—"}</td><td class="seller-ops-action"><span class="seller-ops-row-actions"><button class="quiet" type="button" data-do="seller-kyc-view" data-value="${esc(doc.id)}">${storeLabel("View")}</button><button class="quiet" type="button" data-do="seller-kyc-replace" data-value="${esc(doc.kind)}">${storeLabel("Replace")}</button></span></td></tr>`;
}
/* Council L5 (SFE3, E4 P3-4): an approved seller had no per-document
   re-upload entry — the docs table offered View only, and the only
   replace path was the file input buried in the "Upload / re-upload"
   section below. Replace scrolls to that input and opens the file
   picker for the same kind (no upload happens until the seller picks
   a file; the existing nookKycUpload validation + POST then runs). */
/* L42 FE-3 (E4 P3-6): decoration preview was static — typing a
   headline/announcement/name never showed in the preview card.
   Live-update the preview nodes on input (textContent only). */
window.nookStorePreview = (input) => {
  const v = input?.value ?? "";
  const set = (sel, text, showWhenEmpty) => {
    const el = document.querySelector(sel);
    if (!el) return;
    el.textContent = text;
    el.hidden = !text && !showWhenEmpty;
  };
  if (input.name === "headline") set("[data-preview-headline]", v);
  else if (input.name === "announcement") {
    const on = document.querySelector('[name="announcementOn"]')?.checked;
    set("[data-preview-announcement]", on === false ? "" : v);
  } else if (input.name === "announcementOn") {
    const ann = document.querySelector('[name="announcement"]')?.value ?? "";
    set("[data-preview-announcement]", input.checked ? ann : "");
  } else if (input.name === "name") {
    set("[data-preview-name]", v, true);
    set("[data-preview-banner-name]", v, true);
  } else if (input.name === "banner") {
    /* Loop 51 FE-3 (E4 P3-1): banner-style select had no preview
       feedback. Whitelisted class swap on the preview banner only;
       a saved banner image (no data-preview-banner node) still
       overrides the style, exactly as the upload label says. */
    const el = document.querySelector("[data-preview-banner]");
    if (el && ["black", "red", "grey"].includes(v)) {
      el.classList.remove("seller-banner-black", "seller-banner-red", "seller-banner-grey");
      el.classList.add("seller-banner-" + v);
    }
  } else if (input.name === "logoColor") {
    /* Loop 51 FE-3 (E4 P3-1): logo-colour select likewise. Set
       background-color (never the background shorthand, which would
       wipe a saved logo image) and keep the initials transparent
       while a logo image covers the avatar. */
    const el = document.querySelector("[data-preview-avatar]");
    if (el && ["#19191F", "#F45116", "#018942"].includes(v)) {
      el.style.backgroundColor = v;
      if (!el.style.backgroundImage) el.style.color = "#fff";
    }
  }
};
window.nookFeaturedCap = (box) => {
  const form = box.closest("form");
  if (!form) return;
  const boxes = [...form.querySelectorAll('input[name^="feat_"]')];
  const checked = boxes.filter((b) => b.checked).length;
  boxes.forEach((b) => { b.disabled = !b.checked && checked >= 4; });
  const counter = form.querySelector("[data-featured-count]");
  if (counter) counter.textContent = t(`${displayNumber(checked)} of 4 selected`, `৪টির মধ্যে ${displayNumber(checked)}টি বেছে নেওয়া হয়েছে`);
};
window.nookKycReplace = (kind) => {
  const input = document.querySelector(`input[data-kyc-kind="${kind}"]`);
  if (!input) return;
  input.scrollIntoView({ block: "center" });
  input.focus({ preventScroll: true });
  input.click();
};
function verificationPage() {
  const kyc = cachedKyc();
  void refreshKyc();
  const { label, hint, status } = kycStatusChip(kyc);
  const docs = kyc?.documents ?? [];
  const missing = kycMissingKinds(kyc);
  /* Council L32 FE-3 (E4 P3-2): no cached status = UNKNOWN, not
     "pending with all 5 documents missing". Loading and the
     load-error state share one layout so the swap shifts nothing. */
  const unknown = !kyc;
  const unknownLabel = kycLoadError ? "Status unavailable" : "Loading…";
  /* L2-FE4: never offer resubmit on an approved (or in-review) KYC. */
  const canResubmit = kyc?.can_resubmit === true && status !== "approved" && status !== "under_review";
  const uploadedKinds = new Set(docs.map((d) => d.kind));
  const statusCard = `<section class="surface pad seller-ops-card seller-w3-kyc-status seller-w3-kyc-${unknown ? "unknown" : esc(status)}">
  <div class="seller-ops-head"><div><h2>${t("Verification status", "যাচাইকরণের অবস্থা")}</h2><p class="muted">${unknown ? t("Your verification status is not known yet.", "আপনার যাচাইকরণের অবস্থা এখনো জানা যায়নি।") : esc(storeLabel(hint))} ${status === "approved" && !unknown ? storeLabel("Your store is created now — your listings are live.") : storeLabel("Your store is created now and drafts can be prepared at once — publishing goes live after verification is approved.")}</p></div><div class="seller-ops-head-actions">${unknown ? badge(unknownLabel, kycLoadError ? "danger" : "neutral") : badge(label, w3Tone(status))}</div></div>
  <dl class="facts seller-w3-facts">
    <div><dt>${storeLabel("Status")}</dt><dd>${unknown ? esc(modalLabel(unknownLabel)) : esc(storeLabel(label))}</dd></div>
    ${kyc?.submitted_at && status !== "not_submitted" ? `<div><dt>${storeLabel("Submitted")}</dt><dd>${fmtDate(kyc.submitted_at)}</dd></div>` : ""}
    ${kyc?.reviewed_at ? `<div><dt>${storeLabel("Reviewed")}</dt><dd>${fmtDate(kyc.reviewed_at)}</dd></div>` : ""}
    ${status === "rejected" && kyc?.rejection_reason ? `<div><dt>${storeLabel("Rejection reason")}</dt><dd>${esc(kyc.rejection_reason)}</dd></div>` : ""}
    <div><dt>${storeLabel("Missing documents")}</dt><dd>${unknown ? t("Unknown — your status has not loaded.", "জানা যায়নি — আপনার অবস্থা লোড হয়নি।") : missing.length ? missing.map((k) => badge(KYC_KIND_LABEL[k] ?? k, "attention")).join(" ") : storeLabel("None — document set complete.")}</dd></div>
  </dl>
  ${unknown ? `<div class="kyc-status-note">${kycLoadError ? `<p class="muted" role="alert">${t("We could not load your verification status. This does not mean your documents are missing — please try again.", "আপনার যাচাইকরণের অবস্থা লোড করা যায়নি। এর মানে এই নয় যে আপনার নথি নেই — অনুগ্রহ করে আবার চেষ্টা করুন।")}</p><button class="solid" type="button" data-do="seller-kyc-retry" data-value="">${storeLabel("Try again")}</button>` : `<p class="muted">${storeLabel("Loading verification status…")}</p>`}</div>` : ""}
  </section>`;
  const docsCard = `<section class="surface pad seller-ops-card">${w3Head(storeLabel("Documents"), t("File names are shortened. Documents open only through the private View action — no previews are shown here.", "ফাইলের নাম সংক্ষিপ্ত করে দেখানো হয়। নথি শুধু ব্যক্তিগত ‘দেখুন’ দিয়ে খোলে — এখানে কোনো প্রিভিউ দেখানো হয় না।"))}
  ${docs.length ? table(["Document", "File", "Size", "Uploaded", "Action"], docs.map(kycDocRow), 0, "seller-w3-kyc-table", ["", "", "seller-ops-num", "", "seller-ops-action"]) : `<p class="muted">${unknown ? t("Your uploaded documents will appear here once your status loads.", "আপনার অবস্থা লোড হলে আপলোড করা নথিগুলো এখানে দেখা যাবে।") : storeLabel("No documents uploaded yet.")}</p>`}</section>`;
  const uploadCard = `<section class="surface pad seller-ops-card">${w3Head(storeLabel("Upload / re-upload"))}
  <p class="seller-w3-note"><span>${storeLabel("Images: JPG, PNG or WebP, max 5 MB each. Video: MP4 or WebM, max 50 MB, advised ≤ 60 s. Documents are private — only you (and a Nook reviewer) can open them. No NID number is collected — the card photo is the evidence.")}</span></p>
  <div class="seller-w3-kyc-rows">${KYC_KINDS.map((meta) => {
    const done = uploadedKinds.has(meta.kind);
    const st = kycUploadState[meta.kind];
    return `<div class="seller-w3-kyc-row" data-kyc-row><div class="seller-w3-kyc-row-main"><strong>${esc(storeLabel(meta.label))}</strong>${done ? badge("Uploaded", "done") : unknown ? badge("Unknown", "neutral") : badge("Not uploaded yet", "neutral")}<small class="muted">${meta.type === "video" ? storeLabel("MP4 or WebM, max 50 MB, advised ≤ 60 s.") : storeLabel("JPG, PNG or WebP, max 5 MB.")}</small></div><label class="seller-w3-file"><span class="quiet seller-w3-file-btn">${done ? t("Replace file", "ফাইল বদলান") : t("Choose file", "ফাইল বেছে নিন")}</span><input type="file" data-kyc-kind="${meta.kind}" accept="${meta.acceptAttr}" onchange="window.nookKycUpload(this)"></label><p class="muted seller-w3-kyc-status" data-kyc-status aria-live="polite">${st ? esc(st.state === "error" ? storeLabel("Error — ") + st.message : st.state === "uploading" ? storeLabel("Uploading ") + (st.name ?? "") + "…" : storeLabel("Uploaded — ") + (st.name ?? "")) : done ? storeLabel("Uploaded.") : unknown ? t("Upload status unknown.", "আপলোডের অবস্থা জানা যায়নি।") : storeLabel("Not uploaded yet.")}</p></div>`;
  }).join("")}</div>
  <div class="seller-w3-savebar"><span class="muted">${canResubmit ? "" : unknown ? t("Resubmit will be available once your status loads, if it is needed.", "আপনার অবস্থা লোড হলে, প্রয়োজন হলে আবার জমা দেওয়া যাবে।") : status === "approved" ? storeLabel("Already approved — no resubmission needed.") : status === "under_review" ? storeLabel("Already under review.") : storeLabel("Resubmit is available after a rejection, once all 5 documents are uploaded.")}</span><button class="solid" type="button" data-do="seller-kyc-resubmit" data-value="" ${canResubmit ? "" : "disabled"}>${storeLabel("Resubmit for review")}</button></div>
  </section>`;
  return statusCard + docsCard + uploadCard;
}
/* Run an async seller mutation from a synchronous submit handler: the
   submit returns false (the dialog stays open), the mutation closes the
   open dialog itself on success and repaints. */
/* FX1 (W12-04/W12-17): one seller mutation in flight at a time.
   `makePromise` is a THUNK — the guard runs BEFORE the promise is
   created, so a double-click cannot fire a second POST. (The old
   signature took an already-created promise, which had already fired
   by the time any guard could see it — e.g. double "Resolve with
   refund" fired two resolve POSTs.) A second attempt while one is in
   flight gets a plain "please wait" instead of a duplicate write. */
let sellerMutationBusy = false;
function runSellerMutation(makePromise, { notify, paint }, okMsg, opts = {}) {
  if (sellerMutationBusy) {
    notify(t("Please wait — the last change is still saving.", "অনুগ্রহ করে অপেক্ষা করুন — আগের পরিবর্তনটি এখনো সংরক্ষণ হচ্ছে।"));
    return false;
  }
  sellerMutationBusy = true;
  let promise;
  try {
    promise = typeof makePromise === "function" ? makePromise() : makePromise;
  } catch (err) {
    sellerMutationBusy = false;
    notify(apiErrMessage(err));
    return false;
  }
  promise.then((msg) => {
    /* Loop 14 (L14-B P3): dispute replies / counter-offers re-open
       their own modal with the fresh thread (see sellerSubmit) —
       closing the dialog here would force the seller to re-open it
       to see the reply they just sent. opts.keepModal skips the
       close for those two actions only; every other mutation still
       closes the dialog on success. */
    if (!opts.keepModal) document.querySelector("dialog[open]")?.close();
    if (msg || okMsg) notify(msg || okMsg);
    paint();
  }).catch((err) => notify(apiErrMessage(err)))
    .finally(() => { sellerMutationBusy = false; });
  return false;
}

/* Phase 3E — Seller Center. Seller data comes from the backend API and is
   cached in localStorage under "seller-api-cache" (real responses only —
   no demo data). Local-only extras (messages, returns, campaigns, …) live
   under the nook-market- prefix. */

const BD_PHONE = /^01[3-9]\d{8}$/;
/* Loop 52 FE-3 (#18): BN-keyboard digits → ASCII before phone/account
   validation (same map the address form uses), so ০১৭… is accepted and
   stored/sent as 017… instead of hitting the BN-digit example error. */
const asciiDigits = (v) => String(v ?? "").replace(/[০-৯]/g, (d) => "০১২৩৪৫৬৭৮৯".indexOf(d));
const SLUG_RE = /^[a-z0-9-]+$/;
const PAYOUT_METHODS = ["bKash", "Nagad", "Bank transfer"];
const CITIES = ["Dhaka", "Chattogram", "Sylhet", "Rajshahi", "Khulna", "Barishal", "Rangpur", "Mymensingh", "Other district"];
/* City selector on seller-register step 1 (2026-12-06): cities depend on the
   country picked above them. CITIES stays the Bangladesh list (step 4 and
   the seller settings pages still use it); unknown countries fall back
   to it so an old draft never breaks. */
const COUNTRY_CITIES = {
  "Bangladesh": ["Dhaka", "Chattogram", "Sylhet", "Rajshahi", "Khulna", "Barishal", "Rangpur", "Mymensingh", "Other district"],
  "India": ["Mumbai", "Delhi", "Bengaluru", "Chennai", "Kolkata", "Hyderabad", "Other city"],
  "Pakistan": ["Karachi", "Lahore", "Islamabad", "Rawalpindi", "Faisalabad", "Other city"],
  "Nepal": ["Kathmandu", "Pokhara", "Lalitpur", "Biratnagar", "Other city"],
  "Sri Lanka": ["Colombo", "Kandy", "Galle", "Jaffna", "Other city"],
  "United Kingdom": ["London", "Manchester", "Birmingham", "Leeds", "Other city"],
  "United States": ["New York", "Los Angeles", "Chicago", "Houston", "Other city"],
  "United Arab Emirates": ["Dubai", "Abu Dhabi", "Sharjah", "Ajman", "Other city"],
  "Other": ["Other city"],
};
const citiesForCountry = (country) => COUNTRY_CITIES[country] ?? CITIES;
/* Step-1 city <option>s for a country; keeps the selected city when it is
   still valid for that country, otherwise the country's first city. */
const registerCityOptions = (country, selected) => {
  const list = citiesForCountry(country);
  const current = list.includes(selected) ? selected : list[0];
  return list.map((c) => `<option value="${c}" ${c === current ? "selected" : ""}>${storeLabel(c)}</option>`).join("");
};
/* Step 4 still lists the Bangladesh cities, but a city picked in step 1
   for another country must survive — append it so it stays selected
   instead of silently flipping to Dhaka. */
const step4Cities = (selected) => (selected && !CITIES.includes(selected) ? [...CITIES, selected] : CITIES);
const COURIERS = ["Pathao", "Steadfast", "RedX"];
/* Backend order statuses (see API_ORDER_TRANSITIONS above): only these
   transitions are legal; completed/cancelled are terminal. */
const ORDER_STATUSES = ["placed", "confirmed", "shipped", "delivered", "completed", "cancelled"];
const orderTransitionsFrom = (status) => [status, ...(API_ORDER_TRANSITIONS[status] ?? [])];

const groups = [
  ["General", [["overview", "Overview"], ["notifications", "Notifications"]]],
  [
    "Selling",
    [
      ["products", "Products"],
      ["inventory", "Inventory"],
      ["orders", "Orders"],
      ["returns", "Returns & disputes"],
      ["drafts", "Draft orders"],
      ["abandoned", "Abandoned checkouts"],
    ],
  ],
  [
    "Customers",
    [
      ["messages", "Messages"],
      ["customers", "Customer list"], // Loop 24 F2: was "Customers" — duplicated its own section heading; the tab is the buyer list (customersPage)
      ["reviews", "Reviews"],
      ["qa", "Q&A"],
    ],
  ],
  [
    "Growth",
    [
      ["analytics", "Analytics"],
      ["promotions", "Promotions"],
      ["marketing", "Marketing"],
      ["discounts", "Coupons"],
      ["campaigns", "Campaigns"],
      ["affiliate", "Affiliate & partners"],
    ],
  ],
  [
    "Store",
    [
      ["store-profile", "Store profile"],
      ["verification", "Verification (KYC)"],
      ["store-categories", "Store categories"],
      ["collections", "Collections"],
      ["content", "Content"],
      ["markets", "Markets"],
    ],
  ],
  [
    "Business",
    [
      ["finances", "Finances & payouts"],
      ["shipping", "Shipping & delivery"],
      ["payments", "Payments"],
      ["performance", "Performance"],
      ["staff", "Users & permissions"],
      ["domains", "Domains"],
      ["settings", "Settings"],
    ],
  ],
  [
    "Sales channels",
    [
      ["online-store", "Online Store"],
      ["pos", "Point of Sale"],
      ["b2b", "Wholesale & B2B"],
      ["apps", "Apps"],
    ],
  ],
  [
    "Help",
    [
      ["guides", "Seller guides & policies"],
      ["ds-centre", "DS Centre"],
      ["developer", "Developer & API"],
    ],
  ],
];
const labels = Object.fromEntries(groups.flatMap(([, tabs]) => tabs));
const route = (tab, extra = {}) => url("seller", { tab, ...extra });
const btn = (label, action, value, cls = "quiet") =>
  `<button class="${cls}" type="button" data-do="${action}" data-value="${esc(value)}">${esc(storeLabel(label))}</button>`;
/* D5-21: shell/alert icons are inline SVG in the landing's stroke style
   (24 viewBox, 1.9 stroke, round caps) instead of emoji/unicode glyphs;
   currentColor keeps each host's existing colour, labels unchanged. */
const sellerIcon = (paths) =>
  `<svg class="seller-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths}</svg>`;
const bellIcon = sellerIcon(`<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>`);
const alertIcon = sellerIcon(`<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>`);
const menuIcon = sellerIcon(`<path d="M4 6h16M4 12h16M4 18h16"/>`);
const chevIcon = sellerIcon(`<path d="m6 9 6 6 6-6"/>`);
/* Wave 1 (D1 §4.2): one stroke icon per nav tab, same sellerIcon style
   (24 viewBox, 1.9 stroke, round caps) so the dark sidebar reads as one
   set. Paths are the spec's icon table verbatim. */
const NAV_ICONS = {
  overview: `<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/>`,
  notifications: `<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>`,
  products: `<path d="M21 8 12 3 3 8v8l9 5 9-5V8Z"/><path d="M3 8l9 5 9-5"/><path d="M12 13v8"/>`,
  inventory: `<path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 13 9 5 9-5"/>`,
  orders: `<path d="M6 8h15l-1.5 12a2 2 0 0 1-2 1.8h-11A2 2 0 0 1 4.5 20L3 8Z"/><path d="M3 8h18"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/>`,
  returns: `<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>`,
  drafts: `<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z"/><path d="M14 3v6h6"/><path d="M9 13h6M9 17h6"/>`,
  abandoned: `<circle cx="9" cy="20" r="1.6"/><circle cx="17" cy="20" r="1.6"/><path d="M3 3h2l2.6 12.4a2 2 0 0 0 2 1.6h7.9a2 2 0 0 0 2-1.6L21 7H6"/>`,
  messages: `<path d="M21 12a8 8 0 0 1-8 8H4l2.3-2.9A8 8 0 1 1 21 12Z"/>`,
  customers: `<circle cx="9" cy="8" r="3.5"/><path d="M3 20c.7-3.4 3-5 6-5s5.3 1.6 6 5"/><path d="M16 5.2a3.5 3.5 0 0 1 0 5.6M18.5 15.4c1.6.7 2.6 2.2 3 4.6"/>`,
  reviews: `<path d="m12 3.5 2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9Z"/>`,
  qa: `<circle cx="12" cy="12" r="9"/><path d="M9.5 9.3A2.6 2.6 0 0 1 12 7.5c1.4 0 2.5 1 2.5 2.2 0 1.7-2.4 2-2.4 3.8"/><path d="M12 17h.01"/>`,
  analytics: `<path d="M5 20v-6M11 20V6M17 20v-9"/><path d="M3 20h18"/>`,
  promotions: `<path d="m3 11 14-5v12L3 13v-2Z"/><path d="M7 13v5a2 2 0 0 0 4 0v-3.5"/>`,
  marketing: `<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.2"/>`,
  discounts: `<path d="M20.6 13.4 11 3.8A2 2 0 0 0 9.6 3.2H4a1 1 0 0 0-1 1v5.6c0 .5.2 1 .6 1.4l9.6 9.6a2 2 0 0 0 2.8 0l4.6-4.6a2 2 0 0 0 0-2.8Z"/><circle cx="7.5" cy="7.7" r="1.3"/>`,
  campaigns: `<path d="M5 21V4"/><path d="M5 4h13l-2.5 4L18 12H5"/>`,
  affiliate: `<circle cx="6" cy="12" r="3"/><circle cx="18" cy="6" r="3"/><circle cx="18" cy="18" r="3"/><path d="m8.6 10.6 6.8-3.2M8.6 13.4l6.8 3.2"/>`,
  "store-profile": `<path d="M4 9.5 5.2 4h13.6L20 9.5"/><path d="M4 9.5h16v9.5a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 19Z"/><path d="M9.5 20.5v-6h5v6"/>`,
  verification: `<path d="M12 3 5 5.5V11c0 4.6 3 8.4 7 10 4-1.6 7-5.4 7-10V5.5Z"/><path d="m9 11.5 2 2 4-4.5"/>`,
  "store-categories": `<path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8A2 2 0 0 1 21 9.5V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>`,
  collections: `<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 12h18M12 3v18"/>`,
  content: `<path d="M17 3.5a2.8 2.8 0 0 1 4 4L8.5 20H4v-4.5Z"/>`,
  markets: `<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3Z"/>`,
  finances: `<path d="M4 7a2 2 0 0 1 2-2h13v3"/><path d="M4 7v11a2 2 0 0 0 2 2h14a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1H6a2 2 0 0 1-2-3Z"/><circle cx="16.5" cy="14.5" r="1.1"/>`,
  shipping: `<path d="M2.5 6h12v11h-12Z"/><path d="M14.5 10h4l3 3.5V17h-7"/><circle cx="6.5" cy="17.5" r="1.8"/><circle cx="17.5" cy="17.5" r="1.8"/>`,
  payments: `<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10.5h18"/>`,
  performance: `<path d="M3 12h4l2.5-6 4 12L16 12h5"/>`,
  staff: `<circle cx="10" cy="8" r="3.5"/><path d="M4 20c.7-3.4 3-5 6-5 1.8 0 3.3.6 4.4 1.8"/><path d="m15.5 18 2 2 3.5-4"/>`,
  domains: `<path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>`,
  settings: `<circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1"/>`,
  "online-store": `<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M9 20h6M12 16v4"/>`,
  pos: `<rect x="7" y="3" width="10" height="18" rx="2"/><path d="M11 18h2"/>`,
  b2b: `<rect x="3" y="8" width="18" height="12" rx="2"/><path d="M9 8V6a3 3 0 0 1 6 0v2M3 13h18"/>`,
  apps: `<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M12 9v6M9 12h6"/>`,
  guides: `<path d="M5 4a2 2 0 0 1 2-2h13v18H7a2 2 0 0 0-2 2Z"/><path d="M5 18a2 2 0 0 1 2-2h13"/>`,
  "ds-centre": `<ellipse cx="12" cy="5.5" rx="8" ry="3"/><path d="M4 5.5V18.5c0 1.7 3.6 3 8 3s8-1.3 8-3V5.5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>`,
  developer: `<path d="m8 7-5 5 5 5M16 7l5 5-5 5"/>`,
};
const navIcon = (id) => sellerIcon(NAV_ICONS[id] ?? NAV_ICONS.overview);
const plusIcon = sellerIcon(`<path d="M12 5v14M5 12h14"/>`);
const clockIcon = sellerIcon(`<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>`);
/* Wave 1 (D1 §6/§7): Esc closes the mobile nav drawer (scrim + toggle
   are the other two routes). Scoped to an open seller drawer only. */
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const layout = document.querySelector(".seller-layout.seller-nav-open");
  if (!layout) return;
  layout.classList.remove("seller-nav-open");
  const toggle = layout.querySelector(".seller-nav-toggle");
  toggle?.setAttribute("aria-expanded", "false");
  toggle?.focus();
});
/* L2-FE4: status pills must never split mid-word at 390px ("Canc /
   elled") — nowrap keeps "Cancelled" on one line; the .table-wrap
   scrolls horizontally. Durable fix belongs in suite.css
   (.suite-badge { white-space: nowrap }) — FE-2 handoff. */
/* Loop 26 FE-3: modal labels/buttons whose English has no BN dictionary
   key (store-language.js is outside this wave's ownership) — t(EN, BN)
   inline at the call site, and this map for the dynamic ones (record
   config actions/fields, return transitions/reasons, staff perms).
   EN output is byte-identical; option VALUES stay English. */
const MODAL_BN = {
  "Scheduled": "নির্ধারিত",
  "Create draft order": "খসড়া অর্ডার তৈরি করুন", "Email (optional)": "ইমেইল (ঐচ্ছিক)",
  "Amount (BDT)": "পরিমাণ (টাকা)", "Create collection": "কালেকশন তৈরি করুন",
  "Collection name": "কালেকশনের নাম", "Create content": "কনটেন্ট তৈরি করুন",
  "Body": "মূল লেখা", "Add market": "মার্কেট যোগ করুন", "Market name": "মার্কেটের নাম",
  "Region": "অঞ্চল", "Edit storefront": "স্টোরফ্রন্ট সম্পাদনা করুন",
  "Storefront name": "স্টোরফ্রন্টের নাম", "Store description": "দোকানের বিবরণ",
  "Add retail location": "খুচরা বিক্রির স্থান যোগ করুন", "Location name": "স্থানের নাম",
  "Add an app plan": "অ্যাপ পরিকল্পনা যোগ করুন", "App name": "অ্যাপের নাম",
  "Purpose": "উদ্দেশ্য", "Finances": "অর্থ", "Offer ready": "অফার প্রস্তুত",
  "Requested": "অনুরোধ করা হয়েছে", "Approved": "অনুমোদিত",
  "Declined": "প্রত্যাখ্যাত", "Received": "গৃহীত", "Damaged": "ক্ষতিগ্রস্ত",
  "Wrong item": "ভুল পণ্য", "Size issue": "আকারের সমস্যা",
  "Changed mind": "মত বদলেছেন", "Late delivery": "দেরিতে ডেলিভারি",
  "Status unavailable": "অবস্থা পাওয়া যায়নি",
};
const modalLabel = (en) => t(en, MODAL_BN[en] ?? storeLabel(en));
/* Wave 1 (D1 §4.4): tone param — true keeps the legacy red pairing,
   "green" is the shipped/delivered/completed tone, false/"grey" the
   default tile. Text always carries the status (not colour-only).
   Wave 2 (D2 §6.3 / D3 §5): semantic tones on existing tokens only —
   attention (red-soft/red-text), progress (tile/ink), done
   (green-soft/green), neutral (tile/muted), danger (error-bg/error),
   out (solid red/white, D3 out-of-stock), outline (line/muted, draft). */
const BADGE_TONES = ["red", "green", "attention", "progress", "done", "neutral", "danger", "out", "outline"];
const badge = (label, tone = false) =>
  `<span class="suite-badge ${tone === true ? "red" : BADGE_TONES.includes(tone) ? tone : ""}" style="white-space:nowrap">${esc(modalLabel(label))}</span>`;
const orderTone = (st) => ({ placed: "attention", confirmed: "progress", shipped: "progress", delivered: "done", completed: "done", cancelled: "neutral" })[st] ?? "neutral";
const disputeTone = (st) => ({ Open: "attention", "Waiting on buyer": "attention", Escalated: "danger", Resolved: "done", Closed: "neutral" })[st] ?? "neutral";
const productTone = (st) => ({ Active: "progress", "In stock": "progress", "Low stock": "attention", "Out of stock": "out", Draft: "outline" })[st] ?? "neutral";
const qualityTone = (label) => (label === "Good" ? "done" : label === "Fair" ? "neutral" : "attention");
/* Wave 2: fmtDate on an empty/invalid stamp prints "Invalid Date" —
   list columns guard through here and show an honest dash. */
const fmtDateSafe = (iso) => {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? fmtDate(iso) : "—";
};
/* Wave 2 (D2 §6.6): per-tab fetch error + retry. refreshSellerTab
   records `<tab>Error` in the API cache; renderers show this instead
   of a false empty state. Retry clears the throttle and refetches. */
const sellerOpsError = (tab) => {
  const msg = apiCache()[tab + "Error"];
  if (!msg) return "";
  return `<div class="seller-ops-error" role="alert"><p>${esc(msg)}</p><button class="quiet" type="button" data-do="seller-tab-retry" data-value="${tab}">${esc(storeLabel("Retry"))}</button></div>`;
};
/* Council L39 FE-3 (E4 P3-2): render-side honesty while the clamp
   refetch is in flight (or for diagnosis, which has no clamp): a
   beyond-range page says so and links the last page, never a false
   "No products/orders yet" over a non-empty store. */
const beyondRangeEmpty = (tab, pageParams, totalPages) =>
  sellerOpsEmpty(esc(t(`This page is beyond the last page (${displayNumber(totalPages)}).`, `এই পৃষ্ঠাটি শেষ পৃষ্ঠার (${displayNumber(totalPages)}) বাইরে।`)),
    `<p><a class="quiet" href="${route(tab, { ...pageParams, page: Math.max(1, totalPages) })}">${t(`Go to page ${displayNumber(Math.max(1, totalPages))}`, `${displayNumber(Math.max(1, totalPages))} নম্বর পৃষ্ঠায় যান`)}</a></p>`);
const sellerOpsEmpty = (text, actionHtml = "") =>
  `<div class="seller-ops-empty"><p class="muted">${text}</p>${actionHtml}</div>`;
/* ---- Wave 3 shared helpers (D4 + D5) ----
   Honesty primitives reused by every Wave-3 tab: a visible
   browser-only chip/strip (localStorage features never dress up as
   live), masked payout account (method + last 4 only; the full
   number lives solely in the Edit payout modal), semantic status
   tones, and one shared unavailable/empty state. */
const w3LocalChip = () => `<span class="suite-badge neutral seller-w3-local-chip">${t("Saved in this browser only", "শুধু এই ব্রাউজারেই সংরক্ষিত")}</span>`;
const w3LocalNote = (text) => `<p class="seller-w3-note">${w3LocalChip()}<span>${text}</span></p>`;
const maskAccount = (detail) => {
  const d = String(detail ?? "").trim();
  if (!d) return "—";
  return d.length <= 4 ? "•••" + d : "•••" + d.slice(-4);
};
const maskedPayout = (profile) => profile
  ? `${esc(storeLabel(profile.payoutMethod ?? "bKash"))} · ${esc(maskAccount(profile.payoutDetail))}`
  : "—";
const w3Head = (title, sub = "", actions = "") =>
  `<div class="seller-ops-head"><div><h2>${title}</h2>${sub ? `<p class="muted">${sub}</p>` : ""}</div>${actions ? `<div class="seller-ops-head-actions">${actions}</div>` : ""}</div>`;
const w3Unavailable = (iconTab, title, body, actionHtml = "") =>
  `<section class="surface pad seller-ops-card seller-w3-unavailable"><span class="seller-w3-unavail-icon" aria-hidden="true">${navIcon(iconTab)}</span><h2>${title}</h2><p class="muted">${body}</p>${actionHtml ? `<p class="seller-w3-unavail-action">${actionHtml}</p>` : ""}</section>`;
const w3Tone = (status) => ({
  Active: "done", Completed: "done", completed: "done", Approved: "done", approved: "done",
  "Verified seller": "done", Connected: "done", VIP: "attention", Pending: "attention",
  pending: "attention", "Under review": "attention", under_review: "attention",
  Scheduled: "attention", Paused: "neutral", Draft: "neutral", Ended: "neutral", Cancelled: "neutral", cancelled: "neutral",
  Regular: "neutral", New: "neutral", Failed: "danger", failed: "danger", Rejected: "danger",
  rejected: "danger", Expired: "danger",
})[status] ?? "neutral";
/* Finances show-more state (client-side, 10/page — D4 §6.1). */
let w3ShowWithdrawals = 10;
let w3ShowTransactions = 10;
const w3ShowMore = (kind, shown, total) => total > shown
  ? `<div class="seller-w3-more"><span class="muted">${t(`Showing ${displayNumber(shown)} of ${displayNumber(total)}`, `মোট ${displayNumber(total)}টির মধ্যে ${displayNumber(shown)}টি দেখানো হচ্ছে`)}</span><button class="quiet" type="button" data-do="seller-w3-more" data-value="${kind}">${t("Show more", "আরও দেখুন")}</button></div>`
  : total > 10 ? `<div class="seller-w3-more"><span class="muted">${t(`Showing all ${displayNumber(total)}`, `সব ${displayNumber(total)}টি দেখানো হচ্ছে`)}</span></div>` : "";
/* Loop 27 FE-3 (E4/E6): one-click deletes/cancels now ask first.
   The dismiss button only closes the dialog (data-do="modal-close")
   — no request, no local write. The confirm button carries the
   *-confirm action that performs the original mutation. */
const confirmDeleteModal = (modal, title, bodyHtml, confirmAction, value, confirmLabel, dismissLabel) =>
  modal(title, `<p>${bodyHtml}</p><div class="pdp-shortcuts seller-confirm-actions"><button class="solid" type="button" data-do="${confirmAction}" data-value="${esc(value)}">${confirmLabel}</button><button class="quiet" type="button" data-do="modal-close" data-value="">${dismissLabel ?? storeLabel("Cancel")}</button></div>`);
/* Wave 2 (D2 §6.2): optional 5th arg colClasses, applied to th+td
   (seller-ops-num/-action/-check/-wrap/-hide-sm …). Heads may be
   {label, class} or {html, class} (select-all checkbox header);
   rows may be {cells, className} (low/out inventory rows). Every
   pre-Wave-2 caller (string heads, array/string rows) is unchanged. */
const table = (heads, rows, minWidth = 0, wrapClass = "", colClasses = []) => {
  const cls = (i, extra = "") => {
    const c = [colClasses[i] ?? "", extra].filter(Boolean).join(" ");
    return c ? ` class="${c}"` : "";
  };
  const headHtml = heads.map((h, i) => typeof h === "object" && h !== null
    ? `<th${cls(i, h.class ?? "")}>${h.html ?? esc(storeLabel(h.label ?? ""))}</th>`
    : `<th${cls(i)}>${esc(storeLabel(h))}</th>`).join("");
  const rowHtml = rows.map((row) => {
    if (typeof row === "string") return row;
    const cells = Array.isArray(row) ? row : row.cells;
    const rowCls = !Array.isArray(row) && row.className ? ` class="${row.className}"` : "";
    return `<tr${rowCls}>` + cells.map((c, i) => `<td${cls(i)}>${c}</td>`).join("") + "</tr>";
  }).join("");
  return `<div class="table-wrap${wrapClass ? ` ${wrapClass}` : ""}"><table class="commerce-table"${minWidth ? ` style="min-width:${minWidth}px"` : ""}><thead><tr>${headHtml}</tr></thead><tbody>${rowHtml}</tbody></table></div>`;
};
/* Wave 2 bulk selection (D2 §6.2 / D3 §6): one delegated listener
   drives select-all, the selected count and button enablement for
   both bulk bars. No inline onclick, no alert(). */
function syncSellerBulk(name) {
  const boxes = [...document.querySelectorAll(`input[name="${name}"]`)];
  const checked = boxes.filter((b) => b.checked);
  const all = document.querySelector(`[data-select-all="${name}"]`);
  if (all) {
    all.checked = boxes.length > 0 && checked.length === boxes.length;
    all.indeterminate = checked.length > 0 && checked.length < boxes.length;
  }
  document.querySelectorAll(`[data-bulk-count="${name}"]`).forEach((el) => {
    el.textContent = checked.length
      ? t(`${displayNumber(checked.length)} selected`, `${displayNumber(checked.length)}টি নির্বাচিত`)
      : "";
  });
  document.querySelectorAll(`[data-bulk-for="${name}"]`).forEach((el) => {
    if (el.dataset.bulkDisable === "1") el.disabled = checked.length === 0;
  });
  /* Council L39 FE-3 (E4 P3-3): "Select at least one order." stayed
     visible next to "1 selected" — selecting clears it, like the
     courier/tracking inputs already did. */
  if (name === "osel" && checked.length > 0) {
    const err = document.getElementById("obulk-error");
    if (err) { err.hidden = true; err.textContent = ""; }
  }
}
/* Loop 52 FE-3 (#20, E4 P3-3): seller-register step 1 had no autosave —
   typing then reloading lost everything; the draft only saved on
   Continue. Autosave every register step's fields (1–5) to the LOCAL
   draft on input/change, merging the whole live form over the saved
   draft exactly like sellerRegisterPage's live snapshot. Local only:
   no server draft POST per keystroke (Continue still syncs), and
   writeRegisterDraft strips password/passwordConfirm, so the
   "never in a saved draft" promise holds. Step 6 (KYC uploads) is
   excluded — its files upload per selection. */
function autosaveRegisterDraft(event) {
  const el = event.target;
  const form = el?.closest?.('form[data-form="seller-register"]');
  if (!form || !el.name) return;
  const step = Number(form.querySelector('input[name="step"]')?.value || 0);
  if (!(step >= 1 && step <= 5)) return;
  const draft = { ...read("seller-register-draft", {}) };
  for (const f of form.elements) {
    if (!f.name || ["step", "intent", "password", "passwordConfirm"].includes(f.name) || f.disabled || f.type === "file") continue;
    if (f.type === "checkbox") draft[f.name] = f.checked ? "on" : "";
    else if (f.type === "radio") { if (f.checked) draft[f.name] = f.value; }
    else draft[f.name] = f.value;
  }
  writeRegisterDraft(draft);
}
document.addEventListener("input", autosaveRegisterDraft);
document.addEventListener("change", autosaveRegisterDraft);
document.addEventListener("change", (event) => {
  const el = event.target;
  if (!(el instanceof HTMLInputElement) || el.type !== "checkbox") return;
  if (el.dataset.selectAll) {
    document.querySelectorAll(`input[name="${el.dataset.selectAll}"]`).forEach((b) => { b.checked = el.checked; });
    syncSellerBulk(el.dataset.selectAll);
  } else if (el.name === "sel" || el.name === "osel") {
    syncSellerBulk(el.name);
  }
});
/* Council L39 FE-3 (E4 P3-1): chart points/bars carried native
   title-only tooltips — unreachable on touch, invisible to keyboard.
   Points/bars are now focusable with aria-labels + data-tip; this
   delegated tooltip shows the same text on hover AND focus (and tap,
   via focus), positioned above the target, clamped to the viewport.
   One reusable node; Escape/scroll/repaint target loss hides it. */
let sellerTipEl = null;
const hideSellerTip = () => { if (sellerTipEl) sellerTipEl.hidden = true; };
const showSellerTip = (target) => {
  const text = target?.dataset?.tip;
  if (!text) return hideSellerTip();
  if (!sellerTipEl || !sellerTipEl.isConnected) {
    sellerTipEl = document.createElement("div");
    sellerTipEl.className = "seller-chart-tip";
    sellerTipEl.setAttribute("role", "tooltip");
    document.body.appendChild(sellerTipEl);
  }
  sellerTipEl.textContent = text;
  sellerTipEl.hidden = false;
  const r = target.getBoundingClientRect();
  const w = sellerTipEl.offsetWidth, h = sellerTipEl.offsetHeight;
  const left = Math.max(8, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 8));
  const top = r.top - h - 8 >= 8 ? r.top - h - 8 : r.bottom + 8;
  sellerTipEl.style.left = left + "px";
  sellerTipEl.style.top = top + "px";
};
document.addEventListener("mouseover", (e) => { const t2 = e.target.closest?.("[data-tip]"); if (t2) showSellerTip(t2); });
document.addEventListener("mouseout", (e) => { if (e.target.closest?.("[data-tip]")) hideSellerTip(); });
document.addEventListener("focusin", (e) => { const t2 = e.target.closest?.("[data-tip]"); if (t2) showSellerTip(t2); else hideSellerTip(); });
document.addEventListener("focusout", (e) => { if (e.target.closest?.("[data-tip]")) hideSellerTip(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideSellerTip(); });
addEventListener("scroll", hideSellerTip, { passive: true, capture: true });
/* ^ L4-B P0-1: rows may be pre-rendered `<tr>` strings (the KYC docs
   table passes `docs.map(kycDocRow)`, and kycDocRow returns a string)
   or the usual per-cell arrays — both render. Before this, a string
   row hit `row.map(...)` and blanked the whole Verification tab for
   every seller who HAS documents. */
const blank = (name) => `<p class="muted">${esc(storeLabel("No " + name.toLowerCase() + " yet."))}</p>`;
/* F100 L2 W1: honest loading skeletons for seller tab content while a
   tab's API response resolves. Same 1.4s shimmer as the Loop 1 brand
   skeleton (seller-landing.css). The shapes mirror the real layout -
   table rows / metric cards / note rows - so content never jumps, and
   the muted "Loading …" line stays visible beneath: never a wrong
   number, never a false empty state. */
const sellerSkelRows = (label, rows = 5) =>
  `<div class="seller-skel" role="status" aria-busy="true" aria-label="${esc(storeLabel(label))}">${Array.from({ length: rows }, () => `<div class="seller-skel-row"><span class="seller-skel-bar seller-skel-thumb"></span><span class="seller-skel-bar" style="width:34%"></span><span class="seller-skel-bar" style="width:18%"></span><span class="seller-skel-bar" style="width:12%"></span></div>`).join("")}</div><p class="muted">${esc(storeLabel(label))}</p>`;
const sellerSkelMetrics = (label, cards = 4) =>
  `<div class="metric-grid seller-skel" role="status" aria-busy="true" aria-label="${esc(storeLabel(label))}">${Array.from({ length: cards }, () => `<article class="surface metric"><span class="seller-skel-bar" style="width:60%"></span><span class="seller-skel-bar seller-skel-value"></span><span class="seller-skel-bar" style="width:45%"></span></article>`).join("")}</div><p class="muted">${esc(storeLabel(label))}</p>`;
const sellerSkelNotes = (label, rows = 5) =>
  `<div class="seller-skel" role="status" aria-busy="true" aria-label="${esc(storeLabel(label))}">${Array.from({ length: rows }, () => `<div class="seller-skel-row"><span class="seller-skel-bar seller-skel-dot"></span><span class="seller-skel-bar" style="width:72%"></span></div>`).join("")}</div><p class="muted">${esc(storeLabel(label))}</p>`;
const resultCount = (count) => displayNumber(count) + " " + storeLabel(count === 1 ? "result" : "results");
const list = (name) => read("seller-" + name, []);
const orderData = () => read("orders", []);
const returnTransitions = {
  Requested: ["Approved", "Declined"],
  Approved: ["Received"],
  Declined: [],
  Received: [],
};
const orderStatus = (order) => order?.status ?? "placed";
const listings = () => cachedProducts();
/* API-only: products come from GET /seller/products (cached). */
const sellerListings = () => cachedProducts();
const todayStr = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
const daysAgo = (n) => {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString();
};
/* L14 W1: BN sellers saw US dates (11/30/2026) — the seller date
   formatter ignored the language. L2-FE4: en-BD still renders US
   order (11/29/2026) in this Chromium — use en-GB with explicit
   day/month/year so EN shows DD/MM/YYYY (29/11/2026) like BN. */
const fmtDate = (iso) =>
  new Date(iso).toLocaleDateString(storeLanguage() === "bn" ? "bn-BD" : "en-GB", { timeZone: "Asia/Dhaka", day: "2-digit", month: "2-digit", year: "numeric" });
const download = (filename, text, type = "text/csv") => {
  const blob = new Blob([text], { type });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
};
/* File picker that stores a data URL into a hidden field of the same form
   (local-only: no upload, file never leaves the browser). */
const uploadField = (name, label) =>
  `<label>${esc(storeLabel(label))}<input type="hidden" name="${name}"><input type="file" accept="image/*" onchange="var input=this;var f=input.files[0];if(!f)return;if(f.size>300000){alert(storeLabel('${storeLabel("Image too large — pick a smaller file (under 300 KB).")}'));input.value='';return}var r=new FileReader();r.onload=function(){var h=input.closest('label').querySelector('input[type=hidden]');if(h)h.value=r.result};r.readAsDataURL(f)"><small class="muted">${storeLabel("Stored in your browser only, max 300 KB.")}</small></label>`;

/* ---------- stores / multi-store ---------- */
const registeredStores = () => read("seller-registered-stores", []);
/* The seller's store id comes from the API store (GET /seller/store),
   never from the hardcoded "urban" default — that id only resolves if an
   API store with that id exists. Falls back to the local mirror. */
const activeStoreId = () => cachedStore()?.id ?? read("seller-active-store", null);
/* Loop 44 FE-3 (E4 P3-1): store extras (announcement/banner/featured/
   categories/vacation) were one unscoped "seller-store" blob, so they
   leaked onto every other store viewed in the same browser. Extras now
   live per store in "seller-store-by-store"; "seller-store" stays as a
   mirror of the ACTIVE store's extras (stamped with storeId/storeSlug)
   because storefront.js reads that key — auth.js re-points the mirror
   when a different store is viewed. A legacy unstamped blob is claimed
   for the active store on first read. */
function storeExtrasMap() {
  const m = read("seller-store-by-store", {});
  return m && typeof m === "object" && !Array.isArray(m) ? m : {};
}
function readStoreExtras(storeId = activeStoreId()) {
  const map = storeExtrasMap();
  if (storeId && map[storeId]) {
    const rec = { ...map[storeId], storeId };
    /* Loop 45 FE-3 (E4 P3-1): a by-store hit returned without touching
       the "seller-store" mirror, so after viewing another store (mirror
       re-pointed at {}) even a Seller Center store-profile visit never
       restored the active store's extras to its own storefront.
       Re-point the mirror at the active store's extras on read. */
    if (storeId === activeStoreId()) {
      const mirror = read("seller-store", {});
      if (!mirror || typeof mirror !== "object" || (mirror.storeId !== storeId && mirror.storeSlug !== rec.storeSlug))
        write("seller-store", rec);
    }
    return rec;
  }
  const legacy = read("seller-store", {});
  if (legacy && typeof legacy === "object" && Object.keys(legacy).length) {
    if (!legacy.storeId || !storeId || legacy.storeId === storeId) {
      const claimed = { ...legacy, storeId: legacy.storeId ?? storeId ?? null, storeSlug: legacy.storeSlug ?? cachedStore()?.slug ?? null };
      if (claimed.storeId) {
        map[claimed.storeId] = claimed;
        write("seller-store-by-store", map);
        write("seller-store", claimed);
      }
      return claimed;
    }
  }
  return storeId ? { storeId } : {};
}
function writeStoreExtras(extras, storeId = activeStoreId()) {
  const rec = { ...extras, storeId: storeId ?? extras.storeId ?? null, storeSlug: cachedStore()?.slug ?? extras.storeSlug ?? null };
  if (rec.storeId) {
    const map = storeExtrasMap();
    map[rec.storeId] = rec;
    write("seller-store-by-store", map);
  }
  write("seller-store", rec);
  return rec;
}
/* Loop 7 (I1): mirror of suite.js `storeFollowCount` /
   `followersLabel` (Loop 6 H3) — the live `follow_count` wins over
   the stale catalogue `followers`, and "1 follower" is singular. */
const storeFollowCount = (store) =>
  typeof store?.follow_count === "number" ? store.follow_count : (typeof store?.followers === "number" ? store.followers : 0);
/* F100 L26 W1 (L25-W4-3): the sidebar / profile rating must use the
   live feedback average — the SAME source as the public storefront
   (storefront.js storeBarHTML: store.feedback?.avg_rating) — not
   store.rating, which GET /seller/store returns as null, so Demo Store
   read "★ —" in Seller Center while its public page showed 4.7★.
   refreshSellerStore() merges the public detail's `feedback` (Loop 7
   I1 pattern, same as follow_count). Digits localize like the public
   page (BN ৪.৭, EN 4.7). */
const storeLiveRating = (store) => {
  if (typeof store?.feedback?.avg_rating === "number" && Number.isFinite(store.feedback.avg_rating)) return store.feedback.avg_rating;
  const r = store?.rating == null ? null : Number(store.rating);
  return r != null && Number.isFinite(r) ? r : null;
};
const storeRatingText = (store) => {
  const r = storeLiveRating(store);
  return r == null ? "★ —" : `★ ${t(r.toFixed(1), bnDigits(r.toFixed(1)))}`;
};
const activeStore = () => {
  /* Real store first (GET /seller/store, cached); the local mirror is only
     the fallback before the first fetch resolves. */
  const s = cachedStore();
  /* DEMO-VISUAL-SWEEP fixup 2026-12-06: `name` is the MASKED display
     name (displayStoreName strips a leading "Demo ") — display sites
     (header, sidebar, headings, packing slip) read it. `rawName` is
     the stored value, for EDITABLE prefill only: the Store profile +
     Settings name inputs must show the raw name, otherwise an
     unsuspecting Save PATCHes the masked value and renames the store
     in the DB. Never render rawName as visible text. */
  if (s) return { id: s.id, name: displayStoreName(s.name), rawName: s.name, slug: s.slug, type: s.store_type === "direct" ? "Nook Direct Store" : "Marketplace Store", rating: s.rating, feedback: s.feedback ?? null, followers: s.followers, follow_count: s.follow_count, city: s.address ?? "", description: s.description ?? "", payoutMethod: s.payout_method, payoutDetail: s.payout_account, phone: s.phone, initial: storeInitials(displayStoreName(s.name)),
    /* Council L5 (SFE3, E4 P3-1): `since` is the year the business
       started — the API view already carries it (explicit stores.since,
       else the join year from created_at; 2026 for the demo store).
       The old mapping dropped it, so the profile form fell back to an
       invented "2018" while the storefront showed the true 2026. */
    since: s.since ?? null, createdAt: s.created_at ?? "" };
  const id = activeStoreId();
  const reg = registeredStores().find((s) => s.id === id);
  if (reg) return reg;
  /* F100 L2 W1: NEVER fall back to baseStores[0]. `stores` is the PUBLIC
     registry (every seller, hydrated from GET /stores), so [0] is an
     arbitrary OTHER store - today demo-business-store, a different demo
     seller's rejected-verification store. On a slow GET /seller/store
     it painted that store's name/avatar in the sidebar brand, the H1
     subtitle, the Store profile + Settings name fields and the packing
     slip for seconds (cold probe: "DB Demo Business Store" until ~4.4s).
     Only an id match - the seller's own store, from a previous session -
     may resolve from the registry; otherwise pending, so the Loop 1
     skeleton brand shows instead of another seller's identity. */
  const base = baseStores.find((s) => s.id === id);
  const profile = read("seller-profile", null);
  /* Loop 13 P1: baseStores is empty, so this fallback used to return
     a nameless ghost store ({type} only) and sellerPage's
     storeInitials(store.name) threw, aborting paint() — the Seller
     Center stayed on its previous content after a role swap, exactly
     when the store fetch had not landed yet. A generic name keeps the
     shell renderable until refreshSellerStore() lands and repaints
     with the real store (seconds later); it never presents another
     store's identity. */
  /* F100 L1 W1 (F-NEW-3): the fallback name below used to paint as
     the store's identity ("Your store", avatar "YS") until
     refreshSellerStore() landed and repainted with the real store —
     every Seller Center tab flashed a wrong name first. Mark it
     pending so sellerPage renders a neutral skeleton instead; the
     name string itself is kept so every other caller is unchanged. */
  return { ...base, name: base?.name ?? "Your store", type: profile?.storeType ?? "Marketplace Store", pending: !(base?.name) };
};
const storeInitials = (name) =>
  String(name ?? "").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("") || "NK";
/* Per-store payout/contact details: the real store record first
   (GET /seller/store), the local mirror only as fallback. */
const storeProfile = (storeId) => {
  const s = cachedStore();
  if (s) return { payoutMethod: s.payout_method ?? "bKash", payoutDetail: s.payout_account ?? "", email: apiCache().me?.email ?? "", phone: s.phone ?? "" };
  const reg = registeredStores().find((s) => s.id === storeId);
  if (reg) return { payoutMethod: reg.payoutMethod, payoutDetail: reg.payoutDetail, email: reg.email, phone: reg.phone };
  return read("seller-profile", null);
};
const stars = (rating) =>
  "★".repeat(Math.round(rating)) + "☆".repeat(Math.max(0, 5 - Math.round(rating)));
/* All catalogue product coupon codes — seller codes may not collide with
   them (F3-09). */
/* A name with no Latin letters (e.g. Bangla-only) has no slug to derive —
   fall back to a unique generated slug instead of the shared literal
   "my-store", which blocked every second such store. */
const slugify = (name) =>
  name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) ||
  "store-" + Math.random().toString(36).slice(2, 8);
/* Live slug auto-fill (2026-12-06 full scan W09): the last slug value
   the auto-fill handler generated. A repaint rebuilds the form from
   the draft, so a DOM flag alone can't track what was typed — the live
   slug value is compared against this instead. */
let lastAutoSlug = "";
/* A slug is the store's id in every lookup (storefront, switcher, sidebar),
   so it must be unique against base-store ids/slugs as well as registered
   stores — not just the display name. */
const slugIsTaken = (slug) =>
  [...baseStores.map((s) => s.id.toLowerCase()), ...baseStores.map((s) => (s.slug ?? "").toLowerCase()), ...registeredStores().map((s) => s.id.toLowerCase()), ...registeredStores().map((s) => (s.slug ?? "").toLowerCase())].includes((slug || "").toLowerCase());

/* API-only: orders come from GET /seller/orders (cached, see refreshSellerTab). */
const allOrders = () => cachedOrders();
/* No seller inbox exists yet: buyer–seller messaging has no server
   endpoint (Phase 3: messaging API), so there are no threads to list —
   the Messages tab says so honestly instead of showing localStorage
   threads that were never sent anywhere. */
const inboxThreads = () => [];
const qualityScore = (p) => {
  let score = 0;
  const hints = [];
  if (p.name) score += 20; else hints.push("Add a product title");
  if ((p.photos?.length ?? 0) >= 3 || p.photo) score += 25; else hints.push(photosHintLabel(3 - (p.photos?.length ?? 0)));
  if ((p.description ?? "").length >= 50) score += 20; else hints.push("Write a description of at least 50 characters");
  if ((p.specs?.length ?? 0) >= 3) score += 20; else hints.push("Add at least 3 specification rows");
  if ((p.variants?.length ?? 0) > 0) score += 15; else hints.push("Add size or colour variants");
  return { score, label: score >= 80 ? "Good" : score >= 50 ? "Fair" : "Needs work", hint: hints[0] ?? "Listing looks good." };
};

/* ---------- generic record tabs kept from before ---------- */
const configurations = {
  drafts: {
    intro: "Prepare an order before confirming it.",
    action: "Create draft order",
    fields: [["Name", "text"], ["Email (optional)", "text"], ["Amount (BDT)", "number"]],
  },
  collections: {
    intro: "Group products into collections shoppers can browse.",
    action: "Create collection",
    fields: [["Collection name", "text"], ["Description", "textarea"]],
  },
  content: {
    intro: "Draft storefront pages and articles.",
    action: "Create content",
    fields: [["Title", "text"], ["Body", "textarea"]],
  },
  markets: {
    intro: "Set up audience, currency, and availability by market.",
    action: "Add market",
    fields: [["Market name", "text"], ["Currency", "text"], ["Region", "text"]],
  },
  "online-store": {
    intro: "Edit the storefront in this browser.",
    action: "Edit storefront",
    singleton: true,
    fields: [["Storefront name", "text"], ["Headline", "text"], ["Store description", "textarea"]],
  },
  pos: {
    intro: "Set up in-person sales locations.",
    action: "Add retail location",
    fields: [["Location name", "text"], ["Address", "text"]],
  },
  apps: {
    intro: "Review proposed connections and app permissions.",
    action: "Add an app plan",
    fields: [["App name", "text"], ["Purpose", "textarea"]],
  },
};

/* ---------- shell ---------- */
/* Loop 68 FIX-1 (K1): the 6-step diagram used to live only on the
   register page (sellerRegisterPage intro). The logged-out seller
   landing now shows the same steps, so the markup is shared here —
   one copy, used in both places, so the two can never drift apart. */
function sellerStepsDiagramHTML() {
  /* FX1 (D08-H1): the diagram used to follow the landing-marketing
     journey (3=Verify, 4=List, 5=Publish, 6=Fulfill) while the wizard
     pills on the same page say 3=Agreement, 4=Store info, 5=Payout,
     6=Verification — a first-time seller could trust neither map. The
     diagram now follows the real wizard order (the pills are the
     authority). Descriptions carry NO trailing period: the BN
     dictionary keys have none, so a period made the lookup miss and
     left the descriptions in English (D08-M1/D09-H2). Step numbers
     use bnDigits so BN mode shows ১–৬ like the pills below. */
  const steps = [
    ["1", "Account", "Create your seller account"],
    ["2", "Store type", "Store type, name and payout"],
    ["3", "Agreement", "I have read and agree to Nook's Seller Terms"],
    /* Council L1: steps 4–5 descriptions were English in BN mode —
       no BN dictionary keys exist (see HANDOFFS.md for S-FE-5), so
       they use t() like the pills' bnDigits below. */
    ["4", "Store info", t("Store name, slug and city", "দোকানের নাম, স্লাগ ও শহর")],
    ["5", "Payout & setup", t("Payout method and shipping", "পেআউট পদ্ধতি ও ডেলিভারি")],
    ["6", "Verification (KYC)", "Upload your NID and info"],
  ];
  return `<ol class="seller-steps-diagram">${steps.map(([n, title, desc]) => `<li><span class="step-num" aria-hidden="true">${t(n, bnDigits(n))}</span><strong>${storeLabel(title)}</strong><span>${storeLabel(desc)}</span></li>`).join("")}</ol>`;
}
/* SLR rebuild (2026-12-05): the landing's store-type choice. Defaults to
   Nook Direct Store — the same default the register wizard's step-2
   radio uses (draft.storeType !== "Marketplace Store" ? checked). The
   choice is written into the seller-register-draft on select, so the
   register page opens with the same type pre-checked. */
let landingStoreType = "Nook Direct Store";
/* F100 L3 W2: the one-time welcome is pinned to the tab it first shows
   on (see sellerPage) — module state survives repaints, which a full
   page load resets, so the greeting still shows exactly once. */
let welcomeTab = null;
let welcomeLine = "";
/* Loop 44 FE-3 (E4 P3-3): deep links to a settings section
   (?tab=settings#tax, #vacation, #security, or &section=tax) landed at
   the top with the heading below the fold and hashes were ignored.
   Scroll + focus the section once it paints; retry briefly because
   suite.js repaints while data loads, and never steal focus the user
   has already placed elsewhere. */
const SELLER_ANCHORS = { tax: "seller-tax", vacation: "seller-vacation", security: "seller-security", password: "seller-security", featured: "seller-featured" };
let sellerAnchorKey = "";
let sellerAnchorTimer = null;
function armSellerAnchor(current) {
  const params = new URLSearchParams(location.search);
  const raw = (params.get("section") || location.hash.replace(/^#/, "")).toLowerCase();
  const id = SELLER_ANCHORS[raw];
  if (!id) return;
  const key = current + "#" + raw + location.search;
  if (sellerAnchorKey === key && sellerAnchorTimer) return;
  sellerAnchorKey = key;
  const deadline = Date.now() + 4000;
  const tick = () => {
    sellerAnchorTimer = null;
    if (sellerAnchorKey !== key) return;
    const el = document.getElementById(id);
    if (el) {
      el.scrollIntoView({ block: "start" });
      const ae = document.activeElement;
      if (!ae || ae === document.body || ae === el) el.focus({ preventScroll: true });
      if (Date.now() < deadline) sellerAnchorTimer = setTimeout(tick, 400);
      return;
    }
    if (Date.now() < deadline) sellerAnchorTimer = setTimeout(tick, 150);
  };
  sellerAnchorTimer = setTimeout(tick, 0);
}
/* U18: topbar search keeps a usable min width at mid widths;
   secondary marketplace link + button text compact first.
   suite.css is outside this worker's files, so inject (help.js
   ensureHelpTapCSS precedent). Palette tokens only. */
let sellerTopbarCssDone = false;
function ensureSellerTopbarCSS() {
  if (sellerTopbarCssDone || !document.head) return;
  sellerTopbarCssDone = true;
  const style = document.createElement("style");
  style.id = "seller-topbar-css";
  style.textContent = [
    ".seller-layout .seller-topbar .seller-search { flex: 1 1 280px; min-width: min(280px, 100%); }",
    ".seller-layout .seller-topbar .seller-search input[type=search] { min-width: 180px; }",
    "@media (max-width: 1240px) {",
    "  .seller-layout .seller-marketplace-link { display: none; }",
    "  .seller-layout .seller-store-chip { max-width: 150px; }",
    "  .seller-layout .seller-search-btn-text { display: none; }",
    "  .seller-layout .seller-topbar .seller-search .solid { width: 44px; padding: 0; justify-content: center; }",
    "}",
    "@media (max-width: 768px) {",
    "  .seller-layout .seller-topbar .seller-search { flex: 1 1 auto; min-width: 0; }",
    "  .seller-layout .seller-topbar .seller-search input[type=search] { min-width: 120px; }",
    "}",
  ].join("\n");
  document.head.append(style);
}
export function sellerPage(params) {
  ensureSellerTopbarCSS();
  /* Council L40 FE-3 (E4 P3-1): suite.js captures the route params,
     then awaits the seller module/catalogue before painting — a clamp
     (clampSellerPage replaceState page=999→37) or a tab navigation
     landing during that await left the paint rendering the STALE
     params: inventory stuck on "Loading inventory…" with the correct
     rows already cached under the clamped stamp, and the refresh
     guard (paramsKey = clamped page) skipping any refetch/repaint.
     The URL is the source of truth — re-read it when it still points
     at the seller view. */
  const liveParams = new URLSearchParams(location.search);
  if (liveParams.get("view") === "seller") params = liveParams;
  /* Role gating: the seller area needs role seller/admin. A logged-in buyer
     sees the registration flow, a logged-out visitor gets the login UI. */
  const gate = sellerGate();
  if (gate === "buyer")
    return `<p class="seller-welcome">${storeLabel("You’re signed in as a buyer — open a store to use the Seller Center.")}</p>` + sellerRegisterPage(params);
  if (gate === "logged-out") {
    /* P0-SLOW (W5) follow-up: this branch used to auto-open the
       sign-in modal (requireAuth) on every fresh visit — but the
       modal is showModal, so it covered the very page that offers
       "Sign in" inline (the demo-seller button it also covered was
       removed 2026-12-06), making sign-in unclickable until the
       visitor dismissed the modal.
       The welcome section already offers both actions; open the
       modal only when the visitor clicks Sign in (sellerEvent). */
    /* Loop 68 FIX-1 (K1): the logged-out landing used to be this one
       welcome card and nothing else — a 357px void to the footer
       (L68-A). It now carries the full landing in AliExpress order:
       (1) hero + store-type chooser, (2) how-it-works (the shared
       6-step diagram), (3) why-sell benefits, (4) mid-page CTA,
       (5) success stories (honest empty state — no invented sellers),
       (6) closing band + final CTA. Every benefit is a fact already
       stated elsewhere on the site (no listing fee, 5% on completed
       orders only, coupons/campaigns/Nook Choice, local customers);
       no fees table / FAQ / category list — AliExpress's landing
       shows none either (L68-B). */
    /* SLR rebuild (2026-12-05): Seller Center landing rebuilt to the
       instruction file + reference screenshot as-is — one continuous
       page: hero (peach gradient + storefront illustration), selectable
       store-type cards, 6-step timeline, why-sell benefits, start-selling
       banner, honest success-stories empty state, shoppers strip. The
       app banner / trending / footer / legal nav live in commerce.html's
       shared footer, in the same order. */
    /* SELLER-LANDING-REBUILD 2026-12-05: sync the module-level pick from
       the register draft on every render — a returning visitor who
       picked Marketplace in an earlier session (draft saved) would
       otherwise see Direct pre-selected, and any Register CTA would
       overwrite their saved choice with Direct. */
    const savedLandingType = read("seller-register-draft", {}).storeType;
    if (savedLandingType === "Marketplace Store" || savedLandingType === "Nook Direct Store") landingStoreType = savedLandingType;
    const heroTitle = storeLabel("Welcome to Nook Seller Center").replace(
      "Nook",
      `<span class="slr-hero-nook">Nook</span>`,
    );
    const typeCard = (value, iconClass, icon, title, desc) => {
      const on = landingStoreType === value;
      return `<button type="button" class="slr-type-card${on ? " is-selected" : ""}" data-do="seller-landing-type" data-value="${esc(value)}" aria-pressed="${on ? "true" : "false"}"><span class="slr-type-icon ${iconClass}" aria-hidden="true">${icon}</span><span class="slr-type-body"><strong>${storeLabel(title)}</strong><span class="muted">${storeLabel(desc)}</span></span><span class="slr-radio" aria-hidden="true"></span></button>`;
    };
    const storeIcon = (color) => `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9.5 5.2 4h13.6L20 9.5"/><path d="M4 9.5h16v9.5a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 19Z"/><path d="M9.5 20.5v-6h5v6"/><path d="M4 12.5h16"/></svg>`;
    return `<div class="seller-landing slr">
    <section class="slr-hero"><div class="slr-hero-copy"><h1>${heroTitle}</h1><p>${storeLabel("Sign in to manage your store — or open a new one. No listing fee; a 5% marketplace fee applies to completed orders only.")}</p><p class="slr-hero-actions"><button class="slr-btn slr-btn-primary" type="button" data-do="seller-sign-in" data-value="">${storeLabel("Sign in")} →</button><button class="slr-btn slr-btn-secondary" type="button" data-do="seller-landing-register" data-value="">${storeLabel("Register")}</button></p></div><div class="slr-hero-art" aria-hidden="true"><svg viewBox="0 0 380 210" width="100%" height="100%" role="img" aria-label="${esc(storeLabel("Nook storefront illustration"))}"> <title>${esc(storeLabel("Nook storefront illustration"))}</title> <!-- ===== BACKGROUND LAYER (farthest) ===== --> <circle cx="190" cy="104" r="88" fill="#FFD8C6" opacity="0.5"/> <circle cx="66" cy="42" r="24" fill="#FFE9DF"/> <circle cx="326" cy="176" r="20" fill="#FFE9DF"/> <circle cx="84" cy="30" r="3" fill="#FFD8C6"/> <circle cx="352" cy="180" r="3" fill="#FFD8C6"/> <!-- sparkles --> <path d="M0 -6 L1.5 -1.5 L6 0 L1.5 1.5 L0 6 L-1.5 1.5 L-6 0 L-1.5 -1.5 Z" transform="translate(58 58)" fill="#FF641F"/> <path d="M0 -6 L1.5 -1.5 L6 0 L1.5 1.5 L0 6 L-1.5 1.5 L-6 0 L-1.5 -1.5 Z" transform="translate(296 28) scale(0.8)" fill="#E8490B"/> <path d="M0 -6 L1.5 -1.5 L6 0 L1.5 1.5 L0 6 L-1.5 1.5 L-6 0 L-1.5 -1.5 Z" transform="translate(352 88) scale(0.7)" fill="#FF641F" opacity="0.8"/> <!-- ===== GROUND SHADOW ===== --> <ellipse cx="196" cy="182" rx="110" ry="9" fill="#E8490B" opacity="0.10"/> <!-- ===== STOREFRONT — MIDGROUND ===== --> <!-- extrusion back layer (offset down-right) --> <rect x="110" y="54" width="160" height="126" rx="10" fill="#F3D9CC"/> <!-- main body --> <rect x="104" y="48" width="160" height="126" rx="10" fill="#ffffff" stroke="#F0D5C8" stroke-width="1.5"/> <!-- sign band --> <rect x="104" y="48" width="160" height="30" rx="10" fill="#F45116"/> <rect x="104" y="68" width="160" height="10" fill="#F45116"/> <text x="184" y="70" text-anchor="middle" font-family="Plus Jakarta Sans, sans-serif" font-size="20" font-weight="800" fill="#ffffff">nook.</text> <!-- awning — extruded: dark offset layer behind striped front --> <rect x="104" y="86" width="168" height="24" rx="4" fill="#E8490B" opacity="0.35"/> <g> <rect x="100" y="82" width="24" height="20" fill="#FF641F"/> <rect x="124" y="82" width="24" height="20" fill="#FFE9DF"/> <rect x="148" y="82" width="24" height="20" fill="#FF641F"/> <rect x="172" y="82" width="24" height="20" fill="#FFE9DF"/> <rect x="196" y="82" width="24" height="20" fill="#FF641F"/> <rect x="220" y="82" width="24" height="20" fill="#FFE9DF"/> <rect x="244" y="82" width="24" height="20" fill="#FF641F"/> <!-- scalloped bottom edge --> <circle cx="112" cy="102" r="12" fill="#FF641F"/> <circle cx="136" cy="102" r="12" fill="#FFE9DF"/> <circle cx="160" cy="102" r="12" fill="#FF641F"/> <circle cx="184" cy="102" r="12" fill="#FFE9DF"/> <circle cx="208" cy="102" r="12" fill="#FF641F"/> <circle cx="232" cy="102" r="12" fill="#FFE9DF"/> <circle cx="256" cy="102" r="12" fill="#FF641F"/> </g> <rect x="104" y="112" width="160" height="4" fill="#E8490B" opacity="0.12"/> <!-- windows --> <rect x="116" y="122" width="42" height="36" rx="5" fill="#FFE9DF" stroke="#F0D5C8" stroke-width="1.5"/> <rect x="222" y="122" width="42" height="36" rx="5" fill="#FFE9DF" stroke="#F0D5C8" stroke-width="1.5"/> <!-- mini bar chart in left window --> <rect x="124" y="146" width="6" height="8" rx="1" fill="#FF641F"/> <rect x="133" y="140" width="6" height="14" rx="1" fill="#F45116"/> <rect x="142" y="134" width="6" height="20" rx="1" fill="#E8490B"/> <!-- product + shelf in right window --> <circle cx="236" cy="136" r="6" fill="#FF641F"/> <circle cx="252" cy="140" r="3" fill="#FFD8C6"/> <rect x="226" y="148" width="34" height="3" rx="1.5" fill="#F0D5C8"/> <!-- door --> <rect x="170" y="122" width="40" height="52" rx="7" fill="#F45116"/> <rect x="178" y="130" width="24" height="18" rx="3" fill="#FFE9DF" opacity="0.9"/> <circle cx="202" cy="152" r="2.5" fill="#ffffff"/> <!-- ===== FOREGROUND — FLOATING CARDS ===== --> <!-- order card (left, closest layer) --> <ellipse cx="57" cy="147" rx="42" ry="5" fill="#E8490B" opacity="0.12"/> <rect x="14" y="98" width="88" height="46" rx="10" fill="#ffffff" stroke="#F0D5C8" stroke-width="1.5"/> <circle cx="31" cy="113" r="9" fill="#F45116"/> <path d="M27 113 l3 3 l5 -6" stroke="#ffffff" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/> <text x="46" y="111" font-family="Plus Jakarta Sans, sans-serif" font-size="11" font-weight="700" fill="#19191F">${storeLanguage() === "bn" ? "অর্ডার" : "Order"}</text> <text x="46" y="126" font-family="Plus Jakarta Sans, sans-serif" font-size="11" font-weight="700" fill="#E8490B">৳${storeLanguage() === "bn" ? bnDigits("1,250") : "1,250"}</text> <rect x="46" y="133" width="30" height="3" rx="1.5" fill="#FFE9DF"/> <!-- coin with taka (top right, floating) --> <ellipse cx="320" cy="76" rx="26" ry="5" fill="#E8490B" opacity="0.12"/> <circle cx="324" cy="54" r="20" fill="#E8490B"/> <circle cx="318" cy="50" r="20" fill="#FF641F" stroke="#ffffff" stroke-width="3"/> <circle cx="318" cy="50" r="14" fill="none" stroke="#ffffff" stroke-width="1.5" opacity="0.5"/> <text x="318" y="58" text-anchor="middle" font-family="Plus Jakarta Sans, sans-serif" font-size="22" font-weight="800" fill="#ffffff">৳</text> <!-- notification card (right, mid layer) --> <ellipse cx="330" cy="156" rx="32" ry="4.5" fill="#E8490B" opacity="0.12"/> <rect x="298" y="120" width="64" height="34" rx="9" fill="#ffffff" stroke="#F0D5C8" stroke-width="1.5"/> <path d="M309 132 h10 l-1 10 h-8 z" fill="#FF641F"/> <path d="M311 132 a3 3 0 0 1 6 0" stroke="#E8490B" stroke-width="1.5" fill="none"/> <rect x="324" y="132" width="26" height="4" rx="2" fill="#F3D9CC"/> <rect x="324" y="140" width="18" height="4" rx="2" fill="#FFE9DF"/> <circle cx="354" cy="116" r="11" fill="#F45116" stroke="#ffffff" stroke-width="2.5"/> <text x="354" y="120" text-anchor="middle" font-family="Plus Jakarta Sans, sans-serif" font-size="11" font-weight="800" fill="#ffffff">${storeLanguage() === "bn" ? bnDigits("3") : "3"}</text> </svg></div></section>
    <section class="slr-section"><h2>${storeLabel("Choose your store type")}</h2><p class="muted">${storeLabel("Pick the store type that fits how you sell — you choose it in step 2 of registration.")}</p><div class="slr-types" role="group" aria-label="${esc(storeLabel("Choose your store type"))}">${typeCard("Nook Direct Store", "slr-type-icon-orange", storeIcon("#F45116"), "Nook Direct Store", "Own warehouse + fast delivery.")}${typeCard("Marketplace Store", "slr-type-icon-purple", storeIcon("#7046E8"), "Marketplace Store", "Standard — zero listing fee, low commission.")}</div><p class="slr-types-cta"><button class="slr-btn slr-btn-primary" type="button" data-do="seller-landing-register" data-value="">${storeLabel("Register — Open a Store")}</button></p></section>
    <section class="slr-section"><h2>${storeLabel("Start selling in 6 steps")}</h2><ol class="slr-steps"><li class="is-first"><span class="slr-step-num" aria-hidden="true">${t("1", bnDigits(1))}</span><span class="slr-step-text"><strong>${storeLabel("Account")}</strong><span>${storeLabel("Create your seller account")}</span></span></li><li><span class="slr-step-num" aria-hidden="true">${t("2", bnDigits(2))}</span><span class="slr-step-text"><strong>${storeLabel("Store type")}</strong><span>${storeLabel("Store type, name and payout")}</span></span></li><li><span class="slr-step-num" aria-hidden="true">${t("3", bnDigits(3))}</span><span class="slr-step-text"><strong>${storeLabel("Agreement")}</strong><span>${storeLabel("I have read and agree to Nook's Seller Terms")}</span></span></li><li><span class="slr-step-num" aria-hidden="true">${t("4", bnDigits(4))}</span><span class="slr-step-text"><strong>${storeLabel("Store info")}</strong><span>${storeLabel("Store name, slug and city")}</span></span></li><li><span class="slr-step-num" aria-hidden="true">${t("5", bnDigits(5))}</span><span class="slr-step-text"><strong>${storeLabel("Payout & setup")}</strong><span>${storeLabel("Payout method and shipping")}</span></span></li><li><span class="slr-step-num" aria-hidden="true">${t("6", bnDigits(6))}</span><span class="slr-step-text"><strong>${storeLabel("Verification (KYC)")}</strong><span>${storeLabel("Upload your NID and info")}</span></span></li></ol><p class="muted">${storeLabel("Selling to local customers: pick your store type in step 2 — Nook Direct Store for your own warehouse and fast delivery, Marketplace Store for standard selling.")}</p></section>
    <section class="slr-section"><h2>${storeLabel("Why sell on Nook")}</h2><div class="slr-benefits"><article><span class="slr-benefit-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="#F45116" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20.6 13.4 11 3.8A2 2 0 0 0 9.6 3.2H4a1 1 0 0 0-1 1v5.6c0 .5.2 1 .6 1.4l9.6 9.6a2 2 0 0 0 2.8 0l4.6-4.6a2 2 0 0 0 0-2.8Z"/><circle cx="7.5" cy="7.7" r="1.3" fill="#F45116" stroke="none"/></svg></span><h3>${storeLabel("No listing fee")}</h3><p>${storeLabel("List as many products as you like — Nook charges nothing to list.")}</p></article><article><span class="slr-benefit-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="#F45116" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M19 5 5 19"/><circle cx="7" cy="7" r="2.6"/><circle cx="17" cy="17" r="2.6"/></svg></span><h3>${storeLabel("5% fee on completed orders only")}</h3><p>${storeLabel("No annual service fee. The 5% marketplace fee applies to the goods total of completed orders only — shipping excluded.")}</p></article><article><span class="slr-benefit-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="#F45116" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="8" width="17" height="4"/><path d="M5 12v7a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 19v-7"/><path d="M12 8v12.5"/><path d="M12 8s-4.5.3-4.5-2.2C7.5 3.5 10 3 11 4.5 11.7 5.6 12 8 12 8Zm0 0s4.5.3 4.5-2.2C16.5 3.5 14 3 13 4.5 12.3 5.6 12 8 12 8Z"/></svg></span><h3>${storeLabel("Coupons, campaigns and Nook Choice")}</h3><p>${storeLabel("Grow with store coupons, campaigns and Nook Choice for eligible products.")}</p></article><article><span class="slr-benefit-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="#F45116" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3.4"/><path d="M3.5 19.5c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5"/><circle cx="17" cy="9" r="2.6"/><path d="M15.5 14.6c2.6.3 4.4 1.9 4.9 4.9"/></svg></span><h3>${storeLabel("Sell to local customers")}</h3><p>${t("Reach buyers across Bangladesh. Payout requests record as pending — no real money moves yet; once payouts are live, Seller Terms set 1–2 working days via bKash, Nagad or bank transfer.", "সারা বাংলাদেশের ক্রেতাদের কাছে পৌঁছান। পেআউটের অনুরোধ অপেক্ষমাণ হিসেবে রেকর্ড হয় — এখনো কোনো আসল টাকা লেনদেন হয় না; পেআউট চালু হলে বিক্রেতার শর্তাবলি অনুযায়ী বিকাশ, নগদ বা ব্যাংক ট্রান্সফারে ১–২ কর্মদিবস লাগবে।")}</p></article></div></section>
    <section class="slr-banner slr-banner-sell"><div class="slr-banner-copy"><h2>${storeLabel("Start selling now")}</h2><p>${storeLabel("Open your store in six quick steps — verification (KYC) unlocks publishing once approved.")}</p><p><button class="slr-btn slr-btn-primary" type="button" data-do="seller-landing-register" data-value="">${storeLabel("Register — open a store")}</button></p></div><div class="slr-banner-art" aria-hidden="true"><svg viewBox="0 0 260 120" width="100%" height="100%" role="img" aria-label="${esc(storeLabel("Seller dashboard illustration"))}"><rect x="8" y="34" width="86" height="66" rx="5" fill="#fff" stroke="#F3D9CC" stroke-width="1.5"/><rect x="8" y="34" width="86" height="14" rx="5" fill="#F45116"/><rect x="8" y="42" width="86" height="6" fill="#F45116"/><path d="M8 48h86l-5 12H13Z" fill="#FF641F"/><path d="M24 48l-2.6 12h9l2.6-12Zm13 0-2.6 12h9l2.6-12Zm13 0-2.6 12h9l2.6-12Zm13 0-2.6 12h9l2.6-12Zm13 0-2.6 12h9l2.6-12Z" fill="#fff"/><rect x="40" y="66" width="22" height="34" rx="2" fill="#FFE3D4" stroke="#F45116" stroke-width="1.5"/><rect x="112" y="14" width="140" height="92" rx="8" fill="#fff" stroke="#F3D9CC" stroke-width="1.5"/><rect x="124" y="26" width="62" height="8" rx="4" fill="#FFE3D4"/><rect x="124" y="42" width="116" height="6" rx="3" fill="#F8F8F9"/><rect x="124" y="54" width="96" height="6" rx="3" fill="#F8F8F9"/><rect x="124" y="66" width="106" height="6" rx="3" fill="#F8F8F9"/><rect x="124" y="82" width="10" height="14" rx="2" fill="#FFB08A"/><rect x="138" y="76" width="10" height="20" rx="2" fill="#FF641F"/><rect x="152" y="68" width="10" height="28" rx="2" fill="#F45116"/><path d="M196 62l14-12 12-8 14-10" fill="none" stroke="#E8490B" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M236 32h-9l9 9Z" fill="#E8490B"/><path d="M112 104l1.6 4 4 1.6-4 1.6-1.6 4-1.6-4-4-1.6 4-1.6Z" fill="#FF641F"/></svg></div></section>
    <section class="slr-section"><h2>${storeLabel("Seller success stories")}</h2><p class="muted">${storeLabel("No seller success stories have been published yet — stories from Nook sellers will appear here when they are.")}</p><div class="slr-empty"><span class="slr-empty-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="#92929A" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="4.5" width="14" height="16" rx="2"/><path d="M9 4.5V3a1.5 1.5 0 0 1 1.5-1.5h3A1.5 1.5 0 0 1 15 3v1.5"/><path d="M8.5 10h7M8.5 13.5h7M8.5 17h4.5"/></svg></span><p>${storeLabel("Stories will appear here when published.")}</p></div></section>
    <section class="slr-banner slr-banner-shoppers"><span class="slr-shoppers-icon" aria-hidden="true"><svg viewBox="0 0 48 32" width="46" height="32" fill="none" stroke="#F45116" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="14" cy="9" r="5"/><path d="M4 29c.8-5.4 4.6-8.5 10-8.5s9.2 3.1 10 8.5"/><circle cx="35" cy="11" r="4"/><path d="M28 21.5c2.8.6 5 2.4 5.7 5.5M38 21.5c3 .6 5.2 2.6 5.8 5.5"/></svg></span><div class="slr-banner-copy"><h2>${storeLabel("Shoppers are waiting to visit your store")}</h2><p>${storeLabel("Open your store in six quick steps.")}</p></div><p class="slr-shoppers-cta"><button class="slr-btn slr-btn-primary" type="button" data-do="seller-landing-register" data-value="">${storeLabel("Start selling now")}</button></p></section></div>`;
  }
  /* Role not known yet (loadMe() is resolving it in the background):
     show a neutral loading state, NEVER the full Seller Center shell —
     the shell's store comes from a baseStores[0] fallback and would
     present another store as if it were yours. */
  if (gate === "unknown") {
    /* D5-01: paint the shell's shape (sidebar groups + heading +
       metric/row placeholders) while the role resolves, so loading
       never reads as a blank/broken page. Skeleton only — no store
       name, counts or links are shown before the gate resolves. */
    const skelNav = groups.map(([gtitle, tabs]) => `<nav aria-hidden="true"><p>${storeLabel(gtitle)}</p>${tabs.map(() => `<span class="seller-skel-bar seller-skel-nav"></span>`).join("")}</nav>`).join("");
    const skelCards = Array.from({ length: 4 }, () => `<article class="surface metric"><span class="seller-skel-bar" style="width:60%"></span><span class="seller-skel-bar seller-skel-value"></span><span class="seller-skel-bar" style="width:45%"></span></article>`).join("");
    const skelRows = Array.from({ length: 4 }, () => `<div class="seller-skel-row"><span class="seller-skel-bar seller-skel-thumb"></span><span class="seller-skel-bar" style="width:34%"></span><span class="seller-skel-bar" style="width:18%"></span><span class="seller-skel-bar" style="width:12%"></span></div>`).join("");
    return `<div class="seller-layout" id="seller-gate-loading" aria-busy="true"><aside class="seller-sidebar" aria-hidden="true"><div class="seller-brand-wrap"><span class="seller-wordmark">nook<span>.</span></span><small class="seller-center-label">${storeLabel("Seller Center")}</small><div class="seller-brand seller-brand-pending"><span class="seller-avatar"></span><div><span class="seller-brand-bar seller-brand-name"></span><span class="seller-brand-bar seller-brand-sub"></span></div></div></div><div class="seller-nav-groups">${skelNav}</div></aside><section class="seller-content"><div class="seller-topbar"><span class="seller-topbar-title">${storeLabel("Seller Center")}</span></div><div class="suite-heading seller-heading"><div><h1>${storeLabel("Seller Center")}</h1><p class="muted" role="status">${storeLabel("Checking your account…")}</p></div></div><div class="metric-grid seller-kpis seller-skel" aria-hidden="true">${skelCards}</div><section class="surface pad" aria-hidden="true"><div class="seller-skel">${skelRows}</div></section></section></div>`;
  }
  const tab = params.get("tab");
  /* Loop 44 FE-3 (E4 P3-3): tab=SETTINGS silently rendered Overview and
     tab=bogus-xyz did too, with no notice. Case variants now open the
     real tab; a genuinely unknown tab falls back to Overview WITH a
     visible notice naming what was asked for. */
  const current = Object.hasOwn(labels, tab) ? tab
    : tab && Object.hasOwn(labels, tab.toLowerCase()) ? tab.toLowerCase() : "overview";
  const bogusTab = tab && current === "overview" && tab.toLowerCase() !== "overview" ? tab.slice(0, 60) : "";
  armSellerAnchor(current);
  void refreshSellerTab(current);
  void refreshSellerStore();
  void refreshKyc();
  const query = params.get("adminq")?.slice(0, 120).trim();
  const title = query ? "Search Seller Center" : labels[current];
  const store = activeStore();
  const storeExtras = readStoreExtras();
  const welcome = read("seller-welcome", false);
  /* F100 L3 W2: the welcome line must not claim verification is needed
     while the KYC status is still unknown — kycStatus() defaults unknown
     to "pending", so an approved seller was told "complete verification
     to publish products" on the first paint. The one-time flag is
     consumed only once the line can be worded truthfully; refreshKyc()
     repaints when the status lands, so a slow KYC still gets its one
     correct showing instead of a false claim. */
  const welcomeText = !welcome
    ? ""
    : kycApproved()
      ? storeLabel("Welcome to Nook! Your store is live.")
      : cachedKyc()
        ? storeLabel("Welcome to Nook! Your store is open — complete verification to publish products.")
        : "";
  if (welcome && welcomeText) {
    /* Pin the greeting to this tab: the flag is consumed on the first
       paint, but tab-data repaints seconds later re-render the page —
       without the pin the line flashed for <1s and was gone (measured
       2026-12-01: visible at 0.6s, gone by 1.1s). Leaving the tab clears
       the pin for good, so the greeting shows exactly once, on one tab. */
    write("seller-welcome", false);
    welcomeTab = current;
    welcomeLine = welcomeText;
  } else if (welcomeTab && welcomeTab !== current) {
    welcomeTab = null;
    welcomeLine = "";
  }
  const showWelcome = welcomeText || (welcomeTab === current ? welcomeLine : "");
  const owned = [...registeredStores()].filter(Boolean);
  const unread = apiCache().notificationsUnreadCount ?? (cachedNotifications() ?? []).filter((n) => !n.read).length; /* Loop 20 P3: true unread count from GET /notifications/unread-count when known; the loaded page's rows are only the fallback (the feed is paged at 100). */
  const ratingText = storeRatingText(store);
  const followersText = followersLabel(storeFollowCount(store));
  /* Wave 1 (D1 §4): dark sidebar + seller topbar shell. Route B hides
     the buyer header/footer only while .seller-layout renders
     (suite.css body:has(.seller-layout)); landing/register/storefront
     never render it and keep buyer chrome. All 38 tabs/routes/actions
     below are the pre-existing ones — icons, count pill, wordmark,
     topbar search/store chip and the mobile drawer are presentation. */
  const headingTitle = query ? title : current === "overview" ? "Overview Dashboard" : labels[current];
  /* Wave 3 (D4 §2 / D5 §2): factual per-tab subtitle replaces the
     generic line on Wave-3 tabs; store name stays in sidebar/topbar.
     Wave 1/2 tabs keep their existing subtitle untouched. */
  const W3_SUBTITLES = {
    finances: t("Completed-order earnings, pending orders, and payout requests.", "সম্পন্ন অর্ডারের আয়, অপেক্ষমাণ অর্ডার ও পেআউটের অনুরোধ।"),
    payments: t("Where Nook sends your payouts, and the marketplace fee.", "Nook যেখানে আপনার পেআউট পাঠায়, আর মার্কেটপ্লেস ফি।"),
    analytics: t("Gross placed sales and product performance, Asia/Dhaka days.", "মোট দেওয়া বিক্রি ও পণ্যের পারফরম্যান্স, এশিয়া/ঢাকা দিন অনুযায়ী।"),
    performance: t("Seller health signals and recent buyer feedback.", "বিক্রেতার স্বাস্থ্য সংকেত ও সাম্প্রতিক ক্রেতা মতামত।"),
    promotions: t("Coupons and store promotions.", "কুপন ও দোকানের প্রমোশন।"),
    discounts: t("Store and product coupons honoured at checkout.", "চেকআউটে গ্রহণযোগ্য দোকান ও পণ্যের কুপন।"),
    campaigns: t("Nook sale events and product nominations.", "Nook সেল ইভেন্ট ও পণ্য মনোনয়ন।"),
    marketing: t("Featured-listing campaigns saved in this browser.", "এই ব্রাউজারে সংরক্ষিত ফিচার্ড লিস্টিং ক্যাম্পেইন।"),
    affiliate: t("Affiliate programme and partnerships.", "অ্যাফিলিয়েট প্রোগ্রাম ও অংশীদারিত্ব।"),
    messages: t("Buyer messages for your store.", "আপনার দোকানের জন্য ক্রেতাদের বার্তা।"),
    customers: t("Buyers from your orders, grouped by order count.", "আপনার অর্ডার থেকে ক্রেতারা, অর্ডারের সংখ্যা অনুযায়ী ভাগ করা।"),
    reviews: t("Latest buyer reviews of this store.", "এই দোকান সম্পর্কে ক্রেতাদের সর্বশেষ রিভিউ।"),
    qa: t("Questions buyers asked about your products.", "আপনার পণ্য সম্পর্কে ক্রেতাদের প্রশ্ন।"),
    "store-profile": t("Your public store identity and storefront extras.", "আপনার প্রকাশ্য দোকানের পরিচয় ও স্টোরফ্রন্টের অতিরিক্ত বিষয়।"),
    verification: t("Seller verification (KYC) status and documents.", "বিক্রেতা যাচাইকরণের (KYC) অবস্থা ও নথি।"),
    "store-categories": t("Seller-defined product groupings for your storefront.", "আপনার স্টোরফ্রন্টের জন্য নিজের তৈরি পণ্যের গ্রুপ।"),
    collections: t("Product collections for your store.", "আপনার দোকানের পণ্য কালেকশন।"),
    content: t("Store content and pages.", "দোকানের কনটেন্ট ও পৃষ্ঠা।"),
    markets: t("Markets your store sells in.", "আপনার দোকান যেসব মার্কেটে বিক্রি করে।"),
    staff: t("Team roles and permissions for this store.", "এই দোকানের টিমের ভূমিকা ও অনুমতি।"),
    domains: t("Your store address and custom domains.", "আপনার দোকানের ঠিকানা ও কাস্টম ডোমেইন।"),
    settings: t("Store, notification, and account settings.", "দোকান, বিজ্ঞপ্তি ও অ্যাকাউন্ট সেটিংস।"),
    "online-store": t("Your online store channel.", "আপনার অনলাইন দোকান চ্যানেল।"),
    pos: t("Point of sale for in-person selling.", "সরাসরি বিক্রির জন্য পয়েন্ট অব সেল।"),
    b2b: t("Wholesale and business-to-business selling.", "পাইকারি ও ব্যবসায়িক বিক্রি।"),
    apps: t("Apps connected to your store.", "আপনার দোকানের সঙ্গে যুক্ত অ্যাপ।"),
    guides: t("Seller guides, policies, and support.", "বিক্রেতা গাইড, নীতি ও সহায়তা।"),
    "ds-centre": t("Dropshipping product research from the live catalogue.", "লাইভ ক্যাটালগ থেকে ড্রপশিপিং পণ্য গবেষণা।"),
    developer: t("Reference for Nook's seller APIs.", "Nook-এর বিক্রেতা API-এর তথ্যসূত্র।"),
  };
  const headingSub = !query && current === "overview"
    ? storeLabel("Here's what's happening with your store today.")
    : !query && W3_SUBTITLES[current]
      ? esc(W3_SUBTITLES[current])
      : `${store.pending ? "" : esc(store.name) + " · "}${storeLabel("Manage your store.")}`;
  const brandHtml = store.pending
    ? `<div class="seller-brand seller-brand-pending" aria-busy="true"><span class="seller-avatar"></span><div><span class="seller-brand-bar seller-brand-name"></span><span class="seller-brand-bar seller-brand-sub"></span></div></div>`
    : `<div class="seller-brand"><span class="seller-avatar" ${storeExtras.logo ? `style="background-image:url('${esc(storeExtras.logo)}');background-size:cover;color:transparent"` : ""}>${esc(store.initial ?? storeInitials(store.name))}</span><div><strong>${esc(store.name)}</strong><small>${esc(storeLabel(store.type ?? "Marketplace Store"))} · ${ratingText} · ${followersText}</small><small><a href="${url("store", { id: store.id })}">${storeLabel("View storefront")} ↗</a>${owned.length > 1 ? ` · <a href="${storeLabel("#")}" data-do="seller-switch-store" data-value="">${storeLabel("Switch store")}</a>` : ""}</small></div></div>`;
  const navHtml = groups.map(([gtitle, tabs]) => `<nav aria-label="${esc(storeLabel(gtitle))}"><p>${storeLabel(gtitle)}</p>${tabs.map(([id, name]) => `<a class="seller-nav-item" href="${route(id)}" title="${esc(storeLabel(name))}" aria-current="${id === current ? "page" : "false"}">${navIcon(id)}<span class="seller-nav-label">${storeLabel(name)}</span>${id === "messages" && inboxThreads().some((t) => t.unread) ? `<span class="seller-nav-dot" aria-hidden="true"></span><span class="sr-only">${storeLabel("unread")}</span>` : ""}${id === "notifications" && unread ? `<span class="seller-nav-count">${displayNumber(unread)}</span><span class="sr-only">${storeLabel("unread")}</span>` : ""}</a>`).join("")}</nav>`).join("");
  const storeChip = store.pending ? "" : `<a class="seller-store-chip" href="${url("store", { id: store.id })}" title="${esc(store.name)}"><span class="seller-avatar seller-avatar-mini" ${storeExtras.logo ? `style="background-image:url('${esc(storeExtras.logo)}');background-size:cover;color:transparent"` : ""}>${esc(store.initial ?? storeInitials(store.name))}</span><span>${esc(store.name)}</span></a>`;
  return `<div class="seller-layout"><aside class="seller-sidebar" aria-label="${storeLabel("Seller Center navigation")}"><div class="seller-brand-wrap"><a class="seller-wordmark" href="/" aria-label="${esc(storeLabel("Nook Market home"))}">nook<span>.</span></a><small class="seller-center-label">${storeLabel("Seller Center")}</small>${brandHtml}</div><div class="seller-nav-groups" id="seller-nav-groups">${navHtml}</div><div class="seller-side-help"><strong>${storeLabel("Need help?")}</strong><a href="${route("guides")}">${storeLabel("Seller guides & policies")} →</a></div><p class="seller-side-foot"><a href="${url("seller-register")}">+ ${storeLabel("Open a store")}</a></p></aside><div class="seller-scrim" aria-hidden="true" onclick="var l=this.closest('.seller-layout');l.classList.remove('seller-nav-open');var t=l.querySelector('.seller-nav-toggle');if(t)t.setAttribute('aria-expanded','false')"></div><section class="seller-content"><div class="seller-topbar"><button type="button" class="seller-nav-toggle" aria-expanded="false" aria-controls="seller-nav-groups" aria-label="${esc(storeLabel("Menu"))}" onclick="var l=this.closest('.seller-layout');var o=l.classList.toggle('seller-nav-open');this.setAttribute('aria-expanded',o?'true':'false')">${menuIcon}</button><span class="seller-topbar-title">${storeLabel("Seller Center")}</span><form class="seller-filters seller-search seller-search-hook" action="/commerce.html" role="search" aria-label="${storeLabel("Seller Center search")}"><input type="hidden" name="view" value="seller"><label class="sr-only" for="seller-adminq">${storeLabel("Search Seller Center")}</label><input id="seller-adminq" type="search" name="adminq" value="${esc(query || (params.get("q") ?? "").slice(0, 120))}" placeholder="${storeLabel("Products, orders, messages, coupons or payouts")}" maxlength="120" required><button class="solid seller-search-btn" type="submit" aria-label="${esc(storeLabel("Search workspace"))}">${sellerIcon(`<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>`)}<span class="seller-search-btn-text">${storeLabel("Search workspace")}</span></button></form><div class="seller-topbar-actions"><a class="seller-icon-btn" href="${route("notifications")}" aria-label="${esc(storeLabel("Notifications"))}${unread ? ` (${displayNumber(unread)} ${esc(storeLabel("unread"))})` : ""}">${bellIcon}${unread ? `<span class="seller-nav-count">${displayNumber(unread)}</span>` : ""}</a>${storeChip}<a class="quiet seller-marketplace-link" href="/">${storeLabel("View marketplace")} ↗</a></div></div><div class="suite-heading seller-heading"><div><h1>${storeLabel(headingTitle)}</h1><p>${headingSub}</p></div></div>${showWelcome ? `<p class="seller-welcome">${showWelcome}</p>` : ""}${kycBannerHTML()}${bogusTab && !query ? `<p class="seller-w3-note" role="status"><span>${t(`“${esc(bogusTab)}” is not a Seller Center section — showing Overview instead.`, `“${esc(bogusTab)}” বিক্রেতা কেন্দ্রের কোনো বিভাগ নয় — বদলে ওভারভিউ দেখানো হচ্ছে।`)}</span></p>` : ""}${query ? adminSearch(query) : content(current, params)}</section></div>`;
}

/* Loop 5 G2: Seller Center search — products are searched on the
   SERVER (GET /seller/products?search=, Loop 4 F2), not over the one
   loaded 20-row page. Tokens are ANDed by intersecting per-token
   server results, so "red dress" still means both words. Navigation /
   orders / coupons / transactions stay local (small sets, already
   fully cached). */
let adminSearchState = { query: "", products: null, total: null, loading: false, error: "" };
async function loadAdminSearchProducts(query) {
  if (adminSearchState.loading || adminSearchState.query === query) return;
  adminSearchState = { query, products: null, total: null, loading: true, error: "" };
  const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean).slice(0, 3);
  try {
    const pages = await Promise.all(tokens.map((t) =>
      api(`${SELLER_API}/products?search=${encodeURIComponent(t)}&per_page=100`, { auth: true }).catch(() => null)));
    let found = null;
    for (const page of pages) {
      const items = (page?.items ?? []).map(mapApiProduct);
      found = found === null ? items : found.filter((p) => items.some((x) => x.id === p.id));
    }
    adminSearchState = { query, products: found ?? [], total: (found ?? []).length, loading: false, error: "" };
  } catch (err) {
    adminSearchState = { query, products: [], total: 0, loading: false, error: apiErrMessage(err) };
  }
  repaintSeller();
}
/* Loop 44 FE-3 (E4 P2-3/P3-2): cold search had no orders/coupons cache
   (only the tab you visited loaded them), so an NK number or coupon
   code found nothing. Fetch both once (60s freshness) into dedicated
   cache keys — never clobbering the Orders tab's filtered page. */
let adminSearchDataAt = 0;
let adminSearchDataLoading = false;
function ensureAdminSearchData() {
  if (adminSearchDataLoading || Date.now() - adminSearchDataAt < 60000) return;
  adminSearchDataLoading = true;
  Promise.all([
    api(`${SELLER_API}/orders?page=1&per_page=100`, { auth: true }).catch(() => null),
    api(`${SELLER_API}/coupons`, { auth: true }).catch(() => null),
  ]).then(([orders, coupons]) => {
    const patch = {};
    if (orders) patch.searchOrders = orders?.items ?? orders ?? [];
    if (coupons) patch.coupons = coupons ?? [];
    if (Object.keys(patch).length) saveApiCache(patch);
    adminSearchDataAt = Date.now();
  }).finally(() => { adminSearchDataLoading = false; repaintSeller(); });
}
/* Synonyms sellers actually type (EN+BN) per tab — search used to match
   tab labels only, so featured/flash/vacation/password/category and
   পেআউট/কুপন found nothing. */
const SEARCH_SYNONYMS = {
  marketing: "featured flash campaign ad বিজ্ঞাপন ফিচার্ড ক্যাম্পেইন",
  campaigns: "flash featured sale nomination ফ্ল্যাশ সেল",
  promotions: "flash sale featured discount bundle ফ্ল্যাশ ছাড়",
  discounts: "coupon coupons code কুপন কোড",
  finances: "payout payouts withdraw withdrawal earnings পেআউট উত্তোলন আয়",
  payments: "payout bkash nagad bank পেআউট বিকাশ নগদ",
  settings: "password vacation tax vat tin invoice security পাসওয়ার্ড ছুটি কর ভ্যাট চালান",
  "store-categories": "category categories বিভাগ ক্যাটাগরি",
  "store-profile": "featured announcement headline banner logo category ফিচার্ড ঘোষণা বিভাগ",
  products: "category listing stock পণ্য বিভাগ",
  orders: "order nk অর্ডার",
  customers: "buyer customer ক্রেতা",
  verification: "kyc nid trade licence যাচাই",
  shipping: "courier delivery template কুরিয়ার ডেলিভারি",
};
function adminSearch(query) {
  ensureAdminSearchData();
  const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (adminSearchState.query !== query && !adminSearchState.loading) void loadAdminSearchProducts(query);
  const searched = adminSearchState.query === query;
  const productRows = (searched ? adminSearchState.products ?? [] : [])
    .slice(0, 20)
    .map((entry) => ["Product", entry.name, entry.draft ? route("products") : url("product", { id: entry.id }), entry.id]);
  const searchOrders = (apiCache().searchOrders ?? []).map(mapApiOrder);
  const orderSource = searchOrders.length ? searchOrders : allOrders();
  const rows = [
    ...Object.entries(labels).map(([id, name]) => ["Navigation", name, route(id), (SEARCH_SYNONYMS[id] ?? "") + " " + storeLabel(name)]),
    /* Loop 43 FE-3 (E4 P3-3): tax/invoice settings do not exist —
       searching for them must land on the honest absence note in
       Settings, not on zero results. Loop 44: deep-link to the
       section itself, and give vacation/password/featured/flash/
       category the same treatment. */
    ["Settings", t("Tax & invoices — not available yet", "কর ও চালান — এখনো উপলব্ধ নয়"), route("settings") + "#tax", "tax vat tin invoice কর ভ্যাট চালান"],
    ["Settings", t("Vacation mode", "ছুটির মোড"), route("settings") + "#vacation", "vacation holiday break ছুটি বিরতি"],
    ["Settings", t("Password & security", "পাসওয়ার্ড ও নিরাপত্তা"), route("settings") + "#security", "password security login পাসওয়ার্ড নিরাপত্তা"],
    ["Store profile", t("Featured products", "ফিচার্ড পণ্য"), route("store-profile") + "#featured", "featured ফিচার্ড"],
    ["Campaigns", t("Flash deals & campaigns", "ফ্ল্যাশ ডিল ও ক্যাম্পেইন"), route("campaigns"), "flash featured ফ্ল্যাশ ফিচার্ড"],
    ["Store categories", t("Store categories", "দোকান বিভাগ"), route("store-categories"), "category categories বিভাগ ক্যাটাগরি"],
    ...productRows,
    /* Loop 44 FE-3 (E4 P2-3): index the visible NK number (and buyer/
       city), display it instead of the raw UUID, and link with q=NK-…
       so the Orders search box shows what was searched. The UUID stays
       in the hint so a pasted id still matches. */
    ...orderSource.map((order) => ["Order", (order.number ?? order.id) + " · " + (order.buyer ?? storeLabel("Buyer")), url("seller", { tab: "orders", q: order.number ?? order.id }), [order.number, order.id, order.buyer, order.city, order.status].filter(Boolean).join(" ")]),
    ...cachedCoupons().map((d) => ["Coupon", String(d.f0 ?? ""), route("discounts", { q: String(d.f0 ?? "") }), [d.f0, d.scope, "coupon কুপন"].filter(Boolean).join(" ")]),
    ...(cachedFinances()?.per_order ?? []).map((p) => ["Transaction", p.order_number + " · " + t("net", "নিট") + " " + cash(p.net), route("finances")]),
  ].filter(([type, name, , hint]) => {
    if (type === "Product") return true; /* already matched server-side */
    const text = [type, name, hint].join(" ").toLowerCase();
    return tokens.every((token) => text.includes(token));
  });
  const productNote = !searched
    ? ""
    : adminSearchState.loading
      ? `<p class="muted">${storeLabel("Searching products across the whole store…")}</p>`
      : adminSearchState.error
        ? `<p class="muted">${storeLabel("Product search failed")}: ${esc(adminSearchState.error)} ${storeLabel("— navigation, orders, coupons and transactions below are still searched.")}</p>`
        : `<p class="muted">${displayNumber(adminSearchState.total)} ${adminSearchState.total === 1 ? storeLabel("product in the whole store matches") : storeLabel("products in the whole store match")} “${esc(query)}”${adminSearchState.total > 20 ? ` ${storeLabel("— showing the first 20")}` : ""}.</p>`;
  return `<section class="surface pad"><div class="small-heading"><h2>${t(`Results for “${esc(query)}”`, `“${esc(query)}”-এর ফলাফল`)}</h2><span>${resultCount(rows.length)}</span></div>${productNote}${
    rows.length
      ? table(["Type", "Result"], rows.slice(0, 30).map(([type, name, path]) => [esc(storeLabel(type)), `<a href="${path}">${esc(storeLabel(name))} ↗</a>`]))
      : `<p class='muted'>${t("No matches. Try a product name, an order number (NK-…), a coupon code, or a seller section.", "কোনো মিল নেই। পণ্যের নাম, অর্ডার নম্বর (NK-…), কুপন কোড বা বিক্রেতা বিভাগ দিয়ে চেষ্টা করুন।")}</p>`
  }${rows.length > 30 ? `<p class='muted'>${storeLabel("Showing the first 30 matches.")}</p>` : ""}</section>`;
}

/* ---------- registration focus + input preservation (Loop 22 Y2 P1/P2) ----------
   suite.js boot() paints the page twice — once at once, once after the
   paginated catalogue lands (~800–950 ms) — and loadMe() repaints again
   when /auth/me resolves. Each paint rebuilds #suite-main from the saved
   draft, so anything typed but not yet submitted was silently wiped and
   any focus set on the rebuilt node was lost with it. The snapshot
   (inside sellerRegisterPage) and this retry loop fix both halves without
   touching the once-only loadMe guards (meValidated/meLoading) and
   without adding any new repaint: the snapshot is read at render time
   from the DOM the paint is about to replace, and the loop only ever
   calls .focus() — never a repaint — and only while nothing else holds
   focus (activeElement is BODY), so it can never steal focus the user
   moved elsewhere. The loop runs at most 5 s from the last render that
   armed it, then stops. */
let registerFocusTarget = null;
let registerFocusTimer = null;
let registerFocusDeadline = 0;
function armRegisterFocus(fieldName) {
  if (!fieldName) return;
  registerFocusTarget = fieldName;
  registerFocusDeadline = Date.now() + 5000;
  if (registerFocusTimer) return;
  const tick = () => {
    registerFocusTimer = null;
    const input = document.querySelector(`.seller-register input[name="${registerFocusTarget}"]`);
    if (!input || Date.now() > registerFocusDeadline) { registerFocusTarget = null; return; }
    const ae = document.activeElement;
    if (ae === input) { /* focus held on the live node — keep watching until the deadline in case a late repaint swaps it */ }
    else if (ae === document.body || ae === null) input.focus();
    else { registerFocusTarget = null; return; } /* user focused something else — stop */
    registerFocusTimer = setTimeout(tick, 120);
  };
  registerFocusTimer = setTimeout(tick, 0);
}

/* ---------- registration (6 steps incl. KYC, SELLER-SPEC §3 + KYC contract §6.1) ---------- */
/* Step 1 country → city: rebuild the city options for the new country
   immediately; keep the chosen city when it is still valid, otherwise
   fall back to the new country's first city. The live-form snapshot in
   sellerRegisterPage picks the rebuilt value up, so a repaint never
   loses the choice. */
window.nookRegisterCountry = (select) => {
  const form = select?.closest("form");
  const citySel = form?.querySelector('select[name="city"]');
  if (!citySel) return;
  const prev = citySel.value;
  const list = citiesForCountry(select.value);
  const next = list.includes(prev) ? prev : list[0];
  citySel.innerHTML = list.map((c) => `<option value="${esc(c)}" ${c === next ? "selected" : ""}>${esc(storeLabel(c))}</option>`).join("");
  citySel.value = next;
};

/* Step-4 slug auto-fill (2026-12-06 full scan W09; Council L4 SFE3
   P2): the slug field's placeholder promises "auto from name" — derive
   it live from the store name (lowercase, spaces→hyphens, invalid
   chars stripped, via slugify) on every keystroke, while the slug is
   still auto-generated. A Bangla-only name regenerates the slugify()
   fallback (store-xxxxxx — the same fallback the submit flow generates
   for such names); clearing the name clears the slug. Only while the
   slug is empty or still holds the last auto value: a manually typed
   slug (marked touched, or surviving a repaint as a draft value
   different from the last auto value) is never overwritten. */
window.nookSlugFromName = (nameInput) => {
  const form = nameInput?.closest("form");
  const slugInput = form?.querySelector('input[name="slug"]');
  if (!slugInput) return;
  /* Council L4 SFE3 P2 (stale slug, carried since L2): the old early
     return on a name with no Latin letters froze the slug at the last
     Latin value — renaming to a Bangla-only name, or clearing the name,
     left the old slug standing. A hand-edited slug stays frozen
     (checked first, so it survives even a cleared name); anything
     still auto-generated follows the name on every keystroke. */
  if (slugInput.value !== "" && (slugInput.dataset.touched || slugInput.value !== lastAutoSlug)) return;
  const name = nameInput.value;
  if (!name.trim()) {
    slugInput.value = "";
    delete slugInput.dataset.touched;
    lastAutoSlug = "";
    return;
  }
  /* Bangla-only name: slugify() falls back to a random store-xxxxxx.
     Keep the one already generated while the name stays non-Latin so
     the field doesn't flicker through a new random value per keystroke;
     it regenerates once on the transition into a non-Latin name. */
  let auto;
  if (!/[a-z0-9]/i.test(name) && /^store-[a-z0-9]+$/.test(lastAutoSlug)) auto = lastAutoSlug;
  else auto = slugify(name);
  slugInput.value = auto;
  delete slugInput.dataset.touched;
  lastAutoSlug = auto;
};

/* ---------- category enrollment tag picker (seller-register step 2, 2026-12-06) ----------
   Replaces the long checkbox list: a search box filters the pre-listed
   departments live; clicking a tag adds it as a selected chip (× removes
   it). NO count limit (user decision 2026-12-06 — was 3, then 8, then
   none; the backend cap was removed the same day — no limit now).
   State lives in hidden inputs named catplan_<key> = "on" — the exact
   keys the draft flow already persists (localStorage + server draft
   POST), so submit/back/repaint all keep working unchanged. The search
   box has no name, so it never leaks into the draft or the live-form
   snapshot; hidden inputs ARE snapshotted, so a repaint mid-typing
   keeps the chips. Council L1: the query text is kept too — the
   snapshot in sellerRegisterPage() saves it into catpickQuery (module
   state, survives repaints) and the fieldset below re-renders filtered
   on it, so the ~950 ms catalogue repaint / departments merge no
   longer wipes a query typed in the first second. */
let catpickQuery = "";
/* Council L1: same retry-until-it-sticks focus restore as
   armRegisterFocus, but for the nameless search box — a repaint that
   swaps the live node must not drop the caret mid-typing. Restores
   the caret to the end of the preserved query. */
let catpickFocusArmed = false;
let catpickFocusDeadline = 0;
function armCatpickFocus() {
  catpickFocusArmed = true;
  catpickFocusDeadline = Date.now() + 5000;
  const tick = () => {
    if (!catpickFocusArmed || Date.now() > catpickFocusDeadline) { catpickFocusArmed = false; return; }
    const input = document.querySelector(".seller-register [data-catpick-search]");
    if (!input) { catpickFocusArmed = false; return; }
    const ae = document.activeElement;
    if (ae === input) { /* held — keep watching until the deadline in case a late repaint swaps it */ }
    else if (ae === document.body || ae === null) { input.focus(); try { const v = input.value; input.setSelectionRange(v.length, v.length); } catch { /* ignore */ } }
    else { catpickFocusArmed = false; return; }
    setTimeout(tick, 120);
  };
  setTimeout(tick, 0);
}
const catpickDept = (key) => {
  const di = departments.findIndex(([k]) => k === key);
  return di < 0 ? null : { key, label: departments[di][1], di };
};
const catpickChipHTML = (key) => {
  const d = catpickDept(key);
  if (!d) return "";
  const label = departmentLabel(d.label, d.di);
  return `<span class="catpick-chip"><span>${esc(label)}</span><button type="button" class="catpick-chip-x" data-catpick-key="${esc(key)}" onclick="window.nookCatpickRemove(this)" aria-label="${esc(storeLabel("Remove"))} ${esc(label)}">×</button></span>`;
};
const catpickTagHTML = (key) => {
  const d = catpickDept(key);
  if (!d) return "";
  return `<button type="button" class="catpick-tag" data-catpick-key="${esc(key)}" onclick="window.nookCatpickAdd(this)">${esc(departmentLabel(d.label, d.di))}</button>`;
};
/* Available tags for a query: departments not already selected, matched
   case-insensitively against the English label AND the Bengali label
   (so typing English works in BN mode and vice versa). */
const catpickMatches = (selected, query) => {
  const q = (query ?? "").trim().toLowerCase();
  return departments.filter(([k, l], di) => {
    if (selected.has(k)) return false;
    if (!q) return false; /* D5-03: no 46-tag wall before typing */
    return l.toLowerCase().includes(q) || departmentLabel(l, di).toLowerCase().includes(q);
  }).map(([k]) => k);
};
const renderCatpickTags = (box, query) => {
  const tagsEl = box.querySelector("[data-catpick-tags]");
  const emptyEl = box.querySelector("[data-catpick-empty]");
  if (!tagsEl) return;
  const selected = new Set([...box.querySelectorAll("[data-catpick-hidden] input")].map((i) => i.name.replace(/^catplan_/, "")));
  const keys = catpickMatches(selected, query);
  tagsEl.innerHTML = keys.map(catpickTagHTML).join("");
  if (emptyEl) emptyEl.hidden = keys.length > 0 || !(query ?? "").trim();
};
window.nookCatpickSearch = (input) => {
  const box = input?.closest("[data-catpick]");
  if (input) catpickQuery = input.value; /* Council L1: keep the module copy in sync so a repaint re-renders on the same query */
  if (box) renderCatpickTags(box, input.value);
};
const syncCatpickSelected = (box) => {
  const row = box.querySelector("[data-catpick-selected]");
  if (row) row.hidden = !box.querySelector("[data-catpick-chips]")?.children.length;
};
window.nookCatpickAdd = (btn) => {
  const box = btn?.closest("[data-catpick]");
  const key = btn?.dataset?.catpickKey;
  if (!box || !key || !catpickDept(key)) return;
  const hidden = box.querySelector("[data-catpick-hidden]");
  if (!hidden || hidden.querySelector(`input[name="catplan_${key}"]`)) return; /* already added */
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = `catplan_${key}`;
  input.value = "on";
  hidden.appendChild(input);
  box.querySelector("[data-catpick-chips]")?.insertAdjacentHTML("beforeend", catpickChipHTML(key));
  syncCatpickSelected(box);
  renderCatpickTags(box, box.querySelector("[data-catpick-search]")?.value ?? "");
};
window.nookCatpickRemove = (btn) => {
  const box = btn?.closest("[data-catpick]");
  const key = btn?.dataset?.catpickKey;
  if (!box || !key) return;
  box.querySelector(`[data-catpick-hidden] input[name="catplan_${key}"]`)?.remove();
  btn.closest(".catpick-chip")?.remove();
  syncCatpickSelected(box);
  renderCatpickTags(box, box.querySelector("[data-catpick-search]")?.value ?? "");
};
const catpickSelectedKeys = (draft) => departments.filter(([k]) => (draft["catplan_" + k] ?? "") === "on").map(([k]) => k);
const catpickFieldsetHTML = (draft) => {
  const selected = new Set(catpickSelectedKeys(draft));
  return `<fieldset><legend>${storeLabel("Category enrollment — departments you plan to sell in")}</legend>` +
    `<p class="muted">${storeLabel("Search and tap a category to add it. They are saved with your store on registration.")}</p>` +
    `<div class="catpick" data-catpick>` +
    `<input type="search" data-catpick-search placeholder="${esc(storeLabel("Search categories…"))}" value="${esc(catpickQuery)}" oninput="window.nookCatpickSearch(this)" autocomplete="off" aria-label="${esc(storeLabel("Search categories…"))}">` +
    `<div class="catpick-selected" data-catpick-selected${selected.size ? "" : " hidden"}><span class="catpick-selected-label">${storeLabel("Selected")}</span><span class="catpick-chips" data-catpick-chips>${[...selected].map(catpickChipHTML).join("")}</span></div>` +
    `<div class="catpick-tags" data-catpick-tags>${catpickMatches(selected, catpickQuery).map(catpickTagHTML).join("")}</div>` +
    `<p class="muted catpick-empty" data-catpick-empty hidden>${storeLabel("No categories found")}</p>` +
    `<span data-catpick-hidden>${[...selected].map((k) => `<input type="hidden" name="catplan_${k}" value="on">`).join("")}</span>` +
    `</div></fieldset>`;
};

export function sellerRegisterPage(params) {
  /* Council L37 FE-3 (E4 P3-1): truncate fractional steps (2.5/5.9)
     before clamping — a non-integer matched no step===1..5 branch
     and fell through to step 6 with no pill active. */
  const step = Math.min(6, Math.max(1, Math.trunc(Number(params.get("step") || 1) || 1)));
  /* Step 6 needs the registered store/me in cache to enable its uploads —
     kick off the loads on a fresh page load (repaint when they land). */
  /* T1 (Loop 17 P1): step 6 used to kick off loadMe() + the store/KYC
     refreshes on EVERY paint, unconditionally. With no token that fed
     the loadMe -> repaintSeller -> sellerRegisterPage recursion (see
     loadMe's no-token branch). Only resolve the role once, and only
     refresh store/KYC when a session exists at all. */
  if (step === 6) {
    if (!meValidated && !meLoading) void loadMe();
    if (getToken()) {
      void refreshSellerStore();
      void refreshKyc();
    }
  }
  /* Loop 21 merge fixup: steps 1–5 also need the role resolved on a
     cold load, or the signed-in-buyer notice below never renders —
     nothing here called loadMe() except step 6, so meRole stayed
     null (unknown) and the notice stayed empty on a direct load.
     Same once-only guard as step 6 (no token → no call, so the
     no-token repaint path never runs here). */
  if (step !== 6 && getToken() && !meValidated && !meLoading) void loadMe();
  /* Loop 22 Y2 P1: snapshot whatever the user has typed into the live
     register form BEFORE this render replaces it — the render below is
     built from the saved draft, which only updates on submit, so without
     this snapshot a repaint inside the first ~950 ms (catalogue landing)
     wiped in-flight typing. The snapshot is render-only: it is merged
     into the `draft` object used to build this paint's HTML and is never
     written to localStorage or the server (passwords stay out of any
     persisted draft — scrubDraft strips them on save, as before). Only
     the form for THIS step counts: a stale form from a step navigation
     must not leak values into the new step. */
  const liveForm = document.querySelector('.seller-register form[data-form="seller-register"]');
  const liveStep = liveForm ? Number(liveForm.querySelector('input[name="step"]')?.value || 0) : 0;
  const liveSnapshot = {};
  let liveFocusName = null;
  /* Council L1: the category search box has no name, so the loop above
     skips it — snapshot its query (and whether it held focus) here so
     a repaint / departments merge re-renders the picker filtered on
     the same query instead of wiping it. */
  let liveCatpickFocus = false;
  const liveCatpickSearch = liveForm?.querySelector("[data-catpick-search]");
  if (liveCatpickSearch) {
    catpickQuery = liveCatpickSearch.value;
    if (document.activeElement === liveCatpickSearch) liveCatpickFocus = true;
  }
  if (liveForm && liveStep === step) {
    const ae = document.activeElement;
    if (ae && ae.name && liveForm.contains(ae)) liveFocusName = ae.name;
    for (const el of liveForm.elements) {
      if (!el.name || el.name === "step" || el.disabled || el.type === "file") continue;
      if (el.type === "checkbox") liveSnapshot[el.name] = el.checked ? "on" : "";
      else if (el.type === "radio") { if (el.checked) liveSnapshot[el.name] = el.value; }
      else liveSnapshot[el.name] = el.value;
    }
  }
  /* Draft: the server copy (GET /seller/register/draft, keyed by email
     + the secret draft token — backend phase, F-01) is
     the base, the local draft is the working copy on top of it, and the
     live-form snapshot above is the newest of all (see P1 note). */
  const serverDraft = apiCache().registerDraft?.data ?? {};
  const localDraft = read("seller-register-draft", {});
  /* FX1 (W12-02): drafts written before this fix may still carry a
     plaintext password — strip it from the stored copy now so it
     never sits in localStorage again. The live-form snapshot (typed
     in this page view, never persisted) still supplies the password
     field below, so in-flight typing survives repaints. */
  if ("password" in localDraft || "passwordConfirm" in localDraft) {
    delete localDraft.password;
    delete localDraft.passwordConfirm;
    write("seller-register-draft", localDraft);
  }
  const draft = { ...serverDraft, ...localDraft, ...liveSnapshot };
  /* F100 L3 W2: pre-fix BN drafts stored translated radio values
     ("ব্যক্তি" / "ব্যবসা" / "দুটোই" / "ব্যাংক ট্রান্সফার") that no literal
     comparison matches — map them back so a BN seller mid-registration
     keeps their choices. Post-fix drafts already carry literals. */
  if (draft.sellerType === "ব্যক্তি") draft.sellerType = "Individual";
  if (draft.sellerType === "ব্যবসা") draft.sellerType = "Business";
  if (draft.brandType === "দুটোই") draft.brandType = "Both";
  if (draft.payoutMethod === "ব্যাংক ট্রান্সফার") draft.payoutMethod = "Bank transfer";
  if (draft.email) void loadRegisterDraft(draft.email);
  /* Loop 21 P0 (Loop 22 Y2 P2: retry loop): returning to step 1 from the
     already-registered dialog focuses the (cleared) email field — the
     flag is consumed here so a later page load doesn't refocus, but the
     focus itself is re-applied by armRegisterFocus() until it sticks on
     the live node: the old one-shot setTimeout(0) focus landed, then the
     late catalogue repaint replaced the focused node and focus fell back
     to BODY. A focus the user was already holding when a repaint hit is
     restored the same way (liveFocusName). */
  const focusEmail = read("seller-register-focus-email", false);
  if (focusEmail) write("seller-register-focus-email", false);
  /* 2026-12-09: step-5 guard sends the seller back to the exact
     incomplete step and names the field to fix — focus it on arrival. */
  const focusField = read("seller-register-focus-field", "");
  if (focusField) write("seller-register-focus-field", "");
  if (liveFocusName) armRegisterFocus(liveFocusName);
  else if (focusField) armRegisterFocus(focusField);
  else if (focusEmail) armRegisterFocus("email");
  if (liveCatpickFocus) armCatpickFocus();
  /* Council L1: a repaint rebuilds the form below and wipes the
     DOM-only field-error lines — re-apply any pending errors for this
     step after the paint lands (no focus, no toast on re-apply). */
  if (registerErrorsPending?.step === step) setTimeout(reapplyRegisterFieldErrors, 0);
  /* Loop 21 P0: a signed-in buyer is told up front that opening a
     store needs a different email — the register call would 409 on
     their own email at step 5, and there is no buyer→seller
     conversion endpoint. */
  const signedInBuyerNote = meRole === "buyer" && apiCache().me?.email
    ? `<p class="seller-welcome">${storeLabel("You’re signed in as")} <strong>${esc(apiCache().me.email)}</strong> ${storeLabel("— a buyer account. Opening a store creates a new account, so use a different email below: an email that already has an account can’t open a store.")}</p>`
    : "";
  const steps = ["Account", "Store type", "Agreement", "Store info", "Payout & setup", "Verification (KYC)"];
  const pill = `<div class="seller-steps" role="list">${steps.map((s, i) => `<span role="listitem" class="${i + 1 === step ? "on" : i + 1 < step ? "done" : ""}">${t(`${i + 1}. `, `${bnDigits(i + 1)}. `)}${storeLabel(s)}</span>`).join("")}</div>`;
  /* Back submits the current step's form with intent=back (formNoValidate,
     so empty required fields don't block it) — the submit handler saves
     the draft before navigating, so typed data is never lost. */
  const back = step > 1 ? `<button type="button" class="quiet" onclick="var f=this.closest('section').querySelector('form');var b=document.createElement('button');b.type='submit';b.name='intent';b.value='back';b.formNoValidate=true;b.style.display='none';f.append(b);b.click()">${storeLabel("← Back")}</button>` : "";
  let body = "";
  if (step === 1) body = `<form class="suite-form" data-form="seller-register" novalidate><input type="hidden" name="step" value="1">
    ${signedInBuyerNote}
    <label>${storeLabel("Country")}<select name="country" autocomplete="country-name" onchange="window.nookRegisterCountry(this)">${["Bangladesh", "India", "Pakistan", "Nepal", "Sri Lanka", "United Kingdom", "United States", "United Arab Emirates", "Other"].map((c) => `<option value="${c}" ${c === (draft.country ?? "Bangladesh") ? "selected" : ""}>${storeLabel(c)}</option>`).join("")}</select><small class="muted">${storeLabel("Country cannot be changed after registration. It is saved with your store on registration.")}</small></label>
    <label>${storeLabel("City")}<select name="city" autocomplete="address-level2">${registerCityOptions(draft.country ?? "Bangladesh", draft.city)}</select></label>
    <label>${storeLabel("Full name")}<input name="name" autocomplete="name" required minlength="3" maxlength="80" value="${esc(draft.name ?? "")}"></label>
    <label>${storeLabel("Email")}<input name="email" type="email" autocomplete="email" required maxlength="120" value="${esc(draft.email ?? "")}"><small class="muted">${storeLabel("No verification email is sent yet — email service coming. Your email is checked for format only.")}</small></label>
    <label>${storeLabel("Phone (BD mobile)")}<input name="phone" type="tel" autocomplete="tel" required maxlength="11" placeholder="01XXXXXXXXX" value="${esc(draft.phone ?? "")}"></label>
    <label>${storeLabel("Password")}<input name="password" type="password" autocomplete="new-password" required minlength="8" maxlength="80" value="${esc(draft.password ?? "")}"><small class="muted">${storeLabel("At least 8 characters. Your password is only sent when you finish step 5 — never in a saved draft.")}</small></label>
    <label>${storeLabel("Confirm password")}<input name="passwordConfirm" type="password" autocomplete="new-password" required minlength="8" maxlength="80" value="${esc(draft.passwordConfirm ?? "")}"><small class="muted">${storeLabel("Must match the password above.")}</small></label>
    <fieldset><legend>${storeLabel("Seller type")}</legend><label class="facet-check"><input type="radio" name="sellerType" value="Individual" ${draft.sellerType !== "Business" ? "checked" : ""} onclick="document.getElementById('biz-fields').style.display='none'"> ${storeLabel("Individual")}</label><label class="facet-check"><input type="radio" name="sellerType" value="Business" ${draft.sellerType === "Business" ? "checked" : ""} onclick="document.getElementById('biz-fields').style.display=''"> ${storeLabel("Business")}</label></fieldset>
    <fieldset id="biz-fields" style="display:${draft.sellerType === "Business" ? "" : "none"}"><legend>${storeLabel("Business details (business sellers only)")}</legend>
    <p class="muted">${storeLabel("Business details are saved with your store on registration.")}</p>
    <label>${storeLabel("Company name")}<input name="companyName" autocomplete="organization" maxlength="120" value="${esc(draft.companyName ?? "")}"></label>
    <label>${storeLabel("Registration address")}<input name="companyAddress" autocomplete="street-address" maxlength="200" value="${esc(draft.companyAddress ?? "")}"></label>
    <label>${storeLabel("Tax number")}<input name="taxNumber" autocomplete="off" maxlength="40" value="${esc(draft.taxNumber ?? "")}"></label>
    <label>${storeLabel("Legal representative — full name")}<input name="repName" autocomplete="name" maxlength="80" value="${esc(draft.repName ?? "")}"></label>
    <label>${storeLabel("Legal representative — ID / passport number")}<input name="repId" autocomplete="off" maxlength="40" value="${esc(draft.repId ?? "")}"></label>
    <label class="facet-check"><input type="checkbox" name="brandAuth" ${draft.brandAuth ? "checked" : ""}> ${storeLabel("I sell other brands and have brand authorisation for them")}</label></fieldset>
    <div class="seller-form-actions">${back}<button class="solid">${storeLabel("Continue →")}</button></div></form>`;
  else if (step === 2) body = `<form class="suite-form" data-form="seller-register" novalidate><input type="hidden" name="step" value="2">
    <label class="seller-type-card" style="display:flex;gap:10px;align-items:flex-start;padding:10px 12px"><input type="radio" name="storeType" value="Nook Direct Store" ${draft.storeType !== "Marketplace Store" ? "checked" : ""}><span><strong>${storeLabel("Nook Direct Store")}</strong><span class="muted">${storeLabel("Own warehouse + fast delivery.")}</span></span></label>
    <label class="seller-type-card" style="display:flex;gap:10px;align-items:flex-start;padding:10px 12px"><input type="radio" name="storeType" value="Marketplace Store" ${draft.storeType === "Marketplace Store" ? "checked" : ""}><span><strong>${storeLabel("Marketplace Store")}</strong><span class="muted">${storeLabel("Standard — zero listing fee, low commission.")}</span></span></label>
    <p class="muted">${storeLabel("Pick carefully — the wrong type may need a fresh application.")}</p>
    <fieldset><legend>${storeLabel("What will you sell?")}</legend><label class="facet-check"><input type="radio" name="brandType" value="Own brand" ${draft.brandType !== "Other brands" && draft.brandType !== "Both" ? "checked" : ""}> ${storeLabel("My own brand")}</label><label class="facet-check"><input type="radio" name="brandType" value="Other brands" ${draft.brandType === "Other brands" ? "checked" : ""}> ${storeLabel("Other brands (brand authorisation needed)")}</label><label class="facet-check"><input type="radio" name="brandType" value="Both" ${draft.brandType === "Both" ? "checked" : ""}> ${storeLabel("Both")}</label></fieldset>
    ${catpickFieldsetHTML(draft)}
    <p class="muted">${storeLabel("Nook charges no annual service fee — only the 5% marketplace fee on completed orders.")}</p>
    <div class="seller-form-actions">${back}<button class="solid">${storeLabel("Continue →")}</button></div></form>`;
  else if (step === 3) body = `<form class="suite-form" data-form="seller-register" novalidate><input type="hidden" name="step" value="3">
    <div class="seller-terms"><h2 class="seller-register-subhead">${storeLabel("Seller Terms — summary")}</h2><ul><li><strong>${storeLabel("Fees:")}</strong> ${storeLabel("5% marketplace fee on the goods total of completed orders (shipping excluded). No listing fee.")}</li><li><strong>${storeLabel("Verification:")}</strong> ${storeLabel("KYC verification is required before your listings can be published.")}</li><li><strong>${storeLabel("Disputes:")}</strong> ${storeLabel("a buyer dispute starts a 5-day seller-response clock — no reply by then escalates the dispute to Nook mediation.")}</li><li><strong>${storeLabel("Returns:")}</strong> ${storeLabel("15-day returns for general issues (90 days for non-receipt); refund to the original payment method within 3–20 working days.")}</li><li><strong>${storeLabel("Prohibited items:")}</strong> ${storeLabel("no counterfeit, unsafe, or illegal goods.")}</li><li><strong>${storeLabel("Payouts:")}</strong> ${t("bKash, Nagad, or bank transfer, normally 1–2 working days once payouts are live; for now a request records as pending and no real money moves.", "বিকাশ, নগদ বা ব্যাংক ট্রান্সফার, পেআউট চালু হলে সাধারণত ১–২ কর্মদিবসে; আপাতত অনুরোধ অপেক্ষমাণ হিসেবে রেকর্ড হয় এবং কোনো আসল টাকা লেনদেন হয় না।")}</li></ul><p><a href="/seller-terms.html">${storeLabel("Read the full Seller Terms ↗")}</a></p></div>
    <label class="facet-check"><input type="checkbox" name="agreed" ${draft.agreed ? "checked" : ""}> ${storeLabel("I have read and agree to Nook's Seller Terms")}</label>
    <div class="seller-form-actions">${back}<button class="solid">${storeLabel("Continue →")}</button></div></form>`;
  else if (step === 4) body = `<form class="suite-form" data-form="seller-register" novalidate><input type="hidden" name="step" value="4">
    <label>${storeLabel("Store name")}<input name="storeName" required minlength="3" maxlength="40" value="${esc(draft.storeName ?? "")}" oninput="window.nookSlugFromName(this)"></label>
    <label>${storeLabel("Store URL slug")}<input name="slug" maxlength="40" placeholder="${esc(t("auto from name", "নাম থেকে স্বয়ংক্রিয়"))}" value="${esc(draft.slug ?? "")}" oninput="this.dataset.touched='1'"><small class="muted">${storeLabel("Lowercase letters, numbers and hyphens only.")} ${storeLabel("Your store URL stays the same after registration — changing your store name later won't change it.")}</small></label>
    <label>${storeLabel("Main department")}<select name="department">${departments.map(([k, l], di) => `<option value="${k}" ${k === (draft.department ?? departments[0][0]) ? "selected" : ""}>${esc(departmentLabel(l, di))}</option>`).join("")}</select></label>
    <label>${storeLabel("City")}<select name="city">${step4Cities(draft.city).map((c) => `<option value="${c}" ${c === draft.city ? "selected" : ""}>${storeLabel(c)}</option>`).join("")}</select></label>
    <label>${storeLabel("Short description")}<textarea name="description" rows="3" maxlength="200">${esc(draft.description ?? "")}</textarea></label>
    <p class="muted">${storeLabel("Your store certificate / trade license is uploaded in the next step — Verification (KYC).")}</p>
    <div class="seller-form-actions">${back}<button class="solid">${storeLabel("Continue →")}</button></div></form>`;
  else if (step === 5) {
    const templates = shippingTemplates();
    body = `<form class="suite-form" data-form="seller-register" novalidate><input type="hidden" name="step" value="5">
    <fieldset><legend>${storeLabel("Payout method")}</legend>
    <label class="facet-check"><input type="radio" name="payoutMethod" value="bKash" ${draft.payoutMethod !== "Nagad" && draft.payoutMethod !== "Bank transfer" ? "checked" : ""} onclick="document.getElementById('payout-mobile').style.display='';document.getElementById('payout-bank').style.display='none'"> bKash</label>
    <label class="facet-check"><input type="radio" name="payoutMethod" value="Nagad" ${draft.payoutMethod === "Nagad" ? "checked" : ""} onclick="document.getElementById('payout-mobile').style.display='';document.getElementById('payout-bank').style.display='none'"> Nagad</label>
    <label class="facet-check"><input type="radio" name="payoutMethod" value="Bank transfer" ${draft.payoutMethod === "Bank transfer" ? "checked" : ""} onclick="document.getElementById('payout-mobile').style.display='none';document.getElementById('payout-bank').style.display=''"> ${storeLabel("Bank transfer")}</label></fieldset>
    <div class="payout-group" id="payout-mobile" style="display:${draft.payoutMethod === "Bank transfer" ? "none" : ""}"><label>${storeLabel("Mobile number (bKash / Nagad)")}<input name="payoutMobile" type="tel" autocomplete="tel" maxlength="11" placeholder="01XXXXXXXXX" value="${esc(draft.payoutMobile ?? "")}"><small class="muted">${storeLabel("Required when the payout method is bKash or Nagad.")}</small></label></div>
    <div class="payout-group" id="payout-bank" style="display:${draft.payoutMethod === "Bank transfer" ? "" : "none"}"><label>${storeLabel("Bank name")}<input name="bankName" autocomplete="organization" maxlength="80" value="${esc(draft.bankName ?? "")}"></label>
    <label>${storeLabel("Account name")}<input name="accountName" autocomplete="name" maxlength="80" value="${esc(draft.accountName ?? "")}"></label>
    <label>${storeLabel("Account number")}<input name="accountNumber" autocomplete="off" maxlength="17" value="${esc(draft.accountNumber ?? "")}"><small class="muted">${storeLabel("Required for bank transfer payout — 10–17 digits.")}</small></label></div>
    <p class="muted">${storeLabel("Payouts are not live yet — requesting a payout records a pending request, no real money moves.")}</p>
    <label>${t("Account password", "অ্যাকাউন্টের পাসওয়ার্ড")}<input name="password" type="password" required minlength="8" maxlength="80" autocomplete="new-password"><small class="muted">${t("Re-enter the password from step 1 to open your store — for your security it is never saved in a draft.", "দোকান খুলতে ধাপ ১-এর পাসওয়ার্ডটি আবার দিন — নিরাপত্তার জন্য এটি খসড়ায় সংরক্ষণ করা হয় না।")}</small></label>
    <h2 class="seller-register-subhead">${storeLabel("Shop setup checklist")}</h2>
    <label class="facet-check"><input type="checkbox" name="firstCoupon" ${draft.firstCoupon ? "checked" : ""}> ${storeLabel("Create my first store coupon (WELCOME10 — 10% off, min ৳1,000)")}</label>
    <label class="facet-check"><input type="checkbox" name="choiceOn" ${draft.choiceOn ? "checked" : ""}> ${storeLabel("Turn on Nook Choice for eligible products")}</label>
    ${templates.length === 1 ? `<p class="muted">${storeLabel("Shipping template")}: <strong>${esc(storeLabel(templates[0].name))}</strong></p><input type="hidden" name="shippingTemplate" value="${esc(templates[0].id)}">` : `<label>${storeLabel("Shipping template")}<select name="shippingTemplate">${templates.length ? templates.map((t) => `<option value="${esc(t.id)}" ${t.id === draft.shippingTemplate ? "selected" : ""}>${esc(t.name)}</option>`).join("") : `<option value="" disabled selected>${storeLabel("No shipping templates yet")}</option>`}</select></label>`}
    <div class="seller-form-actions">${back}<button class="solid">${storeLabel("Open my store")}</button></div></form>`;
  } else {
    /* Step 6 — Verification (KYC). The store already exists (step 5
       returned the token); each file uploads on selection via
       window.nookKycUpload, never through the draft system. Skippable:
       "Upload later from Seller Center" just navigates away. */
    void refreshKyc();
    /* Council L41 FE-3 (E4 P3-1): a buyer token + cached `me` used to
       count as "registered", leaving the KYC file inputs live before
       any store existed (a valid file could only fail on auth). Only a
       seller/admin session enables uploads; guest/buyer/unknown stay
       disabled with copy that says why. Cached KYC from another
       account is never shown to a non-seller. */
    const registered = Boolean(getToken() && isSellerRole());
    const checkingAccount = Boolean(getToken() && !registered && meRole !== "buyer" && meRole !== "logged-out");
    const kyc = registered ? cachedKyc() : null;
    const uploadedKinds = new Set((kyc?.documents ?? []).map((d) => d.kind));
    body = `<form class="suite-form" data-form="seller-register" novalidate><input type="hidden" name="step" value="6">
    <h2 class="seller-register-subhead">${storeLabel("Verification (KYC)")}</h2>
    ${registered ? "" : checkingAccount ? `<p class="muted" role="status">${t("Checking your account — document uploads unlock once your store account is confirmed.", "আপনার অ্যাকাউন্ট যাচাই করা হচ্ছে — দোকানের অ্যাকাউন্ট নিশ্চিত হলেই নথি আপলোড খুলবে।")}</p>` : `<p class="muted">${storeLabel("Complete steps 1–5 first — your store is created there, then you verify it here.")} ${t("Document uploads stay disabled until then.", "ততক্ষণ নথি আপলোড বন্ধ থাকবে।")}</p>`}
    ${kyc ? `<p class="muted">${storeLabel("Verification status: ")}<strong>${esc(storeLabel(kycStatusChip(kyc).label))}</strong>${kycMissingKinds(kyc).length ? storeLabel(" — still missing: ") + kycMissingKinds(kyc).map((k) => esc(storeLabel(KYC_KIND_LABEL[k] ?? k))).join(", ") : storeLabel(" — document set complete.")}</p>` : `<div class="kyc-status-note">${kycLoadError ? `<p class="muted" role="alert">${t("We could not load your verification status. This does not mean your documents are missing — please try again.", "আপনার যাচাইকরণের অবস্থা লোড করা যায়নি। এর মানে এই নয় যে আপনার নথি নেই — অনুগ্রহ করে আবার চেষ্টা করুন।")}</p><button class="solid" type="button" data-do="seller-kyc-retry" data-value="">${storeLabel("Try again")}</button>` : `<p class="muted">${registered ? storeLabel("Upload each document below. Uploads start as soon as you pick a file.") : t("Your documents will be uploaded here after steps 1–5 create your store.", "ধাপ ১–৫-এ আপনার দোকান তৈরি হওয়ার পর নথিগুলো এখানে আপলোড করা যাবে।")}</p>`}</div>`}
    <p class="muted">${storeLabel("Images: JPG, PNG or WebP, max 5 MB each. Video: MP4 or WebM, max 50 MB, advised ≤ 60 s. Documents are private — only you (and a Nook reviewer) can open them. No NID number is collected — the card photo is the evidence.")}</p>
    ${KYC_KINDS.map((meta) => {
      const done = uploadedKinds.has(meta.kind);
      const st = kycUploadState[meta.kind];
      return `<div data-kyc-row style="padding:12px 0"><label style="display:flex;flex-wrap:wrap;align-items:center;gap:4px 16px">${esc(storeLabel(meta.label))}${done ? uploadedSuffixLabel() : ""}<input type="file" data-kyc-kind="${meta.kind}" accept="${meta.acceptAttr}" onchange="window.nookKycUpload(this)" ${registered ? "" : `disabled aria-disabled="true" title="${esc(t("Available after steps 1–5", "ধাপ ১–৫-এর পর পাওয়া যাবে"))}"`}><small class="muted">${meta.type === "video" ? storeLabel("MP4 or WebM, max 50 MB, advised ≤ 60 s.") : storeLabel("JPG, PNG or WebP, max 5 MB.")}</small></label><p class="muted" data-kyc-status>${st ? esc(st.state === "error" ? storeLabel("Error — ") + st.message : st.state === "uploading" ? storeLabel("Uploading ") + (st.name ?? "") + "…" : storeLabel("Uploaded — ") + (st.name ?? "")) : done ? storeLabel("Uploaded.") : !registered ? t("Available after steps 1–5.", "ধাপ ১–৫-এর পর পাওয়া যাবে।") : !kyc && kycLoadError ? t("Upload status unknown.", "আপলোডের অবস্থা জানা যায়নি।") : storeLabel("Not uploaded yet.")}</p></div>`;
    }).join("")}
    <div class="seller-form-actions">${back}<button class="solid">${storeLabel("Continue to Seller Center")}</button></div>
    <p class="muted"><button class="quiet" type="button" data-do="seller-kyc-skip" data-value="">${storeLabel("Upload later from Seller Center")}</button> ${storeLabel("— skipping does not block your store; you can finish verification any time from the Verification (KYC) tab.")}</p></form>`;
  }
  return `<div class="seller-register"><div class="suite-heading"><div><h1>${storeLabel("Sell on Nook")}</h1><p>${storeLabel("Open your store in six quick steps.")}</p></div><a class="quiet" href="/">${storeLabel("Back to marketplace ↗")}</a></div>
  ${step === 6 && getToken() ? `<p class="seller-demo-note">${storeLabel("Your store is created now. You can prepare draft listings right away; publishing goes live after verification (KYC) is approved.")} <button class="quiet" type="button" data-do="seller-dismiss-note" data-value="">${storeLabel("Dismiss")}</button></p>` : ""}
  ${draftLostBanner()}
  ${pill}<section class="surface pad seller-step">${body}</section>
  ${step === 1 ? `<details class="surface pad"><summary style="cursor:pointer;font-weight:800;min-height:44px;display:flex;align-items:center">${storeLabel("Start selling in 6 steps")}</summary>${sellerStepsDiagramHTML()}<p class="muted">${storeLabel("Selling to local customers: pick your store type in step 2 — Nook Direct Store for your own warehouse and fast delivery, Marketplace Store for standard selling.")}</p>
  <h2 class="seller-register-subhead">${storeLabel("Seller success stories")}</h2><p class="muted">${storeLabel("No seller success stories have been published yet — stories from Nook sellers will appear here when they are.")}</p></details>` : ""}
  ${step === 4 && draft.storeName ? `<section class="surface pad"><h2>${storeLabel("Review summary")}</h2><dl class="facts seller-w3-facts"><div><dt>${storeLabel("Account")}</dt><dd>${esc(draft.name ?? "")} · ${esc(draft.email ?? "")} · ${esc(draft.phone ?? "")} (${esc(storeLabel(draft.sellerType ?? "Individual"))})</dd></div><div><dt>${storeLabel("Store type")}</dt><dd>${esc(storeLabel(draft.storeType ?? ""))}</dd></div><div><dt>${storeLabel("Store")}</dt><dd>${esc(draft.storeName)} · ${esc((() => { const di = departments.findIndex(([k]) => k === draft.department); return di >= 0 ? departmentLabel(departments[di][1], di) : (draft.department ?? ""); })())} · ${esc(storeLabel(draft.city ?? ""))}</dd></div></dl></section>` : ""}</div>`;
}

/* ---------- overview / dashboard (§5) ---------- */
function stats() {
  const d = cachedDashboard();
  const fin = cachedFinances();
  /* F100 L2 W1: skeleton metric cards while the dashboard loads. */
  if (!d) return sellerSkelMetrics("Loading…");
  /* Wave 1 (D1 §5.2): Total Sales is the GROSS completed total
     (finances.gross_revenue, before the 5% fee) and Revenue the NET
     figure — the old row printed the same net number twice. Until
     finances lands the gross card shows "—", never the net figure
     under a gross label. No trend %/sparkline: these are all-time
     totals and the only series is gross-placed sales (D1 §0.2). */
  const cards = [
    [navIcon("abandoned"), storeLabel("Total Sales"), fin ? cash(fin.gross_revenue) : "—", fin ? storeLabel("Completed orders · before 5% fee") : storeLabel("Loading…")],
    /* Council L1: counts render in Bangla digits in BN mode. */
    [navIcon("orders"), storeLabel("Total Orders"), displayNumber(d.total_orders), storeLabel("All time")],
    [navIcon("finances"), storeLabel("Revenue"), cash(d.revenue), storeLabel("Net revenue · completed orders, after the 5% fee")],
    [clockIcon, storeLabel("Pending orders"), displayNumber(d.pending_orders), storeLabel("Placed + confirmed")],
  ];
  return `<div class="metric-grid seller-kpis">${cards.map(([icon, name, val, note]) => `<article class="surface metric seller-kpi"><span class="seller-kpi-top"><span class="seller-kpi-icon">${icon}</span><span class="seller-kpi-label">${name}</span></span><strong>${val}</strong><small>${note}</small></article>`).join("")}</div>`;
}
/* D5-18: peak + today values as visible text (point titles are
   unreachable on touch); reuses the translated "Today" label. */
const chartValuesHTML = (data, peak) => {
  if (!data.length) return "";
  const peakDay = data.reduce((a, d) => (d.sales > a.sales ? d : a), data[0]);
  const last = data[data.length - 1];
  const day = (d) => t(d.date.slice(5), bnDigits(d.date.slice(5)));
  return `<p class="muted seller-chart-values">${t("Peak", "সর্বোচ্চ")}: ${cash(peak)} (${day(peakDay)}) · ${storeLabel("Today")}: ${cash(last.sales)}</p>`;
};
function trend(days = 30) {
  /* Wave 1 (D1 §5.3): 7/30/90-day line+area chart from the real
     sales_by_day series (gross placed). The cached series must cover
     the window plus its prior window (7/30) or the full 90 — a
     shorter/older cache paints the skeleton until the refetch lands,
     never a truncated chart labelled as the full range. */
  const series = apiCache().overviewAnalytics?.sales_by_day ?? [];
  const need = days <= 30 ? days * 2 : 90;
  const seg = `<span class="seller-seg" role="group" aria-label="${esc(storeLabel("Sales range"))}">${[7, 30, 90].map((n) => `<a href="${route("overview", { days: n })}"${n === days ? ` aria-current="true"` : ""}>${t(`${n}D`, `${bnDigits(n)}দিন`)}</a>`).join("")}</span>`;
  const head = `<div class="small-heading"><h2>${storeLabel("Sales overview")}</h2>${seg}</div>`;
  if (series.length < need) return `<section class="surface pad seller-chart-card">${head}<div class="seller-skel-chart" role="status" aria-busy="true" aria-label="${esc(storeLabel("Loading…"))}"></div><p class="muted">${storeLabel("Loading…")}</p></section>`;
  const data = series.slice(-days);
  const prior = days <= 30 ? series.slice(-days * 2, -days) : [];
  const total = data.reduce((sum, d) => sum + d.sales, 0);
  const priorTotal = prior.reduce((sum, d) => sum + d.sales, 0);
  const peak = Math.max(1, ...data.map((d) => d.sales));
  /* Vs-prior is real only for 7/30 (90's prior window exceeds the API
     cap) and only when the prior window had sales to compare against. */
  let vsLine = "";
  if (days <= 30 && priorTotal > 0) {
    const pct = ((total - priorTotal) / priorTotal) * 100;
    const pctText = t(`${Math.abs(pct).toFixed(1)}%`, `${bnDigits(Math.abs(pct).toFixed(1))}%`);
    vsLine = ` · <span class="${pct >= 0 ? "seller-vs-up" : "seller-vs-down"}">${pct >= 0 ? "↑" : "↓"} ${pctText}</span> ${t(`vs previous ${days} days`, `আগের ${bnDigits(days)} দিনের তুলনায়`)}`;
  } else if (days <= 30 && total > 0) {
    vsLine = ` · ${t(`No sales in the previous ${days} days`, `আগের ${bnDigits(days)} দিনে কোনো বিক্রি হয়নি`)}`;
  }
  const W = 720, H = 240, PL = 8, PR = 8, PT = 16, PB = 12;
  const x = (i) => PL + (data.length > 1 ? (i / (data.length - 1)) * (W - PL - PR) : (W - PL - PR) / 2);
  const y = (v) => PT + (1 - v / peak) * (H - PT - PB);
  const pts = data.map((d, i) => `${x(i).toFixed(1)},${y(d.sales).toFixed(1)}`);
  const line = `M${pts.join(" L")}`;
  const area = `${line} L${x(data.length - 1).toFixed(1)},${H - PB} L${x(0).toFixed(1)},${H - PB} Z`;
  const grid = [0, 1 / 3, 2 / 3, 1].map((f) => `<line x1="${PL}" x2="${W - PR}" y1="${(PT + f * (H - PT - PB)).toFixed(1)}" y2="${(PT + f * (H - PT - PB)).toFixed(1)}" class="seller-chart-grid"/>`).join("");
  const peakIdx = data.reduce((best, d, i) => (d.sales > data[best].sales ? i : best), 0);
  const dots = data.map((d, i) => { const tip = `${t(d.date, bnDigits(d.date))} · ${cash(d.sales)}`; return `<circle cx="${x(i).toFixed(1)}" cy="${y(d.sales).toFixed(1)}" r="12" class="seller-chart-hit" tabindex="0" role="img" aria-label="${esc(tip)}" data-tip="${esc(tip)}"><title>${esc(tip)}</title></circle>`; }).join("");
  /* Council L39 FE-3 (E4 P3-1): overview had no sr data table (analytics
     did) — per-day values were hover-only. Same table shape here;
     Orders column only when every row really carries it. */
  const srOrders = data.every((d) => typeof d.orders === "number");
  const srTable = `<table class="sr-only"><caption>${t(`Daily sales, last ${days} days`, `দৈনিক বিক্রি, গত ${bnDigits(days)} দিন`)}</caption><thead><tr><th scope="col">${storeLabel("Date")}</th><th scope="col">${storeLabel("Sales")}</th>${srOrders ? `<th scope="col">${storeLabel("Orders")}</th>` : ""}</tr></thead><tbody>${data.map((d) => `<tr><td>${t(d.date, bnDigits(d.date))}</td><td>${cash(d.sales)}</td>${srOrders ? `<td>${displayNumber(d.orders)}</td>` : ""}</tr>`).join("")}</tbody></table>`;
  const tickIdx = [...new Set([0, Math.floor((data.length - 1) / 4), Math.floor((data.length - 1) / 2), Math.floor((3 * (data.length - 1)) / 4), data.length - 1])];
  const ticks = tickIdx.map((i) => `<span>${i === data.length - 1 ? storeLabel("Today") : t(data[i].date.slice(5), bnDigits(data[i].date.slice(5)))}</span>`).join("");
  return `<section class="surface pad seller-chart-card">${head}<p class="seller-chart-total"><strong>${storeLabel("Total")} ${cash(total)}</strong><span class="muted">${vsLine}</span></p><div class="seller-chart-wrap"><div class="seller-chart-y" aria-hidden="true"><span>${cash(peak)}</span><span>${cash(Math.round(peak / 2))}</span><span>${cash(0)}</span></div><svg class="seller-chart" viewBox="0 0 ${W} ${H}" role="group" aria-label="${esc(storeLabel("Sales chart"))}, ${t(`last ${days} days`, `গত ${bnDigits(days)} দিন`)}, ${storeLabel("Total")} ${cash(total)}">${grid}<path d="${area}" class="seller-chart-area"/><path d="${line}" class="seller-chart-line"/>${dots}<circle cx="${x(peakIdx).toFixed(1)}" cy="${y(data[peakIdx].sales).toFixed(1)}" r="4" class="seller-chart-dot"/><circle cx="${x(data.length - 1).toFixed(1)}" cy="${y(data[data.length - 1].sales).toFixed(1)}" r="4" class="seller-chart-dot"/></svg></div><div class="seller-chart-x">${ticks}</div>${chartValuesHTML(data, peak)}${srTable}<p class="muted">${storeLabel("Gross placed orders (before fees and refunds).")}</p>${total === 0 ? `<p class="muted">${storeLabel("No sales yet — the chart fills in as orders arrive.")}</p>` : ""}</section>`;
}
function overviewPage(params) {
  const days = overviewDays(params);
  const today = todayStr();
  const analytics = apiCache().overviewAnalytics ?? null;
  const todayRow = analytics?.sales_by_day?.find((d) => d.date === today);
  const todaySales = todayRow?.sales ?? 0;
  const todaysOrders = todayRow?.orders ?? 0;
  const balance = cachedFinances();
  const d = cachedDashboard();
  const awaiting = d?.pending_orders ?? 0;
  const lowStock = d?.low_stock_count ?? 0;
  const openDisputes = cachedDisputes().filter((x) => ["Open", "Waiting on buyer"].includes(x.status)).length;
  /* Wave 1 (D1 §5.6/§5.7): low stock lives in its panel below; the
     slim alert pills keep awaiting-shipment + disputes, and fall back
     to the dashboard low-stock count only if the inventory fetch
     failed (lowStockItems === null) so the warning never vanishes. */
  const lowItems = apiCache().lowStockItems;
  const alerts = [
    awaiting ? [displayNumber(awaiting) + " " + storeLabel(awaiting === 1 ? "order awaiting shipment" : "orders awaiting shipment"), "orders"] : null,
    lowItems === null && lowStock ? [displayNumber(lowStock) + " " + storeLabel(lowStock === 1 ? "product low on stock" : "products low on stock"), "inventory"] : null,
    openDisputes ? [displayNumber(openDisputes) + " " + storeLabel(openDisputes === 1 ? "dispute needs a reply" : "disputes need a reply"), "returns"] : null,
  ].filter(Boolean);
  const topReady = apiCache().overviewTopDays === days && cacheReady("overviewTopAnalytics");
  const top = topReady ? (apiCache().overviewTopAnalytics?.top_products ?? []).slice(0, 3) : [];
  const recent = (d?.recent_orders ?? []).map(mapApiOrder);
  const store = activeStore();
  /* Display stock for a low row: the lowest 1–5 figure among the
     product stock and its variant stocks (a variant-only-low row can
     carry product stock > 5). */
  const lowDisplayStock = (r) => {
    const vals = [r.stock, ...(r.variants ?? []).map((v) => v.stock)].filter((v) => typeof v === "number" && v >= 1 && v <= 5);
    return vals.length ? Math.min(...vals) : r.stock;
  };
  const lowTotal = apiCache().lowStockTotal ?? null;
  const lowPanel = `<section class="surface pad seller-lowstock"><div class="small-heading"><h2>${storeLabel("Low stock alerts")}</h2><a class="seller-tap-link" href="${route("inventory", { filter: "low" })}" aria-label="${esc(t("View all low-stock products", "কম স্টকের সব পণ্য দেখুন"))}">${storeLabel("View all")} →</a></div>${lowItems === undefined ? sellerSkelNotes("Loading…", 3) : lowItems === null ? `<p class="muted">${storeLabel("Loading…")}</p>` : lowItems.length ? lowItems.map((r) => `<p class="seller-low-row"><span title="${esc(r.name)}">${esc(r.name)}</span><span class="suite-badge red">${displayNumber(lowDisplayStock(r))}${t(" left", "টি বাকি")}</span></p>`).join("") + (lowTotal != null && lowTotal > lowItems.length ? `<p class="muted seller-low-showing">${t(`Showing ${displayNumber(lowItems.length)} of ${displayNumber(lowTotal)}`, `মোট ${displayNumber(lowTotal)}টির মধ্যে ${displayNumber(lowItems.length)}টি দেখানো হচ্ছে`)}</p>` : "") : `<p class="muted">${storeLabel("No low-stock products.")}</p>`}</section>`;
  const topPanel = `<section class="surface pad"><div class="small-heading"><h2>${storeLabel("Top products")}</h2><span class="muted seller-panel-sub">${t(`Last ${days} days`, `গত ${bnDigits(days)} দিন`)}</span></div>${!topReady ? sellerSkelNotes("Loading…", 3) : top.length ? top.map((p) => `<p class="seller-top"><span title="${esc(p.name)}">${esc(p.name)}</span><strong>${displayNumber(p.qty ?? 0)} ${storeLabel("sold")} · ${cash(p.revenue ?? 0)}</strong></p>`).join("") : `<p class="muted">${storeLabel("No sales yet.")}</p>`}</section>`;
  const quickActions = `<section class="surface pad seller-quick"><h2>${storeLabel("Quick actions")}</h2><div class="task-links seller-quick-links"><a href="${storeLabel("#")}" data-do="seller-product-edit" data-value="">${plusIcon}<span>${storeLabel("Add product")}</span><span class="seller-quick-chev" aria-hidden="true">›</span></a><a href="${route("orders")}">${navIcon("orders")}<span>${storeLabel("Manage orders")}</span><span class="seller-quick-chev" aria-hidden="true">›</span></a><a href="${route("analytics")}">${navIcon("analytics")}<span>${storeLabel("View sales report")}</span><span class="seller-quick-chev" aria-hidden="true">›</span></a><a href="${route("discounts")}">${navIcon("discounts")}<span>${storeLabel("Create coupon")}</span><span class="seller-quick-chev" aria-hidden="true">›</span></a><a href="${route("messages")}">${navIcon("messages")}<span>${storeLabel("Answer messages")}</span><span class="seller-quick-chev" aria-hidden="true">›</span></a><a href="${route("finances")}">${navIcon("finances")}<span>${storeLabel("View payouts")}</span><span class="seller-quick-chev" aria-hidden="true">›</span></a></div>${store.pending ? "" : `<a class="solid block" href="${url("store", { id: store.id })}">${storeLabel("Go to Store")} →</a>`}</section>`;
  return (alerts.length ? `<div class="seller-alerts">${alerts.map(([text, tab]) => `<a class="seller-alert" href="${route(tab)}">${alertIcon}<span>${esc(text)}</span><span aria-hidden="true">›</span></a>`).join("")}</div>` : "")
    + stats()
    + `<div class="metric-grid seller-kpis-2">${[
      [storeLabel("Today's sales (gross, placed today)"), analytics ? cash(todaySales) : "—", analytics ? storeLabel("Today · Asia/Dhaka") : storeLabel("Loading…")],
      [storeLabel("Today's orders"), analytics ? displayNumber(todaysOrders) : "—", analytics ? storeLabel("Today · Asia/Dhaka") : storeLabel("Loading…")],
      [storeLabel("Available balance (net, completed orders)"), balance ? cash(balance.available_balance) : "—", balance ? storeLabel("Completed orders, after the 5% fee") : storeLabel("Loading…")],
      [storeLabel("Products"), d ? displayNumber(d.total_products) : "—", storeLabel("Active listings")],
    ].map(([name, val, note]) => `<article class="surface metric"><span>${name}</span><strong>${val}</strong><small>${note}</small></article>`).join("")}</div>`
    + `<div class="seller-grid-main">${trend(days)}${quickActions}</div>`
    + `<div class="seller-grid-main"><section class="surface pad seller-recent"><div class="small-heading"><h2>${storeLabel("Recent orders")}</h2><a class="seller-tap-link" href="${route("orders")}" aria-label="${esc(t("View all orders", "সব অর্ডার দেখুন"))}">${storeLabel("View all")} →</a></div>${cacheReady("dashboard") ? ordersTable(recent.slice(0, 5), true) : sellerSkelRows("Loading…", 3)}</section><div class="seller-stack">${lowPanel}${topPanel}</div></div>`;
}
function ordersTable(entries, withBuyer = false) {
  /* Council L3 (S-FE-4): Recent orders is the only caller — its columns
     squeezed into 390px (order numbers wrapped 3–4 lines) while the Orders
     tab scrolled. A 640px floor makes this table scroll the same way:
     540px still wrapped "NK-20261201-0126" to 2 lines (verified live);
     640px gives the order-number column room for one line.
     Wave 1 (D1 §5.5): Customer/Amount/Date columns + status tones
     (placed/confirmed red, shipped/delivered/completed green,
     cancelled grey); Amount right-aligns via .seller-recent-table. */
  const tone = orderTone; /* Wave 2: same D2 §6.3 mapping as Orders */
  return entries.length
    ? table(
        withBuyer ? ["Order", "Customer", "Amount", "Status", "Date", "Action"] : ["Order", "Destination", "Amount", "Status", "Date", "Action"],
        entries.map((x) => [
          esc(x.number ?? x.id),
          withBuyer ? esc(x.buyer ?? storeLabel("Buyer")) + " · " + esc(localCity(x.city)) : esc(localCity(x.city)),
          cash(x.total),
          badge(apiOrderLabel(orderStatus(x)), tone(orderStatus(x))),
          x.createdAt ? fmtDate(x.createdAt) : "—",
          btn("Manage", "seller-order", x.id),
        ]),
        640,
        "seller-recent-table",
        ["", "", "seller-ops-num", "", "seller-ops-date-col", "seller-ops-action"],
      )
    : blank("orders");
}

/* ---------- products (§6) ---------- */
/* Quality from the list row only (the list endpoint carries no description
   or photos): name + stock + active status. A list row can NEVER prove a
   listing is Good — photos/description/specs are invisible here — so the
   row score is capped at Fair and always points at the editor for the
   full score (SE-21: the old proxy called photo-less listings "Good"). */
const rowQuality = (p) => {
  const score = (p.name ? 25 : 0) + (p.stock > 0 ? 15 : 0) + (p.status === "active" ? 10 : 0);
  return { score, label: score >= 50 ? "Fair" : "Needs work", hint: "Row check only — open the listing for the full quality score (photos, description, specs)." };
};
/* Per-listing product extras that the seller API has no field for yet
   (SE-18: SKU codes, weight/dimensions, tiered pricing, MOQ, processing
   time). Saved in this browser only, keyed by product id, and labelled
   as such wherever they are shown — never presented as server state. */
const productExtras = () => read("seller-product-extras", {});
const productExtrasFor = (id) => (id ? productExtras()[id] ?? {} : {});
/* Diagnosis (Loop 5 G2): scores come from the server
   (GET /seller/diagnosis), which scores EVERY product in the store
   from the real listing detail (photos, description, specs,
   variants) with the same thresholds as qualityScore(). The old view
   fetched each detail client-side for the 20 rows of the loaded
   Products page only, so a 725-product store could never surface
   needs-work listings past page 1. */
let diagnosisState = { key: "", data: null, loading: false, error: "" };
async function loadDiagnosis(filter, page) {
  const key = `${filter}|${page}`;
  if (diagnosisState.loading || diagnosisState.key === key) return;
  diagnosisState = { key, data: null, loading: true, error: "" };
  try {
    const data = await api(`${SELLER_API}/diagnosis?filter=${encodeURIComponent(filter)}&page=${page}&per_page=20`, { auth: true });
    diagnosisState = { key, data, loading: false, error: "" };
  } catch (err) {
    diagnosisState = { key, data: null, loading: false, error: apiErrMessage(err) };
  }
  repaintSeller();
}
/* Council Loop 3 (FX3-FE-B, P2): same glyph+label treatment FE-2
   applied in suite-data.js — the bare-text span was stripped by the
   storefront.js no-image sweep (it wipes the text of any
   .product-no-image span without an inline <svg>), so the tile showed
   glyph-only. The inline glyph keeps the sweep off and the
   .img-fallback-label child (suite.css) keeps the words visible. */
const NO_IMAGE_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/></svg>`;
function productThumb(p) {
  const dataUrl = (p.photos ?? []).find((x) => String(x).startsWith("data:"));
  // 2026-11-29 audit: image URLs are seller-controlled — escape them
  // so a `"` cannot break out of the src attribute (stored XSS).
  if (dataUrl) return `<img src="${esc(dataUrl)}" alt="">`;
  /* L4-B P1-2: only a REAL image URL renders an <img>. The old path
  /* L4-B P1-2: only a REAL image URL renders an <img>. The old path
     fell through to `image(p)`, whose fallback is
     `/market-assets/products/<uuid>.webp` — a file that does not
     exist, so every thumbnail 404d. A product with no image gets the
     honest "Image unavailable" placeholder, never a broken image. */
  const url = p.image_path && /^(?:\/|https?:\/\/)/.test(String(p.image_path)) ? p.image_path : null;
  return url ? `<img src="${esc(url)}" alt="" loading="lazy">` : `<span class="product-no-image" role="img" aria-label="${storeLabel("Image unavailable")}">${NO_IMAGE_SVG}<span class="img-fallback-label">${storeLabel("Image unavailable")}</span></span>`;
}
function productsPage(params) {
  /* L4-B P1-3: rows arrive already filtered + sorted + paged from the
     server (refreshSellerTab sends q/cat/status/sort/page to
     GET /seller/products) — no client-side filtering over one loaded
     page any more, or matches past the first page silently vanished. */
  const q = params.get("q") ?? "";
  const cat = params.get("cat") ?? "";
  const status = params.get("status") ?? "";
  const sort = params.get("sort") ?? "newest";
  const rows = sellerListings();
  /* Council L5 (SFE3, E4-P1): render cached rows ONLY when they were
     fetched for these exact URL params. Otherwise the loading skeleton
     shows until the matching fetch lands — the old code painted the
     previous filter's rows (e.g. Jewelry under ?cat=footwear) for as
     long as the new fetch took. The counts chips are whole-store in
     every response, so they may render from any cache. */
  const rowsMatch = (apiCache().productsQuery ?? "") === productsApiQuery(params).toString();
  const pageNum = Math.max(1, Number(params.get("page") ?? apiCache().productsPage ?? 1) || 1);
  const totalPages = apiCache().productsTotalPages ?? 1;
  const total = apiCache().productsTotal ?? null;
  const counts = apiCache().productsCounts ?? null;
  const pageParams = { ...(q ? { q } : {}), ...(cat ? { cat } : {}), ...(status ? { status } : {}), ...(sort && sort !== "newest" ? { sort } : {}) };
  /* Loop 49 FE-3 (E4 P3-8): zero results read "Page 1 of 0" — hide
     the pager, like inventory/orders already do. */
  const pager = total === 0 || totalPages === 0 ? "" : `<nav class="orders-pager"><span>${storeLabel("Page")} ${displayNumber(pageNum)} ${storeLabel("of")} ${displayNumber(totalPages)}${total != null ? ` · ${displayNumber(total)} ${storeLabel(total === 1 ? "product" : "products")}` : ""}</span>${pageNum > 1 ? `<a class="quiet" href="${route("products", { ...pageParams, page: Math.min(pageNum - 1, Math.max(1, totalPages)) })}">${storeLabel("← Prev")}</a>` : ""}${pageNum < totalPages ? `<a class="quiet" href="${route("products", { ...pageParams, page: pageNum + 1 })}">${storeLabel("Next →")}</a>` : ""}</nav>`;
  const sub = params.get("sub") ?? "";
  if (sub === "diagnosis") {
    const filter = ["needs_work", "fair", "good", "all"].includes(params.get("diag") ?? "") ? params.get("diag") : "needs_work";
    const diagPage = Math.max(1, Number(params.get("page") ?? 1) || 1);
    const key = `${filter}|${diagPage}`;
    if (diagnosisState.key !== key && !diagnosisState.loading) void loadDiagnosis(filter, diagPage);
    const data = diagnosisState.key === key ? diagnosisState.data : null;
    const counts = data?.counts ?? null;
    const totalPages = data?.total_pages ?? 1;
    const items = data?.items ?? [];
    const diagParams = { sub: "diagnosis", ...(filter !== "needs_work" ? { diag: filter } : {}) };
    const chip = (label, n) => `<span class="seller-ops-chip is-static">${esc(storeLabel(label))}: <strong>${typeof n === "number" ? displayNumber(n) : n}</strong></span>`;
    const filterLink = (v, l) => `<a href="${route("products", { sub: "diagnosis", ...(v !== "needs_work" ? { diag: v } : {}) })}"${v === filter ? ` aria-current="page"` : ""}>${storeLabel(l)}</a>`;
    const pager = data && (data.total === 0 || totalPages === 0) ? "" : `<nav class="orders-pager"><span>${storeLabel("Page")} ${displayNumber(diagPage)} ${storeLabel("of")} ${displayNumber(totalPages)}${data ? ` · ${displayNumber(data.total)} ${storeLabel(data.total === 1 ? "listing" : "listings")}` : ""}</span>${diagPage > 1 ? `<a class="quiet" href="${route("products", { ...diagParams, page: Math.min(diagPage - 1, Math.max(1, totalPages)) })}">${storeLabel("← Prev")}</a>` : ""}${diagPage < totalPages ? `<a class="quiet" href="${route("products", { ...diagParams, page: diagPage + 1 })}">${storeLabel("Next →")}</a>` : ""}</nav>`;
    /* Loop 9 K2 / Loop 14: honest empty copy per counts (unchanged). */
    const diagnosisEmpty = counts
      ? counts.total === 0
        ? sellerOpsEmpty(storeLabel("You have no listings yet — add your first product to see its diagnosis here."))
        : filter === "needs_work"
          ? sellerOpsEmpty(`${storeLabel("No listings need work right now —")} ${displayNumber(counts.fair)} ${storeLabel("Fair")} ${storeLabel("and")} ${displayNumber(counts.good)} ${storeLabel("Good")}. ${storeLabel("Switch to All to see every listing.")}`)
          : sellerOpsEmpty(`${storeLabel("No")} ${filter === "fair" ? storeLabel("Fair") : filter === "good" ? storeLabel("Good") : ""} ${storeLabel("listings right now. Switch to All to see every listing.")}`)
      : sellerOpsEmpty(storeLabel("No listings in this view right now. Switch to All to see every listing."));
    return `<section class="surface pad seller-ops-card"><div class="seller-ops-head"><div><h2>${storeLabel("Product diagnosis")}</h2><p class="muted">${storeLabel("Listings with missing photos, descriptions, specs or variants — each row names the exact missing field and links to the listing to fix it. Diagnosis covers every product in your store: scores are computed on the server from the real listing detail, not the loaded page.")}</p></div><div class="seller-ops-head-actions"><a class="quiet" href="${route("products")}">${storeLabel("All products")}</a></div></div>
    ${counts ? `<div class="seller-ops-chips">${chip("Needs work", counts.needs_work)}${chip("Fair", counts.fair)}${chip("Good", counts.good)}${chip("Total", counts.total)}</div>` : ""}
    <nav class="seller-ops-subtabs" aria-label="${esc(storeLabel("Product diagnosis"))}">${filterLink("needs_work", "Needs work")}${filterLink("fair", "Fair")}${filterLink("good", "Good")}${filterLink("all", "All")}</nav>
    ${diagnosisState.loading || diagnosisState.key !== key ? sellerSkelRows("Loading diagnosis…") : diagnosisState.error ? `<div class="seller-ops-error" role="alert"><p>${storeLabel("Diagnosis failed:")} ${esc(diagnosisState.error)}</p></div>` : ""}
    ${data ? (diagPage > Math.max(1, totalPages) && (data.total ?? 0) > 0 ? beyondRangeEmpty("products", diagParams, totalPages) : items.length ? table(["Product", "Quality", "Missing", "Fix"], items.map((d) => [`<span class="seller-ops-cell-main" title="${esc(d.name)}">${esc(d.name)}</span>`, badge(`${storeLabel(d.label)} ${displayNumber(d.score)}`, qualityTone(d.label)), esc((d.missing ?? []).join("; ") || storeLabel("Nothing missing")), btn("Fix listing", "seller-product-edit", d.id)]), 0, "diagnosis-table", ["seller-ops-wrap", "", "seller-ops-wrap", "seller-ops-action"]) : diagnosisEmpty) : ""}
    ${pager}</section>`;
  }
  /* Wave 2 (D3 §2): whole-store count chips are real filter links now
     (same status param the select sends; q/cat/sort preserved, page
     reset). Loading state still shows "…" — never wrong numbers. */
  const chipLink = (label, value, n) => {
    const active = status === value;
    const href = route("products", { ...(q ? { q } : {}), ...(cat ? { cat } : {}), ...(value ? { status: value } : {}), ...(sort && sort !== "newest" ? { sort } : {}) });
    return `<a class="seller-ops-chip${active ? " is-active" : ""}" href="${href}"${active ? ` aria-current="page"` : ""}>${esc(storeLabel(label))}: <strong>${typeof n === "number" ? displayNumber(n) : n}</strong></a>`;
  };
  const chipsHtml = counts && !apiCache().productsError
    ? `${chipLink("Active", "active", counts.active)}${chipLink("Draft", "draft", counts.draft)}${chipLink("Low stock", "low", counts.low_stock)}${chipLink("Out of stock", "out", counts.out_of_stock)}`
    : `${chipLink("Active", "active", "…")}${chipLink("Draft", "draft", "…")}${chipLink("Low stock", "low", "…")}${chipLink("Out of stock", "out", "…")} <small class="muted">${storeLabel("Loading counts…")}</small>`;
  const filtered = !!(q || cat || status);
  return `<section class="surface pad seller-ops-card">
  <div class="seller-ops-head"><div><h2>${storeLabel("Products")}</h2><p class="muted">${total != null && !apiCache().productsError ? resultCount(total) : apiCache().productsError ? "" : storeLabel("Loading products…")}${cachedKyc() && !kycApproved() ? ` · ${storeLabel("Publishing needs approved verification (KYC) — until then listings save as Draft. See the Verification (KYC) tab.")}` : ""}</p></div>
  <div class="seller-ops-head-actions"><button class="solid" type="button" data-do="seller-product-edit" data-value="">${storeLabel("Add product")}</button><button class="quiet" type="button" data-do="seller-bulk-upload" data-value="">${storeLabel("Bulk upload")}</button></div></div>
  <div class="seller-ops-chips">${chipsHtml}<a class="seller-ops-chip" href="${route("products", { sub: "diagnosis" })}">${storeLabel("Product diagnosis — needs-work list")} ›</a></div>
  <form class="seller-filters seller-ops-toolbar" action="/commerce.html"><input type="hidden" name="view" value="seller"><input type="hidden" name="tab" value="products">
  <label class="seller-ops-search">${storeLabel("Search")}<input type="search" name="q" value="${esc(params.get("q") ?? "")}" placeholder="${storeLabel("Name or SKU")}" maxlength="120" oninput="window.nookSellerFilterType(this)"></label>
  <label>${storeLabel("Department")}<select name="cat" onchange="this.form.requestSubmit()"><option value="">${storeLabel("All departments")}</option>${departments.map(([k, l], di) => `<option value="${k}" ${k === cat ? "selected" : ""}>${esc(departmentLabel(l, di))}</option>`).join("")}</select></label>
  <label>${storeLabel("Status")}<select name="status" onchange="this.form.requestSubmit()"><option value="">${storeLabel("All")}</option>${[["active", "Active"], ["draft", "Draft"], ["low", "Low stock"], ["out", "Out of stock"]].map(([v, l]) => `<option value="${v}" ${v === status ? "selected" : ""}>${storeLabel(l)}</option>`).join("")}</select></label>
  <label>${storeLabel("Sort")}<select name="sort" onchange="this.form.requestSubmit()">${[["newest", "Newest"], ["price-asc", "Price low → high"], ["price-desc", "Price high → low"], ["bestsellers", "Best sellers"]].map(([v, l]) => `<option value="${v}" ${v === sort ? "selected" : ""}>${storeLabel(l)}</option>`).join("")}</select></label>
  <button class="quiet" type="submit">${storeLabel("Apply")}</button>${filtered ? `<a class="quiet" href="${route("products")}">${storeLabel("Clear")}</a>` : ""}</form>
  <p class="muted seller-ops-hint"><small>${t("Filters apply as you type — or press Enter / Apply.", "টাইপ করলেই ফিল্টার হবে — অথবা এন্টার বা প্রয়োগ করুন চাপুন।")}</small></p>
  <div class="seller-ops-secondary"><span class="muted">${storeLabel("More")}</span><button class="quiet" type="button" data-do="seller-bulk-price" data-value="">${t("Prepare price-change CSV", "দাম বদলের CSV তৈরি করুন")}</button><button class="quiet" type="button" data-do="seller-material-centre" data-value="">${storeLabel("Material Center")}</button><button class="quiet" type="button" data-do="seller-export-products" data-value="">${storeLabel("Export CSV")}</button></div>
  ${sellerOpsError("products")}
  <form class="suite-form" data-form="seller-products-bulk"><input type="hidden" name="action" id="bulk-action" value=""><input type="hidden" name="ids" id="bulk-ids" value="">
  <div class="seller-bulkbar seller-ops-bulkbar"><span class="seller-ops-selected" data-bulk-count="sel" role="status"></span>
  <button class="quiet" type="button" data-do="seller-products-bulk" data-value="publish" data-bulk-for="sel" data-bulk-disable="1" disabled>${storeLabel("Publish selected")}</button>
  <button class="quiet" type="button" data-do="seller-products-bulk" data-value="draft" data-bulk-for="sel" data-bulk-disable="1" disabled>${storeLabel("Move to draft")}</button>
  <button class="quiet seller-ops-danger-btn" type="button" data-do="seller-products-bulk" data-value="delete" data-bulk-for="sel" data-bulk-disable="1" disabled>${storeLabel("Delete selected")}</button></div>
  ${!cacheReady("products") || !rowsMatch ? (apiCache().productsError ? "" : sellerSkelRows("Loading products…")) : rows.length ? table([{ html: `<input type="checkbox" data-select-all="sel" aria-label="${esc(storeLabel("Select all"))}">` }, "Product", "Category", "Price", t("Stock", "স্টক"), "Quality", "Status", "Actions"], rows.map((p) => {
    const qs = rowQuality(p);
    const st = !p.published ? "Draft" : p.stock === 0 ? "Out of stock" : p.stock <= 5 ? "Low stock" : "Active";
    return [`<input type="checkbox" name="sel" value="${esc(p.id)}" aria-label="${t(`Select ${esc(p.name)}`, `${esc(p.name)} নির্বাচন করুন`)}">`,
      `<div class="seller-product">${productThumb(p)}<span class="seller-ops-product-text"><strong title="${esc(p.name)}">${esc(p.name)}</strong><small class="muted">${esc(String(p.id).slice(0, 8).toUpperCase())}</small></span></div>`,
      `<span class="seller-ops-ellipsis" title="${esc(categoryName(p))}">${esc(categoryName(p))}</span>`,
      p.original && p.original > p.price ? `<span class="seller-sale">${cash(p.price)}</span> <s class="muted">${cash(p.original)}</s> <span class="seller-sale">−${displayNumber(Math.round((1 - p.price / p.original) * 100))}%</span>` : cash(p.price),
      `<span class="seller-ops-mob-only muted">${t("Stock", "স্টক")}: </span><span class="${p.stock === 0 ? "seller-ops-stock-out" : p.stock <= 5 && p.published ? "seller-ops-stock-low" : ""}">${displayNumber(p.stock)}</span>`,
      `<span class="suite-badge ${qualityTone(qs.label)}" title="${esc(storeLabel(qs.hint))}">${storeLabel(qs.label)} ${displayNumber(qs.score)}</span>`,
      badge(st, productTone(st)),
      `<span class="seller-ops-row-actions">${btn("Edit", "seller-product-edit", p.id)}${p.published ? `<a class="quiet" href="${url("product", { id: p.id })}" aria-label="${t(`View ${esc(p.name)}`, `${esc(p.name)} দেখুন`)}">${storeLabel("View")}</a>` : ""}${btn("Duplicate", "seller-duplicate", p.id)}${btn("Delete", "seller-delete", p.id, "quiet seller-ops-danger-btn")}</span>`];
  }), 0, "products-table", ["seller-ops-check", "seller-ops-product-col", "seller-ops-cat-col", "seller-ops-num", "seller-ops-num", "seller-ops-quality-col", "", "seller-ops-action"]) : pageNum > Math.max(1, totalPages) && (total ?? 0) > 0 ? beyondRangeEmpty("products", pageParams, totalPages) : sellerOpsEmpty(filtered ? esc(t("No products match these filters.", "এই ফিল্টারে কোনো পণ্য মেলেনি।")) : esc(storeLabel("No products yet.")), filtered ? `<p><a class="quiet" href="${route("products")}">${storeLabel("Clear")}</a></p>` : `<p><button class="solid" type="button" data-do="seller-product-edit" data-value="">${storeLabel("Add your first product")}</button></p>`)}</form>${rowsMatch ? pager : ""}</section>`;
}

/* ---------- inventory (§7) ---------- */
function inventoryPage(params) {
  /* L4-B P1-3: rows arrive already filtered + paged from the server
     (refreshSellerTab sends filter/page to GET /seller/inventory) —
     the old code filtered one loaded page of 100 client-side, so
     most of the store's stock was unreachable. Loop 15 Q3: name/SKU
     search goes to GET /seller/inventory?q= — the pager carries the
     query so paging never drops the search. */
  const filter = ["low", "out"].includes(params.get("filter") ?? "") ? params.get("filter") : "all";
  const query = (params.get("q") ?? "").slice(0, 120);
  const rows = cachedInventory();
  const pageNum = Math.max(1, Number(params.get("page") ?? apiCache().inventoryPage ?? 1) || 1);
  const totalPages = apiCache().inventoryTotalPages ?? 1;
  const total = apiCache().inventoryTotal ?? null;
  const pageParams = { ...(query ? { q: query } : {}), ...(filter !== "all" ? { filter } : {}) };
  /* L41 FE-3: total 0 -> total_pages 0 read "Page 1 of 0"; no pager
     at all when there is nothing to page through. */
  const pager = total === 0 ? "" : `<nav class="orders-pager"><span>${storeLabel("Page")} ${displayNumber(pageNum)} ${storeLabel("of")} ${displayNumber(Math.max(1, totalPages))}${total != null ? ` · ${displayNumber(total)} ${storeLabel(total === 1 ? "product" : "products")}` : ""}</span>${pageNum > 1 ? `<a class="quiet" href="${route("inventory", { ...pageParams, page: Math.min(pageNum - 1, Math.max(1, totalPages)) })}">${storeLabel("← Prev")}</a>` : ""}${pageNum < totalPages ? `<a class="quiet" href="${route("inventory", { ...pageParams, page: pageNum + 1 })}">${storeLabel("Next →")}</a>` : ""}</nav>`;
  /* Wave 2: rows only paint when fetched for these exact params
     (same stamp rule as Products) — a segmented-filter click never
     flashes the previous filter's rows. */
  const invQs = new URLSearchParams();
  if (query.trim()) invQs.set("q", query.trim().slice(0, 100));
  if (filter === "low") invQs.set("low_stock_only", "true");
  if (filter === "out") invQs.set("out_of_stock_only", "true");
  invQs.set("page", String(Math.max(1, Number(params.get("page") ?? 1) || 1)));
  invQs.set("per_page", "20");
  const rowsMatch = (apiCache().inventoryQuery ?? "") === invQs.toString();
  const segLink = (value, label) => `<a href="${route("inventory", { ...(query ? { q: query } : {}), ...(value !== "all" ? { filter: value } : {}) })}"${filter === value ? ` aria-current="page"` : ""}>${storeLabel(label)}</a>`;
  return `<section class="surface pad seller-ops-card">
  <div class="seller-ops-head"><div><h2>${storeLabel("Inventory")}</h2><p class="muted">${total != null && !apiCache().inventoryError ? resultCount(total) : apiCache().inventoryError ? "" : storeLabel("Loading inventory…")} · ${t("Low stock is flagged at 5 units or fewer — that threshold is fixed.", "৫ ইউনিট বা তার কম থাকলে কম মজুদ হিসেবে চিহ্নিত হয় — এই সীমা নির্দিষ্ট।")}</p></div></div>
  <nav class="seller-ops-subtabs" aria-label="${esc(storeLabel("Filter"))}">${segLink("all", "All stock")}${segLink("low", "Low stock")}${segLink("out", "Out of stock")}</nav>
  <form class="seller-filters seller-ops-toolbar" role="search" action="/commerce.html"><input type="hidden" name="view" value="seller"><input type="hidden" name="tab" value="inventory">
  <label class="seller-ops-search">${storeLabel("Search products")}<input type="search" name="q" value="${esc(query)}" placeholder="${storeLabel("Search by product name")}" maxlength="120"></label>
  <label>${storeLabel("Filter")}<select name="filter" onchange="this.form.requestSubmit()"><option value="all">${storeLabel("All stock")}</option><option value="low" ${filter === "low" ? "selected" : ""}>${storeLabel("Low stock")}</option><option value="out" ${filter === "out" ? "selected" : ""}>${storeLabel("Out of stock")}</option></select></label><button class="quiet" type="submit">${storeLabel("Apply")}</button>${query || filter !== "all" ? `<a class="quiet" href="${route("inventory")}">${storeLabel("Clear")}</a>` : ""}</form>
  ${sellerOpsError("inventory")}
  ${!cacheReady("inventory") || !rowsMatch ? (apiCache().inventoryError ? "" : sellerSkelRows("Loading inventory…")) : rows.length ? table(["Product", "SKU", "Available", "Low-stock at", "Status", "Actions"], rows.map((r) => {
    const st = r.stock === 0 ? "Out of stock" : r.low_stock ? "Low stock" : "In stock";
    const variants = (r.variants ?? []).length ? `<small class="muted seller-ops-variant-line" title="${esc(r.variants.map((v) => v.name + " (" + v.stock + ")").join(" · "))}">${r.variants.map((v) => esc(t(v.name, bnDigits(v.name))) + " (" + displayNumber(v.stock) + ")").join(" · ")}</small>` : "";
    /* L42 FE-3 (E4 P2-2): listing total (r.stock) and the variant
       stocks often disagree (278 vs 170 etc.) — never present both
       as one truth. When variants exist their sum is the Available
       figure shown, and a mismatch is flagged with BOTH numbers
       labelled. Display only: no data is rewritten to force a match. */
    const variantSum = (r.variants ?? []).reduce((a, v) => a + (Number(v.stock) || 0), 0);
    const hasVariants = (r.variants ?? []).length > 0;
    const mismatch = hasVariants && variantSum !== r.stock;
    const availableCell = hasVariants
      ? `<span class="seller-ops-mob-only muted">${storeLabel("Available")}: </span><strong class="${variantSum === 0 ? "seller-ops-stock-out" : ""}">${displayNumber(variantSum)}</strong> <small class="muted">${t("(variant total)", "(ভ্যারিয়েন্টের মোট)")}</small>${mismatch ? `<small class="seller-stock-mismatch" role="note">${t(`Listing total ${displayNumber(r.stock)} ≠ variant total ${displayNumber(variantSum)} — these don't match. Adjust changes the listing total only; variant stock is edited in the product.`, `লিস্টিংয়ের মোট ${displayNumber(r.stock)} ≠ ভ্যারিয়েন্টের মোট ${displayNumber(variantSum)} — এগুলো মেলে না। সমন্বয় শুধু লিস্টিংয়ের মোট বদলায়; ভ্যারিয়েন্টের মজুত পণ্য সম্পাদনায় বদলানো হয়।`)}</small>` : ""}`
      : `<span class="seller-ops-mob-only muted">${storeLabel("Available")}: </span><strong class="${st === "Out of stock" ? "seller-ops-stock-out" : st === "Low stock" ? "seller-ops-stock-low" : ""}">${displayNumber(r.stock)}</strong>`;
    return { className: st === "Out of stock" ? "seller-ops-row-out" : st === "Low stock" ? "seller-ops-row-low" : "", cells: [`<div class="seller-product"><span class="seller-ops-product-text"><strong title="${esc(r.name)}">${esc(r.name)}</strong>${variants}</span></div>`,
      `<span class="seller-ops-mob-only muted">${storeLabel("SKU")} </span><span class="seller-ops-sku">${esc(String(r.product_id).slice(0, 8).toUpperCase())}</span>`,
      availableCell,
      `<span class="seller-ops-mob-only muted">${storeLabel("Low-stock at")}: </span>${displayNumber(r.low_stock_threshold)}`,
      badge(st, productTone(st)),
      `<span class="seller-ops-row-actions">${btn("Adjust", "seller-stock", r.product_id)}${btn("History", "seller-stock-history", r.product_id)}</span>`] };
  }), 0, "inventory-table", ["seller-ops-product-col", "seller-ops-sku-col", "seller-ops-num", "seller-ops-num", "", "seller-ops-action"]) : pageNum > Math.max(1, totalPages) && (total ?? 0) > 0 ? beyondRangeEmpty("inventory", pageParams, totalPages) : sellerOpsEmpty(esc(query || filter !== "all" ? t("No inventory matches this search.", "এই খোঁজে কোনো মজুদ মেলেনি।") : storeLabel("No inventory yet.")), query || filter !== "all" ? `<p><a class="quiet" href="${route("inventory")}">${storeLabel("Clear")}</a></p>` : `<p><a class="quiet" href="${route("products")}">${storeLabel("Products")}</a></p>`) }${rowsMatch ? pager : ""}</section>`;
}


/* ---------- orders (§8) ---------- */
function ordersPage(params) {
  /* FE-2 (S5): search / status / dates are filtered on the SERVER
     (refreshSellerTab sends search/from/to/status/page to
     GET /seller/orders) — the rows here are already the filtered page,
     so there is no client-side filter over them. Only the payment
     dropdown still filters locally, over this page only, and says so
     (coordinator decision: keep it, clearly labelled page-local). */
  const query = (params.get("q") ?? "").slice(0, 120);
  const selected = params.get("status");
  const from = params.get("from") ?? "";
  const to = params.get("to") ?? "";
  const pay = params.get("pay") ?? "";
  const pageNum = Math.max(1, Number(params.get("page") ?? apiCache().ordersPage ?? 1) || 1);
  const totalPages = apiCache().ordersTotalPages ?? 1;
  const total = apiCache().ordersTotal ?? null;
  let entries = allOrders().filter((order) => (!pay || order.payment === pay));
  /* L41 FE-3 (E4 P2-1): chip counts are the store-wide per-status
     totals for the current search/date filters (fetchOrdersStatusCounts),
     shown only when the cached counts were fetched for THESE filters;
     otherwise a loading ellipsis — never the page-only count. */
  const statusCounts = apiCache().ordersStatusCountsKey === ordersCountsKey(query.trim(), from, to)
    ? apiCache().ordersStatusCounts ?? null : null;
  const pageParams = { ...(query ? { q: query } : {}), ...(selected ? { status: selected } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}), ...(pay ? { pay } : {}) };
  const pager = total === 0 ? "" : `<nav class="orders-pager"><span>${storeLabel("Page")} ${displayNumber(pageNum)} ${storeLabel("of")} ${displayNumber(Math.max(1, totalPages))}${total != null ? ` · ${displayNumber(total)} ${storeLabel(total === 1 ? "order" : "orders")}` : ""}</span>${pageNum > 1 ? `<a class="quiet" href="${route("orders", { ...pageParams, page: Math.min(pageNum - 1, Math.max(1, totalPages)) })}">${storeLabel("← Prev")}</a>` : ""}${pageNum < totalPages ? `<a class="quiet" href="${route("orders", { ...pageParams, page: pageNum + 1 })}">${storeLabel("Next →")}</a>` : ""}</nav>`;
  /* Wave 2: paint cached rows only when fetched for these params
     (stamp rule, same as Products) — chip/pager clicks show the
     skeleton instead of the previous filter's rows. */
  const ordQs = new URLSearchParams();
  if (query.trim()) ordQs.set("search", query.trim().slice(0, 100));
  if (selected) ordQs.set("status", selected);
  if (from) ordQs.set("from", from);
  if (to) ordQs.set("to", to);
  ordQs.set("page", String(Math.max(1, Number(params.get("page") ?? 1) || 1)));
  ordQs.set("per_page", "20");
  const rowsMatch = (apiCache().ordersQuery ?? "") === ordQs.toString();
  const filtered = !!(query || selected || from || to || pay);
  /* Status chips: true per-status totals (caption says so); each chip
     is a real server-filter link preserving q/from/to/pay. */
  const chip = (st) => {
    const active = selected === st;
    const href = route("orders", { ...(query ? { q: query } : {}), ...(st ? { status: st } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}), ...(pay ? { pay } : {}) });
    const label = st ? apiOrderLabel(st) : storeLabel("All statuses");
    const n = statusCounts ? (st ? statusCounts[st] ?? 0 : ORDER_STATUSES.reduce((a, x) => a + (statusCounts[x] ?? 0), 0)) : null;
    return `<a class="seller-ops-chip${active ? " is-active" : ""}" href="${href}"${active ? ` aria-current="page"` : ""}>${esc(label)}${!apiCache().ordersError ? ` <strong>(${n == null ? "…" : displayNumber(n)})</strong>` : ""}</a>`;
  };
  return `<section class="surface pad seller-ops-card">
  <div class="seller-ops-head"><div><h2>${storeLabel("Orders")}</h2><p class="muted">${apiCache().ordersError ? "" : `${resultCount(entries.length)}${total != null ? ` · ${displayNumber(total)} ${storeLabel(total === 1 ? "order" : "orders")}` : ""}`}</p></div></div>
  <form class="seller-filters seller-ops-toolbar" role="search" action="/commerce.html"><input type="hidden" name="view" value="seller"><input type="hidden" name="tab" value="orders">
  <label class="seller-ops-search">${storeLabel("Order search")}<input type="search" name="q" value="${esc(query)}" placeholder="${storeLabel("Order number, product or buyer name")}" maxlength="120"></label>
  <label>${storeLabel("Status")}<select name="status"><option value="">${storeLabel("All statuses")}</option>${ORDER_STATUSES.map((s) => `<option value="${s}" ${s === selected ? "selected" : ""}>${apiOrderLabel(s)}</option>`).join("")}</select></label>
  <label>${storeLabel("From")}<input type="date" name="from" value="${esc(from)}"></label>
  <label>${storeLabel("To")}<input type="date" name="to" value="${esc(to)}"></label>
  <label>${storeLabel("Payment (this page only)")}<select name="pay"><option value="">${storeLabel("All payments")}</option>${["bkash", "nagad", "cod", "card"].map((m) => `<option value="${m}" ${m === pay ? "selected" : ""}>${esc(sellerPaymentMethodLabel(m))}</option>`).join("")}</select></label>
  <button class="solid" type="submit">${storeLabel("Apply filters")}</button><a class="quiet" href="${route("orders")}">${storeLabel("Clear")}</a></form>
  <div class="seller-ops-chips" role="group" aria-label="${esc(t("Order status totals", "অর্ডারের অবস্থার মোট"))}"><span class="muted seller-ops-chips-caption">${statusCounts ? t("Status totals", "অবস্থার মোট") : t("Loading counts…", "সংখ্যা লোড হচ্ছে…")}:</span>${chip("")}${ORDER_STATUSES.map(chip).join("")}</div>
  ${sellerOpsError("orders")}
  <form class="suite-form" data-form="seller-orders-bulk"><input type="hidden" name="action" id="obulk-action" value=""><input type="hidden" name="ids" id="obulk-ids" value="">
  <div class="seller-bulkbar seller-ops-bulkbar"><span class="seller-ops-selected" data-bulk-count="osel" role="status"></span><label>${storeLabel("Courier")} <select name="courier" onchange="document.getElementById('obulk-error').hidden=true"><option value="">—</option>${COURIERS.map((c) => `<option>${c}</option>`).join("")}</select></label>
  <label>${storeLabel("Tracking number")} <input name="tracking" maxlength="40" placeholder="${storeLabel("Tracking number")}" oninput="document.getElementById('obulk-error').hidden=true"></label>
  <button class="quiet" type="button" data-do="seller-orders-bulk" data-value="ship">${storeLabel("Mark shipped")}</button>
  <button class="quiet" type="button" data-do="seller-orders-bulk" data-value="export">${storeLabel("Export CSV")}</button></div>
  <p class="bulk-error" id="obulk-error" role="alert" hidden></p>
  ${!cacheReady("orders") || !rowsMatch ? (apiCache().ordersError ? "" : sellerSkelRows("Loading orders…")) : entries.length ? table([{ html: `<input type="checkbox" data-select-all="osel" aria-label="${esc(storeLabel("Select all"))}">` }, "Order", "Date", "Buyer", "Items", "Total", "Payment", "Status", "Action"], entries.map((x) => {
    const st = orderStatus(x);
    return [`<input type="checkbox" name="osel" value="${esc(x.id)}" aria-label="${t(`Select ${esc(x.number ?? x.id)}`, `${esc(x.number ?? x.id)} নির্বাচন করুন`)}">`,
      `<strong class="seller-ops-order-num">${esc(x.number ?? x.id)}</strong>`,
      fmtDateSafe(x.createdAt),
      `<span class="seller-ops-cell-main" title="${esc(x.buyer ?? storeLabel("Buyer"))}">${esc(x.buyer ?? storeLabel("Buyer"))}</span><small class="muted seller-ops-cell-sub">${esc(localCity(x.city))}</small>`,
      esc(itemsLabel(x.itemCount ?? 0)),
      cash(x.total), esc(sellerPaymentMethodLabel(x.payment)),
      badge(apiOrderLabel(st), orderTone(st)),
      btn("Manage", "seller-order", x.id)];
  }).map((cells, i) => { const x = entries[i]; const exact = query && (String(x.number ?? "").toLowerCase() === query.trim().toLowerCase() || String(x.id).toLowerCase() === query.trim().toLowerCase()); return exact ? { className: "seller-ops-row-highlight", cells } : cells; }), 0, "orders-table", ["seller-ops-check", "", "seller-ops-date-col seller-ops-hide-sm", "seller-ops-buyer-col", "seller-ops-num seller-ops-hide-sm", "seller-ops-num", "seller-ops-hide-sm", "", "seller-ops-action"]) : pageNum > Math.max(1, totalPages) && (total ?? 0) > 0 ? beyondRangeEmpty("orders", pageParams, totalPages) : sellerOpsEmpty(filtered ? esc(t("No orders match these filters.", "এই ফিল্টারে কোনো অর্ডার মেলেনি।")) : esc(storeLabel("No orders yet.")), filtered ? `<p><a class="quiet" href="${route("orders")}">${storeLabel("Clear")}</a></p>` : "")}${rowsMatch ? pager : ""}</form></section>`;
}
function orderDetailHTML(order) {
  /* order is a mapped API detail (mapApiOrderDetail): items carry their own
     names/prices; carrier + tracking_number are real columns on the
     order (slice B2) — the history-note parse below is only a fallback
     for orders shipped before that column existed. No live carrier
     tracking exists. */
  const st = apiOrderLabel(order.status);
  const trackingNote = (order.history ?? []).map((h) => h.note ?? "").find((n) => n.includes("tracking:"));
  const tracking = order.trackingNumber
    ? (order.carrier ? `${order.carrier} ${order.trackingNumber}` : order.trackingNumber)
    : trackingNote ? trackingNote.replace(/^.*tracking:\s*/, "") : "";
  const lines = (order.items ?? []).map((it) => `<li><span>${esc(it.name)} × ${displayNumber(it.qty)}</span><span class="seller-ops-num">${cash(it.unitPrice * it.qty)}</span></li>`).join("");
  const shipFee = order.shippingFee ?? (order.city === "Dhaka" ? 60 : 120);
  const steps = ["Placed", "Confirmed", "Shipped", "Delivered"];
  const idx = { placed: 0, confirmed: 1, shipped: 2, delivered: 3, completed: 3, cancelled: -1 }[order.status] ?? 0;
  /* FE-2 (S9): the 5% marketplace fee for THIS order, from
     GET /seller/finances per_order — only completed orders carry one;
     never computed here. */
  const feeRow = (cachedFinances()?.per_order ?? []).find((p) => p.order_id === order.id);
  /* Loop 23 F2: the action set matches the order's status (unchanged
     gating). Wave 2: the primary next step is .solid, Cancel is
     danger-text, the rest stay .quiet. */
  const orderActions = [];
  if (order.status === "placed") orderActions.push(["seller-confirm-order", "Confirm order", "solid"]);
  if (["placed", "confirmed"].includes(order.status)) orderActions.push(["seller-ship", "Mark shipped", order.status === "confirmed" ? "solid" : "quiet"]);
  if (order.status === "shipped") orderActions.push(["seller-deliver", "Mark delivered", "solid"]);
  if (["shipped", "delivered", "completed"].includes(order.status)) orderActions.push(["seller-refund-order", "Issue refund", "quiet"]);
  orderActions.push(["seller-message-buyer", "Message buyer", "quiet"]);
  orderActions.push(["seller-print-slip", "Print packing slip", "quiet"]);
  if (["placed", "confirmed"].includes(order.status)) orderActions.push(["seller-cancel-order", "Cancel order", "quiet seller-ops-danger-btn"]);
  const orderActionsHTML = orderActions.map(([a, l, cls]) => `<button class="${cls}" type="button" data-do="${a}" data-value="${esc(order.id)}">${esc(storeLabel(l))}</button>`).join("");
  const shippedNote = order.status === "shipped"
    ? `<p class="muted">${esc(storeLabel("Already shipped — this order can't be cancelled. If the buyer wants their money back, use Issue refund or open a dispute."))}</p>`
    : order.status === "cancelled"
      ? `<p class="muted">${esc(storeLabel("This order was cancelled."))}</p>`
      : "";
  const timeline = order.status === "cancelled"
    ? `<p class="seller-ops-cancelled-note">${badge(st, "danger")}</p>`
    : `<ol class="timeline seller-ops-timeline">${steps.map((s, i) => `<li class="${i < idx ? "is-done" : i === idx ? "is-current" : ""}">${i <= idx ? `<strong>${storeLabel(s)}</strong>` : storeLabel(s)}</li>`).join("")}</ol>`;
  return `<div class="seller-ops-drawer-head">${badge(st, orderTone(order.status))}<span class="muted">${fmtDateSafe(order.createdAt)}</span></div>
  <h3 class="seller-ops-drawer-sec">${t("Buyer & address", "ক্রেতা ও ঠিকানা")}</h3>
  <dl class="facts"><div><dt>${storeLabel("Buyer")}</dt><dd>${esc(order.buyer ?? "Buyer")} · ${esc(order.phone ?? "—")}</dd></div><div><dt>${storeLabel("Address")}</dt><dd>${esc(order.address ?? order.city)}</dd></div>${String(order.buyerNote ?? "").trim() ? `<div><dt>${t("Buyer note", "ক্রেতার নোট")}</dt><dd>${esc(String(order.buyerNote).trim())}</dd></div>` : ""}<div><dt>${storeLabel("Payment")}</dt><dd>${esc(sellerPaymentMethodLabel(order.payment))}</dd></div></dl>
  <h3 class="seller-ops-drawer-sec">${storeLabel("Items")}</h3>
  <ul class="seller-ops-lines">${lines}</ul>
  <div class="seller-ops-money"><p><span>${storeLabel("Shipping")}</span><span class="seller-ops-num">${cash(shipFee)}</span></p><p><span>${storeLabel("Marketplace fee (5%)")}</span><span class="seller-ops-num">${feeRow ? cash(feeRow.fee) : "—"}</span></p><p class="muted seller-ops-fee-note">${feeRow ? storeLabel("5% of the goods total after refunds, taken from completed orders only") : storeLabel("No fee recorded for this order yet — the 5% fee applies to completed orders only")}</p><p class="seller-ops-money-total"><span>${storeLabel("Total")}</span><span class="seller-ops-num">${cash(order.total)}</span></p></div>
  <h3 class="seller-ops-drawer-sec">${t("Fulfilment", "ডেলিভারির অবস্থা")}</h3>
  ${timeline}
  <dl class="facts"><div><dt>${storeLabel("Tracking")}</dt><dd>${tracking ? esc(tracking) : ["shipped", "delivered", "completed"].includes(order.status) ? storeLabel("Shipped — no tracking number recorded") : storeLabel("Not shipped yet")}</dd></div></dl>
  ${shippedNote}
  <h3 class="seller-ops-drawer-sec">${storeLabel("Actions")}</h3>
  <div class="pdp-shortcuts seller-ops-drawer-actions">${orderActionsHTML}</div>`;
}


/* ---------- returns & disputes (§9) ---------- */
const orderNumberFor = (id) => allOrders().find((o) => o.id === id)?.number ?? String(id ?? "").slice(0, 8);
function returnsPage(params) {
  const sub = params.get("sub") ?? "returns";
  /* Loop 16 R2 P2: rows are the seller's real return-type disputes
     from GET /seller/returns — never browser localStorage (no buyer
     flow writes it). Each row's action opens the dispute itself, where
     the seller can reply, refund, replace or reject. */
  const rows = cachedReturns();
  const allDisputes = cachedDisputes();
  const openCount = allDisputes.filter((d) => ["Open", "Waiting on buyer"].includes(d.status)).length;
  /* Loop 20 P2: the default Returns tab lists EVERY open dispute first
     (any type), then the return requests below — a refund-only dispute
     must never sit invisible behind the sub-tab. */
  const openDisputes = allDisputes.filter((d) => ["Open", "Waiting on buyer"].includes(d.status));
  const policy = read("seller-return-policy", "15-day returns for general issues (90 days for non-receipt) — buyer returns the item in original condition; refund to the original payment method within 3–20 working days."); // default translated at render via storeLabel(policy)
  const subtabs = `<nav class="seller-ops-subtabs" aria-label="${esc(storeLabel("Returns & disputes"))}"><a href="${route("returns")}"${sub !== "disputes" ? ` aria-current="page"` : ""}>${storeLabel("Returns")}</a><a href="${route("returns", { sub: "disputes" })}"${sub === "disputes" ? ` aria-current="page"` : ""}>${storeLabel("Disputes")} <span class="seller-ops-subtab-count">${displayNumber(openCount)} ${storeLabel("open")}</span></a></nav>`;
  const dueCell = (d) => {
    if (d.status === "Waiting on buyer") return `<span class="muted">${storeLabel("Waiting on buyer")}</span>`;
    if (!d.responseDueAt || !Number.isFinite(new Date(d.responseDueAt).getTime())) return "—";
    const overdue = d.status === "Open" && new Date(d.responseDueAt).getTime() < Date.now();
    return `<span class="${overdue ? "seller-ops-overdue" : ""}">${fmtDate(d.responseDueAt)}${overdue ? ` · ${t("overdue", "সময় পেরিয়েছে")}` : ""}</span>`;
  };
  const disputeCols = ["seller-ops-order-col", "seller-ops-buyer-col seller-ops-hide-sm", "seller-ops-hide-sm", "seller-ops-wrap", "seller-ops-date-col", "", "seller-ops-action"];
  const disputeRow = (d, withType) => [
    `<strong class="seller-ops-order-num">${esc(d.orderNumber ?? orderNumberFor(d.orderId))}</strong>`,
    `<span class="seller-ops-cell-main" title="${esc(d.buyer)}">${esc(d.buyer)}</span>`,
    ...(withType ? [esc(sellerDisputeTypeLabel(d.type))] : []),
    esc(sellerDisputeReasonLabel(d.reason)),
    dueCell(d),
    badge(d.status, disputeTone(d.status)),
    btn("Open dispute", "seller-dispute", d.id),
  ];
  const capNote = (total, loaded) => total != null && total > loaded
    ? `<p class="muted seller-ops-cap-note">${t(`Showing first ${displayNumber(loaded)} — older disputes are not listed here.`, `প্রথম ${displayNumber(loaded)}টি দেখানো হচ্ছে — পুরোনো বিরোধগুলো এখানে তালিকাভুক্ত নেই।`)}</p>` : "";
  if (sub === "disputes") {
    /* Wave 2 (D2 §6.1): status filter over the LOADED rows only
       (≤100, labelled as such) — the returns endpoint has no status
       param, so this never claims to be a full server search. */
    const dstatus = params.get("dstatus") ?? "";
    const shown = dstatus ? allDisputes.filter((d) => d.status === dstatus) : allDisputes;
    return `<section class="surface pad disputes-table seller-ops-card">${subtabs}
    <form class="seller-filters seller-ops-toolbar" role="search" action="/commerce.html"><input type="hidden" name="view" value="seller"><input type="hidden" name="tab" value="returns"><input type="hidden" name="sub" value="disputes">
    <label>${t("Status (loaded rows)", "অবস্থা (লোড হওয়া সারি)")}<select name="dstatus" onchange="this.form.requestSubmit()"><option value="">${storeLabel("All statuses")}</option>${["Open", "Waiting on buyer", "Escalated", "Resolved", "Closed"].map((st) => `<option value="${st}" ${st === dstatus ? "selected" : ""}>${storeLabel(st)}</option>`).join("")}</select></label>
    <button class="quiet" type="submit">${storeLabel("Apply")}</button>${dstatus ? `<a class="quiet" href="${route("returns", { sub: "disputes" })}">${storeLabel("Clear")}</a>` : ""}<span class="muted seller-ops-toolbar-count">${resultCount(shown.length)}</span></form>
    ${sellerOpsError("returns")}
    ${!cacheReady("disputes") ? (apiCache().returnsError ? "" : sellerSkelRows("Loading disputes…", 4)) : shown.length ? table(["Order", "Buyer", "Type", "Reason", "Response due", "Status", "Action"], shown.map((d) => disputeRow(d, true)), 0, "disputes-list-table", disputeCols) : sellerOpsEmpty(esc(dstatus ? t("No disputes with this status in the loaded rows.", "লোড হওয়া সারিতে এই অবস্থার কোনো বিরোধ নেই।") : storeLabel("No disputes yet.")))}
    ${capNote(apiCache().disputesTotal, allDisputes.length)}</section>`;
  }
  return `<section class="surface pad seller-ops-policy"><div class="seller-ops-policy-row"><p><strong>${storeLabel("Return policy")}:</strong> ${esc(storeLabel(policy))}</p><button class="quiet" type="button" data-do="seller-edit-policy" data-value="">${storeLabel("Edit policy")}</button></div><p class="muted seller-ops-local-note">${t("Saved in this browser only — editing it here does not publish it to buyers or other devices.", "শুধু এই ব্রাউজারেই সংরক্ষিত — এখানে বদলালে তা ক্রেতাদের কাছে বা অন্য ডিভাইসে প্রকাশিত হয় না।")}</p></section>
  <section class="surface pad returns-table seller-ops-card">${subtabs}
  ${sellerOpsError("returns")}
  <h2 class="seller-ops-sec-title">${storeLabel("Open disputes — need a reply")}</h2>
  <p class="muted">${storeLabel("Every open dispute is listed here, whatever its type — refund-only disputes included. A dispute with no reply within 5 days escalates to Nook mediation.")}</p>
  ${!cacheReady("disputes") ? (apiCache().returnsError ? "" : sellerSkelRows("Loading disputes…", 4)) : openDisputes.length ? table(["Order", "Buyer", "Type", "Reason", "Response due", "Status", "Action"], openDisputes.map((d) => disputeRow(d, true)), 0, "open-disputes-table", disputeCols) : `<p class="muted">${storeLabel("No open disputes — nothing needs a reply right now.")}</p>`}
  <h2 class="seller-ops-sec-title">${storeLabel("Return requests")}</h2>
  <p class="muted">${storeLabel("Buyer return requests arrive as disputes — open one below to reply, refund, replace or reject. Resolved returns stay listed here.")}</p>
  ${!cacheReady("returns") ? (apiCache().returnsError ? "" : sellerSkelRows("Loading returns…", 4)) : rows.length ? table(["Order", "Buyer", "Reason", "Opened", "Refund", "Status", "Action"], rows.map((r) => [
    `<strong class="seller-ops-order-num">${esc(r.orderNumber ?? orderNumberFor(r.orderId))}</strong>`,
    `<span class="seller-ops-cell-main" title="${esc(r.buyer)}">${esc(r.buyer)}</span>`,
    esc(sellerDisputeReasonLabel(r.reason)),
    fmtDateSafe(r.createdAt),
    r.refundAmount != null ? cash(r.refundAmount) : "—",
    badge(r.status, disputeTone(r.status)),
    btn("Open dispute", "seller-dispute", r.id),
  ]), 0, "return-requests-table", ["seller-ops-order-col", "seller-ops-buyer-col seller-ops-hide-sm", "seller-ops-wrap", "seller-ops-date-col seller-ops-hide-sm", "seller-ops-num", "", "seller-ops-action"]) : sellerOpsEmpty(esc(storeLabel("No returns yet.")))}
  ${capNote(apiCache().returnsTotal, rows.length)}${capNote(apiCache().disputesTotal, allDisputes.length)}</section>`;
}


/* ---------- promotions (§10) ---------- */
/* Loop 49 FE-3 (E4 P3-5): sale/follow-reward status derives from the
   dates (local calendar day), not just the stored active flag — a
   past sale read "Active" and a future one did too. */
const promoTodayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const promoDateState = (start, end, active = true) => {
  const today = promoTodayIso();
  if (active === false || (end && end < today)) return "Ended";
  if (start && start > today) return "Scheduled";
  return "Active";
};
const promoStateBadge = (state) => badge(state === "Scheduled" ? t("Scheduled", "নির্ধারিত") : state, w3Tone(state));
function promotionsPage(params) {
  const sub = params.get("sub") ?? "coupons";
  const routeTab = params.get("tab") ?? "promotions";
  const promos = read("seller-promotions", { sales: [], bundles: [], campaigns: [] });
  const coupons = cachedCoupons();
  const tabs = [["coupons", "Coupons"], ["sale", "Store sale"], ["bundles", "Bundle deals"], ["campaigns", "Flash deals & campaigns"], ["follow", "Follow & rewards"], ["coins", "Nook Coins"]];
  /* Wave 3 (D4 §6.5): segmented sub-tab nav with a visible active
     state; all six subs stay reachable from promotions/discounts/
     campaigns exactly as before. */
  const head = `<section class="surface pad seller-ops-card"><nav class="seller-ops-subtabs seller-w3-subtabs" aria-label="${esc(t("Promotion types", "প্রমোশনের ধরন"))}">${tabs.map(([v, l]) => `<a href="${route("promotions", { sub: v })}"${v === sub ? ` aria-current="page"` : ""}${v === "coupons" ? ` aria-label="${esc(t("Coupons in Promotions", "প্রমোশনে কুপন"))}"` : ""}>${storeLabel(l)}</a>`).join("")}</nav>`;
  if (sub === "coupons") {
    const cq = (params.get("cq") ?? "").trim().toLowerCase();
    const cstatus = params.get("cstatus") ?? "";
    const now = Date.now();
    const stateOf = (c) => c.expiresAt && new Date(c.expiresAt).getTime() < now && c.active ? "Expired" : c.active ? "Active" : "Paused";
    const shown = coupons.filter((c) => (!cq || String(c.f0).toLowerCase().includes(cq)) && (!cstatus || stateOf(c) === cstatus));
    const filterForm = `<form class="seller-filters seller-ops-toolbar" action="/commerce.html"><input type="hidden" name="view" value="seller"><input type="hidden" name="tab" value="${esc(routeTab)}">${routeTab === "promotions" ? `<input type="hidden" name="sub" value="coupons">` : ""}
    <label class="seller-ops-search">${t("Search by code", "কোড দিয়ে খুঁজুন")}<input type="search" name="cq" value="${esc(params.get("cq") ?? "")}" maxlength="40" placeholder="${t("e.g. SAVE10", "যেমন SAVE10")}"></label>
    <label>${storeLabel("Status")}<select name="cstatus"><option value="">${storeLabel("All statuses")}</option>${["Active", "Paused", "Expired"].map((x) => `<option value="${x}" ${x === cstatus ? "selected" : ""}>${storeLabel(x)}</option>`).join("")}</select></label>
    <button class="quiet" type="submit">${storeLabel("Apply")}</button>${cq || cstatus ? `<a class="quiet" href="${route(routeTab, routeTab === "promotions" ? { sub: "coupons" } : {})}">${storeLabel("Clear")}</a>` : ""}<span class="muted seller-ops-toolbar-count">${cacheReady("coupons") ? resultCount(shown.length) : ""}</span></form>`;
    return head + w3Head(storeLabel("Coupons"), t("Real coupons, honoured at checkout when they apply to the buyer's cart.", "আসল কুপন, ক্রেতার কার্টে প্রযোজ্য হলে চেকআউটে গ্রহণযোগ্য।"), `<button class="solid" type="button" data-do="seller-coupon-new" data-value="">${storeLabel("Create coupon")}</button>`)
    + sellerOpsError(routeTab === "discounts" ? "discounts" : "promotions")
    + filterForm
    + `<div class="seller-cls-reserve">${!cacheReady("coupons") ? sellerSkelRows("Loading coupons…", 4) : shown.length ? table(["Code", "Discount", "Scope", "Min subtotal", "Max discount", "Used", "Expires", "Status", "Actions"], shown.map((c) => [
      `<strong class="seller-w3-code">${esc(c.f0)}</strong>${c.isSelect ? ` ${badge("Select", "attention")}` : ""}`,
      c.kind === "percent" ? displayNumber(c.percent) + "%" : cash(c.off),
      esc(storeLabel(c.apiScope === "product" ? "Product" : "Store")),
      cash(Number(c.minSpend || 0)),
      c.maxDiscount != null ? cash(c.maxDiscount) : t("No cap", "কোনো সীমা নেই"),
      displayNumber(c.used ?? 0),
      esc(c.expiresAt ? fmtDate(c.expiresAt) : storeLabel("No expiry")),
      badge(stateOf(c), w3Tone(stateOf(c))),
      `<span class="seller-ops-row-actions">${btn("Edit", "seller-coupon-edit", c.id)}${btn("Share", "seller-coupon-share", c.f0)}${btn(c.active ? "Pause" : "Activate", "seller-coupon-toggle", c.id)}${btn("Delete", "seller-coupon-delete", c.id, "quiet seller-ops-danger-btn")}</span>`,
    ]), 0, "seller-w3-coupons-table", ["", "seller-ops-num", "", "seller-ops-num", "seller-ops-num", "seller-ops-num", "", "", "seller-ops-action"]) : cq || cstatus ? sellerOpsEmpty(esc(t("No coupons match this search.", "এই খোঁজে কোনো কুপন মেলেনি।"))) : sellerOpsEmpty(esc(blank("coupons").replace(/<[^>]+>/g, "")), `<p><button class="solid" type="button" data-do="seller-coupon-new" data-value="">${storeLabel("Create coupon")}</button></p>`)}</div>
    <p class="muted seller-ops-cap-note">${storeLabel("Codes are honoured at checkout when they apply to the buyer’s cart. “Used” counts redemptions of that code. Deleting a coupon removes it for good when it was never used; a coupon that was already used is deactivated instead, and its code stays reserved.")}</p></section>`;
  }
  if (sub === "sale") {
    return head + w3Head(storeLabel("Store sale"), "", `<button class="solid" type="button" data-do="seller-sale-new" data-value="">${storeLabel("Create store sale")}</button>`)
    + w3LocalNote(storeLabel("Store sales are saved in this browser only for now — no sale banner appears on the live storefront yet."))
    + (promos.sales.length ? table(["Sale", "Off", "Applies to", "Dates", "Status", "Action"], promos.sales.map((s) => { const state = promoDateState(s.start, s.end, s.active); return [esc(s.name), displayNumber(s.off) + "%", esc(storeLabel(s.scope)), esc(fmtDate(s.start) + " → " + fmtDate(s.end)), promoStateBadge(state), `<span class="seller-ops-row-actions">${btn(state === "Ended" ? "Delete" : "End sale", "seller-sale-toggle", s.id, state === "Ended" ? "quiet seller-ops-danger-btn" : "quiet")}</span>`]; }), 0, "seller-w3-table", ["", "seller-ops-num", "", "", "", "seller-ops-action"]) : sellerOpsEmpty(esc(t("No store sales yet.", "এখনো কোনো দোকান সেল নেই।")))) + `</section>`;
  }
  if (sub === "bundles") {
    return head + w3Head(storeLabel("Bundle deals"), "", `<button class="solid" type="button" data-do="seller-bundle-new" data-value="">${storeLabel("Create bundle deal")}</button>`)
    + w3LocalNote(storeLabel("Bundle deals are saved in this browser only for now — no “Bundle deal” tag appears on product pages or in the cart yet."))
    + (promos.bundles.length ? table(["Deal", "Buy", "Off", "Products", "Action"], promos.bundles.map((b) => [esc(b.name), displayNumber(b.qty), displayNumber(b.off) + "%", displayNumber((b.products ?? []).length) + " " + storeLabel("products"), `<span class="seller-ops-row-actions">${btn("Edit", "seller-bundle-edit", b.id)}${btn("Delete", "seller-bundle-delete", b.id, "quiet seller-ops-danger-btn")}</span>`]), 0, "seller-w3-table", ["", "seller-ops-num", "seller-ops-num", "seller-ops-num", "seller-ops-action"]) : sellerOpsEmpty(esc(t("No bundle deals yet.", "এখনো কোনো বান্ডিল ডিল নেই।")))) + `</section>`;
  }
  if (sub === "campaigns") {
    /* Loop 3 (W4): no backend serves campaign dates and Nook has
       published none — dates are never invented here. */
    const events = [{ name: "Nook Big Sale" }, { name: "Winter Fest" }, { name: "SuperDeals Week" }];
    return head + w3Head(storeLabel("Flash deals & campaigns"))
    + w3LocalNote(storeLabel("Join a Nook sale event and nominate up to 5 products with a campaign price. Nominations are saved in this browser only — no SuperDeals badge appears on the site from them yet. No minimum-discount rule is enforced yet (other marketplaces typically require 20–30% off for flash deals). Nook has not published dates for these events yet — dates will appear here when Nook announces a sale event."))
    + events.map((e) => {
      const joined = promos.campaigns.find((c) => c.event === e.name);
      return `<article class="seller-campaign seller-w3-event"><div><strong>${esc(e.name)}</strong><small class="muted">${t("Dates not announced yet", "তারিখ এখনো ঘোষণা করা হয়নি")}</small></div><div class="seller-ops-row-actions">${joined ? badge(joinedProductsLabel(joined.products.length), "progress") + btn("Manage nominations", "seller-campaign-manage", e.name) : btn("Join event", "seller-campaign-join", e.name)}</div></article>`;
    }).join("") + `</section>`;
  }
  if (sub === "follow") {
    const rewards = read("seller-follow-rewards", []);
    return head + w3Head(storeLabel("Follow & rewards"))
    + w3LocalNote(storeLabel("Set up a follow reward. The activity builder below is saved in this browser only — rewards are NOT auto-issued yet, and there are no follower-only coupons yet."))
    + `<form class="suite-form seller-w3-form-grid" data-form="seller-follow-reward"><label>${storeLabel("Activity name (max 32 characters, internal only)")}<input name="name" required maxlength="32" placeholder="${storeLabel("Follow & get 10% off")}"></label><label>${storeLabel("Reward coupon")}<select name="coupon">${coupons.map((c) => `<option value="${esc(c.f0)}">${esc(c.f0)}</option>`).join("") || `<option value="">${storeLabel("No coupons yet — create one first")}</option>`}</select></label><label>${storeLabel("Start date")}<input name="start" type="date" required></label><label>${storeLabel("End date")}<input name="end" type="date" required></label><button class="solid">${storeLabel("Save activity (this browser only)")}</button></form>`
    + (rewards.length ? table(["Activity", "Reward", "Dates", "Status"], rewards.map((r) => [esc(r.name), esc(r.coupon), esc(fmtDate(r.start) + " → " + fmtDate(r.end)), promoStateBadge(promoDateState(r.start, r.end))])) : sellerOpsEmpty(esc(t("No follow-reward activities yet.", "এখনো কোনো ফলো-পুরস্কার কার্যক্রম নেই।")))) + `</section>`;
  }
  /* FE-2 (S6): platform rule only — 100 coins = ৳10 off at checkout,
     set by Nook; no seller coin rate or totals endpoint exists. */
  return head + w3Head(storeLabel("Nook Coins"))
  + `<div class="seller-w3-coins"><strong>${storeLabel("100 coins = ৳10 off at checkout.")}</strong></div>
  <p class="muted">${storeLabel("Nook Coins at this store — platform rule, not a seller setting:")} ${storeLabel("Buyers earn coins from the daily check-in (+20 coins) and confirmed delivery (+5 coins).")}</p>
  <p class="muted">${storeLabel("Coin totals aren’t available yet.")}</p></section>`;
}

/* ---------- store profile & categories (§11) ---------- */
function storeProfilePage() {
  const extras = readStoreExtras();
  const store = activeStore();
  /* F100 L2 W1: while the real store hasn't landed, never pre-fill
     the name field with the "Your store" fallback. */
  if (store.pending) return `<section class="surface pad seller-ops-card">${sellerSkelRows("Loading…", 4)}</section>`;
  const liveRating = storeLiveRating(store);
  const rating = liveRating != null ? t(liveRating.toFixed(1), bnDigits(liveRating.toFixed(1))) : "—";
  const followers = storeFollowCount(store);
  const banners = [["black", "Black"], ["red", "Nook red"], ["grey", "Dark grey"]];
  const logoColors = [["#19191F", t("Ink", "কালো")], ["#F45116", t("Nook orange", "Nook কমলা")], ["#018942", t("Green", "সবুজ")]];
  const featured = extras.featured ?? [];
  /* Loop 43 FE-3 (E4 P2-2): cold Store-profile visit — the Products
     page cache is empty, so fetch the first 12 listings (the L42
     loadPickerProducts pattern) instead of rendering zero checkboxes.
     ensurePickerProducts repaints when they land; the featured_loaded
     marker below tells the submit handler the picker really rendered,
     so a still-loading/error picker can never wipe saved featured. */
  const cachedListings = sellerListings();
  const listings12 = (pickerCache?.length ? pickerCache : cachedListings).slice(0, 100);
  if (!pickerCache && !pickerError) ensurePickerProducts();
  /* Selected featured products outside the loaded list stay checked
     (placeholder row) so a save can never silently drop them. */
  const featuredMissing = featured.filter((id) => !listings12.some((pr) => pr.id === id));
  const kyc = cachedKyc();
  const preview = `<section class="surface pad seller-ops-card">${w3Head(t("Storefront preview", "স্টোরফ্রন্ট প্রিভিউ"), "", `<a class="quiet" href="${url("store", { id: store.id })}">${storeLabel("Preview storefront ↗")}</a>`)}
  ${extras.banner && extras.banner.startsWith("data:") ? `<img class="seller-banner seller-w3-banner" src="${extras.banner}" alt="${storeLabel("Store banner preview")}">` : `<div class="seller-banner seller-w3-banner seller-banner-${["black", "red", "grey"].includes(extras.banner) ? extras.banner : "black"}" data-preview-banner><span data-preview-banner-name>${esc(store.name)}</span></div>`}
  <p class="seller-preview-announcement" data-preview-announcement ${extras.announcement ? "" : "hidden"}>${esc(extras.announcement ?? "")}</p>
  <div class="seller-w3-store-id"><span class="seller-avatar seller-w3-store-avatar" data-preview-avatar style="${extras.logo ? `background-image:url('${esc(extras.logo)}');background-size:cover;color:transparent;` : "color:#fff;"}background-color:${["#19191F", "#F45116", "#018942"].includes(extras.logoColor) ? extras.logoColor : "#19191F"}">${esc(store.initial ?? storeInitials(store.name))}</span><div><strong data-preview-name>${esc(store.name)}</strong><small class="muted">${esc(store.slug ?? store.id)} · <span class="stars">${liveRating != null ? stars(liveRating) : ""}</span> ${rating} · ${followersLabel(followers)}</small><p class="seller-preview-headline" data-preview-headline ${extras.headline || store.headline ? "" : "hidden"}>${esc(extras.headline ?? store.headline ?? "")}</p></div></div>
  <p class="muted"><small>${t("Preview updates as you type the store name, headline and announcement and change the banner style and logo colour below — saving is still needed to keep them.", "নিচে দোকানের নাম, হেডলাইন ও ঘোষণা লিখলে এবং ব্যানার স্টাইল ও লোগোর রং বদলালে প্রিভিউ হালনাগাদ হয় — রাখতে হলে সংরক্ষণ করতে হবে।")}</small></p>
  <p class="muted"><small>${t("This preview shows store identity only — banner, name, rating, followers, headline and announcement. It does not show products, featured items, store categories, positive feedback or seller-since; open the live storefront to see those.", "এই প্রিভিউতে শুধু দোকানের পরিচয় দেখা যায় — ব্যানার, নাম, রেটিং, ফলোয়ার, হেডলাইন ও ঘোষণা। এতে পণ্য, ফিচার্ড আইটেম, দোকানের বিভাগ, ইতিবাচক ফিডব্যাক বা বিক্রেতা শুরুর সাল দেখা যায় না; সেগুলো দেখতে লাইভ স্টোরফ্রন্ট খুলুন।")}</small></p>
  <p class="seller-w3-note"><span>${storeLabel("Verification")}: ${kyc ? `${badge(kycStatusChip(kyc).label, w3Tone(kycStatusChip(kyc).status))} ${esc(storeLabel(kycStatusChip(kyc).hint))}` : `<strong>${esc(modalLabel(kycLoadError ? "Status unavailable" : "Loading…"))}</strong>`}</span><a class="quiet" href="${route("verification")}">${storeLabel("Verification (KYC)")} ›</a></p></section>`;
  /* One form, same field names — split into server-saved vs
     browser-only section cards so the honesty boundary is visible
     (D5 §4.5). Slug is never sent (immutable). */
  return preview + `<form class="seller-w3-profile-form" data-form="seller-store-profile">
  <section class="surface pad seller-ops-card">${w3Head(t("Store details", "দোকানের বিবরণ"), t("Saved to your store on Nook.", "Nook-এ আপনার দোকানে সংরক্ষিত হয়।"))}
  <div class="suite-form seller-w3-form-grid">
  <label>${storeLabel("Store name")}<input name="name" required maxlength="40" oninput="window.nookStorePreview(this)" value="${esc(store.rawName ?? store.name)}"></label>
  <label>${storeLabel("Store slug (read-only after registration)")}<input value="${esc(store.slug ?? store.id)}" disabled><small class="muted">${t("Read-only after registration — this is your store address.", "নিবন্ধনের পর বদলানো যায় না — এটিই আপনার দোকানের ঠিকানা।")}</small></label>
  <label class="seller-w3-span2">${storeLabel("Description")}<textarea name="description" rows="3" maxlength="500">${esc(store.description ?? "")}</textarea></label>
  <label>${storeLabel("City")}<select name="city">${CITIES.map((c) => `<option value="${c}" ${c === (store.city ?? "").replace(", Bangladesh", "") ? "selected" : ""}>${storeLabel(c)}</option>`).join("")}</select></label>
  </div></section>
  <section class="surface pad seller-ops-card">${w3Head(t("Storefront extras", "স্টোরফ্রন্টের অতিরিক্ত বিষয়"))}
  ${w3LocalNote(storeLabel("Name, description and city below save to the server. Banner, logo, announcement bar, headline, featured products and store categories are kept in this browser only for now — another browser or device won’t see them."))}
  <div class="suite-form seller-w3-form-grid">
  <label class="seller-w3-span2">${storeLabel("Headline")}<input name="headline" maxlength="120" oninput="window.nookStorePreview(this)" value="${esc(extras.headline ?? store.headline ?? "")}"></label>
  <label>${storeLabel("In business since (year)")}<input name="since" type="number" min="2000" max="${new Date().getFullYear()}" value="${esc(store.since ?? (store.createdAt ? String(new Date(store.createdAt).getFullYear()) : ""))}"></label>
  <label>${storeLabel("Reply time")}<select name="reply">${["Within 1 hour", "Within 6 hours", "Within 12 hours", "Within 24 hours"].map((r) => `<option value="${r}" ${r === store.reply ? "selected" : ""}>${storeLabel(r)}</option>`).join("")}</select></label>
  <label>${storeLabel("Logo colour")}<select name="logoColor" onchange="window.nookStorePreview(this)">${logoColors.map(([c, l]) => `<option value="${c}" ${c === (extras.logoColor ?? "#19191F") ? "selected" : ""}>${esc(l)}</option>`).join("")}</select></label>
  <label>${storeLabel("Banner style")}<select name="banner" onchange="window.nookStorePreview(this)">${banners.map(([v, l]) => `<option value="${v}" ${v === extras.banner ? "selected" : ""}>${storeLabel(l)}</option>`).join("")}</select></label>
  ${uploadField("logoData", "Logo image (stored in your browser only)")}
  ${uploadField("bannerData", "Banner image (stored in your browser only, overrides style)")}
  <label>${storeLabel("Announcement bar")}<input name="announcement" maxlength="120" oninput="window.nookStorePreview(this)" value="${esc(extras.announcement ?? "")}"></label>
  <label>${storeLabel("Announcement until")}<input name="announcementUntil" type="date" min="${todayStr()}" value="${esc((extras.announcementUntil ?? "").slice(0, 10))}"></label>
  <label class="facet-check seller-w3-check-row"><input type="checkbox" name="announcementOn" onchange="window.nookStorePreview(this)" ${extras.announcement ? "checked" : ""}> ${storeLabel("Show announcement on storefront")}</label>
  </div>
  <fieldset class="seller-w3-fieldset seller-anchor" id="seller-featured" tabindex="-1" data-picker><legend>${storeLabel("Featured products (up to 4)")} <span class="muted" data-featured-count>${t(`${displayNumber(Math.min(featured.length, 4))} of 4 selected`, `৪টির মধ্যে ${displayNumber(Math.min(featured.length, 4))}টি বেছে নেওয়া হয়েছে`)}</span></legend>
  ${pickerSearchField("feat_")}<div class="seller-w3-check-list" data-picker-list>${listings12.length || featuredMissing.length ? `<input type="hidden" name="featured_loaded" value="1">` + featuredMissing.map((id) => `<label class="facet-check" data-picker-item><input type="checkbox" name="feat_${esc(id)}" onchange="window.nookFeaturedCap(this)" checked> ${t("Selected product", "বেছে নেওয়া পণ্য")} (${esc(String(id).slice(0, 8))})</label>`).join("") + listings12.map((pr) => `<label class="facet-check" data-picker-item><input type="checkbox" name="feat_${esc(pr.id)}" onchange="window.nookFeaturedCap(this)" ${featured.includes(pr.id) ? "checked" : featured.length >= 4 ? "disabled" : ""}> ${esc(pr.name)}</label>`).join("") : pickerCache ? `<input type="hidden" name="featured_loaded" value="1"><p class="muted">${t("You have no products yet — add a product first, then feature it here.", "আপনার এখনো কোনো পণ্য নেই — আগে একটি পণ্য যোগ করুন, তারপর এখানে ফিচার করুন।")}</p>` : pickerError ? `<p class="seller-stock-mismatch" role="alert">${t("Couldn't load your products: ", "আপনার পণ্য লোড করা যায়নি: ")}${esc(apiErrMessage(pickerError))} ${t("Your saved featured products are unchanged.", "আপনার সংরক্ষিত ফিচার্ড পণ্য অপরিবর্তিত আছে।")}</p><p><button class="quiet" type="button" data-do="seller-featured-retry" data-value="">${t("Try again", "আবার চেষ্টা করুন")}</button></p>` : `<p class="muted" role="status">${t("Loading your products…", "আপনার পণ্য লোড হচ্ছে…")}</p>`}</div>
  <small class="muted">${storeLabel("Featured listings are saved in this browser only — they are shown first on the live storefront when this browser has them saved (labelled browser-only there).")}</small></fieldset>
  <div class="seller-w3-savebar"><span class="muted">${t("Server fields confirm before the saved message; extras stay in this browser.", "সার্ভারের ফিল্ড নিশ্চিত হওয়ার পরই সংরক্ষিত বার্তা আসে; অতিরিক্ত বিষয় এই ব্রাউজারেই থাকে।")}</span><button class="solid">${storeLabel("Save store profile")}</button></div>
  </section></form>`;
}
function storeCategoriesPage() {
  const extras = readStoreExtras();
  const cats = extras.storeCategories ?? [];
  return `<section class="surface pad seller-ops-card">${w3Head(storeLabel("Store categories"), resultCount(cats.length), `<button class="solid" type="button" data-do="seller-storecat-new" data-value="">${storeLabel("New category")}</button>`)}
  ${w3LocalNote(t("Seller-defined groupings, separate from marketplace departments. Saved in this browser only — on the live storefront they appear first in the store’s Products dropdown, ahead of the automatic department list, when this browser has them saved (labelled browser-only there).", "বিক্রেতার নিজের তৈরি গ্রুপ, মার্কেটপ্লেসের বিভাগ থেকে আলাদা। শুধু এই ব্রাউজারে সংরক্ষিত হয় — এই ব্রাউজারে সংরক্ষিত থাকলে লাইভ দোকানে এগুলো পণ্যের ড্রপডাউনের সবার আগে, স্বয়ংক্রিয় ডিপার্টমেন্ট তালিকার আগে দেখা যায় (সেখানে ব্রাউজার-শুধু বলে চিহ্নিত)।"))}
  <p class="seller-w3-note" role="note"><span>${t("Your categories are added to the top of the storefront Products dropdown in this browser — the automatic department list stays below them, so nothing is hidden. Deleting a category only removes yours.", "আপনার বিভাগগুলো এই ব্রাউজারে স্টোরফ্রন্টের পণ্যের ড্রপডাউনের সবার উপরে যোগ হয় — স্বয়ংক্রিয় ডিপার্টমেন্ট তালিকা তার নিচেই থাকে, কিছুই লুকানো হয় না। বিভাগ মুছলে শুধু আপনারটাই সরে যায়।")}</span></p>
  ${cats.length ? table(["Category", "Products", "Action"], cats.map((c) => [esc(c.name), displayNumber((c.products ?? []).length) + " " + storeLabel("products"), `<span class="seller-ops-row-actions">${btn("Edit", "seller-storecat-edit", c.id)}${btn("Delete", "seller-storecat-delete", c.id, "quiet seller-ops-danger-btn")}</span>`]), 0, "seller-w3-table", ["", "seller-ops-num", "seller-ops-action"]) : sellerOpsEmpty(esc(t("No store categories yet.", "এখনো কোনো দোকান বিভাগ নেই।")), `<p><button class="solid" type="button" data-do="seller-storecat-new" data-value="">${storeLabel("New category")}</button></p>`)}</section>`;
}

/* ---------- analytics (§12) ---------- */
function analyticsPage(params) {
  /* Wave 3 (D4 §6.3): 7/14/30/90 wired to the real ?days= API.
     The cached series is used ONLY when its stamp matches the
     selected window — otherwise skeleton, never a shorter series
     labelled as the full range. Overview has its own cache keys. */
  const days = analyticsDays(params);
  const ready = cacheReady("analytics") && apiCache().analyticsDays === days;
  const a = ready ? cachedAnalytics() : null;
  const data = a?.sales_by_day ?? [];
  const sales = data.reduce((sum, d) => sum + d.sales, 0);
  const orders = data.reduce((sum, d) => sum + d.orders, 0);
  const peak = Math.max(1, ...data.map((d) => d.sales));
  const peakDay = data.length ? data.reduce((x, d) => (d.sales > x.sales ? d : x), data[0]) : null;
  const top = a?.top_products ?? [];
  const byStatus = a?.orders_by_status ?? [];
  const seg = `<span class="seller-seg" role="group" aria-label="${esc(storeLabel("Sales range"))}">${[7, 14, 30, 90].map((n) => `<a href="${route("analytics", { days: n })}"${n === days ? ` aria-current="true"` : ""}>${t(`${n}d`, `${bnDigits(n)}দিন`)}</a>`).join("")}</span>`;
  const head = `<div class="seller-ops-head"><div><h2>${storeLabel("Sales overview")}</h2><p class="muted">${t(`Last ${displayNumber(days)} days · Asia/Dhaka · gross placed orders (goods + shipping, before fees and refunds; non-cancelled only).`, `গত ${displayNumber(days)} দিন · এশিয়া/ঢাকা · মোট দেওয়া অর্ডার (পণ্য + ডেলিভারি, ফি ও রিফান্ডের আগে; শুধু বাতিল নয় এমন)।`)}</p></div><div class="seller-ops-head-actions">${seg}</div></div>`;
  const err = sellerOpsError("analytics");
  if (!ready) {
    return `<section class="surface pad seller-ops-card">${head}${err}${sellerSkelMetrics("Loading…", 4)}<div class="seller-skel-chart" role="status" aria-busy="true" aria-label="${esc(storeLabel("Loading…"))}"></div><p class="muted">${storeLabel("Loading…")}</p></section>`;
  }
  const kpis = [
    [totalSalesLabel(days), cash(sales), storeLabel("Gross placed orders · goods + shipping, before fees and refunds; all non-cancelled orders")],
    [storeLabel("Orders"), displayNumber(orders), lastDaysPlacedLabel(days)],
    [storeLabel("Average order value"), orders ? cash(Math.round(sales / orders)) : "—", aovNoteLabel(days)],
    [t("Peak day", "সর্বোচ্চ দিন"), peakDay && peakDay.sales ? cash(peakDay.sales) : cash(0), peakDay ? t(peakDay.date, bnDigits(peakDay.date)) : "—"],
  ];
  /* Chart honesty (D4 §7): bars, zero baseline, zero day = baseline
     tick only, y labels 0/mid/peak, thinned x labels, sr data table. */
  const labelEvery = days <= 7 ? 1 : days <= 14 ? 2 : days <= 30 ? 5 : 10;
  const dayLabel = (d) => {
    const dt = new Date(d.date + "T00:00:00+06:00");
    const txt = dt.toLocaleDateString(storeLanguage() === "bn" ? "bn-BD" : "en-GB", { timeZone: "Asia/Dhaka", day: "2-digit", month: "short" });
    return txt;
  };
  const chart = data.length ? `<div class="seller-w3-chart-wrap"><div class="seller-w3-chart-y" aria-hidden="true"><span>${cash(peak)}</span><span>${cash(Math.round(peak / 2))}</span><span>${cash(0)}</span></div>
  <div class="trend seller-trend seller-w3-trend" style="grid-template-columns:repeat(${data.length},minmax(0,1fr));gap:${data.length > 30 ? 2 : data.length > 14 ? 6 : 11}px" role="group" aria-label="${esc(t(`Daily gross sales, last ${days} days. Total ${cash(sales)}. Peak ${cash(peak)}${peakDay ? " on " + peakDay.date : ""}. Today ${cash(data[data.length - 1].sales)}.`, `দৈনিক মোট বিক্রি, গত ${bnDigits(days)} দিন। মোট ${cash(sales)}। সর্বোচ্চ ${cash(peak)}${peakDay ? " (" + bnDigits(peakDay.date) + ")" : ""}। আজ ${cash(data[data.length - 1].sales)}।`))}">${data.map((d, i) => { const tip = `${t(d.date, bnDigits(d.date))} · ${cash(d.sales)} · ${displayNumber(d.orders)} ${storeLabel("orders")}`; return `<div tabindex="0" role="img" aria-label="${esc(tip)}" data-tip="${esc(tip)}"><i class="${i === data.length - 1 ? "today" : ""}${d.sales === 0 ? " is-zero" : ""}" style="height:${d.sales === 0 ? 2 : Math.max(6, (d.sales / peak) * 90)}%"></i><small>${i === data.length - 1 ? storeLabel("Today") : i % labelEvery === 0 ? esc(dayLabel(d)) : ""}</small></div>`; }).join("")}</div></div>
  ${chartValuesHTML(data, peak)}
  <p class="muted">${esc(a?.sales_definition ? storeLabel(a.sales_definition) : storeLabel("Gross placed orders (before fees and refunds)."))} ${t("Today highlighted.", "আজকের দিনটি আলাদা করে দেখানো হয়েছে।")} ${t(`Conversion rate isn't shown — visitors aren't tracked.`, "রূপান্তরের হার দেখানো হয় না — ভিজিটর ট্র্যাক করা হয় না।")}</p>
  ${sales === 0 ? `<p class="muted">${t("No sales in this range yet — the chart fills in as orders arrive.", "এই সময়ে এখনো কোনো বিক্রি হয়নি — অর্ডার এলে চার্ট ভরে উঠবে।")}</p>` : ""}
  <table class="sr-only"><caption>${t(`Daily sales, last ${days} days`, `দৈনিক বিক্রি, গত ${bnDigits(days)} দিন`)}</caption><thead><tr><th scope="col">${storeLabel("Date")}</th><th scope="col">${storeLabel("Sales")}</th><th scope="col">${storeLabel("Orders")}</th></tr></thead><tbody>${data.map((d) => `<tr><td>${t(d.date, bnDigits(d.date))}</td><td>${cash(d.sales)}</td><td>${displayNumber(d.orders)}</td></tr>`).join("")}</tbody></table>`
  : `<p class="muted">${storeLabel("No sales yet — the chart fills in as orders arrive.")}</p>`;
  return `<section class="surface pad seller-ops-card">${head}${err}
  <div class="metric-grid seller-kpis seller-w3-kpis">${kpis.map(([n, v, note]) => `<article class="surface metric seller-kpi"><span class="seller-kpi-label">${n}</span><strong>${v}</strong><small>${note}</small></article>`).join("")}</div>
  ${chart}
  <p class="muted seller-ops-cap-note">${storeLabel("No sales-report export for the selected range yet — export the products, orders and transactions CSVs separately from their own pages.")}</p></section>
  <div class="seller-w3-split"><section class="surface pad seller-ops-card">${w3Head(storeLabel("Top products"), t(`Post-discount goods revenue, shipping excluded, last ${displayNumber(days)} days. Ranked by units.`, `ছাড়ের পর পণ্যের আয়, ডেলিভারি বাদে, গত ${displayNumber(days)} দিন। ইউনিট অনুযায়ী সাজানো।`))}${top.length ? table(["#", "Product", "Units", "Revenue"], top.map((pr, i) => [displayNumber(i + 1), `<span class="seller-ops-cell-main" title="${esc(pr.name)}">${esc(pr.name)}</span>`, displayNumber(pr.qty ?? 0), cash(pr.revenue ?? 0)]), 0, "seller-w3-table", ["seller-ops-num", "", "seller-ops-num", "seller-ops-num"]) : sellerOpsEmpty(esc(t("No top products in this range yet.", "এই সময়ে এখনো কোনো শীর্ষ পণ্য নেই।")))}${a?.top_products_definition ? `<p class="muted seller-ops-cap-note">${esc(storeLabel(a.top_products_definition))}</p>` : ""}</section>
  <section class="surface pad seller-ops-card">${w3Head(storeLabel("Orders by status"), t("All time, not just the selected range.", "সব সময়ের, শুধু বেছে নেওয়া সময়ের নয়।"))}${byStatus.length ? table(["Status", "Orders"], byStatus.map((st) => [badge(apiOrderLabel(st.status), orderTone(st.status)), displayNumber(st.count ?? 0)]), 0, "seller-w3-table", ["", "seller-ops-num"]) : sellerOpsEmpty(esc(t("No orders by status yet.", "এখনো অবস্থা অনুযায়ী কোনো অর্ডার নেই।")))}</section></div>
  <section class="surface pad seller-ops-card">${w3Head(storeLabel("Traffic & search"))}<p class="muted">${storeLabel("Traffic sources and top search terms aren’t available yet. Per-product views, click-through rate and conversion are not shown either — the Top products table shows units and revenue only.")}</p></section>`;
}

/* ---------- messages (§13) ---------- */
/* No messaging API exists yet — no server inbox, no threads, no replies.
   Show that honestly instead of localStorage threads that were never
   sent anywhere (Phase 3: messaging API). */
function messagesPage() {
  return w3Unavailable("messages",
    t("Messaging isn't available yet", "বার্তা পাঠানো এখনো উপলব্ধ নয়"),
    storeLabel("Buyer–seller messaging isn’t available yet, so no messages can be sent or received here. Buyers cannot message this store yet, and there are no auto-reply rules, read receipts, photo attachments or measured response rate."),
    `<a class="quiet" href="${route("guides")}">${t("Contact seller support", "বিক্রেতা সহায়তায় যোগাযোগ করুন")}</a>`);
}

/* ---------- customers & reviews (§14, §17 feedback) ---------- */
function customersPage(params) {
  /* L4-B P2-1: customers come from the seller's REAL orders
     (GET /seller/orders, first 100), grouped by buyer name + city.
     Notes stay browser-local, keyed by buyer name. */
  const orders = cachedCustomerOrders();
  const ordersTotal = apiCache().customerOrdersTotal ?? null;
  const notes = Object.fromEntries(read("seller-customers", []).map((c) => [c.name, c.notes ?? ""]));
  const byBuyer = new Map();
  for (const o of orders) {
    const name = (o.buyer ?? "").trim() || "Buyer";
    const key = name.toLowerCase() + " ‖ " + (o.city ?? "");
    const cur = byBuyer.get(key) ?? { name, city: o.city ?? "", orders: 0, spent: 0, lastOrder: "" };
    cur.orders += 1;
    cur.spent += Number(o.total ?? 0);
    if (!cur.lastOrder || String(o.createdAt ?? "") > cur.lastOrder) cur.lastOrder = o.createdAt ?? "";
    byBuyer.set(key, cur);
  }
  const segmentFor = (n) => (n >= 5 ? "VIP" : n >= 2 ? "Regular" : "New");
  const seg = params.get("seg") ?? "";
  const all = [...byBuyer.values()].map((c) => ({ ...c, segment: segmentFor(c.orders) }));
  const rows = seg ? all.filter((c) => c.segment === seg) : all;
  const disclosure = ordersTotal != null && ordersTotal > orders.length ? showingBuyersLabel(orders.length, ordersTotal) : "";
  return `<section class="surface pad seller-ops-card">${w3Head(storeLabel("Customer list"), `${storeLabel("Buyers from your orders")}${disclosure}. ${storeLabel("Segments are by order count: New (1 order), Regular (2–4), VIP (5+).")}`)}
  ${sellerOpsError("customers")}
  <form class="seller-filters seller-ops-toolbar" action="/commerce.html"><input type="hidden" name="view" value="seller"><input type="hidden" name="tab" value="customers">
  <label>${storeLabel("Segment")}<select name="seg"><option value="">${storeLabel("All segments")}</option>${["New", "Regular", "VIP"].map((x) => `<option value="${x}" ${x === seg ? "selected" : ""}>${storeLabel(x)}</option>`).join("")}</select></label><button class="quiet" type="submit">${storeLabel("Apply")}</button><span class="muted seller-ops-toolbar-count">${cacheReady("customerOrders") ? resultCount(rows.length) : ""}</span></form>
  <div class="seller-cls-reserve">${!cacheReady("customerOrders") ? sellerSkelRows("Loading customers…", 4) : rows.length ? table(["Customer", "City", "Orders", "Total spent", "Last order", "Segment", "Notes", "Action"], rows.map((c) => [
    `<span class="seller-ops-cell-main" title="${esc(c.name)}">${esc(c.name)}</span>`, esc(localCity(c.city)), displayNumber(c.orders), cash(c.spent), c.lastOrder ? fmtDate(c.lastOrder) : "—",
    badge(c.segment, w3Tone(c.segment)),
    `<span class="seller-w3-notes" title="${esc(notes[c.name] || "")}">${esc(notes[c.name] || "—")}</span>`,
    `<span class="seller-ops-row-actions">${btn("Edit notes", "seller-customer-notes", c.name)}<a class="quiet" href="${route("orders", { q: c.name })}" aria-label="${t(`View orders from ${esc(c.name)}`, `${esc(c.name)}-এর অর্ডার দেখুন`)}">${storeLabel("View orders")} ↗</a></span>`]),
    0, "seller-w3-customers-table", ["", "", "seller-ops-num", "seller-ops-num", "", "", "seller-w3-notes-col", "seller-ops-action"])
    : seg && all.length ? sellerOpsEmpty(esc(t(`No ${seg} customers yet.`, `এখনো কোনো ${storeLabel(seg)} ক্রেতা নেই।`)))
    : sellerOpsEmpty(esc(storeLabel("No customers yet — buyers will appear here after their first order.")))}</div>
  ${w3LocalNote(t("Customer notes are saved in this browser only.", "ক্রেতার নোট শুধু এই ব্রাউজারেই সংরক্ষিত হয়।"))}</section>`;
}
function reviewsPage() {
  const replies = read("seller-feedback-replies", {});
  /* Loop 9 K2: REAL reviews from GET /seller/reviews — rating + count
     come from that same response, never a static demo list. */
  const reviews = cachedSellerReviews();
  const total = apiCache().sellerReviewsTotal ?? null;
  const rating = apiCache().sellerStoreRating ?? null;
  const count = apiCache().sellerReviewCount ?? null;
  const shown = reviews?.length ?? 0;
  const starsFor = (n) => {
    const v = Math.max(0, Math.min(5, Math.round(Number(n) || 0)));
    return "★".repeat(v) + "☆".repeat(5 - v);
  };
  const summary = !cacheReady("sellerReviews")
    ? `<p class="muted" role="status">${storeLabel("Loading reviews…")}</p>`
    : rating != null
      ? `<div class="seller-w3-rating"><strong>${t(Number(rating).toFixed(1), bnDigits(Number(rating).toFixed(1)))}</strong><span class="stars" aria-hidden="true">${starsFor(rating)}</span><span class="muted">(${reviewsLabel(count ?? shown)})</span></div>`
      : `<div class="seller-w3-rating"><strong>${t("Not rated yet", "এখনো রেটিং পায়নি")}</strong></div>`;
  return `<section class="surface pad seller-ops-card">${w3Head(storeLabel("Store reviews"))}${sellerOpsError("reviews")}
  <div class="seller-w3-review-summary">${summary}
  <dl class="facts seller-w3-dsr"><div><dt>${storeLabel("Item as described")}</dt><dd>—</dd></div><div><dt>${storeLabel("Communication")}</dt><dd>—</dd></div><div><dt>${storeLabel("Shipping speed")}</dt><dd>—</dd></div><div><dt>${storeLabel("Positive feedback")}</dt><dd>—</dd></div></dl></div>
  <p class="muted">${storeLabel("The 3-dimension breakdown (Item as described / Communication / Shipping speed) and positive-feedback % aren’t available yet — reviews are never aggregated to store level.")}</p>
  <div class="seller-reviews-list">${!cacheReady("sellerReviews") ? sellerSkelNotes("Loading reviews…", 3) : !reviews.length ? sellerOpsEmpty(esc(storeLabel("No reviews yet — reviews from buyers will appear here."))) : `${reviews.map((r) => `<article class="seller-review seller-w3-review"><p class="seller-w3-review-head"><span class="stars" role="img" aria-label="${esc(t(`Rated ${displayNumber(Math.round(Number(r.rating) || 0))} of 5`, `৫-এর মধ্যে ${displayNumber(Math.round(Number(r.rating) || 0))} রেটিং`))}">${starsFor(r.rating)}</span>${r.title ? `<strong>${esc(r.title)}</strong>` : ""}${r.verified_purchase ? badge("Verified purchase", "done") : ""}</p><p class="seller-w3-review-body">${esc(r.body ?? "")}</p><small class="muted"><a href="${url("product", { id: r.product_id })}">${esc(r.product_name ?? storeLabel("Product"))} ↗</a> · ${esc(r.buyer_name ?? storeLabel("Buyer"))}${r.created_at ? ` · ${fmtDate(r.created_at)}` : ""}${r.helpful_count ? ` · ${helpfulLabel(r.helpful_count)}` : ""}</small>${replies[r.id] ? `<p class="seller-reply seller-w3-reply"><strong>${t("Your reply (this browser only):", "আপনার উত্তর (শুধু এই ব্রাউজারে):")}</strong> ${esc(replies[r.id])}</p>` : ""}<details class="seller-w3-reply-box"><summary>${replies[r.id] ? t("Edit reply", "উত্তর বদলান") : storeLabel("Reply")}</summary><form class="suite-form" data-form="seller-feedback-reply"><input type="hidden" name="index" value="${esc(r.id)}"><label>${storeLabel("Reply")}<textarea name="reply" rows="2" maxlength="300" required>${esc(replies[r.id] ?? "")}</textarea></label>${w3LocalNote(storeLabel("Replies are saved in this browser only — buyers don’t see them yet."))}<button class="solid">${storeLabel("Save reply")}</button></form></details></article>`).join("")}${total != null && total > shown ? `<p class="muted">${showingReviewsLabel(shown, total)}</p>` : ""}`}</div></section>`;
}

/* ---------- Q&A (Loop 9 K2) ----------
   Buyer questions on the seller's own products (GET /seller/qa).
   There is no seller-answer flow — every answer is null — so the tab
   lists questions with an honest "awaiting an answer" status and a
   link to the product page, and builds no reply UI. */
function qaPage() {
  const questions = cachedSellerQuestions();
  const total = apiCache().sellerQuestionsTotal ?? null;
  const shown = questions?.length ?? 0;
  return `<section class="surface pad seller-ops-card">${w3Head(storeLabel("Q&A"), storeLabel("Questions buyers asked about your products. Seller replies aren’t available yet — you can view the question on the product page."), total != null ? `<span class="muted">${resultCount(total)}</span>` : "")}
  ${sellerOpsError("qa")}
  <div class="seller-cls-reserve">${!cacheReady("sellerQuestions") ? sellerSkelNotes("Loading questions…", 3) : !questions.length ? sellerOpsEmpty(esc(storeLabel("No questions yet — buyer questions about your products will appear here."))) : `${questions.map((q) => `<article class="seller-review seller-w3-review"><p><strong>${esc(q.question ?? "")}</strong></p><small class="muted"><a href="${url("product", { id: q.product_id })}#product-tabs">${esc(q.product_name ?? "Product")} ↗</a> · ${esc(q.asker_name ?? "Buyer")}${q.created_at ? ` · ${fmtDate(q.created_at)}` : ""}</small><p>${badge("Awaiting an answer from the seller", "attention")}</p></article>`).join("")}${total != null && total > shown ? `<p class="muted">${showingQuestionsLabel(shown, total)}</p>` : ""}`}</div></section>`;
}

/* ---------- finances (§15) ---------- */
function financesPage() {
  const fin = cachedFinances();
  const profile = storeProfile(activeStoreId());
  const withdrawals = cachedWithdrawals();
  const withdrawalsTotal = apiCache().withdrawalsTotal ?? withdrawals.length;
  const pendingCount = withdrawals.filter((w) => w.status === "pending").length;
  const available = fin?.available_balance ?? 0;
  const withdrawBlocked = !fin ? t("Loading…", "লোড হচ্ছে…")
    : available <= 0 ? t("No available balance yet", "এখনো কোনো উপলব্ধ ব্যালেন্স নেই")
    : pendingCount >= 5 ? t("5 payout requests already pending — cancel one or wait", "ইতিমধ্যে ৫টি পেআউটের অনুরোধ অপেক্ষমাণ — একটি বাতিল করুন বা অপেক্ষা করুন")
    : "";
  /* Wave 3 (D4 §6.1): balance strip first (available is the only
     withdrawable figure; pending is not-yet-earned), then the
     gross − fee − refunded = net − withdrawn equation, then tables.
     Payout account masked (method + last 4); full number only in
     the Edit payout modal. Withdrawals move no real money. */
  const balanceStrip = `<section class="surface pad seller-ops-card">${sellerOpsError("finances")}
  <div class="seller-w3-balance">
    <div class="seller-w3-balance-main"><span class="seller-kpi-label">${storeLabel("Available balance (net, completed orders)")}</span><strong>${fin ? cash(fin.available_balance) : "—"}</strong><small class="muted">${fin ? t("Net of completed orders minus withdrawals. This is the amount you can request.", "সম্পন্ন অর্ডারের নিট থেকে উত্তোলন বাদে। এই পরিমাণই আপনি অনুরোধ করতে পারেন।") : storeLabel("Loading…")}</small></div>
    <div class="seller-w3-balance-pending"><span class="seller-kpi-label">${storeLabel("Pending balance (all placed orders awaiting completion)")}</span><strong>${fin ? cash(fin.pending_payout) : "—"}</strong><small class="muted">${fin ? storeLabel("Net value of orders placed, confirmed, shipped or delivered — not yet completed · fee is 5% of the goods total after refunds, excluding shipping · moves to Available balance when the order completes") : storeLabel("Loading…")}</small></div>
    <div class="seller-w3-balance-action"><span class="seller-kpi-label">${storeLabel("Payout method")}</span><strong class="seller-w3-masked">${maskedPayout(profile)}</strong>
    <button class="solid" type="button" data-do="seller-withdraw" data-value="" ${withdrawBlocked ? "disabled" : ""}>${storeLabel("Request payout")}</button>
    ${withdrawBlocked ? `<small class="muted">${esc(withdrawBlocked)}</small>` : ""}
    <small class="muted">${storeLabel("Withdrawals are not live yet — a request records a pending payout, no real money moves.")}</small></div>
  </div></section>`;
  const eq = fin ? [
    [t("Gross revenue", "মোট আয়"), fin.gross_revenue, storeLabel("Goods total of completed orders, before fee and refunds"), ""],
    [t("Nook fee (5%)", "Nook ফি (৫%)"), fin.fee_5_percent, t("5% per completed order after refunds, excl. shipping, rounded down per order", "প্রতি সম্পন্ন অর্ডারে রিফান্ডের পর ৫%, ডেলিভারি বাদে, প্রতি অর্ডারে নিচের দিকে রাউন্ড করা"), "−"],
    [storeLabel("Refunded (completed orders)"), fin.refunded_total ?? 0, storeLabel("Refunds on completed orders"), "−"],
    [t("Net revenue", "নিট আয়"), fin.net_revenue, storeLabel("Completed orders · gross − fee − refunded"), "="],
    [storeLabel("Withdrawn (pending + completed)"), fin.withdrawn_total ?? 0, storeLabel("Pending + completed withdrawals"), "−"],
  ] : null;
  const equation = `<section class="surface pad seller-ops-card">${w3Head(t("How your balance is worked out", "আপনার ব্যালেন্স কীভাবে হিসাব হয়"))}
  ${eq ? `<div class="seller-w3-equation">${eq.map(([n, v, cap, op]) => `${op ? `<span class="seller-w3-eq-op" aria-hidden="true">${op}</span>` : ""}<div class="seller-w3-eq-cell"><span>${n}</span><strong>${cash(v)}</strong><small class="muted">${cap}</small></div>`).join("")}</div>
  <p class="muted seller-ops-cap-note">${storeLabel("Nook charges a 5% marketplace fee on completed orders. No listing fee.")} ${t("Fee is 5% of the goods total after refunds, excluding shipping. Balances are floored at ৳0.", "ফি হলো রিফান্ডের পর পণ্যের মোটের ৫%, ডেলিভারি বাদে। ব্যালেন্স ৳০-এর নিচে নামে না।")} ${t("The fee is worked out per order — 5% of that order's goods total after refunds, rounded down to a whole taka — and the per-order fees are added up. So the total fee can differ by a few taka from 5% of the overall total.", "ফি প্রতি অর্ডারে হিসাব হয় — ওই অর্ডারের রিফান্ডের পর পণ্যের মোটের ৫%, পূর্ণ টাকায় নিচের দিকে রাউন্ড করে — এবং প্রতি-অর্ডারের ফিগুলো যোগ করা হয়। তাই মোট ফি সামগ্রিক মোটের ৫% থেকে কয়েক টাকা আলাদা হতে পারে।")}</p>`
  : sellerSkelMetrics("Loading…", 4)}</section>`;
  const shownW = withdrawals.slice(0, w3ShowWithdrawals);
  const payouts = `<section class="surface pad seller-ops-card">${w3Head(t("Payout requests", "পেআউটের অনুরোধ"), "", fin && fin.pending_withdrawals > 0 ? `<span class="suite-badge attention">${storeLabel("Pending withdrawals total")} ${cash(fin.pending_withdrawals)}</span>` : "")}
  <p class="muted">${t("There is no escrow hold on Nook — completed orders count as net revenue immediately. Payout requests record as pending and no real money moves yet; once payouts are live, Seller Terms set 1–2 working days.", "Nook-এ কোনো এসক্রো হোল্ড নেই — সম্পন্ন অর্ডার সঙ্গে সঙ্গে নিট আয় হিসেবে গণনা হয়। পেআউটের অনুরোধ অপেক্ষমাণ হিসেবে রেকর্ড হয় এবং এখনো কোনো আসল টাকা লেনদেন হয় না; পেআউট চালু হলে বিক্রেতার শর্তাবলি অনুযায়ী ১–২ কর্মদিবস লাগবে।")}</p>
  ${!cacheReady("withdrawals") ? sellerSkelRows("Loading withdrawal history…", 3) : withdrawals.length ? table(["Reference", "Amount", "Method", "Status", "Date", "Action"], shownW.map((w) => [
    esc(w.reference), cash(w.amount), esc(storeLabel(w.method)), badge(WITHDRAWAL_STATUS_LABEL[w.status] ?? w.status, w3Tone(w.status)),
    esc(fmtDate(w.created_at)),
    w.status === "pending" ? `<span class="seller-ops-row-actions">${btn("Cancel", "seller-withdrawal-cancel", w.reference)}</span>` : "—",
  ]), 0, "seller-w3-table", ["", "seller-ops-num", "", "", "", "seller-ops-action"]) + w3ShowMore("withdrawals", shownW.length, withdrawals.length) + (withdrawalsTotal > withdrawals.length ? `<p class="muted seller-ops-cap-note">${t(`Showing the latest ${displayNumber(withdrawals.length)} of ${displayNumber(withdrawalsTotal)} payout requests.`, `সর্বশেষ ${displayNumber(withdrawals.length)}টি দেখানো হচ্ছে (মোট ${displayNumber(withdrawalsTotal)}টি পেআউটের অনুরোধ)।`)}</p>` : "")
  : sellerOpsEmpty(esc(t("No payout requests yet. Requests you make will appear here as Pending.", "এখনো কোনো পেআউটের অনুরোধ নেই। আপনার অনুরোধগুলো এখানে অপেক্ষমাণ হিসেবে দেখা যাবে।")))}</section>`;
  const perOrder = fin?.per_order ?? [];
  const shownT = perOrder.slice(0, w3ShowTransactions);
  const transactions = `<section class="surface pad seller-ops-card">${w3Head(storeLabel("Transactions"), t("Completed orders only. Goods total excludes shipping. Net = goods − refund − 5% fee on the remainder.", "শুধু সম্পন্ন অর্ডার। পণ্যের মোটে ডেলিভারি নেই। নিট = পণ্য − রিফান্ড − বাকির ওপর ৫% ফি।"), `<button class="quiet" type="button" data-do="seller-export-transactions" data-value="">${storeLabel("Export CSV")}</button>`)}
  ${!cacheReady("finances") ? sellerSkelRows("Loading transactions…") : perOrder.length ? table(["Order", "Goods total", "Fee (5%)", "Refunded", "Net", "Status"], shownT.map((o) => [esc(o.order_number), cash(o.total), cash(o.fee), cash(o.refunded ?? 0), `<strong>${cash(o.net)}</strong>`, badge(apiOrderLabel(o.status), orderTone(o.status))]), 0, "seller-w3-table", ["", "seller-ops-num", "seller-ops-num", "seller-ops-num", "seller-ops-num", ""]) + w3ShowMore("transactions", shownT.length, perOrder.length)
  : sellerOpsEmpty(esc(t("No transactions yet.", "এখনো কোনো লেনদেন নেই।")))}</section>`;
  return balanceStrip + equation + payouts + transactions;
}

/* ---------- shipping (§16) ---------- */
/* Shipping templates live in this browser only (the seller API has no
   shipping-template endpoint) — but a fresh seller had none stored, so
   the Step-5 dropdown rendered with zero options and nothing could be
   picked. Seed one correct default once, using the Nook rates already
   in the codebase (Dhaka ৳60 / outside Dhaka ৳120, free on orders of ৳1,500 or more).
   The seeded flag keeps a deliberate delete-all from re-seeding. */
const DEFAULT_SHIPPING_TEMPLATE = {
  id: "TPL-STD",
  name: "Standard delivery",
  zones: [
    { zone: "Dhaka", rate: 60, window: "1–2 days" },
    { zone: "Outside Dhaka", rate: 120, window: "2–4 days" },
  ],
  freeOver: 1500,
  isDefault: true,
};
const shippingTemplates = () => {
  const stored = read("seller-shipping-templates", []);
  if (stored.length) return stored;
  if (read("seller-shipping-templates-seeded", false)) return stored;
  const seeded = [DEFAULT_SHIPPING_TEMPLATE];
  write("seller-shipping-templates", seeded);
  write("seller-shipping-templates-seeded", true);
  return seeded;
};
/* Council L15 (FE-3, E4 P3-2): the seeded default template + handling
   options rendered raw English in BN ("Standard delivery / Dhaka ৳60 ·
   1–2 days", "1 day"). Localise at render only — stored values stay
   English so saved templates/settings keep matching. Unknown seller
   names/zones/windows fall back to themselves via storeLabel()/the
   window pattern check. */
const shippingZoneLabel = (zone) => t(zone, { Dhaka: "ঢাকা", "Outside Dhaka": "ঢাকার বাইরে" }[zone] ?? storeLabel(zone));
const shippingWindowLabel = (window_) => /^\d+(–\d+)? days?$/.test(String(window_ ?? "").trim())
  ? t(window_, bnDigits(String(window_).replace(/days?/, "দিন")))
  : window_;
const handlingLabel = (h) => t(h, { "Same day": "একই দিনে", "1 day": "১ দিন", "2 days": "২ দিন" }[h] ?? h);
function shippingPage() {
  const data = shippingTemplates();
  const settings = read("seller-shipping-settings", { handling: "1 day", shipFrom: "Dhaka", note: "" });
  /* Wave 2 (D2 §7.3): honest logistics — templates/settings are
     browser-local, couriers are a per-order pick-list with no live
     connection, and the truthful shipment queue is Orders filtered
     to Shipped. No logos, no "connected" state, no ETA/timeline.
     The delivery note is NOT read anywhere outside seller.js
     (verified by grep), so its label no longer claims buyers see it. */
  const zoneCell = (tpl, zoneName) => {
    const z = (tpl.zones ?? []).find((x) => x.zone === zoneName) ?? (tpl.zones ?? [])[zoneName === "Dhaka" ? 0 : 1];
    return z ? `${cash(z.rate)} <span class="muted">· ${esc(shippingWindowLabel(z.window))}</span>` : "—";
  };
  const localNote = `<p class="muted seller-ops-local-note">${t("Saved in this browser only — buyers don't see these settings yet, and another device won't have them.", "শুধু এই ব্রাউজারেই সংরক্ষিত — ক্রেতারা এখনো এই সেটিংস দেখেন না, আর অন্য ডিভাইসেও এগুলো থাকবে না।")}</p>`;
  return `<section class="surface pad seller-ops-card"><div class="seller-ops-head"><div><h2>${storeLabel("Shipping templates")}</h2></div><div class="seller-ops-head-actions"><button class="solid" type="button" data-do="seller-template-new" data-value="">${storeLabel("Add template")}</button></div></div>
  ${data.length ? table(["Template", "Dhaka", "Outside Dhaka", "Free over", "Default", "Action"], data.map((tpl) => [
    `<span class="seller-ops-cell-main">${esc(storeLabel(tpl.name))}</span>${tpl.isDefault ? ` <span class="seller-ops-default-inline">${badge("Default", "progress")}</span>` : ""}`,
    zoneCell(tpl, "Dhaka"),
    zoneCell(tpl, "Outside Dhaka"),
    tpl.freeOver ? cash(tpl.freeOver) : storeLabel("Never"),
    tpl.isDefault ? badge("Default", "progress") : "—",
    `<span class="seller-ops-row-actions">${btn("Edit", "seller-template-edit", tpl.id)}${btn("Delete", "seller-template-delete", tpl.id, "quiet seller-ops-danger-btn")}</span>`]),
    0, "shipping-table", ["", "seller-ops-num", "seller-ops-num", "seller-ops-num seller-ops-hide-sm", "seller-ops-hide-sm", "seller-ops-action"]) : sellerOpsEmpty(esc(storeLabel("No shipping templates yet.")), `<p><button class="solid" type="button" data-do="seller-template-new" data-value="">${storeLabel("Add template")}</button></p>`)}
  ${localNote}</section>
  <section class="surface pad seller-ops-card"><h2>${storeLabel("Courier partners")}</h2><p class="muted">${storeLabel("No live courier connection exists — a courier is chosen per order and the tracking number is recorded on the order (Orders → Manage).")}</p>
  <div class="seller-ops-chips">${COURIERS.map((c) => `<span class="seller-ops-chip is-static">${esc(c)}</span>`).join("")}</div>
  <p class="muted">${t("Chosen per order in Orders → Manage. No live tracking connection.", "প্রতিটি অর্ডারে অর্ডার → পরিচালনা করুন থেকে বেছে নেওয়া হয়। কোনো লাইভ ট্র্যাকিং সংযোগ নেই।")}</p>
  <p><a class="quiet" href="${route("orders", { status: "shipped" })}">${t("View shipped orders", "পাঠানো অর্ডারগুলো দেখুন")}</a></p></section>
  <section class="surface pad seller-ops-card"><h2>${storeLabel("Delivery settings")}</h2><form class="suite-form seller-ops-settings-form" data-form="seller-shipping-settings">
  <label>${storeLabel("Handling time")}<select name="handling">${["Same day", "1 day", "2 days"].map((h) => `<option value="${h}" ${h === settings.handling ? "selected" : ""}>${handlingLabel(h)}</option>`).join("")}</select></label>
  <label>${storeLabel("Ship from (city)")}<select name="shipFrom">${CITIES.map((c) => `<option value="${c}" ${c === settings.shipFrom ? "selected" : ""}>${storeLabel(c)}</option>`).join("")}</select></label>
  <label class="seller-ops-settings-note">${t("Note for buyers (not shown yet)", "ক্রেতাদের জন্য নোট (এখনো দেখানো হয় না)")}<textarea name="note" rows="2" maxlength="200">${esc(settings.note)}</textarea><small class="muted">${t("Saved in this browser only — buyers don't see this note yet.", "শুধু এই ব্রাউজারেই সংরক্ষিত — ক্রেতারা এখনো এই নোট দেখেন না।")}</small></label>
  <button class="solid">${storeLabel("Save delivery settings")}</button></form>${localNote}</section>`;
}

/* ---------- performance (§17) ---------- */
function performancePage() {
  /* Wave 3 (D4 §6.4): no score/gauge/DSR exists — say so once, as a
     scannable list. Recent feedback is the only real data here. */
  /* Loop 52 FE-3 (#19, E4 P3-2): these labels had no BN dictionary
     entry, so BN performance showed them fully in English. t() pairs
     inline (store-language.js is outside this wave's files). */
  const notTracked = [["Response rate", "সাড়া দেওয়ার হার"], ["Shipping rate", "পাঠানোর হার"], ["Dispute rate", "বিরোধের হার"], ["Cancellation rate", "বাতিলের হার"], ["Badges", "ব্যাজ"], ["Detailed seller ratings (DSR)", "বিস্তারিত বিক্রেতা রেটিং (ডিএসআর)"], ["Positive feedback", "ইতিবাচক মতামত"]];
  const reviews = cachedSellerReviews() ?? [];
  const rating = apiCache().sellerStoreRating ?? null;
  const count = apiCache().sellerReviewCount ?? null;
  return `<section class="surface pad seller-ops-card">${w3Head(storeLabel("Seller score"))}
  <p class="muted">${storeLabel("Seller score, response and shipping rates, dispute and cancellation rates, and badges aren’t available yet — nothing is shown here until they are.")}</p>
  <dl class="seller-w3-not-tracked">${notTracked.map(([en, bn]) => `<div><dt>${t(en, bn)}</dt><dd>${badge("Not available yet", "neutral")}</dd></div>`).join("")}</dl>
  <p class="muted">${storeLabel("Item as described / Communication / Shipping speed — no 3-dimension breakdown is available yet, and there is no positive-feedback % or feedback-history table.")}</p></section>
  <div class="seller-w3-split">
  <section class="surface pad seller-ops-card">${w3Head(storeLabel("Nook Choice eligibility"))}
  <p class="muted">${t("No eligibility check exists yet.", "এখনো কোনো যোগ্যতা যাচাই নেই।")} ${storeLabel("Nook has no Choice eligibility check yet. For reference, other marketplaces typically require ~95% positive feedback, 500+ orders and 6 months of history — Nook does not enforce any of these today.")}</p></section>
  <section class="surface pad seller-ops-card">${w3Head(storeLabel("Health Check"))}
  <p class="muted">${storeLabel("No violation or health data is available yet — no violation record, no penalty points, no risk flags and no optimisation suggestions exist on Nook. The Guides tab lists the rules that would be enforced.")}</p>
  <p><a class="quiet" href="${route("guides")}">${storeLabel("Seller guides & policies")} →</a></p></section></div>
  <section class="surface pad seller-ops-card">${w3Head(storeLabel("Recent feedback"), rating != null ? `${storeLabel("Store rating")}: ${t(Number(rating).toFixed(1), bnDigits(Number(rating).toFixed(1)))} ★ (${reviewsLabel(count ?? reviews.length)})` : "", `<a class="quiet" href="${route("reviews")}">${storeLabel("See all reviews & reply ↗")}</a>`)}
  ${sellerOpsError("performance")}
  ${!cacheReady("sellerReviews") ? sellerSkelNotes("Loading reviews…", 3) : reviews.length ? reviews.slice(0, 5).map((r) => { const v = Math.max(0, Math.min(5, Math.round(Number(r.rating) || 0))); return `<article class="seller-review seller-w3-review"><p class="seller-w3-review-head"><span class="stars" role="img" aria-label="${esc(t(`Rated ${displayNumber(v)} of 5`, `৫-এর মধ্যে ${displayNumber(v)} রেটিং`))}">${"★".repeat(v)}${"☆".repeat(5 - v)}</span>${r.title ? `<strong>${esc(r.title)}</strong>` : ""}</p><p class="seller-w3-review-body">${esc(r.body ?? "")}</p><small class="muted">${esc(r.product_name ?? "")}${r.created_at ? ` · ${fmtDate(r.created_at)}` : ""}</small></article>`; }).join("") : sellerOpsEmpty(esc(storeLabel("No reviews yet — reviews from buyers will appear here.")))}</section>`;
}

/* ---------- notifications (§18) ---------- */
/* Loop 3 W3: the real server feed (GET /api/v1/notifications) —
   unread state, timestamps, and links to the order / seller tab the
   notification is about. A notification is created for the seller
   when an order is placed on their store (orders.rs checkout). */
/* Loop 20 P3: the feed is paged (GET /api/v1/notifications supports
   page/per_page/total/total_pages) — the old code fetched per_page=100
   once, so older notifications were unreachable and the badge counted
   only the loaded page. Load-more appends the next page to the cached
   feed; the badge reads the true unread count from
   GET /api/v1/notifications/unread-count (see refreshSellerTab). */
let notificationsLoadingMore = false;
/* Council L6 (FX6-FE-A, E3-P2-2): how many notification pages the
   Seller Center tab has loaded (100 rows each) — mirrors the buyer
   tab's notifPage in suite.js. The Loop 20 append-on-click pager
   reached 665 inside one visit, but any refetch (Overview prefetch,
   tab revisit, mark-read) overwrote the merged cache with page 1
   only, collapsing the tail back to 100. Every notifications fetch
   now re-fetches pages 1..sellerNotifPage, so the loaded tail
   survives repaints. Deliberately NOT reset on tab leave (unlike the
   buyer tab): the Overview prefetch shares this feed, and resetting
   would collapse the tail on every Overview visit. Persisted in
   localStorage (like the feed cache itself) so a full reload also
   re-fetches the loaded pages instead of collapsing to page 1 — the
   in-memory counter alone died on every reload. */
let sellerNotifPage = Math.max(1, Number(read("seller-notifications-pages", 1)) || 1);
async function fetchSellerNotificationsFeed() {
  const lang = storeLanguage() === "bn" ? "&lang=bn" : "";
  const first = await api(`/api/v1/notifications?page=1&per_page=100${lang}`, { auth: true });
  const seen = new Set((first?.items ?? []).map((n) => n.id));
  const items = [...(first?.items ?? [])];
  let total = first?.total ?? items.length;
  let totalPages = first?.total_pages ?? 1;
  for (let pg = 2; pg <= sellerNotifPage && pg <= totalPages; pg++) {
    const nxt = await api(`/api/v1/notifications?page=${pg}&per_page=100${lang}`, { auth: true });
    for (const n of nxt?.items ?? []) if (!seen.has(n.id)) { seen.add(n.id); items.push(n); }
    total = nxt?.total ?? total;
    totalPages = nxt?.total_pages ?? totalPages;
  }
  return { ...(first ?? {}), items, total, page: Math.min(sellerNotifPage, totalPages), per_page: 100, total_pages: totalPages };
}
async function loadMoreNotifications() {
  if (notificationsLoadingMore || !sellerFetchesAllowed()) return;
  const feed = apiCache().notifications ?? null;
  if (feed?.total_pages != null && sellerNotifPage >= feed.total_pages) return;
  notificationsLoadingMore = true;
  try {
    sellerNotifPage += 1;
    write("seller-notifications-pages", sellerNotifPage);
    saveApiCache({ notifications: await fetchSellerNotificationsFeed() });
    repaintSeller();
  } catch {
    /* Leave the loaded pages up; roll the counter back so the next
       click retries the page that failed instead of skipping it. */
    sellerNotifPage = Math.max(1, sellerNotifPage - 1);
    write("seller-notifications-pages", sellerNotifPage);
  }
  notificationsLoadingMore = false;
}
/* L42 FE-3: mark-read POST raced the link navigation and was lost
   (E4 observed no write). Intercept: POST first (800 ms cap so a
   hung request never traps the seller), then navigate. */
window.nookNotifRead = (event, el) => {
  event.preventDefault();
  const href = el.getAttribute("href");
  el.classList.remove("unread");
  el.querySelector(".seller-nav-dot")?.remove();
  const go = () => { location.href = href; };
  Promise.race([
    api(`/api/v1/notifications/${encodeURIComponent(el.dataset.value)}/read${storeLanguage() === "bn" ? "?lang=bn" : ""}`, { method: "POST", auth: true, keepalive: true }).catch(() => null),
    new Promise((r) => setTimeout(r, 800)),
  ]).then(go, go);
  return false;
};
function notificationsPage() {
  const notes = [...(cachedNotifications() ?? [])].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  const feed = apiCache().notifications ?? null;
  const total = feed?.total ?? null;
  const totalPages = feed?.total_pages ?? null;
  const page = feed?.page ?? 1;
  const shown = notes.length;
  const unreadTotal = apiCache().notificationsUnreadCount ?? null;
  const today = notes.filter((n) => new Date(n.created_at).toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" }) === todayStr());
  const earlier = notes.filter((n) => !today.includes(n));
  /* Loop 23 F2: notification titles/bodies carry the raw order UUID
     (server-generated, and order_id is null on the feed — the UUID
     only exists inside the title text). Resolve every UUID against
     the orders + disputes this tab fetched plus the live caches, and
     show the NK order number. A UUID that resolves to nothing belongs
     to a deleted order: no frontend source has its number, so the
     title says "on an order" instead of printing an internal id the
     seller can't use. No UUID (full or truncated) is ever rendered. */
  const orderNumById = new Map();
  for (const o of apiCache().notifOrders ?? []) if (o.id) orderNumById.set(String(o.id).toLowerCase(), o.order_number ?? o.number ?? null);
  for (const o of allOrders()) orderNumById.set(String(o.id).toLowerCase(), o.number);
  for (const d of [...(cachedDisputes() ?? []), ...(cachedReturns() ?? []), ...(apiCache().notifDisputes ?? [])]) {
    const id = d.orderId ?? d.order_id;
    const num = d.orderNumber ?? d.order_number;
    if (id && num) orderNumById.set(String(id).toLowerCase(), num);
  }
  const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
  /* Council L7 (SFE3, E6-P3-4): notification titles embed the raw store
     name ("Demo Store-এ নতুন অর্ডার…"). Same display-only scrub as the
     store-name sweep (displayStoreName strips a leading "Demo ") —
     replace the store's raw name with its display name in title/body
     text at render time. DB untouched. */
  const scrubStoreName = (text) => {
    let out = String(text ?? "");
    const raw = activeStore()?.rawName ?? "";
    if (raw) out = out.split(raw).join(displayStoreName(raw));
    return out.replace(/Demo Store/g, "Store");
  };
  const resolveUuids = (text) => {
    /* Loop 27 FE-3: dispute notifications carry the dispute reason as
       the body, including its structured EN segments ("Claim: … |
       Refund requested: … | Items: … | Return method: …"). Translate
       those segments in BN display (buyer's own words stay verbatim),
       same helper the disputes tab uses. EN unchanged. */
    let out = sellerDisputeReasonLabel(scrubStoreName(text));
    out = out.replace(/on order\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi,
      (_, id) => { const num = orderNumById.get(String(id).toLowerCase()); return num ? "on order " + num : "on an order"; });
    out = out.replace(UUID_RE, (m) => orderNumById.get(String(m).toLowerCase()) ?? "\u2026");
    return groupTakaAmounts(out);
  };
  const row = (n) => {
    /* L42 FE-3 (E4 P3-5): order notifications linked to the plain
       Orders tab. Deep-link to that order instead: the order number
       when known, else the UUID from order_id/title/body (seller
       order search matches number AND id). Mark-read already POSTs
       with keepalive on click (seller-notification-read). */
    const uuidInText = String(n.title ?? "").match(UUID_RE)?.[0] ?? String(n.body ?? "").match(UUID_RE)?.[0] ?? null;
    const orderKey = n.order_id ?? uuidInText;
    const num = orderKey ? orderNumById.get(String(orderKey).toLowerCase()) ?? allOrders().find((o) => o.id === orderKey)?.number : null;
    const nkInText = String(n.title ?? "").match(/NK-\d{8}-\d{4}/)?.[0] ?? String(n.body ?? "").match(/NK-\d{8}-\d{4}/)?.[0] ?? null;
    const href = orderKey || nkInText ? route("orders", { q: num ?? nkInText ?? orderKey }) : (n.target_url || route("overview"));
    /* Wave 1 (D1 §6): icon chip + body + unread dot replace the ○/●
       glyph; title/body/date/order text and both data attributes are
       byte-identical to before. */
    return `<a class="seller-note${n.read ? "" : " unread"}" href="${esc(href)}" data-do="seller-notification-read" data-value="${esc(n.id)}" onclick="return window.nookNotifRead(event,this)"><span class="seller-note-icon">${bellIcon}</span><span class="seller-note-body"><strong>${esc(resolveUuids(n.title))}</strong>${n.body ? ` — ${esc(resolveUuids(n.body))}` : ""}<small>${fmtDate(n.created_at)}${num ?? nkInText ? ` · ${storeLabel("Order")} ${esc(num ?? nkInText)}` : ""}</small></span>${n.read ? "" : `<span class="seller-nav-dot" aria-hidden="true"></span><span class="sr-only">${storeLabel("unread")}</span>`}</a>`;
  };
  /* Wave 1 (D1 §6): count line moves into the card header (left),
     Mark all read right — disabled at zero unread so it cannot fire
     a no-op POST. Group headings, centred load-more footer. */
  const countLine = unreadTotal != null ? (total != null ? t(`${displayNumber(unreadTotal)} unread of ${displayNumber(total)} notifications.`, `মোট ${displayNumber(total)}টি বিজ্ঞপ্তির মধ্যে ${displayNumber(unreadTotal)}টি অপঠিত।`) : t(`${displayNumber(unreadTotal)} unread.`, `${displayNumber(unreadTotal)}টি অপঠিত বিজ্ঞপ্তি।`)) : "";
  return `<section class="surface pad seller-notes-card"><div class="small-heading seller-note-head"><p class="muted seller-note-count">${countLine}</p><button class="quiet" type="button" data-do="seller-mark-all-read" data-value=""${unreadTotal === 0 ? " disabled" : ""}>${storeLabel("Mark all read")}</button></div>
  ${!cacheReady("notifications") ? sellerSkelNotes("Loading notifications…") : ""}
  ${today.length ? `<h2 class="seller-note-group">${storeLabel("Today")}</h2>${today.map(row).join("")}` : ""}${earlier.length ? `<h2 class="seller-note-group">${storeLabel("Earlier")}</h2>${earlier.map(row).join("")}` : ""}${cacheReady("notifications") && !notes.length ? blank("notifications") : ""}
  ${total != null && shown < total ? `<p class="muted seller-note-showing">${t(`Showing the newest ${displayNumber(shown)} of ${displayNumber(total)} notifications.`, `সবচেয়ে নতুন ${displayNumber(shown)}টি দেখানো হচ্ছে (মোট ${displayNumber(total)}টি বিজ্ঞপ্তি)।`)}</p><div class="seller-note-more"><button class="solid" type="button" data-do="seller-notifications-more" data-value="">${storeLabel("Load older notifications")}</button></div>` : ""}
  ${total != null && shown >= total && total > 0 ? `<p class="muted seller-note-showing">${t(`Showing all ${displayNumber(total)} notifications.`, `সব ${displayNumber(total)}টি বিজ্ঞপ্তি দেখানো হচ্ছে।`)}</p>` : ""}</section>`;
}

/* ---------- marketing (§19) — writes seller-marketing so Ad labels appear ---------- */
const marketingCampaigns = () => [...read("seller-marketing", []), ...read("seller-marketing-archive", [])];
/* Loop 43 FE-3 (E4 P2-1): the buyer-side label rule (market.js
   isPromotedLocal / suite.js isPromoted) only checks "seller-marketing
   is non-empty AND product store === seller-active-store" — it cannot
   see type/audience/dates. So seller-marketing must contain ONLY
   label-eligible campaigns: Active, Featured listing, All shoppers,
   inside its dates (no dates = until paused), and belonging to the
   active store. Everything else lives in the archive list, which
   marketingCampaigns() merges back for display — an Active
   Homepage-banner / Past-buyers / past-dated campaign still lists as
   Active, it just never labels a listing. Legacy records without a
   store stamp are treated as this browser's active store. */
function campaignLabelBlock(c) {
  if (c.status !== "Active") return "not-active";
  if ((c.type ?? "Featured listing") !== "Featured listing") return "type";
  if ((c.audience ?? "All shoppers") !== "All shoppers") return "audience";
  const today = todayStr();
  if (c.start && today < String(c.start).slice(0, 10)) return "not-started";
  if (c.end && today > String(c.end).slice(0, 10)) return "ended";
  const active = activeStoreId();
  if (c.store && active && c.store !== active) return "other-store";
  return null;
}
const campaignLabelsListings = (c) => campaignLabelBlock(c) === null;
/* Loop 44 FE-3 (E4 P2-2): date-aware display status — an Active
   campaign past its end date badges "Ended" (BN শেষ হয়েছে via the
   dictionary), one before its start badges "Scheduled", never a
   stale "Active". Stored status is untouched; Pause/Activate and
   editing still work on the real record. */
function campaignDisplayStatus(c) {
  const status = c.status ?? "Draft";
  if (status !== "Active") return status;
  const today = todayStr();
  if (c.end && today > String(c.end).slice(0, 10)) return "Ended";
  if (c.start && today < String(c.start).slice(0, 10)) return "Scheduled";
  return status;
}
function saveMarketingCampaigns(all) {
  write("seller-marketing", all.filter(campaignLabelsListings));
  write("seller-marketing-archive", all.filter((c) => !campaignLabelsListings(c)));
}
/* Re-evaluate eligibility against today's date / the active store
   (called on store refresh and Marketing render, so an expired or
   other-store campaign stops labelling without a manual edit). */
function syncMarketingLabels() {
  const all = marketingCampaigns();
  if (all.length) saveMarketingCampaigns(all);
}
function campaignSavedToast(c) {
  if (campaignLabelsListings(c)) return t("Campaign active in this browser — Ad labels now show on this store's listings here (home, search and storefront). Nothing is charged.", "এই ব্রাউজারে ক্যাম্পেইন চালু হয়েছে — এখানে এই দোকানের লিস্টিংয়ে (হোম, খোঁজ ও স্টোরফ্রন্টে) Ad লেবেল দেখা যাবে। কিছুই কাটা হয় না।");
  if (c.status !== "Active") return t("Campaign saved in this browser. Nothing is charged.", "ক্যাম্পেইন এই ব্রাউজারে সংরক্ষিত হয়েছে। কিছুই কাটা হয় না।");
  return t("Campaign saved as Active, but it adds no Ad label: only an Active Featured-listing campaign for All shoppers, inside its dates, labels this store's listings in this browser. Nothing is charged.", "ক্যাম্পেইন চালু হিসেবে সংরক্ষিত হয়েছে, কিন্তু এটি Ad লেবেল যোগ করে না: শুধু চালু ফিচার্ড-লিস্টিং ক্যাম্পেইন, সব ক্রেতার জন্য ও তারিখের মধ্যে থাকলেই, এই ব্রাউজারে এই দোকানের লিস্টিংয়ে লেবেল যোগ হয়। কিছুই কাটা হয় না।");
}
function marketingPage() {
  syncMarketingLabels();
  const campaigns = marketingCampaigns();
  /* Wave 3 (D4 §6.6): local-only, results are NOT tracked — never
     render the stored zero counters as measured results. */
  return `<section class="surface pad seller-ops-card">${w3Head(storeLabel("Marketing"), resultCount(campaigns.length), `<button class="solid" type="button" data-do="seller-campaign-new" data-value="">${storeLabel("Create campaign")}</button>`)}
  ${w3LocalNote(t("Only an Active Featured-listing campaign for All shoppers, inside its dates, adds an “Ad” label to this store's listings (home, search and storefront) in this browser only. Other types, audiences and out-of-date campaigns add no label. No budget is charged and results aren't tracked.", "শুধু চালু ফিচার্ড-লিস্টিং ক্যাম্পেইন, সব ক্রেতার জন্য ও তারিখের মধ্যে থাকলেই, শুধু এই ব্রাউজারে এই দোকানের লিস্টিংয়ে (হোম, খোঁজ ও স্টোরফ্রন্টে) “Ad” লেবেল যোগ করে। অন্য ধরন, দর্শক ও তারিখের বাইরের ক্যাম্পেইনে লেবেল যোগ হয় না। কোনো বাজেট কাটা হয় না এবং ফলাফল ট্র্যাক করা হয় না।"))}
  ${campaigns.length ? table(["Campaign", "Type", "Audience", "Budget (not charged)", "Dates", "Status", "Results", "Actions"], campaigns.map((c) => [
    `<span class="seller-ops-cell-main" title="${esc(c.f0)}">${esc(c.f0)}</span>`, esc(storeLabel(c.type ?? "Featured listing")), esc(storeLabel(c.audience ?? "All shoppers")), cash(Number(c.budget || 0)),
    esc((c.start ? fmtDate(c.start) : "—") + " → " + (c.end ? fmtDate(c.end) : "—")),
    badge(campaignDisplayStatus(c), w3Tone(campaignDisplayStatus(c))),
    `<span class="muted">${t("Not tracked", "ট্র্যাক করা হয় না")}</span>`,
    `<span class="seller-ops-row-actions">${btn("Edit", "seller-campaign-edit", c.id)}${btn((c.status === "Active" ? "Pause" : "Activate"), "seller-campaign-toggle", c.id)}</span>`,
  ]), 0, "seller-w3-table", ["", "", "", "seller-ops-num", "", "", "", "seller-ops-action"])
  : sellerOpsEmpty(esc(t("No campaigns yet. An Active Featured-listing campaign for All shoppers adds an “Ad” label to this store's listings in this browser only — nothing is charged.", "এখনো কোনো ক্যাম্পেইন নেই। সব ক্রেতার জন্য চালু ফিচার্ড-লিস্টিং ক্যাম্পেইন শুধু এই ব্রাউজারেই এই দোকানের লিস্টিংয়ে “Ad” লেবেল যোগ করে — কিছুই কাটা হবে না।")), `<p><button class="solid" type="button" data-do="seller-campaign-new" data-value="">${storeLabel("Create campaign")}</button></p>`)}</section>`;
}

/* ---------- affiliate (§20) ----------
   Loop 3 (W4): the old copy said the programme "isn't available via
   the seller API yet" and showed nothing — while the buyer-facing
   Affiliate page (/commerce.html?view=affiliate) has a real
   invite-only pilot signup AND real stats (GET /affiliate/me/stats).
   There is still no seller-referral programme (no endpoint pays a
   seller for referring sellers), so this tab says that plainly and
   points at the real product-affiliate programme instead of
   pretending the seller side has one. */
function affiliatePage() {
  const choice = read("seller-choice-application", null);
  /* Wave 3 (D4 §6.7): no seller programme, no KPI cards, no
     commission table. Choice figures are browser-local only and
     are labelled as saved, never submitted. */
  return `<section class="surface pad seller-ops-card">${w3Head(storeLabel("Nook Affiliate"), "", badge("Invite-only pilot", "attention"))}
  <p>${storeLabel("Nook's product-affiliate programme is an ")}<strong>${storeLabel("invite-only pilot")}</strong>${storeLabel(" for buyers who promote products — sign up and see your real stats (clicks, orders, commissions) on the ")}${t("Affiliate programme page", "অ্যাফিলিয়েট প্রোগ্রামের পাতা")}${storeLabel(". Commission rates are set per campaign; no rate is promised.")}</p>
  <p><a class="quiet" href="/commerce.html?view=affiliate">${storeLabel("Affiliate programme page ↗")}</a></p>
  <p class="muted">${storeLabel("There is no seller-referral programme yet: Nook pays nothing for referring sellers, and no referral link or seller earnings exist — that programme is a product decision, not a page that can be built from the current API.")}</p></section>
  <section class="surface pad seller-ops-card">${w3Head(storeLabel("Partnerships"))}
  <p><a class="quiet" href="${route("b2b")}">${storeLabel("Sell on Nook Business (B2B) ↗")}</a></p>
  <h3 class="seller-ops-sec-title">${storeLabel("Become a Nook Choice seller")}</h3>
  ${choice ? `${w3LocalNote(t("Saved in this browser — not submitted. No application endpoint exists yet; Nook will announce how to apply.", "এই ব্রাউজারেই সংরক্ষিত — জমা দেওয়া হয়নি। এখনো কোনো আবেদনের ব্যবস্থা নেই; Nook জানাবে কীভাবে আবেদন করতে হবে।"))}
  <p>${badge("Saved in this browser — not submitted", "neutral")}<br><small class="muted">${t("Monthly sales", "মাসিক বিক্রি")} ${cash(choice.sales)} · ${storeLabel("Return")} ${t("rate", "হার")} ${esc(displayNumber(choice.returnRate))}%${choice.at ? ` · ${fmtDate(choice.at)}` : ""}</small></p>
  <form class="suite-form seller-w3-form-grid" data-form="seller-choice-apply"><label>${storeLabel("Monthly sales (BDT)")}<input name="sales" type="number" min="0" max="100000000" required value="${esc(choice.sales)}"></label><label>${storeLabel("Return rate (%)")}<input name="returnRate" type="number" min="0" max="100" required value="${esc(choice.returnRate)}"></label><div class="seller-ops-row-actions"><button class="solid">${t("Save in this browser", "এই ব্রাউজারে সংরক্ষণ করুন")}</button><button class="quiet seller-ops-danger-btn" type="button" data-do="seller-choice-clear" data-value="">${t("Clear saved figures", "সংরক্ষিত তথ্য মুছুন")}</button></div></form>`
    : `${w3LocalNote(t("No application endpoint exists yet — save your figures in this browser and Nook will announce how to apply.", "এখনো কোনো আবেদনের ব্যবস্থা নেই — আপনার তথ্য এই ব্রাউজারে সংরক্ষণ করুন, Nook জানাবে কীভাবে আবেদন করতে হবে।"))}
  <form class="suite-form seller-w3-form-grid" data-form="seller-choice-apply"><label>${storeLabel("Monthly sales (BDT)")}<input name="sales" type="number" min="0" max="100000000" required></label><label>${storeLabel("Return rate (%)")}<input name="returnRate" type="number" min="0" max="100" required></label><button class="solid">${t("Save in this browser", "এই ব্রাউজারে সংরক্ষণ করুন")}</button></form>`}</section>`;
}

/* ---------- settings / staff / domains / payments (§21) ---------- */
function settingsPage() {
  /* Loop 3 (W4): toggles read the real GET /users/me/notifications;
     server prefs are the source of truth, local copy is fallback. */
  const serverPrefs = apiCache().notifPrefs ?? null;
  const localPrefs = read("seller-notifications-prefs", { order: true, message: true, returns: true, payout: true, weekly: false });
  const prefs = serverPrefs
    ? { order: serverPrefs.order_updates !== false, message: serverPrefs.messages !== false, returns: serverPrefs.return_requests !== false, payout: serverPrefs.payout_updates !== false, weekly: serverPrefs.weekly_summary === true }
    : localPrefs;
  const extras = readStoreExtras();
  const store = activeStore();
  if (store.pending) return `<section class="surface pad seller-ops-card">${sellerSkelRows("Loading…", 4)}</section>`;
  const kyc = cachedKyc();
  const notifRows = [["order", "New order", t("When a buyer places an order on your store.", "ক্রেতা আপনার দোকানে অর্ডার দিলে।")],
    ["message", "New message", t("When buyer messaging is available.", "ক্রেতা বার্তা চালু হলে।")],
    ["returns", "Return request", t("When a buyer asks to return an item.", "ক্রেতা পণ্য ফেরত চাইলে।")],
    ["payout", "Payout completed", t("When a payout request completes.", "পেআউটের অনুরোধ সম্পন্ন হলে।")],
    ["weekly", "Weekly summary", t("A once-a-week store summary.", "সপ্তাহে একবার দোকানের সারাংশ।")]];
  /* Wave 3 (D5 §4.11): section cards, same form + field names.
     Language is wired to the real store-language switch; currency
     is a read-only row; vacation/email are labelled browser-only. */
  return `<form class="seller-w3-profile-form" data-form="seller-settings">
  <section class="surface pad seller-ops-card">${w3Head(storeLabel("Store"))}${sellerOpsError("settings")}
  <div class="suite-form seller-w3-form-grid">
  <label>${storeLabel("Store name")}<input name="name" required maxlength="40" value="${esc(store.rawName ?? store.name)}"><small class="muted">${t("Saved to your store on Nook.", "Nook-এ আপনার দোকানে সংরক্ষিত হয়।")}</small></label>
  <label>${storeLabel("Contact email")}<input name="email" type="email" maxlength="120" value="${esc(storeProfile(activeStoreId())?.email ?? "")}"><small class="muted">${t("Saved in this browser only.", "শুধু এই ব্রাউজারেই সংরক্ষিত হয়।")}</small></label>
  <div class="seller-w3-readonly"><span>${storeLabel("Currency")}</span><strong>BDT (৳) — ${t("fixed", "নির্দিষ্ট")}</strong><small class="muted">${t("Prices are shown in Bangladeshi taka only.", "দাম শুধু বাংলাদেশি টাকায় দেখানো হয়।")}</small></div>
  <label>${storeLabel("Language")}<select name="language"><option value="en" ${storeLanguage() === "en" ? "selected" : ""}>English</option><option value="bn" ${storeLanguage() === "bn" ? "selected" : ""}>বাংলা</option></select><small class="muted">${t("Applies when you save settings.", "সেটিংস সংরক্ষণ করলে প্রয়োগ হবে।")}</small></label>
  </div></section>
  <section class="surface pad seller-ops-card">${w3Head(storeLabel("Notification preferences"), serverPrefs ? storeLabel("Saved to your account — these choices travel with your account.") : storeLabel("Saved on this device only for now — your saved notification settings couldn't be loaded from the server."))}
  <div class="seller-w3-switch-rows">${notifRows.map(([k, l, d]) => `<label class="seller-w3-switch-row"><span><strong>${storeLabel(l)}</strong><small class="muted">${d}</small></span><input type="checkbox" name="${k}" ${prefs[k] ? "checked" : ""}></label>`).join("")}</div></section>
  <section class="surface pad seller-ops-card seller-anchor" id="seller-vacation" tabindex="-1">${w3Head(t("Vacation mode", "ছুটির মোড"))}
  ${w3LocalNote(t("Vacation mode is saved in this browser only.", "ছুটির মোড শুধু এই ব্রাউজারেই সংরক্ষিত হয়।"))}
  <div class="suite-form seller-w3-form-grid">
  <label class="facet-check seller-w3-check-row"><input type="checkbox" name="vacation" ${extras.vacationUntil ? "checked" : ""} onchange="var d=this.closest('form').querySelector('input[name=vacationUntil]');if(d)d.disabled=!this.checked"> ${storeLabel("Vacation mode (storefront shows “This store is on a short break” and listings are hidden from search)")}</label>
  <label>${storeLabel("Back on (date)")}<input name="vacationUntil" type="date" min="${todayStr()}" value="${esc((extras.vacationUntil ?? "").slice(0, 10))}" ${extras.vacationUntil ? "" : "disabled"}></label>
  </div></section>
  <section class="surface pad seller-ops-card seller-anchor" id="seller-tax" tabindex="-1">${w3Head(t("Tax & invoices", "কর ও চালান"))}
  <p class="muted">${t("Tax and invoice settings aren't available yet — there is no VAT/TIN field, tax rate, or invoice identity (name, address, logo) you can set in Seller Center, and no seller tax report. Buyer invoices are issued by Nook with VAT shown as ৳0; you cannot change what they show yet. This will appear here when Nook launches it.", "কর ও চালানের সেটিংস এখনো উপলব্ধ নয় — Seller Center-এ কোনো ভ্যাট/টিআইএন ঘর, করের হার বা চালানের পরিচয় (নাম, ঠিকানা, লোগো) বসানোর ব্যবস্থা নেই, এবং বিক্রেতার কর প্রতিবেদনও নেই। ক্রেতার চালান Nook দেয়, যেখানে ভ্যাট ৳০ দেখানো হয়; সেখানে যা দেখায় তা আপনি এখনো বদলাতে পারবেন না। Nook চালু করলে এটি এখানে দেখা যাবে।")}</p></section>
  <section class="surface pad seller-ops-card seller-anchor" id="seller-security" tabindex="-1">${w3Head(t("Security & verification", "নিরাপত্তা ও যাচাইকরণ"))}
  <p class="muted">${t("Password and sessions are managed from your account sign-in. Two-factor authentication isn't available yet.", "পাসওয়ার্ড ও সেশন আপনার অ্যাকাউন্ট সাইন-ইন থেকে পরিচালিত হয়। টু-ফ্যাক্টর প্রমাণীকরণ এখনো উপলব্ধ নয়।")}</p>
  <p class="seller-w3-note"><span>${storeLabel("Verification")}: ${kyc ? badge(kycStatusChip(kyc).label, w3Tone(kycStatusChip(kyc).status)) : `<strong>${esc(modalLabel(kycLoadError ? "Status unavailable" : "Loading…"))}</strong>`}</span><a class="quiet" href="${route("verification")}">${storeLabel("Verification (KYC)")} ›</a></p>
  <p class="muted">${t("Payout account details live on the Payments tab and are shown masked there.", "পেআউট অ্যাকাউন্টের বিবরণ পেমেন্ট ট্যাবে থাকে এবং সেখানে আংশিক ঢাকা অবস্থায় দেখানো হয়।")} <a class="seller-tap-link" href="${route("payments")}">${storeLabel("Payments")} →</a></p>
  <div class="seller-w3-savebar"><span class="muted">${t("The saved message appears only after Nook confirms.", "Nook নিশ্চিত করার পরই সংরক্ষিত বার্তা আসে।")}</span><button class="solid">${storeLabel("Save settings")}</button></div>
  </section></form>`;
}
function staffPage() {
  const roles = list("staff");
  /* Loop 20 P3: invitations don't exist — Add stays disabled with a
     visible reason; legacy browser rows remain editable. */
  return `<section class="surface pad seller-ops-card">${w3Head(storeLabel("Users & permissions"), "", `<button class="solid" type="button" disabled title="${storeLabel("Team invitations aren't available yet")}">${storeLabel("Add team role")}</button>`)}
  <p class="seller-w3-note"><span>${storeLabel("Team invitations aren't available yet — there is no way to invite anyone to this store, so no invitation is sent and no teammate can be added yet. Any roles listed below were saved in this browser only.")}</span></p>
  ${roles.length ? `<h3 class="seller-ops-sec-title">${t("Roles saved in this browser", "এই ব্রাউজারে সংরক্ষিত ভূমিকা")}</h3>${w3LocalNote(t("These are not real team members, no invitations were sent, and the permissions shown are not enforced.", "এরা আসল টিম সদস্য নয়, কোনো আমন্ত্রণ পাঠানো হয়নি, এবং দেখানো অনুমতিগুলো প্রয়োগ করা হয় না।"))}
  ${table(["Name", "Role", "Permissions", "Action"], roles.map((r) => [esc(r.f0), esc(r.f1), esc((r.perms ?? []).map((x) => modalLabel(x)).join(", ") || "—"), `<span class="seller-ops-row-actions">${btn("Edit permissions", "seller-staff-edit", r.id)}</span>`]), 0, "seller-w3-table", ["", "", "seller-ops-wrap", "seller-ops-action"])}`
  : sellerOpsEmpty(esc(t("No team roles saved in this browser.", "এই ব্রাউজারে কোনো টিম ভূমিকা সংরক্ষিত নেই।")))}</section>`;
}
function domainsPage() {
  const domains = list("domains");
  const store = activeStore();
  /* Wave 3 (D5 §4.10): match staff — Add disabled with a visible
     reason; legacy local rows are "Not connected", never a fake
     "Pending DNS" that implies a real connection is in flight. */
  return `<section class="surface pad seller-ops-card">${w3Head(storeLabel("Domains"), "", `<button class="solid" type="button" disabled title="${t("Custom domains aren't available yet", "কাস্টম ডোমেইন এখনো উপলব্ধ নয়")}">${storeLabel("Add domain")}</button>`)}
  <p class="seller-w3-note"><span>${storeLabel("Custom domains aren't available yet — there is no domain connection on Nook, so a domain saved here stays in this browser only; no DNS is changed and nothing goes live. Your store keeps its Nook address for now.")}</span></p>
  <p>${t("Your store address:", "আপনার দোকানের ঠিকানা:")} <strong>${esc(store.slug ?? store.id ?? "—")}</strong></p>
  ${domains.length ? `<h3 class="seller-ops-sec-title">${t("Domains saved in this browser (not connected)", "এই ব্রাউজারে সংরক্ষিত ডোমেইন (যুক্ত নয়)")}</h3>
  ${table(["Domain", "Status", "Action"], domains.map((d) => [esc(d.f0), badge("Not connected", "neutral"), `<span class="seller-ops-row-actions">${btn("Remove", "seller-domain-delete", d.id, "quiet seller-ops-danger-btn")}</span>`]), 0, "seller-w3-table", ["", "", "seller-ops-action"])}`
  : sellerOpsEmpty(esc(t("No domains saved in this browser.", "এই ব্রাউজারে কোনো ডোমেইন সংরক্ষিত নেই।")))}</section>`;
}
function paymentsPage() {
  const methods = list("payments");
  const profile = storeProfile(activeStoreId());
  /* Wave 3 (D4 §6.2): real payout card (masked) + fee card + local
     configurations honestly labelled. Full account only in modal. */
  return `<section class="surface pad seller-ops-card">${w3Head(storeLabel("Payout method"), t("Saved to your store on Nook. Payout requests go to this account.", "Nook-এ আপনার দোকানে সংরক্ষিত। পেআউটের অনুরোধ এই অ্যাকাউন্টেই যাবে।"), `<button class="solid" type="button" data-do="seller-payout-edit" data-value="">${storeLabel("Edit payout method")}</button>`)}
  <p class="seller-w3-masked-line"><strong>${maskedPayout(profile)}</strong></p>
  <p class="muted">${storeLabel("Withdrawals are not live yet — a request records a pending payout, no real money moves.")}</p></section>
  <section class="surface pad seller-ops-card">${w3Head(t("Nook fee", "Nook ফি"))}
  <p class="muted">${storeLabel("Nook fee: 5% of completed orders. No listing fee.")} ${t("5% of the goods total on completed orders, excluding shipping.", "সম্পন্ন অর্ডারে পণ্যের মোটের ৫%, ডেলিভারি বাদে।")}</p>
  <p><a class="quiet" href="${route("finances")}">${storeLabel("Finances & payouts")} →</a></p></section>
  <section class="surface pad seller-ops-card">${w3Head(t("Payment configurations", "পেমেন্ট কনফিগারেশন"), "", `<button class="quiet" type="button" data-do="seller-payment-new" data-value="">${storeLabel("Add payment method")}</button>`)}
  ${w3LocalNote(t("These notes don't change how buyers pay or how Nook pays you.", "এই নোটগুলো ক্রেতারা কীভাবে পেমেন্ট করেন বা Nook কীভাবে আপনাকে পেমেন্ট করে তা বদলায় না।"))}
  ${methods.length ? table(["Payment method", "Provider", "Action"], methods.map((m) => [esc(m.f0), esc(m.f1 ?? "—"), `<span class="seller-ops-row-actions">${btn("Edit", "seller-payment-edit", m.id)}${btn("Delete", "seller-payment-delete", m.id, "quiet seller-ops-danger-btn")}</span>`]), 0, "seller-w3-table", ["", "", "seller-ops-action"])
  : sellerOpsEmpty(esc(t("No payment configurations saved in this browser.", "এই ব্রাউজারে কোনো পেমেন্ট কনফিগারেশন সংরক্ষিত নেই।")))}</section>`;
}

/* ---------- guides (§22), DS Centre, Developer ---------- */
const GUIDE_SECTIONS = [
  ["Basic Rules", [["How to list your first product", "Add a clear title, at least 3 photos, a price, and stock. Publish when the listing quality score reads Good."], ["Seller performance rules", "Reply quickly, ship on time, and keep disputes low — good service keeps buyers coming back. Nook does not track response, shipping, or dispute rates yet, so there is no enforced performance threshold today."]]],
  ["Shop Management", [["Packing & shipping checklist", "Pack in a sturdy box, include the packing slip, and hand the parcel to your courier within the handling time on your shipping template (shipping templates are saved in this browser only for now)."], ["Store announcement", "Use the announcement bar on your Store profile for sales and holiday notices."]]],
  ["Product Management", [["Listing quality", "Titles, photos, descriptions, specs, and variants all count toward the listing quality score."], ["Variants & stock", "Track stock per size or colour. Low stock is flagged at 5 units or fewer."]]],
  ["Transaction Management", [["How payouts work", "You can request a payout, but no real money moves yet — a request records as pending. Once payouts are live, Seller Terms set 1–2 working days to the method saved on the Payments tab (bKash, Nagad or bank transfer). The 5% marketplace fee is taken from completed orders only.", "পেআউটের অনুরোধ করা যায়, কিন্তু এখনো কোনো আসল টাকা লেনদেন হয় না — অনুরোধ অপেক্ষমাণ হিসেবে রেকর্ড হয়। পেআউট চালু হলে বিক্রেতার শর্তাবলি অনুযায়ী পেমেন্ট ট্যাবে সংরক্ষিত মাধ্যমে (বিকাশ, নগদ বা ব্যাংক ট্রান্সফার) ১–২ কর্মদিবস লাগবে। ৫% মার্কেটপ্লেস ফি শুধু সম্পন্ন অর্ডার থেকে নেওয়া হয়।"], ["Return & refund rules", "15-day returns for general issues (90 days for non-receipt). Refunds go back to the original payment method within 3–20 working days."]]],
  ["Logistics Management", [["Choosing a courier", "No live courier connection exists — choose Pathao, Steadfast, or RedX per order and add the courier tracking number when you mark an order shipped."], ["Delivery windows", "Set per-zone rates and windows in Shipping templates (saved in this browser only for now). Free shipping on orders of ৳1,500 or more is the default threshold."]]],
  ["Violation Penalty Rules", [["What counts as a violation", "Counterfeit goods, misleading photos, late shipping, and cancelling paid orders. Repeated violations can pause a store."]]],
  ["Merchant Service Agreement", [["Fees on Nook", "5% on completed orders, no listing fee. Campaigns saved in Seller Center charge nothing — no campaign fee is taken. Coupons you create discount your own prices.", "সম্পন্ন অর্ডারে ৫%, কোনো তালিকা ফি নেই। Seller Center-এ সংরক্ষিত ক্যাম্পেইনে কোনো খরচ নেই — কোনো ক্যাম্পেইন ফি কাটা হয় না। আপনার তৈরি কুপন আপনার নিজের দামে ছাড় দেয়।"], ["Your responsibilities", "Ship on time, answer buyers, and honour the return policy on your store."]]],
  ["Rule Updates", [["Latest updates", "Nook Coins launch — buyers earn coins from the daily check-in (+20) and confirmed delivery (+5); 100 coins = ৳10 off at checkout. Campaign nominations for Nook Big Sale — dates not published yet."]]],
];
function guidesPage(params) {
  const qRaw = params.get("q") ?? "";
  const q = qRaw.toLowerCase();
  const supportName = displayStoreName(apiCache().me?.name ?? cachedStore()?.name ?? "").slice(0, 80);
  const supportEmail = apiCache().me?.email ?? storeProfile(activeStoreId())?.email ?? "";
  const sections = GUIDE_SECTIONS.map(([section, items], idx) => {
    const hit = items.filter(([tt, b, bBn]) => !q || (tt + " " + b + " " + (bBn ?? "")).toLowerCase().includes(q));
    return { section, hit, idx };
  }).filter((x) => x.hit.length);
  const hitCount = sections.reduce((n, x) => n + x.hit.length, 0);
  /* Wave 3 (D5 §4.13): left rail + accordion rows; support form is
     the real surface — no ticket list/ID/status is invented. */
  return `<div class="seller-w3-guides">
  <aside class="surface pad seller-ops-card seller-w3-guides-rail"><h2>${storeLabel("Seller guides & policies")}</h2>
  <nav aria-label="${esc(storeLabel("Seller guides & policies"))}">${GUIDE_SECTIONS.map(([section], idx) => `<a href="#guide-${idx}">${esc(storeLabel(section))}</a>`).join("")}<a href="#guide-support">${storeLabel("Contact Nook seller support")}</a></nav></aside>
  <div class="seller-w3-guides-main">
  <section class="surface pad seller-ops-card">
  <form class="seller-filters seller-ops-toolbar" action="/commerce.html"><input type="hidden" name="view" value="seller"><input type="hidden" name="tab" value="guides">
  <label class="seller-ops-search">${storeLabel("Search guides")}<input type="search" name="q" value="${esc(qRaw)}" placeholder="${storeLabel("e.g. payout, returns, fees")}" maxlength="80"></label><button class="quiet" type="submit">${storeLabel("Search")}</button>${q ? `<a class="quiet" href="${route("guides")}">${t("Clear search", "খোঁজ মুছুন")}</a><span class="muted seller-ops-toolbar-count">${resultCount(hitCount)}</span>` : ""}</form>
  ${sections.length ? sections.map(({ section, hit, idx }) => `<h3 class="seller-w3-guide-sec" id="guide-${idx}">${esc(storeLabel(section))} <span class="muted">(${displayNumber(hit.length)})</span></h3>${hit.map(([tt, b, bBn]) => `<details class="seller-w3-accordion"><summary>${esc(storeLabel(tt))}<span aria-hidden="true">›</span></summary><p>${esc(bBn ? t(b, bBn) : storeLabel(b))}</p></details>`).join("")}`).join("")
    : sellerOpsEmpty(esc(t("No guides match this search.", "এই খোঁজে কোনো গাইড মেলেনি।")))}
  <div class="seller-w3-split seller-w3-guide-notes">
  <div><h3 class="seller-w3-guide-sec">${storeLabel("Notice Center")}</h3><p class="muted">${storeLabel("No platform notices yet — notices from Nook (policy changes, sale dates, payout updates) will appear here when there are any.")}</p></div>
  <div><h3 class="seller-w3-guide-sec">${storeLabel("Historical rules")}</h3><p class="muted">${storeLabel("No rule changes have been published yet.")}</p></div></div>
  </section>
  <section class="surface pad seller-ops-card" id="guide-support">${w3Head(storeLabel("Contact Nook seller support"), t("No ticket system exists yet — your message goes to Nook's contact inbox and any reply comes to your email.", "এখনো কোনো টিকিট ব্যবস্থা নেই — আপনার বার্তা Nook-এর যোগাযোগ ইনবক্সে যাবে এবং উত্তর এলে আপনার ইমেইলে আসবে।"))}
  <form class="suite-form seller-w3-form-grid" data-form="seller-support"><label>${storeLabel("Your name")}<input name="name" required maxlength="80" autocomplete="name" value="${esc(supportName)}"></label><label>${t("Email address", "ইমেইল ঠিকানা")}<input name="email" type="email" required maxlength="200" autocomplete="email" value="${esc(supportEmail)}"></label><label class="seller-w3-span2">${storeLabel("Your question")}<textarea name="message" rows="4" required maxlength="2000" oninput="window.nookSellerCharCount(this)"></textarea><small class="muted">${t("At least 20 characters. Do not include passwords or payment details.", "কমপক্ষে ২০ অক্ষর। পাসওয়ার্ড বা পেমেন্টের তথ্য লিখবেন না।")} <span data-char-count>${displayNumber(0)} / ${displayNumber(2000)}</span></small></label><button class="solid" type="submit">${storeLabel("Send to support")}</button><p class="muted seller-w3-span2">${t("Your message goes to Nook's contact inbox. If Nook replies, it will be to the email address above.", "আপনার বার্তা Nook-এর যোগাযোগ ইনবক্সে যাবে। Nook উত্তর দিলে তা উপরের ইমেইল ঠিকানায় পাঠানো হবে।")}</p></form></section>
  </div></div>`;
}
function dsCentrePage(params) {
  const sub = params.get("sub") ?? "find";
  const tabs = [["find", "Find products to sell"], ["analysis", "Product analysis"], ["api", "Dropshipping API"], ["financial", "Financial services"]];
  /* Live catalogue (suite-data.js `products`): empty only when the API
     has no products or could not be reached — the sections below say so
     instead of rendering empty grids. */
  const noCatalog = catalogProducts.length === 0;
  const head = `<section class="surface pad seller-ops-card"><p class="muted">${t("Make dropshipping easy with Winning Products on Nook.", "Nook-এ বিজয়ী পণ্য দিয়ে ড্রপশিপিং সহজ করুন।")} ${storeLabel("Prices in BDT · Ship to: Bangladesh. Need a product sourced? Ask Nook seller support from the Guides tab — Nook has no dropshipping sourcing email (AliExpress’s ds-sourcing@ / ds-center@ addresses are theirs, not Nook’s).")}</p><nav class="seller-ops-subtabs seller-w3-subtabs" aria-label="${esc(storeLabel("DS Centre"))}">${tabs.map(([v, l]) => `<a href="${route("ds-centre", { sub: v })}"${v === sub ? ` aria-current="page"` : ""}>${storeLabel(l)}</a>`).join("")}</nav></section>`;
  const goAnalyze = (id) => route("ds-centre", { sub: "analysis", product: id });
  const winCard = (p) => `<article class="mini-card seller-w3-mini"><a href="${url("product", { id: p.id })}"><div class="mini-image">${productImage(p, "", 'loading="lazy"')}</div><div class="mini-copy"><small>${esc(categoryName(p))}</small><h3>${esc(p.name)}</h3><small class="muted">${soldLabel(p.sold ?? 0)}</small></div></a><p><a class="quiet" href="${goAnalyze(p.id)}">${storeLabel("Go to analyze ↗")}</a></p></article>`;
  const card = (p) => `<article class="mini-card seller-w3-mini"><a href="${url("product", { id: p.id })}"><div class="mini-image">${productImage(p, "", 'loading="lazy"')}</div><div class="mini-copy"><small>${esc(categoryName(p))}</small><h3>${esc(p.name)}</h3><span class="money">${cash(p.price)}</span> <small class="muted">${soldLabel(p.sold ?? 0)}${p.freeShipping ? " · " + t("Free shipping on orders of ৳1,500 or more", "৳১,৫০০ বা তার বেশি অর্ডারে ফ্রি ডেলিভারি") : ""}</small></div></a><p><a class="quiet" href="${goAnalyze(p.id)}">${storeLabel("Go to analyze ↗")}</a></p></article>`;
  if (sub === "analysis") {
    const link = (params.get("link") ?? "").trim();
    let pickedId = params.get("product");
    let linkNote = "";
    if (link && !pickedId) {
      const hit = catalogProducts.find((x) => link.includes(x.id));
      if (hit) pickedId = hit.id;
      else if (/aliexpress\.com/i.test(link)) linkNote = storeLabel("AliExpress links can’t be analysed yet — only Nook catalogue links work.");
      else linkNote = storeLabel("No Nook product matched that link — paste a Nook product URL, or pick a product below.");
    }
    const picked = catalogProducts.find((x) => x.id === pickedId);
    const similar = picked ? catalogProducts.filter((x) => x.category === picked.category && x.id !== picked.id).sort((a, b) => (b.sold ?? 0) - (a.sold ?? 0)).slice(0, 4) : [];
    const catAvg = picked ? Math.round(catalogProducts.filter((x) => x.category === picked.category).reduce((sum, x) => sum + x.price, 0) / Math.max(1, catalogProducts.filter((x) => x.category === picked.category).length)) : 0;
    return head + `<section class="surface pad seller-ops-card">${w3Head(storeLabel("Product analysis"))}
    <form class="seller-filters" action="/commerce.html"><input type="hidden" name="view" value="seller"><input type="hidden" name="tab" value="ds-centre"><input type="hidden" name="sub" value="analysis"><label>${storeLabel("Paste a product link")}<input name="link" maxlength="500" placeholder="https://…/${storeLabel("product")}/…" value="${esc(link)}"></label><button class="quiet" type="submit">${storeLabel("Analyze")}</button></form>
    ${linkNote ? `<p class="muted">${esc(linkNote)}</p>` : ""}
    <form class="seller-filters" action="/commerce.html"><input type="hidden" name="view" value="seller"><input type="hidden" name="tab" value="ds-centre"><input type="hidden" name="sub" value="analysis"><label>${storeLabel("Or pick a product")}<select name="product">${catalogProducts.slice(0, 60).map((x) => `<option value="${esc(x.id)}" ${x.id === pickedId ? "selected" : ""}>${esc(x.name)}</option>`).join("")}</select></label><button class="quiet" type="submit">${storeLabel("Analyze")}</button></form>
    ${noCatalog ? `<p class="muted">${storeLabel("No products in the catalogue right now — the live product list could not be loaded. Try reloading the page.")}</p>` : ""}
    ${picked ? `<dl class="facts"><div><dt>${storeLabel("Product")}</dt><dd>${esc(picked.name)}</dd></div><div><dt>${storeLabel("Price vs department average")}</dt><dd>${cash(picked.price)} vs ${cash(catAvg)}</dd></div><div><dt>${storeLabel("Orders")}</dt><dd>${soldLabel(picked.sold ?? 0)}</dd></div><div><dt>${t("Free shipping on orders of ৳1,500 or more", "৳১,৫০০ বা তার বেশি অর্ডারে ফ্রি ডেলিভারি")}</dt><dd>${picked.freeShipping ? storeLabel("Yes") : storeLabel("No")}</dd></div><div><dt>${storeLabel("Rating")}</dt><dd>${t(`${(picked.rating ?? 0).toFixed(1)} / 5`, `${bnDigits((picked.rating ?? 0).toFixed(1))} / ৫`)}</dd></div></dl>
    <p class="muted">${storeLabel("Logistics Performance and Sales Performance panels aren’t available — the catalogue carries no logistics or sales-trend data. There is no 0–100 sales-trend index and no price history yet.")}</p>
    <h3 class="seller-ops-sec-title">${storeLabel("Similar products")}</h3><div class="suite-grid seller-w3-ds-grid">${similar.map(card).join("")}</div>` : `<p class="muted">${storeLabel("Paste a Nook product link or pick a product to compare price, orders, shipping, and similar listings.")}</p>`}</section>`;
  }
  if (sub === "api") {
    const services = ["Product search", "Category & attributes", "Freight & shipment", "Product management", "Order sync", "Inventory sync", "Pricing rules", "Image library", "Supplier directory", "Logistics tracking", "Returns sync", "Payout reports", "Coupon engine", "Review import", "Bulk listing", "Webhook events"];
    return head + `<section class="surface pad seller-ops-card">${w3Head(storeLabel("Dropshipping API"))}
    <h3 class="seller-ops-sec-title">${storeLabel("Become a Nook API developer — 4 steps (not built yet)")}</h3>
    <ol class="seller-w3-steps"><li>${storeLabel("Apply for developer access")}</li><li>${storeLabel("Choose API services")}</li><li>${storeLabel("Learn to call them")}</li><li>${storeLabel("Pass a simulation test")}</li></ol>
    <p class="seller-w3-note"><span>${storeLabel("Nook has no DS API onboarding, no app/key concept and no App Console yet — the steps above are what a real onboarding needs (Phase 3). The 16 services below are labels, not callable endpoints.")}</span></p>
    <div class="seller-ops-chips">${services.map((x) => `<span class="seller-ops-chip is-static">${storeLabel(x)}</span>`).join("")}</div>
    <p class="muted">${t("Nook’s own seller tools are documented on the Developer & API tab.", "Nook-এর নিজস্ব বিক্রেতা টুলগুলো Developer ও API ট্যাবে দেওয়া আছে।")} <a class="seller-tap-link" href="${route("developer")}">${storeLabel("Developer & API")} →</a></p></section>`;
  }
  if (sub === "financial") {
    return head + w3Unavailable("finances", storeLabel("Financial services"), storeLabel("Financial services for dropshippers aren’t available in Nook yet — no credit, financing or payment services exist for DS sellers."));
  }
  /* Find products to sell (SE-06): text search, category pills, filters/sorts over catalogue data. */
  const q = (params.get("q") ?? "").toLowerCase();
  const cat = params.get("cat") ?? "";
  const freeOnly = params.get("free") === "1";
  const minP = Number(params.get("min") || 0);
  const maxP = Number(params.get("max") || 0);
  /* L41 FE-3 (E4 P3-6): min>max silently emptied the results. */
  const priceRangeInvalid = (params.get("min") || params.get("max"))
    && (!Number.isFinite(minP) || !Number.isFinite(maxP) || minP < 0 || maxP < 0
      || (minP > 0 && maxP > 0 && minP > maxP));
  const sort = params.get("sort") ?? "rec";
  const cats = [...new Set(catalogProducts.map((x) => x.category))];
  let results = [...catalogProducts];
  if (q) results = results.filter((x) => (x.name + " " + (x.category ?? "")).toLowerCase().includes(q));
  if (cat) results = results.filter((x) => x.category === cat);
  if (freeOnly) results = results.filter((x) => x.freeShipping);
  if (minP) results = results.filter((x) => x.price >= minP);
  if (maxP) results = results.filter((x) => x.price <= maxP);
  if (sort === "price-asc") results.sort((a, b) => a.price - b.price);
  else if (sort === "price-desc") results.sort((a, b) => b.price - a.price);
  else results.sort((a, b) => (b.sold ?? 0) - (a.sold ?? 0));
  const winning = [...catalogProducts].sort((a, b) => (b.sold ?? 0) - (a.sold ?? 0)).slice(0, 8);
  const fast = catalogProducts.filter((x) => x.freeShipping).sort((a, b) => (b.sold ?? 0) - (a.sold ?? 0)).slice(0, 8);
  const recommended = [...catalogProducts].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0)).slice(0, 8);
  const searched = q || cat || freeOnly || minP || maxP;
  return head + `<section class="surface pad seller-ops-card">${w3Head(storeLabel("Find products to sell"))}
  <form class="seller-filters" action="/commerce.html"><input type="hidden" name="view" value="seller"><input type="hidden" name="tab" value="ds-centre"><input type="hidden" name="sub" value="find">
  <label>${storeLabel("Search products")}<input type="search" name="q" value="${esc(params.get("q") ?? "")}" placeholder="${storeLabel("Search products")}" maxlength="120"></label>
  <label>${storeLabel("Min price (BDT)")}<input name="min" type="number" min="0" max="1000000" value="${esc(params.get("min") ?? "")}"${priceRangeInvalid ? ` aria-invalid="true" aria-describedby="ds-price-error"` : ""}></label>
  <label>${storeLabel("Max price (BDT)")}<input name="max" type="number" min="0" max="1000000" value="${esc(params.get("max") ?? "")}"${priceRangeInvalid ? ` aria-invalid="true" aria-describedby="ds-price-error"` : ""}></label>
  <label class="facet-check"><input type="checkbox" name="free" value="1" ${freeOnly ? "checked" : ""}> ${t("Free shipping on orders of ৳1,500 or more", "৳১,৫০০ বা তার বেশি অর্ডারে ফ্রি ডেলিভারি")}</label>
  <label>${storeLabel("Sort")}<select name="sort">${[["rec", "Recommendations"], ["sales", "Sales"], ["price-asc", "Price: low to high"], ["price-desc", "Price: high to low"]].map(([v, l]) => `<option value="${v}" ${v === sort ? "selected" : ""}>${storeLabel(l)}</option>`).join("")}</select></label>
  <button class="quiet" type="submit">${storeLabel("Search")}</button></form>
  ${priceRangeInvalid ? `<p class="bulk-error" id="ds-price-error" role="alert">${t("Minimum price must not be higher than maximum price — swap them or clear one, then search again.", "সর্বনিম্ন দাম সর্বোচ্চ দামের বেশি হতে পারবে না — বদলে দিন বা একটি মুছে আবার খুঁজুন।")}</p>` : ""}
  ${noCatalog ? `<p class="muted">${storeLabel("No products in the catalogue right now — the live product list could not be loaded. Try reloading the page.")}</p>` : ""}
  <p><button class="quiet" type="button" data-do="seller-ds-image-search" data-value="" aria-describedby="ds-image-note">${storeLabel("Search by image")}</button> <small class="muted" id="ds-image-note">${storeLabel("Image search isn’t available yet.")}</small></p>
  <div class="seller-ops-chips">${cats.map((c) => `<a class="seller-ops-chip${c === cat ? " is-active" : ""}" href="${route("ds-centre", { sub: "find", cat: c })}"${c === cat ? ` aria-current="true"` : ""}>${esc(((di) => di >= 0 ? departmentLabel(departmentMap[c]?.name ?? c, di) : (departmentMap[c]?.name ?? c))(departments.findIndex(([k]) => k === c)))}</a>`).join("")}</div>
  ${searched && !priceRangeInvalid ? `<h3 class="seller-ops-sec-title">${storeLabel("Search results")} (${displayNumber(results.length)})</h3>${results.length ? `<div class="suite-grid seller-w3-ds-grid">${results.slice(0, 24).map(card).join("")}</div>` : blank("products matching this search")}` : ""}
  </section>
  <section class="surface pad seller-ops-card">${w3Head(storeLabel("Winning products — recent bestselling"))}<p class="muted">${storeLabel("Winning cards show sold counts only, no prices.")}</p>${winning.length ? `<div class="suite-grid seller-w3-ds-grid">${winning.map(winCard).join("")}</div>` : `<p class="muted">${storeLabel("No products in the catalogue right now.")}</p>`}</section>
  <section class="surface pad seller-ops-card">${w3Head(storeLabel("Fast delivery"))}<p class="muted">${t("Enjoy speedy shipping service here — free-shipping picks (free on orders of ৳1,500 or more), fastest first by sales.", "এখানে দ্রুত ডেলিভারি উপভোগ করুন — ফ্রি ডেলিভারির পণ্য (৳১,৫০০ বা তার বেশি অর্ডারে ফ্রি), বিক্রি অনুযায়ী দ্রুততম আগে।")}</p>${fast.length ? `<div class="suite-grid seller-w3-ds-grid">${fast.map(card).join("")}</div>` : `<p class="muted">${storeLabel("No products in the catalogue right now.")}</p>`}</section>
  <section class="surface pad seller-ops-card">${w3Head(storeLabel("Recommend for you"))}<p class="muted">${storeLabel("Top-selling products based on best sellers in the Nook catalogue — no browsing history is tracked, so this is not personalised.")}</p>${recommended.length ? `<div class="suite-grid seller-w3-ds-grid">${recommended.map(card).join("")}</div>` : `<p class="muted">${storeLabel("No products in the catalogue right now.")}</p>`}</section>
  <section class="surface pad seller-ops-card">${w3Head(storeLabel("Ordering from a supplier"))}<p class="muted">${storeLabel("The DS Centre is research only — it doesn’t place supplier orders or sync tracking back. To order from a supplier, place the order yourself with the customer’s shipping address, pay, then copy the tracking number back to your store. For a quote, use the ")}<a class="quiet" href="${route("b2b")}">${storeLabel("Wholesale & B2B quote inbox ↗")}</a>${storeLabel(". “Hot” / “Growth” tags don’t exist yet — the catalogue carries no order-velocity data.")}</p></section>`;
}
function developerPage() {
  /* Council L15 (FE-3, E4 P3-2): section bodies were raw English in BN.
     Each section carries [title, EN body, BN body]; endpoint paths,
     methods and field names stay Latin in both (they are identifiers),
     the prose around them is Bangla in BN mode. */
  const sections = [
    ["Seller API",
      "Seller Center talks to the Nook backend at /api/v1/seller with a Bearer JWT (from seller registration).",
      "Seller Center, Bearer JWT দিয়ে (বিক্রেতা নিবন্ধন থেকে পাওয়া) /api/v1/seller ঠিকানায় Nook ব্যাকএন্ডের সঙ্গে যোগাযোগ করে।"],
    ["Products",
      "List, create, and update products. GET /api/v1/seller/products · POST /api/v1/seller/products · PATCH /api/v1/seller/products/{id}",
      "পণ্যের তালিকা দেখুন, তৈরি করুন ও হালনাগাদ করুন। GET /api/v1/seller/products · POST /api/v1/seller/products · PATCH /api/v1/seller/products/{id}"],
    ["Inventory",
      "Stock levels and variant stock. GET /api/v1/seller/inventory · PATCH /api/v1/seller/inventory/{product_id}",
      "স্টকের পরিমাণ ও ভ্যারিয়েন্টের স্টক। GET /api/v1/seller/inventory · PATCH /api/v1/seller/inventory/{product_id}"],
    ["Orders",
      "List orders, update status, add tracking. GET /api/v1/seller/orders · PATCH /api/v1/seller/orders/{id}/status",
      "অর্ডারের তালিকা দেখুন, অবস্থা হালনাগাদ করুন, ট্র্যাকিং যোগ করুন। GET /api/v1/seller/orders · PATCH /api/v1/seller/orders/{id}/status"],
    ["Disputes",
      "GET /api/v1/seller/disputes · POST /api/v1/seller/disputes/{id}/reply · POST /api/v1/seller/disputes/{id}/resolve",
      "GET /api/v1/seller/disputes · POST /api/v1/seller/disputes/{id}/reply · POST /api/v1/seller/disputes/{id}/resolve"],
    ["Finances & analytics",
      "GET /api/v1/seller/finances (gross, 5% fee, net, refunded_total, withdrawn_total, per-order refunded/net) · POST /api/v1/seller/finances/withdraw (no real money moves) · GET /api/v1/seller/finances/withdrawals (paginated history) · DELETE /api/v1/seller/finances/withdrawals/{id-or-reference} (pending only, keeps the row as cancelled) · GET /api/v1/seller/analytics",
      "GET /api/v1/seller/finances (মোট, ৫% ফি, নিট, refunded_total, withdrawn_total, প্রতি অর্ডারে refunded/net) · POST /api/v1/seller/finances/withdraw (আসল টাকা নড়ে না) · GET /api/v1/seller/finances/withdrawals (পেজ অনুযায়ী ইতিহাস) · DELETE /api/v1/seller/finances/withdrawals/{id-or-reference} (শুধু অপেক্ষমাণ, সারিটি বাতিল হিসেবে থাকে) · GET /api/v1/seller/analytics"],
    ["Coupons",
      "GET /api/v1/seller/coupons (each row carries used redemption count + is_select) · POST /api/v1/seller/coupons · PATCH /api/v1/seller/coupons/{id} · DELETE /api/v1/seller/coupons/{id} (hard-deletes when never used, deactivates — code stays reserved — when already used)",
      "GET /api/v1/seller/coupons (প্রতিটি সারিতে ব্যবহৃত সংখ্যা + is_select থাকে) · POST /api/v1/seller/coupons · PATCH /api/v1/seller/coupons/{id} · DELETE /api/v1/seller/coupons/{id} (কখনো ব্যবহার না হলে পুরোপুরি মুছে যায়, ব্যবহার হয়ে থাকলে নিষ্ক্রিয় হয় — কোডটি সংরক্ষিত থাকে)"],
    ["Notifications",
      "GET /api/v1/notifications (own feed, newest first) · GET /api/v1/notifications/unread-count · POST /api/v1/notifications/{id}/read · POST /api/v1/notifications/read-all — a seller gets a notification when an order is placed on their store",
      "GET /api/v1/notifications (নিজের ফিড, নতুন আগে) · GET /api/v1/notifications/unread-count · POST /api/v1/notifications/{id}/read · POST /api/v1/notifications/read-all — দোকানে অর্ডার এলে বিক্রেতা একটি বিজ্ঞপ্তি পান"],
    ["Product images (upload)",
      "POST /api/v1/seller/products/{id}/images — multipart field “image”, JPG/PNG/WebP only, max 5 MB → 201 {url, filename, size_bytes, content_type}. Served at GET /uploads/<file>. Seller role, own product only.",
      "POST /api/v1/seller/products/{id}/images — multipart ফিল্ড “image”, শুধু JPG/PNG/WebP, সর্বোচ্চ ৫ MB → ২০১ {url, filename, size_bytes, content_type}। GET /uploads/<file> ঠিকানায় পাওয়া যায়। বিক্রেতার ভূমিকা, শুধু নিজের পণ্য।"],
    ["Verification (KYC)",
      "GET /api/v1/seller/kyc · POST /api/v1/seller/kyc/documents (multipart fields “kind” + “file”; images JPG/PNG/WebP ≤ 5 MB, video MP4/WebM ≤ 50 MB → 201, no file path or URL in the response) · GET /api/v1/seller/kyc/documents/{id}/file (owner or admin only) · POST /api/v1/seller/kyc/resubmit. Publishing a product (status active) needs KYC approved — otherwise 403 “seller verification (KYC) is required before publishing products”; drafts are always allowed.",
      "GET /api/v1/seller/kyc · POST /api/v1/seller/kyc/documents (multipart ফিল্ড “kind” + “file”; ছবি JPG/PNG/WebP ≤ ৫ MB, ভিডিও MP4/WebM ≤ ৫০ MB → ২০১, উত্তরে কোনো ফাইলের পথ বা URL থাকে না) · GET /api/v1/seller/kyc/documents/{id}/file (শুধু মালিক বা অ্যাডমিন) · POST /api/v1/seller/kyc/resubmit। পণ্য প্রকাশ করতে (অবস্থা active) KYC অনুমোদন লাগবে — না হলে ৪০৩ “seller verification (KYC) is required before publishing products”; খসড়া সবসময় অনুমোদিত।"],
  ];
  const methodChip = (body) => {
    const methods = [...new Set([...body.matchAll(/\b(GET|POST|PATCH|DELETE)\b/g)].map((m) => m[1]))];
    const tone = { GET: "done", POST: "attention", PATCH: "neutral", DELETE: "danger" };
    return methods.map((m) => badge(m, tone[m])).join(" ");
  };
  return `<section class="surface pad seller-ops-card"><p class="muted">${storeLabel("Reference for Nook’s seller APIs. No calls are made from this page.")}</p>
  ${sections.map(([title, en, bn]) => `<div class="seller-w3-dev-sec"><h2>${esc(storeLabel(title))} ${methodChip(en)}</h2><p class="seller-w3-code"><code>${esc(t(en, bn))}</code></p></div>`).join("")}
  <div class="seller-w3-dev-sec"><h2>${storeLabel("Example")}</h2><pre class="seller-code seller-w3-pre">curl -H "Authorization: Bearer &lt;token&gt;" \
  /api/v1/seller/products</pre>
  <p class="muted">${storeLabel("Never put a real token in a listing or a shared file.")}</p></div>
  <p class="seller-w3-note"><span><strong>${storeLabel("What Nook’s developer platform does not have yet")}:</strong> ${storeLabel("No app/key concept, no App Console, no API permission requests, no OAuth authorisation flow, no announcements, community or support tickets, and no error taxonomy page — the seller API uses a Bearer token only. A developer platform needs backend work (Phase 3).")}</span></p></section>`;
}

/* ---------- remaining pages ---------- */
/* A checkout preview expires 30 minutes after it was written (newer
   previews carry expiresAt; older ones fall back to updatedAt + 30 min).
   Seller Center ignores stale previews instead of listing a dead
   "incomplete checkout" forever. */
function checkoutPreviewFresh(entry) {
  if (!entry) return false;
  const expiry = entry.expiresAt ? Date.parse(entry.expiresAt) : Date.parse(entry.updatedAt) + 30 * 60 * 1000;
  return Number.isFinite(expiry) && expiry > Date.now();
}
function abandonedPage() {
  const raw = read("checkout-preview", null);
  const entry = checkoutPreviewFresh(raw) ? raw : null;
  /* Wave 2 (D2 §7.5): browser-local scope stated first and plainly —
     this is never a store-wide abandoned-checkout list. */
  return `<section class="surface pad seller-ops-card seller-ops-empty-card"><h2>${storeLabel("Incomplete checkouts")}</h2>
  <p class="muted">${storeLabel("The latest checkout started in this browser appears here until an order is placed.")} ${t("Checkouts from buyers on other devices aren't shown — there's no store-wide list yet.", "অন্য ডিভাইসের ক্রেতাদের চেকআউট এখানে দেখানো হয় না — এখনো দোকানজুড়ে কোনো তালিকা নেই।")}</p>${
    entry
      ? table(["Checkout", "Items", "Total", "Last activity", "Action"], [[
          esc(entry.id), esc(displayNumber(entry.units)), cash(entry.total),
          esc(new Date(entry.updatedAt).toLocaleString(storeLanguage() === "bn" ? "bn-BD" : "en-GB", { timeZone: "Asia/Dhaka" })),
          btn("View details", "seller-checkout", entry.id),
        ]], 0, "abandoned-table", ["", "seller-ops-num", "seller-ops-num", "", "seller-ops-action"])
      : sellerOpsEmpty(esc(storeLabel("No incomplete checkouts yet.")))
  }</section>`;
}
function records(tab) {
  /* These tabs have no server support yet. Wave 3 (D5 §4.8): one
     shared unavailable state with a factual line each and a real
     alternative where one exists. Tab ids/labels/routes preserved. */
  if (tab === "drafts") {
    return `<section class="surface pad seller-ops-card seller-ops-empty-card"><h2>${storeLabel("Draft orders")}</h2>
    <p class="muted">${esc(storeLabel(labels[tab] + " isn’t available yet, so nothing is listed here and nothing can be created yet."))}</p>
    <p class="muted">${t("Orders are created by buyers at checkout and managed in Orders.", "অর্ডার ক্রেতারা চেকআউটে তৈরি করেন এবং অর্ডার ট্যাবে পরিচালনা করা হয়।")}</p>
    <p><a class="quiet" href="${route("orders")}">${storeLabel("Orders")}</a></p></section>`;
  }
  const info = {
    collections: [t("Collections aren't available yet — group products with Store categories for now.", "কালেকশন এখনো উপলব্ধ নয় — আপাতত Store categories দিয়ে পণ্য গ্রুপ করুন।"), `<a class="quiet" href="${route("store-categories")}">${storeLabel("Store categories")}</a>`],
    content: [t("Store content pages aren't available yet — your store profile and announcement bar are on the Store profile tab.", "দোকানের কনটেন্ট পৃষ্ঠা এখনো উপলব্ধ নয় — আপনার দোকানের প্রোফাইল ও ঘোষণা বার Store profile ট্যাবে আছে।"), `<a class="quiet" href="${route("store-profile")}">${storeLabel("Store profile")}</a>`],
    markets: [t("Markets aren't available yet — Nook sells within Bangladesh only for now.", "মার্কেট এখনো উপলব্ধ নয় — Nook আপাতত শুধু বাংলাদেশের ভেতরে বিক্রি করে।"), ""],
    "online-store": [t("A separate Online Store channel isn't available yet — your storefront is your store page on Nook.", "আলাদা Online Store চ্যানেল এখনো উপলব্ধ নয় — Nook-এ আপনার দোকানের পৃষ্ঠাই আপনার স্টোরফ্রন্ট।"), `<a class="quiet" href="${route("store-profile")}">${storeLabel("Store profile")}</a>`],
    pos: [t("Point of Sale isn't available yet — there is no in-person checkout on Nook.", "পয়েন্ট অব সেল এখনো উপলব্ধ নয় — Nook-এ সরাসরি চেকআউট নেই।"), ""],
    apps: [t("Apps aren't available yet — no app can be connected to this store.", "অ্যাপ এখনো উপলব্ধ নয় — এই দোকানের সঙ্গে কোনো অ্যাপ যুক্ত করা যায় না।"), `<a class="quiet" href="${route("developer")}">${storeLabel("Developer & API")}</a>`],
  }[tab];
  const body = info ? info[0] : storeLabel(labels[tab] + " isn’t available yet, so nothing is listed here and nothing can be created yet.");
  const action = info ? info[1] : "";
  return w3Unavailable(tab, esc(storeLabel(labels[tab])), esc(body), action);
}
function content(tab, params) {
  if (tab === "overview") return overviewPage(params);
  if (tab === "analytics") return analyticsPage(params);
  if (tab === "orders") return ordersPage(params);
  if (tab === "abandoned") return abandonedPage();
  if (tab === "returns") return returnsPage(params);
  if (tab === "products") return productsPage(params);
  if (tab === "inventory") return inventoryPage(params);
  if (tab === "messages") return messagesPage(params);
  if (tab === "customers") return customersPage(params);
  if (tab === "reviews") return reviewsPage();
  if (tab === "qa") return qaPage();
  if (tab === "promotions") return promotionsPage(params);
  if (tab === "discounts") return promotionsPage({ ...params, get: (k) => (k === "sub" ? "coupons" : params.get(k)) });
  if (tab === "campaigns") return promotionsPage({ ...params, get: (k) => (k === "sub" ? "campaigns" : params.get(k)) });
  if (tab === "store-profile") return storeProfilePage();
  if (tab === "verification") return verificationPage();
  if (tab === "store-categories") return storeCategoriesPage();
  if (tab === "finances") return financesPage();
  if (tab === "shipping") return shippingPage();
  if (tab === "payments") return paymentsPage();
  if (tab === "performance") return performancePage();
  if (tab === "notifications") return notificationsPage();
  if (tab === "marketing") return marketingPage();
  if (tab === "affiliate") return affiliatePage();
  if (tab === "settings") return settingsPage();
  if (tab === "staff") return staffPage();
  if (tab === "domains") return domainsPage();
  if (tab === "guides") return guidesPage(params);
  if (tab === "ds-centre") return dsCentrePage(params);
  if (tab === "developer") return developerPage();
  if (tab === "b2b") {
    /* No B2B quote endpoint exists in the seller API — no quote inbox,
       no buyer requests, no offers. Say so instead of listing
       localStorage quotes that were never sent anywhere. The buyer
       quote form itself lives in suite.js. */
    return w3Unavailable("b2b", storeLabel("Wholesale & B2B"), storeLabel("Wholesale &amp; B2B quotes aren’t available yet — there is no quote inbox, so no buyer quote requests arrive here and no offers can be sent."), `<a class="quiet" href="${route("guides")}">${storeLabel("Seller guides & policies")}</a>`);
  }
  return records(tab);
}

/* API disputes only (GET /seller/disputes); the old local dispute
   records (DSP-B-*) are gone with the demo data. */
const disputeById = (id) => cachedDisputes().find((x) => x.id === id) ?? null;
/* ESC slice: per-dispute extras fetched when the modal opens (the list
   cache carries neither the message thread nor the order totals). */
const sellerDisputeThreads = {};
const sellerDisputeOrders = {};
let sellerDisputeModalSeq = 0;

/* ---------- events ---------- */
function editFields(fields, values) {
  return fields.map(([label, type], i) =>
    `<label>${esc(modalLabel(label))}${type === "textarea" ? `<textarea name="f${i}" rows="3" maxlength="500">${esc(values["f" + i] ?? "")}</textarea>` : `<input name="f${i}" type="${["number", "percent"].includes(type) ? "number" : "text"}" ${i === 0 ? "required" : ""} ${type === "code" ? 'maxlength="20" pattern="[A-Za-z0-9\\-]{3,20}"' : type === "percent" ? 'min="1" max="100" required' : type === "number" ? 'min="0" max="100000000"' : 'maxlength="120"'} value="${esc(values["f" + i] ?? "")}">`}</label>`).join("");
}
const subsFor = (cat) => {
  const dept = departments.find(([k]) => k === cat);
  return dept ? dept[2].split("|") : [];
};
/* Loop 29 FE-3 (E4 P3-1): subcategory options rendered raw English in
   BN while the department select above them was BN. Labels now go
   through storeLabel() (the dictionary already carries every taxonomy
   subcategory); the option VALUE stays the English taxonomy name, so
   the submit gate (subsFor().includes(...)) and subIdFor() are
   unchanged. */
/* Loop 49 FE-3 (E4 P3-1): no empty option meant the first subcategory
   was silently auto-assigned and saved untouched. The empty
   "Choose subcategory (optional)" option is selected unless a real
   subcategory was chosen/stored; untouched saves sub:null. */
const subOptionsHTML = (subs, selected = "") =>
  `<option value="" ${selected ? "" : "selected"}>${t("Choose subcategory (optional)", "উপবিভাগ বেছে নিন (ঐচ্ছিক)")}</option>` +
  subs.map((s) => `<option value="${esc(s)}" ${s === selected ? "selected" : ""}>${esc(storeLabel(s))}</option>`).join("");
/* Group flat API variants ("Size: S") back into modal groups. */
const subNameFor = (category, subId) => {
  if (!subId) return "";
  return subsFor(category).find((name) => subIdFor(category, name) === subId) ?? "";
};
const detailToModalRecord = (d) => {
  const groups = [];
  for (const v of d.variants ?? []) {
    const parts = String(v.name).split(/:\s*/);
    const g = parts.length > 1 ? parts[0] : v.name;
    const o = parts.length > 1 ? parts.slice(1).join(": ") : v.name;
    let grp = groups.find((x) => x.name === g);
    if (!grp) { grp = { name: g, options: [], stocks: {}, deltas: {}, ids: {} }; groups.push(grp); }
    grp.options.push(o);
    grp.stocks[o] = v.stock;
    grp.deltas[o] = v.price_delta ? v.price_delta : "";
    grp.ids[o] = v.id;
  }
  const specs = Object.entries(d.attributes ?? {}).slice(0, 4).map(([k, v]) => ({ k, v: String(v) }));
  return { id: d.id, name: d.name, brand: d.brand ?? "", category: d.category, subcategory: d.sub ?? "", subcategoryName: subNameFor(d.category, d.sub),
    price: d.price, original: d.original, description: d.description ?? "",
    variants: groups, variantGroups: groups, specs, photos: d.images ?? [], images: d.images ?? [],
    stock: d.stock, maxPerShopper: d.max_per_shopper ?? "", published: d.status === "active", status: d.status,
    freeShipping: d.free_shipping, choice: d.choice };
};
/* Last product detail opened for editing (keeps existing image URLs across
   a save — the list rows carry no images). */
let lastProductDetail = null;
const variantStocksFieldset = (groups, ex) => `<fieldset><legend>${storeLabel("Stock & price per variant")}</legend>${groups.flatMap((v) => v.options.map((o) => `<label>${esc(v.name)}: ${esc(o)} ${storeLabel("— stock")}<input name="vs_${esc(v.name)}:${esc(o)}" type="number" min="0" max="999999" value="${esc(v.stocks?.[o] ?? "")}"></label><label>${esc(v.name)}: ${esc(o)} ${storeLabel("— price change vs base (BDT, e.g. +200 or -100)")}<input name="vp_${esc(v.name)}:${esc(o)}" type="number" min="-1000000" max="1000000" value="${esc(v.deltas?.[o] ?? "")}"></label><label>${esc(v.name)}: ${esc(o)} ${storeLabel("— SKU code")}<input name="vsku_${esc(v.name)}:${esc(o)}" maxlength="50" value="${esc(ex.skus?.[`${v.name}:${o}`] ?? "")}"><small class="muted">${storeLabel("SKU codes are kept in this browser only for now.")}</small></label><label>${esc(v.name)}: ${esc(o)} ${storeLabel("— weight (kg)")}<input name="vw_${esc(v.name)}:${esc(o)}" type="number" step="0.001" min="0" max="1000" value="${esc(ex.variantDims?.[`${v.name}:${o}`]?.weightKg ?? "")}"><small class="muted">${storeLabel("Variant weight is kept in this browser only for now.")}</small></label><label>${esc(v.name)}: ${esc(o)} ${storeLabel("— dimensions L × W × H (cm)")}<input name="vd_${esc(v.name)}:${esc(o)}" maxlength="40" placeholder="${t("e.g. 30 × 20 × 10", "যেমন ৩০ × ২০ × ১০")}" value="${esc(ex.variantDims?.[`${v.name}:${o}`]?.dimensions ?? "")}"><small class="muted">${storeLabel("Variant dimensions are kept in this browser only for now.")}</small></label>`)).join("")}</fieldset>`;
/* Loop 28 FE-3 (E4 P3-2): title counter used Latin digits in BN
   (25/120 beside ৭৯–১২০) — displayNumber localises both the initial
   render and every keystroke. */
window.nookTitleCount = (input) => {
  const c = input?.closest("form")?.querySelector("#title-count");
  if (c) c.textContent = displayNumber(input.value.length) + "/" + displayNumber(120);
};
window.nookVariantStocks = (input) => {
  /* Loop 25: variant stock used to need a second save — the stock
     fieldset only rendered for variants the record already had. Rebuild
     it live from the typed variant names/options so stock can be set in
     the same edit that creates the variant. */
  const form = input?.closest("form");
  const box = form?.querySelector("#variant-stocks");
  if (!form || !box) return;
  const groups = [0, 1, 2].map((i) => ({ name: (form.querySelector(`[name="vname${i}"]`)?.value ?? "").trim(), options: (form.querySelector(`[name="vopts${i}"]`)?.value ?? "").split(",").map((o) => o.trim()).filter(Boolean), stocks: {}, deltas: {}, ids: {} })).filter((v) => v.name && v.options.length);
  box.innerHTML = groups.length ? variantStocksFieldset(groups, productExtrasFor(form.querySelector('[name="id"]')?.value ?? "")) : "";
};
function productEditModal(record) {
  const variants = record?.variantGroups ?? [];
  const specs = record?.specs ?? [];
  const images = record?.images ?? [];
  const ex = productExtrasFor(record?.id);
  const tabs = [["basic", "1. Basic information"], ["price", "2. Price & dimensions"], ["logistics", "3. Logistics"], ["detail", "4. Detail page"], ["other", "5. Other settings"]];
  const tabBtns = `<div class="pdp-shortcuts seller-ops-ptabs" role="tablist">${tabs.map(([v, l], i) => `<button class="quiet ${i === 0 ? "on" : ""}" type="button" role="tab" aria-selected="${i === 0 ? "true" : "false"}" data-ptab-btn="${v}" onclick="window.nookProductTab(this,'${v}')">${storeLabel(l)}</button>`).join("")}</div>`;
  return `<form class="suite-form seller-product-form" data-form="seller-product">
    <input type="hidden" name="id" value="${esc(record?.id ?? "")}">
    ${tabBtns}
    <div data-ptab-panel="basic">
    <label>${storeLabel("Product name")}<input name="name" required minlength="3" maxlength="120" value="${esc(record?.name ?? "")}" oninput="window.nookTitleCount(this)"><small class="muted"><span id="title-count">${displayNumber((record?.name ?? "").length)}/${displayNumber(120)}</span> ${storeLabel("— aim for 79–120 characters: Brand + key feature + model/type. No “Hot Sale”, “Best Quality” or keyword stuffing.")}</small></label>
    <label>${storeLabel("Brand")}<input name="brand" maxlength="50" placeholder="${storeLabel("Brand name, or “No Brand”")}" value="${esc(record?.brand ?? "")}"><small class="muted">${storeLabel("Use “No Brand” for unbranded goods. Selling a registered brand you do not own can get the listing removed.")}</small></label>
    <label>${storeLabel("Department")}<select name="category" onchange="window.nookProductCategory(this)"><option value="" ${record?.category ? "" : "selected"}>${storeLabel("Choose a department")}</option>${departments.map(([key, label], di) => `<option value="${key}" ${key === record?.category ? "selected" : ""}>${esc(departmentLabel(label, di))}</option>`).join("")}</select></label>
    <label>${storeLabel("Subcategory")}<select name="subcategory">${record?.category ? subOptionsHTML(subsFor(record.category), record?.subcategoryName ?? "") : `<option value="">${storeLabel("Choose a department first")}</option>`}</select></label>
    <p><button class="quiet" type="button" onclick="window.nookSuggestCategory(this)">${storeLabel("Suggest category from title")}</button> <small class="muted" id="cat-suggest-note"></small></p>
    <label>${storeLabel("Image URL")}<input name="photoUrl" maxlength="500" inputmode="url" placeholder="https://…" value=""><small class="muted">${storeLabel("Added to the product’s images on save.")} ${t("Use a valid http:// or https:// link.", "সঠিক http:// বা https:// লিঙ্ক ব্যবহার করুন।")}</small></label>
    <label>${storeLabel("Upload image")}<input type="file" name="photoFile" accept="image/*" onchange="window.nookProductImageCheck(this)"><small class="muted">${t("JPG/PNG/WebP, max 5 MB. Images are optional — listings without a photo show an “Image unavailable” placeholder; 1:1 or 3:4, minimum 800×800 recommended, no watermarks or promo text. The first image is the main image. The photo uploads after the product is saved.", "JPG/PNG/WebP, সর্বোচ্চ ৫ MB। ছবি ঐচ্ছিক — ছবি ছাড়া লিস্টিংয়ে “ছবি পাওয়া যাচ্ছে না” দেখাবে; ১:১ বা ৩:৪, কমপক্ষে ৮০০×৮০০ সুপারিশ করা হয়, কোনো ওয়াটারমার্ক বা প্রচারণার লেখা নয়। প্রথম ছবিটিই মূল ছবি। পণ্য সংরক্ষণের পর ছবিটি আপলোড হবে।")}</small></label><p class="field-error" data-photo-error role="alert" hidden></p>
    ${images.length ? `<fieldset><legend>${storeLabel("Remove images")}</legend><p class="muted">${storeLabel("Tick an image to remove it on save.")}</p>${images.map((u, i) => `<label class="facet-check seller-ops-existing-images"><input type="checkbox" name="rmimg${i}" value="${esc(u)}">${/^(?:\/|https?:\/\/)/.test(String(u)) ? `<img src="${esc(u)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-nook-hero="1">` : `<span class="product-no-image" role="img" style="width:64px;height:64px;flex:none" aria-label="${storeLabel("Image unavailable")}">${NO_IMAGE_SVG}<span class="img-fallback-label">${storeLabel("Image unavailable")}</span></span>`}${removeImageLabel(i + 1)}</label>`).join("")}</fieldset>` : ""}
    <p class="muted">${storeLabel("Marketing images (1:1 white-background + 3:4 scene) and product video are not supported yet.")}</p>
    </div>
    <div data-ptab-panel="price" style="display:none">
    <label>${storeLabel("Price (BDT)")}<input name="price" type="number" required min="1" max="1000000" value="${esc(record?.price ?? "")}"></label>
    <label>${storeLabel("Compare-at / original price (BDT)")}<input name="original" type="number" min="0" max="1000000" value="${esc(record?.original ?? "")}"></label>
    <fieldset><legend>${storeLabel("Variants (up to 3 — e.g. Size: S, M, L)")}</legend>${[0, 1, 2].map((i) => `<label>${variantNameLabel(i + 1)}<input name="vname${i}" maxlength="30" oninput="window.nookVariantStocks(this)" value="${esc(variants[i]?.name ?? "")}"></label><label>${storeLabel("Options (comma-separated)")}<input name="vopts${i}" maxlength="120" oninput="window.nookVariantStocks(this)" value="${esc((variants[i]?.options ?? []).join(", "))}"></label>`).join("")}</fieldset>
    <div id="variant-stocks">${variants.length ? variantStocksFieldset(variants, ex) : ""}</div>
    <fieldset><legend>${storeLabel("Tiered pricing (bulk discounts)")}</legend><p class="muted">${storeLabel("Tiered pricing is kept in this browser only for now.")}</p>${[0, 1].map((i) => `<label>${tierLabel(i + 1 === 1 ? 3 : 5)}<input name="tier${i}" type="number" min="1" max="1000000" value="${esc(ex.tiers?.[i] ?? "")}"></label>`).join("")}</fieldset>
    <label>${storeLabel("Minimum order quantity")}<input name="moq" type="number" min="1" max="99" value="${esc(ex.moq ?? "")}"><small class="muted">${storeLabel("Minimum order quantity is kept in this browser only for now.")}</small></label>
    <label>${storeLabel("Max per shopper")}<input name="maxPerShopper" type="number" min="1" max="99" value="${esc(record?.maxPerShopper ?? "")}"><small class="muted">${storeLabel("Saved to the server (1–99).")}</small></label>
    <label>${storeLabel("Package weight (kg)")}<input name="weightKg" type="number" step="0.001" min="0" max="1000" value="${esc(ex.weightKg ?? "")}"><small class="muted">${storeLabel("Package weight is kept in this browser only for now.")}</small></label>
    <label>${storeLabel("Package dimensions — L × W × H (cm)")}<input name="dimensions" maxlength="40" placeholder="${t("e.g. 30 × 20 × 10", "যেমন ৩০ × ২০ × ১০")}" value="${esc(ex.dimensions ?? "")}"><small class="muted">${storeLabel("Package dimensions are kept in this browser only for now.")}</small></label>
    </div>
    <div data-ptab-panel="logistics" style="display:none">
    <p class="muted">${storeLabel("Shipping templates live on the Shipping & delivery tab (this browser only) and are not bound to listings yet. Declare shipment within 2 business days of payment.")}</p>
    <label>${storeLabel("Processing / handling time")}<select name="processingDays">${["1", "2", "3", "5", "7"].map((d) => `<option value="${d}" ${String(ex.processingDays ?? "1") === d ? "selected" : ""}>${businessDaysLabel(Number(d))}</option>`).join("")}</select><small class="muted">${storeLabel("Kept in this browser only for now.")}</small></label>
    <label>${storeLabel("Available units")}<input name="units" type="number" min="0" max="999999" value="${esc(record?.stock ?? 0)}" required><small class="muted">${storeLabel("Stock for this listing — saved to the server on both new and existing products.")}</small>${(() => { const vs = variants.flatMap((v) => v.options.map((o) => Number(v.stocks?.[o]))).filter((n) => Number.isFinite(n)); const sum = vs.reduce((a, n) => a + n, 0); return vs.length && record && sum !== record.stock ? `<small class="seller-stock-mismatch" role="note">${t(`Listing total ${displayNumber(record.stock)} ≠ variant total ${displayNumber(sum)} — these don't match. Inventory shows the variant total as Available; saving variant stock here does not change this listing total, and changing this total does not change variant stock.`, `লিস্টিংয়ের মোট ${displayNumber(record.stock)} ≠ ভ্যারিয়েন্টের মোট ${displayNumber(sum)} — এগুলো মেলে না। ইনভেন্টরিতে ভ্যারিয়েন্টের মোটই উপলব্ধ হিসেবে দেখায়; এখানে ভ্যারিয়েন্টের মজুত সংরক্ষণে এই লিস্টিংয়ের মোট বদলায় না, আর এই মোট বদলালে ভ্যারিয়েন্টের মজুত বদলায় না।`)}</small>` : ""; })()}</label>
    </div>
    <div data-ptab-panel="detail" style="display:none">
    <fieldset><legend>${storeLabel("Specifications (up to 4 rows)")}</legend>${[0, 1, 2, 3].map((i) => `<label>${specKeyLabel(i + 1)}<input name="skey${i}" maxlength="40" value="${esc(specs[i]?.k ?? "")}"></label><label>${storeLabel("Value")}<input name="sval${i}" maxlength="80" value="${esc(specs[i]?.v ?? "")}"></label>`).join("")}</fieldset>
    <label>${storeLabel("Description")}<textarea name="description" rows="5" maxlength="5000">${esc(record?.description ?? "")}</textarea><small class="muted">${storeLabel("500–5,000 characters recommended. Plain text only — no rich text, images or external links in the description yet.")}</small></label>
    <p class="muted">${storeLabel("Product instruction manuals cannot be attached yet.")}</p>
    </div>
    <div data-ptab-panel="other" style="display:none">
    <label class="facet-check"><input type="checkbox" name="freeShipping" ${record?.freeShipping ? "checked" : ""}> ${t("Free shipping (orders of ৳1,500 or more)", "ফ্রি ডেলিভারি (৳১,৫০০ বা তার বেশি অর্ডারে)")}</label>
    <label class="facet-check"><input type="checkbox" name="choice" ${record?.choice ? "checked" : ""}> ${storeLabel("Nook Choice badge (needs free shipping on)")}</label>
    ${/* L4-B P3: for a KYC-approved seller a NEW product defaults to
      Published (draft stays an explicit choice in the dropdown) —
      the old form always opened on Draft, so approved sellers had
      to flip it on every listing. Edits keep the listing's own
      status; unapproved sellers still open on Draft. */
      ""}
    <label>${storeLabel("Listing status")}<select name="published"><option value="no" ${record && !record.published ? "selected" : ""}>${storeLabel("Draft")}</option><option value="yes" ${!record ? (kycApproved() ? "selected" : "") : (record.published ? "selected" : "")}>${storeLabel("Published")}</option></select><small class="muted">${!cachedKyc() ? storeLabel("Loading…") : kycApproved() ? storeLabel("Publishing is available — your verification is approved.") : storeLabel("Publishing needs approved verification (KYC) — until then, save as Draft. Drafts can be prepared at once; publishing goes live after approval.")}</small></label>
    ${record ? `<p class="muted">${storeLabel("Listing quality:")} <strong>${storeLabel(qualityScore(record).label)} ${qualityScore(record).score}/100</strong> — ${esc(storeLabel(qualityScore(record).hint))}</p>` : ""}
    </div>
    <div class="seller-ops-drawer-footer"><button class="quiet" type="button" data-do="modal-close" data-value="">${storeLabel("Cancel")}</button><button class="solid">${storeLabel("Save product")}</button></div></form>`;
}
/* Listing-form helpers (SE-18). The product modal calls these from inline
   onclick handlers, so they live on window. Tab switching only toggles the
   modal's own panels; category suggestion only matches the typed title
   against the marketplace taxonomy and pre-fills the two selects — the
   seller still confirms the category before saving. */
/* Loop 5 G2: the coupon product picker is server-driven. The modal
   opens with the cached page only; the server list (newest 100) plus
   the coupon's own product fill the select, and the search box queries
   GET /seller/products?search= across the whole store. Every id the
   server confirms is recorded in couponProductIds so the submit gate
   accepts products past the loaded page. */
/* L42 FE-3 (E4 P2-1): pickers that promise "first 10/12 products"
   read sellerListings() — the Products-tab page cache, empty on a
   cold Promotions visit, so the Flash drawer rendered zero products.
   Fetch the first page from the server instead; callers render a
   loading state, then selectable rows, or an honest empty/error. */
async function loadPickerProducts(limit, search = "") {
  const qs = new URLSearchParams({ per_page: String(limit) });
  if (search) qs.set("search", search.slice(0, 100));
  const page = await api(`${SELLER_API}/products?${qs}`, { auth: true });
  return (page?.items ?? page ?? []).map(mapApiProduct).slice(0, limit);
}
/* Loop 44 FE-3 (E4 P3-5): featured/category pickers only ever offered
   the first 12 products — #13+ could never be picked. They now load
   100, filter as you type, and search the server for anything beyond
   that, appending matches without losing checked rows. */
window.nookPickerFilter = (input) => {
  const scope = input.closest("[data-picker]");
  if (!scope) return;
  const q = input.value.trim().toLowerCase();
  let shown = 0;
  scope.querySelectorAll("[data-picker-item]").forEach((el) => {
    const hit = !q || el.textContent.toLowerCase().includes(q);
    el.hidden = !hit;
    if (hit) shown++;
  });
  const count = scope.querySelector("[data-picker-count]");
  if (count) count.textContent = t(`${shown} shown — search to find any product in your store.`, `${bnDigits(shown)}টি দেখানো হচ্ছে — দোকানের যেকোনো পণ্য খুঁজতে সার্চ করুন।`);
};
window.nookPickerSearch = (input, prefix) => {
  window.nookPickerFilter(input);
  const q = input.value.trim();
  if (q.length < 2) return;
  clearTimeout(input._pickerTimer);
  input._pickerTimer = setTimeout(async () => {
    const scope = input.closest("[data-picker]");
    const list = scope?.querySelector("[data-picker-list]");
    if (!list) return;
    try {
      const items = await loadPickerProducts(50, q);
      if (!input.isConnected) return;
      const have = new Set([...list.querySelectorAll('input[type="checkbox"]')].map((cb) => cb.name.slice(prefix.length)));
      const extra = items.filter((x) => !have.has(x.id));
      if (extra.length) {
        list.insertAdjacentHTML("beforeend", extra.map((x) =>
          `<label class="facet-check" data-picker-item><input type="checkbox" name="${prefix}${esc(x.id)}" ${prefix === "feat_" ? 'onchange="window.nookFeaturedCap(this)"' : ""}> ${esc(x.name)}</label>`).join(""));
        window.nookPickerFilter(input);
      }
    } catch { /* local filter still works; server search is a bonus */ }
  }, 300);
};
const pickerSearchField = (prefix) =>
  `<label>${t("Search your products", "আপনার পণ্য খুঁজুন")}<input type="search" maxlength="100" placeholder="${t("Type a product name…", "পণ্যের নাম লিখুন…")}" oninput="window.nookPickerSearch(this, '${prefix}')"></label><p class="muted" data-picker-count role="status"></p>`;
/* Loop 43 FE-3 (E4 P2-2): shared cold-load cache for the synchronous
   Store-profile featured picker (the store-category modal fetches
   into its own dialog instead). One fetch per page load; error is
   kept so the picker shows a retry instead of refetch-looping. */
let pickerCache = null;
let pickerError = null;
let pickerLoading = false;
function ensurePickerProducts() {
  if (pickerCache || pickerLoading) return;
  pickerLoading = true;
  loadPickerProducts(100)
    .then((items) => { pickerCache = items; pickerError = null; })
    .catch((err) => { pickerError = err; })
    .finally(() => { pickerLoading = false; repaintSeller(); });
}
const couponProductIds = new Set();
let couponProductSearchTimer = null;
function fillCouponProductSelect(items, selectedId) {
  const select = document.getElementById("coupon-product-select");
  if (!select) return;
  const keep = selectedId || select.value || "";
  const selectedOpt = select.querySelector("option:checked");
  const keepName = selectedOpt && selectedOpt.value ? selectedOpt.textContent : "";
  const rows = items.filter((p) => p.id !== keep);
  if (keep && !rows.some((p) => p.id === keep) && keepName) rows.unshift({ id: keep, name: keepName });
  select.innerHTML = `<option value="">—</option>` + rows.map((p) => `<option value="${esc(p.id)}" ${p.id === keep ? "selected" : ""}>${esc(p.name)}</option>`).join("");
  rows.forEach((p) => couponProductIds.add(p.id));
  if (keep) couponProductIds.add(keep);
}
async function loadCouponProducts(currentId) {
  try {
    const page = await api(`${SELLER_API}/products?per_page=100`, { auth: true });
    const items = (page?.items ?? []).map(mapApiProduct);
    let current = currentId ? items.find((p) => p.id === currentId) : null;
    if (currentId && !current) {
      try {
        const detail = await api(`${SELLER_API}/products/${encodeURIComponent(currentId)}`, { auth: true });
        current = detail ? mapApiProduct(detail) : null;
      } catch { /* the coupon's product is gone — the select just lacks it */ }
    }
    fillCouponProductSelect(current ? [current, ...items.filter((p) => p.id !== currentId)] : items, currentId);
  } catch { /* cached page stays; search still works */ }
}
/* Loop 18 (L18-B P2): keep the coupon form's two amount fields honest
   per kind — the complementary field is disabled and zeroed, so a
   flat coupon's Percentage 0 never trips native min validation and a
   percent coupon can never carry a conflicting flat amount. Called
   from the kind select's onchange and once when the modal opens. */
window.nookCouponKind = (select) => {
  const form = select?.closest("form");
  if (!form) return;
  const flat = select.value === "flat";
  const pct = form.querySelector('[name="percent"]');
  const off = form.querySelector('[name="off"]');
  if (pct) { pct.disabled = flat; if (flat) pct.value = "0"; }
  if (off) { off.disabled = !flat; if (!flat) off.value = "0"; }
};
window.nookCouponProductSearch = (input) => {
  clearTimeout(couponProductSearchTimer);
  couponProductSearchTimer = setTimeout(async () => {
    const q = (input.value ?? "").trim();
    const select = document.getElementById("coupon-product-select");
    if (!select) return;
    try {
      const page = await api(`${SELLER_API}/products?${q ? `search=${encodeURIComponent(q.slice(0, 100))}&` : ""}per_page=20`, { auth: true });
      fillCouponProductSelect((page?.items ?? []).map(mapApiProduct), select.value);
    } catch { /* keep the current options; a failed search is not an error modal */ }
  }, 250);
};
window.nookProductTab = (btn, tab) => {
  const form = btn?.closest("form");
  if (!form) return;
  form.querySelectorAll("[data-ptab-btn]").forEach((b) => { b.classList.toggle("on", b === btn); b.setAttribute("aria-selected", b === btn ? "true" : "false"); });
  form.querySelectorAll("[data-ptab-panel]").forEach((p) => { p.style.display = p.dataset.ptabPanel === tab ? "" : "none"; });
};
/* Wave 2 (D3 §8): a required field on a hidden product tab used to
   block Save silently ("invalid form control not focusable"). Switch
   to the tab holding the first invalid field and focus it. */
document.addEventListener("click", (event) => {
  const submit = event.target?.closest?.('.seller-ops-drawer-footer .solid');
  const form = submit?.closest?.('form[data-form="seller-product"]');
  if (!form || form.checkValidity()) return;
  event.preventDefault();
  const field = form.querySelector(":invalid");
  if (!field) return;
  const panel = field.closest("[data-ptab-panel]");
  if (panel && panel.style.display === "none") {
    const btn = form.querySelector(`[data-ptab-btn="${panel.dataset.ptabPanel}"]`);
    if (btn) window.nookProductTab(btn, panel.dataset.ptabPanel);
  }
  field.focus({ preventScroll: false });
  field.reportValidity();
}, true);
/* Rebuild the subcategory list when the department changes in the product
   modal — before this fix the list stayed built for the department shown
   at open, so a changed department silently dropped the subcategory on
   save (the submit handler already dropped stale subs). */
window.nookProductCategory = (select) => {
  const form = select?.closest("form");
  const subSel = form?.querySelector('select[name="subcategory"]');
  if (!form || !subSel) return;
  const subs = subsFor(select.value);
  subSel.innerHTML = subOptionsHTML(subs);
};
window.nookProductImageCheck = (input) => {
  /* Loop 25: the 5 MB limit used to fail only after save (raw API error
     in the toast, product saved with no image). Validate at selection. */
  const file = input?.files?.[0];
  const errEl = input?.closest("form")?.querySelector("[data-photo-error]");
  if (!errEl) return;
  const bad = !file ? "" : file.size > 5 * 1024 * 1024 ? t(`Image is too large (${(file.size / 1048576).toFixed(1)} MB) — max 5 MB per image. Choose a smaller file.`, `ছবিটি খুব বড় (${bnDigits((file.size / 1048576).toFixed(1))} MB) — প্রতি ছবি সর্বোচ্চ ৫ MB। ছোট একটি ফাইল বেছে নিন।`) : !["image/jpeg", "image/png", "image/webp"].includes(file.type) ? t("JPG, PNG or WebP only — this file type can't be uploaded.", "শুধু JPG, PNG বা WebP — এই ধরনের ফাইল আপলোড করা যায় না।") : "";
  if (bad) { errEl.textContent = bad; errEl.hidden = false; input.value = ""; }
  else { errEl.textContent = ""; errEl.hidden = true; }
};
window.nookSuggestCategory = (btn) => {
  const form = btn?.closest("form");
  if (!form) return;
  const title = (form.querySelector('input[name="name"]')?.value ?? "").toLowerCase();
  const note = form.querySelector("#cat-suggest-note");
  const catSel = form.querySelector('select[name="category"]');
  const subSel = form.querySelector('select[name="subcategory"]');
  if (!title.trim() || !catSel || !subSel) return;
  /* Loop 7 (I1): match WHOLE WORDS, not substrings — the old
     `title.includes(word)` matched "phone" inside "headphones" and
     suggested Phones & Telecommunications / Phone Coolers for a
     headphones title. Tokens are singular-normalised so "cases"
     still matches a "case" title. */
  const titleWords = title.split(/[^a-z]+/).filter(Boolean);
  const normWord = (w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
  const hasWord = (w) => titleWords.some((t) => normWord(t) === normWord(w));
  let best = null;
  let bestScore = 0;
  for (const [key, label] of departments) {
    let score = 0;
    for (const word of String(label).toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 2)) {
      if (hasWord(word)) score += 2;
    }
    for (const sub of subsFor(key)) {
      for (const word of sub.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 3)) {
        if (hasWord(word)) score += 1;
      }
    }
    if (score > bestScore) { bestScore = score; best = { key, label }; }
  }
  if (!best) {
    if (note) note.textContent = storeLabel("No confident match — pick the closest department yourself.");
    return;
  }
  catSel.value = best.key;
  const subs = subsFor(best.key);
  subSel.innerHTML = subOptionsHTML(subs);
  const subHit = subs.find((s) => {
    const word = s.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 3)[0];
    return word ? hasWord(word) : false;
  });
  if (subHit) subSel.value = subHit;
  if (note) note.textContent = `${storeLabel("Suggested:")} ${departmentLabel(best.label, departments.findIndex(([k]) => k === best.key))}${subHit ? " / " + storeLabel(subHit) : ""} ${storeLabel("— check it fits, then save.")}`;
};
export function sellerEvent(action, value, { modal, notify, paint }) {
  /* Wave 2: bulk bars + tab retry (D2 §6.2/§6.6, D3 §6). Same hidden
     fields, same data-form submit path — only the inline onclick /
     alert() / confirm() collection is replaced. */
  if (action === "seller-tab-retry") {
    lastFetch["tab:" + value] = 0;
    saveApiCache({ [value + "Error"]: null });
    paint();
    void refreshSellerTab(value);
    return true;
  }
  if (action === "seller-w3-more") {
    if (value === "withdrawals") w3ShowWithdrawals += 10;
    else if (value === "transactions") w3ShowTransactions += 10;
    paint();
    return true;
  }
  if (action === "seller-choice-clear") {
    remove("seller-choice-application");
    notify(t("Saved Choice figures cleared from this browser.", "সংরক্ষিত Choice তথ্য এই ব্রাউজার থেকে মুছে ফেলা হয়েছে।"));
    paint();
    return true;
  }
  if (action === "seller-orders-bulk" || action === "seller-products-bulk") {
    const isOrders = action === "seller-orders-bulk";
    const name = isOrders ? "osel" : "sel";
    const ids = [...document.querySelectorAll(`input[name="${name}"]:checked`)].map((x) => x.value);
    if (!ids.length) {
      if (isOrders) {
        const err = document.getElementById("obulk-error");
        if (err) { err.textContent = storeLabel("Select at least one order."); err.hidden = false; }
        document.querySelector(`input[name="${name}"]`)?.focus();
      } else {
        notify(storeLabel("Select at least one product."));
      }
      return true;
    }
    const submitBulk = () => {
      const idsEl = document.getElementById(isOrders ? "obulk-ids" : "bulk-ids");
      const actionEl = document.getElementById(isOrders ? "obulk-action" : "bulk-action");
      if (!idsEl || !actionEl) return;
      idsEl.value = ids.join(",");
      actionEl.value = value;
      idsEl.closest("form")?.requestSubmit();
    };
    if (!isOrders && value === "delete") {
      confirmDeleteModal(modal, t("Delete the selected listings?", "নির্বাচিত লিস্টিংগুলো মুছবেন?"),
        t(`Delete <strong>${displayNumber(ids.length)}</strong> selected listing(s)? This cannot be undone.`,
          `নির্বাচিত <strong>${displayNumber(ids.length)}</strong>টি লিস্টিং মুছবেন? এটি ফেরানো যাবে না।`),
        "seller-products-bulk-delete-confirm", ids.join(","), storeLabel("Delete selected"));
      return true;
    }
    submitBulk();
    return true;
  }
  if (action === "seller-products-bulk-delete-confirm") {
    const idsEl = document.getElementById("bulk-ids");
    const actionEl = document.getElementById("bulk-action");
    if (idsEl && actionEl) {
      idsEl.value = value;
      actionEl.value = "delete";
      document.querySelector("dialog[open]")?.close();
      idsEl.closest("form")?.requestSubmit();
    }
    return true;
  }
  if (action === "seller-sign-in") {
    showLogin();
    return true;
  }
  if (action === "seller-demo-login") {
    /* One-click demo seller login from the Seller Center landing: a
       signed-in buyer is signed out first, then the real JWT demo
       login runs (auth.js) and lands on the Seller Center. */
    const run = (async () => {
      try {
        if (getToken()) await logout();
        meRole = "logged-out";
        await demoSellerLogin();
      } catch (err) {
        notify(storeLanguage() === "bn" ? (err ? apiErrMessage(err) : "লগইন ব্যর্থ হয়েছে। অনুগ্রহ করে আবার চেষ্টা করুন।") : (err?.message || "Login failed. Please try again."));
      }
    })();
    void run;
    return true;
  }
  if (action === "seller-landing-type") {
    /* SLR rebuild: landing store-type card select — one at a time,
       selected card styled via .is-selected, choice carried into the
       registration draft immediately so the register page opens with
       the same type pre-checked. */
    const next = value === "Marketplace Store" ? "Marketplace Store" : "Nook Direct Store";
    landingStoreType = next;
    const draft = read("seller-register-draft", {});
    writeRegisterDraft({ ...draft, storeType: next });
    document.querySelectorAll(".slr-type-card").forEach((card) => {
      const on = card.getAttribute("data-value") === next;
      card.classList.toggle("is-selected", on);
      card.setAttribute("aria-pressed", on ? "true" : "false");
    });
    return true;
  }
  if (action === "seller-landing-register") {
    /* SLR rebuild: every landing Register / Start-selling CTA carries
       the selected store type into registration via the draft, then
       navigates to the real register flow. */
    const draft = read("seller-register-draft", {});
    writeRegisterDraft({ ...draft, storeType: landingStoreType });
    location.assign(url("seller-register"));
    return true;
  }
  if (action === "seller-register-conflict-signin") {
    /* Loop 21 P0: from the already-registered dialog — open the
       sign-in modal in the same dialog, prefilled with the
       conflicting email, password focused. */
    showLogin();
    const emailInput = document.querySelector('#suite-dialog input[name="email"], #panel input[name="email"]');
    if (emailInput) emailInput.value = value || "";
    document.querySelector('#suite-dialog input[name="password"], #panel input[name="password"]')?.focus();
    return true;
  }
  if (action === "seller-register-conflict-new-email") {
    /* Loop 21 P0: from the already-registered dialog — drop the taken
       email from the local draft AND the cached server draft (the
       page merges the server draft over the local one, so clearing
       only the local copy would repopulate the field), then return
       to step 1 with the email field focused. */
    const d = read("seller-register-draft", {});
    const droppedEmail = d.email;
    delete d.email;
    writeRegisterDraft(d);
    clearDraftToken(droppedEmail);
    const cached = apiCache().registerDraft;
    if (cached?.data) saveApiCache({ registerDraft: { ...cached, email: "", data: { ...cached.data, email: "" } } });
    write("seller-register-focus-email", true);
    location.href = url("seller-register", { step: 1 });
    return true;
  }
  if (action === "seller-register-retry-sync") {
    /* Council L1 F10: re-attempt the server save with the full local
       draft and no token (saveRegisterDraft retries the mint itself).
       If the row never landed, sync is restored and the banner clears;
       if the row exists under an unknown token the save 404s again
       and the soft banner stays — the local draft keeps working. */
    const d = read("seller-register-draft", {});
    const email = d?.email;
    const step = Math.min(5, Math.max(1, Number(new URLSearchParams(location.search).get("step") || 1) || 1));
    if (email) {
      clearDraftToken(email);
      saveRegisterDraft(step, email, d).then((res) => {
        if (res?.ok) notify(t("Draft synced to Nook.", "খসড়া Nook-এ সিঙ্ক হয়েছে।"));
        else notify(t("Still couldn't sync your draft — your answers are safe in this browser.", "এখনো খসড়া সিঙ্ক করা যায়নি — আপনার উত্তরগুলো এই ব্রাউজারে নিরাপদে আছে।"));
        repaintSeller();
      });
    } else {
      repaintSeller();
    }
    return true;
  }
  if (action === "seller-register-restart") {
    /* FX1 (W12-05): the server draft is orphaned (token lost) — drop
       the local draft, the dead token and the cached server copy, and
       start a fresh registration from step 1. */
    const d = read("seller-register-draft", {});
    clearDraftToken(d.email);
    writeRegisterDraft({});
    try { localStorage.removeItem("nook-market-seller-register-draft-lost"); } catch { /* ignore */ }
    registerDraftLost = false;
    try { sessionStorage.removeItem("seller-register-draft-lost-dismissed"); } catch { /* ignore */ }
    saveApiCache({ registerDraft: null });
    location.href = url("seller-register", { step: 1 });
    return true;
  }
  if (action === "seller-register-dismiss-draft-banner") {
    /* Council L4 SFE3 P3: hide the draft-lost banner for this tab
       session only — the draft itself is untouched and registration
       continues from the saved answers. A fresh registration (restart
       above) clears the flag so a later loss shows the banner again. */
    try { sessionStorage.setItem("seller-register-draft-lost-dismissed", "1"); } catch { /* ignore */ }
    repaintSeller();
    return true;
  }
  if (action === "seller-dismiss-note") {
    document.querySelector(".seller-demo-note")?.remove();
    return true;
  }
  if (action === "seller-kyc-skip") {
    /* Step 6 is skippable — the store already exists; verification can be
       finished any time from the Verification (KYC) tab. */
    location.href = url("seller", { tab: "verification" });
    return true;
  }
  if (action === "seller-kyc-retry") {
    /* Council L32 FE-3 (E4 P3-2): retry the failed status load.
       Clear the error + throttle first so the repaint shows the
       loading state and its refreshKyc() actually refetches. */
    kycLoadError = false;
    lastFetch.kyc = 0;
    repaintSeller();
    void refreshKyc();
    return true;
  }
  if (action === "seller-kyc-resubmit") {
    /* POST /kyc/resubmit — only valid when rejected with a complete set
       (server enforces it; the button is disabled otherwise). */
    void runSellerMutation(() => 
      resubmitKyc().then((kyc) => {
        saveApiCache({ kyc });
        lastFetch.kyc = 0;
        return t("Resubmitted — your documents are under review again.", "আবার জমা দেওয়া হয়েছে — আপনার নথিগুলো আবার পর্যালোচনায় আছে।");
      }),
      { notify, paint },
    );
    return true;
  }
  if (action === "seller-kyc-replace") {
    window.nookKycReplace(value);
    return true;
  }
  if (action === "seller-kyc-view") {
    /* KYC files are private: the file endpoint needs a Bearer token, so a
       plain <a href> would 401. Fetch with the token and open the bytes
       as a blob URL in a new tab instead.
       FX1 (W24-M2): this fetch had no timeout and no 401 handling at
       all — an expired session showed "Could not open the document
       (HTTP 401)." Refresh once and retry; bound to 30 s. */
    void (async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const token = getToken();
        let res;
        try {
          res = await fetch(`${API_BASE}/api/v1/seller/kyc/documents/${encodeURIComponent(value)}/file`, {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
            signal: AbortSignal.timeout(30000),
          });
        } catch {
          notify(t("Could not open the document — check your connection and try again.", "নথিটি খোলা যায়নি — আপনার সংযোগ যাচাই করে আবার চেষ্টা করুন।"));
          return;
        }
        if (res.status === 401 && token && attempt === 0) {
          const freshToken = await refreshToken().catch(() => null);
          if (freshToken) continue;
          clearToken();
          window.dispatchEvent(new CustomEvent("nook:auth-required"));
          showLogin();
          notify(t("Your session expired — please sign in again.", "আপনার সেশনের মেয়াদ শেষ হয়েছে — অনুগ্রহ করে আবার সাইন ইন করুন।"));
          return;
        }
        if (!res.ok) {
          notify(res.status === 404 ? t("Document not found.", "নথিটি পাওয়া যায়নি।") : t("Could not open the document — please try again.", "নথিটি খোলা যায়নি — অনুগ্রহ করে আবার চেষ্টা করুন।"));
          return;
        }
        const blob = await res.blob();
        const blobUrl = URL.createObjectURL(blob);
        window.open(blobUrl, "_blank", "noopener");
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
        return;
      }
    })();
    return true;
  }
  if (action === "seller-ds-image-search") {
    notify(storeLabel("Search by image isn't available yet. Use text search instead."));
    return true;
  }
  if (action === "seller-coupon-copy-link") {
    if (navigator.clipboard) navigator.clipboard.writeText(value);
    notify(t(`Coupon link copied: ${value}`, `কুপনের লিঙ্ক কপি হয়েছে: ${value}`));
    return true;
  }
  if (action === "seller-bulk-price") {
    modal(t("Prepare price-change CSV", "দাম বদলের CSV তৈরি করুন"), `<p class="muted">${t("This only prepares a CSV file (product ID + new price) — it does NOT change any price. There is no bulk price change yet: prices are changed one listing at a time from the Products list.", "এটি শুধু একটি CSV ফাইল তৈরি করে (পণ্যের আইডি + নতুন দাম) — এটি কোনো দাম বদলায় না। এখনো একসঙ্গে দাম বদলের ব্যবস্থা নেই: পণ্যের তালিকা থেকে একবারে একটি লিস্টিংয়ের দাম বদলানো হয়।")}</p><form class="suite-form" data-form="seller-bulk-price"><label>${storeLabel("Product ID, new price (BDT) — one per line")}<textarea name="rows" rows="6" maxlength="10000" placeholder="${t("f9204, 1299", "f9204, ১২৯৯")}"></textarea></label><button class="solid">${storeLabel("Download price-change CSV")}</button></form><p><button class="quiet" type="button" data-do="seller-price-template" data-value="">${storeLabel("Download Price Inventory template")}</button></p>`);
    return true;
  }
  if (action === "seller-price-template") {
    download("nook-price-inventory-template.csv", "product_id,price,stock\nExample: f9204,1299,25\n");
    notify(t("Price Inventory template downloaded.", "প্রাইস ইনভেন্টরি টেমপ্লেট ডাউনলোড হয়েছে।"));
    return true;
  }
  if (action === "seller-material-centre") {
    /* No shared asset library exists in the seller API — honest shell
       (SE-19). Images are attached one by one in the listing form. */
    modal(storeLabel("Material Center"), `<p class="muted">${storeLabel("No shared asset library exists yet. Prepare images in the listing form instead: image URL or upload, JPG/PNG/WebP, max 5 MB per image, 1:1 or 3:4, minimum 800×800 recommended.")}</p><p class="muted">${t(`${sellerListings().length} listing(s) on this store. Open a listing to add or replace its images.`, `${bnDigits(sellerListings().length)}টি লিস্টিং এই দোকানে আছে। ছবি যোগ বা বদলাতে একটি লিস্টিং খুলুন।`)}</p><p><button class="solid" type="button" data-do="seller-product-edit" data-value="">${storeLabel("Add product")}</button></p>`);
    return true;
  }
  if (action === "seller-switch-store") {
    const owned = [...registeredStores()].filter(Boolean);
    if (!owned.length) {
      modal(storeLabel("Switch store"), `<p class="muted">${storeLabel("No stores yet — open a store first.")}</p>`);
      return true;
    }
    modal(storeLabel("Switch store"), owned.map((s) => `<p><button class="quiet" type="button" data-do="seller-switch-to" data-value="${esc(s.id)}">${esc(s.name)}</button>${s.id === activeStoreId() ? " " + badge("Current") : ""}</p>`).join(""));
    return true;
  }
  if (action === "seller-switch-to") {
    write("seller-active-store", value);
    notify(t("Switched store.", "দোকান বদলানো হয়েছে।"));
    paint();
    return true;
  }
  if (action === "seller-quote") {
    const request = read("quotes", []).find((entry) => entry.id === value);
    if (!request) return false;
    const { offer, decision } = request;
    modal(request.id, `<dl class="facts"><div><dt>${storeLabel("Product")}</dt><dd>${esc(request.product)}</dd></div><div><dt>${t("Request type", "অনুরোধের ধরন")}</dt><dd>${esc(request.kind)}</dd></div><div><dt>${t("Requested quantity", "অনুরোধ করা পরিমাণ")}</dt><dd>${esc(request.quantity)}</dd></div><div><dt>${storeLabel("Destination")}</dt><dd>${esc(request.destination)}</dd></div><div><dt>${t("Requirements", "প্রয়োজনীয়তা")}</dt><dd>${esc(request.requirements || "—")}</dd></div></dl>${
      offer ? `<p>${t(`${cash(offer.unit)} per unit · ${offer.quantity} units · ${offer.days} days`, `${cash(offer.unit)} প্রতি ইউনিট · ${bnDigits(offer.quantity)} ইউনিট · ${bnDigits(offer.days)} দিন`)}</p><p>${esc(offer.notes)}</p>${badge(decision ?? "Offer ready")}`
        : `<form class="suite-form" data-form="seller-quote"><input type="hidden" name="id" value="${esc(value)}"><label>${t("Unit price (BDT)", "একক মূল্য (টাকা)")}<input name="unit" type="number" min="1" max="1000000" required></label><label>${t("Offer quantity", "অফারের পরিমাণ")}<input name="quantity" type="number" min="1" max="9999" value="${esc(request.quantity)}" required></label><label>${t("Lead time (days)", "প্রস্তুতির সময় (দিন)")}<input name="days" type="number" min="1" max="365" required></label><label>${t("Offer notes", "অফারের নোট")}<textarea name="notes" rows="3" maxlength="500"></textarea></label><button class="solid">${t("Save buyer offer", "ক্রেতার অফার সংরক্ষণ করুন")}</button></form>`}`);
  } else if (action === "seller-checkout") {
    const entry = read("checkout-preview", null);
    if (!entry || !checkoutPreviewFresh(entry) || entry.id !== value) return false;
    modal(value, `<p class="muted">${t("Checkout started in this browser only — checkouts from buyers on other devices aren't shown.", "চেকআউট শুধু এই ব্রাউজারেই শুরু হয়েছিল — অন্য ডিভাইসের ক্রেতাদের চেকআউট দেখানো হয় না।")}</p><dl class="facts"><div><dt>${storeLabel("City")}</dt><dd>${esc(entry.city)}</dd></div><div><dt>${storeLabel("Total")}</dt><dd>${cash(entry.total)}</dd></div></dl><ul class="seller-ops-lines">${entry.items.map((item) => `<li><span>${esc(item.name)} · ${esc(item.variant)}</span><span>× ${displayNumber(item.quantity)}</span></li>`).join("")}</ul>`);
  } else if (action === "seller-return") {
    const entry = read("seller-returns", []).find((item) => item.order === value)
      ?? read("returns", []).find((item) => item.order === value);
    if (!entry) return false;
    const status = returnStatus(entry);
    const transitions = returnTransitions[status] ?? [];
    modal(storeLabel("Return for") + " " + value, `<dl class="facts"><div><dt>${storeLabel("Reason")}</dt><dd>${esc(entry.reason)}</dd></div><div><dt>${storeLabel("Status")}</dt><dd>${esc(modalLabel(status))}</dd></div><div><dt>${storeLabel("Refund amount")}</dt><dd>${entry.refund ? cash(entry.refund) : "—"}</dd></div>${entry.photos ? `<div><dt>${storeLabel("Buyer photos")}</dt><dd>${esc(entry.photos)}</dd></div>` : ""}</dl>${
      transitions.length
        ? `<form class="suite-form" data-form="seller-return"><input type="hidden" name="order" value="${esc(value)}"><label>${t("Update return status", "রিটার্নের অবস্থা হালনাগাদ করুন")}<select name="status">${transitions.map((step) => `<option value="${esc(step)}">${esc(modalLabel(step))}</option>`).join("")}</select></label><label>${t("Refund amount (BDT)", "রিফান্ডের পরিমাণ (টাকা)")}<input name="refund" type="number" min="0" max="1000000" value="${esc(entry.refund ?? "")}"></label><label>${storeLabel("Reason code")}<select name="reason">${["Damaged", "Wrong item", "Size issue", "Changed mind", "Late delivery"].map((r) => `<option value="${esc(r)}" ${r === entry.reason ? "selected" : ""}>${esc(modalLabel(r))}</option>`).join("")}</select></label><label>${t("Note to buyer", "ক্রেতার জন্য নোট")}<textarea name="note" rows="3" maxlength="300"></textarea></label><button class="solid">${t("Save return decision", "রিটার্নের সিদ্ধান্ত সংরক্ষণ করুন")}</button></form>`
        : entry.note ? `<p class="store-description">${esc(entry.note)}</p>` : ""}`);
  } else if (action === "seller-dispute") {
    const rawDispute = disputeById(value);
    if (!rawDispute) return false;
    /* ESC slice: overlay the fetched thread / order totals when present. */
    const d = { ...rawDispute, messages: sellerDisputeThreads[value] ?? rawDispute.messages };
    /* ESC slice: only the order's own totals may be shown — the old
       code fell back to the refund amount as a fake "Order total". */
    const orderRow = sellerDisputeOrders[value] ?? allOrders().find((o) => o.id === d.orderId);
    const total = orderRow?.total ?? null;
    const goodsTotal = orderRow?.subtotal ?? null;
    /* ESC slice: the backend still accepts reply / counter-offer /
       resolve on an ESCALATED dispute (only resolved/closed are
       terminal), so the modal must not dead-end there — only the
       Escalate button itself is open/waiting_seller-only. */
    const actionable = ["Open", "Waiting on buyer", "Escalated"].includes(d.status);
    const canEscalateHere = ["Open", "Waiting on buyer"].includes(d.status);
    /* Loop 18 (L18-B P2): a pending counter-offer must settle first —
       resolving with replacement while the buyer still has a live
       counter-offer leaves the backend's counter_offer_status stuck
       on "pending" after the dispute is resolved (BACKEND-DEFERRED).
       Gate the replace action in the UI until the counter-offer is
       accepted, rejected or expired. */
    const counterPending = d.counterOfferAmount != null && String(d.counterOfferStatus ?? "").toLowerCase() === "pending";
    const clockHTML = d.status === "Open" && d.responseDueAt
      ? `<div><dt>${storeLabel("Response due")}</dt><dd>${fmtDate(d.responseDueAt)} — ${storeLabel("5-day seller-response clock; no reply by then escalates the dispute to Nook mediation automatically")}</dd></div>`
      : d.status === "Waiting on buyer"
        ? `<div><dt>${storeLabel("Response due")}</dt><dd>${storeLabel("You replied — the 5-day clock has stopped. Waiting on the buyer's reply.")}</dd></div>`
        : "";
    modal(storeLabel("Dispute") + " — " + (d.orderNumber ?? orderNumberFor(d.orderId)), `<div class="seller-ops-drawer-head">${badge(d.status, disputeTone(d.status))}<span class="muted">${esc(String(d.id).slice(0, 8).toUpperCase())}</span></div><h3 class="seller-ops-drawer-sec">${t("Summary", "সারসংক্ষেপ")}</h3><dl class="facts"><div><dt>${storeLabel("Buyer")}</dt><dd>${esc(d.buyer)}</dd></div><div><dt>${storeLabel("Reason")}</dt><dd>${esc(sellerDisputeReasonLabel(d.reason))}</dd></div><div><dt>${storeLabel("Type")}</dt><dd>${esc(sellerDisputeTypeLabel(d.type))}</dd></div><div><dt>${storeLabel("Status")}</dt><dd>${esc(storeLabel(d.status))}</dd></div>${d.createdAt ? `<div><dt>${storeLabel("Opened")}</dt><dd>${fmtDate(d.createdAt)}</dd></div>` : ""}${clockHTML}${d.escalatedAt ? `<div><dt>${storeLabel("Escalated")}</dt><dd>${fmtDate(d.escalatedAt)} ${storeLabel("— in Nook mediation")}</dd></div>` : ""}${d.counterOfferAmount != null ? `<div><dt>${storeLabel("Counter-offer")}</dt><dd>${cash(d.counterOfferAmount)} · ${esc(sellerCounterOfferStatusLabel(d.counterOfferStatus))}</dd></div>` : ""}${total != null ? `<div><dt>${storeLabel("Order total")}</dt><dd>${cash(total)}</dd></div>` : ""}${goodsTotal != null ? `<div><dt>${storeLabel("Goods total")}</dt><dd>${cash(goodsTotal)} — ${storeLabel("refunds cover the goods total only, shipping excluded")}</dd></div>` : ""}${d.resolution ? `<div><dt>${storeLabel("Resolution")}</dt><dd>${sellerDisputeResolutionLabel(d.resolution)}${d.refundAmount ? " · " + cash(d.refundAmount) : ""}</dd></div>` : ""}${d.resolutionNote ? `<div><dt>${storeLabel("Resolution note")}</dt><dd>${esc(storeLabel(d.resolutionNote))}</dd></div>` : ""}</dl><h3 class="seller-ops-drawer-sec">${t("Conversation", "কথোপকথন")}</h3><div class="seller-ops-thread">${d.messages.length ? d.messages.map((m) => `<p class="seller-bubble ${m.from === "seller" ? "mine" : ""}">${esc(m.text)}${m.at ? `<small>${m.from === "seller" ? storeLabel("You") : storeLabel("Buyer")} · ${esc(fmtDate(m.at))}</small>` : ""}</p>`).join("") : `<p class="muted">${t("No messages yet.", "এখনো কোনো বার্তা নেই।")}</p>`}</div>
    ${actionable ? `<h3 class="seller-ops-drawer-sec">${t("Reply & counter-offer", "উত্তর ও পাল্টা প্রস্তাব")}</h3><form class="suite-form seller-ops-drawer-form" data-form="seller-dispute-reply"><input type="hidden" name="id" value="${esc(d.id)}"><label>${storeLabel("Reply to buyer")}<textarea name="text" rows="3" required maxlength="500"></textarea></label><button class="solid">${storeLabel("Send reply")}</button></form>
    <form class="suite-form seller-ops-drawer-form" data-form="seller-dispute-refund"><input type="hidden" name="id" value="${esc(d.id)}"><label>${storeLabel("Propose a partial refund (BDT)")}<input name="amount" type="number" min="1" max="${goodsTotal ?? 1000000}" required></label><p class="muted">${storeLabel("This is a counter-offer — it proposes a partial refund to the buyer, who can accept or reject it. It does not settle the dispute by itself.")}${goodsTotal != null ? ` ${storeLabel("Maximum")} ${cash(goodsTotal)} — ${storeLabel("the refundable goods total (shipping excluded)")}.` : ""}</p><button class="quiet">${storeLabel("Propose partial refund")}</button></form>
    <div class="seller-ops-danger-zone"><h3 class="seller-ops-drawer-sec">${t("Final actions", "চূড়ান্ত পদক্ষেপ")}</h3><form class="suite-form seller-ops-drawer-form" data-form="seller-dispute-accept"><input type="hidden" name="id" value="${esc(d.id)}"><p class="muted">${storeLabel("Resolve with refund (final): accept the dispute and refund the refundable goods total")}${goodsTotal != null ? ` (${cash(goodsTotal)}, ${storeLabel("shipping excluded")})` : ` (${storeLabel("shipping excluded")})`}. ${storeLabel("This closes the dispute.")}</p><button class="solid money">${storeLabel("Resolve with refund (final)")}</button></form>
    <form class="suite-form seller-ops-drawer-form" data-form="seller-dispute-replace"><input type="hidden" name="id" value="${esc(d.id)}"><label>${storeLabel("Replacement note (optional)")}<input name="note" maxlength="200" placeholder="${storeLabel("e.g. A replacement will ship within 3 working days")}" ${counterPending ? "disabled" : ""}></label><p class="muted">${storeLabel("Resolve with replacement (final): close the dispute and send the buyer a replacement item instead of a refund. No money moves.")}</p>${counterPending ? `<p class="muted">${storeLabel("A counter-offer of")} ${cash(d.counterOfferAmount)} ${storeLabel("is still pending with the buyer — replacement is available once they accept it, reject it, or it expires.")}</p>` : ""}<button class="solid" ${counterPending ? "disabled" : ""}>${storeLabel("Resolve with replacement")}</button></form>
    <form class="suite-form seller-ops-drawer-form" data-form="seller-dispute-reject"><input type="hidden" name="id" value="${esc(d.id)}"><label>${storeLabel("Reject reason")}<input name="reason" required maxlength="200" placeholder="${storeLabel("Why is this dispute not valid?")}"></label><button class="quiet seller-ops-danger-btn">${storeLabel("Reject dispute")}</button></form>
    ${canEscalateHere ? `<button class="quiet seller-ops-danger-btn" type="button" data-do="seller-dispute-escalate" data-value="${esc(d.id)}">${storeLabel("Escalate to Nook")}</button>` : `<p class="muted">${storeLabel("Already in Nook mediation — you can still reply, propose a partial refund, or resolve it here.")}</p>`}</div>` : `<p class="muted">${storeLabel("This dispute is")} ${esc(storeLabel(d.status))} — ${storeLabel("no further action is needed.")}</p>`}`);
    /* ESC slice: the list cache has neither the thread nor the order
       totals — fetch both, then re-open the modal with them (only if
       this modal is still the open one). */
    const seq = ++sellerDisputeModalSeq;
    void (async () => {
      let changed = false;
      if (!sellerDisputeThreads[value]) {
        try {
          const res = await api(`${SELLER_API}/disputes/${encodeURIComponent(value)}/messages`, { auth: true });
          sellerDisputeThreads[value] = (res?.items ?? []).map((m) => ({ from: m.author_role, text: m.body, at: m.created_at }));
          changed = true;
        } catch { /* thread stays as the cached seller_reply */ }
      }
      if (!sellerDisputeOrders[value]) {
        try {
          const ord = await api(`${SELLER_API}/orders/${encodeURIComponent(d.orderId)}`, { auth: true });
          if (ord) { sellerDisputeOrders[value] = { total: ord.total ?? null, subtotal: ord.subtotal ?? null }; changed = true; }
        } catch { /* totals stay as cached */ }
      }
      if (changed && seq === sellerDisputeModalSeq && document.querySelector("dialog[open]"))
        sellerEvent("seller-dispute", value, { modal, notify, paint });
    })();
  } else if (action === "seller-dispute-escalate") {
    /* ESC slice: escalating is one-way, so it asks first. */
    const d = disputeById(value);
    modal(storeLabel("Escalate to Nook?"), `<p>${storeLabel("Send this dispute about order")} <strong>${esc(d?.orderNumber ?? orderNumberFor(d?.orderId) ?? value)}</strong> ${storeLabel("to Nook mediation now?")}</p><p class="muted">${storeLabel("No money moves now. Nook will review the dispute and decide — you can still reply, propose a partial refund, or resolve it afterwards, but you can't escalate again.")}</p><div class="pdp-shortcuts"><button class="solid" type="button" data-do="seller-dispute-escalate-confirm" data-value="${esc(value)}">${storeLabel("Yes, escalate now")}</button><button class="quiet" type="button" data-do="modal-close" data-value="">${storeLabel("Cancel")}</button></div>`);
    return true;
  } else if (action === "seller-dispute-escalate-confirm") {
    /* FE-2: POST /seller/disputes/:id/escalate exists — open disputes
       go to Nook mediation (no money moves). */
    void runSellerMutation(() => 
      api(`${SELLER_API}/disputes/${encodeURIComponent(value)}/escalate`, { method: "POST", auth: true, body: {} })
        .then(() => { lastFetch["tab:returns"] = 0; return refreshSellerTab("returns"); }),
      { notify, paint }, t("Dispute escalated to Nook mediation.", "বিরোধটি Nook মধ্যস্থতায় পাঠানো হয়েছে।"));
    return true;
  } else if (action === "seller-record") {
    const [tab, id] = value.split(":");
    const config = configurations[tab];
    if (!config) return false;
    const record = list(tab).find((x) => x.id === id) ?? (config.singleton ? list(tab)[0] : undefined) ?? {};
    modal(modalLabel(config.action), `<form class="suite-form" data-form="seller-record"><input type="hidden" name="tab" value="${tab}"><input type="hidden" name="id" value="${esc(record.id ?? "")}">${editFields(config.fields, record)}<button class="solid">${t("Save changes", "পরিবর্তন সংরক্ষণ করুন")}</button></form>`);
  } else if (action === "seller-product-edit") {
    void refreshKyc(); /* so the publish-gate note in the modal is current */
    if (!value) {
      modal(storeLabel("Add product"), productEditModal(null));
      return true;
    }
    /* Loop 5 G2: no local-cache gate — the detail is fetched from the
       server either way, so this also works for rows the loaded page
       never cached (e.g. Diagnosis rows past Products page 1). A
       missing/foreign product surfaces as an honest error, never a
       silent no-op. */
    /* F100 L4 W1 (X1): skeleton bars while the single-product fetch is
       in flight; the error/loaded paths below are untouched. */
    modal(storeLabel("Edit product"), sellerSkelNotes("Loading product…", 4));
    api(`${SELLER_API}/products/${encodeURIComponent(value)}`, { auth: true })
      .then((detail) => { lastProductDetail = detail; modal(storeLabel("Edit product"), productEditModal(detailToModalRecord(detail))); })
      .catch((err) => modal(storeLabel("Edit product"), `<p class="muted">${esc(apiErrMessage(err))}</p>`));
  } else if (action === "seller-duplicate") {
    /* Loop 6 H2: no local-cache gate — the button only renders on
       displayed rows, so the cached row is the common case, but any
       surface offering Duplicate for a row the loaded page never
       cached (e.g. Diagnosis) silently no-op'd with no error. Use
       the cache when it has the row, else fetch the real detail from
       the server; a failed fetch shows an honest error, never a
       silent return. (Same bug class Loop 5 G2 fixed for Adjust.) */
    const duplicateFrom = (p) => {
      /* Copy via the API as a draft — the server derives discount from
         price/original, so only send the fields it accepts. */
      const payload = { category: p.category, name: p.name + " (Copy)", price: p.price, status: "draft" };
      if (p.sub) payload.sub = p.sub;
      if (p.description) payload.description = p.description;
      if (p.original && p.original > p.price) payload.original = p.original;
      if (p.photos?.length) payload.images = p.photos;
      void runSellerMutation(() => 
        api(`${SELLER_API}/products`, { method: "POST", body: payload, auth: true })
          .then(() => { lastFetch["tab:products"] = 0; return refreshSellerTab("products"); }),
        { notify, paint }, t("Duplicated as draft.", "খসড়া হিসেবে অনুলিপি করা হয়েছে।"));
    };
    const cached = sellerListings().find((x) => x.id === value);
    if (cached) { duplicateFrom(cached); return true; }
    notify(storeLabel("Loading product…"));
    api(`${SELLER_API}/products/${encodeURIComponent(value)}`, { auth: true })
      .then((detail) => duplicateFrom({ ...detail, photos: detail.images ?? [] }))
      .catch((err) => notify(t("Couldn’t load this product — ", "এই পণ্যটি লোড করা যায়নি — ") + apiErrMessage(err)));
  } else if (action === "seller-delete") {
    modal(t("Delete this listing?", "এই লিস্টিংটি মুছবেন?"), `<p>${t(`“${esc(sellerListings().find((x) => x.id === value)?.name ?? value)}” will be removed. This cannot be undone. (Deleting fails if a non-cancelled order references it.)`, `“${esc(sellerListings().find((x) => x.id === value)?.name ?? value)}” সরিয়ে ফেলা হবে। এটি ফেরানো যাবে না। (বাতিল নয় এমন অর্ডারে থাকলে মুছতে ব্যর্থ হবে।)`)}</p><form class="suite-form" data-form="seller-delete"><input type="hidden" name="id" value="${esc(value)}"><div class="pdp-shortcuts seller-confirm-actions"><button class="solid">${storeLabel("Delete listing")}</button><button class="quiet" type="button" data-do="modal-close" data-value="">${storeLabel("Cancel")}</button></div></form>`);
  } else if (action === "seller-bulk-upload") {
    modal(storeLabel("Bulk upload (CSV)"), `<p class="muted">${t("Columns: name, department, price, original, stock, description. Quote fields containing commas, e.g. \"Widget, Deluxe\". Original must be higher than price or left blank. Valid rows become Draft listings; rows with errors are skipped and counted in the confirmation.", "কলাম: name, department, price, original, stock, description। কমা থাকা ঘর উদ্ধৃতিতে রাখুন, যেমন \"Widget, Deluxe\"। মূল দাম (original) দামের চেয়ে বেশি হতে হবে অথবা খালি রাখুন। বৈধ সারিগুলো খসড়া তালিকা হবে; ভুল থাকা সারি বাদ যাবে ও নিশ্চিতকরণে গোনা হবে।")}</p><p><button class="quiet" type="button" data-do="seller-bulk-template" data-value="">${t("Download template", "টেমপ্লেট ডাউনলোড করুন")}</button> <button class="quiet" type="button" data-do="seller-price-template" data-value="">${storeLabel("Download Price Inventory template")}</button></p><form class="suite-form" data-form="seller-bulk-import"><label>${t("Paste CSV", "CSV বসান")}<textarea name="csv" rows="8" required maxlength="20000" placeholder="name,department,price,original,stock,description"></textarea></label><button class="solid">${t("Validate & import", "যাচাই করে আমদানি করুন")}</button></form>`);
  } else if (action === "seller-bulk-template") {
    download("nook-products-template.csv", "name,department,price,original,stock,description\nExample Kurta,women,1299,1999,25,Cotton kurta with embroidery\n");
    notify(t("Template downloaded.", "টেমপ্লেট ডাউনলোড হয়েছে।"));
  } else if (action === "seller-export-products") {
    /* Loop 9 K2: export the WHOLE store, not the loaded 20-row page —
       a 725-product store used to export 19 rows while the toast
       claimed "Products exported." Pages through GET /seller/products
       (per_page=100) and reports the real count. */
    notify(t("Preparing full product export…", "সব পণ্য এক্সপোর্টের প্রস্তুতি চলছে…"));
    void (async () => {
      try {
        const all = [];
        let page = 1;
        let totalPages = 1;
        do {
          const res = await api(`${SELLER_API}/products?page=${page}&per_page=100`, { auth: true });
          const items = (res?.items ?? []).map(mapApiProduct);
          all.push(...items);
          totalPages = res?.total_pages ?? (items.length < 100 ? page : page + 1);
          page += 1;
        } while (page <= totalPages && page <= 200);
        /* Loop 43 FE-3 (E4 P3-5): the CSV exported the listing-total
           stock only, hiding the listing-vs-variant mismatch the
           Inventory tab flags. Join the inventory endpoint (it
           carries per-variant stock) and export both numbers plus an
           explicit mismatch flag; blank = no variants / unknown. */
        const variantTotals = new Map();
        try {
          let iPage = 1, iTotal = 1;
          do {
            const res = await api(`${SELLER_API}/inventory?page=${iPage}&per_page=100`, { auth: true });
            (res?.items ?? []).forEach((r) => {
              if ((r.variants ?? []).length) variantTotals.set(r.product_id, r.variants.reduce((sum, v) => sum + (Number(v.stock) || 0), 0));
            });
            iTotal = res?.total_pages ?? iPage;
            iPage += 1;
          } while (iPage <= iTotal && iPage <= 200);
        } catch { /* variant columns stay blank — never invent them */ }
        const rows = [["id", "name", "category", "price", "original", "stock_listing_total", "stock_variant_total", "stock_mismatch", "status"].join(",")];
        all.forEach((p) => {
          const vt = variantTotals.has(p.id) ? variantTotals.get(p.id) : "";
          const mismatch = vt === "" ? "" : (vt !== (p.stock ?? 0) ? "yes" : "no");
          rows.push([p.id, `"${String(p.name).replace(/"/g, '""')}"`, p.category, p.price, p.original ?? "", p.stock ?? 0, vt, mismatch, p.published ? "Published" : "Draft"].join(","));
        });
        download("nook-products.csv", rows.join("\n"));
        notify(t(`Exported ${all.length} product${all.length === 1 ? "" : "s"}.`, `${bnDigits(all.length)}টি পণ্য এক্সপোর্ট হয়েছে।`));
      } catch (err) {
        notify(t("Couldn't export products — ", "পণ্য এক্সপোর্ট করা যায়নি — ") + apiErrMessage(err));
      }
    })();
  } else if (action === "seller-export-transactions") {
    const rows = [["order", "goods_total", "fee", "refunded", "net"].join(",")];
    (cachedFinances()?.per_order ?? []).forEach((p) => rows.push([p.order_number, p.total, p.fee, p.refunded ?? 0, p.net].join(",")));
    download("nook-transactions.csv", rows.join("\n"));
    notify(t("Transactions exported.", "লেনদেন এক্সপোর্ট হয়েছে।"));
  } else if (action === "seller-stock") {
    /* Loop 5 P0: the row's stock lives in the Inventory cache OR the
       Products cache — but the two tabs page differently, so an
       Inventory row is usually NOT in sellerListings(). The old gate
       returned false with no modal, no error, no toast, so Adjust was
       dead for the entire first Inventory page. Use whichever cache
       has the row; otherwise fetch the real product from the server
       and never fail silently. */
    const openStockModal = (stock, variantSum) => modal(t("Adjust inventory", "ইনভেন্টরি সমন্বয় করুন"), `<form class="suite-form seller-ops-drawer-form" data-form="seller-stock"><input type="hidden" name="id" value="${esc(value)}">${variantSum != null && variantSum !== stock ? `<p class="seller-stock-mismatch" role="note">${t(`Listing total ${displayNumber(stock ?? 0)} ≠ variant total ${displayNumber(variantSum)} — these don't match. This form changes the listing total only; it does not change variant stock (edit variants in the product). Saving here will not make the two numbers agree unless you set the listing total to the variant total.`, `লিস্টিংয়ের মোট ${displayNumber(stock ?? 0)} ≠ ভ্যারিয়েন্টের মোট ${displayNumber(variantSum)} — এগুলো মেলে না। এই ফর্ম শুধু লিস্টিংয়ের মোট বদলায়; ভ্যারিয়েন্টের মজুত বদলায় না (পণ্যে ভ্যারিয়েন্ট সম্পাদনা করুন)। লিস্টিংয়ের মোটকে ভ্যারিয়েন্টের মোটের সমান না করলে এখানে সংরক্ষণে দুটি সংখ্যা মিলবে না।`)}</p>` : `<p class="muted">${t("This changes the listing total. Variant stock, if this product has variants, is edited in the product.", "এটি লিস্টিংয়ের মোট বদলায়। এই পণ্যের ভ্যারিয়েন্ট থাকলে ভ্যারিয়েন্টের মজুত পণ্য সম্পাদনায় বদলানো হয়।")}</p>`}<label>${t("Listing total (available units)", "লিস্টিংয়ের মোট (উপলব্ধ ইউনিট)")}<input name="units" type="number" min="0" max="999999" required value="${esc(stock ?? 0)}"></label><button class="solid">${t("Save inventory", "ইনভেন্টরি সংরক্ষণ করুন")}</button></form>`);
    const inv = cachedInventory().find((r) => r.product_id === value);
    const item = sellerListings().find((x) => x.id === value);
    if (inv || item) { openStockModal(inv?.stock ?? item?.stock, (inv?.variants ?? []).length ? inv.variants.reduce((a, v) => a + (Number(v.stock) || 0), 0) : null); return true; }
    /* F100 L4 W1 (X1): skeleton bars while the single-product fetch is in flight. */
    modal(t("Adjust inventory", "ইনভেন্টরি সমন্বয় করুন"), sellerSkelNotes("Loading product…", 4));
    api(`${SELLER_API}/products/${encodeURIComponent(value)}`, { auth: true })
      .then((detail) => openStockModal(detail?.stock ?? 0))
      .catch((err) => {
        modal(t("Adjust inventory", "ইনভেন্টরি সমন্বয় করুন"), `<p class="muted">${t("Couldn’t load this product: ", "এই পণ্যটি লোড করা যায়নি: ")}${esc(apiErrMessage(err))}</p>`);
        notify(t("Couldn’t load this product — ", "এই পণ্যটি লোড করা যায়নি — ") + apiErrMessage(err));
      });
    return true;
  } else if (action === "seller-threshold") {
    /* The seller API's low-stock threshold is fixed at 5 — a local setting
       would be ignored by the server, so there is nothing to save. */
    modal(t("Low-stock threshold", "কম মজুদের সীমা"), `<p class="muted">${t("Low stock is flagged at 5 units or fewer. That threshold is fixed — it can’t be changed per product.", "৫ ইউনিট বা তার কম থাকলে কম মজুদ হিসেবে চিহ্নিত হয়। এই সীমা নির্দিষ্ট — পণ্য অনুযায়ী বদলানো যায় না।")}</p>`);
    return true;
  } else if (action === "seller-stock-history") {
    const hist = read("seller-stock-history", {})[value] ?? [];
    modal(storeLabel("Stock history"), `<p class="muted">${t("Saved in this browser only — this is your recent manual adjustments here, not a server audit log.", "শুধু এই ব্রাউজারেই সংরক্ষিত — এটি এখানে আপনার সাম্প্রতিক ম্যানুয়াল সমন্বয়, সার্ভারের অডিট লগ নয়।")}</p>` + (hist.length ? `<ul class="seller-ops-lines">${hist.map((h) => `<li><span>${esc(h.text)}</span><span class="muted">${fmtDateSafe(h.at)}</span></li>`).join("")}</ul>` : blank("stock history")));
  } else if (action === "seller-order") {
    /* Council L6 (SFE3, E4-P1): the Overview never populated the orders
       cache, so a cold-session Manage silently returned false. Fetch
       the order on click instead of gating on the cache — the drawer
       opens from any tab, cold or warm. The number is only a title;
       fall back to the short id while the row isn't cached yet. */
    const row = allOrders().find((o) => o.id === value);
    const titleNum = row?.number ?? orderNumberFor(value);
    modal(storeLabel("Manage") + " " + titleNum, sellerSkelNotes("Loading order…", 4));
    /* FE-2 (S9): fetch finances alongside the order so the per-order
       5% fee can render in the detail view. */
    Promise.all([
      api(`${SELLER_API}/orders/${encodeURIComponent(value)}`, { auth: true }),
      api(`${SELLER_API}/finances`, { auth: true }).catch(() => null),
    ])
      .then(([detail, fin]) => {
        if (fin) saveApiCache({ finances: fin });
        const order = mapApiOrderDetail(detail);
        /* Carrier + tracking number are real order columns (slice B2);
           the history note "tracking: COURIER NUMBER" is only a
           fallback for orders shipped before the column existed. */
        const trackNote = (order.history ?? []).find((h) => String(h.note ?? "").startsWith("tracking:"));
        const parts = trackNote ? String(trackNote.note).slice("tracking:".length).trim().split(/\s+/) : [];
        const tracking = order.trackingNumber
          ? { courier: order.carrier ?? "", tracking: order.trackingNumber }
          : { courier: parts[0] ?? "", tracking: parts.slice(1).join(" ") };
        const allowed = orderTransitionsFrom(order.status);
        /* Council L8 (SFE3): "Save status" dict entry now exists at
           store-language.js:896, so it goes through storeLabel() like
           the other drawer labels. */
        modal(storeLabel("Manage") + " " + order.number, orderDetailHTML(order) + `<h3 class="seller-ops-drawer-sec">${t("Update status", "অবস্থা হালনাগাদ করুন")}</h3><form class="suite-form seller-ops-drawer-form" data-form="seller-order"><input type="hidden" name="id" value="${esc(order.id)}"><label>${storeLabel("Order status")}<select name="status">${allowed.map((s) => `<option value="${esc(s)}" ${order.status === s ? "selected" : ""}>${esc(apiOrderLabel(s))}</option>`).join("")}</select></label><label>${storeLabel("Courier")}<select name="courier"><option value="">—</option>${COURIERS.map((c) => `<option ${c === tracking.courier ? "selected" : ""}>${c}</option>`).join("")}</select></label><label>${storeLabel("Tracking number")}<input name="tracking" maxlength="40" value="${esc(tracking.tracking)}"><small class="muted">${t("Courier and tracking number are required to mark an order Shipped.", "অর্ডার পাঠানো হয়েছে বলে চিহ্নিত করতে কুরিয়ার ও ট্র্যাকিং নম্বর প্রয়োজন।")}</small></label><button class="solid">${storeLabel("Save status")}</button></form>`);
      })
      .catch((err) => modal(storeLabel("Manage") + " " + titleNum, `<p class="muted">${esc(apiErrMessage(err))}</p>`));
  } else if (action === "seller-ship") {
    /* Loop 23 F2: an already-shipped order can't be shipped again. */
    const shipSt = orderStatus(allOrders().find((o) => o.id === value) ?? {});
    if (!["placed", "confirmed"].includes(shipSt)) {
      notify(t(`This order can't be marked shipped — it is already ${apiOrderLabel(shipSt).toLowerCase()}.`, `এই অর্ডারটিকে পাঠানো হয়েছে বলে চিহ্নিত করা যায় না — এটি ইতিমধ্যে ${apiOrderLabel(shipSt)}।`));
      return true;
    }
    modal(storeLabel("Mark shipped") + " — " + orderNumberFor(value), `<form class="suite-form" data-form="seller-ship"><input type="hidden" name="id" value="${esc(value)}"><label>${storeLabel("Courier")}<select name="courier" required>${COURIERS.map((c) => `<option>${c}</option>`).join("")}</select></label><label>${storeLabel("Tracking number")}<input name="tracking" required maxlength="40" placeholder="${t("e.g. TRK88412093", "যেমন TRK৮৮৪১২০৯৩")}"></label><button class="solid">${storeLabel("Mark shipped")}</button></form>`);
  } else if (action === "seller-confirm-order") {
    /* Loop 22 Y2 P2: placed → confirmed had no UI path — the timeline,
       the Overview "Placed + confirmed" count and the Orders status
       filter all reference a state no seller could produce. The backend
       allows placed → confirmed (allowed_transition, unit-tested) via
       the existing PATCH /seller/orders/:id/status endpoint — no new
       endpoint. Like Mark delivered, the dialog closes on success and
       the orders list repaints, so the Confirmed state shows there and
       in the modal on re-open. */
    const st = orderStatus(allOrders().find((o) => o.id === value) ?? {});
    if (st !== "placed") {
      notify(st === "confirmed" ? t("This order is already confirmed.", "এই অর্ডারটি ইতিমধ্যে নিশ্চিত করা হয়েছে।") : t(`Only a placed order can be confirmed — this one is ${apiOrderLabel(st).toLowerCase()}.`, `শুধু অর্ডার হওয়া অবস্থার অর্ডারই নিশ্চিত করা যায় — এটি ${apiOrderLabel(st)}।`));
      return true;
    }
    void runSellerMutation(() => 
      api(`${SELLER_API}/orders/${encodeURIComponent(value)}/status`, { method: "PATCH", body: { status: "confirmed" }, auth: true })
        .then(() => { lastFetch["tab:orders"] = 0; return refreshSellerTab("orders"); }),
      { notify, paint }, t("Order confirmed.", "অর্ডার নিশ্চিত করা হয়েছে।"));
  } else if (action === "seller-deliver") {
    const st = orderStatus(allOrders().find((o) => o.id === value) ?? {});
    if (st !== "shipped") {
      notify(t("Ship the order before marking it delivered.", "ডেলিভারি হয়েছে বলে চিহ্নিত করার আগে অর্ডারটি পাঠান।"));
      return true;
    }
    void runSellerMutation(() => 
      api(`${SELLER_API}/orders/${encodeURIComponent(value)}/status`, { method: "PATCH", body: { status: "delivered" }, auth: true })
        .then(() => { lastFetch["tab:orders"] = 0; return refreshSellerTab("orders"); }),
      { notify, paint }, t(`${orderNumberFor(value)} marked delivered.`, `${orderNumberFor(value)} ডেলিভারি হয়েছে বলে চিহ্নিত করা হয়েছে।`));
  } else if (action === "seller-message-buyer") {
    /* No messaging API exists — don't create a localStorage thread that
       pretends a conversation exists. */
    notify(storeLabel("Messaging isn't available yet — you can't message this buyer."));
    return true;
  } else if (action === "seller-print-slip") {
    const row = allOrders().find((o) => o.id === value);
    if (!row) return false;
    const buildSlip = (order) => {
      const store = activeStore();
      const lines = (order.items ?? []).map((item) => `<tr><td>${esc(item.name ?? item.id)}</td><td>${item.qty ?? 1}</td><td>${cash((item.unitPrice ?? 0) * (item.qty ?? 1))}</td></tr>`).join("");
      const html = `<!DOCTYPE html><title>${storeLabel("Packing slip")} ${esc(order.number)}</title><body style="font-family:sans-serif"><h1>${esc(store.name)}</h1><p>${storeLabel("Packing slip")} — ${storeLabel("Order")} ${esc(order.number)}</p><p>${esc(order.buyer ?? "Buyer")}<br>${esc(order.address ?? order.city)}<br>${esc(order.phone ?? "")}</p>${String(order.buyerNote ?? "").trim() ? `<p>${t("Buyer note", "ক্রেতার নোট")}: ${esc(String(order.buyerNote).trim())}</p>` : ""}<table border="1" cellpadding="6"><tr><th>${storeLabel("Item")}</th><th>${storeLabel("Qty")}</th><th>${storeLabel("Total")}</th></tr>${lines}</table><p>${storeLabel("Total")}: ${cash(order.total)}</p><script>window.onload=function(){window.print()}</script></body>`;
      const w = window.open("", "_blank");
      if (w) { w.document.write(html); w.document.close(); }
      else modal(storeLabel("Packing slip") + " — " + order.number, `<p>${t(`Pop-ups are blocked in this browser. Slip details: ${esc(order.buyer ?? "")}, ${esc(order.address ?? order.city)}, total ${cash(order.total)}.${String(order.buyerNote ?? "").trim() ? ` Buyer note: ${esc(String(order.buyerNote).trim())}` : ""}`, `এই ব্রাউজারে পপ-আপ বন্ধ আছে। স্লিপের বিবরণ: ${esc(order.buyer ?? "")}, ${esc(order.address ?? order.city)}, মোট ${cash(order.total)}।${String(order.buyerNote ?? "").trim() ? ` ক্রেতার নোট: ${esc(String(order.buyerNote).trim())}` : ""}`)}</p>`);
    };
    api(`${SELLER_API}/orders/${encodeURIComponent(value)}`, { auth: true })
      .then((detail) => buildSlip(mapApiOrderDetail(detail)))
      .catch(() => buildSlip(row));
  } else if (action === "seller-cancel-order") {
    const st = orderStatus(allOrders().find((o) => o.id === value) ?? {});
    /* FE-2 (S5): gate on already-cancelled too — opening the modal
       for one used to 400 on submit. */
    if (st === "cancelled") {
      notify(t("This order is already cancelled.", "এই অর্ডারটি ইতিমধ্যে বাতিল করা হয়েছে।"));
      return true;
    }
    /* Loop 23 F2: shipped orders can't be cancelled (AliExpress rule) —
       refund/dispute only. The button is hidden for shipped orders; this
       stops a stale modal from submitting it anyway. */
    if (st === "shipped") {
      notify(t("This order has already shipped — it can't be cancelled. Use Issue refund or open a dispute if the buyer wants a refund.", "এই অর্ডারটি ইতিমধ্যে পাঠানো হয়েছে — এটি বাতিল করা যায় না। ক্রেতা ফেরত চাইলে রিফান্ড দিন বা বিরোধ খুলুন।"));
      return true;
    }
    if (["delivered", "completed"].includes(st)) {
      notify(t(`This order can't be cancelled — it is already ${apiOrderLabel(st).toLowerCase()}.`, `এই অর্ডারটি বাতিল করা যায় না — এটি ইতিমধ্যে ${apiOrderLabel(st)}।`));
      return true;
    }
    modal(storeLabel("Cancel order") + " " + orderNumberFor(value), `<form class="suite-form" data-form="seller-cancel"><input type="hidden" name="id" value="${esc(value)}"><label>${storeLabel("Reason")}<select name="reason"><option value="Out of stock">${storeLabel("Out of stock")}</option><option value="Buyer requested">${storeLabel("Buyer requested")}</option><option value="Address issue">${storeLabel("Address issue")}</option></select></label><button class="solid">${t("Cancel order", "অর্ডার বাতিল করুন")}</button></form>`);
  } else if (action === "seller-refund-order") {
    /* The seller API has no direct order-refund endpoint — refunds happen
       by resolving a dispute. Say so instead of faking a refund. */
    const order = allOrders().find((o) => o.id === value);
    modal(storeLabel("Issue refund") + " — " + (order?.number ?? orderNumberFor(value)), `<p class="muted">${storeLabel("Refunds are issued by resolving a dispute for this order. Open the dispute from the Returns & disputes tab, or wait for the buyer to open one.")}</p>`);
  } else if (action === "seller-edit-policy") {
    modal(storeLabel("Return policy"), `<p class="muted">${t("Saved in this browser only — editing it here does not publish it to buyers or other devices.", "শুধু এই ব্রাউজারেই সংরক্ষিত — এখানে বদলালে তা ক্রেতাদের কাছে বা অন্য ডিভাইসে প্রকাশিত হয় না।")}</p><form class="suite-form seller-ops-drawer-form" data-form="seller-return-policy"><label>${storeLabel("Store return policy")}<textarea name="policy" rows="4" maxlength="400" required>${esc(read("seller-return-policy", ""))}</textarea></label><button class="solid">${t("Save policy", "নীতিমালা সংরক্ষণ করুন")}</button></form>`);
  } else if (action === "seller-coupon-new" || action === "seller-coupon-edit") {
    const c = action === "seller-coupon-edit" ? cachedCoupons().find((x) => x.id === value) : null;
    const products = sellerListings();
    /* Council L40 FE-3 (E4 P3-2): expiry had no min and the submit
       handler accepted past dates — a coupon could be created already
       expired with no client-side message. min=now (local wall clock,
       matching how the submit parses datetime-local) + a future-only
       check in the handler below. */
    const expiryMin = (() => { const d = new Date(); const p = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; })();
    modal(c ? t("Edit coupon", "কুপন সম্পাদনা করুন") : t("Create coupon", "কুপন তৈরি করুন"), `<form class="suite-form" data-form="seller-coupon"><input type="hidden" name="id" value="${esc(c?.id ?? "")}">
    <label>${t("Discount code", "ডিসকাউন্ট কোড")}<input name="code" required maxlength="20" pattern="[A-Za-z0-9\\-]{3,20}" value="${esc(c?.f0 ?? "")}" ${c ? "readonly" : ""}><small class="muted">${t("3–20 characters, A–Z 0–9 and - only. Codes are unique across Nook.", "৩–২০ অক্ষর, শুধু A–Z 0–9 এবং -। কোডগুলো পুরো Nook-এ অনন্য।")}</small></label>
    <label>${storeLabel("Type")}<select name="kind" onchange="window.nookCouponKind(this)"><option value="percent" ${c?.kind !== "flat" ? "selected" : ""}>${t("Percentage off", "শতকরা ছাড়")}</option><option value="flat" ${c?.kind === "flat" ? "selected" : ""}>${t("Flat amount off (BDT)", "নির্দিষ্ট পরিমাণ ছাড় (টাকা)")}</option></select></label>
    <label>${t("Percentage", "শতকরা হার")}<input name="percent" type="number" min="0" max="100" value="${esc(c?.kind === "percent" ? (c?.percent ?? "") : "")}"></label>
    <label>${t("Flat amount (BDT)", "নির্দিষ্ট পরিমাণ (টাকা)")}<input name="off" type="number" min="0" max="1000000" value="${esc(c?.kind === "flat" ? (c?.off ?? "") : "")}"><small class="muted">${t("Percent coupons must have a flat amount of 0; flat coupons must be over 0.", "শতকরা কুপনে নির্দিষ্ট পরিমাণ ০ হতে হবে; নির্দিষ্ট পরিমাণের কুপনে তা ০-এর বেশি হতে হবে।")}</small></label>
    <label>${t("Minimum subtotal (BDT)", "সর্বনিম্ন সাবটোটাল (টাকা)")}<input name="minimum" type="number" min="0" max="100000000" value="${esc(c?.minSpend ?? 0)}"></label>
    <label>${t("Maximum discount (BDT, 0 = no cap)", "সর্বোচ্চ ছাড় (টাকা, ০ = কোনো সীমা নেই)")}<input name="maxDiscount" type="number" min="0" max="100000000" value="${esc(c?.maxDiscount ?? 0)}"></label>
    <label>${t("Expires at (Asia/Dhaka)", "মেয়াদ শেষ হবে (এশিয়া/ঢাকা)")}<input name="expiresAt" type="datetime-local" min="${expiryMin}" value="${esc((c?.expiresAt ?? "").slice(0, 16))}"><small class="muted">${t("Expiry time is in Asia/Dhaka.", "মেয়াদ শেষের সময় এশিয়া/ঢাকা অনুযায়ী।")}${c ? " " + t("Code and type cannot be changed after creation.", "তৈরির পর কোড ও ধরন বদলানো যায় না।") : ""}</small></label>
    <label>${t("Scope", "আওতা")}<select name="scope"><option value="store" ${c?.apiScope !== "product" ? "selected" : ""}>${t("Whole store", "পুরো দোকান")}</option><option value="product" ${c?.apiScope === "product" ? "selected" : ""}>${t("One product", "একটি পণ্য")}</option></select></label>
    <label>${t("Find product", "পণ্য খুঁজুন")}<input type="search" id="coupon-product-q" placeholder="${t("Search all products by name…", "নাম দিয়ে সব পণ্য খুঁজুন…")}" maxlength="100" oninput="window.nookCouponProductSearch(this)"><small class="muted">${t("Searches the whole store, not just the loaded page.", "শুধু লোড হওয়া পৃষ্ঠা নয়, পুরো দোকানে খোঁজা হয়।")}</small></label>
    <label>${storeLabel("Product (for one-product coupons)")}<select name="productId" id="coupon-product-select"><option value="">—</option>${products.map((p) => `<option value="${esc(p.id)}" ${p.id === c?.productId ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></label>
    <label class="facet-check"><input type="checkbox" name="isSelect" ${c?.isSelect ? "checked" : ""}> ${t("Select coupon — stacks in the Select bucket of the 1+1+1 coupon rule", "Select কুপন — ১+১+১ কুপন নিয়মের Select অংশে যোগ হয়")}</label>
    <label class="facet-check"><input type="checkbox" name="active" ${c?.active !== false ? "checked" : ""}> ${storeLabel("Active at checkout")}</label>
    <button class="solid money">${t("Save coupon", "কুপন সংরক্ষণ করুন")}</button></form>`);
    /* Loop 18 (L18-B P2): the complementary field is disabled per kind
       (flat → Percentage is 0 and inert; percent → Flat amount is 0
       and inert), so a flat coupon can carry Percentage 0 without
       tripping native min validation — and a percent coupon can never
       carry a conflicting flat amount. Disabled inputs are excluded
       from FormData, and the seller-coupon submit reads both as 0. */
    window.nookCouponKind(document.querySelector(`[data-form="seller-coupon"] select[name="kind"]`));
    /* Loop 5 G2: fill the product picker from the server (newest 100
       + the coupon's own product) — the cached page alone is not the
       whole store. */
    void loadCouponProducts(c?.productId ?? "");
  } else if (action === "seller-coupon-share") {
    /* L4-B P1-1: the Share button passes the coupon CODE (seller.js
       coupon table: btn("Share", "seller-coupon-share", c.f0)), so
       the lookup must match by code — the old `x.id === value`
       never matched and the modal silently never opened. */
    const c = cachedCoupons().find((x) => x.f0 === value);
    if (!c) return false;
    const storeId = activeStoreId() ?? "";
    const link = `${location.origin}/commerce.html?view=store&id=${encodeURIComponent(storeId)}&coupon=${encodeURIComponent(c.f0)}`;
    modal(storeLabel("Share coupon") + " — " + c.f0, `<p>${t("Share this link anywhere — it opens your store with the code attached. Buyers can collect the code to their wallet or enter it at checkout; the link itself does not auto-apply it.", "এই লিঙ্কটি যেকোনো জায়গায় শেয়ার করুন — এটি কোডসহ আপনার দোকান খুলবে। ক্রেতারা কোডটি তাদের ওয়ালেটে সংগ্রহ করতে বা চেকআউটে লিখতে পারবেন; লিঙ্কটি নিজে থেকে কোডটি প্রয়োগ করে না।")}</p><p><code>${esc(link)}</code></p><p class="muted">${storeLabel("Code")}: ${esc(c.f0)} · ${c.kind === "percent" ? t(esc(c.percent) + "% off", bnDigits(c.percent) + "% ছাড়") : t(cash(c.off) + " off", cash(c.off) + " ছাড়")} · ${storeLabel("Min subtotal")} ${cash(Number(c.minSpend || 0))}${c.expiresAt ? t(" · Expires ", " · মেয়াদ শেষ ") + fmtDate(c.expiresAt) : t(" · No expiry", " · মেয়াদ নেই")}</p><p><button class="solid" type="button" data-do="seller-coupon-copy-link" data-value="${esc(link)}">${t("Copy link", "লিঙ্ক কপি করুন")}</button> <button class="quiet" type="button" data-do="seller-coupon-copy-link" data-value="${esc(c.f0)}">${t("Copy code only", "শুধু কোড কপি করুন")}</button></p>`);
  } else if (action === "seller-coupon-toggle") {
    const c = cachedCoupons().find((x) => x.id === value);
    if (!c) return false;
    void runSellerMutation(() => 
      api(`${SELLER_API}/coupons/${encodeURIComponent(value)}`, { method: "PATCH", body: { active: !c.active }, auth: true })
        .then(() => { lastFetch["tab:promotions"] = 0; return refreshSellerTab("promotions"); }),
      { notify, paint }, !c.active ? t("Coupon activated.", "কুপন চালু করা হয়েছে।") : t("Coupon paused.", "কুপন থামানো হয়েছে।"));
  } else if (action === "seller-coupon-delete") {
    /* Loop 25: DELETE now asks first (same confirm-modal pattern as
       product delete) — the old code fired DELETE on one click. The
       backend still hard-deletes a never-used coupon (code freed) and
       deactivates a previously-used one (code stays reserved). */
    const c = cachedCoupons().find((x) => x.id === value);
    if (!c) return false;
    modal(storeLabel("Delete coupon") + " — " + c.f0, `<p>${t(`Delete coupon <strong>${esc(c.f0)}</strong>?`, `কুপন <strong>${esc(c.f0)}</strong> মুছবেন?`)} ${storeLabel("This cannot be undone. A never-used coupon is deleted and its code can be reused; a coupon that was already used is deactivated instead and its code stays reserved.")}</p><form class="suite-form" data-form="seller-coupon-delete-confirm"><input type="hidden" name="id" value="${esc(value)}"><div class="pdp-shortcuts seller-confirm-actions"><button class="solid">${storeLabel("Delete coupon")}</button><button class="quiet" type="button" data-do="modal-close" data-value="">${storeLabel("Cancel")}</button></div></form>`);
  } else if (action === "seller-withdrawal-cancel") {
    /* Loop 27 FE-3: ask first — dismissing sends no request. */
    const w = cachedWithdrawals().find((x) => String(x.reference) === String(value));
    confirmDeleteModal(modal, t("Cancel this payout request?", "এই পেআউটের অনুরোধ বাতিল করবেন?"),
      t(`Cancel payout request <strong>${esc(value)}</strong>${w ? ` (${cash(w.amount)})` : ""}? The amount goes back to your available balance.`,
        `পেআউটের অনুরোধ <strong>${esc(value)}</strong>${w ? ` (${cash(w.amount)})` : ""} বাতিল করবেন? পরিমাণটি আপনার উপলব্ধ ব্যালেন্সে ফিরে যাবে।`),
      "seller-withdrawal-cancel-confirm", value,
      t("Yes, cancel payout", "হ্যাঁ, পেআউট বাতিল করুন"),
      t("Keep payout", "পেআউট রাখুন"));
  } else if (action === "seller-withdrawal-cancel-confirm") {
    /* Loop 3 W3: DELETE /seller/finances/withdrawals/:reference —
       pending withdrawals only; the row is kept as "cancelled". */
    void runSellerMutation(() => 
      api(`${SELLER_API}/finances/withdrawals/${encodeURIComponent(value)}`, { method: "DELETE", auth: true })
        .then(() => { lastFetch["tab:finances"] = 0; return refreshSellerTab("finances"); }),
      { notify, paint }, t("Withdrawal cancelled — the amount is back in your available balance.", "পেআউটের অনুরোধ বাতিল করা হয়েছে — পরিমাণটি আপনার উপলব্ধ ব্যালেন্সে ফিরে গেছে।"));
  } else if (action === "seller-sale-new") {
    modal(storeLabel("Create store sale"), `<form class="suite-form" data-form="seller-sale"><label>${storeLabel("Sale name")}<input name="name" required maxlength="80"></label><label>${t("Discount %", "ছাড় (%)")}<input name="off" type="number" min="1" max="90" required></label><label>${storeLabel("Applies to")}<select name="scope"><option value="All products">${storeLabel("All products")}</option>${departments.map(([k, l], di) => `<option value="${esc(l)}">${esc(departmentLabel(l, di))}</option>`).join("")}</select></label><label>${storeLabel("Start date")}<input name="start" type="date" required></label><label>${storeLabel("End date")}<input name="end" type="date" required></label><button class="solid">${t("Create sale", "সেল তৈরি করুন")}</button></form>`);
  } else if (action === "seller-sale-toggle") {
    /* Loop 7 (I1): the row button reads "End sale" while the sale is
       active and "Delete" once it has ended — the old handler flipped
       `active` either way, so Delete re-activated the sale. Ending
       still flips active off; Delete now actually removes the sale. */
    const p = read("seller-promotions", { sales: [], bundles: [], campaigns: [] });
    const i = p.sales.findIndex((s) => s.id === value);
    if (i < 0) return false;
    if (promoDateState(p.sales[i].start, p.sales[i].end, p.sales[i].active) !== "Ended") {
      p.sales[i] = { ...p.sales[i], active: false };
      write("seller-promotions", p);
      notify(t("Sale ended.", "সেল শেষ করা হয়েছে।"));
      paint();
    } else {
      /* Loop 28 FE-3 (E4 P3-3): ended-sale Delete spliced on one
         click with no confirm — same class Loop 27 fixed elsewhere.
         Dismissing (Cancel / × / Esc) writes nothing; only the
         *-confirm handler below removes the sale. */
      confirmDeleteModal(modal, t("Delete this sale?", "এই সেলটি মুছবেন?"),
        t(`Delete sale <strong>${esc(p.sales[i].name)}</strong>? This cannot be undone.`,
          `সেল <strong>${esc(p.sales[i].name)}</strong> মুছবেন? এটি ফেরানো যাবে না।`),
        "seller-sale-delete-confirm", value, t("Delete sale", "সেল মুছুন"));
    }
  } else if (action === "seller-sale-delete-confirm") {
    const p = read("seller-promotions", { sales: [], bundles: [], campaigns: [] });
    write("seller-promotions", { ...p, sales: p.sales.filter((s) => s.id !== value) });
    document.querySelector("dialog[open]")?.close();
    notify(t("Sale deleted.", "সেল মুছে ফেলা হয়েছে।"));
    paint();
  } else if (action === "seller-bundle-new" || action === "seller-bundle-edit") {
    const p = read("seller-promotions", { sales: [], bundles: [], campaigns: [] });
    const b = action === "seller-bundle-edit" ? p.bundles.find((x) => x.id === value) : null;
    modal(b ? t("Edit bundle deal", "বান্ডিল ডিল সম্পাদনা করুন") : t("Create bundle deal", "বান্ডিল ডিল তৈরি করুন"), `<form class="suite-form" data-form="seller-bundle"><input type="hidden" name="id" value="${esc(b?.id ?? "")}">
    <label>${storeLabel("Deal name")}<input name="name" required maxlength="80" value="${esc(b?.name ?? "")}" placeholder="${storeLabel("Buy 2 get 10% off")}"></label>
    <label>${storeLabel("Buy quantity")}<input name="qty" type="number" min="2" max="10" required value="${esc(b?.qty ?? 2)}"></label>
    <label>${t("Discount %", "ছাড় (%)")}<input name="off" type="number" min="1" max="50" required value="${esc(b?.off ?? 10)}"></label>
    <label>${storeLabel("Products")}</label><p class="muted">${t("Pick at least 1 product. Shows your first 12 products. Saved in this browser only.", "কমপক্ষে ১টি পণ্য বেছে নিন। আপনার প্রথম ১২টি পণ্য দেখানো হচ্ছে। শুধু এই ব্রাউজারেই সংরক্ষিত হয়।")}</p><fieldset class="seller-w3-check-list" id="bundle-products"><p class="muted" role="status">${t("Loading your products…", "আপনার পণ্য লোড হচ্ছে…")}</p></fieldset>
    <button class="solid">${t("Save bundle deal", "বান্ডিল ডিল সংরক্ষণ করুন")}</button></form>`);
    void (async () => {
      const box = document.getElementById("bundle-products");
      try {
        const items = await loadPickerProducts(12);
        if (!box?.isConnected) return;
        box.innerHTML = items.length
          ? items.map((x) => `<label class="facet-check"><input type="checkbox" name="bndp_${esc(x.id)}" ${(b?.products ?? []).includes(x.id) ? "checked" : ""}> ${esc(x.name)} — ${cash(x.price)}</label>`).join("")
          : `<p class="muted" role="status">${t("You have no products yet — add a product first, then create a bundle deal.", "আপনার এখনো কোনো পণ্য নেই — আগে একটি পণ্য যোগ করুন, তারপর বান্ডিল ডিল তৈরি করুন।")}</p>`;
      } catch (err) {
        if (!box?.isConnected) return;
        box.innerHTML = `<p class="seller-stock-mismatch" role="alert">${t("Couldn't load your products: ", "আপনার পণ্য লোড করা যায়নি: ")}${esc(apiErrMessage(err))}</p><p><button class="quiet" type="button" data-do="${action}" data-value="${esc(value)}">${t("Try again", "আবার চেষ্টা করুন")}</button></p>`;
      }
    })();
  } else if (action === "seller-bundle-delete") {
    const b = read("seller-promotions", { sales: [], bundles: [], campaigns: [] }).bundles.find((x) => x.id === value);
    if (!b) return false;
    confirmDeleteModal(modal, t("Delete bundle deal?", "বান্ডিল ডিল মুছবেন?"),
      t(`Delete bundle deal <strong>${esc(b.name)}</strong>? This cannot be undone.`,
        `বান্ডিল ডিল <strong>${esc(b.name)}</strong> মুছবেন? এটি ফেরানো যাবে না।`),
      "seller-bundle-delete-confirm", value, t("Delete bundle deal", "বান্ডিল ডিল মুছুন"));
  } else if (action === "seller-bundle-delete-confirm") {
    const p = read("seller-promotions", { sales: [], bundles: [], campaigns: [] });
    write("seller-promotions", { ...p, bundles: p.bundles.filter((b) => b.id !== value) });
    document.querySelector("dialog[open]")?.close();
    notify(t("Bundle deal deleted.", "বান্ডল অফার মুছে ফেলা হয়েছে।"));
    paint();
  } else if (action === "seller-campaign-join" || action === "seller-campaign-manage") {
    const p = read("seller-promotions", { sales: [], bundles: [], campaigns: [] });
    const c = p.campaigns.find((x) => x.event === value);
    modal(storeLabel("Nominate products") + " — " + value, `<p class="muted">${storeLabel("Nominate up to 5 products with a campaign price.")} ${t("Nominations are saved in this browser only — no SuperDeals badge appears on the site from them yet.", "মনোনয়ন শুধু এই ব্রাউজারেই সংরক্ষিত হয় — এগুলো থেকে এখনো সাইটে SuperDeals ব্যাজ দেখা যায় না।")} ${t("Shows your first 10 products. A campaign price must be below the product's current price.", "আপনার প্রথম ১০টি পণ্য দেখানো হচ্ছে। ক্যাম্পেইনের দাম পণ্যের বর্তমান দামের চেয়ে কম হতে হবে।")}</p><form class="suite-form" data-form="seller-campaign-nominate"><input type="hidden" name="event" value="${esc(value)}">
    <div id="flash-products"><p class="muted" role="status">${t("Loading your products…", "আপনার পণ্য লোড হচ্ছে…")}</p></div>
    <button class="solid" id="flash-save" disabled>${t("Save nominations", "মনোনয়ন সংরক্ষণ করুন")}</button></form>`);
    void (async () => {
      const box = document.getElementById("flash-products");
      const saveBtn = document.getElementById("flash-save");
      try {
        const items = await loadPickerProducts(10);
        if (!box?.isConnected) return;
        if (!items.length) {
          box.innerHTML = `<p class="muted" role="status">${t("You have no products yet — add a product first, then nominate it for this event.", "আপনার এখনো কোনো পণ্য নেই — আগে একটি পণ্য যোগ করুন, তারপর এই ইভেন্টের জন্য মনোনীত করুন।")}</p>`;
          return;
        }
        box.innerHTML = items.map((x) => { const nom = (c?.products ?? []).find((n) => n.id === x.id); return `<label class="facet-check"><input type="checkbox" name="pick_${esc(x.id)}" ${nom ? "checked" : ""}> ${esc(x.name)} — ${cash(x.price)}</label><input type="hidden" name="listprice_${esc(x.id)}" value="${esc(x.price)}"><input type="hidden" name="listname_${esc(x.id)}" value="${esc(x.name)}"><label>${t("Campaign price (BDT)", "ক্যাম্পেইনের মূল্য (টাকা)")}<input name="price_${esc(x.id)}" type="number" min="1" max="1000000" value="${esc(nom?.price ?? "")}"><small class="muted">${t(`Must be below the current price ${cash(x.price)}.`, `বর্তমান দাম ${cash(x.price)}-এর চেয়ে কম হতে হবে।`)}</small></label>`; }).join("");
        if (saveBtn) saveBtn.disabled = false;
      } catch (err) {
        if (!box?.isConnected) return;
        box.innerHTML = `<p class="seller-stock-mismatch" role="alert">${t("Couldn't load your products: ", "আপনার পণ্য লোড করা যায়নি: ")}${esc(apiErrMessage(err))} ${t("Nothing was nominated.", "কিছুই মনোনীত হয়নি।")}</p><p><button class="quiet" type="button" data-do="${action}" data-value="${esc(value)}">${t("Try again", "আবার চেষ্টা করুন")}</button></p>`;
      }
    })();
  } else if (action === "seller-featured-retry") {
    pickerCache = null; pickerError = null;
    ensurePickerProducts();
    paint();
  } else if (action === "seller-storecat-new" || action === "seller-storecat-edit") {
    const extras = readStoreExtras();
    const c = action === "seller-storecat-edit" ? (extras.storeCategories ?? []).find((x) => x.id === value) : null;
    /* Loop 43 FE-3 (E4 P2-2): cold visit — fetch the first 12
       listings like the flash/bundle drawers instead of reading the
       empty Products page cache. Save stays disabled until the
       picker really loaded, so saving can never wipe a category's
       products just because the fetch had not landed. */
    modal(c ? t("Edit store category", "দোকান বিভাগ সম্পাদনা করুন") : t("New store category", "নতুন দোকান বিভাগ"), `<form class="suite-form" data-form="seller-storecat"><input type="hidden" name="id" value="${esc(c?.id ?? "")}">
    <label>${storeLabel("Category name")}<input name="name" required maxlength="40" value="${esc(c?.name ?? "")}"></label>
    <div data-picker><label>${storeLabel("Products")}</label><p class="muted">${t("Saved in this browser only. Search finds any product in your store — not just the first 12. Your categories appear first in the storefront dropdown in this browser, ahead of the automatic department list — they add to it, they don't replace it.", "শুধু এই ব্রাউজারেই সংরক্ষিত হয়। সার্চে দোকানের যেকোনো পণ্য পাওয়া যাবে — শুধু প্রথম ১২টি নয়। আপনার বিভাগগুলো এই ব্রাউজারে স্টোরফ্রন্ট ড্রপডাউনের সবার আগে, স্বয়ংক্রিয় ডিপার্টমেন্ট তালিকার আগে দেখাবে — এগুলো তালিকায় যোগ হয়, তালিকার বদলে আসে না।")}</p>${pickerSearchField("catp_")}<fieldset class="seller-w3-check-list" id="storecat-products" data-picker-list><p class="muted" role="status">${t("Loading your products…", "আপনার পণ্য লোড হচ্ছে…")}</p></fieldset>
    </div><button class="solid" id="storecat-save" disabled>${t("Save category", "বিভাগ সংরক্ষণ করুন")}</button></form>`);
    void (async () => {
      const box = document.getElementById("storecat-products");
      const saveBtn = document.getElementById("storecat-save");
      try {
        const items = await loadPickerProducts(100).catch(() => sellerListings().slice(0, 100));
        if (!box?.isConnected) return;
        const missing = (c?.products ?? []).filter((id) => !items.some((x) => x.id === id));
        box.innerHTML = `<input type="hidden" name="cat_loaded" value="1">` + (items.length || missing.length
          ? missing.map((id) => `<label class="facet-check" data-picker-item><input type="checkbox" name="catp_${esc(id)}" checked> ${t("Selected product", "বেছে নেওয়া পণ্য")} (${esc(String(id).slice(0, 8))})</label>`).join("")
            + items.map((x) => `<label class="facet-check" data-picker-item><input type="checkbox" name="catp_${esc(x.id)}" ${(c?.products ?? []).includes(x.id) ? "checked" : ""}> ${esc(x.name)}</label>`).join("")
          : `<p class="muted">${t("You have no products yet — add a product first, then build a category.", "আপনার এখনো কোনো পণ্য নেই — আগে একটি পণ্য যোগ করুন, তারপর বিভাগ তৈরি করুন।")}</p>`);
        if (saveBtn) saveBtn.disabled = false;
      } catch (err) {
        if (!box?.isConnected) return;
        box.innerHTML = `<p class="seller-stock-mismatch" role="alert">${t("Couldn't load your products: ", "আপনার পণ্য লোড করা যায়নি: ")}${esc(apiErrMessage(err))} ${t("Nothing was saved — close and try again.", "কিছুই সংরক্ষণ হয়নি — বন্ধ করে আবার চেষ্টা করুন।")}</p>`;
      }
    })();
  } else if (action === "seller-storecat-delete") {
    const c = (readStoreExtras().storeCategories ?? []).find((x) => x.id === value);
    if (!c) return false;
    confirmDeleteModal(modal, t("Delete store category?", "দোকান বিভাগ মুছবেন?"),
      t(`Delete store category <strong>${esc(c.name)}</strong>? This cannot be undone.`,
        `দোকান বিভাগ <strong>${esc(c.name)}</strong> মুছবেন? এটি ফেরানো যাবে না।`),
      "seller-storecat-delete-confirm", value, t("Delete category", "বিভাগ মুছুন"));
  } else if (action === "seller-storecat-delete-confirm") {
    const extras = readStoreExtras();
    writeStoreExtras({ ...extras, storeCategories: (extras.storeCategories ?? []).filter((c) => c.id !== value) });
    document.querySelector("dialog[open]")?.close();
    notify(t("Category deleted.", "বিভাগ মুছে ফেলা হয়েছে।"));
    paint();
  } else if (action === "seller-withdraw") {
    const fin = cachedFinances();
    const available = fin?.available_balance ?? 0;
    const store = cachedStore();
    const method = store?.payout_method ?? "bKash";
    modal(storeLabel("Request payout"), `<form class="suite-form" data-form="seller-payout"><label>${t(`Amount (BDT) — available ${cash(available)}`, `পরিমাণ (টাকা) — উপলব্ধ ${cash(available)}`)}<input name="amount" type="number" min="1" max="${available}" required></label><label>${storeLabel("Payout method")}<select name="method">${["bKash", "Nagad", "Bank transfer"].map((m) => `<option value="${esc(m)}" ${m === method ? "selected" : ""}>${esc(storeLabel(m))}</option>`).join("")}</select></label><p class="muted">${t("This records a pending withdrawal; no real money moves.", "এটি একটি অপেক্ষমাণ উত্তোলন রেকর্ড করে; আসল অর্থ সরানো হয় না।")}</p><button class="solid money">${storeLabel("Request payout")}</button></form>`);
  } else if (action === "seller-template-new" || action === "seller-template-edit") {
    const tpl = action === "seller-template-edit" ? read("seller-shipping-templates", []).find((x) => x.id === value) : null;
    modal(tpl ? t("Edit shipping template", "ডেলিভারি টেমপ্লেট সম্পাদনা করুন") : t("Add shipping template", "ডেলিভারি টেমপ্লেট যোগ করুন"), `<p class="muted">${t("Saved in this browser only — buyers don't see these settings yet.", "শুধু এই ব্রাউজারেই সংরক্ষিত — ক্রেতারা এখনো এই সেটিংস দেখেন না।")}</p><form class="suite-form seller-ops-drawer-form" data-form="seller-template"><input type="hidden" name="id" value="${esc(tpl?.id ?? "")}">
    <label>${storeLabel("Template name")}<input name="name" required maxlength="60" value="${esc(tpl?.name ?? "")}"></label>
    <label>${t("Dhaka rate (BDT)", "ঢাকার ভাড়া (টাকা)")}<input name="dhakaRate" type="number" min="0" max="10000" required value="${esc(tpl?.zones?.[0]?.rate ?? 60)}"></label>
    <label>${t("Dhaka window", "ঢাকায় পৌঁছানোর সময়")}<input name="dhakaWindow" maxlength="40" value="${esc(tpl?.zones?.[0]?.window ?? "1–2 days")}"></label>
    <label>${t("Outside Dhaka rate (BDT)", "ঢাকার বাইরের ভাড়া (টাকা)")}<input name="outsideRate" type="number" min="0" max="10000" required value="${esc(tpl?.zones?.[1]?.rate ?? 120)}"></label>
    <label>${t("Outside Dhaka window", "ঢাকার বাইরে পৌঁছানোর সময়")}<input name="outsideWindow" maxlength="40" value="${esc(tpl?.zones?.[1]?.window ?? "2–4 days")}"></label>
    <label>${t("Free shipping on orders of this amount or more (BDT, 0 = never)", "এই পরিমাণ বা তার বেশি অর্ডারে ফ্রি ডেলিভারি (টাকা, ০ = কখনো নয়)")}<input name="freeOver" type="number" min="0" max="1000000" value="${esc(tpl?.freeOver ?? 0)}"></label>
    <label class="facet-check"><input type="checkbox" name="isDefault" ${tpl?.isDefault ? "checked" : ""}> ${storeLabel("Default template")}</label>
    <button class="solid">${t("Save template", "টেমপ্লেট সংরক্ষণ করুন")}</button></form>`);
  } else if (action === "seller-template-delete") {
    const tpl = read("seller-shipping-templates", []).find((x) => x.id === value);
    if (!tpl) return false;
    confirmDeleteModal(modal, t("Delete shipping template?", "ডেলিভারি টেমপ্লেট মুছবেন?"),
      t(`Delete shipping template <strong>${esc(tpl.name)}</strong>? This cannot be undone.`,
        `ডেলিভারি টেমপ্লেট <strong>${esc(tpl.name)}</strong> মুছবেন? এটি ফেরানো যাবে না।`),
      "seller-template-delete-confirm", value, t("Delete template", "টেমপ্লেট মুছুন"));
  } else if (action === "seller-template-delete-confirm") {
    write("seller-shipping-templates", read("seller-shipping-templates", []).filter((x) => x.id !== value));
    document.querySelector("dialog[open]")?.close();
    notify(t("Template deleted.", "টেমপ্লেট মুছে ফেলা হয়েছে।"));
    paint();
  } else if (action === "seller-campaign-new" || action === "seller-campaign-edit") {
    const c = action === "seller-campaign-edit" ? marketingCampaigns().find((x) => x.id === value) : null;
    modal(c ? storeLabel("Edit campaign") : storeLabel("Create campaign"), `<form class="suite-form" data-form="seller-campaign"><input type="hidden" name="id" value="${esc(c?.id ?? "")}">
    <label>${storeLabel("Campaign name")}<input name="name" required maxlength="80" value="${esc(c?.f0 ?? "")}"></label>
    <label>${storeLabel("Type")}<select name="type">${["Featured listing", "Homepage banner", "Search boost", "Social post"].map((t) => `<option value="${t}" ${t === c?.type ? "selected" : ""}>${storeLabel(t)}</option>`).join("")}</select></label>
    <label>${storeLabel("Audience")}<select name="audience">${["All shoppers", "Department followers", "Past buyers"].map((a) => `<option value="${a}" ${a === c?.audience ? "selected" : ""}>${storeLabel(a)}</option>`).join("")}</select></label>
    <label>${t("Budget (BDT, optional — 0 for no budget)", "বাজেট (টাকা, ঐচ্ছিক — বাজেট না থাকলে ০)")}<input name="budget" type="number" min="0" max="1000000" step="1" required value="${esc(c?.budget ?? 0)}"><small class="muted">${t("Recorded for planning only — Nook does not charge this, so ৳0 is fine.", "শুধু পরিকল্পনার জন্য লেখা হয় — Nook এটি কাটে না, তাই ৳০ দিলেও চলবে।")}</small></label>
    <label>${storeLabel("Start date")}<input name="start" type="date" value="${esc((c?.start ?? "").slice(0, 10))}"></label>
    <label>${storeLabel("End date")}<input name="end" type="date" value="${esc((c?.end ?? "").slice(0, 10))}"></label>
    <label>${storeLabel("Status")}<select name="status">${["Draft", "Active", "Paused", "Ended"].map((s) => `<option value="${s}" ${s === (c?.status ?? "Draft") ? "selected" : ""}>${storeLabel(s)}</option>`).join("")}</select><small class="muted">${t("Only Active + Featured listing + All shoppers, inside its dates, shows the Ad label in this browser only. Saved in this browser only.", "শুধু চালু + ফিচার্ড লিস্টিং + সব ক্রেতা, তারিখের মধ্যে থাকলেই, শুধু এই ব্রাউজারেই Ad লেবেল দেখা যায়। শুধু এই ব্রাউজারেই সংরক্ষিত হয়।")}</small></label>
    <button class="solid">${storeLabel("Save campaign")}</button></form>`);
  } else if (action === "seller-campaign-toggle") {
    const all = marketingCampaigns();
    const i = all.findIndex((x) => x.id === value);
    if (i < 0) return false;
    all[i] = { ...all[i], store: all[i].store ?? activeStoreId(), status: all[i].status === "Active" ? "Paused" : "Active" };
    if (activeStoreId()) write("seller-active-store", activeStoreId());
    saveMarketingCampaigns(all);
    notify(all[i].status === "Active" ? campaignSavedToast(all[i]) : t("Campaign paused — its Ad labels no longer show in this browser.", "ক্যাম্পেইন থামানো হয়েছে — এই ব্রাউজারে এর Ad লেবেল আর দেখা যাবে না।"));
    paint();
  } else if (action === "seller-staff-new" || action === "seller-staff-edit") {
    const r = action === "seller-staff-edit" ? list("staff").find((x) => x.id === value) : null;
    const perms = ["Orders", "Products", "Finances", "Messages", "Settings"];
    modal(r ? storeLabel("Edit team role") : storeLabel("Add team role"), `<p class="muted">${t("Saved in this browser only — this is not a real team member, no invitation is sent, and these permissions are not enforced.", "শুধু এই ব্রাউজারেই সংরক্ষিত হয় — এটি আসল টিম সদস্য নয়, কোনো আমন্ত্রণ পাঠানো হয় না, এবং এই অনুমতিগুলো প্রয়োগ করা হয় না।")}</p><form class="suite-form" data-form="seller-staff"><input type="hidden" name="id" value="${esc(r?.id ?? "")}">
    <label>${storeLabel("Name")}<input name="name" required maxlength="80" value="${esc(r?.f0 ?? "")}"></label>
    <label>${storeLabel("Role")}<input name="role" required maxlength="60" value="${esc(r?.f1 ?? "")}"></label>
    <fieldset><legend>${storeLabel("Permissions")}</legend>${perms.map((p) => `<label class="facet-check"><input type="checkbox" name="perm_${p}" ${(r?.perms ?? []).includes(p) ? "checked" : ""}> ${esc(modalLabel(p))}</label>`).join("")}</fieldset>
    <button class="solid">${t("Save role", "ভূমিকা সংরক্ষণ করুন")}</button></form>`);
  } else if (action === "seller-domain-new") {
    /* Wave 3: custom domains don't exist — never open a form that
       saves a fake "Pending DNS" row (button is disabled in the UI;
       this guards any stale trigger). */
    notify(t("Custom domains aren't available yet — nothing was saved.", "কাস্টম ডোমেইন এখনো উপলব্ধ নয় — কিছুই সংরক্ষণ করা হয়নি।"));
    return true;
  } else if (action === "seller-domain-delete") {
    const d = list("domains").find((x) => x.id === value);
    if (!d) return false;
    confirmDeleteModal(modal, t("Remove domain?", "ডোমেইন সরাবেন?"),
      t(`Remove domain <strong>${esc(d.f0)}</strong>? This cannot be undone.`,
        `ডোমেইন <strong>${esc(d.f0)}</strong> সরাবেন? এটি ফেরানো যাবে না।`),
      "seller-domain-delete-confirm", value, t("Remove domain", "ডোমেইন সরান"));
  } else if (action === "seller-domain-delete-confirm") {
    write("seller-domains", list("domains").filter((d) => d.id !== value));
    document.querySelector("dialog[open]")?.close();
    notify(t("Domain removed.", "ডোমেইন সরিয়ে ফেলা হয়েছে।"));
    paint();
  } else if (action === "seller-payout-edit") {
    /* Loop 6 H2: the payout method + account number are real server
       data (GET/PATCH /seller/store) — editable here, not just at
       registration. Prefilled from the cached store record; the
       submit validates like registration and PATCHes the store. */
    const profile = storeProfile(activeStoreId());
    const method = profile?.payoutMethod ?? "bKash";
    const account = profile?.payoutDetail ?? "";
    modal(storeLabel("Edit payout method"), `<form class="suite-form" data-form="seller-payout-edit">
    <label>${storeLabel("Payout method")}<select name="method">${PAYOUT_METHODS.map((m) => `<option value="${esc(m)}" ${m === method ? "selected" : ""}>${esc(storeLabel(m))}</option>`).join("")}</select></label>
    <label>${storeLabel("Account number")}<input name="account" required maxlength="17" placeholder="01XXXXXXXXX" value="${esc(account)}"></label>
    <p class="muted">${t("Saved to your store on Nook — payouts go here. bKash / Nagad need a BD mobile number (01XXXXXXXXX); Bank transfer needs a 10–17 digit account number.", "আপনার Nook দোকানে সংরক্ষিত — পেআউট এখানেই যাবে। bKash / Nagad-এর জন্য বাংলাদেশি মোবাইল নম্বর (01XXXXXXXXX) লাগবে; ব্যাংক ট্রান্সফারের জন্য ১০–১৭ অঙ্কের অ্যাকাউন্ট নম্বর লাগবে।")}</p><button class="solid">${t("Save payout method", "পেআউট পদ্ধতি সংরক্ষণ করুন")}</button></form>`);
  } else if (action === "seller-payment-new" || action === "seller-payment-edit") {
    const m = action === "seller-payment-edit" ? list("payments").find((x) => x.id === value) : null;
    modal(m ? t("Edit payment method", "পেমেন্ট পদ্ধতি সম্পাদনা করুন") : t("Add payment method", "পেমেন্ট পদ্ধতি যোগ করুন"), `<p class="muted">${t("Saved in this browser only — this doesn't change how buyers pay or how Nook pays you.", "শুধু এই ব্রাউজারেই সংরক্ষিত হয় — এটি ক্রেতাদের পেমেন্ট বা Nook-এর পেমেন্ট বদলায় না।")}</p><form class="suite-form" data-form="seller-payment"><input type="hidden" name="id" value="${esc(m?.id ?? "")}">
    <label>${storeLabel("Payment method")}<input name="method" required maxlength="60" value="${esc(m?.f0 ?? "")}"></label>
    <label>${t("Provider (optional)", "সরবরাহকারী (ঐচ্ছিক)")}<input name="provider" maxlength="80" value="${esc(m?.f1 ?? "")}"></label><button class="solid">${t("Save", "সংরক্ষণ করুন")}</button></form>`);
  } else if (action === "seller-payment-delete") {
    const m = list("payments").find((x) => x.id === value);
    if (!m) return false;
    confirmDeleteModal(modal, t("Delete payment method?", "পেমেন্টের মাধ্যম মুছবেন?"),
      t(`Delete payment method <strong>${esc(m.f0)}</strong>? This cannot be undone.`,
        `পেমেন্টের মাধ্যম <strong>${esc(m.f0)}</strong> মুছবেন? এটি ফেরানো যাবে না।`),
      "seller-payment-delete-confirm", value, t("Delete payment method", "পেমেন্টের মাধ্যম মুছুন"));
  } else if (action === "seller-payment-delete-confirm") {
    /* Loop 6 H2: payment-method rows had no Delete — these rows are
       browser-local extras (see seller-payment submit), so removing
       one only clears this device's copy, never the server payout. */
    write("seller-payments", list("payments").filter((x) => x.id !== value));
    document.querySelector("dialog[open]")?.close();
    notify(t("Payment method removed.", "পেমেন্টের মাধ্যম সরিয়ে ফেলা হয়েছে।"));
    paint();
  } else if (action === "seller-notification-read") {
    /* L42 FE-3: the mark-read POST + navigation live in
       window.nookNotifRead (inline onclick on the row) so the POST
       cannot race/lose to navigation; this branch only clears the
       unread styling optimistically — no second POST. */
    const noteEl = document.querySelector(`a.seller-note[data-value="${CSS.escape(String(value))}"]`);
    if (noteEl) { noteEl.classList.remove("unread"); noteEl.querySelector(".seller-nav-dot")?.remove(); }
  } else if (action === "seller-notifications-more") {
    /* Loop 20 P3: page through the feed so notifications past the
       first 100 are reachable (see loadMoreNotifications). */
    void loadMoreNotifications();
  } else if (action === "seller-mark-all-read") {
    /* Loop 3 W3: POST /api/v1/notifications/read-all (was localStorage-only). */
    void runSellerMutation(() => 
      api(`/api/v1/notifications/read-all`, { method: "POST", auth: true })
        .then(() => { lastFetch["tab:notifications"] = 0; return refreshSellerTab("notifications"); }),
      { notify, paint }, t("All notifications marked read.", "সব বিজ্ঞপ্তি পড়া হয়েছে বলে চিহ্নিত করা হয়েছে।"));
  } else if (action === "seller-attach-note") {
    /* No photo-attachment support exists for seller messages — don't fake
       a message that was never sent. */
    notify(t("Photo attachments aren't supported for seller messages yet.", "বিক্রেতার বার্তায় ছবি যোগ করা এখনো সমর্থিত নয়।"));
    return true;
  } else if (action === "seller-customer-notes") {
    const c = read("seller-customers", []).find((x) => x.name === value);
    modal(storeLabel("Notes") + " — " + value, `<p class="muted">${t("Saved in this browser only — buyers don't see these notes.", "শুধু এই ব্রাউজারেই সংরক্ষিত হয় — ক্রেতারা এই নোট দেখেন না।")}</p><form class="suite-form" data-form="seller-customer-notes"><input type="hidden" name="name" value="${esc(value)}"><label>${storeLabel("Notes")}<textarea name="notes" rows="3" maxlength="300">${esc(c?.notes ?? "")}</textarea></label><button class="solid">${t("Save notes", "নোট সংরক্ষণ করুন")}</button></form>`);
  } else return false;
  return true;
}

/* FX1 (D08-M3): inline field errors for the register flow. Validation
   failures used to surface only as a 2.4 s toast — no trace of WHICH
   field failed. This marks the field (red border + aria-invalid + an
   error line under its label), focuses/scrolls to it, and returns
   false for the submit handler. The toast stays as a summary.
   Council L1: registerFieldErrors marks ALL failing fields at once
   (the old single-error helper just delegates to it) — an empty
   step-1 submit used to report only "Enter your full name." and made
   the seller submit-fix-submit for every field. Messages go through
   storeLabel() here, so the inline line AND the toast are Bangla in
   BN mode (the old code passed raw English to both — E06 P3 / E11
   P1-2). Call sites wrap strings the BN dictionary lacks in t(). */
function clearRegisterFieldErrors() {
  document.querySelectorAll('.seller-register form[data-form="seller-register"] .field-error').forEach((el) => el.remove());
  document.querySelectorAll('.seller-register form[data-form="seller-register"] [aria-invalid="true"]').forEach((el) => {
    el.removeAttribute("aria-invalid"); el.style.borderColor = "";
    /* Loop 52 FE-3 (#21): drop only our error token, keep any other
       describedby the field legitimately carries. */
    const keep = (el.getAttribute("aria-describedby") || "").split(/\s+/).filter((id) => id && !/^seller-register-.+-error$/.test(id));
    if (keep.length) el.setAttribute("aria-describedby", keep.join(" ")); else el.removeAttribute("aria-describedby");
  });
}
function registerFieldErrors(entries, notify) {
  renderRegisterFieldErrors(entries, true);
  /* Council L1: inline errors are DOM-only, so a repaint (catalogue
     landing, departments merge) rebuilds the form and wipes them —
     an empty-submit error could vanish a second after it appeared.
     Remember the entries per step; sellerRegisterPage() re-applies
     them after every repaint of the same step (no focus, no toast on
     re-apply). Cleared on the next successful validation. */
  const form = document.querySelector('.seller-register form[data-form="seller-register"]');
  const step = Number(form?.querySelector('input[name="step"]')?.value || 0);
  registerErrorsPending = step ? { step, entries } : null;
  if (entries.length) notify(storeLabel(entries[0][1]));
  return false;
}
/* Council L1: the shared renderer. focus=true only on the submit that
   reported the errors (scroll + focus the first field, once); a
   repaint re-apply passes false so typing is never interrupted. */
let registerErrorsPending = null;
function renderRegisterFieldErrors(entries, focus) {
  clearRegisterFieldErrors();
  const form = document.querySelector('.seller-register form[data-form="seller-register"]');
  let firstField = null;
  for (const [fieldName, message] of entries) {
    const text = storeLabel(message);
    const field = form?.querySelector(`[name="${fieldName}"]`);
    if (field) {
      field.setAttribute("aria-invalid", "true");
      field.style.borderColor = "#B3261E";
      const err = document.createElement("p");
      err.className = "field-error";
      /* Loop 52 FE-3 (#21, E6 P3-2): aria-invalid with no
         aria-describedby — the BN error text existed as an alert but
         was not associated with its field. Give it a stable id and
         point the field at it (contact-form model). */
      err.id = `seller-register-${fieldName}-error`;
      const describedBy = (field.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
      if (!describedBy.includes(err.id)) field.setAttribute("aria-describedby", [...describedBy, err.id].join(" "));
      err.setAttribute("role", "alert");
      err.style.cssText = "color:#B3261E;margin:4px 0 0;font-size:13px";
      err.textContent = text;
      const anchor = field.closest("label") ?? field.parentElement ?? field;
      anchor.after(err);
      if (!firstField) firstField = field;
    }
  }
  if (focus && firstField) {
    firstField.scrollIntoView({ block: "center" });
    firstField.focus({ preventScroll: true });
  }
}
function reapplyRegisterFieldErrors() {
  if (!registerErrorsPending) return;
  renderRegisterFieldErrors(registerErrorsPending.entries, false);
}
function registerFieldError(fieldName, message, notify) {
  return registerFieldErrors([[fieldName, message]], notify);
}
/* FX1 (W12-04): "Open my store" in-flight flag — sellerSubmit returns
   before its POST settles, so the document-submit guard in suite.js
   cannot cover it. */
let registerBusy = false;
/* Seller-support in-flight flag — sellerSubmit returns before its
   POST settles, so suite.js's submit guard cannot cover it. */
let sellerSupportBusy = false;

/* ---------- submissions ---------- */
export function sellerSubmit(type, data, { paint, notify, modal, form }) {
  if (type === "seller-register") {
    const step = Number(data.step || 1);
    const draft = { ...read("seller-register-draft", {}), ...data };
    for (const k of ["phone", "payoutMobile", "accountNumber"]) if (draft[k]) draft[k] = asciiDigits(draft[k]).trim();
    delete draft.step;
    /* Tag picker (step 2, 2026-12-06): only SELECTED categories submit a
       hidden catplan_<key>="on", so a removed chip's key would otherwise
       keep a stale "on" from an earlier draft visit — normalise every
       catplan key from this step's submission. Same class of bug as
       firstCoupon/choiceOn at step 5. Runs before the Back branch too,
       so Back also persists a removal. Only on step 2: other steps'
       forms carry no catplan fields at all. */
    if (step === 2) for (const [k] of departments) draft["catplan_" + k] = data["catplan_" + k] === "on" ? "on" : "";
    /* Back navigation (F4-06): save the current step's fields to the draft
       first, then go back — validation is skipped for this intent. */
    if (data.intent === "back") {
      delete draft.intent;
      registerErrorsPending = null; /* leaving the step clears its errors */
      writeRegisterDraft(draft);
      if (step > 1) location.href = url("seller-register", { step: step - 1 });
      return true;
    }
    if (step === 1) {
      /* Council L1: collect EVERY failing field and report them all at
         once (inline under each field, first one focused, toast = the
         first). The old fail-fast chain returned after the first miss,
         so an empty submit reported only the name and hid the email /
         phone / password errors until the next submits. Strings the BN
         dictionary lacks are wrapped in t() (see HANDOFFS.md for
         S-FE-5); registerFieldErrors routes everything through
         storeLabel() for the inline line and the toast. */
      const errs = [];
      /* Loop 49 FE-3 (E4 P3-7): 1-char name advanced — floor of 3,
         matching product/store names. */
      if (!draft.name?.trim()) errs.push(["name", t("Enter your full name.", "আপনার পুরো নাম লিখুন।")]);
      else if (draft.name.trim().length < 3) errs.push(["name", t("Your full name must be at least 3 characters.", "আপনার পুরো নাম কমপক্ষে ৩ অক্ষরের হতে হবে।")]);
      if (!/^\S+@\S+\.\S+$/.test(draft.email || "")) errs.push(["email", t("Enter a valid email address.", "একটি বৈধ ইমেইল ঠিকানা লিখুন।")]);
      if (!BD_PHONE.test(draft.phone || "")) errs.push(["phone", t("Enter a Bangladeshi mobile number, e.g. 01712345678.", "বাংলাদেশি মোবাইল নম্বর লিখুন, যেমন ০১৭১২৩৪৫৬৭৮।")]);
      if ((draft.password || "").length < 8) errs.push(["password", t("Your password needs at least 8 characters.", "পাসওয়ার্ডে কমপক্ষে ৮টি অক্ষর থাকতে হবে।")]);
      /* Loop 53 FE-3 (#11): 8 spaces passed length-only check. */
      else if (!(draft.password || "").trim()) errs.push(["password", t("Password cannot be only spaces — use letters, numbers or symbols.", "পাসওয়ার্ড শুধু ফাঁকা জায়গা (স্পেস) হতে পারবে না — অক্ষর, সংখ্যা বা চিহ্ন ব্যবহার করুন।")]);
      /* L2-FE4: empty confirm got no standalone "required" error —
         both-empty counted as equal, so only the mismatch fired. */
      if (!(draft.passwordConfirm || "").trim()) {
        errs.push(["passwordConfirm", t("Confirm your password.", "আপনার পাসওয়ার্ড নিশ্চিত করুন।")]);
      } else if (draft.password !== draft.passwordConfirm) {
        errs.push(["passwordConfirm", t("The two passwords do not match — type the same password twice.", "দুটি পাসওয়ার্ড মিলছে না — একই পাসওয়ার্ড দুবার লিখুন।")]);
      }
      if (!draft.country) {
        errs.push(["country", t("Choose your country — it cannot be changed after registration.", "আপনার দেশ বেছে নিন — নিবন্ধনের পর এটি বদলানো যাবে না।")]);
      }
      if (!citiesForCountry(draft.country).includes(draft.city)) {
        errs.push(["city", t("Choose your city.", "আপনার শহর বেছে নিন।")]);
      }
      if (draft.sellerType === "Business") {
        if (!(draft.companyName || "").trim()) errs.push(["companyName", storeLabel("Business sellers: add your company name and tax number.")]);
        if (!(draft.taxNumber || "").trim()) errs.push(["taxNumber", storeLabel("Business sellers: add your company name and tax number.")]);
      }
      if (errs.length) return registerFieldErrors(errs, notify);
    } else if (step === 2) {
      if (!["Nook Direct Store", "Marketplace Store"].includes(draft.storeType)) {
        return registerFieldError("storeType", t("Choose a store type.", "দোকানের ধরন বেছে নিন।"), notify);
      }
    } else if (step === 3) {
      if (data.agreed !== "on") {
        return registerFieldError("agreed", t("Please agree to the Seller Terms to continue.", "এগিয়ে যেতে Nook-এর বিক্রেতার শর্তাবলীতে সম্মত হোন।"), notify);
      }
      draft.agreed = true;
    } else if (step === 4) {
      const name = (draft.storeName || "").trim();
      const typedSlug = (draft.slug || "").trim().toLowerCase();
      /* Slug derived from the name itself — empty for a non-Latin name. */
      const nameSlug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
      const taken = [...baseStores.map((s) => s.name.toLowerCase()), ...registeredStores().map((s) => s.name.toLowerCase())];
      if (name.length < 3 || name.length > 40) { return registerFieldError("storeName", storeLabel("Store name must be 3–40 characters."), notify); }
      if (taken.includes(name.toLowerCase())) { return registerFieldError("storeName", t("That store name is already taken.", "এই দোকানের নামটি ইতিমধ্যে নেওয়া হয়েছে।"), notify); }
      let slug;
      if (typedSlug) {
        slug = typedSlug;
        if (!SLUG_RE.test(slug)) { return registerFieldError("slug", t("Store slug may only use lowercase letters, numbers and hyphens.", "দোকানের স্লাগে শুধু ছোট হাতের অক্ষর, সংখ্যা ও হাইফেন ব্যবহার করা যাবে।"), notify); }
        if (slugIsTaken(slug)) { return registerFieldError("slug", t("That store URL is already taken — try a different store name or slug.", "এই দোকানের URL-টি ইতিমধ্যে নেওয়া হয়েছে — অন্য দোকানের নাম বা স্লাগ চেষ্টা করুন।"), notify); }
      } else if (nameSlug) {
        slug = nameSlug;
        if (slugIsTaken(slug)) { return registerFieldError("slug", t("That store URL is already taken — try a different store name or slug.", "এই দোকানের URL-টি ইতিমধ্যে নেওয়া হয়েছে — অন্য দোকানের নাম বা স্লাগ চেষ্টা করুন।"), notify); }
      } else {
        /* Non-Latin name (F4-08): generate a unique slug and surface it
           for editing — stay on step 4 once so the seller sees it. */
        slug = draft.slugAutoShown && draft.slug ? draft.slug.toLowerCase() : slugify(name);
        if (!draft.slugAutoShown) {
          draft.slug = slug;
          draft.slugAutoShown = true;
          writeRegisterDraft(draft);
          notify(t(`Your store name has no Latin letters, so we generated the URL slug “${slug}” — edit it below if you like, then continue.`, `আপনার দোকানের নামে লাতিন অক্ষর নেই, তাই URL স্লাগ “${slug}” তৈরি করা হয়েছে — চাইলে নিচে বদলে নিন, তারপর এগিয়ে যান।`));
          location.href = url("seller-register", { step: 4 });
          return true;
        }
        if (slugIsTaken(slug)) { notify(t("That store URL is already taken — try a different store name or slug.", "এই দোকানের URL-টি ইতিমধ্যে নেওয়া হয়েছে — অন্য দোকানের নাম বা স্লাগ চেষ্টা করুন।")); return false; }
      }
      if (!citiesForCountry(draft.country).includes(draft.city)) { return registerFieldError("city", storeLabel("Choose a city."), notify); }
      draft.storeName = name;
      draft.slug = slug;
      draft.slugAutoShown = false;
      draft.description = (draft.description || "").slice(0, 200);
    } else if (step === 5) {
      /* Guard against deep-linking straight to step 5: the store must not be
         created from an empty draft (steps 1–4 validate on their own pages).
         2026-12-09: check per step and send the seller to the EXACT
         incomplete step/field instead of a generic toast. Password is
         checked separately below: it is never persisted in the draft
         (security) and step navigation reloads the page, so step 5
         re-asks for it inline — requiring it from the draft here made
         "Open my store" fail for every seller who filled steps 1–4. */
      const incomplete = [
        [1, "name", (draft.name?.trim() ?? "").length >= 3, t("Step 1 is incomplete — enter your full name (at least 3 characters).", "ধাপ ১ অসম্পূর্ণ — আপনার পুরো নাম লিখুন (কমপক্ষে ৩ অক্ষর)।")],
        [1, "email", /^\S+@\S+\.\S+$/.test(draft.email || ""), t("Step 1 is incomplete — enter a valid email address.", "ধাপ ১ অসম্পূর্ণ — একটি বৈধ ইমেইল ঠিকানা লিখুন।")],
        [1, "phone", BD_PHONE.test(draft.phone || ""), t("Step 1 is incomplete — enter a Bangladeshi mobile number.", "ধাপ ১ অসম্পূর্ণ — বাংলাদেশি মোবাইল নম্বর লিখুন।")],
        [2, "storeType", ["Nook Direct Store", "Marketplace Store"].includes(draft.storeType), t("Step 2 is incomplete — choose a store type.", "ধাপ ২ অসম্পূর্ণ — দোকানের ধরন বেছে নিন।")],
        [3, "agreed", draft.agreed === true, t("Step 3 is incomplete — agree to the Seller Terms.", "ধাপ ৩ অসম্পূর্ণ — বিক্রেতার শর্তাবলীতে সম্মত হোন।")],
        [4, "storeName", Boolean((draft.storeName || "").trim()), t("Step 4 is incomplete — enter your store name.", "ধাপ ৪ অসম্পূর্ণ — আপনার দোকানের নাম লিখুন।")],
        [4, "slug", SLUG_RE.test(draft.slug || "") && !slugIsTaken(draft.slug), slugIsTaken(draft.slug) ? t("That store URL is already taken — try a different store name or slug.", "এই দোকানের URL-টি ইতিমধ্যে নেওয়া হয়েছে — অন্য দোকানের নাম বা স্লাগ চেষ্টা করুন।") : t("Step 4 is incomplete — check your store URL slug.", "ধাপ ৪ অসম্পূর্ণ — দোকানের URL স্লাগ যাচাই করুন।")],
      ].find(([, , ok]) => !ok);
      if (incomplete) {
        const [gotoStep, field, , message] = incomplete;
        writeRegisterDraft(draft);
        write("seller-register-focus-field", field);
        notify(message);
        location.href = url("seller-register", { step: gotoStep });
        return false;
      }
      if ((draft.password || "").length < 8) {
        return registerFieldError("password", t("Re-enter your account password (at least 8 characters) to open your store.", "দোকান খুলতে আপনার অ্যাকাউন্টের পাসওয়ার্ড আবার দিন (কমপক্ষে ৮টি অক্ষর)।"), notify);
      }
      if (!(draft.password || "").trim()) {
        return registerFieldError("password", t("Password cannot be only spaces — use letters, numbers or symbols.", "পাসওয়ার্ড শুধু ফাঁকা জায়গা (স্পেস) হতে পারবে না — অক্ষর, সংখ্যা বা চিহ্ন ব্যবহার করুন।"), notify);
      }
      /* Unchecked boxes are absent from the submission, so a stale "on" from
         an earlier draft visit would otherwise survive. */
      draft.firstCoupon = data.firstCoupon === "on";
      draft.choiceOn = data.choiceOn === "on";
      /* Allow-list the payout method before the branch (F4-09): a tampered
         draft could otherwise store an unsupported method verbatim. */
      draft.payoutMethod = draft.payoutMethod || "bKash";
      if (!PAYOUT_METHODS.includes(draft.payoutMethod)) {
        return registerFieldError("payoutMethod", t("Choose a payout method: bKash, Nagad or Bank transfer.", "পেআউটের মাধ্যম বেছে নিন: bKash, Nagad বা ব্যাংক ট্রান্সফার।"), notify);
      }
      if (draft.payoutMethod === "Bank transfer") {
        if (!draft.bankName?.trim()) return registerFieldError("bankName", t("Bank payout needs a bank name.", "ব্যাংক পেআউটের জন্য ব্যাংকের নাম লিখুন।"), notify);
        if (!draft.accountName?.trim()) return registerFieldError("accountName", t("Bank payout needs an account name.", "ব্যাংক পেআউটের জন্য অ্যাকাউন্টের নাম লিখুন।"), notify);
        if (!/^\d{10,17}$/.test(draft.accountNumber || "")) return registerFieldError("accountNumber", t("Bank payout needs a 10–17 digit account number.", "ব্যাংক পেআউটের জন্য ১০–১৭ সংখ্যার অ্যাকাউন্ট নম্বর লিখুন।"), notify);
        draft.payoutDetail = draft.bankName + " · " + draft.accountNumber;
      } else {
        if (!BD_PHONE.test(draft.payoutMobile || "")) {
          return registerFieldError("payoutMobile", t("Enter a valid BD mobile number for ", "পেআউটের জন্য সঠিক বাংলাদেশি মোবাইল নম্বর লিখুন: ") + (draft.payoutMethod || "bKash") + ".", notify);
        }
        draft.payoutDetail = draft.payoutMobile;
      }
      /* No count limit on enrolment (user decision 2026-12-06): send every
         selected category — the backend accepts any number. */
      const categories = departments.map(([k]) => k).filter((k) => draft["catplan_" + k] === "on");
      const payload = {
        account: { name: draft.name.trim(), email: draft.email.trim().toLowerCase(), password: draft.password, phone: draft.phone },
        store_type: draft.storeType === "Nook Direct Store" ? "direct" : "marketplace",
        agreement_accepted: true,
        store: { name: draft.storeName.trim(), slug: draft.slug, description: (draft.description || "").trim() || undefined, phone: draft.phone, address: draft.city },
        payout: { method: draft.payoutMethod, account: draft.payoutMethod === "Bank transfer" ? draft.accountNumber : draft.payoutMobile },
        /* Steps 1–2 profile fields (migration 011) — these were collected
           in steps 1–2 but silently dropped from the payload before this
           fix. All optional server-side; send only what was given. */
        ...(draft.country ? { country: draft.country } : {}),
        ...(draft.sellerType ? { seller_type: draft.sellerType } : {}),
        ...(draft.companyName?.trim() ? { company_name: draft.companyName.trim() } : {}),
        ...(draft.companyAddress?.trim() ? { company_address: draft.companyAddress.trim() } : {}),
        ...(draft.taxNumber?.trim() ? { tax_number: draft.taxNumber.trim() } : {}),
        ...(draft.repName?.trim() ? { rep_name: draft.repName.trim() } : {}),
        ...(draft.repId?.trim() ? { rep_id: draft.repId.trim() } : {}),
        ...(draft.brandAuth === "on" ? { brand_auth: true } : draft.brandAuth === true ? { brand_auth: true } : {}),
        ...(draft.brandType ? { brand_type: draft.brandType } : {}),
        ...(categories.length ? { categories } : {}),
      };
      /* Real registration: the server validates steps 1–5, creates the
         user + store (active immediately, no approval flow) and returns
         {user, store, token}. Errors (incl. the neutral 409 for a taken
         email/slug) surface honestly via notify. */
      /* FX1 (W12-04): double-click guard — sellerSubmit returns before
         this POST settles, so the document-submit guard in suite.js
         cannot cover "Open my store". Without this flag the second
         POST 409s and shows "email already exists" for the account
         that just registered. The submit button is disabled too. */
      if (registerBusy) { notify(t("Your store is already being created — please wait.", "আপনার দোকান ইতিমধ্যে তৈরি হচ্ছে — অনুগ্রহ করে অপেক্ষা করুন।")); return false; }
      registerBusy = true;
      registerErrorsPending = null; /* step-5 validation passed */
      const submitBtn = document.querySelector('.seller-register form[data-form="seller-register"] button.solid');
      if (submitBtn) submitBtn.disabled = true;
      const doRegister = (async () => {
        const res = await api("/api/v1/seller/register", { method: "POST", body: payload, auth: false });
        setToken(res.token);
        meRole = res.user?.role ?? "seller";
        saveApiCache({ me: res.user ? { id: res.user.id, email: res.user.email, name: res.user.name, role: res.user.role } : null, store: res.store ?? null });
        /* Local mirrors for storefront readers — the API store is the source
           of truth; these just keep the storefront working. */
        const store = {
          id: res.store?.id ?? draft.slug, name: draft.storeName, slug: draft.slug, city: draft.city + ", " + (draft.country ?? "Bangladesh"),
          focus: departmentMap[draft.department]?.name ?? "General", categories: [draft.department],
          since: String(new Date().getFullYear()), reply: "Within 6 hours",
          initial: storeInitials(draft.storeName), type: draft.storeType,
          payoutMethod: draft.payoutMethod, payoutDetail: draft.payoutDetail,
          email: draft.email, phone: draft.phone,
        };
        write("seller-profile", { name: draft.name, email: draft.email, phone: draft.phone, type: draft.sellerType, storeType: draft.storeType, storeName: draft.storeName, slug: draft.slug, department: draft.department, city: draft.city, description: draft.description, payoutMethod: draft.payoutMethod, payoutDetail: draft.payoutDetail, agreed: true, choiceOn: draft.choiceOn === true, createdAt: new Date().toISOString() });
        write("seller-registered-stores", [...registeredStores(), store]);
        write("seller-active-store", store.id);
        write("seller-register-draft", {});
        clearDraftToken(draft.email);
        write("seller-welcome", true);
        if (draft.firstCoupon) {
          const expiry = new Date(Date.now() + 30 * 86400_000).toISOString();
          try {
            await api(`${SELLER_API}/coupons`, { method: "POST", body: { code: "WELCOME10", kind: "percent", percent: 10, off: 0, min_spend: 1000, max_discount: 0, expires_at: expiry, scope: "store" }, auth: true });
          } catch { /* first coupon is best-effort — registration already succeeded */ }
        }
        /* Registration succeeded — go to step 6 (Verification / KYC).
           The store is open; KYC uploads happen there per file. */
        location.href = url("seller-register", { step: 6 });
        return t("Welcome to Nook — your store is open. Now verify it (step 6).", "Nook-এ স্বাগতম — আপনার দোকান খুলে গেছে। এখন যাচাই করুন (ধাপ ৬)।");
      })();
      doRegister.then(
        () => { registerBusy = false; },
        () => { registerBusy = false; if (submitBtn) submitBtn.disabled = false; },
      );
      doRegister.catch((err) => {
        /* Loop 21 P0: a 409 means the email (or, far less likely after
           the client-side slug check, the store URL) is already
           registered — and there is no buyer→seller conversion
           endpoint, so the store cannot be opened on that account.
           A bare toast left the seller stranded; show a dialog with
           the two real ways forward instead. */
        if (apiErrStatus(err) === 409) {
          /* FX1: a 409 AFTER a success looks identical to a taken
             email — but if the first attempt already created the
             store, this browser now holds its token and a store
             exists. Check that first instead of telling a fresh
             seller their email is taken. */
          void (async () => {
            try {
              const store = await api(`${SELLER_API}/store`, { auth: true });
              if (store?.id || store?.slug) {
                location.href = url("seller-register", { step: 6 });
                return;
              }
            } catch { /* genuinely taken — fall through to the dialog */ }
            modal(storeLabel("An account with this email already exists"), `<p><strong>${esc(draft.email)}</strong> ${storeLabel("is already registered on Nook. Opening a store creates a new account, so it needs an email that isn’t registered yet — an existing buyer account can’t be turned into a seller account.")}</p><p class="muted">${storeLabel("Sign in to use the existing account, or go back and register with a different email.")}</p><div class="pdp-shortcuts"><button class="solid" type="button" data-do="seller-register-conflict-signin" data-value="${esc(draft.email)}">${storeLabel("Sign in instead")}</button><button class="quiet" type="button" data-do="seller-register-conflict-new-email" data-value="${esc(draft.email)}">${storeLabel("Use a different email")}</button></div>`);
          })();
          return;
        }
        notify(apiErrMessage(err));
      });
      return false;
    } else if (step === 6) {
      /* Step 6 — Verification (KYC). No registration call: the account
         already exists and uploads happen per-file on selection. Deep-link
         guard: step 6 requires a completed registration (stored token). */
      registerErrorsPending = null;
      if (!getToken()) {
        notify(storeLabel("Complete steps 1–5 first — your store is created there, then you verify it here."));
        location.href = url("seller-register", { step: 1 });
        return true;
      }
      lastFetch.kyc = 0;
      void refreshKyc();
      location.href = url("seller", { tab: "verification" });
      return true;
    }
    /* Council L1: validation passed for steps 1–4 — any errors pending
       from an earlier failed submit of this step are stale. */
    registerErrorsPending = null;
    writeRegisterDraft(draft);
    /* Council L1 F10: await the draft save AND its round-trip
       confirmation BEFORE navigating. The old code navigated in
       .finally() — a lost save response advanced blindly and orphaned
       the server draft (every later save 404'd). A transiently failed
       save now stays on this step with a retry message; a provably
       orphaned save advances in local-only mode (see the lost branch
       below) instead of stranding the seller. The local draft is
       already written above, so nothing typed is lost. Returns false
       so the suite.js submit handler does not close/notify on top. */
    saveRegisterDraft(step, draft.email, draft).then((res) => {
      if (res?.ok) {
        if (step === 2) catpickQuery = "";
        if (step < 6) location.href = url("seller-register", { step: step + 1 });
        return;
      }
      if (res?.lost) {
        /* Orphaned (the server row exists under a token this browser
           can never learn) — NOT a reason to strand the seller on
           this step: the local draft holds every answer and the step-5
           registration POST needs no draft token, so the wizard
           continues in local-only mode. The soft banner (already
           showing via markRegisterDraftLost) says so and offers a
           re-sync; say it once here too. */
        notify(t("Nook couldn't sync your saved draft — your answers are safe in this browser, and you can finish registration here.", "Nook আপনার সংরক্ষিত খসড়া সিঙ্ক করতে পারেনি — আপনার উত্তরগুলো এই ব্রাউজারে নিরাপদে আছে, আর আপনি এখানেই নিবন্ধন শেষ করতে পারবেন।"));
        if (step < 6) location.href = url("seller-register", { step: step + 1 });
        return;
      }
      /* Transient failure (save response lost / unconfirmed / rate
         limited): the local draft above already holds every answer
         and the step-5 registration POST needs no draft token, so
         blocking the wizard here only strands the seller in a retry
         loop (2026-12-08). Advance in local-only mode like the
         orphaned branch; the soft banner offers a re-sync, and the
         next step's save retries the sync anyway. */
      if (res?.reason === "no-email") {
        notify(t("Add your email in step 1 first — the draft can't be saved without it.", "প্রথমে ধাপ ১-এ আপনার ইমেইল দিন — ইমেইল ছাড়া খসড়া সংরক্ষণ করা যাবে না।"));
      } else {
        markRegisterDraftLost();
        notify(t("Nook couldn't sync your saved draft — your answers are safe in this browser, and you can finish registration here.", "Nook আপনার সংরক্ষিত খসড়া সিঙ্ক করতে পারেনি — আপনার উত্তরগুলো এই ব্রাউজারে নিরাপদে আছে, আর আপনি এখানেই নিবন্ধন শেষ করতে পারবেন।"));
        if (step < 6) location.href = url("seller-register", { step: step + 1 });
      }
    });
    return false;
  } else if (type === "seller-quote") {
    /* No quote-offer endpoint exists in the seller API — don't pretend the
       offer was sent. */
    notify(t("Quote offers aren't available yet — this offer was not sent.", "কোট অফার এখনো পাওয়া যাচ্ছে না — এই অফারটি পাঠানো হয়নি।"));
    return false;
  } else if (type === "seller-return") {
    const entries = read("seller-returns", []);
    const idx = entries.findIndex((entry) => entry.order === data.order);
    if (idx >= 0) {
      if (!returnTransitions[returnStatus(entries[idx])]?.includes(data.status)) return false;
      entries[idx] = { ...entries[idx], status: data.status, refund: Number(data.refund) || entries[idx].refund, reason: data.reason || entries[idx].reason, note: data.note?.trim() || entries[idx].note };
      write("seller-returns", entries);
    } else {
      const local = read("returns", []);
      const li = local.findIndex((entry) => entry.order === data.order);
      if (li < 0 || !returnTransitions[returnStatus(local[li])]?.includes(data.status)) return false;
      local[li] = { ...local[li], status: data.status, refund: Number(data.refund) || local[li].refund, note: data.note?.trim() || local[li].note };
      write("returns", local);
    }
  } else if (type === "seller-dispute-reply") {
    if (!data.text?.trim()) return false;
    const save = () => (async () => {
      await api(`${SELLER_API}/disputes/${encodeURIComponent(data.id)}/reply`, { method: "POST", body: { message: data.text.trim() }, auth: true });
      lastFetch["tab:returns"] = 0;
      await refreshSellerTab("returns");
      /* Loop 14 (L14-B P3): keep the dispute modal open and re-render
         it with the fresh thread, so the seller sees their reply
         without re-opening the dispute. The cached thread is dropped
         so the re-open fetches the just-posted message. */
      delete sellerDisputeThreads[data.id];
      if (modal) sellerEvent("seller-dispute", data.id, { modal, notify, paint });
      return t("Reply sent.", "উত্তর পাঠানো হয়েছে।");
    })();
    return runSellerMutation(save, { notify, paint }, null, { keepModal: true });
  } else if (type === "seller-dispute-refund") {
    /* FE-2: proposing a partial refund is a COUNTER-OFFER, not a final
       settlement — POST /seller/disputes/:id/counter-offer. The buyer
       accepts or rejects it; "Resolve with refund (final)" below is
       the separate final-settlement action. */
    const amount = Number(data.amount);
    if (!Number.isInteger(amount) || amount < 1 || amount > 1000000) return false;
    const save = () => (async () => {
      await api(`${SELLER_API}/disputes/${encodeURIComponent(data.id)}/counter-offer`, { method: "POST", body: { amount }, auth: true });
      lastFetch["tab:returns"] = 0;
      await refreshSellerTab("returns");
      /* Loop 14 (L14-B P3): same as a reply — keep the dispute modal
         open and re-render it so the seller sees the proposed
         counter-offer without re-opening the dispute. */
      delete sellerDisputeThreads[data.id];
      if (modal) sellerEvent("seller-dispute", data.id, { modal, notify, paint });
      return t(`Partial refund of ${cash(amount)} proposed — the buyer can accept or reject it.`, `${cash(amount)} আংশিক রিফান্ডের প্রস্তাব দেওয়া হয়েছে — ক্রেতা তা গ্রহণ বা প্রত্যাখ্যান করতে পারেন।`);
    })();
    return runSellerMutation(save, { notify, paint }, null, { keepModal: true });
  } else if (type === "seller-dispute-accept") {
    const save = () => (async () => {
      /* No amount: the server defaults the refund to the unrefunded GOODS total (shipping excluded). */
      await api(`${SELLER_API}/disputes/${encodeURIComponent(data.id)}/resolve`, { method: "POST", body: { resolution: "refund" }, auth: true });
      lastFetch["tab:returns"] = 0;
      await refreshSellerTab("returns");
      return t("Dispute accepted — refund issued (goods total, shipping excluded).", "বিরোধ গ্রহণ করা হয়েছে — রিফান্ড দেওয়া হয়েছে (পণ্যের মোট মূল্য, শিপিং ছাড়া)।");
    })();
    return runSellerMutation(save, { notify, paint });
  } else if (type === "seller-dispute-reject") {
    if (!data.reason?.trim()) return false;
    const save = () => (async () => {
      await api(`${SELLER_API}/disputes/${encodeURIComponent(data.id)}/resolve`, { method: "POST", body: { resolution: "reject", note: data.reason.trim() }, auth: true });
      lastFetch["tab:returns"] = 0;
      await refreshSellerTab("returns");
      return t("Dispute rejected.", "বিরোধ প্রত্যাখ্যান করা হয়েছে।");
    })();
    return runSellerMutation(save, { notify, paint });
  } else if (type === "seller-dispute-replace") {
    /* Loop 15 Q3 (L15-B P2-1): the API accepts resolution "replace",
       but the modal offered only refund/reject, so this path was
       unreachable from the UI. No money moves; the item returns to
       inventory server-side, like a refund.
       Loop 18 (L18-B P2): submit-side guard to match the modal gate —
       a disabled button can still be submitted (e.g. Enter key), so
       re-check the cached dispute and refuse while its counter-offer
       is still pending. */
    const d = disputeById(data.id);
    if (d?.counterOfferAmount != null && String(d.counterOfferStatus ?? "").toLowerCase() === "pending") {
      notify(`${storeLabel("A counter-offer of")} ${cash(d.counterOfferAmount)} ${storeLabel("is still pending with the buyer — replacement is available once they accept it, reject it, or it expires.")}`);
      return false;
    }
    const save = () => (async () => {
      await api(`${SELLER_API}/disputes/${encodeURIComponent(data.id)}/resolve`, { method: "POST", body: { resolution: "replace", ...(data.note?.trim() ? { note: data.note.trim() } : {}) }, auth: true });
      lastFetch["tab:returns"] = 0;
      await refreshSellerTab("returns");
      return t("Dispute resolved with a replacement — no refund issued.", "বদলি পণ্য দিয়ে বিরোধ মীমাংসা করা হয়েছে — কোনো রিফান্ড দেওয়া হয়নি।");
    })();
    return runSellerMutation(save, { notify, paint });
  } else if (type === "seller-dispute-resolve") {
    /* The API has no bare "resolve" — a resolution must be refund, replace
       or reject. Point the seller at the real choices. */
    notify(t("Choose how to resolve this dispute: refund, replace, or reject.", "এই বিরোধ কীভাবে মীমাংসা করবেন বেছে নিন: রিফান্ড, বদলি, বা প্রত্যাখ্যান।"));
    return false;
  } else if (type === "seller-record") {
    if (!Object.hasOwn(configurations, data.tab)) return false;
    const { tab, id, ...fields } = data;
    write("seller-" + tab, [{ id: id || recordId("REC"), ...fields }, ...list(tab).filter((x) => x.id !== id)]);
  } else if (type === "seller-product") {
    const previous = sellerListings().find((entry) => entry.id === data.id);
    const name = (data.name || "").trim();
    const price = Number(data.price);
    const original = Number(data.original || 0);
    /* Stock is editable on new AND existing products (the modal used to
       hide the stock field for edits, so stock could never be changed
       there). Units come from the form in both cases now. */
    const units = Number(data.units ?? 0);
    /* The list cache may not hold the product being edited (e.g. opened
       from Diagnosis) — the detail opened for editing is proof enough. */
    const editingKnown = Boolean(previous) || lastProductDetail?.id === data.id;
    if (!name) { notify(t("Enter a product name.", "পণ্যের নাম লিখুন।")); return false; }
    /* L41 FE-3 (E4 P3-5): a 2-char title was accepted. Backend only
       requires non-empty/max-120, so the floor is client-side: 3
       characters, matching the store-name rule. */
    if (name.length < 3) { notify(t("Product name must be at least 3 characters.", "পণ্যের নাম কমপক্ষে ৩ অক্ষরের হতে হবে।")); document.querySelector('.seller-product-form input[name="name"]')?.focus(); return false; }
    if (!Object.hasOwn(departmentMap, data.category)) { notify(t("Choose a department.", "একটি বিভাগ বেছে নিন।")); return false; }
    if (!Number.isInteger(price) || price < 1 || price > 1000000) { notify(t("Enter a price between ৳1 and ৳1,000,000.", "৳১ থেকে ৳১০,০০,০০০-এর মধ্যে একটি দাম লিখুন।")); return false; }
    if (data.id && !editingKnown) { notify(t("That product could not be loaded — reopen it from the Products list and try again.", "ওই পণ্যটি লোড করা যায়নি — পণ্যের তালিকা থেকে আবার খুলে চেষ্টা করুন।")); return false; }
    if (!Number.isInteger(units) || units < 0 || units > 999999) { notify(storeLabel("Available units must be between 0 and 999,999.")); return false; }
    /* Council L40 FE-3 (E4 P3-3): Image URL was pushed raw into
       images[] — javascript:/data:/non-URLs passed. Allowlist only:
       http(s) URLs with a real host, plus Nook's own relative image
       paths (/uploads/ from the upload endpoint, /market-assets/
       catalogue files). Existing images on an edit are untouched. */
    const photoUrl = typeof data.photoUrl === "string" ? data.photoUrl.trim() : "";
    if (photoUrl) {
      const relativeOk = /^\/(uploads|market-assets)\/[^\s\\]+$/.test(photoUrl) && !photoUrl.includes("..");
      let absoluteOk = false;
      try { const u = new URL(photoUrl); absoluteOk = (u.protocol === "http:" || u.protocol === "https:") && u.hostname.includes("."); } catch { absoluteOk = false; }
      if (!relativeOk && !absoluteOk) {
        notify(t("Image URL must be a valid http:// or https:// link — or leave it empty and upload an image instead.", "ছবির URL অবশ্যই সঠিক http:// বা https:// লিঙ্ক হতে হবে — অথবা খালি রেখে ছবি আপলোড করুন।"));
        return false;
      }
    }
    /* L42 FE-3 (E4 P3-1): cross-field validation. Every failure
       notifies EN/BN, focuses the field (switching product tab if
       needed) and returns false BEFORE any write is attempted. */
    const productFail = (msg, field) => {
      notify(msg);
      const el = field ? document.querySelector(`.seller-product-form [name="${field}"]`) : null;
      const panel = el?.closest("[data-ptab-panel]");
      if (panel && panel.style.display === "none") document.querySelector(`[data-ptab-btn="${panel.dataset.ptabPanel}"]`)?.click();
      el?.focus();
      return false;
    };
    if (String(data.original ?? "").trim() !== "" && (!Number.isInteger(original) || original < 0 || (original > 0 && original < price))) {
      return productFail(t(`Compare-at / original price must be at least the price (${cash(price)}) — or clear it for no compare-at price. Nothing was saved.`, `তুলনামূলক / মূল দাম কমপক্ষে দামের (${cash(price)}) সমান হতে হবে — অথবা তুলনামূলক দাম না রাখতে খালি রাখুন। কিছুই সংরক্ষণ হয়নি।`), "original");
    }
    /* Loop 49 FE-3 (E4 P3-2/3): silent drops now block with a named
       toast — compare-at == price, Choice without free shipping,
       duplicate/empty spec rows, external links/HTML in description
       (copy already promises plain text only). */
    if (original > 0 && original === price) {
      return productFail(t(`Compare-at / original price (${cash(original)}) is the same as the price — set it higher than ${cash(price)}, or clear it for no compare-at price. Nothing was saved.`, `তুলনামূলক / মূল দাম (${cash(original)}) দামের সমান — ${cash(price)}-এর চেয়ে বেশি দিন, অথবা তুলনামূলক দাম না রাখতে খালি রাখুন। কিছুই সংরক্ষণ হয়নি।`), "original");
    }
    if (data.choice === "on" && data.freeShipping !== "on") {
      return productFail(t("Nook Choice needs free shipping on — turn on Free shipping, or untick Nook Choice. Nothing was saved.", "Nook Choice-এর জন্য ফ্রি ডেলিভারি চালু থাকতে হবে — ফ্রি ডেলিভারি চালু করুন, অথবা Nook Choice-এর টিক তুলে দিন। কিছুই সংরক্ষণ হয়নি।"), "choice");
    }
    const descText = (data.description || "").trim();
    if (descText && (/(?:https?:\/\/|www\.)\S+/i.test(descText) || /\b[a-z0-9-]+\.(?:com|net|org|bd|io|co|shop|store|xyz|info|biz)(?:\/\S*)?\b/i.test(descText) || /<\/?[a-z][^>]*>/i.test(descText))) {
      return productFail(t("Description is plain text only — remove external links and HTML from the description. Nothing was saved.", "বিবরণ শুধু সাধারণ লেখা — বিবরণ থেকে বাইরের লিঙ্ক ও HTML মুছে দিন। কিছুই সংরক্ষণ হয়নি।"), "description");
    }
    const rawSpecs = [0, 1, 2, 3].map((i) => ({ i, k: (data["skey" + i] || "").trim(), v: (data["sval" + i] || "").trim() }));
    const seenSpecKeys = new Set();
    for (const sp of rawSpecs) {
      if (sp.k && !sp.v) return productFail(t(`Specification “${sp.k}” has no value — add a value or clear the name. Nothing was saved.`, `বৈশিষ্ট্য “${sp.k}”-এর কোনো মান নেই — মান যোগ করুন অথবা নাম মুছে দিন। কিছুই সংরক্ষণ হয়নি।`), "sval" + sp.i);
      if (!sp.k && sp.v) return productFail(t(`Specification value “${sp.v}” has no name — name it (e.g. Color) or clear the value. Nothing was saved.`, `বৈশিষ্ট্যের মান “${sp.v}”-এর কোনো নাম নেই — নাম দিন (যেমন Color) অথবা মান মুছে দিন। কিছুই সংরক্ষণ হয়নি।`), "skey" + sp.i);
      if (sp.k && seenSpecKeys.has(sp.k.toLowerCase())) return productFail(t(`Duplicate specification “${sp.k}” — each specification name can appear once. Nothing was saved.`, `বৈশিষ্ট্য “${sp.k}” একাধিকবার আছে — প্রতিটি বৈশিষ্ট্যের নাম একবারই থাকতে পারে। কিছুই সংরক্ষণ হয়নি।`), "skey" + sp.i);
      if (sp.k) seenSpecKeys.add(sp.k.toLowerCase());
    }
    const rawGroups = [0, 1, 2].map((i) => ({ i, name: (data["vname" + i] || "").trim(), options: (data["vopts" + i] || "").split(",").map((o) => o.trim()).filter(Boolean) }));
    for (const g of rawGroups) {
      if (g.options.length && !g.name) return productFail(t("A variant group has options but no name — name the group (e.g. Size) or clear its options. Nothing was saved.", "একটি ভ্যারিয়েন্ট গ্রুপে অপশন আছে কিন্তু নাম নেই — গ্রুপের নাম দিন (যেমন Size) অথবা অপশন মুছে দিন। কিছুই সংরক্ষণ হয়নি।"), "vname" + g.i);
      if (g.name && !g.options.length) return productFail(t(`Variant group “${g.name}” has no options — add options (e.g. S, M, L) or clear the group name. Nothing was saved.`, `ভ্যারিয়েন্ট গ্রুপ “${g.name}”-এ কোনো অপশন নেই — অপশন যোগ করুন (যেমন S, M, L) অথবা গ্রুপের নাম মুছে দিন। কিছুই সংরক্ষণ হয়নি।`), "vopts" + g.i);
      const seenOpts = new Set();
      for (const o of g.options) {
        if (seenOpts.has(o.toLowerCase())) return productFail(t(`Duplicate option “${o}” in variant group “${g.name}” — each option can appear once. Nothing was saved.`, `ভ্যারিয়েন্ট গ্রুপ “${g.name}”-এ “${o}” অপশনটি একাধিকবার আছে — প্রতিটি অপশন একবারই থাকতে পারে। কিছুই সংরক্ষণ হয়নি।`), "vopts" + g.i);
        seenOpts.add(o.toLowerCase());
      }
    }
    const groupNames = rawGroups.filter((g) => g.name).map((g) => g.name.toLowerCase());
    if (new Set(groupNames).size !== groupNames.length) return productFail(t("Two variant groups have the same name — rename one group. Nothing was saved.", "দুটি ভ্যারিয়েন্ট গ্রুপের নাম একই — একটি গ্রুপের নাম বদলান। কিছুই সংরক্ষণ হয়নি।"), "vname1");
    const variants = rawGroups.filter((v) => v.name && v.options.length);
    if (variants.length > 3) return false;
    for (const v of variants) for (const o of v.options) {
      const deltaRaw = data[`vp_${v.name}:${o}`];
      if (deltaRaw !== "" && deltaRaw != null) {
        const delta = Number(deltaRaw);
        if (!Number.isInteger(delta) || price + delta < 1 || price + delta > 1000000) {
          return productFail(t(`Price change for “${v.name}: ${o}” makes its price ${cash(price + (Number.isInteger(delta) ? delta : 0))} — a variant price must be between ৳1 and ৳1,000,000 (base price ${cash(price)}). Nothing was saved.`, `“${v.name}: ${o}”-এর দামের পরিবর্তনে এর দাম হয় ${cash(price + (Number.isInteger(delta) ? delta : 0))} — ভ্যারিয়েন্টের দাম ৳১ থেকে ৳১০,০০,০০০-এর মধ্যে হতে হবে (মূল দাম ${cash(price)})। কিছুই সংরক্ষণ হয়নি।`), `vp_${v.name}:${o}`);
        }
      }
      const stockRaw = data[`vs_${v.name}:${o}`];
      if (stockRaw !== "" && stockRaw != null && (!Number.isInteger(Number(stockRaw)) || Number(stockRaw) < 0 || Number(stockRaw) > 999999)) {
        return productFail(t(`Stock for “${v.name}: ${o}” must be a whole number between 0 and 999,999. Nothing was saved.`, `“${v.name}: ${o}”-এর মজুত ০ থেকে ৯৯৯,৯৯৯-এর মধ্যে একটি পূর্ণ সংখ্যা হতে হবে। কিছুই সংরক্ষণ হয়নি।`), `vs_${v.name}:${o}`);
      }
    }
    const tierVals = [data.tier0, data.tier1].map((v) => String(v ?? "").trim() === "" ? null : Number(v));
    for (let i = 0; i < 2; i++) {
      if (tierVals[i] != null && (!Number.isInteger(tierVals[i]) || tierVals[i] < 1 || tierVals[i] > price)) {
        return productFail(t(`Tier price (${i === 0 ? "3+" : "5+"} units) must be between ৳1 and the base price ${cash(price)}. Nothing was saved.`, `স্তরের দাম (${i === 0 ? "৩+" : "৫+"} ইউনিট) ৳১ থেকে মূল দাম ${cash(price)}-এর মধ্যে হতে হবে। কিছুই সংরক্ষণ হয়নি।`), "tier" + i);
      }
    }
    if (tierVals[1] != null && tierVals[0] == null) return productFail(t("Set the 3+ units tier price before the 5+ units tier price. Nothing was saved.", "৫+ ইউনিটের স্তরের দামের আগে ৩+ ইউনিটের স্তরের দাম দিন। কিছুই সংরক্ষণ হয়নি।"), "tier0");
    if (tierVals[0] != null && tierVals[1] != null && tierVals[1] > tierVals[0]) {
      return productFail(t(`Tier prices are out of order: 5+ units (${cash(tierVals[1])}) must not cost more per unit than 3+ units (${cash(tierVals[0])}). Nothing was saved.`, `স্তরের দাম ক্রমে নেই: ৫+ ইউনিটের (${cash(tierVals[1])}) প্রতি ইউনিট দাম ৩+ ইউনিটের (${cash(tierVals[0])}) চেয়ে বেশি হতে পারে না। কিছুই সংরক্ষণ হয়নি।`), "tier1");
    }
    const moqVal = String(data.moq ?? "").trim() === "" ? null : Number(data.moq);
    const maxVal = String(data.maxPerShopper ?? "").trim() === "" ? null : Number(data.maxPerShopper);
    if (moqVal != null && (!Number.isInteger(moqVal) || moqVal < 1 || moqVal > 99)) return productFail(t("Minimum order quantity must be between 1 and 99. Nothing was saved.", "সর্বনিম্ন অর্ডারের পরিমাণ ১ থেকে ৯৯-এর মধ্যে হতে হবে। কিছুই সংরক্ষণ হয়নি।"), "moq");
    if (maxVal != null && (!Number.isInteger(maxVal) || maxVal < 1 || maxVal > 99)) return productFail(t("Max per shopper must be between 1 and 99. Nothing was saved.", "প্রতি ক্রেতার সর্বোচ্চ পরিমাণ ১ থেকে ৯৯-এর মধ্যে হতে হবে। কিছুই সংরক্ষণ হয়নি।"), "maxPerShopper");
    if (moqVal != null && maxVal != null && moqVal > maxVal) {
      return productFail(t(`Minimum order quantity (${displayNumber(moqVal)}) is more than max per shopper (${displayNumber(maxVal)}) — no shopper could ever order. Lower the minimum or raise the max. Nothing was saved.`, `সর্বনিম্ন অর্ডারের পরিমাণ (${displayNumber(moqVal)}) প্রতি ক্রেতার সর্বোচ্চের (${displayNumber(maxVal)}) চেয়ে বেশি — কোনো ক্রেতাই অর্ডার করতে পারবেন না। সর্বনিম্ন কমান বা সর্বোচ্চ বাড়ান। কিছুই সংরক্ষণ হয়নি।`), "moq");
    }
    const specs = [0, 1, 2, 3].map((i) => ({ k: (data["skey" + i] || "").trim(), v: (data["sval" + i] || "").trim() })).filter((s) => s.k && s.v);
    /* The modal's subcategory list is built for the department shown at open;
       if the seller switches department afterwards, drop a stale subcategory
       instead of saving it under the wrong department. */
    const subcategory = subsFor(data.category).includes((data.subcategory || "").trim()) ? (data.subcategory || "").trim() : "";
    const sub = subcategory ? subIdFor(data.category, subcategory) : undefined;
    const attributes = specs.length ? Object.fromEntries(specs.map((s) => [s.k, s.v])) : undefined;
    const variantInputs = variants.flatMap((v) => v.options.map((o) => {
      const raw = data[`vs_${v.name}:${o}`];
      const stock = raw === "" || raw == null ? undefined : Number(raw);
      const deltaRaw = data[`vp_${v.name}:${o}`];
      const delta = deltaRaw === "" || deltaRaw == null ? 0 : Number(deltaRaw);
      return { name: `${v.name}: ${o}`, price_delta: Number.isInteger(delta) ? delta : 0, ...(stock !== undefined && Number.isInteger(stock) && stock >= 0 ? { stock } : {}) };
    }));
    /* Fields the seller API has no column for yet (SE-18): kept in this
       browser only under seller-product-extras, never sent as product
       fields. Saved after the product itself saves, once its id is known. */
    const localExtras = {
      skus: Object.fromEntries(Object.keys(data).filter((k) => k.startsWith("vsku_")).map((k) => [k.slice(5), data[k]])),
      variantDims: Object.fromEntries(Object.keys(data).filter((k) => k.startsWith("vw_")).map((k) => [k.slice(3), { weightKg: data[k] || "", dimensions: data["vd_" + k.slice(3)] || "" }]).filter(([, v]) => v.weightKg || v.dimensions)),
      tiers: [Number(data.tier0) || "", Number(data.tier1) || ""],
      moq: data.moq || "", weightKg: data.weightKg || "", dimensions: data.dimensions || "",
      processingDays: data.processingDays || "1",
    };
    const hasLocalExtras = Object.values(localExtras.skus).some(Boolean) || Object.keys(localExtras.variantDims).length > 0 || localExtras.tiers.some(Boolean) || localExtras.moq || localExtras.weightKg || localExtras.dimensions || (localExtras.processingDays && localExtras.processingDays !== "1");
    /* Existing images survive an edit — list rows carry none, so they come
       from the detail opened for editing (lastProductDetail). Images
       ticked "Remove" in the modal are dropped here. */
    const removedImages = Object.keys(data).filter((k) => k.startsWith("rmimg")).map((k) => data[k]).filter(Boolean);
    const images = [...(lastProductDetail?.id === data.id ? (lastProductDetail.images ?? []) : [])].filter((u) => !removedImages.includes(u));
    if (photoUrl && !images.includes(photoUrl)) images.push(photoUrl);
    const freeShipping = data.freeShipping === "on";
    /* Price-increase fix: the backend rejects a price above `original`
       (it defaults `original` to the old price when the field is
       omitted), so an edit that raises the price above the current
       original must send original = new price. Never send an original
       below the new price. */
    const currentOriginal = lastProductDetail?.id === data.id ? (lastProductDetail.original ?? 0) : (previous?.original ?? 0);
    const effectiveOriginal = original > price ? original : (data.id && price > currentOriginal ? price : 0);
    const payload = {
      category: data.category, sub: sub ?? null, name,
      ...(typeof data.brand === "string" && data.brand.trim() ? { brand: data.brand.trim().slice(0, 50) } : {}),
      description: (data.description || "").trim() || undefined,
      price, ...(effectiveOriginal ? { original: effectiveOriginal } : {}),
      ...(data.maxPerShopper !== undefined && data.maxPerShopper !== "" && Number.isInteger(Number(data.maxPerShopper)) && Number(data.maxPerShopper) >= 1 && Number(data.maxPerShopper) <= 99 ? { max_per_shopper: Number(data.maxPerShopper) } : {}),
      ...(units !== undefined ? { stock: units } : {}),
      choice: data.choice === "on" ? freeShipping : false, free_shipping: freeShipping,
      ...(attributes ? { attributes } : {}),
      ...(variantInputs.length ? { variants: variantInputs } : {}),
      ...(images.length ? { images } : {}),
      status: data.published === "yes" ? "active" : "draft",
    };
    /* Publish gate (contract §4.5/§6.1): publishing requires KYC
       approved. When the KYC status is known and not approved, show the
       gate message inline and force the save as draft. When the status is
       unknown (not loaded yet), submit as asked — a backend 403 carries
       the exact gate message verbatim via runSellerMutation's notify. */
    let gateNote = "";
    if (payload.status === "active" && cachedKyc() && !kycApproved()) {
      payload.status = "draft";
      gateNote = t(" Publishing needs approved verification — saved as Draft for now.", " প্রকাশের জন্য অনুমোদিত যাচাই প্রয়োজন — আপাতত খসড়া হিসেবে সংরক্ষণ করা হয়েছে।");
      notify(t(`${KYC_GATE_MESSAGE} — saved as Draft for now. Finish verification from the Verification (KYC) tab.`, "পণ্য প্রকাশের আগে বিক্রেতা যাচাই (KYC) প্রয়োজন — আপাতত খসড়া হিসেবে সংরক্ষণ করা হয়েছে। যাচাই (KYC) ট্যাব থেকে যাচাই শেষ করুন।"));
    }
    /* The file input only arrives here if suite.js's form-data collection
       includes File objects — if it doesn't, no upload is attempted and the
       product still saves with its image URL (see merge note). */
    const file = data.photoFile instanceof File && data.photoFile.size > 0 ? data.photoFile : null;
    const save = () => (async () => {
      let saved;
      if (data.id) saved = await api(`${SELLER_API}/products/${encodeURIComponent(data.id)}`, { method: "PATCH", body: payload, auth: true });
      else saved = await api(`${SELLER_API}/products`, { method: "POST", body: payload, auth: true });
      const productId = saved?.id ?? data.id;
      let uploadNote = "";
      if (file) {
        /* Loop 25: an oversized file can no longer reach the upload — the
           at-selection check clears it — but guard anyway so a failed
           upload never prints a raw API error in the toast. */
        if (file.size > 5 * 1024 * 1024) uploadNote = t(" Image was too large (max 5 MB) — the product was saved without it.", " ছবিটি খুব বড় ছিল (সর্বোচ্চ ৫ MB) — ছবি ছাড়াই পণ্যটি সংরক্ষণ করা হয়েছে।");
        else {
          try { await uploadProductImage(productId, file); uploadNote = t(" Image uploaded.", " ছবি আপলোড হয়েছে।"); }
          catch (err) { uploadNote = /too large|5 ?MB/i.test(err?.message || apiErrMessage(err)) ? t(" Image was too large (max 5 MB) — the product was saved without it.", " ছবিটি খুব বড় ছিল (সর্বোচ্চ ৫ MB) — ছবি ছাড়াই পণ্যটি সংরক্ষণ করা হয়েছে।") : t(" Image upload failed — the product was saved without it.", " ছবি আপলোড ব্যর্থ হয়েছে — ছবি ছাড়াই পণ্যটি সংরক্ষণ করা হয়েছে।"); }
        }
      }
      if (hasLocalExtras) {
        const extras = productExtras();
        extras[productId] = localExtras;
        write("seller-product-extras", extras);
      }
      lastProductDetail = null;
      lastFetch["tab:products"] = 0;
      lastFetch["tab:inventory"] = 0;
      await refreshSellerTab("products");
      return (data.id ? t("Product updated.", "পণ্য হালনাগাদ করা হয়েছে।") : payload.status === "active" ? t("Product saved as active.", "পণ্যটি সক্রিয় হিসেবে সংরক্ষণ করা হয়েছে।") : t("Product saved as draft.", "পণ্যটি খসড়া হিসেবে সংরক্ষণ করা হয়েছে।")) + gateNote + uploadNote;
    })();
    return runSellerMutation(save, { notify, paint });
  } else if (type === "seller-coupon-delete-confirm") {
    /* Loop 25: the confirm step for seller-coupon-delete (modal above). */
    const cc = cachedCoupons().find((x) => x.id === data.id);
    if (!cc) return false;
    const save = () => (async () => {
      const res = await api(`${SELLER_API}/coupons/${encodeURIComponent(data.id)}`, { method: "DELETE", auth: true });
      lastFetch["tab:promotions"] = 0;
      await refreshSellerTab("promotions");
      return res?.deleted
        ? t(`Coupon ${cc.f0} deleted — the code can be reused.`, `কুপন ${cc.f0} মুছে ফেলা হয়েছে — কোডটি আবার ব্যবহার করা যাবে।`)
        : t(`Coupon ${cc.f0} deactivated — it was already used, so the code stays reserved.`, `কুপন ${cc.f0} নিষ্ক্রিয় করা হয়েছে — এটি ইতিমধ্যে ব্যবহৃত হয়েছে, তাই কোডটি সংরক্ষিত থাকবে।`);
    })();
    return runSellerMutation(save, { notify, paint });
  } else if (type === "seller-delete") {
    /* Soft delete via the API — 409 if a non-cancelled order references it. */
    const save = () => (async () => {
      await api(`${SELLER_API}/products/${encodeURIComponent(data.id)}`, { method: "DELETE", auth: true });
      lastFetch["tab:products"] = 0;
      await refreshSellerTab("products");
      return t("Listing deleted.", "লিস্টিং মুছে ফেলা হয়েছে।");
    })();
    return runSellerMutation(save, { notify, paint });
  } else if (type === "seller-bulk-import") {
    /* Loop 50 FE-3 (15): quote-aware CSV parse — spreadsheets quote any
       field containing a comma/quote/newline ("Widget, Deluxe",
       "Say ""hi"""), so a naive split(",") shifted every later column
       and the row errored. RFC-4180-style scan of the whole paste:
       commas/newlines inside quotes are data, "" is an escaped quote,
       an unterminated quote marks its row malformed (counted, skipped). */
    const parseCsv = (text) => {
      const rows = [];
      let row = [], field = "", inQuotes = false;
      const endField = () => { row.push(field); field = ""; };
      const endRow = (malformed = false) => { endField(); rows.push({ cells: row, malformed }); row = []; };
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inQuotes) {
          if (ch === '"') {
            if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
          } else field += ch;
        } else if (ch === '"' && field.trim() === "") { field = ""; inQuotes = true; }
        else if (ch === ",") endField();
        else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; endRow(); }
        else field += ch;
      }
      if (inQuotes) endRow(true);
      else if (field !== "" || row.length) endRow();
      return rows.filter((r) => r.cells.some((c) => c.trim() !== ""));
    };
    const rows = parseCsv(String(data.csv || ""));
    const errors = [];
    let originalErrors = 0;
    const valid = [];
    if (rows[0]?.cells[0]?.trim().toLowerCase() === "name" && rows[0]?.cells[1]?.trim().toLowerCase() === "department") rows.shift();
    for (const { cells, malformed } of rows) {
      const [name, dept, price, original, stock, ...descParts] = cells;
      const p = Number((price || "").trim());
      const deptKey = Object.keys(departmentMap).find((k) => k.toLowerCase() === (dept || "").trim().toLowerCase());
      if (malformed || !name?.trim() || !deptKey || !Number.isInteger(p) || p < 1 || p > 1000000) { errors.push(cells); continue; }
      /* Loop 50 FE-3 (16): original <= price (or non-integer/negative)
         was silently dropped and the row imported without it. Mirror
         the product form: blank/0 = no compare-at price; anything else
         must be an integer higher than price, else the row is blocked,
         counted, and named in the toast — never silently altered. */
      const origRaw = (original || "").trim();
      const orig = origRaw === "" ? 0 : Number(origRaw);
      if (!Number.isInteger(orig) || orig < 0 || orig > 1000000) { errors.push(cells); continue; }
      if (orig > 0 && orig <= p) { errors.push(cells); originalErrors++; continue; }
      valid.push({ category: deptKey, name: name.trim(), price: p, ...(orig > p ? { original: orig } : {}), stock: Math.max(0, Math.min(999999, Number((stock || "").trim()) || 0)), description: descParts.join(",").trim().slice(0, 500) || undefined, status: "draft" });
    }
    const originalNote = () => originalErrors
      ? t(` ${originalErrors} row(s) were blocked because the original price must be higher than the price (or left blank).`, ` ${bnDigits(originalErrors)}টি সারি আটকানো হয়েছে কারণ মূল দাম দামের চেয়ে বেশি হতে হবে (অথবা খালি রাখুন)।`)
      : "";
    if (!valid.length) { notify((errors.length ? t(`${errors.length} row(s) had errors and were skipped.`, `${bnDigits(errors.length)}টি সারিতে ভুল ছিল এবং সেগুলো বাদ দেওয়া হয়েছে।`) : t("No valid rows found.", "কোনো বৈধ সারি পাওয়া যায়নি।")) + originalNote()); return false; }
    const save = () => (async () => {
      const res = await api(`${SELLER_API}/products/bulk`, { method: "POST", body: { products: valid }, auth: true });
      const failed = errors.length + (res.failed?.length ?? 0);
      lastFetch["tab:products"] = 0;
      await refreshSellerTab("products");
      return t(`${res.created?.length ?? valid.length} row(s) imported as drafts${failed ? `; ${failed} row(s) had errors and were skipped.` : "."}`, `${bnDigits(res.created?.length ?? valid.length)}টি সারি খসড়া হিসেবে আমদানি করা হয়েছে${failed ? `; ${bnDigits(failed)}টি সারিতে ভুল ছিল এবং সেগুলো বাদ দেওয়া হয়েছে।` : "।"}`) + originalNote();
    })();
    return runSellerMutation(save, { notify, paint });
  } else if (type === "seller-bulk-price") {
    /* Prepare-only (SE-20): no bulk price-change endpoint exists, so this
       downloads the file instead of pretending prices were changed. */
    const rows = [["product_id", "price"].join(",")];
    let bad = 0;
    for (const line of String(data.rows || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
      const [id, price] = line.split(",").map((x) => x.trim());
      const p = Number(price);
      if (!id || !Number.isInteger(p) || p < 1 || p > 1000000) { bad++; continue; }
      rows.push([id, p].join(","));
    }
    if (rows.length < 2) { notify(bad ? t("No valid rows — use “product ID, new price”, one per line.", "কোনো বৈধ সারি নেই — প্রতি লাইনে “পণ্যের আইডি, নতুন দাম” লিখুন।") : t("Add at least one product ID and new price.", "কমপক্ষে একটি পণ্যের আইডি ও নতুন দাম যোগ করুন।")); return false; }
    download("nook-price-changes.csv", rows.join("\n"));
    notify(t(`Price-change file downloaded (${rows.length - 1} row(s)${bad ? `, ${bad} skipped` : ""}). Prices were NOT changed — bulk price changes are applied one listing at a time.`, `দাম বদলের ফাইল ডাউনলোড হয়েছে (${bnDigits(rows.length - 1)}টি সারি${bad ? `, ${bnDigits(bad)}টি বাদ দেওয়া হয়েছে` : ""})। দাম বদলানো হয়নি — একসঙ্গে দাম বদল একবারে একটি লিস্টিংয়েই করা হয়।`));
  } else if (type === "seller-products-bulk") {
    const ids = String(data.ids || "").split(",").filter(Boolean);
    if (!ids.length) return false;
    const save = () => (async () => {
      const results = await Promise.allSettled(ids.map((id) => {
        if (data.action === "publish") return api(`${SELLER_API}/products/${encodeURIComponent(id)}`, { method: "PATCH", body: { status: "active" }, auth: true });
        if (data.action === "draft") return api(`${SELLER_API}/products/${encodeURIComponent(id)}`, { method: "PATCH", body: { status: "draft" }, auth: true });
        if (data.action === "delete") return api(`${SELLER_API}/products/${encodeURIComponent(id)}`, { method: "DELETE", auth: true });
        return Promise.reject(new Error("Unknown bulk action."));
      }));
      const failed = results.filter((r) => r.status === "rejected");
      lastFetch["tab:products"] = 0;
      await refreshSellerTab("products");
      const ok = results.length - failed.length;
      return t(`${ok} product${ok === 1 ? "" : "s"} updated${failed.length ? `; ${failed.length} failed (e.g. a delete blocked by an order).` : "."}`, `${bnDigits(ok)}টি পণ্য হালনাগাদ করা হয়েছে${failed.length ? `; ${bnDigits(failed.length)}টি ব্যর্থ হয়েছে (যেমন অর্ডারের কারণে মুছে ফেলা আটকে গেছে)।` : "।"}`);
    })();
    return runSellerMutation(save, { notify, paint });
  } else if (type === "seller-orders-bulk") {
    const ids = String(data.ids || "").split(",").filter(Boolean);
    if (!ids.length) return false;
    if (data.action === "ship") {
      /* Bulk ship needs a courier + tracking number, like the single-order
         flow. An order whose status can't move to shipped fails and is
         counted in the summary instead of failing the whole batch. */
      /* L12 P5: the old code already validated, but the only signal was
         a 2.4s toast — easy to miss, so it read as a silent no-op. The
         error now also stays visible in the bulk bar until the seller
         fixes it, and the missing field gets focus. */
      const bulkError = (msg, field) => {
        const slot = document.getElementById("obulk-error");
        if (slot) { slot.textContent = msg; slot.hidden = false; }
        document.querySelector('form[data-form="seller-orders-bulk"] [name="' + field + '"]')?.focus();
        notify(msg);
      };
      if (!COURIERS.includes(data.courier)) { bulkError(t("Add a courier to mark orders shipped.", "অর্ডার পাঠানো হয়েছে বলে চিহ্নিত করতে একটি কুরিয়ার যোগ করুন।"), "courier"); return false; }
      if (!data.tracking?.trim()) { bulkError(t("Add a tracking number to mark orders shipped.", "অর্ডার পাঠানো হয়েছে বলে চিহ্নিত করতে একটি ট্র্যাকিং নম্বর যোগ করুন।"), "tracking"); return false; }
      const save = () => (async () => {
        const results = await Promise.allSettled(ids.map((id) => api(`${SELLER_API}/orders/${encodeURIComponent(id)}/status`, { method: "PATCH", body: { status: "shipped", courier: data.courier, tracking_number: data.tracking.trim() }, auth: true })));
        const failed = results.filter((r) => r.status === "rejected");
        lastFetch["tab:orders"] = 0;
        await refreshSellerTab("orders");
        const ok = results.length - failed.length;
        /* Loop 22 Y2 P3: the old failure copy claimed "an order not yet
           confirmed can't ship" — false. The endpoint allows
           placed → shipped and confirmed → shipped (allowed_transition,
           backend/src/models/seller.rs); only an order that is already
           shipped, delivered, completed or cancelled can't move to
           shipped, so that is what the failure means. */
        return t(`${ok} order${ok === 1 ? "" : "s"} marked shipped (${data.courier} ${data.tracking.trim()})${failed.length ? `; ${failed.length} failed (an order already shipped, delivered, completed or cancelled can't be marked shipped).` : "."}`, `${bnDigits(ok)}টি অর্ডার পাঠানো হয়েছে বলে চিহ্নিত করা হয়েছে (${data.courier} ${bnDigits(data.tracking.trim())})${failed.length ? `; ${bnDigits(failed.length)}টি ব্যর্থ হয়েছে (ইতিমধ্যে পাঠানো, ডেলিভারি হওয়া, সম্পন্ন বা বাতিল অর্ডারকে পাঠানো হয়েছে বলে চিহ্নিত করা যায় না)।` : "।"}`);
      })();
      return runSellerMutation(save, { notify, paint });
    } else if (data.action === "export") {
      /* Loop 9 K2: bulk export covers exactly the SELECTED orders (a
         bulk action on a checkbox selection), not the loaded page —
         that semantics is correct, so no full-fetch change. The toast
         now states the real count instead of "Orders exported." */
      const exported = allOrders().filter((o) => ids.includes(o.id));
      /* Loop 43 FE-3 (E4 P3-5): readable, localised enums (the same
         labels the Orders table shows) plus date and item count —
         raw cod/placed codes made the export unreadable. */
      const rows = [["order", "date", "buyer", "city", "items", "total", "payment", "status"].join(",")];
      exported.forEach((o) => rows.push([o.number ?? o.id, String(o.createdAt ?? "").slice(0, 10), `"${String(o.buyer ?? "").replace(/"/g, '""')}"`, `"${String(localCity(o.city)).replace(/"/g, '""')}"`, o.itemCount ?? (o.items?.length ?? ""), o.total, `"${sellerPaymentMethodLabel(o.payment).replace(/"/g, '""')}"`, `"${apiOrderLabel(orderStatus(o)).replace(/"/g, '""')}"`].join(",")));
      download("nook-orders.csv", rows.join("\n"));
      notify(t(`Exported ${exported.length} order${exported.length === 1 ? "" : "s"}.`, `${bnDigits(exported.length)}টি অর্ডার এক্সপোর্ট হয়েছে।`));
      /* Return false so the submit handler does NOT overwrite this
         toast with its default "Saved." (sellerSubmit ends in
         `return true`, and the handler then calls notify(status) with
         status "Saved." — the old "Orders exported." toast never
         survived either). */
      return false;
    }
  } else if (type === "seller-stock") {
    const n = Number(data.units);
    if (!Number.isInteger(n) || n < 0 || n > 999999) return false;
    const save = () => (async () => {
      await api(`${SELLER_API}/inventory/${encodeURIComponent(data.id)}`, { method: "PATCH", body: { stock: n }, auth: true });
      const hist = read("seller-stock-history", {});
      hist[data.id] = [{ at: new Date().toISOString(), text: "Manual adjust → " + n }, ...(hist[data.id] ?? [])].slice(0, 10);
      write("seller-stock-history", hist);
      lastFetch["tab:inventory"] = 0;
      lastFetch["tab:products"] = 0;
      await refreshSellerTab("inventory");
      return storeLabel("Inventory updated.");
    })();
    return runSellerMutation(save, { notify, paint });
  } else if (type === "seller-threshold") {
    /* The seller API's low-stock threshold is fixed at 5 — there is no
       per-product threshold to save. */
    notify(t("Low stock is flagged at 5 units or fewer — that threshold can't be changed.", "৫টি বা তার কম থাকলে কম মজুত হিসেবে চিহ্নিত করা হয় — এই সীমা বদলানো যায় না।"));
    return false;
  } else if (type === "seller-order") {
    if (!ORDER_STATUSES.includes(data.status)) return false;
    /* Enforce the state machine: only a listed transition from the current
       status is legal; staying on the same status is a no-op save. */
    const current = orderStatus(allOrders().find((o) => o.id === data.id) ?? {});
    if (data.status !== current && !(API_ORDER_TRANSITIONS[current] ?? []).includes(data.status)) {
      notify(t(`Can't move an order from ${apiOrderLabel(current)} to ${apiOrderLabel(data.status)}.`, `অর্ডারকে ${apiOrderLabel(current)} অবস্থা থেকে ${apiOrderLabel(data.status)} অবস্থায় নেওয়া যায় না।`));
      return false;
    }
    /* L42 FE-3 (E4 P3-4): "Shipped" via Update status used to save
       with courier + tracking blank, unlike Mark shipped. Require
       both here too — 0 writes until they are filled. */
    if (data.status === "shipped" && current !== "shipped") {
      if (!COURIERS.includes(data.courier)) { notify(t("Add a courier before marking this order shipped — nothing was saved.", "এই অর্ডার পাঠানো হয়েছে বলে চিহ্নিত করার আগে একটি কুরিয়ার যোগ করুন — কিছুই সংরক্ষণ হয়নি।")); document.querySelector('form[data-form="seller-order"] [name="courier"]')?.focus(); return false; }
      if (!data.tracking?.trim()) { notify(t("Add a tracking number before marking this order shipped — nothing was saved.", "এই অর্ডার পাঠানো হয়েছে বলে চিহ্নিত করার আগে একটি ট্র্যাকিং নম্বর যোগ করুন — কিছুই সংরক্ষণ হয়নি।")); document.querySelector('form[data-form="seller-order"] [name="tracking"]')?.focus(); return false; }
    }
    const body = { status: data.status };
    if (data.courier) body.courier = data.courier;
    if (data.tracking?.trim()) body.tracking_number = data.tracking.trim();
    const save = () => (async () => {
      await api(`${SELLER_API}/orders/${encodeURIComponent(data.id)}/status`, { method: "PATCH", body, auth: true });
      lastFetch["tab:orders"] = 0;
      await refreshSellerTab("orders");
      return t(`Order ${apiOrderLabel(data.status).toLowerCase()}.`, `অর্ডার ${apiOrderLabel(data.status)}।`);
    })();
    return runSellerMutation(save, { notify, paint });
  } else if (type === "seller-ship") {
    if (!COURIERS.includes(data.courier)) { notify(t("Add a courier to mark this order shipped — nothing was saved.", "এই অর্ডার পাঠানো হয়েছে বলে চিহ্নিত করতে একটি কুরিয়ার যোগ করুন — কিছুই সংরক্ষণ হয়নি।")); return false; }
    if (!data.tracking?.trim()) { notify(t("Add a tracking number to mark this order shipped — nothing was saved.", "এই অর্ডার পাঠানো হয়েছে বলে চিহ্নিত করতে একটি ট্র্যাকিং নম্বর যোগ করুন — কিছুই সংরক্ষণ হয়নি।")); return false; }
    const save = () => (async () => {
      await api(`${SELLER_API}/orders/${encodeURIComponent(data.id)}/status`, { method: "PATCH", body: { status: "shipped", courier: data.courier, tracking_number: data.tracking.trim() }, auth: true });
      lastFetch["tab:orders"] = 0;
      await refreshSellerTab("orders");
      return t(`${orderNumberFor(data.id)} marked shipped (${data.courier} ${data.tracking.trim()}).`, `${orderNumberFor(data.id)} পাঠানো হয়েছে বলে চিহ্নিত করা হয়েছে (${data.courier} ${bnDigits(data.tracking.trim())})।`);
    })();
    return runSellerMutation(save, { notify, paint });
  } else if (type === "seller-cancel") {
    const st = orderStatus(allOrders().find((o) => o.id === data.id) ?? {});
    if (st === "shipped") {
      notify(t("This order has already shipped — it can't be cancelled. Use Issue refund or open a dispute if the buyer wants a refund.", "এই অর্ডারটি ইতিমধ্যে পাঠানো হয়েছে — এটি বাতিল করা যায় না। ক্রেতা ফেরত চাইলে রিফান্ড দিন বা বিরোধ খুলুন।"));
      return false;
    }
    if (["delivered", "completed"].includes(st)) {
      notify(t(`This order can't be cancelled — it is already ${apiOrderLabel(st).toLowerCase()}.`, `এই অর্ডারটি বাতিল করা যায় না — এটি ইতিমধ্যে ${apiOrderLabel(st)}।`));
      return false;
    }
    const save = () => (async () => {
      /* Seller-cancel restores stock and refunds coins in one transaction. */
      await api(`${SELLER_API}/orders/${encodeURIComponent(data.id)}/status`, { method: "PATCH", body: { status: "cancelled", note: data.reason || undefined }, auth: true });
      lastFetch["tab:orders"] = 0;
      await refreshSellerTab("orders");
      return t(`${data.id} cancelled (${data.reason || "—"}).`, `${data.id} বাতিল করা হয়েছে (${data.reason || "—"})।`);
    })();
    return runSellerMutation(save, { notify, paint });
  } else if (type === "seller-refund") {
    /* No direct order-refund endpoint exists — refunds happen by resolving
       a dispute. Don't pretend a refund was issued. */
    notify(t("Refunds are issued by resolving a dispute for this order.", "এই অর্ডারের বিরোধ মীমাংসা করলেই রিফান্ড দেওয়া হয়।"));
    return false;
  } else if (type === "seller-return-policy") {
    write("seller-return-policy", (data.policy || "").slice(0, 400));
  } else if (type === "seller-coupon") {
    const code = normalizePromoCode(data.code);
    const kind = data.kind === "flat" ? "flat" : "percent";
    const percent = Number(data.percent || 0);
    const off = Number(data.off || 0);
    const minimum = Number(data.minimum || 0);
    const maxDiscount = Number(data.maxDiscount || 0);
    const scope = data.scope === "product" ? "product" : "store";
    const productId = data.productId || "";
    if (!validPromoCode(code) || !Number.isInteger(minimum) || minimum < 0 || !Number.isInteger(maxDiscount) || maxDiscount < 0) {
      notify(t("Enter a valid code, minimum subtotal and maximum discount.", "সঠিক কোড, সর্বনিম্ন সাবটোটাল ও সর্বোচ্চ ছাড় লিখুন।"));
      return false;
    }
    /* Percent coupons must have off=0; flat coupons must have off>0. */
    if (kind === "percent" && (!Number.isInteger(percent) || percent < 1 || percent > 100 || off !== 0)) {
      notify(t("Percent coupons need a percentage of 1–100 and a flat amount of 0.", "শতকরা কুপনে ১–১০০ শতকরা হার ও নির্দিষ্ট পরিমাণ ০ থাকতে হবে।"));
      return false;
    }
    if (kind === "flat" && (!Number.isInteger(off) || off < 1 || off > 1000000)) {
      notify(t("Flat coupons need an amount over 0.", "নির্দিষ্ট পরিমাণের কুপনে পরিমাণ ০-এর বেশি হতে হবে।"));
      return false;
    }
    /* Loop 5 G2: accept any product the server confirmed for this
       store (couponProductIds, filled by the server-driven picker),
       not just the loaded Products page. */
    if (scope === "product" && !sellerListings().some((p) => p.id === productId) && !couponProductIds.has(productId)) {
      notify(t("Pick one of your products for a product coupon.", "পণ্য-ভিত্তিক কুপনের জন্য আপনার একটি পণ্য বেছে নিন।"));
      return false;
    }
    if (data.expiresAt && Number.isNaN(Date.parse(data.expiresAt))) {
      notify(t("Enter a valid expiry date.", "সঠিক মেয়াদ শেষের তারিখ লিখুন।"));
      return false;
    }
    if (data.expiresAt && Date.parse(data.expiresAt) <= Date.now()) {
      notify(t("Expiry must be in the future — pick a later date and time, or clear it for no expiry.", "মেয়াদ শেষের সময় ভবিষ্যতে হতে হবে — পরের কোনো তারিখ ও সময় বেছে নিন, অথবা মেয়াদ না রাখতে খালি রাখুন।"));
      return false;
    }
    if (!data.id && cachedCoupons().some((c) => normalizePromoCode(c.f0) === code)) {
      notify(t("This code is already in use — pick a different code.", "এই কোডটি ইতিমধ্যে ব্যবহৃত হচ্ছে — অন্য একটি কোড বেছে নিন।"));
      return false;
    }
    /* L42 FE-3 (E4 P3-2): extreme coupons (100% off, flat amount
       bigger than the minimum subtotal) used to save silently. First
       submit warns inline + toast and arms a confirm; a second submit
       with the SAME values proceeds. Changing any value re-warns. */
    const extreme = kind === "percent" && percent >= 90
      ? t(`This coupon gives ${displayNumber(percent)}% off${percent === 100 ? " — buyers would pay ৳0 for the goods" : ""}.`, `এই কুপনে ${displayNumber(percent)}% ছাড়${percent === 100 ? " — ক্রেতারা পণ্যের জন্য ৳০ দেবেন" : ""}।`)
      : kind === "flat" && minimum > 0 && off > minimum
        ? t(`This coupon gives ${cash(off)} off on a minimum subtotal of only ${cash(minimum)} — the discount is bigger than the minimum spend.`, `এই কুপনে মাত্র ${cash(minimum)} সর্বনিম্ন সাবটোটালে ${cash(off)} ছাড় — ছাড়টি সর্বনিম্ন কেনাকাটার চেয়েও বড়।`)
        : "";
    if (extreme) {
      const sig = [code, kind, percent, off, minimum, maxDiscount].join("|");
      if (form?.dataset?.couponExtremeConfirmed !== sig) {
        if (form) {
          form.dataset.couponExtremeConfirmed = sig;
          let warn = form.querySelector("[data-coupon-extreme]");
          if (!warn) { warn = document.createElement("p"); warn.dataset.couponExtreme = ""; warn.className = "seller-stock-mismatch"; warn.setAttribute("role", "alert"); form.appendChild(warn); }
          warn.textContent = extreme + " " + t("Press Save coupon again to confirm you really want this — or change the values.", "সত্যিই এটি চাইলে আবার কুপন সংরক্ষণ চাপুন — অথবা মান বদলান।");
          const btn = form.querySelector('button[type="submit"], button.solid');
          if (btn) btn.textContent = t("Confirm — save this coupon", "নিশ্চিত করুন — এই কুপন সংরক্ষণ করুন");
        }
        notify(extreme + " " + t("Nothing saved yet — press Save again to confirm.", "এখনো কিছু সংরক্ষণ হয়নি — নিশ্চিত করতে আবার সংরক্ষণ চাপুন।"));
        return false;
      }
    }
    const expiresAt = data.expiresAt ? new Date(data.expiresAt).toISOString() : undefined;
    /* Loop 3 W3: Select flag — the backend accepts is_select on both
       create and update (migration 007 stacking bucket). */
    const isSelect = data.isSelect === "on";
    const save = () => (async () => {
      if (data.id) {
        /* kind is immutable on update — only the mutable fields are sent. */
        await api(`${SELLER_API}/coupons/${encodeURIComponent(data.id)}`, { method: "PATCH", body: { percent: kind === "percent" ? percent : 0, off: kind === "flat" ? off : 0, min_spend: minimum, max_discount: maxDiscount, ...(expiresAt ? { expires_at: expiresAt } : {}), active: data.active === "on", is_select: isSelect }, auth: true });
      } else {
        await api(`${SELLER_API}/coupons`, { method: "POST", body: { code, kind, percent: kind === "percent" ? percent : 0, off: kind === "flat" ? off : 0, min_spend: minimum, scope, ...(scope === "product" ? { product_id: productId } : {}), max_discount: maxDiscount, ...(expiresAt ? { expires_at: expiresAt } : {}), is_select: isSelect }, auth: true });
      }
      lastFetch["tab:promotions"] = 0;
      await refreshSellerTab("promotions");
      return data.id ? t("Coupon updated.", "কুপন হালনাগাদ করা হয়েছে।") : t("Coupon created.", "কুপন তৈরি করা হয়েছে।");
    })();
    return runSellerMutation(save, { notify, paint });
  } else if (type === "seller-sale") {
    const p = read("seller-promotions", { sales: [], bundles: [], campaigns: [] });
    const off = Number(data.off);
    if (!data.name?.trim() || !Number.isInteger(off) || off < 1 || off > 90 || !data.start || !data.end) return false;
    if (data.end < data.start) { notify(t("Sale end date must be on or after the start date.", "সেলের শেষের তারিখ শুরুর তারিখে বা তার পরে হতে হবে।")); return false; }
    if (data.end < promoTodayIso()) { notify(t("Sale end date is in the past — pick today or a future date. Nothing was saved.", "সেলের শেষের তারিখ অতীতে — আজ বা ভবিষ্যতের তারিখ বেছে নিন। কিছুই সংরক্ষণ হয়নি।")); return false; }
    p.sales.push({ id: recordId("SALE"), name: data.name.trim(), off, scope: data.scope, start: data.start, end: data.end, active: true });
    write("seller-promotions", p);
    notify(storeLabel("Store sale saved in this browser only — it does not appear on the live storefront."));
  } else if (type === "seller-bundle") {
    const p = read("seller-promotions", { sales: [], bundles: [], campaigns: [] });
    const qty = Number(data.qty), off = Number(data.off);
    if (!data.name?.trim() || !Number.isInteger(qty) || qty < 2 || qty > 10 || !Number.isInteger(off) || off < 1 || off > 50) return false;
    const products = Object.keys(data).filter((k) => k.startsWith("bndp_") && data[k] === "on").map((k) => k.slice(5));
    if (!products.length) { notify(t("Pick at least 1 product for this bundle deal — nothing was saved.", "এই বান্ডিল ডিলের জন্য কমপক্ষে ১টি পণ্য বেছে নিন — কিছুই সংরক্ষণ হয়নি।")); return false; }
    const bundle = { id: data.id || recordId("BND"), name: data.name.trim(), qty, off, products };
    write("seller-promotions", { ...p, bundles: [bundle, ...p.bundles.filter((b) => b.id !== data.id)] });
  } else if (type === "seller-campaign-nominate") {
    const p = read("seller-promotions", { sales: [], bundles: [], campaigns: [] });
    const products = [];
    for (const [k, v] of Object.entries(data)) {
      if (k.startsWith("pick_") && v === "on") {
        const id = k.slice(5);
        const price = Number(data["price_" + id]);
        if (!Number.isInteger(price) || price < 1 || price > 1000000) {
          notify(t("Add a campaign price (৳1–৳1,000,000) for every nominated product.", "মনোনীত প্রতিটি পণ্যের জন্য ক্যাম্পেইনের দাম (৳১–৳১০,০০,০০০) যোগ করুন।"));
          return false;
        }
        /* (input max stays 1000000 on purpose: a native max=price-1
           bubble would pre-empt this named, localised toast.) */
        /* Loop 43 FE-3 (E4 P3-1): a campaign price at/above the list
           price (৳999,999 on a ৳780 product) saved silently. Block
           it, naming the product and both prices; nothing is saved. */
        const listPrice = Number(data["listprice_" + id]);
        if (Number.isFinite(listPrice) && listPrice > 0 && price >= listPrice) {
          notify(t(`Campaign price ${cash(price)} for “${data["listname_" + id] ?? id}” is not below its current price ${cash(listPrice)} — lower it; nothing was saved.`, `“${data["listname_" + id] ?? id}”-এর ক্যাম্পেইনের দাম ${cash(price)} বর্তমান দাম ${cash(listPrice)}-এর চেয়ে কম নয় — কমিয়ে দিন; কিছুই সংরক্ষণ হয়নি।`));
          return false;
        }
        products.push({ id, price });
      }
    }
    if (!products.length) { notify(t("Pick at least 1 product to nominate — nothing was saved.", "মনোনীত করতে কমপক্ষে ১টি পণ্য বেছে নিন — কিছুই সংরক্ষণ হয়নি।")); return false; }
    if (products.length > 5) { notify(t("Nominate at most 5 products.", "সর্বোচ্চ ৫টি পণ্য মনোনীত করুন।")); return false; }
    const c = { event: data.event, products, status: "Joined" };
    write("seller-promotions", { ...p, campaigns: [c, ...p.campaigns.filter((x) => x.event !== data.event)] });
    /* Loop 51 FE-3 (E4 P3-2): falling through let suite.js replace
       this specific toast with its generic "Saved." Close the dialog
       and repaint (joined badge / Manage nominations) ourselves,
       then toast and return false — the seller-campaign pattern. */
    document.querySelector("dialog[open]")?.close();
    paint();
    notify(t(`${products.length} product${products.length === 1 ? "" : "s"} nominated for ${data.event}.`, `${data.event}-এর জন্য ${bnDigits(products.length)}টি পণ্য মনোনীত করা হয়েছে।`));
    return false;
  } else if (type === "seller-follow-reward") {
    const start = data.start, end = data.end;
    if (!data.name?.trim() || !start || !end || end < start) {
      notify(t("Add an activity name and a start date on or before the end date.", "কার্যক্রমের নাম এবং শেষের তারিখে বা তার আগের একটি শুরুর তারিখ যোগ করুন।"));
      return false;
    }
    if (end < promoTodayIso()) {
      notify(t("Activity end date is in the past — pick today or a future date. Nothing was saved.", "কার্যক্রমের শেষের তারিখ অতীতে — আজ বা ভবিষ্যতের তারিখ বেছে নিন। কিছুই সংরক্ষণ হয়নি।"));
      return false;
    }
    write("seller-follow-rewards", [{ id: recordId("FLW"), name: data.name.trim().slice(0, 32), coupon: data.coupon || "", start, end, at: new Date().toISOString() }, ...read("seller-follow-rewards", [])]);
    notify(t("Follow-reward activity saved in this browser only — rewards are not auto-issued yet.", "ফলো-পুরস্কারের কার্যক্রম শুধু এই ব্রাউজারেই সংরক্ষণ করা হয়েছে — পুরস্কার এখনো স্বয়ংক্রিয়ভাবে দেওয়া হয় না।"));
  } else if (type === "seller-store-profile") {
    /* Wave 3 (D5 §0.3 pattern): local extras write immediately and
       are labelled browser-only; the saved toast waits for the
       server PATCH (name/description/address; slug never sent).
       Returns false so suite.js shows no interim "Saved." toast. */
    const extras = readStoreExtras();
    const featured = data.featured_loaded === "1"
      ? Object.keys(data).filter((k) => k.startsWith("feat_") && data[k] === "on").map((k) => k.slice(5)).slice(0, 4)
      : (extras.featured ?? []); /* picker never rendered (loading/error) — keep saved featured */
    writeStoreExtras({
      ...extras,
      logo: data.logoData && String(data.logoData).startsWith("data:image/") ? data.logoData : extras.logo,
      logoColor: data.logoColor || "#19191F",
      banner: data.bannerData && String(data.bannerData).startsWith("data:image/") ? data.bannerData : (data.banner || "black"),
      announcement: data.announcementOn === "on" ? (data.announcement || "") : "",
      announcementUntil: data.announcementUntil || "",
      headline: data.headline ?? "",
      featured,
    });
    const rec = list("online-store")[0];
    write("seller-online-store", [{ id: rec?.id ?? recordId("REC"), f0: data.name, f1: data.headline, f2: data.description }, ...list("online-store").filter((x) => x.id !== (rec?.id ?? ""))]);
    const regs = registeredStores();
    const i = regs.findIndex((s) => s.id === activeStoreId());
    if (i >= 0) {
      regs[i] = { ...regs[i], name: data.name, city: data.city + ", Bangladesh", since: data.since, reply: data.reply, headline: data.headline, description: data.description };
      write("seller-registered-stores", regs);
    }
    if (!cachedStore()) {
      notify(t("Store extras saved in this browser only.", "দোকানের অতিরিক্ত বিষয় শুধু এই ব্রাউজারেই সংরক্ষিত হয়েছে।"));
      paint();
      return false;
    }
    void api(`${SELLER_API}/store`, { method: "PATCH", body: { ...(data.name?.trim() ? { name: data.name.trim() } : {}), ...(data.description ? { description: data.description } : {}), ...(data.city ? { address: data.city } : {}) }, auth: true })
      .then((updated) => {
        saveApiCache({ store: updated });
        notify(t("Store profile saved. Extras stay in this browser only.", "দোকানের প্রোফাইল সংরক্ষিত হয়েছে। অতিরিক্ত বিষয় শুধু এই ব্রাউজারেই থাকে।"));
        paint();
      })
      .catch((err) => {
        notify(t("Extras saved in this browser only — the store details could not be saved: ", "অতিরিক্ত বিষয় শুধু এই ব্রাউজারেই সংরক্ষিত হয়েছে — দোকানের বিবরণ সংরক্ষণ করা যায়নি: ") + apiErrMessage(err));
        paint();
      });
    return false;
  } else if (type === "seller-storecat") {
    const extras = readStoreExtras();
    const prevCat = (extras.storeCategories ?? []).find((x) => x.id === data.id);
    const products = data.cat_loaded === "1"
      ? Object.keys(data).filter((k) => k.startsWith("catp_") && data[k] === "on").map((k) => k.slice(5))
      : (prevCat?.products ?? []); /* picker never loaded — keep saved products */
    const cat = { id: data.id || recordId("CAT"), name: data.name.trim(), products };
    if (!cat.name) return false;
    writeStoreExtras({ ...extras, storeCategories: [cat, ...(extras.storeCategories ?? []).filter((c) => c.id !== data.id)] });
  } else if (type === "seller-message-reply") {
    /* The reply form no longer renders (no inbox exists) — never store a
       reply locally and pretend it was sent. */
    notify(storeLabel("Messaging isn't available yet — this reply was not sent."));
    return false;
  } else if (type === "seller-feedback-reply") {
    const replies = read("seller-feedback-replies", {});
    replies[data.index] = (data.reply || "").trim();
    write("seller-feedback-replies", replies);
  } else if (type === "seller-customer-notes") {
    /* Wave 3 bug fix (D5 §0.2): the buyer list is derived from
       orders, so a first note has no local record yet — create it
       instead of silently failing. Key stays buyer name only. */
    const cs = read("seller-customers", []);
    const i = cs.findIndex((c) => c.name === data.name);
    const rec = { ...(i >= 0 ? cs[i] : { name: data.name }), notes: (data.notes || "").slice(0, 300) };
    write("seller-customers", i >= 0 ? cs.map((c, j) => (j === i ? rec : c)) : [rec, ...cs]);
  } else if (type === "seller-payout") {
    const available = cachedFinances()?.available_balance ?? 0;
    const amount = Number(data.amount);
    if (!Number.isInteger(amount) || amount < 1 || amount > available) {
      notify(t("Amount must be between ৳1 and your available balance.", "পরিমাণ ৳১ থেকে আপনার উপলব্ধ ব্যালেন্সের মধ্যে হতে হবে।"));
      return false;
    }
    const save = () => (async () => {
      /* Demo only: records a pending withdrawal — no real money moves. */
      await api(`${SELLER_API}/finances/withdraw`, { method: "POST", body: { amount, ...(PAYOUT_METHODS.includes(data.method) ? { method: data.method } : {}) }, auth: true });
      lastFetch["tab:finances"] = 0;
      await refreshSellerTab("finances");
      return t("Payout requested — no real money moves.", "পেআউটের অনুরোধ করা হয়েছে — আসল টাকা পাঠানো হয় না।");
    })();
    return runSellerMutation(save, { notify, paint });
  } else if (type === "seller-template") {
    const templates = read("seller-shipping-templates", []);
    /* L42 FE-3 (E4 P3-3): fee sanity + window format. (Local was
       named `t`, shadowing the translator — renamed.) */
    const tplRec = {
      id: data.id || recordId("TPL"),
      name: (data.name || "").trim(),
      zones: [{ zone: "Dhaka", rate: Number(data.dhakaRate), window: (data.dhakaWindow || "1–2 days").trim() }, { zone: "Outside Dhaka", rate: Number(data.outsideRate), window: (data.outsideWindow || "2–4 days").trim() }],
      freeOver: Number(data.freeOver) || 0,
      isDefault: data.isDefault === "on",
    };
    if (!tplRec.name) { notify(t("Give the shipping template a name — nothing was saved.", "ডেলিভারি টেমপ্লেটের একটি নাম দিন — কিছুই সংরক্ষণ হয়নি।")); return false; }
    if (tplRec.zones.some((z) => !Number.isInteger(z.rate) || z.rate < 0 || z.rate > 10000)) { notify(t("Delivery rates must be whole taka between ৳0 and ৳10,000 — nothing was saved.", "ডেলিভারি ভাড়া ৳০ থেকে ৳১০,০০০-এর মধ্যে পূর্ণ টাকা হতে হবে — কিছুই সংরক্ষণ হয়নি।")); return false; }
    if (tplRec.zones[0].rate > tplRec.zones[1].rate) { notify(t(`Dhaka rate (${cash(tplRec.zones[0].rate)}) is more than the outside-Dhaka rate (${cash(tplRec.zones[1].rate)}) — that looks swapped. Fix the rates; nothing was saved.`, `ঢাকার ভাড়া (${cash(tplRec.zones[0].rate)}) ঢাকার বাইরের ভাড়ার (${cash(tplRec.zones[1].rate)}) চেয়ে বেশি — মনে হচ্ছে অদলবদল হয়েছে। ভাড়া ঠিক করুন; কিছুই সংরক্ষণ হয়নি।`)); return false; }
    const windowOk = (w) => { const m = /^(\d{1,2})\s*(?:[–-]\s*(\d{1,2}))?\s*(days?|দিন)$/i.exec(w); return !!m && Number(m[1]) >= 1 && Number(m[1]) <= 30 && (m[2] == null || (Number(m[2]) >= Number(m[1]) && Number(m[2]) <= 30)); };
    if (!windowOk(tplRec.zones[0].window) || !windowOk(tplRec.zones[1].window)) { notify(t("Delivery windows must look like “1–2 days” (1–30 days, low number first) — nothing was saved.", "ডেলিভারির সময় “১–২ দিন”-এর মতো হতে হবে (১–৩০ দিন, ছোট সংখ্যা আগে) — কিছুই সংরক্ষণ হয়নি।")); return false; }
    if (!Number.isInteger(tplRec.freeOver) || tplRec.freeOver < 0 || tplRec.freeOver > 1000000) { notify(t("Free-shipping amount must be ৳0 (never) or a whole taka amount — nothing was saved.", "ফ্রি ডেলিভারির পরিমাণ ৳০ (কখনো নয়) অথবা পূর্ণ টাকার পরিমাণ হতে হবে — কিছুই সংরক্ষণ হয়নি।")); return false; }
    const rest = templates.filter((x) => x.id !== data.id).map((x) => (tplRec.isDefault ? { ...x, isDefault: false } : x));
    write("seller-shipping-templates", [tplRec, ...rest]);
  } else if (type === "seller-shipping-settings") {
    write("seller-shipping-settings", { handling: data.handling, shipFrom: data.shipFrom, note: (data.note || "").slice(0, 200) });
  } else if (type === "seller-campaign") {
    const budget = Number(data.budget);
    /* Loop 44 FE-3 (E4 P3-4): budget is planning-only and never
       charged, so the hard ৳500 minimum is gone — ৳0 saves fine. */
    if (!data.name?.trim() || !Number.isInteger(budget) || budget < 0 || budget > 1000000) {
      notify(t("Campaign needs a name and a whole-taka budget between ৳0 and ৳1,000,000 (0 = no budget; nothing is charged).", "ক্যাম্পেইনের জন্য একটি নাম ও ৳০ থেকে ৳১০,০০,০০০-এর মধ্যে পূর্ণ টাকার বাজেট প্রয়োজন (০ = বাজেট নেই; কিছুই কাটা হয় না)।"));
      return false;
    }
    if ((data.start && !data.end) || (!data.start && data.end)) { notify(t("Add both a start and an end date for the campaign — nothing was saved.", "ক্যাম্পেইনের জন্য শুরুর ও শেষের দুটি তারিখই দিন — কিছুই সংরক্ষণ হয়নি।")); return false; }
    if (data.start && data.end && data.end < data.start) { notify(t("Campaign end date is before its start date — fix the dates; nothing was saved.", "ক্যাম্পেইনের শেষের তারিখ শুরুর তারিখের আগে — তারিখ ঠিক করুন; কিছুই সংরক্ষণ হয়নি।")); return false; }
    const all = marketingCampaigns();
    const prev = all.find((x) => x.id === data.id);
    const rec = {
      id: data.id || recordId("CMP"), f0: data.name.trim(), f1: data.type, f2: data.audience,
      type: data.type, audience: data.audience, budget, start: data.start || "", end: data.end || "",
      status: data.status || "Draft",
      /* Loop 43 FE-3 (E4 P2-1): stamp the owning store so this
         campaign can never label another store's listings after a
         store switch, and point the label key at this store. */
      store: activeStoreId() ?? prev?.store ?? null,
      /* No campaign reporting exists in the seller API — never invent
         impressions/clicks/orders for a new campaign. */
      impressions: prev?.impressions ?? 0,
      clicks: prev?.clicks ?? 0,
      orders: prev?.orders ?? 0,
    };
    if (activeStoreId()) write("seller-active-store", activeStoreId());
    saveMarketingCampaigns([rec, ...all.filter((x) => x.id !== rec.id)]);
    /* Loop 44 FE-3 (E4 P2-1): the Active path returned false to keep
       its custom toast, which also skipped suite.js's dialog-close +
       repaint — the dialog stayed open over a stale "No campaigns
       yet" table and a second Save minted a duplicate (hidden id was
       still empty). Now: stamp the saved id back into the form and
       disable its submit (a re-save edits the same record, never a
       duplicate), close the dialog, repaint the table, THEN toast.
       Returning false still suppresses the generic "Saved." */
    const idInput = form?.querySelector('input[name="id"]');
    if (idInput) idInput.value = rec.id;
    const submitBtn = form?.querySelector('button[type="submit"], button.solid');
    if (submitBtn) submitBtn.disabled = true;
    if (form) form.dataset.savedCampaign = rec.id;
    document.querySelector("dialog[open]")?.close();
    paint();
    notify(rec.status === "Active" ? campaignSavedToast(rec) : t("Campaign saved in this browser. Nothing is charged.", "ক্যাম্পেইন এই ব্রাউজারে সংরক্ষিত হয়েছে। কিছুই কাটা হয় না।"));
    return false;
  } else if (type === "seller-choice-apply") {
    const sales = Number(data.sales), rate = Number(data.returnRate);
    if (!Number.isInteger(sales) || sales < 0 || !Number.isInteger(rate) || rate < 0 || rate > 100) return false;
    write("seller-choice-application", { sales, returnRate: rate, at: new Date().toISOString() });
    notify(t("Choice figures saved in this browser — not submitted.", "Choice তথ্য এই ব্রাউজারে সংরক্ষিত হয়েছে — জমা দেওয়া হয়নি।"));
  } else if (type === "seller-settings") {
    /* Wave 3 bug fixes (D5 §0.3/§0.4): the saved toast waits for
       BOTH PATCHes to settle (partial failure is worded as such),
       and Language is wired to the real store-language switch.
       Returns false so suite.js shows no interim "Saved." toast. */
    const prefs = { order: data.order === "on", message: data.message === "on", returns: data.returns === "on", payout: data.payout === "on", weekly: data.weekly === "on" };
    write("seller-notifications-prefs", prefs);
    const extras = readStoreExtras();
    writeStoreExtras({ ...extras, vacationUntil: data.vacation === "on" ? (data.vacationUntil || daysAgo(-7)) : "" });
    if (data.email?.trim()) {
      const regs = registeredStores();
      const i = regs.findIndex((s) => s.id === activeStoreId());
      if (i >= 0) {
        regs[i] = { ...regs[i], email: data.email.trim() };
        write("seller-registered-stores", regs);
      } else {
        write("seller-profile", { ...read("seller-profile", {}), email: data.email.trim() });
      }
    }
    const rec = list("online-store")[0];
    if (data.name?.trim()) {
      write("seller-online-store", [{ id: rec?.id ?? recordId("REC"), f0: data.name.trim(), f1: rec?.f1 ?? "", f2: rec?.f2 ?? "" }, ...list("online-store").filter((x) => x.id !== (rec?.id ?? ""))]);
    }
    const jobs = [];
    jobs.push(api("/api/v1/users/me/notifications", {
      method: "PATCH",
      body: { order_updates: prefs.order, messages: prefs.message, return_requests: prefs.returns, payout_updates: prefs.payout, weekly_summary: prefs.weekly },
      auth: true,
    }).then((updated) => { saveApiCache({ notifPrefs: updated }); return null; })
      .catch((err) => t("Notification preferences are saved on this device only — the server could not be reached: ", "বিজ্ঞপ্তির পছন্দ শুধু এই ডিভাইসেই সংরক্ষণ করা হয়েছে — সার্ভারে পৌঁছানো যায়নি: ") + apiErrMessage(err)));
    if (data.name?.trim() && cachedStore()) {
      jobs.push(api(`${SELLER_API}/store`, { method: "PATCH", body: { name: data.name.trim() }, auth: true })
        .then((updated) => { saveApiCache({ store: updated }); return null; })
        .catch((err) => apiErrMessage(err)));
    }
    void Promise.all(jobs).then((errors) => {
      const failed = errors.filter(Boolean);
      if (data.language === "en" || data.language === "bn") updateLanguage(data.language);
      if (failed.length) notify(failed.join(" "));
      else notify(storeLabel("Settings saved."));
      paint();
    });
    return false;
  } else if (type === "seller-staff") {
    const perms = ["Orders", "Products", "Finances", "Messages", "Settings"].filter((p) => data["perm_" + p] === "on");
    write("seller-staff", [{ id: data.id || recordId("REC"), f0: data.name, f1: data.role, perms }, ...list("staff").filter((x) => x.id !== data.id)]);
  } else if (type === "seller-domain") {
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(data.domain || "")) { notify(t("Enter a valid domain name.", "সঠিক ডোমেইন নাম লিখুন।")); return false; }
    write("seller-domains", [{ id: recordId("REC"), f0: data.domain.trim(), status: "Not connected" }, ...list("domains")]);
  } else if (type === "seller-payout-edit") {
    /* Loop 6 H2: payout method + account live on the API store
       (PATCH /seller/store) — validated like registration (same
       rules the backend enforces), then the cached store is replaced
       with the server's updated record so the Payments tab renders
       the saved values. Follows the seller-store-profile pattern. */
    const method = (data.method ?? "").trim();
    const account = asciiDigits(data.account ?? "").trim();
    if (!PAYOUT_METHODS.includes(method)) { notify(t("Choose a payout method: bKash, Nagad or Bank transfer.", "পেআউটের মাধ্যম বেছে নিন: bKash, Nagad বা ব্যাংক ট্রান্সফার।")); return false; }
    if (method === "Bank transfer") {
      if (!/^\d{10,17}$/.test(account)) { notify(t("Bank payout needs a 10–17 digit account number.", "ব্যাংক পেআউটের জন্য ১০–১৭ সংখ্যার অ্যাকাউন্ট নম্বর লিখুন।")); return false; }
    } else if (!BD_PHONE.test(account)) { notify(t(`Enter a valid BD mobile number for ${method} (01XXXXXXXXX).`, `${method}-এর জন্য সঠিক বাংলাদেশি মোবাইল নম্বর লিখুন (০১XXXXXXXXX)।`)); return false; }
    void api(`${SELLER_API}/store`, { method: "PATCH", body: { payout_method: method, payout_account: account }, auth: true })
      .then((updated) => { saveApiCache({ store: updated }); lastFetch.store = Date.now(); repaintSeller(); notify(storeLabel("Payout method saved.")); })
      .catch((err) => notify(apiErrMessage(err)));
  } else if (type === "seller-payment") {
    write("seller-payments", [{ id: data.id || recordId("REC"), f0: data.method, f1: data.provider || "" }, ...list("payments").filter((x) => x.id !== data.id)]);
  } else if (type === "seller-support") {
    /* Honesty fix (2026-12-09): this used to save to localStorage and
       toast "sent" — Nook never received anything. It now posts to
       the real contact inbox (POST /api/v1/contact, topic "selling"
       from contact.rs TOPICS); the success toast fires ONLY on
       HTTP 200, any other outcome says plainly it has not been sent
       and keeps the typed text. Nothing is written to localStorage.
       Returns false so suite.js shows no interim "Saved." toast and
       no repaint wipes the form before the POST settles. */
    const name = (data.name ?? "").trim();
    const email = (data.email ?? "").trim();
    const message = (data.message ?? "").trim();
    if (!name) { notify(t("Enter your name — your message has not been sent.", "আপনার নাম লিখুন — আপনার বার্তা পাঠানো হয়নি।")); return false; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { notify(t("Enter a valid email address — your message has not been sent.", "সঠিক ইমেইল ঠিকানা লিখুন — আপনার বার্তা পাঠানো হয়নি।")); return false; }
    if ([...message].length < 20) { notify(t("Write at least 20 characters — your message has not been sent.", "কমপক্ষে ২০ অক্ষর লিখুন — আপনার বার্তা পাঠানো হয়নি।")); return false; }
    if (sellerSupportBusy) return false;
    sellerSupportBusy = true;
    const btn = form?.querySelector('button[type="submit"]');
    const btnLabel = btn?.textContent;
    /* suite.js re-enables the submitter in its finally right after we
       return — disable on the next microtask so it sticks. */
    queueMicrotask(() => { if (btn?.isConnected) { btn.disabled = true; btn.textContent = t("Sending…", "পাঠানো হচ্ছে…"); } });
    void (async () => {
      let status = 0;
      try {
        const res = await fetch("/api/v1/contact", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, email, topic: "selling", message }),
          signal: AbortSignal.timeout(30000),
        });
        status = res.status;
        await res.text().catch(() => "");
      } catch { status = 0; }
      sellerSupportBusy = false;
      if (btn?.isConnected) { btn.disabled = false; if (btnLabel) btn.textContent = btnLabel; }
      if (status === 200) {
        const ta = form?.querySelector('textarea[name="message"]');
        if (ta) ta.value = "";
        notify(t("Support request sent — Nook has received it.", "সহায়তার অনুরোধ পাঠানো হয়েছে — Nook তা পেয়েছে।"));
      } else if (status === 429) {
        notify(t("Your message has not been sent — too many messages from this connection in the last hour. Please wait and try again later.", "আপনার বার্তা পাঠানো হয়নি — গত এক ঘণ্টায় এই সংযোগ থেকে অনেক বার্তা পাঠানো হয়েছে। অনুগ্রহ করে অপেক্ষা করে পরে আবার চেষ্টা করুন।"));
      } else {
        notify(t("Your message has not been sent — please try again. Your text is still in the form.", "আপনার বার্তা পাঠানো হয়নি — অনুগ্রহ করে আবার চেষ্টা করুন। আপনার লেখা এখনো ফর্মেই আছে।"));
      }
    })();
    return false;
  } else return false;
  paint();
  return true;
}
