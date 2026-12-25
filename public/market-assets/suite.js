import { available, ratingFor, ratingLabel, reviewCountFor, liveRatingFor, stockFor, salesFor, findResults, findResultsRemote, refreshBrands, refreshDepartments, fetchDepartments, nonEmptyDepartmentCount, searchState, stateParams, searchFilters, applyFilters, filterChips, invalidFilterNoticeHTML, invalidModifierNoticeHTML, subResultCounts, normalizeSubParam, resolveSubName, resolveSubId, didYouMean } from "./discovery.js";
import { icons } from "./icons.js";
import { label as local, t, storeLanguage, updateLanguage, displayNumber, stockUnitsLabel, bnDateLabel, bnEta, bnDigits, soldLabel, reviewsLabel, pctOffLabel, itemsLabel, departmentsLabel, availableForLabel, followersLabel as bnFollowersLabel, applyStaticLabels, departmentLabel, translateAttribute, translateAttributeParts } from "./store-language.js";
import { storefrontHeader, bindStorefrontHeader, deliveryCity, deliveryCities, storefrontPageHTML, bindStorefrontPage, fetchStorePageData, aeMenuRows, wholesaleUrl, skeletonGridHTML, noImageTile, trendingTerms } from "./storefront.js";
import { departments, departmentMap, aeBrands } from "./taxonomy.js";
import {
  stores,
  displayStoreName,
  storeFor,
  ensureCatalog,
  isCatalogLoaded,
  catalogLoadError,
  byId,
  products,
  productImage,
  url,
  home,
  cash,
  esc,
  categoryName,
  image,
  read,
  write,
  recordId,
  reviews,
  reviewsFor,
  variantsFor,
  cartItem,
  cartVariant,
  validCartKey,
  cartKey,
  quoteStatus,
  updateQuote,
  returnStatus,
  bulkUnitPrice,
  normalizePromoCode,
  promoFor,
  sellerDiscountValid,
  cartProductTotal,
  activeBundle,
  bundleUnlockLine,
  superDealBadge,
  bundleTag,
  promoTags,
  effectiveUnitPrice,
  queueCartOp,
  isSaleLive,
  maxDiscount,
  getStoreFeedbackSummary,
} from "./suite-data.js";
import { fetchCatalogPage, fetchProductDetail, fetchRelatedProducts, fetchProductReviews, fetchSearchSuggestions, getApi } from "./catalog.js";
import { warrantyText, videoEmbedHTML } from "./product-upload.js";
/* L29 FE-2 (E8 P2 payload): seller.js (500,974 B) + contact.js
   (26,602 B) were static imports paid by EVERY commerce view.
   Lazy-load only on seller/seller-register/contact views (both are
   already in the SW shell precache, so offline seller/contact still
   work). Event/submit dispatch below uses the loaded module, and
   lazy-loads on a stray seller-* action/form as a belt. */
let sellerMod = null, sellerModPromise = null;
function loadSeller() {
  sellerModPromise ??= import("./seller.js").then((m) => (sellerMod = m));
  return sellerModPromise;
}
let contactModPromise = null;
function loadContact() {
  contactModPromise ??= import("./contact.js");
  return contactModPromise;
}
/* syncTableWrapEnd was the one seller.js export non-seller views
   used (compare table). Same 3-line logic, owned here; the capture
   scroll listener mirrors seller.js's (idempotent if both run). */
const syncTableWrapEnd = (wrap) => {
  if (!wrap) return;
  const atEnd = wrap.scrollWidth - wrap.clientWidth - wrap.scrollLeft <= 1;
  wrap.classList.toggle("scrolled-end", atEnd && wrap.scrollWidth > wrap.clientWidth);
};
document.addEventListener("scroll", (e) => {
  const wrap = e.target?.closest?.(".table-wrap");
  if (wrap) syncTableWrapEnd(wrap);
}, true);

/* Loop 19 (V1 P2): dataset-provenance tail in catalogue descriptions
   ("Product from the Myntra fashion catalogue (Hugging Face …,
   row N).") is catalogue metadata, not customer copy — strip it at
   RENDER time only. Stored data is untouched.
   Council L36 FE-2 r2: the old regex only matched that sentence as
   the exact tail. Mirror the server's head strip (S2) and catch the
   variants too — mid-description, own paragraph, no trailing period,
   bare "(Hugging Face …, row N)" parenthetical, any sentence pairing
   Hugging Face with row N — so the PDP body description can never
   show provenance however the sentence is phrased/placed. Cleanup
   (double spaces, orphan punctuation) runs only when a provenance
   sentence was actually removed, so clean descriptions render
   byte-identical. A product legitimately NAMED e.g. "Myntra White
   Boxers" keeps its name: only the provenance sentence goes. */
const stripProvenance = (text) => {
  const raw = String(text ?? "");
  let out = raw
    .replace(/[ \t]*\bProduct from the [^.!?\n]*\b(?:Myntra|catalogue|catalog)\b[^.!?\n]*[.!?]?/gi, "")
    .replace(/[ \t]*\(\s*Hugging Face[^)]*\)/gi, "")
    .replace(/[ \t]*[^.!?\n]*\bHugging Face\b[^.!?\n]*\brow\s+\d+\b[^.!?\n]*[.!?]?/gi, "")
    /* Council L28 FE-2 (E6 P2): catalogue descriptions end with a
       provenance sentence ("Demo listing from the … photo set; photo
       is the actual item.") — dataset metadata, not customer copy,
       and it leaked English "Demo listing" into the BN PDP. Strip
       that sentence at render time (stored data untouched), same
       rule as the Hugging Face tail above. */
    .replace(/\s*Demo listing\b[^.]*\.\s*$/, "");
  if (out !== raw)
    out = out
      .replace(/([.!?])[ \t]+[.!?,;:]+(?=[ \t\n]|$)/g, "$1")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/[ \t]+([.!?,;:])/g, "$1")
      .replace(/(^|\n)[ \t]*[.!?,;:]+[ \t]*/g, "$1")
      .replace(/\n{3,}/g, "\n\n");
  return out.trim();
};
/* Loop 19 (V1 P3/P2 404-guard): real product and user ids are UUIDs —
   a legacy/malformed id (e.g. p1001, "me") can never resolve, so skip
   the fetch instead of logging a console 404. The honest not-found
   UI still renders. */
const isUuid = (value) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value ?? ""));
/* Batch A item 7 (FE): demo listings are display-only, never
   purchasable. The catalogue normaliser carries no demo flag today,
   so the marker is the listing name itself ("[DEMO] …" / "… Not for
   Sale"); explicit flags are honoured too if the API starts sending
   one. Description text is NOT matched — provenance tails mention
   demo listings on ordinary products. */
const isDemoProduct = (entry) =>
  Boolean(entry) &&
  (entry.is_demo === true ||
    entry.isDemo === true ||
    entry.not_for_sale === true ||
    entry.notForSale === true ||
    /\[demo\]|not for sale/i.test(String(entry.name ?? entry.product_name ?? "")));
const demoNotForSaleLabel = () =>
  t("Demo — Not for Sale", "ডেমো — বিক্রির জন্য নয়");
/* Loop 19 (V1 P3): PDP "You may also like" rail arrows are dead when
   the rail fits — hide them when there is nothing to scroll, and
   disable the edge arrow at each end otherwise. Re-checked on
   scroll/resize. */
let railArrowsBound = false;
function updateRailArrows() {
  document.querySelectorAll(".pdp-rail-wrap").forEach((wrap) => {
    const rail = wrap.querySelector(".pdp-rail");
    if (!rail) return;
    if (!rail.dataset.railBound) {
      rail.dataset.railBound = "1";
      rail.addEventListener("scroll", updateRailArrows, { passive: true });
    }
    const canScroll = rail.scrollWidth > rail.clientWidth + 1;
    wrap.querySelectorAll(".rail-arrow").forEach((arrow) => {
      const dir = Number(arrow.dataset.value || "0");
      arrow.hidden = !canScroll;
      arrow.disabled =
        !canScroll ||
        (dir < 0 && rail.scrollLeft <= 0) ||
        (dir > 0 && rail.scrollLeft + rail.clientWidth >= rail.scrollWidth - 1);
    });
  });
  if (!railArrowsBound) {
    railArrowsBound = true;
    window.addEventListener("resize", updateRailArrows);
  }
}

/* ---- Backend commerce layer (W4 rewire; NEW ORDER: no demo data) ----
   Commerce state lives ONLY on the server. There is no local cart,
   order history, coins balance, coupon wallet, wishlist, address book,
   payment list, profile, review store or dispute store in this file any
   more: every one of those used to come from localStorage demo rows,
   and all of them are gone. Empty API responses render the existing
   clean empty states.
   Store functions come from ./suite-data.js (W3 contract) and auth UI
   from ./auth.js (W1 contract); product detail / reviews / related /
   protection / address PATCH use ./api.js directly because the store
   contract has no helpers for them (see merge notes). All three modules
   load dynamically, so a missing contract file degrades to an honest
   "not available" notice instead of breaking the whole page. The
   server is the pricing authority: checkout totals are displayed from
   POST /checkout/preview, never recomputed locally. */
const STORE_FNS = ["ensureCatalog","catalogLoadError","getCart","addToCart","setCartQty","removeFromCart","clearCart","checkoutPreview","doCheckout","clearCheckoutKey","getOrders","getOrder","getOrderDetails","deleteOrder","cancelOrder","getInvoice","confirmReceipt","getProtection","getCoins","checkIn","exchangeCoins","getCoupons","validateCoupon","validateCouponsMany","collectCoupon","getWishlist","getSharedWishlist","createWishlistShare","addWishlist","removeWishlist","getProfile","updateProfile","changePassword","getAddresses","addAddress","updateAddress","setDefaultAddress","deleteAddress","getPaymentMethods","addPaymentMethod","setDefaultPaymentMethod","deletePaymentMethod","getNotifications","getUnreadCount","markNotificationRead","markAllNotificationsRead","openDispute","getDisputes","getDispute","getDisputeMessages","replyDispute","followStore","unfollowStore","getFollowStatus","getFollowedStores","getStoreFeedbackSummary","getStoreFeedback","submitIpr","getIpr","listIpr","affiliateSignup","getAffiliateMe","getAffiliateStats","getPublicStats","getServiceRecords"];
let commerce = null;
let commerceMissing = [];
async function loadCommerce() {
  if (commerce) return commerce;
  let store = null, authMod = null, apiMod = null;
  try { store = await import("./suite-data.js"); } catch { store = null; }
  try { authMod = await import("./auth.js"); } catch { authMod = null; }
  try { apiMod = await import("./api.js"); } catch { apiMod = null; }
  const missing = [];
  for (const fn of STORE_FNS) if (typeof store?.[fn] !== "function") missing.push("suite-data.js:" + fn);
  if (typeof authMod?.requireAuth !== "function") missing.push("auth.js:requireAuth");
  if (typeof authMod?.showLogin !== "function") missing.push("auth.js:showLogin");
  if (typeof apiMod?.api !== "function") missing.push("api.js:api");
  commerce = { store, auth: authMod, api: apiMod?.api ?? null, isLoggedIn: apiMod?.isLoggedIn ?? null };
  commerceMissing = missing;
  return commerce;
}
/* FX1 (W12-10/W24-M4): map raw backend/engine errors to friendly
   user-facing messages. Backend validation messages that already read
   as plain language pass through unchanged; only technical strings
   (engine TypeErrors, serde/deserialize text, bare http codes,
   "Failed to fetch", UUIDs) are replaced so a shopper never sees
   `product <uuid> is already in the wishlist` or `Cannot read
   properties of undefined`. */
const TECHNICAL_ERROR_RE =
  /cannot read propert|failed to (fetch|deserialize)|missing field|request failed with status|http_\d+|networkerror|load failed|timed out|operation timed out|typeerror/i;
/* Council L25 FE-2 (E8 P2 / E3 P3-1): backend error messages arrive
   English-only with an envelope prefix ("bad request: …",
   "conflict: …") and used to pass straight into BN toasts — 290
   unique server messages, none reachable by notify()'s local()
   dict. BN path: strip the prefix, map the top user-facing exact /
   templated messages (stock, coupon, coins, cancel/dispute window,
   phone, recipient, validation families) with BN digits for embedded
   numbers, and anything unmapped falls back to a generic Bangla
   error — never raw English, never the prefix. EN path below
   strips the same envelope prefix, message otherwise unchanged. Product names / coupon codes embedded
   in server text are dropped rather than echoed in Latin script;
   the toast's context already names the item/code. */
const BN_ERROR_GENERIC = "কিছু একটা ভুল হয়েছে — আবার চেষ্টা করুন।";
const BN_ERROR_EXACT = {
  "this item is out of stock": "এই পণ্যটি স্টকে নেই।",
  "cart is empty": "কার্ট খালি।",
  "coupon not found": "কুপন পাওয়া যায়নি।",
  "coupon is inactive": "কুপনটি নিষ্ক্রিয়।",
  "coupon has expired": "কুপনের মেয়াদ শেষ হয়ে গেছে।",
  "coupon already redeemed": "কুপনটি ইতিমধ্যে ব্যবহার করা হয়েছে।",
  "coupon already redeemed and cannot be collected again": "কুপনটি ইতিমধ্যে ব্যবহার করা হয়েছে, আবার সংগ্রহ করা যাবে না।",
  "coupon has expired and cannot be collected": "কুপনের মেয়াদ শেষ হয়ে গেছে, সংগ্রহ করা যাবে না।",
  "coupon is inactive and cannot be collected": "কুপনটি নিষ্ক্রিয়, সংগ্রহ করা যাবে না।",
  "coupon code already exists": "এই কুপন কোডটি ইতিমধ্যে আছে।",
  "insufficient coins balance": "যথেষ্ট কয়েন নেই।",
  "already checked in today": "আজ ইতিমধ্যে চেক-ইন করা হয়েছে।",
  "an open dispute already exists for this order": "এই অর্ডারের জন্য ইতিমধ্যে একটি খোলা বিরোধ আছে।",
  "dispute is already resolved": "বিরোধটি ইতিমধ্যে মীমাংসা হয়ে গেছে।",
  "you can only review products from a delivered or completed order": "শুধু পৌঁছে দেওয়া বা সম্পন্ন অর্ডারের পণ্যে রিভিউ দেওয়া যায়।",
  "you already marked this review helpful": "আপনি ইতিমধ্যে এটিকে সহায়ক হিসেবে চিহ্নিত করেছেন।",
  "you can only edit your own review": "শুধু নিজের রিভিউই সম্পাদনা করা যায়।",
  "phone must be a bd mobile number (01xxxxxxxxx)": "সঠিক বাংলাদেশি মোবাইল নম্বর লিখুন (০১ দিয়ে শুরু ১১ সংখ্যা)।",
  "phone must be a valid bangladeshi mobile number (01xxxxxxxxx)": "সঠিক বাংলাদেশি মোবাইল নম্বর লিখুন (০১ দিয়ে শুরু ১১ সংখ্যা)।",
  "store phone must be a bd mobile number (01xxxxxxxxx)": "সঠিক বাংলাদেশি মোবাইল নম্বর লিখুন (০১ দিয়ে শুরু ১১ সংখ্যা)।",
  "recipient is required": "প্রাপকের নাম দেওয়া আবশ্যক।",
  "a phone number is required for delivery": "ডেলিভারির জন্য মোবাইল নম্বর দেওয়া আবশ্যক।",
  "delivery address is required": "ডেলিভারির ঠিকানা দেওয়া আবশ্যক।",
  "new password must be different from the current password": "নতুন পাসওয়ার্ড বর্তমান পাসওয়ার্ডের থেকে আলাদা হতে হবে।",
  "current password is incorrect": "বর্তমান পাসওয়ার্ডটি ভুল — আবার চেষ্টা করুন।",
  /* Batch A: account-OTP verdicts (400 malformed-code path reaches
     friendlyErrorText; the 401s are mapped in apiErrorMessage). */
  "invalid otp code": "কোডটি ভুল — ইমেইল দেখে আবার চেষ্টা করুন, অথবা নতুন কোড চান।",
  "otp code expired": "কোডটির মেয়াদ শেষ — নতুন কোড চান।",
  "email otp confirmation required: request a code and enter it to continue": "আপনার ইমেইলে পাঠানো ৬-সংখ্যার কোডটি লিখুন — অথবা নতুন কোড চান।",
  "password is too common; choose a less predictable password": "পাসওয়ার্ডটি খুব সাধারণ — আরও অনুমান-কঠিন পাসওয়ার্ড বেছে নিন।",
  "nothing to update: provide name and/or phone": "হালনাগাদ করার মতো কিছু নেই — নাম বা মোবাইল নম্বর দিন।",
  "nothing to update: provide rating, title or body": "হালনাগাদ করার মতো কিছু নেই — রেটিং, শিরোনাম বা লেখা দিন।",
  "invalid email address": "সঠিক ইমেইল ঠিকানা লিখুন।",
  "account email is invalid": "সঠিক ইমেইল ঠিকানা লিখুন।",
  "a valid email is required": "সঠিক ইমেইল ঠিকানা লিখুন।",
  "name must not be empty": "নাম দেওয়া আবশ্যক।",
  "an account with this email already exists. sign in instead.": "এই ইমেইলে ইতিমধ্যে অ্যাকাউন্ট আছে। সাইন ইন করুন।",
  "an account with those details already exists": "এই তথ্যে ইতিমধ্যে অ্যাকাউন্ট আছে।",
  "a record with that unique value already exists": "এটি ইতিমধ্যে আছে।",
  "order is already deleted": "অর্ডারটি ইতিমধ্যে মুছে ফেলা হয়েছে।",
  "order is already cancelled": "অর্ডারটি ইতিমধ্যে বাতিল করা হয়েছে।",
  "order status changed before confirmation; please reload and retry": "নিশ্চিত করার আগেই অর্ডারের অবস্থা বদলে গেছে — পৃষ্ঠাটি আবার লোড করে চেষ্টা করুন।",
  "checkout with this idempotency-key is already in progress": "এই চেকআউটটি ইতিমধ্যে চলছে — কিছুক্ষণ অপেক্ষা করুন।",
  "check-in is contended, please try again": "আবার চেষ্টা করুন।",
  "coins exchange is contended, please try again": "আবার চেষ্টা করুন।",
  "there is no pending counter-offer to accept": "গ্রহণ করার মতো কোনো পাল্টা প্রস্তাব নেই।",
  "there is no pending counter-offer to reject": "প্রত্যাখ্যান করার মতো কোনো পাল্টা প্রস্তাব নেই।",
  "cannot accept a counter-offer for a cancelled order": "বাতিল অর্ডারের পাল্টা প্রস্তাব গ্রহণ করা যাবে না।",
  "counter-offer amount is no longer valid for this order": "পাল্টা প্রস্তাবের পরিমাণটি এই অর্ডারের জন্য আর বৈধ নয়।",
  "kyc already under review": "যাচাই ইতিমধ্যে পর্যালোচনায় আছে।",
  "kyc already approved": "যাচাই ইতিমধ্যে অনুমোদিত হয়েছে।",
  "kyc already rejected": "যাচাই ইতিমধ্যে প্রত্যাখ্যান করা হয়েছে।",
  "unsupported image type (jpg, png or webp only)": "ছবির ধরনটি সমর্থিত নয় (শুধু JPG, PNG বা WebP)।",
  "an address field is too long": "ঠিকানার কোনো অংশ খুব লম্বা হয়ে গেছে।",
  "cash on delivery has no last4 digits": "ক্যাশ অন ডেলিভারির শেষ সংখ্যা লাগে না।",
  "question must not be empty": "প্রশ্নটি লিখুন।",
  "body must not be empty": "লেখাটি খালি রাখা যাবে না।",
  "invalid query parameter": BN_ERROR_GENERIC,
  "route not found": "খুঁজে পাওয়া যায়নি।",
  "internal error": BN_ERROR_GENERIC,
  "database error": BN_ERROR_GENERIC,
  "too many requests; try again later": "অনেকবার চেষ্টা করা হয়েছে — কিছুক্ষণ অপেক্ষা করে আবার চেষ্টা করুন।",
  "invalid token": "আপনার সেশন শেষ হয়ে গেছে — আবার সাইন ইন করুন।",
  "missing or malformed authorization header": "আপনার সেশন শেষ হয়ে গেছে — আবার সাইন ইন করুন।",
  "user no longer exists": "আপনার সেশন শেষ হয়ে গেছে — আবার সাইন ইন করুন।",
  "this method is not supported on this route": BN_ERROR_GENERIC,
  "that promo code isn't valid for this order.": "এই প্রোমো কোডটি এই অর্ডারের জন্য বৈধ নয়।",
  "this coupon was already redeemed.": "কুপনটি ইতিমধ্যে ব্যবহার করা হয়েছে।",
  "one of your coupons doesn't apply to this cart.": "আপনার একটি কুপন এই কার্টের জন্য প্রযোজ্য নয়।",
  "only one coupon of the same kind can be used per order. remove one coupon to continue.": "প্রতি অর্ডারে একই ধরনের একটি মাত্র কুপন ব্যবহার করা যায়। একটি কুপন সরিয়ে আবার চেষ্টা করুন।",
  "coupon does not apply to this cart.": "কুপনটি এই কার্টের জন্য প্রযোজ্য নয়।",
  "this coupon gives no discount on this cart.": "এই কুপন এই কার্টে কোনো ছাড় দেয় না।",
};
const BN_ERROR_FIELD = {
  recipient: "প্রাপকের নাম", address_line: "ঠিকানা", address: "ঠিকানা",
  city: "শহর", country: "দেশ", state: "বিভাগ", postal_code: "পোস্টাল কোড",
  code: "কুপন কোড", reason: "কারণ", label: "লেবেল", name: "নাম",
  email: "ইমেইল", message: "বার্তা", payment_method: "পেমেন্ট পদ্ধতি",
  "delivery address": "ডেলিভারির ঠিকানা", holder_name: "হোল্ডারের নাম",
  listing: "তালিকা", kind: "ধরন", category: "বিভাগ", stock: "স্টক",
};
function bnServerErrorText(raw) {
  const msg = String(raw ?? "").trim()
    .replace(/^(?:bad[ _]request|conflict|not[ _]found|unauthorized|forbidden|internal[ _]error|too[ _]many[ _]requests|method[ _]not[ _]allowed|payload[ _]too[ _]large)\s*:\s*/i, "")
    .trim();
  if (!msg) return BN_ERROR_GENERIC;
  /* Already Bangla (client t() fallback / localised server text):
     keep it, digits localised — unless Latin words ride along. */
  if (/[\u0980-\u09FF]/.test(msg) && !/[A-Za-z]{3,}/.test(msg)) return bnDigits(msg);
  const exact = BN_ERROR_EXACT[msg.toLowerCase()];
  if (exact) return exact;
  let m;
  if (/payment_method is required/i.test(msg)) return t("Choose a payment method to place your order.", "অর্ডার দিতে একটি পেমেন্ট পদ্ধতি বাছুন।");
  if (/already in the wishlist/i.test(msg)) return "আপনার উইশলিস্টে আগেই আছে।";
  if ((m = msg.match(/^not enough stock for (?:variant of )?.+ \(stock changed\)$/i)))
    return "স্টক বদলে গেছে — এই পণ্যের যথেষ্ট স্টক নেই।";
  if ((m = msg.match(/^qty for .+ exceeds the allowed maximum \(max ([\d,]+)/i)))
    return `পরিমাণ সর্বোচ্চ সীমা ছাড়িয়ে গেছে (সর্বোচ্চ ${bnDigits(m[1])}টি)।`;
  if (/^all items in your cart are no longer available/i.test(msg))
    return "কার্টের সব পণ্য আর পাওয়া যাচ্ছে না।";
  if (/^coupon .+ is unknown, inactive or expired$/i.test(msg))
    return "কুপনটি অজানা, নিষ্ক্রিয় বা মেয়াদ শেষ।";
  if (/^coupon .+ was already redeemed$/i.test(msg))
    return "কুপনটি ইতিমধ্যে ব্যবহার করা হয়েছে।";
  if ((m = msg.match(/^coupon .+ does not apply: (.+)$/i))) {
    const why = m[1];
    const spend = why.match(/৳([\d,]+)/);
    if (/minimum spend|eligible subtotal/i.test(why) && spend)
      return `এই কুপনের জন্য ন্যূনতম ৳${bnDigits(spend[1])} খরচ প্রয়োজন।`;
    if (/product not in cart/i.test(why)) return "কুপনটি তখনই প্রযোজ্য যখন এর পণ্যটি কার্টে থাকে।";
    if (/no item from that store|store not in cart/i.test(why)) return "কুপনটি তখনই প্রযোজ্য যখন এর দোকানের পণ্য কার্টে থাকে।";
    if (/no discount/i.test(why)) return "এই কুপন এই কার্টে কোনো ছাড় দেয় না।";
    return "কুপনটি এই অর্ডারের জন্য প্রযোজ্য নয়।";
  }
  if ((m = msg.match(/^insufficient coins balance \(have ([\d,]+), need ([\d,]+)\)$/i)))
    return `যথেষ্ট কয়েন নেই (আছে ${bnDigits(m[1])}টি, লাগবে ${bnDigits(m[2])}টি)।`;
  if ((m = msg.match(/^coins must be a multiple of ([\d,]+), at least ([\d,]+)/i)))
    return `কয়েন ${bnDigits(m[1])}-এর গুণিতক হতে হবে, কমপক্ষে ${bnDigits(m[2])}টি।`;
  if (/^only placed or confirmed orders can be cancelled/i.test(msg))
    return "শুধু দেওয়া বা নিশ্চিত করা অর্ডার বাতিল করা যায়।";
  if (/^only a shipped or delivered order can be confirmed received/i.test(msg))
    return "শুধু পাঠানো বা পৌঁছে দেওয়া অর্ডারের প্রাপ্তি নিশ্চিত করা যায়।";
  if ((m = msg.match(/^the ([\d,]+)-day buyer-protection window/i)))
    return `এই অর্ডারের ${bnDigits(m[1])} দিনের ক্রেতা-সুরক্ষা সময় শেষ হয়ে গেছে।`;
  if (/^cannot open a dispute for an order in status/i.test(msg))
    return "এই অবস্থায় থাকা অর্ডারের জন্য বিরোধ খোলা যাবে না।";
  if (/^cannot reply to a dispute in status/i.test(msg))
    return "এই অবস্থায় থাকা বিরোধে উত্তর দেওয়া যাবে না।";
  if ((m = msg.match(/^amount exceeds available balance ৳([\d,]+(?:\.\d+)?)/i)))
    return `পরিমাণটি পাওয়া ব্যালেন্স ৳${bnDigits(m[1])} ছাড়িয়ে গেছে।`;
  if ((m = msg.match(/^image too large \(max ([\d,]+) MB\)/i)))
    return `ছবিটি খুব বড় (সর্বোচ্চ ${bnDigits(m[1])} MB)।`;
  if (/^uploaded file is not a valid image/i.test(msg))
    return "আপলোড করা ফাইলটি বৈধ ছবি নয়।";
  if ((m = msg.match(/^request body too large \(max ([\d,]+) MB\)/i)))
    return `অনুরোধটি খুব বড় (সর্বোচ্চ ${bnDigits(m[1])} MB)।`;
  if (/^too many uploads in progress/i.test(msg))
    return "অনেকগুলো আপলোড চলছে — কয়েক সেকেন্ড পরে আবার চেষ্টা করুন।";
  if ((m = msg.match(/^missing required field: (.+)$/i)))
    return `${BN_ERROR_FIELD[m[1].trim().toLowerCase()] ?? "প্রয়োজনীয় তথ্য"} দেওয়া আবশ্যক।`;
  /* Validation families. */
  if ((m = msg.match(/^(.+?) is required(?: \(max [\d,]+ (?:chars|characters)\))?$/i)))
    return `${BN_ERROR_FIELD[m[1].trim().toLowerCase()] ?? "প্রয়োজনীয় তথ্য"} দেওয়া আবশ্যক।`;
  if (/^codes required/i.test(msg)) return "কুপন কোড দেওয়া আবশ্যক।";
  if (/^items required/i.test(msg)) return "কার্টে পণ্য যোগ করুন।";
  if ((m = msg.match(/must be at most ([\d,]+) (?:characters|chars)/i)))
    return `লেখাটি সর্বোচ্চ ${bnDigits(m[1])} অক্ষরের হতে হবে।`;
  if ((m = msg.match(/is too long \(max ([\d,]+) (?:chars|characters)\)/i)))
    return `লেখাটি খুব লম্বা (সর্বোচ্চ ${bnDigits(m[1])} অক্ষর)।`;
  if ((m = msg.match(/^at most ([\d,]+) (.+?)(?: are allowed)?$/i)))
    return `সর্বোচ্চ ${bnDigits(m[1])}টি পর্যন্ত দেওয়া যাবে।`;
  if ((m = msg.match(/must be between ([\d,]+) and ([\d,]+)/i)))
    return `মানটি ${bnDigits(m[1])} থেকে ${bnDigits(m[2])}-এর মধ্যে হতে হবে।`;
  if ((m = msg.match(/must be at least ([\d,]+)/i)))
    return `কমপক্ষে ${bnDigits(m[1])} হতে হবে।`;
  if ((m = msg.match(/^rating must be between ([\d,]+) and ([\d,]+)/i)))
    return `রেটিং ${bnDigits(m[1])} থেকে ${bnDigits(m[2])}-এর মধ্যে হতে হবে।`;
  if (/^last4 must be exactly 4 digits/i.test(msg))
    return "শেষ ৪টি সংখ্যা ঠিকভাবে লিখুন।";
  if (/^postal_code must be/i.test(msg))
    return "পোস্টাল কোডটি সঠিকভাবে লিখুন।";
  if (/cannot delete your account while your store has active orders/i.test(msg))
    return "আপনার দোকানে চলমান অর্ডার থাকায় অ্যাকাউন্ট মুছা যাবে না — আগে সেগুলো শেষ বা বাতিল করুন, তারপর আবার চেষ্টা করুন।";
  if (/cannot delete your account/i.test(msg))
    return "এখন অ্যাকাউন্ট মুছা যাবে না — চলমান অর্ডার বা বিরোধ শেষ করে আবার চেষ্টা করুন।";
  if (/payment_method is required/i.test(msg)) return "অর্ডার দিতে একটি পেমেন্ট পদ্ধতি বাছুন।";
  if (/evidence URL must be/i.test(msg))
    return "প্রমাণের লিংকটি সঠিক ওয়েব ঠিকানা হতে হবে।";
  if (/must be a valid email address/i.test(msg))
    return "সঠিক ইমেইল ঠিকানা লিখুন।";
  if (/^qty must be/i.test(msg)) return "পরিমাণ কমপক্ষে ১ হতে হবে।";
  if (/\bnot found\b/i.test(msg)) return "খুঁজে পাওয়া যায়নি।";
  if (/already exists/i.test(msg)) return "এটি ইতিমধ্যে আছে।";
  if (/\binvalid\b/i.test(msg)) return "তথ্যটি সঠিক নয় — আবার দেখে চেষ্টা করুন।";
  if (TECHNICAL_ERROR_RE.test(msg) || /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(msg))
    return BN_ERROR_GENERIC;
  return BN_ERROR_GENERIC;
}
/* Council L27 FE-2: EN server messages arrive lowercase ("cart is
   empty", "coupon not found") and read as unfinished in a toast.
   Capitalise the first letter on the EN path only; BN has no case
   and is returned untouched. Leading quotes/brackets are skipped. */
const capitalizeFirst = (text) =>
  String(text ?? "").replace(/^(\s*["'“‘(\[]*)([a-z])/, (_, pre, ch) => pre + ch.toUpperCase());
function friendlyErrorText(message) {
  /* Council L26 FE-2: EN toasts also drop the backend envelope
     prefix ("bad request: …" / "conflict: …"); the rest of the
     message is unchanged. BN path strips its wider prefix set. */
  const msg = String(message ?? "").replace(/^(?:bad request|conflict)\s*:\s*/i, "");
  if (storeLanguage() === "bn") return bnServerErrorText(msg);
  if (/already in the wishlist/i.test(msg)) return t("Already in your wishlist.", "আপনার উইশলিস্টে আগেই আছে।");
  if (/already exists/i.test(msg)) return capitalizeFirst(msg);
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(msg))
    return t("Something went wrong — please try again.", "কিছু একটা ভুল হয়েছে — আবার চেষ্টা করুন।");
  if (TECHNICAL_ERROR_RE.test(msg))
    return t("Something went wrong — please try again.", "কিছু একটা ভুল হয়েছে — আবার চেষ্টা করুন।");
  return capitalizeFirst(msg);
}
function apiErrorMessage(err) {
  if (!err) return t("Something went wrong.", "কিছু একটা ভুল হয়েছে।");
  if (typeof err === "string") return friendlyErrorText(err);
  const status = err.status ?? null;
  if (status === 0 || err.code === "network_error")
    return t("Couldn't reach Nook — check your connection and try again.", "Nook-এ পৌঁছানো যায়নি — আপনার সংযোগ দেখে আবার চেষ্টা করুন।");
  if (status === 429)
    return t("Too many tries — please wait a moment and try again.", "অনেকবার চেষ্টা করা হয়েছে — কিছুক্ষণ অপেক্ষা করে আবার চেষ্টা করুন।");
  /* Council L6 (S-FE-2, E3-P1-1): a 401 is not always a dead session —
     a wrong current password 401s with the server's own verdict while
     the token is still valid. Surface that verdict (localized) instead
     of "Your session expired"; only a genuine session 401 keeps the
     expired-session message. api.js already leaves the token alone
     for credential 401s. */
  if (status === 401) {
    if (/current password is incorrect/i.test(err.message ?? ""))
      return t("Current password is incorrect — please try again.", "বর্তমান পাসওয়ার্ডটি ভুল — আবার চেষ্টা করুন।");
    /* Batch A: social-only account-OTP verdicts are credential
       401s too (api.js keeps the session) — name the fix, never
       "session expired". */
    if (/email otp confirmation required/i.test(err.message ?? ""))
      return t("Enter the 6-digit code sent to your email — or request a new code.", "আপনার ইমেইলে পাঠানো ৬-সংখ্যার কোডটি লিখুন — অথবা নতুন কোড চান।");
    if (/otp code expired/i.test(err.message ?? ""))
      return t("That code has expired — request a new code.", "কোডটির মেয়াদ শেষ — নতুন কোড চান।");
    if (/invalid otp code/i.test(err.message ?? ""))
      return t("That code is wrong — check your email and try again, or request a new code.", "কোডটি ভুল — ইমেইল দেখে আবার চেষ্টা করুন, অথবা নতুন কোড চান।");
    return t("Your session expired — please sign in again.", "আপনার সেশন শেষ হয়ে গেছে — আবার সাইন ইন করুন।");
  }
  if (status === 403)
    return friendlyErrorText(
      err.message || t("You don't have access to do that.", "এটি করার অনুমতি আপনার নেই।"),
    );
  if (status >= 500)
    return t("Nook is having trouble right now — please try again in a moment.", "Nook-এ এখন সমস্যা হচ্ছে — কিছুক্ষণ পর আবার চেষ্টা করুন।");
  return friendlyErrorText(
    err.message || err.code || t("Request failed" + (status ? " (" + status + ")" : ""), "অনুরোধ ব্যর্থ হয়েছে" + (status ? " (" + bnDigits(status) + ")" : "")),
  );
}
function apiErrorStatus(err) { return err?.status ?? null; }
async function isAuthed() {
  const c = await loadCommerce();
  try { return Boolean(c.isLoggedIn?.()); } catch { return false; }
}
async function ensureLoggedIn() {
  /* Batch A item 3: a guest Add to Cart / Buy Now opens the sign-in
     modal in place — the page must not jump to the top. auth.js
     restores focus to the header account button on close without
     preventScroll, which scrolls the page to y=0. Capture the
     scroll position + trigger before opening and restore both
     (preventScroll) when the dialog closes; this listener is
     registered after auth.js's, so it runs after that focus. */
  const scrollYBefore = window.scrollY;
  const trigger = document.activeElement;
  const c = await loadCommerce();
  if (typeof c.auth?.requireAuth === "function") {
    const dlgBefore = document.getElementById("suite-dialog");
    const authAlreadyOpen = Boolean(dlgBefore?.open && dlgBefore.classList.contains("auth-premium"));
    const ok = c.auth.requireAuth();
    if (!ok && !authAlreadyOpen) {
      const dlg = document.getElementById("suite-dialog");
      if (dlg?.open) {
        dlg.addEventListener("close", () => {
          window.scrollTo({ top: scrollYBefore, left: 0, behavior: "instant" });
          if (trigger?.isConnected) trigger.focus({ preventScroll: true });
          requestAnimationFrame(() =>
            window.scrollTo({ top: scrollYBefore, left: 0, behavior: "instant" }),
          );
        }, { once: true });
      }
    }
    return ok;
  }
  notify("Sign-in is not available yet — please try again shortly.");
  return false;
}
function showSignIn() {
  void loadCommerce().then((c) => {
    if (typeof c.auth?.showLogin === "function") c.auth.showLogin();
    else notify("Sign-in is not available yet — please try again shortly.");
  });
}
function signInEmpty(title, noteText, { continueShopping = false, offlineBanner = false } = {}) {
  /* Council L1: guest cart/checkout (and order) pages had no <h1> —
     the empty-state card used an <h2>. The page heading is the H1;
     the card below it only holds the sign-in button.
     Council L2 (S-FE-2): the card was a ~500px empty white void with
     one small pill. It is now a compact card (gate-card) with both
     actions — Sign in and Create account — instead of a void.
     Loop 27 FE-2 r2: guest cart/wishlist gates were still a dead end
     for shoppers who don't want an account yet — opt-in Continue
     shopping CTA back to the home catalogue, same wording as FE-1's
     drawer CTA (local() → "কেনাকাটা চালিয়ে যান" in BN). .quiet is
     min-height:44px (suite.css), so the touch target holds. */
  return crumb(title) + heading(title) + (offlineBanner ? checkoutOfflineBannerHTML() : "") + `<div class="surface empty-suite gate-card"><p class="muted">${esc(local(noteText))}</p><div class="pdp-shortcuts gate-actions"><button type="button" class="solid" data-do="sign-in">${local("Sign in")}</button><button type="button" class="quiet" data-do="register">${local("Create account")}</button>${continueShopping ? `<a class="quiet" href="/">${esc(local("Continue shopping"))}</a>` : ""}</div></div>`;
}
/* Server state caches (in-memory only — nothing commerce-related is
   persisted locally). `authedNow` is set by prefetchCommerce before
   every render, so the sync render functions can branch on it. */
let authedNow = false;
/* Parallel-copy D3-01 port: no prefetch may hang the page forever.
   Account/Q&A fetches race an 8s timeout and fall back to an honest
   error state with retry instead of an endless skeleton. (Main
   already fetched the account jobs in parallel — Council L7 — the
   missing half was the bound + error surface.) */
const FETCH_TIMEOUT_MS = 8000;
function withTimeout(promise, ms = FETCH_TIMEOUT_MS) {
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), ms)),
  ]);
}
let accountLoadError = false;
/* Council L37 FE-2 r2 (FE-3 handoff, E3 P3-4): the auth/me failure
   status rides alongside the boolean — a 429 used to render the
   same "Check your connection" copy as a 500/network drop. */
let accountLoadErrorStatus = null;
let wishlistLoadError = false;
let serverCart = null, serverOrders = null, serverOrderDetails = {}, serverProfile = null;
/* Council L2 (S-FE-2): cart-load outcome — a failed GET /cart must
   render a loading/error state, never an empty cart. serverCart stays
   null until the first successful load, so "no data + last fetch
   failed" is the error signal; a stale-but-present cart still renders. */
let serverCartLoaded = false, serverCartError = false;
/* Council L19 FE-2 (E4 P3): when prefetchCommerce last fetched the
   cart successfully — the seller boot-repaint guard below reuses a
   <30s-old cart instead of re-firing GET /cart on boot's 2nd paint. */
let lastCartFetchedAt = 0;
let serverAddresses = [], serverPayments = [], serverCoins = null, serverCoupons = null;
/* L39 FE-2 (F2-1): addresses/payments load failure is unknown, never
   an empty list — checkout/account render alert+retry (below). */
let serverAddressesError = false, serverPaymentsError = false;
let serverWishlist = null, serverNotifications = null, serverUnread = 0, serverDisputes = null;
/* L38 FE-2 (F2-4): disputes load failure + dedupe stamp — a 500
   rendered the fake "No disputes opened" empty state and fired
   disputes x4 / orders x2 (api auto-retry x boot repaints). */
let serverDisputesError = false, lastDisputesFetchedAt = 0;
/* Council L11 FE-2b: when serverUnread was last fetched successfully.
   boot() paints twice, so initial account entry fired unread-count
   twice; prefetchCommerce reuses a <20s-old count instead. Any
   mark-read (markNotifReadLocal) or logout resets this to 0, so a
   count that can have changed is always refetched. */
let serverUnreadFetchedAt = 0;
/* L29 FE-2 (E3 P2): notifications/unread load failure — tab shows
   role=alert + retry, never a silent empty inbox / zero badge. */
let serverNotificationsError = false, serverUnreadError = false;
/* Council L14 FE-2 (E3 P3): account double-fetch + unknown ?tab=.
   boot() paints twice (paint 1, then again after catalogue/depts
   settle) and every paint re-ran the whole account prefetch —
   overview fired 31 API requests for 16 unique. Data-arrival
   repaints (paint({bootRepaint:true}) — boot's final call, and
   since L15 the recent tab's catalogue-settle repaint) reuse the
   first paint's account data when it is the same tab
   and <30s old; every user-driven repaint (tab switch, mark-read,
   profile/address/payment mutation, pager) still refetches, so no
   mutation can paint stale. lastAccountPrefetch is stamped at the
   end of a completed account prefetch. */
let lastAccountPrefetch = null;
const ACCOUNT_TABS = ["overview","saved","profile","addresses","payment","notifications","coupons","coins","followed","recent","settings"];
/* Legacy aliases keep their location.replace redirects in
   accountPage(); anything else unknown used to silently render
   Overview under the bogus URL (and prefetch fetched no overview
   data for it). Normalize the URL in place — replaceState, no
   reload, no extra fetch — and re-derive `p` so prefetch + render
   agree on Overview. An absent tab stays absent (Overview). */
function normalizeAccountTab() {
  const raw = p.get("tab");
  if (!raw || ACCOUNT_TABS.includes(raw) || ["orders","wishlist","disputes"].includes(raw))
    return raw || "overview";
  const params = new URLSearchParams(location.search);
  params.set("tab", "overview");
  try { history.replaceState(null, "", location.pathname + "?" + params.toString() + location.hash); } catch {}
  p = new URLSearchParams(location.search);
  return "overview";
}
/* Council L6 (S-FE-2, E3-P2-2): how many notification pages the
   account tab has loaded (100 rows each). "Load more" bumps it and
   repaints. Council L10 FE-2 (P3-4): prefetch APPENDS only the
   pages past the cached tail — it used to re-fetch pages
   1..notifPage on every click (click 6 = 8 requests, rows stalled
   under load). The cache (serverNotifications, tagged with owner
   id + language) is dropped when leaving the tab/view or logging
   out, so a fresh visit still fetches page 1; mark-read updates
   the cached rows in place (markNotifReadLocal). */
let notifPage = 1;
function markNotifReadLocal(id) {
  /* L38 FE-2 (F2-5): update the sidebar badge NOW — decrement the
     known unread count by the rows that flip (mark-all = 0) and
     stamp it fresh, so the repaint's <20s reuse keeps this count
     instead of a refetch painting the pre-mark value back. */
  const list = serverNotifications?.items;
  let flipped = 0;
  if (Array.isArray(list))
    for (const n of list)
      if ((id == null || String(n.id) === String(id)) && !n.read) { n.read = true; flipped++; }
  if (id == null) serverUnread = 0;
  else serverUnread = Math.max(0, serverUnread - Math.max(flipped, 1));
  serverUnreadFetchedAt = Date.now();
  serverUnreadError = false;
}
async function loadDisputes(s, { force = false } = {}) {
  if (typeof s?.getDisputes !== "function") return;
  if (!force && Date.now() - lastDisputesFetchedAt < 30000) return;
  lastDisputesFetchedAt = Date.now();
  try {
    const dp = await s.getDisputes(undefined, { noRetry: true });
    serverDisputes = Array.isArray(dp) ? dp : (dp?.items ?? []);
    serverDisputesError = false;
  } catch { serverDisputesError = true; if (!Array.isArray(serverDisputes)) serverDisputes = []; }
}
let disputeMessages = {}, disputeMessagesLoading = {}, disputeMessagesError = {};
/* Slice B4: the server's followed-stores list (GET
   /users/me/followed-stores) — the source of truth for follows. The
   localStorage "followed-stores" set is only a cache mirror so the
   PDP follow button can render synchronously; it is overwritten
   from the server whenever the list is fetched (see
   syncFollowedStores), and the store page is the authority when
   the two disagree. */
let serverFollowedStores = null;
/* Council L3 (S-FE-2): followed-stores fetch outcome — a failed GET
   /users/me/followed-stores must render a retry/error state, never
   "No stores followed" (the 02:08 restart 502'd the fetch while the
   buyer follows 1 store). serverFollowedStores stays null until the
   first successful load, so "no data + last fetch failed" is the
   error signal, same as serverCart/serverCartError. */
let serverFollowedStoresError = false;
/* Council L3 (S-FE-2): orders-list fetch outcome — same class: a
   failed GET /orders must show a retry state, never "No orders yet". */
let serverOrdersError = false;
/* Council L3 (S-FE-2): which orders list the background detail /
   disputes load already ran for (tab|page|filters) — a repaint must
   not re-fire it, and the detail cache survives repaints of the
   same list. */
let ordersSecondaryFor = "";
/* Council L3 (S-FE-2): the background order-detail load is in flight
   — rows render "Loading items…" meanwhile, not the failure copy. */
let orderDetailsLoading = false;
/* L12 P2: in-flight Add-to-cart guard — a rapid double-click used to
   fire two POSTs and land qty 2. One in-flight add per line key
   (product|variant).
   Council L7 (S-FE-2, E2-P3-2): the old guard ALSO disabled the
   button until the POST settled — under load a click landing in that
   ~500 ms window never fired at all and was dropped silently (1 in 3
   double-add attempts). The button is no longer `disabled` (a disabled
   button swallows the click before any handler can see it); it gets
   aria-disabled + .is-adding instead, so every click reaches the
   guard and gets an answer:
   - every click while busy is collapsed with an "Adding to your
     cart…" toast instead of silence;
   Council L13 (FE-2, E2 P2): the L7 queue + a 350 ms window anchored
   to the FIRST click let a sustained burst (12 clicks ~30 ms apart)
   queue a second add, then a third — qty 3 from one intended add.
   Clicks while busy are therefore NEVER queued, and each one
   re-anchors the quiet window: the guard releases only after the
   POST settles AND 400 ms pass with no further click on that key
   (and at least the L12 300 ms post-settle debounce). A deliberate
   re-add after that quiet settle is a fresh add, as before. */
const addCartBusy = new Set();
const addCartLastClickAt = new Map();
const ADD_CART_QUIET_MS = 400;
function setAddCartBusyState(control, busy) {
  if (!control?.isConnected) return;
  control.classList.toggle("is-adding", busy);
  if (busy) control.setAttribute("aria-disabled", "true");
  else control.removeAttribute("aria-disabled");
}
function guardAddCart(key, control, run) {
  addCartLastClickAt.set(key, Date.now());
  if (addCartBusy.has(key)) { notify("Adding to your cart…"); return; }
  addCartBusy.add(key);
  setAddCartBusyState(control, true);
  void (async () => {
    try { await run(); } finally {
      /* Release only once settled + quiet: re-check until 400 ms
         have passed since the LAST click on this key (a burst that
         outlasts the POST keeps extending the window), with the
         L12 300 ms post-settle floor. */
      const settledAt = Date.now();
      const release = () => {
        const wait = Math.max(
          settledAt + 300 - Date.now(),
          (addCartLastClickAt.get(key) ?? 0) + ADD_CART_QUIET_MS - Date.now(),
        );
        if (wait > 0) { setTimeout(release, wait); return; }
        addCartBusy.delete(key);
        addCartLastClickAt.delete(key);
        setAddCartBusyState(control, false);
      };
      setTimeout(release, 300);
    }
  })();
}

/* Cart Add 1 (shadcnblocks): bag icon + label swaps to check +
   Added on success, resets after 2s. */
const NK_BAG_ICO = `<svg class="nk-ca-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 7h15l-1.5 9h-12z"/><path d="M6 7L5 3H2"/><circle cx="9" cy="20" r="1.6"/><circle cx="18" cy="20" r="1.6"/></svg>`;
const NK_CHECK_ICO = `<svg class="nk-ca-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg>`;
function nkCartAdded(control) {
  if (!control?.isConnected || control.disabled) return;
  if (control.dataset.nkAdded) return;
  control.dataset.nkAdded = "1";
  const original = control.innerHTML;
  control.classList.add("is-added");
  control.innerHTML = `${NK_CHECK_ICO}<span>${esc(local("Added"))}</span>`;
  setTimeout(() => {
    if (!control.isConnected) return;
    control.classList.remove("is-added");
    control.innerHTML = original;
    delete control.dataset.nkAdded;
  }, 2000);
}
/* FX1 (W12-17): one in-flight submit per form type — a rapid
   double-click / double Enter on ANY document-submit form (coupon,
   coins exchange, dispute, review, checkout, seller forms) is ignored
   while the first submit is still running, and the submitter stays
   disabled until it settles. Held in the submit handler's finally. */
const submitBusy = new Set();
/* FX1 (P2-29): in-flight wishlist-save guard, one per product — a
   double-click used to fire two addWishlist POSTs and toast the
   confusing "Already in your wishlist" for the second one. */
const wishlistSaveBusy = new Set();
/* Council L1 (E05 P2): the PDP/quick-view wishlist toggle decided
   add-vs-remove from the local `saved` set and toasted optimistically
   — a toggle landing while the previous request was still in flight
   left button + toast disagreeing with the server until a reload.
   After every toggle, re-read the server wishlist and derive the
   button + toast from THAT, never from the pre-click guess. */
async function reconcileWishlist(productId) {
  try {
    const c = await loadCommerce();
    if (typeof c.store.getWishlist !== "function") return saved.has(productId);
    const w = await c.store.getWishlist();
    const wl = Array.isArray(w) ? w : (w?.items ?? []);
    saved = new Set(wl.map((x) => x.product_id));
  } catch { /* keep the optimistic local state on a failed re-read */ }
  return saved.has(productId);
}
function paintSaveButtons(productId, isSaved) {
  /* Council L3: the PDP wishlist button carries a heart icon — set
     innerHTML (icon + label), not textContent, or the icon is wiped
     on every toggle. */
  document.querySelectorAll(`[data-do="save"][data-value="${CSS.escape(productId)}"]`).forEach((b) => { if (b.classList.contains("pdpx-card-heart")) { b.innerHTML = ico("heart"); b.setAttribute("aria-label", local(isSaved ? "Saved to wishlist" : "Save to wishlist")); } else b.innerHTML = `${ico("heart")}<span class="nk-bg-label">${esc(local(isSaved ? "Saved to wishlist" : "Save to wishlist"))}</span>`; b.setAttribute("aria-pressed", String(isSaved)); });
  document.querySelectorAll(`[data-do="qv-save"][data-value="${CSS.escape(productId)}"]`).forEach((b) => { b.textContent = isSaved ? "♥ " + local("Saved") : "♡ " + local("Save"); });
}
/* FX1 (P2-29): quick-view generation counter — two rapid "See
   preview" clicks used to race, and the last fetch to resolve won
   the modal even when it was the earlier click. */
let qvSeq = 0;
let serverOrderStatusCounts = null, serverCoinsLedger = null;
let ordersCountsFetchedAt = 0; /* My Orders redesign: tab-count cache */
/* Council L28 FE-2 (E3 P2): a failed coins/ledger fetch used to
   render as a 0 balance with live check-in/exchange. Track the
   failure so coinsWallet() shows an honest error + retry and
   disables the actions; the stamps dedupe repeat paints inside
   30s (coins+ledger each fired x2 on one load). Mutations
   (check-in/exchange) and the retry button clear the stamps. */
let coinsLoadError = false, coinsLedgerLoadError = false;
/* L34 FE-2 (E2 P2): coupons wallet load failure — never the empty-wallet
   masquerade; stale rows (if any) stay, banner + retry render instead. */
let couponsLoadError = false;
let lastCoinsFetchedAt = 0, lastCoinsLedgerFetchedAt = 0;
/* Council L28 FE-2 (E3 P3): orders boot/secondary repaints reuse a
   <30s successful list prefetch for the same tab/page/filters
   instead of refetching orders+cart (19 API calls on one load). */
let lastOrdersPrefetch = null;
/* Last coins→coupon exchange on this page (POST /coins/exchange
   response), shown in the coins tab until the next paint clears it. */
let lastExchange = null;
let serverPreviews = null, serverPreviewError = "";
/* Council L9 (FE-2, E2-P2-1): checkout double-preview dedupe. boot()
   paints twice (once at once, once after the catalogue lands) and
   every paint re-ran the whole checkout prefetch cycle
   (cart/addresses/coins/payment/coupons -> preview), so a second
   byte-identical preview fired seconds after the total painted.
   checkoutPrefetchDone marks a completed entry prefetch: repaints
   inside the same checkout visit skip the cycle (coupon/ship/city/
   coins changes reprice via refreshCheckoutTotal, never paint;
   saving a new address clears the flag so its paint refetches).
   lastPreviewKey is the belt to that brace: an exact-repeat preview
   (same payload + same cart) with a good preview already held is
   not re-sent. Any real change alters the key and reprices. */
let checkoutPrefetchDone = false;
let lastPreviewKey = "";
/* L35 FE-2 (E2 P3 preview500 x2): a failed preview for the SAME
   key is latched — boot repaint / repaints re-show the banner
   without re-POSTing. Manual Try again, a cart/coupon/address/
   shipping change (new key), or entering checkout clears it.
   Concurrent calls for one key single-flight. */
let lastPreviewErrorKey = "";
let lastPreviewErrorMsg = "";
let previewInFlight = null;
/* FE-2: server notification prefs (GET/PATCH /users/me/notifications)
   and the ids of the signed-in buyer's own reviews (PATCH /reviews/:id). */
let serverNotifPrefs = null, serverOwnReviewIds = new Set();
let serverProductDetail = null, serverReviews = null, serverRelated = null;
/* L40 FE-2 (E2): helpful-vote in-flight + voted sets — a rapid
   double-click fired 2 POSTs; the button now disables synchronously
   and a voted review stays pressed/disabled across re-renders. */
const helpfulInFlight = new Set();
const helpfulVoted = new Set();
/* L38 FE-2 (F2-1): reviews load failure — a 500 used to render as
   a genuine zero ("Customer Reviews (0)", chips All (0)) with no
   alert/retry, contradicting the histogram summary. */
let serverReviewsError = false;
/* Loop 7 (I2): live store-feedback summary for the PDP's store —
   GET /stores (the registry storeFor() reads) carries no feedback,
   so the PDP store card always read "Not rated yet" while the
   storefront black bar showed the live feedback.avg_rating. */
let serverStoreFeedback = null;
let serverOrderDetail = null, serverOrderProtection = null, serverPlacedOrders = [];
let serverOrdersTotalPages = 1;
let paintSeq = 0;
function syncLocalCart(cartResp) {
  const next = {};
  for (const group of cartResp?.stores ?? []) for (const line of group.lines ?? []) next[line.product_id] = line.qty;
  cart = next;
  /* F100-L11 W1: keep serverCart on the same snapshot. It used to hold
     the pre-add (or empty) snapshot after a cart write, so addCart()'s
     toast read the post-add line from stale state and computed "Added
     0" / "Added -1" while the server had really added the item. Every
     caller passes a full CartResponse (getCart/add/set/remove/clear),
     so adopting it here keeps cartLineFor/allCartLines fresh after
     every cart write. */
  if (Array.isArray(cartResp?.stores)) serverCart = cartResp;
  paintHeader();
}
function cartLineFor(productId) {
  for (const group of serverCart?.stores ?? []) for (const line of group.lines ?? []) if (line.product_id === productId) return line;
  return null;
}
/* Council L6 (S-FE-2, E3-P3): the same product added twice made 2
   cart lines — a variant-less add (quick-add) and a variant add (PDP)
   are distinct (product, variant) keys server-side, so the backend
   merges only same-variant adds (its add_to_cart already merges those
   — no backend change is owed). Merge on the frontend instead:
   - a no-variant add bumps the product's existing line (any variant)
     instead of opening a second line;
   - a variant add folds a stray variant-less line into the chosen
     variant (remove the bare line, re-add with the combined qty).
   Different chosen variants stay separate lines — S vs M are
   different SKUs, and the backend merges same-variant adds itself. */
async function mergeAwareAddToCart(store, productId, amount, variantId) {
  const lines = allCartLines().filter((l) => l.product_id === productId);
  if (!variantId) {
    const existing = lines[0];
    if (existing) return store.setCartQty(productId, (existing.qty ?? 0) + amount, existing.variant_id ?? undefined);
    return store.addToCart(productId, amount);
  }
  const nullLine = lines.find((l) => !l.variant_id);
  if (nullLine && !lines.some((l) => (l.variant_id ?? "") === variantId)) {
    await store.removeFromCart(productId);
    return store.addToCart(productId, (nullLine.qty ?? 0) + amount, variantId);
  }
  return store.addToCart(productId, amount, variantId);
}
function checkoutItemsPayload() {
  /* Loop 13 P2: validate must price the VARIANT (e.g. size M +৳100),
     not the base price — the backend accepts variant_id (Loop 12 P3
     backend) but this payload used to omit it, so the manual-apply
     status showed the base-price discount (৳46) while checkout
     charged the variant discount (৳66). Build from the selected
     server cart lines, which carry variant_id per line (the local
     `cart` map is product-id keyed and collapses two variants of one
     product into one entry). Falls back to the old map shape only
     when the server cart has no lines yet. */
  const lines = selectedCartLines();
  if (lines.length)
    return lines.map((l) => ({
      product_id: l.product_id,
      ...(l.variant_id ? { variant_id: l.variant_id } : {}),
      qty: l.qty,
    }));
  return Object.entries(cart).map(([key, qty]) => ({ product_id: key.split(":")[0], qty }));
}
/* Council L4 (FX4-FE-A, BE-2): single-code validate goes through
   POST /coupons/validate-many with one code (results[0] has the exact
   POST /validate shape). validateCouponsMany() itself falls back to
   sequential validate on a pre-BE-2 backend, so this is the only
   validate path suite.js uses now; the direct validateCoupon() export
   stays for market.js. */
async function validateOneCoupon(store, code, items) {
  if (typeof store?.validateCouponsMany === "function") {
    const many = await store.validateCouponsMany([code], items);
    return many?.results?.[0] ?? null;
  }
  return store.validateCoupon(code, items);
}

/* ---- PK-E (Phase 2, Wave 2 slot 3): cart selection + held lines ----
   The backend checkout/preview take the WHOLE server cart — there is
   no items/selection field on POST /checkout or /checkout/preview
   (CheckoutBody is address_id/phone/city/shipping_method/coupon_codes/
   use_coins/payment_method only). Selection is therefore enforced by
   HOLDING unselected lines: they are removed from the server cart and
   stashed (localStorage "held-cart-lines": {product_id, variant_id,
   qty}) before entering checkout, so the preview, totals and checkout
   see only the selected items. Held lines are restored after a
   successful checkout and whenever the buyer leaves checkout without
   placing the order (next paint of any other view, and on the next
   cart visit after a closed tab — the stash survives reloads). If a
   restore fails (e.g. the item sold out meanwhile) the line stays
   stashed and the cart page says so honestly instead of silently
   dropping it. Buy Now uses the same mechanism: it selects only the
   Buy-Now line, so checkout contains just that item and the cart is
   otherwise untouched. */
const cartLineKey = (line) => `${line.product_id}|${line.variant_id ?? ""}`;
function allCartLines() {
  const lines = [];
  for (const g of serverCart?.stores ?? []) for (const l of g.lines ?? []) lines.push(l);
  return lines;
}
/* Council L20 FIX-FE2 (E2 P2): selection checkboxes were dead —
   syncCartSelection() re-added EVERY cart line missing from
   cartSelection on each render, undoing the change handler's delete
   in the same paint. "Missing from selection" conflated two states:
   a genuinely new line (seed it selected) and a line the buyer
   explicitly deselected (leave it deselected). cartSelectionKnown
   separates them: it remembers every line key the cart has shown,
   so sync seeds only keys it has never seen. Both sets persist
   (cart-selection + cart-selection-known) so deselection survives
   re-renders, qty changes and reloads. Pruning: keys no longer in
   the cart are forgotten from both sets — a later re-add is a new
   line and seeds selected — EXCEPT held lines (set aside for
   checkout): their known/selection state is kept while they are out
   of the server cart, so restore never resurrects a deselection.
   When the cart has not loaded yet (serverCart null: first paint,
   guest, load error) sync is a no-op — pruning against an unknown
   cart would wipe the persisted deselection before the real cart
   lands. */
let cartSelection = new Set(read("cart-selection", []));
let cartSelectionKnown = new Set(read("cart-selection-known", []));
function writeCartSelection() {
  write("cart-selection", [...cartSelection]);
  write("cart-selection-known", [...cartSelectionKnown]);
}
function syncCartSelection() {
  if (serverCart == null) return;
  const keys = allCartLines().map(cartLineKey);
  const heldKeys = new Set(heldCartLines().map((h) => `${h.product_id}|${h.variant_id ?? ""}`));
  let changed = false;
  for (const k of keys)
    if (!cartSelectionKnown.has(k)) { cartSelectionKnown.add(k); cartSelection.add(k); changed = true; }
  for (const k of [...cartSelectionKnown])
    if (!keys.includes(k) && !heldKeys.has(k)) { cartSelectionKnown.delete(k); changed = true; }
  for (const k of [...cartSelection])
    if (!keys.includes(k) && !heldKeys.has(k)) { cartSelection.delete(k); changed = true; }
  if (changed) writeCartSelection();
}
/* Partial selection reads as indeterminate on Select-all / store
   boxes (HTML has no attribute for it — set after paint). Clicking
   an indeterminate box checks it, so the handlers' checked branch
   selects the whole group, as before. */
function syncCartCheckboxIndeterminate() {
  const lineBoxes = [...main.querySelectorAll("input[data-cart-select]")];
  if (!lineBoxes.length) return;
  const allBox = main.querySelector("input[data-cart-select-all]");
  if (allBox) {
    const n = lineBoxes.filter((b) => b.checked).length;
    allBox.indeterminate = n > 0 && n < lineBoxes.length;
  }
  for (const section of main.querySelectorAll(".cart-store")) {
    const storeBox = section.querySelector("input[data-cart-select-store]");
    if (!storeBox) continue;
    const boxes = [...section.querySelectorAll("input[data-cart-select]")];
    const n = boxes.filter((b) => b.checked).length;
    storeBox.indeterminate = n > 0 && n < boxes.length;
  }
}
function selectedCartLines() {
  syncCartSelection();
  return allCartLines().filter((l) => cartSelection.has(cartLineKey(l)));
}
/* L20 FIX-FE2: cart LINES carry no store_id (only the group does),
   so filtering allCartLines() by l.store_id matched nothing and
   the store checkbox (and Buy-from-this-Seller) were dead even
   once selection itself worked. Resolve store -> line keys via
   the groups. */
function cartLineKeysForStore(storeId) {
  const group = (serverCart?.stores ?? []).find((g) => g.store_id === storeId);
  return (group?.lines ?? []).map(cartLineKey);
}
function selectedCartSubtotal() {
  return selectedCartLines().reduce((sum, l) => sum + (l.line_total ?? 0), 0);
}
const heldCartLines = () => read("held-cart-lines", []);
let heldRestoreFailed = 0;
async function holdUnselectedLines(onlyKeys = null) {
  const keep = onlyKeys ?? new Set(selectedCartLines().map(cartLineKey));
  if (!keep.size) { notify("Select at least one item to check out."); return false; }
  const c = await loadCommerce();
  const held = heldCartLines();
  for (const line of allCartLines()) {
    if (keep.has(cartLineKey(line))) continue;
    /* Scan 2026-12-18 P1 #13: persist the held entry BEFORE removing
       the line from the server cart. The stash used to be written only
       after the whole loop, so a failure (or tab close) mid-loop lost
       every already-removed line forever. On a removal failure the
       just-added entry is rolled back (the line is still in the cart,
       so restoring it later would duplicate qty) and persisted again. */
    const existing = held.find((h) => h.product_id === line.product_id && (h.variant_id ?? "") === (line.variant_id ?? ""));
    if (!existing) {
      /* L20 FIX-FE2: remember WHY the line is held. Checkout-selected
         (onlyKeys null) holds lines the buyer deselected — they stay
         deselected after restore. Buy Now / Buy-from-store (onlyKeys
         set) force-hold lines the buyer never deselected — restore
         re-selects those, as before. */
      held.push({ product_id: line.product_id, variant_id: line.variant_id ?? null, qty: line.qty, deselected: onlyKeys === null });
      write("held-cart-lines", held);
    }
    try {
      await c.store.removeFromCart(line.product_id, line.variant_id ?? undefined);
    } catch (e) {
      if (!existing) {
        const i = held.findIndex((h) => h.product_id === line.product_id && (h.variant_id ?? "") === (line.variant_id ?? ""));
        if (i >= 0) held.splice(i, 1);
        write("held-cart-lines", held);
      }
      notify(t("Couldn't set aside " + (line.product_name || "an item") + ": " + apiErrorMessage(e), "আলাদা রাখা যায়নি " + (line.product_name || "একটি পণ্য") + ": " + apiErrorMessage(e)));
      return false;
    }
  }
  write("held-cart-lines", held);
  try { const fresh = await c.store.getCart(); syncLocalCart(fresh); serverCart = fresh; } catch { /* cart refreshes on next paint */ }
  return true;
}
async function restoreHeldLines() {
  const held = heldCartLines();
  if (!held.length) { heldRestoreFailed = 0; return; }
  const c = await loadCommerce();
  const remaining = [];
  heldRestoreFailed = 0;
  for (let hi = 0; hi < held.length; hi++) {
    const h = held[hi];
    try {
      await c.store.addToCart(h.product_id, h.qty, h.variant_id ?? undefined);
      /* L20 FIX-FE2: restore the selection state the line had when
         held — buyer-deselected stays deselected, force-held (Buy
         Now / Buy-from-store, incl. legacy entries with no flag)
         comes back selected. Known either way, so the next sync
         does not re-seed it. */
      const key = `${h.product_id}|${h.variant_id ?? ""}`;
      cartSelectionKnown.add(key);
      if (h.deselected) cartSelection.delete(key); else cartSelection.add(key);
      /* Persist progress per line: a tab close mid-restore must not
         re-add already-restored lines (qty would double) next visit. */
      write("held-cart-lines", [...remaining, ...held.slice(hi + 1)]);
    }
    catch { remaining.push(h); heldRestoreFailed++; }
  }
  write("held-cart-lines", remaining);
  writeCartSelection();
  try { const fresh = await c.store.getCart(); syncLocalCart(fresh); serverCart = fresh; } catch { /* next paint refreshes */ }
}

/* ---- Slice B1 (C-09): address fields live on the server now ----
   AliExpress asks for Country/region, State/Province, ZIP code and an
   optional second address line. The backend AddressBody has all four
   (country/state/postal_code required, address_line_2 optional), so
   the checkout and account forms send them to POST/PATCH /addresses
   directly. `checkoutAddressExtras` is kept ONLY as a read fallback
   for values typed before the fields existed (legacy device data,
   keyed by address id) — nothing new is ever written there; the
   server row is the source of truth and the fallback is dropped as
   soon as the address is re-saved. */
const BD_DIVISIONS = ["Dhaka", "Chattogram", "Khulna", "Rajshahi", "Barishal", "Sylhet", "Rangpur", "Mymensingh"];
/* L41 FE-2 (E2): named delivery cities sit in the division of the
   same name; "Other district" is division-agnostic. State/City
   pairs outside this map (Chattogram state + Dhaka city) are
   incoherent — auto-corrected on change, blocked on submit. */
const CITY_DIVISION = { Dhaka: "Dhaka", Chattogram: "Chattogram", Sylhet: "Sylhet", Rajshahi: "Rajshahi" };
const stateCityIncoherent = (state, city) =>
  Boolean(CITY_DIVISION[city] && state && CITY_DIVISION[city] !== state);
function checkoutAddressExtras(addressId) {
  const all = read("checkout-address-extras", {});
  return (addressId && all[addressId]) || {};
}
/* Server fields win; legacy device extras fill only the gaps. */
function addressField(addr, extras, serverKey, extraKey) {
  const v = addr?.[serverKey];
  if (v != null && String(v).trim() !== "") return v;
  return extras?.[extraKey] ?? "";
}

/* "Get it by" range from the placed date + the method's transit days.
   A computed estimate, not a carrier promise — the backend stores no
   delivery date. */
function orderEta(order) {
  const placed = order?.placed_at ? new Date(order.placed_at) : null;
  if (!placed || Number.isNaN(placed.getTime())) return "";
  const days = order.shipping_method === "express" ? [1, 2] : order.shipping_method === "economy" ? [6, 9] : order.city === "Dhaka" ? [3, 5] : [5, 7];
  const fmt = (d) => new Date(placed.getTime() + d * 864e5).toLocaleDateString("en-US", { month: "short", day: "2-digit", timeZone: "Asia/Dhaka" });
  return fmt(days[0]) + " - " + fmt(days[1]);
}
/* Tracking now lives on the order row (slice B2: orders.carrier +
   orders.tracking_number, set by the seller when marking an order
   shipped). This history-note parse is only a fallback for orders
   shipped before the column existed. */
/* L42: ETA line only for live orders; past ETA reads delayed, never
   a promise. Cancelled/delivered/completed get no ETA line. */
function orderEtaLine(order) {
  const st = order?.status;
  if (st === "cancelled" || st === "delivered" || st === "completed") return "";
  const eta = orderEta(order);
  if (!eta) return "";
  const placed = order?.placed_at ? new Date(order.placed_at) : null;
  const days = order.shipping_method === "express" ? 2 : order.shipping_method === "economy" ? 9 : order.city === "Dhaka" ? 5 : 7;
  const past = placed && !Number.isNaN(placed.getTime()) && Date.now() > placed.getTime() + days * 864e5;
  return past
    ? `<p class="muted"><small>${t(`Delivery is delayed — it was expected by ${esc(eta)}. Open a dispute if it still hasn't arrived.`, `ডেলিভারি দেরি হচ্ছে — ${bnDateLabel(eta)}-এর মধ্যে পাওয়ার কথা ছিল। এখনো না পেলে বিরোধ খুলুন।`)}</small></p>`
    : `<p class="muted"><small>${t(`Get it by ${esc(eta)}`, `${bnDateLabel(eta)} এর মধ্যে পাবেন`)}</small></p>`;
}
function trackingFromHistory(detail) {
  /* Loop 24 F1 P2: a carrier alone must NOT return {number: ""} —
     that rendered "Tracking number: · Pathao" with live Copy/17TRACK
     actions on an empty number (NK-20261130-0183). Only a real
     tracking_number returns early; a carrier alone falls through to
     the history-note parse, and with no number anywhere the result
     is null so both call sites show the honest "no tracking number
     yet" state. (Same gate as help.js trackingFromHistory.) */
  if (detail?.tracking_number)
    return { courier: detail.carrier ?? null, number: detail.tracking_number };
  for (const h of detail?.history ?? []) {
    const m = String(h.note ?? "").match(/tracking:\s*(\S+)(?:\s+(.+))?/i);
    if (m) return { courier: (m[2] || "").trim() ? m[1] : null, number: (m[2] || "").trim() || m[1] };
  }
  return null;
}
/* FE-2 (S5): printable HTML invoice from GET /orders/:id/invoice JSON. */
function invoicePrintHTML(inv, fallbackId) {
  const rows = (inv.items ?? []).map((it) => `<tr><td>${esc(it.name)}</td><td>${it.qty}</td><td>${cash(it.unit_price ?? 0)}</td><td>${cash(it.line_total)}</td></tr>`).join("");
  const discounts = (inv.discounts ?? []).map((d) => `<tr><td colspan="3">${t(`Discount ${esc(d.code)}`, `ছাড় ${esc(d.code)}`)}</td><td>${d.amount != null ? "−" + cash(d.amount) : "—"}</td></tr>`).join("");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${t(`Invoice ${esc(inv.order_number ?? fallbackId)}`, `ইনভয়েস ${esc(inv.order_number ?? fallbackId)}`)}</title><style>body{font-family:sans-serif;color:#19191F;margin:24px}h1{font-size:22px}table{border-collapse:collapse;width:100%;margin:12px 0}th,td{border:1px solid #92929A;padding:6px 8px;text-align:left}th{background:#F8F8F9}.totals td{font-weight:700}.muted{color:#66666F}.cancelled{color:#E8490B;font-weight:700}@media print{body{margin:0}.no-print{display:none!important}}</style></head><body><h1>${local("Nook Market — Invoice")}</h1>${inv.cancelled ? `<p class="cancelled">${local("This order was cancelled — do not pay this invoice.")}</p>` : ""}<p>${local("Order:")} <strong>${esc(inv.order_number ?? fallbackId)}</strong><br>${local("Status:")} ${esc(orderStatusLabel(inv.status))}<br>${local("Placed:")} ${esc(String(inv.placed_at ?? "").slice(0, 10))}<br>${local("Payment:")} ${esc(paymentMethodLabel(inv.payment_method))}</p><p>${local("Buyer:")} ${esc(inv.buyer?.name ?? inv.buyer?.recipient ?? "")}${inv.buyer?.email ? " · " + esc(inv.buyer.email) : ""}<br>${esc(inv.buyer?.address ?? "")}${inv.buyer?.city ? ", " + esc(inv.buyer.city) : ""}<br>${local("Store:")} ${esc(displayStoreName(inv.store?.name ?? ""))}</p><table><tr><th>${local("Item")}</th><th>${local("Qty")}</th><th>${local("Unit price")}</th><th>${local("Total")}</th></tr>${rows}</table><table class="totals"><tr><td colspan="3">Subtotal</td><td>${cash(inv.subtotal ?? 0)}</td></tr>${discounts}<tr><td colspan="3">${t(`Shipping (${esc(shipMethodLabel(inv.shipping_method))})`, `শিপিং (${esc(shipMethodLabel(inv.shipping_method))})`)}</td><td>${cash(inv.shipping_fee ?? 0)}</td></tr><tr><td colspan="3">${local("Tax (VAT) — no VAT is collected on Nook yet")}</td><td>${cash(inv.tax ?? 0)}</td></tr><tr><td colspan="3">${local("Coins discount")}</td><td>${inv.coins_discount ? "−" + cash(inv.coins_discount) : cash(0)}</td></tr>${(inv.refund_total ?? 0) > 0 ? `<tr><td colspan="3">${local("Refund")}</td><td>−${cash(inv.refund_total)}</td></tr><tr><td colspan="3">${local("Total after refund")}</td><td>${cash(Math.max(0, (inv.total ?? 0) - inv.refund_total))}</td></tr>` : ""}<tr><td colspan="3">${local("Total")}</td><td>${cash(inv.total ?? 0)}</td></tr></table><p class="muted">${local("No real payment was taken.")}</p><p class="no-print"><button onclick="window.print()">${local("Print invoice")}</button></p><script>window.onload=function(){window.print()}</script></body></html>`;
}
function selectedCheckoutAddressId() {
  const sel = $("checkout-address");
  if (sel?.value) return sel.value;
  return (serverAddresses.find((a) => a.is_default) ?? serverAddresses[0])?.id ?? null;
}
function checkoutAddressRecord() {
  const id = selectedCheckoutAddressId();
  return (serverAddresses ?? []).find((a) => a.id === id) ?? (serverAddresses ?? []).find((a) => a.is_default) ?? (serverAddresses ?? [])[0] ?? null;
}
/* Council L4 (FX4-FE-A, BE-2): ONE preview call. The backend now
   returns shipping_options for all three methods in the same
   breakdown, so the three parallel preview calls are gone. The single
   call is made for the selected shipping method — its shipping_fee /
   total are that method's — and the other methods' fees are read from
   preview.shipping_options (see checkoutPage() / refreshCheckoutTotal()).
   serverPreviews keeps its {standard, express, economy} shape with
   all three pointing at the one preview, so currentPreview() and the
   per-method fee readers keep working unchanged. On a backend without
   shipping_options (pre-BE-2 build — the live binary predates it),
   the other two methods are fetched the old way so the radio fees
   stay correct and totals stay byte-identical either way. */
async function fetchCheckoutPreviews() {
  /* Loop 15 Q2 (P2): an empty cart has nothing to price — the preview
     calls 400 (no items) and the checkout page renders its empty
     state instead, so never fire them. The auto-apply block in
     prefetchCommerce is gated the same way. */
  if (!allCartLines().length) {
    serverPreviews = null;
    serverPreviewError = "";
    return;
  }
  try {
    const c = await loadCommerce();
    if (typeof c.store?.checkoutPreview !== "function") {
      serverPreviews = null;
      return;
    }
    const payload = {
      address_id: selectedCheckoutAddressId() ?? undefined,
      city: $("checkout-city")?.value || deliveryCity(),
      shipping_method: shipOption,
      coupon_codes: appliedCoupons,
      use_coins: useCoins,
    };
    const previewKey = JSON.stringify([payload, Object.entries(cart).sort()]);
    if (previewKey === lastPreviewKey && serverPreviews && !serverPreviewError) return;
    /* Latch on the key alone: prefetchCommerce clears
       serverPreviewError at entry, so requiring it here let boot
       paint 2 re-POST (measured x2, 87 ms apart). Restore the
       latched message so the banner survives the repaint. */
    if (previewKey === lastPreviewErrorKey) {
      if (!serverPreviewError) serverPreviewError = lastPreviewErrorMsg || "preview failed";
      return;
    }
    if (previewInFlight?.key === previewKey) return previewInFlight.promise;
    const previewPromise = c.store.checkoutPreview(payload);
    previewInFlight = { key: previewKey, promise: previewPromise };
    let preview;
    try { preview = await previewPromise; }
    finally { if (previewInFlight?.promise === previewPromise) previewInFlight = null; }
    lastPreviewErrorKey = "";
    lastPreviewKey = previewKey;
    serverPreviews = { standard: preview, express: preview, economy: preview };
    serverPreviewError = "";
    if (!preview?.shipping_options) {
      const others = ["standard", "express", "economy"].filter((m) => m !== shipOption);
      const filled = await Promise.all(
        others.map(async (m) => {
          try {
            return await c.store.checkoutPreview({ ...payload, shipping_method: m });
          } catch {
            return null;
          }
        }),
      );
      others.forEach((m, i) => {
        if (filled[i]) serverPreviews[m] = filled[i];
      });
    }
  } catch (e) {
    serverPreviews = null;
    serverPreviewError = apiErrorMessage(e);
    lastPreviewErrorMsg = serverPreviewError;
    lastPreviewKey = "";
    /* Latch this exact key (recomputed: payload/cart may have been
       the failing inputs) so repaints don't re-POST. */
    try {
      lastPreviewErrorKey = JSON.stringify([{
        address_id: selectedCheckoutAddressId() ?? undefined,
        city: $("checkout-city")?.value || deliveryCity(),
        shipping_method: shipOption,
        coupon_codes: appliedCoupons,
        use_coins: useCoins,
      }, Object.entries(cart).sort()]);
    } catch { lastPreviewErrorKey = ""; }
  }
}
function currentPreview() { return serverPreviews?.[shipOption] ?? serverPreviews?.standard ?? null; }
/* Council L4 (FX4-FE-A, BE-2): hydrate serverOrderDetails for a list
   of ids with ONE GET /orders/details call instead of one GET
   /orders/:id per row (up to 20 parallel). Same flat detail shape,
   keyed by id exactly as before. */
async function hydrateOrderDetails(store, ids) {
  if (!ids?.length || typeof store?.getOrderDetails !== "function") return;
  try {
    for (const d of (await store.getOrderDetails(ids)) ?? []) if (d?.id) serverOrderDetails[d.id] = d;
  } catch { /* items stay hidden; track modal reports it */ }
}
/* Fix-wave 2: per-store shipping split from the preview
   (shipping_by_store: [{store_id, shipping_fee}], sums to
   shipping_fee). Shown under the Delivery row when present so a
   multi-store checkout explains why delivery is more than one
   parcel fee; store names resolve from the loaded cart groups. */
function shippingByStoreHTML(preview) {
  const rows = Array.isArray(preview?.shipping_by_store) ? preview.shipping_by_store : [];
  if (!rows.length) return "";
  const names = new Map((serverCart?.stores ?? []).map((g) => [g.store_id, displayStoreName(g.store_name)]));
  return rows.map((r) => `<p class="summary-line"><span>${t(`Delivery — ${esc(names.get(r.store_id) ?? r.store_id)}`, `ডেলিভারি — ${esc(names.get(r.store_id) ?? r.store_id)}`)}</span><span>${Number(r.shipping_fee) ? cash(r.shipping_fee) : local("Free")}</span></p>`).join("");
}
/* Council L4 (FX4-FE-A, BE-2): one preview carries all three fees in
   shipping_options; a per-method preview (pre-BE-2 fallback path)
   carries only its own shipping_fee. Prefer the options map, fall
   back to the per-method fee. */
function previewShippingFee(preview, id) {
  const fromOptions = preview?.shipping_options?.[id];
  if (typeof fromOptions === "number") return fromOptions;
  const pv = serverPreviews?.[id];
  return pv ? pv.shipping_fee : null;
}
/* Loop 7 W2 (F1): the detail item must reach global `item`, not just
   serverProductDetail — the variant row, price and stock all read
   `item`, while coupons/reviews read the detail. When the detail
   lands after boot (prefetch retry after a 500, or the delayed retry
   after the 30 s back-off), adopt it for the PDP on screen so the
   variant default corrects itself instead of sticking on the
   generated fallback for the page lifetime. Guarded to the PDP's own
   id — every caller passes the current product's id. */
let pdpDetailRetryTimer = null, pdpDetailRetryId = null, pdpDetailRetryAttempt = 0, pdpDetailRetryBackoffWaits = 0;
/* F100-L11 W1: id whose detail fetch answered 404 — a genuinely
   missing product. The ladder must never re-fire for it (a 404 will
   never become a product); cleared when the detail lands or the
   product changes. Set by loadProductServerData / boot from the
   status catalog.js now surfaces. */
let pdpDetailNotFoundId = null;
/* L34 FE-2 (E2 P3): id whose detail fetch failed (non-404) — PDP
   renders from catalogue data, so say so honestly instead of
   silently dropping coupons/variant deltas. Cleared on success. */
let pdpDetailErrorId = null;
/* L35 FE-2: status of that failure — 0 = network/offline. The
   SW-served offline PDP reports navigator.onLine === true
   (measured), so offline detection keys on network failure. */
let pdpDetailErrorStatus = null;
function syncPdpItemFromDetail(detail) {
  if (view !== "product" || !detail?.id || detail.id !== p.get("id")) return false;
  if (item === detail) return false;
  item = detail;
  return true;
}
/* Loop 10 W2 (P3): the PDP detail fetch used to get exactly ONE retry,
   31 s after the first failure, guarded by a flag that was never
   cleared — so when that retry also failed (outage outlasting the
   30 s back-off, or a second abort), no retry was ever scheduled
   again and the variant pills stayed on the generated fallbacks
   ("As pictured", ৳650) until a manual reload. Bounded ladder
   instead: up to 5 attempts (2/4/8/16/32 s — the last rung lands
   past catalog.js's 30 s network back-off even when a later failure
   re-trips it). A rung never burns while the back-off is active:
   getApi() is null then, so the tick waits 1 s and re-checks the
   same rung instead of firing a fetch that would short-circuit.
   State resets when the detail lands or the product changes. */
/* L35 FE-2 (E8 P2): capped ladder — the 2/4/8/16/32 s rungs,
   compounded by repaint refetches + api auto-retry, fired 58
   detail/reviews/related hits in 20 s on a mocked 500. Now: ONE
   initial attempt per endpoint (api.js noRetry + guards below),
   then at most 2 auto-retries, first at 25 s (past the 20 s
   window), second at +60 s. The honest alert + manual Try again
   (reload) is the fast path; this ladder only heals a long outage
   for a tab left open. */
const PDP_DETAIL_RETRY_DELAYS = [25000, 60000];
const PDP_DETAIL_RETRY_BACKOFF_POLL_MS = 1000;
const PDP_DETAIL_RETRY_MAX_BACKOFF_WAITS = 90;
function pdpDetailRetryReset() {
  pdpDetailErrorId = null;
  pdpDetailErrorStatus = null;
  pdpDetailRetryId = null;
  pdpDetailRetryAttempt = 0;
  pdpDetailRetryBackoffWaits = 0;
  pdpDetailNotFoundId = null;
}
function pdpDetailRetryTick(id) {
  pdpDetailRetryTimer = null;
  if (view !== "product" || p.get("id") !== id) { pdpDetailRetryReset(); return; }
  if (serverProductDetail?.id === id) { pdpDetailRetryReset(); return; }
  if (typeof getApi === "function" && !getApi()) {
    /* catalog.js's 30 s network back-off is still active — a fetch
       now would return {ok:false} without a request and burn a rung.
       Wait for the back-off to lift, same rung, no attempt consumed. */
    if (pdpDetailRetryBackoffWaits < PDP_DETAIL_RETRY_MAX_BACKOFF_WAITS) {
      pdpDetailRetryBackoffWaits++;
      pdpDetailRetryTimer = setTimeout(() => pdpDetailRetryTick(id), PDP_DETAIL_RETRY_BACKOFF_POLL_MS);
    } else pdpDetailRetryReset();
    return;
  }
  pdpDetailRetryBackoffWaits = 0;
  void (async () => {
    try { await loadProductServerData(id, { force: true, deferSecondary: true }); } catch { /* stays fallback */ }
    if (view !== "product" || p.get("id") !== id) { pdpDetailRetryReset(); return; }
    if (serverProductDetail?.id === id) {
      pdpDetailRetryReset();
      paint();
    } else if (pdpDetailNotFoundId === id) {
      /* F100-L11 W1: the detail fetch answered 404 — final, not
         transient. Stop the ladder; boot's pdpResolved already lets
         productPage() render its honest not-found state. */
      pdpDetailRetryReset();
    } else schedulePdpDetailRetry(id);
  })();
}
function schedulePdpDetailRetry(id) {
  if (!id) return;
  /* F100-L11 W1: a 404 is final — never schedule (or re-schedule)
     the ladder for a product the API says does not exist. */
  if (pdpDetailNotFoundId === id) return;
  if (pdpDetailRetryId !== id) {
    clearTimeout(pdpDetailRetryTimer);
    pdpDetailRetryTimer = null;
    pdpDetailRetryId = id;
    pdpDetailRetryAttempt = 0;
    pdpDetailRetryBackoffWaits = 0;
    pdpDetailNotFoundId = null;
  }
  if (pdpDetailRetryTimer || pdpDetailRetryAttempt >= PDP_DETAIL_RETRY_DELAYS.length) return;
  const delay = PDP_DETAIL_RETRY_DELAYS[pdpDetailRetryAttempt++];
  pdpDetailRetryTimer = setTimeout(() => pdpDetailRetryTick(id), delay);
}
/* L24 W1 (W4-2): the PDP's secondary data — store feedback summary,
   reviews, own-review ids, related products. These used to be awaited
   SEQUENTIALLY inside loadProductServerData before paint() could
   render anything, so first content waited on detail + feedback
   (~1.7 s) + reviews + related: 7–11 s in the browser. They are
   independent of each other, so they run concurrently here, and —
   more importantly — first paint no longer waits for them at all
   (see loadProductServerData opts.deferSecondary). */
let pdpSecondaryFor = null;
/* L35 FE-2: id whose reviews/related load failed — a later detail
   recovery (ladder/manual) may refetch secondary ONCE for it;
   repaint cycles never do. */
let pdpSecondaryFailedFor = null;
let pdpExtrasFor = null;
async function loadProductSecondary(id) {
  let cat = null;
  try { cat = await import("./catalog.js"); } catch { cat = null; }
  if (!cat) { serverReviews = []; serverReviewsError = true; serverRelated = []; return; }
  const storeId = serverProductDetail?.seller ?? item?.seller;
  const feedbackTask = (async () => {
    /* Loop 7 (I2): same live source as the storefront black bar — the
       feedback summary (GET /stores/:id/feedback-summary) for this
       product's store, so storeCard() need not read "Not rated yet"
       for a store with real reviews. Refetched when the store changes. */
    try {
      if (storeId && (serverStoreFeedback?.storeId !== storeId || serverStoreFeedback?.failed)) {
        const s = await getStoreFeedbackSummary(storeId);
        serverStoreFeedback = { storeId, avg_rating: s?.avg_rating ?? null, total_feedback: s?.total_feedback ?? 0 };
      }
    } catch {
      /* L40 FE-2 (E2): settle as failed (a later secondary load may
         retry) so storeCard shows a neutral "unavailable" line
         instead of a false "Not rated yet · 0 followers". */
      if (storeId) serverStoreFeedback = { storeId, avg_rating: null, total_feedback: 0, failed: true };
    }
  })();
  let secondaryOk = true;
  const reviewsTask = (async () => {
    try { const r = await cat.fetchProductReviews(id); if (!r?.ok) { secondaryOk = false; serverReviewsError = true; serverReviews = []; reviewTotal = 0; reviewTotalPages = 1; return; } serverReviewsError = false; serverReviews = r?.items ?? []; reviewTotal = r?.total ?? serverReviews.length; reviewTotalPages = Math.max(1, r?.total_pages ?? 1); } catch { secondaryOk = false; serverReviewsError = true; serverReviews = []; reviewTotal = 0; reviewTotalPages = 1; }
  })();
  const relatedTask = (async () => {
    try { const rel = await cat.fetchRelatedProducts(id); if (!rel?.ok) secondaryOk = false; serverRelated = rel?.items ?? []; } catch { secondaryOk = false; serverRelated = []; }
  })();
  await Promise.all([feedbackTask, reviewsTask, relatedTask]);
  pdpSecondaryFailedFor = secondaryOk ? null : id;
  /* FE-2: which of these reviews are the signed-in buyer's own
     (PATCH /reviews/:id allows only the owner). The normalised
     reviews carry no user_id, so read the raw rows + /auth/me here. */
  serverOwnReviewIds = new Set();
  try {
    const apiMod = await import("./api.js");
    /* L35 FE-2: no own-review raw refetch when reviews failed or
       are empty — it was a 4th PDP hit on a 500 (and there are no
       own ids to find in an empty list). */
    if (apiMod.isLoggedIn() && pdpSecondaryFailedFor !== id && serverReviews?.length) {
      const me = await apiMod.api("/api/v1/auth/me", { auth: true });
      const raw = await apiMod.api(`/api/v1/products/${encodeURIComponent(id)}/reviews?per_page=20`, { auth: false });
      const items = Array.isArray(raw) ? raw : (raw?.items ?? []);
      if (me?.id) serverOwnReviewIds = new Set(items.filter((r) => r.user_id === me.id).map((r) => r.id));
    }
  } catch { serverOwnReviewIds = new Set(); }
}
/* Fire-and-forget secondary load for a first paint: runs once per
   product id (the guard stops the repaint it triggers from starting
   a second load), then repaints so the reviews / related rails /
   store card fill in. Never runs for a product the shopper has left. */
function loadProductSecondaryBackground(id) {
  if (pdpSecondaryFor === id) return;
  pdpSecondaryFor = id;
  void loadProductSecondary(id)
    .catch(() => {})
    .then(() => {
      if (view === "product" && p.get("id") === id) paint();
    });
}
let pdpServerDataInFlight = null;
function loadProductServerData(id, opts = {}) {
  /* L35 FE-2 single-flight: concurrent callers for the same PDP
     (boot paint, prefetch, secondary repaint, ladder tick) join
     one load instead of each firing detail+reviews+related. */
  if (pdpServerDataInFlight?.id === id) return pdpServerDataInFlight.promise;
  const promise = loadProductServerDataOnce(id, opts).finally(() => {
    if (pdpServerDataInFlight?.promise === promise) pdpServerDataInFlight = null;
  });
  pdpServerDataInFlight = { id, promise };
  return promise;
}
async function loadProductServerDataOnce(id, opts = {}) {
  /* M4: detail / reviews / related come from catalog.js (API-only,
     already normalised to the local shape). Posting a review, a helpful
     vote, protection and address PATCH still use api() directly.
     L24 W1 (W4-2): with opts.deferSecondary the detail fetch is the
     only blocking step — the PDP paints as soon as its item is known
     and the secondary data fills in behind it (see above). Callers
     that run after a paint (retry tick, tab refreshes) keep the old
     blocking call so their repaint sees complete data. */
  let cat = null;
  try { cat = await import("./catalog.js"); } catch { cat = null; }
  if (!cat) { serverReviews = []; serverRelated = []; return; }
  /* L35 FE-2 detail guard: a failed detail for THIS id is not
     refetched by repaints — only the capped ladder tick or a
     manual retry (opts.force / reload) re-attempts it. Boot's
     failed fetch sets pdpDetailErrorId, so paint 1/2 add 0 hits. */
  if (!serverProductDetail && (opts.force || pdpDetailErrorId !== id)) {
    try {
      const d = await cat.fetchProductDetail(id);
      if (d?.ok && d.item) {
        serverProductDetail = d.item; syncPdpItemFromDetail(d.item); pdpDetailNotFoundId = null; pdpDetailErrorId = null; pdpDetailErrorStatus = null;
        /* Detail recovered after secondary failed with it: allow
           ONE secondary refetch (guard cleared, background load). */
        if (pdpSecondaryFailedFor === id) { pdpSecondaryFailedFor = null; if (pdpSecondaryFor === id) pdpSecondaryFor = null; }
      }
      /* F100-L11 W1: 404 is final — record it so the ladder stops
         (see schedulePdpDetailRetry / pdpDetailRetryTick); any other
         failure (network, 5xx, back-off) still retries. */
      else if (d?.status === 404) pdpDetailNotFoundId = id;
      else { schedulePdpDetailRetry(id); pdpDetailErrorId = id; pdpDetailErrorStatus = d?.status ?? 0; }
    } catch { schedulePdpDetailRetry(id); pdpDetailErrorId = id; pdpDetailErrorStatus = 0; }
  }
  if (opts.deferSecondary) { loadProductSecondaryBackground(id); return; }
  await loadProductSecondary(id);
}
function orderStatusLabel(status) {
  return local({ placed: "Order placed", confirmed: "Confirmed", shipped: "Shipped", delivered: "Delivered", completed: "Completed", cancelled: "Cancelled" }[status] ?? status);
}
/* Loop 18 F-3: translate stored history notes for DISPLAY only — the
   backend writes fixed English notes ("Order placed", "Cancelled by
   buyer", ...); the dictionary translates the known ones and unknown
   (seller free-form, tracking) notes fall through in English. The
   templated "Shipping updated: … (was …)" note gets its fixed parts
   translated; the method names and amounts inside stay as stored. */
const historyNoteLabel = (note) => {
  const raw = String(note ?? "");
  if (!raw) return "";
  const ship = raw.match(/^Shipping updated: (.+) \(was (.+)\)$/);
  if (ship) return t(`Shipping updated: ${ship[1]} (was ${ship[2]})`, `শিপিং আপডেট: ${ship[1]} (আগে ${ship[2]})`);
  /* Loop 18 W2-NEW-1: "tracking: Pathao L10B-TRACK-01" timeline notes. */
  const track = raw.match(/^tracking: (.+)$/i);
  if (track) return t(`Tracking: ${track[1]}`, `ট্র্যাকিং: ${track[1]}`);
  return local(raw);
};
/* Council L8 (S-FE-2, E2-P2-1): the backend's cart-clamp notice
   (cart.rs clamp_notice) is a fixed English string — "Only N in stock
   — quantity reduced from R to N." / "Limited to C per shopper …" /
   "Limited to M per order …" — and suite.js showed it verbatim, so
   the BN cart toasted English. The backend is BE-2's; translate the
   three known shapes at render time here (numbers via bnDigits in
   BN, em-dash or hyphen both accepted). Anything unrecognised falls
   through verbatim — never hide a notice we can't parse. */
const localizeCartNotice = (notice) => {
  const raw = String(notice ?? "");
  if (!raw || storeLanguage() !== "bn") return raw;
  let m = raw.match(/^Only (\d+) in stock [\u2014-] quantity reduced from (\d+) to (\d+)\.$/);
  if (m) return `মাত্র ${bnDigits(m[1])}টি স্টকে আছে — পরিমাণ ${bnDigits(m[2])} থেকে ${bnDigits(m[3])}-এ কমানো হয়েছে।`;
  m = raw.match(/^Limited to (\d+) per shopper [\u2014-] quantity reduced from (\d+) to (\d+)\.$/);
  if (m) return `প্রতি ক্রেতার সর্বোচ্চ ${bnDigits(m[1])}টি — পরিমাণ ${bnDigits(m[2])} থেকে ${bnDigits(m[3])}-এ কমানো হয়েছে।`;
  m = raw.match(/^Limited to (\d+) per order [\u2014-] quantity reduced from (\d+) to (\d+)\.$/);
  if (m) return `প্রতি অর্ডারে সর্বোচ্চ ${bnDigits(m[1])}টি — পরিমাণ ${bnDigits(m[2])} থেকে ${bnDigits(m[3])}-এ কমানো হয়েছে।`;
  return raw;
};
/* Loop 18 (invoice modal + print): raw backend enums shown as-is. */
const paymentMethodLabel = (m) => ({ cod: local("Cash on delivery"), bkash: "bKash", nagad: "Nagad", card: local("Card") })[String(m ?? "").toLowerCase()] ?? local(String(m ?? "—"));
const shipMethodLabel = (m) => ({ standard: local("Standard delivery"), express: local("Express delivery"), economy: local("Economy delivery") })[String(m ?? "").toLowerCase()] ?? String(m ?? "—");
/* Loop 18 P3-4: display-only SKU shortening — the stored id is a full
   UUID; show the first 8 chars with the full value in a title
   attribute. Stored data is untouched; short ids show in full. */
const skuDisplay = (id) => { const v = String(id ?? "").toUpperCase(); return v.length > 8 ? v.slice(0, 8) + "…" : v; };
/* Store reputation: the backend has no rating/follower aggregates yet
   (rating null, followers 0 by design) — show that honestly instead of
   the old hash-derived fake feedback. Slice B4: the store detail
   carries the real follow count (rows in store_follows) as
   `follow_count`; use it when present, never the catalogue
   `followers` + a guessed +1 for following. */
function storeFollowCount(store) {
  return typeof store.follow_count === "number" ? store.follow_count : (typeof store.followers === "number" ? store.followers : 0);
}
/* Loop 6 (H3): "1 followers" is wrong — pluralize the count everywhere
   it is shown (PDP store card, Followed tab, storefront black bar). */
function followersLabel(n) {
  return bnFollowersLabel(n);
}
function storeRatingText(store) {
  /* FE-1: the store detail's live feedback.avg_rating (real reviews)
     wins over the stale catalogue `rating` — a store with real
     reviews must not read "Not rated yet". */
  const feedbackRating =
    typeof store.feedback?.avg_rating === "number"
      ? store.feedback.avg_rating
      : null;
  const rating =
    feedbackRating ?? (typeof store.rating === "number" ? store.rating : null);
  const followers = storeFollowCount(store);
  return rating === null ? `${local("Not rated yet")} · ${followersLabel(followers)}` : `${t(rating.toFixed(1) + " / 5", bnDigits(rating.toFixed(1) + " / 5"))} · ${followersLabel(followers)}`;
}
async function prefetchCommerce({ bootRepaint = false } = {}) {
  const c = await loadCommerce();
  /* Loop 15 Q2 (P3): checkout-entry detection for the carried-over
     coupon snapshot — set before any early return, so a repaint
     inside checkout never re-snapshots. */
  const enteredCheckout = view === "checkout" && lastPrefetchView !== "checkout";
  lastPrefetchView = view;
  /* L35 FE-2: a fresh checkout entry earns one fresh preview
     attempt; repaints inside the visit stay latched (x1). */
  if (enteredCheckout) lastPreviewErrorKey = "";
  /* Council L14 FE-2 (E3 P3): normalize an unknown account ?tab=
     before anything reads it (guest included), so the URL, the
     prefetch job set and the rendered tab all say Overview. */
  if (view === "account") normalizeAccountTab();
  if (view !== "checkout") checkoutPrefetchDone = false;
  authedNow = await isAuthed();
  /* Council L14 FE-2 (E3 P3): boot's second paint on the account
     view reuses paint 1's prefetch (same tab, <30s, profile loaded)
     instead of re-firing cart/profile/tab jobs a second time.
     Paint 1 already ran the held-lines restore and every job, and
     the render below reads the same server* state. A failed first
     prefetch (no profile) falls through and retries as before. */
  if (
    bootRepaint &&
    view === "account" &&
    authedNow &&
    /* L33 FE-2: reuse a failed attempt too (auth/me 500 refired
       the whole prefetch on boot paint 2); Try again reloads. */
    (serverProfile || accountLoadError) &&
    lastAccountPrefetch &&
    lastAccountPrefetch.tab === (p.get("tab") || "overview") &&
    Date.now() - lastAccountPrefetch.at < 30000
  ) return;
  /* L9 FE-2 (E2-P2-1): a repaint inside a checkout visit whose entry
     prefetch already completed (boot's second paint) must not re-run
     the cart/addresses/coins/payment/coupons/preview cycle. The
     held state is exactly what the first paint rendered; buyer
     changes reprice through refreshCheckoutTotal. */
  if (view === "checkout" && !enteredCheckout && checkoutPrefetchDone && authedNow) return;
  /* Council L28 FE-2 (E3 P3 orders storm): boot's second paint and
     the order-details/disputes secondary repaint are data-arrival
     repaints (bootRepaint) — reuse paint 1's orders+cart when the
     same list loaded successfully <30s ago. User-driven paints
     (tab/page/filter/retry/mutation, bootRepaint false) refetch. */
  if (
    bootRepaint && view === "orders" && authedNow && /* L29: reuse a failed attempt too (x4->x1); user Try again is not bootRepaint */
    lastOrdersPrefetch &&
    lastOrdersPrefetch.key === `${p.get("tab") || "all"}|${Math.max(1, Number(p.get("page") || 1) || 1)}|${JSON.stringify({ ...((p.get("q") || "").trim() ? { search: (p.get("q") || "").trim() } : {}), ...(/^\d{4}-\d{2}-\d{2}$/.test(p.get("from") || "") ? { from: p.get("from") } : {}), ...(/^\d{4}-\d{2}-\d{2}$/.test(p.get("to") || "") ? { to: p.get("to") } : {}) })}` &&
    Date.now() - lastOrdersPrefetch.at < 30000
  ) return;
  serverPreviewError = "";
  if (!authedNow) {
    cart = {}; saved = new Set();
    serverCart = null; serverCartLoaded = false; serverCartError = false; serverOrders = null; serverOrderDetails = {};
    serverProfile = null; serverAddresses = []; serverPayments = []; serverAddressesError = false; serverPaymentsError = false;
    serverCoins = null; serverCoupons = null; couponsLoadError = false; serverWishlist = null;
    serverNotifications = null; serverUnread = 0; serverUnreadFetchedAt = 0; serverNotificationsError = false; serverUnreadError = false; serverDisputes = null; serverDisputesError = false; lastDisputesFetchedAt = 0;
    notifPage = 1;
    serverOrderStatusCounts = null; serverCoinsLedger = null; coinsLoadError = false; coinsLedgerLoadError = false; lastCoinsFetchedAt = 0; lastCoinsLedgerFetchedAt = 0; lastOrdersPrefetch = null; ordersCountsFetchedAt = 0; serverOrderItemImages = {};
    serverPreviews = null;
    /* L24 W1 (W4-2): the product detail is not user-scoped — when
       boot already fetched it for THIS product, keep it (and the
       secondary data loadProductSecondaryBackground is fetching for
       it) instead of wiping it and paying for a second detail fetch
       inside paint(). Anything else still resets: a stale detail for
       another product must never paint here. The guards clear too so
       the next product gets a fresh background load. */
    /* L35 FE-2: keep secondary state for the same product even
       when the DETAIL failed — resetting pdpSecondaryFor here was
       the storm loop (secondary done -> paint -> reset -> detail+
       reviews+related refetch -> paint -> ... 58 hits/20 s). */
    const keepingPdp =
      view === "product" &&
      (serverProductDetail?.id === p.get("id") ||
        pdpSecondaryFor === p.get("id") ||
        pdpDetailErrorId === p.get("id"));
    if (!keepingPdp) {
      serverProductDetail = null; serverReviews = null; serverReviewsError = false; serverRelated = null;
      serverStoreFeedback = null; pdpSecondaryFor = null; pdpExtrasFor = null;
    }
    serverOrderDetail = null; serverOrderProtection = null; serverPlacedOrders = []; serverOrdersTotalPages = 1;
    serverFollowedStores = null; serverFollowedStoresError = false; serverOrdersError = false; ordersSecondaryFor = ""; orderDetailsLoading = false; lastExchange = null;
    /* G3 Loop 5: the reset above also wipes the product detail — for a
       logged-out visitor on a PDP that is the ONLY copy carrying the
       coupons, so the strip could never render (the authed branch
       re-loads it below, the logged-out branch returned first).
       Product data is not user-scoped: re-load it for this product. */
    if (view === "product" && item) {
      /* L24 W1 (W4-2): first paint waits only for the detail (already
         fetched by boot and preserved above) — reviews / related /
         feedback fill in behind it and repaint when done. */
      try { await loadProductServerData(item.id, { deferSecondary: true }); } catch { /* PDP renders from the catalogue row */ }
    }
    return;
  }
  const s = c.store;
  /* Council L20 FIX-FE2 (E3 P3): auth/me fired twice on notifications /
     unknown-tab / coupons loads. The header's role check (boot
     paintHeader) settles first; the account profile job below only
     started after the sequential held-lines restore + GET /cart, so
     under load it arrived after api.js's auth/me reuse window and
     refetched (overview escaped only by timing). Kick the profile
     fetch NOW, in parallel with the cart, so it joins the header's
     in-flight/recent auth/me entry; the account branch awaits this
     same promise instead of starting a second call. */
  let earlyProfile = null;
  if (view === "account" && typeof s.getProfile === "function") {
    earlyProfile = s.getProfile();
    earlyProfile.catch(() => {}); /* branch below handles the rejection */
    /* Council L27 FE-2 (dead-token storm): settle the profile
       (the single shared auth/me) BEFORE the cart fetch and the
       account job batch. A session 401 here means api.js has
       latched + cleared the dead token and opened sign-in (BN
       when BN) exactly once — abort the whole prefetch so no
       cart/wishlist/addresses/payment/coins/coupons/orders x5/
       disputes/followed/unread jobs fire behind it (16 authed
       401s measured before). Non-401 failures keep the old path:
       jobs run and the tab renders its error state. Render falls
       to the guest account gate (authedNow false). */
    try {
      serverProfile = await earlyProfile;
    } catch (e) {
      if (apiErrorStatus(e) === 401) {
        authedNow = false;
        serverProfile = null;
        accountLoadError = false;
        accountLoadErrorStatus = null;
        return;
      }
      /* Council L33 FE-2 (E3 P2): a 5xx/429/network profile
         failure short-circuits like the 401 path above — cart +
         the account job batch used to fire behind a dead
         auth/me (22 API calls, auth/me x4 with retries). The
         token is KEPT (authedNow stays true, no sign-in modal):
         a server error is not a dead session. The stamp lets
         boot paint 2 reuse this failed attempt; Try again is a
         clean reload and refetches. */
      const status = apiErrorStatus(e);
      if (status === 0 || status === 429 || status >= 500) {
        serverProfile = null;
        accountLoadError = true;
        accountLoadErrorStatus = status;
        lastAccountPrefetch = { tab: p.get("tab") || "overview", at: Date.now() };
        return;
      }
      /* handled again by the account branch job below */
    }
  }
  /* Council L6 (S-FE-2, E3-P2-2): a fresh visit to the notifications
     tab starts at page 1 — leaving the account view resets the
     loaded-pages count (switching account tabs resets it in the
     account branch below). */
  if (view !== "account") { notifPage = 1; serverNotifications = null; }
  /* PK-E: leaving checkout without placing the order puts the held
     (unselected) lines back in the cart. */
  if (view !== "checkout" && heldCartLines().length) await restoreHeldLines();
  /* Loop 4 W3 (W3-N1): the header + bottom-nav cart badges painted 0
     on every commerce page except cart/checkout — the server cart was
     only fetched for those two views, so on a fresh load of account /
     orders / wholesale / PDP the local `cart` map was {} and
     paintHeader() painted count 0, and nothing ever refreshed it
     afterwards. Fetch it once here, for every authed view, before the
     view branches below (the cart/checkout branches used to fetch it
     themselves — now hoisted, so no view fetches it twice). A failed
     fetch leaves the previous count, never a crash. syncLocalCart
     re-paints the header, so both badges update with the live count. */
  /* Council L19 FE-2 (E4 P3): seller / seller-register had no
     boot-repaint reuse guard (account + checkout do, above), so
     boot's second paint re-fetched the cart — GET /cart x2 on every
     fresh seller reload. Skip ONLY the cart fetch on that repaint
     when paint 1 loaded it <30s ago; the held-lines restore above
     and every view branch below still run, and any user-driven
     repaint (bootRepaint false) still refetches. */
  /* Council L28 FE-2: generalized from seller-only — a boot/data-
     arrival repaint on ANY view reuses the cart paint 1 fetched
     <30s ago instead of a second GET /cart (orders/help measured
     cart x3/x2). User-driven paints still refetch. */
  /* L35 FE-2 (E2 P3 cart500 x4): reuse a FAILED boot cart too —
     serverCartLoaded stayed false on error, so boot paint 2
     refetched (x2 paints x2 api-retry). getCart is noRetry now
     and lastCartFetchedAt stamps the attempt, so a cart 500
     fires x1; manual cart-retry (not bootRepaint) refetches. */
  const reuseBootCart =
    bootRepaint &&
    authedNow &&
    (serverCartLoaded || serverCartError) &&
    Date.now() - lastCartFetchedAt < 30000;
  if (!reuseBootCart && typeof s.getCart === "function") { try { serverCart = await withTimeout(s.getCart()); syncLocalCart(serverCart); serverCartLoaded = true; serverCartError = false; lastCartFetchedAt = Date.now(); } catch { serverCartError = true; lastCartFetchedAt = Date.now(); /* badges keep the previous count; pages show the error state, never an empty cart */ } }
  try {
    if (view === "cart") {
      /* Cart already fetched above (W3-N1). */
      /* PK-E (C-08): store coupons shown under each store subtotal. */
      if (typeof s.getCoupons === "function") { try { serverCoupons = await s.getCoupons(); couponsLoadError = false; } catch { couponsLoadError = true; } }
    } else if (view === "checkout") {
      /* Cart already fetched above (W3-N1). */
      /* Council L8 (S-FE-2, E2-P2-2): these four reads are independent
         but ran as four sequential awaits (~200 ms warm, ~450 ms slow
         in the baseline probe) before the first preview could even
         start. One parallel batch; a single failure still resolves
         to its own fallback, exactly as the sequential version did. */
      await Promise.all([
        (async () => { if (typeof s.getAddresses === "function") { try { serverAddresses = await s.getAddresses(); serverAddressesError = false; } catch { serverAddressesError = true; } } })(),
        (async () => { if (typeof s.getCoins === "function") { try { serverCoins = await s.getCoins(); coinsLoadError = false; } catch { serverCoins = null; coinsLoadError = true; } } })(),
        /* PK-E (C-16 §2 #16): checkout reads the saved payment methods. */
        (async () => { if (typeof s.getPaymentMethods === "function") { try { serverPayments = await s.getPaymentMethods(); serverPaymentsError = false; } catch { serverPaymentsError = true; } } })(),
        (async () => { if (typeof s.getCoupons === "function") { try { serverCoupons = await s.getCoupons(); couponsLoadError = false; } catch { couponsLoadError = true; } } })(),
      ]);
      /* Loop 15 Q2 (P3): on ENTERING checkout, coupons already applied
         are carried over from an earlier visit — the "applied
         automatically" label would be a lie for them, so clear the
         auto-applied flag and remember the carried-over codes for the
         honest note. (Repaints inside checkout skip this: see
         enteredCheckout above.) */
      if (enteredCheckout) {
        carriedOverCoupons = [...appliedCoupons];
        if (carriedOverCoupons.length) autoAppliedCoupon = null;
      }
      /* Council L8 (S-FE-2, E2-P2-2): the old flow priced the cart
         BEFORE auto-apply (preview #1), then validated, then priced
         AGAIN with the applied coupons (preview #2) — two serial
         preview round-trips on every checkout entry that auto-applied.
         Validate first, then price ONCE with the final coupon set.
         The single preview below covers the no-auto-apply case too
         (appliedCoupons unchanged), so no entry loses its preview. */
      /* PK-E (C-16) + Slice B3: auto-apply the best wallet coupon of
         EACH stacking bucket when the buyer hasn't applied one — 1
         platform + 1 store + 1 Select, using the server's
         stacking_type on each wallet coupon. The server preview is
         the authority on what each code pays, so this only ever
         applies codes the server validates.
         Loop 12 (collect-gating): platform coupons auto-apply by
         design (no collect step); store/select coupons auto-apply
         ONLY when the buyer collected them
         (already_collected === true) — an uncollected store code is
         never auto-applied. Explicit entry is unaffected: a buyer
         may still type an uncollected code at checkout and the
         server validates it. */
      /* Loop 15 Q2 (P2): auto-apply validates each candidate code
         against the cart — with an empty cart every validation 400s,
         so skip the whole block (fetchCheckoutPreviews is gated the
         same way above).
         Council L8 (E2-P3-1): auto-apply runs on checkout ENTRY only.
         paint() re-runs prefetchCommerce on every repaint, and gating
         only on !appliedCoupons.length meant a buyer's Remove was
         undone by the next repaint re-applying the best coupon. The
         generation check below covers the in-flight case: a validation
         that resolves after a remove/manual-apply is discarded. */
      if (enteredCheckout && !appliedCoupons.length && allCartLines().length && (serverCoupons ?? []).length && typeof s.validateCouponsMany === "function") {
        const codes = serverCoupons.filter((w) => !w.already_redeemed && (w.stacking_type === "platform" || w.already_collected === true)).map((w) => w.code).slice(0, 6);
        /* Council L4 (FX4-FE-A, BE-2): ONE validate-many call for all
           candidates — the old loop fired a sequential validate per
           code (up to 6 round-trips, each re-pricing the cart). */
        try {
          const gen = couponGen;
          const { results = [] } = await s.validateCouponsMany(codes, checkoutItemsPayload());
          const bestByType = new Map();
          for (const res of results) {
            if (!res?.valid) continue;
            const type = couponTypeOfWallet(res.code) ?? "platform";
            const cur = bestByType.get(type);
            if (!cur || res.discount > cur.discount) bestByType.set(type, { code: res.code, discount: res.discount });
          }
          const best = [...bestByType.values()].sort((a, b) => b.discount - a.discount);
          if (best.length && gen === couponGen && !appliedCoupons.length) { appliedCoupons = best.map((b) => b.code); autoAppliedCoupon = best[0].code; carriedOverCoupons = []; }
        } catch { /* a failed validation run simply skips auto-apply */ }
      }
      /* Single preview for this entry, priced with the final coupon
         set (see the note above the auto-apply block). */
      await fetchCheckoutPreviews();
      /* L9 FE-2 (E2-P2-1): entry prefetch complete — later repaints
         in this visit skip the cycle (see the guard at the top).
         A failed preview leaves the flag clear so a repaint retries. */
      if (!serverPreviewError) checkoutPrefetchDone = true;
    } else if (view === "orders") {
      const tab = p.get("tab") || "all";
      const pageNum = Math.max(1, Number(p.get("page") || 1) || 1);
      /* L38 FE-2: keep the held list for the disputes-tab reuse
         check below; other tabs reset as before. */
      if (tab !== "disputes") serverOrders = [];
      serverOrdersTotalPages = 1;
      serverOrdersError = false;
      /* PK-E (C-32) + FE-1: status tabs use the server ?status= filter;
         Completed merges the delivered + completed lists (the backend
         takes one status per call). Search (?search=) and the date
         range (?from=/?to=, YYYY-MM-DD) are sent to the backend too —
         the old client-side filter over the loaded page is gone.
         Deleted orders are a real server list (?deleted=true), not a
         dead end: the soft-delete endpoint exists (DELETE /orders/:id)
         and deleted rows are hidden from every other list. */
      const orderSearch = (p.get("q") || "").trim();
      const orderFrom = /^\d{4}-\d{2}-\d{2}$/.test(p.get("from") || "") ? p.get("from") : "";
      const orderTo = /^\d{4}-\d{2}-\d{2}$/.test(p.get("to") || "") ? p.get("to") : "";
      const orderFilters = {
        ...(orderSearch ? { search: orderSearch } : {}),
        ...(orderFrom ? { from: orderFrom } : {}),
        ...(orderTo ? { to: orderTo } : {}),
      };
      /* Council L3 (S-FE-2): the detail cache is keyed to this list —
         a repaint of the SAME list keeps it (the background loader
         below refills it once); a different tab/page/filters wipes it
         so a stale detail can never paint under another order. */
      const ordersKey = `${tab}|${pageNum}|${JSON.stringify(orderFilters)}`;
      const sameList = ordersSecondaryFor === ordersKey;
      /* L38 FE-2 (F2-4): disputes tab repaint refetched orders x2;
         reuse a <30s same-key list (retry clears the stamp). */
      const reuseOrders = tab === "disputes" && lastOrdersPrefetch?.key === ordersKey && Date.now() - lastOrdersPrefetch.at < 30000 && Array.isArray(serverOrders) && serverOrders.length >= 0 && lastOrdersPrefetch.at > 0 && serverOrdersError === false && ordersSecondaryFor === ordersKey;
      if (!sameList) { serverOrderDetails = {}; ordersSecondaryFor = ""; }
      if (!reuseOrders && typeof s.getOrders === "function") {
        try {
          const single = { "to-pay": "placed", processing: "confirmed", processed: "shipped" }[tab];
          if (tab === "deleted") {
            const pg = await s.getOrders({ ...orderFilters, deleted: true, page: pageNum, per_page: 20 }, { noRetry: true });
            serverOrders = pg?.items ?? pg ?? [];
            serverOrdersTotalPages = pg?.total_pages ?? 1;
          } else if (single) {
            const pg = await s.getOrders({ ...orderFilters, status: single, page: pageNum, per_page: 20 }, { noRetry: true });
            serverOrders = pg?.items ?? pg ?? [];
            serverOrdersTotalPages = pg?.total_pages ?? 1;
          } else if (tab === "completed" || tab === "to-review") {
            const [a, b] = await Promise.all([s.getOrders({ ...orderFilters, status: "delivered", page: pageNum, per_page: 20 }, { noRetry: true }), s.getOrders({ ...orderFilters, status: "completed", page: pageNum, per_page: 20 }, { noRetry: true })]);
            serverOrders = [...(a?.items ?? []), ...(b?.items ?? [])].sort((x, y) => String(y.placed_at ?? "").localeCompare(String(x.placed_at ?? "")));
            serverOrdersTotalPages = Math.max(a?.total_pages ?? 1, b?.total_pages ?? 1);
          } else {
            const pg = await s.getOrders({ ...orderFilters, page: pageNum, per_page: 20 }, { noRetry: true });
            serverOrders = pg?.items ?? pg ?? [];
            serverOrdersTotalPages = pg?.total_pages ?? 1;
          }
        } catch { serverOrders = []; serverOrdersTotalPages = 1; serverOrdersError = true; }
      }
      /* Council L3 (S-FE-2): first paint waits only for the LIST.
         The per-order detail fetches (up to 20 GET /orders/:id) and
         the disputes list used to block it — 6.5/5.9s on the list,
         6.9/9.1s on disputes under council load. They now load behind
         the paint and repaint when they land, the same lazy pattern
         as the PDP secondary load and the dispute message threads.
         The disputes tab still blocks on the disputes list itself
         (its cards need it); only the per-order details go behind. */
      if (!sameList && !serverOrdersError) {
        ordersSecondaryFor = ordersKey;
        const wantedIds = (serverOrders || []).map((o) => o.id);
        orderDetailsLoading = true;
        void (async () => {
          const c2 = await loadCommerce();
          const s2 = c2.store;
          /* Deleted orders are 404 on GET /orders/:id by design, so
             their item details stay hidden — the list rows render from
             the list fields only. */
          if (tab !== "deleted") await hydrateOrderDetails(s2, wantedIds);
          if (tab !== "disputes") await loadDisputes(s2);
          /* My Orders redesign: sidebar profile, real tab counts and
             first-item thumbnails load behind the first paint with
             the rest of the secondary data. Counts use the same
             one-page-of-100 approach as the account overview (exact
             totals, per-status probes only past 100 orders) and are
             cached for a minute so tab switches don't refetch. */
          if (!serverProfile && typeof s2.getProfile === "function") {
            try { serverProfile = await s2.getProfile(); } catch { /* sidebar falls back to a neutral label */ }
          }
          if (Date.now() - ordersCountsFetchedAt > 60000 && typeof s2.getOrders === "function") {
            ordersCountsFetchedAt = Date.now();
            try {
              const [pg, del] = await Promise.all([
                s2.getOrders({ page: 1, per_page: 100 }, { noRetry: true }),
                s2.getOrders({ deleted: true, page: 1, per_page: 1 }, { noRetry: true }).catch(() => null),
              ]);
              const items = pg?.items ?? pg ?? [];
              if ((pg?.total ?? items.length) <= 100) {
                const n = (st) => items.filter((o) => o.status === st).length;
                serverOrderStatusCounts = {
                  all: pg?.total ?? items.length,
                  placed: n("placed"), toShip: n("confirmed"),
                  shipped: n("shipped"), toReview: n("delivered") + n("completed"),
                  cancelled: n("cancelled"), deleted: del?.total ?? null,
                };
              } else {
                const [placed, confirmed, shipped, delivered, completed, cancelled] = await Promise.all(
                  ["placed", "confirmed", "shipped", "delivered", "completed", "cancelled"].map((status) =>
                    s2.getOrders({ status, page: 1, per_page: 1 }, { noRetry: true })),
                );
                serverOrderStatusCounts = {
                  all: pg?.total ?? null,
                  placed: placed?.total ?? 0, toShip: confirmed?.total ?? 0,
                  shipped: shipped?.total ?? 0,
                  toReview: (delivered?.total ?? 0) + (completed?.total ?? 0),
                  cancelled: cancelled?.total ?? 0, deleted: del?.total ?? null,
                };
              }
            } catch { /* keep last known counts — unknown is not zero */ }
          }
          if (tab !== "deleted") {
            const pids = [...new Set((serverOrders || []).flatMap((o) => (serverOrderDetails[o.id]?.items ?? []).slice(0, 1).map((it) => it.product_id).filter(Boolean)))].filter((pid) => !serverOrderItemImages[pid]).slice(0, 12);
            await Promise.all(pids.map(async (pid) => {
              try { const r = await fetchProductDetail(pid); if (r?.ok && r.item) serverOrderItemImages[pid] = r.item; } catch { /* fallback tile */ }
            }));
          }
          orderDetailsLoading = false;
          /* L28 FE-2: data-arrival repaint — bootRepaint reuses the
             orders+cart prefetch instead of refetching both. */
          if (view === "orders" && (p.get("tab") || "all") === tab && Math.max(1, Number(p.get("page") || 1) || 1) === pageNum) paint({ bootRepaint: true });
        })();
      }
      if (tab === "disputes") await loadDisputes(s);
      /* L28/L29 FE-2: stamp success AND failure for the bootRepaint
         reuse guard — a 500 list used to refetch on boot paint 2
         (x2 auto-retry x2 paints = x4). Try again refetches. */
      lastOrdersPrefetch = { key: ordersKey, at: Date.now() };
    } else if (view === "order") {
      
/* Timeline Progress 1 (shadcnblocks, Mahin 2026-12-25): order
   timeline, design as-is, Nook orange. Real history dates/notes
   only — a step with no history row shows no invented date. */
const NK_TL_CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
function nkOrderTimeline(status, history, placedAt) {
  const steps = ["placed", "confirmed", "shipped", "delivered"];
  const labels = { placed: "Placed", confirmed: "Confirmed", shipped: "Shipped", delivered: "Delivered" };
  const desc = {
    placed: t("Your order was placed.", "আপনার অর্ডার দেওয়া হয়েছে।"),
    confirmed: t("The seller confirmed your order.", "বিক্রেতা আপনার অর্ডার নিশ্চিত করেছেন।"),
    shipped: t("Your order is on its way.", "আপনার অর্ডার পথে আছে।"),
    delivered: t("Your order was delivered.", "আপনার অর্ডার ডেলিভারি হয়েছে।"),
  };
  const at = {}, note = {};
  for (const h of history ?? []) { if (!at[h.status]) { at[h.status] = h.at; note[h.status] = h.note ?? ""; } }
  if (at.completed && !at.delivered) { at.delivered = at.completed; note.delivered = note.completed ?? ""; }
  if (!at.placed && placedAt) at.placed = placedAt;
  const cancelled = status === "cancelled";
  const reached = cancelled
    ? Math.max(0, ...steps.map((k, i) => (at[k] ? i : -1)))
    : ({ placed: 0, confirmed: 1, shipped: 2, delivered: 3, completed: 3 }[status] ?? 0);
  const allDone = status === "delivered" || status === "completed";
  const sel = cancelled ? reached : reached;
  const fill = (reached / 3) * 75;
  const stepHTML = steps.map((k, i) => {
    const state = allDone || i < reached ? "is-done" : i === reached ? (cancelled ? "is-done" : "is-current") : "is-todo";
    return `<button type="button" class="nk-tl-step ${state}" data-tl-step="${i}" role="tab" aria-selected="${i === sel}"><span class="nk-tl-dot">${state === "is-done" ? NK_TL_CHECK : ""}</span><span class="nk-tl-label">${local(labels[k])}</span></button>`;
  }).join("");
  const panels = steps.map((k, i) => {
    const nl = note[k] ? historyNoteLabel(note[k]) : "";
    const text = i > reached && !cancelled ? t("Not yet.", "এখনো হয়নি।") : (nl && nl !== orderStatusLabel(k) ? nl : desc[k]);
    return `<div class="nk-tl-panel" data-tl-panel="${i}"${i === sel && !cancelled ? "" : " hidden"}><p class="nk-tl-date">${at[k] ? esc(fmtOrderDate(new Date(at[k]))) : "—"}</p><p class="nk-tl-text">${esc(text)}</p></div>`;
  }).join("");
  const cancelPanel = cancelled
    ? `<div class="nk-tl-panel is-cancelled" data-tl-panel="cancelled"><p class="nk-tl-date">${at.cancelled ? esc(fmtOrderDate(new Date(at.cancelled))) : "—"}</p><p class="nk-tl-text">${esc(note.cancelled ? historyNoteLabel(note.cancelled) : t("This order was cancelled.", "এই অর্ডারটি বাতিল করা হয়েছে।"))}</p></div>`
    : "";
  return `<div class="nk-timeline${cancelled ? " is-cancelled" : ""}" role="tablist" aria-label="${local("Status timeline")}"><div class="nk-tl-steps"><span class="nk-tl-fill" style="width:${fill}%"></span>${stepHTML}</div>${panels}${cancelPanel}</div>`;
}
if (typeof document !== "undefined" && !document.__nkTlBound) {
  document.__nkTlBound = true;
  document.addEventListener("click", (e) => {
    const btn = e.target.closest?.(".nk-tl-step");
    if (!btn) return;
    const root = btn.closest(".nk-timeline");
    if (!root) return;
    root.querySelectorAll(".nk-tl-step").forEach((b) => b.setAttribute("aria-selected", String(b === btn)));
    root.querySelectorAll("[data-tl-panel]").forEach((p) => { p.hidden = p.dataset.tlPanel !== btn.dataset.tlStep; });
  });
}

/* PK-E (§2 #12): order detail reads GET /orders/:id + /protection. */
      serverOrderDetail = null; serverOrderProtection = null;
      const id = p.get("id");
      if (id && typeof s.getOrder === "function") {
        try { serverOrderDetail = await s.getOrder(id); } catch { serverOrderDetail = null; }
        if (typeof c.api === "function") {
          try { const prot = await c.api(`/api/v1/orders/${encodeURIComponent(id)}/protection`, { auth: true }); serverOrderProtection = prot ?? null; } catch { serverOrderProtection = null; }
        }
      }
      await loadDisputes(s);
    } else if (view === "confirmation") {
      /* PK-E (§2 #11): the confirmation page re-reads the just-placed
         orders by number — nothing is trusted from the URL alone. */
      serverPlacedOrders = [];
      serverOrderDetails = {};
      serverPlacedItemImages = {};
      const wanted = (p.get("placed") || "").split(",").map((x) => x.trim()).filter(Boolean);
      if (wanted.length && typeof s.getOrders === "function") {
        try {
          const pg = await s.getOrders({ page: 1, per_page: 50 });
          const all = pg?.items ?? pg ?? [];
          serverPlacedOrders = all.filter((o) => wanted.includes(o.order_number) || wanted.includes(o.id));
          await hydrateOrderDetails(s, serverPlacedOrders.map((o) => o.id));
          /* Confirmation redesign: order items carry no image in the
             API, so thumbnails come from the public product detail
             (active products only; draft/deleted keep the icon
             fallback). Capped + parallel; failures are silent. */
          const pids = [...new Set(serverPlacedOrders.flatMap((o) => (serverOrderDetails[o.id]?.items ?? []).map((it) => it.product_id).filter(Boolean)))].slice(0, 12);
          await Promise.all(pids.map(async (pid) => {
            try { const r = await fetchProductDetail(pid); if (r?.ok && r.item) serverPlacedItemImages[pid] = r.item; } catch { /* fallback tile */ }
          }));
        } catch { serverPlacedOrders = []; }
      }
    } else if (view === "wholesale") {
      /* PK-E (X-04 "Order it again"): the Business page reads the
         buyer's own orders to offer them again. */
      if (typeof s.getOrders === "function") {
        try {
          const pg = await s.getOrders({ page: 1, per_page: 20 });
          serverOrders = pg?.items ?? pg ?? [];
          serverOrderDetails = {};
          await hydrateOrderDetails(s, (serverOrders || []).map((o) => o.id));
        } catch { serverOrders = []; }
      }
    } else if (view === "account") {
      const tab = p.get("tab") || "overview";
      /* Council L7 (S-FE-2, BE-1 handoff): these reads are independent
         — each writes its own server* slot with its own fallback — but
         they ran as ~10 sequential round-trips before first paint
         (BE-1 measured the chain p50 707 ms / p95 1,391 ms under load,
         Σ p50 ≈ the sum of the parts). Fire them as one parallel batch
         and await the batch; a single failure still resolves to its own
         fallback, exactly as the sequential version did. The 5-way
         orders fan-out was already a Promise.all; it becomes one job
         in the batch. The notifications pagination below stays
         sequential (each page appends to the last), and the settings /
         coins reads join the batch only when their tab is open. */
      const accountJobs = [];
      accountLoadError = false; accountLoadErrorStatus = null; wishlistLoadError = false;
      /* L20 FIX-FE2: await the early-kicked profile promise (see
         earlyProfile above) — never a second getProfile() call. */
      accountJobs.push((async () => { if (earlyProfile) { try { serverProfile = await earlyProfile; } catch (e) { serverProfile = null; accountLoadError = true; accountLoadErrorStatus = apiErrorStatus(e); } } else accountLoadError = true; })());
      /* Council L11 FE-2 (E3 pager note): a "Load more" click repaints
         through here, so every pager click also refetched
         unread-count (2 notification requests per click). Paging
         marks nothing read, so on a pager-append paint — same owner
         + language as the cached rows, notifPage past the cached
         tail — the count on screen cannot have changed; skip the
         refetch and keep serverUnread. Any other account paint
         (first entry, tab switch, mark-read repaint where notifPage
         is not past the tail) still refetches as before. */
      const notifPagerAppend =
        tab === "notifications" &&
        serverNotifications &&
        Array.isArray(serverNotifications.items) &&
        serverNotifications._owner === (serverProfile?.id ?? null) &&
        serverNotifications._lang === (storeLanguage() === "bn" ? "bn" : "en") &&
        notifPage > (serverNotifications.page ?? 1);
      /* FE-2b: boot's second paint re-enters here seconds later —
         reuse a fresh count (<20s, no mark-read since: that resets
         serverUnreadFetchedAt) instead of a second unread-count. */
      if (!notifPagerAppend && Date.now() - serverUnreadFetchedAt >= 20000)
        accountJobs.push((async () => { if (typeof s.getUnreadCount === "function") { try { const u = await s.getUnreadCount(); serverUnread = typeof u === "object" ? (u.unread_count ?? 0) : (u ?? 0); serverUnreadFetchedAt = Date.now(); serverUnreadError = false; } catch { serverUnreadError = true; /* keep last known count — unknown is not zero */ } } })());
      if (tab === "saved" || tab === "overview") accountJobs.push((async () => { if (typeof s.getWishlist === "function") { try { const pg = await s.getWishlist(); serverWishlist = Array.isArray(pg) ? pg : (pg?.items ?? []); saved = new Set(serverWishlist.map((w) => w.product_id)); } catch { serverWishlist = []; wishlistLoadError = true; } } })());
      if (tab === "addresses" || tab === "overview") accountJobs.push((async () => { if (typeof s.getAddresses === "function") { try { serverAddresses = await s.getAddresses(); serverAddressesError = false; } catch { serverAddressesError = true; } } })());
      if (tab === "payment" || tab === "overview") accountJobs.push((async () => { if (typeof s.getPaymentMethods === "function") { try { serverPayments = await s.getPaymentMethods(); serverPaymentsError = false; } catch { serverPaymentsError = true; } } })());
      if (tab === "coins" || tab === "overview") accountJobs.push((async () => { if (typeof s.getCoins !== "function") return; if (Date.now() - lastCoinsFetchedAt < 30000) return; lastCoinsFetchedAt = Date.now(); try { serverCoins = await s.getCoins(); coinsLoadError = false; } catch { serverCoins = null; coinsLoadError = true; } })());
      if (tab === "coupons" || tab === "overview") accountJobs.push((async () => { if (typeof s.getCoupons === "function") { try { serverCoupons = await s.getCoupons(); couponsLoadError = false; } catch { couponsLoadError = true; } } })());
      /* PK-F-A (#8/#13): overview status counts come from the server
         totals (per_page=1), so they are real counts, not page counts;
         the coins tab also fetches the full ledger (limit 100) so the
         streak can look back past the 20 recent entries. */
      if (tab === "overview" && typeof s.getOrders === "function") {
        accountJobs.push((async () => {
          try {
            /* L29 FE-2 (E3 P3): was 5 status probes. One page of 100
               carries every status for the overwhelming majority;
               counts stay exact. Only >100 orders fall back to the
               per-status totals (no buyer counts endpoint exists). */
            const pg = await s.getOrders({ page: 1, per_page: 100 }, { noRetry: true });
            const items = pg?.items ?? pg ?? [];
            if ((pg?.total ?? items.length) <= 100) {
              const n = (st) => items.filter((o) => o.status === st).length;
              serverOrderStatusCounts = {
                placed: n("placed"), toShip: n("confirmed"),
                shipped: n("shipped"), toReview: n("delivered") + n("completed"),
              };
            } else {
              const [placed, confirmed, shipped, delivered, completed] = await Promise.all(
                ["placed", "confirmed", "shipped", "delivered", "completed"].map((status) =>
                  s.getOrders({ status, page: 1, per_page: 1 }, { noRetry: true })),
              );
              serverOrderStatusCounts = {
                placed: placed?.total ?? 0,
                toShip: confirmed?.total ?? 0,
                shipped: shipped?.total ?? 0,
                toReview: (delivered?.total ?? 0) + (completed?.total ?? 0),
              };
            }
          } catch { serverOrderStatusCounts = null; }
        })());
        accountJobs.push(loadDisputes(s));
      }
      if (tab === "coins" && typeof c.api === "function") {
        accountJobs.push((async () => { if (Date.now() - lastCoinsLedgerFetchedAt < 30000) return; lastCoinsLedgerFetchedAt = Date.now(); try { serverCoinsLedger = await c.api("/api/v1/coins/ledger?limit=100&page=1", { auth: true, noRetry: true }); coinsLedgerLoadError = false; } catch { serverCoinsLedger = null; coinsLedgerLoadError = true; } })());
      }
      /* FE-2: Settings tab reads the real notification prefs. */
      if (tab === "settings" && typeof c.api === "function") {
        accountJobs.push((async () => { try { serverNotifPrefs = await c.api("/api/v1/users/me/notifications", { auth: true }); } catch { serverNotifPrefs = null; } })());
      }
      /* Slice B4: the followed-stores tab (and the overview count)
         read the server list — the store page is the source of
         truth, so the local cache is overwritten from it here. */
      if (tab === "followed" || tab === "overview") accountJobs.push(syncFollowedStores());
      /* D3-01: each job is timeout-bounded; a hung endpoint resolves
         to its fallback (profile/wishlist set the error flags above
         via the post-batch check) instead of blocking first paint. */
      await Promise.all(accountJobs.map((j) => withTimeout(j).catch(() => {})));
      if (!serverProfile) accountLoadError = true;
      if (tab === "notifications") {
        if (typeof s.getNotifications === "function") {
          try {
            /* Council L6 (S-FE-2, E3-P2-2): the endpoint pages at 100
               (total_pages is in the envelope) — "Load more"
               accumulates instead of replacing. Council L10 FE-2
               (P3-4): fetch ONLY the pages past the cached tail
               (one request per click); the cached rows are reused
               only for the same owner + language, anything else
               starts again at page 1. */
            const lang = storeLanguage() === "bn" ? "bn" : undefined;
            const owner = serverProfile?.id ?? null;
            let cached =
              serverNotifications &&
              Array.isArray(serverNotifications.items) &&
              serverNotifications._owner === owner &&
              serverNotifications._lang === (lang ?? "en")
                ? serverNotifications
                : null;
            if (!cached && serverNotifications) notifPage = 1;
            let items = cached ? cached.items : [];
            let total = cached ? cached.total : 0;
            const loaded = cached ? (cached.page ?? 1) : 0;
            for (let pg = loaded + 1; pg <= notifPage; pg++) {
              const nxt = await s.getNotifications({ lang, per_page: 100, page: pg });
              items = items.concat(Array.isArray(nxt) ? nxt : (nxt?.items ?? []));
              total = nxt?.total ?? total;
            }
            serverNotifications = { items, total, page: notifPage, per_page: 100, total_pages: Math.max(1, Math.ceil(total / 100)), _owner: owner, _lang: lang ?? "en" };
            serverNotificationsError = false;
          } catch {
            serverNotificationsError = true;
            /* Keep the rows already on screen; a failed append rolls
               the page count back so the next click retries it. */
            if (serverNotifications) notifPage = serverNotifications.page ?? 1;
            else serverNotifications = null;
          }
        }
      } else { notifPage = 1; serverNotifications = null; }
      /* Council L14 FE-2: stamp for the boot-repaint reuse above. */
      lastAccountPrefetch = { tab, at: Date.now() };
    } else if (view === "product" && item) {
      /* L24 W1 (W4-2): same deferral as the logged-out branch — first
         paint waits only for the detail. The follow-cache + wishlist
         refreshes are secondary too: they run once per product behind
         the paint and repaint when done, so a signed-in shopper does
         not stare at the skeleton while they settle. */
      await loadProductServerData(item.id, { deferSecondary: true });
      if (pdpExtrasFor !== item.id) {
        pdpExtrasFor = item.id;
        void (async () => {
          /* Slice B4: the PDP Follow button must agree with the store
             page — refresh the follow cache from the server. */
          await syncFollowedStores();
          if (typeof s.getWishlist === "function") { try { const w = await s.getWishlist(); const wl = Array.isArray(w) ? w : (w?.items ?? []); saved = new Set(wl.map((x) => x.product_id)); } catch { /* keep the in-memory set */ } }
          if (view === "product" && p.get("id") === item.id) paint();
        })();
      }
    }
  } catch (e) {
    // Render with whatever was cached; the action that needs the data
    // surfaces the error honestly instead of every paint toasting.
  }
}


const $ = (id) => document.getElementById(id);
const main = $("suite-main"),
  dialog = $("suite-dialog");
/* Loop 2 W3: `p`/`view` are `let`, not `const` — same-view tab switches
   navigate in-page (see spaTabGo below): pushState + re-derive `p` +
   the same paint() a full load runs. Cross-view history steps reload. */
let p = new URLSearchParams(location.search),
  view = p.get("view") || "categories";
/* Council L20 FIX-FE2 (E2 P3 cart CLS): commerce.html tags <html>
   hdr-simple for view=cart AND disableNav=YES, but storefrontHeader
   now gives cart the FULL header (only disableNav is simple), so
   the static reserve under-reserved cart by the nav row (MAIN top
   60→114 @1280, 106→161 @390). suite.css overrides the hdr-simple
   reserve to the full-header heights; this class marks the one
   genuinely-simple case so that override leaves it alone. */
if (p.get("disableNav") === "YES") document.documentElement.classList.add("hdr-simple-real");
/* Loop 68 FIX-1 (K2): back/forward scroll restoration is the one
   mechanism that can present seller-register already scrolled
   (L68-A probe3: restored scrollY=434, intro hidden under the sticky
   header). scroll-padding-top does NOT move a restored scroll offset
   — the browser restores the exact scrollY — so on the two seller
   views restoration is disabled and a bfcache restore scrolls to the
   top, matching the SPA-nav behaviour (scroll resets to 0, verified
   L68-A/C). Seller views still restore to the top.
   Council L13 (FE-2, E2 P3): other views kept "auto", but the page
   paints async (skeleton, then boot's second paint), so on Back the
   browser restored against the short skeleton and clamped PDP
   scrollY 1600 → 104, never re-applying once content grew. Own the
   restoration instead: manual everywhere, save scrollY per URL in
   sessionStorage, and on a back/forward load re-apply it after
   paint (retrying while late paints land, until the user scrolls). */
try { history.scrollRestoration = "manual"; } catch {}
const scrollSaveKey = () => "nook-scroll:" + location.pathname + location.search;
let backScrollTarget = null;
let backScrollDeadline = 0;
function armBackScrollRestore() {
  if (view === "seller" || view === "seller-register" || location.hash) return;
  try {
    const saved = Number(sessionStorage.getItem(scrollSaveKey()));
    if (Number.isFinite(saved) && saved > 0) {
      backScrollTarget = saved;
      backScrollDeadline = Date.now() + 4000;
    }
  } catch {}
}
if (performance.getEntriesByType?.("navigation")?.[0]?.type === "back_forward")
  armBackScrollRestore();
let scrollSaveQueued = false;
function saveScrollPos() {
  if (backScrollTarget !== null) return; // don't overwrite target with the clamped offset
  try { sessionStorage.setItem(scrollSaveKey(), String(Math.round(window.scrollY))); } catch {}
}
window.addEventListener("scroll", () => {
  if (scrollSaveQueued) return;
  scrollSaveQueued = true;
  requestAnimationFrame(() => { scrollSaveQueued = false; saveScrollPos(); });
}, { passive: true });
window.addEventListener("pagehide", saveScrollPos);
for (const ev of ["wheel", "touchmove", "keydown"])
  window.addEventListener(ev, () => { backScrollTarget = null; }, { passive: true });
function restoreBackScroll() {
  if (backScrollTarget === null) return;
  if (Math.abs(window.scrollY - backScrollTarget) > 2)
    window.scrollTo(0, backScrollTarget);
  if (Date.now() < backScrollDeadline) setTimeout(restoreBackScroll, 200);
  else backScrollTarget = null;
}
if (view === "seller" || view === "seller-register") {
  window.addEventListener("pageshow", (event) => { if (event.persisted) window.scrollTo(0, 0); });
}
let item = byId.get(p.get("id"));
/* Phase 4 — also resolve stores created by the Seller Center registration
   flow (nook-market-seller-registered-stores; record shape from seller.js:
   { id: slug, name, slug, city, focus, categories, since, reply, initial,
   type }). Their shape matches the static stores, so storefrontPageHTML
   renders the minimal storefront; they have no listings yet, so the grid
   starts empty until the seller publishes products. */
let merchant = stores.find((store) => store.id === p.get("id"))
  ?? read("seller-registered-stores", []).find(
    (store) => store.id === p.get("id") || store.slug === p.get("id"),
  );
let storePageData = null;
let selectedSuppliers = new Set(read("compared-suppliers", [])
  .filter((id) => stores.some((store) => store.id === id)).slice(0, 3));
let cart = {};
let saved = new Set();
let compared = new Set(
  read("compare", [])
    .filter((id) => byId.has(id))
    .slice(0, 4),
);
/* F100-L7 W1: the declaration above runs at module eval, when `byId`
   is still EMPTY (ensureCatalog() hydrates it async in boot) — so on
   every fresh load the stored IDs were filtered against an empty map
   and discarded, and nothing ever re-derived the set. The PDP click
   flow could therefore never accumulate products across full loads
   (L6 W1 proof). Re-derive from storage once the catalogue is
   hydrated — same pattern as recomputeCatalogSets() below. The
   byId.size guard matters: with an unhydrated (or failed) catalogue
   the stored set must be kept intact, never pruned on an empty map. */
function syncCompared() {
  if (!byId.size) return;
  const kept = read("compare", [])
    .filter((id) => byId.has(id))
    .slice(0, 4);
  if (kept.length === compared.size && kept.every((id) => compared.has(id))) return;
  compared = new Set(kept);
  write("compare", kept);
}
let FREE_SHIP_THRESHOLD = 1500;
/* Admin-editable platform setting (GET /api/v1/platform-settings):
   the cart free-shipping bar/labels follow the live threshold; the
   1500 default stands until the fetch lands or if it fails. */
fetch("/api/v1/platform-settings")
  .then((r) => (r.ok ? r.json() : null))
  .then((cfg) => {
    const v = Number(cfg?.free_shipping_threshold ?? cfg?.settings?.free_shipping_threshold);
    if (Number.isFinite(v) && v > 0 && v !== FREE_SHIP_THRESHOLD) {
      FREE_SHIP_THRESHOLD = v;
      paint();
    }
  })
  .catch(() => {});
let shipOption = read("ship-option", "standard");
let useCoins = read("use-coins", false);
/* Drop codes that no longer exist (e.g. a seller discount switched off) so a
   stale code can't occupy one of the 3 stack slots while discounting ৳0. */
let appliedCoupons = [];
/* Council L8 (E2-P3-1): bumped on every buyer coupon change (manual
   apply, remove, order placed) so an in-flight auto-apply validation
   can tell it is stale and must not overwrite the buyer's choice. */
let couponGen = 0;
/* Council L14 FE-2 (E2 P3): measured height of the coupon-origin
   note the last time it was shown this page load. Removing the
   auto-applied coupon used to collapse the note, shifting the
   promo box + protection box (CLS 0.048 remove / 0.143 cumulative
   @390 BN). Once shown, its space stays reserved (empty,
   aria-hidden) for the rest of the checkout visit; a visit that
   never showed the note keeps the old hidden, gap-free layout. */
let couponOriginReservePx = 0;
/* PK-E (C-16): the code auto-applied from the wallet on this checkout,
   so the page can say so honestly. Cleared when the buyer removes it. */
let autoAppliedCoupon = null;
/* Loop 15 Q2 (P3): codes already applied when a checkout visit STARTS
   were carried over from an earlier visit — they were NOT auto-applied
   now, so the note must say "carried over", not "applied
   automatically". Snapshot on checkout entry only (paint() re-runs
   prefetchCommerce on every repaint, so the snapshot must not fire
   there — lastPrefetchView tracks the entry). */
let carriedOverCoupons = [];
let lastPrefetchView = null;
/* Slice B3: the stacking bucket is the SERVER's — GET /coupons
   carries `stacking_type` ("platform" | "store" | "select") and
   `is_select` on every view, derived server-side from scope + the
   Select flag (a per-product coupon occupies the Select bucket).
   The frontend pre-check below only mirrors that rule so a doomed
   code is refused before a round trip; the preview
   (placeable:false + a plain-language reason) and checkout (400 with
   the same plain-language reason — L8-J1: neither names the bucket
   nor the codes) are the authority, and their refusal is shown
   as-is. The old "up to 3 codes, any 3" rule is gone: any 3 codes
   stack only when they are one per bucket. */
function couponTypeOfWallet(code) {
  const found = (serverCoupons ?? []).find((w) => String(w.code).toUpperCase() === String(code).toUpperCase());
  if (!found) return null;
  if (typeof found.stacking_type === "string" && found.stacking_type) return found.stacking_type;
  if (found.is_select) return "select";
  return found.store_id ? "store" : "platform";
}
const couponTypeName = (type) => (type === "store" ? "Store" : type === "select" ? "Select" : "Platform");
/* Loop 18 W1: the 1+1+1 conflict sentence, in the shopper's language.
   The type word goes through local() ("Store" → "দোকান" etc. — the
   same keys the coupon badge uses), so BN reads fully Bengali; EN is
   byte-identical to the old string. Both call sites (wallet toast +
   checkout #coupon-status) share this so they can't drift apart.
   `end` is "." at the status site (old string had the period) and ""
   in the toast. */
const couponConflictMessage = (conflict, end = "") => t(
  `Only one ${couponTypeName(conflict.type)} coupon can stack — ${conflict.clash} is already applied${end}`,
  `একসাথে কেবল একটি ${local(couponTypeName(conflict.type))} কুপন ব্যবহার করা যায় — ${conflict.clash} ইতিমধ্যে প্রয়োগ করা হয়েছে${end === "." ? "।" : ""}`,
);
/* The already-applied code blocking this one under 1+1+1, or null. */
function couponStackConflict(code) {
  const type = couponTypeOfWallet(code);
  if (!type) return null;
  const clash = appliedCoupons.find((c) => couponTypeOfWallet(c) === type);
  return clash ? { type, clash } : null;
}
const knownStoreIds = () => new Set([
  ...stores.map((s) => s.id),
  ...read("seller-registered-stores", []).map((s) => s.id ?? s.slug),
]);
const storedFollowed = read("followed-stores", []);
let followedStores = new Set(storedFollowed.filter((id) => knownStoreIds().has(id)));
if (followedStores.size !== storedFollowed.length)
  write("followed-stores", [...followedStores]);
/* Slice B4: overwrite the local follow cache from the server list
   (GET /users/me/followed-stores). The store page is the source of
   truth — if the cache and the server disagree, the server wins.
   A failed fetch leaves the cache untouched (the PDP still renders)
   instead of pretending the user follows nothing. */
async function syncFollowedStores() {
  const c = await loadCommerce();
  if (typeof c.store?.getFollowedStores !== "function") return false;
  try {
    const pg = await c.store.getFollowedStores({ page: 1, per_page: 100 });
    const items = Array.isArray(pg) ? pg : (pg?.items ?? []);
    serverFollowedStores = items;
    serverFollowedStoresError = false;
    /* Server ids are real by definition — no catalogue filter here
       (a followed store may not be in the loaded catalogue page). */
    followedStores = new Set(items.map((s) => s.id).filter(Boolean));
    write("followed-stores", [...followedStores]);
    return true;
  } catch {
    /* Council L3: record the failure — the followed tab renders a
       retry state from this, never a wrong empty state. */
    serverFollowedStoresError = true;
    return false;
  }
}
function fmtDay(d) {
  /* Dhaka calendar day: delivery dates must not depend on the server's
     local timezone (the old code used VM-local dates). */
  return d.toLocaleDateString("en-US", { month: "short", day: "2-digit", timeZone: "Asia/Dhaka" });
}
/* F3-11: order history shows year + time (fmtDay stays month/day only —
   delivery ranges must not gain a time). */
function fmtOrderDate(d) {
  const en = d.toLocaleString("en-US", { month: "short", day: "2-digit", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "Asia/Dhaka" });
  /* Loop 18 W2-NEW-1: BN shows Bengali month/digits with a 24h clock (no AM/PM left to translate). EN byte-identical. */
  if (storeLanguage() === "bn") return bnDateLabel(d.toLocaleString("en-US", { month: "short", day: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Dhaka" }));
  return en;
}
/* Council L7 (S-FE-2, E3-P3-3): date-only, localized ("Dec 08, 2026" /
   "ডিসে ০৮, ২০২৬") — replaces the raw ISO slices ("2026-12-08") the
   order timeline and ship-by line printed. Noon Dhaka pins the date
   so the VM's local timezone can never shift the day. */
function fmtShortDate(iso) {
  const day = String(iso ?? "").slice(0, 10);
  const d = new Date(day + "T12:00:00+06:00");
  if (!day || Number.isNaN(d.getTime())) return day;
  return bnDateLabel(d.toLocaleDateString("en-US", { month: "short", day: "2-digit", year: "numeric", timeZone: "Asia/Dhaka" }));
}
function deliveryRange(city) {
  const base = city === "Dhaka" ? 3 : 5;
  const start = new Date(Date.now() + base * 864e5);
  const end = new Date(Date.now() + (base + 2) * 864e5);
  return { start: fmtDay(start), end: fmtDay(end), label: fmtDay(start) + " - " + fmtDay(end) };
}
/* Delivery options priced the way the server prices them
   (pricing.rs shipping_fee_for): Standard is free only when the ORDER
   subtotal reaches ৳1,500 — a per-item freeShipping flag never makes
   delivery free on its own. Callers pass the line subtotal (unit price
   × qty); without one the paid city fee is shown and the checkout
   preview is the authority. L8-J1: the old freeItem ৳0 override showed
   Standard Free / Express ৳90 / Economy Free on the PDP for a ৳960
   freeShipping item while checkout charged ৳60 / ৳150 / ৳60.
   Express is Standard + ৳90 (never free); Economy costs Standard. */
function shipOptionsFor(city, entry, subtotal = null) {
  const std = shipping(city);
  const range = deliveryRange(city);
  const fast = new Date(Date.now() + 864e5);
  const fastEnd = new Date(Date.now() + 2 * 864e5);
  const slow = new Date(Date.now() + 6 * 864e5);
  const slowEnd = new Date(Date.now() + 9 * 864e5);
  /* PK-E DECISION (C-13, flagged for the parent to overrule): Economy
     costs the STANDARD fee (৳60 Dhaka / ৳120 elsewhere). The backend
     charges Standard for Economy "per spec" (pricing.rs), so the old
     frontend ৳40/৳80 showed one price on the PDP and charged another
     at checkout. The checkout total itself always came from the server
     preview, so only the PDP estimate changes here. */
  const lineSubtotal = subtotal ?? (entry ? pdpUnitPrice(entry, 1) : 0);
  const stdFee = lineSubtotal >= FREE_SHIP_THRESHOLD ? 0 : std;
  return [
    { id: "standard", name: "Standard delivery", fee: stdFee, eta: city === "Dhaka" ? "3–5 days" : "5–7 days", range: range.label },
    { id: "express", name: "Express delivery", fee: stdFee + 90, eta: "1–2 days", range: fmtDay(fast) + " - " + fmtDay(fastEnd) },
    { id: "economy", name: "Economy delivery", fee: stdFee, eta: "6–9 days", range: fmtDay(slow) + " - " + fmtDay(slowEnd) },
  ];
}
/* Fee for one shipping option on a whole cart. Standard is free when every
   item ships free OR the subtotal reaches the free-shipping threshold
   (the cart bar promises this — the old code never applied it). Express is
   a ৳90 upgrade over free Standard; Economy costs the Standard fee
   (PK-E C-13 decision — the backend charges Standard for Economy). */
function todayStr() {
  return new Date(Date.now() + 6 * 3600e3).toISOString().slice(0, 10);
}
function pdpCoupons(entry) {
  /* Coupon lines from the API product detail only: the product's own
     coupon plus the store coupons the detail carries (`apiCoupons`,
     normalised by catalog.js to {code, off, percent?, min}). No
     clip/bookmark — the wallet is the server list, and checkout
     validates each code. */
  const dealText = (c) => `${c.percent ? pctOffLabel(c.percent) : t(cash(c.off || 0) + " off", cash(c.off || 0) + " ছাড়")}${c.min ? t(" orders of " + cash(c.min) + " or more", " — " + cash(c.min) + " বা তার বেশি অর্ডারে") : t(" on any order", " যেকোনো অর্ডারে")}`;
  const lines = [];
  const seen = new Set();
  /* Loop 8 (J2): label by the coupon's real scope — the old code
     called everything "Store coupon", including the sitewide platform
     codes NOOKBF370 / NOOKBF500. "Platform coupon" is the term the
     wallet and checkout already use for sitewide codes; a missing
     scope keeps the old Store label rather than guessing. */
  const scopeLabel = (c) =>
    local(c?.scope === "sitewide" ? "Platform coupon" : c?.scope === "product" ? "Product coupon" : "Store coupon");
  const push = (c, label) => {
    if (!c?.code || seen.has(c.code)) return;
    seen.add(c.code);
    lines.push(`<p class="pdp-coupon">${label}: <strong>${esc(c.code)}</strong> — ${dealText(c)}</p>`);
  };
  push(entry.coupon, scopeLabel(entry.coupon));
  (entry.apiCoupons ?? []).forEach((c) => push(c, scopeLabel(c)));
  return lines.join("");
}

function isPromoted(entry) {
  return read("seller-marketing", []).length > 0 && storeFor(entry).id === read("seller-active-store", "urban");
}
function topSellersIn(category) {
  return products
    .filter((x) => x.category === category)
    .sort((a, b) => salesFor(b) - salesFor(a));
}
/* D06-M6 (FX1): "More to love" on a PDP is about THIS product — same-
   category top sellers first, backfilled with global top sellers to
   reach 12. (The old global sort put an air conditioner + a soft drink
   on a sweater PDP.) Cart/orders have no context product, so their
   rails stay global — do not scope those. */
function moreToLoveFor(item, n = 12, excludeIds = null) {
  const inCat = topSellersIn(item.category).filter((x) => x.id !== item.id && !excludeIds?.has(x.id));
  if (inCat.length >= n) return inCat.slice(0, n);
  const seen = new Set([...inCat.map((x) => x.id), ...(excludeIds ?? [])]);
  seen.add(item.id);
  return [...inCat, ...topSellersInAll().filter((x) => !seen.has(x.id))].slice(0, n);
}
/* One definition of "Top selling" / "Best price" everywhere: the same
   top-10-overall and cheapest-per-category sets market.js uses on the
   homepage. (The old per-category top-3 labelled 71% of the catalogue
   "Top selling"; the old cheapest-per-sub hid the label from products
   whose sub has a single item.) */
/* Catalogue sets are empty until ensureCatalog() hydrates `products`
   (M5 boot) — recomputed there, never at module load. */
let topSellingIds = new Set();
let bestPriceIds = new Set();
function recomputeCatalogSets() {
  topSellingIds = new Set(
    [...products].sort((a, b) => salesFor(b) - salesFor(a)).slice(0, 10).map((x) => x.id),
  );
  bestPriceIds = new Set(
    Object.values(
      products.reduce((acc, item) => {
        if (!acc[item.category] || item.price < acc[item.category].price) acc[item.category] = item;
        return acc;
      }, {}),
    ).map((item) => item.id),
  );
}
function isTopSelling(entry) {
  return topSellingIds.has(entry.id);
}
function isBestPrice(entry) {
  return bestPriceIds.has(entry.id);
}
function saveLine(entry) {
  const save = (entry.original || entry.price) - entry.price;
  if (save <= 0) return "";
  const pct = entry.discount || Math.round((save / entry.original) * 100);
  return t(`Save ${cash(save)} (~${pct}% off)`, `সাশ্রয় ${cash(save)} (~${bnDigits(pct)}% ছাড়)`);
}
function deliveryLine() {
  return t("Delivery: ", "ডেলিভারি: ") + bnDateLabel(deliveryRange(deliveryCity()).label);
}
/* PK-C (Phase 2, Wave 2 slot 1): AliExpress search-card anatomy
   (reports 05/29) — square image, Ad top-right on sponsored, red
   Sale tag while the sale is live, WELCOME DEAL strip only
   when the product carries a welcomeDeal flag (none do today — the
   strip never renders invented deals), white circular cart button
   bottom-right on the image, 2-line title, grey tagline, sold + stars,
   large red bold sale price, struck old price + "saved", "Pay with
   coins at checkout" on Choice items (honest wording — no Nook rule
   promises an extra 5% off with coins), green "Free shipping" when
   freeShipping, hover
   lifts the card and reveals "See preview" + "Similar items" BUTTONS
   ONLY (PK-D wires the quick-view modal and similar-items panel).
   NO "Report fraud item" on cards (Loop 25 W1, L24-W4-6 — the report
   control lives on the PDP only; PK-D owns the shared control).
   NO store name, NO Choice badge on search cards. The same card also
   renders the cart page's "More to love" rail (PK-E's surface) — one
   shared card, not two. */
function richCard(entry, priority = false) {
  const save = (entry.original || entry.price) - entry.price;
  const sold = salesFor(entry);
  /* D2-12: the tagline often repeats the title ("Smartwatch with
     Brown Leather Strap (Smartwatches &…)" under the same title) —
     drop it when it starts with / contains the title. The slot is
     still reserved (nbsp) so price baselines align across a row. */
  const rawTagline = stripProvenance(entry.description ?? "").split(". ")[0];
  const norm = (v) => String(v ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const tagline = rawTagline && norm(rawTagline).startsWith(norm(entry.name).slice(0, 24)) ? "" : rawTagline;
  return `<article class="rich-card"><div class="rich-image"><a href="${url("product", { id: entry.id })}">${productImage(entry, entry.name, priority ? 'fetchpriority="high"' : 'loading="lazy"')}</a>${isPromoted(entry) ? `<span class="promo-tag">Ad</span>` : ""}${isSaleLive() && entry.discount > 0 ? `<span class="bf-tag">${local("Sale")}</span>` : ""}${entry.welcomeDeal ? `<span class="welcome-strip">${local("WELCOME DEAL")} · ${local("Free shipping")}</span>` : ""}${isDemoProduct(entry) ? `<span class="promo-tag">${demoNotForSaleLabel()}</span>` : available(entry) ? `<button type="button" class="rich-cart" data-do="add-quick" data-value="${esc(entry.id)}" aria-label="${t(`Add ${esc(entry.name)} to cart`, `${esc(entry.name)} কার্টে যোগ করুন`)}">${ico("shopping-cart-simple")}</button>` : `<span class="promo-tag">${local("Out of stock")}</span>`}<span class="card-hover"><button type="button" class="preview-btn" data-do="see-preview" data-value="${esc(entry.id)}">${local("See preview")}</button><button type="button" class="similar-btn" data-do="similar-items" data-value="${esc(entry.id)}">${local("Similar items")}</button></span></div><div class="rich-copy"><a href="${url("product", { id: entry.id })}"><h3>${esc(entry.name)}</h3></a><p class="rich-tagline"${tagline ? "" : ' aria-hidden="true"'}>${tagline ? esc(tagline) : "&nbsp;"}</p><p class="rich-meta"><span class="stars">${stars(ratingFor(entry))}</span> ${local(ratingLabel(entry))} · ${sold ? soldLabel(sold) : local("New listing")}</p><p class="rich-price"><span class="money${showStruck(entry, entry.price) ? " sale" : ""}">${cash(entry.price)}</span>${showStruck(entry, entry.price) ? ` <s>${cash(entry.original)}</s>${entry.discount > 0 ? ` <span class="discount-pct">${t(`-${entry.discount}%`, `-${bnDigits(entry.discount)}%`)}</span>` : ""}` : ""}</p>${save > 0 ? `<p class="save-line">${t(`Save ${cash(save)}`, `সাশ্রয় ${cash(save)}`)}</p>` : `<p class="save-line" aria-hidden="true">&nbsp;</p>`}${entry.choice ? `<p class="coins-note">${local("Pay with coins at checkout")}</p>` : ""}${entry.freeShipping ? `<p class="ship-note">${t(`Free shipping per store on store orders of ${cash(FREE_SHIP_THRESHOLD)} or more`, `প্রতি দোকানে ${cash(FREE_SHIP_THRESHOLD)} বা তার বেশি অর্ডারে বিনামূল্যে ডেলিভারি`)}</p>` : `<p class="muted">${deliveryLine()}</p>`}</div></article>`;
}
/* Council L7 (S-FE-2, E3-P2-2): the server's protection note is a
   fixed English sentence ("Protection starts once the order is
   delivered: 15 days … 90 days … open a dispute.") — order detail
   and the Track-order dialog both rendered it raw, so BN showed two
   English sentences before the Bangla resumed. Match that known
   sentence and re-render it through t() with the server's own day
   counts, so a changed window stays correct; any other note passes
   through untouched (never invent a translation for unknown text). */
function protectionNoteText(prot) {
  const note = String(prot?.note ?? "");
  if (/^Protection starts once the order is delivered:/i.test(note)) {
    const generalDays = prot?.protection_days_general ?? 15;
    const nonReceiptWindow = prot?.protection_days_non_receipt ?? 90;
    return t(
      `Protection starts once the order is delivered: ${generalDays} days for general issues and ${nonReceiptWindow} days for non-receipt. If it never arrives, open a dispute.`,
      `অর্ডার ডেলিভারি হওয়ার পর সুরক্ষা শুরু হবে: সাধারণ সমস্যার জন্য ${bnDigits(generalDays)} দিন এবং না পাওয়ার ক্ষেত্রে ${bnDigits(nonReceiptWindow)} দিন। না পেলে বিরোধ খুলুন।`,
    );
  }
  return note || local("Not covered.");
}
function protectionBox(compact = false, strip = false) {
  /* Slice B2 (X-09): Buyer Protection is 15 days for general issues
     and 90 days for non-receipt after delivery — the same windows
     the server reports per order (GET /orders/:id/protection).
     D3: the orders page used the full banner (~140px, half empty)
     above the list — compact one-line variant there. */
  if (compact)
    return `<aside class="surface pad protection-box"><p><strong>${local("Buyer Protection")}</strong> · ${local("Full refund if your order doesn’t arrive or isn’t as described — 15 days after delivery for general issues, 90 days for non-receipt.")} ${textLink("Read buyer protection", url("protection"))}</p></aside>`;
  if (strip)
    return `<aside class="surface protection-box pdpx-protection"><span class="pdpx-shield" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5c0 4.6-3 8.4-7 10-4-1.6-7-5.4-7-10V6z"/><path d="M9 12l2 2 4-4"/></svg></span><div class="pdpx-protection-copy"><h2>${local("Buyer Protection")}</h2><p>${local("Full refund if your order doesn’t arrive or isn’t as described. Coverage lasts 15 days after delivery for general issues, and 90 days for non-receipt. No real payment is taken on Nook.")}</p></div><a class="pdpx-learn" href="${url("protection")}">${t("Learn more", "আরও জানুন")} <svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></a></aside>`;
  return `<aside class="surface pad protection-box"><h2>${local("Buyer Protection")}</h2><p class="muted">${local("Full refund if your order doesn’t arrive or isn’t as described. Coverage lasts 15 days after delivery for general issues, and 90 days for non-receipt. No real payment is taken on Nook.")}</p>${link("Read buyer protection", url("protection"), "quiet")}</aside>`;
}

let chosen = "",
  amount = 1,
  buyMode = "retail",
  reviewFilter = "all";
/* Loop 7 W2 (F1): true once the buyer explicitly clicks a variant.
   productPage() resets PDP state on every paint; the flag lets a late
   detail-sync repaint keep an explicit pick instead of wiping it back
   to the default. A default (never clicked) still resets. */
let pdpVariantUserPicked = false;
/* Council L12 FE-2 (E2 P3, gallery reset pre-settle 4/4): same preserve
   for an explicitly picked gallery image. productPage() resets PDP
   state on every paint, so a dot/thumb/swipe pick made before the
   catalogue/secondary repaint landed was wiped back to image 1.
   Scoped to the product id (like currentProductTabFor): a pick never
   leaks onto a different product; a default (never picked) resets. */
let pdpGalleryUserPicked = false,
  pdpGalleryPickedFor = null;
function markPdpGalleryPicked() {
  if (!item) return;
  pdpGalleryUserPicked = true;
  pdpGalleryPickedFor = item.id;
}
/* L12 FE-2: a dot click smooth-scrolls the swipe strip THROUGH the
   intermediate slides; the swipe scroll handler used to adopt each
   one it passed, so a repaint landing mid-scroll preserved the
   intermediate index (verified: BN dot-3 pick settled on 2/4). While
   a programmatic dot scroll is in flight, the scroll handler ignores
   non-target indices; arrival, a user pointerdown on the strip, or
   the expiry clears the guard. */
let pdpGalleryScrollTarget = null,
  pdpGalleryScrollTargetUntil = 0;
/* ---- PK-D (Phase 2, Wave 2 slot 2): PDP state ----
   chosenVariant is the selected REAL variant object
   {id, name, priceDelta, stock} from the detail endpoint (catalog.js),
   or a generated fallback {id: null, name, priceDelta: 0, stock: null}
   when the product has no real variants. The backend cart applies
   price_delta server-side, so the PDP only displays the variant price;
   the charged total always comes from the server. */
let chosenVariant = null,
  galleryIndex = 0,
  reviewSort = "default",
  reviewPage = 1,
  reviewTotalPages = 1,
  reviewTotal = 0,
  reviewKind = "all",
  reviewKeyword = "";
/* Council L1 F5: the PDP tab the shopper picked — paint() re-renders
   the whole PDP on every background load, and it used to hard-code
   "overview", undoing a Reviews click made in the first seconds.
   The tab sticks across repaints of the SAME product; switching to a
   different product resets to Overview (currentProductTabFor). */
let currentProductTab = "overview",
  currentProductTabFor = null;
/* Annotation price animation plays exactly once per product: paint()
   re-renders the whole PDP when background data lands, and a bare CSS
   animation restarted on the fresh node — price disappeared and
   re-appeared (Mahin spotted it, CDP counted 2 strike+rise pairs).
   Only the first render of a product gets .nk-price-anim; repaints
   and variant updates show the price instantly, never hidden. */
const priceAnimatedFor = new Set();
/* F2-08: "Write a review" is gated on a delivered/completed order for
   this product (the server 403s a review without one). The check runs
   when the reviews tab opens; until it passes, the button stays
   disabled with the honest reason. Checked once per product. */
let reviewEligible = false,
  reviewEligibilityProductId = null;
async function checkReviewEligibility() {
  if (!item || reviewEligibilityProductId === item.id) return;
  reviewEligibilityProductId = item.id;
  reviewEligible = false;
  if (!authedNow) return;
  try {
    const c = await loadCommerce();
    const s = c.store;
    if (typeof s.getOrders !== "function" || typeof s.getOrderDetails !== "function") return;
    for (const status of ["delivered", "completed"]) {
      const pg = await s.getOrders({ status, page: 1, per_page: 50 });
      /* Council L4 (FX4-FE-A, BE-2): one bulk-details call per status
         page instead of one GET /orders/:id per order. */
      let details = [];
      try {
        details = await s.getOrderDetails((pg?.items ?? pg ?? []).map((o) => o.id));
      } catch {
        continue;
      }
      if ((details ?? []).some((d) => (d?.items ?? []).some((it) => it.product_id === item.id))) {
        reviewEligible = true;
        return;
      }
    }
  } catch {
    /* Stays ineligible; the button explains why. */
  }
}
const expandedReviews = new Set();
/* The detail row (real variants/images/store/coupons) when loaded,
   else the catalogue row. */
function pdpDetail() {
  return serverProductDetail && serverProductDetail.id === item?.id
    ? serverProductDetail
    : item;
}
/* Real variants when the seller defined them, else the generated names
   (suite-data.js variantsFor) as price-neutral fallbacks. */
function pdpVariantOptions(entry) {
  const real = (entry?.variants ?? []).filter((v) => v && v.name);
  const options = real.length
    ? real.map((v) => ({
        id: v.id ?? null,
        name: v.name,
        price: typeof v.price === "number" ? v.price : null,
        priceDelta: typeof v.price === "number" ? v.price - (entry?.price ?? 0) : (v.priceDelta ?? 0),
        stock: typeof v.stock === "number" ? v.stock : null,
        options: v.options ?? null,
        sku: v.sku ?? null,
        image: v.image ?? null,
      }))
    : variantsFor(entry).map((name) => ({
        id: null,
        name,
        priceDelta: 0,
        stock: null,
      }));
  /* D3: sizes rendered in API order (L, M, S, XL). Sort when every
     option is a recognisable size; anything else keeps API order. */
  const SIZE_RANK = { XXS: 0, XS: 1, S: 2, M: 3, L: 4, XL: 5, XXL: 6, XXXL: 7 };
  const rank = (name) => {
    const token = String(name).trim().replace(/^size\s*:?\s*/i, "").toUpperCase();
    if (token in SIZE_RANK) return SIZE_RANK[token];
    const num = token.match(/^(?:EU\s?)?(\d+(?:\.\d+)?)$/);
    return num ? 100 + Number(num[1]) : null;
  };
  if (options.length > 1 && options.every((o) => rank(o.name) !== null))
    options.sort((a, b) => rank(a.name) - rank(b.name));
  return options;
}
/* FX1 (D06-H1): variant price delta label — a variant that costs more
   (or less) than the base price says so on its button ("+৳100"), so
   the PDP price never jumps without explanation. cash() localises
   the digits in BN mode. */
const variantDeltaLabel = (opt) => {
  const d = opt?.priceDelta ?? 0;
  if (!d) return "";
  return d > 0 ? ` +${cash(d)}` : ` −${cash(-d)}`;
};
/* AE labels the dimension "Color: <name>" (LP5 PRO). Nook's variant
   rows carry no dimension, so infer it from the names: size-like names
   (EU 42, S/M/L/XL, "Size: S", "Size 6", 0-3 Months) are "Size",
   colour-like names are "Color" — and anything that is neither
   (pack/quantity/material names such as "Gift pack", "Standard",
   "100 ml", "As pictured") is honestly "Variant", never "Color".
   A name carrying both a size token and a colour word
   ("Size 40 / Black") is a compound, so it is "Variant" too. */
function pdpVariantDimension(options) {
  if (!options.length) return "Variant";
  const sizeLike = (n) => {
    const s = String(n).trim();
    const hadPrefix = /^size\s*:?\s*/i.test(s);
    const t = s.replace(/^size\s*:?\s*/i, "");
    return (
      /^(EU\s?)?\d{2}(\.\d)?$|^(XXS|XS|S|M|L|XL|XXL|XXXL)$|^\d+(-\d+)?\s*months?$/i.test(t) ||
      (hadPrefix && /^\d{1,2}(\.\d)?$/.test(t))
    );
  };
  /* Colour words seen in the real catalogue (incl. finishes such as
     Natural/Oak/Walnut and shades such as Light/Dark). "Steel" is
     deliberately absent — a material, not a colour. */
  const colorWord =
    /\b(red|green|blue|black|white|yellow|pink|purple|orange|brown|gr[ae]y|gold|silver|beige|navy|maroon|teal|cyan|magenta|violet|lavender|turquoise|coral|ivory|cream|khaki|olive|burgundy|peach|mint|rose|lime|indigo|salmon|tan|charcoal|bronze|copper|fuchsia|aqua|crimson|scarlet|azure|multi|clear|natural|oak|walnut|dark|light)\b/i;
  const colorLike = (n) => {
    const s = String(n).trim();
    if (!colorWord.test(s)) return false;
    /* A size token anywhere in the name makes it a compound
       ("Size 40 / Black"), not a pure colour. */
    return !/(^|[\s/:])(EU\s?\d{2}(\.\d)?|XXS|XS|S|M|L|XL|XXL|XXXL|\d{1,2}(\.\d)?|\d+(-\d+)?\s*months?)(?=[\s/:]|$)/i.test(
      s.replace(/^size\s*:?\s*/i, ""),
    );
  };
  if (options.every((o) => sizeLike(o.name))) return "Size";
  if (options.every((o) => colorLike(o.name))) return "Color";
  return "Variant";
}
/* Variation combinations (2026-12-20): when variants carry an options
   object ({Size:"M",Color:"Red"}), render one chip row per group.
   A chip is disabled when no in-stock combination matches it together
   with the other groups' current picks — unavailable combinations
   can never be selected. Legacy flat variants keep the single row. */
function pdpVariantGroups(options) {
  const groups = [];
  for (const opt of options) {
    if (!opt.options) return [];
    for (const [name, value] of Object.entries(opt.options)) {
      let g = groups.find((x) => x.name === name);
      if (!g) { g = { name, values: [] }; groups.push(g); }
      if (!g.values.includes(value)) g.values.push(value);
    }
  }
  return groups;
}

/* Cart Stock 2 (shadcnblocks): dot + stock line under the variant
   picker, follows the chosen variant's real stock. */
function nkStockLineHTML(entry) {
  const stock = pdpStock(entry);
  const name = chosenVariant?.name ?? chosen ?? "";
  if (stock == null) return "";
  if (stock <= 0)
    return `<p class="nk-stock-line is-out" id="nk-stock-line"><span class="nk-stock-dot" aria-hidden="true"></span>${t("Out of stock", "স্টকে নেই")}</p>`;
  if (stock <= 5)
    return `<p class="nk-stock-line is-low" id="nk-stock-line"><span class="nk-stock-dot" aria-hidden="true"></span>${name ? t(`Only ${stock} left in ${esc(local(name))}`, `${esc(local(name))}-এ মাত্র ${bnDigits(stock)}টি বাকি`) : t(`Only ${stock} left`, `মাত্র ${bnDigits(stock)}টি বাকি`)}</p>`;
  return `<p class="nk-stock-line" id="nk-stock-line"><span class="nk-stock-dot" aria-hidden="true"></span>${name ? t(`In stock in ${esc(local(name))}`, `${esc(local(name))} স্টকে আছে`) : local("In stock")}</p>`;
}
function pdpVariantSelectorHTML(entry, options) {
  const groups = pdpVariantGroups(options);
  if (!groups.length) {
    const dimension = pdpVariantDimension(options);
    return `<p class="choice-heading">${local(dimension)} <strong id="selected-variant">${esc(local(chosen))}</strong>${dimension === "Size" ? ` <button type="button" class="quiet size-guide-link" data-do="size-guide" style="margin-left:8px">${local("Size guide")}</button>` : ""}</p>
      <div class="variant-row" aria-label="${local("Product variants")}">${options.map((opt, i) => `<button class="variant${opt.stock === 0 ? " variant-out" : ""}" type="button" data-do="variant" data-value="${esc(opt.id ?? opt.name)}" aria-pressed="${opt.name === chosen}"${opt.stock === 0 ? " disabled" : ""}${i >= 8 ? ' hidden data-extra-variant="1"' : ""}>${opt.image || image(entry) ? `<span class="pdpx-variant-thumb"><img src="${esc(opt.image || image(entry))}" alt="" width="44" height="44" loading="lazy" decoding="async"></span>` : ""}<span>${esc(local(opt.name))}${variantDeltaLabel(opt)}</span></button>`).join("")}</div>
      ${options.length > 8 ? `<button type="button" class="quiet" data-do="variants-more">${local("View More")}</button>` : ""}${nkStockLineHTML(entry)}`;
  }
  const selected = chosenVariant?.options ?? {};
  return groups.map((g) => `<p class="choice-heading">${esc(local(g.name))} <strong>${esc(local(selected[g.name] ?? ""))}</strong></p>
    <div class="variant-row" role="group" aria-label="${esc(local(g.name))}">${g.values.map((value) => {
      /* A value is unavailable only when every combination carrying
         it is out of stock. Disabling against the current other-group
         pick would deadlock (L only in Blue, Blue only in L: both
         chips disabled) — clicking instead switches the other group
         to the nearest in-stock combination. */
      const compatible = options.filter((o) => o.options[g.name] === value);
      const available = compatible.some((o) => o.stock !== 0);
      const thumb = compatible.find((o) => o.image)?.image;
      return `<button class="variant${available ? "" : " variant-out"}" type="button" data-do="variant-group" data-value="${esc(g.name)}|${esc(value)}" aria-pressed="${selected[g.name] === value}"${available ? "" : " disabled"}>${thumb ? `<span class="pdpx-variant-thumb"><img src="${esc(thumb)}" alt="" width="44" height="44" loading="lazy" decoding="async"></span>` : ""}<span>${esc(local(value))}</span></button>`;
    }).join("")}</div>`).join("") +
    `<p class="muted pu-variant-meta" id="selected-variant">${esc(local(chosen))}${chosenVariant?.sku ? ` · SKU ${esc(chosenVariant.sku)}` : ""}${chosenVariant?.stock != null ? ` · ${t(`${chosenVariant.stock} in stock`, `স্টকে ${bnDigits(chosenVariant.stock)}টি`)}` : ""}</p>` + nkStockLineHTML(entry);
}
const pdpPrice = (entry) =>
  (entry?.price ?? 0) + (chosenVariant?.priceDelta ?? 0);
/* Council L2 (S-FE-2): save amount + % derive from the SELECTED
   variant's price — one function for the render and for every variant
   click, so the price, the save line and the % badge can never disagree
   again (L/XL used to keep the base-price "Save ৳2,700 · 50% off"). */
const pdpSaveFigures = (entry) => {
  const price = pdpPrice(entry);
  const save = (entry.original || price) - price;
  const pct = entry.original ? Math.round((save / entry.original) * 100) : 0;
  return { save, pct };
};
const pdpSaveLineText = (entry) => {
  const { save, pct } = pdpSaveFigures(entry);
  return t(`Save ${cash(save)}${pct > 0 ? ` (~${pctOffLabel(pct)})` : ""}`, `সাশ্রয় ${cash(save)}${pct > 0 ? ` (~${pctOffLabel(pct)})` : ""}`);
};
/* Council L5 (S-FE-2, E2-P1-2): a struck MRP is honest only while the
   shown price is actually below it. When a variant costs >= its MRP
   there is no deal to strike through — hide the <s>, the % badge and
   any save claim for that price, everywhere the price is shown. */
const showStruck = (entry, price) =>
  (entry?.original ?? 0) > 0 && (price ?? entry?.price ?? 0) < entry.original;
const currentOfferText = (entry) => {
  const { save, pct } = pdpSaveFigures(entry);
  return save > 0
    ? t(pct + "% below the sample list price", "নমুনা তালিকার মূল্যের চেয়ে " + bnDigits(pct) + "% কম")
    : local("Standard price");
};
const pdpStock = (entry) =>
  chosenVariant?.stock ?? stockFor(entry);
function pdpQtyCap(entry) {
  if (!entry) return 0;
  return Math.max(
    0,
    Math.min(99, entry.maxPerShopper ?? 99, pdpStock(entry)),
  );
}
/* Unit price at the current qty: the variant price, then the bundle
   rule on top of it (display estimate only — the server is the pricing
   authority for charged totals). */
function pdpUnitPrice(entry, qty = 1) {
  if (!entry) return 0;
  return effectiveUnitPrice({ ...entry, price: pdpPrice(entry) }, qty);
}
const soldText = (n) => soldLabel(n);
/* Gallery sources: the detail images in position order, primary image
   first when it is not among them; the video thumb (first, with a play
   icon) only when item.video is set — it never is for API products
   (no video field), so no fake video thumb is rendered. */
function pdpGalleryImages(entry) {
  const imgs = (entry?.images ?? [])
    .map((im) => (typeof im === "string" ? im : im?.url))
    .filter(Boolean);
  const primary = image(entry);
  const list = primary && !imgs.includes(primary) ? [primary, ...imgs] : imgs;
  return list.length ? list : primary ? [primary] : [];
}
/* L37 FE-2 (F2-6): exactly one eager fetchpriority=high hero — the
   copy the viewport actually shows (mobile swipe gallery <=760px,
   desktop main photo above; suite.css breakpoint) — with src byte-
   identical to the server preload href and no crossorigin/srcset
   mismatch, so the preload can be reused. Every other PDP image
   (thumbs, hidden hero copy, later slides) is lazy + low. */
const pdpHeroMobile = () =>
  typeof matchMedia !== "undefined" && matchMedia("(max-width: 760px)").matches;
const pdpGallerySrc = (entry) =>
  pdpGalleryImages(entry)[galleryIndex] ?? image(entry);
/* Council L1: cheapest in-stock variant — the card price is the base
   price, so the PDP must open on it. Sold-out options never win; if
   every option is sold out, the cheapest overall still wins. */
const cheapestVariant = (options) => {
  const pool = options.filter((o) => o.stock !== 0);
  const list = pool.length ? pool : options;
  if (!list.length) return null;
  /* Tie at the cheapest price: prefer M (the size default shoppers
     expect) over the now-first S in sorted order. */
  return list.reduce(
    (best, o) =>
      (o.priceDelta ?? 0) < (best.priceDelta ?? 0) ||
      ((o.priceDelta ?? 0) === (best.priceDelta ?? 0) &&
        /^m$/i.test(String(o.name).trim()) &&
        !/^m$/i.test(String(best.name).trim()))
        ? o
        : best,
    list[0],
  );
};
function resetPdpState(entry) {
  const options = pdpVariantOptions(entry);
  /* Default to the cheapest option that is actually in stock — never
     a sold-out first option, and never a pricier first option: the
     card price is the base price, so opening on a +৳100/+৳300 variant
     showed a higher headline price than the card clicked (Spykar
     ৳2,699 card → ৳2,799 PDP on L). */
  chosenVariant = cheapestVariant(options);
  chosen = chosenVariant?.name ?? "";
  galleryIndex = 0;
  reviewPage = 1;
  reviewSort = "default";
  reviewKind = "all";
  reviewKeyword = "";
}
let previousFocus, toastTimer;
/* Stars that match the numeric rating (cards used to show a fixed ★★★★★). */
const stars = (rating) => {
  const filled = Math.max(0, Math.min(5, Math.round(rating)));
  return "★".repeat(filled) + "☆".repeat(5 - filled);
};
const ico = (name) =>
  icons[name]
    ? `<span class="glyph" style="--icon:url('${icons[name]}')" aria-hidden="true"></span>`
    : "";
/* Button Group Actions 1 (shadcnblocks) lucide-style icons */
const nkIco = (paths) => `<svg class="nk-bg-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const NK_ICO_COMPARE = nkIco('<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7"/><path d="M11 18H8a2 2 0 0 1-2-2V9"/>');
const NK_ICO_SHARE = nkIco('<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.59 13.51 6.83 3.98M15.41 6.51l-6.82 3.98"/>');
const NK_ICO_THUMB = nkIco('<path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/>');
const NK_ICO_PLUS = nkIco('<path d="M5 12h14M12 5v14"/>');
const NK_ICO_STORE = nkIco('<path d="m2 7 4.41-4.41A2 2 0 0 1 7.83 2h8.34a2 2 0 0 1 1.42.59L22 7"/><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><path d="M15 22v-4a2 2 0 0 0-2-2h-2a2 2 0 0 0-2 2v4"/><path d="M2 7h20"/><path d="M22 7v3a2 2 0 0 1-2 2 2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 16 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 12 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 8 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 4 12a2 2 0 0 1-2-2V7"/>');
const NK_ARROW = '<svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg>';
const nkLabel = (label) => {
  const text = String(local(label));
  return /\s*→$/.test(text) ? esc(text.replace(/\s*→$/, "")) + " " + NK_ARROW : esc(text);
};
const link = (label, path, style = "") =>
  `<a class="${style}" href="${path}">${nkLabel(label)}</a>`;
const button = (label, action, value = "", style = "quiet", attrs = "") =>
  `<button type="button" class="${style}" data-do="${action}" data-value="${esc(value)}"${attrs ? " " + attrs : ""}>${action === "add-detail" ? NK_BAG_ICO : ""}${nkLabel(label)}</button>`;
const actionLink = (label, path) => link(label, path, "solid");
/* Inline sentence link — the quiet pill broke sentences into big
   buttons (D3 confirmation / order detail protection lines). */
const textLink = (label, path) =>
  `<a href="${path}" style="text-decoration:underline">${esc(local(label))}</a>`;
const badge = (label, style = "") =>
  `<span class="suite-badge ${style}">${esc(label)}</span>`;
const money = (value) => `<span class="money">${cash(value)}</span>`;
const cartCount = () =>
  Object.values(cart).reduce((total, qty) => total + qty, 0);
const sharedHeader = $("suite-header");
function paintHeader() {
  /* Council L28 FE-2 (E8 P2 keyboard): storefrontHeader rebuilds
     the header innerHTML on every paint, dropping the focused
     node — tabbing through the PDP header intermittently reset
     focus to BODY mid-header. Capture the focused header control
     (and a typed search value) before the rebuild and restore it
     after, only when focus was inside the header. */
  const ae = document.activeElement;
  const focusSnap = ae && ae !== document.body && sharedHeader.contains(ae)
    ? {
        id: ae.id || "",
        header: ae.dataset?.header || "",
        doAction: ae.dataset?.do || "",
        cls: ae.className || "",
        tag: ae.tagName,
        value: "value" in ae ? ae.value : null,
        sel: (() => { try { return ae.selectionStart; } catch { return null; } })(),
      }
    : null;
  storefrontHeader(sharedHeader, { count: cartCount() });
  if (focusSnap && (document.activeElement === document.body || !document.activeElement?.isConnected)) {
    const cand = focusSnap.id
      ? sharedHeader.querySelector("#" + CSS.escape(focusSnap.id))
      : focusSnap.header
        ? sharedHeader.querySelector(`[data-header="${CSS.escape(focusSnap.header)}"]`)
        : focusSnap.doAction
          ? sharedHeader.querySelector(`[data-do="${CSS.escape(focusSnap.doAction)}"]`)
          : [...sharedHeader.querySelectorAll(focusSnap.tag)].find((el) => el.className === focusSnap.cls);
    if (cand) {
      if (focusSnap.value != null && "value" in cand && cand.value !== focusSnap.value) cand.value = focusSnap.value;
      cand.focus({ preventScroll: true });
      if (focusSnap.sel != null) { try { cand.setSelectionRange(focusSnap.sel, focusSnap.sel); } catch {} }
    }
  }
  /* Council L28 FE-2 (E8 P2): at 390 the delivery button is
     icon-only (its text span is display:none) with no accessible
     name. Stamp the same localised "Deliver to <city>" text the
     span carries at 1280 as its aria-label on every header paint
     (same precedent as All Categories below). */
  const deliveryBtn = sharedHeader.querySelector(".market-delivery");
  if (deliveryBtn) {
    const parts = [...deliveryBtn.querySelectorAll("small, strong")].map((el) => el.textContent.trim()).filter(Boolean);
    const name = (parts.length ? parts.join(" ") : deliveryBtn.textContent).trim().replace(/\s+/g, " ");
    if (name) deliveryBtn.setAttribute("aria-label", name);
  }
  /* Council L10 FE-2 (P3-3): in the 1025-1279px compact band the
     simple-header All Categories pill is icon-only (suite.css) and
     its text span is display:none, which would leave the button
     with no accessible name. Stamp the same localised name as an
     aria-label on every header paint (storefrontHeader rebuilds
     the header innerHTML each time); identical to the visible
     text at widths where the span shows. */
  sharedHeader
    .querySelector(".market-header-main .all-categories-btn")
    ?.setAttribute("aria-label", local("All Categories"));
  /* L41 FE-2 (E6): sticky .wholesale-nav offsets by the MEASURED
     header height (159/161px mobile, 114px desktop, BN may differ)
     via CSS var — top:0 hid it under the z75 header on scroll.
     Sticky offset never affects flow layout, so no CLS. */
  const headerH = sharedHeader.offsetHeight; /* container itself is .market-header */
  if (headerH) document.documentElement.style.setProperty("--nook-header-h", headerH + "px");
}
window.addEventListener("resize", () => {
  const headerH = sharedHeader.offsetHeight; /* container itself is .market-header */
  if (headerH) document.documentElement.style.setProperty("--nook-header-h", headerH + "px");
});
bindStorefrontHeader(sharedHeader, (city) => {
  /* L41 FE-2 (E2 P2): header city change must re-price the PDP
     .ship-options cards too, not just the estimate line. */
  refreshDeliveryUI(city);
  if ($("checkout-city")) {
    $("checkout-city").value = city;
    const stateSel = $("checkout-state");
    if (stateSel && CITY_DIVISION[city]) stateSel.value = CITY_DIVISION[city];
    refreshCheckoutTotal();
  }
});
/* Council L4 (FX4-FE-A, FE-1 handoff): commerce search suggestions
   NEVER worked (pre-existing). Root cause: bindStorefrontHeader()
   (storefront.js) binds the suggestion listeners directly to the
   #search / #search-suggest elements it finds at bind time — but
   suite.js binds BEFORE the first paintHeader(), when the header is
   still empty, and storefrontHeader() rebuilds the header innerHTML
   on EVERY paint, so those elements (and any listeners on them) are
   destroyed on every repaint. bindStorefrontHeader() is also
   idempotent (Loop 3), so re-calling it after paint is a no-op. The
   fix lives here, as DELEGATED listeners on the header container
   itself (the container survives innerHTML repaints): every handler
   re-queries the LIVE #search / #search-suggest. Behaviour mirrors
   storefront.js's suggestion code exactly — same 150 ms debounce,
   same API calls (GET /search/suggestions + GET /products?q=), same
   markup/roles, same keyboard + click handling — so home and
   commerce suggestions match. */
const commerceSearchInput = () => sharedHeader.querySelector("#search");
const commerceSuggestBox = () => sharedHeader.querySelector("#search-suggest");
let commerceSuggestActive = -1;
let commerceSuggestSeq = 0;
let commerceSuggestTimer = 0;
const commerceSuggestOptions = () => {
  const box = commerceSuggestBox();
  return box ? [...box.querySelectorAll("[data-suggest],[data-suggest-brand],[data-suggest-dept],[data-suggest-trend]")] : [];
};
const commerceCloseSuggest = () => {
  const box = commerceSuggestBox();
  const input = commerceSearchInput();
  if (box) box.hidden = true;
  commerceSuggestActive = -1;
  input?.removeAttribute("aria-activedescendant");
  input?.setAttribute("aria-expanded", "false");
};
const commerceHighlightSuggest = (index) => {
  const options = commerceSuggestOptions();
  if (!options.length) return;
  commerceSuggestActive = (index + options.length) % options.length;
  const input = commerceSearchInput();
  options.forEach((option, i) => {
    const on = i === commerceSuggestActive;
    option.setAttribute("aria-selected", String(on));
    option.classList.toggle("active", on);
    if (on) input?.setAttribute("aria-activedescendant", option.id);
  });
};
/* L41 FE-2r2 (FE-1 handoff): this duplicate commerce suggest
   renderer overwrites the storefront dropdown on commerce pages, so
   it must mirror storefront.js's wholesale behaviour itself instead
   of relying on FE-1's sweep/capture guard: on wholesale/bulk
   surfaces product rows show the MOQ suffix (not a retail-only
   price) and brand/dept picks keep mode=bulk. Same surface test as
   storefront isWholesaleSearchSurface(). Retail surfaces unchanged.
   data-moq marks the suffix so FE-1's interim sweep never doubles it. */
const commerceWholesaleSuggest = () => {
  const params = new URLSearchParams(location.search);
  return (
    params.get("mode") === "bulk" ||
    location.pathname.startsWith("/w/") ||
    ["wholesale", "wholesale-cat", "wholesale-category", "global"].includes(params.get("view") || "")
  );
};
const commerceDeptIdForSub = (sub) => {
  const hit = departments.find(([, , children]) =>
    String(children ?? "")
      .split("|")
      .some((child) => child.toLowerCase() === String(sub).toLowerCase()),
  );
  return hit?.[0] ?? "";
};
const commerceRenderSuggest = (nameHits, brandHits, deptIds) => {
  const input = commerceSearchInput();
  const box = commerceSuggestBox();
  if (!input || !box) return;
  const trendingHits = trendingTerms
    .filter((term) => term.toLowerCase().includes(input.value.trim().toLowerCase()))
    .slice(0, 2);
  /* L40 FE-2 (E1): a typo (shooe) matched nothing and the suite
     dropdown simply stayed closed — mirror the home dropdown
     (storefront.js L39): offer the correction as a pick riding the
     existing data-suggest submit path. */
  const correction = !nameHits.length && !brandHits.length && !deptIds.length && !trendingHits.length
    ? didYouMean(input.value.trim())
    : "";
  if (!nameHits.length && !brandHits.length && !deptIds.length && !trendingHits.length && !correction) {
    commerceCloseSuggest();
    return;
  }
  if (correction) {
    box.innerHTML =
      `<p class="suggest-group">${t("Did you mean", "আপনি কি বোঝাতে চেয়েছেন")}</p>` +
      `<button type="button" role="option" id="suggest-opt-0" aria-selected="false" data-suggest="${esc(correction)}">${ico("magnifying-glass")}<span>${esc(correction)}</span></button>`;
    box.hidden = false;
    commerceSuggestActive = -1;
    input.setAttribute("aria-expanded", "true");
    input.removeAttribute("aria-activedescendant");
    return;
  }
  box.innerHTML =
    (trendingHits.length
      ? `<p class="suggest-group">${t("Trending", "জনপ্রিয়")}</p>` +
        trendingHits.map((term, i) => `<button type="button" role="option" id="suggest-trend-${i}" aria-selected="false" data-suggest-trend="${esc(term)}">${ico("sparkle")}<span>${esc(term)}</span></button>`).join("")
      : "") +
    nameHits.map((item, i) => `<button type="button" role="option" id="suggest-opt-${i}" aria-selected="false" data-suggest="${esc(item.name)}">${ico("magnifying-glass")}<span>${esc(item.name)}</span><small${commerceWholesaleSuggest() ? ' data-moq="1"' : ""}>${cash(item.price)}${commerceWholesaleSuggest() ? t(" / unit · MOQ 20", " / পণ্য · ন্যূনতম ২০টি") : ""}</small></button>`).join("") +
    brandHits.map((brand, i) => `<button type="button" role="option" id="suggest-opt-${nameHits.length + i}" aria-selected="false" data-suggest-brand="${esc(brand)}">${ico("storefront")}<span>Brand: ${esc(brand)}</span></button>`).join("") +
    deptIds
      .map((id, i) => {
        const index = departments.findIndex(([key]) => key === id);
        if (index < 0) return "";
        return `<button type="button" role="option" id="suggest-opt-${nameHits.length + brandHits.length + i}" aria-selected="false" data-suggest-dept="${id}">${ico("squares-four")}<span>${esc(departmentLabel(departments[index][1], index))}</span></button>`;
      })
      .join("");
  box.hidden = false;
  commerceSuggestActive = -1;
  input.setAttribute("aria-expanded", "true");
  input.removeAttribute("aria-activedescendant");
};
sharedHeader.addEventListener("input", (event) => {
  const input = event.target?.closest?.("#search");
  if (!input) return;
  const q = input.value.trim();
  if (q.length < 2) {
    commerceCloseSuggest();
    return;
  }
  clearTimeout(commerceSuggestTimer);
  const seq = ++commerceSuggestSeq;
  commerceSuggestTimer = setTimeout(async () => {
    const query = q.toLowerCase();
    const deptIds = departments
      .filter(([, name]) => String(name).toLowerCase().includes(query))
      .map(([id]) => id)
      .slice(0, 2);
    const [sug, page] = await Promise.all([
      fetchSearchSuggestions(query),
      fetchCatalogPage({ q: query, per_page: 5, sort: "best_match" }),
    ]);
    if (seq !== commerceSuggestSeq) return;
    const nameHits = (page?.items ?? []).slice(0, 5);
    const brandHits = (sug?.items ?? [])
      .filter((s) => s.type === "brand")
      .map((s) => s.text)
      .slice(0, 2);
    const subDepts = (sug?.items ?? [])
      .filter((s) => s.type === "subcategory")
      .map((s) => commerceDeptIdForSub(s.text))
      .filter(Boolean);
    commerceRenderSuggest(nameHits, brandHits, [...new Set([...deptIds, ...subDepts])].slice(0, 2));
  }, 150);
});
/* Suggest click must win over input blur: without this, the 150 ms
   blur timer can hide the dropdown before the click dispatches and
   the suggestion is lost. mousedown preventDefault keeps focus on
   the input. */
sharedHeader.addEventListener("mousedown", (event) => {
  if (event.target?.closest?.("#search-suggest")) event.preventDefault();
});
sharedHeader.addEventListener("click", (event) => {
  const hit = event.target?.closest?.("[data-suggest],[data-suggest-brand],[data-suggest-dept],[data-suggest-trend]");
  if (!hit || !hit.closest("#search-suggest")) return;
  const input = commerceSearchInput();
  if (!input) return;
  if (hit.dataset.suggestTrend) {
    input.value = hit.dataset.suggestTrend;
    const dept = sharedHeader.querySelector("#search-department");
    if (dept) dept.value = "all";
    input.closest("form")?.requestSubmit();
  } else if (hit.dataset.suggest) {
    /* A product suggestion is catalogue-wide, but the submit reads the
       header department select — reset it to "all" so the pick never
       lands on a 0-result page. */
    input.value = hit.dataset.suggest;
    const dept = sharedHeader.querySelector("#search-department");
    if (dept) dept.value = "all";
    input.closest("form")?.requestSubmit();
  } else if (hit.dataset.suggestBrand) {
    /* L41 FE-2r2: wholesale brand/dept picks stay bulk (mirror
       storefront.js); product/trend picks above requestSubmit the
       header form, which carries hidden mode=bulk on wholesale
       surfaces (and suite's submit handler intercepts wholesale
       views), so they already land bulk. */
    location.href = `/?brand=${encodeURIComponent(hit.dataset.suggestBrand)}${commerceWholesaleSuggest() ? "&mode=bulk" : ""}#catalogue`;
  } else {
    location.href = `/?department=${hit.dataset.suggestDept}${commerceWholesaleSuggest() ? "&mode=bulk" : ""}#catalogue`;
  }
});
sharedHeader.addEventListener("focusout", (event) => {
  if (event.target?.closest?.("#search")) setTimeout(commerceCloseSuggest, 150);
});
sharedHeader.addEventListener("keydown", (event) => {
  if (!event.target?.closest?.("#search")) return;
  const box = commerceSuggestBox();
  /* Loop 28 FE-2 round 2 (FE-1 leftover): mirror storefront.js —
     preventDefault stops Chrome clearing the type=search input, and
     stopPropagation stops shortcuts.js's document-level Esc handler
     blurring #search, so focus + query stay and Enter/typing keep
     working after Esc closes the suggestions. */
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    commerceCloseSuggest();
    return;
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    if (!box || box.hidden) {
      /* Loop 28 FE-2 round 3 (R FAIL): mirror storefront.js home
         parity — ArrowDown/Up after Esc reopens the still-populated
         list (options stay in the box, only hidden) without a
         retype/refetch, highlighting first/last. No options (never
         opened / no hits) keeps the native caret behaviour. */
      if (!box || !commerceSuggestOptions().length) return;
      event.preventDefault();
      box.hidden = false;
      commerceSearchInput()?.setAttribute("aria-expanded", "true");
      commerceHighlightSuggest(event.key === "ArrowDown" ? 0 : commerceSuggestOptions().length - 1);
      return;
    }
    event.preventDefault();
    commerceHighlightSuggest(commerceSuggestActive + (event.key === "ArrowDown" ? 1 : -1));
    return;
  }
  if (event.key === "Enter" && commerceSuggestActive >= 0 && box && !box.hidden) {
    event.preventDefault();
    commerceSuggestOptions()[commerceSuggestActive]?.click();
  }
});
/* Loop 7 (I2): the account view is painted once from the logged-out
   state — after a register/sign-in the token is set but #suite-main
   still showed the sign-in empty state until a fresh navigation.
   Re-paint on auth change (the modal is already closed when this
   fires), so the account page shows "Welcome, …" immediately. */
window.addEventListener("nook:auth-changed", () => { paint(); });
/* L42: Esc closes the mobile filter panel and returns focus to the Filters trigger. */
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const layout = document.querySelector(".search-layout.facets-open");
  if (!layout) return;
  layout.classList.remove("facets-open");
  const toggle = layout.querySelector('[data-do="toggle-filters"]');
  toggle?.setAttribute("aria-expanded", "false");
  toggle?.focus();
});
/* L35 FE-2: connection drops/returns while a PDP is open — one
   repaint so the offline banner + h1 state tracks reality. The
   PDP fetch guards cap any refetch this repaint triggers. */
for (const ev of ["offline", "online"])
  window.addEventListener(ev, () => {
    if (view === "product") paint();
    else if (view === "checkout" || view === "cart" || view === "search" || view === "seller" || view === "seller-register") {
      /* L37 FE-2 (F2-1): guest cart/checkout gates track offline
         too. L38 (F2-9): search included. */
      syncCheckoutOffline();
      if (ev === "online" && view === "checkout") void refreshCheckoutTotal();
    }
  });
/* L38 FE-2 (F2-9): api.js network-down latch — the SW-offline
   sequences never fire offline/online and onLine stays true, so
   the first failed API fetch is the signal that syncs the banner
   (and the first success clears it). */
let networkProbeTimer = null, networkProbeTries = 0;
window.addEventListener("nook:network-change", (e) => {
  if (view === "checkout" || view === "cart" || view === "search" || view === "seller" || view === "seller-register") syncCheckoutOffline();
  else if (view === "product") paint();
  /* SW-offline reconnect fires no online event (onLine never
     flipped), so while latched-down on a banner view, probe a
     cheap endpoint every 10s (max 30): first success clears the
     latch in api.js, which re-fires this event and the banner
     syncs away. */
  if (e.detail?.down && !networkProbeTimer && ["checkout", "cart", "search", "product", "seller", "seller-register"].includes(view)) {
    networkProbeTries = 0;
    networkProbeTimer = setInterval(() => {
      if (window.__nookNetworkDown !== true || ++networkProbeTries > 30) {
        clearInterval(networkProbeTimer); networkProbeTimer = null; return;
      }
      void loadCommerce().then((c) => c.api?.("/api/v1/departments", { auth: false, noRetry: true })).catch(() => {});
    }, 10000);
  }
});
const crumb = (...parts) => {
  /* D2-22: BN department crumb duplicated the department name
     ("হোম › পুরুষদের ফ্যাশন › পুরুষদের ফ্যাশন") — drop a part whose
     localised label repeats the previous part. */
  const seen = [];
  const kept = parts.filter((part) => {
    const label = local(Array.isArray(part) ? part[0] : part);
    if (seen.includes(label)) return false;
    seen.push(label);
    return true;
  });
  return `<nav class="crumb" aria-label="${local("Breadcrumb")}">${link("Home", "/")}${kept.map((part) => `<svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>${Array.isArray(part) ? link(...part) : `<span>${esc(local(part))}</span>`}`).join("")}</nav>`;
};
/* L42: commerce chrome (header/footer outside #suite-main) must not
   precede the page h1 or skip levels: pre-main chrome headings demote
   to <p> (same classes/styles), footer h4+ clamps to h3. */
function normalizeChromeHeadings() {
  const mainEl = document.querySelector("#suite-main");
  if (!mainEl) return;
  let prev = 0;
  for (const h of [...document.querySelectorAll("h1,h2,h3,h4,h5,h6")]) {
    const level = Number(h.tagName[1]);
    const inMain = mainEl.contains(h);
    const beforeMain = !inMain && (h.compareDocumentPosition(mainEl) & Node.DOCUMENT_POSITION_FOLLOWING);
    if (beforeMain) {
      const pEl = document.createElement("p");
      pEl.className = h.className; pEl.innerHTML = h.innerHTML;
      for (const a of h.attributes) if (a.name !== "class") pEl.setAttribute(a.name, a.value);
      pEl.classList.add("chrome-heading");
      h.replaceWith(pEl);
      continue;
    }
    if (!inMain && prev && level > prev + 1) {
      const clamped = document.createElement("h" + (prev + 1));
      clamped.className = h.className; clamped.innerHTML = h.innerHTML;
      for (const a of h.attributes) if (a.name !== "class") clamped.setAttribute(a.name, a.value);
      h.replaceWith(clamped);
      prev = prev + 1;
      continue;
    }
    prev = level;
  }
}
function heading(title, copy = "", extra = "") {
  return `<div class="suite-heading"><div><h1>${esc(local(title))}</h1>${copy ? `<p>${esc(local(copy))}</p>` : ""}</div>${extra}</div>`;
}
function empty(title, note, cta = "") {
  /* D4-07: gate-card compacts direct-child empties (suite.css
     #suite-main > .empty-suite.gate-card); nested empties keep
     their in-layout size. */
  return `<div class="surface empty-suite gate-card"><h2>${esc(local(title))}</h2><p>${esc(local(note))}</p>${cta}</div>`;
}
/* Council L3 (S-FE-2): a failed fetch is an error state, never an
   empty state — compact card (suite.css .error-card), the same
   treatment Loop 2 gave the gates. Title/note go through local(),
   so FE-4's BN keys apply once added; until then they fall back to
   the English strings (the keys are listed in the L3 fix report).
   Council L6 (S-FE-2, E4-P3-2): the store-404 page had no <h1> —
   pass h1=true there so the card heading is the page heading. */
function errorState(title, note, cta = "", h1 = false, alert = false) {
  const tag = h1 ? "h1" : "h2";
  return `<div class="surface empty-suite error-card"${alert ? ' role="alert"' : ""}><${tag}>${esc(local(title))}</${tag}><p>${esc(local(note))}</p>${cta}</div>`;
}
function card(entry, wholesale = false, wishlist = false, sample = false, heart = false) {
  /* D2-15: samples are single-unit requests — no MOQ 20 line (the
     20-unit minimum is the real bulk rule, so wholesale keeps it). */
  return `<article class="mini-card">${heart ? `<button type="button" class="pdpx-card-heart" data-do="save" data-value="${esc(entry.id)}" aria-pressed="${saved.has(entry.id)}" aria-label="${esc(local(saved.has(entry.id) ? "Saved to wishlist" : "Save to wishlist"))}">${ico("heart")}</button>` : ""}<a href="${url("product", { id: entry.id, ...(wholesale && !sample ? { mode: "bulk" } : {}) })}"><div class="mini-image">${productImage(entry, entry.name, 'loading="lazy"')}</div><div class="mini-copy"><small>${esc(categoryName(entry))}</small><h3>${esc(entry.name)}</h3>${isDemoProduct(entry) ? `<span class="suite-badge red">${demoNotForSaleLabel()}</span>` : ""}${superDealBadge(entry)}${wholesale && !sample ? `${money(bulkUnitPrice(entry, 50))}<small>${t(" / unit · MOQ 20", " / পণ্য · ন্যূনতম ২০টি")}</small>` : `<span class="money${showStruck(entry, entry.price) ? " sale" : ""}">${cash(entry.price)}</span> ${showStruck(entry, entry.price) ? `<s>${cash(entry.original)}</s>` : ""}${sample ? `<small>${t("Sample available", "নমুনা পাওয়া যাবে")}</small>` : ""}`}</div></a>${wishlist ? `<div class="pdp-shortcuts wishlist-actions">${isDemoProduct(entry) ? `<button type="button" class="quiet" disabled aria-disabled="true">${demoNotForSaleLabel()}</button>` : `<button type="button" class="quiet nk-cart-add" data-do="add-quick" data-value="${esc(entry.id)}">${NK_BAG_ICO}<span>${local("Add to cart")}</span></button>`}<button type="button" class="quiet" data-do="unsave" data-value="${esc(entry.id)}">${local("Remove")}</button></div>` : ""}</article>`;
}
function tiles(entries, wholesale = false, wishlist = false, sample = false, heart = false) {
  return `<div class="suite-grid">${entries.map((entry) => card(entry, wholesale, wishlist, sample, heart)).join("")}</div>`;
}
function notify(message) {
  const toast = $("suite-toast");
  /* F100 Loop 28 W1: toasts were raw English in BN ("Added to your
     cart" on every add). Route through local() — exact-match dict
     lookup, anything dynamic/unlisted falls back to the same English,
     so EN is byte-identical. Seller toasts use this same notify()
     (injected into sellerEvent), so they translate too. */
  /* L27 FE-2: EN toasts start capitalised (server messages arrive
     lowercase); BN text has no case and passes through. */
  toast.textContent = storeLanguage() === "bn" ? local(message) : capitalizeFirst(local(message));
  toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("visible"), 2400);
}
function modal(title, content) {
  previousFocus = document.activeElement;
  /* F100 Loop 28 W1: modal titles were raw English in BN ("Report
     this item", "Clear my data", …). Route through local() — callers
     that already pass local()/t() are idempotent (a Bangla string
     misses the dict and comes back unchanged), dynamic titles
     ("Invoice NK-…", "Offer for <product>") fall back to English,
     so EN is byte-identical. */
  /* Wave 1: commerce.html carries #modal-title again (its removal
     left every modal() title unpainted — D2/D3 finding), so the
     title paints in the panel head and aria-labelledby points at it
     below. Still null-guarded: a missing node must not throw. */
  const titleEl = $("modal-title");
  if (titleEl) titleEl.textContent = local(title);
  const contentEl = $("modal-content");
  if (contentEl) contentEl.innerHTML = content;
  /* Council L5 (S-FE-2, E8-P3-1, suite.js part): aria-labelledby
     sticks after auth closes — auth.js points the shared dialog at
     its own title ("auth-form-title"), and a quick-view opened
     afterwards inherited "Sign in to Nook" as its accessible name.
     Re-derive it on every open: a real title element wins, otherwise
     the attribute goes away entirely (never a stale pointer at an
     element the new content replaced). The close listener below
     clears it too, so the next open starts clean either way. */
  if (dialog) {
    if (titleEl && String(title ?? "").trim()) dialog.setAttribute("aria-labelledby", titleEl.id);
    else dialog.removeAttribute("aria-labelledby");
  }
  if (!dialog.open) dialog.showModal();
}
dialog.addEventListener("close", () => {
  /* PK-D: quick-view / similar-items panels widen the shared dialog;
     drop the wide classes on close so the next modal is normal size.
     Council L2 (S-FE-2): same for the delete-confirm compact size. */
  dialog.classList.remove("qv-wide", "similar-wide", "dialog-compact");
  /* Council L5 (S-FE-2, E8-P3-1): drop the labelledby on close too
     — the title element it pointed at belongs to the closed content. */
  dialog.removeAttribute("aria-labelledby");
  if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
});
dialog.addEventListener("click", (event) => {
  if (event.target === dialog) dialog.close();
});
/* D3: field() inputs had no id/for (label wrapped only) and labels
   read "Contact name*" with no space. Ids are sequenced per render
   so duplicate names across forms on one page stay unique. */
let fieldSeq = 0;
const field = (label, name, attrs = "") => {
  const id = `field-${name}-${++fieldSeq}`;
  return `<label for="${id}">${esc(local(label).replace(/\*$/, " *"))}<input id="${id}" name="${name}" ${attrs}></label>`;
};
const note = (text) => `<p class="demo-note">${esc(local(text))}</p>`;
/* L15 W1: the seller sidebar's bottom fade (suite.css) also fades the
   last link at max scroll. Toggle .scrolled-end exactly at the end so
   the fade disappears there and returns on scroll-back — same pattern
   as syncTableWrapEnd (seller.js), but vertical and owned here so the
   sidebar keeps its cue only while there is more below. A sidebar
   that doesn't overflow never gets the fade either. Scroll events
   don't bubble, so listen in the capture phase; paint() syncs after
   each repaint since the sidebar is re-rendered. */
const syncSellerSidebarEnd = (sb) => {
  if (!sb) return;
  const overflows = sb.scrollHeight > sb.clientHeight;
  const atEnd = sb.scrollHeight - sb.clientHeight - sb.scrollTop <= 1;
  sb.classList.toggle("scrolled-end", !overflows || atEnd);
};
document.addEventListener("scroll", (e) => {
  const sb = e.target?.closest?.(".seller-sidebar");
  if (sb) syncSellerSidebarEnd(sb);
}, true);
/* All Categories redesign 2026-12-19 (spec v1.0, design 1 tab+3col,
   full-width override): grouped directory, compact horizontal cards,
   group tabs, wholesale filter, category+subcategory search.
   Header/footer untouched (shared homepage chrome). */
const CAT_GROUPS = [
  ["fashion", "Fashion & Accessories", "ফ্যাশন ও আনুষঙ্গিক", ["women", "men", "girls", "boys", "footwear", "accessories", "luggage", "hair", "weddings", "gift", "fabric"]],
  ["electronics", "Electronics & Technology", "ইলেকট্রনিকস ও প্রযুক্তি", ["tech", "phones", "computers", "gaming", "software", "digital"]],
  ["home", "Home & Living", "বাড়ি ও জীবনযাপন", ["home", "furniture", "lighting", "appliances", "tools", "garden", "security"]],
  ["essentials", "Beauty, Health & Essentials", "বিউটি, স্বাস্থ্য ও প্রয়োজনীয়", ["beauty", "health", "grocery", "baby", "pets"]],
  ["sports", "Sports, Hobbies & Entertainment", "খেলাধুলা, শখ ও বিনোদন", ["sports", "toys", "books", "crafts", "collectibles"]],
  ["automotive", "Automotive & Mobility", "অটোমোটিভ ও যানবাহন", ["automotive", "motorcycles"]],
  ["business", "Business & Industrial", "ব্যবসা ও শিল্প", ["office", "business", "food-service", "equipment", "renewable", "wholesale-packaging"]],
];
const CAT_TABS = [
  ["all", "All departments", "সব বিভাগ"],
  ["fashion", "Fashion", "ফ্যাশন"],
  ["electronics", "Electronics", "ইলেকট্রনিকস"],
  ["home", "Home & Living", "বাড়ি ও জীবনযাপন"],
  ["essentials", "Essentials", "প্রয়োজনীয়"],
  ["sports", "Sports & Hobbies", "খেলাধুলা ও শখ"],
  ["automotive", "Automotive", "অটোমোটিভ"],
  ["business", "Business", "ব্যবসা"],
];
let catDirGroup = "all", catDirWholesale = false, catDirQuery = "";
const catGroupOf = (id) => CAT_GROUPS.find((g) => g[3].includes(id))?.[0] ?? "other";
const catWholesale = (id) => WHOLESALE_SHELL_DEPTS.has(id) || WHOLESALE_ORPHAN_DEPTS.includes(id);
/* Relevant thumbnails only (spec 26/27): departments without a
   relevant photo get the peach fallback, never an unrelated image. */
const CAT_IMAGES = {
  women: "cat-women.webp", men: "cat-men.webp", footwear: "cat-shoes.webp",
  accessories: "cat-watches.webp", tech: "cat-electronics.webp",
  phones: "cat-phones.webp", computers: "cat-computer.webp",
  home: "cat-home.webp", furniture: "cat-home.webp",
  appliances: "cat-appliances.webp", beauty: "cat-beauty.webp",
  grocery: "cat-groceries.webp", sports: "cat-sports.webp",
  toys: "cat-toys.webp", luggage: "cat-fashion.webp",
  girls: "cat2-girls.webp", boys: "cat2-boys.webp", gift: "cat2-gift.webp",
  weddings: "cat2-weddings.webp", hair: "cat2-hair.webp", fabric: "cat2-fabric.webp",
  gaming: "cat2-gaming.webp", software: "cat2-software.webp", digital: "cat2-digital.webp",
  lighting: "cat2-lighting.webp", tools: "cat2-tools.webp", garden: "cat2-garden.webp",
  security: "cat2-security.webp", health: "cat2-health.webp", baby: "cat2-baby.webp",
  pets: "cat2-pets.webp", crafts: "cat2-crafts.webp", books: "cat2-books.webp",
  collectibles: "cat2-collectibles.webp", automotive: "cat2-automotive.webp",
  motorcycles: "cat2-motorcycles.webp", office: "cat2-office.webp",
  business: "cat2-business.webp", "food-service": "cat2-food-service.webp",
  equipment: "cat2-equipment.webp", renewable: "cat2-renewable.webp",
  "wholesale-packaging": "cat2-wholesale-packaging.webp",
};
function catCard(id, label, sub, index) {
  const display = id === "tech" ? departmentLabel(label, index) : local(label);
  const subs = sub.split("|").filter(Boolean);
  const shown = subs.slice(0, 3);
  const rest = subs.length - shown.length;
  const img = CAT_IMAGES[id];
  const href = catDirWholesale && catWholesale(id) ? wholesaleCatUrl(id) : url("department", { id });
  return `<a class="catdir-card department-card" href="${href}"><span class="catdir-thumb">${img ? `<img src="/market-assets/home-redesign/${img}" alt="" width="88" height="88" loading="lazy">` : `<span class="catdir-fallback" aria-hidden="true">${esc(display.slice(0, 1))}</span>`}</span><span class="catdir-body"><span class="catdir-title">${esc(display)}</span>${shown.length ? `<span class="catdir-preview">${esc(shown.map((c) => local(c)).join(", "))}</span>` : ""}${rest > 0 ? `<span class="catdir-more">${esc(t(`+${rest} more`, `আরও ${bnDigits(rest)}টি`))}</span>` : ""}</span><span class="catdir-chev" aria-hidden="true"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></span></a>`;
}
function catDirectoryHTML() {
  const q = finderNorm(catDirQuery);
  let rows = departments.map(([id, label, sub], index) => ({ id, label, sub, index }));
  if (catDirGroup !== "all") rows = rows.filter((r) => catGroupOf(r.id) === catDirGroup);
  if (catDirWholesale) rows = rows.filter((r) => catWholesale(r.id));
  if (q) {
    const deptHits = [], subHits = [];
    for (const r of rows) {
      const names = [r.label, departmentLabel(r.label, r.index), local(r.label)].map(finderNorm);
      const aliases = (finderAliases[r.id] ?? []).map(finderNorm);
      if (names.includes(q) || names.some((n) => n.includes(q)) || aliases.some((a) => a.includes(q))) { deptHits.push(r); continue; }
      for (const child of r.sub.split("|").filter(Boolean)) {
        if (finderNorm(child).includes(q) || finderNorm(local(child)).includes(q))
          subHits.push({ ...r, child });
      }
    }
    const total = deptHits.length + subHits.length;
    if (!total)
      return `<div class="catdir-empty"><h2>${esc(t("No categories found", "কোনো ক্যাটাগরি পাওয়া যায়নি"))}</h2><p>${esc(t("Try a different keyword or browse all departments.", "অন্য শব্দ দিয়ে চেষ্টা করুন বা সব বিভাগ দেখুন।"))}</p><button type="button" class="catdir-reset" data-catdir-reset>${esc(t("Browse all categories", "সব ক্যাটাগরি দেখুন"))}</button></div>`;
    return `<section class="catdir-section"><h2 class="catdir-heading">${esc(t("Search results", "খোঁজার ফলাফল"))} <span>(${esc(storeLanguage() === "bn" ? bnDigits(total) : total)})</span></h2><div class="catdir-grid">${deptHits.map((r) => catCard(r.id, r.label, r.sub, r.index)).join("")}${subHits.map((r) => {
      const display = r.id === "tech" ? departmentLabel(r.label, r.index) : local(r.label);
      const img = CAT_IMAGES[r.id];
      return `<a class="catdir-card department-card" href="${url("search", { department: r.id, sub: r.child })}"><span class="catdir-thumb">${img ? `<img src="/market-assets/home-redesign/${img}" alt="" width="88" height="88" loading="lazy">` : `<span class="catdir-fallback" aria-hidden="true">${esc(display.slice(0, 1))}</span>`}</span><span class="catdir-body"><span class="catdir-title">${esc(local(r.child))}</span><span class="catdir-preview">${esc(display)}</span></span><span class="catdir-chev" aria-hidden="true"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></span></a>`;
    }).join("")}</div></section>`;
  }
  if (!rows.length)
    return `<div class="catdir-empty"><h2>${esc(t("No matching departments", "মিলে যাওয়া বিভাগ নেই"))}</h2><p>${esc(t("Try changing your filters to discover more departments.", "আরও বিভাগ দেখতে ফিল্টার বদলে দেখুন।"))}</p><button type="button" class="catdir-reset" data-catdir-reset>${esc(t("Clear filters", "ফিল্টার মুছুন"))}</button></div>`;
  const groups = CAT_GROUPS.map(([gid, en, bn]) => [gid, en, bn, rows.filter((r) => catGroupOf(r.id) === gid)]);
  const other = rows.filter((r) => catGroupOf(r.id) === "other");
  if (other.length) groups.push(["other", "Other Departments", "অন্যান্য বিভাগ", other]);
  return groups.filter((g) => g[3].length).map(([, en, bn, list]) =>
    `<section class="catdir-section"><h2 class="catdir-heading">${esc(t(en, bn))} <span>(${esc(storeLanguage() === "bn" ? bnDigits(list.length) : list.length)})</span></h2><div class="catdir-grid">${list.map((r) => catCard(r.id, r.label, r.sub, r.index)).join("")}</div></section>`
  ).join("");
}
function categoriesPage() {
  const pending = !isCatalogLoaded() && !catalogLoadError();
  const total = departments.length;
  return (
    crumb("All categories") +
    `<div class="catdir-intro"><div><h1>${esc(t("All categories", "সকল ক্যাটাগরি"))}</h1><p>${esc(t(`Explore ${total} departments`, `${bnDigits(total)}টি বিভাগ ঘুরে দেখুন`))}</p></div>` +
    `<div class="catdir-search"><span aria-hidden="true">⌕</span><input type="search" id="department-search" value="${esc(catDirQuery)}" placeholder="${esc(t("Search categories and subcategories...", "ক্যাটাগরি ও সাবক্যাটাগরি খুঁজুন..."))}" aria-label="${esc(t("Search categories and subcategories", "ক্যাটাগরি ও সাবক্যাটাগরি খুঁজুন"))}"><button type="button" class="catdir-clear" data-catdir-clear aria-label="${esc(t("Clear search", "খোঁজা মুছুন"))}" ${catDirQuery ? "" : "hidden"}>×</button></div></div>` +
    `<div class="catdir-tabs" role="navigation" aria-label="${esc(t("Category groups", "ক্যাটাগরি গ্রুপ"))}">${CAT_TABS.map(([gid, en, bn]) => `<button type="button" class="catdir-tab${catDirGroup === gid ? " active" : ""}" data-catdir-group="${gid}" aria-pressed="${catDirGroup === gid}">${esc(t(en, bn))}</button>`).join("")}<label class="catdir-wholesale"><input type="checkbox" id="catdir-wholesale" ${catDirWholesale ? "checked" : ""}> ${esc(t("Wholesale available", "পাইকারি কেনাকাটা"))}</label></div>` +
    `<p id="directory-count" class="catdir-count" role="status"></p>` +
    (pending
      ? `<div id="departments" aria-busy="true"><div class="catdir-grid">${skeletonGridHTML(6)}</div></div>`
      : `<div id="departments">${catDirectoryHTML()}</div>`)
  );
}
/* Loop 38 FE-2r2 (F1-1): the finder matched only the English
   taxonomy label + sub names, so the BN placeholder's own examples
   (ইলেকট্রনিক্স / ফ্যাশন / হোম) and জুতা all returned ০টি বিভাগ, and
   EN "shoe" headed with Women's Fashion (an API sub-name match)
   above Shoes & Footwear. Match against the localized names too
   (departmentLabel + dict label for the department, dict label per
   sub) plus a small alias map for terms no rendered name contains
   (tech displays as Tech/টেক, home as বাড়ি ও রান্নাঘর), and rank:
   exact department name, then department-name/alias match, then
   exact sub, then sub match — taxonomy order breaks ties, so the
   empty query keeps the full directory order. Normalization folds
   the BN spelling variant ইলেকট্রনিক্স→ইলেকট্রনিকস (ক্স→কস) and
   curly apostrophes (women's → Women’s Fashion). */
const finderAliases = {
  tech: ["electronics", "ইলেকট্রনিকস", "gadget", "গ্যাজেট"],
  home: ["হোম"],
  tools: ["হোম"],
  footwear: ["জুতো"],
};
const finderNorm = (value) =>
  String(value ?? "")
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/ক্স/g, "কস")
    .replace(/‌/g, "")
    .trim();
/* Redesign category imagery (generated, live assets). Departments
   without a photo get a peach initial tile — never a fake photo. */
const RD_DEPT_IMAGES = {
  women: "cat-women.webp", men: "cat-men.webp", girls: "cat-women.webp",
  boys: "cat-men.webp", footwear: "cat-shoes.webp", accessories: "cat-watches.webp",
  tech: "cat-electronics.webp", phones: "cat-phones.webp", computers: "cat-computer.webp",
  beauty: "cat-beauty.webp", hair: "cat-beauty.webp", health: "cat-beauty.webp",
  home: "cat-home.webp", furniture: "cat-home.webp", lighting: "cat-home.webp",
  garden: "cat-home.webp", grocery: "cat-groceries.webp", sports: "cat-sports.webp",
  toys: "cat-toys.webp", baby: "cat-toys.webp", appliances: "cat-appliances.webp",
  tools: "cat-appliances.webp", automotive: "cat-appliances.webp",
  motorcycles: "cat-appliances.webp", gaming: "cat-electronics.webp",
  luggage: "cat-fashion.webp", weddings: "cat-women.webp", fabric: "cat-fashion.webp",
  pets: "cat-home.webp", office: "cat-computer.webp", books: "cat-computer.webp",
  software: "cat-computer.webp", digital: "cat-computer.webp",
  security: "cat-electronics.webp", gift: "cat-fashion.webp",
  collectibles: "cat-fashion.webp", crafts: "cat-fashion.webp",
  business: "cat-appliances.webp", equipment: "cat-appliances.webp",
  "food-service": "cat-appliances.webp", "wholesale-packaging": "cat-appliances.webp",
  renewable: "cat-appliances.webp",
};
function departmentCards(query) {
  const q = finderNorm(query);
  const subCounts = subResultCounts(products, storeFor);
  /* D2-05: departments with no products rendered as empty void
     cards — hide them once the catalogue is settled (a failed load
     keeps the full directory rather than an empty page). */
  const deptCounts = new Map();
  for (const product of products)
    deptCounts.set(product.category, (deptCounts.get(product.category) ?? 0) + 1);
  const scored = [];
  departments.forEach(([id, label, sub], index) => {
    /* Redesign fix 2026-12-18: the directory shows the FULL taxonomy
       (42 departments / 503 categories from the API). The old D2-05
       rule hid every department with zero products, which with one
       live product collapsed "All categories" to "1 department".
       Product counts stay real; zero-count departments simply carry
       no count label. */
    if (!q) return scored.push({ id, label, sub, index, score: 0 });
    const names = [label, departmentLabel(label, index), local(label)].map(finderNorm);
    const aliases = (finderAliases[id] ?? []).map(finderNorm);
    const subs = sub
      .split("|")
      .flatMap((child) => [finderNorm(child), finderNorm(local(child))]);
    const score = names.includes(q)
      ? 0
      : names.some((name) => name.includes(q)) || aliases.some((alias) => alias.includes(q))
        ? 1
        : subs.includes(q)
          ? 2
          : subs.some((name) => name.includes(q))
            ? 3
            : -1;
    if (score >= 0) scored.push({ id, label, sub, index, score });
  });
  const matches = scored.sort((a, b) => a.score - b.score || a.index - b.index);
  if (!matches.length)
    return empty(
      "No matching departments",
      "Try a broader term, such as home or fashion.",
    );
  return matches
    .map(({ id, label, sub, index }) => {
      const count = deptCounts.get(id) ?? 0;
      /* F1-6: tech's card reads Tech/টেক (departmentLabel), not the
         taxonomy "Electronics"/dict ইলেকট্রনিকস link() would render;
         other departments keep their dict label. */
      const display = id === "tech" ? departmentLabel(label, index) : local(label);
      const subs = sub.split("|").filter(Boolean);
      const shownSubs = subs.slice(0, 8);
      const img = RD_DEPT_IMAGES[id];
      return `<section class="surface department-card rd-dept-card"><a class="rd-dept-media" href="${url("department", { id })}" aria-hidden="true" tabindex="-1">${img ? `<img src="/market-assets/home-redesign/${img}" alt="" loading="lazy">` : `<span class="rd-dept-fallback">${esc(display.slice(0, 1))}</span>`}</a><header><h2><a href="${url("department", { id })}">${esc(display)}</a></h2><small>${count ? itemsLabel(count) : local("Browse department")}</small>${WHOLESALE_SHELL_DEPTS.has(id) || WHOLESALE_ORPHAN_DEPTS.includes(id) ? `<a class="dept-wholesale-link" href="${wholesaleCatUrl(id)}" aria-label="${esc(t(display + " wholesale", display + " পাইকারি"))}">${esc(local("Wholesale"))}</a>` : ""}</header><div class="rd-dept-subs">${shownSubs
        .map((child) => link(child, url("search", { department: id, sub: child })))
        .join("")}${subs.length > shownSubs.length ? `<a class="rd-dept-more" href="${url("department", { id })}">${esc(t(`+${subs.length - shownSubs.length} more`, `আরও ${bnDigits(subs.length - shownSubs.length)}টি`))}</a>` : ""}</div></section>`;
    })
    .join("");
}
/* Council L11 FE-2b: settled-size skeleton mini-cards for the PDP
   rails while the catalogue / related data is pending (see the
   catalogPending note in productPage). Real .mini-card/.mini-image
   geometry, copy pinned to the settled copy height in suite.css
   (.pdp-skel-copy), so a reserve matches its rail at any width. */
function pdpSkelCard() {
  return `<article class="mini-card pdp-skel-card" aria-hidden="true"><div class="mini-image"></div><div class="mini-copy pdp-skel-copy"><span class="skeleton skeleton-line short"></span><span class="skeleton skeleton-line"></span><span class="skeleton skeleton-line"></span><span class="skeleton skeleton-line price"></span></div></article>`;
}
function pdpTilesSkeleton(count) {
  return `<div class="suite-grid">${pdpSkelCard().repeat(count)}</div>`;
}
function pdpRailSkeleton(count) {
  return pdpSkelCard().repeat(count);
}
/* L29 FE-2 (E5 P3): a proven-absent product is a soft-404 — mark
   noindex (commerce.html head only knows the view) and give it an
   h1. Marker attr so a later valid PDP paint removes only ours. */
let productNoindexWanted = false, productNoindexObserver = null;
function setProductNoindex(on) {
  productNoindexWanted = on;
  /* Flag for commerce.html syncMeta to wire like data-help-not-found
     (FE-4 handoff: also canonical=home + hreflang drop there). */
  if (on) document.documentElement.dataset.productNotFound = "1";
  else delete document.documentElement.dataset.productNotFound;
  const apply = () => {
    let meta = document.querySelector('meta[name="robots"]');
    if (productNoindexWanted) {
      if (!meta) { meta = document.createElement("meta"); meta.name = "robots"; document.head.append(meta); }
      if (!meta.dataset.fe2Noindex) meta.dataset.fe2Prev = meta.content || "";
      meta.content = "noindex, follow"; meta.dataset.fe2Noindex = "1";
    } else if (meta?.dataset.fe2Noindex) {
      if (meta.dataset.fe2Prev) meta.content = meta.dataset.fe2Prev; else meta.remove();
    }
  };
  apply();
  /* commerce.html syncMeta re-runs on <title> change (paint sets the
     title AFTER productPage) and removes robots for view=product.
     Our observer registers after theirs, so it re-asserts after. */
  if (on && !productNoindexObserver) {
    const titleEl = document.querySelector("title");
    if (titleEl && window.MutationObserver) {
      productNoindexObserver = new MutationObserver(() => { if (productNoindexWanted) apply(); });
      productNoindexObserver.observe(titleEl, { childList: true });
    }
  }
  if (on) setTimeout(apply, 0);
}
/* L35 FE-2 (E8 P2 offline PDP): offline navigation to a PDP gave
   the commerce shell with no banner and no h1 (skeleton, then an
   h2 error card) — the SW offline notice only rides the home
   shell. Render our own bilingual banner in main whenever the
   browser reports offline on the product view, and give the
   skeleton/error states a real h1. First-paint markup (boot
   skeleton includes it), so no CLS. */
const pdpOffline = () =>
  isOfflineNow() ||
  pdpDetailErrorStatus === 0 ||
  catalogLoadError() === "Could not reach the Nook server.";
const pdpOfflineBanner = () =>
  pdpOffline()
    ? `<p class="demo-note pdp-offline-banner" role="status">${t("Connection lost — you're offline, so live product details can't load. Check your connection and try again.", "সংযোগ বিচ্ছিন্ন — আপনি অফলাইনে আছেন, তাই লাইভ পণ্যের বিবরণ লোড করা যাচ্ছে না। সংযোগ পরীক্ষা করে আবার চেষ্টা করুন।")}</p>`
    : "";
function productPage() {
  /* L8 W1 (F4): while the PDP's resolution is still in flight — the
     detail fetch failed or was skipped and the catalogue hasn't
     hydrated yet — `item` is null but the product may exist, so the
     not-found copy must never paint. Show the PDP skeleton until
     boot sets pdpResolved (after ensureCatalog settles); only then
     is a null item an honest not-found. */
  /* Council L2 (S-FE-2): the catalogue failed to load — "Product not
     found" would be a lie for a product that exists. Error + retry
     until a successful load confirms the product is really absent.
     Checked before the skeleton guard: once the failure is recorded
     the skeleton must give way to the error state. */
  /* Batch A item 1: a non-UUID / demo id is NOT proof of absence —
     it may resolve via the detail fetch or the catalogue, so it
     keeps the skeleton below until that resolution settles
     (pdpResolved) or the detail fetch confirms a miss (404). Only a
     missing id (nothing to fetch) or a confirmed 404 renders the
     honest not-found at once. A 404 for a non-UUID id is only
     confirmed once the catalogue has also settled — the detail
     endpoint may reject a demo/slug id that the catalogue carries,
     and painting not-found before that check is the flash. */
  if (!item && (!p.get("id") || (pdpDetailNotFoundId === p.get("id") && (isUuid(p.get("id")) || pdpResolved)))) {
    setProductNoindex(true);
    return (
      crumb("Product") +
      errorState(
        "Product not found",
        "Browse the catalogue to find another item.",
        actionLink("Browse products", "/"),
        true,
      )
    );
  }
  if (!item && catalogLoadError())
    return (
      crumb("Product") +
      pdpOfflineBanner() +
      /* Council L4 (S-FE-2): fetch-error is an error state, not an
         empty state — empty() renders the ~600px min-height void
         (#suite-main > .surface.empty-suite); errorState() is the
         compact 560px card, same as cart/checkout (Loop 3).
         L35 FE-2: h1=true (offline PDP had no heading at all) +
         role=alert. */
      errorState(
        "Couldn't load this product",
        "Check your connection and try again.",
        `<div class="pdp-shortcuts">${button("Try again", "pdp-retry", "", "solid")}${actionLink("Browse products", "/")}</div>`,
        true,
        true,
      )
    );
  if (!item && !pdpResolved) {
    /* L35 FE-2: offline + unresolved is not a loading state that
       will settle — say so with banner + h1 + retry, not an
       eternal skeleton with no heading. */
    if (pdpOffline())
      return (
        crumb("Product") +
        pdpOfflineBanner() +
        errorState(
          "Couldn't load this product",
          "Check your connection and try again.",
          `<div class="pdp-shortcuts">${button("Try again", "pdp-retry", "", "solid")}${actionLink("Browse products", "/")}</div>`,
          true,
          true,
        )
      );
    return pageSkeleton("product");
  }
  if (!item || item.published === false) {
    setProductNoindex(true);
    return (
      crumb("Product") +
      errorState(
        "Product not found",
        "Browse the catalogue to find another item.",
        actionLink("Browse products", "/"),
        true,
      )
    );
  }
  setProductNoindex(false);
  const store = storeFor(item);
  write(
    "recent",
    [item.id, ...read("recent", []).filter((id) => id !== item.id)].slice(
      0,
      12,
    ),
  );
  /* PK-D: reset per-product PDP state (variant/gallery/reviews) and
     resolve the REAL variants — never the generated names when the
     seller defined variants.
     Loop 7 W2 (F1): a late detail sync repaints after the buyer may
     already have picked a variant — preserve that explicit pick when
     it names a real option of the synced item, instead of wiping it
     back to the default. A default (never clicked) still resets. */
  const userPickedVariant = pdpVariantUserPicked ? chosen : "";
  /* L12 FE-2: capture the picked gallery index before the reset and
     restore it after, clamped to the synced item's image count
     (-1 = the video thumb, kept only when the item has a video). */
  const userPickedGallery =
    pdpGalleryUserPicked && pdpGalleryPickedFor === item.id ? galleryIndex : null;
  if (pdpGalleryPickedFor !== null && pdpGalleryPickedFor !== item.id) {
    pdpGalleryUserPicked = false;
    pdpGalleryPickedFor = null;
  }
  resetPdpState(item);
  if (userPickedVariant) {
    const keep = pdpVariantOptions(item).find((o) => o.name === userPickedVariant);
    if (keep) { chosenVariant = keep; chosen = keep.name; }
  }
  if (userPickedGallery !== null) {
    const count = pdpGalleryImages(item).length;
    galleryIndex =
      userPickedGallery === -1 && item.video
        ? -1
        : count
          ? Math.max(0, Math.min(userPickedGallery, count - 1))
          : 0;
  }
  const variantOptions = pdpVariantOptions(item);
  const variantDimension = pdpVariantDimension(variantOptions);
  const galleryImages = pdpGalleryImages(item);
  /* FX1 (D06-H1): the % shown next to the save amount is derived from
     the SAME selected-variant math as the amount itself — the catalogue
     discount is the base-price figure and disagreed with the amount
     once a pricier variant was picked. Council L2 (S-FE-2): computed
     once here via pdpSaveFigures() and again on every variant click,
     so the render and the click path share one formula. */
  const { save: vSave, pct: vPct } = pdpSaveFigures(item);
  /* G3 Loop 5: the PDP item can be the catalogue list row, which
     carries no coupons — the detail fetch (serverProductDetail)
     does. Read coupons from the detail item too, or the strip and
     pdpCoupons() below are dead in practice. */
  const detailCoupons = serverProductDetail?.apiCoupons ?? [];
  const firstCoupon =
    item.coupon ??
    (item.apiCoupons ?? [])[0] ??
    serverProductDetail?.coupon ??
    detailCoupons[0] ??
    null;
  /* FE-1: the catalogue figure wins only when it is positive; a
     0/absent catalogue count with real reviews below it shows the
     live total instead, and the header rating is the live mean
     (liveRatingFor) — never a stale "0.0 · 0 Reviews". */
  const reviewCount = reviewCountHonest();
  const pdpRating = liveRatingFor(item, serverReviews, serverProductDetail?.sample_review_summary);
  buyMode = p.get("mode") === "bulk" ? "bulk" : "retail";
  amount = buyMode === "bulk" ? 20 : 1;
  /* The two rails used to draw from the same pool, so "Customers also
     viewed" repeated the first rail's products. */
  const alsoLike = (serverRelated?.length ? serverRelated : products.filter((other) => other.category === item.category && other.id !== item.id)).slice(0, 6);
  const alsoViewed = topSellersIn(item.category).filter((other) => other.id !== item.id && !alsoLike.some((x) => x.id === other.id)).slice(0, 6);
  /* L39 FE-2 (F2-4): no product repeats across PDP rails — FBT
     companions leave same-store, earlier rails leave more-to-love
     (backfilled so rail sizes hold). */
  const railSeen = new Set([...alsoLike, ...alsoViewed, ...fbtCompanions(item)].map((x) => x.id));
  const sameStore = products.filter((other) => other.id !== item.id && storeFor(other).id === store.id && !railSeen.has(other.id)).slice(0, 6);
  sameStore.forEach((x) => railSeen.add(x.id));
  const moreToLove = moreToLoveFor(item, 12, railSeen);
  /* Council L11 FE-2b (R4 PDP scroll-footer CLS 0.92424): first PDP
     paint runs before the catalogue hydrates (boot paint 1), so the
     catalogue rails below rendered empty/short — also-viewed 36px,
     no same-store section, more-to-love 78px @390 — and the footer
     was released (nook-ready) under that short page. When the
     catalogue landed, boot paint 2 inserted 800+800+1493px of tiles
     above the footer; a reader who had scrolled to the footer saw
     it displaced a full viewport (single shift 0.92417, reproduced
     EN+BN by delaying GET /products). The related rail has the same
     shape (44px empty -> 322px when the secondary fetch lands).
     While that data is still pending, reserve each rail at its
     settled size with skeleton mini-cards (same .mini-image aspect
     + fixed copy height, so the reserve tracks the grid at any
     width); a settled-but-empty rail still renders as before.
     paint() additionally pins an in-view footer across the swap. */
  const catalogPending = !isCatalogLoaded() && !catalogLoadError() && !products.length;
  const alsoLikePending = !alsoLike.length && (serverRelated === null || catalogPending);
  /* Council L1 F5: a new product starts on Overview; repaints of the
     same product keep the shopper's picked tab. */
  if (currentProductTabFor !== item.id) { currentProductTab = "overview"; currentProductTabFor = item.id; }
  /* First render of the product animates (short delays in CSS so it
     starts at once); background-load repaints render settled/static
     via priceAnimatedFor — price never disappears or replays. */
  const animatePrice = Boolean(item.discount) && !priceAnimatedFor.has(item.id);
  if (animatePrice) priceAnimatedFor.add(item.id);
  return (
    crumb([categoryName(item), home(item.category)], item.name) +
    pdpOfflineBanner() +
    (pdpDetailErrorId === item.id && serverProductDetail?.id !== item.id
      ? `<p class="demo-note" role="alert">${t("Some product details couldn't be loaded — prices, variants or coupons shown may be incomplete. Check your connection and try again.", "পণ্যের কিছু বিবরণ লোড করা যায়নি — দেখানো দাম, ভ্যারিয়েন্ট বা কুপন অসম্পূর্ণ হতে পারে। সংযোগ দেখে আবার চেষ্টা করুন।")}</p><div class="pdp-shortcuts">${button("Try again", "pdp-retry", "", "solid")}</div>`
      : "") +
    `
  <div class="pdp">
    ${pdpMobileGallery(item, galleryImages)}
    <div class="pdp-media">
      ${image(item) ? `<div class="pdp-thumbs" aria-label="${local("Product gallery")}">${item.video ? `<button type="button" class="pdp-thumb pdp-thumb-video" data-do="gallery" data-value="video" aria-label="${local("Product video")}" aria-pressed="${galleryIndex === -1}"><span class="video-thumb-label">▶ Video</span></button>` : ""}${galleryImages.map((src, i) => `<button type="button" class="pdp-thumb" data-do="gallery" data-value="${i}" aria-label="${t(`Product image ${i + 1} of ${galleryImages.length} — ${esc(item.name)}`, `পণ্যের ছবি ${bnDigits(i + 1)} / ${bnDigits(galleryImages.length)} — ${esc(item.name)}`)}" aria-pressed="${i === galleryIndex}"><img src="${esc(src)}" alt="" width="96" height="96" loading="lazy" decoding="async" fetchpriority="low" data-nook-hero="1"></button>`).join("")}</div>
      <div id="pdp-main-media">${mainMediaHTML(item)}</div>` : `<div class="pdp-photo pdp-no-photo">${productImage(item)}</div>`}
    </div>
    <div class="pdp-info">
      <div class="meta-row pdpx-meta">${link(store.name, url("store", { id: store.id }))}<svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>${link(categoryName(item), home(item.category))}</div>
      <h1>${esc(item.name)}</h1>
      <div class="review-link">${pdpRating > 0 ? `<span class="stars" aria-label="${t(`${pdpRating.toFixed(1)} out of 5 stars`, `${bnDigits(pdpRating.toFixed(1))} এর মধ্যে ৫ তারকা`)}">${stars(pdpRating)}</span><strong>${t(pdpRating.toFixed(1), bnDigits(pdpRating.toFixed(1)))}</strong><a href="#product-tabs" data-do="product-tab" data-value="reviews">${reviewsLabel(reviewCount)}</a>` : `<span class="muted">${local("Not rated")}</span><a href="#product-tabs" data-do="product-tab" data-value="reviews">${local("Customer reviews")}</a>`}<span class="muted">· ${soldLabel(salesFor(item))}</span></div>
      <div class="pdp-price-box">
        <div class="pdp-price${animatePrice ? " nk-price-anim" : ""}"><span class="money${item.discount ? " sale" : ""}" id="pdp-price-value">${cash(pdpPrice(item))}</span> ${item.discount ? `<s id="pdp-original-price"${showStruck(item, pdpPrice(item)) ? "" : " hidden"}>${cash(item.original)}</s> <span class="suite-badge red" id="pdp-discount-badge"${vPct > 0 ? "" : " hidden"}>${esc(pctOffLabel(vPct))}</span>` : ""}</div>
        ${vSave > 0 ? `<p class="save-line big" id="pdp-save-line">${pdpSaveLineText(item)}</p>` : ""}
        ${item.choice ? `<p class="choice-deal-line">${local("Limited deal on Choice items")}</p>` : ""}
        ${item.choice ? `<span class="choice-badge">${local("Choice")}</span>` : ""}
        <p class="tax-line">${local("Tax excluded, add at checkout if applicable")}</p>
        <p class="coins-earn-line">${local("You'll earn 5 coins when this order is delivered (once per order)")}</p>
        ${firstCoupon ? `<button type="button" class="coupon-strip" data-do="pdp-coupon" data-value="${esc(firstCoupon.code)}"><span>${firstCoupon.percent ? pctOffLabel(firstCoupon.percent) : t(cash(firstCoupon.off || 0) + " off", cash(firstCoupon.off || 0) + " ছাড়")}${firstCoupon.min ? t(" on orders of " + cash(firstCoupon.min) + " or more", " — " + cash(firstCoupon.min) + " বা তার বেশি অর্ডারে") : ""}</span><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button>` : ""}
      </div>
      ${promoTags(item)}
      ${pdpCoupons({
        ...item,
        coupon: item.coupon ?? serverProductDetail?.coupon,
        apiCoupons: [...(item.apiCoupons ?? []), ...detailCoupons],
      })}
      <div class="pdp-divider"></div>
      <div id="pdp-variant-selector">${pdpVariantSelectorHTML(item, variantOptions)}</div>
      <p class="choice-heading">${local("Product details")}</p>
      <p class="muted">${stripProvenance(item.description) ? esc(stripProvenance(item.description)) : local("Compare delivery, returns and bulk options.")}</p>
      ${warrantyText(item) ? `<p class="pu-warranty-line"><strong>${t("Warranty:", "ওয়ারেন্টি:")}</strong> ${esc(warrantyText(item))}</p>` : ""}
      ${item.videoUrl && !/\.(mp4|webm)(\?|$)/i.test(item.videoUrl) ? videoEmbedHTML(item.videoUrl) : ""}
      <div class="pdp-shortcuts pdpx-actions">${button("See specifications", "product-tab", "specs")}<span class="nk-btn-group nk-bg-icons" role="group" aria-label="${local("Product actions")}"><button type="button" class="quiet pdp-wishlist-btn" data-do="save" data-value="${esc(item.id)}" aria-pressed="${saved.has(item.id)}" aria-label="${esc(local(saved.has(item.id) ? "Saved to wishlist" : "Save to wishlist"))}">${ico("heart")}<span class="nk-bg-label">${esc(local(saved.has(item.id) ? "Saved to wishlist" : "Save to wishlist"))}</span></button><button type="button" class="quiet" data-do="compare" data-value="${esc(item.id)}" aria-pressed="${compared.has(item.id)}" aria-label="${esc(local(compared.has(item.id) ? "Remove from comparison" : "Compare product"))}">${NK_ICO_COMPARE}<span class="nk-bg-label">${esc(local(compared.has(item.id) ? "Remove from comparison" : "Compare product"))}</span></button><button type="button" class="quiet" data-do="share-sns" data-value="${esc(item.id)}" aria-label="${local("Share")}">${NK_ICO_SHARE}<span class="nk-bg-label">${local("Share")}</span></button></span>${link(t("View comparison", "তুলনা দেখুন"), url("compare"), "quiet")}${button("Copy product link", "share")}<button type="button" class="quiet" data-do="report-fraud" data-value="${esc(item.id)}">${local("Report this item")}</button></div>
    </div>
    <aside class="surface buy-box" aria-label="${local("Purchase options")}">
      <div class="choice-toggle">${["retail", "bulk"].map((mode) => `<button type="button" data-do="buy-mode" data-value="${mode}" aria-pressed="${mode === buyMode}">${local(mode === "bulk" ? "Wholesale" : "Retail")}</button>`).join("")}</div>
      <div id="buy-content">${buyContent()}</div>
      <div class="buy-service"><strong>${local("Delivery to")} <span id="ship-city">${esc(local(deliveryCity()))}</span></strong>${button("Change", "delivery")}<small id="shipping-estimate">${esc(deliveryText(deliveryCity()))}</small></div>
      <div class="buy-service"><strong>${t("Sold by", "বিক্রেতা")} ${link(store.name === "Store" ? local("Store") : store.name, url("store", { id: store.id }))}</strong><small>${t("Ships from", "পাঠানো হবে")} ${store.city ? esc(local(cityOnly(store.city))) : t("Not listed", "উল্লেখ নেই")}</small></div>
    </aside>
  </div>
  ${protectionBox(false, true)}
  ${pdpBuybar(item)}
  <div class="pdpx-store-fbt">${storeCard(item)}${fbtHTML(item)}</div>
  <section class="surface pdp-tabs" id="product-tabs">
    <div class="section-tabs" aria-label="${local("Product information")}">${pdpTabEntries()
      .map(
        ([id, label]) =>
          `<button type="button" data-do="product-tab" data-value="${id}" aria-pressed="${id === currentProductTab}">${esc(label)}</button>`,
      )
      .join("")}</div>
    <div class="tab-content" id="product-tab-content">${productTab(currentProductTab)}</div>
  </section>
  ${peopleSearched(item)}
  <section class="suite-block"><div class="small-heading"><h2>${local("You may also like")}</h2>${link(t("View all →", "সব দেখুন →"), home(item.category))}</div><div class="pdp-rail-wrap"><button type="button" class="rail-arrow" data-do="rail-scroll" data-value="-1" aria-label="${local("Previous items")}"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg></button><div class="pdp-rail">${alsoLikePending ? pdpRailSkeleton(6, true) : alsoLike.map((entry) => card(entry, false, false, false, true)).join("")}</div><button type="button" class="rail-arrow" data-do="rail-scroll" data-value="1" aria-label="${local("Next items")}"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button></div></section>
  ${alsoViewed.length || catalogPending ? `<section class="suite-block"><div class="small-heading"><h2>${local("Customers also viewed")}</h2>${link(t("View all →", "সব দেখুন →"), home(item.category))}</div>${catalogPending && !alsoViewed.length ? pdpTilesSkeleton(6) : tiles(alsoViewed, false, false, false, true)}</section>` : ""}
  ${sameStore.length || catalogPending ? `<section class="suite-block"><div class="small-heading"><h2>${local("More from this store")}</h2>${link("Visit store", url("store", { id: store.id }))}</div>${sameStore.length ? tiles(sameStore, false, false, false, true) : pdpTilesSkeleton(6)}</section>` : ""}
  <section class="suite-block"><div class="small-heading"><h2>${local("More to love")}</h2>${link(t("View all →", "সব দেখুন →"), "/")}</div>${moreToLove.length ? tiles(moreToLove, false, false, false, true) : catalogPending ? pdpTilesSkeleton(12) : `<p class="muted">${local("More recommendations will appear once sellers list products.")}</p>`}</section>
  <p class="pdp-belongs">${t("This product belongs to ", "এই পণ্যটি ")}${link(categoryName(item), home(item.category))}${item.sub ? ` <svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg> ${link(subDisplayLabel(item), url("search", { department: item.category, sub: item.sub }))}` : ""}</p>`
  );
}
/* PK-H (#15): mobile-only swipeable gallery. Native horizontal
   scroll-snap — no library. Rendered only when the product has
   images; the desktop thumb grid stays the desktop gallery. A tap
   on a slide selects it (and opens the zoom view, like the desktop
   main photo); a swipe scrolls instead — see the pointerdown/scroll
   handlers below. */
function pdpMobileGallery(entry, galleryImages) {
  if (!galleryImages.length) return "";
  /* L12 FE-2: dots/count render the preserved pick, not always 1/N
     (the video pick, -1, has no mobile slide — show the first). */
  const shown = Math.max(0, Math.min(galleryIndex, galleryImages.length - 1));
  return `<div class="pdp-gallery-mobile" aria-label="${local("Product gallery")}">
    <div class="pdp-swipe" id="pdp-swipe">${galleryImages.map((src, i) => `<button type="button" class="pdp-slide" data-do="gallery-slide" data-value="${i}" aria-label="${t(`Product image ${i + 1} of ${galleryImages.length} — ${esc(entry.name)}`, `পণ্যের ছবি ${bnDigits(i + 1)} / ${bnDigits(galleryImages.length)} — ${esc(entry.name)}`)}"><img src="${esc(src)}" alt="${i === 0 ? esc(entry.name) : ""}" width="800" height="800" data-nook-hero="1"${i === 0 && pdpHeroMobile() ? ' fetchpriority="high"' : ' loading="lazy" decoding="async" fetchpriority="low"'}></button>`).join("")}</div>
    <div class="pdp-gallery-foot"><div class="pdp-gallery-dots" role="group" aria-label="${local("Choose image")}">${galleryImages.map((_, i) => `<button type="button" class="pdp-dot" data-do="gallery-dot" data-value="${i}" aria-label="${t(`Show image ${i + 1}`, `ছবি ${bnDigits(i + 1)} দেখান`)}" aria-pressed="${i === shown}"></button>`).join("")}</div><span class="pdp-gallery-count" id="pdp-gallery-count" aria-live="polite">${t(`${shown + 1} / ${galleryImages.length}`, `${bnDigits(shown + 1)} / ${bnDigits(galleryImages.length)}`)}</span><button type="button" class="quiet pdp-gallery-zoom" data-do="zoom">${local("Enlarge")}</button></div>
  </div>`;
}
/* PK-H (#15): sticky buy bar — price + Add to cart / Buy now. It
   reuses the buy box's own actions, so it always does exactly what
   the buy box does. Hidden until the big price has scrolled away
   (body class `pdp-buybar-on`, set by setupPdpBuybar); CSS shows it
   only at ≤760px, where it takes the bottom nav's place.
   Loop 16 W1 (F-NEW-1): the bar is keyed to the PRICE box, not the
   buy box — at @390 the buy box sits ~700px below the price, so
   keying on it turned the bar on at first paint while the big price
   was still mid-viewport, slicing its bottom 21px. The price box
   sits directly above the buy box, so once it has scrolled away the
   buy box is gone too. */
function pdpBuybar(entry) {
  return `<div class="pdp-buybar" id="pdp-buybar" aria-label="${local("Buy this product")}">
    <span class="pdp-buybar-price" id="pdp-buybar-price">${cash(pdpUnitPrice(entry, amount))}</span>
    ${isDemoProduct(entry) ? button(demoNotForSaleLabel(), "add-detail", "", "quiet", "disabled aria-disabled=\"true\"") + button("Buy now", "buy-now", "", "solid", "disabled aria-disabled=\"true\"") : button("Add to cart", "add-detail", "", "quiet nk-cart-add") + button("Buy now", "buy-now", "", "solid")}
  </div>`;
}
/* Keep the buy-bar price identical to the buy box's unit price. */
function syncPdpBuybar() {
  const price = $("pdp-buybar-price");
  if (price && item) price.textContent = cash(pdpUnitPrice(item, amount));
}
/* Keep the gallery counter, dots, desktop thumbs and main photo on
   the same image. */
function syncPdpGallery({ scrollStrip = false } = {}) {
  if (!item) return;
  const total = pdpGalleryImages(item).length;
  /* Council L14 FE-2 (E2 P3): galleryIndex -1 is the video thumb —
     the counter/dots describe stills, so clamp to the first still
     instead of printing "0 / N" with no dot selected. Thumbs are
     matched by data-value, not position: the video thumb sits first
     and shifted every still's pressed state by one. */
  const shown = total ? Math.max(0, Math.min(galleryIndex, total - 1)) : 0;
  const count = $("pdp-gallery-count");
  if (count) count.textContent = t(`${shown + 1} / ${total}`, `${bnDigits(shown + 1)} / ${bnDigits(total)}`);
  /* Dots render aria-pressed (and suite.css styles
     .pdp-dot[aria-pressed="true"]); sync must write the same
     attribute — aria-selected is invalid on a plain button and
     left the pressed state (and dot highlight) stale. */
  document
    .querySelectorAll(".pdp-dot")
    .forEach((dot, i) => dot.setAttribute("aria-pressed", String(i === shown)));
  document
    .querySelectorAll(".pdp-thumb")
    .forEach((thumb) =>
      thumb.setAttribute(
        "aria-pressed",
        String(
          thumb.dataset.value === "video"
            ? galleryIndex === -1
            : Number(thumb.dataset.value) === galleryIndex,
        ),
      ),
    );
  const media = $("pdp-main-media");
  if (media) media.innerHTML = mainMediaHTML(item);
  /* Thumb click/hover (desktop path, but reachable at 390 by
     keyboard/programmatic click) must also move the mobile strip,
     or the visible slide disagrees with counter/dots. The swipe
     handler itself never passes scrollStrip, so it cannot fight a
     user swipe; the scroll-target guard ignores the intermediate
     slides of this programmatic scroll (same as gallery-dot). */
  if (scrollStrip && galleryIndex >= 0) {
    const strip = $("pdp-swipe");
    if (strip && Math.abs(strip.scrollLeft - galleryIndex * strip.clientWidth) > 1) {
      pdpGalleryScrollTarget = galleryIndex;
      pdpGalleryScrollTargetUntil = Date.now() + 2500;
      strip.scrollTo({
        left: galleryIndex * strip.clientWidth,
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "auto"
          : "smooth",
      });
    }
  }
}
/* Council L1 F7 (scroll sync): the buy bar must ALSO follow plain
   scroll position — IntersectionObserver delivery alone proved
   unreliable in headless shells (no callback after window.scrollTo,
   confirmed on a blank page), and a stuck observer would leave the
   bar hidden after scrolling in any environment that defers
   observations. The rect check states the same rule as the observer
   (price box fully above the viewport) and is re-read on every
   scroll, so the two can never disagree. */
let pdpBuybarScrollBound = false;
function syncPdpBuybarVisibility() {
  const box = document.querySelector(".pdp-price-box") || document.querySelector(".buy-box");
  if (!box) return;
  document.body.classList.toggle("pdp-buybar-on", box.getBoundingClientRect().bottom <= 0);
}
function bindPdpBuybarScroll() {
  if (pdpBuybarScrollBound) return;
  pdpBuybarScrollBound = true;
  window.addEventListener("scroll", () => { if (document.body.classList.contains("is-pdp")) syncPdpBuybarVisibility(); }, { passive: true });
}
let pdpBuybarObserver = null;
function setupPdpBuybar() {
  teardownPdpBuybar();
  const bar = $("pdp-buybar");
  /* Loop 16 W1 (F-NEW-1): watch the price box, not the buy box (see
     pdpBuybar comment). Fall back to the buy box only if a PDP ever
     renders without a price box. */
  const box = document.querySelector(".pdp-price-box") || document.querySelector(".buy-box");
  if (!bar || !box) return;
  bindPdpBuybarScroll();
  syncPdpBuybarVisibility();
  if (!("IntersectionObserver" in window)) {
    /* No observer: the scroll sync above already set the right state
       (hidden at first paint, shown once scrolled past) — do not
       force the bar on here, that was the F7 first-paint overlap. */
    return;
  }
  /* Council L1 F7: the bar used to show whenever the price box was
     out of view — including BELOW the fold at first paint, where it
     covered the product name @390 (50px EN / 53px BN). Only show it
     once the price box has scrolled UP past the viewport: below the
     fold it stays hidden, so the H1 is fully visible on first paint. */
  pdpBuybarObserver = new IntersectionObserver(
    ([entry]) =>
      document.body.classList.toggle(
        "pdp-buybar-on",
        !entry.isIntersecting && entry.boundingClientRect.top < 0,
      ),
    { threshold: 0 },
  );
  pdpBuybarObserver.observe(box);
}
function teardownPdpBuybar() {
  if (pdpBuybarObserver) pdpBuybarObserver.disconnect();
  pdpBuybarObserver = null;
  document.body.classList.remove("pdp-buybar-on");
}
/* PK-H (#17): first-paint skeletons for commerce views — neutral
   placeholder blocks, no fake content. Only the first paint shows
   them; later paints are fast local re-renders. */
function pageSkeleton(view) {
  if (view === "product") {
    return `<div class="skeleton-page" role="status" aria-label="${local("Loading product")}"><div class="skeleton-pdp"><span class="skeleton skeleton-media"></span><div class="skeleton-stack"><span class="skeleton skeleton-line title"></span><span class="skeleton skeleton-line"></span><span class="skeleton skeleton-line short"></span><span class="skeleton skeleton-line price"></span><span class="skeleton skeleton-line"></span></div><div class="skeleton-stack"><span class="skeleton skeleton-line price"></span><span class="skeleton skeleton-line"></span><span class="skeleton skeleton-btn"></span><span class="skeleton skeleton-btn"></span></div></div><div class="skeleton-pdp-below" aria-hidden="true"><span class="skeleton skeleton-line title"></span><div class="suite-grid">${skeletonGridHTML(4)}</div></div></div>`;
  }
  if (view === "search") {
    /* W2-X2: render the real .search-layout shell (230px sidebar +
       4-col .search-grid) so the skeleton matches the results page
       instead of a bare grid. The aria-label is deliberately
       "Loading search": market.css:1859–1901 targets "Loading search
       results" with grid-placement hacks for the old flat markup —
       those rules must be removed (they match nothing after this). */
    return `<div class="skeleton-page" role="status" aria-label="${local("Loading search")}"><span class="skeleton skeleton-line title"></span><div class="search-layout"><div><div class="surface pad search-facets" aria-hidden="true"><span class="skeleton skeleton-line"></span><span class="skeleton skeleton-line short"></span><span class="skeleton skeleton-line"></span><span class="skeleton skeleton-line short"></span><span class="skeleton skeleton-line"></span><span class="skeleton skeleton-line short"></span></div></div><div><span class="skeleton skeleton-line short"></span><div class="suite-grid search-grid">${skeletonGridHTML(8)}</div></div></div></div>`;
  }
  return `<div class="skeleton-page" role="status" aria-label="${local("Loading")}"><span class="skeleton skeleton-line title"></span><span class="skeleton skeleton-line"></span><span class="skeleton skeleton-line short"></span><span class="skeleton skeleton-line"></span></div>`;
}
/* PK-D: the main image follows the selected gallery thumb (no
   magnifier/zoom on hover — confirmed live, not built). */
function mainMediaHTML(entry) {
  /* L12 FE-2: a preserved video pick (-1) repaints as the video. */
  if (galleryIndex === -1 && entry.video)
    return `<video class="pdp-video" controls src="${esc(entry.video)}" aria-label="${local("Product video")}"></video><p class="muted">Product video</p>`;
  const src = pdpGallerySrc(entry);
  const heroAttrs = pdpHeroMobile() ? 'loading="lazy" decoding="async" fetchpriority="low"' : 'fetchpriority="high"';
  return `<button type="button" class="pdp-photo" data-do="zoom" aria-label="${local("Enlarge product photo")}">${src ? `<img id="main-photo" src="${esc(src)}" alt="${esc(entry.name)}" width="800" height="800" ${heroAttrs} data-nook-hero="1">` : productImage(entry, entry.name, 'loading="lazy" decoding="async" fetchpriority="low"')}<span class="zoom-label">${ico("magnifying-glass")} ${local("Enlarge")}</span></button>`;
}
function fbtCompanions(entry) {
  const store = storeFor(entry);
  const sameStore = products.filter((x) => x.id !== entry.id && storeFor(x).id === store.id);
  const fill = topSellersIn(entry.category).filter((x) => x.id !== entry.id && !sameStore.some((s) => s.id === x.id));
  return [...sameStore, ...fill].slice(0, 2);
}
/* Frequently Bought Together (P-14): AE's exact form is unverified, so
   this is Nook's own version — this item + up to 2 companions from the
   same store (category best-sellers fill in), combined price, one
   "Add all to cart". */
function fbtHTML(entry) {
  const companions = fbtCompanions(entry);
  /* Council L10 FE-2 (P2-1 scroll-phase CLS): companions come from
     the catalogue, which lands after the first PDP paint — the
     whole FBT block then inserted on the secondary repaint and
     shoved .pdp-tabs down 456px @390 (one slow-paint scroll run
     measured CLS 0.0131 from exactly this). While the catalogue
     is still loading, reserve the block's settled height
     (460px @390 / 291px @1280, measured EN+BN x3 products) with a
     skeleton; a loaded catalogue with genuinely no companions
     still renders nothing. */
  if (!companions.length)
    return products.length
      ? ""
      : `<section class="surface fbt-block fbt-reserve" aria-hidden="true"><span class="skeleton skeleton-line title"></span><span class="skeleton skeleton-line"></span><span class="skeleton skeleton-line short"></span></section>`;
  const all = [entry, ...companions];
  const total = all.reduce((s, x) => s + (x === entry ? pdpUnitPrice(x, 1) : effectiveUnitPrice(x, 1)), 0);
  return `<section class="surface fbt-block"><h2>${local("Frequently bought together")}</h2><div class="fbt-items">${all.map((x, i) => `${i ? `<span class="fbt-plus" aria-hidden="true">+</span>` : ""}<a class="fbt-item" href="${url("product", { id: x.id })}" title="${esc(x.name)}"><span class="fbt-thumb">${productImage(x, x.name, 'loading="lazy" decoding="async" fetchpriority="low"')}</span><span>${esc(x.name)}</span><strong>${cash(x === entry ? pdpUnitPrice(x, 1) : effectiveUnitPrice(x, 1))}</strong></a>`).join("")}</div><div class="pdpx-fbt-side"><p class="fbt-total">${t(`Total for ${all.length} items: `, `${bnDigits(all.length)}টি পণ্যের মোট: `)}<strong>${cash(total)}</strong></p>${all.some((x) => isDemoProduct(x)) ? `<button type="button" class="solid" disabled aria-disabled="true">${demoNotForSaleLabel()}</button>` : `<button type="button" class="solid" data-do="fbt-add-all" data-value="${esc(entry.id)}">${local("Add all to cart")}</button>`}</div></section>`;
}
/* L38 FE-2 (F2-1): on a reviews-load failure the count comes from
   the catalogue/detail summary (liveResolved=false), never a fake
   0 from the failed fetch. */
const reviewCountHonest = () => serverReviewsError
  ? reviewCountFor({ ...(item ?? {}), sample_review_summary: serverProductDetail?.sample_review_summary ?? item?.sample_review_summary }, 0, false)
  : reviewCountFor(item ?? {}, reviewTotal, serverReviews != null);
/* AE anchor tabs first (Reviews with its count, Specifications,
   Description, Store, More to love); Nook's own tabs follow. */
function pdpTabEntries() {
  const total = reviewCountHonest();
  return [
    ["overview", local("Description")],
    ["specs", local("Specifications")],
    ["reviews", t(`Customer Reviews (${total})`, `গ্রাহকের রিভিউ (${bnDigits(total)}টি)`)],
    ["qa", local("Questions & Answers")],
    ["supplier", local("Store")],
    ["more", local("More to love")],
    ["shipping", local("Shipping & returns")],
    ["wholesale", local("Wholesale pricing")],
  ];
}

/* shadcn Avatar helpers (SW v232). Verified only from real KYC
   signal (store.verified from API); group only from real people. */
const nkVerifiedBadge = () => `<span class="nk-av-badge nk-av-verified" title="${t("Verified seller", "যাচাইকৃত বিক্রেতা")}" aria-label="${t("Verified seller", "যাচাইকৃত বিক্রেতা")}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 13 4 4L19 7"/></svg></span>`;
const storeAvatarHTML = (store, cls = "") =>
  `<span class="nk-avatar nk-avatar-lg"><span class="seller-avatar ${cls}">${esc(store.initial ?? String(store.name ?? "?").slice(0, 1))}</span>${store.verified === true || store.kyc_status === "approved" ? nkVerifiedBadge() : ""}</span>`;
const avatarGroupHTML = (people, total) => {
  const list = (people ?? []).filter((x) => x && (x.name || x.avatar_url));
  if (!list.length) return "";
  const shown = list.slice(0, 4);
  const extra = Math.max(0, (total ?? list.length) - shown.length);
  return `<span class="nk-avatar-group" aria-hidden="true">${shown.map((x) => x.avatar_url
    ? `<span class="nk-ga"><img src="${esc(x.avatar_url)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()"></span>`
    : `<span class="nk-ga">${esc(String(x.name).trim().slice(0, 1).toUpperCase())}</span>`).join("")}${extra ? `<span class="nk-ga nk-ga-more">+${extra}</span>` : ""}</span>`;
};
function storeCard(entry) {
  const store = storeFor(entry);
  const isF = followedStores.has(store.id);
  /* FE-1: live feedback.avg_rating wins over the stale catalogue
     rating (same rule as storeRatingText). Loop 7 (I2): the registry
     store carries no feedback (GET /stores has none), so fall back
     to the live summary loadProductServerData fetched for this PDP's
     store — otherwise the card reads "Not rated yet" while the
     storefront black bar shows the same store's live 4.5. */
  const liveFeedback = serverStoreFeedback?.storeId === store.id ? serverStoreFeedback : null;
  const rating =
    typeof store.feedback?.avg_rating === "number"
      ? store.feedback.avg_rating
      : typeof liveFeedback?.avg_rating === "number"
        ? liveFeedback.avg_rating
        : typeof store.rating === "number"
          ? store.rating
          : null;
  /* FE-2: only render focus / city / since when present — an empty
     store must not read "· · Since". City/focus go through local()
     so a known value renders in Bangla (ঢাকা / নারীদের ফ্যাশন). */
  /* Loop 2 fix-up (FX2-FE): Bangla digits for the year in BN
     ("Since 2026" -> "২০২৬ সাল থেকে"). */
  const sinceText = store.since ? t(`Since ${store.since}`, `${bnDigits(store.since)} সাল থেকে`) : "";
  const storeMeta = [store.focus ? local(store.focus) : "", store.city ? local(cityOnly(store.city)) : "", sinceText].filter((x) => String(x ?? "").trim()).map((x) => esc(x)).join(" · ");
  const followers = storeFollowCount(store);
  /* L40 FE-2 (E2): before the registry row + feedback summary land,
     storeFor() synthesises a store with NO rating/followers fields —
     rendering that as "Not rated yet · 0 followers" was a false claim
     for 1.5-3.5s on every fresh PDP. Until both are known (or the
     summary settles failed), show a neutral skeleton placeholder at
     the settled line height; never a guessed zero. */
  const storeKnown = stores.some((x) => x.id === store.id);
  const feedbackSettled = liveFeedback != null || typeof store.feedback?.avg_rating === "number" || store.feedback != null;
  const ratingPending = !storeKnown || (rating === null && !feedbackSettled);
  const ratingUnavailable = !ratingPending && rating === null && liveFeedback?.failed === true;
  const ratingLine = ratingPending
    ? `<span class="store-rating-pending" role="status" aria-label="${t("Loading store rating…", "দোকানের রেটিং লোড হচ্ছে…")}"><span class="skeleton store-rating-skeleton" aria-hidden="true"></span></span>`
    : `<a href="${url("store", { id: store.id })}">${ratingUnavailable ? t("Store rating unavailable right now", "দোকানের রেটিং এখন পাওয়া যাচ্ছে না") : rating === null ? local("Not rated yet") : `<span class="stars">${stars(rating)}</span> <strong>${t(rating.toFixed(1), bnDigits(rating.toFixed(1)))}</strong>`} · <strong><span class="followers-count">${t(followers, bnDigits(followers))}</span> ${followers === 1 ? local("follower") : local("followers")}</strong></a>`;
  const ratingNote = ratingPending
    ? t("Loading this store's rating…", "এই দোকানের রেটিং লোড হচ্ছে…")
    : ratingUnavailable
      ? t("This store's rating couldn't be loaded right now.", "এই দোকানের রেটিং এখন লোড করা যায়নি।")
      : rating === null
        ? local("This store has no ratings yet.")
        : t(`Store rating: ${rating.toFixed(1)} / 5.`, `দোকানের রেটিং: ${bnDigits(rating.toFixed(1))} / ৫।`);
  return `<section class="surface store-card" aria-label="${local("Store information")}"><div class="store-card-main">${storeAvatarHTML(store)}<div><h2>${esc(store.name === "Store" ? local("Store") : store.name)}</h2>${storeMeta ? `<p class="muted">${storeMeta}</p>` : ""}<p class="store-rating-line">${ratingLine}</p></div></div><div class="pdp-shortcuts"><span class="nk-btn-group nk-bg-icons" role="group" aria-label="${local("Store actions")}"><button type="button" class="quiet${isF ? " is-active" : ""}" data-do="follow-store" data-value="${esc(store.id)}" aria-pressed="${isF}" aria-label="${esc(local(isF ? "Following ✓" : "Follow store"))}">${NK_ICO_PLUS}<span class="nk-bg-label">${esc(local(isF ? "Following ✓" : "Follow store"))}</span></button><a class="quiet" href="${url("store", { id: store.id })}" aria-label="${local("Visit store")}">${NK_ICO_STORE}<span class="nk-bg-label">${local("Visit store")}</span></a></span></div><p class="muted">${ratingNote} ${local("Following a store saves it in your account.")}</p></section>`;
}

function guidesSection(entry) {
  /* The backend has no manual document field, so there is no
     manufacturer PDF to link (Phase 3). The .txt downloads below are
     honest documents generated from the listing — labelled as
     generated on this device, never presented as the manufacturer's manual. */
  const dlIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11m0 0l-4-4m4 4l4-4"/><path d="M5 20h14"/></svg>`;
  const docIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4"/></svg>`;
  return `<section class="guides-section pdpx-docs"><h2>${local("Item guides & documents")}</h2><p class="muted">${local("User manual (PDF) — No manufacturer manual on file for this product.")}</p><p class="muted">${local("Documents generated from this listing — download a copy for your records.")}</p><button type="button" class="pdpx-doc-row" data-do="manual" data-value="${esc(entry.id)}"><span class="pdpx-doc-ico">${docIcon}</span><span class="pdpx-doc-copy"><strong>${local("Download user manual (.txt)")}</strong><small>${t("Generated from this listing", "এই তালিকা থেকে তৈরি")}</small></span><span class="pdpx-doc-dl">${dlIcon}</span></button><button type="button" class="pdpx-doc-row" data-do="specsheet" data-value="${esc(entry.id)}"><span class="pdpx-doc-ico">${docIcon}</span><span class="pdpx-doc-copy"><strong>${local("Download specifications (.txt)")}</strong><small>${t("Generated from this listing", "এই তালিকা থেকে তৈরি")}</small></span><span class="pdpx-doc-dl">${dlIcon}</span></button></section>`;
}
/* Council L10 FE-2 (P3-7): raw subcategory slug flash on the PDP
   ("appliances-laundry" visible pre-settle in BN). resolveSubName
   only knows the display name once the departments API has cached
   the sub-id map; before that it returns the stored id unchanged,
   and the belongs line rendered it verbatim (and never localised
   the settled name either). When resolution falls back to the raw
   "<dept>-<slug>" id, humanise the slug tail ("laundry" ->
   "Laundry") so first paint already shows a real word, then
   localise through the same dictionary as the settled name. */
function subDisplayLabel(entry) {
  const resolved = resolveSubName(entry.category, entry.sub);
  if (
    resolved === entry.sub &&
    entry.category &&
    String(entry.sub).startsWith(entry.category + "-")
  ) {
    const tail = String(entry.sub).slice(entry.category.length + 1);
    if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(tail))
      return local(
        tail.replace(/(^|-)([a-z])/g, (_, sep, ch) =>
          (sep ? " " : "") + ch.toUpperCase(),
        ),
      );
  }
  return local(resolved);
}
function peopleSearched(entry) {
  /* Council L5 (S-FE-2, E6-P3-5): chip LABELS localize in BN —
     attribute values go through translateAttributeParts ("Grey" →
     "ধূসর", "Acrylic" → "অ্যাক্রিলিক"), the subcategory slug resolves
     to its display name first ("men-clothing" → "Clothing"). The
     search query in the href stays the original English term so the
     search still matches. Brand names stay English by design. */
  const pairs = [
    entry.sub ? { q: entry.sub, label: subDisplayLabel(entry) } : null,
    entry.brand ? { q: entry.brand, label: entry.brand } : null,
    { q: categoryName(entry), label: local(categoryName(entry)) },
    ...Object.values(entry.attributes || {}).map((v) => ({ q: v, label: translateAttributeParts("", v)[1] })),
  ].filter(Boolean);
  const terms = [...new Map(pairs.map((p) => [p.q, p])).values()].slice(0, 8);
  if (!terms.length) return "";
  return `<section class="suite-block people-searched"><h2>${local("People also searched")}</h2><div class="search-chips">${terms.map((term) => `<a href="${url("search", { q: term.q })}">${esc(term.label)}</a>`).join("")}</div></section>`;
}
/* PK-D: tab labels live in pdpTabEntries() (review count is dynamic);
   the old static productTabs map is gone. (Loop 3 W2: the old tiers()
   grid is deleted — its 20/50/100-unit prices came from an invented
   18/27/34% formula checkout never honoured. Bulk prices now come from
   bulkUnitPrice() in suite-data.js: the listed price, or a real API
   bundle price when one applies.) */
function buyContent() {
  if (isDemoProduct(item))
    return `<p class="muted"><span class="suite-badge red">${demoNotForSaleLabel()}</span></p><p class="muted demo-buy-note">${t("This is a demo listing — it cannot be bought or added to your cart.", "এটি একটি ডেমো লিস্টিং — এটি কেনা যাবে না এবং কার্টেও যোগ করা যাবে না।")}</p>${button("Buy now", "buy-now", "", "solid block", "disabled aria-disabled=\"true\"")}${button("Add to cart", "add-detail", "", "quiet block nk-cart-add", "disabled aria-disabled=\"true\"")}`;
  if (buyMode === "bulk")
    return `<p class="purchase-price">${money(bulkUnitPrice(item, amount))} <small>${t("/ unit", "/ পণ্য")}</small></p><p class="muted">${local("Minimum order: 20 units")}</p><p class="muted">${local("Volume discounts are by quote — the price shown is the listed per-unit price (or a real bundle price when one applies); checkout charges the listed price unless a bundle price applies.")}</p>${quantity()}<p class="muted" id="buy-estimate">${t("Estimated subtotal: ", "আনুমানিক উপমোট: ")}${cash(bulkUnitPrice(item, amount) * amount)}</p>${button("Request a quote", "quote", item.id, "solid block")}${button("Request a sample", "sample", item.id, "quiet block")}`;
  if (!available(item))
    return `<p class="muted">${local("Currently unavailable for retail.")}</p>`;
  /* PK-D: AE order — solid red "Buy now" FIRST, white/black-outlined
     "Add to cart" second (was inverted). Prices follow the selected
     variant; stock and the per-shopper cap are the variant's when the
     seller defined per-variant stock. */
  const stock = pdpStock(item);
  const unit = pdpUnitPrice(item, amount);
  /* F2-04: live subtotal at the effective (bundle-aware) unit price —
     re-rendered from updateAmount() as the qty crosses the bundle
     threshold. */
  /* D3: price lives in the info price box; the buy box shows the
     subtotal only (same figure was printed 3x in one viewport). */
  return `<p class="in-stock"><span class="pdpx-stock-dot" aria-hidden="true"></span>${local("In stock")}</p>${stock > 0 && stock <= 5 ? `<p class="low-stock">${t(`Only ${stock} left — order soon`, `মাত্র ${bnDigits(stock)}টি বাকি — শীঘ্রই অর্ডার করুন`)}</p>` : ""}${item.maxPerShopper ? `<p class="muted">${t(`Max ${item.maxPerShopper} pc/shopper at this price`, `এই দামে প্রতি ক্রেতার সর্বোচ্চ ${bnDigits(item.maxPerShopper)}টি`)}</p>` : ""}${chosenVariant && chosenVariant.stock != null ? `<p class="muted">${availableForLabel(stock, chosenVariant.name)}</p>` : ""}${activeBundle(item) ? `<p class="bundle-tag">Bundle: buy ${activeBundle(item).qty} for ${cash(activeBundle(item).unit)} each${amount >= activeBundle(item).qty ? " — bundle price applied" : ` — add ${activeBundle(item).qty - amount} more to unlock`}</p>` : ""}${shipOptionsHTML(item)}${quantity()}<p class="pdpx-subtotal" id="buy-subtotal"><span>${t("Subtotal", "উপমোট")}</span><strong>${cash(unit * amount)}</strong></p>${button("Buy now", "buy-now", "", "solid block")}${button("Add to cart", "add-detail", "", "quiet block nk-cart-add")}`;
}
/* L37 FE-2 (F2-2): type=number can only display Latin digits, so BN
   PDP qty read "1" amid Bangla. BN renders a text input carrying
   Bangla digits (inputmode numeric keeps the number pad); parsing
   accepts Bangla or Latin digits and normalises on change/step. */
const qtyDisplayValue = (n) => (storeLanguage() === "bn" ? bnDigits(n) : String(n));
const qtyInputNumber = (input) =>
  Number(String(input?.value ?? "").replace(/[০-৯]/g, (d) => "০১২৩৪৫৬৭৮৯".indexOf(d)));
function quantity() {
  const max = buyMode === "bulk" ? 9999 : pdpQtyCap(item);
  const min = buyMode === "bulk" ? 20 : 1;
  const bn = storeLanguage() === "bn";
  return `<label class="quantity-label">${local("Quantity")} <span class="qty-stepper"><button type="button" class="qty-btn" data-do="qty-minus" aria-label="${local("Decrease quantity")}">−</button><input type="${bn ? "text" : "number"}" inputmode="numeric" ${bn ? 'pattern="[0-9০-৯]*" autocomplete="off" ' : ""}id="purchase-qty" aria-label="${local("Quantity")}" min="${min}" max="${max}" value="${qtyDisplayValue(amount)}"><button type="button" class="qty-btn" data-do="qty-plus" aria-label="${local("Increase quantity")}">+</button></span></label>`;
}
function shipOptionsHTML(entry) {
  const city = deliveryCity();
  /* L8-J1: options + fee line share one subtotal-aware computation —
     "Free" only when this line reaches the ৳1,500 server threshold. */
  const opts = shipOptionsFor(city, entry, pdpUnitPrice(entry, amount) * amount);
  const std = opts.find((o) => o.id === "standard");
  const free = std && !std.fee;
  /* Fix-wave 2: the threshold applies PER STORE subtotal (backend
     shipping_fee_for_lines sums per-store fees), so the note says
     "per store" — a whole-cart total reaching the threshold does
     not make every store's parcel free. Inline t() keeps BN exact
     at any admin-set threshold (no dict key to miss). */
  const freeShipNote = t(`Free shipping per store on store orders of ${cash(FREE_SHIP_THRESHOLD)} or more`, `প্রতি দোকানে ${cash(FREE_SHIP_THRESHOLD)} বা তার বেশি অর্ডারে বিনামূল্যে ডেলিভারি`);
  /* D3: the fee line under the option cards repeated the cards'
     fee + ETA a third time — dropped; the free-shipping threshold
     stays as one muted note when the fee is paid. */
  return `<div class="ship-options" role="group" aria-label="${local("Delivery options")}">${opts.map((o) => `<button type="button" class="ship-option${o.id === shipOption ? " selected" : ""}" data-do="ship-option" data-value="${o.id}" aria-pressed="${o.id === shipOption}"><span class="pdpx-radio" aria-hidden="true"></span><span class="pdpx-ship-main"><strong>${local(o.name)}</strong><small>${bnEta(o.eta)} · ${t(`Get it by <span class="nowrap">${esc(o.range)}</span>`, `<span class="nowrap">${bnDateLabel(o.range)}</span> এর মধ্যে পাবেন`)}</small></span><span class="pdpx-ship-fee">${o.fee ? cash(o.fee) : local("Free")}</span></button>`).join("")}</div>${free ? "" : `<p class="muted ship-fee-line" id="pdp-ship-fee"><small>${freeShipNote}</small></p>`}`;
}
/* L41 FE-2 (E2 P2): ONE re-render path for every delivery-city /
   qty change — ship-option cards, fee line, service-commitment and
   the "Delivery to" estimate always price the same city. */
function refreshShipOptions() {
  if (!item) return;
  const shipBox = document.querySelector(".ship-options");
  if (shipBox) {
    const feeLine = $("pdp-ship-fee");
    const tmp = document.createElement("div");
    tmp.innerHTML = shipOptionsHTML(item);
    shipBox.replaceWith(tmp.querySelector(".ship-options"));
    const nextFee = tmp.querySelector("#pdp-ship-fee");
    if (feeLine && nextFee) feeLine.replaceWith(nextFee);
    else if (feeLine) feeLine.remove();
    else if (nextFee) document.querySelector(".ship-options")?.after(nextFee);
  }
  const svcShip = document.querySelector(".buy-box .service-commitment p");
  if (svcShip) {
    const stdFee = shipOptionsFor(deliveryCity(), item, pdpUnitPrice(item, amount) * amount).find((o) => o.id === "standard");
    svcShip.textContent = local("Shipping") + " " + (stdFee && stdFee.fee ? cash(stdFee.fee) + " (" + local("estimated") + ")" : local("Free"));
  }
}
function refreshDeliveryUI(city) {
  if ($("ship-city")) $("ship-city").textContent = local(city);
  if ($("shipping-estimate")) $("shipping-estimate").textContent = deliveryText(city);
  refreshShipOptions();
}
function productTab(which) {
  const store = storeFor(item);
  if (which === "specs") {
    /* Category attribute values (with EN/BN labels) first, then the
       seller's extra free-text specs that don't duplicate them. */
    const attrValueRows = (item.attributeValues ?? []).map((row) => {
      const labelText = storeLanguage() === "bn" ? row.label_bn || row.label_en : row.label_en;
      const valueText = (storeLanguage() === "bn" && row.value_bn ? row.value_bn : row.value) + (row.unit ? ` ${row.unit}` : "");
      return `<div><dt>${esc(labelText)}</dt><dd>${esc(valueText)}</dd></div>`;
    });
    const covered = new Set((item.attributeValues ?? []).flatMap((r) => [r.code, r.label_en].filter(Boolean).map((x) => String(x).toLowerCase())));
    const attrRows = Object.entries(item.attributes || {})
      .filter(([k]) => !covered.has(String(k).toLowerCase()))
      .map(([k, v]) => {
        const [tk, tv] = translateAttributeParts(k, v);
        return `<div><dt>${esc(tk ? tk[0].toUpperCase() + tk.slice(1) : "—")}</dt><dd>${esc(tv)}</dd></div>`;
      });
    const extraRows = [
      ...(item.sellerSku ? [`<div><dt>${t("Seller SKU", "বিক্রেতার SKU")}</dt><dd>${esc(item.sellerSku)}</dd></div>`] : []),
      ...(item.condition ? [`<div><dt>${t("Condition", "অবস্থা")}</dt><dd>${esc(local(item.condition[0].toUpperCase() + item.condition.slice(1)))}</dd></div>`] : []),
      ...(item.modelNumber ? [`<div><dt>${t("Model number", "মডেল নম্বর")}</dt><dd>${esc(item.modelNumber)}</dd></div>`] : []),
      ...(item.originCountry ? [`<div><dt>${t("Country of origin", "উৎপত্তির দেশ")}</dt><dd>${esc(item.originCountry)}</dd></div>`] : []),
      ...(warrantyText(item) ? [`<div><dt>${t("Warranty", "ওয়ারেন্টি")}</dt><dd>${esc(warrantyText(item))}</dd></div>`] : []),
    ];
    const allRows = [...attrValueRows, ...extraRows, ...attrRows];
    const rowCount = 5 + allRows.length;
    return `<h2>${local("Specifications")}</h2><dl class="facts"><div><dt>${local("Product")}</dt><dd>${esc(item.name)}</dd></div><div><dt>${local("Category")}</dt><dd>${esc(categoryName(item))}</dd></div><div><dt>SKU</dt><dd title="${esc(item.id.toUpperCase())}">${esc(item.sellerSku || skuDisplay(item.id))}</dd></div><div><dt>${local("Variants")}</dt><dd>${esc(pdpVariantOptions(item).map((o) => local(o.name)).join(", "))}</dd></div><div><dt>${local("Supplier")}</dt><dd>${esc(store.name)}</dd></div><span class="specs-extra"${specsExpandedFor === item.id ? "" : " hidden"}>${allRows.join("")}</span></dl>${allRows.length && specsExpandedFor !== item.id ? `<button type="button" class="quiet" data-do="specs-more">${t(`View more (${rowCount} specifications)`, `আরও দেখুন (${bnDigits(rowCount)}টি বৈশিষ্ট্য)`)}</button>` : ""}`;
  }
  if (which === "shipping")
    return `<h2>${local("Shipping & returns")}</h2><dl class="facts"><div><dt>${local("Standard delivery")}</dt><dd>${t("3–5 days to Dhaka; 5–7 days elsewhere.", "ঢাকায় ৩–৫ দিন; অন্য জায়গায় ৫–৭ দিন।")}</dd></div><div><dt>${local("Shipping fee")}</dt><dd>${local("Shown at checkout — the server prices it from your address.")}</dd></div><div><dt>${local("Returns")}</dt><dd>${local("Open a dispute from the order within the buyer-protection window after delivery — 15 days for general issues, 90 days for non-receipt.")}</dd></div></dl>${actionLink("Read buyer protection", url("protection"))}`;
  if (which === "reviews" && serverReviewsError)
    /* L38 FE-2 (F2-1): honest alert + retry; histogram (detail
       summary) stays, fake-zero chips/list do not render. */
    return `<div class="small-heading"><div><h2>${local("Customer reviews")}</h2></div></div><p class="demo-note" role="alert">${t("Couldn't load reviews — this doesn't mean there are none. Check your connection and try again.", "রিভিউ লোড করা যায়নি — তার মানে এই নয় যে কোনো রিভিউ নেই। সংযোগ দেখে আবার চেষ্টা করুন।")}</p><div class="pdp-shortcuts">${button("Try again", "reviews-retry", "", "solid")}</div>${reviewHistogram()}`;
  if (which === "reviews")
    return `<div class="small-heading"><div><h2>${local("Customer reviews")}</h2><p class="muted">${local("Reviews from buyers. The rating above is the live review mean when the catalogue has no rating of its own.")}</p></div>${reviewEligible ? button("Write a review", "review", "", "quiet") : `<div><button type="button" class="quiet" disabled>${local("Write a review")}</button><p class="muted"><small>${t(`You can review after your order is delivered${authedNow ? "" : " — sign in first"}.`, `অর্ডার ডেলিভারি হওয়ার পর রিভিউ লিখতে পারবেন${authedNow ? "" : " — প্রথমে সাইন ইন করুন"}।`)}</small></p></div>`}</div>${reviewHistogram()}<div id="review-photo-strip">${reviewPhotoStrip()}</div><div class="review-controls"><div class="review-chips" id="review-chips">${reviewChipsHTML()}</div><label class="inline-field">${local("Sort")} <select id="review-sort"><option value="default"${reviewSort === "default" ? " selected" : ""}>${local("Sort by default")}</option><option value="newest"${reviewSort === "newest" ? " selected" : ""}>${local("Newest")}</option><option value="helpful"${reviewSort === "helpful" ? " selected" : ""}>${local("Most helpful")}</option></select></label><label class="inline-field">${local("Rating")} <select id="review-filter"><option value="all">${local("All ratings")}</option><option value="5">${local("5 stars")}</option><option value="4">${local("4 stars")}</option><option value="3">${local("3 stars")}</option><option value="2">${local("2 stars")}</option><option value="1">${local("1 star")}</option></select></label></div><div id="review-list">${reviewList()}</div><div id="review-pager">${reviewPagerHTML()}</div>`;
  /* F2-21: Buyer Questions & Answers — calls GET
     /api/v1/products/:id/qa (B1) via loadProductQA() when the tab
     opens. Loop 8 (J3) adds the ask form (POST /products/:id/qa):
     signed-in buyers get the form, logged-out buyers get an honest
     sign-in prompt, never a dead button. No answers are ever seeded
     or invented; unanswered questions show as awaiting an answer. */
  if (which === "qa")
    return `<h2>${local("Buyer Questions & Answers")}</h2><div id="qa-ask"></div><div id="qa-list"><p class="muted">${local("Loading questions…")}</p></div>`;
  if (which === "supplier") {
    /* Loop 2 W3: focus/city are empty for Demo Store, so the meta line
       rendered a lone "·" under the store name (same dangling-separator
       class as L1 W3-A3) — only render the line when a part exists. */
    const storeMeta = [store.focus ? local(store.focus) : "", store.city ? local(cityOnly(store.city)) : ""].filter((x) => String(x ?? "").trim()).map((x) => esc(x)).join(" · ");
    return `<h2>${esc(store.name)}</h2>${storeMeta ? `<p class="muted">${storeMeta}</p>` : ""}<div class="pdp-shortcuts">${actionLink("Visit storefront", url("store", { id: store.id }))}</div>`;
  }
  if (which === "more") {
    const loved = moreToLoveFor(item);
    return `<h2>${local("More to love")}</h2>${loved.length ? tiles(loved) : `<p class="muted">${local("More recommendations will appear once sellers list products.")}</p>`}`;
  }
  if (which === "wholesale")
    return `<h2>${local("Wholesale pricing")}</h2><p class="muted">${local("Per-unit price at the listed price — no tiered discount is set for this item. Minimum order quantity is 20 units; volume discounts are by quote.")}</p>${isDemoProduct(item) ? button(demoNotForSaleLabel(), "quote", item.id, "solid", "disabled aria-disabled=\"true\"") : button("Request a quote", "quote", item.id, "solid")}`;
  /* Description tab: the seller's full description, not the one-line
     summary under the buy box. Split on line breaks into paragraphs. */
  const descParas = String(stripProvenance(item.description ?? "")).split(/\n+/).map((s) => s.trim()).filter(Boolean);
  return `<div class="pdpx-overview"><div class="pdpx-overview-main"><h2>${local("About this item")}</h2>${descParas.length ? descParas.map((para) => `<p>${esc(para)}</p>`).join("") : `<p class="muted">${t(`${esc(item.name)} is listed in ${esc(categoryName(item))} by ${esc(store.name)}. Select your option above or request a quote for bulk pricing.`, `${esc(item.name)} ${esc(categoryName(item))} বিভাগে ${esc(store.name)} দোকানের পণ্য। উপরে আপনার ধরন বেছে নিন অথবা পাইকারি দরপত্র চান।`)}</p>`}<dl class="facts"><div><dt>${local("Availability")}</dt><dd>${local("Retail and wholesale")}</dd></div><div><dt>${local("Purchase options")}</dt><dd>${local("Single item, bulk quote, or sample request")}</dd></div><div><dt>${local("Current offer")}</dt><dd id="current-offer">${currentOfferText(item)}</dd></div></dl></div>${guidesSection(item)}</div>`;
}

function allReviews() {
  /* fetchProductReviews() (catalog.js) already normalises to the local
     review shape {id, stars, title, copy, name, date, helpful}. */
  return serverReviews ?? [];
}

function reviewHistogram() {
  /* L24 W1 (W4-2): reviews now load behind first paint — while the
     fetch is still in flight (serverReviews === null) say so, instead
     of flashing the "No reviews yet" line for a product that has
     reviews. [] (loaded, genuinely none) still shows the honest
     empty line below. */
  if (serverReviews === null) return `<p class="muted">${t("Loading reviews…", "রিভিউ লোড হচ্ছে…")}</p>`;
  const s = serverProductDetail?.sample_review_summary;
  const entries = allReviews();
  const total = s?.total ?? entries.length;
  if (!total && !entries.length) return serverReviewsError ? "" : `<p class="muted">${local("No reviews yet — be the first to write one.")}</p>`;
  const counts = [5, 4, 3, 2, 1].map((st) => s?.histogram?.[String(st)] ?? entries.filter((x) => x.stars === st).length);
  const sum = counts.reduce((a, b) => a + b, 0) || 1;
  const mean = s ? s.avg_rating : (entries.reduce((a, x) => a + x.stars, 0) / (entries.length || 1));
  /* FE-1: the headline figure is the LIVE total/mean when the
     catalogue figures are 0/absent — the old line preferred a stale
     0 ("0 ratings · sample mean 5.0 from 1 sample review"). */
  const histTotal = reviewCountFor(item, total, serverReviews != null);
  const histRating = liveRatingFor(item, entries, s);
  return `<div class="review-histogram" aria-label="${local("Rating breakdown")}"><div class="hist-summary"><strong>${histRating > 0 ? t(histRating.toFixed(1) + " / 5", bnDigits(histRating.toFixed(1) + " / 5")) : local("Not rated")}</strong><span class="stars">${stars(histRating)}</span><small>${t(`${histTotal} rating${histTotal === 1 ? "" : "s"} · mean ${mean.toFixed(1)} from ${total} review${total === 1 ? "" : "s"}`, `${bnDigits(histTotal)}টি রেটিং · গড় ${bnDigits(mean.toFixed(1))}, ${bnDigits(total)}টি রিভিউ থেকে`)}</small></div><div class="hist-bars">${counts.map((n, i) => `<button type="button" class="hist-row" data-do="hist-filter" data-value="${5 - i}" aria-label="${t(`Filter by ${5 - i} star${5 - i === 1 ? "" : "s"} (${n} review${n === 1 ? "" : "s"})`, `${bnDigits(5 - i)} তারকা দিয়ে ফিল্টার করুন (${bnDigits(n)}টি রিভিউ)`)}"><span>${t(String(5 - i), bnDigits(5 - i))}★</span><span class="hist-bar"><span style="width:${total ? Math.round((n / sum) * 100) : 0}%"></span></span><span>${t(String(n), bnDigits(n))}</span></button>`).join("")}</div></div>`;
}

/* Photo-review strip: renders real review photos when the backend
   serves them; the backend has no photo field today, so this is an
   honest empty state — never stock or faked tiles. */
function reviewPhotoStrip() {
  const photos = allReviews().flatMap((r) => (r.photos ?? []).map((src) => ({ src, review: r })));
  if (!photos.length)
    return `<p class="muted photo-strip-empty">${local("No photo reviews yet — photos can't be attached to reviews yet.")}</p>`;
  return `<div class="photo-strip" aria-label="${local("Photo reviews")}">${photos.slice(0, 6).map(({ src }) => `<img src="${esc(src)}" alt="${local("Buyer photo")}" width="200" height="200" loading="lazy" decoding="async">`).join("")}${photos.length > 6 ? `<button type="button" class="quiet" data-do="review-chip" data-value="kind:photo">${t(`View more (${photos.length} photos)`, `আরও দেখুন (${bnDigits(photos.length)}টি ছবি)`)}</button>` : ""}</div>`;
}
/* Loop 2 W3: review-meta words ("bought", "verified", "check" …) are
   not topics — they come from the review boilerplate, not the product. */
const reviewStopwords = new Set("the a an and or for with this that from very really good great nice fine love like just was were are has have had not but bought received verified purchase check order product item delivery seller shipping quality price gift box loop review test".split(" "));
function reviewKeywordChips() {
  const entries = allReviews();
  /* Loop 2 W3: a keyword chip is only a filter when it separates
     reviews. With fewer than 3 reviews — or a word in a single review
     — every chip reads "word (1)": noise mined from one review's copy
     (a single-review PDP showed bought / received / loop / verified /
     purchase / check, each (1)). No keyword chips until a word can
     actually discriminate. */
  if (entries.length < 3) return [];
  const counts = new Map();
  for (const r of entries) {
    const words = new Set(String(r.copy ?? "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length >= 4 && !reviewStopwords.has(w)));
    for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  /* Loop 4 W3 (R1): a word in 100% of reviews is not a filter —
     clicking it changes nothing — so a keyword chip also requires
     count < total, on top of the stopword list. */
  return [...counts.entries()].filter(([, n]) => n >= 2 && n < entries.length).sort((a, b) => b[1] - a[1]).slice(0, 6);
}
/* Filter chips (counts from the loaded page) + keyword chips derived
   from the actual review text — never invented keywords. */
function reviewChipsHTML() {
  const entries = allReviews();
  const withText = entries.filter((x) => String(x.copy ?? "").trim()).length;
  const withPhotos = entries.filter((x) => (x.photos?.length ?? 0) > 0).length; /* L42: chip counts reviews, not photos */
  const chip = (label, val, active) => `<button type="button" class="review-chip${active ? " active" : ""}" data-do="review-chip" data-value="${esc(val)}">${esc(label)}</button>`;
  /* Loop 4 W3 (R2): keyword-chip counts use bnDigits in BN, like the
     kind chips on the same row (they used raw Latin digits). */
  const kw = reviewKeywordChips().map(([w, n]) => chip(`${w} (${t(String(n), bnDigits(n))})`, `kw:${w}`, reviewKeyword === w)).join("");
  /* Loop 2 W3: the kind chips were hardcoded English — BN showed
     "All (1) / With photos (0) / With text (1)". */
  return `${chip(t(`All (${entries.length})`, `সব (${bnDigits(entries.length)})`), "kind:all", reviewKind === "all" && !reviewKeyword)}${chip(t(`With photos (${withPhotos})`, `ছবিসহ (${bnDigits(withPhotos)})`), "kind:photo", reviewKind === "photo")}${chip(t(`With text (${withText})`, `লেখাসহ (${bnDigits(withText)})`), "kind:text", reviewKind === "text")}${kw}`;
}
function reviewPagerHTML() {
  if (reviewTotalPages <= 1) return "";
  const pages = Array.from({ length: reviewTotalPages }, (_, i) => i + 1);
  return `<nav class="review-pager" aria-label="${local("Review pages")}"><button type="button" class="quiet" data-do="review-page" data-value="${reviewPage - 1}"${reviewPage <= 1 ? " disabled" : ""}><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg> ${t("Previous", "আগের")}</button>${pages.map((n) => `<button type="button" class="review-page-num${n === reviewPage ? " active" : ""}" data-do="review-page" data-value="${n}" ${n === reviewPage ? 'aria-current="page"' : ""}>${t(String(n), bnDigits(n))}</button>`).join("")}<button type="button" class="quiet" data-do="review-page" data-value="${reviewPage + 1}"${reviewPage >= reviewTotalPages ? " disabled" : ""}>${t("Next", "পরের")} <svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button></nav>`;
}
/* Fetch one review page (server: newest-first, paginated) and repaint
   the list + chips + pager in place. "Most helpful" is a client-side
   re-sort of the loaded page — the backend has no sort parameter. */
async function refreshReviewList() {
  if (!item) return;
  let cat = null;
  try { cat = await import("./catalog.js"); } catch { cat = null; }
  if (!cat) return;
  try {
    const r = await cat.fetchProductReviews(item.id, { page: reviewPage, per_page: 20 });
    if (!r?.ok) { serverReviewsError = true; serverReviews = []; reviewTotal = 0; reviewTotalPages = 1; }
    else { serverReviewsError = false; serverReviews = r?.items ?? []; reviewTotal = r?.total ?? serverReviews.length; reviewTotalPages = Math.max(1, r?.total_pages ?? 1); }
  } catch { serverReviewsError = true; }
  if (reviewSort === "helpful") serverReviews = [...serverReviews].sort((a, b) => (b.helpful ?? 0) - (a.helpful ?? 0));
  if (serverReviewsError && $("product-tab-content")) { $("product-tab-content").innerHTML = productTab("reviews"); return; }
  const strip = $("review-photo-strip");
  if (strip) strip.innerHTML = reviewPhotoStrip(); /* L42: strip repaints with late reviews */
  const list = $("review-list");
  if (list) list.innerHTML = reviewList();
  const chips = $("review-chips");
  if (chips) chips.innerHTML = reviewChipsHTML();
  const pager = $("review-pager");
  if (pager) pager.innerHTML = reviewPagerHTML();
}

/* F2-21: Q&A for the PDP — GET /api/v1/products/:id/qa, plus the
   Loop 8 (J3) ask form (POST /products/:id/qa). Signed-in buyers
   get the form; logged-out buyers get a sign-in prompt, not a dead
   form. Answers are rendered as returned; an empty list or a failed
   fetch renders the honest empty state, never invented Q&A. There is
   no seller-answer endpoint, so an unanswered question honestly
   reads "Awaiting an answer from the seller." */
let qaInFlight = null;
let specsExpandedFor = null; /* L42: specs View-more survives repaint */
let qaShownCount = 10;
async function loadProductQA({ force = false } = {}) {
  const host = $("qa-list");
  if (!host || !item) return;
  const askHost = $("qa-ask");
  if (askHost) askHost.innerHTML = authedNow
    ? `<form class="suite-form qa-ask-form" data-form="qa-ask"><label>${t("Your question", "আপনার প্রশ্ন")}<textarea name="question" required maxlength="1000" rows="3" placeholder="${t("Ask the seller about this item…", "এই পণ্য সম্পর্কে বিক্রেতাকে জিজ্ঞেস করুন…")}"></textarea></label><p class="panel-note" role="alert" data-qa-error hidden></p><button class="solid" type="submit">${t("Ask a question", "প্রশ্ন করুন")}</button><p class="muted">${t("Questions are public. No seller-answer flow exists yet — until the seller can reply, your question shows as awaiting an answer.", "প্রশ্নগুলো সবার জন্য দৃশ্যমান। বিক্রেতার উত্তর দেওয়ার ব্যবস্থা এখনো চালু হয়নি — উত্তর না আসা পর্যন্ত আপনার প্রশ্ন উত্তরের অপেক্ষায় দেখাবে।")}</p></form>`
    : `<p class="muted">${t("Sign in to ask a question about this item.", "এই পণ্য সম্পর্কে প্রশ্ন করতে সাইন ইন করুন।")}</p><button type="button" class="solid" data-do="sign-in">${local("Sign in")}</button>`;
  const empty = `<p class="muted">${t("No questions yet.", "এখনো কোনো প্রশ্ন নেই।")}</p>`;
  const failed = `<p class="muted" role="alert">${t("Couldn't load questions — check your connection.", "প্রশ্ন লোড করা যায়নি — সংযোগ পরীক্ষা করুন।")}</p><div class="pdp-shortcuts">${button("Try again", "qa-retry", "", "solid")}</div>`;
  /* L38 FE-2 (F2-1): tab-open fired 2 identical QA GETs. Single-
     flight per product; each caller paints into its live host.
     Retry/ask force a fresh fetch; noRetry so a 500 fires x1. */
  const id = item.id;
  if (force || qaInFlight?.id !== id) {
    const promise = (async () => {
      try {
        const c = await loadCommerce();
        if (typeof c.api !== "function") return failed;
        const res = await withTimeout(c.api(`/api/v1/products/${encodeURIComponent(id)}/qa`, { noRetry: true }));
        const rowsRaw = res?.items ?? res?.questions ?? res?.qa ?? (Array.isArray(res) ? res : []);
        if (!rowsRaw.length) return empty;
        /* L42: newest first, capped with show-more (was unbounded oldest-first). */
        const rows = [...rowsRaw].sort((a, b) => String(b.created_at ?? b.at ?? "").localeCompare(String(a.created_at ?? a.at ?? "")));
        const shown = rows.slice(0, qaShownCount);
        return `<ul class="qa-list">${shown.map((q) => `<li><p><strong>Q:</strong> ${esc(q.question ?? q.q ?? "")}</p>${q.answer ?? q.a ? `<p><strong>A:</strong> ${esc(q.answer ?? q.a)}</p>` : `<p class="muted">${t("Awaiting an answer from the seller.", "বিক্রেতার উত্তরের অপেক্ষায় আছে।")}</p>`}</li>`).join("")}</ul>${rows.length > shown.length ? `<p class="muted"><small>${t(`Showing ${shown.length} of ${rows.length} questions, newest first.`, `${bnDigits(rows.length)}টি প্রশ্নের মধ্যে ${bnDigits(shown.length)}টি দেখানো হচ্ছে, নতুনগুলো আগে।`)}</small></p><div class="pdp-shortcuts"><button type="button" class="quiet" data-do="qa-more">${t("Show more questions", "আরও প্রশ্ন দেখুন")}</button></div>` : ""}`;
      } catch { return failed; }
    })().finally(() => { if (qaInFlight?.promise === promise) qaInFlight = null; });
    qaInFlight = { id, promise };
  }
  const html = await qaInFlight.promise;
  const liveHost = $("qa-list");
  if (liveHost && item?.id === id) liveHost.innerHTML = html;
}

function reviewList() {
  /* L24 W1 (W4-2): same loading guard as reviewHistogram — the list
     must not flash "No reviews match" while the fetch is in flight. */
  if (serverReviews === null) return `<p class="muted">${t("Loading reviews…", "রিভিউ লোড হচ্ছে…")}</p>`;
  let entries = allReviews().filter((x) => reviewFilter === "all" || x.stars === Number(reviewFilter));
  if (reviewKind === "photo") entries = entries.filter((x) => (x.photos?.length ?? 0) > 0);
  if (reviewKind === "text") entries = entries.filter((x) => String(x.copy ?? "").trim());
  if (reviewKeyword) entries = entries.filter((x) => String(x.copy ?? "").toLowerCase().includes(reviewKeyword));
  /* Council L1 P3: a zero-review PDP stacked two empty lines — the
     histogram above already says "No reviews yet", so the list adds
     nothing here. A filter that matches nothing on a reviewed PDP
     keeps the "no match" line. */
  if (!entries.length) return allReviews().length ? `<p class="muted">${t("No reviews match these filters.", "এই ফিল্টারে কোনো রিভিউ মেলেনি।")}</p>` : "";
  const reviewersGroup = avatarGroupHTML(allReviews().map((x) => ({ name: x.name, avatar_url: x.avatar_url })), reviewCountHonest());
  return (reviewersGroup ? `<div class="store-followers-row">${reviewersGroup}<small class="muted">${t(`${reviewCountHonest()} reviews`, `${bnDigits(reviewCountHonest())}টি রিভিউ`)}</small></div>` : "") + entries
    .map((entry) => {
      const text = String(entry.copy ?? "");
      const truncated = text.length > 220 && !expandedReviews.has(entry.id);
      return `<article class="review"><span class="stars" aria-label="${t(`${entry.stars} out of 5 stars`, `${bnDigits(entry.stars)} এর মধ্যে ৫ তারকা`)}">${"★".repeat(entry.stars)}${"☆".repeat(5 - entry.stars)}</span><strong>${esc(entry.title)}</strong>${entry.variant ? `<small class="muted review-variant">${local("Variant")}: ${esc(entry.variant)}</small>` : ""}<p>${esc(truncated ? text.slice(0, 220) + "…" : text)}${text.length > 220 ? ` <button type="button" class="quiet review-more-btn" data-do="review-more" data-value="${esc(entry.id)}">${truncated ? local("Read more") : local("Show less")}</button>` : ""}</p><small class="muted">${esc(entry.name)}${entry.date ? " · " + esc(entry.date) : ""}${entry.verified_purchase ? ` <span class="verified-badge">✓ ${local("Verified purchase")}</span>` : ""}</small>${entry.id ? `<div class="review-actions nk-btn-group nk-bg-icons" role="group" aria-label="${local("Review actions")}"><button type="button" class="quiet helpful-btn" data-do="helpful" data-value="${esc(entry.id)}" aria-pressed="${helpfulVoted.has(entry.id)}" aria-label="${t("Helpful", "সহায়ক")}"${helpfulVoted.has(entry.id) || helpfulInFlight.has(entry.id) ? " disabled" : ""}>${NK_ICO_THUMB}<span class="nk-bg-label">${t("Helpful", "সহায়ক")} (${displayNumber(entry.helpful ?? 0)})</span></button>${serverOwnReviewIds.has(entry.id) ? `<button type="button" class="quiet" data-do="review-edit" data-value="${esc(entry.id)}">${local("Edit")}</button>` : ""}<button type="button" class="quiet review-menu-btn" data-do="review-menu" data-value="${esc(entry.id)}" aria-label="${local("More actions for this review")}">…</button></div>` : ""}</article>`;
    })
    .join("");
}

function selectTab(which, scroll = false) {
  /* Council L1 F5: remember the pick — the next paint() re-renders
     the tab content from currentProductTab, it must not reset. */
  currentProductTab = which;
  $("product-tab-content").innerHTML = productTab(which);
  document
    .querySelectorAll(".section-tabs button")
    .forEach((b) =>
      b.setAttribute("aria-pressed", String(b.dataset.value === which)),
    );
  if (which === "reviews") {
    const f = $("review-filter");
    if (f) f.value = reviewFilter;
    const s = $("review-sort");
    if (s) s.value = reviewSort;
    /* F2-08: run the delivered-order check, then re-render the tab so
       the gated button enables when the buyer qualifies. */
    void checkReviewEligibility().then(() => {
      if (!$("review-list")) return;
      $("product-tab-content").innerHTML = productTab("reviews");
      const f2 = $("review-filter");
      if (f2) f2.value = reviewFilter;
      const s2 = $("review-sort");
      if (s2) s2.value = reviewSort;
    });
  }
  if (which === "qa") void loadProductQA();
  if (scroll) $("product-tabs").scrollIntoView({ block: "start" });
}
/* ---- PK-C search / listing / wholesale (Phase 2, Wave 2 slot 1) ----
   AliExpress behaviour is the spec (scan3 reports 05/16/23/29):
   - Search results: 3-control sort (Best Match / Orders / Price ↑↓),
     result-count line ("1–18 of N results", L9-K3 — the range end
     grows as infinite scroll loads more; the total is the API total),
     NO page numbers — infinite scroll; left
     filters from discovery.searchFilters() (Deals & discounts, Quality
     & trust, Brand radio list, attribute RADIO groups starting with
     "All", Price presets + Min/Max + OK); NO Category filter;
     active-filter chips (S-01) above the grid; SEO block below it.
   - Subcategory pages render as search-results pages (pre-filled
     search, black banner, sort, left filters, 4-col cards, infinite
     scroll). The black banner shows only while the sale is live and a
     discount exists (PK-0 guard); no end date is claimed (L4-C P3).
   - Department landings (departmentPage) are the calp-plus template:
     beige banner, circular tiles, brand row, no filters/sort.
   - Wholesale category pages (wholesaleCategoryPage) live at
     /w/wholesale-<slug>.html (PK-A's wholesaleUrl) and boot via the
     static file's replaceState into view=wholesale-cat&dept=<id>. */
const aeLabelFor = (deptId) =>
  aeMenuRows.find(([id]) => id === deptId)?.[1] ??
  departmentMap[deptId]?.name ??
  deptId;
const brandInitials = (brand) =>
  brand
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0])
    .join("")
    .toUpperCase() || "•";
/* 6-control sort toolbar (S-20, F2-10): Best Match / Orders / Price
   with an ↑↓ toggle, Discount, Newest, Rating. hrefFor(sort) returns the href
   for that sort (page reset). "new", "rating" and "discount" are backend sorts
   (sort_sql). */
function sortToolbar(state, hrefFor) {
  /* F100 L19: sort labels were hardcoded English, so the toolbar stayed
     English on the BN search page while every other label was Bengali.
     BN keys already exist in store-language.js (Best Match/Orders/Price/
     Discount/Newest/Rating); local() returns the key itself in EN, so
     English output is byte-identical. The Price toggle keeps its arrow
     outside the translated word (no "Price ↑" key exists). */
  /* D2-10: the arrow shows the CURRENT direction (low→high = ↑);
     it used to show the next action, reading as the current state.
     aria-current is omitted on inactive links. */
  const price =
    state.order === "low"
      ? ["high", `${local("Price")} ↑`]
      : state.order === "high"
        ? ["low", `${local("Price")} ↓`]
        : ["low", local("Price")];
  const item = (sort, labelText, active) =>
    `<a class="sort-link${active ? " active" : ""}" href="${esc(hrefFor(sort))}"${active ? ' aria-current="true"' : ""}>${labelText}</a>`;
  return `<div class="sort-toolbar" role="group" aria-label="${local("Sort results")}">${item("featured", local("Best Match"), state.order === "featured")}${item("best", local("Orders"), state.order === "best")}${item(price[0], price[1], state.order === "low" || state.order === "high")}${item("discount", local("Discount"), state.order === "discount")}${item("new", local("Newest"), state.order === "new")}${item("rating", local("Rating"), state.order === "rating")}</div>`;
}
/* L9-K3: result-count line — "1–18 of N results". The range end is
   the cards actually loaded (it grows as infinite scroll appends);
   the total is the API total (it only changes when the query or
   filters change, which re-renders the page). Numbers use a fresh
   Intl.NumberFormat per render so Bengali mode gets Bengali numerals
   even after a language toggle without a reload. */
const fmtCount = (n) =>
  new Intl.NumberFormat(storeLanguage() === "bn" ? "bn-BD" : "en-BD").format(n);
/* L37 FE-2 r2: a clamped/valid page>1 landing showed "1–5 of 275"
   for the last page's rows — the range now starts at the real
   offset (res.start), matching the home deals count. */
const resultCountText = (loaded, total, start = 0) =>
  total <= 1
    ? t(`${fmtCount(total)} result`, `${fmtCount(total)}টি ফলাফল`)
    : t(
        `${fmtCount(start + 1)}–${fmtCount(start + loaded)} of ${fmtCount(total)} results`,
        `${fmtCount(total)}টি ফলাফলের মধ্যে ${fmtCount(start + 1)}–${fmtCount(start + loaded)}`,
      );
const resultCountHTML = (loaded, total, start = 0) =>
  `<p class="muted result-count" id="result-count" role="status">${resultCountText(loaded, total, start)}</p>`;
/* L37 FE-2 r2 (FE-1 home parity): cap a long query echo at 48
   chars + ellipsis for headings/SEO copy; the full query stays
   in state and the search input. */
const cappedEcho = (text) =>
  text.length > 48 ? text.slice(0, 48).trimEnd() + "…" : text;
/* Loop 28 FE-2 round 2 (FE-1 leftover): the suite search empty state
   never rendered the invalid-param notice (market.js-only) — chips
   showed, but nothing explained WHY the view was empty. Render the
   shared discovery.js notice (brand/rating/sub/department, plus any
   invalid modifier riding along) as the empty card's note, replacing
   the generic line like market.js does. The notice HTML arrives
   pre-escaped from discovery.js, so it cannot go through empty()
   (which esc()s its note); the card markup mirrors empty() exactly.
   No notice → the unchanged generic empty state. */
/* Council L36 FE-2 r2: with results present, the suite search /
   wholesale pages never rendered the invalid-modifier notice (only
   the empty state did) — a typed min=-5 clamped silently to ৳0 with
   just a chip, unlike home's banner. Render the shared discovery.js
   notice above the grid in the same paint (deterministic validity,
   no late insert, CLS 0). L37 FE-2 r2: over-range page rides here
   too — home splits it into #page-notice, suite has no second
   host, and excluding it left page=999 clamped silently. */
function modifierNoticeHTML(state) {
  const html = invalidModifierNoticeHTML(state);
  return html
    ? `<p class="invalid-param-notice" id="invalid-param-notice" role="status">${html}</p>`
    : "";
}
/* Loop 39 FE-2 r2 (FE-1 F1-2 leftover): suite search zero-result
   did-you-mean, mirroring market.js — the correction is computed
   synchronously from the catalogue vocabulary (discovery.js
   didYouMean) so its 44px slot reserves in the same paint as the
   empty card (CLS 0; suite.css .did-you-mean), and it is only
   presented as a link once a real fetch proves the corrected query
   returns results (a taxonomy word can still match 0 products);
   a failed proof fills the slot with a spelling tip at the same
   height. Gibberish gets no correction and no slot — the honest
   empty state stands alone. The link is a clean suite search for
   the corrected term — keeping the filters that may have caused
   the zero would just re-zero it. Verdicts cache per query so a
   repaint (catalogue heal) paints the filled slot synchronously. */
const didYouMeanVerdicts = new Map();
const didYouMeanInner = (correction, verdict) =>
  verdict === true
    ? `${t("Did you mean", "আপনি কি বোঝাতে চেয়েছেন")} <a href="/commerce.html?view=search&q=${encodeURIComponent(correction)}">${esc(correction)}</a>?`
    : verdict === false
      ? t("Check the spelling, or try a shorter search.", "বানানটি দেখুন, অথবা ছোট করে খুঁজুন।")
      : "";
function didYouMeanSlotHTML(query) {
  if (!query) return "";
  const correction = didYouMean(query);
  if (!correction) return "";
  const verdict = didYouMeanVerdicts.get(query.toLowerCase());
  return `<p class="did-you-mean" data-did-you-mean="${esc(query)}" data-correction="${esc(correction)}">${didYouMeanInner(correction, verdict)}</p>`;
}
function verifyDidYouMean() {
  const slot = main.querySelector("[data-did-you-mean]");
  if (!slot) return;
  const query = slot.dataset.didYouMean;
  const correction = slot.dataset.correction;
  if (!query || !correction || didYouMeanVerdicts.has(query.toLowerCase())) return;
  fetchCatalogPage({ q: correction, per_page: 1 })
    .then((page) => {
      if (!page?.ok) return; /* API unreachable: no verdict, retry next paint */
      const ok = page.total > 0;
      didYouMeanVerdicts.set(query.toLowerCase(), ok);
      const live = main.querySelector("[data-did-you-mean]");
      if (!live || live.dataset.didYouMean !== query) return;
      live.innerHTML = didYouMeanInner(correction, ok);
    })
    .catch(() => { /* slot stays reserved-empty; empty state already honest */ });
}
function searchEmptyHTML(state, clearHref) {
  const cta = `<div class="pdp-shortcuts">${actionLink("Browse all products", "/")}${link("Clear filters", clearHref, "quiet")}</div>`;
  const notice = [invalidFilterNoticeHTML(state), invalidModifierNoticeHTML(state)]
    .filter(Boolean)
    .join(" ");
  const slot = didYouMeanSlotHTML(state.query);
  if (!notice && !slot) return empty("No results", "Try a different keyword or clear the filters.", cta);
  const note = notice
    ? `<p id="invalid-param-notice" role="status">${notice}</p>`
    : `<p>${esc(local("Try a different keyword or clear the filters."))}</p>`;
  return `<div class="surface empty-suite gate-card"><h2>${esc(local("No results"))}</h2>${note}${slot}${cta}</div>`;
}
/* SEO block below the grid ("Results for <Category>").
   F100 L27 W1 (L26-W4-1): was hardcoded English while the H1 above
   it is translated — route through t() like the H1 does. EN strings
   byte-identical; the subject stays as-is (query/department name),
   same as the H1. */
function seoResultsBlock(subject) {
  /* Council L1 (FX-FE, S-FE-5 H9): the subject is translated too —
     "deals" → "ডিল", "all products" → "সব পণ্য", department names via
     the dict; a query string falls back to itself (local() returns the
     key when there is no entry). */
  const subjectLabel = local(subject);
  return `<section class="seo-results"><h2>${t(`Results for ${esc(subjectLabel)}`, `“${esc(subjectLabel)}” এর ফলাফল`)}</h2><p>${t(`Browse ${esc(subjectLabel)} on Nook Market — compare prices, ratings and delivery options from sellers across Bangladesh. Prices include any sale discounts shown on the listing; delivery times vary by seller and city.`, `Nook Market-এ ${esc(subjectLabel)} দেখুন — বাংলাদেশের বিভিন্ন বিক্রেতার দাম, রেটিং ও ডেলিভারি অপশন তুলনা করুন। তালিকায় দেখানো ছাড়সহ দাম অন্তর্ভুক্ত; ডেলিভারির সময় বিক্রেতা ও শহরভেদে ভিন্ন হয়।`)}</p></section>`;
}
/* Black "Big Sale" banner (L4-C P3: no end date — there is no
   campaign end date, so none is claimed).
   Loop 25 R1: was hardcoded English — route through t() like the
   categories-page banner does. */
const saleBanner = () =>
  isSaleLive() && maxDiscount() > 0
    ? `<div class="bf-banner wholesale-banner"><strong>${t(`Big Sale — up to ${maxDiscount()}% off`, `বড় সেল — ${bnDigits(maxDiscount())}% পর্যন্ত ছাড়`)}</strong></div>`
    : "";
/* Infinite scroll (S-06) for search / wholesale-category / subcategory
   pages. The page function stashes its state in infiniteCtx; paint()
   calls bindInfiniteScroll() after rendering. The sentinel carries the
   next page and the total; each intersection fetches one more API page
   and appends richCards. */
let infiniteCtx = null;
/* L10 L1 P2-1: cleanup for the previous bind (paint() re-runs on every
   re-render, so a stale observer / scroll listener must not survive). */
let infiniteCleanup = null;
function bindInfiniteScroll() {
  infiniteCleanup?.();
  infiniteCleanup = null;
  const sentinel = $("infinite-sentinel");
  if (!sentinel || !infiniteCtx) return;
  const { state } = infiniteCtx;
  const grid = $("search-grid");
  let loading = false;
  /* D2-23: one jump to the bottom loaded ~5 pages at once — the
     sentinel stayed in view after each append and both the observer
     and the scroll fallback re-fired. After a load, disarm until
     the sentinel leaves the viewport or the shopper scrolls on. */
  let armed = true;
  /* One page-load shared by the observer and the scroll fallback:
     loads the next page, appends richCards, advances the sentinel,
     and tears the mechanism down on the last page / on error. */
  const loadNext = async () => {
    if (loading || !armed) return;
    const next = Number(sentinel.dataset.nextPage);
    const total = Number(sentinel.dataset.totalPages);
    if (next > total || !grid) {
      teardown();
      sentinel.textContent = t("You've seen all results.", "সব ফলাফল দেখানো হয়েছে।");
      return;
    }
    loading = true;
    /* F100 Loop 28 W1 (L27-W4-1): was hardcoded English in BN while
       the dict key already existed — home uses local() for the same
       string (market.js:617). */
    sentinel.textContent = local("Loading more…");
    try {
      const res = await findResultsRemote({ ...state, page: next }, storeFor);
      if (res.rows.length)
        grid.insertAdjacentHTML("beforeend", res.rows.map((entry) => richCard(entry)).join(""));
      /* L9-K3: the range end grows as more cards load; the total stays. */
      const countEl = $("result-count");
      if (countEl && infiniteCtx.total)
        countEl.textContent = resultCountText(grid.children.length, infiniteCtx.total, infiniteCtx.start ?? 0);
      sentinel.dataset.nextPage = String(next + 1);
      sentinel.dataset.totalPages = String(res.pages || total);
      if (next + 1 > (res.pages || total) || !res.rows.length) {
        teardown();
        sentinel.textContent = t("You've seen all results.", "সব ফলাফল দেখানো হয়েছে।");
      } else {
        armed = false;
        sentinel.textContent = t("Scroll to load more", "আরও দেখতে স্ক্রল করুন");
      }
    } catch {
      teardown();
      /* F100 Loop 28 W1: same sentinel, error state — was hardcoded
         English in BN too. */
      sentinel.textContent = t("Couldn't load more results.", "আরও ফলাফল লোড করা যায়নি।");
    } finally {
      loading = false;
    }
  };
  const observer = new IntersectionObserver(
    async (entries) => {
      if (!entries.some((e) => e.isIntersecting)) {
        armed = true;
        return;
      }
      await loadNext();
    },
    { rootMargin: "400px" },
  );
  observer.observe(sentinel);
  /* L10 L1 P2-1: scroll-position fallback. An instant jump to the
     page bottom (End key / scrollTo) can pass through the sentinel
     zone without any intersecting frame, so the observer never fires
     — the sentinel sits far above the footer with a ~5.5k px gap
     below it. If the sentinel has already scrolled past the viewport
     (its top is above the viewport bottom) or the user is near the
     document bottom, load the next page the same way. Guarded by the
     same `loading` flag as the observer path, so no double-fire. */
  const onScroll = () => {
    if (!document.body.contains(sentinel)) return;
    const top = sentinel.getBoundingClientRect().top;
    const nearBottom =
      window.scrollY + window.innerHeight >=
      document.documentElement.scrollHeight - 800;
    if (top < window.innerHeight || nearBottom) void loadNext();
  };
  const teardown = () => {
    observer.disconnect();
    window.removeEventListener("scroll", onScroll, { passive: true });
    if (infiniteCleanup === teardown) infiniteCleanup = null;
  };
  const onClick = () => { armed = true; void loadNext(); };
  sentinel.addEventListener("click", onClick);
  const teardownAll = () => {
    teardown();
    sentinel.removeEventListener("click", onClick);
  };
  infiniteCleanup = teardownAll;
  window.addEventListener("scroll", onScroll, { passive: true });
  /* The user may already be at the bottom when this binds (e.g. a
     re-paint after a jump) — check once up front. */
  onScroll();
}
/* L37 FE-2 r2: next page follows the page actually landed on —
   a clamped last page gets no sentinel (it used to offer page 2
   again and append duplicates), a valid page=2 continues at 3. */
const infiniteSentinel = (pages, currentPage = 1) =>
  pages > 1 && currentPage < pages
    ? `<div id="infinite-sentinel" data-next-page="${currentPage + 1}" data-total-pages="${pages}" role="status" aria-label="${t("Loading more results", "আরও ফলাফল লোড হচ্ছে")}"></div>`
    : "";
/* Loop 13 P3: /commerce.html?view=superdeals renders the SuperDeals
   listing (discount ≥ 25%, 18/page) instead of "Page not found".
   It is the search page with department=deals — the same listing the
   home SuperDeals rail "View all" points at (/?department=deals). */
async function superdealsPage() {
  /* L37 FE-2 r2 (FE-1 report-only): the bare department=deals
     params dropped ?page= entirely, so page=999/huge silently
     reset to 1–18 with no notice, unlike home deals. Carry the
     URL params through (department forced to deals) so the
     shared clamp + notice path in searchPage applies. */
  const params = new URLSearchParams(p);
  params.delete("view");
  params.set("department", "deals");
  return searchPage(params);
}
/* FX1 (D10-M5): the state the last-rendered search page scoped its
   results to — searchPage / wholesaleCategoryPage stash it here so the
   brand-facet post-pass below can run on the just-painted DOM. */
let lastFacetState = null;
/* FX1 (D10-M5): the commerce search page's Brand facet listed all 146
   brands regardless of the result set — FX2 fixed the home catalogue
   in market.js; discovery.js owns the facet HTML and is not my file,
   so this is the same DOM post-pass at the suite.js call site,
   adapted (not copied): it runs on the painted `.search-facets` form
   after paint(), counts brands over the full result set via the
   shared findResults() predicate, and prunes / recounts / re-ranks.
   Same caveat as FX2: the counts come from the client-side predicate,
   which can diverge slightly from the server's search — the brand
   SET is what matters, and a client-only extra match of another
   brand could in principle list a brand with 0 server results. */
let facetScopeSeq = 0;
async function scopeSearchBrandFacet() {
  const state = lastFacetState;
  const group = document.querySelector(".search-facets .facet-brand");
  if (!state || !group) return;
  const isScopedView =
    state.query ||
    state.category !== "all" ||
    state.sub ||
    state.brand ||
    state.seller ||
    state.rating ||
    state.deal ||
    state.freeship ||
    state.choice ||
    state.stock ||
    state.bulk ||
    state.min !== "" ||
    state.max !== "" ||
    Object.values(state.attrs ?? {}).some((values) => values.length);
  if (!isScopedView) return;
  /* D2-04: before the catalogue settles the facet shows whole-
     catalogue counts that lead to 0 results, then pops to scoped
     counts on the repaint. Hide it until settled; the repaint
     re-renders it scoped. */
  if (!isCatalogLoaded() || !products.length) {
    group.hidden = true;
    return;
  }
  /* findResults() paginates (18/page), so walk every page of the
     filtered set and count brands. Same predicate the grid uses on
     the client path (findResultsRemote runs deals/bulk/attrs through
     this same function).
     Council L1 F14 (FX-FE): brands merge case-insensitively (Fila +
     FILA become one option with the summed count, best casing kept —
     the variant with the most items, ties keep first-seen). */
  const counts = new Map();
  const addBrand = (brand) => {
    const key = brand.toLowerCase();
    const hit = counts.get(key);
    if (hit) {
      hit.count += 1;
      hit.casings.set(brand, (hit.casings.get(brand) ?? 0) + 1);
      hit.brand = [...hit.casings.entries()].sort(
        (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
      )[0][0];
    } else {
      counts.set(key, { brand, count: 1, casings: new Map([[brand, 1]]) });
    }
  };
  /* L42 FE-2 (P2): counts must equal applying the brand to the
     CURRENT scope. The client predicate is broader than the API
     grid (q=shoe ADIDAS client 5 vs API 3), so for API-expressible
     states count brands over the API result set with brand cleared
     (per_page=100 pages, deal = on-sale subset like the grid).
     Hydrated-only states (deals/bulk/attrs) ARE the client
     predicate in the grid, so client counts match there. API-empty
     but grid-nonempty = local fallback grid -> client counts. */
  const seq = ++facetScopeSeq;
  const hydratedOnly = state.category === "deals" || state.bulk || Object.values(state.attrs ?? {}).some((v) => v.length);
  let apiItems = null;
  if (!hydratedOnly) {
    try {
      const query = {
        ...(state.query ? { q: state.query } : {}),
        ...(state.category !== "all" ? { category: state.category } : {}),
        ...(state.sub ? { sub: state.sub } : {}),
        ...(state.seller ? { store: state.seller } : {}),
        ...(state.min !== "" ? { min_price: Math.max(0, Math.ceil(Number(state.min))) } : {}),
        ...(state.max !== "" ? { max_price: Math.max(0, Math.floor(Number(state.max))) } : {}),
        ...(state.rating && state.rating <= 5 ? { min_rating: state.rating } : {}),
        ...(state.choice ? { choice: "true" } : {}),
        ...(state.freeship ? { free_shipping: "true" } : {}),
        ...(state.stock ? { in_stock: "true" } : {}),
        page: 1, per_page: 100,
      };
      const firstPage = await fetchCatalogPage(query);
      if (seq !== facetScopeSeq || !group.isConnected) return;
      if (firstPage?.ok && firstPage.total > 0) {
        const rest = firstPage.total_pages > 1
          ? await Promise.all(Array.from({ length: firstPage.total_pages - 1 }, (_, i) => fetchCatalogPage({ ...query, page: i + 2 })))
          : [];
        if (seq !== facetScopeSeq || !group.isConnected) return;
        if (rest.every((pg) => pg?.ok)) {
          apiItems = [firstPage, ...rest].flatMap((pg) => pg.items ?? []);
          if (state.deal) apiItems = apiItems.filter((it) => it.discount > 0 && stockFor(it) > 0);
        }
      } else if (firstPage?.ok && firstPage.total === 0 && !state.brand) {
        apiItems = [];
      }
    } catch { apiItems = null; }
  }
  if (apiItems) {
    for (const item of apiItems) if (item?.brand) addBrand(item.brand);
  } else {
    const first = findResults(products, { ...state, brand: "", page: 1 }, storeFor);
    for (let page = 1; page <= first.pages; page++) {
      const res = page === 1 ? first : findResults(products, { ...state, brand: "", page }, storeFor);
      for (const item of res.rows) {
        if (!item?.brand) continue;
        addBrand(item.brand);
      }
    }
  }
  /* Council L1 F14 (FX-FE): "Nook Choice" is a programme, not a brand
     (it already has its own Deals & discounts facet), and "Generic" is
     the unbranded fallback value — neither belongs in the facet. A
     chosen programme brand stays visible (it is still a live filter),
     but never tops Popular. Mirrors market.js scopeBrandFacetToResults. */
  const PROGRAMME_BRANDS = new Set(["nook choice", "generic"]);
  const brandOf = (opt) => opt.querySelector("input")?.value ?? "";
  const selectedBrand = (state.brand ?? "").toLowerCase();
  let visible = 0;
  const seenKeys = new Set();
  for (const opt of [...group.querySelectorAll("[data-brand-option]")]) {
    const key = brandOf(opt).toLowerCase();
    const entry = counts.get(key);
    if (PROGRAMME_BRANDS.has(key) && key !== selectedBrand) {
      opt.remove();
      continue;
    }
    if (entry === undefined && key !== selectedBrand) {
      /* Remove, not hide: discovery.js's brand-search handler unhides
         by query match, which would resurrect scoped-out brands
         mid-search. A selected brand stays, honestly at (0), so it
         can still be unchecked. */
      opt.remove();
      continue;
    }
    if (seenKeys.has(key)) {
      /* Case-duplicate (Fila/FILA): the first option keeps the merged
         count + best casing; the rest go. */
      opt.remove();
      continue;
    }
    seenKeys.add(key);
    visible++;
    const textNode = [...opt.childNodes].find((node) => node.nodeType === Node.TEXT_NODE);
    if (textNode) textNode.textContent = ` ${entry?.brand ?? brandOf(opt)} (${displayNumber(entry?.count ?? 0)})`;
  }
  if (!visible) {
    /* No result carries a brand — the facet has nothing to offer. */
    group.hidden = true;
    return;
  }
  /* Re-rank Popular by result-set count (the discovery.js split was
     ranked on full-catalogue counts, so a 1-result brand could sit
     above a 40-result one). */
  const rest = group.querySelector("[data-brand-rest]");
  const moreBtn = group.querySelector("[data-brand-more]");
  const kept = [...group.querySelectorAll("[data-brand-option]")];
  kept.sort(
    (a, b) =>
      (counts.get(brandOf(b).toLowerCase())?.count ?? 0) -
        (counts.get(brandOf(a).toLowerCase())?.count ?? 0) ||
      brandOf(a).localeCompare(brandOf(b)),
  );
  /* A selected programme brand stays in the list but never tops
     Popular — it is a filter, not a brand (same rule as market.js). */
  const popular = kept
    .filter((opt) => !PROGRAMME_BRANDS.has(brandOf(opt).toLowerCase()))
    .slice(0, 8);
  const restOpts = kept.filter((opt) => !popular.includes(opt));
  for (const opt of popular) rest?.before(opt);
  for (const opt of restOpts) rest?.append(opt);
  if (rest && moreBtn) {
    const selected = state.brand
      ? kept.find((opt) => brandOf(opt).toLowerCase() === state.brand.toLowerCase())
      : null;
    /* A chosen brand must stay visible: if it now sits in the
       collapsed rest, the rest starts expanded (same rule as
       discovery.js, re-applied after the re-rank moved it). */
    const expand = selected ? restOpts.includes(selected) : false;
    if (!restOpts.length) {
      rest.hidden = true;
      moreBtn.hidden = true;
      moreBtn.dataset.showAll = t(
        `Show all ${displayNumber(visible)} brands`,
        `সব ${displayNumber(visible)} ব্র্যান্ড দেখুন`,
      );
      moreBtn.dataset.showLess = t("Show less", "কম দেখুন");
      moreBtn.textContent = moreBtn.dataset.showAll;
    } else {
      moreBtn.hidden = false;
      rest.hidden = !expand;
      rest.dataset.expanded = expand ? "1" : "";
      moreBtn.dataset.showAll = t(
        `Show all ${displayNumber(visible)} brands`,
        `সব ${displayNumber(visible)} ব্র্যান্ড দেখুন`,
      );
      moreBtn.dataset.showLess = t("Show less", "কম দেখুন");
      moreBtn.textContent = expand ? moreBtn.dataset.showLess : moreBtn.dataset.showAll;
      moreBtn.setAttribute("aria-expanded", String(expand));
    }
  }
}
async function searchPage(params = p) {
  const state = searchState(params);
  lastFacetState = state;
  const deptId = state.category === "all" ? "" : state.category;
  const requestedPage = state.page;
  const res = await findResultsRemote(state, storeFor);
  /* L37 FE-2 r2: mirror market.js — a valid page past the last
     (999 of 16) is clamped by the fetch; record it so the notice
     names it in this same paint. A "huge" page already carries
     its invalid entry (no number echoed), so it is not doubled. */
  if (requestedPage > (res?.pages ?? 1) && !(state.invalid ?? []).some((i) => i.key === "page"))
    state.invalid = [...(state.invalid ?? []), { key: "page", value: String(requestedPage), reason: "over-range", pages: res.pages }];
  /* D2-03 port: catalogue-load failure is NOT "No results" — an
     error+retry state, without filter/sort chrome implying an
     empty-but-working catalogue. */
  if (res?.ok === false || (!res?.rows?.length && catalogLoadError()))
    return crumb(state.category === "deals" ? "SuperDeals" : "Search results") +
      heading(state.category === "deals" ? "SuperDeals" : "Search results", "") +
      checkoutOfflineBannerHTML() +
      `<div data-catalog-error>${errorState("Couldn't load products", "Check your connection and try again — this is a loading problem, not an empty catalogue.", `<div class="pdp-shortcuts">${button("Try again", "catalog-retry", "", "solid")}${actionLink("Browse all products", "/")}</div>`)}</div>`;
  const subject = state.sub || cappedEcho(state.query) || (deptId ? departmentMap[deptId]?.name ?? deptId : "all products");
  const searchHref = (nextState) =>
    "/commerce.html?view=search&" + stateParams({ ...nextState, page: 1 }).toString();
  infiniteCtx = { state, total: res.total, start: res.start ?? 0 };
  return (
    /* Council L2 (S-FE-2): the SuperDeals commerce view used to read
       "Home › Search results" — it is a deals listing, not a search. */
    crumb(state.category === "deals" ? "SuperDeals" : "Search results") +
    (state.sub ? saleBanner() : "") +
    `<h1 class="search-title" style="overflow-wrap:anywhere;word-break:break-word">${state.query ? t(`Results for “${esc(cappedEcho(state.query))}”`, `“${esc(cappedEcho(state.query))}” এর ফলাফল`) : state.brand ? esc(state.brand) : state.sub ? esc(state.sub) : state.category === "deals" ? local("SuperDeals") : t("Search results", "অনুসন্ধানের ফলাফল")}</h1>` +
    checkoutOfflineBannerHTML() +
    /* L29 FE-2 (E8 P3): Filters/cards are h3 (discovery.js) — an
       sr-only h2 keeps heading order h1>h2>h3 without visual change. */
    `<h2 class="sr-only">${t("Filters and products", "ফিল্টার ও পণ্য")}</h2>` +
    `<div class="search-layout">${/* L24 W1 (W4-1): narrow-screen Filters toggle — the full facet
      stack used to render above the results on phones (first card at
      Y≈2011 @390), so it now hides behind this button (CSS) and the
      products start near the top. Desktop never sees it. */""}<button type="button" class="search-filters-toggle" data-do="toggle-filters" aria-expanded="false">${local("Filters")} <span aria-hidden="true">▾</span></button><div><form class="surface pad search-facets" data-facet-form novalidate>${searchFilters(state)}</form>${state.rating && res.rows.length === 0 && !(state.invalid ?? []).some((i) => i.key === "rating") ? `<p class="muted">${t("No rated products yet — the ★★★★ &amp; up rating filter has nothing to match.", "এখনো রেটিং পাওয়া পণ্য নেই — ★★★★ ও তার বেশি রেটিং ফিল্টারের সঙ্গে কিছু মিলছে না।")}</p>` : ""}</div><div>${filterChips(state, (next) => searchHref(next))}${res.rows.length ? `${modifierNoticeHTML(state)}${sortToolbar(state, (sort) => searchHref({ ...state, order: sort }))}${resultCountHTML(res.rows.length, res.total, res.start ?? 0)}<div class="suite-grid search-grid" id="search-grid">${res.rows.map((entry, i) => richCard(entry, i < 4)).join("")}</div>${infiniteSentinel(res.pages, state.page)}${seoResultsBlock(subject)}` : searchEmptyHTML(state, searchHref({ ...state, sub: "", brand: "", seller: "", rating: 0, min: "", max: "", deal: false, freeship: false, choice: false, stock: false, bulk: false, attrs: {}, invalid: [] }))}</div></div>`
  );
}
/* ---- PK-C department landing (calp-plus template, reports 18/23/
   25/26/27/28): beige banner with heading only, ALL subcategory tiles
   as circles (8 per row — never count-filtered: an empty catalogue
   must not hide a live tile), brand row of circular logos from
   aeBrands (a brand click applies the brand FILTER, S-29, not a
   keyword search), "More Ways to Shop" + black "For you" pill, 6-col
   grid. NO left filters, NO sort on landings. The Recommended / Shop
   By Brand tabs and the sort select lived here before PK-C; the tabs
   now live on the wholesale category page only. ---- */
/* L24 W1 (W4-3): sub-category circles used to be grey initial-letter
   discs on every department / wholesale-cat page. A circle now shows
   a real product photo from that sub-category when the hydrated
   catalogue has one (first product whose stored sub resolves to the
   tile's name); a sub with no product yet keeps the initial letter —
   the tile still links to its (honestly empty) search. */
function subThumbSrc(deptId, child) {
  const hit = products.find(
    (x) =>
      x.category === deptId &&
      (resolveSubName(deptId, x.sub) === child ||
        x.sub === resolveSubId(deptId, child)),
  );
  return hit ? image(hit) : "";
}
function subTileThumb(deptId, child, circleClass) {
  const src = subThumbSrc(deptId, child);
  if (src)
    return `<span class="${circleClass} tile-thumb-img" aria-hidden="true"><img src="${esc(src)}" alt="" width="144" height="144" loading="lazy" decoding="async"></span>`;
  /* L24 W1 (W4-3, fallback): a sub with no product yet keeps its
     initial, but on a warm tinted disc — a designed monogram, not
     the placeholder-grey disc the row used to be. */
  /* D2-22: BN tiles kept Latin letters over Bangla labels — the
     monogram comes from the localised label. */
  return `<span class="${circleClass} tile-thumb-empty" aria-hidden="true">${esc(local(child).trim()[0] ?? "•")}</span>`;
}
/* L24 W1 (W4-3): shoppable subs first — the taxonomy lists empty subs
   ahead of the populated ones (women: the 6 photo tiles sat at
   indices 24–33, past the first screen of a horizontal scroller),
   so a shopper only ever saw grey discs. Photo tiles lead, letter
   tiles follow; taxonomy order is kept inside each group. */
function orderedSubs(deptId, subs) {
  return [...subs].sort(
    (a, b) => (subThumbSrc(deptId, b) ? 1 : 0) - (subThumbSrc(deptId, a) ? 1 : 0),
  );
}
async function departmentPage() {
  const id = p.get("id") || "";
  const dept = departmentMap[id];
  if (!dept) return crumb("Department") + empty("Department not found", "Browse all departments.", actionLink("All categories", url("categories")));
  const aeLabel = aeLabelFor(id);
  /* Loop 18 F-2: the landing heading, tiles and "More Ways to Shop"
     stayed English in bn mode — translate the heading with
     departmentLabel() (taxonomy-indexed, like market.js), the tiles
     through the dictionary (prime's three subs are in it; unknown
     subs fall back to English), and the section heading + pill. */
  const deptLabel = departmentLabel(aeLabel, departments.findIndex(([rowId]) => rowId === id));
  const subs = departmentMap[id].children;
  const brands = aeBrands[id] ?? [];
  const perPage = 18;
  const pageReq = Math.max(1, Math.trunc(Number(p.get("page"))) || 1);
  /* M4: grid rows come from the API; an over-range page is re-fetched
     at the last page instead of rendering a false empty page. */
  let fetched = null;
  try { fetched = await fetchCatalogPage({ category: id, page: pageReq, per_page: perPage, sort: "featured" }); } catch { fetched = null; }
  if (fetched?.ok && fetched.items.length === 0 && fetched.total > 0 && pageReq > fetched.total_pages) {
    try { fetched = await fetchCatalogPage({ category: id, page: Math.max(1, fetched.total_pages), per_page: perPage, sort: "featured" }); } catch { /* keep the first result */ }
  }
  const total = fetched?.total ?? 0;
  const pages = Math.max(1, fetched?.total_pages ?? 1);
  const page = Math.min(pageReq, pages);
  const rows = fetched?.items ?? [];
  /* D2-06: all 31 subs rendered (25 letter discs) and pushed the
     first product below the fold. Once settled, only subs with
     products show, capped at 16 with a show-all toggle. */
  const subCounts = isCatalogLoaded() ? subResultCounts(products, storeFor) : null;
  const visibleSubs = orderedSubs(id, subCounts ? subs.filter((child) => (subCounts.get(`${id}|${child}`) ?? 0) > 0) : subs);
  const rangeStart = total ? (page - 1) * perPage + 1 : 0;
  const rangeEnd = (page - 1) * perPage + rows.length;
  return (
    crumb([categoryName({ category: id }), url("categories")], deptLabel) +
    `<section class="landing-banner"><h1>${esc(deptLabel)}</h1></section>` +
    (WHOLESALE_SHELL_DEPTS.has(id) || WHOLESALE_ORPHAN_DEPTS.includes(id) ? `<div class="pdp-shortcuts"><a class="quiet" href="${wholesaleCatUrl(id)}">${esc(t("Shop " + deptLabel + " wholesale", deptLabel + " পাইকারি কিনুন"))}</a></div>` : "") +
    (visibleSubs.length ? `<div class="landing-tiles" role="navigation" aria-label="${local("Subcategories")}">${visibleSubs.map((child, i) => { const tileLabel = local(child); return `<a class="landing-tile" href="${url("search", { department: id, sub: child })}"${i >= 16 ? ' hidden data-extra-sub="1"' : ""}>${subTileThumb(id, child, "tile-circle")}<span>${esc(tileLabel)}</span></a>`; }).join("")}</div>${visibleSubs.length > 16 ? `<div class="pdp-shortcuts"><button type="button" class="quiet" data-do="dept-subs-more">${t(`Show all ${visibleSubs.length} subcategories`, `সব ${bnDigits(visibleSubs.length)}টি উপবিভাগ দেখুন`)}</button></div>` : ""}` : "") +
    (brands.length ? `<div class="landing-brands" aria-label="${local("Shop by brand")}">${brands.map((b) => `<a class="brand-circle" href="${url("search", { department: id, brand: b })}" aria-label="${esc(b)}"><span aria-hidden="true">${esc(brandInitials(b))}</span></a>`).join("")}</div>` : "") +
    `<div class="more-ways"><h2>${esc(local("More Ways to Shop"))}</h2><span class="for-you-pill">${esc(local("For you"))}</span></div>` +
    (rows.length ? `<p class="muted result-count" role="status">${t(`${fmtCount(rangeStart)}–${fmtCount(rangeEnd)} of ${fmtCount(total)} results`, `${fmtCount(total)}টি ফলাফলের মধ্যে ${fmtCount(rangeStart)}–${fmtCount(rangeEnd)}`)}</p><div class="suite-grid landing-grid">${rows.map((entry) => richCard(entry)).join("")}</div>${pages > 1 ? `<nav class="pager" aria-label="${local("Department pages")}">${page > 1 ? `<a href="${url("department", { id, page: page - 1 })}"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg> ${t("Prev", "আগের")}</a>` : `<span aria-disabled="true"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg> ${t("Prev", "আগের")}</span>`}${Array.from({ length: pages }, (_, i) => `<a href="${url("department", { id, page: i + 1 })}"${page === i + 1 ? ' aria-current="page"' : ""}>${t(`${i + 1}`, bnDigits(i + 1))}</a>`).join("")}${page < pages ? `<a href="${url("department", { id, page: page + 1 })}">${t("Next", "পরের")} <svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></a>` : `<span aria-disabled="true">${t("Next", "পরের")} <svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></span>`}<span>${t(`Page ${page} of ${pages}`, `পৃষ্ঠা ${bnDigits(page)} / ${bnDigits(pages)}`)}</span></nav>` : ""}` : empty("No products in this department yet", "Browse another department.", actionLink("All categories", url("categories"))))
  );
}

/* ---- PK-C wholesale category page (report 29): /w/wholesale-<slug>.
   html, booted by the static file's replaceState into
   view=wholesale-cat&dept=<id>. Sticky 2nd nav row (the 25 AE top-level
   rows), black Big Sale banner, Recommended / Shop By Brand tabs
   that switch ONLY the horizontal row above the grid (client-side;
   grid/filters/sort unchanged), Recommended = subcategory tiles as a
   horizontal row with ‹ › scroll arrows (‹ disabled at start), Shop By
   Brand = one row of brand logo tiles, left filters + 3-control sort +
   4-col infinite grid + SEO block like the search page. ---- */
/* L40 FE-2 (E5): real <a href> category anchors — the wholesale
   view had none, so the 19 /w/ shells + wholesale-cat pages had 0
   anchor inbound (mega-menu rows are JS buttons in storefront.js).
   Same nav markup on the wholesale landing and category pages. */
/* L41 FE-2 (E5 P2+P3): only these depts have a /w/ shell file;
   every other dept's wholesale-cat canonical is the commerce path.
   Sort/facet/clear hrefs built on wholesaleUrl() for shell-less
   depts 404'd x60. Motorcycles has a shell but it is an empty
   noindex page — never linked like a live category. The 10
   sitemap wholesale-cat depts below had 0 anchor inbound; the nav
   (wholesale view + every wholesale-cat page), department pages
   and category cards now link them for real. */
const WHOLESALE_SHELL_DEPTS = new Set(["accessories", "appliances", "automotive", "baby", "beauty", "books", "business", "crafts", "footwear", "furniture", "gift", "grocery", "hair", "home", "luggage", "men", "office", "pets", "phones", "sports", "tech", "tools", "toys", "women"]);
const WHOLESALE_ORPHAN_DEPTS = ["girls", "boys", "computers", "lighting", "health", "garden", "security", "weddings", "food-service", "wholesale-packaging"];
const wholesaleCatUrl = (deptId) =>
  WHOLESALE_SHELL_DEPTS.has(deptId)
    ? wholesaleUrl(deptId, aeLabelFor(deptId))
    : `/commerce.html?view=wholesale-cat&dept=${encodeURIComponent(deptId)}`;
const wholesaleCatHref = (deptId, params) =>
  (WHOLESALE_SHELL_DEPTS.has(deptId) ? wholesaleUrl(deptId, aeLabelFor(deptId)) : "/commerce.html") +
  "?" + params.toString();
const wholesaleNavHTML = (here = "", hereDept = "") => {
  const rows = aeMenuRows
    .filter(([, rowLabel]) => rowLabel !== "Motorcycles & Powersports")
    .map(([rowId, rowLabel]) => [rowId, rowLabel, wholesaleUrl(rowId, rowLabel)]);
  for (const deptId of WHOLESALE_ORPHAN_DEPTS)
    rows.push([deptId, departmentMap[deptId]?.name ?? deptId, wholesaleCatUrl(deptId)]);
  return `<nav class="wholesale-nav" aria-label="${local("Wholesale categories")}">${rows.map(([rowId, rowLabel, href]) => `<a href="${href}"${href === here || rowId === hereDept ? ` aria-current="page" class="active"` : ""}>${esc(local(rowLabel))}</a>`).join("")}</nav>`;
};
async function wholesaleCategoryPage() {
  /* Council L3 (FX3-FE-A, E6 P1): the Loop 2 link contract is
     view=wholesale-category&category=<id> — accept `category` as an
     alias for the static-file contract's `dept`. */
  const deptId = p.get("dept") || p.get("category") || "";
  const dept = departmentMap[deptId];
  /* Council L5 (FX5-FE-A, E1-P3-8): a bare view=wholesale-category
     (no dept/category) was a dead end — "Wholesale category not
     found", 0 cards, no h1. Redirect to the wholesale landing, which
     lists every department. Same location.replace + return "" pattern
     accountPage uses for the ?tab=wishlist redirect. */
  if (!dept) { location.replace(url("wholesale")); return ""; }
  const aeLabel = aeLabelFor(deptId);
  const state = searchState(new URLSearchParams(location.search));
  state.category = deptId;
  state.sub = normalizeSubParam(deptId, p.get("sub"));
  lastFacetState = state;
  const requestedPage = state.page;
  const res = await findResultsRemote(state, storeFor);
  /* L37 FE-2 r2: same over-range record as searchPage. */
  if (requestedPage > (res?.pages ?? 1) && !(state.invalid ?? []).some((i) => i.key === "page"))
    state.invalid = [...(state.invalid ?? []), { key: "page", value: String(requestedPage), reason: "over-range", pages: res.pages }];
  const subs = departmentMap[deptId].children;
  const brands = aeBrands[deptId] ?? [];
  const tab = p.get("wtab") === "brands" ? "brands" : "recommended";
  const wsHref = (nextState) => {
    const params = stateParams({ ...nextState, page: 1 });
    params.set("view", "wholesale-cat");
    params.set("dept", deptId);
    return wholesaleCatHref(deptId, params);
  };
  /* Council L13 (FE-2, E1 P3): total was omitted here (searchPage
     passes it), so bindInfiniteScroll's count update no-oped and
     #result-count stayed "1–18 of 25" after appending to 25. */
  infiniteCtx = { state, total: res.total, start: res.start ?? 0 };
  const here = location.pathname;
  return (
    crumb(["Wholesale", url("wholesale")], aeLabel) +
    wholesaleNavHTML(here, deptId) +
    `<h1 class="search-title">${esc(local(aeLabel))}</h1>` +
    `<div class="wholesale-tabs-wrap"><div class="section-tabs wholesale-tabs" role="group"><button type="button" data-do="wholesale-tab" data-value="recommended" aria-pressed="${tab === "recommended"}" class="${tab === "recommended" ? "active" : ""}">${local("Recommended")}</button><button type="button" data-do="wholesale-tab" data-value="brands" aria-pressed="${tab === "brands"}" class="${tab === "brands" ? "active" : ""}">${local("Shop By Brand")}</button></div>` +
    `<div class="tile-row-wrap" id="wholesale-row-recommended"${tab === "brands" ? ` hidden` : ""}><button type="button" class="tile-arrow" data-do="tile-scroll" data-value="-1" aria-label="${local("Scroll subcategories left")}" disabled><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg></button><div class="tile-row" role="navigation" aria-label="${local("Subcategories")}">${orderedSubs(deptId, subs).map((child) => `<a class="tile-row-tile" href="${url("search", { department: deptId, sub: child })}">${subTileThumb(deptId, child, "tile-thumb")}<span>${esc(local(child))}</span></a>`).join("")}</div><button type="button" class="tile-arrow" data-do="tile-scroll" data-value="1" aria-label="${local("Scroll subcategories right")}"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button></div>` +
    `<div class="brand-row" id="wholesale-row-brands"${tab === "recommended" ? ` hidden` : ""}>${brands.length ? brands.map((b) => `<a class="brand-row-tile" href="${url("search", { department: deptId, brand: b })}" aria-label="${esc(b)}"><span class="brand-thumb" aria-hidden="true">${esc(brandInitials(b))}</span></a>`).join("") : `<p class="muted">${local("No brands for this category yet.")}</p>`}</div></div>` +
    `<div class="search-layout">${/* L24 W1 (W4-1): narrow-screen Filters toggle — same collapse as
      the search page (see above). */""}<button type="button" class="search-filters-toggle" data-do="toggle-filters" aria-expanded="false">${local("Filters")} <span aria-hidden="true">▾</span></button><form class="surface pad search-facets" data-facet-form novalidate>${searchFilters(state)}</form><div>${filterChips(state, (next) => wsHref(next))}${res.rows.length ? `${modifierNoticeHTML(state)}${sortToolbar(state, (sort) => wsHref({ ...state, order: sort }))}${resultCountHTML(res.rows.length, res.total, res.start ?? 0)}<div class="suite-grid search-grid" id="search-grid">${res.rows.map((entry, i) => richCard(entry, i < 4)).join("")}</div>${infiniteSentinel(res.pages, state.page)}${seoResultsBlock(aeLabel)}` : searchEmptyHTML(state, wsHref({ ...state, sub: "", brand: "", seller: "", rating: 0, min: "", max: "", deal: false, freeship: false, choice: false, stock: false, bulk: false, attrs: {}, invalid: [] }))}</div></div>`
  );
}
/* PK-E: Shop Radar expand state (module-local, not persisted). */
let radarExpanded = false;
/* ---- Loop 2 W3: wholesale bulk-grid pagination ----
   The "Products available in bulk" grid rendered all 725 products at
   once (~36,000px tall @1280, ~99,000px @390). It now shows the first
   40 with an honest count line and a "Show more" button that appends
   the next 40 in place (data is already loaded — no fetch); the
   category filter restarts at the first chunk. The Global shopping
   grid shares the same grid + filter handler, so it pages the same way. */
const BULK_PAGE_SIZE = 40;
let bulkShown = BULK_PAGE_SIZE;
function bulkFilteredList(category = "all") {
  return products.filter(
    (x) =>
      (view !== "global" || x.discount >= 20) &&
      (category === "all" || category === x.category),
  );
}
function bulkGridHTML(category = "all") {
  /* D2-15: before the catalogue lands this read "Showing 0 of 0
     products" over an empty grid — skeleton while pending. */
  if (!isCatalogLoaded() && !catalogLoadError())
    return `<p class="muted" role="status">${local("Loading products…")}</p><div class="suite-grid" aria-busy="true">${skeletonGridHTML(8)}</div>`;
  const list = bulkFilteredList(category);
  if (!list.length)
    return `<p class="muted">${local("No products in this category yet.")}</p>`;
  const shown = list.slice(0, bulkShown);
  const count = t(`Showing ${shown.length} of ${list.length} products`, `${bnDigits(list.length)}টি পণ্যের মধ্যে ${bnDigits(shown.length)}টি দেখানো হচ্ছে`);
  return `<p class="muted" role="status">${count}</p>${tiles(shown, view !== "global")}${list.length > bulkShown ? `<div class="pdp-shortcuts"><button type="button" class="quiet" data-do="bulk-more">${t(`Show more (${list.length - bulkShown} more)`, `আরও দেখুন (${bnDigits(list.length - bulkShown)}টি বাকি)`)}</button></div>` : ""}`;
}
function paintBulkGrid() {
  const grid = $("bulk-grid");
  if (grid) grid.innerHTML = bulkGridHTML($("bulk-filter")?.value || "all");
}
function wholesalePage(global = false) {
  /* Loop 2 W3: a fresh paint of the wholesale view restarts the bulk
     grid at the first 40 (see bulkGridHTML above). */
  bulkShown = BULK_PAGE_SIZE;
  if (global) {
    const list = products.filter((x) => x.discount >= 20);
    const name = "Global shopping";
    return (
      crumb(name) +
      `<section class="suite-banner"><div><h1>${local(name)}</h1><p>${t("Shop offers with international delivery options.", "আন্তর্জাতিক ডেলিভারি অপশনসহ অফার কিনুন।")}</p></div><div>${actionLink("View delivery options", url("protection"))} ${link("Browse suppliers", url("suppliers"), "quiet")}</div></section><div class="small-heading suite-block"><h2>${local("International offers")}</h2><label>${local("Category")} <select id="bulk-filter"><option value="all">${local("All categories")}</option>${[...new Set(list.map((x) => x.category))].map((id) => `<option value="${id}">${esc(local(departmentMap[id].name))}</option>`).join("")}</select></label></div><div id="bulk-grid">${bulkGridHTML("all")}</div>`
    );
  }
  /* PK-E (X-01/X-03/X-04/Y-18/Y-19/Y-20): the Business buyer surface,
     built to the live AliExpress evidence — hero, keyword search,
     Services menu, Shop Radar, benefits, Order it again, Top seller
     picks, Bulk saver hub, Picked for you. */
  const list = products;
  const tab = p.get("tab") === "radar" ? "radar" : "sourcing";
  const q = (p.get("q") || "").trim();
  /* Keyword search toggle (Loop 3 W2 — plain substring matching, not
     AI: on = names + descriptions, off = names only).
     The `ai` URL param is kept so existing links keep working. */
  const descOn = p.get("ai") !== "0";
  const services = [
    ["financial", "Financial services"],
    ["analysis", "Item analysis"],
    ["api", "Dropshipping API"],
    ["rfq", "RFQ for product sourcing"],
    ["tips", "Tips for starting your business"],
  ];
  /* X-01: example prompts rotate by day. */
  const prompts = ["Wireless earbuds under ৳1,000", "Bulk cotton t-shirts", "Phone cases for resale", "Kitchen gadgets in bulk", "LED strip lights wholesale"];
  const dayIdx = Math.floor(Date.now() / 864e5) % prompts.length;
  const shownPrompts = [0, 1, 2].map((i) => prompts[(dayIdx + i) % prompts.length]);
  /* X-01: real search — names only when the toggle is off, names +
     descriptions when on. Plain keyword matching, not AI: the toggle
     changes what is matched, and the results say so. */
  let searchResults = null;
  if (q) {
    const ql = q.toLowerCase();
    searchResults = products.filter((x) => x.name.toLowerCase().includes(ql) || (descOn && (x.description ?? "").toLowerCase().includes(ql))).slice(0, 18);
  }
  /* X-04 "Order it again": the buyer's own past orders first. */
  const orderedIds = [];
  for (const o of serverOrders ?? []) for (const it of (serverOrderDetails[o.id]?.items ?? [])) if (it.product_id && !orderedIds.includes(it.product_id)) orderedIds.push(it.product_id);
  const orderedAgain = orderedIds.map((id) => byId.get(id)).filter(Boolean).slice(0, 5);
  const recent = read("recent", []).map((id) => byId.get(id)).filter(Boolean);
  const orderAgainList = orderedAgain.length ? orderedAgain : recent.slice(0, 5);
  const orderAgainLabel = orderedAgain.length ? t("From your past orders", "আপনার আগের অর্ডার থেকে") : t("Based on products you viewed", "আপনি যে পণ্যগুলো দেখেছেন তার ভিত্তিতে");
  /* X-03: top stores by real items sold — no invented "peers bought". */
  const storeSoldAll = stores.map((s) => ({ store: s, sold: products.filter((x) => storeFor(x).id === s.id).reduce((a, x) => a + salesFor(x), 0) })).sort((a, b) => b.sold - a.sold);
  const bulkSavers = products.filter((x) => bulkUnitPrice(x, 20) < x.price).slice(0, 8);
  /* X-04 Picked for you: recently viewed first, then top sellers. */
  const picked = [...recent, ...topSellersInAll()].filter((x, i, arr) => arr.indexOf(x) === i).slice(0, 18);
  const pickedLabel = recent.length ? t("Based on products you viewed", "আপনি যে পণ্যগুলো দেখেছেন তার ভিত্তিতে") : t("Popular right now", "এখন জনপ্রিয়");
  /* Y-19 Shop Radar: TOP store logos + featured store card. */
  const radarLogos = radarExpanded ? stores : storeSoldAll.slice(0, 7).map((s) => s.store);
  const featured = storeSoldAll[0];
  const featuredItems = featured ? products.filter((x) => storeFor(x).id === featured.store.id).sort((a, b) => salesFor(b) - salesFor(a)).slice(0, 5) : [];
  const featuredCount = featured ? products.filter((x) => storeFor(x).id === featured.store.id).length : 0;
  /* Loop 2 W3: the fest banner was text-only on a black slab (no
     visual at all). It now shows real top-discounted products as
     thumbnails beside the copy, in the site's own black-banner language
     — no fake dates, no invented event. Local images are preferred so
     the visual renders everywhere; remote-image products fill in. */
  const heroShots = [...products].filter((x) => x.discount >= 20).sort((a, b) => (b.discount - a.discount) || (salesFor(b) - salesFor(a)));
  const heroLocal = heroShots.filter((x) => String(image(x) ?? "").startsWith("/")).slice(0, 4);
  const heroPicks = (heroLocal.length ? heroLocal : heroShots.slice(0, 4));
  return (
    crumb("Wholesale marketplace") +
    wholesaleNavHTML() +
    `<div class="biz-bar"><span class="biz-bar-title">${t("Nook Business", "নুক বিজনেস")}</span><details class="biz-services"><summary>${local("Services")}</summary><ul>${services.map(([key, label]) => `<li><button type="button" class="quiet" data-do="biz-service" data-value="${key}">${local(label)}</button></li>`).join("")}</ul></details>${link(local("Suppliers"), url("suppliers"), "quiet biz-bar-pill")}${link(local("Request a quote"), url("rfq"), "quiet biz-bar-pill")}</div>` +
    `<section class="biz-hero" style="display:flex;align-items:center;gap:20px;flex-wrap:wrap;justify-content:space-between"><div><h1 class="biz-hero-title">${local("Wholesale marketplace")}</h1><p class="biz-hero-kicker">${local("WHOLESALE FEST")}</p><p class="biz-hero-off">${t("Bulk pricing from 20+ units — volume discounts by quote", "২০+ ইউনিট থেকে বাল্ক মূল্য — পরিমাণভিত্তিক ছাড় দরপত্রে")}</p><a href="#bulk-grid" style="display:inline-block;margin-top:12px;color:#fff;border:1px solid #fff;border-radius:999px;padding:8px 14px;font-weight:800;text-decoration:none">${t("Shop bulk deals", "বাল্ক ডিল দেখুন")}</a></div>${heroPicks.length ? `<div style="display:flex;gap:8px">${heroPicks.map((x) => `<a href="${url("product", { id: x.id, mode: "bulk" })}" title="${esc(x.name)}" style="display:block">${productImage(x, x.name, 'loading="lazy" style="width:72px;height:72px;object-fit:cover;border-radius:8px;border:2px solid rgba(255,255,255,.35);display:block"')}</a>`).join("")}</div>` : ""}</section>` +
    `<form class="suite-form biz-search" data-form="wholesale-search"><label class="sr-only" for="biz-q">${local("Search products")}</label><input id="biz-q" type="search" name="q" value="${esc(q)}" placeholder="${local("Search products")}" maxlength="120"><label class="facet-check biz-ai"><input type="checkbox" name="ai" ${descOn ? "checked" : ""}> ${local("Search descriptions too")}</label><button type="button" class="quiet" data-do="biz-image-search" aria-label="${local("Search by image")}">${ico("magnifying-glass")}</button><button class="solid" type="submit">${local("Search")}</button></form><p class="muted biz-prompts">${t("Try:", "চেষ্টা করুন:")} ${shownPrompts.map((pr) => `<a href="${url("wholesale", { q: pr, ai: "1" })}">${esc(local(pr))}</a>`).join(" · ")}</p>` +
    (searchResults ? `<section class="suite-block"><div class="small-heading"><h2 class="wholesale-q-title">${t(`Results for “${esc(q.length > 48 ? q.slice(0, 48) + "…" : q)}”`, `“${esc(q.length > 48 ? q.slice(0, 48) + "…" : q)}” এর ফলাফল`)}</h2><span class="muted">${t(`${searchResults.length} found`, `${bnDigits(searchResults.length)}টি পাওয়া গেছে`)} · ${descOn ? t("Keyword search — names and descriptions", "কীওয়ার্ড খোঁজ — নাম ও বিবরণ") : t("Keyword search — names only", "কীওয়ার্ড খোঁজ — শুধু নাম")}</span></div>${searchResults.length ? tiles(searchResults, true) : `<p class="muted">${t("No products match — try different words.", "কোনো পণ্য মেলেনি — অন্য শব্দ চেষ্টা করুন।")}</p>`}</section>` : "") +
    `<div class="orders-tabs biz-tabs"><a href="${url("wholesale")}" class="${tab === "sourcing" ? "active" : ""}" ${tab === "sourcing" ? 'aria-current="page"' : ""}>${local("Sourcing")}</a><a href="${url("wholesale", { tab: "radar" })}" class="${tab === "radar" ? "active" : ""}" ${tab === "radar" ? 'aria-current="page"' : ""}>${local("Shop Radar")}</a></div>` +
    (tab === "radar"
      ? `<section class="surface pad suite-block"><div class="small-heading"><h2>${local("Top stores")}</h2></div><div class="radar-logos">${radarLogos.map((s) => `<a class="radar-logo" href="${url("store", { id: s.id })}" title="${esc(s.name)}">${storeAvatarHTML(s)}<small>${esc(s.name)}</small></a>`).join("")}${radarExpanded ? "" : `<button type="button" class="quiet radar-more" data-do="biz-radar-more" aria-label="${local("Show more top stores")}"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button>`}</div>${featured ? `<article class="radar-featured"><div class="small-heading"><h2>${link(featured.store.name, url("store", { id: featured.store.id }))}</h2><span class="muted">${soldLabel(featured.sold)} · ${itemsLabel(featuredCount)}</span></div><div class="suite-grid">${featuredItems.map((x) => richCard(x)).join("")}</div></article>` : ""}</section>`
      : `<section class="suite-block"><div class="small-heading"><h2>${local("Business benefits")}</h2></div><p class="muted">${t("Bulk pricing, quotes, samples and Buyer Protection — for verified business buyers.", "বাল্ক মূল্য, দরপত্র, নমুনা ও ক্রেতা সুরক্ষা — যাচাইকৃত ব্যবসায়িক ক্রেতাদের জন্য।")}</p><div class="pdp-shortcuts">${button("Verify identity to access benefits", "biz-verify", "")}</div><p class="muted"><small>${t("Identity verification isn't open in Nook yet — business registration, bulk pricing tiers and tax exemption need backend support first.", "নুকে পরিচয় যাচাই এখনো চালু হয়নি — ব্যবসায়িক নিবন্ধন, বাল্ক মূল্যের স্তর ও কর ছাড়ের জন্য প্রথমে ব্যাকএন্ড সহায়তা দরকার।")}</small></p></section>
      <section class="suite-block"><div class="small-heading"><h2>${local("Order it again")}</h2><span class="muted">${orderAgainLabel}</span></div>${orderAgainList.length ? tiles(orderAgainList, true) : `<p class="muted">${t("Nothing to reorder yet — your past orders and viewed products will appear here.", "এখনো আবার অর্ডার করার কিছু নেই — আপনার আগের অর্ডার ও দেখা পণ্য এখানে আসবে।")}</p>`}</section>
      <section class="suite-block"><div class="small-heading"><h2>${local("Top seller picks")}</h2><span class="muted">${local("Top stores by items sold")}</span></div><div class="supplier-grid">${storeSoldAll.slice(0, 3).map(({ store, sold }) => { const top = products.filter((x) => storeFor(x).id === store.id).sort((a, b) => salesFor(b) - salesFor(a))[0]; return `<article class="surface pad"><h2>${link(store.name, url("store", { id: store.id }))}</h2><p class="muted">${soldLabel(sold)}</p>${top ? `<p>${link(top.name, url("product", { id: top.id }))} — ${soldLabel(salesFor(top))}</p>` : ""}</article>`; }).join("")}</div></section>
      <section class="suite-block"><div class="small-heading"><h2>${local("Bulk saver hub")}</h2><span class="muted">${t("20+ units — per-unit prices for bulk orders", "২০+ ইউনিট — বাল্ক অর্ডারের প্রতি ইউনিটের দাম")}</span></div>${bulkSavers.length ? tiles(bulkSavers, true) : `<p class="muted">${t("No bulk savings right now.", "এখন কোনো বাল্ক সাশ্রয় নেই।")}</p>`}</section>
      <section class="suite-block"><div class="small-heading"><h2>${local("Picked for you")}</h2><span class="muted">${pickedLabel}</span></div>${tiles(picked, true)}</section>`) +
    `<div class="small-heading suite-block"><h2>${local("Products available in bulk")}</h2><label>${local("Category")} <select id="bulk-filter"><option value="all">${local("All categories")}</option>${[...new Set(list.map((x) => x.category))].map((id) => `<option value="${id}">${esc(local(departmentMap[id].name))}</option>`).join("")}</select></label></div><div id="bulk-grid">${bulkGridHTML("all")}</div>` +
    `<p class="muted biz-footer">${t("Nook Business — wholesale buying for registered businesses. Per-unit prices shown are the listed price at 20+ units (or a real bundle price when one applies); volume discounts are by quote.", "নুক বিজনেস — নিবন্ধিত ব্যবসার জন্য পাইকারি কেনাকাটা। দেখানো প্রতি-ইউনিটের দাম ২০+ ইউনিটের তালিকাভুক্ত দাম (বা প্রযোজ্য হলে আসল বান্ডেল দাম); পরিমাণভিত্তিক ছাড় দরপত্রে।")}</p>`
  );
}

function samplesPage() {
  /* D2-15: was the first 12 catalogue rows (arbitrary) with bulk
     MOQ labels — top sellers as sample cards, skeleton while the
     catalogue loads. */
  const pending = !isCatalogLoaded() && !catalogLoadError();
  return (
    crumb("Sample center") +
    heading(
      "Sample center",
      "Explore products you can request before placing a bulk order.",
      actionLink("My sample requests", url("rfq", { kind: "samples" })),
    ) +
    (pending
      ? `<div class="suite-grid" aria-busy="true">${skeletonGridHTML(8)}</div>`
      : tiles(topSellersInAll().slice(0, 12), true, false, true))
  );
}
function tradePage() {
  return (
    crumb("Trade services") +
    heading("Trade services", "Review the steps from sourcing to delivery.") +
    `<div class="supplier-grid">${[
      [
        "Source & negotiate",
        "Find a supplier, compare volume pricing, and record your requirements.",
        url("suppliers"),
        "Find suppliers",
      ],
      [
        "Samples & inspection",
        "Review a product sample and draft packaging or inspection requirements.",
        url("samples"),
        "Browse samples",
      ],
      [
        "Logistics & protection",
        "Review example shipping, returns, and payment protection terms.",
        url("protection"),
        "Read policies",
      ],
    ]
      .map(
        ([title, copy, path, cta]) =>
          `<section class="surface pad"><h2>${esc(local(title))}</h2><p class="muted">${esc(local(copy))}</p><div class="pdp-shortcuts">${actionLink(cta, path)}</div></section>`,
      )
      .join("")}</div>`
  );
}
/* F100-L11 W1: the API carries no city/focus/since/reply for any store
   (all NULL — see normalizeApiStore in suite-data.js: since is null,
   reply/city/focus are ""), so the directory rendered the literal word
   "null" on cards (raw ${store.since} interpolation) and blank cells in
   the compare table (esc(null) is ""). A missing fact renders as "—"
   — never "null", never invented. The "—" is language-neutral, so no
   dictionary key is needed. */
const storeFact = (value) => {
  const text = String(value ?? "").trim();
  /* Council L5 (S-FE-2, E6-P2-2/P3-2): known values localize
     (Dhaka → ঢাকা, Women's Fashion → নারীদের ফ্যাশন); unknown
     values fall back to themselves via local().
     Council L6 (S-FE-2, E6-P3): a bare year ("2026") has no dict
     key, so local() fell back to Latin digits while the store page
     shows ২০২৬ — localize digit-only values digit-for-digit (no
     grouping: a year is not a quantity). */
  if (/^\d+$/.test(text)) return esc(t(text, bnDigits(text)));
  return text ? esc(local(text)) : "—";
};
/* The focus · city line: both are empty for every API store, so an
   unconditional line renders a lone " · ". Omit it when empty. */
const supplierMetaLine = (store) => {
  const meta = [store.focus ? local(store.focus) : "", store.city ? local(cityOnly(store.city)) : ""]
    .filter((v) => String(v ?? "").trim())
    .map((v) => esc(v))
    .join(" · ");
  return meta ? `<p>${meta}</p>` : "";
};
/* Council L3 (S-FE-2): city-only for the directory — the API `city`
   field still holds the full street address ("House 3, Road 3,
   Gulshan, Dhaka, Bangladesh"). Copied verbatim from storefront.js
   cityOnly (FE-3's file) — do not import across; keep the copy in
   sync if the country list changes. */
const KNOWN_COUNTRIES = new Set([
  "bangladesh",
  "india",
  "pakistan",
  "nepal",
  "bhutan",
  "sri lanka",
  "myanmar",
]);
function cityOnly(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const parts = raw.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length <= 1) return raw;
  if (KNOWN_COUNTRIES.has(parts[parts.length - 1].toLowerCase())) parts.pop();
  return parts.length ? parts[parts.length - 1] : raw;
}
/* Council L6 (S-FE-2, E2-P3): the saved address line often already
   ends with the city ("…Dhanmondi, Dhaka") — appending the city again
   reads "Dhaka, Dhaka" (BN: "Dhaka, ঢাকা"). Append ", city" only when
   neither the Latin nor the Bangla form of the city already appears
   in the address. Returns "" when there is nothing to append. */
function deliverToCity(address, city) {
  const cityName = cityOnly(city ?? "");
  if (!cityName) return "";
  const hay = String(address ?? "").toLowerCase();
  if (!hay) return `, ${esc(local(cityName))}`;
  const forms = [...new Set([cityName.toLowerCase(), local(cityName).toLowerCase()])].filter(Boolean);
  if (forms.some((f) => hay.includes(f))) return "";
  return `, ${esc(local(cityName))}`;
}
/* Council L7 (S-FE-2, E2-P2-1 + E3-P2-3): one deduped address line
   for EVERY saved-address render (checkout dropdown, addresses tab).
   The stored row is address_line="House 1, Road 2, Dhanmondi, Dhaka"
   + city="Dhaka" + state="Dhaka" — rendering street + city + state
   naively triples the city ("…Dhaka, Dhaka, Dhaka 1212"). Each
   comma-separated segment is kept once (Latin and Bangla forms count
   as the same segment), city/state go through local() so BN reads
   ঢাকা, street stays as the buyer typed it, postal code follows the
   last segment with a space and stays in Latin digits in both
   languages ("Dhaka 1212" / "ঢাকা 1212"). */
function formatSavedAddress(a) {
  const seen = new Set();
  const parts = [];
  const addSegment = (seg, localize) => {
    const raw = String(seg ?? "").trim();
    if (!raw) return;
    const key = raw.toLowerCase();
    const alt = local(raw).toLowerCase();
    const display = localize ? local(raw) : raw;
    if (seen.has(key) || seen.has(alt)) {
      /* Already present — the street usually ends with the city
         ("…Dhanmondi, Dhaka"). If this occurrence is a localizable
         city/state field, upgrade the stored segment to its localized
         form, so BN reads ঢাকা instead of the street's Latin "Dhaka". */
      if (localize) {
        const idx = parts.findIndex((p) => p.toLowerCase() === key || p.toLowerCase() === alt);
        if (idx >= 0) parts[idx] = display;
      }
      return;
    }
    seen.add(key);
    seen.add(alt);
    parts.push(display);
  };
  const addField = (value, localize) =>
    String(value ?? "").split(",").map((s) => s.trim()).filter(Boolean).forEach((s) => addSegment(s, localize));
  addField(a?.address_line, false);
  addField(a?.address_line_2, false);
  addField(a?.city, true);
  addField(a?.state, true);
  let text = parts.join(", ");
  const postal = String(a?.postal_code ?? "").trim();
  if (postal) text += ` ${postal}`;
  return text;
}
/* Council L7 (S-FE-2, E2-P2-1): the saved-address label is a
   conventional word the buyer picked ("Home"), not free prose — an
   exact match localizes in BN (বাড়ি/অফিস/কর্মস্থল/অন্যান্য), anything
   else stays exactly as typed. */
function addressLabelWord(label) {
  const key = String(label ?? "").trim().toLowerCase();
  if (key === "home") return t("Home", "বাড়ি");
  if (key === "office") return t("Office", "অফিস");
  if (key === "work") return t("Work", "কর্মস্থল");
  if (key === "other") return t("Other", "অন্যান্য");
  return label ?? "Address";
}
function savedAddressOptionLabel(a) {
  return `${addressLabelWord(a?.label ?? "Address")} — ${a?.recipient ?? ""}, ${formatSavedAddress(a)}`;
}
function suppliersPage() {
  const query = (p.get("q") || "").slice(0, 120);
  const city = p.get("city") || "";
  /* Council L3 (S-FE-2): the directory listed all 13 stores, 12
     with 0 products — a shopper clicking any of them landed on an
     empty storefront. List only stores with products (the list
     endpoint carries product_count; demo-store 725, all others 0),
     and show the city only, never the full street address. */
  const listedStores = stores
    .filter((store) => (store.product_count ?? 0) > 0)
    .map((store) => ({ ...store, city: cityOnly(store.city) }));
  const cities = [...new Set(listedStores.map((store) => store.city).filter(Boolean))];
  const entries = listedStores.filter((store) =>
    (!cities.includes(city) || store.city === city) &&
    /* Council L5 (FX5-FE-A, E8-P2-1): the directory filter matched
       only display fields [name, focus, city] — the demo scrub
       renamed "Demo Store" to "Store" on the card, so "demo" matched
       nothing. Also match the machine id/slug (demo-store), so the
       obvious query for the only supplier finds it. Null-safe: a
       store row may carry no focus/slug. */
    [store.name, store.focus, store.city, store.id, store.slug].some((value) => (value ?? "").toLowerCase().includes(query.trim().toLowerCase())),
  );
  const compareUrl = url("suppliers", { compare: "1" });
  const comparedStores = listedStores.filter((store) => selectedSuppliers.has(store.id));
  const selection = comparedStores.length ? comparedStores : listedStores.slice(0, 3);
  const inCompare = p.get("compare") === "1";
  /* Council L5 (FX5-FE-A, E8-P3-5): while the boot catalogue hasn't
     loaded, `stores` is still empty and the page painted the
     honest-looking "0 suppliers" + empty state for ~3–11s. Show a
     loading state instead — boot re-paints once the catalogue lands.
     A failed load with nothing listed shows the honest error copy
     (same pattern as moreToLoveSectionHTML), never the false empty
     state. */
  const catalogPending = !isCatalogLoaded() && !catalogLoadError();
  const catalogFailed = !!catalogLoadError() && !entries.length;
  const supplierCompare = inCompare ? `<section class="surface pad supplier-comparison">
    <div class="small-heading"><h2>${esc(local("Compare suppliers"))}</h2>${link("Back to directory", url("suppliers"), "quiet")}</div>
    <div class="table-wrap"><table class="commerce-table"><thead><tr><th scope="col">${esc(local("Supplier"))}</th>
    ${selection.map((store) => `<th scope="col">${link(store.name, url("store", { id: store.id }))}</th>`).join("")}</tr></thead>
    <tbody>${[
      /* Council L1 (S-BE-4 handoff, FX-FE): NO "Example response
         time" row — no source exists anywhere; never invent one. */
      ["Specialty", (store) => storeFact(store.focus)],
      ["Location", (store) => storeFact(store.city)],
      ["In business since", (store) => storeFact(store.since)],
      ["Products in Nook", (store) => products.filter((product) => storeFor(product).id === store.id).length],
      ["Sourcing", (store) => link("Request a quote", url("rfq", { supplier: store.id }), "quiet")],
    ].map(([title, cell]) => `<tr><th scope="row">${esc(local(title))}</th>${selection.map((store) => `<td>${cell(store)}</td>`).join("")}</tr>`).join("")}
    </tbody></table></div></section>` : "";
  return (
    crumb("Suppliers") +
    heading(
      "Supplier directory",
      "Browse stores with products.",
      `<div class="pdp-shortcuts">${link(local("Compare suppliers") + (selectedSuppliers.size ? " (" + displayNumber(selectedSuppliers.size) + ")" : ""), compareUrl, "quiet")}${actionLink("Request a quote", url("rfq"))}</div>`,
    ) + supplierCompare +
    `<form class="surface pad seller-filters" role="search" action="/commerce.html">
      <input type="hidden" name="view" value="suppliers"><label>${esc(local("Search suppliers"))}<input type="search" name="q" value="${esc(query)}" placeholder="${esc(local("Company, specialty or city"))}" maxlength="120"></label>
      ${cities.length > 1 ? `<label>${esc(local("Location"))}<select name="city"><option value="">${esc(local("All locations"))}</option>${cities.map((name) => `<option value="${esc(name)}" ${name === city ? "selected" : ""}>${esc(local(name))}</option>`).join("")}</select></label>` : ""}
      <button class="solid">${esc(local("Find suppliers"))}</button>${link("Clear", url("suppliers"), "quiet")}
    </form><div class="small-heading suite-block"><h2>${catalogPending ? esc(local("Loading suppliers…")) : entries.length === 1 ? t("1 supplier", "১ জন সরবরাহকারী") : t(entries.length + " suppliers", displayNumber(entries.length) + " জন সরবরাহকারী")}</h2></div>` +
    (catalogPending
      ? `<div class="supplier-grid" aria-busy="true">${skeletonGridHTML(3)}</div>`
      : entries.length
      ? `<div class="supplier-grid">${entries.map((store) => `<article class="surface supplier-card">${storeAvatarHTML(store)}<h2>${esc(store.name === "Store" ? local("Store") : store.name)}</h2>${supplierMetaLine(store)}<dl class="facts"><div><dt>${esc(local("In business since"))}</dt><dd>${storeFact(store.since)}</dd></div><div><dt>${esc(local("Products"))}</dt><dd>${displayNumber(store.product_count ?? 0)}</dd></div></dl>${actionLink("View storefront", url("store", { id: store.id }))} <button type="button" class="quiet" data-do="compare-supplier" data-value="${store.id}" aria-pressed="${selectedSuppliers.has(store.id)}">${selectedSuppliers.has(store.id) ? local("Remove from compare") : local("Add to compare")}</button></article>`).join("")}</div>`
      : catalogFailed
        ? `<p class="muted">${esc(local("Couldn't load the product catalogue — check your connection and reload the page."))}</p>`
        : empty("No suppliers found", "Try a different keyword or location.", actionLink("View all suppliers", url("suppliers"))))
  );
}
async function storePage() {
  /* M3: the store and its items come from the API. */
  /* Council L5 (FX5-FE-A, E7-P2-2 proper fix): ?view=store&slug=…
     links carry no id, so the fetch got a null id and the page fell
     back to not-found even though the store exists. Pass the slug as
     the id fallback — the API resolves /stores/<slug> the same way.
     FE-1's guard inside fetchStorePageData still stops any bogus
     /stores/null call when neither param is present. */
  const { store, items } = await fetchStorePageData(p.get("id") || p.get("slug"));
  /* Council L5 (S-FE-2, FE-3 handoff E4-P3-6): a 404 is a not-found
     error, not an empty state — empty() as a direct child of
     #suite-main is a min(58vh, 520px) tall mostly-empty box (~600px
     void at 390 BN). errorState() is the compact card (min-height 0,
     max-width 560) Loop 2/3 gave the gates and load errors. */
  if (!store) return errorState("Supplier not found", "Choose a supplier from the directory.", actionLink("Browse suppliers", url("suppliers")), true);
  storePageData = { store, items };
  return (
    crumb(["Suppliers", url("suppliers")], store.name) +
    `<div id="store-page">${storefrontPageHTML(store, items)}</div>`
  );
}

function storeSection(key) {
  const store = storePageData?.store ?? merchant;
  const items = storePageData?.items ?? products.filter((x) => storeFor(x).id === merchant?.id);
  if (key === "about")
    return `<section class="surface pad"><h2>Company profile</h2>${store.description ? `<p class="store-description">${esc(store.description)}</p>` : ""}<dl class="facts"><div><dt>Location</dt><dd>${esc(local(cityOnly(store.city)))}</dd></div><div><dt>Products</dt><dd>${esc(local(store.focus))}</dd></div><div><dt>In business since</dt><dd>${storeFact(store.since)}</dd></div></dl></section>`;
  if (key === "policies")
    return `<section class="surface pad"><h2>Shipping & policies</h2><p>Request a shipping quote for larger orders. Sample terms vary by product and destination.</p>${actionLink("Buyer protection", url("protection"))}</section>`;
  return tiles(items);
}

/* Loop 23 F3 P1: snapshot live form values before a repaint rebuilds
   the form — the same race as the Loop 22 seller-register P1
   (seller.js sellerRegisterPage). boot() paints twice (once at once,
   once after the paginated catalogue lands ~800–950 ms), and every
   paint rebuilds #suite-main from scratch, so anything typed into a
   form that renders no saved values was silently wiped (IPR 2/2 runs,
   RFQ 2/2 runs in the F3 repro). The snapshot is render-only: it is
   read from the DOM the paint is about to replace and merged into
   this paint's HTML — never written to localStorage or the server.
   Focus is restored the same way (setTimeout(0) fires after paint()
   sets innerHTML), and only while nothing else holds focus. */
function snapshotLiveForm(selector) {
  const form = document.querySelector(selector);
  const snap = { values: {}, focus: null };
  if (!form) return snap;
  const ae = document.activeElement;
  if (ae && ae.name && form.contains(ae)) snap.focus = ae.name;
  for (const el of form.elements) {
    if (!el.name || el.disabled || el.type === "file") continue;
    if (el.type === "checkbox") snap.values[el.name] = el.checked ? "on" : "";
    else if (el.type === "radio") { if (el.checked) snap.values[el.name] = el.value; }
    else snap.values[el.name] = el.value;
  }
  return snap;
}
function refocusLiveField(selector, fieldName) {
  if (!fieldName) return;
  setTimeout(() => {
    const input = document.querySelector(`${selector} [name="${CSS.escape(fieldName)}"]`);
    if (input && (document.activeElement === document.body || document.activeElement === null)) input.focus();
  }, 0);
}
/* Council L6 (S-FE-2, E3-P1-2): the checkout counterpart of
   snapshotLiveForm — write a snapshot's values back into the freshly
   rendered form, after fillCheckoutAddress() has (re)filled it from
   the saved address. Typed values win over the saved address: a
   recipient the buyer just typed must survive the late repaint, not
   be silently replaced by the stored name. Selects/radios/checkboxes
   restore the same way; fields absent from the snapshot are untouched. */
function restoreLiveFormValues(form, values) {
  if (!form || !values) return;
  for (const [name, val] of Object.entries(values)) {
    if (form.querySelectorAll(`[name="${CSS.escape(name)}"]`).length > 1) {
      /* Radio group — the snapshot holds the checked value only. */
      for (const el of form.querySelectorAll(`[name="${CSS.escape(name)}"]`)) {
        if (el.type === "radio" && el.value === val) el.checked = true;
      }
      continue;
    }
    const el = form.querySelector(`[name="${CSS.escape(name)}"]`);
    if (!el || el.disabled) continue;
    if (el.type === "checkbox") el.checked = val === "on";
    else if (el.tagName === "SELECT") {
      if ([...el.options].some((o) => o.value === val)) el.value = val;
    } else el.value = val;
  }
}
function quoteForm(product, supplier, sample = false, draft = {}) {
  const productValue = draft.product ?? product?.name ?? "";
  const supplierValue = draft.supplier ?? supplier;
  const quantityValue = draft.quantity ?? (sample ? 1 : buyMode === "bulk" ? amount : 20);
  return `<form class="suite-form" data-form="quote">${note("This saves a request locally. No supplier receives it.")}<input type="hidden" name="kind" value="${sample ? "Sample request" : "Quote request"}">${field("Product or sourcing requirement", "product", `required maxlength="120" value="${esc(productValue)}"`)}<label>${local("Supplier")}<select name="supplier"><option value="">${local("Any supplier")}</option>${stores.length ? stores.map((s) => `<option value="${s.id}" ${s.id === supplierValue ? "selected" : ""}>${esc(s.name === "Store" ? local("Store") : s.name)}</option>`).join("") : !isCatalogLoaded() && !catalogLoadError() ? `<option value="" disabled>${local("Loading suppliers…")}</option>` : ""}</select></label>${field("Quantity", "quantity", `type="number" inputmode="numeric" required min="${sample ? 1 : 20}" max="9999" value="${esc(String(quantityValue))}"`)}${field("Destination", "destination", `required maxlength="80" placeholder="${local("City or country")}" value="${esc(draft.destination ?? "")}"`)}<label>${local("Requirements")}<textarea name="requirements" rows="3" maxlength="500" placeholder="${local("Packaging, delivery timeline, or customization")}">${esc(draft.requirements ?? "")}</textarea></label><button class="solid">${t(`Save ${sample ? "sample" : "quote"} request`, sample ? "নমুনার অনুরোধ সংরক্ষণ করুন" : "কোটের অনুরোধ সংরক্ষণ করুন")}</button></form>`;
}
function rfqPage() {
  /* Loop 23 F3 P1: same late-repaint race as the IPR form — snapshot
     live typing before this paint rebuilds the form (see
     snapshotLiveForm above quoteForm). */
  const quoteSnap = snapshotLiveForm('form[data-form="quote"]');
  refocusLiveField('form[data-form="quote"]', quoteSnap.focus);
  const isSamples = p.get("kind") === "samples";
  const requests = read("quotes", []).filter((request) => isSamples ? request.kind === "Sample request" : request.kind !== "Sample request");
  const requestTabs = `<div class="section-tabs" aria-label="${local("Sourcing request type")}">${link("Quotes", url("rfq"), isSamples ? "quiet" : "solid")}${link("Samples", url("rfq", { kind: "samples" }), isSamples ? "solid" : "quiet")}</div>`;
  return (
    crumb("Request for quotation") +
    heading(
      "Request for quotation",
      "Describe what you need, then review your saved requests.",
    ) +
    requestTabs + `<div class="split"><section class="surface pad"><h2>${local("New request")}</h2>${quoteForm(item, p.get("supplier"), isSamples, quoteSnap.values)}</section><section class="surface pad"><h2>${local("My requests")}</h2>${requests.length ? requests.map((x) => `<article class="list-line"><div><strong>${esc(x.product)}</strong><small>${esc(x.id)} · ${esc(x.kind)} · ${t(`${esc(x.quantity)} units`, `${bnDigits(Number(x.quantity) || 0)}টি`)}</small></div><div class="pdp-shortcuts">${badge(quoteStatus(x), x.offer ? "red" : "")}${x.offer ? button("View offer", "buyer-quote", x.id) : ""}</div></article>`).join("") : `<p class='muted'>${local("No requests saved yet. Describe what you need in the form, or browse suppliers first.")}</p><div class="pdp-shortcuts">${actionLink("Browse suppliers", url("suppliers"))}${link("Wholesale marketplace", url("wholesale"), "quiet")}</div>`}</section></div>`
  );
}
function cartPage() {
  if (!authedNow) return signInEmpty("Shopping cart", "Sign in to see your cart. Your cart is saved to your account, not this browser.", { continueShopping: true, offlineBanner: true });
  /* Council L2 (S-FE-2): a failed cart load is an error state, never
     "Your cart is empty" — the buyer may have items we couldn't load. */
  if (serverCart == null && serverCartError)
    return (
      crumb("Cart") +
      /* L35 FE-2 (E2 P3): count is UNKNOWN on a cart 500 — never
         assert "0 items"; error card carries role=alert. */
      heading("Cart", t("Item count unknown", "পণ্যের সংখ্যা অজানা")) +
      errorState(
        "Couldn't load your cart",
        "Check your connection and try again — your cart is safe.",
        `<div class="pdp-shortcuts">${button("Try again", "cart-retry", "", "solid")}${actionLink("Browse products", "/")}</div>`,
        false,
        true,
      )
    );
  const entries = Object.entries(cart);
  const groups = serverCart?.stores ?? [];
  const unavailable = serverCart?.unavailable ?? [];
  const lines = allCartLines();
  const selected = selectedCartLines();
  /* FX1 (D07-M3): ONE definition of "items" everywhere on this page —
     units (quantity), the same number the heading and the header badge
     already show. The store header, select-all, subtotal and Checkout
     button used to count LINES (2) while the heading counted units
     (7) on the same screen. */
  const linesQty = lines.reduce((n, l) => n + (l.qty || 0), 0);
  const selectedQty = selected.reduce((n, l) => n + (l.qty || 0), 0);
  const selectedTotal = selectedCartSubtotal();
  /* L40 FE-2 (E2): a stock drop can leave qty > stock in the cart —
     the line rendered silently and Checkout stayed enabled, so the
     buyer only learned at preview/order rejection. Flag each such
     line and block checkout while a SELECTED line is over stock. */
  const overStock = (l) => typeof l.stock === "number" && l.qty > l.stock;
  const selectedOverStock = selected.filter(overStock);
  /* Fix-wave 2: the backend charges shipping PER STORE and the
     free-shipping threshold applies to each store's subtotal
     (orders.rs shipping_fee_for_lines), so progress is computed
     per selected store — a whole-cart total over the threshold
     split across stores does NOT unlock free shipping. */
  const storeShipProgress = groups
    .map((g) => {
      const picked = (g.lines ?? []).filter((l) => cartSelection.has(cartLineKey(l)));
      const subtotal = picked.reduce((sum, l) => sum + (Number(l.line_total) || 0), 0);
      const remaining = Math.max(0, FREE_SHIP_THRESHOLD - subtotal);
      return {
        storeName: displayStoreName(g.store_name),
        picked: picked.length,
        subtotal,
        remaining,
        /* L41 FE-2 (E2): floor, never round — ৳1,499 read 100%/full
           bar while the text said "Add ৳1 more". 99% until reached. */
        pct: remaining > 0 ? Math.min(99, Math.floor((subtotal / FREE_SHIP_THRESHOLD) * 100)) : 100,
      };
    })
    .filter((x) => x.picked > 0);
  const freeShipUnlocked = storeShipProgress.filter((x) => x.remaining === 0).length;
  const freeShipSummary = storeShipProgress.length === 1
    ? t(`${storeShipProgress[0].pct}%`, `${bnDigits(storeShipProgress[0].pct)}%`)
    : t(`${freeShipUnlocked}/${storeShipProgress.length} stores`, `${bnDigits(freeShipUnlocked)}/${bnDigits(storeShipProgress.length)}টি দোকান`);
  const freeShipBars = storeShipProgress.length
    ? storeShipProgress.map((x) => `<div class="free-ship-bar"><p>${x.remaining > 0 ? t(`Add ${cash(x.remaining)} more from ${esc(x.storeName)} for free shipping from that store`, `${esc(x.storeName)} থেকে আরও ${cash(x.remaining)} যোগ করলে সেই দোকান থেকে বিনামূল্যে ডেলিভারি পাবেন`) : t(`Free shipping unlocked from ${esc(x.storeName)}`, `${esc(x.storeName)} থেকে বিনামূল্যে ডেলিভারি পেয়ে গেছেন`)}</p><div class="free-ship-track"><span style="width:${x.pct}%"></span></div><small>${t(`Free standard shipping applies per store on store orders of ${cash(FREE_SHIP_THRESHOLD)} or more`, `প্রতি দোকানে ${cash(FREE_SHIP_THRESHOLD)} বা তার বেশি অর্ডারে স্ট্যান্ডার্ড ডেলিভারি বিনামূল্যে`)}</small></div>`).join("")
    : `<div class="free-ship-bar"><p>${t(`Free standard shipping applies per store on store orders of ${cash(FREE_SHIP_THRESHOLD)} or more`, `প্রতি দোকানে ${cash(FREE_SHIP_THRESHOLD)} বা তার বেশি অর্ডারে স্ট্যান্ডার্ড ডেলিভারি বিনামূল্যে`)}</p><div class="free-ship-track"><span style="width:0%"></span></div><small>${t("Select items to see each store's progress.", "প্রতিটি দোকানের অগ্রগতি দেখতে পণ্য নির্বাচন করুন।")}</small></div>`;
  const moreToLove = topSellersInAll().slice(0, 12);
  const savedLater = read("saved-for-later", []);
  const storeCoupons = serverCoupons ?? [];
  /* PK-E (D-11): cross-item bundle counting — eligible items are the
     cart lines whose product carries a bundle; the threshold is the
     smallest bundle quantity among them. */
  let bundleEligible = 0, bundleNeed = 0;
  for (const line of lines) {
    const b = byId.get(line.product_id) ? activeBundle(byId.get(line.product_id)) : null;
    if (b) { bundleEligible += line.qty; bundleNeed = bundleNeed ? Math.min(bundleNeed, b.qty) : b.qty; }
  }
  /* PK-E (D-23): Big Sale bar. The "›" is a plain chevron,
     not a link — its destination was never observed live. */
  const savedSection = savedLater.length ? `<section class="surface pad suite-block"><div class="small-heading"><h2>${local("Saved for later")}</h2><span class="muted">${itemsLabel(savedLater.reduce((n, s) => n + (s.qty || 1), 0))}</span></div><p class="muted"><small>${local("Saved on this device only — these items are not saved to your account and won't appear on another device.")}</small></p>${savedLater.map((s, i) => {
    const x = byId.get(s.product_id);
    return `<article class="cart-line">${x ? productImage(x, x.name) : ""}<div>${x ? link(x.name, url("product", { id: s.product_id })) : `<strong>${esc(s.product_name ?? s.product_id)}</strong>`}<small>${s.variant_name ? esc(s.variant_name) + " · " : ""}${t(`Qty ${s.qty}`, `পরিমাণ ${bnDigits(s.qty)}`)}</small><div class="pdp-shortcuts">${button("Move to cart", "saved-to-cart", String(i))}${button("Move to wishlist", "saved-to-wishlist", String(i))}${button("Remove", "saved-remove", String(i))}</div></div></article>`;
  }).join("")}</section>` : "";
  return (
    crumb("Cart") +
    heading("Cart", itemsLabel(cartCount())) +
    checkoutOfflineBannerHTML() +
    (entries.length || unavailable.length
      ? `${freeShipBars}
      ${bundleNeed && bundleEligible < bundleNeed ? `<p class="bundle-progress">${t(`Bundle deal: ${bundleEligible} of ${bundleNeed} eligible items in your cart — add ${bundleNeed - bundleEligible} more to unlock bundle pricing.`, `বান্ডিল অফার: আপনার কার্টে ${bnDigits(bundleEligible)}/${bnDigits(bundleNeed)}টি যোগ্য পণ্য আছে — বান্ডিল মূল্য পেতে আরও ${bnDigits(bundleNeed - bundleEligible)}টি যোগ করুন।`)}</p>` : bundleNeed ? `<p class="bundle-progress">${t(`Bundle deal unlocked — bundle pricing applies to ${bundleEligible} eligible items.`, `বান্ডিল অফার চালু হয়েছে — ${bnDigits(bundleEligible)}টি যোগ্য পণ্যে বান্ডিল মূল্য প্রযোজ্য।`)}</p>` : ""}
      ${heldRestoreFailed ? `<p class="demo-note">${t(`${heldRestoreFailed} set-aside item${heldRestoreFailed === 1 ? "" : "s"} couldn't be put back in your cart (no longer available). They stay set aside — try again later.`, `${bnDigits(heldRestoreFailed)}টি সরিয়ে রাখা পণ্য কার্টে ফেরত দেওয়া যায়নি (আর পাওয়া যাচ্ছে না)। সেগুলো সরিয়ে রাখাই থাকবে — পরে আবার চেষ্টা করুন।`)}</p>` : ""}
      <div class="cart-select-row"><label class="facet-check"><input type="checkbox" data-cart-select-all ${selected.length === lines.length && lines.length ? "checked" : ""}> ${t(`Select all (${selectedQty}/${linesQty})`, `সব নির্বাচন করুন (${bnDigits(selectedQty)}/${bnDigits(linesQty)})`)}</label>${button("Clear cart", "cart-clear", "")}</div>
      <div class="split summary-split"><div>${groups.map(({ store_id, store_name, store_subtotal, lines: storeLines }) => {
        const storeSelected = storeLines.filter((l) => cartSelection.has(cartLineKey(l)));
        /* PK-E (C-08): store coupons under the store subtotal. */
        const coupons = storeCoupons.filter((cp) => cp.scope === "store" && cp.store_id === store_id && !cp.already_redeemed);
        return `<section class="surface pad cart-store"><div class="small-heading"><h2><label class="facet-check"><input type="checkbox" data-cart-select-store="${esc(store_id)}" ${storeSelected.length === storeLines.length ? "checked" : ""}> ${esc(displayStoreName(store_name))}</label></h2><span class="muted">${money(store_subtotal)} · ${itemsLabel(storeLines.reduce((n, l) => n + (l.qty || 0), 0))}</span></div><div class="pdp-shortcuts">${button("Buy from this Seller", "buy-store", store_id, "quiet", storeLines.some(overStock) ? "disabled" : "")}</div>${coupons.length ? `<div class="cart-store-coupons">${coupons.map((cp) => `<p><strong>${esc(cp.code)}</strong> — ${cp.percent ? pctOffLabel(cp.percent) : t(cash(cp.off || 0) + " off", cash(cp.off || 0) + " ছাড়")}${cp.min_spend ? t(" on orders of " + cash(cp.min_spend) + " or more", " — " + cash(cp.min_spend) + " বা তার বেশি অর্ডারে") : ""}${t(" · enter at checkout", " · চেকআউটে লিখুন")}</p>`).join("")}</div>` : ""}${storeLines.map((line) => {
            const x = byId.get(line.product_id);
            const max = Math.min(99, line.max_per_shopper ?? 99, line.stock);
            const key = cartLineKey(line);
            const lineOverStock = overStock(line);
            const stockNotice = lineOverStock
              ? `<p class="cart-stock-notice" role="alert">${line.stock > 0 ? t(`Only ${line.stock} left in stock — reduce the quantity to ${line.stock} or less to check out.`, `স্টকে মাত্র ${bnDigits(line.stock)}টি বাকি — চেকআউট করতে পরিমাণ ${bnDigits(line.stock)} বা তার কম করুন।`) : t("Out of stock now — remove this item to check out.", "এখন স্টকে নেই — চেকআউট করতে এই পণ্যটি সরিয়ে দিন।")}</p>`
              : "";
            const canChangeVariant = x && (line.variant_name || variantsFor(x).length > 1);
            return `<article class="cart-line"><label class="facet-check cart-check"><input type="checkbox" data-cart-select="${esc(key)}" ${cartSelection.has(key) ? "checked" : ""} aria-label="${t(`Select ${esc(line.product_name)}`, `${esc(line.product_name)} নির্বাচন করুন`)}"></label>${x ? productImage(x, line.product_name) : noImageTile()}<div>${link(line.product_name, url("product", { id: line.product_id }))}<small>${esc(displayStoreName(store_name))}${line.variant_name ? " · " + esc(line.variant_name) : ""}</small>${x ? superDealBadge(x) : ""}${x ? bundleTag(x) : ""}${x ? bundleUnlockLine(x, line.qty) : ""}${stockNotice}<div class="pdp-shortcuts">${canChangeVariant ? button("Change variant", "edit-variant", key) : ""}${button("Save for later", "cart-save-later", key)}${button("Remove", "cart-remove", key)}</div></div><label>${local("Qty")} <span class="qty-stepper"><button type="button" class="quiet" data-do="cart-dec" data-value="${esc(key)}" aria-label="${local("Decrease quantity")}">−</button><input type="number" inputmode="numeric" min="1" max="${Math.max(0, max)}" value="${line.qty}" data-cart-qty="${esc(line.product_id)}" data-cart-variant="${esc(line.variant_id ?? "")}"><button type="button" class="quiet" data-do="cart-inc" data-value="${esc(key)}" aria-label="${local("Increase quantity")}"${lineOverStock ? " disabled" : ""}>+</button></span></label>${money(line.line_total)}</article>`;
          }).join("")}</section>`;
      }).join("")}
      ${unavailable.length ? `<section class="surface pad cart-store"><div class="small-heading"><h2>${local("Unavailable")}</h2><span class="muted">${local("Not included in the subtotal")}</span></div>${unavailable.map((u) => {
            const x = byId.get(u.product_id);
            return `<article class="cart-line">${x ? productImage(x, x.name) : ""}<div><strong>${esc(x?.name ?? u.product_id)}</strong><small>${esc(u.reason)}</small><div class="pdp-shortcuts">${button("Remove", "cart-remove", u.product_id)}</div></div></article>`;
          }).join("")}</section>` : ""}</div><aside class="surface pad order-summary"><h2>${local("Order summary")}</h2><p><span>${t(`Subtotal (${selectedQty} selected)`, `উপমোট (${bnDigits(selectedQty)}টি নির্বাচিত)`)}</span>${money(selectedTotal)}</p><p><span>${local("Delivery")}</span><span>${local("Calculated at checkout")}</span></p><p><span>${local("Free-shipping progress")}</span><strong>${freeShipSummary}</strong></p>${selectedOverStock.length ? `<p class="cart-stock-notice" role="alert">${t("Some selected items have less stock than the quantity in your cart — reduce those quantities before checkout.", "নির্বাচিত কিছু পণ্যের স্টক কার্টের পরিমাণের চেয়ে কম — চেকআউটের আগে সেগুলোর পরিমাণ কমিয়ে নিন।")}</p>` : ""}<button type="button" class="solid block" data-do="checkout-selected" ${selected.length && !selectedOverStock.length ? "" : "disabled"}>${t(`Checkout (${selectedQty})`, `চেকআউট (${bnDigits(selectedQty)})`)}</button><p class="muted"><small>${local("Only selected items check out — the rest stay in your cart.")}</small></p>${note("No live payment is collected.")}<div class="summary-trust"><h3>${local("Security & Privacy")}</h3><p>${local("Safe payments · Secure personal details — no real payment is taken.")}</p>${unavailable.length ? `<p class="muted"><small>${local("Unavailable items are not included in the subtotal.")}</small></p>` : ""}</div></aside></div>`
      : `<div class="split summary-split"><div class="empty-cart"><svg viewBox="0 0 120 90" width="120" height="90" aria-hidden="true"><circle cx="60" cy="45" r="38" fill="#F8F8F9"/><path d="M35 30h8l6 28h32l6-20H45" fill="none" stroke="#19191F" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/><circle cx="52" cy="66" r="5" fill="#19191F"/><circle cx="76" cy="66" r="5" fill="#19191F"/></svg><h2>${local("Your cart is empty")}</h2><p class="muted">${local("Add products to see an order summary.")}</p><div class="pdp-shortcuts"><a class="pill-dark" href="/">${local("Explore items")}</a></div></div><aside class="surface pad order-summary"><h2>${local("Summary")}</h2><p><span>${local("Estimated total")}</span><strong>${cash(0)}</strong></p><button type="button" class="solid block" disabled>${t("Checkout (0)", "চেকআউট (০)")}</button><div class="summary-trust"><h3>${local("Buyer Protection")}</h3><p>${local("Get a full refund if the item is not as described or not delivered.")}</p>${link("Read the Return & refund policy", url("returns-policy"), "quiet")}</div></aside></div>`) +
    savedSection +
    moreToLoveSectionHTML(moreToLove, (list) => `<div class="suite-grid">${list.map((entry) => richCard(entry)).join("")}</div>`, link("Browse products", "/"))
  );
}

function topSellersInAll() {
  return [...products].sort((a, b) => salesFor(b) - salesFor(a));
}
/* D07-M2 (FX1): the cart/orders "More to love" rail rendered from
   `products` before hydration landed — a bare empty grid for seconds
   on a slow tunnel, and permanently empty (with no explanation) if
   hydration failed. Skeleton cards while the catalogue loads; an
   honest fallback once it has settled empty. */
function moreToLoveSectionHTML(moreToLove, renderGrid, headingLink) {
  /* Error first: on a failed hydration isCatalogLoaded() stays false
     (ensureCatalog only sets it on success) while catalogLoadError()
     is set — checking "loaded" first showed skeletons forever
     instead of the honest fallback. */
  const inner = catalogLoadError()
    ? `<p class="muted">${esc(local("Couldn't load the product catalogue — check your connection and reload the page."))}</p>`
    : !isCatalogLoaded()
      ? `<div class="suite-grid" aria-busy="true">${skeletonGridHTML(6)}</div>`
      : moreToLove.length
        ? renderGrid(moreToLove)
        : `<p class="muted">${esc(local("More recommendations will appear once sellers list products."))}</p>`;
  return `<section class="suite-block more-to-love"><div class="small-heading"><h2>${local("More to love")}</h2>${headingLink}</div>${inner}</section>`;
}
const shipping = (city) => (city === "Dhaka" ? 60 : 120);
/* Council L2 (S-FE-2): the buy box's "Delivery to <city>" line used to
   say "from ৳60 (estimated)" even when the buy box itself showed
   Standard delivery Free (line subtotal ≥ ৳1,500 free threshold) —
   the page said "Free" and "from ৳60" at once. The estimate now uses
   the same shipOptionsFor() free test as the service-commitment box,
   so a free-shipping line reads "Estimated 3–5 days · Free". */
const deliveryText = (city) => {
  const eta =
    city === "Dhaka" ? t("Estimated 3–5 days", "আনুমানিক ৩–৫ দিন") : t("Estimated 5–7 days", "আনুমানিক ৫–৭ দিন");
  const stdFee = item
    ? (shipOptionsFor(city, item, pdpUnitPrice(item, amount) * amount).find((o) => o.id === "standard")?.fee ?? shipping(city))
    : shipping(city);
  return stdFee === 0
    ? eta + t(" · Free", " · বিনামূল্যে")
    : eta + t(" · from ", " · থেকে ") + cash(shipping(city)) + t(" (estimated)", " (আনুমানিক)");
};
/* Seller Center reads the latest checkout preview from localStorage to
   show an "incomplete checkout" — this is a deliberate cross-file
   handoff, fed with the SERVER preview total, never a local recompute. */
function recordCheckoutPreview(entries, previewTotal) {
  const city = $("checkout-city")?.value ?? deliveryCity();
  write("checkout-preview", {
    id: recordId("CHK"),
    signature: JSON.stringify(entries),
    city,
    updatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    units: entries.reduce((sum, [, quantity]) => sum + quantity, 0),
    total: previewTotal ?? 0,
    items: entries.map(([key, quantity]) => ({
      name: cartItem(key)?.name ?? key,
      variant: "",
      quantity,
    })),
  });
}

/* Applied coupons, rendered from the server preview's per-code
   breakdown — the preview is the authority on what each code pays.
   A stacking refusal arrives here as placeable:false +
   placeable_reason (plain buyer language — L8-J1: no bucket name,
   no codes) and the Place order button stays disabled until the
   clash is removed. */
/* Loop 15 Q2 (P3): the one honest sentence under the checkout total
   about WHERE the applied coupons came from — freshly auto-applied
   this visit, carried over from an earlier visit, or nothing at all.
   refreshCheckoutTotal() repaints it from current state, so removing
   a coupon can never leave a stale claim behind. */
/* Council L1: server coupon-reject reasons arrive in English only
   (validate + checkout preview). S-BE-3 SHIPPED reason_code on the
   validate response (fix-sbe3-report.md §1 — codes + English text
   below are byte-identical to that report; the live :3001 binary does
   not serve reason_code yet, so the English-string fallback still
   carries BN until the backend is redeployed). min_not_met carries
   its amount in `min_spend` (or in the English reason text) — the
   code path renders it with the amount, never the bare template.
   no_eligible_items is never emitted by validate (pricing sitewide /
   empty-cart branch only); its English text is the old scope_other
   sentence. Unknown reasons fall back to the server text verbatim —
   never an invented translation. */
const COUPON_REASON_TEXT = {
  not_found: ["Coupon not found.", "কুপন পাওয়া যায়নি।"],
  inactive: ["Coupon is inactive.", "কুপনটি নিষ্ক্রিয়।"],
  expired: ["Coupon has expired.", "কুপনের মেয়াদ শেষ হয়ে গেছে।"],
  already_redeemed: ["Coupon already redeemed.", "কুপনটি ইতিমধ্যে ব্যবহার করা হয়েছে।"],
  product_not_in_cart: ["Coupon applies only when its product is in the cart.", "কুপনটি তখনই প্রযোজ্য যখন এর পণ্যটি কার্টে থাকে।"],
  store_not_in_cart: ["Coupon applies only when an item from its store is in the cart.", "কুপনটি তখনই প্রযোজ্য যখন এর দোকানের পণ্য কার্টে থাকে।"],
  min_not_met: ["Minimum spend required for this coupon.", "এই কুপনের জন্য ন্যূনতম খরচ প্রয়োজন।"],
  zero_discount: ["This coupon gives no discount on this cart.", "এই কুপন এই কার্টে কোনো ছাড় দেয় না।"],
  no_eligible_items: ["Coupon does not apply to this cart.", "কুপনটি এই কার্টের জন্য প্রযোজ্য নয়।"],
};
const COUPON_REASON_BY_TEXT = {
  "coupon not found": "not_found",
  "coupon is inactive": "inactive",
  "coupon has expired": "expired",
  "coupon already redeemed": "already_redeemed",
  "coupon applies only when its product is in the cart": "product_not_in_cart",
  "coupon applies only when an item from its store is in the cart": "store_not_in_cart",
  "This coupon gives no discount on this cart.": "zero_discount",
  "Coupon does not apply to this cart.": "no_eligible_items",
  "doesn't apply to this cart (product not in cart)": "product_not_in_cart",
  "doesn't apply to this cart (no item from that store)": "store_not_in_cart",
  "doesn't apply to this cart": "no_eligible_items",
};
/* res: a validate/preview result ({reason, reason_code}) or a bare
   reason string. Returns the EN/BN text for the shopper's language. */
function couponRejectMessage(res) {
  const code = typeof res === "object" && res !== null ? res.reason_code : null;
  if (code && COUPON_REASON_TEXT[code]) {
    /* min_not_met carries its amount: prefer the shipped `min_spend`
       field, else the ৳ amount in the English reason (same wording
       as the string-fallback branch below). Without an amount the
       generic map entry is the honest fallback. */
    if (code === "min_not_met") {
      const spend = typeof res.min_spend === "number" ? res.min_spend : null;
      const fromReason = typeof res.reason === "string" ? res.reason.match(/৳([\d,]+)/) : null;
      const amount = spend ?? (fromReason ? Number(fromReason[1].replace(/,/g, "")) : null);
      if (amount != null && Number.isFinite(amount))
        return t(`Minimum spend of ${cash(amount)} required for this coupon.`, `এই কুপনের জন্য ${cash(amount)} ন্যূনতম খরচ প্রয়োজন।`);
    }
    const [en, bn] = COUPON_REASON_TEXT[code];
    return t(en, bn);
  }
  const reason = String(typeof res === "object" ? (res?.reason ?? "") : (res ?? ""));
  if (!reason) return "";
  /* Min-spend reasons carry the amount ("minimum spend of ৳500
     required…" / "requires an eligible subtotal of ৳500") — keep the
     amount, localised, in the Bangla sentence. */
  const minSpend = reason.match(/৳([\d,]+)/);
  if (/minimum spend|eligible subtotal/i.test(reason) && minSpend) {
    const amount = Number(minSpend[1].replace(/,/g, ""));
    return t(`Minimum spend of ${cash(amount)} required for this coupon.`, `এই কুপনের জন্য ${cash(amount)} ন্যূনতম খরচ প্রয়োজন।`);
  }
  const mapped = COUPON_REASON_BY_TEXT[reason.trim()];
  if (mapped && COUPON_REASON_TEXT[mapped]) {
    const [en, bn] = COUPON_REASON_TEXT[mapped];
    return t(en, bn);
  }
  /* L25 FE-2: unknown server reason — EN verbatim, BN mapped/generic
     (never raw English in BN). */
  return friendlyErrorText(reason);
}
function couponOriginNote() {
  if (autoAppliedCoupon)
    return appliedCoupons.length > 1
      ? t("Best coupons applied automatically — remove one below to use a different code.", "সেরা কুপনগুলো স্বয়ংক্রিয়ভাবে প্রয়োগ করা হয়েছে — অন্য কোড ব্যবহার করতে নিচে একটি সরান।")
      : t(`Best coupon ${autoAppliedCoupon} applied automatically — remove it below to use a different code.`, `সেরা কুপন ${autoAppliedCoupon} স্বয়ংক্রিয়ভাবে প্রয়োগ করা হয়েছে — অন্য কোড ব্যবহার করতে নিচে এটি সরান।`);
  if (carriedOverCoupons.length)
    return t(`Coupon${carriedOverCoupons.length > 1 ? "s" : ""} ${carriedOverCoupons.join(", ")} carried over from your earlier visit — remove below to use a different code.`, `কুপন ${carriedOverCoupons.join(", ")} আপনার আগের ভিজিট থেকে নেওয়া হয়েছে — অন্য কোড ব্যবহার করতে নিচে সরান।`);
  return "";
}
/* Council L14 FE-2 (E2 P3): render the origin note, or its reserved
   empty space once it has been shown (see couponOriginReservePx). */
function syncCouponOriginNoteEl() {
  const el = $("coupon-origin-note");
  /* L39 FE-2 (F2-2): the CLS reserve above Total used to share this
     id, so sync filled BOTH copies. Reserve is its own aria-hidden
     empty node now; clear it whenever the real note shows. */
  const reserve = $("coupon-origin-reserve");
  if (reserve && couponOriginNote()) reserve.remove();
  if (!el) return;
  const note = couponOriginNote();
  if (note) {
    el.hidden = false;
    el.removeAttribute("aria-hidden");
    el.style.minHeight = "";
    el.innerHTML = `<small>${esc(note)}</small>`;
    if (el.offsetHeight) couponOriginReservePx = el.offsetHeight;
  } else if (couponOriginReservePx) {
    if (el.textContent.trim() && el.offsetHeight)
      couponOriginReservePx = el.offsetHeight;
    el.hidden = false;
    el.setAttribute("aria-hidden", "true");
    el.innerHTML = "";
    el.style.minHeight = couponOriginReservePx + "px";
  } else {
    el.hidden = true;
    el.innerHTML = "";
  }
}
function appliedCouponsHTML() {
  const preview = currentPreview();
  /* Loop 7 (I2): plain buyer language — no server internals. */
  const stackNote = `<p class="muted"><small>${t("Up to 3 codes: one Platform, one Store, one Select coupon.", "সর্বোচ্চ ৩টি কোড: একটি প্ল্যাটফর্ম, একটি স্টোর, একটি সিলেক্ট কুপন।")}</small></p>`;
  if (!appliedCoupons.length) return `<p class="muted no-coupons-row"><small>${local("No coupons applied.")}</small></p>` + stackNote;
  const discounts = preview?.discounts ?? [];
  return `<ul class="applied-coupons">${appliedCoupons.map((code) => {
    const d = discounts.find((x) => x.code === code);
    const off = d?.amount ?? 0;
    const noteText = d ? (d.applies ? "" : (d.reason ? couponRejectMessage(d.reason) : local("doesn't apply"))) : local("not validated yet");
    return `<li><span>${esc(code)} — ${preview ? (off ? "−" + cash(off) : cash(0)) : "…"}${noteText ? " · " + esc(noteText) : ""}</span><button type="button" class="quiet" data-do="remove-coupon" data-value="${esc(code)}">${local("Remove")}</button></li>`;
  }).join("")}</ul>` + stackNote;
}

/* Council L36 FE-2 (E2 P3 offline checkout): a visible localized
   offline banner on checkout, Place order disabled while offline
   (re-enabled on reconnect only when a placeable preview stands),
   and coupon failures announced as role=alert (success stays
   role=status). The banner is a fixed overlay (suite.css) so it
   never shifts layout; reconnect also re-prices via
   refreshCheckoutTotal() so the total/auto-coupon recovery holds. */
/* L38 FE-2 (F2-9): offline = browser flag OR api.js network-down
   latch OR catalogue network failure. SW-served offline pages
   report onLine === true, which is why guest cart/checkout had
   no banner on reload-offline / load->offline->navigate while
   the in-place offline event worked. */
const isOfflineNow = () =>
  (typeof navigator !== "undefined" && navigator.onLine === false) ||
  (typeof window !== "undefined" && window.__nookNetworkDown === true) ||
  /* catalogue error only until api.js proves reachability again
     (latch explicitly false after a successful probe/response) */
  ((typeof window === "undefined" || window.__nookNetworkDown === undefined) &&
    catalogLoadError() === "Could not reach the Nook server.");
function checkoutOfflineBannerHTML() {
  if (!isOfflineNow()) return "";
  /* L37 FE-2 (F2-1): guest cart/checkout gates had no offline banner
     at all (E6); authed checkout copy unchanged (L36 recovery). */
  const msg = view === "seller" || view === "seller-register"
    ? t("You're offline — seller tools are paused until your connection returns.", "আপনি অফলাইনে আছেন — সংযোগ ফিরে না আসা পর্যন্ত বিক্রেতার টুল বন্ধ থাকবে।")
    : view === "search"
    ? t("You're offline — search results may be incomplete until your connection returns.", "আপনি অফলাইনে আছেন — সংযোগ ফিরে না আসা পর্যন্ত খোঁজের ফলাফল অসম্পূর্ণ হতে পারে।")
    : !authedNow
    ? t("You're offline — sign-in and ordering are paused until your connection returns.", "আপনি অফলাইনে আছেন — সংযোগ ফিরে না আসা পর্যন্ত সাইন ইন ও অর্ডার বন্ধ থাকবে।")
    : view === "cart"
      ? t("You're offline — your cart is safe and will update when your connection returns.", "আপনি অফলাইনে আছেন — আপনার কার্ট নিরাপদ আছে, সংযোগ ফিরে এলে হালনাগাদ হবে।")
      : t("You're offline — ordering is paused until your connection returns. Your cart and coupons are safe.", "আপনি অফলাইনে আছেন — সংযোগ ফিরে না আসা পর্যন্ত অর্ডার বন্ধ থাকবে। আপনার কার্ট ও কুপন নিরাপদ আছে।");
  return `<p class="checkout-offline-banner" id="checkout-offline-banner" role="alert">${msg}</p>`;
}
function syncCheckoutOffline() {
  if (view !== "checkout" && view !== "cart" && view !== "search" && view !== "seller" && view !== "seller-register") return;
  const existing = $("checkout-offline-banner");
  if (isOfflineNow() && !existing) {
    /* L39 FE-2 (F2-8): seller repaints wipe #suite-main, so its
       banner latches on <body> (fixed overlay) and survives. */
    if (view === "seller" || view === "seller-register") document.body.insertAdjacentHTML("beforeend", checkoutOfflineBannerHTML());
    else {
      const host = $("checkout-preview-error") ?? main.querySelector(".suite-heading") ?? main.querySelector(".search-title") ?? main.querySelector("h1");
      if (host) host.insertAdjacentHTML("afterend", checkoutOfflineBannerHTML());
    }
  } else if (!isOfflineNow() && existing) existing.remove();
  const btn = main.querySelector('[data-form="checkout"] button.solid');
  if (btn) {
    const pv = currentPreview();
    btn.disabled = isOfflineNow() || !pv || pv.placeable === false;
  }
}
function setCouponStatus(message, isError) {
  const el = $("coupon-status");
  if (!el) return;
  el.setAttribute("role", isError ? "alert" : "status");
  el.textContent = message;
}
function checkoutPage() {
  if (!authedNow) return signInEmpty("Checkout", "Sign in to check out. Guest checkout isn't available.", { offlineBanner: true });
  const cartLines = allCartLines();
  /* Council L2 (S-FE-2): a failed cart load is an error state, never
     "No items to check out" — the buyer may have items we couldn't load. */
  if (!cartLines.length && serverCart == null && serverCartError)
    return (
      crumb("Checkout") +
      heading("Checkout", t("Item count unknown", "পণ্যের সংখ্যা অজানা")) +
      errorState(
        "Couldn't load your cart",
        "Check your connection and try again — your cart is safe.",
        `<div class="pdp-shortcuts">${button("Try again", "cart-retry", "", "solid")}${actionLink("Browse products", "/")}</div>`,
        false,
        true,
      )
    );
  if (!cartLines.length)
    return (
      crumb("Checkout") +
      empty(
        "No items to check out",
        "Add an item to your cart first.",
        actionLink("Browse products", "/"),
      )
    );
  const preview = currentPreview();
  const addr = checkoutAddressRecord();
  const extras = checkoutAddressExtras(addr?.id);
  /* Slice B1: the form shows the server's own fields (country /
     state / postal_code / address_line_2); legacy device extras fill
     only the gaps on rows saved before the fields existed. */
  const addrCountry = addressField(addr, extras, "country", "country") || "Bangladesh";
  const addrStateRaw = addressField(addr, extras, "state", "state") || "Dhaka";
  const addrZip = addressField(addr, extras, "postal_code", "zip");
  const addrApt = addressField(addr, extras, "address_line_2", "apt");
  const checkoutCity = addr?.city && deliveryCities.includes(addr.city) ? addr.city : deliveryCity();
  /* L41 FE-2 (E2): a named city pins its division — a saved
     Chattogram-state/Dhaka-city pair (or Dhaka default state with
     a Chattogram delivery city) renders coherent, city wins as
     the pricing authority. */
  const addrState = CITY_DIVISION[checkoutCity] ?? (BD_DIVISIONS.includes(addrStateRaw) ? addrStateRaw : "Dhaka");
  const coinsBalance = serverCoins?.balance ?? 0;
  const shipOpts = ["standard", "express", "economy"].map((id) => {
    const base = shipOptionsFor(checkoutCity, null).find((o) => o.id === id);
    return { id, name: base?.name ?? id, eta: base?.eta ?? "", range: base?.range ?? "", fee: previewShippingFee(preview, id) };
  });
  const savedPayments = serverPayments ?? [];
  /* L42 FE-2 (P2): preselect default, else first saved, else COD —
     saved-but-no-default left every radio unchecked and Place order
     submitted no payment_method (raw backend 400 toast). */
  const preselectedPaymentId = (savedPayments.find((m) => m.is_default) ?? savedPayments[0])?.id ?? null;
  const paymentOptions = [
    ...savedPayments.map((m) => ({ value: "saved:" + m.id, label: `${esc(m.label ?? paymentMethodLabel(m.kind))} · ${esc(paymentMethodLabel(m.kind))}${m.last4 ? " •• " + esc(m.last4) : ""}${m.is_default ? t(" (default)", " (ডিফল্ট)") : ""}`, checked: m.id === preselectedPaymentId })),
    { value: "Cash on delivery (demo)", label: t("Cash on delivery (simulation)", "ক্যাশ অন ডেলিভারি (সিমুলেশন)"), checked: !savedPayments.length },
    { value: "Card (simulation)", label: local("Card (simulation)"), checked: false },
    { value: "bKash (simulation)", label: local("bKash (simulation)"), checked: false },
    { value: "Nagad (simulation)", label: local("Nagad (simulation)"), checked: false },
  ];
  return (
    crumb(["Cart", url("cart")], "Checkout") +
    heading("Checkout", "Preview delivery and review your order.") +
    (preview && preview.placeable === false ? `<p class="demo-note">${esc(preview.placeable_reason ? friendlyErrorText(preview.placeable_reason) : local("This order can't be placed as shown."))}</p>` : "") +
    `<div id="checkout-preview-error">${!preview && serverPreviewError ? `<p class="demo-note" role="alert">${t("Couldn't load the price breakdown — the total is unknown, so ordering is paused. Check your connection and try again.", "মূল্যের বিবরণ লোড করা যায়নি — মোট অজানা, তাই অর্ডার বন্ধ আছে। সংযোগ দেখে আবার চেষ্টা করুন।")}</p><div class="pdp-shortcuts">${button("Try again", "preview-retry", "", "solid")}</div>` : ""}</div>` +
    checkoutOfflineBannerHTML() +
    `<div class="split summary-split"><section class="surface pad" id="checkout-shipping-details"><h2>${local("Shipping details")}</h2><form class="suite-form" data-form="checkout" novalidate>${note("No real payment is taken.")}${serverAddressesError && !serverAddresses.length ? `<div class="demo-note" role="alert"><p>${t("Couldn't load your saved addresses — you may still have some. Check your connection and try again, or fill in the delivery details below.", "আপনার সংরক্ষিত ঠিকানা লোড করা যায়নি — আপনার ঠিকানা থাকতে পারে। সংযোগ দেখে আবার চেষ্টা করুন, অথবা নিচে ডেলিভারির বিবরণ লিখুন।")}</p><div class="pdp-shortcuts">${button("Try again", "addresses-retry", "", "solid")}</div></div>` : serverAddresses.length ? `<label for="checkout-address">${local("Delivery address")}<select id="checkout-address" name="address_id">${serverAddresses.map((a) => `<option value="${esc(a.id)}" ${a.id === addr?.id ? "selected" : ""}>${esc(savedAddressOptionLabel(a))}</option>`).join("")}</select></label>` : `<p class="muted">${local("No saved address yet — fill in the delivery details below and we'll save the address when you place your order.")}</p>`}<label for="checkout-country">${local("Country/region")}<select id="checkout-country" name="country" autocomplete="country-name"><option value="Bangladesh" ${addrCountry === "Bangladesh" ? "selected" : ""}>${local("Bangladesh")}</option></select></label>${field("Contact name*", "recipient", `required maxlength="80" autocomplete="name" aria-describedby="checkout-recipient-error" value="${esc(addr?.recipient ?? "")}"`)}<p class="field-error" id="checkout-recipient-error" data-checkout-error="recipient" hidden></p>${field("Mobile number*", "phone", `type="tel" required maxlength="20" autocomplete="tel" pattern="01[3-9][0-9]{8}" title="${t("Enter a Bangladeshi mobile number, e.g. 01712345678 — do not use the +880 form", "বাংলাদেশি মোবাইল নম্বর লিখুন, যেমন ০১৭১২৩৪৫৬৭৮ — +৮৮০ ফর্মটি ব্যবহার করবেন না")}" aria-describedby="checkout-phone-error" value="${esc(addr?.phone ?? "")}"`)}<p class="field-error" id="checkout-phone-error" data-checkout-error="phone" hidden></p>${field("Street, house/apartment/unit*", "address", `required maxlength="160" autocomplete="street-address" aria-describedby="checkout-address-error" value="${esc(addr?.address_line ?? "")}"`)}<p class="field-error" id="checkout-address-error" data-checkout-error="address" hidden></p>${field("Apt, suite, unit, etc (optional)", "apt", `maxlength="160" autocomplete="address-line2" value="${esc(addrApt)}"`)}<label for="checkout-state">${esc(local("State/Province*").replace(/\*$/, " *"))}<select id="checkout-state" name="state" autocomplete="address-level1" aria-describedby="checkout-state-error" required>${BD_DIVISIONS.map((d) => `<option value="${d}" ${addrState === d ? "selected" : ""}>${local(d)}</option>`).join("")}</select></label><p class="field-error" id="checkout-state-error" data-checkout-error="state" hidden></p><label for="checkout-city">${local("City")}<select id="checkout-city" name="city" autocomplete="address-level2">${deliveryCities.map((city) => `<option value="${city}" ${city === checkoutCity ? "selected" : ""}>${local(city)}</option>`).join("")}</select></label>${field("ZIP code*", "zip", `required maxlength="20" pattern="[A-Za-z0-9 \\-]{3,20}" title="${t("3–20 letters, digits, spaces or hyphens, e.g. 1212", "৩–২০টি অক্ষর, সংখ্যা, স্পেস বা হাইফেন, যেমন ১২১২")}" autocomplete="postal-code" aria-describedby="checkout-zip-error" value="${esc(addrZip)}"`)}<p class="field-error" id="checkout-zip-error" data-checkout-error="zip" hidden></p><label class="facet-check"><input type="checkbox" name="makeDefault" ${addr?.is_default ? "checked" : ""}> ${local("Set as default shipping address")}</label><fieldset class="ship-options-field" id="ship-options-field"><legend>${local("Delivery options")}</legend>${shipOpts.map((o) => `<label class="ship-option-row"><input type="radio" name="ship-option" value="${o.id}" ${o.id === shipOption ? "checked" : ""}> <span><strong>${local(o.name)}</strong> — ${o.fee === null ? "…" : o.fee ? cash(o.fee) : local("Free")} · ${bnEta(o.eta)} · ${t(`Get it by ${o.range}`, `${bnDateLabel(o.range)} এর মধ্যে পাবেন`)}</span></label>`).join("")}</fieldset><p class="muted"><small>${t(`Delivery is charged per store — each store ships its own parcel. Free standard delivery applies per store on store orders of ${cash(FREE_SHIP_THRESHOLD)} or more.`, `ডেলিভারি চার্জ প্রতি দোকানে নেওয়া হয় — প্রতিটি দোকান নিজের পার্সেল পাঠায়। প্রতি দোকানে ${cash(FREE_SHIP_THRESHOLD)} বা তার বেশি অর্ডারে স্ট্যান্ডার্ড ডেলিভারি বিনামূল্যে।`)}</small></p>${serverPaymentsError && !savedPayments.length ? `<div class="demo-note" role="alert"><p>${t("Couldn't load your saved payment methods — you may still have some. You can still pay with the methods below.", "আপনার সংরক্ষিত পেমেন্ট পদ্ধতি লোড করা যায়নি — আপনার পদ্ধতি থাকতে পারে। নিচের পদ্ধতিগুলো দিয়ে এখনও পেমেন্ট করতে পারবেন।")}</p><div class="pdp-shortcuts">${button("Try again", "payments-retry", "", "solid")}</div></div>` : ""}<fieldset class="ship-options-field" id="checkout-payment"><legend>${local("Payment method")}</legend>${paymentOptions.map((o) => `<label class="ship-option-row"><input type="radio" name="payment" value="${esc(o.value)}" ${o.checked ? "checked" : ""}> <span>${o.label}</span></label>`).join("")}</fieldset><p class="field-error" id="checkout-payment-error" role="alert" hidden></p>${savedPayments.length ? `<label class="facet-check"><input type="checkbox" name="savePayment"> ${local("Remember this payment method for next time")}</label><p class="muted"><small>${local("Sets the selected saved method as your default for next time.")}</small></p>` : ""}<button class="solid" ${!preview || preview.placeable === false || (typeof navigator !== "undefined" && navigator.onLine === false) ? "disabled" : ""}>${local("Place order")}</button></form><details class="checkout-add-address"><summary>${local("Add new address")}</summary><form class="suite-form" data-form="checkout-address" novalidate>${field("Label (e.g. Home)", "label", `maxlength="40" placeholder="${t("Home", "বাড়ি")}" autocomplete="off"`)}${field("Recipient name", "recipient", 'required maxlength="80" autocomplete="name" aria-describedby="checkout-address-recipient-error"')}<p class="field-error" id="checkout-address-recipient-error" data-checkout-error="recipient" hidden></p>${field("Phone", "phone", 'type="tel" required maxlength="20" autocomplete="tel" pattern="01[3-9][0-9]{8}" title="' + t("Enter a Bangladeshi mobile number, e.g. 01712345678 — do not use the +880 form", "বাংলাদেশি মোবাইল নম্বর লিখুন, যেমন ০১৭১২৩৪৫৬৭৮ — +৮৮০ ফর্মটি ব্যবহার করবেন না") + ' aria-describedby="checkout-address-phone-error"')}<p class="field-error" id="checkout-address-phone-error" data-checkout-error="phone" hidden></p><label for="add-address-country">${local("Country/region")}<select id="add-address-country" name="country" autocomplete="country-name" required><option value="Bangladesh" selected>${local("Bangladesh")}</option></select></label><label for="add-address-state">${local("State/Province")}<select id="add-address-state" name="state" autocomplete="address-level1" aria-describedby="checkout-address-state-error" required>${BD_DIVISIONS.map((d) => `<option value="${d}">${local(d)}</option>`).join("")}</select></label><p class="field-error" id="checkout-address-state-error" data-checkout-error="state" hidden></p><label for="add-address-city">${local("City")}<select id="add-address-city" name="city" autocomplete="address-level2">${deliveryCities.map((city) => `<option value="${city}">${local(city)}</option>`).join("")}</select></label>${field("Street, house/apartment/unit", "address", 'required maxlength="160" autocomplete="street-address" aria-describedby="checkout-address-address-error"')}<p class="field-error" id="checkout-address-address-error" data-checkout-error="address" hidden></p>${field("Apt, suite, unit, etc (optional)", "apt", 'maxlength="160" autocomplete="address-line2"')}${field("ZIP / postal code", "zip", 'required maxlength="20" autocomplete="postal-code" pattern="[A-Za-z0-9 \\-]{3,20}" title="' + t("3–20 letters, digits, spaces or hyphens, e.g. 1212", "৩–২০টি অক্ষর, সংখ্যা, স্পেস বা হাইফেন, যেমন ১২১২") + ' aria-describedby="checkout-address-zip-error"')}<p class="field-error" id="checkout-address-zip-error" data-checkout-error="zip" hidden></p><label class="facet-check"><input type="checkbox" name="makeDefault"> ${local("Make this my default address")}</label><button class="solid">${local("Save address")}</button></form></details></section><aside class="surface pad order-summary"><div class="small-heading"><h2>${local("Order summary")}</h2><a class="quiet summary-edit-link" href="${url("cart")}">${t("Edit cart", "কার্ট সম্পাদনা করুন")}</a></div><p class="summary-edit-links"><a href="#checkout-shipping-details">${t("Edit address", "ঠিকানা সম্পাদনা করুন")}</a> · <a href="#checkout-payment">${t("Edit payment", "পেমেন্ট সম্পাদনা করুন")}</a></p>${(serverCart?.stores ?? []).map((g) => `<p class="summary-store"><span>${esc(displayStoreName(g.store_name))}</span><strong>${money(g.store_subtotal ?? 0)}</strong></p>${g.lines.map((line) => `<p class="summary-line"><span><a href="${url("product", { id: line.product_id })}">${esc(line.product_name)}</a>${line.variant_name ? " · " + esc(line.variant_name) : ""} ${t(`× ${line.qty}`, `× ${bnDigits(line.qty)}`)}</span>${money(line.line_total ?? 0)}</p>`).join("")}`).join("")}<p><span>${local("Subtotal")}</span><strong id="checkout-subtotal">${preview ? money(preview.subtotal ?? 0) : "…"}</strong></p><p><span>${local("Delivery")}</span><strong id="checkout-shipping">${preview ? cash(preview.shipping_fee) : "…"}</strong></p><div id="checkout-shipping-by-store">${shippingByStoreHTML(preview)}</div><p><span>${local("Discount")}</span><strong id="checkout-discount">${preview ? (preview.discount_total ? "−" + cash(preview.discount_total) : cash(0)) : "…"}</strong></p><p><span>${local("Tax (VAT)")}</span><strong id="checkout-tax">${preview ? cash(0) : "…"}</strong></p><p><span>${coinsLoadError || !serverCoins ? t("Coins (balance unknown · 100 = ৳10)", "কয়েন (ব্যালেন্স অজানা · ১০০ = ৳১০)") : t(`Coins (${coinsBalance} available · 100 = ৳10)`, `কয়েন (${bnDigits(coinsBalance)}টি আছে · ১০০ = ৳১০)`)}</span><strong id="checkout-coins">${preview ? (preview.coins_discount ? "−" + cash(preview.coins_discount) : cash(0)) : "…"}</strong></p><label class="facet-check"><input type="checkbox" id="use-coins" ${useCoins && coinsBalance >= 100 ? "checked" : ""}${!serverCoins || coinsBalance < 100 ? " disabled" : ""}> ${local("Use my coins at checkout")}</label>${couponOriginReservePx && !couponOriginNote() ? `<p class="muted" id="coupon-origin-reserve" aria-hidden="true" style="min-height:${couponOriginReservePx}px"></p>` : ""}${serverCoins && coinsBalance < 100 ? `<p class="muted"><small>${t(`You need at least 100 coins to use them at checkout — you have ${coinsBalance}.`, `চেকআউটে কয়েন ব্যবহার করতে কমপক্ষে ১০০ কয়েন লাগবে — আপনার ${bnDigits(coinsBalance)}টি কয়েন আছে।`)}</small></p>` : ""}<p><strong>${local("Total")}</strong><strong id="checkout-total">${preview ? cash(preview.total) : "…"}</strong></p><p class="muted"><small>${local("Safe payments · Secure personal details — no real payment is taken.")}</small></p><p class="muted"><small id="checkout-placeable">${preview && preview.placeable === false ? esc(preview.placeable_reason ?? "") : ""}</small></p>${couponOriginNote() ? `<p class="muted" id="coupon-origin-note"><small>${esc(couponOriginNote())}</small></p>` : `<p class="muted" id="coupon-origin-note" hidden></p>`}<details class="promo-collapse"><summary>${local("Enter promo code")}</summary><form class="suite-form" data-form="coupon" novalidate><label>${local("Promo code")}<input name="code" maxlength="20" placeholder="${local("Enter a code")}" value=""></label><button class="quiet">${local("Apply code")}</button><small id="coupon-status" class="muted" role="status"></small></form></details><div id="applied-coupons">${appliedCouponsHTML()}</div>${protectionBox()}</aside></div>`
  );
}
function fillCheckoutAddress() {
  const addr = checkoutAddressRecord();
  if (!addr) return;
  const form = main.querySelector('[data-form="checkout"]');
  if (!form) return;
  const setVal = (name, val) => { const el = form.querySelector(`[name="${name}"]`); if (el) el.value = val ?? ""; };
  setVal("recipient", addr.recipient);
  setVal("phone", addr.phone ?? "");
  setVal("address", addr.address_line);
  const citySel = $("checkout-city");
  if (citySel && addr.city) citySel.value = addr.city;
  /* Slice B1: server fields win; legacy device extras fill the gaps
     on rows saved before the fields existed. */
  const ex = checkoutAddressExtras(addr.id);
  setVal("country", addressField(addr, ex, "country", "country") || "Bangladesh");
  setVal("state", CITY_DIVISION[addr.city] ?? (addressField(addr, ex, "state", "state") || "Dhaka"));
  setVal("zip", addressField(addr, ex, "postal_code", "zip"));
  setVal("apt", addressField(addr, ex, "address_line_2", "apt"));
  const def = form.querySelector('[name="makeDefault"]');
  if (def) def.checked = Boolean(addr.is_default);
}

function justPlacedBanner() {
  const placed = p.get("placed");
  if (!placed) return "";
  return `<p class="demo-note">${t(`Order ${esc(placed)} placed — no payment was taken. It appears below.`, `অর্ডার ${esc(placed)} দেওয়া হয়েছে — কোনো পেমেন্ট নেওয়া হয়নি। নিচে দেখা যাচ্ছে।`)}</p>`;
}

/* Order confirmation redesign (2026-12-11, user package): reference
   layout — hero, 3-column summary, payment notice, 5-step timeline,
   items + Buyer Protection side by side, CTA row, app banner.
   Data: serverPlacedOrders (GET /orders, matched by placed numbers —
   nothing trusted from the URL) + serverOrderDetails (items/history)
   + serverPlacedItemImages (public product detail thumbnails, only
   while the product is still active; otherwise an icon fallback).
   No payment_status exists in the API and Nook takes no real
   payments, so the notice never claims payment received. Backend
   statuses placed/confirmed/shipped/delivered/completed/cancelled
   map onto Placed/Processing/Shipped/Out for Delivery/Delivered;
   there is no out-for-delivery status, so that step is never marked
   complete from data we do not have. */
let serverPlacedItemImages = {};
let serverOrderItemImages = {}; /* My Orders redesign: first-item thumbnails by product id */
const ocIcon = (paths, size = 20) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const OC_SHIELD = '<path d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6z"/><path d="M9 12l2 2 4-4"/>';
const OC_COPY = '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>';
const OC_CHECK = '<path d="M4 12.5l5 5L20 6.5"/>';
const OC_HEADSET = '<path d="M4 13a8 8 0 0 1 16 0"/><rect x="3" y="13" width="4" height="6" rx="2"/><rect x="17" y="13" width="4" height="6" rx="2"/><path d="M19 19a3 3 0 0 1-3 3h-3"/>';
const OC_BAG = '<path d="M5 8h14l-1 12a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2z"/><path d="M8.5 10V6a3.5 3.5 0 0 1 7 0v4"/>';

function ocArtwork(cancelled) {
  /* Document + check + Nook bag, pure CSS/SVG (reference motif). */
  return `<div class="oc-art${cancelled ? " oc-art-cancelled" : ""}" aria-hidden="true"><span class="oc-art-blob"></span><span class="oc-art-doc"><span class="oc-art-line"></span><span class="oc-art-line short"></span><span class="oc-art-line"></span><span class="oc-art-check">${ocIcon(cancelled ? '<path d="M6 6l12 12M18 6L6 18"/>' : OC_CHECK, 26)}</span></span><span class="oc-art-bag"><span class="oc-art-bag-handle"></span><strong>nook.</strong></span>${cancelled ? "" : '<span class="oc-spark s1"></span><span class="oc-spark s2"></span><span class="oc-spark s3"></span><span class="oc-spark s4"></span>'}</div>`;
}

function ocPaymentNotice(o) {
  const method = String(o.payment_method ?? "").toLowerCase();
  const body =
    method === "cod"
      ? t("Cash on delivery — no payment was taken. Pay the courier when your order arrives.", "ক্যাশ অন ডেলিভারি — কোনো পেমেন্ট নেওয়া হয়নি। অর্ডার পৌঁছালে কুরিয়ারকে টাকা দিন।")
      : method
        ? t(`${esc(paymentMethodLabel(o.payment_method))} selected — no real payment was taken. Nook payments are not live yet.`, `${esc(paymentMethodLabel(o.payment_method))} বেছে নেওয়া হয়েছে — কোনো আসল পেমেন্ট নেওয়া হয়নি। নুকের পেমেন্ট এখনো চালু হয়নি।`)
        : t("No payment was taken.", "কোনো পেমেন্ট নেওয়া হয়নি।");
  return `<p class="oc-pay-note">${ocIcon(OC_SHIELD, 18)}<span>${body}</span></p>`;
}

function ocTimeline(o, detail) {
  if (o.status === "cancelled")
    return `<section class="surface oc-card oc-cancelled-note"><h2>${t("Order cancelled", "অর্ডার বাতিল হয়েছে")}</h2><p class="muted">${t("This order was cancelled, so it will not be delivered and Buyer Protection coverage does not apply.", "এই অর্ডারটি বাতিল করা হয়েছে, তাই এটি ডেলিভারি হবে না এবং ক্রেতা সুরক্ষা প্রযোজ্য নয়।")}</p></section>`;
  const steps = [
    ["placed", "Order Placed", "অর্ডার দেওয়া হয়েছে"],
    ["confirmed", "Processing", "প্রসেসিং চলছে"],
    ["shipped", "Shipped", "পাঠানো হয়েছে"],
    ["out_for_delivery", "Out for Delivery", "ডেলিভারির জন্য বের হয়েছে"],
    ["delivered", "Delivered", "ডেলিভারি হয়েছে"],
  ];
  const rank = { placed: 0, confirmed: 1, shipped: 2, delivered: 4, completed: 4 }[o.status] ?? 0;
  const at = {};
  for (const h of detail?.history ?? []) if (!at[h.status]) at[h.status] = h.at;
  if (at.completed && !at.delivered) at.delivered = at.completed;
  const eta = orderEta(o);
  return `<section class="surface oc-card oc-timeline-card"><h2 class="oc-sr-only">${t("Delivery progress", "ডেলিভারির অগ্রগতি")}</h2><ol class="oc-timeline" style="--oc-progress:${(rank / 4) * 100}%">${steps
    .map(([key, en, bn], i) => {
      const state = o.status === "completed" || i < rank ? "done" : i === rank ? "current" : "todo";
      const when = at[key] ? fmtOrderDate(new Date(at[key])) : i === 4 && eta && rank < 4 ? t(`Get it by ${esc(eta)}`, `${bnDateLabel(eta)} এর মধ্যে পাবেন`) : "";
      return `<li class="oc-step ${state}"${state === "current" ? ' aria-current="step"' : ""}><span class="oc-step-dot">${state === "done" || (state === "current" && at[key]) ? ocIcon(OC_CHECK, 15) : t(String(i + 1), bnDigits(i + 1))}</span><span class="oc-step-label">${t(en, bn)}</span>${when ? `<span class="oc-step-when">${when}</span>` : ""}<span class="oc-sr-only">${state === "done" ? t("(completed)", "(সম্পন্ন)") : state === "current" ? t("(current status)", "(বর্তমান অবস্থা)") : t("(upcoming)", "(আসছে)")}</span></li>`;
    })
    .join("")}</ol>${(() => { const line = orderEtaLine(o); return line.includes("delayed") || line.includes("দেরি") ? `<div class="oc-eta">${line}</div>` : ""; })()}</section>`;
}

function ocOrderBlock(o) {
  const detail = serverOrderDetails[o.id];
  const items = detail?.items ?? null;
  const cancelled = o.status === "cancelled";
  const statusNote = {
    placed: t("We've received your order.", "আমরা আপনার অর্ডার পেয়েছি।"),
    confirmed: t("The seller confirmed your order and is preparing it.", "বিক্রেতা আপনার অর্ডার নিশ্চিত করেছেন এবং প্রস্তুত করছেন।"),
    shipped: t("Your order is on its way.", "আপনার অর্ডার পথে আছে।"),
    delivered: t("Your order was delivered.", "আপনার অর্ডার ডেলিভারি হয়েছে।"),
    completed: t("Your order is complete.", "আপনার অর্ডার সম্পন্ন হয়েছে।"),
    cancelled: t("This order was cancelled.", "এই অর্ডারটি বাতিল করা হয়েছে।"),
  }[o.status] ?? "";
  const itemRows = items
    ? items
        .map((it) => {
          const entry = it.product_id ? serverPlacedItemImages[it.product_id] : null;
          const thumb = entry ? productImage(entry, it.name, 'loading="lazy"') : `<span class="oc-item-fallback" aria-hidden="true">${ico("package")}</span>`;
          const name = it.product_id && entry ? `<a href="${url("product", { id: it.product_id })}">${esc(it.name)}</a>` : esc(it.name);
          return `<li class="oc-item"><span class="oc-item-thumb">${thumb}</span><span class="oc-item-copy"><strong>${name}</strong><small>${it.variant_name ? esc(it.variant_name) + " · " : ""}${t(`Qty: ${it.qty}`, `পরিমাণ: ${bnDigits(it.qty)}`)} · ${cash(it.unit_price)} ${t("each", "প্রতিটি")}</small></span><strong class="oc-item-total">${money(it.line_total)}</strong></li>`;
        })
        .join("")
    : "";
  return `<div class="oc-order">
    <section class="surface oc-card oc-summary" aria-label="${t("Order summary", "অর্ডারের সারসংক্ষেপ")}">
      <div class="oc-summary-col">
        <span class="oc-summary-label">${t("Order Number", "অর্ডার নম্বর")}</span>
        <span class="oc-order-number"><strong>${esc(o.order_number)}</strong><button type="button" class="oc-copy" data-do="copy-order-number" data-value="${esc(o.order_number)}" aria-label="${t(`Copy order number ${esc(o.order_number)}`, `অর্ডার নম্বর ${esc(o.order_number)} কপি করুন`)}">${ocIcon(OC_COPY, 16)}<span class="oc-copy-text">${t("Copy", "কপি")}</span></button></span>
        <span class="oc-summary-sub">${o.placed_at ? fmtOrderDate(new Date(o.placed_at)) : ""}${o.city ? ` · ${esc(local(cityOnly(o.city)))}` : ""}${detail?.store_name ? ` · ${esc(displayStoreName(detail.store_name))}` : ""}</span>
      </div>
      <div class="oc-summary-col">
        <span class="oc-summary-label">${t("Total Amount", "মোট পরিমাণ")}</span>
        <strong class="oc-total">${money(o.total)}</strong>
        <span class="oc-summary-sub">${esc(paymentMethodLabel(o.payment_method))}${o.shipping_fee ? ` · ${t("Delivery", "ডেলিভারি")} ${cash(o.shipping_fee)}` : ""}</span>
      </div>
      <div class="oc-summary-col oc-summary-status">
        <span class="oc-status-chip${cancelled ? " cancelled" : ""}"><span class="oc-status-dot" aria-hidden="true"></span>${esc(orderStatusLabel(o.status))}</span>
        ${statusNote ? `<span class="oc-summary-sub">${statusNote}</span>` : ""}
      </div>
    </section>
    ${cancelled ? "" : ocPaymentNotice(o)}
    ${ocTimeline(o, detail)}
    <div class="oc-detail-grid">
      <section class="surface oc-card">
        <h2 class="oc-card-title"><span class="oc-title-icon">${ico("package")}</span>${items ? t(`Order Items (${items.length})`, `অর্ডারের পণ্য (${bnDigits(items.length)})`) : t("Order Items", "অর্ডারের পণ্য")}</h2>
        ${items ? (items.length ? `<ul class="oc-items">${itemRows}</ul>` : `<p class="muted">${local("No items recorded for this order.")}</p>`) : `<p class="muted">${local("Items couldn't be loaded for this order.")}</p>`}
      </section>
      <section class="surface oc-card oc-protection">
        <h2 class="oc-card-title"><span class="oc-title-icon">${ocIcon(OC_SHIELD, 20)}</span>${local("Buyer Protection")}</h2>
        <div class="oc-protection-body"><span class="oc-protection-shield" aria-hidden="true">${ocIcon(OC_SHIELD, 44)}</span><p class="muted">${cancelled ? t("This order was cancelled, so Buyer Protection coverage does not apply.", "এই অর্ডারটি বাতিল করা হয়েছে, তাই ক্রেতা সুরক্ষা প্রযোজ্য নয়।") : local("Full refund if your order doesn’t arrive or isn’t as described. Coverage lasts 15 days after delivery for general issues, and 90 days for non-receipt. No real payment is taken on Nook.")}</p></div>
        <p class="oc-protection-action"><a class="quiet" href="${url("protection")}">${t("Learn More", "আরও জানুন")} <svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></a></p>
      </section>
    </div>
    <nav class="oc-actions" aria-label="${t("Order actions", "অর্ডারের অ্যাকশন")}">
      <button type="button" class="solid oc-action-primary" data-do="track" data-value="${esc(o.id)}">${ocIcon(OC_BAG, 18)}${t("Track Your Order", "অর্ডার ট্র্যাক করুন")}<svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></button>
      <a class="quiet" href="/">${ico("house")}${local("Continue shopping")}</a>
      <a class="quiet" href="${url("contact")}">${ocIcon(OC_HEADSET, 18)}${t("Contact Support", "সাপোর্টে যোগাযোগ করুন")}</a>
    </nav>
  </div>`;
}

function confirmationPage() {
  if (!authedNow) return signInEmpty("Order confirmation", "Sign in to see your order confirmation.");
  const placed = serverPlacedOrders ?? [];
  if (!placed.length)
    return (
      crumb(["Orders", url("orders")], "Order confirmation") +
      empty(
        "Order not found",
        "This confirmation link has no orders attached, or the orders couldn't be loaded.",
        actionLink("View orders", url("orders")) + link("Continue shopping", "/", "quiet"),
      )
    );
  const allCancelled = placed.every((o) => o.status === "cancelled");
  return (
    crumb(["Orders", url("orders")], "Order confirmation") +
    `<div class="oc-page">
      <section class="oc-hero">
        ${ocArtwork(allCancelled)}
        <div class="oc-hero-copy">
          <h1>${allCancelled ? t("Order Cancelled", "অর্ডার বাতিল হয়েছে") : t("Order Confirmed!", "অর্ডার নিশ্চিত হয়েছে!")}</h1>
          <p>${allCancelled ? t("This order was cancelled. No payment was taken.", "এই অর্ডারটি বাতিল করা হয়েছে। কোনো পেমেন্ট নেওয়া হয়নি।") : t("Thank you for shopping with Nook. Your order has been placed successfully. No payment was taken.", "নুকে কেনাকাটার জন্য ধন্যবাদ। আপনার অর্ডার সফলভাবে দেওয়া হয়েছে। কোনো পেমেন্ট নেওয়া হয়নি।")}</p>
        </div>
      </section>
      ${placed.map(ocOrderBlock).join("")}
      <section class="oc-app-banner" aria-label="${t("Nook app", "নুক অ্যাপ")}">
        <span class="oc-app-phone" aria-hidden="true"><span class="oc-app-screen"><strong>nook.</strong><span></span><span></span><span class="short"></span></span></span>
        <div class="oc-app-copy">
          <h2>${t("Shop on the Go!", "চলতে চলতে কেনাকাটা!")}</h2>
          <p>${t("The Nook app is coming soon — shop on the website for now.", "নুক অ্যাপ শীঘ্রই আসছে — আপাতত ওয়েবসাইটে কেনাকাটা করুন।")}</p>
        </div>
        <div class="oc-app-badges"><span>${local("App Store — coming soon")}</span><span>${local("Google Play — coming soon")}</span></div>
      </section>
    </div>`
  );
}

/* Loop 18 F-8: the order-detail dispute section — mirrors the
   Disputes tab's counter-offer controls (same data-do actions, same
   POST /disputes/:id/counter-offer/accept|reject endpoints behind
   them), so a pending counter-offer can be accepted or rejected here
   without going to the tab. serverDisputes is already loaded for the
   order view, so the confirm modal finds the dispute. */
function orderDisputeSection(dispute, order) {
  if (!dispute) return "";
  const counterPending = dispute.counter_offer_status === "pending" && dispute.counter_offer_amount != null;
  const goodsTotal = (order.items ?? []).reduce((s, it) => s + (it.line_total ?? 0), 0);
  return `<h3>${local("Dispute")}</h3><p>${esc(disputeTypeLabel(dispute.type))} · ${esc(disputeStatusLabel(dispute.status))} · ${t(`Opened ${esc(escDhakaDay(dispute.created_at))}`, `খোলা হয়েছে ${esc(bnDateLabel(escDhakaDay(dispute.created_at)))}`)}</p>${dispute.reason ? `<p class="muted">${esc(disputeReasonLabel(dispute.reason))}</p>` : ""}${counterPending ? `<p><strong>${t(`Counter-offer: ${cash(dispute.counter_offer_amount)} partial refund`, `পাল্টা প্রস্তাব: ${cash(dispute.counter_offer_amount)} আংশিক ফেরত`)}</strong> — ${t("the seller proposed this instead of a full refund", "বিক্রেতা সম্পূর্ণ ফেরতের বদলে এটি প্রস্তাব করেছেন")}${t(` (full refund would cover the goods total, ${cash(goodsTotal)} — shipping is not refunded)`, ` (সম্পূর্ণ ফেরত পণ্যের মোট মূল্য ${cash(goodsTotal)} কভার করত — শিপিং ফেরত দেওয়া হয় না)`)}.</p><div class="pdp-shortcuts">${button("Accept counter-offer", "dispute-counter-accept", dispute.id, "solid")}${button("Reject counter-offer", "dispute-counter-reject", dispute.id, "quiet")}</div>` : dispute.counter_offer_status && dispute.counter_offer_amount != null ? `<p class="muted"><small>${t(`Counter-offer ${cash(dispute.counter_offer_amount)} — ${counterOfferStatusLabel(dispute.counter_offer_status)}.`, `পাল্টা প্রস্তাব ${cash(dispute.counter_offer_amount)} — ${counterOfferStatusLabel(dispute.counter_offer_status)}।`)}</small></p>` : ""}<p class="muted"><small>${link("View in Disputes tab", url("orders", { tab: "disputes" }), "quiet")}</small></p>`;
}

/* PK-E (§2 #12): order detail — reads GET /orders/:id + /protection. */
function orderDetailPage() {
  if (!authedNow) return signInEmpty("Order details", "Sign in to see this order.");
  const d = serverOrderDetail;
  if (!d)
    return (
      crumb(["Orders", url("orders")], "Order details") +
      empty(
        "Order not found",
        "This order couldn't be loaded. It may belong to another account.",
        actionLink("View orders", url("orders")),
      )
    );
  const status = d.status;
  const isDelivered = status === "delivered" || status === "completed";
  const canCancel = status === "placed" || status === "confirmed";
  /* Slice B2: only a shipped/delivered order can be confirmed received
     (POST /orders/:id/confirm-receipt → completed, +5 delivery coins
     once per order). P1 wave 2: the button is hidden while merely
     shipped — receipt can only be confirmed once delivered. */
  const canConfirmReceipt = status === "delivered";
  const dispute = (serverDisputes ?? []).find((x) => x.order_id === d.id);
  const prot = serverOrderProtection;
  const eta = orderEta(d);
  /* Slice B2: carrier + tracking_number live on the order row (the
     seller sends them when marking the order shipped); the history
     note is only a fallback for older orders. */
  const track = trackingFromHistory(d);
  const coverageDays = prot?.coverage_ends_at ? Math.max(0, Math.ceil((new Date(prot.coverage_ends_at).getTime() - Date.now()) / 864e5)) : null;
  const nonReceiptDays = prot?.non_receipt_coverage_ends_at ? Math.max(0, Math.ceil((new Date(prot.non_receipt_coverage_ends_at).getTime() - Date.now()) / 864e5)) : null;
  const generalDays = prot?.protection_days_general ?? 15;
  const nonReceiptWindow = prot?.protection_days_non_receipt ?? 90;
  const shipBy = d.ship_by ? String(d.ship_by).slice(0, 10) : null;
  /* W3: protection actions as a sentence ("You can open a dispute.")
     instead of the list fragment "You can: dispute." */
  const protActionWords = { refund: ["ask for a refund", "ফেরত চাইতে"], return: ["return the item", "পণ্যটি ফেরত দিতে"], dispute: ["open a dispute", "বিরোধ খুলতে"] };
  const protActionsEn = (prot?.eligible_actions ?? []).map((a) => protActionWords[a]?.[0] ?? a);
  const protActionsBn = (prot?.eligible_actions ?? []).map((a) => protActionWords[a]?.[1] ?? a);
  const joinOr = (items, or) => items.length > 1 ? items.slice(0, -1).join(", ") + or + items[items.length - 1] : (items[0] ?? "");
  const protectionActionsLine = protActionsEn.length
    ? t(`You can ${joinOr(protActionsEn, " or ")}.`, `আপনি ${joinOr(protActionsBn, " বা ")} পারবেন।`) + " "
    : "";
  return (
    crumb(["Orders", url("orders")], "Order details") +
    heading(d.order_number, `${d.store_name ? esc(displayStoreName(d.store_name)) + " · " : ""}${d.placed_at ? fmtOrderDate(new Date(d.placed_at)) : ""}`) +
    `<div class="split summary-split"><section class="surface pad">${nkOrderTimeline(status, d.history, d.placed_at)}<div class="small-heading"><div><h2>${local("Items")}</h2></div>${badge(orderStatusLabel(status), status === "cancelled" ? "red" : "")}</div>${(d.items ?? []).map((it) => `<p>${esc(it.name)}${it.variant_name ? " · " + esc(it.variant_name) : ""} ${t(`× ${it.qty}`, `× ${bnDigits(it.qty)}`)} — ${money(it.line_total)} <small class="muted">(${cash(it.unit_price)} ${t("each", "প্রতিটি")})</small>${isDelivered ? ` ${link("Review", url("product", { id: it.product_id ?? "" }), "quiet")}` : ""}</p>`).join("") || `<p class="muted">${local("No items recorded for this order.")}</p>`}${canCancel ? (shipBy ? `<p class="muted"><small>${t(`Seller must ship by ${esc(fmtShortDate(shipBy))} — an order still unshipped past that date is auto-cancelled.`, `বিক্রেতাকে ${esc(fmtShortDate(shipBy))}-এর মধ্যে পাঠাতে হবে — সেই তারিখের মধ্যে না পাঠালে অর্ডারটি স্বয়ংক্রিয়ভাবে বাতিল হবে।`)}</small></p>` : `<p class="muted"><small>${local("No ship-by deadline is set for this order — the seller has no processing deadline to meet, and no auto-cancel applies yet.")}</small></p>`) : ""}<h3>${local("Delivery")}</h3><p class="muted"><small>${t(`Deliver to ${esc(d.recipient ?? "")}${d.phone ? " · " + esc(d.phone) : ""}${d.address ? " — " + esc(d.address) : ""}${deliverToCity(d.address, d.city)}`, `প্রাপক: ${esc(d.recipient ?? "")}${d.phone ? " · " + esc(d.phone) : ""}${d.address ? " — " + esc(d.address) : ""}${deliverToCity(d.address, d.city)}`)}</small></p><p class="muted"><small>${t(`Delivery: ${esc(shipMethodLabel(d.shipping_method))} · Shipping ${cash(d.shipping_fee)}`, `ডেলিভারি: ${esc(shipMethodLabel(d.shipping_method))} · শিপিং ${cash(d.shipping_fee)}`)}</small></p>${orderEtaLine(d)}${track ? `<p class="muted"><small>${t(`Tracking: ${track.courier ? esc(track.courier) + " · " : ""}${esc(track.number)}`, `ট্র্যাকিং: ${track.courier ? esc(track.courier) + " · " : ""}${esc(track.number)}`)}</small></p>` : status === "cancelled" ? "" : `<p class="muted"><small>${local("No tracking number has been added for this order yet.")}</small></p>`}<div class="pdp-shortcuts">${button("Track order", "track", d.id)}${button("Invoice", "invoice", d.id)}${canCancel ? button("Cancel order", "cancel-order", d.id) : ""}${canConfirmReceipt ? button("Confirm receipt", "confirm-receipt", d.id, "solid") : ""}${dispute ? badge(t(`Dispute: ${disputeStatusLabel(dispute.status)}`, `বিরোধ: ${disputeStatusLabel(dispute.status)}`), "red") : status === "cancelled" ? "" : button("Open dispute", "dispute", d.id)}${isDelivered ? button("Request a return", "return", d.id) : ""}${button("Reorder", "reorder", d.id)}</div>${orderDisputeSection(dispute, d)}${status === "shipped" ? `<p class="muted"><small>${local("Only the seller can cancel after shipping — contact the seller via a dispute if there's a problem.")}</small></p>` : ""}</section><aside class="surface pad order-summary"><h2>${local("Order summary")}</h2><p><span>${local("Subtotal")}</span><strong>${money((d.items ?? []).reduce((s, it) => s + (it.line_total ?? 0), 0))}</strong></p>${d.shipping_fee ? `<p><span>${local("Delivery")}</span><strong>${cash(d.shipping_fee)}</strong></p>` : ""}${d.discount_total ? `<p><span>${local("Discount")}</span><strong>−${cash(d.discount_total)}</strong></p>` : ""}${d.tax ? `<p><span>${local("Tax (VAT)")}</span><strong>${cash(d.tax)}</strong></p>` : ""}${d.coins_discount ? `<p><span>${local("Coins")}</span><strong>−${cash(d.coins_discount)}</strong></p>` : ""}${(d.refund_total ?? 0) > 0 ? `<p><span>${local("Refund")}</span><strong>−${cash(d.refund_total)}</strong></p><p><span>${local("Total after refund")}</span><strong>${money(Math.max(0, (d.total ?? 0) - d.refund_total))}</strong></p>` : ""}<p><strong>${local("Total")}</strong><strong>${money(d.total)}</strong></p><p class="muted"><small>${t(`Paid with ${esc(paymentMethodLabel(d.payment_method))}. No real payment was taken.`, `${esc(paymentMethodLabel(d.payment_method))} দিয়ে পেমেন্ট করা হয়েছে। কোনো আসল পেমেন্ট নেওয়া হয়নি।`)}</small></p><h3>${local("Buyer Protection")}</h3>${status === "cancelled" ? `<p class="muted">${t("This order was cancelled, so Buyer Protection coverage does not apply.", "এই অর্ডারটি বাতিল করা হয়েছে, তাই ক্রেতা সুরক্ষা প্রযোজ্য নয়।")}</p>` : prot ? `<p>${prot.covered ? t(`Covered — ${coverageDays} day${coverageDays === 1 ? "" : "s"} of general protection left.`, `সুরক্ষিত — সাধারণ সুরক্ষার ${bnDigits(coverageDays)} দিন বাকি।`) : esc(protectionNoteText(prot))}</p><p class="muted"><small>${protectionActionsLine}${t(`General issues: ${generalDays} days after delivery`, `সাধারণ সমস্যা: ডেলিভারির পর ${bnDigits(generalDays)} দিন`)}${coverageDays != null ? ` (${t(`${coverageDays} day${coverageDays === 1 ? "" : "s"} left`, `${bnDigits(coverageDays)} দিন বাকি`)})` : ""} · ${t(`Non-receipt: ${nonReceiptWindow} days`, `না পাওয়া: ${bnDigits(nonReceiptWindow)} দিন`)}${nonReceiptDays != null ? ` (${t(`${nonReceiptDays} day${nonReceiptDays === 1 ? "" : "s"} left`, `${bnDigits(nonReceiptDays)} দিন বাকি`)})` : ""} — ${textLink("Return & refund policy", url("returns-policy"))}.</small></p>` : `<p class="muted">${local("Protection status couldn't be loaded.")}</p>`}</aside></div>`
  );
}

/* PK-E (X-08/X-09/X-11): standalone Return & Refund policy page, built
   to the live AliExpress evidence. The windows shown are AliExpress's;
   Nook's own protection now matches them (slice B2, X-09): 15 days
   general / 90 days non-receipt after delivery. */
/* L15 W1: Return & Refund policy body now fully Bengali in BN mode.
   Plain strings go through local() dictionary keys; the five sentences
   carrying <strong> markup use t() (same pattern as the dispute clock)
   so the Bengali word order stays natural instead of fragmenting the
   sentence into three keys. No policy term changed — EN wording is the
   source, BN is a translation of it. */
function returnsPolicyPage() {
  /* D4 (file_2.md §7): public Returns & Refunds policy — distinct from
     the transactional Orders → Disputes tab. Every number below is
     already published on Nook (Buyer Protection 15 days general /
     90 days non-receipt, refunds 3–10 working days to the original
     payment method, the free-returns exclusions table from help.js,
     the 5-day seller-response clock); nothing new is promised here.
     Unconfirmed operational decisions (who pays return shipping,
     pickup/drop-off, inspection, cancellation windows beyond what the
     order flow already does) live in RETURNS_POLICY_REVIEW.md and are
     deliberately not stated as policy. All copy is t("EN", "BN"). */
  const sec = (en, bn, body, cls = "") =>
    `<section class="surface pad ${cls}"><h2>${t(en, bn)}</h2>${body}</section>`;
  const faq = (en, bn, body) => `<details><summary>${t(en, bn)}</summary>${body}</details>`;
  const ordersLink = `<a class="solid" href="${url("orders")}">${t("View Orders / Request a Return", "অর্ডার দেখুন / ফেরতের আবেদন করুন")}</a>`;
  const disputesLink = `<a class="quiet" href="${url("orders", { tab: "disputes" })}">${t("Track a return or dispute", "ফেরত বা বিরোধের অবস্থা দেখুন")}</a>`;
  return (
    crumb(t("Returns & Refunds", "ফেরত ও রিফান্ড")) +
    `<div class="suite-heading"><div><h1>${t("Returns & Refunds", "ফেরত ও রিফান্ড")}</h1><p>${t("How to return an item, what Buyer Protection covers, and when a refund arrives.", "কীভাবে পণ্য ফেরত দেবেন, ক্রেতা সুরক্ষায় কী কভার হয় এবং রিফান্ড কখন পৌঁছায়।")}</p></div></div>` +
    `<div class="policy-body">` +
    sec("How a return works", "ফেরত কীভাবে কাজ করে",
      `<ol><li>${t("<strong>Check eligibility.</strong> Look at the order and the Buyer Protection window below — 15 days after delivery for general issues, 90 days for non-receipt.", "<strong>যোগ্যতা যাচাই করুন।</strong> অর্ডারটি ও নিচের ক্রেতা সুরক্ষার সময়সীমা দেখুন — সাধারণ সমস্যার জন্য ডেলিভারির পর ১৫ দিন, না পাওয়ার ক্ষেত্রে ৯০ দিন।")}</li><li>${t("<strong>Request from the order.</strong> Open the delivered order and choose <strong>Request a return</strong> (or <strong>Open dispute</strong>), then pick the items, the reason, and refund only or return &amp; refund.", "<strong>অর্ডার থেকে আবেদন করুন।</strong> ডেলিভারি হওয়া অর্ডারটি খুলে <strong>ফেরতের আবেদন করুন</strong> (অথবা <strong>বিরোধ খুলুন</strong>) বেছে নিন, তারপর পণ্য, কারণ এবং শুধু রিফান্ড নাকি ফেরত ও রিফান্ড তা ঠিক করুন।")}</li><li>${t("<strong>Follow the status.</strong> The request lives on the order as a dispute. Reply there, follow any return instructions, and watch the status until it is resolved.", "<strong>অবস্থা অনুসরণ করুন।</strong> আবেদনটি অর্ডারের বিরোধ হিসেবে থাকে। সেখানে উত্তর দিন, ফেরতের নির্দেশনা থাকলে তা অনুসরণ করুন এবং সমাধান না হওয়া পর্যন্ত অবস্থা দেখুন।")}</li></ol><div class="pdp-shortcuts">${ordersLink}${disputesLink}</div>`) +
    sec("Return eligibility", "ফেরতের যোগ্যতা",
      `<p>${t("Buyer Protection on Nook covers <strong>15 days after delivery</strong> for general issues — for example an item that is damaged or not as described — and <strong>90 days</strong> for non-receipt, when an order does not arrive. Report the issue inside that window, from the order it belongs to.", "নুকে ক্রেতা সুরক্ষা সাধারণ সমস্যার ক্ষেত্রে — যেমন পণ্য ক্ষতিগ্রস্ত হলে বা বিবরণ অনুযায়ী না হলে — ডেলিভারির পর <strong>১৫ দিন</strong> এবং অর্ডার না পৌঁছালে (না পাওয়ার ক্ষেত্রে) <strong>৯০ দিন</strong> কভার করে। এই সময়সীমার মধ্যে, সংশ্লিষ্ট অর্ডার থেকেই সমস্যাটি জানান।")}</p><ul><li>${t("A return can be requested on a delivered order with <strong>Request a return</strong>; other problems can be raised with <strong>Open dispute</strong> on the order.", "ডেলিভারি হওয়া অর্ডারে <strong>ফেরতের আবেদন করুন</strong> দিয়ে ফেরত চাওয়া যায়; অন্য সমস্যা অর্ডারে <strong>বিরোধ খুলুন</strong> দিয়ে জানানো যায়।")}</li><li>${t("Only one dispute can be open per order at a time, so settle an open one before starting another for the same order.", "প্রতি অর্ডারে একবারে একটি মাত্র বিরোধ খোলা থাকতে পারে, তাই একই অর্ডারের জন্য আরেকটি শুরু করার আগে খোলা বিরোধটি মিটিয়ে নিন।")}</li><li>${t("You need to be signed in to request a return or open a dispute, so the request is attached to your account and order.", "ফেরতের আবেদন করতে বা বিরোধ খুলতে সাইন ইন থাকতে হবে, যাতে আবেদনটি আপনার অ্যাকাউন্ট ও অর্ডারের সঙ্গে যুক্ত থাকে।")}</li></ul>`) +
    sec("Items that cannot be returned", "যেসব পণ্য ফেরত দেওয়া যায় না",
      `<p>${t("Nook does not publish a list of items that can never be returned. What is published is where <strong>free returns do not apply</strong>:", "কোন পণ্য কখনোই ফেরত দেওয়া যাবে না, এমন কোনো তালিকা নুক প্রকাশ করে না। যা প্রকাশিত আছে তা হলো কোথায় <strong>বিনামূল্যে ফেরত প্রযোজ্য নয়</strong>:")}</p><div class="policy-table-wrap"><table class="commerce-table policy-table"><thead><tr><th scope="col">${t("Category", "বিভাগ")}</th><th scope="col">${t("Examples", "উদাহরণ")}</th></tr></thead><tbody><tr><td>${t("Formal clothing", "ফরমাল পোশাক")}</td><td>${t("Dresses, suits, formal attire", "ড্রেস, স্যুট, ফরমাল পোশাক")}</td></tr><tr><td>${t("Hair", "চুল")}</td><td>${t("Human hair wigs", "মানুষের চুলের উইগ")}</td></tr><tr><td>${t("Accessories &amp; luggage", "অনুষঙ্গ ও লাগেজ")}</td><td>${t("Shoes, bags &amp; luggage", "জুতা, ব্যাগ ও লাগেজ")}</td></tr><tr><td>${t("Electronics", "ইলেকট্রনিকস")}</td><td>${t("Phones, laptops, tablets, projectors, 3D printers, earphones, smart watches, gaming consoles", "ফোন, ল্যাপটপ, ট্যাবলেট, প্রজেক্টর, 3D প্রিন্টার, ইয়ারফোন, স্মার্ট ঘড়ি, গেমিং কনসোল")}</td></tr></tbody></table></div><p>${t("Being in this table does not remove Buyer Protection: if such an item arrives damaged or not as described, still report it from the order inside the protection window.", "এই তালিকায় থাকলেই ক্রেতা সুরক্ষা উঠে যায় না: এমন পণ্য ক্ষতিগ্রস্ত অবস্থায় এলে বা বিবরণ অনুযায়ী না হলে সুরক্ষার সময়সীমার মধ্যে অর্ডার থেকেই জানান।")}</p>`) +
    sec("Item condition and evidence", "পণ্যের অবস্থা ও প্রমাণ",
      `<p>${t("The request form asks what went wrong, which items it covers, the refund amount you are asking for, and a written reason. Describe the problem clearly — that description is what the seller reviews.", "আবেদনের ফর্মে জানতে চাওয়া হয় কী সমস্যা হয়েছে, কোন কোন পণ্যের জন্য আবেদন, কত টাকা রিফান্ড চাইছেন এবং লিখিত কারণ। সমস্যাটি স্পষ্টভাবে বর্ণনা করুন — বিক্রেতা সেই বর্ণনাই পর্যালোচনা করেন।")}</p><ul><li>${t("You can add evidence as photo or video links — up to 10 links — where the form asks for them. Photos of damage or of the wrong item help the seller see the problem.", "ফর্মে যেখানে চাওয়া হয় সেখানে ছবি বা ভিডিওর লিংক হিসেবে প্রমাণ যোগ করতে পারবেন — সর্বোচ্চ ১০টি লিংক। ক্ষতির বা ভুল পণ্যের ছবি বিক্রেতাকে সমস্যাটি বুঝতে সাহায্য করে।")}</li><li>${t("Keep the item and its packaging until the request is resolved, in case the seller asks for it to be sent back or asks for more evidence in the dispute.", "আবেদনের সমাধান না হওয়া পর্যন্ত পণ্য ও এর প্যাকেজিং রেখে দিন, যদি বিক্রেতা পণ্যটি ফেরত পাঠাতে বলেন বা বিরোধে আরও প্রমাণ চান।")}</li></ul>`) +
    sec("How to request a return", "কীভাবে ফেরতের আবেদন করবেন",
      `<ol><li>${t("Sign in and open <strong>Orders &amp; returns</strong>, then open the order.", "সাইন ইন করে <strong>অর্ডার ও ফেরত</strong> খুলুন, তারপর অর্ডারটি খুলুন।")}</li><li>${t("Choose <strong>Request a return</strong> on a delivered order, or <strong>Open dispute</strong> for another problem.", "ডেলিভারি হওয়া অর্ডারে <strong>ফেরতের আবেদন করুন</strong> বেছে নিন, অথবা অন্য সমস্যার জন্য <strong>বিরোধ খুলুন</strong> বেছে নিন।")}</li><li>${t("Pick <strong>Refund Only</strong> (keep the item) or <strong>Return &amp; refund</strong> (send the item back), what went wrong, and — for a return — which items and whether the item is to be returned.", "<strong>শুধু রিফান্ড</strong> (পণ্য রেখে দিন) নাকি <strong>ফেরত ও রিফান্ড</strong> (পণ্য ফেরত পাঠান) তা বেছে নিন, কী সমস্যা হয়েছে তা জানান এবং ফেরতের ক্ষেত্রে কোন কোন পণ্য ও পণ্যটি ফেরত দিতে হবে কি না তা ঠিক করুন।")}</li><li>${t("Add the refund amount, any evidence links, and the reason, then submit. The request is sent to Nook as a dispute on that order — it is not only saved on your device.", "রিফান্ডের অঙ্ক, প্রমাণের লিংক থাকলে তা এবং কারণ যোগ করে জমা দিন। আবেদনটি সেই অর্ডারের বিরোধ হিসেবে নুকে পাঠানো হয় — এটি শুধু আপনার ডিভাইসে সংরক্ষিত থাকে না।")}</li><li>${t("Items are chosen when the request is opened and cannot be added or removed afterwards, so check the selection before submitting.", "আবেদন খোলার সময়ই পণ্য বেছে নেওয়া হয় এবং পরে যোগ বা বাদ দেওয়া যায় না, তাই জমা দেওয়ার আগে বাছাইটি যাচাই করুন।")}</li></ol><div class="pdp-shortcuts">${ordersLink}</div>`) +
    sec("Review and approval", "পর্যালোচনা ও অনুমোদন",
      `<p>${t("Once a dispute is open, the seller has <strong>5 days to respond</strong> — the deadline shows on the dispute. The seller may agree, reply, or propose a partial refund as a counter-offer, which you can accept or reject.", "বিরোধ খোলা হলে বিক্রেতার উত্তর দিতে <strong>৫ দিন</strong> সময় থাকে — সময়সীমাটি বিরোধে দেখা যায়। বিক্রেতা রাজি হতে পারেন, উত্তর দিতে পারেন, অথবা পাল্টা প্রস্তাব হিসেবে আংশিক রিফান্ডের প্রস্তাব দিতে পারেন, যা আপনি গ্রহণ বা প্রত্যাখ্যান করতে পারবেন।")}</p><ul><li>${t("If the seller does not respond within 5 days, the dispute escalates to Nook mediation automatically. You can also escalate it yourself at any time from the Disputes tab.", "বিক্রেতা ৫ দিনের মধ্যে উত্তর না দিলে বিরোধটি স্বয়ংক্রিয়ভাবে নুকের মধ্যস্থতায় যাবে। বিরোধ ট্যাব থেকে আপনি নিজেও যেকোনো সময় এটি মধ্যস্থতায় পাঠাতে পারবেন।")}</li><li>${t("In mediation, Nook reviews the dispute and decides. No money moves until mediation decides.", "মধ্যস্থতায় নুক বিরোধটি পর্যালোচনা করে সিদ্ধান্ত নেয়। মধ্যস্থতার সিদ্ধান্ত না হওয়া পর্যন্ত কোনো টাকা যাবে না।")}</li><li>${t("Reply in the dispute thread if the seller asks for more detail — the conversation stays attached to the order.", "বিক্রেতা আরও বিস্তারিত চাইলে বিরোধের থ্রেডে উত্তর দিন — কথোপকথনটি অর্ডারের সঙ্গেই যুক্ত থাকে।")}</li></ul>`) +
    sec("Return shipping and pickup", "ফেরতের শিপিং ও পিকআপ",
      `<p>${t("Nook does not issue a printable return label or QR code. If an item needs to go back, the return instructions come through the dispute on the order — follow what the seller writes there, and reply in the dispute to ask if no instructions have been given yet.", "নুক ছাপানো যায় এমন ফেরতের লেবেল বা QR কোড দেয় না। পণ্য ফেরত পাঠাতে হলে ফেরতের নির্দেশনা অর্ডারের বিরোধের মাধ্যমেই আসে — বিক্রেতা সেখানে যা লিখেছেন তা অনুসরণ করুন, আর নির্দেশনা না দেওয়া থাকলে বিরোধে উত্তর দিয়ে চেয়ে নিন।")}</p><ul><li>${t("Send the item back only as instructed in the dispute, and add the tracking number there if you are given one.", "বিরোধে যেভাবে নির্দেশনা দেওয়া হয়েছে সেভাবেই পণ্যটি ফেরত পাঠান এবং ট্র্যাকিং নম্বর পেলে তা সেখানে যোগ করুন।")}</li><li>${t("The return status updates when the seller confirms they received the package. If it still has not updated after that, reply in the dispute for the order.", "বিক্রেতা প্যাকেজটি পেয়েছেন বলে নিশ্চিত করার পর ফেরতের অবস্থা হালনাগাদ হয়। তারপরও হালনাগাদ না হলে অর্ডারের বিরোধে উত্তর দিন।")}</li></ul>`) +
    sec("Refund method and timing", "রিফান্ডের পদ্ধতি ও সময়",
      `<p>${t("Once a refund is approved, it typically takes <strong>3–10 working days</strong> to reach the <strong>original payment method</strong>, depending on the bank or wallet.", "রিফান্ড অনুমোদিত হলে তা <strong>মূল পেমেন্ট পদ্ধতিতে</strong> পৌঁছাতে সাধারণত <strong>৩–১০ কর্মদিবস</strong> সময় নেয়, ব্যাংক বা ওয়ালেটের উপর নির্ভর করে।")}</p><ul><li>${t("A full refund covers the goods total; shipping is not refunded. A counter-offer, if you accept one, is a partial refund instead.", "সম্পূর্ণ রিফান্ড পণ্যের মোট মূল্য কভার করে; শিপিং ফেরত দেওয়া হয় না। পাল্টা প্রস্তাব গ্রহণ করলে তা আংশিক রিফান্ড হয়।")}</li><li>${t("The refund amount and resolution are shown on the dispute once it is resolved.", "বিরোধের সমাধান হলে রিফান্ডের অঙ্ক ও সমাধান বিরোধেই দেখা যায়।")}</li><li>${t("Nook takes no real payments yet, so no money moves — the timing above is the published policy for when payments are live.", "নুক এখনো কোনো আসল পেমেন্ট নেয় না, তাই কোনো টাকা লেনদেন হয় না — উপরের সময়টি পেমেন্ট চালু হলে প্রযোজ্য প্রকাশিত নীতি।")}</li></ul>`) +
    sec("Damaged, incorrect or missing items", "ক্ষতিগ্রস্ত, ভুল বা অনুপস্থিত পণ্য",
      `<ul><li>${t("<strong>Damaged or faulty:</strong> open a dispute (or request a return on a delivered order), choose the damaged-item reason, and add photos of the problem as evidence links.", "<strong>ক্ষতিগ্রস্ত বা ত্রুটিপূর্ণ:</strong> বিরোধ খুলুন (অথবা ডেলিভারি হওয়া অর্ডারে ফেরতের আবেদন করুন), ক্ষতিগ্রস্ত পণ্যের কারণটি বেছে নিন এবং সমস্যার ছবি প্রমাণের লিংক হিসেবে যোগ করুন।")}</li><li>${t("<strong>Incorrect or not as described:</strong> report it from the order within 15 days after delivery, saying how the item differs from the listing.", "<strong>ভুল পণ্য বা বিবরণ অনুযায়ী নয়:</strong> ডেলিভারির পর ১৫ দিনের মধ্যে অর্ডার থেকে জানান, পণ্যটি তালিকার বিবরণ থেকে কীভাবে আলাদা তা লিখে।")}</li><li>${t("<strong>Missing / not received:</strong> if the order does not arrive, non-receipt cover runs for 90 days — open a dispute from the order and choose the item-not-received reason.", "<strong>অনুপস্থিত / পাওয়া যায়নি:</strong> অর্ডার না পৌঁছালে না-পাওয়ার সুরক্ষা ৯০ দিন পর্যন্ত থাকে — অর্ডার থেকে বিরোধ খুলে পণ্য পাওয়া যায়নি কারণটি বেছে নিন।")}</li></ul>`) +
    sec("Cancellations", "বাতিলকরণ",
      `<ul><li>${t("You can cancel an order from the order page before it ships, while it is still placed or confirmed. After shipping, only the seller can cancel — open a dispute from the order if there is a problem.", "অর্ডার পাঠানোর আগে, তা এখনো দেওয়া হয়েছে বা নিশ্চিত অবস্থায় থাকলে, অর্ডারের পৃষ্ঠা থেকে বাতিল করতে পারবেন। পাঠানোর পর শুধু বিক্রেতাই বাতিল করতে পারেন — সমস্যা থাকলে অর্ডার থেকে বিরোধ খুলুন।")}</li><li>${t("Orders carry a ship-by deadline, shown on the order detail page. An order still unshipped past that date is auto-cancelled.", "অর্ডারে পাঠানোর সময়সীমা থাকে, যা অর্ডারের বিস্তারিত পৃষ্ঠায় দেখা যায়। সেই তারিখের মধ্যে না পাঠানো অর্ডার নিজে থেকেই বাতিল হয়ে যায়।")}</li><li>${t("A return request itself has no cancel button once it is open. If you no longer want to return the item, reply in the dispute and say so; the seller's response decides the request.", "ফেরতের আবেদন খোলা হলে তা বাতিল করার কোনো বোতাম নেই। পণ্যটি আর ফেরত দিতে না চাইলে বিরোধে উত্তর দিয়ে জানান; বিক্রেতার উত্তরেই আবেদনের সিদ্ধান্ত হয়।")}</li></ul>`) +
    sec("Frequently asked questions", "সচরাচর জিজ্ঞাসিত প্রশ্ন",
      faq("How long do I have to report a problem?", "সমস্যা জানাতে কতদিন সময় আছে?",
        `<p>${t("15 days after delivery for general issues such as damage or an item not as described, and 90 days for non-receipt.", "ক্ষতি বা বিবরণ অনুযায়ী না হওয়ার মতো সাধারণ সমস্যার জন্য ডেলিভারির পর ১৫ দিন, আর না পাওয়ার ক্ষেত্রে ৯০ দিন।")}</p>`) +
      faq("Are returns free?", "ফেরত কি বিনামূল্যে?",
        `<p>${t("Free returns do not apply to the categories listed above — formal clothing, hair, accessories &amp; luggage, and electronics. For other items, follow the return instructions given in the dispute on your order.", "উপরে তালিকাভুক্ত বিভাগগুলোতে — ফরমাল পোশাক, চুল, অনুষঙ্গ ও লাগেজ এবং ইলেকট্রনিকসে — বিনামূল্যে ফেরত প্রযোজ্য নয়। অন্য পণ্যের ক্ষেত্রে আপনার অর্ডারের বিরোধে দেওয়া ফেরতের নির্দেশনা অনুসরণ করুন।")}</p>`) +
      faq("Where is my return label or QR code?", "আমার ফেরতের লেবেল বা QR কোড কোথায়?",
        `<p>${t("Nook issues no printable return label or QR code. Return instructions come through the dispute on the order; if the seller has not written any, reply in the dispute and ask.", "নুক ছাপানো যায় এমন ফেরতের লেবেল বা QR কোড দেয় না। ফেরতের নির্দেশনা অর্ডারের বিরোধের মাধ্যমে আসে; বিক্রেতা কিছু না লিখে থাকলে বিরোধে উত্তর দিয়ে চেয়ে নিন।")}</p>`) +
      faq("I sent the package back, but the status has not changed. Why?", "প্যাকেজ ফেরত পাঠিয়েছি, কিন্তু অবস্থা বদলায়নি। কেন?",
        `<p>${t("The return status updates only when the seller confirms they received the package. If it still has not updated after the seller confirms receipt, check the dispute for the order and reply there.", "বিক্রেতা প্যাকেজটি পেয়েছেন বলে নিশ্চিত করার পরই ফেরতের অবস্থা হালনাগাদ হয়। বিক্রেতা পাওয়া নিশ্চিত করার পরও অবস্থা হালনাগাদ না হলে অর্ডারের বিরোধটি দেখুন এবং সেখানে উত্তর দিন।")}</p>`) +
      faq("Can I change the items in my return request?", "ফেরতের আবেদনের পণ্য কি বদলাতে পারব?",
        `<p>${t("No — items are chosen when the request is opened and cannot be added or removed afterwards. A different item from the same order needs its own dispute, and only one dispute can be open per order at a time.", "না — আবেদন খোলার সময়ই পণ্য বেছে নেওয়া হয় এবং পরে যোগ বা বাদ দেওয়া যায় না। একই অর্ডারের অন্য পণ্যের জন্য আলাদা বিরোধ লাগবে, এবং প্রতি অর্ডারে একবারে একটি মাত্র বিরোধ খোলা থাকতে পারে।")}</p>`) +
      faq("When will I get my refund?", "রিফান্ড কখন পাব?",
        `<p>${t("Once a refund is approved, it typically takes 3–10 working days to reach the original payment method, depending on the bank or wallet. Nook takes no real payments yet, so no money moves.", "রিফান্ড অনুমোদিত হলে তা মূল পেমেন্ট পদ্ধতিতে পৌঁছাতে সাধারণত ৩–১০ কর্মদিবস সময় নেয়, ব্যাংক বা ওয়ালেটের উপর নির্ভর করে। নুক এখনো কোনো আসল পেমেন্ট নেয় না, তাই কোনো টাকা লেনদেন হয় না।")}</p>`),
      "faq") +
    sec("Need help?", "সাহায্য দরকার?",
      `<p>${t("For help with a specific order, the dispute on that order is the fastest route — it keeps your messages with the seller and Nook in one place. For general questions, use the Help Center or contact Nook.", "নির্দিষ্ট অর্ডারের সাহায্যের জন্য সেই অর্ডারের বিরোধই সবচেয়ে দ্রুত পথ — বিক্রেতা ও নুকের সঙ্গে আপনার বার্তা এক জায়গায় থাকে। সাধারণ প্রশ্নের জন্য সহায়তা কেন্দ্র ব্যবহার করুন বা নুকের সঙ্গে যোগাযোগ করুন।")}</p><div class="pdp-shortcuts"><a class="solid" href="${url("help")}">${t("Help Center", "সহায়তা কেন্দ্র")}</a><a class="quiet" href="${url("contact")}">${t("Contact Nook", "নুকের সঙ্গে যোগাযোগ করুন")}</a><a class="quiet" href="${url("protection")}">${t("Buyer Protection", "ক্রেতা সুরক্ষা")}</a></div>`) +
    `</div>`
  );
}

/* PK-E (X-05/X-07): Disputes & Reports nav surface — two boxes, no
   lists, no filters, as observed live. The dispute form itself lives
   in the order flow (C-22); the Report Center shell is PK-F's (A-32).
   The three surfaces are distinct: this nav page, the Report Center,
   and the order Disputes tab. */
function disputesReportsPage() {
  if (!authedNow) return signInEmpty("Disputes & Reports", "Sign in to open a dispute or submit a report.");
  return (
    crumb("Disputes & Reports") +
    heading("Disputes & Reports", "Open a dispute about an order, or report a problem.") +
    `<div class="disputes-nav"><article class="surface pad"><h2>${local("Open Dispute")}</h2><p class="muted">${local("Something wrong with an order — not delivered, damaged, or not as described. Seller messaging isn't available on Nook yet, so open a dispute from the order: once a dispute is open the seller has 5 days to respond.")}</p>${actionLink("Go to my orders", url("orders", { tab: "disputes" }))}</article><article class="surface pad"><h2>${local("Submit a Report")}</h2><p class="muted">${local("Report a listing, a store, or behaviour that breaks the rules.")}</p>${button("Submit a Report", "report-centre-soon", "")}</article></div>` +
    `<p class="muted"><small>${t("Disputes live on the order they belong to — see the ", "বিরোধ সেটি যে অর্ডারের, সেখানেই থাকে — আপনার খোলা বিরোধ দেখতে ")}${link("Disputes tab", url("orders", { tab: "disputes" }), "quiet")}${t(" for disputes you already opened. The Report Center is a separate surface for reports and appeals.", " দেখুন। রিপোর্ট কেন্দ্র প্রতিবেদন ও আপিলের জন্য আলাদা পাতা।")}</small></p>`
  );
}

/* PK-F-A (#20): build the orders CSV client-side from the loaded
   server orders + their loaded details. Every cell is quoted, so
   commas/quotes in names can't break the file. */
function ordersCsv(orders) {
  /* Formula-injection guard: store/item names are seller-controlled;
     a cell starting with = + - @ (or tab/CR, optionally after spaces)
     is prefixed so spreadsheets treat it as text, not a formula. */
  const cell = (v) => {
    let s = String(v ?? "");
    if (/^\s*[=+\-@\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  };
  const rows = [["Order number", "Placed", "Status", "Store", "Items", "Total (BDT)", "Payment method", "City"]];
  for (const o of orders ?? []) {
    const detail = serverOrderDetails[o.id];
    const items = (detail?.items ?? []).map((it) => `${it.name} x ${it.qty}`).join("; ");
    rows.push([o.order_number ?? o.id, String(o.placed_at ?? "").slice(0, 10), orderStatusLabel(o.status), displayStoreName(detail?.store_name ?? ""), items, o.total ?? "", o.payment_method ?? "", o.city ?? ""]);
  }
  return rows.map((r) => r.map(cell).join(",")).join("\n");
}

/* ESC slice: human labels for the raw dispute enums the API returns
   (the card used to print "waiting_seller" / "refund" verbatim). */
const disputeStatusLabel = (s) => ({ open: local("Open"), waiting_seller: local("Waiting on buyer"), escalated: local("Escalated — in mediation"), resolved: local("Resolved"), closed: local("Closed") })[s] ?? String(s ?? "—");
const disputeTypeLabel = (t) => ({ refund: local("Refund"), return: local("Return & refund"), not_received: local("Not received"), damaged: local("Damaged item") })[t] ?? String(t ?? "—");
/* Council L26 FE-2: dispute reasons store the buyer's own words plus
   structured EN segments appended at open time ("Claim: … |
   Refund requested: ৳N | Items: … | Return method: …"). BN display
   translates only those structured segments (BN digits in amounts);
   the buyer's text and item names stay verbatim. EN is unchanged. */
function disputeReasonLabel(reason) {
  const raw = String(reason ?? "");
  if (storeLanguage() !== "bn" || !raw) return raw;
  return raw.split(" | ").map((seg, i) => {
    let m;
    if (i === 0 && ["refund", "return", "not_received", "damaged"].includes(seg)) return disputeTypeLabel(seg);
    if ((m = seg.match(/^Claim: (Return & Refund|Refund Only)$/)))
      return "দাবি: " + local(m[1] === "Return & Refund" ? "Return & refund" : "Refund Only");
    if ((m = seg.match(/^Refund requested: (.+)$/))) return "ফেরতের আবেদন: " + bnDigits(m[1]);
    if ((m = seg.match(/^Items: (.+)$/))) return "পণ্য: " + m[1];
    if ((m = seg.match(/^Return method: (Return the item|No return required)$/)))
      return "ফেরতের পদ্ধতি: " + local(m[1]);
    return seg;
  }).join(" | ");
}
/* L14 W1: the counter-offer status + resolution enums were printed raw
   ("accepted", "refund") inside BN cards. Same mapping class as above. */
const counterOfferStatusLabel = (s) => ({ pending: local("Pending"), accepted: local("Accepted"), rejected: local("Rejected") })[String(s ?? "").toLowerCase()] ?? String(s ?? "—");
const disputeResolutionLabel = (r) => ({ refund: local("Refund"), return: local("Return & refund"), replacement: local("Replacement") })[String(r ?? "").toLowerCase()] ?? String(r ?? "—");
/* L14 W1: the accept flow writes this exact server note; seller-typed
   notes pass through untouched. */
const disputeResolutionNoteLabel = (n) => n === "Counter-offer accepted by buyer" ? local("Counter-offer accepted by buyer") : String(n ?? "");
/* ESC slice: Dhaka calendar day for a naive server timestamp (the old
   code sliced the UTC date, a day behind the seller-side fmtDate). */
const escDhakaDay = (iso) => { const d = new Date(String(iso ?? "").replace(" ", "T") + "Z"); return Number.isNaN(d.getTime()) ? String(iso ?? "").slice(0, 10) : fmtDay(d); };
/* ESC slice: the dispute message thread (GET /disputes/:id/messages).
   While the thread is still loading, fall back to the latest seller
   reply the list already carries — never an empty thread. */
const disputeThreadHTML = (d) => {
  const msgs = disputeMessages[d.id];
  if (disputeMessagesError[d.id] && !(Array.isArray(msgs) && msgs.length))
    return `<p class="demo-note" role="alert">${t("Couldn't load the message thread — it may not be empty. Check your connection and reload to try again.", "বার্তার থ্রেড লোড করা যায়নি — এটি খালি নাও হতে পারে। সংযোগ দেখে আবার লোড করুন।")}</p>` + (d.seller_reply ? `<p class="store-description">${local("Seller reply:")} ${esc(d.seller_reply)}</p>` : "");
  if (Array.isArray(msgs) && msgs.length)
    return `<div class="dispute-thread">${msgs.map((m) => `<p class="seller-bubble ${m.author_role === "buyer" ? "mine" : ""}">${esc(m.body)}<small>${m.author_role === "buyer" ? local("You") : local("Seller")} · ${esc(bnDateLabel(escDhakaDay(m.created_at)))}</small></p>`).join("")}</div>`;
  return d.seller_reply ? `<p class="store-description">${local("Seller reply:")} ${esc(d.seller_reply)}</p>` : "";
};
/* ESC slice: whole days left on the 5-day clock (null when no deadline). */
const disputeDaysLeft = (due) => { const d = new Date(String(due ?? "").replace(" ", "T") + "Z"); return Number.isNaN(d.getTime()) ? null : Math.ceil((d.getTime() - Date.now()) / 864e5); };

/* ---- My Orders redesign (2026-12-12, Mahin's build package) ----
   Visual redesign of view=orders to the approved reference: account
   sidebar, pill status tabs with real counts, one featured expanded
   order with a real-history timeline, compact order cards, help
   banner. Honest adaptations where the reference invents things the
   backend does not have: no Nook Prime, no My Reviews / My Wallet
   (no such pages — My Coins is the real one), no Cancelled/Returned
   tabs (existing tab set + server filters preserved), no In Transit
   stage (backend statuses are placed/confirmed/shipped/delivered/
   completed/cancelled), no sort control (list is newest-first from
   the server; label only), no support-person photo. Every existing
   action, filter, search/date field, pagination and CSV export is
   preserved; counts/profile/thumbnails load in the background
   secondary fetch (see prefetchCommerce orders branch). */
const ORD_ICONS = {
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6.5 8-6.5s8 2.5 8 6.5"/>',
  box: '<path d="M21 8l-9-5-9 5v8l9 5 9-5z"/><path d="M3 8l9 5 9-5"/><path d="M12 13v8"/>',
  heart: '<path d="M12 20.5C7 16.5 3 13.3 3 9.3 3 6.4 5.2 4.5 7.7 4.5c1.7 0 3.4.9 4.3 2.4.9-1.5 2.6-2.4 4.3-2.4 2.5 0 4.7 1.9 4.7 4.8 0 4-4 7.2-9 11.2z"/>',
  ticket: '<path d="M3 9V7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2a3 3 0 0 0 0 6v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a3 3 0 0 0 0-6z"/><path d="M13 5v2M13 11v2M13 17v2"/>',
  coins: '<circle cx="9" cy="9" r="6"/><path d="M14.5 5.6A6 6 0 1 1 9 15"/>',
  pin: '<path d="M12 21s-7-5.6-7-11a7 7 0 0 1 14 0c0 5.4-7 11-7 11z"/><circle cx="12" cy="10" r="2.6"/>',
  headset: '<path d="M4 13a8 8 0 0 1 16 0"/><rect x="3" y="13" width="4" height="7" rx="2"/><rect x="17" y="13" width="4" height="7" rx="2"/><path d="M19 20a4 4 0 0 1-4 2h-2"/>',
  gear: '<circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1"/>',
  trash: '<path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13"/>',
  truck: '<path d="M2 6h12v10H2z"/><path d="M14 10h4l3 3v3h-7z"/><circle cx="6.5" cy="18" r="1.8"/><circle cx="17" cy="18" r="1.8"/>',
  check: '<path d="M4 12.5l5 5L20 6.5"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
};
const ordIcon = (name, size = 18) =>
  `<svg class="ord-ico" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ORD_ICONS[name] ?? ""}</svg>`;
function ordSidebar() {
  const profile = serverProfile ?? {};
  const name = profile.name || local("Your account");
  const initial = String(name).trim().slice(0, 1).toUpperCase() || "?";
  const links = [
    ["user", "My Account", url("account"), false],
    ["box", "My Orders", url("orders"), true],
    ["heart", "Wishlist", url("account", { tab: "saved" }), false],
    ["ticket", "My Coupons", url("account", { tab: "coupons" }), false],
    ["coins", "My Coins", url("account", { tab: "coins" }), false],
    ["pin", "Addresses", url("account", { tab: "addresses" }), false],
    ["headset", "Support Center", url("help"), false],
    ["gear", "Settings", url("account", { tab: "settings" }), false],
  ];
  return `<aside class="ord-side">
    <div class="ord-profile">${profile.avatar_url ? `<span class="nk-avatar nk-avatar-loading" data-nk-av-load><img class="ord-avatar" src="${esc(profile.avatar_url)}" alt="" width="72" height="72" referrerpolicy="no-referrer" onload="this.parentElement.classList.remove('nk-avatar-loading')" onerror="this.parentElement.classList.remove('nk-avatar-loading');this.replaceWith(Object.assign(document.createElement('span'),{className:'ord-avatar ord-avatar-initial',textContent:'${esc(initial)}'}))"></span>` : `<span class="ord-avatar ord-avatar-initial" aria-hidden="true">${esc(initial)}</span>`}<strong>${esc(name)}</strong>${profile.email ? `<small>${esc(profile.email)}</small>` : ""}</div>
    <nav class="ord-side-nav" aria-label="${t("Account", "অ্যাকাউন্ট")}">${links.map(([icon, label, href, active]) => `<a href="${href}" class="${active ? "active" : ""}"${active ? ' aria-current="page"' : ""}>${ordIcon(icon)}<span>${local(label)}</span></a>`).join("")}</nav>
  </aside>`;
}
const ordStatusNote = (status) => ({
  placed: t("We've received your order.", "আমরা আপনার অর্ডার পেয়েছি।"),
  confirmed: t("The seller confirmed your order and is preparing it.", "বিক্রেতা আপনার অর্ডার নিশ্চিত করেছেন এবং প্রস্তুত করছেন।"),
  shipped: t("Your order is on its way.", "আপনার অর্ডার পথে আছে।"),
  delivered: t("Your order was delivered.", "আপনার অর্ডার ডেলিভারি হয়েছে।"),
  completed: t("Your order is complete.", "আপনার অর্ডার সম্পন্ন হয়েছে।"),
  cancelled: t("This order was cancelled.", "এই অর্ডারটি বাতিল করা হয়েছে।"),
})[status] ?? "";
function ordStatusBadge(status) {
  const kind = { placed: "placed", confirmed: "processing", shipped: "shipped", delivered: "delivered", completed: "delivered", cancelled: "cancelled" }[status] ?? "placed";
  const icon = kind === "delivered" ? "check" : kind === "cancelled" ? "x" : kind === "shipped" ? "truck" : "clock";
  return `<span class="ord-badge ord-badge-${kind}">${ordIcon(icon, 13)}${esc(orderStatusLabel(status))}</span>`;
}
function ordThumb(detail) {
  const items = detail?.items ?? [];
  const first = items[0];
  const entry = first?.product_id ? serverOrderItemImages[first.product_id] : null;
  const img = entry ? productImage(entry, first.name, 'loading="lazy"') : `<span class="ord-thumb-fallback" aria-hidden="true">${ordIcon("box", 30)}</span>`;
  const extra = items.length > 1 ? `<span class="ord-thumb-more">${t(`+${items.length - 1}`, `+${bnDigits(items.length - 1)}`)}</span>` : "";
  return `<span class="ord-thumb">${img}${extra}</span>`;
}
/* The exact pre-redesign action set, same data-do handlers. */
function ordActionButtons(o, dispute) {
  const status = o.status;
  const isDelivered = status === "delivered" || status === "completed";
  const canCancel = status === "placed" || status === "confirmed";
  return `${button("Track order", "track", o.id)}${button("Invoice", "invoice", o.id)}${canCancel ? button("Cancel order", "cancel-order", o.id) : ""}${status === "delivered" ? button("Confirm receipt", "confirm-receipt", o.id, "solid") : ""}${dispute ? badge(t(`Dispute: ${disputeStatusLabel(dispute.status)}`, `বিরোধ: ${disputeStatusLabel(dispute.status)}`), "red") : status === "cancelled" ? "" : button("Open dispute", "dispute", o.id)}${isDelivered ? button("Request a return", "return", o.id) : ""}${button("Reorder", "reorder", o.id)}${button("Delete order", "delete-order", o.id, "quiet")}`;
}
function ordTimeline(o, detail) {
  if (o.status === "cancelled") return "";
  const steps = [
    ["placed", "Order Placed", "অর্ডার দেওয়া হয়েছে"],
    ["confirmed", "Confirmed", "নিশ্চিত হয়েছে"],
    ["shipped", "Shipped", "পাঠানো হয়েছে"],
    ["delivered", "Delivered", "ডেলিভারি হয়েছে"],
  ];
  const rank = { placed: 0, confirmed: 1, shipped: 2, delivered: 3, completed: 3 }[o.status] ?? 0;
  const at = {};
  for (const h of detail?.history ?? []) if (!at[h.status]) at[h.status] = h.at;
  if (at.completed && !at.delivered) at.delivered = at.completed;
  const eta = orderEta(o);
  return `<ol class="ord-timeline" style="--ord-progress:${(rank / 3) * 100}%" aria-label="${t("Delivery progress", "ডেলিভারির অগ্রগতি")}">${steps.map(([key, en, bn], i) => {
    const state = o.status === "completed" || i < rank ? "done" : i === rank ? "current" : "todo";
    const when = at[key] ? fmtOrderDate(new Date(at[key])) : i === 3 && eta && rank < 3 ? t(`Get it by ${esc(eta)}`, `${bnDateLabel(eta)} এর মধ্যে পাবেন`) : "";
    return `<li class="ord-step ${state}"${state === "current" ? ' aria-current="step"' : ""}><span class="ord-step-dot">${state === "done" ? ordIcon("check", 14) : state === "current" && o.status === "shipped" ? ordIcon("truck", 15) : t(String(i + 1), bnDigits(i + 1))}</span><span class="ord-step-label">${t(en, bn)}</span>${when ? `<span class="ord-step-when">${when}</span>` : ""}</li>`;
  }).join("")}</ol>`;
}
function ordItemsSummary(o, detail) {
  const items = detail?.items ?? null;
  if (!items) return `<p class="muted">${orderDetailsLoading ? t("Loading items…", "পণ্য লোড হচ্ছে…") : local("Items couldn't be loaded for this order.")}</p>`;
  if (!items.length) return `<p class="muted">${local("No items recorded for this order.")}</p>`;
  const first = items[0];
  const more = items.length > 1 ? ` <span class="muted">${t(`+ ${items.length - 1} more item${items.length > 2 ? "s" : ""}`, `+ আরও ${bnDigits(items.length - 1)}টি পণ্য`)}</span>` : "";
  return `<p class="ord-item-line"><strong>${esc(first.name)}</strong>${first.variant_name ? ` <span class="muted">${esc(first.variant_name)}</span>` : ""} <span class="muted">${t(`Qty: ${first.qty}`, `পরিমাণ: ${bnDigits(first.qty)}`)}</span>${more}</p>`;
}
function ordMetaLine(o) {
  return `${o.placed_at ? t(`Placed on: ${fmtOrderDate(new Date(o.placed_at))}`, `অর্ডারের তারিখ: ${fmtOrderDate(new Date(o.placed_at))}`) : ""}${o.city ? ` · ${esc(local(cityOnly(o.city)))}` : ""} · ${esc(paymentMethodLabel(o.payment_method))}${o.recipient ? ` · ${esc(o.recipient)}` : ""}${o.discount_total ? ` · ${t(`Discount: −${cash(o.discount_total)}`, `ছাড়: −${cash(o.discount_total)}`)}` : ""}${o.coins_discount ? ` · ${t(`Coins used: −${cash(o.coins_discount)}`, `ব্যবহৃত কয়েন: −${cash(o.coins_discount)}`)}` : ""}`;
}
function ordFullDetails(o, detail) {
  const isDelivered = o.status === "delivered" || o.status === "completed";
  const items = detail?.items ?? null;
  return `<div class="ord-full">
    ${items ? items.map((it) => `<p>${esc(it.name)}${it.variant_name ? " · " + esc(it.variant_name) : ""} ${t(`× ${it.qty}`, `× ${bnDigits(it.qty)}`)} — ${money(it.line_total)} <small class="muted">(${cash(it.unit_price)} ${t("each", "প্রতিটি")})</small>${isDelivered ? ` ${link("Review", url("product", { id: it.product_id ?? "" }), "quiet")}` : ""}</p>`).join("") : `<p class="muted">${orderDetailsLoading ? t("Loading items…", "পণ্য লোড হচ্ছে…") : local("Items couldn't be loaded for this order.")}</p>`}
    ${o.recipient || o.address ? `<p class="muted"><small>${t(`Deliver to ${esc(o.recipient ?? "")}${o.phone ? " · " + esc(o.phone) : ""}${o.address ? " — " + esc(o.address) : ""}${deliverToCity(o.address, o.city)}`, `প্রাপক: ${esc(o.recipient ?? "")}${o.phone ? " · " + esc(o.phone) : ""}${o.address ? " — " + esc(o.address) : ""}${deliverToCity(o.address, o.city)}`)}</small></p>` : ""}
    <p class="muted"><small>${t(`Delivery: ${esc(shipMethodLabel(o.shipping_method))} · Shipping ${cash(o.shipping_fee)}`, `ডেলিভারি: ${esc(shipMethodLabel(o.shipping_method))} · শিপিং ${cash(o.shipping_fee)}`)}</small></p>
    ${isDelivered ? `<p class="muted"><small>${local("Delivery coins (+5) are granted by the server when the seller marks the order delivered.")}</small></p>` : ""}
  </div>`;
}
function ordFeatured(o, dispute) {
  const detail = serverOrderDetails[o.id];
  const active = ["placed", "confirmed", "shipped"].includes(o.status);
  const etaLine = orderEtaLine(o);
  return `<article class="ord-featured" aria-label="${t("Latest order", "সর্বশেষ অর্ডার")}">
    <div class="ord-featured-head">
      <span class="ord-featured-icon" aria-hidden="true">${ordIcon("box", 22)}</span>
      <div class="ord-featured-title"><h2>${t("Order", "অর্ডার")} ${link(o.order_number, url("order", { id: o.id }), "order-number-link")}</h2><p class="muted">${ordMetaLine(o)}</p></div>
      <a class="ord-details-btn" href="${url("order", { id: o.id })}">${t("View Order Details", "অর্ডারের বিবরণ দেখুন")} <svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></a>
    </div>
    <div class="ord-featured-body">
      ${ordThumb(detail)}
      <div class="ord-featured-items">${ordItemsSummary(o, detail)}<p class="ord-price">${money(o.total)}</p>${ordStatusBadge(o.status)}</div>
      <div class="ord-featured-timeline">${ordTimeline(o, detail)}</div>
    </div>
    ${o.status === "cancelled" ? `<div class="ord-banner"><span class="ord-banner-icon" aria-hidden="true">${ordIcon("x", 22)}</span><div><strong>${local("Order cancelled")}</strong><p>${ordStatusNote(o.status)}</p></div></div>` : `<div class="ord-banner"><span class="ord-banner-icon" aria-hidden="true">${ordIcon("truck", 24)}</span><div><strong>${active ? t("Your order is on the way!", "আপনার অর্ডার পথে আছে!") : ordStatusNote(o.status)}</strong>${etaLine || (active ? `<p>${ordStatusNote(o.status)}</p>` : "")}</div>${active ? `<button type="button" class="ord-track-btn" data-do="track" data-value="${esc(o.id)}">${t("Track Package", "প্যাকেজ ট্র্যাক করুন")} <svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></button>` : ""}</div>`}
    <details class="ord-more"><summary>${t("All order actions & details", "সব অ্যাকশন ও বিবরণ")}</summary>${ordFullDetails(o, detail)}<div class="pdp-shortcuts ord-actions">${ordActionButtons(o, dispute)}</div></details>
  </article>`;
}
function ordCard(o, dispute) {
  const detail = serverOrderDetails[o.id];
  const at = {};
  for (const h of detail?.history ?? []) if (!at[h.status]) at[h.status] = h.at;
  const summary = o.status === "delivered" || o.status === "completed"
    ? (at.delivered || at.completed ? t(`Delivered on: ${fmtShortDate(at.delivered ?? at.completed)}`, `ডেলিভারি হয়েছে: ${fmtShortDate(at.delivered ?? at.completed)}`) : ordStatusNote(o.status))
    : o.status === "cancelled"
      ? (at.cancelled ? t(`Cancelled on: ${fmtShortDate(at.cancelled)}`, `বাতিল হয়েছে: ${fmtShortDate(at.cancelled)}`) : ordStatusNote(o.status))
      : "";
  const etaLine = orderEtaLine(o);
  return `<article class="ord-card">
    ${ordThumb(detail)}
    <div class="ord-card-main">
      <h3>${t("Order", "অর্ডার")} ${link(o.order_number, url("order", { id: o.id }), "order-number-link")}</h3>
      <p class="muted ord-card-meta">${ordMetaLine(o)}</p>
      ${ordItemsSummary(o, detail)}
      <p class="ord-price">${money(o.total)}</p>
    </div>
    <div class="ord-card-side">
      ${ordStatusBadge(o.status)}
      ${summary ? `<p class="muted ord-card-summary">${summary}</p>` : etaLine}
      <div class="ord-card-actions">
        ${o.status === "shipped" ? `<button type="button" class="ord-details-btn" data-do="track" data-value="${esc(o.id)}">${t("Track Package", "প্যাকেজ ট্র্যাক করুন")} <svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></button>` : `<a class="ord-details-btn" href="${url("order", { id: o.id })}">${t("View Details", "বিবরণ দেখুন")} <svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></a>`}
        <details class="ord-kebab"><summary aria-label="${t(`More actions for order ${esc(o.order_number)}`, `অর্ডার ${esc(o.order_number)}-এর আরও অ্যাকশন`)}"><span aria-hidden="true">⋮</span></summary><div class="ord-kebab-menu">${ordActionButtons(o, dispute)}</div></details>
      </div>
    </div>
    <details class="ord-more ord-card-more"><summary>${t("Order details", "অর্ডারের বিবরণ")}</summary>${ordFullDetails(o, detail)}</details>
  </article>`;
}
function ordHelpBanner() {
  return `<section class="ord-help">
    <span class="ord-help-icon" aria-hidden="true">${ordIcon("headset", 34)}</span>
    <div class="ord-help-copy"><h2>${t("Need Help?", "সাহায্য দরকার?")}</h2><p>${t("Questions about an order? Check the Help Center or contact Nook support.", "অর্ডার নিয়ে প্রশ্ন? সহায়তা কেন্দ্র দেখুন বা Nook সাপোর্টে যোগাযোগ করুন।")}</p></div>
    <div class="ord-help-actions"><a class="ord-track-btn" href="${url("contact")}">${t("Contact Support", "সাপোর্টে যোগাযোগ করুন")} <svg class="nk-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg></a><a class="quiet" href="${url("help")}">${local("Help Center")}</a></div>
  </section>`;
}
function ordPager(tab, pageNum, pageParams) {
  const total = serverOrdersTotalPages;
  const nums = [];
  if (total > 1) {
    const wanted = new Set([1, total, pageNum - 1, pageNum, pageNum + 1]);
    let last = 0;
    for (let n = 1; n <= total; n++) {
      if (!wanted.has(n)) continue;
      if (last && n - last > 1) nums.push(`<span class="ord-page-gap" aria-hidden="true">…</span>`);
      nums.push(n === pageNum ? `<span class="ord-page-num active" aria-current="page">${t(String(n), bnDigits(n))}</span>` : `<a class="ord-page-num" href="${url("orders", { tab, page: n, ...pageParams })}" aria-label="${t(`Page ${n}`, `পৃষ্ঠা ${bnDigits(n)}`)}">${t(String(n), bnDigits(n))}</a>`);
      last = n;
    }
  }
  return `<nav class="orders-pager ord-pager" aria-label="${t("Orders pages", "অর্ডারের পৃষ্ঠা")}"><span class="muted">${t(`Page ${pageNum} of ${total}`, `পৃষ্ঠা ${bnDigits(pageNum)} / ${bnDigits(total)}`)}</span>${pageNum > 1 ? `<a class="ord-page-num" href="${url("orders", { tab, page: pageNum - 1, ...pageParams })}" aria-label="${local("Prev")}"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg></a>` : ""}${nums.join("")}${pageNum < total ? `<a class="ord-page-num" href="${url("orders", { tab, page: pageNum + 1, ...pageParams })}" aria-label="${local("Next")}"><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></a>` : ""}</nav>`;
}

function orderPage() {
  if (!authedNow) return signInEmpty("Orders & returns", "Sign in to see your orders.");
  const data = serverOrders ?? [];
  const disputes = serverDisputes ?? [];
  const tab = ["all", "to-pay", "processing", "processed", "completed", "to-review", "disputes", "deleted"].includes(p.get("tab")) ? p.get("tab") : "all";
  const pageNum = Math.max(1, Number(p.get("page") || 1) || 1);
  const q = (p.get("q") || "").trim();
  const qFrom = /^\d{4}-\d{2}-\d{2}$/.test(p.get("from") || "") ? p.get("from") : "";
  const qTo = /^\d{4}-\d{2}-\d{2}$/.test(p.get("to") || "") ? p.get("to") : "";
  const moreToLove = topSellersInAll().slice(0, 12);
  const counts = serverOrderStatusCounts;
  const tabCount = (id) => {
    const n = { all: counts?.all, "to-pay": counts?.placed, processing: counts?.toShip, processed: counts?.shipped, completed: counts?.toReview, "to-review": counts?.toReview, disputes: serverDisputes ? disputes.length : null, deleted: counts?.deleted }[id];
    return n == null ? "" : ` <span class="ord-tab-count">${t(String(n), bnDigits(n))}</span>`;
  };
  const tabs = [["all", "View all"], ["to-pay", "Placed"], ["processing", "To be shipped"], ["processed", "Shipped"], ["completed", "Completed"], ["to-review", "To review"], ["disputes", "Disputes"]];
  const tabsHTML = `<div class="orders-tabs ord-tabs">${tabs.map(([id, label]) => `<a href="${url("orders", { tab: id })}" class="${tab === id ? "active" : ""}" ${tab === id ? 'aria-current="page"' : ""}>${local(label)}${tabCount(id)}</a>`).join("")}<a href="${url("orders", { tab: "deleted" })}" class="orders-tab-deleted ${tab === "deleted" ? "active" : ""}" ${tab === "deleted" ? 'aria-current="page"' : ""}>${ordIcon("trash", 15)} ${local("Deleted orders")}${tabCount("deleted")}</a></div>`;
  /* FE-1: search + date range are server-side (GET /orders
     ?search=&from=&to=) — the backend matches order number/id,
     product name and store name in one free-text search, so there is
     no per-field filter any more. Dates are YYYY-MM-DD on the placed
     date. */
  const searchHTML = `<form class="orders-search ord-search" method="get" action="${url("orders")}"><input type="hidden" name="view" value="orders"><input type="hidden" name="tab" value="${esc(tab)}"><label class="sr-only" for="orders-q">${local("Search orders")}</label><input id="orders-q" type="search" name="q" value="${esc(q)}" placeholder="${local("Order ID, product or store name")}"><span class="ord-date"><label for="orders-from">${local("From")}</label><input id="orders-from" type="date" lang="${storeLanguage() === "bn" ? "bn" : "en"}" name="from" value="${esc(qFrom)}" title="${t("Month, day, year", "মাস, দিন, বছর")}" aria-label="${t("From date", "শুরুর তারিখ")}" aria-describedby="orders-date-hint"></span><span class="ord-date"><label for="orders-to">${local("To")}</label><input id="orders-to" type="date" lang="${storeLanguage() === "bn" ? "bn" : "en"}" name="to" value="${esc(qTo)}" title="${t("Month, day, year", "মাস, দিন, বছর")}" aria-label="${t("To date", "শেষের তারিখ")}" aria-describedby="orders-date-hint"></span><span id="orders-date-hint" class="muted"><small>${t("Month / day / year", "মাস / দিন / বছর")}</small></span><button class="solid" type="submit">${local("Search")}</button></form>`;
  const moreToLoveHTML = moreToLoveSectionHTML(moreToLove, (list) => tiles(list), actionLink("See more", url("search", { sort: "sold" })));
  const head = crumb("Orders & returns") + `<div class="ord-title"><h1>${local("My Orders")}</h1><p class="muted">${local("Track your orders and manage disputes.")}</p></div>` + tabsHTML + searchHTML + protectionBox(true) + justPlacedBanner();
  const wrap = (inner) => `<div class="ord-layout">${ordSidebar()}<div class="ord-main">${head}${inner}${ordHelpBanner()}</div></div>` + moreToLoveHTML;
  /* Council L3 (S-FE-2): a failed orders-list fetch is a retry
     state, never "No orders yet". The disputes tab is exempt — its
     primary content is the disputes list, which loaded. */
  if (serverOrdersError && tab !== "disputes")
    /* L29 FE-2: role=alert, and no More-to-love rail here — it sat
       as a permanent skeleton under the error (catalogue hydration
       is scroll-gated and the error page may never scroll). */
    return `<div class="ord-layout">${ordSidebar()}<div class="ord-main">${head}` + errorState(
      "Couldn't load your orders",
      "Check your connection and try again — your orders are safe.",
      `<div class="pdp-shortcuts">${button("Try again", "orders-retry", "", "solid")}${actionLink("Browse products", "/")}</div>`,
      false, true,
    ) + `</div></div>`;
  if (tab === "deleted")
    return wrap(data.length
      ? `<div class="ord-list">${data.map((o) => `<article class="ord-card ord-card-deleted"><span class="ord-thumb"><span class="ord-thumb-fallback" aria-hidden="true">${ordIcon("trash", 28)}</span></span><div class="ord-card-main"><h3>${esc(o.order_number ?? o.id)}</h3><p class="muted ord-card-meta">${o.placed_at ? fmtOrderDate(new Date(o.placed_at)) + " · " : ""}${esc(local(cityOnly(o.city ?? "")))} · ${esc(paymentMethodLabel(o.payment_method))}${o.deleted_at ? ` · ${t(`Deleted ${esc(String(o.deleted_at).slice(0, 10))}`, `মুছে ফেলা হয়েছে ${esc(String(o.deleted_at).slice(0, 10))}`)}` : ""}</p><p class="ord-price">${money(o.total)}</p><p class="muted"><small>${local("Deleted orders can't be tracked, cancelled or disputed — they are kept here for your records.")}</small></p></div><div class="ord-card-side">${badge(local("Deleted"), "red")}</div></article>`).join("")}</div>` + ordPager(tab, pageNum, { ...(q ? { q } : {}), ...(qFrom ? { from: qFrom } : {}), ...(qTo ? { to: qTo } : {}) })
      : `<section class="surface pad"><h2>${local("Deleted orders")}</h2><p class="muted">${local("No deleted orders yet.")}</p></section>`);
  if (tab === "disputes") {
    /* ESC slice: load each dispute's message thread once, then repaint
       so the thread appears under the card it belongs to. */
    for (const d of disputes) {
      if (disputeMessages[d.id] || disputeMessagesLoading[d.id]) continue;
      disputeMessagesLoading[d.id] = true;
      void (async () => {
        try {
          const c = await loadCommerce();
          const res = await c.store.getDisputeMessages?.(d.id);
          disputeMessages[d.id] = Array.isArray(res) ? res : (res?.items ?? []); delete disputeMessagesError[d.id];
        } catch { disputeMessages[d.id] = []; disputeMessagesError[d.id] = true; }
        if (p.get("view") === "orders" && p.get("tab") === "disputes") paint();
      })();
    }
    return wrap(`<section class="surface pad"><h2>${local("Disputes")}</h2>${serverDisputesError ? `<p class="demo-note" role="alert">${t("Couldn't load your disputes — this doesn't mean you have none. Check your connection and try again.", "আপনার বিরোধ লোড করা যায়নি — তার মানে এই নয় যে কোনো বিরোধ নেই। সংযোগ দেখে আবার চেষ্টা করুন।")}</p><div class="pdp-shortcuts">${button("Try again", "orders-retry", "", "solid")}</div>` : ""}${disputes.length
      ? disputes.map((d) => {
          const order = (serverOrders ?? []).find((o) => o.id === d.order_id);
          const canReply = d.status === "open" || d.status === "waiting_seller";
          /* FE-2 / ESC slice: the 5-day seller-response clock
             (response_due_at), the seller's pending counter-offer
             (accept/reject) and the escalate-to-mediation button all
             live here. Clock copy is per-status: once the seller has
             replied (waiting_seller) the clock has stopped, so the
             "seller must respond" warning must not show any more. */
          const daysLeft = d.response_due_at ? disputeDaysLeft(d.response_due_at) : null;
          const counterPending = d.counter_offer_status === "pending" && d.counter_offer_amount != null;
          const canEscalate = d.status === "open" || d.status === "waiting_seller";
          const detail = serverOrderDetails[d.order_id];
          const goodsTotal = detail?.subtotal ?? null;
          const clockHTML = d.status === "open"
            ? (daysLeft == null ? "" : daysLeft > 0
              ? `<p class="muted dispute-clock"><small>${t(`Seller must respond by ${esc(escDhakaDay(d.response_due_at))} — `, `বিক্রেতাকে ${esc(bnDateLabel(escDhakaDay(d.response_due_at)))}-এর মধ্যে জবাব দিতে হবে — `)}<strong>${t(`${daysLeft} day${daysLeft === 1 ? "" : "s"} left`, `${bnDigits(daysLeft)} দিন বাকি`)}</strong>${t(" on the 5-day clock. If the seller doesn't respond by then, the dispute escalates to Nook mediation automatically.", " ৫ দিনের সময়সীমার মধ্যে। বিক্রেতা ততক্ষণে জবাব না দিলে বিরোধটি স্বয়ংক্রিয়ভাবে Nook মধ্যস্থতায় যাবে।")}</small></p>`
              : `<p class="muted dispute-clock"><small>${local("The 5-day deadline has passed — this dispute will escalate to Nook mediation.")}</small></p>`)
            : d.status === "waiting_seller"
              ? `<p class="muted dispute-clock"><small>${local("The seller replied — the 5-day clock has stopped. Reply below, or accept or reject the counter-offer. You can still escalate to Nook mediation any time.")}</small></p>`
              : "";
          return `<article class="dispute-card"><div class="dispute-head"><div><strong>${esc(order?.order_number ?? d.order_id)}</strong><small>${esc(disputeTypeLabel(d.type))} · ${t(`Opened ${esc(escDhakaDay(d.created_at))}`, `খোলা হয়েছে ${esc(bnDateLabel(escDhakaDay(d.created_at)))}`)}${order?.total != null ? t(` · Order total ${cash(order.total)}`, ` · অর্ডারের মোট ${cash(order.total)}`) : ""}</small></div>${badge(disputeStatusLabel(d.status), d.status === "open" || d.status === "waiting_seller" ? "red" : "")}</div><p class="dispute-reason">${esc(disputeReasonLabel(d.reason))}</p>${clockHTML}${d.escalated_at ? `<p class="muted dispute-clock"><small>${t(`In Nook mediation since ${esc(escDhakaDay(d.escalated_at))} — Nook will review the dispute and decide. No money moves until mediation decides.`, `${esc(bnDateLabel(escDhakaDay(d.escalated_at)))} থেকে Nook মধ্যস্থতায় আছে — Nook বিরোধটি পর্যালোচনা করে সিদ্ধান্ত নেবে। মধ্যস্থতার সিদ্ধান্ত না হওয়া পর্যন্ত কোনো টাকা যাবে না।`)}</small></p>` : ""}${counterPending ? `<p><strong>${t(`Counter-offer: ${cash(d.counter_offer_amount)} partial refund`, `পাল্টা প্রস্তাব: ${cash(d.counter_offer_amount)} আংশিক ফেরত`)}</strong> — ${t("the seller proposed this instead of a full refund", "বিক্রেতা সম্পূর্ণ ফেরতের বদলে এটি প্রস্তাব করেছেন")}${goodsTotal != null ? t(` (full refund would cover the goods total, ${cash(goodsTotal)} — shipping is not refunded)`, ` (সম্পূর্ণ ফেরত পণ্যের মোট মূল্য ${cash(goodsTotal)} কভার করত — শিপিং ফেরত দেওয়া হয় না)`) : ""}.</p><div class="pdp-shortcuts">${button("Accept counter-offer", "dispute-counter-accept", d.id, "solid")}${button("Reject counter-offer", "dispute-counter-reject", d.id, "quiet")}</div>` : d.counter_offer_status && d.counter_offer_amount != null ? `<p class="muted"><small>${t(`Counter-offer ${cash(d.counter_offer_amount)} — ${counterOfferStatusLabel(d.counter_offer_status)}.`, `পাল্টা প্রস্তাব ${cash(d.counter_offer_amount)} — ${counterOfferStatusLabel(d.counter_offer_status)}।`)}</small></p>` : ""}${(d.evidence_urls ?? []).length ? `<p><small>${local("Evidence")}: ${(d.evidence_urls ?? []).map((u, i) => `<a class="evidence-link" href="${esc(u)}" target="_blank" rel="noopener">${t(`Evidence ${i + 1}`, `প্রমাণ ${bnDigits(i + 1)}`)}</a>`).join(" · ")}</small></p>` : ""}${disputeThreadHTML(d)}${d.resolution ? `<p class="store-description">${t("Resolution: ", "সমাধান: ")}${disputeResolutionLabel(d.resolution)}${d.resolution_note ? " — " + esc(disputeResolutionNoteLabel(d.resolution_note)) : ""}${d.refund_amount != null ? t(" · Refund " + cash(d.refund_amount), " · ফেরত " + cash(d.refund_amount)) : ""}${d.resolved_at ? t(` · Resolved ${esc(escDhakaDay(d.resolved_at))}`, ` · সমাধান হয়েছে ${esc(bnDateLabel(escDhakaDay(d.resolved_at)))}`) : ""}</p><p class="muted"><small>${local("Refunds typically take 3–10 working days to reach the original payment method.")} ${textLink("Read the Return & refund policy", url("returns-policy"))}</small></p>` : ""}${canReply ? `<form class="suite-form" data-form="dispute-reply" novalidate><input type="hidden" name="id" value="${esc(d.id)}"><label>${local("Reply")}<textarea name="message" required rows="2" maxlength="500" placeholder="${local("Add more detail for the seller")}"></textarea></label><p class="field-error" data-form-error hidden></p><button class="quiet">${local("Send reply")}</button></form>` : ""}${canEscalate ? `<div class="pdp-shortcuts">${button("Escalate to mediation", "dispute-escalate", d.id, "quiet")}</div><p class="muted"><small>${local("Escalating sends the dispute to Nook mediation now — no money moves, the dispute just goes to mediation.")}</small></p>` : ""}</article>`;
        }).join("")
      : serverDisputesError ? "" : `<p class='muted'>${local('No disputes opened. Use “Open dispute” on an order to start one.')}</p>`}</section>`);
  }
  /* FE-1: search + dates are server-side (prefetchCommerce sends
     ?search=&from=&to= to GET /orders) — the rows here are already
     the filtered page, so there is no client-side filter. */
  const pageParams = {
    ...(q ? { q } : {}),
    ...(qFrom ? { from: qFrom } : {}),
    ...(qTo ? { to: qTo } : {}),
  };
  const pager = ordPager(tab, pageNum, pageParams);
  /* PK-F-A (#20): client-side CSV from the REAL loaded orders only
     (current tab, current page) — no server endpoint involved. */
  const csvHTML = `<div class="pdp-shortcuts">${button("Download order history (CSV)", "download-orders-csv", "", "quiet")}</div><p class="muted"><small>${local("Exports the orders loaded on this page (current tab).")}</small></p>`;
  if (!data.length)
    return wrap(`<div class="empty-orders"><svg viewBox="0 0 120 90" width="120" height="90" aria-hidden="true"><rect x="30" y="14" width="60" height="66" rx="6" fill="#F8F8F9" stroke="#19191F" stroke-width="3"/><rect x="42" y="28" width="36" height="4" fill="#19191F"/><rect x="42" y="40" width="36" height="4" fill="#92929A"/><rect x="42" y="52" width="24" height="4" fill="#92929A"/></svg><h2>${local("No orders yet")}</h2><p class="muted">${q || qFrom || qTo ? local("No orders match this search.") : local("Orders you place will appear here.")}</p><div class="pdp-shortcuts">${actionLink("Browse products", "/")}</div></div>`);
  /* Featured order: only on the unfiltered first page of View all —
     most recent active order, else most recent overall. It is
     excluded from the list below so it never appears twice; tab
     counts still include it. Filtered/paged views list everything
     in normal order. */
  const featured = tab === "all" && pageNum === 1 && !q && !qFrom && !qTo
    ? (data.find((o) => ["placed", "confirmed", "shipped"].includes(o.status)) ?? data[0])
    : null;
  const rest = featured ? data.filter((o) => o.id !== featured.id) : data;
  const restCount = featured && counts?.all != null ? Math.max(0, counts.all - 1) : rest.length;
  const disputeFor = (o) => disputes.find((d) => d.order_id === o.id);
  return wrap(
    (featured ? ordFeatured(featured, disputeFor(featured)) : "") +
    `<div class="ord-list-head"><h2>${t(`Your Orders (${restCount})`, `আপনার অর্ডার (${bnDigits(restCount)})`)}</h2><span class="muted">${t("Most recent first", "সাম্প্রতিক আগে")}</span></div>` +
    (rest.length
      ? `<div class="ord-list">${rest.map((o) => ordCard(o, disputeFor(o))).join("")}</div>`
      : `<p class="muted">${t("No other orders yet.", "আর কোনো অর্ডার নেই।")}</p>`) +
    pager + csvHTML,
  );
}

/* F100-L9 W1: the compare table's "Available options" row must show the
   PDP's REAL variants (fetchProductDetail), not the generated
   variantsFor() fallbacks on the catalogue row — strawberry shows
   "Gift pack, Standard" and Spykar keeps the seller's L, M, S, XL order
   instead of the fallback's S, M, L, XL. Details are cached per session
   (compareDetails); a failed fetch is NOT cached, so the next paint
   retries it and the row falls back honestly meanwhile. In-flight
   fetches are shared so a re-paint never doubles them. */
const compareDetails = new Map();
const compareDetailInflight = new Map();
async function loadCompareDetails(ids) {
  const missing = [...new Set(ids)].filter(
    (id) => id && !compareDetails.has(id) && !compareDetailInflight.has(id),
  );
  const pending = [...new Set(ids)]
    .filter((id) => compareDetailInflight.has(id))
    .map((id) => compareDetailInflight.get(id));
  if (!missing.length) {
    if (pending.length) await Promise.all(pending);
    return;
  }
  const jobs = missing.map((id) => {
    const job = (async () => {
      try {
        const d = await fetchProductDetail(id);
        if (d?.ok && d.item) compareDetails.set(id, d.item);
      } catch { /* stays fallback; retried on the next paint */ }
      compareDetailInflight.delete(id);
    })();
    compareDetailInflight.set(id, job);
    return job;
  });
  await Promise.all([...jobs, ...pending]);
}

async function comparisonPage() {
  /* A stale stored id may no longer be in the catalogue — drop it
     instead of crashing on x.name below (pre-existing hazard). */
  const rows = [...compared].map((id) => byId.get(id)).filter(Boolean);
  await loadCompareDetails(rows.map((x) => x.id));
  const facts = [
    ["Retail price", (x) => cash(x.price)],
    ["Offer", (x) => (x.discount ? pctOffLabel(x.discount) : "—")],
    ["Category", (x) => categoryName(x)],
    ["Seller", (x) => storeFor(x).name],
    ["Available options", (x) =>
      pdpVariantOptions(compareDetails.get(x.id) ?? x)
        .map((v) => v.name)
        .join(", ")],
    ["Bulk price (50 units)", (x) => cash(bulkUnitPrice(x, 50)) + t(" / unit", " / পণ্য")],
  ];
  return (
    crumb("Compare") +
    heading("Compare products", "Review up to four products side by side.") +
    (rows.length
      ? `${rows.length > 1 ? `<p class="muted"><small>${t("Scroll sideways to compare all products.", "সব পণ্য তুলনা করতে পাশে স্ক্রল করুন।")}</small></p>` : ""}<div class="surface pad table-wrap"><table class="commerce-table compare-table"><thead><tr><th scope="col">${esc(local("Product"))}</th>${rows.map((x) => `<th scope="col">${productImage(x)}<p>${link(x.name, url("product", { id: x.id }))}</p>${button("Remove", "compare", x.id)}</th>`).join("")}</tr></thead><tbody>${facts.map(([label, read]) => `<tr><th scope="row">${esc(local(label))}</th>${rows.map((x) => `<td>${esc(read(x))}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
      : empty(
          "No products to compare",
          "Open a product and select Compare product.",
          actionLink("Shop products", "/"),
        ))
  );
}
function couponTerms(c) {
  const kindText = c.kind === "percent" ? pctOffLabel(c.percent) : t(`${cash(c.off || 0)} off`, `${cash(c.off || 0)} ছাড়`);
  /* Council L5 (S-FE-2, E6-P3-4): scope shows a display name, never
     a machine slug/id — "স্টোর demo-store" and "· product <uuid>"
     both leaked. Unknown ids fall back to the generic localized
     word, never the raw id.
     Council L6 (S-FE-2, E6-P3): that fallback doubled the word —
     the demo store's display name IS the generic word ("Store"
     after the Demo-strip; the unresolved fallback is local("Store")
     too), so "· store Store" / "· স্টোর দোকান" printed. Show the
     name only when it is a real distinct name; otherwise the kind
     word alone (the badge already says Store).
     Council L7 (S-FE-2, E3-P3-2 — reconciles R2/E6 vs E3): the L6
     fix still left the GENERIC scope suffix ("· store" / "· স্টোর")
     next to the STORE badge, so the wallet row read "L21BAPI10
     STORE 10% off · min ৳500 · store" — kind + scope saying the
     same thing twice. R2/E6 called that clean because the two words
     differ (দোকান vs স্টোর); E3 is right that it doubles. Drop the
     scope suffix entirely when there is no distinct store name —
     the badge already carries the kind. A real distinct name still
     prints ("· store <Name>") because that identifies the store. */
  const rawStoreName = c.scope === "store" && c.store_id
    ? displayStoreName(stores.find((s) => s.id === c.store_id || s.slug === c.store_id)?.name ?? "")
    : "";
  const storeName = rawStoreName && rawStoreName !== "Store" && rawStoreName !== local("Store") ? rawStoreName : "";
  const productName = c.scope === "product" && c.product_id
    ? byId.get(c.product_id)?.name ?? local("Product")
    : null;
  const scopeText = c.scope === "product" && c.product_id ? t(` · product ${esc(productName)}`, ` · পণ্য ${esc(productName)}`) : c.scope === "store" && c.store_id ? (storeName ? t(` · store ${esc(storeName)}`, ` · স্টোর ${esc(storeName)}`) : "") : t(" · sitewide", " · সারা সাইটে");
  /* Slice B3: the server marks Select coupons (is_select) and names
     the stacking bucket (stacking_type) on every coupon view. */
  const selectText = c.is_select ? t(" · Select coupon", " · সিলেক্ট কুপন") : "";
  return `${kindText} · ${t(`min ${cash(c.min_spend || 0)}`, `সর্বনিম্ন ${cash(c.min_spend || 0)}`)}${c.max_discount ? t(" · max " + cash(c.max_discount) + " off", " · সর্বোচ্চ " + cash(c.max_discount) + " ছাড়") : ""}${scopeText}${selectText}${c.expires_at ? t(" · Valid until " + esc(String(c.expires_at).slice(0, 10)), " · বৈধ " + esc(bnDateLabel(String(c.expires_at).slice(0, 10))) + " পর্যন্ত") : ""}${c.already_redeemed ? t(" · already redeemed", " · ইতিমধ্যে ব্যবহার করা হয়েছে") : ""}`;
}

/* Slice B3: the badge is the server's stacking_type (platform /
   store / select) when present; the store_id fallback only covers
   rows from before the field existed. A per-product coupon occupies
   the Select bucket, so it shows Select, not Store. */
function couponTypeBadge(c) {
  const type = typeof c.stacking_type === "string" && c.stacking_type ? c.stacking_type : c.is_select ? "select" : c.store_id ? "store" : "platform";
  return `<span class="coupon-type-badge coupon-type--${type}">${local(type === "store" ? "Store" : type === "select" ? "Select" : "Platform")}</span>`;
}
function couponsWallet() {
  const list = serverCoupons ?? [];
  /* Loop 7 (I2): plain buyer language — no server internals.
     L34 FE-2 (E2 P2): a failed wallet load is unknown, not empty. */
  return `<section class="surface pad"><h2>${local("Coupons wallet")}</h2><p class="muted">${local("Coupons from your account. At checkout you can use up to three coupons together — one Platform coupon, one Store coupon and one Select coupon. Two coupons of the same kind can't be used on the same order. The checkout total is the authority.")}</p>${couponsLoadError ? `<p class="demo-note" role="alert">${t("Couldn't load your coupons — your wallet may not be empty. Check your connection and try again.", "আপনার কুপন লোড করা যায়নি — ওয়ালেট খালি নাও হতে পারে। সংযোগ দেখে আবার চেষ্টা করুন।")}</p><div class="pdp-shortcuts">${button("Try again", "coupons-retry", "", "solid")}</div>` : ""}${list.length ? `<ul class="wallet-list">${list.map((c) => `<li><div><strong>${esc(c.code)}</strong> ${couponTypeBadge(c)}<small>${couponTerms(c)}</small></div><div class="pdp-shortcuts">${c.already_redeemed ? badge(local("Redeemed")) : button("Apply at checkout", "apply-coupon", c.code, "solid") + button("Copy code", "pdp-coupon", c.code, "quiet")}</div></li>`).join("")}</ul>` : couponsLoadError ? "" : `<p class="muted">${local("No coupons in your wallet yet.")}</p>`}${actionLink("Go to checkout", url("checkout"))}</section>`;
}

/* ---- Slice B3: coins depth ----
   Streak: consecutive Dhaka-calendar-day check-ins (same UTC+6 day
   boundary the server enforces for check-in). A missed Dhaka day
   resets the streak to 0; checking in today (or yesterday, if today
   hasn't been checked in yet) keeps it alive.
   Expiry (migration 007): coins earned expire 12 months after they
   are granted — each ledger entry carries `expires_at` (NULL =
   never expires). Earnings written before the rule have NULL and
   are grandfathered: they never expire. Refund rows also carry
   NULL. Expired coins are NOT spendable: the balance is the
   spendable sum, and GET /coins reports the excluded amount as
   `expired_coins`. The ledger stays a complete audit trail.
   Exchange: POST /coins/exchange {coins} — multiple of 100, at
   least 100; 100 coins = a ৳10 flat sitewide coupon, valid 30 days,
   bound to this user only. Insufficient balance → 409. */
function dhakaDay(iso) {
  const ms = new Date(iso ?? "").getTime();
  if (!Number.isFinite(ms)) return "";
  return new Date(ms + 6 * 3600e3).toISOString().slice(0, 10);
}
function coinsStreak(ledger) {
  const days = new Set((ledger ?? []).filter((h) => h.reason === "checkin").map((h) => dhakaDay(h.at)).filter(Boolean));
  if (!days.size) return { streak: 0, checkedInToday: false };
  const today = dhakaDay(new Date().toISOString());
  let cursor = days.has(today) ? today : dhakaDay(new Date(Date.now() - 864e5).toISOString());
  let streak = 0;
  while (days.has(cursor)) {
    streak++;
    cursor = dhakaDay(new Date(new Date(cursor + "T00:00:00Z").getTime() - 864e5).toISOString());
  }
  return { streak, checkedInToday: days.has(today) };
}
function coinsReasonLabel(reason) {
  return { checkin: local("Daily check-in"), delivery: local("Delivery bonus"), review: local("Review bonus"), redeem: local("Coins used at checkout"), refund: local("Coins refunded") }[reason] ?? t("Coin activity", "কয়েনের কার্যকলাপ");
}
function coinsWallet() {
  /* Council L28 FE-2 (E3 P2): coins/ledger load failure is NOT a
     0 balance — banner + retry, balance shown as unknown, and
     check-in/exchange disabled until a successful load. */
  /* L29 FE-2 (E3 P3): ledger-only failure must not hide a known
     balance or block check-in/exchange — only activity/streak
     depth is degraded. Full error only when balance is unknown. */
  const coinsError = coinsLoadError || !serverCoins;
  const ledgerError = !coinsError && coinsLedgerLoadError;
  const balance = serverCoins?.balance ?? 0;
  const expiredCoins = serverCoins?.expired_coins ?? 0;
  const ledger = serverCoinsLedger?.items ?? serverCoins?.ledger ?? [];
  const value = Math.floor(balance / 100) * 10;
  const { streak, checkedInToday } = coinsStreak(ledger);
  /* The streak may run past the fetched ledger (limit 100): if every
     fetched check-in day is in the streak and more ledger rows exist
     beyond the fetch, the true streak could be longer — show "N+". */
  const checkinDays = new Set(ledger.filter((h) => h.reason === "checkin").map((h) => dhakaDay(h.at)).filter(Boolean)).size;
  const ledgerTotal = serverCoinsLedger?.total;
  const streakCapped = streak > 0 && streak === checkinDays && ledgerTotal != null && (serverCoinsLedger?.items?.length ?? 0) < ledgerTotal;
  const expiryLine = (h) => {
    if (h.delta <= 0) return local("No expiry");
    if (!h.expires_at) return h.reason === "refund" ? t("Never expires", "কখনো মেয়াদ শেষ হয় না") : local("Never expires (grandfathered)");
    const msLeft = new Date(h.expires_at).getTime() - Date.now();
    if (msLeft <= 0) return t(`Expired ${esc(fmtShortDate(h.expires_at))}`, `মেয়াদ শেষ হয়েছে ${esc(fmtShortDate(h.expires_at))}`);
    const left = Math.ceil(msLeft / 864e5);
    return t(`Expires ${esc(fmtShortDate(h.expires_at))} (${left} day${left === 1 ? "" : "s"} left)`, `মেয়াদ শেষ ${esc(fmtShortDate(h.expires_at))} (${bnDigits(left)} দিন বাকি)`);
  };
  return `<section class="surface pad"><h2>${local("My Coins")}</h2>${coinsError ? `<p class="demo-note" role="alert">${t("Couldn't load your coins — your balance is unknown, not zero. Check your connection and try again.", "আপনার কয়েন লোড করা যায়নি — ব্যালেন্স অজানা, শূন্য নয়। সংযোগ দেখে আবার চেষ্টা করুন।")}</p><div class="pdp-shortcuts">${button("Try again", "coins-retry", "", "solid")}</div>` : ledgerError ? `<p class="demo-note" role="alert">${t("Your coin activity couldn't be loaded — your balance shown here is correct and check-in still works.", "আপনার কয়েনের কার্যকলাপ লোড করা যায়নি — এখানে দেখানো ব্যালেন্স ঠিক আছে এবং চেক-ইন এখনও করা যাবে।")}</p><div class="pdp-shortcuts">${button("Try again", "coins-retry", "", "solid")}</div>` : ""}<p class="coins-balance"><strong>${coinsError ? "—" : t(String(balance), bnDigits(balance))}</strong> ${local("coins")}</p><p class="muted">${value ? t(`Worth ${cash(value)} off at checkout`, `চেকআউটে ${cash(value)} ছাড় পাবেন`) + " · " + local("100 coins = ৳10 off at checkout.") : local("Earn 100 coins to save ৳10 at checkout")}</p>${expiredCoins ? `<p class="muted">${t(`${expiredCoins} coin${expiredCoins === 1 ? "" : "s"} expired and no longer spendable.`, `${bnDigits(expiredCoins)}টি কয়েনের মেয়াদ শেষ হয়েছে, আর ব্যবহার করা যাবে না।`)}</p>` : ""}<p class="coins-streak">${streak > 0 ? t(`🔥 ${streak}${streakCapped ? "+" : ""}-day check-in streak`, `🔥 ${bnDigits(streak)}${streakCapped ? "+" : ""} দিনের চেক-ইন স্ট্রিক`) + (checkedInToday ? t(" — checked in today", " — আজ চেক-ইন করা হয়েছে") : t(" — check in today to keep it going", " — ধরে রাখতে আজ চেক-ইন করুন")) : local("No check-in streak yet — check in daily to build one. A missed day resets the streak.")}</p><div class="pdp-shortcuts">${button("Daily check-in · +20 coins", "checkin", "", "solid", coinsError ? "disabled" : "")}</div><h3>${local("Exchange coins for coupons")}</h3><p class="muted">${local("100 coins = a ৳10 coupon, valid 30 days, usable only by you. Exchange in multiples of 100 (minimum 100 coins).")}</p><form class="suite-form" data-form="exchange-coins" novalidate><label>${local("Coins to exchange")}<input name="coins" type="number" inputmode="numeric" min="100" step="100" required placeholder="100" aria-describedby="exchange-coins-error" value="${balance >= 100 ? Math.floor(balance / 100) * 100 : 100}"${coinsError ? " disabled" : ""}></label><p class="panel-note" id="exchange-coins-error" data-exchange-error hidden></p><button class="solid" type="submit" ${coinsError || balance < 100 ? "disabled" : ""}>${local("Exchange coins")}</button>${!coinsError && balance < 100 ? `<p class="muted"><small>${local("You need at least 100 coins to exchange.")}</small></p>` : ""}</form><div id="exchange-result">${lastExchange ? `<p class="demo-note">${t(`Exchanged ${lastExchange.coins_spent} coins → coupon `, `${bnDigits(lastExchange.coins_spent)}টি কয়েন বদলে কুপন `)}<strong>${esc(lastExchange.coupon_code)}</strong>${t(` worth ${cash(lastExchange.coupon_value)}, valid until ${esc(fmtShortDate(lastExchange.coupon_expires_at))}. New balance: ${lastExchange.balance} coins. The coupon is in your wallet — enter the code at checkout.`, ` মূল্য ${cash(lastExchange.coupon_value)}, বৈধ ${esc(fmtShortDate(lastExchange.coupon_expires_at))} পর্যন্ত। নতুন ব্যালেন্স: ${bnDigits(lastExchange.balance)}টি কয়েন। কুপনটি আপনার ওয়ালেটে আছে — চেকআউটে কোডটি লিখুন।`)}</p>` : ""}</div><h3>${local("How to earn")}</h3><ul class="earn-list"><li>${local("Daily check-in — +20 coins (once per day)")}</li><li>${local("Delivery — +5 coins when your order is delivered (paid once per order, when the seller marks it delivered or when you confirm receipt — whichever happens first)")}</li><li>${local("Review — +5 coins when you post a review (once per review you write; editing a review doesn't pay again)")}</li></ul><h3>${local("Recent activity")}</h3><p class="muted"><small>${local("Coins expire 12 months after they are issued. Coins earned before that rule was added never expire.")}</small></p>${coinsError || (ledgerError && !ledger.length) ? `<p class="muted">${t("Coin activity couldn't be loaded.", "কয়েনের কার্যকলাপ লোড করা যায়নি।")}</p>` : ledger.length ? `<ul class="wallet-list">${ledger.map((h) => `<li><div><strong>${esc(coinsReasonLabel(h.reason))}</strong><small>${h.reason === "refund" ? t(`Refunded ${esc(fmtShortDate(h.at))}`, `ফেরত পেয়েছেন ${esc(fmtShortDate(h.at))}`) : h.delta < 0 ? t(`Used ${esc(fmtShortDate(h.at))}`, `ব্যবহার করেছেন ${esc(fmtShortDate(h.at))}`) : h.delta > 0 ? t(`Earned ${esc(fmtShortDate(h.at))}`, `পেয়েছেন ${esc(fmtShortDate(h.at))}`) : t(`Date ${esc(fmtShortDate(h.at))}`, `তারিখ ${esc(fmtShortDate(h.at))}`)} · ${expiryLine(h)}</small></div><span>${h.delta > 0 ? "+" : ""}${t(String(h.delta), bnDigits(h.delta))}</span></li>`).join("")}</ul>` : `<p class="muted">${local("No coin activity yet.")}</p>`}</section>`;
}

function paymentTab() {
  const methods = serverPayments ?? [];
  return `<section class="surface pad"><h2>${local("Saved payment methods")}</h2>${serverPaymentsError && !methods.length ? `<div class="demo-note" role="alert"><p>${t("Couldn't load your saved payment methods — you may still have some. Check your connection and try again.", "আপনার সংরক্ষিত পেমেন্ট পদ্ধতি লোড করা যায়নি — আপনার পদ্ধতি থাকতে পারে। সংযোগ দেখে আবার চেষ্টা করুন।")}</p><div class="pdp-shortcuts">${button("Try again", "payments-retry", "", "solid")}</div></div>` : ""}${note("Only the last 4 digits are stored. No real card or wallet is charged.")}<p class="muted"><small>${local("Bonus balance: Nook has no bonus balance — coins are what reduce your total at checkout (100 coins = ৳10 off).")}</small></p><p class="scheme-badges" aria-label="${local("Payment methods")}"><span>Visa</span><span>Mastercard</span><span>bKash</span><span>Nagad</span><span>${local("Cash on delivery")}</span></p>${methods.length ? `<ul class="wallet-list">${methods.map((m) => `<li><div><strong>${esc(m.label)}</strong><small>${esc(paymentMethodLabel(m.kind))}${m.last4 ? " ···· " + esc(m.last4) : ""}</small></div><div class="pdp-shortcuts">${m.is_default ? badge(local("Default")) : button("Set default", "default-payment", m.id)}${button("Remove", "remove-payment", m.id)}</div></li>`).join("")}</ul>` : serverPaymentsError ? "" : `<p class="muted">${local("No payment methods saved yet.")}</p>`}<h3>${local("Add a payment method")}</h3><form class="suite-form" data-form="payment" novalidate><label>${local("Method")}<select name="kind"><option value="card">${local("Card")}</option><option value="bkash">bKash</option><option value="nagad">Nagad</option><option value="cod">${local("Cash on delivery")}</option></select></label>${field("Label (e.g. Visa)", "label", 'required maxlength="40"')}${field("Last 4 digits", "last4", 'maxlength="4" pattern="[0-9]{4}" inputmode="numeric"')}<p class="field-error" data-form-error hidden></p><button class="solid">${local("Save payment method")}</button></form></section>`;
}

function addressesTab() {
  const list = serverAddresses ?? [];
  return `<section class="surface pad"><h2>${local("Saved addresses")}</h2>${serverAddressesError && !list.length ? `<div class="demo-note" role="alert"><p>${t("Couldn't load your saved addresses — you may still have some. Check your connection and try again.", "আপনার সংরক্ষিত ঠিকানা লোড করা যায়নি — আপনার ঠিকানা থাকতে পারে। সংযোগ দেখে আবার চেষ্টা করুন।")}</p><div class="pdp-shortcuts">${button("Try again", "addresses-retry", "", "solid")}</div></div>` : ""}${note("Saved to your account. The default address pre-fills the checkout form.")}${list.length ? `<ul class="wallet-list">${list.map((a) => `<li><div><strong>${esc(addressLabelWord(a.label ?? "Address"))}</strong><small>${esc(a.recipient)} · ${esc(formatSavedAddress(a))}${a.phone ? " · " + esc(a.phone) : ""}</small></div><div class="pdp-shortcuts">${a.is_default ? badge(local("Default")) : button("Set default", "default-address", a.id)}${button("Edit", "edit-address", a.id)}${button("Remove", "remove-address", a.id)}</div></li>`).join("")}</ul>` : serverAddressesError ? "" : `<p class="muted">${local("No addresses saved yet.")}</p>`}<h3>${local("Add an address")}</h3><form class="suite-form" data-form="address" novalidate>${field("Label (e.g. Home)", "label", 'required maxlength="40" autocomplete="off"')}${field("Recipient name", "recipient", 'required maxlength="80" autocomplete="name"')}${field("Phone (optional)", "phone", 'type="tel" maxlength="20" autocomplete="tel" pattern="01[3-9][0-9]{8}" title="' + t("Enter a Bangladeshi mobile number, e.g. 01712345678 — do not use the +880 form", "বাংলাদেশি মোবাইল নম্বর লিখুন, যেমন ০১৭১২৩৪৫৬৭৮ — +৮৮০ ফর্মটি ব্যবহার করবেন না") + '"')}<label for="address-country">${local("Country/region")}<select id="address-country" name="country" autocomplete="country-name" required><option value="Bangladesh" selected>${local("Bangladesh")}</option></select></label><label for="address-state">${local("State/Province")}<select id="address-state" name="state" autocomplete="address-level1" required>${BD_DIVISIONS.map((d) => `<option value="${d}">${local(d)}</option>`).join("")}</select></label><label for="address-city">${local("City")}<select id="address-city" name="city" autocomplete="address-level2">${deliveryCities.map((city) => `<option value="${city}">${local(city)}</option>`).join("")}</select></label>${field("Street, house/apartment/unit", "address", 'required maxlength="160" autocomplete="street-address"')}${field("Apt, suite, unit, etc (optional)", "apt", 'maxlength="160" autocomplete="address-line2"')}${field("ZIP / postal code", "zip", 'required maxlength=\"20\" autocomplete=\"postal-code\" pattern="[A-Za-z0-9 \\-]{3,20}" title="' + t("3–20 letters, digits, spaces or hyphens, e.g. 1212", "৩–২০টি অক্ষর, সংখ্যা, স্পেস বা হাইফেন, যেমন ১২১২") + '"')}<label class="facet-check"><input type="checkbox" name="makeDefault"> ${local("Make this my default address")}</label><button class="solid">${local("Save address")}</button></form></section>`;
}

/* ---- PK-F-A (#8): real Settings tab ----
   Language: English / বাংলা only (Nook is EN/BN only) via the shared
   store-language module. Currency: BDT only, note only — no selector.
   Notification toggles: saved to the account via GET/PATCH
   /users/me/notifications (serverNotifPrefs, fetched in
   prefetchCommerce); localStorage "notif-prefs" is only the fallback
   while that fetch fails. Privacy: "Clear my data" removes buyer-side
   local data only (listed in LOCAL_DATA_KEYS); the server account is
   untouched, the user stays signed in. Account deletion is self-serve
   here: DELETE /api/v1/auth/account (confirm modal first). */
const LOCAL_DATA_KEYS = ["cart-selection", "cart-selection-known", "checkout-address-extras", "checkout-preview", "compare", "compared-suppliers", "delivery-city", "feedback", "followed-stores", "held-cart-lines", "messages", "notif-prefs", "orders", "quotes", "recent", "reports", "returns", "reviews", "saved-for-later", "ship-option", "use-coins", "nook-market-store-language", "ipr-reports", "nook-eva-history", "nook-eva-rating"];
/* Batch A (hacker F4): social-only accounts (Google/Facebook, no
   password yet) confirm password set/change and account deletion
   with a fresh 6-digit code emailed to the account address
   (POST /auth/account-otp/request, code sent back as otp_code).
   The frontend cannot know whether a password exists (/auth/me
   does not expose it), so the code option sits beside the password
   field in both forms and the backend decides: empty password +
   code works only for social-only accounts; a password account
   leaving the password empty still gets "current password is
   incorrect". The request button is handled by the
   "account-otp-request" click action; status/cooldown paint into
   [data-account-otp-status] without a repaint, so typed fields
   survive. */
function accountOtpFieldsHtml(errorId) {
  return `<p class="muted"><small>${t("Signed in with Google/Facebook and have no password yet? Leave the password empty and confirm with a code emailed to you instead.", "Google/Facebook দিয়ে সাইন ইন করেছেন এবং এখনো পাসওয়ার্ড নেই? পাসওয়ার্ড খালি রেখে ইমেইলে পাঠানো কোড দিয়ে নিশ্চিত করুন।")}</small></p><label>${t("Email confirmation code (only if you have no password)", "ইমেইল নিশ্চিতকরণ কোড (শুধু পাসওয়ার্ড না থাকলে)")}<input name="otp_code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" placeholder="••••••"></label>${errorId ? `<p class="field-error" role="alert" id="${errorId}" hidden></p>` : ""}<div class="pdp-shortcuts"><button type="button" class="quiet" data-do="account-otp-request">${t("Email me a code", "আমাকে কোড ইমেইল করুন")}</button></div><p class="muted" role="status" data-account-otp-status hidden></p>`;
}
/* Accept Bengali digits and pasted spaces; backend wants 6 ASCII digits. */
const normalizeOtpCode = (v) => String(v ?? "").replace(/[০-৯]/g, (d) => String("০১২৩৪৫৬৭৮৯".indexOf(d))).replace(/\D/g, "").slice(0, 6);
function settingsTab() {
  /* FE-2: server prefs win when loaded; the local copy is only the
     fallback while the server fetch fails. */
  const serverPrefs = serverNotifPrefs
    ? { orders: serverNotifPrefs.order_updates !== false, promotions: serverNotifPrefs.promotions !== false, messages: serverNotifPrefs.messages !== false }
    : null;
  const prefs = serverPrefs ?? read("notif-prefs", { orders: true, promotions: false, messages: true });
  const lang = storeLanguage();
  return `<section class="surface pad"><h2>${local("Settings")}</h2><form class="suite-form" data-form="settings" novalidate><h3>${local("Language")}</h3><p class="muted">${local("Nook is available in English and বাংলা only.")}</p><div class="ship-options-field" role="group" aria-label="${local("Shopping language")}"><p><strong>${local("Shopping language")}</strong></p><label class="facet-check"><input type="radio" name="language" value="en" ${lang === "en" ? "checked" : ""}> <span>English</span></label><label class="facet-check"><input type="radio" name="language" value="bn" ${lang === "bn" ? "checked" : ""}> <span>বাংলা</span></label></div><h3>${local("Currency")}</h3><p class="muted">${local("Prices are shown in Bangladeshi taka (৳) only — no other currency is offered.")}</p><h3>${local("Notifications")}</h3><p class="muted">${serverNotifPrefs ? local("Saved to your account — these choices travel with your account.") : local("Saved on this device only for now — your saved notification settings couldn't be loaded from the server.")}</p><label class="facet-check"><input type="checkbox" name="notifOrders" ${prefs.orders ? "checked" : ""}> ${local("Order updates")}</label><label class="facet-check"><input type="checkbox" name="notifPromotions" ${prefs.promotions ? "checked" : ""}> ${local("Deals and promotions")}</label><label class="facet-check"><input type="checkbox" name="notifMessages" ${prefs.messages ? "checked" : ""}> ${local("Messages")}</label><button class="solid">${local("Save settings")}</button></form><h3>${local("Change password")}</h3><p class="muted">${local("Changing your password signs you out everywhere — you'll need to sign in again with the new password.")}</p><form class="suite-form" data-form="change-password" novalidate><label>${local("Current password")}<input name="currentPassword" type="password" maxlength="128" autocomplete="current-password"></label><p class="field-error" role="alert" id="change-password-current-error" hidden></p>${accountOtpFieldsHtml("change-password-otp-error")}<label>${local("New password")}<input name="newPassword" type="password" required minlength="8" maxlength="128" autocomplete="new-password"></label><p class="field-error" role="alert" id="change-password-new-error" hidden></p><label>${local("Confirm new password")}<input name="confirmPassword" type="password" required minlength="8" maxlength="128" autocomplete="new-password"></label><p class="field-error" role="alert" id="change-password-confirm-error" hidden></p><button class="solid">${local("Change my password")}</button></form><h3>${local("Privacy")}</h3><p class="muted">${local("Your account data — profile, addresses, orders, coins, coupons — lives on Nook's server. This device only holds display choices (language, notification choices, cart selection, recently viewed, followed stores).")}</p><div class="pdp-shortcuts">${button("Clear my data", "clear-local-data", "", "quiet")}</div><p class="muted"><small>${local("Clear my data removes the Nook data stored on this device only. Your server account and its orders are untouched, and you stay signed in.")}</small></p><h3>${local("Delete account")}</h3><p class="muted">${local("Permanently deletes your Nook account and signs you out. This cannot be undone.")}</p><div class="pdp-shortcuts"><button type="button" class="quiet" data-do="delete-account" data-value="" style="background:var(--red-soft);color:var(--red-dark);border-color:var(--red-soft)">${local("Delete my account")}</button></div><h3>${local("Sign out")}</h3><div class="pdp-shortcuts">${button("Sign out", "account-sign-out", "", "quiet")}</div></section>`;
}

/* PK-F-A (#1): Overview — profile card, 4 shortcut tiles, order
   status tiles from real server totals, and In dispute. Nook keeps
   appeals and returns/refunds in one disputes list, so the single
   tile points at the real disputes list (with the open-dispute
   count) instead of an Alipay-style resolution centre, which Nook
   doesn't have. (F2-11: the duplicate "My appeal" tile is gone.) */
/* Loop 25 W1 (L24-W4-2): the overview tile counted every wallet entry
   as "available", including already-redeemed coupons — for the buyer
   who redeemed BF370/BF500 the tile said "3 available" while only 1
   was usable. Usable = not redeemed and not past expires_at (stored
   "YYYY-MM-DD HH:MM:SS", UTC — 07:59 UTC = 13:59 Dhaka). */
function couponUsable(c) {
  if (c.already_redeemed) return false;
  if (!c.expires_at) return true;
  const t = Date.parse(String(c.expires_at).replace(" ", "T") + "Z");
  return !Number.isFinite(t) || t > Date.now();
}
function overviewContent(profile) {
  const counts = serverOrderStatusCounts;
  const openDisputes = (serverDisputes ?? []).filter((d) => d.status === "open" || d.status === "waiting_seller").length;
  const num = (n) => (n == null ? "" : " · " + (storeLanguage() === "bn" ? bnDigits(n) : n));
  const statusTiles = [
    [local("Placed") + num(counts?.placed), url("orders", { tab: "to-pay" })],
    [local("To be shipped") + num(counts?.toShip), url("orders", { tab: "processing" })],
    [local("Shipped") + num(counts?.shipped), url("orders", { tab: "processed" })],
    [local("To be reviewed") + num(counts?.toReview), url("orders", { tab: "to-review" })],
  ];
  return `<section class="surface pad"><h2>${esc(profile.name ?? local("Your account"))}</h2>${profile.email ? `<p class="muted">${esc(profile.email)}</p>` : ""}<div class="pdp-shortcuts">${actionLink("Edit profile", url("account", { tab: "profile" }))}${link("Settings", url("account", { tab: "settings" }), "quiet")}${button("Sign out", "account-sign-out", "", "quiet")}</div></section><div class="supplier-grid">${[
    [local("Wishlist") + num(serverWishlist?.length), url("account", { tab: "saved" })],
    [local("My Coins") + (serverCoins ? " · " + num(serverCoins.balance).slice(3) + " " + local("coins") : ""), url("account", { tab: "coins" })],
    [local("My Coupons") + (serverCoupons ? " · " + num((serverCoupons ?? []).filter(couponUsable).length).slice(3) + " " + local("available") : ""), url("account", { tab: "coupons" })],
    [local("Notifications") + (serverUnread ? " · " + num(serverUnread).slice(3) + " " + local("unread") : ""), url("account", { tab: "notifications" })],
  ].map(([label, path]) => `<a class="surface account-tile" href="${path}"><strong>${label}</strong><span><svg class="nk-arrow nk-arrow-up" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8"/></svg></span></a>`).join("")}</div><h3>${local("My orders")}</h3><div class="supplier-grid">${statusTiles.map(([label, path]) => `<a class="surface account-tile" href="${path}"><strong>${label}</strong><span><svg class="nk-arrow nk-arrow-up" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8"/></svg></span></a>`).join("")}<a class="surface account-tile" href="${url("orders")}"><strong>${local("Buy again")}${num(counts?.toReview)}</strong><span><svg class="nk-arrow nk-arrow-up" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8"/></svg></span></a></div><h3>${local("Disputes & appeals")}</h3><div class="supplier-grid"><a class="surface account-tile" href="${url("orders", { tab: "disputes" })}"><strong>${local("In dispute")}${" · " + num(openDisputes).slice(3) + " " + local("open")}</strong><span><svg class="nk-arrow nk-arrow-up" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8"/></svg></span></a></div><p class="muted"><small>${local("Nook keeps appeals and returns/refunds in one disputes list — there is no separate resolution centre.")}</small></p><div class="supplier-grid"><a class="surface account-tile" href="${url("account", { tab: "followed" })}"><strong>${local("Followed stores")} · ${storeLanguage() === "bn" ? bnDigits(followedStores.size) : followedStores.size}</strong><span><svg class="nk-arrow nk-arrow-up" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8"/></svg></span></a><a class="surface account-tile" href="${url("account", { tab: "profile" })}"><strong>${local("Delivery profile")}</strong><span><svg class="nk-arrow nk-arrow-up" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8"/></svg></span></a><a class="surface account-tile" href="${url("rfq")}"><strong>${local("Sourcing requests")}</strong><span><svg class="nk-arrow nk-arrow-up" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8"/></svg></span></a></div>`;
}

function accountPage() {
  if (!authedNow) return signInEmpty("Account", "Sign in to manage your account, orders, wishlist, coins and coupons.");
  /* L12 P3: buyer orders live at view=orders — ?tab=orders used to
     silently render the overview. Redirect to the orders list. */
  if (p.get("tab") === "orders") { location.replace(url("orders")); return ""; }
  /* Council L5 (S-FE-2, E3-P3): the real wishlist tab is tab=saved —
     a bookmarked ?tab=wishlist silently rendered the overview. Same
     L12-style redirect as tab=orders above. */
  if (p.get("tab") === "wishlist") { location.replace(url("account", { tab: "saved" })); return ""; }
  /* Council L6 (S-FE-2, E3-P3): disputes live under view=orders —
     a bookmarked ?tab=disputes silently rendered the overview. Same
     L12-style redirect. */
  if (p.get("tab") === "disputes") { location.replace(url("orders", { tab: "disputes" })); return ""; }
  const tabs = [
    ["overview", "Overview"],
    ["saved", "Wishlist"],
    ["profile", "Profile"],
    ["addresses", "Addresses"],
    ["payment", "Payment"],
    ["notifications", "Notifications"],
    ["coupons", "My Coupons"],
    ["coins", "My Coins"],
    ["followed", "Followed stores"],
    ["recent", "Recently viewed"],
    ["settings", "Settings"],
  ];
  const tab = tabs.some((x) => x[0] === p.get("tab"))
    ? p.get("tab")
    : "overview";
  const profile = serverProfile ?? {};
  let content;
  /* Council L15 FE-2 (E3 P3 residual): the saved tab no longer
     hydrates the catalogue. wishlistTiles() renders entirely from
     the server wishlist rows (name/price/image/category), and
     add-quick fetches the single item on demand when byId misses
     (L5 second layer) — so the L5 on-demand hydration here only
     bought an 8-page products walk + stores, and its settle
     repaint() re-ran the whole account prefetch (cart/auth/me/
     wishlist a second time: 18 requests / 14 unique on a fresh
     load, even with an empty wishlist). Boot's catalogue prefetch
     skips saved like every other account tab now; recent is the
     only tab that resolves ids through the catalogue. */
  /* L33 FE-2: a failed profile (auth/me 5xx) is the account
     error on EVERY tab — the short-circuited prefetch loaded no
     tab data, so tab branches would masquerade as empty/zero.
     role=alert like the orders error (E3 P2). */
  if (accountLoadError && !serverProfile)
    /* L37 FE-2 r2: 429 gets the auth modal's distinct wait copy
       (FE-3); 500/network keep the connection copy unchanged.
       t() output passes through errorState's local() untouched
       (no dict key for either string). */
    content = errorState("Couldn't load your account", accountLoadErrorStatus === 429 ? t("Too many tries — please wait a moment and try again.", "অনেকবার চেষ্টা করা হয়েছে — কিছুক্ষণ অপেক্ষা করে আবার চেষ্টা করুন।") : "Check your connection and try again.", `<div class="pdp-shortcuts">${button("Try again", "account-retry", "", "solid")}${actionLink("Browse products", "/")}</div>`, false, true);
  else if (tab === "saved" && wishlistLoadError && !serverWishlist?.length)
    content = errorState("Couldn't load your wishlist", "Check your connection and try again.", `<div class="pdp-shortcuts">${button("Try again", "account-retry", "", "solid")}${actionLink("Browse products", "/")}</div>`, false, true);
  else if (tab === "saved")
    content = serverWishlist?.length
      ? `<div class="pdp-shortcuts">${button("Share wishlist", "share-wishlist", "", "solid")}</div><p class="muted"><small>${local("Anyone with the link can see these items — they can't edit your wishlist or see your account.")}</small></p>` + wishlistTiles(serverWishlist)
      : empty("Your wishlist is empty", "Save a product to find it here.", actionLink("Browse products", "/"));
  else if (tab === "recent") {
    /* Council L2 (S-FE-2): account loads skip the catalogue prefetch,
       so the first visit to this tab (including SPA navigation from
       another account tab) hydrates the catalogue on demand and
       repaints when it lands. The flag keeps one in-flight request
       from scheduling a repaint loop.
       Council L15 FE-2: that settle repaint is a data-arrival
       repaint, not a user action — a plain paint() re-ran the
       account prefetch (cart + auth/me a second time on a fresh
       load). bootRepaint reuses the just-completed prefetch for
       this tab (<30s, profile loaded; see prefetchCommerce), so
       only the render repeats, now with byId populated. A slow
       catalogue (>30s) or failed first prefetch falls through and
       refetches, exactly as before. */
    /* Council L31 FE-2 (E3-P3-5): an empty recently-viewed list
       still fetched the whole catalogue (products x8, ~213 KB) to
       resolve zero ids. Only hydrate when there is an id to
       resolve; the empty state below needs no catalogue. */
    const recentIds = read("recent", []);
    if (Array.isArray(recentIds) && recentIds.length && !isCatalogLoaded() && !catalogLoadError() && !recentCatalogRequested) {
      recentCatalogRequested = true;
      void ensureCatalog().then(() => { if (view === "account" && p.get("tab") === "recent") paint({ bootRepaint: true }); });
    }
    const visited = (Array.isArray(recentIds) ? recentIds : [])
      .map((id) => byId.get(id))
      .filter(Boolean);
    content = visited.length
      ? tiles(visited)
      : empty(
          "No products viewed",
          "Recently opened product pages will appear here.",
          actionLink("Browse products", "/"),
        );
  } else if (tab === "profile")
    /* Council L32 FE-2 (E3-P3-2): novalidate + in-page localized
       errors, same shape as coins exchange (L31) — the native
       pattern bubble followed the browser UI language, so BN users
       on an EN browser got "Please match the requested format." */
    content = `<section class="surface pad"><h2>${local("Profile")}</h2><p class="muted">${t(`Email: ${esc(profile.email ?? "")} (can't be changed here)`, `ইমেইল: ${esc(profile.email ?? "")} (এখানে পরিবর্তন করা যাবে না)`)}</p><form class="suite-form" data-form="profile" novalidate>${field("Display name", "name", `required maxlength="70" autocomplete="name" aria-describedby="profile-name-error" value="${esc(profile.name ?? "")}"`)}<p class="field-error" id="profile-name-error" data-profile-error="name" hidden></p>${field("Phone (optional)", "phone", `type="tel" maxlength="20" autocomplete="tel" pattern="01[3-9][0-9]{8}" aria-describedby="profile-phone-error" title="${t("Enter a Bangladeshi mobile number, e.g. 01712345678 — do not use the +880 form", "বাংলাদেশি মোবাইল নম্বর লিখুন, যেমন ০১৭১২৩৪৫৬৭৮ — +৮৮০ ফর্মটি ব্যবহার করবেন না")}" value="${esc(profile.phone ?? "")}"`)}<p class="field-error" id="profile-phone-error" data-profile-error="phone" hidden></p><button class="solid">${local("Save profile")}</button></form></section>`;
  else if (tab === "payment")
    content = paymentTab();
  else if (tab === "addresses")
    content = addressesTab();
  else if (tab === "notifications")
    content = notificationsTab();
  else if (tab === "coupons")
    content = couponsWallet();
  else if (tab === "coins")
    content = coinsWallet();
  else if (tab === "settings")
    content = settingsTab();
  else if (tab === "followed")
    /* Slice B4: the list is the server's (GET
       /users/me/followed-stores, fetched in prefetchCommerce); the
       local cache only fills in while that fetch is pending. */
    content = (() => {
      const serverList = serverFollowedStores ?? null;
      if (serverList !== null) {
        if (!serverList.length) return empty("No stores followed", "Follow a store from any product page or storefront.", actionLink("Browse products", "/"));
        return `<div class="supplier-grid">${serverList.map((store) => `<article class="surface supplier-card">${storeAvatarHTML(store)}<h2>${esc(displayStoreName(store.name))}</h2><p class="muted">${esc(storeRatingText(store))}</p>${actionLink("Visit storefront", url("store", { id: store.id }))} ${button("Unfollow", "follow-store", store.id)}</article>`).join("")}</div>`;
      }
      /* Council L3: the server list failed to load — retry/error,
         never "No stores followed". The local cache is empty in a
         fresh session even when the buyer follows stores, so it
         cannot stand in for a failed fetch. */
      if (serverFollowedStoresError)
        return errorState(
          "Couldn't load your followed stores",
          "Check your connection and try again — your followed stores are safe.",
          `<div class="pdp-shortcuts">${button("Try again", "followed-retry", "", "solid")}${actionLink("Browse products", "/")}</div>`,
        );
      if (!followedStores.size) return empty("No stores followed", "Follow a store from any product page or storefront.", actionLink("Browse products", "/"));
      return `<div class="supplier-grid">${[...followedStores].map((id) => {
          const store = stores.find((s) => s.id === id)
            ?? read("seller-registered-stores", []).find((s) => s.id === id || s.slug === id);
          if (!store) return "";
          return `<article class="surface supplier-card">${storeAvatarHTML(store)}<h2>${esc(displayStoreName(store.name))}</h2><p>${[store.focus ? local(store.focus) : "", store.city ? local(cityOnly(store.city)) : ""].filter(Boolean).join(" · ")}</p><p class="muted">${esc(storeRatingText(store))}</p>${actionLink("Visit storefront", url("store", { id: store.id }))} ${button("Unfollow", "follow-store", store.id)}</article>`;
        }).join("")}</div>`;
    })();
  else
    content = overviewContent(profile);
  return (
    crumb("Account") +
    /* D4-02: the H1 repeated the buyer's name at display size on
       every tab (the profile card already shows it) — short H1. */
    heading(
      "Your account",
      "Manage your shopping and sourcing activity.",
    ) +
    `<div class="section-tabs account-tabs">${tabs.map(([id, name]) => `<a href="${url("account", { tab: id })}"${tab === id ? ' aria-current="page"' : ""}>${local(name)}${id === "notifications" && serverUnread ? t(` (${serverUnread})`, ` (${bnDigits(serverUnread)})`) : ""}</a>`).join("")}</div>` +
    content
  );
}
function wishlistTiles(items) {
  return `<div class="suite-grid">${items.map((w) => `<article class="mini-card"><a href="${url("product", { id: w.product_id })}"><div class="mini-image">${w.image_path ? `<img src="${esc(w.image_path)}" alt="${esc(w.name)}" width="600" height="600" loading="lazy" decoding="async">` : `${noImageTile()}`}</div><div class="mini-copy"><small>${esc(categoryName({ category: w.category }))}</small><h3>${esc(w.name)}</h3>${isDemoProduct(w) ? `<span class="suite-badge red">${demoNotForSaleLabel()}</span>` : ""}<span class="money${showStruck(w, w.price) ? " sale" : ""}">${cash(w.price)}</span> ${showStruck(w, w.price) ? `<s>${cash(w.original)}</s>` : ""}</div></a><div class="pdp-shortcuts wishlist-actions">${isDemoProduct(w) ? `<button type="button" class="quiet" disabled aria-disabled="true">${demoNotForSaleLabel()}</button>` : `<button type="button" class="quiet nk-cart-add" data-do="add-quick" data-value="${esc(w.product_id)}">${NK_BAG_ICO}<span>${local("Add to cart")}</span></button>`}<button type="button" class="quiet" data-do="unsave" data-value="${esc(w.product_id)}">${local("Remove")}</button></div></article>`).join("")}</div>`;
}
/* Batch C — opt-in shared wishlist (?view=wishlist&share=<token>).
   No sign-in needed: anyone with the owner's minted link sees the
   saved items and nothing else. Old ?user=<id> links no longer
   resolve (that was enumerable). */
let sharedWishlistCache = { user: "", items: null, error: "" };
async function sharedWishlistPage() {
  const userId = (p.get("share") || "").trim();
  if (!userId) {
    /* Parallel-copy D3-03 port: view=wishlist with no user param was
       a dead end for the owner (header heart / bookmarks land here).
       Signed in -> your own wishlist tab; guest -> sign-in gate. */
    if (authedNow) { location.replace(url("account", { tab: "saved" })); return ""; }
    /* L23 fix-fe (E6 P3): no store-language dictionary entry for this
       string (unlike the cart/orders gates), so pass the t()-localized
       note; signInEmpty's local() passes it through unchanged. */
    return signInEmpty("Wishlist", t("Sign in to see your saved products.", "সংরক্ষিত পণ্য দেখতে সাইন ইন করুন।"), { continueShopping: true });
  }
  if (sharedWishlistCache.user !== userId) sharedWishlistCache = { user: userId, items: null, error: "" };
  /* Minted tokens are 64 hex chars — anything else can never
     resolve, so skip the fetch and its console 404. */
  if (!/^[0-9a-f]{64}$/i.test(userId)) sharedWishlistCache.error = "not-found";
  if (sharedWishlistCache.items === null && !sharedWishlistCache.error) {
    try {
      const c = await loadCommerce();
      const page = await c.store.getSharedWishlist(userId);
      sharedWishlistCache.items = Array.isArray(page) ? page : (page?.items ?? []);
    } catch (e) {
      sharedWishlistCache.error = e?.status === 404 ? "not-found" : "load-failed";
    }
  }
  const head = crumb("Shared wishlist") + heading("Shared wishlist", "Saved items, shared from Nook.");
  if (sharedWishlistCache.error === "not-found")
    return head + empty("This wishlist isn't available", "It may have been deleted, or the link is wrong.", actionLink("Browse products", "/"));
  if (sharedWishlistCache.error)
    return head + empty("This wishlist couldn't be loaded", "Please try again in a moment.", actionLink("Browse products", "/"));
  const items = sharedWishlistCache.items ?? [];
  const ownLink = false;
  if (!items.length)
    return head + empty("This wishlist is empty", "Nothing has been saved to it yet.", actionLink("Browse products", "/"));
  return (
    head +
    `<p class="muted">${t(`${items.length} saved item${items.length === 1 ? "" : "s"} · Read-only — visitors can't edit this wishlist or see who saved it.`, `${bnDigits(items.length)}টি সংরক্ষিত পণ্য · শুধু দেখার জন্য — দর্শকরা এই উইশলিস্ট বদলাতে বা কে সংরক্ষণ করেছে তা দেখতে পারবেন না।`)}${ownLink ? ` ${t("This is your wishlist — manage it under", "এটি আপনার উইশলিস্ট — পরিচালনা করুন")} ${textLink("Account → Wishlist", url("account", { tab: "saved" }))}.` : t(" Sign in to save your own wishlist.", " নিজের উইশলিস্ট সংরক্ষণ করতে সাইন ইন করুন।")}</p>` +
    sharedWishlistTiles(items)
  );
}
/* Read-only wishlist cards: a product link and nothing else — no
   Add to cart, no Remove, no account actions for visitors. */
function sharedWishlistTiles(items) {
  return `<div class="suite-grid">${items.map((w) => `<article class="mini-card"><a href="${url("product", { id: w.product_id })}"><div class="mini-image">${w.image_path ? `<img src="${esc(w.image_path)}" alt="${esc(w.name)}" width="600" height="600" loading="lazy" decoding="async">` : `${noImageTile()}`}</div><div class="mini-copy"><small>${esc(categoryName({ category: w.category }))}</small><h3>${esc(w.name)}</h3>${isDemoProduct(w) ? `<span class="suite-badge red">${demoNotForSaleLabel()}</span>` : ""}<span class="money${showStruck(w, w.price) ? " sale" : ""}">${cash(w.price)}</span> ${showStruck(w, w.price) ? `<s>${cash(w.original)}</s>` : ""}</div></a></article>`).join("")}</div>`;
}
function notificationsTab() {
  const page = serverNotifications ?? {};
  const list = Array.isArray(page) ? page : (page.items ?? []);
  /* Council L5 (S-FE-2, E3-P3): the fetch asks per_page=100 (the
     server default is 20), so all 23 rows render on one page — the
     count line below proves the tail is reachable instead of
     silently cut off.
     Council L6 (S-FE-2, E3-P2-2): past 100 rows a Load more button
     pages forward (100 rows per page) instead of cutting the tail
     off — a seller with 665 notifications can now reach all of them. */
  const total = page.total ?? list.length;
  const hasMore = list.length > 0 && list.length < total;
  /* Council L8 (S-FE-2, E6-P2-1 / E3-P3-2): the seller-center render
     (seller.js scrubStoreName) strips the raw "Demo Store" name, but
     this account-tab list rendered n.title / n.body verbatim — 57
     "Demo Store" hits in 100 rows. Same display-only scrub at render
     time: "Demo Store" reads as "Store" (matches the seller-center
     "Store-এ নতুন অর্ডার…" / "on Store"). DB untouched; the buyer
     rows carry no store name, so the replace is a no-op for them. */
  const scrubStoreName = (text) => String(text ?? "").split("Demo Store").join("Store");
  /* L12 P1: a row with a target_url is a link to that target (like the
     seller side) and marks read on click via keepalive; a row with no
     target (e.g. a payout notice) stays plain text, never a dead link. */
  const row = (n) => {
    const text = `<strong>${esc(scrubStoreName(n.title))}</strong><small>${[esc(scrubStoreName(n.body)), n.created_at ? esc(fmtShortDate(n.created_at)) : ""].filter((x) => x).join(" · ")}</small>`;
    /* L42: internal-path allowlist only — javascript:/external/protocol-relative render as plain text. */
    const safeTarget = typeof n.target_url === "string" && /^\/(?!\/)[^\s]*$/.test(n.target_url.trim()) ? n.target_url.trim() : null;
    const body = safeTarget
      ? `<a class="notif-link" href="${esc(safeTarget)}" data-do="notif-open" data-value="${esc(n.id)}">${text}</a>`
      : `<div>${text}</div>`;
    return `<li>${body}<div class="pdp-shortcuts">${n.read ? badge(local("Read")) : button("Mark read", "notif-read", n.id)}</div></li>`;
  };
  const notifError = serverNotificationsError || serverUnreadError;
  return `<section class="surface pad"><h2>${local("Notifications")}</h2>${notifError ? `<p class="demo-note" role="alert">${t("Couldn't load your notifications — this list may be incomplete, not empty. Check your connection and try again.", "আপনার বিজ্ঞপ্তি লোড করা যায়নি — এই তালিকা অসম্পূর্ণ হতে পারে, খালি নয়। সংযোগ দেখে আবার চেষ্টা করুন।")}</p><div class="pdp-shortcuts">${button("Try again", "notif-retry", "", "solid")}</div>` : ""}${list.length ? `<p class="muted">${t(`Showing ${list.length} of ${total} notifications`, `${bnDigits(total)}টি নোটিফিকেশনের মধ্যে ${bnDigits(list.length)}টি দেখানো হচ্ছে`)}</p>` : ""}${serverUnread > 0 ? `<div class="pdp-shortcuts">${button("Mark all as read", "notif-read-all", "", "solid")}</div>` : ""}${list.length ? `<ul class="wallet-list">${list.map(row).join("")}</ul>` : notifError ? "" : `<p class="muted">${local("No notifications yet.")}</p>`}${hasMore ? `<div class="pdp-shortcuts">${button("Load more", "notif-more", "", "solid")}</div>` : ""}</section>`;
}

function supportPage(protection = false) {
  const entries = protection
    ? [
        [
          "Shipping & delivery",
          "Delivery times and costs are estimates — check them at checkout or in your quote request.",
        ],
        [
          "Returns & refunds",
          "Eligible items get a 3-day easy return after delivery; Buyer Protection covers general issues for 15 days (90 days for non-receipt). Open a dispute from the order and choose Return request.",
        ],
        [
          "Payments & disputes",
          "No real payment is taken. Buyer protection covers delivered orders for 15 days (90 days for non-receipt) — open a dispute from the order if something is wrong.",
        ],
      ]
    : [
        [
          "How do I track an order?",
          "Open Orders & returns, select an order, and choose Track order.",
        ],
        [
          "How do I contact a supplier?",
          "Open a supplier storefront and choose Contact supplier to save a local draft.",
        ],
        [
          "How do I buy in bulk?",
          "Open Wholesale or choose the Wholesale tab on a product, then request a quote.",
        ],
        [
          "Can I return a product?",
          "Open Orders & returns to start a return request.",
        ],
      ];
  return (
    crumb(protection ? "Buyer protection" : "Help center") +
    heading(
      protection ? "Buyer protection" : "How can we help?",
      "Shipping, payments, returns, and sourcing.",
    ) +
    `<section class="surface pad faq">${entries.map(([q, a]) => `<details><summary>${local(q)}</summary><p>${local(a)}</p></details>`).join("")}</section>`
  );
}
/* Council L28 FE-2 round 3 (R FAIL, orders payload): scroll-intent
   gate for the deferred More-to-love catalogue hydration (see paint).
   Module-level so a boot/data repaint re-arming the rail does not
   forget that the reader already scrolled, and so each paint aborts
   the previous paint's listeners/observer instead of stacking them. */
let moreToLoveScrollIntent = false;
/* L30 FE-2: set by orders-retry — the recovered rail must wait for
   reader intent even if it arms below the fold (see paint gate). */
let moreToLoveRequireIntent = false;
let moreToLoveArmAbort = null;
let contactAlertObserver = null;
function syncContactAlerts() {
  const sync = () => {
    main.querySelectorAll(".contact-field-error").forEach((el) => {
      const show = !el.hidden && el.textContent.trim();
      if (show && el.getAttribute("role") !== "alert") {
        el.setAttribute("role", "alert");
        const shown = el.textContent;
        requestAnimationFrame(() => { if (el.isConnected && el.textContent === shown) el.textContent = shown; });
      } else if (!show && el.hasAttribute("role")) el.removeAttribute("role");
    });
  };
  sync();
  if (!contactAlertObserver && typeof MutationObserver !== "undefined") {
    contactAlertObserver = new MutationObserver(() => {
      if (view !== "contact") return;
      sync();
    });
    contactAlertObserver.observe(main, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["hidden", "role"] });
  }
}

async function paint({ bootRepaint = false } = {}) {
  const seq = ++paintSeq;
  /* PK-H (#17): first paint only — a neutral skeleton while the
     page's data loads. Later paints are fast local re-renders.
     Council L6 (S-FE-2, E5-P3-2): affiliate/transparency block on
     GET /api/v1/public/stats before returning any HTML — without a
     skeleton the main stays blank for ~5 s under load. */
  if (
    seq === 1 &&
    ["product", "search", "superdeals", "cart", "account", "orders", "store", "department", "categories", "checkout", "confirmation", "affiliate", "transparency"].includes(view)
  ) {
    main.innerHTML = pageSkeleton(view);
  }
  await prefetchCommerce({ bootRepaint });
  if (seq !== paintSeq) return;
  /* Council L6 (S-FE-2, E3-P1-2): boot() paints twice (once at once,
     once after the catalogue lands) and every paint rebuilds
     #suite-main from scratch — anything typed into the checkout form
     in between was silently wiped (same race as the Loop 23 IPR/RFQ
     forms). Snapshot the live checkout forms before this paint
     replaces them; the values + focus are restored after the render
     below. */
  const checkoutSnaps = view === "checkout"
    ? ['[data-form="checkout"]', '[data-form="checkout-address"]', '[data-form="coupon"]'].map((sel) => ({ sel, snap: snapshotLiveForm(sel) }))
    : [];
  /* F100-L7 W1: re-derive `compared` now that the catalogue may be
     hydrated (no-op until byId is populated) — the compare page and
     the PDP button below must see the stored set, not the empty
     module-eval one. */
  syncCompared();
  paintHeader();
  infiniteCtx = null;
  const pages = {
    categories: categoriesPage,
    search: searchPage,
    superdeals: superdealsPage,
    "wholesale-cat": wholesaleCategoryPage,
    /* Council L3 (FX3-FE-A, E6 P1): Loop 2's link contract —
       view=wholesale-category&category=<id> — is a real route, not a
       404. Same page as wholesale-cat; in-page links canonicalise
       back to the wholesale-cat / dept form. */
    "wholesale-category": wholesaleCategoryPage,
    department: departmentPage,
    product: productPage,
    global: () => wholesalePage(true),
    wholesale: () => wholesalePage(false),
    suppliers: suppliersPage,
    samples: samplesPage,
    trade: tradePage,
    store: storePage,
    rfq: rfqPage,
    cart: cartPage,
    checkout: checkoutPage,
    orders: orderPage,
    order: orderDetailPage,
    confirmation: confirmationPage,
    "returns-policy": returnsPolicyPage,
    "disputes-reports": disputesReportsPage,
    /* PK-F-D (moved from market.js, Wave 2 merge): IPR / Transparency / Affiliate. */
    ipr: iprPage,
    transparency: transparencyPage,
    affiliate: affiliatePage,
    account: accountPage,
    wishlist: sharedWishlistPage,
    compare: comparisonPage,
    help: () => supportPage(false),
    protection: () => supportPage(true),
    contact: async () => (await loadContact()).contactPage(),
    /* Fresh params: in-page pushState (product form) must win over
       load-time p when paint() runs after a mutation. */
    seller: async () => (await loadSeller()).sellerPage(new URLSearchParams(location.search)),
    "seller-register": async () => (await loadSeller()).sellerRegisterPage(new URLSearchParams(location.search)),
  };
  main.classList.toggle("seller-main", view === "seller" || view === "seller-register");
  /* D2-01: market.css hides #result-count unless body.search-view
     (the home catalogue rule) — commerce search views never set it,
     so the count rendered invisible. Set it for those views only. */
  document.body.classList.toggle(
    "search-view",
    ["search", "superdeals", "wholesale-cat", "wholesale-category"].includes(view),
  );
  const pageHTML = await (Object.hasOwn(pages, view)
    ? pages[view]()
    : /* Council L19 FE-2 (E5 P3): unknown view was a soft-404 with
         no h1 and the generic title. errorState h1=true (the L6
         store-404 precedent) gives the page heading; paint's title
         logic then localizes it ("Page not found" BN key exists),
         matching the route-404 page. Same card dimensions. */
      errorState(
        "Page not found",
        "Return to the marketplace.",
        actionLink("Shop now", "/"),
        true,
      ));
  /* Council L11 FE-2b (R4 PDP scroll-footer CLS 0.92424): a late
     repaint (catalogue / secondary data landing) rebuilds main
     taller above a footer the reader has already scrolled to, and
     the visible footer is displaced a full viewport. Pin it: if
     the footer intersects the viewport before the swap, adjust
     scroll by its exact displacement in the same frame, so it
     never moves on screen. Reserves (PDP rails, FBT) keep the
     delta near zero; this covers any residual (sparse rails,
     review-bullet rewrap). A hidden footer (nook-ready hold) has
     no rect and is left to the release rule below. */
  const footerEl = document.querySelector(".suite-footer");
  const footerRect = footerEl?.getBoundingClientRect();
  const footerPinnedTop =
    footerRect && footerRect.height > 0 && footerRect.top < innerHeight && footerRect.bottom > 0
      ? footerRect.top
      : null;
  main.innerHTML = pageHTML;
  /* Loop 39 FE-2 r2: fill the reserved did-you-mean slot once the
     corrected query is proven (no-op on every other view). */
  verifyDidYouMean();
  if (view === "seller" || view === "seller-register") syncCheckoutOffline();
  /* L34 FE-2 (E6 P3): contact field errors (contact.js) carry no
     role=alert, so SR users may miss them. Sync centrally here:
     alert only while an error has visible text (never an empty
     live region), re-asserting text so it announces. */
  if (view === "contact") syncContactAlerts();
  /* L20 FIX-FE2: partial cart selection = indeterminate Select-all /
     store boxes (property only, no HTML attribute). */
  if (view === "cart") syncCartCheckboxIndeterminate();
  /* Council L28 FE-2 (E8 P2 payload): on catalogue-deferred views
     (orders/help/guest gates/…) the More-to-love rail is the only
     catalogue consumer — hydrate the 725-product catalogue only
     when that rail nears the viewport, then repaint (bootRepaint
     reuses the view prefetch). Never scrolled to = never fetched.
     Round 3 (R FAIL): a SHORT page (authed orders, 1280×900) puts
     the rail in-viewport at first paint, so the IO fired with no
     scrolling at all — products ×8 / 211 KB on a page the reader
     may never scroll. Now: rail below the fold keeps the IO (the
     scroll that brings it in IS the intent); rail already
     in-viewport at paint waits for scroll intent (wheel /
     touchmove / scroll keys / a real scroll after the paint
     settle / pointerdown on the rail itself) before hydrating.
     Once intent is shown it is remembered for the page load, so
     repaints never re-gate a reader who already scrolled. */
  if (!isCatalogLoaded() && !catalogLoadError()) {
    const rail = main.querySelector(".more-to-love");
    /* L30 FE-2: a paint with no rail (orders error state) must drop
       the previous paint's intent listeners — left armed, a focus
       scroll on the error page set scroll-intent for a rail that
       was not on screen, and the retry recovery hydrated eagerly. */
    if (!rail) moreToLoveArmAbort?.abort();
    if (rail) {
      moreToLoveArmAbort?.abort();
      const ac = new AbortController();
      moreToLoveArmAbort = ac;
      const hydrateWith = (ctrl) => () => {
        if (ctrl.signal.aborted) return;
        ctrl.abort();
        void ensureCatalog().then(() => paint({ bootRepaint: true }));
      };
      const hydrate = hydrateWith(ac);
      const armIO = (ctrl = ac) => {
        /* IO alone misses a jump OVER the rail (End key / scrollbar
           drag / scrollTo bottom: non-intersecting below →
           non-intersecting above, no intersecting sample), leaving
           a permanent skeleton — so a scroll listener position-
           checks too. Scrolled-past only counts when the rail was
           below the fold at arm time (the reader passed it); a
           scroll-restored page armed already past the rail still
           waits until the reader scrolls back to it. */
        const armedBelow = rail.getBoundingClientRect().top >= innerHeight;
        const check = () => {
          if (!rail.isConnected) return;
          const r = rail.getBoundingClientRect();
          if ((r.top < innerHeight && r.bottom > 0) || (armedBelow && r.bottom <= 0))
            hydrateWith(ctrl)();
        };
        if ("IntersectionObserver" in window) {
          const io = new IntersectionObserver(check, { rootMargin: "0px" });
          ctrl.signal.addEventListener("abort", () => io.disconnect(), { once: true });
          io.observe(rail);
        }
        addEventListener("scroll", check, { passive: true, signal: ctrl.signal });
      };
      const rect = rail.getBoundingClientRect();
      const inViewport = rect.top < innerHeight && rect.bottom > 0;
      /* L30 FE-2 (captured): on orders-retry recovery the rail
         armed BELOW the fold (top 936 > vh 900 at scrollY 0), so
         armIO ran — then the focus/anchoring scroll (549 -> 852,
         no reader input) brought it into view and the IO hydrated
         eagerly. RequireIntent keeps the intent gate until the
         reader actually gestures, whichever side of the fold the
         rail arms on; intent clears it (onIntent below). */
      if ((!inViewport && !moreToLoveRequireIntent) || moreToLoveScrollIntent) {
        armIO();
      } else {
        const armedAt = performance.now();
        const armedScrollY = scrollY;
        /* L30 FE-2 (E3 P3-3, captured): orders retry recovery at
           1280 scrolled 549 -> 852 with NO reader input (focus
           scroll on the short error page, then paint/footer-pin
           anchoring after the swap) and the scroll branch read
           that as intent, hydrating ~518 KB unasked. A bare scroll
           event is not intent — it must follow a post-arm gesture
           (scrollbar drag = pointerdown, then scroll). Wheel /
           touchmove / scroll keys / rail pointerdown remain
           direct intent below. */
        let gestureAt = 0;
        const onIntent = (event) => {
          if (event.type === "pointerdown" && event.currentTarget === window) {
            gestureAt = performance.now();
            return;
          }
          if (event.type === "keydown") {
            if (!["ArrowDown", "ArrowUp", "PageDown", "PageUp", "End", "Home", " "].includes(event.key)) return;
            if (event.target?.closest?.("input, textarea, select, [contenteditable]")) return;
          }
          if (event.type === "scroll") {
            /* Paint itself scrolls (footer pin, orders-tab
               scrollIntoView) — ignore the settle window and
               no-op scrolls; a later real scroll is intent
               (scrollbar drags fire no wheel/touchmove). */
            if (performance.now() - armedAt < 1000) return;
            if (Math.abs(scrollY - armedScrollY) <= 40) return;
            if (performance.now() - gestureAt > 2500) return;
          }
          moreToLoveScrollIntent = true;
          moreToLoveRequireIntent = false;
          const r = rail.isConnected ? rail.getBoundingClientRect() : null;
          if (r && r.top < innerHeight && r.bottom > 0) {
            hydrate();
          } else {
            /* Scrolled away from the rail: drop the intent
               listeners and fall back to the IO, so scrolling
               back to the rail still hydrates it. */
            ac.abort();
            const next = new AbortController();
            moreToLoveArmAbort = next;
            armIO(next);
          }
        };
        const opts = { passive: true, signal: ac.signal };
        addEventListener("wheel", onIntent, opts);
        addEventListener("touchmove", onIntent, opts);
        addEventListener("scroll", onIntent, opts);
        addEventListener("keydown", onIntent, { signal: ac.signal });
        addEventListener("pointerdown", onIntent, opts);
        rail.addEventListener("pointerdown", onIntent, opts);
      }
    }
  }
  /* Council Loop 1 (S-FE-6, footer hold): release the footer now that
     REAL content has painted — never while the page skeleton is up,
     or the real content landing later would shove the visible footer
     below the fold (that was the +1.0 PDP shift). Also never while
     the Seller Center gate ("Checking your account…") is up: it is a
     placeholder for a much taller layout, and seller.js's
     repaintSeller() releases the footer once the real layout lands. */
  if (!main.querySelector(".skeleton-page") && !main.querySelector("#seller-gate-loading"))
    document.body.classList.add("nook-ready");
  if (footerPinnedTop !== null && footerEl) {
    const delta = footerEl.getBoundingClientRect().top - footerPinnedTop;
    if (delta) window.scrollBy(0, delta);
  }
  /* FX1 (D10-M5): scope the search page's Brand facet to the result
     set (see scopeSearchBrandFacet) — runs on the just-painted DOM.
     The wholesale-cat page shares the same facet form. */
  if (view === "search" || view === "wholesale-cat" || view === "wholesale-category") scopeSearchBrandFacet();
  /* FX1 (W24-M4): a failed catalogue load used to render as an empty
     store with no explanation. When the catalogue failed, say so on
     every catalogue-driven view instead of showing an empty grid.
     Council L3 (FX3-FE-A): store views are NOT catalogue-driven —
     the storefront renders its own server data — so the banner never
     belongs there even if an earlier view's load failed. */
  if (
    ["product", "search", "superdeals", "department", "categories", "wholesale", "wholesale-cat", "global"].includes(view)
  ) {
    const catErr = await loadCommerce()
      .then((cc) => (typeof cc.store?.catalogLoadError === "function" ? cc.store.catalogLoadError() : null))
      .catch(() => null);
    if (catErr && !(view === "product" && main.querySelector(".pdp-offline-banner"))) {
      main.insertAdjacentHTML(
        "afterbegin",
        `<p class="demo-note" role="alert">${esc(local("Couldn't load the product catalogue — check your connection and reload the page."))}</p>`,
      );
    }
  }
  /* F100-L7 W1: initial .scrolled-end sync for every table on the
     page (L6 W1: paint() never did this — the compare table's fade
     was correct at scrollLeft 0 by luck, but a table restored at a
     non-zero scroll position kept the fade over its last column).
     The capture-phase scroll listener in seller.js handles later
     scrolling; this covers the first paint. */
  document.querySelectorAll(".table-wrap").forEach(syncTableWrapEnd);
  document.querySelectorAll(".seller-sidebar").forEach(syncSellerSidebarEnd);
  /* W3: the orders tab bar scrolls horizontally at 390px — after
     every paint, bring the active tab into view if it is scrolled
     off-screen, so the user can always see which tab they are on
     (block:"nearest" keeps the page from jumping; repaints re-create
     the tab bar and would otherwise reset the scroll). */
  if (view === "orders") {
    const activeTab = document.querySelector(".orders-tabs a.active");
    const tabBar = document.querySelector(".orders-tabs");
    if (activeTab && tabBar) {
      const r = activeTab.getBoundingClientRect();
      const br = tabBar.getBoundingClientRect();
      if (r.left < br.left || r.right > br.right)
        activeTab.scrollIntoView({ inline: "center", block: "nearest" });
    }
  }
  applyStaticLabels(document);
  normalizeChromeHeadings();
  setTimeout(normalizeChromeHeadings, 900); /* mega-menu chrome lands late */
  /* PK-H (#15): on a PDP the sticky buy bar watches the buy box;
     everywhere else the bar (and its body classes) go away. */
  if (view === "product") {
    document.body.classList.add("is-pdp");
    setupPdpBuybar();
    syncPdpBuybar();
    /* L12 FE-2: the repaint rebuilt the swipe strip at scrollLeft 0;
       put it back on the preserved pick in the same frame (direct
       assignment, no smooth scroll) so the visible slide, dots and
       count agree. The resulting scroll event computes the same
       index, so the swipe handler leaves it untouched. */
    const strip = $("pdp-swipe");
    if (strip && galleryIndex > 0) strip.scrollLeft = galleryIndex * strip.clientWidth;
  } else {
    teardownPdpBuybar();
    document.body.classList.remove("is-pdp");
  }
  /* PK-C: infinite scroll for the search / wholesale-category pages
     (bindInfiniteScroll reads the infiniteCtx the page function set),
     and the header search pre-fill — the header input is recreated by
     paintHeader(), so set its value after the render. */
  bindInfiniteScroll();
  if (view === "search" || view === "superdeals" || view === "wholesale-cat" || view === "wholesale-category") {
    const headerSearch = $("search");
    if (headerSearch) {
      const prefill =
        view === "wholesale-cat" || view === "wholesale-category"
          ? local(aeLabelFor(p.get("dept") || p.get("category") || ""))
          : /* L37 FE-2 r2: superdeals carries q/sub through now —
               prefill them; never a stray department param (the
               listing is forced to deals). */
            p.get("q") || p.get("sub") || (view !== "superdeals" && p.get("department") ? departmentMap[p.get("department")]?.name ?? "" : "");
      if (prefill) headerSearch.value = prefill;
    }
  }
  /* Council L5 (S-FE-2, E2-P3): the old fallback made the title
     "Nook Market · Nook Market" on any h1-less page (empty-cart
     checkout has no h1 — verified live in BN). Use the view's own
     title when there is no h1, and never suffix "Nook Market" onto
     itself. */
  const h1Text = main.querySelector("h1")?.textContent?.trim() ?? "";
  const viewTitle = {
    checkout: "Checkout",
    cart: "Shopping cart",
    account: "Your account",
    orders: "Orders & returns",
    wishlist: "Shared wishlist",
    search: "Search",
    store: "Store",
    categories: "All categories",
  }[view];
  /* Loop 28 FE-2 round 2 (FE-1 leftover, E1 P3-5): the suffix was
     hardcoded English, so BN commerce titles read "সব বিভাগ · Nook
     Market". local("Nook Market") is "নুক মার্কেট" in BN (store-
     language dict) and the key itself in EN, so EN titles are
     unchanged; an h1 that IS the brand (either language) still
     never gets suffixed onto itself. */
  const brandTitle = local("Nook Market");
  const pageTitle = h1Text && h1Text !== "Nook Market" && h1Text !== brandTitle ? h1Text : viewTitle ? local(viewTitle) : brandTitle;
  document.title = pageTitle === brandTitle ? brandTitle : pageTitle + " · " + brandTitle;
  const checkout = main.querySelector('[data-form="checkout"]');
  if (checkout) {
    /* Council L14 FE-2: measure the origin note now it is laid out,
       so a later remove can reserve exactly its height. */
    syncCouponOriginNoteEl();
    fillCheckoutAddress();
    const preview = currentPreview();
    if (preview) recordCheckoutPreview(Object.entries(cart), preview.total);
    /* Loop 17 S2 (P3): a persisted "Use my coins" tick with a sub-100
       balance needs its honest note on paint too — refreshCheckoutTotal
       is not called after the initial checkout render. */
    updateCoinsMinNote();
    /* Council L6 (S-FE-2, E3-P1-2): restore what the buyer typed
       before this repaint (see the snapshot above paint's innerHTML
       write) — fillCheckoutAddress() just overwrote the fields from
       the saved address, so the restore runs last and typed values
       win. Focus returns to the field the buyer was typing in. */
    for (const { sel, snap } of checkoutSnaps) {
      restoreLiveFormValues(main.querySelector(sel), snap.values);
      refocusLiveField(sel, snap.focus);
    }
  }
  if (view === "store" && $("store-page") && storePageData)
    bindStorefrontPage($("store-page"), storePageData.store, storePageData.items);
  if (view === "categories" && $("directory-count"))
    $("directory-count").textContent = departmentsLabel(
      document.querySelectorAll("#departments .department-card").length,
    );
  /* Loop 19 (V1 P3): hide/disable dead PDP rail arrows (no-op when
     the rail fits); re-checked on scroll/resize by updateRailArrows. */
  updateRailArrows();
  /* Council L13 (FE-2): back/forward scroll restore, after real
     content is in (see armBackScrollRestore). No-op otherwise. */
  restoreBackScroll();
}

function downloadGuide(entry, specsheet = false) {
  const lines = specsheet
    ? ["NOOK MARKET — PRODUCT SPECIFICATIONS", "", `Product: ${entry.name}`, `SKU: ${entry.id.toUpperCase()}`, `Category: ${categoryName(entry)}`, `Brand: ${entry.brand ?? "—"}`, `Price: ${cash(entry.price)}${entry.discount ? ` (was ${cash(entry.original)}, ${entry.discount}% off)` : ""}`, `Rating: ${ratingLabel(entry)}${ratingFor(entry) > 0 ? " / 5" : ""} · ${salesFor(entry)} sold`, `Variants: ${pdpVariantOptions(entry).map((o) => o.name).join(", ")}`, `Attributes: ${Object.entries(entry.attributes || {}).map(([k, v]) => `${k}: ${v}`).join("; ") || "—"}`, `Seller: ${storeFor(entry).name}${storeFor(entry).city ? ` (${storeFor(entry).city})` : ""}`, "", "Generated on this device from the listing. Not an official manufacturer sheet."]
    : ["NOOK MARKET — USER MANUAL", "", `Product: ${entry.name}`, "", "1. Getting started", "   Check the package contents against the listing. Keep the packaging until you have tried the item.", "2. Everyday use", "   Follow the care notes for the material listed in the specifications. If anything feels wrong, stop using it and contact the seller.", "3. Cleaning & care", "   Wipe clean with a dry or slightly damp cloth unless the listing says otherwise.", "4. Returns", "   Eligible items get a 3-day easy return; Buyer Protection covers general issues for 15 days (90 days for non-receipt) from Orders & returns.", "", "Generated on this device from the listing. Not an official manufacturer manual."];
  const blob = new Blob([lines.join("\n")], { type: "text/plain" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = entry.id + (specsheet ? "-specifications.txt" : "-user-manual.txt");
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  notify("Document downloaded");
}
async function addCart() {
  if (isDemoProduct(item)) {
    notify(demoNotForSaleLabel());
    return false;
  }
  if (!available(item)) {
    notify("This item is unavailable.");
    return false;
  }
  if (!(await ensureLoggedIn())) return false;
  const c = await loadCommerce();
  try {
    /* PK-D (§2 #6): the selected variant id goes to the server cart —
       the API stores variant_id and applies its price_delta. A
       generated fallback variant has no id, so nothing is sent. */
    /* F100-L11 W1: the toast used to compute "Added N" from two stale,
       inconsistent sources — prev from the product-keyed local `cart`
       map (which collapses variant lines into one entry) and the
       post-add line from serverCart (never refreshed by the add, so it
       still held the pre-add qty) — producing "Added 0" (or "Added
       -1") while the server had really added the item and the badge
       showed the new count. Compute the delta from the fresh add
       response instead, matched on the exact line this add targeted
       (product + variant): prev from the pre-add server snapshot,
       post from the response. A server clamp notice (Loop 2 B1) is
       shown verbatim — it is the honest wording for a reduced add. */
    const lineKey = item.id + "|" + (chosenVariant?.id ?? "");
    const prev = allCartLines().find((l) => cartLineKey(l) === lineKey)?.qty ?? 0;
    const resp = await mergeAwareAddToCart(c.store, item.id, amount, chosenVariant?.id ?? undefined);
    syncLocalCart(resp);
    const post = (resp?.stores ?? []).flatMap((g) => g.lines ?? []).find((l) => cartLineKey(l) === lineKey);
    if (resp?.notice) notify(localizeCartNotice(resp.notice));
    else if (!post) notify("Added to your cart");
    else {
      const added = post.qty - prev;
      if (added <= 0) notify(t(`Already in your cart — you have ${post.qty} of this item.`, `আপনার কার্টে আগেই আছে — এই পণ্যের ${bnDigits(post.qty)}টি আছে।`));
      else if (added < amount) notify(t(`Added ${added} — that's the most available at this price`, `${bnDigits(added)}টি যোগ হয়েছে — এই দামে এটাই সর্বোচ্চ পাওয়া যায়`));
      else notify("Added to your cart");
    }
    return true;
  } catch (e) {
    notify(apiErrorMessage(e));
    return false;
  }
}

function updateAmount(input) {
  const raw = qtyInputNumber(input);
  const min = buyMode === "bulk" ? 20 : 1,
    max = buyMode === "bulk" ? 9999 : pdpQtyCap(item);
  amount = Math.max(min, Math.min(max, Math.trunc(raw) || min));
  input.value = qtyDisplayValue(amount);
  if ($("buy-estimate")) {
    $("buy-estimate").textContent =
      t("Estimated subtotal: ", "আনুমানিক উপমোট: ") + cash(bulkUnitPrice(item, amount) * amount);
    document.querySelector(".purchase-price .money").textContent = cash(
      bulkUnitPrice(item, amount),
    );
  }
  /* F2-04: retail live subtotal + unit price follow the bundle
     threshold — and the selected variant price. */
  if ($("buy-subtotal")) {
    $("buy-subtotal").innerHTML =
      `<span>${t("Subtotal", "উপমোট")}</span><strong>${cash(pdpUnitPrice(item, amount) * amount)}</strong>`;
    const pp = document.querySelector(".purchase-price .money");
    if (pp) pp.textContent = cash(pdpUnitPrice(item, amount));
  }
  /* L8-J1: delivery fees follow the live line subtotal (server rule:
     free Standard at ≥ ৳1,500) — re-render the ship options + fee
     line and the buy-box service-commitment line as the qty crosses
     the threshold, without touching the focused qty input. */
  if (item && ($("buy-subtotal") || $("buy-estimate"))) refreshShipOptions();
  /* PK-H (#15): the sticky buy bar shows the same unit price. */
  syncPdpBuybar();
}
function showForm(action, value) {
  if (action === "buyer-quote") {
    const request = read("quotes", []).find((entry) => entry.id === value);
    if (!request?.offer) return;
    const { unit, quantity, days, notes } = request.offer;
    modal(
      "Offer for " + request.product,
      `<p class="muted">${esc(request.id)} · ${esc(request.destination)}</p><dl class="facts"><div><dt>${local("Quantity")}</dt><dd>${quantity} units</dd></div><div><dt>Unit price</dt><dd>${cash(unit)}</dd></div><div><dt>Offer total</dt><dd>${cash(unit * quantity)}</dd></div><div><dt>Lead time</dt><dd>${days} days</dd></div></dl>${notes ? `<p class="store-description">${esc(notes)}</p>` : ""}${
        request.decision
          ? badge(request.decision, "red")
          : `<form class="suite-form" data-form="buyer-quote"><input type="hidden" name="id" value="${esc(value)}"><div class="pdp-shortcuts"><button class="solid" name="decision" value="Accepted">Accept offer</button><button class="quiet" name="decision" value="Declined">Decline offer</button></div></form>`
      }`,
    );
    return;
  }
  if (action === "quote" || action === "sample") {
    const target = byId.get(value);
    modal(
      action === "sample" ? "Request a sample" : "Request a quote",
      quoteForm(
        target,
        target ? storeFor(target).id : null,
        action === "sample",
      ),
    );
    return;
  }
  if (action === "review-edit") {
    const entry = allReviews().find((x) => x.id === value);
    if (!entry) return;
    modal(
      local("Edit your review"),
      `<form class="suite-form" data-form="review-edit" novalidate><input type="hidden" name="id" value="${esc(entry.id)}"><label>${local("Rating")}<select name="stars">${[5, 4, 3, 2, 1].map((n) => `<option value="${n}" ${entry.stars === n ? "selected" : ""}>${local(`${n} star${n === 1 ? "" : "s"}`)}</option>`).join("")}</select></label>${field("Title", "title", `required maxlength="80" value="${esc(entry.title ?? "")}"`)}<label>${local("Review")}<textarea name="copy" required maxlength="400" rows="3">${esc(entry.copy ?? "")}</textarea></label><p class="field-error" data-form-error hidden></p><p class="muted">${local("Only your own review can be edited — the server refuses anyone else's (PATCH /reviews/:id).")}</p><button class="solid">${local("Save changes")}</button></form>`,
    );
    return;
  }
  if (action === "review") {
    if (!reviewEligible) {
      modal(
        local("Write a review"),
        `<p class="muted">${authedNow ? t("You can review after your order is delivered. No delivered or completed order for this item was found on your account.", "অর্ডার ডেলিভারি হওয়ার পর রিভিউ লিখতে পারবেন। এই পণ্যের জন্য আপনার অ্যাকাউন্টে ডেলিভারি বা সম্পন্ন হওয়া কোনো অর্ডার পাওয়া যায়নি।") : t("You can review after your order is delivered. Sign in first — reviews are only open to buyers whose order for this item was delivered.", "অর্ডার ডেলিভারি হওয়ার পর রিভিউ লিখতে পারবেন। প্রথমে সাইন ইন করুন — শুধু যেসব ক্রেতার এই পণ্যের অর্ডার ডেলিভারি হয়েছে, তারাই রিভিউ লিখতে পারেন।")}</p>`,
      );
      return;
    }
    modal(
      local("Write a review"),
      `<form class="suite-form" data-form="review" novalidate><label>${local("Rating")}<select name="stars"><option value="5">${local("5 stars")}</option><option value="4">${local("4 stars")}</option><option value="3">${local("3 stars")}</option><option value="2">${local("2 stars")}</option><option value="1">${local("1 star")}</option></select></label>${field("Title", "title", 'required maxlength="80"')}<label>${local("Review")}<textarea name="copy" required maxlength="400" rows="3"></textarea></label><p class="field-error" data-form-error hidden></p><p class="muted">${local("Photos can't be attached yet — the review API accepts text only.")}</p><button class="solid" type="submit">${local("Post review")}</button></form>`,
    );
    return;
  }
  if (action === "dispute" || action === "return") {
    const isReturn = action === "return";
    const detail = serverOrderDetails[value] ?? (serverOrderDetail?.id === value ? serverOrderDetail : null);
    const orderTotal = (serverOrders ?? []).find((o) => o.id === value)?.total ?? detail?.total ?? 0;
    const items = detail?.items ?? [];
    modal(
      isReturn ? local("Request a return") : local("Open a dispute"),
      `<form class="suite-form" data-form="dispute" novalidate><input type="hidden" name="order" value="${esc(value)}">${note("One open dispute per order — a second one is refused by the server.")}<fieldset class="ship-options-field"><legend>${local("What do you want?")}</legend><label class="facet-check"><input type="radio" name="claimType" value="refund" ${isReturn ? "" : "checked"}> <span><strong>${local("Refund Only")}</strong> — ${local("keep the item, get your money back")}</span></label><label class="facet-check"><input type="radio" name="claimType" value="return" ${isReturn ? "checked" : ""}> <span><strong>${local("Return & refund")}</strong> — ${local("send the item back, then get refunded")}</span></label></fieldset><label>${local("What went wrong?")}<select name="disputeType"><option value="not_received">${local("Item not received")}</option><option value="damaged">${local("Damaged item")}</option><option value="refund">${local("Item not as described / refund")}</option></select></label><div id="dispute-return-fields" ${isReturn ? "" : 'hidden'}>${items.length ? `<fieldset class="ship-options-field"><legend>${local("Which items? (return only)")}</legend>${items.map((it, i) => `<label class="facet-check"><input type="checkbox" name="item${i}" value="${esc(it.name)}" checked> <span>${esc(it.name)}${it.variant_name ? " · " + esc(it.variant_name) : ""} ${t(`× ${it.qty}`, `× ${bnDigits(it.qty)}`)}</span></label>`).join("")}</fieldset>` : `<p class="muted"><small>${local("Items couldn't be loaded — the return covers the whole order.")}</small></p>`}<fieldset class="ship-options-field"><legend>${local("Return method")}</legend><label class="facet-check"><input type="radio" name="returnMethod" value="return-item" checked> <span>${local("Return the item")}</span></label><label class="facet-check"><input type="radio" name="returnMethod" value="no-return"> <span>${local("No return required")}</span></label></fieldset></div>${field("Refund amount (৳)", "refundAmount", `type="number" min="0" max="${orderTotal}" step="1" inputmode="numeric" placeholder="${t("Full order total: ", "পুরো অর্ডারের মোট: ")}${orderTotal ? cash(orderTotal) : "—"}"`)}<label>${local("Evidence links (up to 10 — photo or video URLs)")}<span id="evidence-rows"><span class="evidence-row"><input type="url" name="evidence0" maxlength="500" placeholder="https://…"></span></span><button type="button" class="quiet" data-do="evidence-add">${local("+ Add another link")}</button></label><label>${local("Reason")}<textarea name="reason" rows="3" maxlength="300" required placeholder="${local("Describe the problem")}"></textarea></label><p class="field-error" data-form-error hidden></p><p class="muted"><small>${local("What happens next: the seller has 5 days to respond — the deadline shows on the dispute. The seller may propose a partial refund (counter-offer), which you can accept or reject. If the seller doesn't respond within 5 days the dispute escalates to Nook mediation automatically, or you can escalate it yourself any time from the Disputes tab.")}</small></p><button class="solid">${isReturn ? local("Request return") : local("Open dispute")}</button></form>`,
    );
    return;
  }
  if (action === "edit-address") {
    const a = (serverAddresses ?? []).find((x) => x.id === value);
    if (!a) return;
    /* Slice B1: the edit form carries the real API fields — a legacy
       row with NULL country/state/postal_code must have them supplied
       here, or the PATCH is rejected. */
    modal(
      "Edit address",
      `<form class="suite-form" data-form="address" novalidate><input type="hidden" name="id" value="${esc(a.id)}">${field("Label (e.g. Home)", "label", `required maxlength="40" value="${esc(a.label ?? "")}"`)}${field("Recipient name", "recipient", `required maxlength="80" value="${esc(a.recipient ?? "")}"`)}${field("Phone (optional)", "phone", `type="tel" maxlength="20" pattern="01[3-9][0-9]{8}" title="${t("Enter a Bangladeshi mobile number, e.g. 01712345678 — do not use the +880 form", "বাংলাদেশি মোবাইল নম্বর লিখুন, যেমন ০১৭১২৩৪৫৬৭৮ — +৮৮০ ফর্মটি ব্যবহার করবেন না")}" value="${esc(a.phone ?? "")}"`)}<label>${local("Country/region")}<select name="country" required><option value="Bangladesh" ${a.country !== "Bangladesh" ? "" : "selected"}>${local("Bangladesh")}</option></select></label><label>${local("State/Province")}<select name="state" required>${BD_DIVISIONS.map((d) => `<option value="${d}" ${d === (a.state ?? "Dhaka") ? "selected" : ""}>${local(d)}</option>`).join("")}</select></label><label>${local("City")}<select name="city">${deliveryCities.map((city) => `<option value="${city}" ${city === a.city ? "selected" : ""}>${local(city)}</option>`).join("")}</select></label>${field("Street, house/apartment/unit", "address", `required maxlength="160" value="${esc(a.address_line ?? "")}"`)}${field("Apt, suite, unit, etc (optional)", "apt", `maxlength="160" value="${esc(a.address_line_2 ?? "")}"`)}${field("ZIP / postal code", "zip", `required maxlength="20" pattern="[A-Za-z0-9 \\-]{3,20}" title="${t("3–20 letters, digits, spaces or hyphens, e.g. 1212", "৩–২০টি অক্ষর, সংখ্যা, স্পেস বা হাইফেন, যেমন ১২১২")}" value="${esc(a.postal_code ?? "")}"`)}<label class="facet-check"><input type="checkbox" name="makeDefault" ${a.is_default ? "checked" : ""}> ${local("Make this my default address")}</label><button class="solid">${local("Save address")}</button></form>`,
    );
    return;
  }
  if (action === "delivery") {
    modal(
      "Delivery location",
      `<form class="suite-form" data-form="delivery"><label>${local("City")}<select name="city">${deliveryCities.map((city) => `<option value="${city}" ${city === deliveryCity() ? "selected" : ""}>${local(city)}</option>`).join("")}</select></label><button class="solid">${local("Update estimate")}</button></form>`,
    );
  }
}

/* ---- PK-D modals: Share to SNS, Report fraud,
   Size guide, See preview (quick view), Similar items panel ----
   All open over the current page; none changes the URL. */

/* Share to SNS (report 31): exactly THREE large circular icons —
   Facebook (blue "f"), Pinterest (red "P"), X (black "X"). No text
   labels, no copy-link inside the modal (Nook's "Copy product link"
   stays OUTSIDE, on the PDP), no WhatsApp/Telegram/email. Nothing is
   shared until the buyer clicks an icon (real share URLs). */
function openShareModal(entry) {
  const pageUrl = location.href;
  const text = encodeURIComponent(entry.name);
  const u = encodeURIComponent(pageUrl);
  modal(
    "Share to SNS",
    `<div class="share-icons">${[["share-facebook", `https://www.facebook.com/sharer/sharer.php?u=${u}`, "f", "Facebook", "Share on Facebook"], ["share-pinterest", `https://pinterest.com/pin/create/button/?url=${u}&description=${text}`, "P", "Pinterest", "Share on Pinterest"], ["share-x", `https://twitter.com/intent/tweet?url=${u}&text=${text}`, "X", "X", "Share on X"]].map(([cls, href, letter, name, aria]) => `<a class="share-item" href="${href}" target="_blank" rel="noopener" aria-label="${local(aria)}"><span class="share-icon ${cls}">${letter}</span><small>${name}</small></a>`).join("")}</div><p class="muted">${t(`Nothing is shared until you choose a network. To copy the link instead, use "Copy product link" on the product page.`, `কোনো নেটওয়ার্ক বেছে না নেওয়া পর্যন্ত কিছুই শেয়ার হবে না। লিংক কপি করতে চাইলে পণ্যের পাতায় "পণ্যের লিংক কপি করুন" ব্যবহার করুন।`)}</p>`,
  );
}
/* Report fraud item (S-19/P-19 — one shared control for search cards
   and the PDP). There is no report-submission endpoint yet (Phase 3),
   so the report is saved on this device only and the modal says so —
   never a fake "report sent". */
function openReportModal(productId) {
  const entry = productId ? byId.get(productId) : null;
  modal(
    "Report this item",
    `<form class="suite-form" data-form="report"><input type="hidden" name="product" value="${esc(productId ?? "")}"><p class="muted">${entry ? `${t("Reporting:", "রিপোর্ট করা হচ্ছে:")} ${esc(entry.name)}` : local("Report a listing you believe breaks Nook's rules.")}</p><label>${local("What is wrong?")}<select name="type"><option value="counterfeit">${local("Counterfeit / fake item")}</option><option value="prohibited">${local("Prohibited item")}</option><option value="misleading">${local("Misleading listing")}</option><option value="other">${local("Something else")}</option></select></label><label>${local("Details")}<textarea name="details" rows="3" maxlength="300" placeholder="${local("Describe the problem")}"></textarea></label><p class="muted">${local("Nook doesn't have a report centre yet — your report is saved on this device only and nothing is sent.")}</p><button class="solid">${local("Submit report")}</button></form>`,
  );
}
/* Size guide: no seller size-chart data exists (Phase 3) — honest
   absent state, never invented measurements.
   Wave 1: #modal-title is back in commerce.html, so modal() paints
   and labels the title itself — no in-content duplicate heading. */
function openSizeGuide() {
  modal(
    "Size guide",
    `<p class="muted">${t("The seller hasn't provided a size chart for this product. Check the description and specifications for measurements, or ask the seller before ordering.", "বিক্রেতা এই পণ্যের জন্য কোনো সাইজ চার্ট দেননি। মাপ জানতে বিবরণ ও স্পেসিফিকেশন দেখুন, অথবা অর্ডারের আগে বিক্রেতাকে জিজ্ঞেস করুন।")}</p>`,
  );
}

/* ---- See preview — quick-view modal (report 30 §1) ----
   Modal over the dimmed page, URL unchanged. Left: large image +
   vertical thumbs. Center: title, stars/reviews/sold, Sale tag
   strip, red-outlined price box, tax line, coupon row, Color swatches.
   Right: Sold By + Message, Service commitment, qty stepper
   ("N available"), red Add to cart ONLY, View details + heart.
   NOT shown: no Buy Now, no description/specs, no reviews, no
   related, no address selector. */
let qv = null;
function qvPrice(entry) {
  return (entry?.price ?? 0) + (qv?.variant?.priceDelta ?? 0);
}
function quickViewHTML() {
  const entry = qv.entry;
  const store = storeFor(entry);
  const imgs = pdpGalleryImages(entry);
  const options = pdpVariantOptions(entry);
  const dim = pdpVariantDimension(options);
  const stock = qv.variant?.stock ?? stockFor(entry);
  const std = shipOptionsFor(deliveryCity(), entry, qvPrice(entry) * (qv.qty ?? 1)).find((o) => o.id === "standard");
  const coupon = entry.coupon ?? (entry.apiCoupons ?? [])[0] ?? null;
  const save = (entry.original || qvPrice(entry)) - qvPrice(entry);
  return `<div class="qv-wrap"><button type="button" class="qv-close" data-do="modal-close" aria-label="${local("Close preview")}">×</button><div class="qv-grid">
    <div class="qv-media"><div class="qv-main">${imgs[qv.img] ? `<img src="${esc(imgs[qv.img])}" alt="${esc(entry.name)}" width="600" height="600">` : productImage(entry, entry.name)}</div><div class="qv-thumbs">${imgs.map((src, i) => `<button type="button" class="qv-thumb${i === qv.img ? " selected" : ""}" data-do="qv-thumb" data-value="${i}" aria-label="${t(`Preview image ${i + 1}`, `পণ্যের ছবি ${bnDigits(i + 1)} দেখুন`)}"><img src="${esc(src)}" alt="" width="96" height="96" loading="lazy" decoding="async"></button>`).join("")}</div></div>
    <div class="qv-center">
      <h2 class="qv-title">${esc(entry.name)}</h2>
      <p class="qv-meta"><span class="stars">${stars(ratingFor(entry))}</span> ${local(ratingLabel(entry))}${ratingFor(entry) > 0 ? ` · ${reviewsLabel(entry.reviews ?? entry.reviews_count ?? 0)}` : ""} | ${soldLabel(salesFor(entry))}</p>
      ${isSaleLive() && entry.discount ? `<p class="qv-bf">${local("Sale")}</p>` : ""}
      <div class="qv-price-box"><span class="money${showStruck(entry, qvPrice(entry)) ? " sale" : ""}" id="qv-price">${cash(qvPrice(entry))}</span>${showStruck(entry, qvPrice(entry)) ? ` <s>${cash(entry.original)}</s>` : ""}${save > 0 ? `<span class="qv-save">${t(`Save ${cash(save)}`, `${cash(save)} সাশ্রয়`)}</span>` : ""}</div>
      <p class="tax-line">${local("Tax excluded, add at checkout if applicable")}</p>
      <p class="coins-earn-line">${local("You'll earn 5 coins when this order is delivered (once per order)")}</p>
      ${coupon ? `<button type="button" class="coupon-strip" data-do="pdp-coupon" data-value="${esc(coupon.code)}"><span>${coupon.percent ? t(`${coupon.percent}% off`, `${bnDigits(coupon.percent)}% ছাড়`) : t(`${cash(coupon.off || 0)} off`, `${cash(coupon.off || 0)} ছাড়`)}${coupon.min ? t(` on ${cash(coupon.min)}`, ` ${cash(coupon.min)} কেনাকাটায়`) : ""}</span><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button>` : ""}
      <p class="choice-heading">${local(dim)}: <strong id="qv-variant-label">${esc(local(qv.variant?.name ?? ""))}</strong></p>
      <div class="variant-row">${options.map((opt) => `<button class="variant${opt.stock === 0 ? " variant-out" : ""}" type="button" data-do="qv-variant" data-value="${esc(opt.id ?? opt.name)}" aria-pressed="${qv.variant?.name === opt.name}"${opt.stock === 0 ? " disabled" : ""}>${esc(local(opt.name))}${variantDeltaLabel(opt)}</button>`).join("")}</div>
    </div>
    <div class="qv-right">
      <p class="qv-soldby">${t("Sold By", "বিক্রেতা")} ${link(store.name, url("store", { id: store.id }))}</p>
      <div class="service-commitment"><strong>${local("Service commitment")}</strong><p>${local("Shipping")} ${std && std.fee ? cash(std.fee) + " (" + local("estimated") + ")" : local("Free")}</p><p>${t(`Delivery ${deliveryRange(deliveryCity()).label}`, `${bnDateLabel(deliveryRange(deliveryCity()).label)} এর মধ্যে পাবেন`)}</p><p>${link(local("Return & refund policy") + " →", url("protection"))}</p><p>${local("Security & Privacy — Safe payments · Secure personal details")}</p></div>
      <label class="quantity-label">${t("Quantity", "পরিমাণ")} <span class="qty-stepper"><button type="button" class="qty-btn" data-do="qv-qty" data-value="-1" aria-label="${local("Decrease quantity")}">−</button><input type="number" inputmode="numeric" id="qv-qty-input" min="1" max="${Math.max(1, stock)}" value="${qv.qty}"><button type="button" class="qty-btn" data-do="qv-qty" data-value="1" aria-label="${local("Increase quantity")}">+</button></span></label>
      <p class="muted">${t(`${stock} available`, `${bnDigits(stock)}টি উপলব্ধ`)}</p>
      ${isDemoProduct(entry) ? `<button type="button" class="solid block qv-add" disabled aria-disabled="true">${demoNotForSaleLabel()}</button>` : `<button type="button" class="solid block qv-add nk-cart-add" data-do="qv-add">${NK_BAG_ICO}<span>${local("Add to cart")}</span></button>`}
      <div class="qv-foot"><a class="quiet" href="${url("product", { id: entry.id })}">${local("View details")}</a><button type="button" class="quiet qv-heart" data-do="qv-save" data-value="${esc(entry.id)}">${saved.has(entry.id) ? "♥ " + local("Saved") : "♡ " + local("Save")}</button></div>
    </div>
  </div></div>`;
}
async function openQuickView(id) {
  const seq = ++qvSeq;
  let entry = byId.get(id) ?? null;
  try {
    const det = await fetchProductDetail(id);
    if (det?.ok && det.item) entry = det.item;
  } catch { /* catalogue row stands */ }
  /* FX1 (W12-08): a second "See preview" click while this fetch is in
     flight wins the generation — a stale resolve must not paint the
     modal over the newer product. */
  if (seq !== qvSeq) return;
  if (!entry) { notify("Couldn't load this product."); return; }
  const options = pdpVariantOptions(entry);
  qv = { entry, variant: options.find((o) => o.stock !== 0) ?? options[0] ?? null, qty: 1, img: 0 };
  modal("", quickViewHTML());
  dialog.classList.add("qv-wide");
}

/* ---- Similar items — two-stage flyout + modal panel (report 30 §2) ----
   Hover: small dark flyout (2 items + "Similar items ›" row). Click:
   large modal panel over the page, URL unchanged, NOT a new page.
   Tabs "Same items" (default) / "Similar items"; sort "Best matches"
   (selected) / "Popular" / "Price"; own vertical scrollbar; 5-column
   card grid; NO left filters. "Same items" = the identical product
   from other sellers — matched on the exact product name in the live
   catalogue; with no match, an honest empty state, never invented
   sellers. "Similar items" = the real related endpoint (same
   category+sub). */
let sim = null;
function similarSameItems(entry) {
  const name = String(entry.name ?? "").trim().toLowerCase();
  if (!name) return [];
  return products.filter((x) => x.id !== entry.id && String(x.name ?? "").trim().toLowerCase() === name);
}
function similarPanelHTML() {
  const entry = sim.entry;
  const items = sim.tab === "same" ? sim.same : sim.similar;
  const sorted = [...items];
  if (sim.sort === "popular") sorted.sort((a, b) => salesFor(b) - salesFor(a));
  else if (sim.sort === "price") sorted.sort((a, b) => a.price - b.price);
  else if (sim.tab === "same") sorted.sort((a, b) => Math.abs(a.price - entry.price) - Math.abs(b.price - entry.price));
  /* "Best matches" for similar items keeps the related-endpoint order. */
  const badgeFor = (x) => {
    if (sim.tab !== "same") return "";
    if (sim.bestSimilar === x.id) return "Best similar item";
    if (sim.topSelling === x.id) return "Top selling item";
    if (sim.bestPriced === x.id) return "Best priced item";
    return "";
  };
  return `<div class="similar-wrap"><button type="button" class="qv-close" data-do="modal-close" aria-label="${local("Close similar items")}">×</button>
  <div class="similar-tabs" role="group"><button type="button" data-do="similar-tab" data-value="same" aria-pressed="${sim.tab === "same"}">Same items</button><button type="button" data-do="similar-tab" data-value="similar" aria-pressed="${sim.tab === "similar"}">Similar items</button></div>
  <div class="similar-sort" role="group" aria-label="${local("Sort similar items")}">${[["best", "Best matches"], ["popular", "Popular"], ["price", "Price"]].map(([v, l]) => `<button type="button" data-do="similar-sort" data-value="${v}" aria-pressed="${sim.sort === v}">${local(l)}</button>`).join("")}</div>
  <div class="similar-grid">${sorted.length ? sorted.map((x) => `<article class="similar-card"><a href="${url("product", { id: x.id })}"><span class="similar-thumb">${productImage(x, x.name, 'loading="lazy" decoding="async" fetchpriority="low"')}</span>${badgeFor(x) ? `<span class="similar-badge">${esc(badgeFor(x))}</span>` : ""}<h3>${esc(x.name)}</h3><p class="rich-meta"><span class="stars">${stars(ratingFor(x))}</span> ${local(ratingLabel(x))} · ${soldLabel(salesFor(x))}</p><p class="rich-price"><span class="money${showStruck(x, x.price) ? " sale" : ""}">${cash(x.price)}</span>${showStruck(x, x.price) ? ` <s>${cash(x.original)}</s>` : ""}</p></a></article>`).join("") : `<p class="muted">${sim.tab === "same" ? "No other sellers offer this exact item on Nook yet." : "No similar items found."}</p>`}</div></div>`;
}
async function openSimilarPanel(id) {
  let entry = byId.get(id) ?? null;
  try {
    const det = await fetchProductDetail(id);
    if (det?.ok && det.item) entry = det.item;
  } catch { /* catalogue row stands */ }
  if (!entry) { notify("Couldn't load this product."); return; }
  let similar = [];
  try {
    const rel = await fetchRelatedProducts(id);
    similar = rel?.items ?? [];
  } catch { similar = []; }
  const same = similarSameItems(entry);
  /* Badges from real data: best-rated (tie: most sold) → Best similar;
     most sold → Top selling; cheapest → Best priced. One badge each. */
  const pick = (arr, key) => (arr.length ? [...arr].sort(key)[0].id : null);
  const bestSimilar = pick(same, (a, b) => ratingFor(b) - ratingFor(a) || salesFor(b) - salesFor(a));
  const topSelling = pick(same.filter((x) => x.id !== bestSimilar), (a, b) => salesFor(b) - salesFor(a)) ?? bestSimilar;
  const bestPriced = pick(same.filter((x) => x.id !== bestSimilar && x.id !== topSelling), (a, b) => a.price - b.price) ?? topSelling;
  sim = { entry, tab: "same", sort: "best", same, similar, bestSimilar, topSelling, bestPriced };
  modal("", similarPanelHTML());
  dialog.classList.add("similar-wide");
}
/* Stage-1 hover flyout: two related items + a "Similar items ›" row
   that opens the panel. Positioned under the hovered button. */
let similarFlyoutEl = null,
  similarFlyoutFor = "",
  flyoutHideTimer = null;
function hideSimilarFlyout(now = false) {
  clearTimeout(flyoutHideTimer);
  if (now) {
    similarFlyoutEl?.remove();
    similarFlyoutEl = null;
    similarFlyoutFor = "";
    return;
  }
  flyoutHideTimer = setTimeout(() => {
    similarFlyoutEl?.remove();
    similarFlyoutEl = null;
    similarFlyoutFor = "";
  }, 150);
}
async function showSimilarFlyout(anchor, id) {
  if (similarFlyoutFor === id && similarFlyoutEl) return;
  hideSimilarFlyout(true);
  let related = [];
  try {
    const rel = await fetchRelatedProducts(id);
    related = rel?.items ?? [];
  } catch { related = []; }
  const two = related.slice(0, 2);
  const el = document.createElement("div");
  el.className = "similar-flyout";
  el.innerHTML = `${two.map((x) => `<a class="similar-flyout-item" href="${url("product", { id: x.id })}"><span>${esc(x.name)}</span><strong>${cash(x.price)}</strong></a>`).join("") || `<p class="muted">No similar items yet.</p>`}<button type="button" class="similar-flyout-more" data-do="similar-items" data-value="${esc(id)}">Similar items <svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button>`;
  document.body.append(el);
  const r = anchor.getBoundingClientRect();
  el.style.left = Math.min(window.innerWidth - 270, Math.max(8, r.left + window.scrollX)) + "px";
  el.style.top = r.bottom + window.scrollY + 6 + "px";
  similarFlyoutEl = el;
  similarFlyoutFor = id;
  el.addEventListener("mouseenter", () => clearTimeout(flyoutHideTimer));
  el.addEventListener("mouseleave", () => hideSimilarFlyout());
}

/* ---- Loop 2 W3: tab-switch transition (SPA for same-view tabs) ----
   Account / orders / wholesale / seller tabs are plain links, so every
   switch was a full page load — blank flash while the JS and the tab's
   data reloaded (verified: +1 navigation per tab click). Same-view tab
   switches now navigate in-page: pushState + re-derive `p` + the same
   paint() a full load runs, then a short fade-in of the new content.
   The old content stays visible while the new tab's data loads, so
   there is no blank frame at all; back/forward across views falls back
   to a full load (location.reload) so history can never disagree with
   the painted view/item. prefers-reduced-motion skips the fade. The
   orders-tab scroll-into-view fix still runs inside paint(). */
const reduceMotion = () =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;
function fadeMainIn() {
  if (reduceMotion()) return;
  try {
    main.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: 160,
      easing: "ease-out",
    });
  } catch {}
}
function spaTabUrl(anchor) {
  if (!anchor || anchor.target || anchor.hasAttribute("download"))
    return null;
  let u;
  try {
    u = new URL(anchor.href, location.href);
  } catch {
    return null;
  }
  if (u.origin !== location.origin) return null;
  if (u.pathname !== "/commerce.html") return null;
  const next = new URLSearchParams(u.search);
  if ((next.get("view") || "categories") !== view) return null;
  if ((next.get("id") ?? "") !== (p.get("id") ?? "")) return null;
  if (u.search === location.search) return null; // already here (incl. hash-only)
  return u;
}
async function spaTabGo(u) {
  history.pushState(null, "", u.pathname + u.search + u.hash);
  p = new URLSearchParams(u.search);
  window.scrollTo(0, 0);
  await paint();
  /* Only fade when this is still the latest navigation — a faster
     second tab click supersedes this one. */
  if (u.search === location.search) fadeMainIn();
}
window.addEventListener("popstate", () => {
  const next = new URLSearchParams(location.search);
  if (
    (next.get("view") || "categories") === view &&
    (next.get("id") ?? "") === (p.get("id") ?? "")
  ) {
    p = next;
    armBackScrollRestore();
    void paint().then(fadeMainIn);
  } else {
    /* Cross-view history step: a full load is the only honest way to
       re-derive view/item/merchant for the restored URL. */
    location.reload();
  }
});

document.addEventListener("click", (event) => {
  /* Loop 2 W3: same-view tab switch — navigate in-page (see above).
     Modifier keys / middle-click keep the browser's default (new tab);
     cross-view links, downloads and hash-only jumps are untouched. */
  if (
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  ) {
    const tabLink = event.target.closest("#suite-main a[href]");
    const u = tabLink ? spaTabUrl(tabLink) : null;
    if (u) {
      event.preventDefault();
      void spaTabGo(u);
      return;
    }
  }
  /* Council L5 (FX5-FE-A, E7-P2-1, optional): whole-card click — the
     .department-card (180×269) is not itself a link; only its tiny
     text links are tappable. A click anywhere else on the card follows
     the card's own department link — same pattern FE-1 used for
     product cards in market.js. Inner links/buttons keep their own
     behaviour (the tabLink block above already returned for them). */
  if (
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  ) {
    const deptCard = event.target.closest(".department-card");
    if (deptCard && !event.target.closest("a[href],button,input,select,textarea")) {
      const deptLink = deptCard.querySelector("h2 a[href]");
      if (deptLink) { event.preventDefault(); location.href = deptLink.href; return; }
    }
  }
  /* PK-C: the facet form's Clear button (no data-do) resets every
     filter but keeps the query on search, or the category on the
     wholesale page. */
  if (event.target.closest("[data-search-clear]")) {
    if (view === "wholesale-cat" || view === "wholesale-category") {
      const dept = p.get("dept") || p.get("category") || "";
      location.href = wholesaleCatUrl(dept);
    } else {
      location.href = url("search", { q: searchState(new URLSearchParams(location.search)).query });
    }
    return;
  }
  const control = event.target.closest("[data-do]");
  if (!control) return;
  const action = control.dataset.do,
    value = control.dataset.value;
  if (action === "wholesale-tab") {
    /* PK-C: switching Recommended / Shop By Brand changes ONLY the
       horizontal row above the grid — grid, filters and sort stay. */
    const wrap = control.closest(".wholesale-tabs-wrap");
    if (!wrap) return;
    wrap.querySelectorAll("[data-do='wholesale-tab']").forEach((b) => {
      const on = b === control;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", String(on));
    });
    const rec = wrap.querySelector("#wholesale-row-recommended");
    const br = wrap.querySelector("#wholesale-row-brands");
    if (rec) rec.hidden = value !== "recommended";
    if (br) br.hidden = value !== "brands";
    return;
  }
  if (action === "toggle-filters") {
    /* L24 W1 (W4-1): narrow-screen Filters toggle — opens/closes the
       facet panel on the search / wholesale-cat pages. The panel is
       hidden by CSS unless .search-layout carries .facets-open; the
       toggle is display:none on desktop, so this never fires there.
       Applying a filter submits the form and navigates, so the panel
       starts closed again on the results page. */
    const layout = control.closest(".search-layout");
    if (!layout) return;
    const open = layout.classList.toggle("facets-open");
    control.setAttribute("aria-expanded", String(open));
    if (open) {
      /* L42: price min/max sat after later controls in tab order
         (DOM != visual). Move the price fieldset to its visual slot
         (right after the first facet group) once per panel. */
      const form = layout.querySelector(".search-facets");
      const price = form?.querySelector('[name="min"]')?.closest("fieldset");
      const firstGroup = form?.querySelector("fieldset");
      if (form && price && firstGroup && price !== firstGroup && !form.dataset.priceMoved) {
        firstGroup.after(price);
        form.dataset.priceMoved = "1";
      }
    }
    return;
  }
  if (action === "tile-scroll") {
    const wrapEl = control.closest(".tile-row-wrap");
    const row = wrapEl?.querySelector(".tile-row");
    if (!row) return;
    row.scrollBy({ left: Number(value) * row.clientWidth * 0.8, behavior: "smooth" });
    setTimeout(() => {
      wrapEl.querySelectorAll("[data-do='tile-scroll']").forEach((btn) => {
        const dir = Number(btn.dataset.value);
        btn.disabled = dir < 0 ? row.scrollLeft <= 0 : row.scrollLeft + row.clientWidth >= row.scrollWidth - 1;
      });
    }, 350);
    return;
  }
  if (action === "account-otp-request") {
    /* Batch A: "Email me a code" inside the change-password /
       delete-account / seller set-password forms. Paints status +
       the server's 60 s resend cooldown in place (no repaint, so
       typed passwords survive); the code itself is submitted as
       otp_code by the enclosing form. */
    void (async () => {
      const form = control.closest("form");
      const statusEl = form?.querySelector("[data-account-otp-status]");
      const codeInput = form?.querySelector('[name="otp_code"]');
      const showStatus = (msg) => { if (statusEl) { statusEl.textContent = msg; statusEl.hidden = false; } else notify(msg); };
      if (control.disabled) return;
      control.disabled = true;
      const label = control.textContent;
      try {
        if (!(await ensureLoggedIn())) { control.disabled = false; return; }
        const apiMod = await import("./api.js");
        const res = await apiMod.requestAccountOtp();
        showStatus(t("Code sent to your account email. It expires in 5 minutes — use only the newest code.", "আপনার অ্যাকাউন্ট ইমেইলে কোড পাঠানো হয়েছে। ৫ মিনিটে মেয়াদ শেষ হবে — শুধু সবচেয়ে নতুন কোডটি ব্যবহার করুন।"));
        codeInput?.focus();
        let cooldown = Math.max(0, Number(res?.cooldown_secs) || 60);
        const paintCooldown = () => {
          control.textContent = cooldown > 0
            ? t(`Resend code (${cooldown}s)`, `কোড আবার পাঠান (${bnDigits(cooldown)}s)`)
            : label;
          control.disabled = cooldown > 0;
        };
        paintCooldown();
        const timer = setInterval(() => {
          cooldown -= 1;
          if (!control.isConnected || cooldown <= 0) { cooldown = 0; clearInterval(timer); }
          if (control.isConnected) paintCooldown();
        }, 1000);
      } catch (e) {
        control.disabled = false;
        control.textContent = label;
        showStatus(apiErrorStatus(e) === 429
          ? t("A code was just sent — wait a minute before requesting another, and use the newest email.", "একটি কোড সদ্য পাঠানো হয়েছে — আরেকটি চাওয়ার আগে এক মিনিট অপেক্ষা করুন, এবং সবচেয়ে নতুন ইমেইলের কোডটি ব্যবহার করুন।")
          : apiErrorMessage(e));
      }
    })();
  } else if (action === "sign-in") {
    showSignIn();
  } else if (action === "register") {
    /* Council L2 (S-FE-2): the gate card's Create account button —
       same modal as sign-in, opened on its register tab. */
    void loadCommerce().then((c) => {
      if (typeof c.auth?.showRegister === "function") c.auth.showRegister();
      else showSignIn();
    });
  } else if (action === "cart-retry") {
    /* Council L2 (S-FE-2): re-run the cart fetch — paint() awaits
       prefetchCommerce first, so a recovered cart renders instead of
       the error state; a still-failing fetch re-shows it.
       Council L3 (S-FE-2): recovery CLS 0.105 — the 464px error card
       was swapped for the full checkout ~1.5s after the click, after
       the 500ms input window, so the visible footer jumping down
       counted. Mirror the first-load path: re-hold the footer and
       paint the skeleton SYNCHRONOUSLY in the click handler, so the
       real content lands with the footer held and no visible element
       moves (paint() re-adds .nook-ready once real content is in). */
    document.body.classList.remove("nook-ready");
    main.innerHTML = pageSkeleton(view);
    void paint();
  } else if (action === "followed-retry") {
    /* Council L3 (S-FE-2): re-run the followed-stores fetch, then
       repaint — a recovered list renders the store cards; a still-
       failing fetch re-shows the error state. */
    void (async () => { await syncFollowedStores(); paint(); })();
  } else if (action === "notif-retry") {
    serverNotifications = null; notifPage = 1; serverUnreadFetchedAt = 0;
    void paint();
  } else if (action === "coupons-retry") {
    /* L34 FE-2: repaint refetches the wallet (account prefetch). */
    void paint();
  } else if (action === "addresses-retry" || action === "payments-retry") {
    /* L39 FE-2 (F2-1): targeted refetch — repaint only on success so
       typed checkout fields survive a still-failing retry. */
    void (async () => {
      const c = await loadCommerce();
      try {
        if (action === "addresses-retry") { serverAddresses = await c.store.getAddresses(); serverAddressesError = false; }
        else { serverPayments = await c.store.getPaymentMethods(); serverPaymentsError = false; }
        paint();
      } catch {
        if (action === "addresses-retry") serverAddressesError = true; else serverPaymentsError = true;
        notify(t("Still couldn't load — check your connection and try again.", "এখনও লোড করা যায়নি — সংযোগ দেখে আবার চেষ্টা করুন।"));
      }
    })();
  } else if (action === "preview-retry") {
    /* L34 FE-2: reprice in place; refreshCheckoutTotal syncs the
       banner, totals and Place-order disabled state.
       L35 FE-2: manual retry is the one path past the failure
       latch — clear it so this click really re-POSTs (x1). */
    lastPreviewErrorKey = "";
    serverPreviewError = "";
    void refreshCheckoutTotal();
  } else if (action === "coins-retry") {
    /* L28 FE-2: clear the dedupe stamps so the repaint really
       refetches coins+ledger; a still-failing load re-shows the
       error state with actions disabled. */
    if (coinsLoadError || !serverCoins) lastCoinsFetchedAt = 0;
    lastCoinsLedgerFetchedAt = 0;
    void paint();
  } else if (action === "orders-retry") {
    /* Council L3 (S-FE-2): re-run the orders list fetch — paint()
       awaits prefetchCommerce first, so a recovered list renders
       instead of the error state.
       L30 FE-2 (E3 P3-3): the retry click focuses/scrolls the short
       error page, so the recovered rail lands in-viewport with a
       scroll already on record — the catalogue then hydrated
       eagerly (~518 KB, no reader scroll intent). A retry is not
       scroll intent: clear the remembered intent so the recovered
       rail re-gates exactly like first load. */
    moreToLoveScrollIntent = false;
    moreToLoveRequireIntent = true;
    lastOrdersPrefetch = null; lastDisputesFetchedAt = 0; ordersSecondaryFor = "";
    void paint();
  } else if (action === "account-retry" || action === "catalog-retry") {
    /* D3-01/D2-03 port: clean reload re-runs the bounded prefetch /
       catalogue load. */
    location.reload();
  } else if (action === "qa-retry") {
    void loadProductQA({ force: true });
  } else if (action === "reviews-retry") {
    /* L38 FE-2 (F2-1): refetch secondary (reviews) once, repaint
       so tab count + list recover together. */
    void (async () => { if (!item) return; serverReviews = null; serverReviewsError = false; pdpSecondaryFor = item.id; await loadProductSecondary(item.id).catch(() => {}); if (view === "product" && p.get("id") === item.id) paint(); })();
  } else if (action === "pdp-retry") {
    /* Council L2 (S-FE-2): the catalogue/detail retry for a failed
       PDP load — a clean boot re-runs both fetches. */
    location.reload();
  } else if (action === "modal-close") {
    if (dialog.open) dialog.close();
  } else if (action === "share-sns") {
    openShareModal(byId.get(value) ?? item);
  } else if (action === "report-fraud") {
    openReportModal(value || item?.id);
  } else if (action === "size-guide") {
    openSizeGuide();
  } else if (action === "see-preview") {
    void openQuickView(value);
  } else if (action === "similar-items") {
    hideSimilarFlyout(true);
    void openSimilarPanel(value);
  } else if (action === "similar-tab") {
    if (sim) { sim.tab = value; $("modal-content").innerHTML = similarPanelHTML(); }
  } else if (action === "similar-sort") {
    if (sim) { sim.sort = value; $("modal-content").innerHTML = similarPanelHTML(); }
  } else if (action === "qv-thumb") {
    if (qv) { qv.img = Number(value) || 0; $("modal-content").innerHTML = quickViewHTML(); }
  } else if (action === "qv-variant") {
    if (qv) {
      const opt = pdpVariantOptions(qv.entry).find((o) => (o.id ?? o.name) === value);
      if (opt) { qv.variant = opt; $("modal-content").innerHTML = quickViewHTML(); }
    }
  } else if (action === "qv-qty") {
    if (qv) {
      const stock = qv.variant?.stock ?? stockFor(qv.entry);
      /* FX1 (W12-13): `stock || 99` turned 0 stock into a 99 cap — the
         stepper climbed to 99 on an out-of-stock item. The cap is the
         real stock (99 only when stock is unknown). */
      const cap = stock == null ? 99 : Math.max(0, stock);
      qv.qty = Math.max(1, Math.min(Math.max(1, cap), qv.qty + Number(value)));
      $("modal-content").innerHTML = quickViewHTML();
    }
  } else if (action === "qv-add") {
    /* FX1 (W12-07): capture the clicked product/qty/variant NOW — the
       shared `qv` used to be read after the auth/network awaits, so a
       mid-flight product switch added the WRONG product. */
    const qvEntry = qv?.entry, qvQty = qv?.qty ?? 1, qvVariant = qv?.variant;
    if (!qvEntry) return;
    if (isDemoProduct(qvEntry)) { notify(demoNotForSaleLabel()); return; }
    /* FX1 (W12-13): no availability check — a 0-stock item's Add POST
       failed server-side with a raw error toast. */
    if ((qvVariant?.stock ?? stockFor(qvEntry)) <= 0) { notify(t("This product is currently unavailable.", "এই পণ্যটি এখন উপলভ্য নয়।")); return; }
    /* L12 P2: guard — a second click while the add is in flight is
       ignored and the button stays disabled until it settles. */
    guardAddCart(qvEntry.id + "|" + (qvVariant?.id ?? ""), control, async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try {
        const resp = await mergeAwareAddToCart(c.store, qvEntry.id, qvQty, qvVariant?.id ?? undefined);
        syncLocalCart(resp);
        nkCartAdded(control);
        if (dialog.open) dialog.close();
        notify("Added to your cart");
      } catch (e) { notify(apiErrorMessage(e)); }
    });
  } else if (action === "qv-save") {
    /* FX1 (W12-09): capture the clicked product and guard the double
       click — the second POST used to 409 and toast the confusing
       "Already in your wishlist". */
    const qvId = qv?.entry?.id;
    if (!qvId || wishlistSaveBusy.has(qvId)) return;
    wishlistSaveBusy.add(qvId);
    /* Council L1 (E05 P2): same server-reconciled toggle as the PDP
       save button — disable while in flight, toast from the server
       state after the call resolves. */
    if (control) control.disabled = true;
    const qvWasSaved = saved.has(qvId);
    void (async () => {
      try {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      let alreadyHad = false;
      try {
        if (qvWasSaved) await c.store.removeWishlist(qvId);
        else await c.store.addWishlist(qvId);
      } catch (e) {
        if (apiErrorStatus(e) === 409 && !qvWasSaved) alreadyHad = true;
        else { notify(apiErrorMessage(e)); return; }
      }
      const nowSaved = await reconcileWishlist(qvId);
      if (alreadyHad) notify("Already in your wishlist");
      else notify(nowSaved ? "Saved to wishlist" : "Removed from wishlist");
      paintSaveButtons(qvId, nowSaved);
      } finally {
        wishlistSaveBusy.delete(qvId);
        if (control?.isConnected) control.disabled = false;
      }
    })();
  } else if (action === "pdp-coupon") {
    (navigator.clipboard?.writeText(value) ?? Promise.reject())
      .then(() => notify(t(value + " copied — apply it at checkout", value + " কপি হয়েছে — চেকআউটে প্রয়োগ করুন")))
      .catch(() => notify(t("Coupon code: " + value, "কুপন কোড: " + value)));
  } else if (action === "variants-more") {
    document.querySelectorAll("[data-extra-variant]").forEach((x) => { x.hidden = false; });
    control.remove();
  } else if (action === "dept-subs-more") {
    document.querySelectorAll("[data-extra-sub]").forEach((x) => { x.hidden = false; });
    control.closest(".pdp-shortcuts")?.remove();
  } else if (action === "specs-more") {
    specsExpandedFor = item?.id ?? null;
    document.querySelectorAll(".specs-extra").forEach((x) => { x.hidden = false; });
    control.remove();
  } else if (action === "qty-minus" || action === "qty-plus") {
    const input = $("purchase-qty");
    if (input) {
      input.value = qtyDisplayValue((qtyInputNumber(input) || amount) + (action === "qty-plus" ? 1 : -1));
      updateAmount(input);
    }
  } else if (action === "qa-more") { qaShownCount += 10; void loadProductQA({ force: true });
  } else if (action === "review-page") {
    const next = Number(value);
    if (Number.isFinite(next) && next >= 1 && next <= reviewTotalPages && next !== reviewPage) {
      reviewPage = next;
      void refreshReviewList();
    }
  } else if (action === "review-chip") {
    if (value.startsWith("kw:")) {
      reviewKeyword = reviewKeyword === value.slice(3) ? "" : value.slice(3);
      reviewKind = "all";
    } else if (value.startsWith("kind:")) {
      reviewKind = value.slice(5);
      reviewKeyword = "";
    }
    const list = $("review-list");
    if (list) list.innerHTML = reviewList();
    const chips = $("review-chips");
    if (chips) chips.innerHTML = reviewChipsHTML();
  } else if (action === "review-more") {
    if (expandedReviews.has(value)) expandedReviews.delete(value);
    else expandedReviews.add(value);
    const list = $("review-list");
    if (list) list.innerHTML = reviewList();
  } else if (action === "review-menu") {
    /* F2-06: the "…" menu on a review card — a small menu with
       "Report this review", carrying the REVIEW id (not the product
       id). There is no review-report endpoint yet, so reporting opens
       an honest notice instead of a fake submission. */
    modal(
      t("Review options", "রিভিউয়ের অপশন"),
      `<div class="pdp-shortcuts"><button type="button" class="quiet" data-do="review-report" data-value="${esc(value)}">${t("Report this review", "এই রিভিউটি রিপোর্ট করুন")}</button></div>`,
    );
  } else if (action === "review-report") {
    /* No POST /reviews/:id/report endpoint exists yet: say so
       honestly and offer the listing report instead — never a fake
       "report sent". The review id arrived as the menu value. */
    modal(
      t("Report this review", "এই রিভিউটি রিপোর্ট করুন"),
      `<p class="muted">${t("Review reporting isn't available on Nook yet — there is no review-report endpoint. If the review breaks the rules, you can report the listing instead.", "Nook-এ এখনো রিভিউ রিপোর্ট করা যায় না — রিভিউ রিপোর্টের কোনো এন্ডপয়েন্ট নেই। রিভিউটি নিয়ম ভাঙলে তার বদলে লিস্টিংটি রিপোর্ট করতে পারেন।")}</p><div class="pdp-shortcuts"><button type="button" class="quiet" data-do="report-fraud" data-value="${esc(item?.id ?? "")}">${t("Report this listing", "এই লিস্টিংটি রিপোর্ট করুন")}</button></div>`,
    );
  } else if (action === "fbt-add-all") {
    if (isDemoProduct(item) || fbtCompanions(item).some((x) => isDemoProduct(x))) { notify(demoNotForSaleLabel()); return; }
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try {
        await mergeAwareAddToCart(c.store, item.id, 1, chosenVariant?.id ?? undefined);
        for (const comp of fbtCompanions(item)) await mergeAwareAddToCart(c.store, comp.id, 1);
        const fresh = await c.store.getCart();
        syncLocalCart(fresh);
        notify("All items added to your cart");
      } catch (e) { notify(apiErrorMessage(e)); }
    })();
  } else if (action === "rail-scroll") {
    const rail = control.closest(".pdp-rail-wrap")?.querySelector(".pdp-rail");
    if (rail) rail.scrollBy({ left: Number(value) * rail.clientWidth * 0.8, behavior: "smooth" });
  } else if (action === "gallery") {
    /* Council L14 FE-2 (E2 P3): thumb click updated only the thumb
       pressed state + main photo, leaving counter/dots on the old
       image. Route through syncPdpGallery like dot/slide/swipe. */
    if (!$("pdp-main-media")) return;
    markPdpGalleryPicked();
    galleryIndex = value === "video" && item.video ? -1 : Number(value) || 0;
    syncPdpGallery({ scrollStrip: true });
  } else if (action === "gallery-slide") {
    /* PK-H (#15): a tap selects the image and opens the zoom view,
       like the desktop main photo. A swipe scrolls the strip
       instead — pointerdown recorded the strip position, so a moved
       strip means this click was a swipe, not a tap. */
    const strip = $("pdp-swipe");
    if (strip && Math.abs(strip.scrollLeft - pdpSwipeStartLeft) > 8) return;
    galleryIndex = Number(value) || 0;
    markPdpGalleryPicked();
    syncPdpGallery();
    /* L10 L1 P2: a photo-less product has no gallery src — show the
       honest placeholder instead of an <img src=""> (which would
       request the page URL itself). */
    const zoomSrc = pdpGallerySrc(item);
    modal(
      item.name,
      zoomSrc
        ? `<img class="zoom-image" src="${esc(zoomSrc)}" alt="${esc(item.name)}" width="1200" height="1200" data-nook-hero="1">`
        : `${noImageTile()}`,
    );
  } else if (action === "gallery-dot") {
    const strip = $("pdp-swipe");
    galleryIndex = Number(value) || 0;
    markPdpGalleryPicked();
    pdpGalleryScrollTarget = galleryIndex;
    pdpGalleryScrollTargetUntil = Date.now() + 2500;
    syncPdpGallery();
    if (strip)
      strip.scrollTo({
        left: galleryIndex * strip.clientWidth,
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "auto"
          : "smooth",
      });
  } else if (action === "manual" || action === "specsheet") {
    downloadGuide(item, action === "specsheet");
  } else if (action === "follow-store") {
    /* Slice B4: POST /stores/:id/follow (idempotent) / DELETE
       /stores/:id/follow. The server's follow_count is the truth —
       the local set is only a cache mirror, refreshed from the
       response and from GET /users/me/followed-stores. */
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      const id = value;
      try {
        const res = followedStores.has(id)
          ? await c.store.unfollowStore(id)
          : await c.store.followStore(id);
        if (res?.followed) followedStores.add(id);
        else followedStores.delete(id);
        write("followed-stores", [...followedStores]);
        /* Loop 6 (H3): the repaint below re-renders from the cached
           catalogue store row, which still holds the pre-click count
           — the PDP card would keep showing the old number until a
           fresh catalogue load. The follow response carries the fresh
           follow_count: write it into the cached rows now so the PDP
           card and the Followed tab agree with the storefront. */
        if (typeof res?.follow_count === "number") {
          const row = stores.find((s) => s.id === id);
          if (row) row.follow_count = res.follow_count;
          const cached = (serverFollowedStores ?? []).find((s) => s.id === id);
          if (cached) cached.follow_count = res.follow_count;
        }
        notify(res?.followed ? "Store followed" : "Store unfollowed");
      } catch (e) {
        notify(apiErrorMessage(e));
        return;
      }
      paint();
    })();
  } else if (action === "apply-coupon") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      if (appliedCoupons.includes(value)) { notify(t(value + " is already applied", value + " ইতিমধ্যে প্রয়োগ করা হয়েছে")); return; }
      if (appliedCoupons.length >= 3) { notify(t("You can stack up to 3 coupons", "সর্বোচ্চ ৩টি কুপন একসাথে ব্যবহার করা যায়")); return; }
      /* PK-F-B: 1 platform + 1 store + 1 Select — never two of one type. */
      const conflict = couponStackConflict(value);
      if (conflict) { notify(couponConflictMessage(conflict)); return; }
      const c = await loadCommerce();
      try {
        const res = await validateOneCoupon(c.store, value, checkoutItemsPayload());
        if (!res?.valid) { notify(couponRejectMessage(res) || t(value + " doesn't apply to this cart.", value + " এই কার্টের জন্য প্রযোজ্য নয়।")); return; }
        couponGen++;
        appliedCoupons = [...appliedCoupons, value];
        notify(t(value + " applied — " + cash(res.discount) + " off", value + " প্রয়োগ করা হয়েছে — " + cash(res.discount) + " ছাড়"));
      } catch (e) { notify(apiErrorMessage(e)); return; }
      if (view === "checkout") await refreshCheckoutTotal();
      else location.href = url("checkout");
    })();
  } else if (action === "remove-coupon") {
    couponGen++;
    appliedCoupons = appliedCoupons.filter((c) => c !== value);
    carriedOverCoupons = carriedOverCoupons.filter((c) => c !== value);
    if (autoAppliedCoupon === value) autoAppliedCoupon = null;
    /* Loop 15 Q2 (P3): the old handler cleared the coupon but left the
       #coupon-status success line ("… applied — ৳X off") and the
       auto-apply note standing — clear all three together.
       refreshCheckoutTotal() below repaints the note from current
       state; the status line stays cleared (a fresh status is only
       written by a new coupon apply). */
    const statusEl = $("coupon-status");
    if (statusEl) statusEl.textContent = "";
    /* Council L14 FE-2: keep the note's space reserved (measured
       before clearing) instead of collapsing it under the click. */
    syncCouponOriginNoteEl();
    /* Loop 18 P3-2: removing a coupon left the code typed in the
       promo input while the status said "No coupons applied." — clear
       the input when it still holds the removed code (only that code:
       a different code typed since is left alone). */
    const codeInput = document.querySelector('[data-form="coupon"] input[name="code"]');
    if (codeInput && codeInput.value.trim().toUpperCase() === String(value ?? "").trim().toUpperCase()) codeInput.value = "";
    void refreshCheckoutTotal();
    notify(t(value + " removed", value + " সরানো হয়েছে"));
  } else if (action === "checkin") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try {
        await c.store.checkIn();
        notify(t("Checked in · +20 coins", "চেক-ইন হয়েছে · +২০ কয়েন"));
      } catch (e) {
        notify(apiErrorStatus(e) === 409 ? t("Already checked in today", "আজ ইতিমধ্যে চেক-ইন করা হয়েছে") : apiErrorMessage(e));
      }
      /* L28 FE-2: check-in may have changed the balance — bypass
         the 30s coins dedupe on the repaint. */
      lastCoinsFetchedAt = 0; lastCoinsLedgerFetchedAt = 0;
      paint();
    })();
  } else if (action === "add-quick") {
    /* L12 P2: guard — same double-click race as the PDP buy box. */
    guardAddCart(value, control, async () => {
      /* Council L5 (S-FE-2, E3-P1-1): account pages skip the
         catalogue prefetch, so byId may not hold a wishlist item
         and Add to cart must not lie "This item is unavailable."
         for an in-stock product. Council L15 FE-2: the saved tab
         no longer prefetches the catalogue at all (that walk +
         its settle repaint double-fetched the account batch), so
         this on-demand single-item fetch is the path whenever
         byId misses. Only a genuinely unavailable item says so. */
      let entry = byId.get(value);
      if (!entry) {
        try {
          const det = await fetchProductDetail(value);
          if (det?.ok && det.item) entry = det.item;
        } catch { /* fall through to the honest message below */ }
      }
      if (entry && isDemoProduct(entry)) { notify(demoNotForSaleLabel()); return; }
      if (!entry) { notify(t("Couldn't load this item — open it to add it to your cart.", "এই পণ্যটি লোড করা যায়নি — কার্টে যোগ করতে এটি খুলুন।")); return; }
      if (!available(entry)) { notify("This item is unavailable."); return; }
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try {
        const resp = await mergeAwareAddToCart(c.store, entry.id, 1);
        syncLocalCart(resp);
        nkCartAdded(control);
        notify("Added to your cart");
      } catch (e) { notify(apiErrorMessage(e)); }
    });
  } else if (action === "zoom")
    modal(
      item.name,
      /* L10 L1 P2: a photo-less product has no gallery src — show the
         honest placeholder instead of an <img src=""> (which would
         request the page URL itself). */
      pdpGallerySrc(item)
        ? `<img class="zoom-image" src="${esc(pdpGallerySrc(item))}" alt="${esc(item.name)}" width="1200" height="1200" data-nook-hero="1">`
        : `${noImageTile()}`,
    );
  else if (action === "variant" || action === "variant-group") {
    /* Selection updates label + price + stock + variant image. The
       buy box re-renders so its price, stock line, subtotal and qty
       cap follow the variant. Combination chips re-render in place
       so unavailable combinations disable against the new pick. */
    let opt = null;
    if (action === "variant") {
      opt = pdpVariantOptions(item).find((o) => (o.id ?? o.name) === value);
    } else {
      const [group, picked] = String(value).split("|");
      const selected = { ...(chosenVariant?.options ?? {}), [group]: picked };
      const pool = pdpVariantOptions(item).filter((o) =>
        o.options && Object.entries(selected).every(([g, v]) => o.options[g] === v));
      opt = pool.find((o) => o.stock !== 0) ?? pool[0] ??
        pdpVariantOptions(item).find((o) => o.options?.[group] === picked && o.stock !== 0);
    }
    if (!opt) return;
    chosenVariant = opt;
    chosen = opt.name;
    pdpVariantUserPicked = true;
    const selectorBox = $("pdp-variant-selector");
    if (selectorBox && pdpVariantGroups(pdpVariantOptions(item)).length)
      selectorBox.innerHTML = pdpVariantSelectorHTML(item, pdpVariantOptions(item));
    else {
      const labelEl = $("selected-variant");
      if (labelEl) labelEl.textContent = local(opt.name);
      document
        .querySelectorAll(".variant-row .variant")
        .forEach((x) => x.setAttribute("aria-pressed", String(x === control)));
      const stockLine = $("nk-stock-line");
      if (stockLine) stockLine.outerHTML = nkStockLineHTML(item);
    }
    /* Variant image swap: main photo + first mobile slide. */
    if (opt.image) {
      const mainPhoto = $("main-photo");
      if (mainPhoto) mainPhoto.src = opt.image;
      const slideImg = document.querySelector("#pdp-swipe .pdp-slide img");
      if (slideImg) slideImg.src = opt.image;
    }
    const priceEl = $("pdp-price-value");
    if (priceEl) priceEl.textContent = cash(pdpPrice(item));
    const { save: vSave, pct: vPct } = pdpSaveFigures(item);
    const saveEl = $("pdp-save-line");
    if (saveEl) {
      if (vSave > 0) { saveEl.hidden = false; saveEl.textContent = pdpSaveLineText(item); }
      else saveEl.hidden = true;
    }
    const discountBadge = $("pdp-discount-badge");
    if (discountBadge) { discountBadge.textContent = pctOffLabel(vPct); discountBadge.hidden = vPct <= 0; }
    const struck = $("pdp-original-price");
    if (struck) struck.hidden = !showStruck(item, pdpPrice(item));
    const offer = $("current-offer");
    if (offer) offer.textContent = currentOfferText(item);
    const buyBox = $("buy-content");
    if (buyBox) buyBox.innerHTML = buyContent();
    syncPdpBuybar();
  } else if (action === "buy-mode") {
    buyMode = value;
    amount = value === "bulk" ? 20 : 1;
    document
      .querySelectorAll(".choice-toggle button")
      .forEach((x) => x.setAttribute("aria-pressed", String(x === control)));
    $("buy-content").innerHTML = buyContent();
    syncPdpBuybar();
  } else if (action === "product-tab") {
    event.preventDefault();
    selectTab(
      value,
      control.tagName === "A" || !control.closest(".section-tabs"),
    );
  } else if (action === "store-tab") {
    document
      .querySelectorAll(".store-tabs button")
      .forEach((x) => x.setAttribute("aria-pressed", String(x === control)));
    $("store-content").innerHTML = storeSection(value);
  } else if (action === "save") {
    /* FX1 (W12-09): same double-click guard as qv-save — the second
       POST used to 409 and toast "Already in your wishlist". */
    if (wishlistSaveBusy.has(value)) return;
    wishlistSaveBusy.add(value);
    /* Council L1 (E05 P2): disable the button while the toggle is in
       flight, so a rapid re-click cannot take a stale branch; the
       final state comes from the server (reconcileWishlist), not
       from the pre-click guess. */
    if (control) control.disabled = true;
    const wasSaved = saved.has(value);
    void (async () => {
      try {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      let alreadyHad = false;
      try {
        if (wasSaved) await c.store.removeWishlist(value);
        else await c.store.addWishlist(value);
      } catch (e) {
        if (apiErrorStatus(e) === 409 && !wasSaved) alreadyHad = true;
        else { notify(apiErrorMessage(e)); return; }
      }
      const nowSaved = await reconcileWishlist(value);
      if (alreadyHad) notify("Already in your wishlist");
      else notify(nowSaved ? "Saved to wishlist" : "Removed from wishlist");
      paintSaveButtons(value, nowSaved);
      } finally {
        wishlistSaveBusy.delete(value);
        if (control?.isConnected) control.disabled = false;
      }
    })();
  } else if (action === "unsave") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try { await c.store.removeWishlist(value); }
      catch (e) {
        if (apiErrorStatus(e) !== 404) { notify(apiErrorMessage(e)); return; }
      }
      saved.delete(value);
      paint();
      notify("Removed from wishlist");
    })();
  } else if (action === "remove-payment") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try { await c.store.deletePaymentMethod(value); } catch (e) { notify(apiErrorMessage(e)); return; }
      paint();
      notify(t("Payment method removed", "পেমেন্ট পদ্ধতি সরানো হয়েছে"));
    })();
  } else if (action === "default-payment") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try { await c.store.setDefaultPaymentMethod(value); } catch (e) { notify(apiErrorMessage(e)); return; }
      paint();
      notify(t("Default payment method updated", "ডিফল্ট পেমেন্ট পদ্ধতি আপডেট হয়েছে"));
    })();
  } else if (action === "remove-address") {
    /* L38 FE-2 (F2-2): confirm first (default gets an extra
       warning); Cancel only closes the dialog — no paint, no
       DELETE, page byte-identical. */
    const a = (serverAddresses ?? []).find((x) => x.id === value);
    const label = a ? `${addressLabelWord(a.label ?? "Address")} — ${a.recipient ?? ""}` : value;
    dialog.classList.add("dialog-compact");
    modal(t("Remove this address?", "এই ঠিকানাটি সরাবেন?"), `<p>${t(`Remove <strong>${esc(label)}</strong>? This cannot be undone.`, `<strong>${esc(label)}</strong> সরিয়ে দেবেন? এটি আর ফেরানো যাবে না।`)}</p>${a?.is_default ? `<p class="muted">${t("This is your default address — checkout will no longer pre-fill it.", "এটি আপনার ডিফল্ট ঠিকানা — চেকআউটে এটি আর আগে থেকে বসবে না।")}</p>` : ""}<div class="pdp-shortcuts">${button(t("Yes, remove address", "হ্যাঁ, ঠিকানা সরান"), "remove-address-confirm", value, "solid")}${button("Cancel", "modal-close", "", "quiet")}</div>`);
  } else if (action === "remove-address-confirm") {
    if (dialog.open) dialog.close();
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try { await c.store.deleteAddress(value); } catch (e) { notify(apiErrorMessage(e)); return; }
      paint();
      notify(t("Address removed", "ঠিকানা সরানো হয়েছে"));
    })();
  } else if (action === "default-address") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try { await c.store.setDefaultAddress(value); } catch (e) { notify(apiErrorMessage(e)); return; }
      paint();
      notify(t("Default address updated", "ডিফল্ট ঠিকানা আপডেট হয়েছে"));
    })();
  } else if (action === "compare-supplier") {
    if (!stores.some((store) => store.id === value)) return;
    if (!selectedSuppliers.delete(value)) selectedSuppliers.add(value);
    write("compared-suppliers", [...selectedSuppliers]);
    paint();
    document.querySelector(`[data-do="compare-supplier"][data-value="${value}"]`)?.focus({ preventScroll: true });
  } else if (action === "compare") {
    const removed = compared.delete(value);
    if (!removed && compared.size >= 4) {
      notify(local("You can compare up to four products."));
      return;
    }
    if (!removed) compared.add(value);
    write("compare", [...compared]);
    if (view === "compare") paint();
    else
      control.textContent = removed
        ? local("Compare product")
        : local("Remove from comparison");
    notify(removed ? local("Removed from comparison") : local("Added to comparison"));
  } else if (action === "share") {
    (navigator.clipboard?.writeText(location.href) ?? Promise.reject())
      .then(() => notify(t("Product link copied", "পণ্যের লিংক কপি হয়েছে")))
      .catch(() =>
        modal(
          "Product link",
          `<input aria-label="${local("Product URL")}" readonly value="${esc(location.href)}">`,
        ),
      );
  } else if (action === "share-wishlist") {
    /* Batch C: sharing is opt-in — mint/rotate a revocable token
       server-side, then copy the link. Each mint rotates, so any
       previously copied link stops working. */
    if (!serverProfile?.id) {
      notify(t("Sign in to share your wishlist.", "আপনার উইশলিস্ট শেয়ার করতে সাইন ইন করুন।"));
      return;
    }
    void (async () => {
      try {
        const c = await loadCommerce();
        const minted = await c.store.createWishlistShare();
        const link = `${location.origin}${minted.share_path}`;
        await (navigator.clipboard?.writeText(link) ?? Promise.reject()).catch(() =>
          modal(
            "Wishlist link",
            `<input aria-label="${local("Wishlist URL")}" readonly value="${esc(link)}">`,
          ),
        );
        notify(t("Wishlist link copied — anyone with the link can view it (read-only).", "উইশলিস্টের লিংক কপি হয়েছে — লিংক থাকলে যে কেউ দেখতে পারবেন (শুধু পড়ার জন্য)।"));
      } catch {
        notify(t("Couldn't create a share link. Please try again.", "শেয়ার লিংক তৈরি করা যায়নি। আবার চেষ্টা করুন।"));
      }
    })();
  } else if (action === "add-detail" || action === "buy-now") {
    updateAmount($("purchase-qty"));
    /* L12 P2: guard — the PDP double-click race (two clicks ~80ms
       apart landed qty 2). The guard key is the cart line, so the buy
       box and the sticky bar share one in-flight add. */
    guardAddCart(item.id + "|" + (chosenVariant?.id ?? ""), control, async () => {
      if (!(await addCart())) return;
      if (action === "add-detail") nkCartAdded(control);
      if (action === "buy-now") {
        /* PK-E: true Buy Now bypass — select only the Buy-Now line,
           hold the rest aside, then check out. No buy-now endpoint
           exists; selection + hold is the mechanism. */
        const key = item.id + "|" + (chosenVariant?.id ?? "");
        cartSelection = new Set([key]);
        cartSelectionKnown.add(key);
        writeCartSelection();
        if (!(await holdUnselectedLines(new Set([key])))) return;
        location.href = url("checkout");
      }
    });
  } else if (action === "cart-remove") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try {
        /* PK-E: cart-remove carries the line key (product|variant) so
           a variant line is removed without touching its siblings. */
        const [pid, vid] = String(value).split("|");
        const resp = await c.store.removeFromCart(pid, vid || undefined);
        syncLocalCart(resp);
      } catch (e) { notify(apiErrorMessage(e)); return; }
      paint();
    })();
  } else if (action === "cart-dec" || action === "cart-inc") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const [pid, vid] = String(value).split("|");
      /* L4-A P2 (Loop 4 fix): rapid `+` clicks raced — each click
         read line.qty from local state and fired setCartQty(next)
         concurrently, so 8 clicks landed as +1. Writes for one line
         are serialised through queueCartOp and the line is re-read
         inside the queued op, so `next` always comes from the
         server-synced qty. L4-A P3: when the server clamps at the
         cap, the `+` must say so — the response carries the server's
         own notice ("Only N in stock — …"), shown verbatim; if the
         qty simply didn't move, the PDP wording is reused. */
      await queueCartOp(value, async () => {
        const line = allCartLines().find((l) => cartLineKey(l) === value);
        if (!line) return;
        const before = line.qty;
        const cap = Math.min(99, line.max_per_shopper ?? 99, line.stock ?? 99);
        /* Council L5 (S-FE-2, E2-P3): the stepper clamps at 1 like
           the PDP stepper — a minus at qty 1 must never silently
           delete the line. Removal is only via the explicit Remove
           action (cart-remove). */
        const next = Math.max(1, before + (action === "cart-inc" ? 1 : -1));
        const c = await loadCommerce();
        let resp = null;
        try {
          resp = await c.store.setCartQty(pid, next, vid || undefined);
          syncLocalCart(resp);
        } catch (e) { notify(apiErrorMessage(e)); return; }
        if (action === "cart-inc" && resp) {
          if (resp.notice) notify(localizeCartNotice(resp.notice));
          else if ((resp.stores ?? []).flatMap((g) => g.lines ?? []).find((l) => cartLineKey(l) === value)?.qty === before && before >= cap)
            notify(t(`That's the most available — only ${before} in stock.`, `এটাই সর্বোচ্চ পাওয়া যায় — মাত্র ${bnDigits(before)}টি স্টকে আছে।`));
        }
        paint();
      });
    })();
  } else if (action === "cart-clear") {
    /* Council L27 FE-2: clearing the whole cart was one click with
       no confirmation — a stray tap wiped every line. Confirm
       first; Cancel (modal-close) preserves the cart untouched,
       only cart-clear-confirm clears. Wave 1: the title paints via
       #modal-title again, no in-content duplicate heading. */
    const lineCount = allCartLines().length;
    dialog.classList.add("dialog-compact");
    modal(
      "Clear cart?",
      `<p>${t(`This removes <strong>all ${lineCount} item${lineCount === 1 ? "" : "s"}</strong> from your cart. This cannot be undone.`, `এটি আপনার কার্ট থেকে <strong>সব ${bnDigits(lineCount)}টি পণ্য</strong> সরিয়ে দেবে। এটি আর ফেরানো যাবে না।`)}</p><div class="pdp-shortcuts">${button("Yes, clear cart", "cart-clear-confirm", "", "solid")}${button("Cancel", "modal-close", "", "quiet")}</div>`,
    );
  } else if (action === "cart-clear-confirm") {
    if (dialog.open) dialog.close();
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try { const resp = await c.store.clearCart(); syncLocalCart(resp); } catch (e) { notify(apiErrorMessage(e)); return; }
      cartSelection = new Set();
      cartSelectionKnown = new Set();
      writeCartSelection();
      notify(t("Cart cleared", "কার্ট খালি করা হয়েছে"));
      paint();
    })();
  } else if (action === "checkout-selected") {
    void (async () => {
      if (!(await holdUnselectedLines())) return;
      location.href = url("checkout");
    })();
  } else if (action === "buy-store") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const keep = new Set(cartLineKeysForStore(value));
      if (!keep.size) { notify(t("Nothing from this seller in your cart.", "আপনার কার্টে এই বিক্রেতার কোনো পণ্য নেই।")); return; }
      cartSelection = keep;
      writeCartSelection();
      if (!(await holdUnselectedLines(keep))) return;
      location.href = url("checkout");
    })();
  } else if (action === "cart-save-later") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const line = allCartLines().find((l) => cartLineKey(l) === value);
      if (!line) return;
      const c = await loadCommerce();
      try { const resp = await c.store.removeFromCart(line.product_id, line.variant_id ?? undefined); syncLocalCart(resp); }
      catch (e) { notify(apiErrorMessage(e)); return; }
      const saved = read("saved-for-later", []);
      if (!saved.some((s) => s.product_id === line.product_id && (s.variant_id ?? "") === (line.variant_id ?? "")))
        saved.push({ product_id: line.product_id, variant_id: line.variant_id ?? null, variant_name: line.variant_name ?? null, product_name: line.product_name, qty: line.qty });
      write("saved-for-later", saved);
      cartSelection.delete(value);
      writeCartSelection();
      notify(t("Saved for later on this device only", "পরের জন্য শুধু এই ডিভাইসে সংরক্ষণ করা হয়েছে"));
      paint();
    })();
  } else if (action === "saved-to-cart" || action === "saved-to-wishlist" || action === "saved-remove") {
    void (async () => {
      const saved = read("saved-for-later", []);
      const entry = saved[Number(value)];
      if (!entry) return;
      /* FX1 (W12-01): the item used to be spliced out BEFORE the server
         call — a failed move (offline, 500, out of stock, or an
         already-saved 409) lost it from Saved for later AND the
         destination. Remove it only after the move succeeds. */
      if (action === "saved-to-cart") {
        if (!(await ensureLoggedIn())) return;
        const c = await loadCommerce();
        try { const resp = await c.store.addToCart(entry.product_id, entry.qty, entry.variant_id ?? undefined); syncLocalCart(resp); }
        catch (e) { notify(apiErrorMessage(e)); return; }
        notify(t("Moved back to cart", "কার্টে ফিরিয়ে নেওয়া হয়েছে"));
      } else if (action === "saved-to-wishlist") {
        const c = await loadCommerce();
        try { await c.store.addWishlist(entry.product_id); } catch (e) { notify(apiErrorMessage(e)); return; }
        notify(t("Moved to wishlist", "উইশলিস্টে নেওয়া হয়েছে"));
      }
      saved.splice(Number(value), 1);
      write("saved-for-later", saved);
      paint();
    })();
  } else if (action === "edit-variant") {
    void (async () => {
      const [pid, vid] = String(value).split("|");
      const line = allCartLines().find((l) => cartLineKey(l) === value);
      if (!line) return;
      try {
        const det = await fetchProductDetail(pid);
        const entry = det?.ok && det.item ? det.item : byId.get(pid);
        /* FX1 (W12-14): a deleted listing used to toast a raw engine
           TypeError from variantsFor(undefined) — say so plainly. */
        if (!entry) { notify(t("This product is no longer available.", "এই পণ্যটি আর উপলভ্য নয়।")); return; }
        /* PK-E (C-03): only real variants (with an id) can be switched
           to — generated fallback options have no id, so nothing could
           be sent to the server for them. */
        const variants = pdpVariantOptions(entry).filter((v) => v.id);
        if (!variants.length) { notify(t("This product has no other variants to switch to.", "এই পণ্যের অন্য কোনো ভ্যারিয়েন্ট নেই।")); return; }
        modal(
          t("Change variant", "ধরন বদলান"),
          `<form class="suite-form" data-form="edit-variant"><input type="hidden" name="product" value="${esc(pid)}"><input type="hidden" name="oldVariant" value="${esc(vid)}"><input type="hidden" name="qty" value="${line.qty}">${variants.map((v) => `<label class="ship-option-row"><input type="radio" name="variant" value="${esc(v.id)}" ${v.id === vid ? "checked" : ""}> <span>${esc(v.name)}${v.priceDelta ? ` · ${v.priceDelta > 0 ? "+" : ""}${cash(v.priceDelta)}` : ""}${v.stock != null ? t(` · ${v.stock} in stock`, ` · স্টকে ${bnDigits(v.stock)}টি আছে`) : ""}</span></label>`).join("")}<button class="solid">${t("Change variant", "ধরন বদলান")}</button></form>`,
        );
      } catch (e) { notify(apiErrorMessage(e)); }
    })();
  } else if (action === "reorder") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const detail = serverOrderDetails[value] ?? (serverOrderDetail?.id === value ? serverOrderDetail : null);
      if (!detail) { notify(t("Couldn't load this order — try again.", "এই অর্ডারটি লোড করা যায়নি — আবার চেষ্টা করুন।")); return; }
      const c = await loadCommerce();
      let added = 0, skipped = 0;
      for (const it of detail.items ?? []) {
        if (!it.product_id) { skipped++; continue; }
        try { await c.store.addToCart(it.product_id, it.qty, it.variant_id ?? undefined); added++; }
        catch { skipped++; }
      }
      notify(t(added ? `Reordered ${added} item${added === 1 ? "" : "s"}${skipped ? ` — ${skipped} couldn't be added (no longer available)` : ""}` : "Nothing could be reordered — the items are no longer available.", added ? `${bnDigits(added)}টি পণ্য আবার অর্ডার হয়েছে${skipped ? ` — ${bnDigits(skipped)}টি যোগ করা যায়নি (আর উপলভ্য নয়)` : ""}` : "কিছুই আবার অর্ডার করা যায়নি — পণ্যগুলো আর উপলভ্য নয়।"));
      if (added) location.href = url("cart");
    })();
  } else if (action === "switch-account" || action === "account-sign-out") {
    void (async () => {
      const api = await import("./api.js");
      if (typeof api.logout === "function") { await api.logout(); location.href = action === "account-sign-out" ? "/" : url("orders"); }
      else notify(t("Sign-out isn't available right now.", "এখন সাইন আউট করা যাচ্ছে না।"));
    })();
  } else if (action === "copy-order-number") {
    void (async () => {
      try {
        await navigator.clipboard.writeText(value);
        const label = control.querySelector(".oc-copy-text");
        if (label) { label.textContent = t("Copied", "কপি হয়েছে"); setTimeout(() => { if (label.isConnected) label.textContent = t("Copy", "কপি"); }, 2000); }
        notify(t("Order number copied", "অর্ডার নম্বর কপি হয়েছে"));
      } catch { notify(t("Copy this order number: " + value, "এই অর্ডার নম্বরটি কপি করুন: " + value)); }
    })();
  } else if (action === "copy-tracking") {
    void (async () => {
      try { await navigator.clipboard.writeText(value); notify(t("Tracking number copied", "ট্র্যাকিং নম্বর কপি হয়েছে")); }
      catch { notify(t("Copy this tracking number: " + value, "এই ট্র্যাকিং নম্বরটি কপি করুন: " + value)); }
    })();
  } else if (action === "invoice-download") {
    /* FE-2 (S5): printable HTML invoice from the backend's invoice
       JSON — replaces the fabricated .txt download. Print stylesheet
       keeps only the invoice on paper. */
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try {
        const inv = await c.store.getInvoice(value);
        const html = invoicePrintHTML(inv, value);
        const w = window.open("", "_blank");
        if (w) {
          w.document.write(html);
          w.document.close();
        } else {
          modal("Invoice " + (inv.order_number ?? value), `<div class="invoice-print">${html.replace(/^<!DOCTYPE html>[\s\S]*?<body>/, "").replace(/<\/body>[\s\S]*$/, "")}</div><p class="muted">Pop-ups are blocked in this browser — use your browser's Print command from this page.</p>`);
        }
        notify(t("Invoice opened for printing", "ছাপানোর জন্য ইনভয়েস খোলা হয়েছে"));
      } catch (e) { notify(apiErrorMessage(e)); }
    })();
  } else if (action === "download-orders-csv") {
    /* PK-F-A (#20): CSV from the REAL loaded orders only (current tab,
       current page) — built on this device, no server endpoint. */
    const orders = serverOrders ?? [];
    if (!orders.length) { notify(t("No orders loaded on this page to export.", "এই পৃষ্ঠায় রপ্তানি করার মতো কোনো অর্ডার নেই।")); return; }
    const blob = new Blob([ordersCsv(orders)], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `nook-orders-${p.get("tab") || "all"}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    notify(t(`Downloaded ${orders.length} order${orders.length === 1 ? "" : "s"} (CSV)`, `${bnDigits(orders.length)}টি অর্ডার ডাউনলোড হয়েছে (CSV)`));
  } else if (action === "evidence-add") {
    const rows = $("evidence-rows");
    if (!rows) return;
    const count = rows.querySelectorAll("input").length;
    if (count >= 10) { notify(t("Up to 10 evidence links.", "সর্বোচ্চ ১০টি প্রমাণের লিংক।")); return; }
    const row = document.createElement("span");
    row.className = "evidence-row";
    row.innerHTML = `<input type="url" name="evidence${count}" maxlength="500" placeholder="https://…"> <button type="button" class="quiet" data-do="evidence-remove" aria-label="${local("Remove this link")}">✕</button>`;
    rows.append(row);
  } else if (action === "evidence-remove") {
    control.closest(".evidence-row")?.remove();
  } else if (action === "clear-local-data") {
    /* PK-F-A (#8): confirm first. Lists exactly what goes — local
       data only; the server account is untouched and sign-in stays. */
    modal("Clear my data", `<p>${t("This removes the Nook data stored on <strong>this device only</strong> — language, notification choices, cart selection, recently viewed, followed stores and other local lists.", "এটি শুধু <strong>এই ডিভাইসে</strong> থাকা নুকের তথ্য মুছে দেয় — ভাষা, নোটিফিকেশন পছন্দ, কার্টের বাছাই, সম্প্রতি দেখা, ফলো করা দোকান ও অন্যান্য স্থানীয় তালিকা।")}</p><p class="muted">${t("Your server account (profile, addresses, orders, coins, coupons) is untouched, and you stay signed in. Deleting your account entirely is a separate request.", "আপনার সার্ভার অ্যাকাউন্ট (প্রোফাইল, ঠিকানা, অর্ডার, কয়েন, কুপন) অপরিবর্তিত থাকে, এবং আপনি সাইন ইনই থাকেন। অ্যাকাউন্ট পুরোপুরি মোছা আলাদা অনুরোধ।")}</p><div class="pdp-shortcuts">${button("Yes, clear data on this device", "clear-local-data-confirm", "", "solid")}${button("Cancel", "modal-close", "", "quiet")}</div>`);
  } else if (action === "clear-local-data-confirm") {
    for (const key of LOCAL_DATA_KEYS) { try { localStorage.removeItem(key); } catch {} }
    if (dialog.open) dialog.close();
    notify(t("Local data cleared — your server account is untouched.", "স্থানীয় ডেটা মুছে ফেলা হয়েছে — আপনার সার্ভার অ্যাকাউন্টে কোনো পরিবর্তন হয়নি।"));
    location.reload();
  } else if (action === "report-centre-soon") {
    /* Loop 6 (H3): plain user language — no internal tracking codes,
       no "placeholder". The report centre still doesn't exist, and
       the copy stays honest about that. */
    modal("Submit a Report", `<p class="muted">${t("Nook doesn't have a report centre yet, so there's nowhere to send a report right now. Reports aren't collected anywhere yet — this is still being built, so please check back later.", "Nook-এ এখনো রিপোর্ট কেন্দ্র নেই, তাই আপাতত রিপোর্ট পাঠানোর জায়গা নেই। রিপোর্ট এখনো কোথাও সংগ্রহ করা হয় না — এটি এখনো তৈরি হচ্ছে, তাই পরে আবার দেখুন।")}</p>`);
  } else if (action === "biz-verify") {
    modal("Verify identity", `<p class="muted">${t("Business identity verification isn't open in Nook yet. Business registration, verified-buyer benefits, bulk pricing tiers and tax exemption need backend support first (Phase 3).", "Nook-এ ব্যবসায়িক পরিচয় যাচাই এখনো চালু হয়নি। ব্যবসা নিবন্ধন, যাচাইকৃত ক্রেতার সুবিধা, বাল্ক মূল্যস্তর ও কর ছাড়ের জন্য আগে ব্যাকএন্ড সহায়তা দরকার (তৃতীয় পর্যায়)।")}</p>`);
  } else if (action === "biz-image-search") {
    modal("Search by image", `<p class="muted">${t("Image search isn't available in Nook yet — describe what you need in the search box instead.", "Nook-এ ছবি দিয়ে খোঁজ এখনো নেই — তার বদলে খোঁজের বাক্সে আপনার কী প্রয়োজন তা লিখুন।")}</p>`);
  } else if (action === "biz-radar-more") {
    radarExpanded = !radarExpanded;
    paint();
  } else if (action === "bulk-more") {
    /* Loop 2 W3: append the next 40 bulk products in place. */
    bulkShown += BULK_PAGE_SIZE;
    paintBulkGrid();
  } else if (action === "biz-service") {
    if (value === "rfq") { location.href = url("rfq"); return; }
    if (value === "tips") { location.href = url("trade"); return; }
    modal(
      /* Loop 25 F1: service modal title + body were hardcoded English. */
      local(value === "financial" ? "Financial services" : value === "analysis" ? "Item analysis" : "Dropshipping API"),
      value === "financial" ? `<p class="muted">${local("Financial services leads to an Auto-pay activation page — auto-pay activation isn't available in Nook yet.")}</p>` : value === "analysis" ? `<p class="muted">${local("Item analysis leads to the dropshipping enrollment gate — enrollment isn't open in Nook yet.")}</p>` : `<p class="muted">${local("Nook has no public Dropshipping API yet.")}</p>`,
    );
  } else if (action === "track") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const detail = serverOrderDetails[value] ?? (serverOrderDetail?.id === value ? serverOrderDetail : null);
      const order = (serverOrders ?? []).find((o) => o.id === value) ?? (serverOrderDetail?.id === value ? serverOrderDetail : null) ?? (serverPlacedOrders ?? []).find((o) => o.id === value);
      if (!detail || !order) { notify(t("Couldn't load this order — try again.", "এই অর্ডারটি লোড করা যায়নি — আবার চেষ্টা করুন।")); return; }
      let protectionNote = "";
      const c = await loadCommerce();
      if (typeof c.api === "function") {
        try {
          const prot = await c.api(`/api/v1/orders/${value}/protection`, { auth: true });
          protectionNote = prot?.note ? `<p class="muted">${esc(protectionNoteText(prot))}</p>` : "";
        } catch { /* protection stays hidden */ }
      }
      const steps = ["placed", "confirmed", "shipped", "delivered", "completed"];
      const labels = { placed: "Order placed", confirmed: "Confirmed", shipped: "Shipped", delivered: "Delivered", completed: "Completed" };
      /* Slice B2 (C-19/C-20): tracking lives on the order row
         (carrier + tracking_number, set by the seller when marking
         the order shipped) — trackingFromHistory() reads those
         fields first and only falls back to the old history note.
         The 17TRACK link is a plain outbound link, not an
         integration. */
      const track = trackingFromHistory(detail);
      const eta = orderEta(order);
      const trackHTML = track ? `<p>${local("Tracking number")}: <strong>${esc(track.number)}</strong>${track.courier ? ` · ${esc(track.courier)}` : ""}</p><div class="pdp-shortcuts"><button type="button" class="quiet" data-do="copy-tracking" data-value="${esc(track.number)}">${local("Copy tracking number")}</button><a class="quiet" href="https://www.17track.net/en/track?nums=${encodeURIComponent(track.number)}" target="_blank" rel="noopener">${t("Track on 17TRACK", "17TRACK-এ ট্র্যাক করুন")}</a></div>` : `<p class="muted">${local("No tracking number has been added for this order yet.")}</p>`;
      if (order.status === "cancelled") {
        modal(t(`Track ${order.order_number}`, `ট্র্যাক করুন ${order.order_number}`), `<p>${local("This order was cancelled.")}</p>`);
        return;
      }
      const current = Math.max(0, steps.indexOf(order.status));
      modal(
        t(`Track ${order.order_number}`, `ট্র্যাক করুন ${order.order_number}`),
        `${protectionNote}<p class="muted">${t(`Delivery: ${esc(shipMethodLabel(order.shipping_method))}${order.phone ? ` · Phone: ${esc(order.phone)}` : ""}`, `ডেলিভারি: ${esc(shipMethodLabel(order.shipping_method))}${order.phone ? ` · ফোন: ${esc(order.phone)}` : ""}`)}</p>${trackHTML}${orderEtaLine(order)}<ol class="timeline">${steps.map((step, i) => `<li class="${i < current ? "done" : i === current ? "current" : ""}">${i === current ? `<strong>${local(labels[step])}</strong><small>${local("Current status")}</small>` : local(labels[step])}</li>`).join("")}</ol>${detail.history?.length ? `<dl class="facts">${detail.history.map((h) => { const sl = orderStatusLabel(h.status); const nl = h.note ? historyNoteLabel(h.note) : ""; return `<div><dt>${esc(sl)}</dt><dd>${esc(fmtShortDate(h.at))}${String(h.at ?? "").length >= 16 ? " " + esc(t(String(h.at).slice(11, 16), bnDigits(String(h.at).slice(11, 16)))) : ""}${nl && nl !== sl ? " — " + esc(nl) : ""}</dd></div>`; }).join("")}</dl>` : ""}`,
      );
    })();
  } else if (action === "cancel-order") {
    /* L40 FE-2 (E3): native confirm dialog was hardcoded English in BN.
       In-app dialog (address-remove pattern): <dialog showModal>
       traps focus, Esc/backdrop/Cancel dismiss with 0 writes, focus
       starts on the safe Cancel button and returns on close. */
    dialog.classList.add("dialog-compact");
    modal(
      t("Cancel this order?", "এই অর্ডারটি বাতিল করবেন?"),
      `<p>${t("Cancel this order? This can't be undone.", "এই অর্ডারটি বাতিল করবেন? এটি আর ফেরানো যাবে না।")}</p><div class="pdp-shortcuts">${button(t("Yes, cancel order", "হ্যাঁ, অর্ডার বাতিল করুন"), "cancel-order-confirm", value, "solid")}${button("Cancel", "modal-close", "", "quiet")}</div>`,
    );
    dialog.querySelector('[data-do="modal-close"]')?.focus();
  } else if (action === "cancel-order-confirm") {
    if (dialog.open) dialog.close();
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try { await c.store.cancelOrder(value); notify(t("Order cancelled", "অর্ডার বাতিল হয়েছে")); }
      catch (e) { notify(apiErrorStatus(e) === 409 ? t("This order can no longer be cancelled.", "এই অর্ডারটি আর বাতিল করা যাবে না।") : apiErrorMessage(e)); return; }
      paint();
    })();
  } else if (action === "delete-order") {
    /* FE-1: buyer soft-delete — DELETE /orders/:id hides the order
       from every list; it reappears only under the Deleted orders tab
       (?deleted=true). Deleting does not cancel, refund or restore
       stock — that is the cancel path's job. */
    dialog.classList.add("dialog-compact");
    modal(
      t("Delete this order?", "এই অর্ডারটি মুছবেন?"),
      `<p>${t("Delete this order? It will move to Deleted orders.", "এই অর্ডারটি মুছবেন? এটি মুছে ফেলা অর্ডারে চলে যাবে।")}</p><div class="pdp-shortcuts">${button(t("Yes, delete order", "হ্যাঁ, অর্ডার মুছুন"), "delete-order-confirm", value, "solid")}${button("Cancel", "modal-close", "", "quiet")}</div>`,
    );
    dialog.querySelector('[data-do="modal-close"]')?.focus();
  } else if (action === "delete-order-confirm") {
    if (dialog.open) dialog.close();
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try { await c.store.deleteOrder(value); notify(t("Order deleted", "অর্ডার মুছে ফেলা হয়েছে")); }
      catch (e) { notify(apiErrorStatus(e) === 409 ? t("This order is already deleted.", "এই অর্ডারটি ইতিমধ্যে মুছে ফেলা হয়েছে।") : apiErrorMessage(e)); return; }
      paint();
    })();
  } else if (action === "confirm-receipt") {
    /* Slice B2: POST /orders/:id/confirm-receipt — buyer only, own
       order, from shipped/delivered → completed; grants the +5
       delivery coins once per order (whichever pays first: seller
       marking delivered, or this). Anything else → 409. */
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try {
        await c.store.confirmReceipt(value);
        notify(t("Receipt confirmed — order completed (+5 coins for delivery, once per order)", "প্রাপ্তি নিশ্চিত — অর্ডার সম্পন্ন (+৫ কয়েন ডেলিভারির জন্য, প্রতি অর্ডারে একবার)"));
      } catch (e) {
        notify(apiErrorStatus(e) === 409 ? t("This order can't be confirmed received yet.", "এই অর্ডারের প্রাপ্তি এখনো নিশ্চিত করা যাবে না।") : apiErrorMessage(e));
        return;
      }
      paint();
    })();
  } else if (action === "dispute-escalate") {
    /* ESC slice: escalating is one-way (no more replies after it), so
       it asks first instead of firing from the list button. */
    const d = (serverDisputes ?? []).find((x) => x.id === value);
    const order = (serverOrders ?? []).find((o) => o.id === d?.order_id);
    modal(local("Escalate to Nook mediation?"), `<p>${t(`Send this dispute about order <strong>${esc(order?.order_number ?? d?.order_id ?? value)}</strong> to Nook mediation now?`, `এই অর্ডারের বিরোধটি <strong>${esc(order?.order_number ?? d?.order_id ?? value)}</strong> এখনই Nook মধ্যস্থতায় পাঠাবেন?`)}</p><p class="muted">${t("No money moves now. Nook will review the dispute and decide — and you won't be able to reply to the seller any more. You can still accept a pending counter-offer afterwards.", "এখন কোনো টাকা যাবে না। Nook বিরোধটি পর্যালোচনা করে সিদ্ধান্ত নেবে — এরপর আপনি আর বিক্রেতাকে উত্তর দিতে পারবেন না। তবে মুলতুবি পাল্টা প্রস্তাব থাকলে তা গ্রহণ করতে পারবেন।")}</p><div class="pdp-shortcuts">${button(t("Yes, escalate now", "হ্যাঁ, এখনই পাঠান"), "dispute-escalate-confirm", value, "solid")}${button("Cancel", "modal-close", "", "quiet")}</div>`);
  } else if (action === "dispute-escalate-confirm") {
    /* FE-2: POST /disputes/:id/escalate — buyer sends an open dispute
       to mediation (open/waiting_seller -> escalated; no money moves). */
    if (dialog.open) dialog.close();
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try {
        if (typeof c.api !== "function") throw new Error("API unavailable");
        await c.api(`/api/v1/disputes/${encodeURIComponent(value)}/escalate`, { method: "POST", auth: true, body: {} });
        await loadDisputes(c.store, { force: true });
        notify(local("Dispute escalated to Nook mediation."));
      } catch (e) { notify(apiErrorMessage(e)); return; }
      paint();
    })();
  } else if (action === "dispute-counter-accept") {
    /* ESC slice: accepting resolves the dispute with that refund, so it
       asks first and shows the amount. */
    const d = (serverDisputes ?? []).find((x) => x.id === value);
    modal(local("Accept this counter-offer?"), `<p>${t(`Accept the seller's partial refund of <strong>${cash(d?.counter_offer_amount ?? 0)}</strong>?`, `বিক্রেতার আংশিক রিফান্ড <strong>${cash(d?.counter_offer_amount ?? 0)}</strong> গ্রহণ করবেন?`)}</p><p class="muted">${t("This resolves the dispute with that refund — the full-refund claim ends. Refunds typically take 3–10 working days to reach the original payment method.", "এই রিফান্ড দিয়ে বিরোধটি মীমাংসা হবে — সম্পূর্ণ রিফান্ডের দাবি শেষ হবে। রিফান্ড আসল পেমেন্ট পদ্ধতিতে পৌঁছাতে সাধারণত ৩–১০ কর্মদিবস লাগে।")}</p><div class="pdp-shortcuts">${button(t("Yes, accept " + cash(d?.counter_offer_amount ?? 0), "হ্যাঁ, গ্রহণ করুন " + cash(d?.counter_offer_amount ?? 0)), "dispute-counter-accept-confirm", value, "solid")}${button("Cancel", "modal-close", "", "quiet")}</div>`);
  } else if (action === "dispute-counter-accept-confirm" || action === "dispute-counter-reject") {
    /* FE-2: buyer accepts/rejects the seller's pending counter-offer. */
    if (dialog.open) dialog.close();
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      const verb = action === "dispute-counter-accept-confirm" ? "accept" : "reject";
      try {
        if (typeof c.api !== "function") throw new Error("API unavailable");
        await c.api(`/api/v1/disputes/${encodeURIComponent(value)}/counter-offer/${verb}`, { method: "POST", auth: true, body: {} });
        await loadDisputes(c.store, { force: true });
        notify(verb === "accept" ? local("Counter-offer accepted — dispute resolved with that refund.") : local("Counter-offer rejected — the dispute stays open."));
      } catch (e) { notify(apiErrorMessage(e)); return; }
      paint();
    })();
  } else if (action === "delete-account") {
    /* FE-2: DELETE /api/v1/auth/account requires the current password
       in the body, so the confirm step is a password form.
       Council L2 (S-FE-2): the shared dialog is a full-height side
       panel — a two-field confirm in it leaves ~460px of void below
       Cancel. dialog-compact sizes this one to its content. */
    dialog.classList.add("dialog-compact");
    /* Council L4 (S-FE-2): dialog was fully English in BN — title
       already routes through local() in modal(); the body is raw HTML,
       so each piece is localised here (body sentence via t() — it
       carries <strong>, per the L15 W1 convention). */
    modal("Delete my account?", `<p>${t("This <strong>permanently deletes your Nook account</strong> — profile, addresses, coins, coupons and saved data. This cannot be undone.", "এটি আপনার Nook অ্যাকাউন্ট <strong>স্থায়ীভাবে মুছে ফেলবে</strong> — প্রোফাইল, ঠিকানা, কয়েন, কুপন এবং সংরক্ষিত তথ্য। এটি আর ফেরানো যাবে না।")}</p><form class="suite-form" data-form="delete-account-confirm" novalidate><label>${local("Current password (to confirm)")}<input name="password" type="password" maxlength="128" autocomplete="current-password"></label>${accountOtpFieldsHtml("")}<p class="field-error" data-form-error hidden></p><button class="solid">${local("Yes, delete my account")}</button> ${button("Cancel", "modal-close", "", "quiet")}</form>`);
  } else if (action === "invoice") {
    void (async () => {
      if (!(await ensureLoggedIn())) return;
      const c = await loadCommerce();
      try {
        const inv = await c.store.getInvoice(value);
        modal(t(`Invoice ${inv.order_number ?? value}`, `ইনভয়েস ${inv.order_number ?? value}`),
          `<p class="muted">${local("Printable invoice — use “Print invoice” below for a print-friendly copy.")}</p><dl class="facts"><div><dt>${local("Order")}</dt><dd>${esc(inv.order_number ?? "")}</dd></div><div><dt>${local("Status")}</dt><dd>${esc(orderStatusLabel(inv.status))}${inv.cancelled ? t(" (cancelled — not payable)", " (বাতিল — পরিশোধযোগ্য নয়)") : ""}</dd></div><div><dt>${t("Placed", "অর্ডারের তারিখ")}</dt><dd>${esc(String(inv.placed_at ?? "").slice(0, 10))}</dd></div><div><dt>${local("Subtotal")}</dt><dd>${cash(inv.subtotal ?? 0)}</dd></div><div><dt>${local("Discounts")}</dt><dd>${(inv.discounts ?? []).map((d) => esc(d.code) + (d.amount != null ? " −" + cash(d.amount) : "")).join(", ") || "—"}</dd></div><div><dt>${t(`Shipping (${esc(shipMethodLabel(inv.shipping_method))})`, `শিপিং (${esc(shipMethodLabel(inv.shipping_method))})`)}</dt><dd>${cash(inv.shipping_fee ?? 0)}</dd></div><div><dt>${local("Tax (VAT)")}</dt><dd>${cash(inv.tax ?? 0)}${t(" — no VAT is collected on Nook yet", " — নুকে এখনো কোনো ভ্যাট নেওয়া হয় না")}</dd></div><div><dt>${local("Coins discount")}</dt><dd>${inv.coins_discount ? "−" + cash(inv.coins_discount) : cash(0)}</dd></div>${(inv.refund_total ?? 0) > 0 ? `<div><dt>${local("Refund")}</dt><dd>−${cash(inv.refund_total)}</dd></div><div><dt>${local("Total after refund")}</dt><dd>${cash(Math.max(0, (inv.total ?? 0) - inv.refund_total))}</dd></div>` : ""}<div><dt>${local("Total")}</dt><dd>${cash(inv.total ?? 0)}</dd></div><div><dt>${local("Payment")}</dt><dd>${esc(paymentMethodLabel(inv.payment_method))}</dd></div></dl>${(inv.items ?? []).map((it) => `<p>${esc(it.name)} ${t(`× ${it.qty}`, `× ${bnDigits(it.qty)}`)} — ${cash(it.line_total)}</p>`).join("")}<div class="pdp-shortcuts">${button("Print invoice", "invoice-download", value, "solid")}</div>`);
      } catch (e) { notify(apiErrorMessage(e)); }
    })();
  } else if (action === "notif-open") {
    /* L12 P1: mirror seller-notification-read — mark this notification
       read with keepalive so the navigation the link triggers natively
       doesn't abort the POST. No preventDefault: the link navigates. */
    void (async () => {
      const c = await loadCommerce();
      try { await c.api(`/api/v1/notifications/${encodeURIComponent(value)}/read${storeLanguage() === "bn" ? "?lang=bn" : ""}`, { method: "POST", auth: true, body: {}, keepalive: true }); markNotifReadLocal(value); } catch { /* navigation wins; read state refreshes on next load */ }
    })();
  } else if (action === "notif-read") {
    void (async () => {
      const c = await loadCommerce();
      try { await c.store.markNotificationRead(value); } catch (e) { notify(apiErrorMessage(e)); return; }
      markNotifReadLocal(value);
      paint();
    })();
  } else if (action === "notif-read-all") {
    void (async () => {
      const c = await loadCommerce();
      try { await c.store.markAllNotificationsRead(); } catch (e) { notify(apiErrorMessage(e)); return; }
      markNotifReadLocal(null);
      paint();
    })();
  } else if (action === "notif-more") {
    /* Council L6 (S-FE-2, E3-P2-2): load the next 100-row page.
       Council L10 FE-2 (P3-4): prefetch appends only that page. */
    notifPage += 1;
    paint();
  } else if (action === "helpful") {
    /* L40 FE-2 (E2): disable synchronously + dedupe by review id, so
       a double-click is exactly 1 POST. */
    if (helpfulInFlight.has(value) || helpfulVoted.has(value)) return;
    helpfulInFlight.add(value);
    if (control?.isConnected) control.disabled = true;
    void (async () => {
      try {
        if (!(await ensureLoggedIn())) return;
        const c = await loadCommerce();
        if (typeof c.api !== "function") { notify(t("Helpful votes aren't available yet.", "সহায়ক ভোট এখনো উপলভ্য নয়।")); return; }
        await c.api(`/api/v1/reviews/${value}/helpful`, { method: "POST", auth: true, body: {} });
        helpfulVoted.add(value);
        notify(t("Thanks for your feedback", "আপনার মতামতের জন্য ধন্যবাদ"));
        await loadProductServerData(item.id);
        selectTab("reviews");
      } catch (e) {
        if (apiErrorStatus(e) === 409) helpfulVoted.add(value);
        notify(apiErrorStatus(e) === 409 ? t("You already voted this helpful", "আপনি ইতিমধ্যে এটিকে সহায়ক ভোট দিয়েছেন") : apiErrorMessage(e));
        if (control?.isConnected && !helpfulVoted.has(value)) control.disabled = false;
        if (control?.isConnected && helpfulVoted.has(value)) control.setAttribute("aria-pressed", "true");
      } finally {
        helpfulInFlight.delete(value);
      }
    })();
  } else if (action === "hist-filter") {
    reviewFilter = value;
    selectTab("reviews");
  } else if (action === "ship-option") {
    shipOption = value;
    write("ship-option", value);
    document.querySelectorAll(".ship-option").forEach((x) => x.classList.toggle("selected", x === control));
    const feeLine = $("pdp-ship-fee");
    if (feeLine && item) {
      /* L8-J1: the picked fee follows the live line subtotal, and the
         threshold note stays when the fee is paid. */
      const picked = shipOptionsFor(deliveryCity(), item, pdpUnitPrice(item, amount) * amount).find((o) => o.id === value);
      feeLine.textContent = t(`Shipping ${picked && picked.fee ? "from " + cash(picked.fee) : "Free"} · Get it by ${picked?.range ?? deliveryRange(deliveryCity()).label}${picked && picked.fee ? ` · Free shipping per store on store orders of ${cash(FREE_SHIP_THRESHOLD)} or more` : ""}`, `ডেলিভারি ${picked && picked.fee ? cash(picked.fee) + " থেকে" : "বিনামূল্যে"} · ${bnDateLabel(picked?.range ?? deliveryRange(deliveryCity()).label)} এর মধ্যে পাবেন${picked && picked.fee ? ` · প্রতি দোকানে ${cash(FREE_SHIP_THRESHOLD)} বা তার বেশি অর্ডারে বিনামূল্যে ডেলিভারি` : ""}`);
    }
  } else if (sellerMod?.sellerEvent(action, value, { modal, notify, paint })) return;
  else if (action.startsWith("seller-")) { void loadSeller().then((m) => m.sellerEvent(action, value, { modal, notify, paint })).catch(() => notify("Couldn't load. Please try again.")); return; }
  else showForm(action, value);
});

/* PK-D hover behaviours (no click needed):
   - P-02 (judgement call): resting on a PDP thumb swaps the main
     image, like a click. No magnifier on hover — confirmed live.
   - Similar items stage 1: hovering the button shows the dark flyout
     (2 items + "Similar items ›"); leaving hides it. */
document.addEventListener("mouseover", (event) => {
  const thumb = event.target.closest?.(".pdp-thumb[data-value]");
  if (thumb && thumb.dataset.value !== "video" && item) {
    const idx = Number(thumb.dataset.value);
    if (Number.isFinite(idx) && idx !== galleryIndex) {
      /* Council L14 FE-2 (E2 P3): hover had the same counter/dot
         desync as thumb click — sync all of it, not just thumbs. */
      galleryIndex = idx;
      markPdpGalleryPicked();
      syncPdpGallery({ scrollStrip: true });
    }
  }
  const simBtn = event.target.closest?.('[data-do="similar-items"]');
  if (simBtn && !simBtn.closest(".similar-flyout")) {
    clearTimeout(flyoutHideTimer);
    void showSimilarFlyout(simBtn, simBtn.dataset.value);
  }
});
document.addEventListener("mouseout", (event) => {
  const simBtn = event.target.closest?.('[data-do="similar-items"]');
  if (simBtn && !event.relatedTarget?.closest?.(".similar-flyout"))
    hideSimilarFlyout();
});

/* PK-H (#15): swiping the mobile PDP gallery updates the counter,
   dots and gallery index. Scroll events don't bubble, so the scroll
   listener runs in the capture phase. pointerdown records the strip
   position so a slide tap can tell a tap from a swipe. */
let pdpSwipeStartLeft = 0;
document.addEventListener("pointerdown", (event) => {
  const strip = event.target.closest?.("#pdp-swipe");
  if (strip) {
    pdpSwipeStartLeft = strip.scrollLeft;
    /* L12 FE-2: the user grabbed the strip — their swipe wins over
       any in-flight programmatic dot scroll. */
    pdpGalleryScrollTarget = null;
  }
});
document.addEventListener(
  "scroll",
  (event) => {
    const strip = event.target;
    if (!strip || strip.id !== "pdp-swipe" || !item) return;
    const idx = Math.round(strip.scrollLeft / Math.max(1, strip.clientWidth));
    /* L12 FE-2: ignore intermediate slides during a dot scroll. */
    if (pdpGalleryScrollTarget !== null) {
      if (idx === pdpGalleryScrollTarget || Date.now() > pdpGalleryScrollTargetUntil)
        pdpGalleryScrollTarget = null;
      else return;
    }
    if (
      idx !== galleryIndex &&
      idx >= 0 &&
      idx < pdpGalleryImages(item).length
    ) {
      galleryIndex = idx;
      markPdpGalleryPicked();
      syncPdpGallery();
    }
  },
  true,
);

const catDirRefresh = () => {
  const host = $("departments"); if (!host) return;
  host.innerHTML = catDirectoryHTML();
  const count = $("directory-count");
  if (count) count.textContent = departmentsLabel(host.querySelectorAll(".department-card").length);
  document.querySelectorAll("[data-catdir-group]").forEach((b) => {
    const on = b.dataset.catdirGroup === catDirGroup;
    b.classList.toggle("active", on); b.setAttribute("aria-pressed", String(on));
  });
  const clear = document.querySelector("[data-catdir-clear]");
  if (clear) clear.hidden = !catDirQuery;
};
document.addEventListener("input", (event) => {
  if (event.target.id === "department-search") {
    catDirQuery = event.target.value;
    catDirRefresh();
  }
});
document.addEventListener("click", (event) => {
  const tab = event.target.closest?.("[data-catdir-group]");
  if (tab) { catDirGroup = tab.dataset.catdirGroup; catDirRefresh(); return; }
  if (event.target.closest?.("[data-catdir-clear]")) {
    catDirQuery = "";
    const input = $("department-search"); if (input) { input.value = ""; input.focus(); }
    catDirRefresh(); return;
  }
  if (event.target.closest?.("[data-catdir-reset]")) {
    catDirQuery = ""; catDirGroup = "all"; catDirWholesale = false;
    const input = $("department-search"); if (input) input.value = "";
    const box = $("catdir-wholesale"); if (box) box.checked = false;
    catDirRefresh();
  }
});
document.addEventListener("change", (event) => {
  if (event.target.id === "catdir-wholesale") {
    catDirWholesale = event.target.checked;
    catDirRefresh();
  }
});
document.addEventListener("change", (event) => {
  const target = event.target;
  if (target.id === "purchase-qty") updateAmount(target);
  if (target.id === "qv-qty-input") {
    /* FX1 (W12-06): a typed quantity used to be ignored — the stepper
       re-render discarded it and Add used qv.qty (1). Read the typed
       value into qv.qty, clamped to the available stock. No re-render:
       rebuilding the modal would steal focus from the input. */
    if (qv) {
      const stock = qv.variant?.stock ?? stockFor(qv.entry);
      const cap = stock == null ? 99 : Math.max(1, stock);
      const typed = Math.trunc(Number(target.value)) || 1;
      qv.qty = Math.max(1, Math.min(cap, typed));
      target.value = String(qv.qty);
    }
  }
  if (target.id === "review-filter") {
    reviewFilter = target.value;
    $("review-list").innerHTML = reviewList();
  }
  if (target.id === "review-sort") {
    reviewSort = target.value;
    if (reviewSort !== "helpful") reviewPage = 1;
    void refreshReviewList();
  }
  if (target.id === "bulk-filter") {
    /* Loop 2 W3: a new filter restarts the bulk grid at the first chunk. */
    bulkShown = BULK_PAGE_SIZE;
    paintBulkGrid();
  }
  if (target.dataset.cartQty) {
    const id = target.dataset.cartQty;
    /* Council L5 (S-FE-2, E2-P3): a typed qty clamps at 1 like the
       stepper — typing 0 must not silently delete the line; removal
       is only via the explicit Remove action. */
    const qty = Math.max(1, Math.trunc(Number(target.value)) || 1);
    target.value = String(qty);
    void (async () => {
      if (!(await ensureLoggedIn())) { paint(); return; }
      const c = await loadCommerce();
      /* Serialised per line (L4-A P2): a typed qty must not overtake
         an in-flight stepper write for the same line. */
      await queueCartOp(id + "|" + (target.dataset.cartVariant || ""), async () => {
        try {
          /* PK-E (C-02): the qty input carries the line's variant id, so
             changing one variant's qty never touches its siblings. */
          const resp = await c.store.setCartQty(id, qty, target.dataset.cartVariant || undefined);
          syncLocalCart(resp);
          if (resp?.notice) notify(localizeCartNotice(resp.notice));
        } catch (e) { notify(apiErrorMessage(e)); }
      });
      paint();
    })();
  }
  /* PK-E (C-01/C-02): cart selection checkboxes — per-item, per-store,
     and Select All. Selection is local until checkout, when the
     unselected lines are held aside. */
  if (target.hasAttribute("data-cart-select")) {
    const key = target.getAttribute("data-cart-select");
    if (target.checked) cartSelection.add(key); else cartSelection.delete(key);
    writeCartSelection();
    paint();
  }
  if (target.hasAttribute("data-cart-select-all")) {
    const keys = allCartLines().map(cartLineKey);
    cartSelection = target.checked ? new Set(keys) : new Set();
    writeCartSelection();
    paint();
  }
  if (target.hasAttribute("data-cart-select-store")) {
    const storeId = target.getAttribute("data-cart-select-store");
    const keys = cartLineKeysForStore(storeId);
    if (target.checked) for (const k of keys) cartSelection.add(k);
    else for (const k of keys) cartSelection.delete(k);
    writeCartSelection();
    paint();
  }
  /* PK-E (X-10): the dispute modal shows the return fields (items +
     return method) only for Return & Refund claims. */
  if (target.name === "claimType") {
    const fields = $("dispute-return-fields");
    if (fields) fields.hidden = target.value !== "return";
  }
  if (target.id === "checkout-address") {
    fillCheckoutAddress();
    void refreshCheckoutTotal();
  }
  /* L41 FE-2 (E2): State/City auto-correct with a localized note —
     picking Chattogram state moves a Dhaka city to Chattogram
     (divisions with no named delivery city use Other district);
     picking a named city pins its division. Submit validation
     above is the backstop for programmatic/saved pairs. */
  if ((target.name === "state" || target.name === "city") && target.closest('form[data-form="checkout"],form[data-form="checkout-address"],form[data-form="address"]')) {
    const form = target.closest("form");
    const stateSel = form.querySelector('[name="state"]');
    const citySel = form.querySelector('[name="city"]');
    if (stateSel && citySel && stateCityIncoherent(stateSel.value, citySel.value)) {
      if (target.name === "state") {
        citySel.value = deliveryCities.includes(stateSel.value) ? stateSel.value : "Other district";
        notify(t(`City changed to ${local(citySel.value)} to match ${local(stateSel.value)} division.`, `${local(stateSel.value)} বিভাগের সঙ্গে মিলিয়ে শহর ${local(citySel.value)} করা হয়েছে।`));
      } else {
        stateSel.value = CITY_DIVISION[citySel.value];
        notify(t(`State/province changed to ${local(stateSel.value)} to match ${local(citySel.value)} city.`, `${local(citySel.value)} শহরের সঙ্গে মিলিয়ে রাজ্য/প্রদেশ ${local(stateSel.value)} করা হয়েছে।`));
      }
    }
  }
  if (target.id === "checkout-city") refreshCheckoutTotal();
  if (target.id === "checkout-state") refreshCheckoutTotal();
  if (target.id === "use-coins") {
    useCoins = target.checked;
    write("use-coins", useCoins);
    refreshCheckoutTotal();
    updateCoinsMinNote();
  }
  if (target.name === "ship-option") {
    shipOption = target.value;
    write("ship-option", shipOption);
    refreshCheckoutTotal();
  }
  /* PK-C: the #dept-sort select and the #search-sort-form are gone —
     sort is a 3-control link toolbar now (sortToolbar), so these
     branches are removed, not left dead. */
});
/* Loop 17 S2 (P3): "Use my coins" is silent when the balance is under
   the 100-coin step — the backend returns a ৳0 coins discount by
   design (pricing.rs COINS_PER_STEP), so the tick looks dead. Show an
   honest inline note under the checkbox instead; the discount stays
   ৳0 and the total is unchanged. Called synchronously on toggle (so
   the note appears at once, not after the preview fetch), at the end
   of refreshCheckoutTotal(), and from paint() after the checkout form
   renders (covers a persisted tick on load — refreshCheckoutTotal is
   not called after the initial checkout render).
   serverCoins must be loaded — a null balance hides the note rather
   than claiming 0 coins. */
function updateCoinsMinNote() {
  const box = $("use-coins");
  if (!box) return;
  const balance = serverCoins?.balance;
  const show = useCoins && balance != null && balance < 100;
  let note = $("coins-min-note");
  if (!show) {
    if (note) note.remove();
    return;
  }
  if (!note) {
    note = document.createElement("p");
    note.id = "coins-min-note";
    note.className = "muted";
    note.setAttribute("role", "status");
    (box.closest("label") ?? box).after(note);
  }
  note.innerHTML = `<small>${esc(t(`You need at least 100 coins to use them at checkout — you have ${balance}.`, `চেকআউটে কয়েন ব্যবহার করতে কমপক্ষে ১০০ কয়েন লাগবে — আপনার ${bnDigits(balance)}টি কয়েন আছে।`))}</small>`;
}
async function refreshCheckoutTotal() {
  const form = main.querySelector('[data-form="checkout"]');
  if (!$("checkout-total") || !form) return;
  await fetchCheckoutPreviews();
  const preview = currentPreview();
  const placeBtn0 = form.querySelector("button.solid");
  if (!preview) {
    /* L34 FE-2 (E2 P2): preview failed — Place order stays disabled,
       every priced row reads unknown (…), banner + retry show. */
    if (placeBtn0) placeBtn0.disabled = true;
    for (const id of ["checkout-subtotal", "checkout-shipping", "checkout-discount", "checkout-tax", "checkout-coins", "checkout-total"])
      if ($(id)) $(id).textContent = "…";
    if ($("checkout-shipping-by-store")) $("checkout-shipping-by-store").innerHTML = "";
    const box = $("checkout-preview-error");
    if (box && !box.querySelector('[role="alert"]'))
      box.innerHTML = `<p class="demo-note" role="alert">${t("Couldn't load the price breakdown — the total is unknown, so ordering is paused. Check your connection and try again.", "মূল্যের বিবরণ লোড করা যায়নি — মোট অজানা, তাই অর্ডার বন্ধ আছে। সংযোগ দেখে আবার চেষ্টা করুন।")}</p><div class="pdp-shortcuts">${button("Try again", "preview-retry", "", "solid")}</div>`;
    setCouponStatus(t("Couldn't load the price breakdown.", "মূল্যের বিবরণ লোড করা যায়নি।"), true);
    if ($("applied-coupons")) $("applied-coupons").innerHTML = appliedCouponsHTML();
    return;
  }
  const errBox = $("checkout-preview-error");
  if (errBox && errBox.innerHTML) {
    /* Reserve the banner height so recovery does not shift layout. */
    errBox.style.minHeight = errBox.offsetHeight + "px";
    errBox.setAttribute("aria-hidden", "true");
    errBox.innerHTML = "";
  }
  if ($("checkout-subtotal")) $("checkout-subtotal").innerHTML = money(preview.subtotal ?? 0);
  if ($("checkout-tax")) $("checkout-tax").textContent = cash(0);
  $("checkout-shipping").textContent = cash(preview.shipping_fee);
  if ($("checkout-shipping-by-store")) $("checkout-shipping-by-store").innerHTML = shippingByStoreHTML(preview);
  $("checkout-discount").textContent = preview.discount_total
    ? "−" + cash(preview.discount_total)
    : cash(0);
  if ($("checkout-coins")) $("checkout-coins").textContent = preview.coins_discount ? "−" + cash(preview.coins_discount) : cash(0);
  $("checkout-total").textContent = cash(preview.total);
  const placeBtn = form.querySelector("button.solid");
  if (placeBtn) placeBtn.disabled = preview.placeable === false || navigator.onLine === false;
  if ($("checkout-placeable")) $("checkout-placeable").textContent = preview.placeable === false && preview.placeable_reason ? friendlyErrorText(preview.placeable_reason) : "";
  if ($("applied-coupons")) $("applied-coupons").innerHTML = appliedCouponsHTML();
  /* Loop 15 Q2 (P3): repaint the coupon-origin note from current state
     — removing a coupon clears it instead of leaving the stale
     "applied automatically" claim. */
  syncCouponOriginNoteEl();
  /* The ship-option radio labels come from the per-method previews, so
     the fee shown is always the fee the server would charge. */
  const fieldset = $("ship-options-field");
  if (fieldset) fieldset.innerHTML = `<legend>${local("Delivery options")}</legend>${["standard", "express", "economy"].map((id) => {
    const fee = previewShippingFee(preview, id);
    const base = shipOptionsFor($("checkout-city").value, null).find((o) => o.id === id);
    return `<label class="ship-option-row"><input type="radio" name="ship-option" value="${id}" ${id === shipOption ? "checked" : ""}> <span><strong>${local(base?.name ?? id)}</strong> — ${fee == null ? "…" : fee ? cash(fee) : local("Free")} · ${bnEta(base?.eta ?? "")} · ${t(`Get it by ${base?.range ?? ""}`, `${bnDateLabel(base?.range ?? "")} এর মধ্যে পাবেন`)}</span></label>`;
  }).join("")}`;
  recordCheckoutPreview(Object.entries(cart), preview.total);
  updateCoinsMinNote();
}

/* Council L33 FE-2 (E2 P3): checkout + checkout-address forms are
   novalidate (like profile, L32) — the native required/pattern
   bubble followed the browser UI language, so BN users on an EN
   browser got "Please fill out this field." Validate here, in
   page language: every invalid field gets a localized role=alert
   under it + aria-invalid, focus goes to the first, typing clears
   that field's error, and no address/order POST fires. */
function validateCheckoutFields(form, value, { accountAddress = false } = {}) {
  /* L38 FE-2 (F2-3): account address form shares this validator —
     label required, phone optional-but-valid, spaces-only
     recipient/street/label trim to empty and are blocked here
     (never sent trimmed-empty to the API). */
  const phone = String(value.phone || "").trim();
  const checks = [
    ...(accountAddress ? [["label", String(value.label || "").trim() ? "" : t("Enter a label, e.g. Home.", "একটি লেবেল লিখুন, যেমন বাড়ি।")]] : []),
    ["recipient", String(value.recipient || "").trim() ? "" : t("Enter the contact name.", "যোগাযোগের নাম লিখুন।")],
    ["phone", (accountAddress && !phone) || /^01[3-9][0-9]{8}$/.test(phone) ? "" : t("Enter a Bangladeshi mobile number, e.g. 01712345678 — do not use the +880 form.", "বাংলাদেশি মোবাইল নম্বর লিখুন, যেমন ০১৭১২৩৪৫৬৭৮ — +৮৮০ ফর্মটি ব্যবহার করবেন না।")],
    ["address", String(value.address || "").trim() ? "" : t("Enter the street address.", "রাস্তার ঠিকানা লিখুন।")],
    ["state", !String(value.state || "").trim()
      ? t("Choose the state/province.", "রাজ্য/প্রদেশ বাছুন।")
      : stateCityIncoherent(String(value.state).trim(), String(value.city || "").trim())
        ? t(`${local(String(value.city).trim())} city is not in ${local(String(value.state).trim())} division — choose a matching city or state/province.`, `${local(String(value.city).trim())} শহর ${local(String(value.state).trim())} বিভাগে নয় — মিলিয়ে শহর বা রাজ্য/প্রদেশ বাছুন।`)
        : ""],
    ["zip", /^[A-Za-z0-9 -]{3,20}$/.test(String(value.zip || "").trim()) ? "" : t("Enter a ZIP/postal code of 3–20 letters, digits, spaces or hyphens, e.g. 1212.", "৩–২০টি অক্ষর, সংখ্যা, স্পেস বা হাইফেনের জিপ/পোস্টাল কোড লিখুন, যেমন ১২১২।")],
  ];
  let firstBad = null;
  for (const [name, message] of checks) {
    const input = form.querySelector(`[name="${name}"]`);
    const errorEl = form.querySelector(`[data-checkout-error="${name}"]`);
    if (!message) {
      input?.removeAttribute("aria-invalid");
      if (errorEl) { errorEl.hidden = true; errorEl.removeAttribute("role"); errorEl.textContent = ""; }
      continue;
    }
    if (errorEl) { errorEl.textContent = message; errorEl.setAttribute("role", "alert"); errorEl.hidden = false; }
    else if (input) {
      /* L38 FE-2: account forms carry no pre-rendered slots —
         insert the localized alert right after the field label. */
      const slot = document.createElement("p");
      slot.className = "field-error"; slot.dataset.checkoutError = name;
      slot.textContent = message; slot.setAttribute("role", "alert");
      (input.closest("label") ?? input).after(slot);
      input.addEventListener("input", () => slot.remove(), { once: true });
    }
    else notify(message);
    if (input) {
      input.setAttribute("aria-invalid", "true");
      input.addEventListener("input", () => {
        input.removeAttribute("aria-invalid");
        if (errorEl) { errorEl.hidden = true; errorEl.removeAttribute("role"); errorEl.textContent = ""; }
      }, { once: true });
      firstBad ??= input;
    }
  }
  firstBad?.focus();
  return !firstBad;
}

/* L39 FE-2 (F2-5): novalidate forms validate here — localized
   inline role=alert under the field, aria-invalid, focus; typing
   clears it. Native bubbles followed the browser UI language. */
function showInlineFormError(form, message, fieldName) {
  const errorEl = form.querySelector("[data-form-error]");
  if (errorEl) { errorEl.textContent = message; errorEl.setAttribute("role", "alert"); errorEl.hidden = false; }
  else notify(message);
  const input = fieldName ? form.querySelector(`[name="${fieldName}"]`) : null;
  if (input) {
    input.setAttribute("aria-invalid", "true");
    input.addEventListener("input", () => {
      input.removeAttribute("aria-invalid");
      if (errorEl) { errorEl.hidden = true; errorEl.removeAttribute("role"); errorEl.textContent = ""; }
    }, { once: true });
    input.focus();
  }
}
document.addEventListener("submit", async (event) => {
  const form = event.target,
    type = form.dataset.form;
  /* PK-C: the search / wholesale facet form (data-facet-form, no
     data-form). Council L36 FE-2 r2: both facet forms are novalidate
     (like the homepage form, index.html) — the Min/Max inputs carry
     min="0", so a typed -5 was blocked by the native bubble and this
     handler never ran (URL unchanged, no notice). Now applyFilters()
     gets it and clamps to 0 with the localized invalid-filter notice.
     applyFilters() reads the radio/checkbox facet fields
     and the shared URL contract builds the next URL; the wholesale
     page keeps its /w/wholesale-<slug>.html address. */
  if (form.hasAttribute("data-facet-form")) {
    event.preventDefault();
    const state = searchState(new URLSearchParams(location.search));
    const next = applyFilters(state, form);
    const params = stateParams(next);
    params.delete("page");
    if (view === "wholesale-cat" || view === "wholesale-category") {
      const dept = p.get("dept") || p.get("category") || "";
      params.set("view", "wholesale-cat");
      params.set("dept", dept);
      location.href = wholesaleCatHref(dept, params);
    } else {
      location.href = "/commerce.html?view=search&" + params.toString();
    }
    return;
  }
  /* L41 FE-2 (E1 P2): header search submitted from a wholesale
     surface keeps wholesale context — mode=bulk lands on the
     Wholesale results tab with MOQ cards instead of retail.
     (Form markup/action live in storefront.js, FE-1's file; the
     submit interception is here in suite.js.) */
  if (form.id === "search-form" && ["wholesale", "wholesale-cat", "wholesale-category"].includes(view)) {
    event.preventDefault();
    const q = String(form.querySelector("#search")?.value || "").trim();
    if (!q) return;
    const dept = form.querySelector("#search-department")?.value || "all";
    const params = new URLSearchParams({ q, mode: "bulk" });
    if (dept && dept !== "all") params.set("department", dept);
    location.href = "/?" + params.toString();
    return;
  }
  if (!type) return;
  event.preventDefault();
  const value = Object.fromEntries(new FormData(form, event.submitter));
  let status = t("Saved.", "সংরক্ষণ করা হয়েছে।");
  /* FX1: double-submit guard — one in-flight submit per form type;
     the submitter stays disabled until the handler settles (see the
     finally at the end of this handler). Seller-register's async
     step-5 registration has its own flag in seller.js (sellerSubmit
     returns before its POST settles), and seller mutations have theirs
     in runSellerMutation. */
  const submitter = event.submitter;
  if (submitBusy.has(type)) return;
  submitBusy.add(type);
  if (submitter) submitter.disabled = true;
  try {
  const c = await loadCommerce();
  if (type === "coupon") {
    const code = normalizePromoCode(value.code);
    if (!code) { setCouponStatus(t("Enter a code.", "একটি কোড লিখুন।"), true); return; }
    if (appliedCoupons.includes(code)) { setCouponStatus(t(code + " is already applied.", code + " ইতিমধ্যে প্রয়োগ করা হয়েছে।"), true); return; }
    if (appliedCoupons.length >= 3) { setCouponStatus(t("You can stack up to 3 coupons.", "সর্বোচ্চ ৩টি কুপন একসাথে ব্যবহার করা যায়।"), true); return; }
    /* Slice B3: the frontend pre-check mirrors the server's 1+1+1
       buckets (see couponTypeOfWallet); the server is the authority
       — a preview refusal (placeable:false + reason) or a checkout
       400 with the same plain-language reason is shown as-is. */
    const conflict = couponStackConflict(code);
    if (conflict) { setCouponStatus(couponConflictMessage(conflict, "."), true); return; }
    if (!(await ensureLoggedIn())) return;
    try {
      const res = await validateOneCoupon(c.store, code, checkoutItemsPayload());
      if (!res?.valid) { setCouponStatus(couponRejectMessage(res) || t(code + " doesn't apply to this cart.", code + " এই কার্টের জন্য প্রযোজ্য নয়।"), true); return; }
      couponGen++;
      appliedCoupons = [...appliedCoupons, code];
      setCouponStatus(t(code + " applied — " + cash(res.discount) + " off.", code + " প্রয়োগ করা হয়েছে — " + cash(res.discount) + " ছাড়।"), false);
    } catch (e) { setCouponStatus(apiErrorMessage(e), true); return; }
    await refreshCheckoutTotal();
    return;
  }
  if (type === "exchange-coins") {
    /* Slice B3: POST /coins/exchange {coins} — multiple of 100,
       ≥ 100; 100 coins = ৳10 coupon, valid 30 days, bound to this
       user only. 409 = insufficient spendable balance; 400 = bad
       amount. The issued code is shown, not hidden — the buyer
       needs it at checkout. */
    if (!(await ensureLoggedIn())) return;
    const coins = Number(value.coins);
    const errorEl = form.querySelector("[data-exchange-error]");
    const showExchangeError = (message) => {
      if (errorEl) { errorEl.textContent = message; errorEl.setAttribute("role", "alert"); errorEl.hidden = false; }
      else notify(message);
    };
    /* Council L31 FE-2 (E3-P3-3): form is novalidate — native
       step/min bubbles follow the browser UI language, so BN users
       on an EN browser got English and this localized error never
       fired. Validate here, in page language, and focus the field. */
    const coinsInput = form.querySelector('input[name="coins"]');
    if (!Number.isInteger(coins) || coins < 100 || coins % 100 !== 0) {
      showExchangeError(t("Enter a multiple of 100 coins, at least 100.", "১০০-এর গুণিতক কয়েন লিখুন, কমপক্ষে ১০০।"));
      coinsInput?.setAttribute("aria-invalid", "true");
      coinsInput?.focus();
      return;
    }
    coinsInput?.removeAttribute("aria-invalid");
    try {
      const res = await c.store.exchangeCoins(coins);
      lastExchange = res ?? null;
      status = t(`Exchanged ${res?.coins_spent ?? coins} coins — coupon ${res?.coupon_code ?? ""} worth ${cash(res?.coupon_value ?? coins / 10)}`, `${bnDigits(res?.coins_spent ?? coins)} কয়েন বিনিময় হয়েছে — কুপন ${res?.coupon_code ?? ""} যার মূল্য ${cash(res?.coupon_value ?? coins / 10)}`);
    } catch (e) {
      showExchangeError(apiErrorStatus(e) === 409 ? t("Not enough spendable coins for that exchange.", "সেই বিনিময়ের জন্য যথেষ্ট খরচযোগ্য কয়েন নেই।") : apiErrorMessage(e));
      return;
    }
    /* L28 FE-2: exchange changed the balance — bypass dedupe. */
    lastCoinsFetchedAt = 0; lastCoinsLedgerFetchedAt = 0;
    paint();
    notify(status);
    return;
  }
  if (type === "report") {
    /* PK-D (S-19/P-19): no report endpoint exists yet, so the report
       is saved on this device only — the modal says so. */
    const reports = read("reports", []);
    reports.unshift({ id: recordId("RPT"), product: String(value.product || ""), type: String(value.type || "other"), details: String(value.details || "").trim(), at: new Date().toISOString() });
    write("reports", reports.slice(0, 50));
    if (dialog.open) dialog.close();
    notify(t("Report saved on this device — Nook's report centre is coming soon.", "রিপোর্ট এই ডিভাইসে সংরক্ষণ করা হয়েছে — Nook-এর রিপোর্ট সেন্টার শীঘ্রই আসছে।"));
    return;
  }
  if (type === "dispute") {
    if (!String(value.reason || "").trim()) { showInlineFormError(form, t("Describe the problem first.", "আগে সমস্যাটি লিখুন।"), "reason"); return; }
    if (!(await ensureLoggedIn())) return;
    const orderId = value.order;
    const disputeType = value.disputeType || "refund";
    if (!["return", "refund", "not_received", "damaged"].includes(disputeType)) { notify(t("Choose what went wrong.", "কী সমস্যা হয়েছে তা বাছুন।")); return; }
    /* PK-E (C-22/X-10): the backend has no refund_amount field, so the
       amount, claim type, items and return method travel inside the
       reason text as structured lines; evidence_urls (max 10) is a
       real backend field. */
    const claimType = value.claimType === "return" ? "return" : "refund";
    const typeToSend = claimType === "return" ? "return" : disputeType;
    const orderTotal = (serverOrders ?? []).find((o) => o.id === orderId)?.total ?? serverOrderDetail?.total ?? 0;
    const amount = Number(value.refundAmount);
    if (value.refundAmount !== "" && value.refundAmount != null && (!Number.isFinite(amount) || amount <= 0 || (orderTotal && amount > orderTotal))) { notify(t("Refund amount must be more than ৳0 and no more than the order total.", "ফেরতের পরিমাণ ৳০-এর বেশি এবং অর্ডারের মোটের বেশি হতে পারবে না।")); return; }
    const evidence = [];
    for (let i = 0; i < 10; i++) {
      const u = String(value["evidence" + i] || "").trim();
      if (!u) continue;
      /* L42: real host required (bare https:// rejected) + dedupe. */
      let parsed = null;
      try { parsed = new URL(u); } catch { parsed = null; }
      if (!parsed || !/^https?:$/.test(parsed.protocol) || !parsed.hostname.includes(".")) { notify(t("Evidence links must be full web addresses with a site name, e.g. https://example.com/proof — check link " + (i + 1) + ".", "প্রমাণের লিংক সম্পূর্ণ ওয়েব ঠিকানা হতে হবে, যেমন https://example.com/proof — লিংক " + bnDigits(i + 1) + " দেখুন।")); return; }
      if (!evidence.includes(u)) evidence.push(u);
    }
    const pickedItems = Object.keys(value).filter((k) => /^item\d+$/.test(k)).map((k) => value[k]);
    const reasonParts = [String(value.reason || "").trim() || typeToSend];
    reasonParts.push("Claim: " + (claimType === "return" ? "Return & Refund" : "Refund Only"));
    if (Number.isFinite(amount) && amount > 0) reasonParts.push("Refund requested: " + cash(amount));
    if (claimType === "return") {
      if (pickedItems.length) reasonParts.push("Items: " + pickedItems.join("; "));
      reasonParts.push("Return method: " + (value.returnMethod === "no-return" ? "No return required" : "Return the item"));
    }
    try {
      await c.store.openDispute({ order_id: orderId, type: typeToSend, reason: reasonParts.join(" | "), evidence_urls: evidence });
      status = t("Dispute opened", "বিরোধ খোলা হয়েছে");
    } catch (e) {
      notify(apiErrorMessage(e));
      if (dialog.open) dialog.close();
      return;
    }
    if (dialog.open) dialog.close();
    notify(status);
    location.href = url("orders", { tab: "disputes" });
    return;
  }
  if (type === "dispute-reply") {
    if (!String(value.message || "").trim()) { showInlineFormError(form, t("Write your reply first.", "আগে আপনার উত্তরটি লিখুন।"), "message"); return; }
    if (!(await ensureLoggedIn())) return;
    try {
      await c.store.replyDispute(value.id, String(value.message || "").trim());
      status = t("Reply sent", "উত্তর পাঠানো হয়েছে");
    } catch (e) { notify(apiErrorMessage(e)); return; }
    paint();
    if (dialog.open) dialog.close();
    notify(status);
    return;
  }
  /* PK-E (C-03): change a cart line's variant — remove the old line,
     add the new variant with the same quantity. */
  if (type === "edit-variant") {
    if (!(await ensureLoggedIn())) return;
    const pid = value.product, oldVid = value.oldVariant || undefined, newVid = value.variant, qty = Math.max(1, Number(value.qty) || 1);
    if (!newVid || newVid === oldVid) { if (dialog.open) dialog.close(); return; }
    try {
      await c.store.removeFromCart(pid, oldVid);
      await c.store.addToCart(pid, qty, newVid);
      status = t("Variant changed", "ভ্যারিয়েন্ট বদলানো হয়েছে");
    } catch (e) { notify(apiErrorMessage(e)); return; }
    paint();
    if (dialog.open) dialog.close();
    notify(status);
    return;
  }
  /* PK-E (C-10): add an address inline at checkout (no account-page
     round trip). The new address becomes the selected one when it is
     made the default; otherwise the buyer picks it from the dropdown. */
  if (type === "checkout-address") {
    if (!(await ensureLoggedIn())) return;
    /* Slice B1: the API's real field names — recipient,
       address_line, address_line_2, city, country, state,
       postal_code. Country/state/postal_code are required; the phone
       must be BD format 01XXXXXXXXX (the API rejects +880 with 400). */
    const body = {
      label: String(value.label || "").trim() || undefined,
      recipient: String(value.recipient || "").trim(),
      phone: String(value.phone || "").trim() || undefined,
      address_line: String(value.address || "").trim(),
      address_line_2: String(value.apt || "").trim() || undefined,
      city: String(value.city || "").trim(),
      country: String(value.country || "Bangladesh").trim(),
      state: String(value.state || "").trim(),
      postal_code: String(value.zip || "").trim(),
      is_default: value.makeDefault === "on" ? true : undefined,
    };
    /* L33 FE-2: novalidate form — localized in-page errors. */
    if (!validateCheckoutFields(form, value)) return;
    try {
      await c.store.addAddress(body);
      checkoutPrefetchDone = false;
      status = t("Address saved — pick it from the delivery address list", "ঠিকানা সংরক্ষণ করা হয়েছে — ডেলিভারির ঠিকানার তালিকা থেকে এটি বাছুন");
    } catch (e) { notify(apiErrorMessage(e)); return; }
    paint();
    notify(status);
    return;
  }
  /* PK-E (X-01): the Business keyword search box is a plain substring
     search, run on the wholesale page itself — with "Search
     descriptions too" on it matches names and descriptions; off, names
     only. It is not AI. (The search view is PK-C's region and has no
     deep-search param, so results stay here rather than pretending the
     toggle does something there.) */
  if (type === "wholesale-search") {
    const q = String(value.q || "").trim();
    if (!q) { notify(t("Enter a search term first.", "আগে খোঁজার শব্দ লিখুন।")); return; }
    location.href = url("wholesale", { q, ai: value.ai === "on" ? "1" : "0" });
    return;
  }
  if (type === "delivery") {
    write("delivery-city", value.city);
    sharedHeader.querySelector("[data-delivery-label]").textContent = local(value.city);
    refreshDeliveryUI(value.city);
    status = t("Delivery location updated", "ডেলিভারির অবস্থান আপডেট হয়েছে");
  } else if (type === "quote") {
    write("quotes", [{ ...value, id: recordId("RFQ") }, ...read("quotes", [])]);
    status = t("Request saved locally", "অনুরোধ স্থানীয়ভাবে সংরক্ষণ করা হয়েছে");
    if (view === "rfq") paint();
  } else if (type === "buyer-quote") {
    if (!["Accepted", "Declined"].includes(value.decision)) return;
    if (!updateQuote(value.id, { decision: value.decision }, (request) => request.offer && !request.decision)) return;
    paint();
    status = t("Offer " + value.decision.toLowerCase(), value.decision === "Accepted" ? "অফার গৃহীত" : "অফার প্রত্যাখ্যাত");
  } else if (type === "review-edit") {
    if (!String(value.title || "").trim()) { showInlineFormError(form, t("Give your review a title.", "আপনার রিভিউয়ের একটি শিরোনাম দিন।"), "title"); return; }
    if (!String(value.copy || "").trim()) { showInlineFormError(form, t("Write your review first.", "আগে আপনার রিভিউটি লিখুন।"), "copy"); return; }
    if (!(await ensureLoggedIn())) return;
    if (!value.id) return;
    try {
      await c.api(`/api/v1/reviews/${encodeURIComponent(value.id)}`, { method: "PATCH", body: { rating: Number(value.stars), title: String(value.title || "").trim(), body: String(value.copy || "").trim() }, auth: true });
      status = t("Review updated", "রিভিউ আপডেট হয়েছে");
    } catch (e) {
      notify(apiErrorMessage(e));
      return;
    }
    if (item) await loadProductServerData(item.id);
    selectTab("reviews");
    if (dialog.open) dialog.close();
    notify(status);
    return;
  } else if (type === "review") {
    if (!String(value.title || "").trim()) { showInlineFormError(form, t("Give your review a title.", "আপনার রিভিউয়ের একটি শিরোনাম দিন।"), "title"); return; }
    if (!String(value.copy || "").trim()) { showInlineFormError(form, t("Write your review first.", "আগে আপনার রিভিউটি লিখুন।"), "copy"); return; }
    if (!(await ensureLoggedIn())) return;
    if (!item) return;
    try {
      await c.api(`/api/v1/products/${item.id}/reviews`, { method: "POST", body: { rating: Number(value.stars), title: String(value.title || "").trim(), body: String(value.copy || "").trim() }, auth: true });
      status = t("Review posted · +5 coins for your review (once per review)", "রিভিউ পোস্ট হয়েছে · +৫ কয়েন আপনার রিভিউয়ের জন্য (প্রতি রিভিউতে একবার)");
    } catch (e) {
      notify(apiErrorMessage(e));
      return;
    }
    await loadProductServerData(item.id);
    selectTab("reviews");
    if (dialog.open) dialog.close();
    notify(status);
    return;
  } else if (type === "qa-ask") {
    /* Loop 8 (J3): POST /api/v1/products/:id/qa. The form only
       renders for signed-in buyers, but ensureLoggedIn() still
       guards a stale session; the server 401s a logged-out caller
       and 400s an empty / over-long question. On success the list
       reloads in place so the new question shows immediately as
       awaiting an answer. */
    if (!(await ensureLoggedIn())) return;
    if (!item) return;
    const question = String(value.question || "").trim();
    const errorEl = form.querySelector("[data-qa-error]");
    const showQaError = (message) => {
      if (errorEl) { errorEl.textContent = message; errorEl.hidden = false; }
      else notify(message);
    };
    if (!question) { showQaError(t("Write your question first.", "আগে আপনার প্রশ্নটি লিখুন।")); return; }
    if (question.length > 1000) { showQaError(t("Keep your question to 1000 characters or fewer.", "আপনার প্রশ্ন ১০০০ অক্ষর বা তার কম রাখুন।")); return; }
    try {
      await c.api(`/api/v1/products/${item.id}/qa`, { method: "POST", body: { question }, auth: true });
    } catch (e) {
      showQaError(apiErrorMessage(e));
      return;
    }
    notify(t("Question posted — it shows below as awaiting an answer.", "প্রশ্ন পোস্ট হয়েছে — নিচে উত্তরের অপেক্ষায় দেখাচ্ছে।"));
    await loadProductQA({ force: true });
    return;
  } else if (type === "payment") {
    if (!(await ensureLoggedIn())) return;
    const kind = String(value.kind || "").toLowerCase();
    const last4 = String(value.last4 || "").trim();
    if (!String(value.label || "").trim()) { showInlineFormError(form, t("Give this method a label, e.g. Visa.", "এই পদ্ধতির একটি নাম দিন, যেমন Visa।"), "label"); return; }
    if (kind !== "cod" && !/^\d{4}$/.test(last4)) {
      showInlineFormError(form, t("Enter the last 4 digits (never a full number).", "শেষ ৪টি সংখ্যা লিখুন (কখনো পুরো নম্বর নয়)।"), "last4");
      return;
    }
    if (kind === "cod" && last4) {
      showInlineFormError(form, t("Cash on delivery has no digits.", "ক্যাশ অন ডেলিভারিতে কোনো সংখ্যা নেই।"), "last4");
      return;
    }
    try {
      await c.store.addPaymentMethod({ kind, label: String(value.label || "").trim(), last4: last4 || undefined });
      status = t("Payment method saved", "পেমেন্ট পদ্ধতি সংরক্ষণ করা হয়েছে");
    } catch (e) { notify(apiErrorMessage(e)); return; }
    paint();
    if (dialog.open) dialog.close();
    notify(status);
    return;
  } else if (type === "address") {
    if (!(await ensureLoggedIn())) return;
    /* Slice B1: the API's real field names (see checkout-address
       above). PATCH re-validates the merged address server-side, so
       a legacy row must supply country/state/postal_code here. */
    const body = {
      label: String(value.label || "").trim() || undefined,
      recipient: String(value.recipient || "").trim(),
      phone: String(value.phone || "").trim() || undefined,
      address_line: String(value.address || "").trim(),
      address_line_2: String(value.apt || "").trim() || undefined,
      city: String(value.city || "").trim(),
      country: String(value.country || "Bangladesh").trim(),
      state: String(value.state || "").trim(),
      postal_code: String(value.zip || "").trim(),
      is_default: value.makeDefault === "on" ? true : undefined,
    };
    if (!validateCheckoutFields(form, value, { accountAddress: true })) return;
    try {
      if (value.id) {
        await c.store.updateAddress(value.id, body);
        if (body.is_default) await c.store.setDefaultAddress(value.id);
      } else {
        await c.store.addAddress(body);
      }
      status = t("Address saved", "ঠিকানা সংরক্ষণ করা হয়েছে");
    } catch (e) { notify(apiErrorMessage(e)); return; }
    paint();
    if (dialog.open) dialog.close();
    notify(status);
    return;
  } else if (type === "settings") {
    /* FE-2: language via the shared module (EN/BN only); notification
       toggles save to the account (PATCH /users/me/notifications) and
       mirror to localStorage only as a fallback. */
    updateLanguage(value.language === "bn" ? "bn" : "en");
    const prefsPatch = {
      order_updates: value.notifOrders === "on",
      promotions: value.notifPromotions === "on",
      messages: value.notifMessages === "on",
    };
    write("notif-prefs", {
      orders: prefsPatch.order_updates,
      promotions: prefsPatch.promotions,
      messages: prefsPatch.messages,
    });
    try {
      if (typeof c.api === "function") {
        serverNotifPrefs = await c.api("/api/v1/users/me/notifications", { method: "PATCH", body: prefsPatch, auth: true });
        status = t("Settings saved to your account", "সেটিংস আপনার অ্যাকাউন্টে সংরক্ষণ করা হয়েছে");
      } else status = t("Settings saved on this device", "সেটিংস এই ডিভাইসে সংরক্ষণ করা হয়েছে");
    } catch (e) {
      notify(apiErrorMessage(e));
      status = t("Language saved; notification settings couldn't reach the server — kept on this device", "ভাষা সংরক্ষণ করা হয়েছে; নোটিফিকেশন সেটিংস সার্ভারে পৌঁছায়নি — এই ডিভাইসে রাখা হয়েছে");
    }
    paint();
    notify(status);
    return;
  } else if (type === "delete-account-confirm") {
    /* FE-2: DELETE /api/v1/auth/account {password} — wrong password
       is 401, a store with live orders is 409. Then sign out locally.
       Batch A: a social-only account (no password) confirms with
       {password: "", otp_code} instead; the backend only accepts
       the empty-password path for genuinely social-only accounts. */
    if (!(await ensureLoggedIn())) return;
    const pw = String(value.password || "");
    const otpCode = normalizeOtpCode(value.otp_code);
    if (!pw && !otpCode) { showInlineFormError(form, t("Enter your current password to confirm deletion — or, if you have no password, request an email code and enter it.", "মুছে ফেলা নিশ্চিত করতে আপনার বর্তমান পাসওয়ার্ড লিখুন — অথবা পাসওয়ার্ড না থাকলে ইমেইল কোড চেয়ে সেটি লিখুন।"), "password"); return; }
    if (!pw && otpCode.length !== 6) { showInlineFormError(form, t("Enter the 6-digit code sent to your email.", "আপনার ইমেইলে পাঠানো ৬-সংখ্যার কোডটি লিখুন।"), "otp_code"); return; }
    /* Council L1 (E05 P2): the cascade delete is slow and the old
       code showed nothing while it ran — label the (already
       disabled) submit button as progress so the wait is visible,
       and restore the label if the delete is refused. */
    const submitLabel = submitter?.textContent ?? "";
    if (submitter) submitter.textContent = t("Deleting your account…", "আপনার অ্যাকাউন্ট মুছে ফেলা হচ্ছে…");
    try {
      await c.api("/api/v1/auth/account", { method: "DELETE", body: { password: pw, ...(pw ? {} : { otp_code: otpCode }) }, auth: true });
    } catch (e) { if (submitter) submitter.textContent = submitLabel; notify(apiErrorMessage(e)); return; }
    /* Success is claimed ONLY after the account is actually gone: a
       login with the just-deleted credentials must 401. The cascade
       can lag the DELETE response, so retry briefly. Raw fetch — the
       api() helper would store a fresh token if the login still
       succeeded, re-authenticating the "deleted" account. */
    let email = serverProfile?.email ?? "";
    if (!email) { try { email = (await c.store.getProfile())?.email ?? ""; } catch { /* unverifiable — fall through to the DELETE response */ } }
    /* Batch A: the login probe needs the password; a social-only
       deletion (empty pw, OTP-confirmed) has none to probe with —
       an empty-password login 401s whether or not the account is
       gone, so trust the DELETE 200 there. */
    let gone = !email || !pw;
    for (let attempt = 0; attempt < 4 && !gone; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 4000));
      try {
        const res = await fetch("/api/v1/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: pw }) });
        gone = res.status === 401;
      } catch { /* network blip — retry */ }
    }
    try { const apiMod = await import("./api.js"); await apiMod.logout(); } catch { /* already signed out server-side */ }
    if (dialog.open) dialog.close();
    if (gone) {
      notify(t("Your account was deleted.", "আপনার অ্যাকাউন্ট মুছে ফেলা হয়েছে।"));
      location.href = "/";
      return;
    }
    /* Never claim success early: the delete is still processing. */
    notify(t("Your account is still being deleted — please try signing in again in a few minutes to confirm it's gone.", "আপনার অ্যাকাউন্ট এখনো মোছা হচ্ছে — কয়েক মিনিট পর আবার সাইন ইন করে দেখুন এটি মুছে গেছে কি না।"));
    location.href = "/";
    return;
  } else if (type === "change-password") {
    /* Council L5 (S-FE-2, E3-P1-2): POST /auth/change-password.
       Success bumps token_version, revoking every session token
       including this one — so the buyer is signed out locally and
       the sign-in modal opens for the new password. Only a real
       200 claims success; a wrong current password (401) or a
       rejected new password surfaces the server's own message. */
    if (!(await ensureLoggedIn())) return;
    const current = String(value.currentPassword || "");
    const next = String(value.newPassword || "");
    const confirm = String(value.confirmPassword || "");
    /* Council L7 (S-FE-2, E3-P2-1): a wrong password used to surface
       only as a 2.4 s toast — the form itself looked untouched. Show
       a PERSISTENT inline error under the offending field (the toast
       stays too) and wire aria-invalid/aria-describedby on the input;
       typing in the field clears it. The error elements live in the
       settings template, so a repaint resets them. */
    const pwErrorIds = { currentPassword: "change-password-current-error", newPassword: "change-password-new-error", confirmPassword: "change-password-confirm-error", otp_code: "change-password-otp-error" };
    const showPwError = (fieldName, message) => {
      const input = form.querySelector(`[name="${fieldName}"]`);
      const errorEl = document.getElementById(pwErrorIds[fieldName]);
      if (input) {
        input.focus();
        input.setAttribute("aria-invalid", "true");
        if (errorEl) input.setAttribute("aria-describedby", errorEl.id);
        input.addEventListener("input", () => {
          input.removeAttribute("aria-invalid");
          input.removeAttribute("aria-describedby");
          if (errorEl) errorEl.hidden = true;
        }, { once: true });
      }
      if (errorEl) { errorEl.textContent = local(message); errorEl.hidden = false; }
    };
    /* Batch A: empty current password + emailed otp_code is the
       social-only set-first-password path; the backend accepts it
       only when the account truly has no password. */
    const otpCode = normalizeOtpCode(value.otp_code);
    if (!current && !otpCode) { showPwError("currentPassword", t("Enter your current password — or, if you have no password yet, request an email code and enter it below.", "আপনার বর্তমান পাসওয়ার্ড লিখুন — অথবা এখনো পাসওয়ার্ড না থাকলে ইমেইল কোড চেয়ে নিচে লিখুন।")); notify(t("Enter your current password, or an email confirmation code.", "আপনার বর্তমান পাসওয়ার্ড, অথবা ইমেইল নিশ্চিতকরণ কোড লিখুন।")); return; }
    if (!current && otpCode.length !== 6) { showPwError("otp_code", t("Enter the 6-digit code sent to your email.", "আপনার ইমেইলে পাঠানো ৬-সংখ্যার কোডটি লিখুন।")); notify(t("Enter the 6-digit code sent to your email.", "আপনার ইমেইলে পাঠানো ৬-সংখ্যার কোডটি লিখুন।")); return; }
    if (!next) { showPwError("newPassword", t("Enter a new password.", "একটি নতুন পাসওয়ার্ড লিখুন।")); notify("Enter your current password and a new password."); return; }
    if (next.length < 8) { showPwError("newPassword", "Password must be at least 8 characters."); notify("Password must be at least 8 characters."); return; }
    if (next !== confirm) { showPwError("confirmPassword", "New passwords don't match."); notify("New passwords don't match."); return; }
    try {
      await c.store.changePassword(current, next, current ? undefined : otpCode);
    } catch (e) {
      const message = apiErrorMessage(e);
      /* A 401 here is the wrong-current-password verdict, not a dead
         session (L6: the token stays valid) — pin it to the current
         password field. Council L9 (FE-2, E3-P3-2): a 429 rate-limit
         refusal gets the same persistent inline error — toast-only
         meant the BN retest saw no error at all (the 2.4s English
         toast was the whole feedback) while the server had answered
         in ~20ms without ever checking the password. */
      if (/otp/i.test(String(e?.message || ""))) showPwError("otp_code", message);
      else if (apiErrorStatus(e) === 401 || apiErrorStatus(e) === 429) showPwError("currentPassword", message);
      notify(message);
      return;
    }
    try { const apiMod = await import("./api.js"); await apiMod.logout(); } catch { /* already signed out server-side */ }
    paint();
    notify("Password changed — sign in again with your new password.");
    if (typeof c.auth?.showLogin === "function") c.auth.showLogin();
    return;
  } else if (type === "profile") {
    if (!(await ensureLoggedIn())) return;
    /* Council L32 FE-2 (E3-P3-2): form is novalidate (see template)
       — validate here, in page language, like coins exchange.
       Name required (was native `required`); phone optional but
       must match the BD mobile pattern when present. Invalid ->
       localized role=alert under the field, aria-invalid, focus,
       0 PATCHes. Typing in the field clears its error. */
    const profileName = String(value.name || "").trim();
    const profilePhone = String(value.phone || "").trim();
    const showProfileError = (fieldName, message) => {
      const input = form.querySelector(`[name="${fieldName}"]`);
      const errorEl = form.querySelector(`[data-profile-error="${fieldName}"]`);
      if (errorEl) { errorEl.textContent = message; errorEl.setAttribute("role", "alert"); errorEl.hidden = false; }
      else notify(message);
      if (input) {
        input.setAttribute("aria-invalid", "true");
        input.addEventListener("input", () => {
          input.removeAttribute("aria-invalid");
          if (errorEl) { errorEl.hidden = true; errorEl.removeAttribute("role"); errorEl.textContent = ""; }
        }, { once: true });
        input.focus();
      }
    };
    form.querySelectorAll("[data-profile-error]").forEach((errorEl) => { errorEl.hidden = true; errorEl.removeAttribute("role"); errorEl.textContent = ""; });
    form.querySelectorAll("[aria-invalid]").forEach((input) => input.removeAttribute("aria-invalid"));
    if (!profileName) { showProfileError("name", t("Enter your display name.", "প্রদর্শনের নাম লিখুন।")); return; }
    if (profilePhone && !/^01[3-9][0-9]{8}$/.test(profilePhone)) {
      showProfileError("phone", t("Enter a Bangladeshi mobile number, e.g. 01712345678 — do not use the +880 form.", "বাংলাদেশি মোবাইল নম্বর লিখুন, যেমন ০১৭১২৩৪৫৬৭৮ — +৮৮০ ফর্মটি ব্যবহার করবেন না।"));
      return;
    }
    try {
      /* Council L26 FE-2: clearing the phone must send phone:"" —
         `|| undefined` dropped the field, so the old number survived. */
      await c.store.updateProfile({ name: profileName, phone: profilePhone });
      status = t("Profile saved", "প্রোফাইল সংরক্ষণ করা হয়েছে");
    } catch (e) { notify(apiErrorMessage(e)); return; }
    paint();
    if (dialog.open) dialog.close();
    notify(status);
    return;
  } else if (type === "checkout") {
    /* L42 FE-2 (P2): never submit without a payment method — inline
       localized validation, 0 writes, no raw backend toast. */
    if (!String(value.payment || "").trim()) {
      const msg = t("Choose a payment method to place your order.", "অর্ডার দিতে একটি পেমেন্ট পদ্ধতি বাছুন।");
      const errEl = form.querySelector("#checkout-payment-error");
      if (errEl) { errEl.textContent = msg; errEl.hidden = false; }
      form.querySelector('input[name="payment"]')?.focus();
      notify(msg);
      return;
    }
    if (!(await ensureLoggedIn())) return;
    const entries = Object.entries(cart);
    /* FX1 (W12-16): an emptied cart used to swallow the click in
       silence — say so instead of doing nothing. */
    if (!entries.length) { notify(t("Your cart is empty — add items before checking out.", "আপনার কার্ট খালি — চেকআউটের আগে পণ্য যোগ করুন।")); return; }
    /* L34 FE-2 (E2 P2): never submit blind — no preview (or a
       placeable:false preview) means the total is unknown/refused. */
    if (navigator.onLine === false) { syncCheckoutOffline(); notify(t("You're offline — ordering is paused until your connection returns.", "আপনি অফলাইনে আছেন — সংযোগ ফিরে না আসা পর্যন্ত অর্ডার বন্ধ থাকবে।")); return; }
    const pvNow = currentPreview();
    if (!pvNow || pvNow.placeable === false) { notify(t("The price breakdown hasn't loaded — try again before placing your order.", "মূল্যের বিবরণ লোড হয়নি — অর্ডার দেওয়ার আগে আবার চেষ্টা করুন।")); return; }
    /* L33 FE-2: novalidate form — localized in-page errors
       (recipient/phone/address/state/ZIP), 0 POSTs when invalid. */
    if (!validateCheckoutFields(form, value)) return;
    /* The inline form IS the delivery address (API field names). It
       is built here, before the address-id check, so a buyer with no
       saved address can place the order from the filled-in form. */
    const typed = {
      recipient: (value.recipient || "").trim(),
      phone: (value.phone || "").trim() || undefined,
      address_line: (value.address || "").trim(),
      address_line_2: (value.apt || "").trim() || undefined,
      city: (value.city || "").trim(),
      country: (value.country || "Bangladesh").trim(),
      state: (value.state || "").trim(),
      postal_code: (value.zip || "").trim(),
    };
    let addrId = selectedCheckoutAddressId();
    if (!addrId) {
      /* L4-A P2 (Loop 4 fix): the inline fields used to be dead
         inputs — a filled form still failed with "Add a delivery
         address first" because no saved address existed. Save the
         inline address now and check out against it. */
      if (!typed.state || !typed.postal_code) {
        notify(t("Enter the state/province and ZIP/postal code.", "রাজ্য/প্রদেশ ও জিপ/পোস্টাল কোড লিখুন।"));
        return;
      }
      try {
        const saved = await c.store.addAddress({ ...typed, label: "Home", is_default: value.makeDefault === "on" ? true : undefined });
        addrId = saved?.id ?? null;
        if (!addrId) {
          try { serverAddresses = await c.store.getAddresses(); } catch { /* fall through to the error below */ }
          addrId = selectedCheckoutAddressId();
        } else {
          serverAddresses = [...(serverAddresses ?? []), saved];
        }
      } catch (e) { notify(t("Couldn't save the delivery address: " + apiErrorMessage(e), "ডেলিভারির ঠিকানা সংরক্ষণ করা যায়নি: " + apiErrorMessage(e))); return; }
      if (!addrId) {
        notify(t("Couldn't save the delivery address — please try again.", "ডেলিভারির ঠিকানা সংরক্ষণ করা যায়নি — আবার চেষ্টা করুন।"));
        return;
      }
      notify(t("Delivery address saved.", "ডেলিভারির ঠিকানা সংরক্ষণ করা হয়েছে।"));
    }
    /* PK-E (§2 #16): a saved method can be made the default (and
       remembered); a demo method cannot be saved — the form says so. */
    /* P0 fix (rescan R-01/B-01): the backend's resolve_payment_method
       accepts only a saved payment-method id or a bare kind
       (bkash|nagad|card|cod). The form's demo labels ("Cash on
       delivery (demo)" etc.) and the "Label (kind)" display string
       are 400s, so map them here. Visible labels are unchanged —
       only the value sent to POST /checkout changes. */
    const DEMO_PAYMENT_KINDS = {
      "Cash on delivery (demo)": "cod",
      "Card (simulation)": "card",
      "bKash (simulation)": "bkash",
      "Nagad (simulation)": "nagad",
      "Mobile wallet (simulation)": "bkash",
    };
    const savedMethod = String(value.payment || "").startsWith("saved:") ? (serverPayments ?? []).find((m) => m.id === String(value.payment).slice(6)) : null;
    const paymentMethod = savedMethod ? savedMethod.id : (DEMO_PAYMENT_KINDS[value.payment] ?? value.payment);
    try {
      if (value.makeDefault === "on") await c.store.setDefaultAddress(addrId);
      if (savedMethod && value.savePayment === "on") await c.store.setDefaultPaymentMethod(savedMethod.id);
    } catch { /* preferences only — a failed default must not block the order */ }
    /* Slice B1: keep the saved address in sync with what the buyer
       typed, so the order's address matches the form — PATCH sends
       the API's real field names (recipient, address_line,
       address_line_2, city, country, state, postal_code). The
       country/state/postal_code the buyer typed are saved on the
       server row now, never only on this device. */
    const addr = checkoutAddressRecord();
    try {
      if (addr && (typed.recipient !== addr.recipient || typed.address_line !== addr.address_line || (typed.phone ?? "") !== (addr.phone ?? "") || (typed.address_line_2 ?? "") !== (addr.address_line_2 ?? "") || typed.city !== addr.city || typed.country !== (addr.country ?? "") || typed.state !== (addr.state ?? "") || typed.postal_code !== (addr.postal_code ?? ""))) {
        await c.store.updateAddress(addrId, { ...typed, label: addr.label, is_default: addr.is_default });
      }
    } catch (e) { notify(t("Couldn't save the address change: " + apiErrorMessage(e), "ঠিকানার পরিবর্তন সংরক্ষণ করা যায়নি: " + apiErrorMessage(e))); return; }
    let placed;
    try {
      /* FX1: the cart signature binds the stable Idempotency-Key to
         THIS cart — a retry of the same attempt replays (same key),
         a changed cart mints a new key (see suite-data.js). */
      const cartSignature = entries.map(([k, q]) => `${k}:${q}`).sort().join("|");
      /* Scan 2026-12-18: send expected_total (the previewed total the
         buyer consented to) — the backend 409s on any drift instead of
         silently charging a different total. */
      const expectedTotal = Number.isFinite(pvNow?.total) ? pvNow.total : undefined;
      placed = await c.store.doCheckout({ address_id: addrId, phone: String(value.phone || "").trim() || undefined, city: value.city || undefined, shipping_method: shipOption, coupon_codes: appliedCoupons, use_coins: useCoins, payment_method: paymentMethod, expected_total: expectedTotal }, cartSignature);
    } catch (e) {
      if (apiErrorStatus(e) === 409 && /total changed/i.test(apiErrorMessage(e))) {
        /* Price drifted since preview: re-price and let the buyer
           review the new total before placing again. */
        lastPreviewKey = ""; lastPreviewErrorKey = "";
        notify(t("The total changed since the price breakdown was shown — review the updated total and place the order again.", "মূল্যের বিবরণ দেখানোর পর মোট বদলে গেছে — হালনাগাদ মোট দেখে আবার অর্ডার দিন।"));
        await fetchCheckoutPreviews().catch(() => {});
        paint();
        return;
      }
      notify(apiErrorMessage(e)); return;
    }
    /* FX1: the attempt is confirmed — drop its idempotency key so a
       later, different checkout never replays this order. */
    if (typeof c.store.clearCheckoutKey === "function") c.store.clearCheckoutKey();
    couponGen++;
    appliedCoupons = [];
    autoAppliedCoupon = null;
    useCoins = false;
    write("use-coins", false);
    const numbers = (placed?.orders ?? []).map((o) => o.order_number ?? o.id).filter(Boolean);
    try {
      const fresh = await c.store.getCart();
      syncLocalCart(fresh);
    } catch { cart = {}; paintHeader(); }
    /* PK-E: a placed order returns the held (unselected) lines to the
       cart, and the buyer lands on the confirmation page. */
    await restoreHeldLines();
    location.href = url("confirmation", numbers.length ? { placed: numbers.join(",") } : {});
    return;
  } else if (!((sellerMod ?? (type.startsWith("seller-") ? await loadSeller().catch(() => null) : null))?.sellerSubmit(type, value, { notify, paint, modal, form }))) return;
  if (dialog.open) dialog.close();
  notify(status);
  } finally {
    submitBusy.delete(type);
    if (submitter?.isConnected) {
      const pvEnd = type === "checkout" ? currentPreview() : null;
      submitter.disabled = type === "checkout" && (navigator.onLine === false || !pvEnd || pvEnd.placeable === false);
    }
  }
});

/* L8 W1 (F4): false until boot's ensureCatalog() settles — productPage()
   shows the PDP skeleton, never "Product not found", while it is false. */
let pdpResolved = false;
/* Council L2 (S-FE-2): the Recently-viewed tab's one-shot on-demand
   catalogue request (see accountPage) — prevents a repaint loop while
   the shared in-flight promise settles. */
let recentCatalogRequested = false;
/* ---- Boot (M5): paint FIRST, hydrate in the background, re-paint. ----
   P0-SLOW (W5): boot used to `await ensureCatalog()` before the first
   paint — 8 sequential /products pages (~1s TTFB each through the
   tunnel) — so account/seller pages sat blank white for 60–120s in
   the cloud browser before even the skeleton appeared. paint() already
   shows a neutral skeleton on first paint for these views, so start
   the hydration + departments in the background, paint at once, then
   re-paint with the live catalogue once it lands. The PDP detail
   fetch still runs before the first paint (one call, and the PDP
   needs its item); every other view paints without waiting. */
(async function boot() {
  /* Council Loop 1 (S-FE-6, F-P0-1 + F15): the header used to paint
     inside paint(), AFTER prefetchCommerce — by then the skeleton was
     already up at y=0, so the header's arrival shoved main down
     106–152px and the visible footer below the fold (measured +1.0 on
     PDP, +0.18–0.53 on every other commerce page). Paint the header
     FIRST, while main is still empty and the footer is held by CSS
     (body.nook-ready is not set yet) — nothing visible moves. The
     same moment, translate the static chrome: BN users saw English
     for 18–22s because applyStaticLabels() only ran at the end of
     paint(), after hydration. */
  applyStaticLabels(document);
  /* Loop 7 W2 (F2): the PDP main area sat blank while boot awaited
     the detail fetch — paint() is the only writer of the skeleton
     and it runs after the await. Render it first so a slow fetch
     never shows a blank page; paint() seq 1 writes the same
     skeleton again.
     Council Loop 1 (S-FE-6, PDP CLS residual): this write runs
     BEFORE paintHeader() — the header's renderBottomNav() decides
     whether the nav row starts expanded from the page's scroll
     height, and with an empty main the page reads as "not
     scrollable" (nav collapsed, header 60px) until the skeleton
     lands; the nav then expands and the skeleton jumps 54px. The
     skeleton is tall enough (~830px incl. the below-fold strip)
     that the page is scrollable at header-paint time, so the header
     lands at its full 114px. */
  if (view === "product" && p.get("id"))
    main.innerHTML =
      /* L35 FE-2: offline first paint already carries banner+h1
         (productPage swaps in the same banner + error h1, no CLS). */
      (typeof navigator !== "undefined" && navigator.onLine === false
        ? `<nav class="crumb" aria-label="${local("Breadcrumb")}">${link("Home", "/")}<svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg><span>${esc(local("Product"))}</span></nav><p class="demo-note pdp-offline-banner" role="status">${t("Connection lost — you're offline, so live product details can't load. Check your connection and try again.", "সংযোগ বিচ্ছিন্ন — আপনি অফলাইনে আছেন, তাই লাইভ পণ্যের বিবরণ লোড করা যাচ্ছে না। সংযোগ পরীক্ষা করে আবার চেষ্টা করুন।")}</p><div class="surface empty-suite error-card" role="alert"><h1>${esc(local("Couldn't load this product"))}</h1><p>${esc(local("Check your connection and try again."))}</p></div>`
        : pageSkeleton("product"));
  paintHeader();
  const deptsBg = refreshDepartments();
  try {
    refreshBrands();
  } catch { /* brands fill in on the re-paint */ }
  if (view === "product" && p.get("id")) {
    if (byId.get(p.get("id"))) item = byId.get(p.get("id"));
    /* Batch A item 1: fetch the detail for EVERY id, UUID or not —
       a non-UUID/demo id may still resolve, and only the fetch (or
       the settled catalogue) can confirm a miss. Skipping the fetch
       for non-UUID ids painted "Product not found" before either
       source had answered. */
    if (p.get("id")) {
      try {
        const det = await fetchProductDetail(p.get("id"));
        if (det?.ok && det.item) {
          item = det.item;
          serverProductDetail = det.item;
          pdpDetailErrorId = null;
          pdpDetailErrorStatus = null;
        } else if (det?.status === 404) pdpDetailNotFoundId = p.get("id");
        else { schedulePdpDetailRetry(p.get("id")); pdpDetailErrorId = p.get("id"); pdpDetailErrorStatus = det?.status ?? 0; }
      } catch { schedulePdpDetailRetry(p.get("id")); pdpDetailErrorId = p.get("id"); pdpDetailErrorStatus = 0; }
    }
  }
  merchant =
    stores.find((store) => store.id === p.get("id")) ??
    read("seller-registered-stores", []).find(
      (store) => store.id === p.get("id") || store.slug === p.get("id"),
    );
  /* Council Loop 1 (S-FE-6, F3): the full-catalogue prefetch (8 pages,
     ~570 KB) used to fire at boot, on EVERY page — its 8 concurrent
     requests crowded the 6-per-host connection pool while the page's
     own data (detail, prefetchCommerce) was still loading, so first
     paint waited on catalogue traffic the page never displays
     (cart/checkout/register measured 10 calls / 560 KB before first
     paint). First paint goes first; the catalogue hydrates in the
     background right after it. Views that need the catalogue FOR
     their first paint (deals / group / bulk / attribute searches, PDP
     rails) still trigger it themselves through findResultsRemote —
     the shared in-flight promise means they never double-fetch. The
     .catch keeps boot alive if the first paint throws (the old
     fire-and-forget call was equally resilient). */
  await paint().catch(() => {});
  /* Council Loop 1 (S-FE-6, footer hold): the footer stays display:none
     until paint() adds body.nook-ready on a real content paint. If a
     paint stalls (or never lands real content), release it anyway —
     but only once main is not showing the page skeleton, or the real
     content landing later would shove the visible footer below the
     fold. The 30s hard cap covers a page stuck on the skeleton. */
  const nookReadyFallback = setInterval(() => {
    if (!main.querySelector(".skeleton-page")) {
      document.body.classList.add("nook-ready");
      clearInterval(nookReadyFallback);
    }
  }, 1000);
  setTimeout(() => {
    document.body.classList.add("nook-ready");
    clearInterval(nookReadyFallback);
  }, 30000);
  /* Council L2 (S-FE-2): the full-catalogue prefetch (8 pages,
     ~570 KB) must not fire on account loads — no account tab displays
     catalogue products (overview/wishlist/coins/orders are all server
     data), so the prefetch only crowded the connection pool and
     slowed first paint (overview 3.1s cold, ~7s under load). The
     Recently-viewed tab is the one exception: it resolves its ids
     through the catalogue, so it keeps the prefetch. Council L3
     (FX3-FE-A, E6 P1): same for store loads — a storefront renders
     its own server data and never reads the global catalogue, so the
     8-page walk only crowded the pool there too. Views that need
     the catalogue for their first paint still trigger it themselves
     through findResultsRemote — the shared in-flight promise means
     they never double-fetch. */
  /* Council L15 FE-2: saved dropped from the exceptions — the
     wishlist renders from server rows and add-quick fetches its
     item on demand, so saved pays no catalogue walk either. */
  /* Council L28 FE-2 (E8 P2 payload monolith): help/protection/
     contact/returns/ipr/transparency/affiliate/orders/order/
     confirmation/checkout/wishlist render entirely from server or
     static data — the 725-product walk (517,857 B decoded) bought
     them nothing but a below-fold rail, which now lazy-hydrates
     on scroll (see paint). Guest-gated cart/checkout/account/
     orders likewise skip it (authedNow is settled by paint 1).
     Unknown views skip it too. Catalogue-driven views (search/
     categories/department/superdeals/wholesale/product/compare/
     authed cart/recent) keep the background hydration. */
  const catalogDeferredViews = ["store", "help", "protection", "contact", "returns-policy", "disputes-reports", "ipr", "transparency", "affiliate", "orders", "order", "confirmation", "checkout", "wishlist"];
  const catalogBg =
    catalogDeferredViews.includes(view) ||
    (view === "account" && (p.get("tab") !== "recent" || !(read("recent", [])?.length))) ||
    (!authedNow && ["cart", "account", "orders", "checkout"].includes(view)) ||
    !["categories", "search", "superdeals", "wholesale-cat", "wholesale-category", "department", "product", "global", "wholesale", "suppliers", "samples", "trade", "rfq", "cart", "compare", "seller", "seller-register", "account"].includes(view)
      ? Promise.resolve([])
      : ensureCatalog();
  try {
    await catalogBg;
    await deptsBg;
  } catch { /* pages render with whatever catalogue loaded */ }
  /* L8 W1 (F4): the catalogue has settled — a PDP whose item is
     still null now is genuinely missing (or unpublished), so the
     not-found state is honest from here on.
     Council L2 (S-FE-2): "settled" means LOADED — a failed catalogue
     fetch must not resolve the PDP to not-found (the product may
     exist; only a 404 on the detail fetch proves absence). While the
     catalogue is failed, productPage() shows the error state. */
  if (view === "product" && (isCatalogLoaded() || pdpDetailNotFoundId)) pdpResolved = true;
  recomputeCatalogSets();
  syncCompared();
  refreshBrands();
  if (view === "product" && p.get("id") && byId.get(p.get("id")))
    /* G3 Loop 5: never clobber the detail item with the catalogue
       row — the row carries no coupons (nor variants), so a second
       paint would wipe the coupon strip pdpCoupons() just rendered.
       Loop 7 W2 (F1): boot may already hold the detail item while
       serverProductDetail is transiently null (paint #1's prefetch
       resets it before its retry lands) — keep the current item
       ahead of the catalogue row so the race cannot downgrade it. */
    item = serverProductDetail ?? item ?? byId.get(p.get("id"));
  merchant =
    stores.find((store) => store.id === p.get("id")) ??
    read("seller-registered-stores", []).find(
      (store) => store.id === p.get("id") || store.slug === p.get("id"),
    );
  /* Council L14 FE-2 (E3 P3): flag boot's repaint so the account
     prefetch can reuse paint 1's data instead of double-fetching. */
  paint({ bootRepaint: true });
})();

/* ================= PK-F-D: IPR / Transparency Center / Affiliate =================
   Page builders for /commerce.html?view=ipr | transparency | affiliate.
   They mirror the returns-policy view pattern in suite.js
   (returnsPolicyPage: crumb + heading + `.surface pad` sections, same
   suite.css classes), and follow the live AliExpress map in
   scan/ali-live-map.md (IPP platform 4 steps; Transparency Center nav +
   sections; Affiliate Portals hero / 4 steps / 8 channels / 4 FAQs) —
   with Nook's REAL numbers only, never AliExpress's figures.

   HONESTY (hard rules for these pages):
   - Slice B4 wires the forms to the server: IPR → POST /ipr (GET
     /ipr/:ref status lookup, GET /ipr own reports); affiliate →
     POST /affiliate/signup (GET /affiliate/me shows the pending
     record); Transparency counts → GET /public/stats. Nothing is
     saved device-only any more — except notices filed before the
     endpoint existed, which are labelled unsubmitted drafts.
   - No DSA compliance is claimed: the DSA is EU law and Nook is a
     Bangladesh marketplace operating under Bangladesh law.
   - No commission % rate is invented: the pilot has no rate yet —
     "commission rates are set per campaign" (the API returns
     commission_rate: null until a campaign sets one).
   - No invented contact email. Support goes to the Help Center.
   - The seller-referral programme (Seller Center → Affiliate &
     partners) is a DIFFERENT model and is left alone, not renamed.
   - Counts come from the live API (GET /public/stats). If the API
     is down the pages say so instead of showing a figure.

   ROUTING NOTE: moved verbatim from market.js to suite.js on 2026-11-29
   (Wave 2 merge) — the ?view= router is the `pages` map inside paint()
   in this file, and market.js cannot run on commerce.html (its top-level
   homepage boot touches #market-header / #search / #sort etc., which do
   not exist there, so the module throws during evaluation before any
   appended code runs). The block uses only esc / read / write / stores
   (suite-data.js) and departments (taxonomy.js) — all already imported
   by suite.js — plus a dynamic import("./api.js") for live counts.
   Form binding is deferred (setTimeout 0 inside each page function) so
   it attaches after paint() sets #suite-main innerHTML; no extra
   binding code is needed.
   ========================================================================== */

/* PK-F-D shared helpers — same markup classes as suite.js crumb/heading. */
function pkfCrumb(title) {
  /* Loop 25 R1: the "Home" link was hardcoded English — the dict has
     "Home" → "হোম", so route it through local() like crumb() does. */
  return `<nav class="crumb" aria-label="${local("Breadcrumb")}"><a href="/">${esc(local("Home"))}</a><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg><span>${esc(title)}</span></nav>`;
}
function pkfHeading(title, copy) {
  return `<div class="suite-heading"><div><h1>${esc(title)}</h1>${copy ? `<p>${esc(copy)}</p>` : ""}</div></div>`;
}
/* Live marketplace counts for the Transparency report and Affiliate
   hero — slice B4: GET /public/stats returns live counts
   (products, stores, orders, reviews). An empty DB honestly reports
   zeros; departments is the NON-EMPTY count (departments with >= 1
   product, via fetchDepartments + nonEmptyDepartmentCount) — the same
   definition the home SuperBuyer banner uses (Loop 13 P4: the hero
   used to say 47, the taxonomy row count, while home said 29).
   Falls back to the taxonomy length only when the live departments
   call fails. Returns live:false (with no figures) when the API
   cannot be reached. */
/* Council L9 (FE-2, E5-P3-1): one stats attempt per page session.
   boot() paints twice, and each paint's page builder re-called
   pkfCounts — after a hung stats call timed out and the fallback
   rendered, the second paint fired a second attempt ~0.5s later
   (another 30s hang in the background). Cache the in-flight/settled
   promise: repaints reuse the same result, fallback included. A
   fresh navigation is a fresh page load, so counts never go stale
   across visits. */
let pkfCountsPromise = null;
function pkfCounts() {
  if (!pkfCountsPromise) pkfCountsPromise = pkfCountsOnce();
  return pkfCountsPromise;
}
async function pkfCountsOnce() {
  const fallback = { live: false, listings: null, stores: 0, orders: 0, reviews: 0, departments: departments.length };
  try {
    const { api } = await import("./api.js");
    const stats = await api("/api/v1/public/stats", { auth: false });
    if (!stats || typeof stats.products !== "number") return fallback;
    const liveDepts = nonEmptyDepartmentCount(await fetchDepartments().catch(() => null));
    return {
      live: true,
      listings: stats.products,
      stores: stats.stores ?? 0,
      orders: stats.orders ?? 0,
      reviews: stats.reviews ?? 0,
      departments: liveDepts ?? departments.length,
    };
  } catch {
    return fallback;
  }
}
/* Deferred form binding: the IPR / IPR-lookup / Affiliate forms
   submit through pkfSubmitIpr / pkfLookupIpr / pkfSubmitAffiliate.
   Loop 3 (W4) — this used to be a per-form setTimeout(0) bind, which
   fired WHILE the page function was still awaiting its network calls
   (pkfCounts / loadCommerce), i.e. before paint() set innerHTML, so
   the form was never found and submitting fell through to a native
   GET submit that navigated away to /commerce.html?name=…&email=…
   (dropping the view — and putting the user's email in the URL). A
   polling retry still lost the race: paint() runs twice for these
   pages, and a tick that found the first paint's (already bound)
   form returned for good while the second paint replaced it with a
   fresh unbound form. So binding is now a single delegated submit
   listener on document: it survives every re-render, needs no timer,
   and only touches forms carrying data-pkf-form. */
let pkfSubmitDelegated = false;
function pkfDeferBind(kind) {
  void kind;
  if (pkfSubmitDelegated) return;
  pkfSubmitDelegated = true;
  document.addEventListener("submit", (event) => {
    const form = event.target?.closest?.("form[data-pkf-form]");
    if (!form) return;
    event.preventDefault();
    const formKind = form.dataset.pkfForm;
    if (formKind === "ipr") void pkfSubmitIpr(form);
    else if (formKind === "ipr-lookup") void pkfLookupIpr(form);
    else if (formKind === "affiliate") void pkfSubmitAffiliate(form);
  });
}
function pkfFormError(form, message) {
  const slot = form.querySelector("[data-pkf-error]");
  if (slot) {
    slot.textContent = message;
    slot.hidden = false;
  }
}
function pkfValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

/* ---------- IPR: /commerce.html?view=ipr ----------
   Live IPP platform (ipp.aidcgroup.net, per scan/ali-live-map.md) has
   4 steps — Account Registration, IPR Authentication, Notice
   Submission, Status Check. Slice B4 wires all four to the server:
   POST /ipr {right_type, holder_name, contact_email, listing,
   description 20–2000 chars, evidence_urls[] ≤ 5 http(s) URLs} →
   201 {ref: "NK-IPR-…", status: "received"}; GET /ipr/:ref is the
   owner-only status lookup (a non-owner gets 404, never 403);
   GET /ipr lists your own reports. Evidence is URLs only — there is
   no file upload. Reports are filed under your account, so the form
   needs sign-in. Notices saved on this device before the endpoint
   existed (localStorage "ipr-reports") were never sent anywhere and
   are listed separately as unsubmitted drafts.
   Loop 3 (W4): the resolution path is real now — PATCH /ipr/:ref
   (admin-only) moves a report received → under_review →
   action_taken | rejected | closed, and GET /admin/ipr is the admin
   review queue. Before that, nothing could ever move a report out of
   `received`, so the old "reviewable by Nook / listing can be taken
   down" line was a promise with no mechanism. The page now states
   the real states and that there is still no admin review dashboard
   (admins review via the API) — that dashboard is a needs-decision
   item, not something pretended to exist. */
function iprStatusMeaning(status) {
  return {
    received: t("received — filed, waiting for a Nook admin to pick it up", "প্রাপ্ত — জমা হয়েছে, নুকের অ্যাডমিন দেখার অপেক্ষায়"),
    under_review: t("under review — a Nook admin is checking the claim and the listing", "পর্যালোচনাধীন — নুকের অ্যাডমিন অভিযোগ ও পণ্যটি যাচাই করছেন"),
    action_taken: t("action taken — the claim was upheld and the listing was actioned", "ব্যবস্থা নেওয়া হয়েছে — অভিযোগ সত্য প্রমাণিত, পণ্যের বিরুদ্ধে ব্যবস্থা নেওয়া হয়েছে"),
    rejected: t("rejected — the claim did not hold; the listing stays", "খারিজ — অভিযোগ টেকেনি; পণ্যটি থাকবে"),
    closed: t("closed — closed without action (for example withdrawn or a duplicate)", "বন্ধ — ব্যবস্থা ছাড়াই বন্ধ (যেমন প্রত্যাহার করা বা একই অভিযোগ দুবার)"),
  }[status] ?? status;
}
function pkfIprMineHTML(reports, legacy) {
  const rows = (reports ?? []).map(
    (d) =>
      `<li><strong>${esc(d.ref)}</strong> — ${esc(d.right_type)} · ${esc(d.holder_name)} · ${esc(String(d.created_at ?? "").slice(0, 10))} · ${t("status:", "অবস্থা:")} <strong class="ipr-status">${esc(d.status)}</strong></li>`,
  );
  const legacyRows = (legacy ?? []).map(
    (d) =>
      `<li><strong>${esc(d.ref)}</strong> — ${esc(d.type)} · ${esc(d.holder)} · ${esc(String(d.created_at ?? "").slice(0, 10))}<br><span class="muted">${t("Saved on this device only — never submitted. File it again with the form above.", "শুধু এই ডিভাইসে সংরক্ষিত — জমা দেওয়া হয়নি। উপরের ফর্ম দিয়ে আবার জমা দিন।")}</span></li>`,
  );
  if (!rows.length && !legacyRows.length)
    return `<p class="muted">${t("No IPR reports yet.", "এখনো কোনো আইপিআর প্রতিবেদন নেই।")}</p>`;
  return `<ul class="pkf-list ipr-report-list">${rows.join("")}${legacyRows.join("")}</ul>`;
}
async function iprPage() {
  pkfDeferBind("ipr");
  pkfDeferBind("ipr-lookup");
  let reports = null;
  try {
    const c = await loadCommerce();
    if (c.isLoggedIn?.() && typeof c.store?.listIpr === "function") {
      const pg = await c.store.listIpr({ page: 1, per_page: 20 });
      reports = Array.isArray(pg) ? pg : (pg?.items ?? []);
    }
  } catch { reports = null; }
  const legacy = read("ipr-reports", []);
  /* Loop 23 F3 P1: same late-repaint race as the Loop 22
     seller-register P1 — snapshot live typing BEFORE building this
     paint's HTML (the awaits above left the previous paint's form in
     the DOM, so the user may already have typed into it; a snapshot
     taken before the awaits would miss that). See snapshotLiveForm
     above quoteForm. */
  const iprSnap = snapshotLiveForm('form[data-pkf-form="ipr"]');
  const lookupSnap = snapshotLiveForm('form[data-pkf-form="ipr-lookup"]');
  refocusLiveField('form[data-pkf-form="ipr"]', iprSnap.focus);
  refocusLiveField('form[data-pkf-form="ipr-lookup"]', lookupSnap.focus);
  const iprRightType = ["trademark", "copyright", "patent"].includes(iprSnap.values.right_type) ? iprSnap.values.right_type : "trademark";
  return (
    `<nav class="crumb" aria-label="${local("Breadcrumb")}"><a href="/">${esc(local("Home"))}</a><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg><a href="/commerce.html?view=help">${esc(local("Help Center"))}</a><svg class="nk-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg><span>${esc(t("Report IPR infringement", "আইপিআর লঙ্ঘনের অভিযোগ জানান"))}</span></nav>` +
    `<section class="ipr-hero"><div class="ipr-hero-copy"><h1>${t("Report IPR infringement", "আইপিআর লঙ্ঘনের অভিযোগ জানান")}</h1><p>${t("If a listing on Nook infringes your trademark, copyright or patent, tell us here. Nook removes listings that break the rules — see Terms of Use §6.", "নুকে কোনো পণ্য আপনার ট্রেডমার্ক, কপিরাইট বা পেটেন্ট লঙ্ঘন করলে এখানে জানান। নিয়ম ভাঙা পণ্য নুক সরিয়ে দেয় — ব্যবহারের শর্তাবলি §6 দেখুন।")}</p></div><div class="ipr-hero-art" aria-hidden="true"><svg class="ipr-hero-svg" viewBox="0 0 300 190" aria-hidden="true" focusable="false"><ellipse cx="205" cy="150" rx="120" ry="52" fill="#FFE3D4"/><g transform="rotate(-10 78 82)"><rect x="38" y="28" width="80" height="108" rx="8" fill="#fff" stroke="#F3D9CB"/><rect x="52" y="44" width="52" height="34" rx="4" fill="#EDEDF0"/><circle cx="66" cy="56" r="6" fill="#C9C9D1"/><path d="M52 78l16-14 12 10 10-8 14 12z" fill="#C9C9D1"/><rect x="52" y="92" width="52" height="6" rx="3" fill="#E3E3E8"/><rect x="52" y="104" width="40" height="6" rx="3" fill="#E3E3E8"/></g><g transform="rotate(9 238 74)"><rect x="202" y="22" width="72" height="98" rx="8" fill="#fff" stroke="#F3D9CB"/><rect x="215" y="36" width="46" height="30" rx="4" fill="#EDEDF0"/><circle cx="227" cy="47" r="5" fill="#C9C9D1"/><path d="M215 66l14-12 10 8 9-7 13 11z" fill="#C9C9D1"/><rect x="215" y="78" width="46" height="6" rx="3" fill="#E3E3E8"/><rect x="215" y="90" width="34" height="6" rx="3" fill="#E3E3E8"/></g><path d="M160 18l52 18v46c0 38-22 62-52 76-30-14-52-38-52-76V36z" fill="#FFF1E9" stroke="#F45116" stroke-width="9" stroke-linejoin="round"/><circle cx="160" cy="86" r="27" fill="none" stroke="#F45116" stroke-width="7"/><text x="160" y="99" text-anchor="middle" font-family="Jakarta,system-ui,sans-serif" font-size="34" font-weight="800" fill="#F45116">C</text></svg></div></section>` +
    `<div class="ipr-layout">` +
    `<section class="surface pad ipr-steps-card"><h2>${t("How reporting works — 4 steps", "অভিযোগ যেভাবে কাজ করে — ৪ ধাপ")}</h2><p class="muted">${t("Nook follows the same four steps as the live IPP platform:", "নুক লাইভ IPP প্ল্যাটফর্মের একই চার ধাপ অনুসরণ করে:")}</p><ol class="ipr-steps"><li><span class="ipr-step-num" aria-hidden="true">1</span><div><strong>${t("Account Registration", "অ্যাকাউন্ট নিবন্ধন")}</strong><span>${t("Sign in to your Nook account — reports are filed under your account.", "আপনার নুক অ্যাকাউন্টে সাইন ইন করুন — প্রতিবেদন আপনার অ্যাকাউন্টে জমা হয়।")}</span></div></li><li><span class="ipr-step-num" aria-hidden="true">2</span><div><strong>${t("IPR Authentication", "আইপিআর যাচাইকরণ")}</strong><span>${t("Show you hold the right: give the rights-holder name below and link evidence (registration, licence or publication proof) — up to 5 links.", "প্রমাণ করুন অধিকার আপনার: নিচে অধিকারীর নাম দিন ও প্রমাণের লিংক দিন (নিবন্ধন, লাইসেন্স বা প্রকাশনার প্রমাণ) — সর্বোচ্চ ৫টি লিংক।")}</span></div></li><li><span class="ipr-step-num" aria-hidden="true">3</span><div><strong>${t("Notice Submission", "বিজ্ঞপ্তি জমা")}</strong><span>${t("Submit the notice with this form. It is sent to Nook and you get a reference number starting NK-IPR-… Keep it.", "এই ফর্ম দিয়ে বিজ্ঞপ্তি জমা দিন। এটি নুকে পাঠানো হবে এবং আপনি NK-IPR-… দিয়ে শুরু হওয়া একটি রেফারেন্স নম্বর পাবেন। এটি রাখুন।")}</span></div></li><li><span class="ipr-step-num" aria-hidden="true">4</span><div><strong>${t("Status Check", "অবস্থা যাচাই")}</strong><span>${t("Check back with your reference number using the lookup below. Your submitted reports are listed under “My reports”.", "নিচের অনুসন্ধান দিয়ে আপনার রেফারেন্স নম্বর দিয়ে আবার দেখুন। আপনার জমা দেওয়া প্রতিবেদন “আমার প্রতিবেদন”-এ তালিকাভুক্ত থাকে।")}</span></div></li></ol><div class="ipr-commit"><svg class="ipr-commit-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 3l7 2.5V11c0 4.6-3 7.7-7 9.5C8 18.7 5 15.6 5 11V5.5z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="m9 11.5 2 2 4-4.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg><div><strong>${t("Our Commitment", "আমাদের অঙ্গীকার")}</strong><p>${t("We take intellectual property rights seriously and are committed to protecting creators, brands and rights owners.", "আমরা মেধাস্বত্বকে গুরুত্ব দিই এবং স্রষ্টা, ব্র্যান্ড ও অধিকারীদের সুরক্ষায় প্রতিশ্রুতিবদ্ধ।")}</p></div></div></section>` +
    `<section class="surface pad ipr-form-card"><h2>${t("Submit a notice", "বিজ্ঞপ্তি জমা দিন")}</h2><p class="muted ipr-form-sub">${t("Please provide the required information to report intellectual property infringement.", "মেধাস্বত্ব লঙ্ঘনের অভিযোগ জানাতে প্রয়োজনীয় তথ্য দিন।")}</p><div id="pkf-ipr-form-wrap"><form class="suite-form ipr-form" data-pkf-form="ipr" novalidate><div class="ipr-row"><label><span class="ipr-label-text">${t("IPR type", "আইপিআর ধরন")} <span class="ipr-req" aria-hidden="true">*</span></span><select name="right_type" required><option value="trademark"${iprRightType === "trademark" ? " selected" : ""}>${t("Trademark", "ট্রেডমার্ক")}</option><option value="copyright"${iprRightType === "copyright" ? " selected" : ""}>${t("Copyright", "কপিরাইট")}</option><option value="patent"${iprRightType === "patent" ? " selected" : ""}>${t("Patent", "পেটেন্ট")}</option></select></label><label><span class="ipr-label-text">${t("Rights-holder name", "অধিকারীর নাম")} <span class="ipr-req" aria-hidden="true">*</span></span><input name="holder_name" required maxlength="200" placeholder="${t("Person or company that owns the right", "যে ব্যক্তি বা প্রতিষ্ঠান অধিকারের মালিক")}" value="${esc(iprSnap.values.holder_name ?? "")}"></label></div><div class="ipr-row"><label><span class="ipr-label-text">${t("Contact email", "যোগাযোগের ইমেইল")} <span class="ipr-req" aria-hidden="true">*</span></span><input name="contact_email" type="email" required maxlength="200" placeholder="you@example.com" value="${esc(iprSnap.values.contact_email ?? "")}"></label><label><span class="ipr-label-text">${t("Listing URL or product", "পণ্যের URL বা পণ্য")} <span class="ipr-req" aria-hidden="true">*</span></span><input name="listing" required maxlength="500" placeholder="${t("Paste the Nook listing link, or the product name / ID", "নুক পণ্যের লিংক, অথবা পণ্যের নাম / ID পেস্ট করুন")}" value="${esc(iprSnap.values.listing ?? "")}"></label></div><label><span class="ipr-label-text">${t("Description", "বিবরণ")} <span class="ipr-req" aria-hidden="true">*</span></span><textarea name="description" required rows="4" maxlength="2000" placeholder="${t("What is infringed, and how? At least 20 characters.", "কী লঙ্ঘন হয়েছে, কীভাবে? অন্তত ২০ অক্ষর।")}">${esc(iprSnap.values.description ?? "")}</textarea></label><label><span class="ipr-label-text">${t("Evidence links (optional)", "প্রমাণের লিংক (ঐচ্ছিক)")}</span><textarea name="evidence_urls" rows="3" maxlength="2500" placeholder="${t("One http(s) link per line, up to 5 — e.g. your registration or publication page", "প্রতি লাইনে একটি http(s) লিংক, সর্বোচ্চ ৫টি — যেমন আপনার নিবন্ধন বা প্রকাশনার পাতা")}">${esc(iprSnap.values.evidence_urls ?? "")}</textarea><small class="muted">${t("Evidence is links only — Nook takes no file uploads here. Up to 5 http(s) URLs.", "প্রমাণ শুধু লিংক — নুক এখানে কোনো ফাইল আপলোড নেয় না। সর্বোচ্চ ৫টি http(s) URL।")}</small></label><p class="pkf-error" data-pkf-error role="alert" hidden></p><button class="solid ipr-submit" type="submit">${t("Submit IPR notice", "আইপিআর বিজ্ঞপ্তি জমা দিন")}</button><p class="muted ipr-form-note"><small>${t("Filed under your Nook account. You need to be signed in — the form asks you to sign in if you are not.", "আপনার নুক অ্যাকাউন্টে জমা হবে। আপনাকে সাইন ইন থাকতে হবে — সাইন ইন না থাকলে ফর্ম সাইন ইন করতে বলবে।")}</small></p></form></div></section>` +
    `</div>` +
    `<div class="ipr-below">` +
    `<section class="surface pad ipr-card"><h2>${t("Check a report's status", "প্রতিবেদনের অবস্থা দেখুন")}</h2><form class="suite-form ipr-lookup-form" data-pkf-form="ipr-lookup" novalidate><label><span class="ipr-label-text">${t("Reference number", "রেফারেন্স নম্বর")} <span class="ipr-req" aria-hidden="true">*</span></span><input name="ref" required maxlength="40" placeholder="NK-IPR-XXXXXXXX" value="${esc(lookupSnap.values.ref ?? "")}"></label><button class="solid ipr-check-btn" type="submit">${t("Check status", "অবস্থা দেখুন")}</button><p class="pkf-error" data-pkf-error role="alert" hidden></p></form><div id="pkf-ipr-lookup-result" aria-live="polite"></div><p class="muted"><small>${t("Only the reporter (and Nook admins) can read a report — any other reference shows “not found”.", "শুধু অভিযোগকারী (এবং নুকের অ্যাডমিন) প্রতিবেদন পড়তে পারেন — অন্য কোনো রেফারেন্সে “পাওয়া যায়নি” দেখাবে।")}</small></p></section>` +
    `<section class="surface pad ipr-card"><h2>${t("My reports", "আমার প্রতিবেদন")}</h2><p class="muted">${t("Status meanings: received — filed, waiting for review · under review — an admin is checking it · action taken — claim upheld, listing actioned · rejected — claim did not hold · closed — closed without action. A resolved report (action taken, rejected or closed) is final and cannot change again.", "অবস্থার অর্থ: প্রাপ্ত — জমা হয়েছে, পর্যালোচনার অপেক্ষায় · পর্যালোচনাধীন — অ্যাডমিন যাচাই করছেন · ব্যবস্থা নেওয়া হয়েছে — অভিযোগ সত্য প্রমাণিত, পণ্যের বিরুদ্ধে ব্যবস্থা নেওয়া হয়েছে · খারিজ — অভিযোগ টেকেনি · বন্ধ — ব্যবস্থা ছাড়াই বন্ধ। সমাধান হওয়া প্রতিবেদন (ব্যবস্থা নেওয়া, খারিজ বা বন্ধ) চূড়ান্ত এবং আর বদলাবে না।")}</p><div id="pkf-ipr-mine">${reports === null ? `<p class="muted">${t("Sign in to see the reports filed under your account.", "আপনার অ্যাকাউন্টে জমা দেওয়া প্রতিবেদন দেখতে সাইন ইন করুন।")}</p>` : pkfIprMineHTML(reports, legacy)}</div></section>` +
    `<section class="surface pad ipr-card"><h2>${t("What happens next", "এরপর কী হবে")}</h2><p>${t("Your notice is filed with status <strong>received</strong>. A Nook admin reviews it through the IPR review queue (received → under review → action taken, rejected or closed) — the listing is actioned only if the claim is upheld. There is no promised review time: Nook publishes no 24–72 hour turnaround, and there is no admin review dashboard yet — admins review reports through the review API, and a dashboard for that queue is still to be decided. Check your report's status any time with the lookup above or under “My reports”.", "আপনার বিজ্ঞপ্তি <strong>প্রাপ্ত</strong> অবস্থায় জমা হবে। নুকের অ্যাডমিন আইপিআর পর্যালোচনা সারিতে এটি দেখবেন (প্রাপ্ত → পর্যালোচনাধীন → ব্যবস্থা নেওয়া, খারিজ বা বন্ধ) — অভিযোগ সত্য প্রমাণিত হলেই পণ্যের বিরুদ্ধে ব্যবস্থা নেওয়া হবে। কোনো নির্দিষ্ট পর্যালোচনার সময় দেওয়া হয় না: নুক ২৪–৭২ ঘণ্টার সময়সীমা দেয় না, এবং অ্যাডমিন পর্যালোচনার ড্যাশবোর্ড এখনো নেই — অ্যাডমিনরা পর্যালোচনা API দিয়ে প্রতিবেদন দেখেন, আর সেই সারির ড্যাশবোর্ড এখনো সিদ্ধান্ত হয়নি। উপরের অনুসন্ধান বা “আমার প্রতিবেদন” দিয়ে যেকোনো সময় আপনার প্রতিবেদনের অবস্থা দেখুন।")} ${t("You can also raise the same issue through the ", "একই বিষয় আপনি এখান দিয়েও জানাতে পারেন: ")}<a class="quiet" href="/commerce.html?view=help">${local("Help Center")}</a> ${t("or open a dispute from an order at ", "অথবা অর্ডার থেকে বিরোধ খুলুন: ")}<a class="quiet" href="/commerce.html?view=disputes-reports">${t("Disputes & Reports", "বিরোধ ও প্রতিবেদন")}</a>.</p></section></div>`
  );
}
async function pkfSubmitIpr(form) {
  const data = new FormData(form);
  const rightType = String(data.get("right_type") ?? "");
  const holderName = String(data.get("holder_name") ?? "").trim();
  const contactEmail = String(data.get("contact_email") ?? "").trim();
  const listing = String(data.get("listing") ?? "").trim();
  const description = String(data.get("description") ?? "").trim();
  const evidenceUrls = String(data.get("evidence_urls") ?? "")
    .split(/\r?\n/)
    .map((u) => u.trim())
    .filter(Boolean);
  if (!["trademark", "copyright", "patent"].includes(rightType)) return pkfFormError(form, t("Choose the IPR type.", "আইপিআর ধরন বেছে নিন।"));
  if (!holderName) return pkfFormError(form, t("Enter the rights-holder name.", "অধিকারীর নাম লিখুন।"));
  if (!pkfValidEmail(contactEmail)) return pkfFormError(form, t("Enter a valid contact email.", "সঠিক যোগাযোগের ইমেইল লিখুন।"));
  if (!listing) return pkfFormError(form, t("Enter the listing URL or product name.", "পণ্যের URL বা পণ্যের নাম লিখুন।"));
  if (description.length < 20 || description.length > 2000) return pkfFormError(form, t("Describe the infringement in 20–2000 characters.", "লঙ্ঘনটি ২০–২০০০ অক্ষরে বর্ণনা করুন।"));
  const dedupedEvidence = [...new Set(evidenceUrls)];
  if (dedupedEvidence.length > 5) return pkfFormError(form, t("At most 5 evidence links are allowed.", "সর্বোচ্চ ৫টি প্রমাণের লিংক দেওয়া যাবে।"));
  for (const u of dedupedEvidence) {
    let parsed = null;
    try { parsed = new URL(u); } catch { parsed = null; }
    if (!parsed || !/^https?:$/.test(parsed.protocol) || !parsed.hostname.includes(".")) return pkfFormError(form, t(`Evidence links must be full web addresses with a site name, e.g. https://example.com/proof — check “${u}”.`, `প্রমাণের লিংক সম্পূর্ণ ওয়েব ঠিকানা হতে হবে, যেমন https://example.com/proof — “${u}” দেখুন।`));
  }
  const c = await loadCommerce();
  if (!(await ensureLoggedIn())) return;
  let report;
  try {
    report = await c.store.submitIpr({
      right_type: rightType,
      holder_name: holderName,
      contact_email: contactEmail,
      listing: listing.slice(0, 500),
      description: description.slice(0, 2000),
      evidence_urls: dedupedEvidence,
    });
  } catch (e) {
    return pkfFormError(form, apiErrorMessage(e));
  }
  const wrap = document.getElementById("pkf-ipr-form-wrap");
  if (wrap)
    wrap.innerHTML = `<div class="pkf-confirm"><h3>${t(`Notice submitted — reference ${esc(report.ref)}`, `বিজ্ঞপ্তি জমা হয়েছে — রেফারেন্স ${esc(report.ref)}`)}</h3><p>${t(`Your IPR notice (${esc(rightType)} — ${esc(holderName)}) is filed with Nook, status <strong>${esc(report.status)}</strong>. Keep the reference number <strong>${esc(report.ref)}</strong> — use the status lookup below to check it later.`, `আপনার আইপিআর বিজ্ঞপ্তি (${esc(rightType)} — ${esc(holderName)}) নুকে জমা হয়েছে, অবস্থা <strong>${esc(report.status)}</strong>। রেফারেন্স নম্বর <strong>${esc(report.ref)}</strong> রাখুন — পরে দেখতে নিচের অবস্থা অনুসন্ধান ব্যবহার করুন।`)}</p><p><a class="quiet" href="/commerce.html?view=ipr">${t("File another notice", "আরেকটি বিজ্ঞপ্তি জমা দিন")}</a></p></div>`;
  const mineSlot = document.getElementById("pkf-ipr-mine");
  if (mineSlot) {
    try {
      const pg = await c.store.listIpr({ page: 1, per_page: 20 });
      mineSlot.innerHTML = pkfIprMineHTML(Array.isArray(pg) ? pg : (pg?.items ?? []), read("ipr-reports", []));
    } catch { /* the confirm above already shows the new report */ }
  }
}
async function pkfLookupIpr(form) {
  const data = new FormData(form);
  const ref = String(data.get("ref") ?? "").trim();
  const slot = document.getElementById("pkf-ipr-lookup-result");
  if (!ref) return pkfFormError(form, t("Enter a reference number.", "রেফারেন্স নম্বর লিখুন।"));
  const c = await loadCommerce();
  if (!(await ensureLoggedIn())) {
    /* G3 Loop 5: a logged-out lookup used to return silently — the
       page never changed. Say so in the result slot (the sign-in
       dialog opens alongside via requireAuth). */
    if (slot)
      slot.innerHTML = `<p>${t("Sign in to check your report — IPR reports belong to the account that filed them.", "আপনার প্রতিবেদন দেখতে সাইন ইন করুন — আইপিআর প্রতিবেদন সেই অ্যাকাউন্টের, যে জমা দিয়েছে।")} <button type="button" class="solid" data-do="sign-in">${t("Sign in", "সাইন ইন")}</button></p>`;
    return;
  }
  try {
    const report = await c.store.getIpr(ref);
    if (slot)
      slot.innerHTML = `<p class="ipr-lookup-result"><strong>${esc(report.ref)}</strong> — ${esc(report.right_type)} · ${esc(report.holder_name)} · ${t("filed", "জমা")} ${esc(String(report.created_at ?? "").slice(0, 10))} · ${t("status:", "অবস্থা:")} <strong>${esc(iprStatusMeaning(report.status))}</strong></p>`;
  } catch (e) {
    if (slot) slot.innerHTML = `<p class="muted">${esc(apiErrorStatus(e) === 404 ? t("No report with that reference number (or it belongs to another account).", "এই রেফারেন্স নম্বরে কোনো প্রতিবেদন নেই (অথবা এটি অন্য অ্যাকাউন্টের)।") : apiErrorMessage(e))}</p>`;
  }
}

/* ---------- Transparency Center: /commerce.html?view=transparency ----------
   Mirrors the live AliExpress Transparency Center nav (Home / Policies /
   Reports / Tools / Ad Repository) and sections (Policies, Reports,
   Enforcement Actions, Tools, DSA-related Information) — with honest
   Nook content. No DSA compliance is claimed (EU law; Nook is a
   Bangladesh marketplace under Bangladesh law). No DSA audit reports
   exist for Nook, so none are linked; the Reports section shows a real
   first transparency report from live API counts instead. Enforcement
   Actions shows an honest empty state, not a disabled "coming soon"
   button. The ad repository lists live campaigns only if the API can
   supply them — it cannot (seller campaigns are browser-local), so it
   shows an honest empty state. */
async function transparencyPage() {
  const counts = await pkfCounts();
  const reportRows = counts.live
    ? `<tr><td>${t("Live listings", "লাইভ পণ্য")}</td><td>${esc(String(counts.listings))}</td></tr><tr><td>${t("Active stores", "সক্রিয় দোকান")}</td><td>${esc(String(counts.stores))}</td></tr><tr><td>${t("Orders placed", "অর্ডার দেওয়া হয়েছে")}</td><td>${esc(String(counts.orders))}</td></tr><tr><td>${t("Reviews", "রিভিউ")}</td><td>${esc(String(counts.reviews))}</td></tr><tr><td>${t("Browseable departments", "দেখা যায় এমন বিভাগ")}</td><td>${esc(String(counts.departments))}</td></tr>`
    : `<tr><td>${t("Live listings", "লাইভ পণ্য")}</td><td>${t("Not available right now — the Nook server could not be reached.", "এখন উপলব্ধ নয় — নুক সার্ভারে পৌঁছানো যাচ্ছে না।")}</td></tr><tr><td>${t("Active stores", "সক্রিয় দোকান")}</td><td>${t("Not available right now.", "এখন উপলব্ধ নয়।")}</td></tr><tr><td>${t("Orders placed", "অর্ডার দেওয়া হয়েছে")}</td><td>${t("Not available right now.", "এখন উপলব্ধ নয়।")}</td></tr><tr><td>${t("Reviews", "রিভিউ")}</td><td>${t("Not available right now.", "এখন উপলব্ধ নয়।")}</td></tr><tr><td>${t("Browseable departments", "দেখা যায় এমন বিভাগ")}</td><td>${esc(String(counts.departments))}</td></tr>`;
  return (
    pkfCrumb(t("Transparency Center", "স্বচ্ছতা কেন্দ্র")) +
    pkfHeading(
      t("Nook Transparency Center", "নুক স্বচ্ছতা কেন্দ্র"),
      t("How Nook sets its rules, enforces them, and reports on it — in plain language, with real numbers from the live marketplace.", "নুক কীভাবে তার নিয়ম ঠিক করে, প্রয়োগ করে এবং তা নিয়ে প্রতিবেদন দেয় — সহজ ভাষায়, লাইভ মার্কেটপ্লেসের আসল সংখ্যাসহ।"),
    ) +
    `<nav class="pkf-nav" aria-label="${t("Transparency Center sections", "স্বচ্ছতা কেন্দ্রের বিভাগ")}"><a href="#pkf-policies">${t("Policies", "নীতিমালা")}</a><a href="#pkf-reports">${t("Reports", "প্রতিবেদন")}</a><a href="#pkf-enforcement">${t("Enforcement Actions", "প্রয়োগমূলক ব্যবস্থা")}</a><a href="#pkf-tools">${t("Tools", "সরঞ্জাম")}</a><a href="#pkf-ads">${t("Ad Repository", "বিজ্ঞাপন সংগ্রহশালা")}</a><a href="#pkf-dsa">${t("DSA-related Information", "DSA-সংক্রান্ত তথ্য")}</a></nav>` +
    `<div class="policy-body">` +
    `<section class="surface pad" id="pkf-policies"><h2>${t("Policies", "নীতিমালা")}</h2><p>${t("The rules that govern buying and selling on Nook:", "নুকে কেনা-বেচা যে নিয়মে চলে:")}</p><ul class="pkf-list"><li><a href="/terms.html" style="text-decoration:underline">${t("Terms of Use", "ব্যবহারের শর্তাবলি")}</a> — ${t("accounts, buying, selling, the 5% fee on completed orders, and what may not be sold.", "অ্যাকাউন্ট, কেনা, বেচা, সম্পন্ন অর্ডারে ৫% ফি, এবং যা বিক্রি করা যাবে না।")}</li><li><a href="/privacy.html" style="text-decoration:underline">${t("Privacy Policy", "গোপনীয়তা নীতি")}</a> — ${t("what Nook stores, what it never collects, and how to delete your data.", "নুক কী সংরক্ষণ করে, কী কখনো সংগ্রহ করে না, এবং আপনার তথ্য কীভাবে মুছবেন।")}</li><li><a href="/accessibility.html" style="text-decoration:underline">${t("Accessibility statement", "অ্যাক্সেসিবিলিটি বিবৃতি")}</a> — ${t("keyboard shortcuts, skip links, reduced motion, and how to report an access problem.", "কীবোর্ড শর্টকাট, স্কিপ লিংক, কম মোশন, এবং অ্যাক্সেস সমস্যা কীভাবে জানাবেন।")}</li><li><a href="/commerce.html?view=returns-policy" style="text-decoration:underline">${t("Return & refund policy", "ফেরত ও রিফান্ড নীতি")}</a> — ${t("Buyer Protection covers 15 days after delivery for general issues and 90 days for non-receipt; refunds typically take 3–10 working days.", "ক্রেতা সুরক্ষা ডেলিভারির পর সাধারণ সমস্যার জন্য ১৫ দিন এবং না পাওয়ার ক্ষেত্রে ৯০ দিন পর্যন্ত — রিফান্ডে সাধারণত ৩–১০ কর্মদিবস লাগে।")}</li><li><a href="/commerce.html?view=ipr" style="text-decoration:underline">${t("Intellectual Property Rules", "মেধাস্বত্ব নিয়ম")}</a> — ${t("report IPR infringement; counterfeit and infringing listings are removed.", "আইপিআর লঙ্ঘনের অভিযোগ জানান; নকল ও লঙ্ঘনকারী পণ্য সরিয়ে দেওয়া হয়।")}</li></ul></section>` +
    `<section class="surface pad" id="pkf-reports"><h2>${t("Reports", "প্রতিবেদন")}</h2><p class="muted">${t("Nook's first transparency report — generated just now from live marketplace data. Nook publishes no DSA audit reports: the DSA is EU law and Nook is a Bangladesh marketplace, so those reports do not exist for Nook and are not linked here.", "নুকের প্রথম স্বচ্ছতা প্রতিবেদন — লাইভ মার্কেটপ্লেসের তথ্য থেকে এইমাত্র তৈরি। নুক কোনো DSA অডিট প্রতিবেদন প্রকাশ করে না: DSA ইউরোপীয় ইউনিয়নের আইন এবং নুক বাংলাদেশের মার্কেটপ্লেস, তাই সেই প্রতিবেদন নুকের জন্য নেই এবং লিংকও দেওয়া হয়নি।")}</p><div class="policy-table-wrap"><table class="commerce-table policy-table"><thead><tr><th scope="col">${t("Measure", "পরিমাপ")}</th><th scope="col">${t("Count", "সংখ্যা")}</th></tr></thead><tbody>${reportRows}</tbody></table></div><p class="muted"><small>${t("Counts are live at the time you opened this page, from GET /public/stats. Dispute totals are not shown — there is no public reporting endpoint for them; they arrive with the reporting API, not as estimates.", "আপনি পাতাটি খোলার সময়ের লাইভ সংখ্যা, GET /public/stats থেকে। বিরোধের মোট দেখানো হয় না — এর জন্য কোনো পাবলিক প্রতিবেদন এন্ডপয়েন্ট নেই; রিপোর্টিং API এলে আসবে, অনুমান হিসেবে নয়।")}</small></p></section>` +
    `<section class="surface pad" id="pkf-enforcement"><h2>${t("Enforcement Actions", "প্রয়োগমূলক ব্যবস্থা")}</h2><div class="pkf-empty"><strong>${t("No enforcement actions to report yet.", "এখনো জানানোর মতো কোনো প্রয়োগমূলক ব্যবস্থা নেই।")}</strong><p class="muted">${t("Nook has not taken a published enforcement action — no listing takedown, store suspension or account action — in the period this report covers. When one happens, it will be listed here with the date, the rule broken, and the action taken.", "এই প্রতিবেদনের সময়কালে নুক কোনো প্রকাশিত প্রয়োগমূলক ব্যবস্থা নেয়নি — পণ্য সরানো, দোকান স্থগিত বা অ্যাকাউন্ট ব্যবস্থা কিছুই নয়। যখন হবে, তারিখ, ভাঙা নিয়ম ও নেওয়া ব্যবস্থাসহ এখানে তালিকাভুক্ত হবে।")}</p></div></section>` +
    `<section class="surface pad" id="pkf-tools"><h2>${t("Tools", "সরঞ্জাম")}</h2><ul class="pkf-list"><li><strong>${t("Open Research & Transparency", "উন্মুক্ত গবেষণা ও স্বচ্ছতা")}</strong> — ${t("Nook does not publish a research dataset yet. Catalogue counts above are the public figures available today.", "নুক এখনো কোনো গবেষণা ডেটাসেট প্রকাশ করে না। উপরের ক্যাটালগ সংখ্যাই আজকের উপলব্ধ পাবলিক তথ্য।")}</li><li><strong>${t("Advertising transparency repository", "বিজ্ঞাপন স্বচ্ছতা সংগ্রহশালা")}</strong> — ${t("see the ", "দেখুন: ")}<a href="#pkf-ads" style="text-decoration:underline">${t("Ad Repository", "বিজ্ঞাপন সংগ্রহশালা")}</a> ${t("below.", "নিচে।")}</li><li><strong>${t("Appeal / report channel", "আপিল / অভিযোগের মাধ্যম")}</strong> — <a href="/commerce.html?view=ipr" style="text-decoration:underline">${t("Report IPR infringement", "আইপিআর লঙ্ঘনের অভিযোগ জানান")}</a> · <a href="/commerce.html?view=disputes-reports" style="text-decoration:underline">${t("Disputes & Reports", "বিরোধ ও প্রতিবেদন")}</a> ${t("(open a dispute from an order)", "(অর্ডার থেকে বিরোধ খুলুন)")} · <a href="/commerce.html?view=help" style="text-decoration:underline">${local("Help Center")}</a>.</li></ul></section>` +
    `<section class="surface pad" id="pkf-ads"><h2>${t("Ad Repository", "বিজ্ঞাপন সংগ্রহশালা")}</h2><div class="pkf-empty"><strong>${t("No active advertising campaigns to list.", "তালিকাভুক্ত করার মতো কোনো সক্রিয় বিজ্ঞাপন ক্যাম্পেইন নেই।")}</strong><p class="muted">${t("Nook cannot list live campaigns yet: seller campaigns are currently saved in each seller's own browser, not on the Nook server, so there is no marketplace-wide campaign list to show. A server-side campaign list — and with it, a real ad repository — is Phase 3 work. Sponsored listings, when they exist, carry an “Ad” label on the listing itself.", "নুক এখনো লাইভ ক্যাম্পেইন তালিকাভুক্ত করতে পারে না: বিক্রেতাদের ক্যাম্পেইন এখন প্রত্যেক বিক্রেতার নিজের ব্রাউজারে সংরক্ষিত, নুক সার্ভারে নয়, তাই মার্কেটপ্লেসজুড়ে কোনো ক্যাম্পেইন তালিকা দেখানো যায় না। সার্ভার-ভিত্তিক ক্যাম্পেইন তালিকা — এবং তার সঙ্গে আসল বিজ্ঞাপন সংগ্রহশালা — পর্যায় ৩-এর কাজ। স্পনসর করা পণ্য থাকলে পণ্যের উপরেই “বিজ্ঞাপন” লেবেল থাকবে।")}</p></div></section>` +
    `<section class="surface pad" id="pkf-dsa"><h2>${t("DSA-related Information", "DSA-সংক্রান্ত তথ্য")}</h2><p>${t("The Digital Services Act (DSA) is European Union law. Nook Market is a marketplace for Bangladesh, operating under Bangladesh law — the DSA does not apply to Nook, and Nook does not claim DSA compliance. If Nook ever serves customers in the EU, this section will carry the DSA information that law requires. Until then, the rules that do apply are the ones in the ", "ডিজিটাল সার্ভিসেস অ্যাক্ট (DSA) ইউরোপীয় ইউনিয়নের আইন। নুক মার্কেট বাংলাদেশের মার্কেটপ্লেস, বাংলাদেশের আইনে চলে — DSA নুকের ক্ষেত্রে প্রযোজ্য নয়, এবং নুক DSA মেনে চলার দাবি করে না। নুক কখনো EU-তে গ্রাহকদের সেবা দিলে এই বিভাগে সেই আইনের প্রয়োজনীয় DSA তথ্য থাকবে। ততদিন যে নিয়ম প্রযোজ্য তা আছে ")}<a class="quiet" href="/terms.html">${t("Terms of Use", "ব্যবহারের শর্তাবলি")}</a> ${t("and", "ও")} <a class="quiet" href="/privacy.html">${t("Privacy Policy", "গোপনীয়তা নীতি")}</a> ${t("above.", "উপরে।")}</p></section></div>`
  );
}

/* ---------- Affiliate programme: /commerce.html?view=affiliate ----------
   Buyer-facing page mirroring the live Affiliate Portals structure
   (hero "Promote, earn and grow", 4 steps, 8 channels, 4 FAQs,
   support section) — with Nook's REAL numbers only. AliExpress's
   figures (120M+ products, up to 9%, 200+ countries) are NOT copied.
   Slice B4: the programme is an invite-only pilot with a real signup
   — POST /affiliate/signup {name, email, channel (one of the 8
   below), note?} → 201 {status: "pending", code: "NK-AF-…",
   commission_rate: null}; approval is MANUAL. GET /affiliate/me
   shows your record. No commission rate is invented: commission_rate
   is null until a campaign sets one. No contact email is invented.
   Loop 3 (W4): the page now also calls GET /affiliate/me/stats and
   renders its REAL counters (clicks / orders / commissions in ৳).
   Affiliate SEO (2026-12-16): copy aligned with the live
   dashboard — approved affiliates create tracking links there,
   approval + KYC verification gate earning/withdrawal, and
   commission is per campaign with no fixed rate promised (any
   Demo-labelled figure is an example). The visible summary,
   pilot, steps and FAQ strings below mirror
   AFFILIATE_PROGRAMME_COPY in server.mjs, which server-renders
   the same text into the initial HTML and FAQPage JSON-LD —
   keep the two in sync. Nothing on this page promises earnings. */
const PKF_AFFILIATE_CHANNELS = [
  "Influencer",
  "Chat groups",
  "Content / blog sites",
  "Coupon sites",
  "Price comparison sites",
  "Cashback sites",
  "Networks and agencies",
  "Deal sites",
];
/* Loop 25 F1 (carry-over a): the post-submit confirm used to be replaced by
   the enrolled section on the next repaint (~500ms in Loop 24, >=3.2s in
   Loop 25 — timing-dependent), so the user could miss their code. Keep the
   just-submitted confirmation visible for the rest of the visit: the submit
   stores the record here, affiliatePage() renders it above the enrolled
   section (which still follows, with stats), and a later visit shows the
   enrolled section alone. */
let affiliateJustSignedUp = null;
function affiliateConfirmHTML(name, channel, record, already, approvalNote) {
  return `<div class="pkf-confirm"><h3>${already ? t("Already signed up", "ইতিমধ্যে নিবন্ধিত") : t("Interest registered", "আগ্রহ নিবন্ধিত")} — ${t("code", "কোড")} ${esc(record.code ?? "")}</h3><p>${t(`Thanks, ${esc(name)}. Your signup (${esc(channel)}) is <strong>${esc(record.status ?? "pending")}</strong> — approval is manual. Your code is <strong>${esc(record.code ?? "")}</strong>; keep it. Commission rate: ${record.commission_rate == null ? "not set yet — rates are set per campaign" : esc(String(record.commission_rate))}. ${approvalNote ? esc(approvalNote) : ""}`, `ধন্যবাদ, ${esc(name)}। আপনার নিবন্ধন (${esc(channel)}) <strong>${esc(record.status ?? "pending")}</strong> অবস্থায় আছে — অনুমোদন ম্যানুয়াল। আপনার কোড <strong>${esc(record.code ?? "")}</strong>; এটি রাখুন। কমিশনের হার: ${record.commission_rate == null ? "এখনো নির্ধারিত হয়নি — হার নির্ধারণ হয় ক্যাম্পেইন অনুযায়ী" : esc(String(record.commission_rate))}। ${approvalNote ? esc(approvalNote) : ""}`)}</p></div>`;
}
async function affiliatePage() {
  pkfDeferBind("affiliate");
  const counts = await pkfCounts();
  let mine = null;
  let stats = null;
  try {
    const c = await loadCommerce();
    if (c.isLoggedIn?.() && typeof c.store?.getAffiliateMe === "function") {
      mine = await c.store.getAffiliateMe();
      /* Loop 14 P3: GET /affiliate/me is now a 200 with
         already_signed_up: false (and no record fields) for
         non-affiliates instead of a 404 — a truthy `mine` no longer
         means "enrolled". Gate the stats call and the enrolled
         section on already_signed_up, or a non-affiliate would see
         "Your affiliate signup" with undefined status/code. */
      if (mine?.already_signed_up && typeof c.store?.getAffiliateStats === "function") {
        try { stats = await c.store.getAffiliateStats(); } catch { stats = null; }
      }
    }
  } catch { mine = null; stats = null; }
  /* Loop 24 F1 P1: same late-repaint race as the IPR form (Loop 23
     F3) — snapshot live typing BEFORE building this paint's HTML
     (the awaits above left the previous paint's form in the DOM, so
     the user may already have typed into it; a snapshot taken before
     the awaits would miss that). Confirmed 3x in the Loop 24 audit:
     filled ~1.2s → wiped by 3s; ~1.8s → wiped by 1.5s; ~2.8s →
     wiped by 4s. See snapshotLiveForm above quoteForm. */
  const affSnap = snapshotLiveForm('form[data-pkf-form="affiliate"]');
  refocusLiveField('form[data-pkf-form="affiliate"]', affSnap.focus);
  const affChannel = PKF_AFFILIATE_CHANNELS.includes(affSnap.values.channel) ? affSnap.values.channel : PKF_AFFILIATE_CHANNELS[0];
  const heroStats = counts.live
    ? `<p class="pkf-hero-stats">${t(`<strong>${esc(String(counts.listings))} listings</strong> · <strong>${esc(String(counts.stores))} stores</strong> · <strong>${esc(String(counts.departments))} departments</strong> — live from the Nook catalogue right now.`, `<strong>${esc(bnDigits(counts.listings))}টি পণ্য</strong> · <strong>${esc(bnDigits(counts.stores))}টি দোকান</strong> · <strong>${esc(bnDigits(counts.departments))}টি বিভাগ</strong> — এই মুহূর্তে নুক ক্যাটালগ থেকে সরাসরি।`)}</p>`
    : `<p class="pkf-hero-stats">${t("A growing catalogue from Bangladeshi stores — live counts are unavailable right now because the Nook server could not be reached.", "বাংলাদেশি দোকানগুলোর বাড়তে থাকা ক্যাটালগ — নুক সার্ভারে পৌঁছানো যাচ্ছে না বলে এখন লাইভ সংখ্যা দেখানো যাচ্ছে না।")}</p>`;
  const signupSection = mine?.already_signed_up
    ? (affiliateJustSignedUp ? `<section class="surface pad">${affiliateConfirmHTML(affiliateJustSignedUp.name, affiliateJustSignedUp.channel, affiliateJustSignedUp.record, affiliateJustSignedUp.already, affiliateJustSignedUp.approvalNote)}</section>` : "") + `<section class="surface pad"><h2>${t("Your affiliate signup", "আপনার অ্যাফিলিয়েট নিবন্ধন")}</h2><p>${t(`Status: <strong>${esc(mine.status)}</strong> · Your code: <strong>${esc(mine.code)}</strong> · Channel: ${esc(mine.channel)}`, `অবস্থা: <strong>${esc(mine.status)}</strong> · আপনার কোড: <strong>${esc(mine.code)}</strong> · চ্যানেল: ${esc(mine.channel)}`)}</p><p class="muted">${t(`Approval is manual. Approved affiliates can create tracking links in the Affiliate Dashboard; approval and KYC verification are required before earning commission or withdrawing. Commission rate: ${mine.commission_rate == null ? "not set yet — rates are set per campaign" : esc(String(mine.commission_rate))}.`, `অনুমোদন ম্যানুয়াল। অনুমোদিত অ্যাফিলিয়েটরা অ্যাফিলিয়েট ড্যাশবোর্ডে ট্র্যাকিং লিংক তৈরি করতে পারেন; কমিশন অর্জন বা উত্তোলনের আগে অনুমোদন ও KYC যাচাই প্রয়োজন। কমিশনের হার: ${mine.commission_rate == null ? "এখনো নির্ধারিত হয়নি — হার নির্ধারণ হয় ক্যাম্পেইন অনুযায়ী" : esc(String(mine.commission_rate))}।`)}</p></section>` +
      (stats
        ? `<section class="surface pad"><h2>${t("Your affiliate stats", "আপনার অ্যাফিলিয়েট পরিসংখ্যান")}</h2><p>${t(`Clicks: <strong>${esc(String(stats.clicks ?? 0))}</strong> · Orders: <strong>${esc(String(stats.orders ?? 0))}</strong> · Commissions earned: <strong>${cash(stats.commissions ?? 0)}</strong>`, `ক্লিক: <strong>${esc(bnDigits(stats.clicks ?? 0))}</strong> · অর্ডার: <strong>${esc(bnDigits(stats.orders ?? 0))}</strong> · অর্জিত কমিশন: <strong>${cash(stats.commissions ?? 0)}</strong>`)}</p><p class="muted">${esc(stats.note ?? t("Counts are real and start at 0 until tracked clicks and orders are recorded through your links.", "সংখ্যাগুলো আসল এবং আপনার লিংক দিয়ে ট্র্যাক করা ক্লিক ও অর্ডার রেকর্ড না হওয়া পর্যন্ত ০ থেকে শুরু।"))}</p></section>`
        : `<section class="surface pad"><h2>Your affiliate stats</h2><p class="muted">${t("Stats could not be loaded right now — the Nook server could not be reached. No figures are shown instead of real ones.", "পরিসংখ্যান এখন লোড করা যায়নি — নুক সার্ভারে পৌঁছানো যাচ্ছে না। আসল সংখ্যার বদলে কোনো সংখ্যা দেখানো হচ্ছে না।")}</p></section>`)
    : `<section class="surface pad"><h2>${t("Register your interest", "আপনার আগ্রহ নিবন্ধন করুন")}</h2><div id="pkf-affiliate-form-wrap"><form class="suite-form" data-pkf-form="affiliate" novalidate><label>${t("Your name", "আপনার নাম")}<input name="name" required maxlength="200" placeholder="${t("Your name", "আপনার নাম")}" value="${esc(affSnap.values.name ?? "")}"></label><label>${t("Contact email", "যোগাযোগের ইমেইল")}<input name="email" type="email" required maxlength="200" placeholder="you@example.com" value="${esc(affSnap.values.email ?? "")}"></label><label>${t("Primary channel", "প্রধান চ্যানেল")}<select name="channel" required>${PKF_AFFILIATE_CHANNELS.map((c) => `<option value="${esc(c)}"${c === affChannel ? " selected" : ""}>${esc(c)}</option>`).join("")}</select></label><label>${t("Anything we should know? (optional)", "আমাদের কি কিছু জানা উচিত? (ঐচ্ছিক)")}<textarea name="note" rows="3" maxlength="500" placeholder="${t("Your audience, page or site — optional", "আপনার দর্শক, পাতা বা সাইট — ঐচ্ছিক")}">${esc(affSnap.values.note ?? "")}</textarea></label><p class="pkf-error" data-pkf-error role="alert" hidden></p><button class="solid" type="submit">${t("Register interest", "আগ্রহ নিবন্ধন করুন")}</button><p class="muted"><small>${t("Sent to Nook under your account — you need to be signed in. Approval is manual, and approval plus KYC verification are required before earning commission or withdrawing. Commission is set per campaign; no fixed rate is promised on this page.", "আপনার অ্যাকাউন্টে নুকে পাঠানো হবে — আপনাকে সাইন ইন থাকতে হবে। অনুমোদন ম্যানুয়াল, এবং কমিশন অর্জন বা উত্তোলনের আগে অনুমোদন ও KYC যাচাই প্রয়োজন। কমিশন নির্ধারণ হয় ক্যাম্পেইন অনুযায়ী; এই পাতায় কোনো নির্দিষ্ট হারের প্রতিশ্রুতি দেওয়া হয় না।")}</small></p></form></div></section>`;
  return (
    pkfCrumb(t("Affiliate programme", "অ্যাফিলিয়েট প্রোগ্রাম")) +
    pkfHeading(
      t("Nook Affiliate Programme in Bangladesh", "বাংলাদেশে নুক অ্যাফিলিয়েট প্রোগ্রাম"),
      t("Promote Nook products to your audience in Bangladesh. The programme is an invite-only pilot with manual approval; approved affiliates create tracking links in the dashboard, and commission is set per campaign with no fixed rate promised.", "বাংলাদেশে আপনার দর্শকদের কাছে নুকের পণ্য প্রচার করুন। প্রোগ্রামটি শুধু আমন্ত্রিতদের জন্য পরীক্ষামূলক এবং অনুমোদন ম্যানুয়াল; অনুমোদিত অ্যাফিলিয়েটরা ড্যাশবোর্ডে ট্র্যাকিং লিংক তৈরি করেন, এবং কমিশন নির্ধারণ হয় ক্যাম্পেইন অনুযায়ী — কোনো নির্দিষ্ট হারের প্রতিশ্রুতি দেওয়া হয় না।"),
    ) +
    heroStats +
    `<section class="surface pad"><h2>${t("Affiliate Dashboard", "অ্যাফিলিয়েট ড্যাশবোর্ড")}</h2><p>${t("Approved affiliates get a dashboard with tracking-link creation, click and order tracking, earnings and payment requests. Approval and KYC verification are required before earning commission or withdrawing.", "অনুমোদিত অ্যাফিলিয়েটরা ট্র্যাকিং লিংক তৈরি, ক্লিক ও অর্ডার ট্র্যাকিং, আয় ও পেমেন্ট অনুরোধসহ একটি ড্যাশবোর্ড পান। কমিশন অর্জন বা উত্তোলনের আগে অনুমোদন ও KYC যাচাই প্রয়োজন।")}</p><p><a class="solid" href="/affiliate.html">${t("Open Affiliate Dashboard", "অ্যাফিলিয়েট ড্যাশবোর্ড খুলুন")}</a></p></section>` +
    `<div class="policy-body">` +
    `<section class="surface pad"><h2>${t("Invite-only pilot", "শুধু আমন্ত্রিতদের পরীক্ষামূলক প্রোগ্রাম")}</h2><p>${t("Nook's product-affiliate programme is an <strong>invite-only pilot</strong> with manual approval. Register your interest below; approved affiliates can create tracking links in the Affiliate Dashboard and share them in their channels. Approval and KYC verification are required before earning commission or withdrawing. <strong>Commission rates are set per campaign</strong> — there is no fixed rate promised on this page, and any figure labelled Demo is an example, not a promised rate.", "নুকের পণ্য-অ্যাফিলিয়েট প্রোগ্রাম <strong>শুধু আমন্ত্রিতদের জন্য পরীক্ষামূলক</strong> এবং অনুমোদন ম্যানুয়াল। নিচে আপনার আগ্রহ নিবন্ধন করুন; অনুমোদিত অ্যাফিলিয়েটরা অ্যাফিলিয়েট ড্যাশবোর্ডে ট্র্যাকিং লিংক তৈরি করে নিজের চ্যানেলে শেয়ার করতে পারেন। কমিশন অর্জন বা উত্তোলনের আগে অনুমোদন ও KYC যাচাই প্রয়োজন। <strong>কমিশনের হার নির্ধারণ হয় ক্যাম্পেইন অনুযায়ী</strong> — এই পাতায় কোনো নির্দিষ্ট হারের প্রতিশ্রুতি দেওয়া হয় না, এবং Demo লেখা কোনো সংখ্যা উদাহরণ মাত্র, প্রতিশ্রুত হার নয়।")}</p><p><a href="/affiliate-terms.html" style="text-decoration:underline">${t("Read the Affiliate Terms and Rules", "অ্যাফিলিয়েট শর্তাবলি পড়ুন")}</a></p><p class="muted">${t("This is the product-affiliate programme (promoting products for commission). Nook's separate seller-referral programme — for referring sellers — lives in Seller Center → Affiliate &amp; partners and is a different programme.", "এটি পণ্য-অ্যাফিলিয়েট প্রোগ্রাম (কমিশনের জন্য পণ্য প্রচার)। নুকের আলাদা বিক্রেতা-রেফারেল প্রোগ্রাম — বিক্রেতাদের রেফার করার জন্য — সেলার সেন্টার → অ্যাফিলিয়েট ও অংশীদার-এ আছে এবং এটি একটি ভিন্ন প্রোগ্রাম।")}</p></section>` +
    `<section class="surface pad"><h2>${t("Promote and earn in 4 simple steps", "৪টি সহজ ধাপে প্রচার করুন ও আয় করুন")}</h2><ol class="pkf-steps"><li><strong>${t("1. Choose products and create tracking links", "১. পণ্য বেছে নিন ও ট্র্যাকিং লিংক তৈরি করুন")}</strong><span>${t("Approved affiliates pick products from the live Nook catalogue and create tracking links in the Affiliate Dashboard.", "অনুমোদিত অ্যাফিলিয়েটরা লাইভ নুক ক্যাটালগ থেকে পণ্য বেছে অ্যাফিলিয়েট ড্যাশবোর্ডে ট্র্যাকিং লিংক তৈরি করেন।")}</span></li><li><strong>${t("2. Promote in your channels", "২. আপনার চ্যানেলে প্রচার করুন")}</strong><span>${t("Share your links where your audience already is — any of the 8 channels below.", "আপনার দর্শক যেখানে আছেন সেখানে আপনার লিংক শেয়ার করুন — নিচের ৮টি চ্যানেলের যেকোনোটিতে।")}</span></li><li><strong>${t("3. Bring more traffic and orders", "৩. আরও ট্র্যাফিক ও অর্ডার আনুন")}</strong><span>${t("Orders that come through your links can count toward commission, subject to approval, KYC verification and the campaign terms.", "আপনার লিংক দিয়ে আসা অর্ডার অনুমোদন, KYC যাচাই ও ক্যাম্পেইনের শর্ত সাপেক্ষে কমিশনে গোনা হতে পারে।")}</span></li><li><strong>${t("4. Get commission", "৪. কমিশন পান")}</strong><span>${t("Commission is set per campaign, with no fixed rate promised. Earning and withdrawal require approval and KYC verification; any figure labelled Demo is an example, not a promised rate.", "কমিশন নির্ধারণ হয় ক্যাম্পেইন অনুযায়ী, কোনো নির্দিষ্ট হারের প্রতিশ্রুতি নেই। অর্জন ও উত্তোলনের জন্য অনুমোদন ও KYC যাচাই প্রয়োজন; Demo লেখা কোনো সংখ্যা উদাহরণ মাত্র, প্রতিশ্রুত হার নয়।")}</span></li></ol></section>` +
    `<section class="surface pad"><h2>${t("Channels", "চ্যানেল")}</h2><ul class="pkf-channels">${PKF_AFFILIATE_CHANNELS.map((c) => `<li>${esc(c)}</li>`).join("")}</ul><p class="muted"><small>${t("The 8 channels above are the ones this programme supports. An affiliate API and real-time order pushes are not available yet.", "উপরের ৮টি চ্যানেলই এই প্রোগ্রাম সমর্থন করে। অ্যাফিলিয়েট API ও রিয়েল-টাইম অর্ডার পুশ এখনো উপলব্ধ নয়।")}</small></p></section>` +
    signupSection +
    `<section class="surface pad faq"><h2>${t("Frequently asked questions", "সচরাচর জিজ্ঞাসিত প্রশ্ন")}</h2><details><summary>${t("How does the Affiliate Program work?", "অ্যাফিলিয়েট প্রোগ্রাম কীভাবে কাজ করে?")}</summary><p>${t("The programme is an invite-only pilot with manual approval. Approved affiliates choose products from the Nook catalogue, create tracking links in the Affiliate Dashboard, share them in their channels, and can earn commission on orders that come through those links, subject to approval, KYC verification and the campaign terms.", "প্রোগ্রামটি শুধু আমন্ত্রিতদের জন্য পরীক্ষামূলক এবং অনুমোদন ম্যানুয়াল। অনুমোদিত অ্যাফিলিয়েটরা নুক ক্যাটালগ থেকে পণ্য বেছে অ্যাফিলিয়েট ড্যাশবোর্ডে ট্র্যাকিং লিংক তৈরি করেন, নিজের চ্যানেলে শেয়ার করেন, এবং অনুমোদন, KYC যাচাই ও ক্যাম্পেইনের শর্ত সাপেক্ষে সেই লিংক দিয়ে আসা অর্ডারে কমিশন পেতে পারেন।")}</p></details><details><summary>${t("Who can join?", "কে যোগ দিতে পারেন?")}</summary><p>${t("The pilot is invite-only. Anyone who can promote products to an audience in Bangladesh can register interest; approval is manual, and approval plus KYC verification are required before earning commission or withdrawing.", "পাইলট শুধু আমন্ত্রিতদের জন্য। বাংলাদেশে দর্শকদের কাছে পণ্য প্রচার করতে পারেন এমন যে কেউ আগ্রহ নিবন্ধন করতে পারেন; অনুমোদন ম্যানুয়াল, এবং কমিশন অর্জন বা উত্তোলনের আগে অনুমোদন ও KYC যাচাই প্রয়োজন।")}</p></details><details><summary>${t("What commission rate will I earn?", "আমি কত কমিশন পাব?")}</summary><p>${t("Commission rates are set per campaign, so no fixed rate is promised on this page. Any figure labelled Demo in the dashboard is an example, not a promised rate.", "কমিশনের হার নির্ধারণ হয় ক্যাম্পেইন অনুযায়ী, তাই এই পাতায় কোনো নির্দিষ্ট হারের প্রতিশ্রুতি দেওয়া হয় না। ড্যাশবোর্ডে Demo লেখা কোনো সংখ্যা উদাহরণ মাত্র, প্রতিশ্রুত হার নয়।")}</p></details><details><summary>${t("What kind of support does Nook provide?", "নুক কী ধরনের সহায়তা দেয়?")}</summary><p>${t("Approved affiliates get the Affiliate Dashboard for tracking links, clicks, orders and earnings, and help through the ", "অনুমোদিত অ্যাফিলিয়েটরা ট্র্যাকিং লিংক, ক্লিক, অর্ডার ও আয়ের জন্য অ্যাফিলিয়েট ড্যাশবোর্ড পান, এবং সহায়তা পান ")}<a href="/commerce.html?view=help" style="text-decoration:underline" aria-label="${local("Help Center")}">${local("Help Center")}</a>${t(". An affiliate API and real-time order pushes are not available yet.", " থেকে। অ্যাফিলিয়েট API ও রিয়েল-টাইম অর্ডার পুশ এখনো উপলব্ধ নয়।")}</p></details><details><summary>${t("How do I join?", "আমি কীভাবে যোগ দেব?")}</summary><p>${t("Fill in the register-interest form above — it is sent to Nook under your account, so you need to be signed in. Approval is manual; read the Affiliate Terms and Rules before you start, and complete KYC verification before earning or withdrawing.", "উপরের আগ্রহ নিবন্ধনের ফর্মটি পূরণ করুন — এটি আপনার অ্যাকাউন্টে নুকে পাঠানো হবে, তাই সাইন ইন থাকতে হবে। অনুমোদন ম্যানুয়াল; শুরু করার আগে অ্যাফিলিয়েট শর্তাবলি পড়ুন, এবং অর্জন বা উত্তোলনের আগে KYC যাচাই সম্পন্ন করুন।")}</p></details></section>` +
    `<section class="surface pad"><h2>${t("Support", "সহায়তা")}</h2><p>${t("Questions about the programme? Ask through the ", "প্রোগ্রাম সম্পর্কে প্রশ্ন আছে? এখান দিয়ে জিজ্ঞাসা করুন: ")}<a href="/commerce.html?view=help" style="text-decoration:underline">${local("Help Center")}</a>. ${t("Nook has no separate affiliate contact email — please do not write to any affiliate address you find for another marketplace; it will not reach Nook.", "নুকের আলাদা কোনো অ্যাফিলিয়েট যোগাযোগের ইমেইল নেই — অন্য কোনো মার্কেটপ্লেসের অ্যাফিলিয়েট ঠিকানায় লিখবেন না; তা নুকে পৌঁছাবে না।")} <a href="/affiliate-terms.html" style="text-decoration:underline">${t("Read the Affiliate Terms and Rules", "অ্যাফিলিয়েট শর্তাবলি পড়ুন")}</a></p></section></div>`
  );
}
async function pkfSubmitAffiliate(form) {
  const data = new FormData(form);
  const name = String(data.get("name") ?? "").trim();
  const email = String(data.get("email") ?? "").trim();
  const channel = String(data.get("channel") ?? "");
  const note = String(data.get("note") ?? "").trim();
  if (!name) return pkfFormError(form, t("Enter your name.", "আপনার নাম লিখুন।"));
  if (!pkfValidEmail(email)) return pkfFormError(form, t("Enter a valid contact email.", "সঠিক যোগাযোগের ইমেইল লিখুন।"));
  if (!PKF_AFFILIATE_CHANNELS.includes(channel)) return pkfFormError(form, t("Choose your primary channel.", "আপনার প্রধান চ্যানেল বেছে নিন।"));
  const c = await loadCommerce();
  if (!(await ensureLoggedIn())) return;
  let res;
  try {
    res = await c.store.affiliateSignup({
      name,
      email,
      channel,
      note: note ? note.slice(0, 500) : undefined,
    });
  } catch (e) {
    return pkfFormError(form, apiErrorMessage(e));
  }
  /* The signup response is flat (serde flatten): the record fields
     (code/status/commission_rate) sit at the top level next to
     already_signed_up and approval_note — there is no nested record. */
  const record = res ?? {};
  affiliateJustSignedUp = { name, channel, record, already: Boolean(res?.already_signed_up), approvalNote: res?.approval_note ?? "" };
  const wrap = document.getElementById("pkf-affiliate-form-wrap");
  if (wrap)
    wrap.innerHTML = affiliateConfirmHTML(name, channel, record, res?.already_signed_up, res?.approval_note) + `<p><a class="quiet" href="/commerce.html?view=affiliate">${t("Back to the programme", "প্রোগ্রামে ফিরে যান")}</a></p>`;
}
