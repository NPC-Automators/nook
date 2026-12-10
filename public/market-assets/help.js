/* Nook Market Help Center + Eva automated help (PK-F-C).
 *
 * Owns the `view=help` page (suite.js only renders a 4-question FAQ
 * for that view — this module replaces #suite-main after suite.js
 * paints) and the floating Eva widget on account pages.
 *
 * Honesty rules, enforced throughout:
 * - Eva is labelled "Automated help" everywhere; it never pretends to
 *   be a human agent and there is no human handoff to promise.
 * - Order answers come from the live API (GET /orders, GET
 *   /orders/:id, GET /disputes) for the signed-in user only. With no
 *   orders the answer is "No order found" — never invented orders.
 * - No contact channel is listed unless it really exists for Nook:
 *   there is no support phone number or email, no password-reset or
 *   account-recovery endpoint, so those flows say so plainly instead
 *   of faking a form. Service records DO exist (slice B4:
 *   GET /users/me/service-records) — they return an honest empty
 *   list when there are none, never invented records.
 * - No countdown timer, no gift cards, no copied marketplace brand
 *   strings in user-facing copy.
 * - Every Help Center button and index link opens a real article.
 *   The live map's dead buttons (Seller Non-Response, Product Issue,
 *   Speed Packages, index question links, "More questions") are NOT
 *   copied: all of them work here. */
import { isLoggedIn } from "./api.js";
import { label as local, t, bnDigits, storeLanguage } from "./store-language.js";
import {
  getOrders,
  getOrder,
  getDisputes,
  getServiceRecords,
  cancelOrder,
  esc,
  cash,
} from "./suite-data.js";

const p = new URLSearchParams(location.search);
const view = p.get("view") || "categories";
const $ = (id) => document.getElementById(id);
const helpUrl = (extra = {}) =>
  "/commerce.html?view=help" +
  Object.entries(extra)
    .map(([k, v]) => `&${k}=${encodeURIComponent(v)}`)
    .join("");
const articleUrl = (id) => helpUrl({ article: id });
const money = (v) => cash(v);

const STATUS_LABEL = {
  placed: "Placed",
  confirmed: "Confirmed",
  shipped: "Shipped",
  delivered: "Delivered",
  completed: "Completed",
  cancelled: "Cancelled",
};
const statusLabel = (s) => local(STATUS_LABEL[s] || s || "Unknown");
const fmtDate = (iso) => String(iso ?? "").slice(0, 10) || "—";

/* ---- Static article bodies (HTML). Every claim is grounded in real
   Nook behaviour: the returns policy page, the Rust backend routes,
   or the absence of a feature (stated as such). ---- */
const A = (title, group, keywords, body, bodyBn) => ({ title, group, keywords, body, bodyBn });
/* Council L3 (S-FE-4): every static article carries a Bangla body
   (bodyBn, 5th A() arg). BN renders it; EN — and any article still
   missing one — falls back to the English body. */
const articleBody = (a) =>
  storeLanguage() === "bn" && a?.bodyBn ? a.bodyBn : (a?.body ?? "");

const ARTICLES = {
  /* Popular solutions — interactive order pickers (no static text). */
  track: {
    title: "Track Parcel",
    group: "Shipping & delivery",
    keywords: "track parcel package delivery where is my order shipped ট্র্যাক অর্ডার পার্সেল ডেলিভারি",
    kind: "picker",
    picker: "track",
  },
  return: {
    title: "Return Goods",
    group: "Returns",
    keywords: "return goods send back refund return label ফেরত পণ্য ফেরত রিটার্ন",
    kind: "picker",
    picker: "return",
  },
  refund: {
    title: "Refund Progress",
    group: "Refunds",
    keywords: "refund progress status money back repaid রিফান্ড টাকা ফেরত",
    kind: "picker",
    picker: "refund",
  },
  cancel: {
    title: "Cancel Order",
    group: "Ordering & payment",
    keywords: "cancel order stop order undo purchase অর্ডার বাতিল বাতিল",
    kind: "picker",
    picker: "cancel",
  },
  "ship-track": {
    title: "How do I track an order on Nook?",
    group: "Shipping & delivery",
    keywords: "track order tracking where is my order order status",
    kind: "picker",
    picker: "track",
  },
  /* Popular solutions — static text. */
  "seller-nonresponse": A(
    "Seller Non-Response",
    "Searching & communicating",
    "seller no response not responding replying silent ignores messages বিক্রেতা উত্তর দিচ্ছে না",
    `<p>Seller messaging isn't available on Nook yet — there is no message centre, so a seller cannot reply to a message. For anything that needs an answer, open a dispute from the order and describe what you need. Once a dispute is open, the seller has <strong>5 days</strong> to respond — the deadline shows on the dispute. If the seller still does not respond within 5 days, the dispute escalates to Nook mediation automatically, or you can escalate it yourself any time from the Disputes tab. The seller may also propose a partial refund (a counter-offer), which you can accept or reject.</p>
     <p>Open a dispute from <a href="/commerce.html?view=orders">Orders &amp; returns</a> — pick the order, choose <strong>Open dispute</strong>, and write what happened. Do not open a second dispute for the same order while one is already open. There is no 48-hour reply rule on Nook — the only response deadline is the 5-day dispute clock.</p>`,
    `<p>Nook-এ বিক্রেতাকে বার্তা পাঠানোর উপায় এখনো নেই — কোনো মেসেজ সেন্টার নেই, তাই বিক্রেতা বার্তার উত্তর দিতে পারেন না। উত্তরের প্রয়োজন হলে অর্ডার থেকে একটি বিরোধ খুলে আপনার কী প্রয়োজন তা লিখুন। বিরোধ খোলা হলে বিক্রেতার উত্তর দিতে <strong>৫ দিন</strong> সময় থাকে — সময়সীমাটি বিরোধের পৃষ্ঠায় দেখা যায়। বিক্রেতা ৫ দিনের মধ্যে উত্তর না দিলে বিরোধটি নিজে থেকেই Nook-এর মধ্যস্থতায় চলে যায়, অথবা আপনি যেকোনো সময় বিরোধ ট্যাব থেকে নিজেই সেটি বাড়িয়ে দিতে পারেন। বিক্রেতা আংশিক রিফান্ডের প্রস্তাবও (পাল্টা প্রস্তাব) দিতে পারেন, যা আপনি মেনে নিতে বা প্রত্যাখ্যান করতে পারেন।</p>
     <p><a href="/commerce.html?view=orders">অর্ডার ও ফেরত</a> থেকে বিরোধ খুলুন — অর্ডারটি বেছে <strong>বিরোধ খুলুন</strong> চাপুন এবং কী ঘটেছে তা লিখুন। একই অর্ডারের জন্য একটি বিরোধ খোলা থাকতে দ্বিতীয় বিরোধ খুলবেন না। Nook-এ ৪৮ ঘণ্টার মধ্যে উত্তরের কোনো নিয়ম নেই — উত্তরের একমাত্র সময়সীমা হলো বিরোধের ৫ দিনের ঘড়ি।</p>`,
  ),
  "product-issue": A(
    "Product Issue",
    "Returns",
    "product issue damaged broken wrong item defective faulty recall safety warranty guarantee ওয়ারেন্টি ভুল পণ্য নষ্ট পণ্য ক্ষতিগ্রস্ত ভাঙা ত্রুটিপূর্ণ",
    `<p>If a product arrives damaged, faulty, or different from the listing, report it from the order: open <a href="/commerce.html?view=orders">Orders &amp; returns</a>, pick the order, and choose <strong>Open dispute</strong> (or <strong>Request a return</strong> on a delivered order). Pick the items, the reason, and whether you want a refund only or a return &amp; refund. Add photos of the problem as evidence where the dispute form asks for them.</p>
     <p>Buyer Protection covers delivered orders for <strong>15 days after delivery</strong> for general issues (and <strong>90 days</strong> for non-receipt). Report the issue inside that window.</p>
     <p>Nook does not publish a product-recall list yet. If a product you bought is recalled by its maker, report it the same way — through a dispute on the order — and stop using the item.</p>`,
    `<p>পণ্য ক্ষতিগ্রস্ত, ত্রুটিপূর্ণ বা তালিকার সঙ্গে না মিলে পৌঁছালে অর্ডার থেকে জানান: <a href="/commerce.html?view=orders">অর্ডার ও ফেরত</a> খুলে অর্ডারটি বেছে <strong>বিরোধ খুলুন</strong> চাপুন (ডেলিভারি হওয়া অর্ডারে <strong>ফেরতের আবেদন করুন</strong>)। পণ্যগুলো, কারণ, এবং শুধু রিফান্ড চান নাকি ফেরত ও রিফান্ড চান তা বেছে নিন। বিরোধের ফরম যেখানে চায় সেখানে সমস্যার ছবি প্রমাণ হিসেবে যোগ করুন।</p>
     <p>ক্রেতা সুরক্ষা ডেলিভারি হওয়া অর্ডারে সাধারণ সমস্যার জন্য ডেলিভারির পর <strong>১৫ দিন</strong> (আর না পাওয়ার ক্ষেত্রে <strong>৯০ দিন</strong>) পর্যন্ত প্রযোজ্য। এই সময়ের মধ্যে সমস্যাটি জানান।</p>
     <p>Nook এখনো পণ্য প্রত্যাহারের (recall) কোনো তালিকা প্রকাশ করে না। আপনার কেনা কোনো পণ্য তার প্রস্তুতকারক প্রত্যাহার করলে একইভাবে জানান — অর্ডারের বিরোধের মাধ্যমে — এবং পণ্যটি ব্যবহার বন্ধ করুন।</p>`,
  ),
  "speed-packages": A(
    "Speed Packages",
    "Shipping & delivery",
    "speed package fast delivery express quick shipping",
    `<p>Track a package from <a href="/commerce.html?view=orders">My Orders</a> — open the order and choose <strong>Track order</strong>. The order page shows its current status and status history, plus the carrier and tracking number the seller set when they shipped it — you can check that number on the courier's own website. Nook itself doesn't issue tracking numbers; the seller adds the carrier and tracking number when marking the order shipped.</p>
     <p>Return status updates after the seller confirms they received a returned item.</p>`,
    `<p><a href="/commerce.html?view=orders">আমার অর্ডার</a> থেকে প্যাকেজ ট্র্যাক করুন — অর্ডারটি খুলে <strong>অর্ডার ট্র্যাক করুন</strong> বেছে নিন। অর্ডারের পৃষ্ঠায় এর বর্তমান অবস্থা ও অবস্থার ইতিহাস, সাথে বিক্রেতা পাঠানোর সময় যে কুরিয়ার ও ট্র্যাকিং নম্বর দিয়েছেন তা দেখা যায় — সেই নম্বরটি কুরিয়ারের নিজের ওয়েবসাইটে যাচাই করতে পারেন। Nook নিজে ট্র্যাকিং নম্বর দেয় না; বিক্রেতা অর্ডার পাঠানো হিসেবে চিহ্নিত করার সময় কুরিয়ার ও ট্র্যাকিং নম্বর যোগ করেন।</p>
     <p>বিক্রেতা ফেরত পাওয়া পণ্য পেয়েছেন বলে নিশ্চিত করার পর ফেরতের অবস্থা হালনাগাদ হয়।</p>`,
  ),
  "find-account": {
    title: "Find Account",
    group: "Account management",
    keywords: "find account recover lost account forgot email phone",
    kind: "recovery",
  },
  /* Account management */
  "acct-violations": A(
    "How to check account violation records or appeal?",
    "Account management",
    "violation records appeal penalty banned account strike",
    `<p>Nook does not keep violation records for buyer accounts, and there is no appeal flow. If your account stops working, sign out and sign back in; if the problem stays, the account itself has no penalty record to check.</p>`,
    `<p>Nook ক্রেতাদের অ্যাকাউন্টের জন্য লঙ্ঘনের রেকর্ড রাখে না, এবং আপিল করার কোনো উপায়ও নেই। অ্যাকাউন্ট কাজ করা বন্ধ করলে সাইন আউট করে আবার সাইন ইন করুন; সমস্যা থেকে গেলে অ্যাকাউন্টের কোনো শাস্তির রেকর্ড নেই যা দেখা যাবে।</p>`,
  ),
  "acct-delete": A(
    "How do I delete my account?",
    "Account management",
    "delete account remove close my account erase data অ্যাকাউন্ট ডিলিট ডিলিট মুছুন অ্যাকাউন্ট মুছুন",
    `<p>Yes — delete your account from <a href="/commerce.html?view=account&tab=settings">Account → Settings → Delete my account</a>. You confirm once, and the account is permanently deleted and you are signed out. This cannot be undone.</p>`,
    `<p>হ্যাঁ — <a href="/commerce.html?view=account&tab=settings">অ্যাকাউন্ট → সেটিংস → আমার অ্যাকাউন্ট মুছুন</a> থেকে আপনার অ্যাকাউন্ট মুছুন। একবার নিশ্চিত করলেই অ্যাকাউন্টটি স্থায়ীভাবে মুছে যায় এবং আপনি সাইন আউট হয়ে যান। এটি আর ফেরানো যায় না।</p>`,
  ),
  "acct-find": {
    title: "How can I find my account?",
    group: "Account management",
    keywords: "find my account recover lost login",
    kind: "recovery",
  },
  "acct-password": A(
    "I forgot my password. How can I reset it?",
    "Account management",
    "forgot password reset password change password locked out",
    `<p>Password reset exists on the server, but no email is configured yet, so no reset email can be sent — reset is unavailable until email delivery is added. If you cannot sign in, you will need to create a new account with a different email address for now.</p>`,
    `<p>সার্ভারে পাসওয়ার্ড রিসেট আছে, কিন্তু এখনো কোনো ইমেইল সেট করা হয়নি, তাই কোনো রিসেট ইমেইল পাঠানো যায় না — ইমেইল পাঠানো চালু না হওয়া পর্যন্ত রিসেট করা যাবে না। সাইন ইন করতে না পারলে আপাতত অন্য ইমেইল ঠিকানা দিয়ে নতুন অ্যাকাউন্ট খুলতে হবে।</p>`,
  ),
  "acct-register": A(
    "How do I register on Nook?",
    "Account management",
    "register sign up create account new account join",
    `<p>Choose <strong>Sign in</strong> in the header, then <strong>Create an account</strong> in the sign-in dialog. You need a name, an email address and a password. Your cart, wishlist, orders and coins are saved to the account once you are signed in.</p>
     <p><button type="button" class="solid" data-help-register>Create an account</button></p>`,
    `<p>হেডারে <strong>সাইন ইন</strong> বেছে, তারপর সাইন-ইন ডায়ালগে <strong>অ্যাকাউন্ট তৈরি করুন</strong> চাপুন। আপনার নাম, ইমেইল ঠিকানা ও পাসওয়ার্ড লাগবে। সাইন ইন করলে আপনার কার্ট, পছন্দের তালিকা, অর্ডার ও কয়েন অ্যাকাউন্টে সংরক্ষিত হয়।</p>
     <p><button type="button" class="solid" data-help-register>অ্যাকাউন্ট তৈরি করুন</button></p>`,
  ),
  "acct-manage": A(
    "How do I manage my account?",
    "Account management",
    "manage account settings profile account center",
    `<p>Open <a href="/commerce.html?view=account">Account center</a>. It has 11 tabs: Overview, Wishlist, Profile, Addresses, Payment, Notifications, My Coupons, My Coins, Followed stores, Recently viewed and Settings. Your name and profile details live under the Profile tab.</p>`,
    `<p><a href="/commerce.html?view=account">অ্যাকাউন্ট সেন্টার</a> খুলুন। এতে ১১টি ট্যাব আছে: সংক্ষিপ্ত বিবরণ, পছন্দের তালিকা, প্রোফাইল, ঠিকানা, পেমেন্ট, বিজ্ঞপ্তি, আমার কুপন, আমার কয়েন, ফলো করা দোকান, সম্প্রতি দেখা এবং সেটিংস। আপনার নাম ও প্রোফাইলের তথ্য প্রোফাইল ট্যাবে থাকে।</p>`,
  ),
  "acct-unsubscribe": A(
    "How do I unsubscribe from email notifications?",
    "Account management",
    "unsubscribe email notifications stop emails marketing",
    `<p>Nook does not send marketing emails, so there is nothing to unsubscribe from. Order updates appear in <a href="/commerce.html?view=account&tab=notifications">Notifications</a> in your account instead of by email.</p>`,
    `<p>Nook কোনো মার্কেটিং ইমেইল পাঠায় না, তাই আনসাবস্ক্রাইব করার মতো কিছু নেই। অর্ডারের হালনাগাদ ইমেইলের বদলে আপনার অ্যাকাউন্টের <a href="/commerce.html?view=account&tab=notifications">বিজ্ঞপ্তি</a>তে আসে।</p>`,
  ),
  "acct-verify": A(
    "How to pass account verification?",
    "Account management",
    "account verification verify identity id check pass verification",
    `<p>Nook has no identity-verification step for buyers. Signing in with your email and password is the only check. If sign-in fails, check the email and password; there is no document upload or code check to pass.</p>`,
    `<p>ক্রেতাদের জন্য Nook-এ পরিচয় যাচাইয়ের কোনো ধাপ নেই। ইমেইল ও পাসওয়ার্ড দিয়ে সাইন ইন করাই একমাত্র যাচাই। সাইন ইন না হলে ইমেইল ও পাসওয়ার্ড ঠিক আছে কি না দেখুন; পাস করতে কোনো নথি আপলোড বা কোড যাচাইয়ের দরকার নেই।</p>`,
  ),
  /* Ordering & payment */
  "order-change": A(
    "How can I change my order details, such as shipping address, color, size, etc.?",
    "Ordering & payment",
    "change order details address color size variant edit order",
    `<p>An order cannot be changed after it is placed — not the address, colour, size or anything else. If the order has not shipped yet, <a href="${articleUrl("cancel")}">cancel it</a> and place a new order with the right details. If it has already shipped, it can no longer be cancelled or changed.</p>`,
    `<p>অর্ডার দেওয়ার পর তা আর বদলানো যায় না — ঠিকানা, রং, সাইজ বা অন্য কিছুই নয়। অর্ডারটি এখনো না পাঠানো হলে <a href="${articleUrl("cancel")}">বাতিল করুন</a> এবং সঠিক তথ্য দিয়ে নতুন অর্ডার দিন। ইতিমধ্যে পাঠানো হয়ে গেলে তা আর বাতিল বা বদলানো যায় না।</p>`,
  ),
  "order-address": A(
    "How do I save and manage my shipping address before payment?",
    "Ordering & payment",
    "save manage shipping address delivery address add address",
    `<p>Open <a href="/commerce.html?view=account&tab=addresses">Account center → Addresses</a> to add, set as default, or remove addresses. At checkout, pick an address from the delivery address list — the default address is pre-filled.</p>`,
    `<p><a href="/commerce.html?view=account&tab=addresses">অ্যাকাউন্ট সেন্টার → ঠিকানা</a> খুলে ঠিকানা যোগ করুন, ডিফল্ট করুন বা মুছুন। চেকআউটে ডেলিভারির ঠিকানার তালিকা থেকে একটি ঠিকানা বেছে নিন — ডিফল্ট ঠিকানাটি আগে থেকেই ভরা থাকে।</p>`,
  ),
  "order-cancelled-why": A(
    "Why was my order canceled?",
    "Ordering & payment",
    "why order canceled cancelled closed reason",
    `<p>An order is cancelled either by you (from the order, before it ships) or by the seller. Open the order in <a href="/commerce.html?view=orders">Orders &amp; returns</a> — its status history shows when it was cancelled. Cancelled orders stay visible in your order list with their items and total.</p>`,
    `<p>অর্ডার বাতিল হয় আপনি নিজে (পাঠানোর আগে, অর্ডার থেকে) অথবা বিক্রেতা বাতিল করলে। <a href="/commerce.html?view=orders">অর্ডার ও ফেরত</a>-এ অর্ডারটি খুলুন — এর অবস্থার ইতিহাসে কখন বাতিল হয়েছে তা দেখা যায়। বাতিল হওয়া অর্ডারগুলো পণ্য ও মোট অঙ্কসহ আপনার অর্ডারের তালিকায় দেখা যায়।</p>`,
  ),
  "order-bonus": A(
    "Bonus related questions",
    "Ordering & payment",
    "bonus balance bonus points bonus credit",
    `<p>Nook has no Bonus balance. Rewards on Nook are <strong>coins</strong>: check in daily for +20 coins, earn +5 when a delivery is confirmed, and earn +5 for each review you post (once per review). 100 coins are worth ৳10 off at checkout. See <a href="${articleUrl("coupon-coins")}">How do coins work?</a></p>`,
    `<p>Nook-এ কোনো বোনাস ব্যালান্স নেই। Nook-এ পুরস্কার হলো <strong>কয়েন</strong>: প্রতিদিন চেক-ইনে +২০ কয়েন, ডেলিভারি নিশ্চিত হলে +৫, এবং প্রতিটি রিভিউ পোস্ট করলে +৫ (প্রতি রিভিউতে একবার)। ১০০ কয়েন চেকআউটে ৳১০ ছাড়ের সমান। দেখুন <a href="${articleUrl("coupon-coins")}">কয়েন কীভাবে কাজ করে?</a></p>`,
  ),
  "order-verifying": A(
    "Why does the order status say “Payment being verified”?",
    "Ordering & payment",
    "payment being verified payment pending verification",
    `<p>Nook does not use a “Payment being verified” status. Orders on Nook go Placed → Confirmed → Shipped → Delivered → Completed. No real money moves on Nook, so no order waits on a payment check. If an order stays on Placed, the seller has not confirmed it yet.</p>`,
    `<p>Nook-এ “পেমেন্ট যাচাই হচ্ছে” বলে কোনো অবস্থা নেই। Nook-এ অর্ডার যায়: অর্ডার হয়েছে → নিশ্চিত করা হয়েছে → পাঠানো হয়েছে → ডেলিভারি হয়েছে → সম্পন্ন। Nook-এ কোনো আসল টাকা লেনদেন হয় না, তাই কোনো অর্ডার পেমেন্ট যাচাইয়ের জন্য অপেক্ষা করে না। কোনো অর্ডার “অর্ডার হয়েছে” অবস্থায় থাকলে বিক্রেতা এখনো তা নিশ্চিত করেননি।</p>`,
  ),
  "order-cant-place": A(
    "Why can't I place an order?",
    "Ordering & payment",
    "cannot place order checkout fails order not placing",
    `<p>Check these, in order:</p><ol><li>You must be <strong>signed in</strong> — checkout needs an account.</li><li>Your cart must contain at least one <strong>available</strong> item. Items that went out of stock are marked unavailable and are not checked out.</li><li>A delivery address and a payment choice are required at checkout (no real money moves).</li></ol><p>If all three are true and checkout still fails, the order may have been placed already — check <a href="/commerce.html?view=orders">Orders &amp; returns</a> before trying again, so you do not order twice.</p>`,
    `<p>এগুলো ক্রমানুসারে দেখুন:</p><ol><li>আপনাকে <strong>সাইন ইন</strong> থাকতে হবে — চেকআউটে অ্যাকাউন্ট লাগে।</li><li>কার্টে অন্তত একটি <strong>উপলব্ধ</strong> পণ্য থাকতে হবে। স্টক শেষ হয়ে যাওয়া পণ্যে উপলব্ধ নয় বলে চিহ্ন থাকে এবং সেগুলো চেকআউট হয় না।</li><li>চেকআউটে ডেলিভারির ঠিকানা ও পেমেন্টের পছন্দ দরকার (কোনো আসল টাকা লেনদেন হয় না)।</li></ol><p>তিনটিই ঠিক থাকার পরও চেকআউট না হলে অর্ডারটি হয়তো ইতিমধ্যে দেওয়া হয়ে গেছে — দুবার অর্ডার না করতে আবার চেষ্টা করার আগে <a href="/commerce.html?view=orders">অর্ডার ও ফেরত</a> দেখে নিন।</p>`,
  ),
  "order-closed": A(
    "My order was closed. What can I do?",
    "Ordering & payment",
    "order closed what to do closed order reopen",
    `<p>A closed order is a cancelled order — it cannot be reopened. Open it in <a href="/commerce.html?view=orders">Orders &amp; returns</a> to see its status history and what it contained. To buy the items again, use <strong>Reorder</strong> on the order, or add them to the cart from the product pages.</p>`,
    `<p>বন্ধ অর্ডার মানেই বাতিল হওয়া অর্ডার — এটি আর খোলা যায় না। <a href="/commerce.html?view=orders">অর্ডার ও ফেরত</a>-এ খুলে এর অবস্থার ইতিহাস ও এতে কী ছিল তা দেখুন। পণ্যগুলো আবার কিনতে অর্ডারে <strong>আবার অর্ডার করুন</strong> ব্যবহার করুন, অথবা পণ্যের পৃষ্ঠা থেকে কার্টে যোগ করুন।</p>`,
  ),
  /* Loop 44 FE-4 (E5 P3-1): COD had no help article at all — "COD"
     substring-matched coupon "code" and "cash on delivery" ranked
     ship-track first. Title reuses the store-language dict string
     ("Cash on delivery" -> BN) so BN title/meta localize; body is
     the shipping.html cash-on-delivery truth, nothing more. */
  "pay-cod": A(
    "Cash on delivery",
    "Ordering & payment",
    "cod cash on delivery pay on delivery payment option ক্যাশ অন ডেলিভারি ডেলিভারির সময় নগদ",
    `<p>Cash on delivery (COD) is a listed payment option at checkout — choose it as the payment method when you place the order. No real payment is taken yet: orders are records of the marketplace flow, not real purchases, so no cash is collected on delivery either. See the <a href="/shipping.html#cash-on-delivery">Shipping Policy</a>.</p>`,
    `<p>ক্যাশ অন ডেলিভারি (COD) চেকআউটে একটি তালিকাভুক্ত পেমেন্ট মাধ্যম — অর্ডার দেওয়ার সময় পেমেন্টের মাধ্যম হিসেবে এটি বেছে নিন। এখনো কোনো আসল পেমেন্ট নেওয়া হয় না: অর্ডারগুলো মার্কেটপ্লেস প্রক্রিয়ার রেকর্ড মাত্র, আসল কেনাকাটা নয়, তাই ডেলিভারির সময়ও কোনো নগদ নেওয়া হয় না। দেখুন <a href="/shipping.html#cash-on-delivery">ডেলিভারি নীতি</a>।</p>`,
  ),
  /* Loop 45 FE-4 (E5 P3-1): checkout lists bKash/Nagad (simulation)
     but help contained neither word; exchange/payout/gift/commission
     and seller-intent queries dead-ended or landed on
     seller-nonresponse. Articles below state only checkout/seller
     reality from suite.js + seller.js + seller-terms.html: payment
     is simulation-only (no real money), gift message exists but
     wrapping does not, item exchange does not exist (return +
     reorder; coins exchange does), seller fee is 5% of the goods
     total of completed orders (no listing/annual fee), payouts go
     to bKash/Nagad/bank per Seller Terms but requesting one only
     records a pending request — no real money moves. Titles reuse
     store-language dict strings where one exists ("Payment
     methods", "Start selling now", "Payouts", "Tax (VAT)") so BN
     title/meta localize without touching FE-2's dict; the rest
     carry BN keywords + BN bodies and are handed to FE-2 for dict
     titles ("Seller commission and fees", "Gift options",
     "Exchange an item", group "Selling on Nook"). */
  "pay-methods": A(
    "Payment methods",
    "Ordering & payment",
    "payment methods payment method bkash nagad mobile wallet card pay how to pay বিকাশ নগদ পেমেন্ট পদ্ধতি মোবাইল ওয়ালেট কার্ড পেমেন্ট",
    `<p>Checkout lists four payment choices: <strong>Cash on delivery (simulation)</strong>, <strong>Card (simulation)</strong>, <strong>bKash (simulation)</strong> and <strong>Nagad (simulation)</strong>. If you saved a payment method in your account (card, bKash, Nagad or cash on delivery — only the last 4 digits are stored), you can pick that instead. No real payment is taken yet: choosing card, bKash or Nagad does not charge your card or wallet, and no cash is collected on delivery either — orders are records of the marketplace flow, not real purchases. See also <a href="${articleUrl("pay-cod")}">Cash on delivery</a>.</p>`,
    `<p>চেকআউটে চারটি পেমেন্টের পছন্দ থাকে: <strong>ক্যাশ অন ডেলিভারি (সিমুলেশন)</strong>, <strong>কার্ড (সিমুলেশন)</strong>, <strong>বিকাশ (সিমুলেশন)</strong> এবং <strong>নগদ (সিমুলেশন)</strong>। আপনার অ্যাকাউন্টে কোনো পেমেন্ট মাধ্যম সংরক্ষিত থাকলে (কার্ড, বিকাশ, নগদ বা ক্যাশ অন ডেলিভারি — শুধু শেষ ৪টি সংখ্যা সংরক্ষিত থাকে) সেটিও বেছে নিতে পারেন। এখনো কোনো আসল পেমেন্ট নেওয়া হয় না: কার্ড, বিকাশ বা নগদ বেছে নিলে আপনার কার্ড বা ওয়ালেট থেকে টাকা কাটা হয় না, আর ডেলিভারির সময়ও কোনো নগদ নেওয়া হয় না — অর্ডারগুলো মার্কেটপ্লেস প্রক্রিয়ার রেকর্ড মাত্র, আসল কেনাকাটা নয়। আরও দেখুন <a href="${articleUrl("pay-cod")}">ক্যাশ অন ডেলিভারি</a>।</p>`,
  ),
  "gift-options": A(
    "Gift options",
    "Ordering & payment",
    "gift gift wrapping gift message gift card present wrap উপহার উপহারের মোড়ক উপহারের বার্তা গিফট",
    `<p>At checkout you can add an optional <strong>gift message / order note</strong> — it is sent with the order to the seller. <strong>Gift wrapping is not available yet</strong>, and Nook sells no gift cards. Prices are not hidden on a packing slip either: there is no separate gift receipt. If the order is a gift, write what the seller needs to know in the order note.</p>`,
    `<p>চেকআউটে ঐচ্ছিক <strong>উপহারের বার্তা / অর্ডারের নোট</strong> যোগ করতে পারেন — এটি অর্ডারের সঙ্গে বিক্রেতার কাছে পাঠানো হয়। <strong>উপহারের মোড়ক এখনো নেই</strong>, এবং Nook কোনো গিফট কার্ড বিক্রি করে না। প্যাকিং স্লিপে দাম লুকানোর ব্যবস্থাও নেই: আলাদা কোনো উপহারের রসিদ দেওয়া হয় না। অর্ডারটি উপহার হলে বিক্রেতার যা জানা দরকার তা অর্ডারের নোটে লিখুন।</p>`,
  ),
  "exchange-item": A(
    "Exchange an item",
    "Returns",
    "exchange swap replace item size exchange change size বদলি বিনিময় এক্সচেঞ্জ সাইজ বদল",
    `<p>Nook has no direct item exchange — you cannot swap a delivered item for another size or colour in one step. Instead, <a href="${articleUrl("return")}">request a return</a> for the item you received (within the 15-day Buyer Protection window after delivery) and place a new order for the one you want. An order also cannot be changed after it is placed; if it has not shipped yet, cancel it and order again with the right details. (Coins are different: coins can be exchanged for coupons in <a href="/commerce.html?view=account&tab=coins">Account center → Coins</a> — 100 coins for a ৳10 coupon.)</p>`,
    `<p>Nook-এ সরাসরি পণ্য বদলির ব্যবস্থা নেই — ডেলিভারি পাওয়া পণ্য এক ধাপে অন্য সাইজ বা রঙের সঙ্গে বদলানো যায় না। তার বদলে পাওয়া পণ্যটির জন্য <a href="${articleUrl("return")}">ফেরতের আবেদন করুন</a> (ডেলিভারির পর ১৫ দিনের ক্রেতা সুরক্ষা সময়ের মধ্যে) এবং যেটি চান তার জন্য নতুন অর্ডার দিন। অর্ডার দেওয়ার পর তা বদলানোও যায় না; এখনো না পাঠানো হলে বাতিল করে সঠিক তথ্য দিয়ে আবার অর্ডার করুন। (কয়েন আলাদা: <a href="/commerce.html?view=account&tab=coins">অ্যাকাউন্ট সেন্টার → কয়েন</a>-এ কয়েন বদলে কুপন নেওয়া যায় — ১০০ কয়েনে ৳১০ কুপন।)</p>`,
  ),
  /* Loop 46 FE-4 (E5 P3-3): title was "Sell on Nook", duplicating
     seller-register's title EN+BN. "Start selling now" is an
     existing store-language dict key (BN এখনই বিক্রি শুরু করুন),
     so the rendered and server-parsed BN titles stay distinct
     with no dict edit, and its "selling" title token keeps
     "how to sell" ranking this article first (keyword-only
     "Open a store" dropped it below the seller-* articles). */
  "how-to-sell": A(
    "Start selling now",
    "Selling on Nook",
    "sell selling how to sell open store register seller become seller বিক্রি বিক্রেতা দোকান খুলুন বিক্রি করুন",
    `<p>Open a store from <a href="/commerce.html?view=seller">Seller Center</a> — registration has six steps: account, store type, agreement, store info, payout &amp; setup, and verification (KYC). Verification must be approved before your listings can be published. There is no listing fee; the marketplace fee is covered in <a href="${articleUrl("seller-commission")}">Seller commission and fees</a>, and payouts in <a href="${articleUrl("seller-payout")}">Payouts</a>. Already have a store? Sign in and Seller Center opens your store workspace.</p>`,
    `<p><a href="/commerce.html?view=seller">বিক্রেতা কেন্দ্র</a> থেকে দোকান খুলুন — নিবন্ধনে ছয়টি ধাপ আছে: অ্যাকাউন্ট, দোকানের ধরন, চুক্তি, দোকানের তথ্য, পেআউট ও সেটআপ, এবং যাচাই (KYC)। আপনার তালিকা প্রকাশের আগে যাচাই অনুমোদিত হতে হবে। তালিকাভুক্তির কোনো ফি নেই; মার্কেটপ্লেস ফি সম্পর্কে জানুন <a href="${articleUrl("seller-commission")}">বিক্রেতার কমিশন ও ফি</a>-তে, আর পেআউট সম্পর্কে <a href="${articleUrl("seller-payout")}">পেআউট</a>-এ। ইতিমধ্যে দোকান থাকলে সাইন ইন করুন — বিক্রেতা কেন্দ্রে আপনার দোকানের ওয়ার্কস্পেস খুলবে।</p>`,
  ),
  "seller-commission": A(
    "Seller commission and fees",
    "Selling on Nook",
    "seller commission commission marketplace fee selling fee charges কমিশন বিক্রেতা কমিশন ফি",
    `<p>Nook charges sellers a <strong>5% marketplace fee on the goods total of completed orders only</strong> — shipping is excluded, and the fee is reversed if an order is refunded. There is <strong>no listing fee and no annual service fee</strong>. That 5% is the seller commission; it is separate from the affiliate programme, whose commission rate is set per campaign and is not a fixed rate. The full wording is in the <a href="/seller-terms.html#fees">Seller Terms</a>.</p>`,
    `<p>Nook বিক্রেতাদের কাছ থেকে <strong>শুধু সম্পন্ন অর্ডারের পণ্যের মোট অঙ্কের উপর ৫% মার্কেটপ্লেস ফি</strong> নেয় — ডেলিভারি খরচ এর বাইরে, এবং অর্ডার রিফান্ড হলে ফি ফেরত দেওয়া হয়। <strong>তালিকাভুক্তির কোনো ফি নেই, বার্ষিক সার্ভিস ফিও নেই।</strong> এই ৫%-ই বিক্রেতার কমিশন; এটি অ্যাফিলিয়েট প্রোগ্রাম থেকে আলাদা, যার কমিশনের হার প্রতিটি ক্যাম্পেইনে ঠিক করা হয় এবং কোনো নির্দিষ্ট হার নয়। পুরো বিবরণ আছে <a href="/seller-terms.html#fees">বিক্রেতার শর্তাবলি</a>-তে।</p>`,
  ),
  "seller-payout": A(
    "Payouts",
    "Selling on Nook",
    "payout payouts seller payout withdraw withdrawal earnings bkash nagad bank পেআউট উত্তোলন আয় বিকাশ নগদ ব্যাংক",
    `<p>Seller payouts are made by <strong>bKash, Nagad or bank transfer</strong> to the payout method saved on your store, normally within 1–2 working days of a completed order (see the <a href="/seller-terms.html#payouts">Seller Terms</a>). Honest status: no real money moves on Nook yet — requesting a payout in Seller Center records a <strong>pending request</strong>, it does not send money to your wallet or bank. Set or change your payout method in Seller Center under Payments.</p>`,
    `<p>বিক্রেতার পেআউট <strong>বিকাশ, নগদ বা ব্যাংক ট্রান্সফারে</strong> আপনার দোকানে সংরক্ষিত পেআউট মাধ্যমে পাঠানো হয়, সাধারণত অর্ডার সম্পন্ন হওয়ার ১–২ কর্মদিবসের মধ্যে (দেখুন <a href="/seller-terms.html#payouts">বিক্রেতার শর্তাবলি</a>)। সৎ অবস্থা: Nook-এ এখনো কোনো আসল টাকা লেনদেন হয় না — বিক্রেতা কেন্দ্রে পেআউটের আবেদন করলে একটি <strong>অপেক্ষমাণ আবেদন</strong> রেকর্ড হয়, আপনার ওয়ালেট বা ব্যাংকে টাকা পাঠানো হয় না। পেআউট মাধ্যম ঠিক বা বদল করতে বিক্রেতা কেন্দ্রের পেমেন্ট অংশে যান।</p>`,
  ),
  "tax-vat": A(
    "Tax (VAT)",
    "Tax & invoice",
    "vat tax bangladesh value added tax ভ্যাট কর",
    `<p>Nook sells in Bangladesh only. At checkout the order summary shows a <strong>Tax (VAT)</strong> line, and it is currently <strong>৳0</strong> — no VAT amount is added to your total, and no real payment is taken yet. The checkout total is the authority on what an order costs. For a receipt, see <a href="${articleUrl("tax-invoice")}">How do I get an invoice/ receipt?</a> Foreign tax notices (EU, Korea, New Zealand, US) do not apply to Nook.</p>`,
    `<p>Nook শুধু বাংলাদেশে বিক্রি করে। চেকআউটে অর্ডারের সারাংশে <strong>কর (ভ্যাট)</strong> লাইন দেখা যায়, এবং তা এখন <strong>৳০</strong> — আপনার মোট অঙ্কে কোনো ভ্যাট যোগ হয় না, আর এখনো কোনো আসল পেমেন্টও নেওয়া হয় না। অর্ডারের খরচ কত তা চেকআউটের মোট অঙ্কই চূড়ান্তভাবে জানায়। রসিদের জন্য দেখুন <a href="${articleUrl("tax-invoice")}">ইনভয়েস/ রসিদ কীভাবে পাব?</a> বিদেশি করের বিজ্ঞপ্তি (ইইউ, কোরিয়া, নিউজিল্যান্ড, যুক্তরাষ্ট্র) Nook-এর ক্ষেত্রে প্রযোজ্য নয়।</p>`,
  ),
  /* Shipping & delivery */
  "ship-pickup": A(
    "Where can I pick up my item?",
    "Shipping & delivery",
    "pick up item pickup point collection locker store pickup",
    `<p>Nook has no pickup points. Every order is delivered to the address on the order. Check the delivery address on the order detail page in <a href="/commerce.html?view=orders">Orders &amp; returns</a>.</p>`,
    `<p>Nook-এ পণ্য তোলার কোনো পয়েন্ট নেই। প্রতিটি অর্ডার অর্ডারে থাকা ঠিকানায় ডেলিভারি হয়। <a href="/commerce.html?view=orders">অর্ডার ও ফেরত</a>-এ অর্ডারের বিস্তারিত পৃষ্ঠায় ডেলিভারির ঠিকানা দেখুন।</p>`,
  ),
  "ship-fast": A(
    "Fast Delivery Policy",
    "Shipping & delivery",
    "fast delivery policy express delivery guarantee",
    `<p>Nook has no Fast Delivery programme and no delivery-speed guarantee. The delivery estimate for an order is shown on its order detail page (“Get it by”). Delivery speed depends on the seller and the shipping method chosen at checkout.</p>`,
    `<p>Nook-এ দ্রুত ডেলিভারির কোনো প্রোগ্রাম নেই এবং ডেলিভারির গতির কোনো নিশ্চয়তাও নেই। অর্ডারের ডেলিভারির আনুমানিক সময় অর্ডারের বিস্তারিত পৃষ্ঠায় (“কবে পাবেন”) দেখা যায়। ডেলিভারির গতি বিক্রেতা ও চেকআউটে বেছে নেওয়া শিপিং পদ্ধতির উপর নির্ভর করে।</p>`,
  ),
  "ship-tracking-change": A(
    "Why does the shipment Tracking number change into a new one which shared with other orders?",
    "Shipping & delivery",
    "tracking number changed shared tracking number different",
    `<p>Nook itself does not issue carrier tracking numbers. When a seller marks an order shipped, they can add the carrier and tracking number, and that number then shows on the order page in <a href="/commerce.html?view=orders">Orders &amp; returns</a> — you can check it on the courier's own website. If the number on your order changes, looks shared with another order, or does not work on the courier's site, open a dispute from the order and ask the seller to confirm it; the order status shown there stays the tracking record for the order.</p>`,
    `<p>Nook নিজে কুরিয়ারের ট্র্যাকিং নম্বর দেয় না। বিক্রেতা অর্ডার পাঠানো হিসেবে চিহ্নিত করার সময় কুরিয়ার ও ট্র্যাকিং নম্বর যোগ করতে পারেন, আর সেই নম্বরটি তখন <a href="/commerce.html?view=orders">অর্ডার ও ফেরত</a>-এ অর্ডারের পৃষ্ঠায় দেখা যায় — কুরিয়ারের নিজের ওয়েবসাইটে তা যাচাই করতে পারেন। আপনার অর্ডারের নম্বর বদলে গেলে, অন্য অর্ডারের সঙ্গে ভাগ করা মনে হলে, বা কুরিয়ারের সাইটে কাজ না করলে অর্ডার থেকে বিরোধ খুলে বিক্রেতাকে তা নিশ্চিত করতে বলুন; সেখানে দেখানো অর্ডারের অবস্থাই অর্ডারের ট্র্যাকিং রেকর্ড থাকে।</p>`,
  ),
  "ship-when": A(
    "When will I receive my order?",
    "Shipping & delivery",
    "when will i receive my order delivery date arrival",
    `<p>Each order shows its own estimate: open the order in <a href="/commerce.html?view=orders">Orders &amp; returns</a> and look for “Get it by” on the order detail page. The estimate depends on the seller and the shipping method. If the date has passed and the order is not delivered, use the <a href="${articleUrl("track")}">Track Parcel</a> picker to check its current status.</p>`,
    `<p>প্রতিটি অর্ডারে নিজের আনুমানিক সময় দেওয়া থাকে: <a href="/commerce.html?view=orders">অর্ডার ও ফেরত</a>-এ অর্ডারটি খুলে অর্ডারের বিস্তারিত পৃষ্ঠায় “কবে পাবেন” দেখুন। আনুমানিক সময় বিক্রেতা ও শিপিং পদ্ধতির উপর নির্ভর করে। তারিখ পেরিয়ে গেলেও অর্ডার ডেলিভারি না হলে বর্তমান অবস্থা দেখতে <a href="${articleUrl("track")}">পার্সেল ট্র্যাক করুন</a> পিকারটি ব্যবহার করুন।</p>`,
  ),
  "ship-seller-ship": A(
    "When will seller ship the goods?",
    "Shipping & delivery",
    "when will seller ship goods dispatch ship date",
    `<p>Orders placed now get a ship-by deadline: <strong>ship by 3 days after the order was placed</strong>. The deadline shows on the order detail page. (Older orders placed before the deadline rule may have none.) The seller confirms the order and then ships it; the order status changes to Shipped when they do. Separately, the Seller Terms require the seller to declare shipment within 2 business days of payment unless the listing says otherwise — that declaration deadline is not the same as the order's 3-day ship-by date. An order still unshipped past its ship-by date is auto-cancelled. If an order sits on Placed with no movement, open a dispute — once a dispute is open the seller has 5 days to respond.</p>`,
    `<p>এখন দেওয়া অর্ডারে পাঠানোর সময়সীমা থাকে: অর্ডার দেওয়ার <strong>৩ দিনের মধ্যে পাঠাতে হবে</strong>। সময়সীমাটি অর্ডারের বিস্তারিত পৃষ্ঠায় দেখা যায়। (সময়সীমার নিয়ম চালুর আগে দেওয়া পুরোনো অর্ডারে এটি নাও থাকতে পারে।) বিক্রেতা প্রথমে অর্ডারটি নিশ্চিত করেন, তারপর পাঠান; পাঠালে অর্ডারের অবস্থা “পাঠানো হয়েছে” হয়। আলাদাভাবে, বিক্রেতার শর্তাবলি অনুযায়ী তালিকায় অন্যথা না বলা থাকলে পেমেন্টের ২ কর্মদিবসের মধ্যে বিক্রেতাকে পাঠানোর ঘোষণা দিতে হয় — সেই ঘোষণার সময়সীমা অর্ডারের ৩ দিনের পাঠানোর তারিখের সঙ্গে এক নয়। পাঠানোর তারিখ পেরিয়ে গেলেও না পাঠানো অর্ডার নিজে থেকেই বাতিল হয়ে যায়। কোনো অর্ডার “অর্ডার হয়েছে” অবস্থায় আটকে থাকলে বিরোধ খুলুন — বিরোধ খোলা হলে বিক্রেতার উত্তর দিতে ৫ দিন সময় থাকে।</p>`,
  ),
  "ship-faster": A(
    "How to make my packages arrive faster?",
    "Shipping & delivery",
    "make packages arrive faster quicker delivery speed up",
    `<p>Nook has no faster-delivery option to pick at checkout, and delivery speed cannot be changed after an order is placed. The estimate shown on the order detail page is the one the seller and shipping method give. For a future order, check the estimate before you pay.</p>`,
    `<p>Nook-এ চেকআউটে বেছে নেওয়ার মতো দ্রুত ডেলিভারির কোনো অপশন নেই, এবং অর্ডার দেওয়ার পর ডেলিভারির গতি বদলানো যায় না। অর্ডারের বিস্তারিত পৃষ্ঠায় দেখানো আনুমানিক সময়টিই বিক্রেতা ও শিপিং পদ্ধতি অনুযায়ী নির্ধারিত। পরের অর্ডারের জন্য পেমেন্টের আগে আনুমানিক সময়টি দেখে নিন।</p>`,
  ),
  /* Loop 50 FE-4 (E5 P3-2): dead duplicate "ship-fee" removed, its
     keywords (free shipping/order total/checkout/calculated) merged
     into this live article. Loop 44 FE-4 (E5 P3-1): "delivery charge" had no fee article in
     the top 10. Title reuses the dict string ("Shipping fee" -> BN
     ডেলিভারি চার্জ); body is shipping.html's estimates/fees truth
     plus the site-wide free-shipping threshold, nothing invented. */
  "ship-fee": A(
    "Shipping fee",
    "Shipping & delivery",
    "delivery charge shipping fee ship fee delivery fee delivery cost shipping cost charge free shipping order total checkout calculated কত ডেলিভারি চার্জ শিপিং ফি",
    `<p>Delivery times and costs are estimates — check them on the product page and at checkout before you order. The estimate shown depends on the seller and your delivery city, and the checkout total is the authority on what delivery costs for that order. Orders of ৳1,500 or more get free shipping. See <a href="/shipping.html#delivery-estimates-fees">Delivery estimates and fees</a> in the Shipping Policy.</p>`,
    `<p>ডেলিভারির সময় ও খরচ আনুমানিক — অর্ডার করার আগে পণ্যের পৃষ্ঠায় ও চেকআউটে দেখে নিন। দেখানো আনুমানিক সময় বিক্রেতা ও আপনার ডেলিভারি শহরের উপর নির্ভর করে, এবং ওই অর্ডারে ডেলিভারি খরচ কত তা চেকআউটের মোট অঙ্কই চূড়ান্তভাবে জানায়। ৳১,৫০০ বা তার বেশি অর্ডারে ডেলিভারি বিনামূল্যে। ডেলিভারি নীতিতে দেখুন <a href="/shipping.html#delivery-estimates-fees">ডেলিভারির আনুমানিক সময় ও ফি</a>।</p>`,
  ),
  /* Returns */
  "return-dropped": A(
    "Already dropped off the package but the page still shows it as not returned?",
    "Returns",
    "dropped off package returned not returned status not updated",
    `<p>The return status updates only when the seller confirms they received the package. If the status still has not updated after the seller confirms receipt, check the dispute for the order in <a href="/commerce.html?view=orders&tab=disputes">Orders &amp; returns → Disputes</a> and reply there.</p>`,
    `<p>বিক্রেতা প্যাকেজটি পেয়েছেন বলে নিশ্চিত করার পরই ফেরতের অবস্থা হালনাগাদ হয়। বিক্রেতা পাওয়া নিশ্চিত করার পরও অবস্থা হালনাগাদ না হলে <a href="/commerce.html?view=orders&tab=disputes">অর্ডার ও ফেরত → বিরোধ</a>-এ অর্ডারের বিরোধটি দেখুন এবং সেখানে উত্তর দিন।</p>`,
  ),
  "return-label": A(
    "How to use this Free returns label/QR code?",
    "Returns",
    "free returns label qr code print label return shipping",
    `<p>Nook issues no printable return label or QR code. Return instructions come through the dispute on the order: open <a href="/commerce.html?view=orders&tab=disputes">Orders &amp; returns → Disputes</a>, and follow what the seller writes there. If the seller has not written return instructions, reply in the dispute and ask for them.</p>`,
    `<p>Nook ছাপানো যায় এমন ফেরতের লেবেল বা QR কোড দেয় না। ফেরতের নির্দেশনা অর্ডারের বিরোধের মাধ্যমে আসে: <a href="/commerce.html?view=orders&tab=disputes">অর্ডার ও ফেরত → বিরোধ</a> খুলে বিক্রেতা সেখানে যা লিখেছেন তা অনুসরণ করুন। বিক্রেতা ফেরতের নির্দেশনা না লিখে থাকলে বিরোধে উত্তর দিয়ে চেয়ে নিন।</p>`,
  ),
  "return-categories": A(
    "What are the detailed categories and items?",
    "Returns",
    "free return categories items exclusions not eligible return",
    `<p>Free returns do not apply to these categories:</p><div class="policy-table-wrap"><table class="commerce-table policy-table"><thead><tr><th scope="col">Category</th><th scope="col">Examples</th></tr></thead><tbody><tr><td>Formal clothing</td><td>Dresses, suits, formal attire</td></tr><tr><td>Hair</td><td>Human hair wigs</td></tr><tr><td>Accessories &amp; luggage</td><td>Shoes, bags &amp; luggage</td></tr><tr><td>Electronics</td><td>Phones, laptops, tablets, projectors, 3D printers, earphones, smart watches, gaming consoles</td></tr></tbody></table></div><p>Other items can be returned within the 15-day Buyer Protection window after delivery (90 days for non-receipt) — see the <a href="/commerce.html?view=returns-policy">Return &amp; refund policy</a>.</p>`,
    `<p>এই বিভাগগুলোতে বিনামূল্যে ফেরত প্রযোজ্য নয়:</p><div class="policy-table-wrap"><table class="commerce-table policy-table"><thead><tr><th scope="col">বিভাগ</th><th scope="col">উদাহরণ</th></tr></thead><tbody><tr><td>ফরমাল পোশাক</td><td>ড্রেস, স্যুট, ফরমাল পোশাক</td></tr><tr><td>চুল</td><td>মানুষের চুলের উইগ</td></tr><tr><td>অনুষঙ্গ ও লাগেজ</td><td>জুতা, ব্যাগ ও লাগেজ</td></tr><tr><td>ইলেকট্রনিকস</td><td>ফোন, ল্যাপটপ, ট্যাবলেট, প্রজেক্টর, 3D প্রিন্টার, ইয়ারফোন, স্মার্ট ঘড়ি, গেমিং কনসোল</td></tr></tbody></table></div><p>অন্যান্য পণ্য ডেলিভারির পর ১৫ দিনের ক্রেতা সুরক্ষা সময়ের মধ্যে ফেরত দেওয়া যায় (না পাওয়ার ক্ষেত্রে ৯০ দিন) — দেখুন <a href="/commerce.html?view=returns-policy">ফেরত ও রিফান্ড নীতি</a>।</p>`,
  ),
  "return-cancel": A(
    "How can I cancel my return request?",
    "Returns",
    "cancel return request withdraw return undo return",
    `<p>Once a return request (a dispute) is open, there is no cancel button for it on Nook. The seller's response decides it: if the seller declines the return, the request ends; if they accept it, follow the return instructions. Reply in the dispute in <a href="/commerce.html?view=orders&tab=disputes">Orders &amp; returns → Disputes</a> if you no longer want to return the item.</p>`,
    `<p>ফেরতের আবেদন (একটি বিরোধ) খোলা হলে Nook-এ তা বাতিল করার কোনো বোতাম নেই। বিক্রেতার উত্তরে সিদ্ধান্ত হয়: বিক্রেতা ফেরত প্রত্যাখ্যান করলে আবেদনটি শেষ হয়ে যায়; মেনে নিলে ফেরতের নির্দেশনা অনুসরণ করুন। পণ্যটি আর ফেরত দিতে না চাইলে <a href="/commerce.html?view=orders&tab=disputes">অর্ডার ও ফেরত → বিরোধ</a>-এ বিরোধে উত্তর দিন।</p>`,
  ),
  "return-add-cancel": A(
    "How to add or cancel some return items?",
    "Returns",
    "add cancel return items change return items partial return",
    `<p>Return items are chosen when the dispute is opened — pick the items, the reason, and refund-only or return &amp; refund at that point. After the dispute is open, items cannot be added or removed from it. If you need to return a different item from the same order, that is a separate dispute, and only one open dispute per order is allowed — so settle the first one before opening another.</p>`,
    `<p>বিরোধ খোলার সময়ই ফেরতের পণ্য বেছে নেওয়া হয় — তখনই পণ্য, কারণ এবং শুধু রিফান্ড নাকি ফেরত ও রিফান্ড তা ঠিক করুন। বিরোধ খোলার পর এতে পণ্য যোগ বা বাদ দেওয়া যায় না। একই অর্ডারের অন্য কোনো পণ্য ফেরত দিতে হলে সেটি আলাদা বিরোধ, এবং প্রতি অর্ডারে একবারে একটি মাত্র খোলা বিরোধ থাকতে পারে — তাই প্রথমটি মিটিয়ে তারপর আরেকটি খুলুন।</p>`,
  ),
  /* Refunds */
  "refund-request": {
    title: "How to Request a Refund?",
    group: "Refunds",
    keywords: "request refund ask refund money back how to refund",
    kind: "picker",
    picker: "refund",
  },
  "refund-delay": A(
    "Why haven't I received the refund after the refund process was completed?",
    "Refunds",
    "refund not received delay refund completed where is refund refund delay রিফান্ড দেরি",
    `<p>Refunds typically take <strong>3–20 working days</strong> to reach the original payment method after the refund is approved — the time depends on the bank or wallet, not on Nook. Check the refund in the <a href="${articleUrl("refund")}">Refund Progress</a> picker first: if it shows no refund in progress for the order, no refund was started. Note that no real money moves on Nook.</p>`,
    `<p>রিফান্ড অনুমোদনের পর আসল পেমেন্ট মাধ্যমে পৌঁছাতে সাধারণত <strong>৩–২০ কর্মদিবস</strong> লাগে — সময়টি ব্যাংক বা ওয়ালেটের উপর নির্ভর করে, Nook-এর উপর নয়। প্রথমে <a href="${articleUrl("refund")}">রিফান্ডের অগ্রগতি</a> পিকারে অর্ডারের রিফান্ড দেখুন: সেখানে কোনো রিফান্ড চলমান না দেখালে কোনো রিফান্ড শুরুই হয়নি। মনে রাখবেন, Nook-এ কোনো আসল টাকা লেনদেন হয় না।</p>`,
  ),
  "refund-installment": A(
    "Refund Policy for Installment Payments",
    "Refunds",
    "installment payments refund emi refund policy",
    `<p>Nook has no installment payments, so there is no installment-refund policy. Orders are paid in one go at checkout (no real money moves), and refunds follow the normal rule: 3–20 working days to the original payment method once approved.</p>`,
    `<p>Nook-এ কিস্তিতে পেমেন্ট নেই, তাই কিস্তির রিফান্ডের নীতিও নেই। চেকআউটে অর্ডারের পুরো টাকা একবারে দেওয়া হয় (কোনো আসল টাকা লেনদেন হয় না), এবং রিফান্ড স্বাভাবিক নিয়মে হয়: অনুমোদনের পর আসল পেমেন্ট মাধ্যমে ৩–২০ কর্মদিবস।</p>`,
  ),
  "refund-korea-bank": A(
    "Not applicable to Nook: Bank code & swift code reference for Korea bank transfer only",
    "Refunds",
    "bank code swift code korea bank transfer reference",
    `<p>Nook does not pay refunds by bank transfer, in Korea or anywhere else. Refunds go back to the original payment method, and no real money moves on Nook, so no bank codes or SWIFT references apply.</p>`,
    `<p>Nook কোরিয়ায় বা অন্য কোথাও ব্যাংক ট্রান্সফারে রিফান্ড দেয় না। রিফান্ড আসল পেমেন্ট মাধ্যমেই ফেরত যায়, এবং Nook-এ কোনো আসল টাকা লেনদেন হয় না, তাই কোনো ব্যাংক কোড বা SWIFT রেফারেন্স প্রযোজ্য নয়।</p>`,
  ),
  "refund-arn": A(
    "What is ARN?",
    "Refunds",
    "arn acquirer reference number refund reference bank",
    `<p>ARN stands for Acquirer Reference Number — a reference your bank can use to trace a card refund. Nook issues no ARN: no real money moves on Nook, so no real card refund — and no ARN — is ever created. If a refund shows as approved in the <a href="${articleUrl("refund")}">Refund Progress</a> picker, allow 3–20 working days for it to reach the original payment method.</p>`,
    `<p>ARN মানে Acquirer Reference Number — আপনার ব্যাংক কার্ডের রিফান্ড খুঁজতে যে রেফারেন্স ব্যবহার করতে পারে। Nook কোনো ARN দেয় না: Nook-এ কোনো আসল টাকা লেনদেন হয় না, তাই কোনো আসল কার্ড রিফান্ড — এবং কোনো ARN — কখনো তৈরি হয় না। <a href="${articleUrl("refund")}">রিফান্ডের অগ্রগতি</a> পিকারে রিফান্ড অনুমোদিত দেখালে আসল পেমেন্ট মাধ্যমে পৌঁছাতে ৩–২০ কর্মদিবস সময় দিন।</p>`,
  ),
  "refund-issues": A(
    "Refund issues",
    "Refunds",
    "refund issues refund problem refund wrong amount",
    `<p>Most refund problems are one of these:</p><ul><li><strong>No refund started:</strong> a refund only starts when a dispute is resolved in your favour or the seller agrees to it. Check the <a href="${articleUrl("refund")}">Refund Progress</a> picker for the order.</li><li><strong>Still waiting:</strong> refunds take 3–20 working days after approval.</li><li><strong>Wrong amount:</strong> the refund amount is shown on the dispute once it is resolved — check it in <a href="/commerce.html?view=orders&tab=disputes">Orders &amp; returns → Disputes</a>.</li></ul><p>No real money moves on Nook.</p>`,
    `<p>বেশিরভাগ রিফান্ড সমস্যা এর মধ্যে একটি:</p><ul><li><strong>রিফান্ড শুরু হয়নি:</strong> বিরোধ আপনার পক্ষে মিটলে বা বিক্রেতা রাজি হলেই রিফান্ড শুরু হয়। অর্ডারের <a href="${articleUrl("refund")}">রিফান্ডের অগ্রগতি</a> পিকার দেখুন।</li><li><strong>এখনো অপেক্ষায়:</strong> অনুমোদনের পর রিফান্ড পৌঁছাতে ৩–২০ কর্মদিবস লাগে।</li><li><strong>ভুল অঙ্ক:</strong> বিরোধ মিটে গেলে রিফান্ডের অঙ্ক বিরোধে দেখা যায় — <a href="/commerce.html?view=orders&tab=disputes">অর্ডার ও ফেরত → বিরোধ</a>-এ দেখুন।</li></ul><p>Nook-এ কোনো আসল টাকা লেনদেন হয় না।</p>`,
  ),
  "refund-when": A(
    "When will I get my refund?",
    "Refunds",
    "when will i get my refund refund time how long refund",
    `<p>Once a refund is approved, it typically takes <strong>3–20 working days</strong> to reach the original payment method, depending on the bank or wallet. Check whether a refund is in progress for your order with the <a href="${articleUrl("refund")}">Refund Progress</a> picker. No real money moves on Nook.</p>`,
    `<p>রিফান্ড অনুমোদন হলে আসল পেমেন্ট মাধ্যমে পৌঁছাতে সাধারণত ৩–২০ কর্মদিবস লাগে, ব্যাংক বা ওয়ালেট অনুযায়ী। আপনার অর্ডারে রিফান্ড চলছে কি না তা <a href="${articleUrl("refund")}">রিফান্ডের অগ্রগতি</a> পিকারে দেখুন। Nook-এ কোনো আসল টাকা লেনদেন হয় না।</p>`,
  ),
  "coupon-not-received": A(
    "Coupon not received",
    "Refunds",
    "coupon not received missing coupon where is my coupon",
    `<p>Coupons on your account are listed in <a href="/commerce.html?view=account&tab=coupons">Account center → Coupons</a>. Nook currently has no public coupon codes to collect or copy, so there is nothing to claim from the homepage or SuperDeals — if no coupon is listed in your wallet, none has been issued to your account. An eligible wallet coupon applies automatically at checkout; if one does not apply, checkout tells you why (minimum spend, scope, or expiry).</p>`,
    `<p>আপনার অ্যাকাউন্টের কুপনগুলো <a href="/commerce.html?view=account&tab=coupons">অ্যাকাউন্ট সেন্টার → কুপন</a>-এ তালিকাভুক্ত থাকে। Nook-এ এখন সংগ্রহ বা কপি করার মতো কোনো পাবলিক কুপন কোড নেই, তাই হোমপেজ বা সুপারডিলস থেকে দাবি করার কিছু নেই — ওয়ালেটে কোনো কুপন না থাকলে আপনার অ্যাকাউন্টে কোনো কুপন দেওয়া হয়নি। যোগ্য ওয়ালেট কুপন চেকআউটে স্বয়ংক্রিয়ভাবে প্রয়োগ হয়; কোনোটি প্রয়োগ না হলে চেকআউটেই কারণ জানানো হয় (সর্বনিম্ন খরচ, প্রযোজ্য পরিসর, বা মেয়াদ)।</p>`,
  ),
  /* Searching & communicating */
  "contact-seller": A(
    "How can I contact the seller?",
    "Searching & communicating",
    "contact seller message seller chat seller talk to seller",
    `<p>Seller messaging isn't available on Nook yet — there is no message centre, and the Message buttons have been removed. For anything that needs an answer, open a dispute from the order: once a dispute is open the seller has 5 days to respond, and the dispute escalates to Nook mediation if they don't.</p>`,
    `<p>Nook-এ বিক্রেতাকে বার্তা পাঠানোর উপায় এখনো নেই — কোনো মেসেজ সেন্টার নেই, এবং বার্তার বোতামগুলো সরিয়ে দেওয়া হয়েছে। উত্তরের প্রয়োজন হলে অর্ডার থেকে বিরোধ খুলুন: বিরোধ খোলা হলে বিক্রেতার উত্তর দিতে ৫ দিন সময় থাকে, আর উত্তর না দিলে বিরোধটি Nook-এর মধ্যস্থতায় চলে যায়।</p>`,
  ),
  "find-item": A(
    "How can I find a specific item?",
    "Searching & communicating",
    "find specific item search product find product",
    `<p>Use the search box in the header — type the product name, brand, or a keyword. Narrow results with the department filter, the price filter, or the sort order. Each product page also shows related items from the same store.</p>`,
    `<p>হেডারের সার্চ বক্স ব্যবহার করুন — পণ্যের নাম, ব্র্যান্ড বা মূল শব্দ লিখুন। বিভাগের ফিল্টার, দামের ফিল্টার বা সাজানোর ক্রম দিয়ে ফলাফল ছোট করুন। প্রতিটি পণ্যের পৃষ্ঠায় একই দোকানের সম্পর্কিত পণ্যও দেখা যায়।</p>`,
  ),
  "seller-reliable": A(
    "How can I check if a seller is reliable?",
    "Searching & communicating",
    "check seller reliable trustworthy seller rating feedback",
    `<p>Open the store page: it shows the store's rating (when it has one), follower count, and feedback history — buyer reviews for the store with an average rating and a positive-feedback share. The product reviews on each listing are another signal. There is no 48-hour reply rule to judge a seller by; the dispute on an order carries a 5-day seller-response clock.</p>`,
    `<p>দোকানের পৃষ্ঠা খুলুন: সেখানে দোকানের রেটিং (থাকলে), ফলোয়ার সংখ্যা ও ফিডব্যাকের ইতিহাস দেখা যায় — দোকানের জন্য ক্রেতাদের রিভিউ, গড় রেটিং ও ইতিবাচক ফিডব্যাকের হারসহ। প্রতিটি পণ্যের রিভিউও আরেকটি ইঙ্গিত। বিক্রেতাকে যাচাই করার জন্য ৪৮ ঘণ্টার উত্তরের কোনো নিয়ম নেই; অর্ডারের বিরোধে বিক্রেতার উত্তরের জন্য ৫ দিনের ঘড়ি থাকে।</p>`,
  ),
  /* Coupons & promotions */
    /* Council Loop 41 FE-4 (E5 P3-2): coupons are decided OFF — no
       public codes to collect/copy (old sale codes expired, hero
       tiles removed). Copy below is honest about that: only a
       coupon already in the account wallet can apply, and checkout
       auto-applies the best eligible one. Articles stay noindex
       (server META_NOINDEX_HELP_ARTICLES, untouched). */
  "coupon-apply": A(
    "How can I apply coupon codes and other discounts?",
    "Coupons & promotions",
    "apply coupon codes discounts promo code use coupon checkout",
    `<p>Nook currently has no public coupon codes to enter — there are no codes to collect or copy from the homepage, SuperDeals or store pages, and old sale codes have expired. If a coupon is already in your <a href="/commerce.html?view=account&tab=coupons">Coupons wallet</a>, checkout applies the best eligible one automatically where it is eligible, and the checkout total is the authority on what it pays. You can remove an applied coupon at checkout if you would rather not use it.</p>`,
    `<p>Nook-এ এখন লেখার মতো কোনো পাবলিক কুপন কোড নেই — হোমপেজ, সুপারডিলস বা দোকানের পৃষ্ঠা থেকে সংগ্রহ বা কপি করার কোনো কোড নেই, এবং পুরোনো সেল কোডগুলোর মেয়াদ শেষ হয়ে গেছে। আপনার <a href="/commerce.html?view=account&tab=coupons">কুপন ওয়ালেটে</a> আগে থেকেই কোনো কুপন থাকলে, যেখানে যোগ্য সেখানে চেকআউট সেরা যোগ্য কুপনটি স্বয়ংক্রিয়ভাবে প্রয়োগ করে, এবং সেটি কত ছাড় দেয় তা চেকআউটের মোট অঙ্কই চূড়ান্তভাবে জানায়। ব্যবহার করতে না চাইলে চেকআউটে প্রয়োগ করা কুপন সরিয়ে দিতে পারেন।</p>`,
  ),
  "coupon-why-not": A(
    "Why can't I use some coupon codes?",
    "Coupons & promotions",
    "why cannot use coupon code invalid coupon expired not working",
    `<p>Nook currently has no public coupon codes, so a code copied from an old sale or another site will not work. A coupon already in your wallet may not apply to a given order for one of these reasons, and checkout tells you which: the order is below its <strong>minimum spend</strong>, it is for a different <strong>store or product</strong> than what is in the cart, it has <strong>expired</strong>, or it was <strong>already redeemed</strong>. The wallet shows each coupon's terms next to it.</p>`,
    `<p>Nook-এ এখন কোনো পাবলিক কুপন কোড নেই, তাই পুরোনো সেল বা অন্য সাইট থেকে কপি করা কোড কাজ করবে না। আপনার ওয়ালেটে আগে থেকে থাকা কুপন কোনো অর্ডারে প্রয়োগ না হওয়ার কারণগুলোর একটি হতে পারে, এবং চেকআউটে কোনটি তা জানিয়ে দেওয়া হয়: অর্ডারটি তার <strong>সর্বনিম্ন খরচের</strong> নিচে, এটি কার্টের পণ্য বা দোকানের জন্য নয়, এর <strong>মেয়াদ শেষ হয়ে গেছে</strong>, অথবা এটি <strong>ইতিমধ্যে ব্যবহার করা হয়েছে</strong>। ওয়ালেটে প্রতিটি কুপনের পাশে তার শর্তাবলি দেখা যায়।</p>`,
  ),
  "coupon-get": A(
    "How can I get coupon codes and other discounts?",
    "Coupons & promotions",
    "get coupon codes discounts where coupons free coupons",
    `<p>Right now there are no public coupon codes to get on Nook — nothing to collect or copy from the homepage, SuperDeals or store pages, and old sale codes have expired. Any coupon issued to your account appears in <a href="/commerce.html?view=account&tab=coupons">Account center → Coupons</a> and applies automatically at checkout where it is eligible. Discounts that do exist are shown in the price itself on deal pages, and coins still earn and spend as described in <a href="${articleUrl("coupon-coins")}">How do coins work?</a></p>`,
    `<p>এখন Nook-এ পাওয়ার মতো কোনো পাবলিক কুপন কোড নেই — হোমপেজ, সুপারডিলস বা দোকানের পৃষ্ঠা থেকে সংগ্রহ বা কপি করার কিছু নেই, এবং পুরোনো সেল কোডগুলোর মেয়াদ শেষ হয়ে গেছে। আপনার অ্যাকাউন্টে দেওয়া যেকোনো কুপন <a href="/commerce.html?view=account&tab=coupons">অ্যাকাউন্ট সেন্টার → কুপন</a>-এ দেখা যায় এবং যেখানে যোগ্য সেখানে চেকআউটে স্বয়ংক্রিয়ভাবে প্রয়োগ হয়। যেসব ছাড় আছে সেগুলো ডিল পৃষ্ঠায় দামের মধ্যেই দেখানো হয়, এবং কয়েন এখনো আগের মতোই আয় ও খরচ করা যায় — দেখুন <a href="${articleUrl("coupon-coins")}">কয়েন কীভাবে কাজ করে?</a></p>`,
  ),
  "coupon-affiliate": A(
    "Do you have an Affiliate Program?",
    "Coupons & promotions",
    "affiliate program earn commission promote products referral",
    `<p>Yes — Nook has a buyer-facing affiliate programme (invite-only pilot). Sign up from the <a href="/commerce.html?view=affiliate">Affiliate page</a> with your name, email and channel; approval is manual, and your affiliate code shows in your account once approved. You earn commission on sales made through your code — the rate is set per campaign, so no fixed rate is promised here.</p>`,
    `<p>হ্যাঁ — Nook-এ ক্রেতাদের জন্য অ্যাফিলিয়েট প্রোগ্রাম আছে (শুধু আমন্ত্রণে, পরীক্ষামূলক)। <a href="/commerce.html?view=affiliate">অ্যাফিলিয়েট পৃষ্ঠা</a> থেকে নাম, ইমেইল ও চ্যানেল দিয়ে সাইন আপ করুন; অনুমোদন হাতে হয়, এবং অনুমোদনের পর আপনার অ্যাফিলিয়েট কোড অ্যাকাউন্টে দেখা যায়। আপনার কোডের মাধ্যমে হওয়া বিক্রিতে আপনি কমিশন পান — হার প্রতিটি ক্যাম্পেইনে ঠিক করা হয়, তাই এখানে কোনো নির্দিষ্ট হার দেওয়া হয়নি।</p>`,
  ),
  "coupon-coins": A(
    "How do coins work?",
    "Coupons & promotions",
    "how do coins work coins earn coins spend coins wallet",
    `<p>Coins are Nook's reward currency. Earn <strong>+20 coins</strong> from the daily check-in in <a href="/commerce.html?view=account&tab=coins">Account center → Coins</a>, <strong>+5 coins</strong> when a delivery is confirmed, and <strong>+5 coins</strong> for each review you post (once per review you write — editing a review doesn't pay again). Spend them at checkout: <strong>100 coins are worth ৳10 off</strong>, up to half of the order subtotal. Your balance is in the Coins wallet — coins are not combined with a cash value anywhere else.</p>`,
    `<p>কয়েন Nook-এর পুরস্কারের মুদ্রা। আয় করুন: <a href="/commerce.html?view=account&tab=coins">অ্যাকাউন্ট সেন্টার → কয়েন</a>-এ প্রতিদিন চেক-ইনে <strong>+২০ কয়েন</strong>, ডেলিভারি নিশ্চিত হলে <strong>+৫ কয়েন</strong>, এবং প্রতিটি রিভিউ পোস্ট করলে <strong>+৫ কয়েন</strong> (লেখা প্রতি রিভিউতে একবার — রিভিউ সম্পাদনা করলে আবার পাওয়া যায় না)। চেকআউটে খরচ করুন: <strong>১০০ কয়েন ৳১০ ছাড়ের সমান</strong>, অর্ডারের সাবটোটালের অর্ধেক পর্যন্ত। আপনার ব্যালান্স কয়েন ওয়ালেটে আছে — কয়েন অন্য কোনো নগদ মূল্যের সঙ্গে মেশানো হয় না।</p>`,
  ),
  "coupon-combine": A(
    "Can coins be combined with other discounts?",
    "Coupons & promotions",
    "coins combined discounts stack coins coupon together",
    `<p>Coins work at checkout on their own: tick “use coins” and the preview shows the discount before you pay — 100 coins are worth ৳10, up to half of the order subtotal. Nook currently has no public coupon codes to combine with them; if a coupon is already in your account wallet and eligible for the order, checkout applies it automatically and the preview shows both discounts.</p>`,
    `<p>কয়েন চেকআউটে নিজে থেকেই কাজ করে: “কয়েন ব্যবহার করুন” টিক দিলে পেমেন্টের আগে প্রিভিউতে ছাড় দেখা যায় — ১০০ কয়েন ৳১০-এর সমান, অর্ডারের সাবটোটালের অর্ধেক পর্যন্ত। এগুলোর সঙ্গে মেলানোর মতো কোনো পাবলিক কুপন কোড এখন Nook-এ নেই; আপনার অ্যাকাউন্ট ওয়ালেটে আগে থেকে কোনো কুপন থাকলে এবং সেটি অর্ডারের জন্য যোগ্য হলে, চেকআউট সেটি স্বয়ংক্রিয়ভাবে প্রয়োগ করে এবং প্রিভিউতে দুটি ছাড়ই দেখা যায়।</p>`,
  ),
  /* Feedback */
  "feedback-leave": A(
    "How do I leave feedback?",
    "Feedback",
    "leave feedback write review rate product review",
    `<p>Open the product page and choose <strong>Write a review</strong> in the reviews section. Pick a star rating, write what you thought, and post it. Reviews are shown on the product page once posted.</p>`,
    `<p>পণ্যের পৃষ্ঠা খুলে রিভিউ বিভাগে <strong>রিভিউ লিখুন</strong> বেছে নিন। তারকার রেটিং দিন, আপনার মতামত লিখুন এবং পোস্ট করুন। পোস্ট করার পর রিভিউগুলো পণ্যের পৃষ্ঠায় দেখা যায়।</p>`,
  ),
  "feedback-change": A(
    "How do I change feedback?",
    "Feedback",
    "change feedback edit review update review correct review",
    `<p>Yes — open the product page, find your own review in the reviews section and choose <strong>Edit</strong>. You can change the star rating, title and text; only your own reviews show the Edit button, and the server refuses edits to anyone else's review.</p>`,
    `<p>হ্যাঁ — পণ্যের পৃষ্ঠা খুলে রিভিউ বিভাগে আপনার নিজের রিভিউটি খুঁজে <strong>সম্পাদনা করুন</strong> বেছে নিন। তারকার রেটিং, শিরোনাম ও লেখা বদলাতে পারেন; শুধু আপনার নিজের রিভিউতেই “সম্পাদনা করুন” বোতাম দেখা যায়, এবং সার্ভার অন্য কারও রিভিউ সম্পাদনা করতে দেয় না।</p>`,
  ),
  "feedback-hidden": A(
    "Why my feedback is not displayed?",
    "Feedback",
    "feedback not displayed review missing review not showing",
    `<p>Reviews appear on the product page once posted, newest first. If yours is missing, check that you posted it while signed in to this account — reviews posted while signed out are not saved. A review on the wrong product page will not show on the one you are looking at.</p>`,
    `<p>পোস্ট করার পর রিভিউগুলো পণ্যের পৃষ্ঠায় নতুন থেকে পুরোনো ক্রমে দেখা যায়। আপনারটি না দেখা গেলে যাচাই করুন যে এই অ্যাকাউন্টে সাইন ইন থাকা অবস্থায় পোস্ট করেছিলেন কি না — সাইন আউট অবস্থায় পোস্ট করা রিভিউ সংরক্ষিত হয় না। ভুল পণ্যের পৃষ্ঠায় দেওয়া রিভিউ আপনি যে পৃষ্ঠাটি দেখছেন সেটিতে দেখা যাবে না।</p>`,
  ),
  /* Rules & Policies */
  "rules-abuse": A(
    "Abuse of Reporting Rules",
    "Rules & Policies",
    "abuse of reporting rules false reports misuse report",
    `<p>Nook has no published Abuse of Reporting rules yet. Reports are made from the <a href="/commerce.html?view=disputes-reports">Disputes &amp; Reports</a> page. Reports that are not genuine are ignored; repeated misuse can lead to the report feature being unavailable for the account.</p>`,
    `<p>Nook-এ রিপোর্টিংয়ের অপব্যবহার নিয়ে এখনো কোনো প্রকাশিত নিয়ম নেই। রিপোর্ট করা হয় <a href="/commerce.html?view=disputes-reports">বিরোধ ও প্রতিবেদন</a> পৃষ্ঠা থেকে। সত্য নয় এমন রিপোর্ট উপেক্ষা করা হয়; বারবার অপব্যবহার করলে অ্যাকাউন্টের জন্য রিপোর্টের সুবিধা বন্ধ হয়ে যেতে পারে।</p>`,
  ),
  "rules-quarantine": A(
    "Notice on Quarantine-Subject Items",
    "Rules & Policies",
    "quarantine subject items restricted items prohibited notice",
    `<p>Nook publishes no quarantine-subject items list. What cannot be sold on Nook is covered in the <a href="/terms.html">Terms of Use</a>. If a listing looks unsafe or illegal, report it from the <a href="/commerce.html?view=disputes-reports">Disputes &amp; Reports</a> page.</p>`,
    `<p>Nook কোনো কোয়ারেন্টিন-সংক্রান্ত পণ্যের তালিকা প্রকাশ করে না। Nook-এ কী বিক্রি করা যায় না তা <a href="/terms.html">ব্যবহারের শর্তাবলি</a>-তে আছে। কোনো তালিকা অনিরাপদ বা অবৈধ মনে হলে <a href="/commerce.html?view=disputes-reports">বিরোধ ও প্রতিবেদন</a> পৃষ্ঠা থেকে রিপোর্ট করুন।</p>`,
  ),
  "rules-promo-benefits": A(
    "Promotion Benefits Terms & Conditions",
    "Rules & Policies",
    "promotion benefits terms conditions promo benefits",
    `<p>Nook has no published Promotion Benefits terms yet. The promotions that exist are the ones shown on the site — deal prices, coupons and coins — and each of those states its own terms where it appears (minimum spend, expiry).</p>`,
    `<p>Nook-এ এখনো কোনো প্রকাশিত প্রমোশন সুবিধার শর্তাবলি নেই। যেসব প্রমোশন আছে সেগুলোই সাইটে দেখা যায় — ডিলের দাম, কুপন ও কয়েন — এবং প্রতিটি যেখানে দেখা যায় সেখানেই নিজের শর্ত জানায় (সর্বনিম্ন খরচ, মেয়াদ)।</p>`,
  ),
  "rules-promo-terms": A(
    "Promotional Terms & Conditions",
    "Rules & Policies",
    "promotional terms conditions sale terms promo terms",
    `<p>Nook has no published Promotional terms document yet. Sale prices, coupons and coin rewards work as described on the pages that show them, and the checkout total is always the authority on what a promotion pays. The site's general rules are in the <a href="/terms.html">Terms of Use</a>.</p>`,
    `<p>Nook-এ এখনো কোনো প্রকাশিত প্রমোশনাল শর্তাবলির নথি নেই। সেলের দাম, কুপন ও কয়েন পুরস্কার যেসব পৃষ্ঠায় দেখা যায় সেখানে বর্ণনা অনুযায়ীই কাজ করে, এবং কোনো প্রমোশন কত দেয় তা চেকআউটের মোট অঙ্কই সবসময় চূড়ান্তভাবে জানায়। সাইটের সাধারণ নিয়ম <a href="/terms.html">ব্যবহারের শর্তাবলি</a>-তে আছে।</p>`,
  ),
  "rules-coupon-terms": A(
    "Coupons Terms & Conditions",
    "Rules & Policies",
    "coupons terms conditions coupon rules voucher terms",
    `<p>Coupon rules on Nook: there are currently no public coupon codes to collect, copy or enter, and old sale codes have expired. A coupon already issued to your account is checked by the server against its minimum spend, scope (sitewide, store or product) and expiry, applies automatically at checkout where eligible, and cannot be used again once redeemed. See <a href="${articleUrl("coupon-apply")}">How can I apply coupon codes</a> and <a href="${articleUrl("coupon-why-not")}">Why can't I use some coupon codes?</a></p>`,
    `<p>Nook-এ কুপনের নিয়ম: এখন সংগ্রহ, কপি বা লেখার মতো কোনো পাবলিক কুপন কোড নেই, এবং পুরোনো সেল কোডগুলোর মেয়াদ শেষ হয়ে গেছে। আপনার অ্যাকাউন্টে আগে থেকে দেওয়া কুপন সার্ভার তার সর্বনিম্ন খরচ, প্রযোজ্য পরিসর (সাইটজুড়ে, দোকান বা পণ্য) ও মেয়াদের বিপরীতে যাচাই করে; যেখানে যোগ্য সেখানে সেটি চেকআউটে স্বয়ংক্রিয়ভাবে প্রয়োগ হয়, এবং একবার ব্যবহারের পর আবার ব্যবহার করা যায় না। দেখুন <a href="${articleUrl("coupon-apply")}">কুপন কোড কীভাবে ব্যবহার করবেন</a> এবং <a href="${articleUrl("coupon-why-not")}">কিছু কুপন কোড কেন ব্যবহার করা যায় না?</a></p>`,
  ),
  /* Tax & invoice */
  "tax-invoice": A(
    "How do I get an invoice/ receipt?",
    "Tax & invoice",
    "invoice receipt get invoice download receipt bill tax invoice কর ইনভয়েস",
    `<p>Open the order in <a href="/commerce.html?view=orders">Orders &amp; returns</a> and choose <strong>Invoice</strong> on the order detail page. The invoice shows the order number, items, totals and payment method. Cancelled orders are marked as cancelled on the invoice.</p>`,
    `<p><a href="/commerce.html?view=orders">অর্ডার ও ফেরত</a>-এ অর্ডারটি খুলে অর্ডারের বিস্তারিত পৃষ্ঠায় <strong>ইনভয়েস</strong> বেছে নিন। ইনভয়েসে অর্ডার নম্বর, পণ্য, মোট অঙ্ক ও পেমেন্টের মাধ্যম দেখা যায়। বাতিল হওয়া অর্ডার ইনভয়েসে বাতিল হিসেবে চিহ্নিত থাকে।</p>`,
  ),
  "tax-nz": A(
    "Not applicable to Nook: Notice on New Zealand GST Tax",
    "Tax & invoice",
    "new zealand gst tax nz tax",
    `<p>Not applicable to Nook. Nook sells in Bangladesh only and does not handle New Zealand GST.</p>`,
    `<p>Nook-এর ক্ষেত্রে প্রযোজ্য নয়। Nook শুধু বাংলাদেশে বিক্রি করে এবং নিউজিল্যান্ডের GST দেখে না।</p>`,
  ),
  "tax-astep": A(
    "Not applicable to Nook: What is the US Sales Tax Exemption Program (ASTEP)?",
    "Tax & invoice",
    "us sales tax exemption program astep america tax exempt",
    `<p>Not applicable to Nook. Nook sells in Bangladesh only; there is no US sales-tax exemption programme.</p>`,
    `<p>Nook-এর ক্ষেত্রে প্রযোজ্য নয়। Nook শুধু বাংলাদেশে বিক্রি করে; যুক্তরাষ্ট্রের সেলস-ট্যাক্স ছাড়ের কোনো প্রোগ্রাম নেই।</p>`,
  ),
  "tax-korea": A(
    "Not applicable to Nook: Tax Policy on South Korea",
    "Tax & invoice",
    "tax policy south korea korean tax",
    `<p>Not applicable to Nook. Nook sells in Bangladesh only and does not handle South Korean tax.</p>`,
    `<p>Nook-এর ক্ষেত্রে প্রযোজ্য নয়। Nook শুধু বাংলাদেশে বিক্রি করে এবং দক্ষিণ কোরিয়ার কর দেখে না।</p>`,
  ),
  "tax-eu": A(
    "Not applicable to Nook: Tax Policy on European Union",
    "Tax & invoice",
    "tax policy european union eu tax europe",
    `<p>Not applicable to Nook. Nook sells in Bangladesh only and does not handle European Union tax.</p>`,
    `<p>Nook-এর ক্ষেত্রে প্রযোজ্য নয়। Nook শুধু বাংলাদেশে বিক্রি করে এবং ইউরোপীয় ইউনিয়নের কর দেখে না।</p>`,
  ),
};

/* All-categories index groups. Loop 45 FE-4 added Selling on Nook
   (how-to-sell / seller-commission / seller-payout) and listed the
   new pay-methods / gift-options / exchange-item / tax-vat articles
   in their groups, so every article is reachable from the index. */
/* U13: Bangladesh-first default navigation — payment (COD/bKash/
   Nagad), returns, refunds, delivery, invoice/VAT before account/
   selling/etc. Foreign not-applicable notices (NZ/EU/Korea/US)
   render collapsed at the end of their group (groupListHTML). */
const GROUPS = [
  ["Ordering & payment", ["pay-cod", "pay-methods", "order-change", "order-address", "order-cancelled-why", "order-bonus", "order-verifying", "gift-options"]],
  ["Returns", ["return", "return-dropped", "return-label", "return-categories", "return-cancel", "exchange-item"]],
  ["Refunds", ["refund", "refund-request", "refund-delay", "refund-installment", "refund-arn", "refund-korea-bank"]],
  ["Shipping & delivery", ["track", "ship-fee", "ship-pickup", "ship-fast", "ship-tracking-change", "ship-track"]],
  ["Tax & invoice", ["tax-invoice", "tax-vat", "tax-nz", "tax-astep", "tax-korea", "tax-eu"]],
  ["Account management", ["acct-violations", "acct-delete", "acct-find", "acct-password", "acct-register"]],
  ["Selling on Nook", ["how-to-sell", "seller-commission", "seller-payout"]],
  ["Searching & communicating", ["seller-nonresponse", "contact-seller", "find-item", "seller-reliable"]],
  ["Coupons & promotions", ["coupon-apply", "coupon-why-not", "coupon-get", "coupon-affiliate", "coupon-coins"]],
  ["Feedback", ["feedback-leave", "feedback-change", "feedback-hidden"]],
  ["Rules & Policies", ["rules-abuse", "rules-quarantine", "rules-promo-benefits", "rules-promo-terms", "rules-coupon-terms"]],
];
const HELP_FOREIGN = new Set(["tax-nz", "tax-astep", "tax-korea", "tax-eu", "refund-korea-bank"]);
const groupListHTML = (ids) => {
  const localIds = (ids ?? []).filter((id) => !HELP_FOREIGN.has(id));
  const foreignIds = (ids ?? []).filter((id) => HELP_FOREIGN.has(id));
  const li = (id) => `<li><a href="${articleUrl(id)}">${esc(local(articleTitle(id)))}</a></li>`;
  return `<ul>${localIds.map(li).join("")}</ul>` +
    (foreignIds.length
      ? `<details class="help-foreign"><summary>${t("Other countries — not applicable to Nook (Bangladesh only)", "অন্যান্য দেশ — Nook-এর ক্ষেত্রে প্রযোজ্য নয় (শুধু বাংলাদেশ)")}</summary><ul>${foreignIds.map(li).join("")}</ul></details>`
      : "");
};
const groupOf = (id) => ARTICLES[id]?.group ?? "";
const articleTitle = (id) => ARTICLES[id]?.title ?? id;
/* Picker article ids get their real titles from the picker entries. */
for (const [id, a] of Object.entries(ARTICLES)) {
  if (!a.title) a.title = id;
  if (!a.group) a.group = "Help Center";
  if (!a.keywords) a.keywords = "";
}

const FAQ_TOPICS = [
  ["Shipping & delivery", ["ship-when", "ship-seller-ship", "ship-track", "ship-faster"]],
  ["Refund", ["refund-issues", "refund-when", "coupon-not-received", "refund-arn"]],
  ["Account Management", ["acct-manage", "acct-register", "acct-unsubscribe", "acct-delete", "acct-verify"]],
  ["Returns", ["return", "return-cancel", "return-add-cancel"]],
  ["Ordering & Payment", ["cancel", "order-cant-place", "order-closed", "order-change", "order-address"]],
  ["Coupon & Promotion", ["coupon-apply", "coupon-why-not", "coupon-coins", "coupon-combine", "coupon-affiliate"]],
];

const POPULAR = [
  { id: "track", label: "Track Parcel" },
  { id: "return", label: "Return Goods" },
  { id: "refund", label: "Refund Progress" },
  { id: "cancel", label: "Cancel Order" },
  { id: "seller-nonresponse", label: "Seller Non-Response" },
  { id: "product-issue", label: "Product Issue" },
  { id: "speed-packages", label: "Speed Packages" },
  { id: "find-account", label: "Find Account" },
];

/* ---- Shared bits ---- */
const crumbHTML = (trail) =>
  `<nav class="help-crumb" aria-label="${local("Breadcrumb")}"><a href="${helpUrl()}">${local("Help Center")}</a>${trail
    .map(([label, href]) =>
      href ? ` › <a href="${href}">${esc(local(label))}</a>` : ` › <span>${esc(local(label))}</span>`,
    )
    .join("")}</nav>`;
const signInNote = (what) =>
  `<div class="help-empty"><p>${esc(local("Sign in to " + what + "."))}</p><p><button type="button" class="solid" data-help-signin>${local("Sign in")}</button></p></div>`;
const noOrderFound = `<p class="help-empty">${local("No order found.")}</p>`;

/* ---- Order data (live API, signed-in user only; cached per page) ---- */
let ordersCache = null;
async function loadOrders() {
  if (ordersCache) return ordersCache;
  if (!isLoggedIn()) return null;
  try {
    const pg = await getOrders({ page: 1, per_page: 20 });
    const items = Array.isArray(pg) ? pg : (pg?.items ?? []);
    ordersCache = items;
    return items;
  } catch {
    return [];
  }
}
async function loadDisputes() {
  if (!isLoggedIn()) return [];
  try {
    const dp = await getDisputes();
    return Array.isArray(dp) ? dp : (dp?.items ?? []);
  } catch {
    return [];
  }
}
const orderLine = (o) =>
  `<button type="button" class="help-order-pick" data-help-pick="${esc(o.id)}" data-help-kind="${esc(pickerKind)}">
    <strong>${esc(o.order_number || o.id)}</strong>
    <span>${esc(statusLabel(o.status))} · ${esc(fmtDate(o.placed_at))} · ${money(o.total ?? 0)}</span>
  </button>`;
let pickerKind = "track";

/* Council L24 (FE-4, E7 P3): picker articles (return/track/refund/
   cancel) painted a one-line "Loading your orders…" (21px) and swapped
   in the full picker (title + lookup form + note + order rows) when
   GET /orders landed, pushing the back link and footer down 176px —
   CLS 0.010–0.013 with one order, far more with several. The shell is
   static and isLoggedIn() is a synchronous token check, so render the
   whole shell with the article and let only the order list fill in
   async. The list box is a fixed-height scroll region (3 rows:
   3×70px + 2×8px gaps, .help-picker-list in ensureHelpTapCSS), so
   0/1/20 orders, the empty state and lookup results all land inside
   space that was already reserved — nothing below it can move, however
   late the fetch is. Guests get the sign-in note synchronously too.
   If a dead session clears the token after the shell painted and the
   page re-mounts as guest, pickerReserveArmed keeps the shell's height
   reserved so that swap cannot shift the page either; a fresh guest
   visit never arms it and stays compact. */
const PICKER_TITLES = {
  track: "Choose an order to track",
  return: "Choose an order to return",
  refund: "Choose an order to check its refund",
  cancel: "Choose an order to cancel",
};
let pickerReserveArmed = false;
let pickerReservePx = 353;
const pickerShellHTML = (kind) =>
  `<p class="muted">${esc(local(PICKER_TITLES[kind] || "Choose an order"))}</p>
    <form class="help-order-lookup" data-help-order-lookup><label class="sr-only" for="help-order-lookup">${local("Find an older order by number")}</label><input id="help-order-lookup" name="order" type="search" placeholder="${local("Find an older order by number")}" autocomplete="off" disabled><button class="quiet" type="submit" disabled>${local("Find")}</button></form>
    <p class="muted" data-help-order-lookup-note style="visibility:hidden">${local("Showing your 20 most recent orders.")}</p>
    <div class="help-order-list help-picker-list" aria-busy="true"><p class="muted">${local("Loading your orders…")}</p></div>
    <div class="help-picker-detail" id="help-picker-detail"></div>`;
const pickerBodyHTML = (kind) => {
  if (!isLoggedIn()) {
    const reserve = pickerReserveArmed ? ` style="min-height:${pickerReservePx}px"` : "";
    return `<div id="help-picker" data-help-picker="${esc(kind)}"${reserve}>${signInNote("see your orders")}</div>`;
  }
  pickerReserveArmed = true;
  return `<div id="help-picker" data-help-picker="${esc(kind)}">${pickerShellHTML(kind)}</div>`;
};

async function renderPicker(kind, host) {
  pickerKind = kind;
  if (!isLoggedIn()) {
    /* Token died between mount and render: keep the painted shell's
       height so the sign-in note cannot pull the page up. */
    if (host.querySelector(".help-picker-list"))
      host.style.minHeight = `${host.offsetHeight}px`;
    host.innerHTML = signInNote("see your orders");
    return;
  }
  pickerReserveArmed = true;
  if (!host.querySelector(".help-picker-list")) host.innerHTML = pickerShellHTML(kind);
  if (host.offsetHeight) pickerReservePx = host.offsetHeight;
  const list = host.querySelector(".help-picker-list");
  const note = host.querySelector("[data-help-order-lookup-note]");
  const orders = await loadOrders();
  /* The host may have been re-mounted (suite.js repaint) while the
     fetch was in flight; that mount starts its own renderPicker. */
  if (!list.isConnected) return;
  /* Loop 22 W1 (L21-W4-3): the return picker must not offer cancelled
     orders — a cancelled order cannot be returned, so listing it invites
     a dead-end pick. Filter frontend-side, return kind only: track /
     refund / cancel legitimately list every order (cancel even explains
     the already-cancelled state in its detail view). */
  const shown = !orders
    ? []
    : kind === "return"
      ? orders.filter((o) => o.status !== "cancelled")
      : orders;
  list.innerHTML = shown.length ? shown.map(orderLine).join("") : noOrderFound;
  list.removeAttribute("aria-busy");
  /* Reveal the "20 most recent" note only when it is true; it was
     visibility:hidden (height reserved), so revealing cannot shift. */
  if (note && shown.length) note.style.visibility = "";
  for (const el of host.querySelectorAll(".help-order-lookup input, .help-order-lookup button"))
    el.disabled = false;
}

/* F2-20: the picker lists only the 20 most recent orders — look up an
   older one by order number via the server free-text search (?search=
   matches order number/id, product name and store name). */
async function lookupOrderByNumber(form) {
  const term = (form.querySelector("input")?.value ?? "").trim();
  const host = form.parentElement;
  const list = host?.querySelector(".help-order-list");
  const note = host?.querySelector("[data-help-order-lookup-note]");
  if (!term || !list) return;
  list.innerHTML = `<p class="muted">${local("Searching…")}</p>`;
  try {
    const pg = await getOrders({ search: term, page: 1, per_page: 5 });
    const items = Array.isArray(pg) ? pg : (pg?.items ?? []);
    /* Loop 22 W1 (L21-W4-3): same cancelled filter as the return picker
       list — a looked-up cancelled order must not appear as returnable. */
    const shown = pickerKind === "return" ? items.filter((o) => o.status !== "cancelled") : items;
    if (!shown.length) {
      list.innerHTML = `<p class="help-empty">${t(`No order matches “${esc(term)}”.`, `“${esc(term)}” এর সাথে কোনো অর্ডার মেলেনি।`)}</p>`;
      if (note) note.textContent = local("No match — check the order number and try again.");
      return;
    }
    list.innerHTML = shown.map(orderLine).join("");
    if (note) note.textContent = t(`${shown.length} match${shown.length === 1 ? "" : "es"} for “${term}”.`, `“${term}” এর জন্য ${bnDigits(shown.length)}টি মিল পাওয়া গেছে।`);
  } catch {
    list.innerHTML = `<p class="help-empty">${local("Couldn't search orders — try again.")}</p>`;
  }
}

/* FE-2 (S8): the order's real carrier / tracking_number fields win —
   the seller sets them when marking the order shipped. The history-note
   "tracking: ..." parse is only a fallback for orders shipped before
   those fields existed. */
function trackingFromHistory(detail) {
  const o = detail?.order ?? detail ?? {};
  if (o.tracking_number)
    return { courier: o.carrier ?? "", number: o.tracking_number };
  for (const h of detail?.history ?? []) {
    const m = String(h.note ?? "").match(/tracking:\s*(.+)/i);
    if (m) {
      const [courier, ...rest] = m[1].trim().split(/\s+/);
      return { courier: rest.length ? courier : "", number: rest.length ? rest.join(" ") : courier };
    }
  }
  return null;
}

async function renderPickedOrder(kind, orderId, host) {
  host.innerHTML = `<p class="muted">${local("Loading order…")}</p>`;
  let detail = null;
  try {
    detail = await getOrder(orderId);
  } catch {
    host.innerHTML = `<p class="help-empty">${local("This order couldn't be loaded. It may belong to another account.")}</p>`;
    return;
  }
  const o = detail?.order ?? detail ?? {};
  const disputes = (await loadDisputes()).filter((d) => d.order_id === o.id);
  const track = trackingFromHistory(detail);
  const items = (detail?.items ?? [])
    .map((it) => `<li>${esc(it.name)}${it.variant_name ? ` · ${esc(it.variant_name)}` : ""} × ${it.qty} — ${money(it.line_total)}</li>`)
    .join("");
  const head = `<div class="help-order-head"><strong>${esc(o.order_number || o.id)}</strong>
    <span>${esc(statusLabel(o.status))} · ${t("Placed ", "অর্ডার দেওয়া হয়েছে ")}${esc(fmtDate(o.placed_at))} · ${money(o.total ?? 0)}</span></div>
    ${items ? `<ul class="help-order-items">${items}</ul>` : ""}
    <p><a class="quiet" href="/commerce.html?view=order&id=${esc(o.id)}">${local("View full order")}</a></p>`;
  if (kind === "track") {
    const timeline = (detail?.history ?? [])
      .map((h) => `<li><strong>${esc(statusLabel(h.status))}</strong> · ${esc(fmtDate(h.at))}${h.note ? ` — ${esc(h.note)}` : ""}</li>`)
      .join("");
    host.innerHTML =
      head +
      `<h2>${local("Delivery status")}</h2>
       ${track ? `<p>${t(`Tracking: ${track.courier ? esc(track.courier) + " · " : ""}${esc(track.number)}`, `ট্র্যাকিং: ${track.courier ? esc(track.courier) + " · " : ""}${esc(track.number)}`)}</p>` : `<p class="muted">${local("No tracking number has been added for this order yet.")}</p>`}
       ${timeline ? `<ol class="order-timeline">${timeline}</ol>` : `<p class="muted">${local("No status history recorded yet.")}</p>`}`;
  } else if (kind === "return") {
    host.innerHTML =
      head +
      (disputes.length
        ? `<h2>${local("Return / dispute for this order")}</h2>` +
          disputes
            .map((d) => `<p><strong>${esc(d.status)}</strong> — ${esc(d.reason ?? "")}${d.refund_amount ? ` · Refund ${money(d.refund_amount)}` : ""}</p>`)
            .join("") +
          `<p><a href="/commerce.html?view=orders&tab=disputes">${local("View in Disputes")}</a></p>`
        : `<h2>${local("Return this order")}</h2>
           <p>${t("Returns are opened from the order itself. On the order page, choose <strong>Request a return</strong> (delivered orders) or <strong>Open dispute</strong>, pick the items and the reason, and choose refund-only or return & refund. Buyer Protection covers delivered orders for 15 days after delivery (90 days for non-receipt).", "ফেরত অর্ডার থেকেই খোলা হয়। অর্ডারের পৃষ্ঠায় <strong>ফেরতের আবেদন করুন</strong> (ডেলিভারি হওয়া অর্ডার) অথবা <strong>বিরোধ খুলুন</strong> বেছে নিন, পণ্য ও কারণ বেছে নিন, এবং শুধু রিফান্ড অথবা ফেরত ও রিফান্ড বেছে নিন। ক্রেতা সুরক্ষা ডেলিভারি হওয়া অর্ডারে ডেলিভারির পর ১৫ দিন (না পাওয়ার ক্ষেত্রে ৯০ দিন) পর্যন্ত প্রযোজ্য।")}</p>
           <p><a class="solid" href="/commerce.html?view=order&id=${esc(o.id)}">${local("Open the order to start a return")}</a></p>`);
  } else if (kind === "refund") {
    host.innerHTML =
      head +
      (disputes.length
        ? `<h2>${local("Refund for this order")}</h2>` +
          disputes
            .map(
              (d) =>
                `<p><strong>${esc(d.status)}</strong> — ${esc(d.reason ?? "")}${d.refund_amount ? t(` · Refund amount ${money(d.refund_amount)}`, ` · ফেরতের অঙ্ক ${money(d.refund_amount)}`) : t(" · No refund amount set yet", " · এখনো কোনো ফেরতের অঙ্ক নির্ধারণ হয়নি")}${d.resolution ? ` — ${esc(d.resolution)}` : ""}</p>`,
            )
            .join("") +
          `<p class="muted">${local("Refunds typically take 3–20 working days to reach the original payment method once approved.")}</p>`
        : `<h2>${local("Refund for this order")}</h2><p>${local("No refund in progress for this order. A refund only starts when a dispute on the order is resolved in your favour or the seller agrees to it.")}</p>
           <p><a class="solid" href="/commerce.html?view=order&id=${esc(o.id)}">${local("Open the order")}</a></p>`);
  } else if (kind === "cancel") {
    const canCancel = o.status === "placed" || o.status === "confirmed";
    host.innerHTML =
      head +
      (o.status === "cancelled"
        ? `<p>${local("This order is already cancelled.")}</p>`
        : canCancel
          ? `<h2>${local("Cancel this order")}</h2><p>${local("This order has not shipped yet, so it can be cancelled. Cancelling restores the items to stock.")}</p>
             <p><button type="button" class="solid" data-help-cancel="${esc(o.id)}">${local("Cancel this order")}</button></p>`
          : `<h2>${local("Cancel this order")}</h2><p>${t(`This order can't be cancelled anymore — it is ${esc(statusLabel(o.status).toLowerCase())}. Only orders that have not shipped yet (Placed or Confirmed) can be cancelled.`, `এই অর্ডারটি আর বাতিল করা যাবে না — এটি ${esc(statusLabel(o.status).toLowerCase())}। শুধু যেসব অর্ডার এখনো পাঠানো হয়নি (Placed অথবা Confirmed) সেগুলোই বাতিল করা যায়।`)}</p>`);
  }
}

async function doCancelOrder(orderId, button) {
  if (button.dataset.confirm !== "1") {
    button.dataset.confirm = "1";
    button.textContent = local("Tap again to confirm cancel");
    return;
  }
  button.disabled = true;
  button.textContent = local("Cancelling…");
  try {
    await cancelOrder(orderId);
    ordersCache = null;
    const listHost = $("help-picker");
    if (listHost) await renderPicker("cancel", listHost);
    const host = $("help-picker-detail");
    if (host) await renderPickedOrder("cancel", orderId, host);
  } catch (e) {
    button.disabled = false;
    button.textContent = local("Cancel this order");
    button.dataset.confirm = "";
    button.insertAdjacentHTML("afterend", `<p class="help-error">${esc(e?.message || local("Couldn't cancel this order."))}</p>`);
  }
}

/* ---- Help home ---- */
/* Loop 44 FE-4 (E5 P3-1): help search ranking. The old score was
   #query-words substring-matching title+group+keywords with ties
   alphabetical by English title: "refund" ranked deindexed
   coupon-not-received #1 and not-applicable refund-korea-bank #3
   (main refund article #6), "how do I return an item" matched 65/65
   articles (stopwords) with return #58, "COD" matched coupon "code",
   "cash on delivery"/"delivery charge" had no article to rank, and
   typos ("refnd") dead-ended. Now: word-boundary tokens (exact, or
   prefix for 4+ char query tokens — "cod" no longer matches "code"),
   EN+BN stopwords dropped, title >> keywords >> group weighting,
   phrase bonus, main picker articles boosted, the server's
   noindex/not-applicable set (META_NOINDEX_HELP_ARTICLES in
   server.mjs, mirrored here) demoted to 40% so Korea-bank/tax/coupon
   notices never surface for BD queries yet stay findable when asked
   for by name, one-edit typo fallback when nothing exact matches,
   results capped at 10, ties by popular order then localized title. */
const HELP_DEPRIORITIZED = new Set([
  "tax-korea", "tax-eu", "tax-nz", "tax-astep", "refund-korea-bank",
  "rules-quarantine", "coupon-apply", "coupon-why-not", "coupon-get",
  "coupon-affiliate", "coupon-combine", "coupon-not-received",
  "rules-coupon-terms",
]);
/* Loop 45 FE-4: product-issue gets a smaller boost, applied on a
   title OR phrase match (below) — BN "ভুল পণ্য"/"নষ্ট পণ্য" phrase-
   matches its BN keywords but its BN title token is পণ্যের, so the
   title-only gate never lifted it over Return Goods (পণ্য in title
   + main boost). */
const HELP_MAIN_BOOST = { return: 12, refund: 12, track: 12, cancel: 12, "product-issue": 6 };
const HELP_STOPWORDS = new Set([
  "how", "do", "does", "did", "i", "me", "my", "we", "you", "your",
  "an", "a", "the", "to", "of", "for", "in", "on", "is", "are",
  "can", "will", "what", "when", "where", "why", "please", "not",
  "কীভাবে", "কিভাবে", "আমার", "আমি", "কি", "কী", "অন", "হয়", "হবে",
]);
const helpTokens = (s) =>
  String(s ?? "").toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean); /* \p{M}: BN vowel signs are marks, not letters — without it পাসওয়ার্ড fragments and matches everywhere */
function searchIndex() {
  return Object.entries(ARTICLES).map(([id, a], order) => ({
    id,
    title: a.title,
    group: a.group,
    order,
    /* L20-NEW-1: index the LOCALIZED title/group, not the raw English,
       so Bengali queries match. Loop 44: keep BOTH localized and
       English title tokens (English queries still rank in BN), and
       keywords carry BN terms on the main/COD/fee articles. */
    titleTokens: new Set([...helpTokens(local(a.title)), ...helpTokens(a.title)]),
    keywordTokens: new Set(helpTokens(a.keywords)),
    groupTokens: new Set([...helpTokens(local(a.group)), ...helpTokens(a.group)]),
    phraseHay: helpTokens(`${local(a.title)} ${a.title} ${a.keywords}`).join(" "),
  }));
}
const helpTokenScore = (word, tokens, exact, prefix) => {
  if (tokens.has(word)) return exact;
  if (word.length >= 4) {
    for (const tok of tokens) if (tok.startsWith(word)) return prefix;
  }
  return 0;
};
/* One-edit typo fallback ("refnd" -> refund), only consulted when no
   article scored at all, so it can never disturb exact rankings. */
const helpEdit1 = (a, b) => {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
};

function helpHomeHTML() {
  return `<div class="help-root" data-help-root>
  ${crumbHTML([])}
  <section class="help-hero">
    <h1>${local("Hi, how can we help you today?")}</h1>
    <form class="help-search" data-help-search-form role="search">
      <label class="sr-only" for="help-search">${local("Search help articles")}</label>
      <input id="help-search" type="search" placeholder="${local("Search help articles…")}" autocomplete="off">
      <button class="solid" type="submit">${local("Search")}</button>
    </form>
    <div class="help-search-results" id="help-search-results" hidden></div>
    <p class="help-quick">${local("Quick links:")}
      <span class="help-quick-item"><a href="${articleUrl("track")}">${local("I haven't received my goods")}</a> ·</span>
      <span class="help-quick-item"><a href="${articleUrl("refund")}">${local("Refund issues")}</a> ·</span>
      <span class="help-quick-item"><a href="${articleUrl("product-issue")}">${local("Not satisfied with the product")}</a></span>
    </p>
  </section>
  <section class="help-section" aria-labelledby="help-popular">
    <h2 id="help-popular">${local("Popular solutions")}</h2>
    <div class="help-popular">${POPULAR.map(
      (s) => `<a class="help-popular-btn" href="${articleUrl(s.id)}">${esc(local(s.label))}</a>`,
    ).join("")}</div>
  </section>
  <section class="help-section" aria-labelledby="help-bd">
    <h2 id="help-bd">${t("For orders in Bangladesh", "বাংলাদেশে অর্ডারের জন্য")}</h2>
    <div class="help-popular">${[["pay-cod", "Cash on delivery", "ক্যাশ অন ডেলিভারি"], ["pay-methods", "Payment methods (bKash / Nagad)", "পেমেন্ট পদ্ধতি (বিকাশ / নগদ)"], ["return", "Returns", "ফেরত"], ["refund", "Refund progress", "রিফান্ডের অগ্রগতি"], ["tax-invoice", "Invoice / receipt", "ইনভয়েস / রসিদ"], ["tax-vat", "Tax (VAT) in Bangladesh", "বাংলাদেশে কর (ভ্যাট)"]].map(
      ([id, en, bn]) => `<a class="help-popular-btn" href="${articleUrl(id)}">${esc(t(en, bn))}</a>`,
    ).join("")}</div>
  </section>
  <section class="help-section" aria-labelledby="help-faq">
    <div class="help-faq-head"><h2 id="help-faq">${local("FAQs")}</h2><a href="${helpUrl({ section: "index" })}">${local("More topics")}</a></div>
    <div class="help-faqs">${FAQ_TOPICS.map(
      ([topic, qs], i) => `<div class="help-faq-topic">
        <button type="button" class="help-faq-topic-btn" data-help-faq-topic="${i}" aria-expanded="false" aria-controls="help-faq-topic-${i}">${esc(local(topic))} <span aria-hidden="true">›</span></button>
        <div class="help-faq-qs" id="help-faq-topic-${i}" hidden>
          ${qs
            .map(
              (qid) => `<div class="help-faq-q">
              <button type="button" class="help-faq-q-btn" data-help-faq-q="${esc(qid)}" aria-expanded="false" aria-controls="help-faq-a-${esc(qid)}">${esc(local(articleTitle(qid)))}</button>
              <div class="help-faq-a" id="help-faq-a-${esc(qid)}" hidden></div>
            </div>`,
            )
            .join("")}
          <p><a href="${helpUrl({ section: "index" })}">${local("More questions")}</a></p>
        </div>
      </div>`,
    ).join("")}</div>
  </section>
  <section class="help-section help-more" aria-label="${local("Need more help?")}">
    <h2>${local("Need more help?")}</h2>
    <p><a class="solid" href="${helpUrl({ section: "eva" })}">${local("Ask Eva — automated help")}</a>
    <a class="quiet" href="${helpUrl({ section: "records" })}">${local("Eva chat history")}</a></p>
    <p class="muted">${local("Online Service is Eva, Nook's automated help assistant — not a human agent.")}</p>
  </section>
</div>`;
}

function renderSearchResults(query) {
  const host = $("help-search-results");
  if (!host) return;
  const q = query.trim().toLowerCase();
  if (!q) {
    host.hidden = true;
    host.innerHTML = "";
    return;
  }
  const words = helpTokens(q).filter((w) => !HELP_STOPWORDS.has(w));
  const phrase = words.join(" ");
  const scoreArticle = (a) => {
    let score = 0;
    let titleScore = 0;
    for (const w of words) {
      titleScore += helpTokenScore(w, a.titleTokens, 10, 6);
      score += helpTokenScore(w, a.keywordTokens, 5, 3);
      score += helpTokenScore(w, a.groupTokens, 2, 0);
    }
    score += titleScore;
    /* Word-boundary phrase ("return item" must not match the
       substring inside "return items"). */
    const phraseMatched = score > 0 && words.length > 1 && ` ${a.phraseHay} `.includes(` ${phrase} `);
    if (phraseMatched) score += 15;
    /* Loop 49 FE-4 (E5 P3-2): exact-coverage boost. A multi-word
       query whose every word exact-matches this article's title or
       keywords is asking for this specific article, so it must beat
       a generic parent-topic article that matches one word plus the
       main-article boost below ("refund delay" -> refund-delay, not
       refund; "tax invoice" -> tax-invoice, not tax-vat; BN
       "রিফান্ড দেরি" likewise — those articles now carry the exact
       EN+BN phrases in keywords, so they also earn the phrase
       bonus above). Exact tokens only, group excluded: prefix-only
       coverage ("return item" vs return-add-cancel's "items") and
       shared group tokens ("invoice" in every Tax & invoice
       article) earn nothing, and single-word queries are untouched,
       so generic "refund"/"tax"/"invoice" rankings do not move. */
    if (words.length > 1 && words.every((w) => a.titleTokens.has(w) || a.keywordTokens.has(w))) score += 12;
    /* Main-article boost only on a title match, so "refund" does
       not lift Return Goods (keyword-only) over refund articles.
       Loop 45: a phrase match also earns it (BN ভুল/নষ্ট পণ্য ->
       product-issue, whose BN title has no পণ্য token). */
    if (titleScore > 0 || phraseMatched) score += HELP_MAIN_BOOST[a.id] ?? 0;
    if (HELP_DEPRIORITIZED.has(a.id)) score *= 0.4;
    return score;
  };
  let scored = searchIndex()
    .map((a) => ({ a, score: scoreArticle(a) }))
    /* Loop 45 FE-4: deprioritized (not-applicable / coupon-off)
       articles need a real title/keyword hit, not just the shared
       group token — "invoice" matched every Tax & invoice article
       on group alone (2 x 0.4) and filled #2-5 with foreign-tax
       notices. Asked by name (korea/gst/coupon) they still score
       well above this floor and stay findable. */
    .filter((x) => x.score > (HELP_DEPRIORITIZED.has(x.a.id) ? 1 : 0));
  if (!scored.length && words.length) {
    scored = searchIndex()
      .map((a) => ({
        a,
        score: words.reduce((sum, w) => sum + (w.length < 4 ? 0 :
          ([...a.titleTokens].some((tok) => helpEdit1(w, tok)) ? 10 : 0) +
          ([...a.keywordTokens].some((tok) => helpEdit1(w, tok)) ? 5 : 0)), 0) +
          (HELP_MAIN_BOOST[a.id] ?? 0),
      }))
      .filter((x) => x.score > (HELP_MAIN_BOOST[x.a.id] ?? 0));
  }
  const hits = scored
    .sort((x, y) =>
      y.score - x.score ||
      x.a.order - y.a.order ||
      local(x.a.title).localeCompare(local(y.a.title), storeLanguage() === "bn" ? "bn" : "en"))
    .slice(0, 10)
    .map((x) => x.a);
  host.hidden = false;
  host.innerHTML = hits.length
    ? `<ul>${hits.map((a) => `<li><a href="${articleUrl(a.id)}">${esc(local(a.title))}</a> <small class="muted">· ${esc(local(a.group))}</small></li>`).join("")}</ul>`
    : `<p class="help-empty">${t(`No help articles match “${esc(query.trim())}”. Try different words, or `, `“${esc(query.trim())}” এর সাথে কোনো সাহায্য নিবন্ধ মেলেনি। অন্য শব্দ চেষ্টা করুন, অথবা `)}<a href="${helpUrl({ section: "index" })}">${local("browse all categories")}</a>.</p>`;
}

/* ---- Article page ---- */
function articleHTML(id) {
  const a = ARTICLES[id];
  /* Council Loop 27 FE-4 (E5 P3-2): flag unknown articles for
     commerce.html's syncMeta (noindex + canonical home instead of
     the bogus article URL). Set here, before mountHelp's title
     change re-runs syncMeta; cleared for real articles and in
     mountHelp when no article is requested. */
  if (a) delete document.documentElement.dataset.helpNotFound;
  else document.documentElement.dataset.helpNotFound = "1";
  if (!a) {
    return `<div class="help-root" data-help-root>${crumbHTML([[local("Article not found")]])}<h1>${local("Article not found")}</h1><p class="help-empty">${local("This help article does not exist.")} <a href="${helpUrl()}">${local("Back to the Help Center")}</a></p></div>`;
  }
  let body = "";
  if (a.kind === "picker") {
    body = pickerBodyHTML(a.picker);
  } else if (a.kind === "recovery") {
    body = `<p>${local("Choose how to find your account:")}</p>
      <div class="help-recovery">
        <button type="button" class="help-recovery-row" data-help-recovery="email">${local("By email address")} <span aria-hidden="true">›</span></button>
        <button type="button" class="help-recovery-row" data-help-recovery="phone">${local("By phone number")} <span aria-hidden="true">›</span></button>
        <button type="button" class="help-recovery-row" data-help-recovery="order">${local("By order information")} <span aria-hidden="true">›</span></button>
      </div>
      <div class="help-recovery-detail" id="help-recovery-detail"></div>`;
  } else {
    body = `<div class="help-article-body">${articleBody(a)}</div>`;
  }
  return `<div class="help-root" data-help-root>
    ${crumbHTML([[local(a.group), helpUrl({ section: "index" })], [local(a.title)]])}
    <h1>${esc(local(a.title))}</h1>
    ${body}
    <p><a href="${helpUrl()}">${local("← Back to the Help Center")}</a></p>
  </div>`;
}

const RECOVERY_TEXT = {
  email:
    "Reset exists on the server, but no email is configured yet, so reset is unavailable for now — no reset email can be sent.",
  phone:
    "There is no phone-based recovery. Reset exists on the server, but no email is configured yet, so reset is unavailable for now — no recovery code is sent.",
  order:
    "There is no account lookup by order information. Reset exists on the server, but no email is configured yet, so reset is unavailable for now. Your orders are listed in Orders & returns when you are signed in.",
};

/* ---- All-categories index ---- */
function indexHTML() {
  return `<div class="help-root" data-help-root>
  ${crumbHTML([[local("All categories")]])}
  <h1>${local("Help Center")}</h1>
  <div class="help-index">
    <aside class="help-index-side" aria-label="${local("Categories")}">
      <ul>
        <li><button type="button" class="help-index-cat active" data-help-index-cat="all">${local("All categories")}</button></li>
        ${GROUPS.map(([g]) => `<li><button type="button" class="help-index-cat" data-help-index-cat="${esc(g)}">${esc(local(g))}</button></li>`).join("")}
      </ul>
    </aside>
    <div class="help-index-main">
      <form class="help-search" data-help-search-form role="search">
        <label class="sr-only" for="help-search">${local("Search help articles")}</label>
        <input id="help-search" type="search" placeholder="${local("Search help articles…")}" autocomplete="off">
        <button class="solid" type="submit">${local("Search")}</button>
      </form>
      <div class="help-search-results" id="help-search-results" hidden></div>
      ${GROUPS.map(
        ([g, ids]) => `<section class="help-index-group" data-help-group="${esc(g)}">
          <h2>${esc(local(g))}</h2>
          ${groupListHTML(ids)}
        </section>`,
      ).join("")}
      <p><a class="quiet" href="${helpUrl({ section: "eva" })}">${local("Ask Eva — automated help")}</a></p>
    </div>
  </div>
</div>`;
}


/* Council L3 (S-FE-4): ?view=help&section=shipping|refund|returns|orders
   used to fall through to the help home — a deep link that shows the home
   is a dead link. Map the section slug to its article group and render
   that group's page. Unknown sections still show the home. */
const SECTION_GROUPS = {
  shipping: "Shipping & delivery",
  delivery: "Shipping & delivery",
  refund: "Refunds",
  refunds: "Refunds",
  returns: "Returns",
  return: "Returns",
  orders: "Ordering & payment",
  ordering: "Ordering & payment",
  payment: "Ordering & payment",
  account: "Account management",
  coupons: "Coupons & promotions",
  promotions: "Coupons & promotions",
  feedback: "Feedback",
  rules: "Rules & Policies",
  policies: "Rules & Policies",
  tax: "Tax & invoice",
  invoice: "Tax & invoice",
  searching: "Searching & communicating",
  communicating: "Searching & communicating",
  seller: "Selling on Nook",
  selling: "Selling on Nook",
};
const sectionGroup = (section) => {
  const key = String(section ?? "").trim().toLowerCase();
  if (SECTION_GROUPS[key]) return SECTION_GROUPS[key];
  const g = GROUPS.find(([name]) => name.toLowerCase() === key);
  return g ? g[0] : null;
};
function sectionHTML(group) {
  const [, ids] = GROUPS.find(([g]) => g === group) ?? [];
  return `<div class="help-root" data-help-root>
  ${crumbHTML([[local("All categories"), helpUrl({ section: "index" })], [local(group)]])}
  <h1>${esc(local(group))}</h1>
  <div class="help-index-main">
    ${groupListHTML(ids)}
  </div>
  <p><a href="${helpUrl()}">${local("← Back to the Help Center")}</a></p>
</div>`;
}

/* ---- Eva chat history ----
   Slice B4: GET /users/me/service-records — the backend has no
   help/contact table, so it returns an honest empty list (plus a
   note saying so) rather than invented records. Eva chat history
   stays on this device only (localStorage `nook-eva-history`) and is
   not a service record — the page says so instead of mixing the two. */
function recordsHTML() {
  return `<div class="help-root" data-help-root>
  ${crumbHTML([[local("Eva chat history")]])}
  <h1>${local("Eva chat history")}</h1>
  <div data-service-records><p class="muted">${local("Loading your service records…")}</p></div>
  <p><a href="${helpUrl()}">${local("← Back to the Help Center")}</a></p>
</div>`;
}
async function renderServiceRecords(host) {
  if (!host) return;
  if (!isLoggedIn()) {
    host.innerHTML = `<div class="help-empty"><p>${local("Sign in to see your Eva chat history.")}</p></div><p class="muted">${t("Your Eva chat history is stored on this device only — you can review it on the ", "আপনার ইভা চ্যাটের ইতিহাস শুধু এই ডিভাইসে সংরক্ষিত আছে — এটি দেখুন ")}<a href="${helpUrl({ section: "eva" })}">${local("Eva page")}</a>${t(".", "।")}</p>`;
    return;
  }
  let data;
  try {
    data = await getServiceRecords();
  } catch (error) {
    host.innerHTML = `<div class="help-empty"><p>${t(`Couldn't load your service records — ${esc(error?.message || "try again.")}`, `আপনার পরিষেবা রেকর্ড লোড করা যায়নি — ${esc(error?.message || "আবার চেষ্টা করুন।")}`)}</p></div>`;
    return;
  }
  const records = Array.isArray(data?.records) ? data.records : [];
  if (!records.length) {
    host.innerHTML = `<div class="help-empty"><p>${local("No Eva chat history yet.")}</p>${data?.note ? `<p class="muted">${esc(data.note)}</p>` : ""}</div><p class="muted">${t("Your Eva chat history is stored on this device only — you can review it on the ", "আপনার ইভা চ্যাটের ইতিহাস শুধু এই ডিভাইসে সংরক্ষিত আছে — এটি দেখুন ")}<a href="${helpUrl({ section: "eva" })}">${local("Eva page")}</a>${t(".", "।")}</p>`;
    return;
  }
  host.innerHTML = `<ul>${records.map((r) => `<li><strong>${esc(r.title ?? r.kind ?? local("Record"))}</strong> — ${esc(fmtDate(r.at ?? r.created_at))}${r.summary ? `<br>${esc(r.summary)}` : ""}</li>`).join("")}</ul><p class="muted">${t("Your Eva chat history is stored on this device only — you can review it on the ", "আপনার ইভা চ্যাটের ইতিহাস শুধু এই ডিভাইসে সংরক্ষিত আছে — এটি দেখুন ")}<a href="${helpUrl({ section: "eva" })}">${local("Eva page")}</a>${t(".", "।")}</p>`;
}

/* ---- Eva — automated help assistant ----
   Labelled "Automated help" everywhere. Answers about orders use the
   live API; with no orders the answer is "No order found". History is
   stored on this device only (localStorage `nook-eva-history`). */
const EVA_TOPICS = [
  { id: "not-received", label: "What if I haven't received my goods?" },
  { id: "refund", label: "Refund issues" },
  { id: "not-described", label: "Item not as described" },
  { id: "cancel", label: "How do I cancel my order?" },
];
const EVA_CHIPS = ["End chat", "Not receive goods", "Check Refund", "Dispute"];
const EVA_HISTORY_KEY = "nook-eva-history";
const EVA_RATE_KEY = "nook-eva-rating";

function evaHistory() {
  try {
    return JSON.parse(localStorage.getItem(EVA_HISTORY_KEY) || "[]");
  } catch {
    return [];
  }
}
function evaSaveHistory(messages) {
  try {
    localStorage.setItem(EVA_HISTORY_KEY, JSON.stringify(messages.slice(-50)));
  } catch {
    /* History is a nicety; a full store must not break Eva. */
  }
}
let evaMessages = evaHistory();
let evaBooted = false;

function evaAdd(from, text) {
  evaMessages.push({ from, text, at: new Date().toISOString() });
  evaSaveHistory(evaMessages);
  for (const log of document.querySelectorAll("[data-eva-log]")) {
    log.insertAdjacentHTML("beforeend", evaBubbleHTML({ from, text }));
    log.scrollTop = log.scrollHeight;
  }
}
const evaBubbleHTML = (m) =>
  `<div class="eva-msg eva-msg-${esc(m.from)}"><span class="eva-msg-from">${m.from === "eva" ? local("Eva · automated") : local("You")}</span><p>${esc(m.text)}</p></div>`;

async function evaAnswer(topic) {
  if (topic === "not-received") {
    if (!isLoggedIn()) return "Sign in to check your orders — I can only look up orders on a signed-in account.";
    const orders = (await loadOrders()) ?? [];
    if (!orders.length) return "No order found on this account. If you placed an order while signed out, it is not attached to this account.";
    const open = orders.find((o) => o.status !== "delivered" && o.status !== "completed" && o.status !== "cancelled");
    const o = open ?? orders[0];
    if (o.status === "delivered" || o.status === "completed")
      return `Your most recent order ${o.order_number} was delivered. If the item itself is missing or wrong, open a dispute from the order within 15 days of delivery (90 days if it never arrived).`;
    if (o.status === "cancelled") return `Your most recent order ${o.order_number} was cancelled, so there is nothing in transit for it.`;
    return `Your order ${o.order_number} is ${statusLabel(o.status).toLowerCase()} (placed ${fmtDate(o.placed_at)}). It has not been delivered yet. You can follow its status in the Track Parcel article in the Help Center.`;
  }
  if (topic === "order-status") {
    /* L10 L1 P2-2: the most natural phrasing — "What is the status
       of my most recent order?" — had no branch and fell through to
       the generic fallback. Answer from the live API: most recent
       order first (GET /orders is newest-first), with carrier /
       tracking when shipped. Signed out / no orders -> an honest
       prompt, never an invented order. */
    if (!isLoggedIn()) return "Sign in to check your order status — I can only look up orders on a signed-in account.";
    const orders = (await loadOrders()) ?? [];
    if (!orders.length) return "You have no orders yet, so there is no order status to check.";
    const o = orders[0];
    let answer = `Your most recent order ${o.order_number} is ${statusLabel(o.status).toLowerCase()} (placed ${fmtDate(o.placed_at)}).`;
    if (o.status === "shipped") {
      answer += o.tracking_number
        ? ` Tracking: ${o.carrier ? o.carrier + " · " : ""}${o.tracking_number}.`
        : " No tracking number has been added for this order yet.";
    }
    return answer;
  }
  if (topic === "refund") {
    if (!isLoggedIn()) return "Sign in to check refunds — I can only look up orders and disputes on a signed-in account.";
    const disputes = await loadDisputes();
    const withRefund = disputes.filter((d) => d.refund_amount);
    if (withRefund.length) {
      const d = withRefund[0];
      return `A refund of ${money(d.refund_amount)} is recorded for order ${d.order_id} (status: ${d.status}). Refunds typically take 3–20 working days to reach the original payment method once approved.`;
    }
    if (disputes.length) return "You have an open dispute, but no refund amount has been set for it yet. The refund is decided when the dispute is resolved.";
    const orders = (await loadOrders()) ?? [];
    if (!orders.length) return "No order found on this account, so there is no refund to check.";
    return "No refund in progress for your orders. A refund only starts when a dispute on an order is resolved in your favour or the seller agrees to it.";
  }
  if (topic === "not-described") {
    if (!isLoggedIn()) return "If an item is not as described, open a dispute from the order within 15 days of delivery (90 days if it never arrived) — sign in first, then pick the order in Orders & returns and choose Open dispute.";
    const orders = (await loadOrders()) ?? [];
    const delivered = orders.find((o) => o.status === "delivered" || o.status === "completed");
    const ref = delivered ? ` Your delivered order ${delivered.order_number} is inside the 15-day Buyer Protection window if it was delivered recently.` : "";
    return `If an item is not as described, open a dispute from the order and choose refund-only or return & refund. Add photos of the problem as evidence.${ref} Start from the Return Goods article in the Help Center.`;
  }
  if (topic === "cancel") {
    if (!isLoggedIn()) return "Sign in to check which orders can be cancelled — I can only look up orders on a signed-in account.";
    const orders = (await loadOrders()) ?? [];
    if (!orders.length) return "No order found on this account, so there is nothing to cancel.";
    const open = orders.filter((o) => o.status === "placed" || o.status === "confirmed");
    if (!open.length) return "None of your orders can be cancelled — only orders that have not shipped yet (Placed or Confirmed) can be cancelled.";
    return `These orders can still be cancelled: ${open.map((o) => o.order_number).join(", ")}. Open the Cancel Order article in the Help Center and pick one to cancel it.`;
  }
  return "I can help with orders, refunds, returns, cancellations, coupons and coins. Pick a topic above, or ask in your own words.";
}

function evaFreeText(text) {
  const q = text.toLowerCase();
  if (/(refund|money back|repaid|arn)/.test(q)) return evaAnswer("refund");
  /* L10 L1 P2-2: "status of my (most recent/latest) order",
     "where is my order", "track my order" and close variants ask
     for the live most-recent order status — route them to the
     order-status answer, not the generic fallback. This branch runs
     before the broader not-received one below so "track my order"
     (which also matches "track") gets the status answer. */
  if (
    /(status.*order|order.*status|most recent order|latest order|last order|where is my order|track my order|where'?s my order|my order status)/.test(
      q,
    )
  )
    return evaAnswer("order-status");
  if (/(not receiv|never arriv|not deliver|where.*order|track|parcel|package|shipment)/.test(q)) return evaAnswer("not-received");
  if (/(cancel)/.test(q)) return evaAnswer("cancel");
  if (/(return|not as described|wrong item|damaged|broken|faulty)/.test(q))
    return Promise.resolve("To return goods, open the Return Goods article in the Help Center, pick the order, and follow the return steps there. Returns are opened from the order itself, within 15 days of delivery (90 days for non-receipt).");
  if (/coupon/.test(q))
    return Promise.resolve("Nook currently has no public coupon codes to collect or copy, and old sale codes have expired. If a coupon is already in your account wallet (Account center → Coupons), checkout applies the best eligible one automatically, and the checkout total is the authority on what it pays.");
  if (/coin/.test(q))
    return Promise.resolve("Coins: +20 a day from check-in in Account center → Coins, +5 when a delivery is confirmed, +5 for each review you post (once per review). 100 coins are worth ৳10 off at checkout, up to half of the order subtotal.");
  if (/(seller|no repl|not respond|ignor)/.test(q))
    return Promise.resolve("If a seller does not reply, open a dispute from the order and describe what you asked the seller. Once a dispute is open the seller has 5 days to respond; if they don't, it escalates to Nook mediation automatically.");
  if (/(account|password|sign in|login|register)/.test(q))
    return Promise.resolve("Account help is in the Help Center under Account management. Note: password reset exists on the server but no email is configured yet, so reset is unavailable until email delivery is added. You can delete your account from Account → Settings → Delete my account.");
  if (/(human|agent|person|real person|call|phone|email)/.test(q))
    return Promise.resolve("I am Eva, an automated help assistant — there is no human agent or phone/email support on Nook. I can look up your real orders, refunds and disputes, and the Help Center articles cover the rest.");
  return Promise.resolve("I am Eva, an automated assistant. I can look up your orders, refunds and disputes, and help with returns, cancellations, coupons and coins. Pick one of the topics above, or try rephrasing — for example “where is my order” or “check my refund”.");
}

function evaTyping() {
  for (const log of document.querySelectorAll("[data-eva-log]")) {
    log.insertAdjacentHTML("beforeend", `<div class="eva-msg eva-msg-eva eva-typing"><span class="eva-msg-from">${local("Eva · automated")}</span><p>…</p></div>`);
    log.scrollTop = log.scrollHeight;
  }
}
function evaDropTyping() {
  document.querySelectorAll(".eva-typing").forEach((el) => el.remove());
}
async function evaHandleInput(text, scope) {
  const clean = text.trim();
  if (!clean) return;
  evaAdd("you", clean);
  evaTyping();
  let answer;
  if (clean === "End chat") {
    answer = "Thanks for chatting with Eva. This conversation is saved on this device — you can view it again from “view history messages” on the Eva page. Goodbye!";
  } else if (clean === "Not receive goods") {
    answer = await evaAnswer("not-received");
  } else if (clean === "Check Refund") {
    answer = await evaAnswer("refund");
  } else if (clean === "Dispute") {
    answer = "To open a dispute, go to Orders & returns, pick the order, and choose Open dispute. Describe the problem and add photos as evidence. The seller has 5 days to respond; if they don't, the dispute escalates to Nook mediation automatically — or escalate it yourself from the Disputes tab.";
  } else {
    answer = await evaFreeText(clean);
  }
  evaDropTyping();
  evaAdd("eva", answer);
}

function evaPanelHTML(scope) {
  return `<div class="eva-log" data-eva-log role="log" aria-label="${local("Conversation with Eva")}">${evaMessages.map(evaBubbleHTML).join("") || `<div class="eva-msg eva-msg-eva"><span class="eva-msg-from">${local("Eva · automated")}</span><p>${local("Hi, I'm Eva — Nook's automated help assistant, not a human agent. I can look up your real orders, refunds and disputes. Pick a topic below, or type your question.")}</p></div>`}</div>
  <div class="eva-topics">${EVA_TOPICS.map((t) => `<button type="button" class="eva-topic" data-eva-topic="${esc(t.id)}">${esc(local(t.label))}</button>`).join("")}</div>
  <div class="eva-chips">${EVA_CHIPS.map((c) => `<button type="button" class="eva-chip" data-eva-chip="${esc(c)}">${esc(local(c))}</button>`).join("")}</div>
  <form class="eva-composer" data-eva-form data-eva-scope="${esc(scope)}">
    <label class="eva-attach" title="${local("Attach an image")}">📎<input type="file" accept="image/*" data-eva-attach hidden></label>
    <label class="eva-attach" title="${local("Attach a file")}">＋<input type="file" data-eva-attach hidden></label>
    <label class="sr-only" for="eva-input-${esc(scope)}">${local("Message Eva")}</label>
    <input id="eva-input-${esc(scope)}" type="text" placeholder="${local("Type your question…")}" autocomplete="off">
    <button class="solid" type="submit">${local("Send")}</button>
  </form>`;
}

function evaFullHTML() {
  const rated = (() => {
    try {
      return localStorage.getItem(EVA_RATE_KEY);
    } catch {
      return null;
    }
  })();
  return `<div class="help-root" data-help-root>
  <p><a href="${helpUrl()}">${local("← Back to the Help Center")}</a></p>
  <section class="eva-full">
    <header class="eva-full-head">
      <span class="eva-avatar" aria-hidden="true">E</span>
      <div><h1>Eva</h1><p class="muted">${local("24/7 · Automated help — not a human agent")}</p></div>
      <button type="button" class="quiet" data-eva-rate>${rated ? t(`You rated ${rated}/5 — thanks`, `আপনি ${bnDigits(rated)}/৫ রেটিং দিয়েছেন — ধন্যবাদ`) : local("Rate")}</button>
    </header>
    <p><button type="button" class="quiet" data-eva-history-toggle>${local("view history messages")}</button></p>
    <div class="eva-history" id="eva-history" hidden>${evaMessages.length ? evaMessages.map(evaBubbleHTML).join("") : `<p class="muted">${local("No messages yet.")}</p>`}</div>
    <div class="eva-topic-card">
      <p><strong>${local("What do you need help with?")}</strong></p>
      ${evaPanelHTML("full")}
    </div>
  </section>
</div>`;
}

/* ---- Eva floating widget (account pages) ---- */
const EVA_WIDGET_VIEWS = new Set(["account", "orders", "order", "confirmation"]);
/* Loop 3 W3 (F-C3 residual): the fixed "Need help?" pill sits at the
   viewport's bottom-right on every widget page, so at any scroll
   position it covers whatever control happens to be there — scroll-0
   "Mark read" (44% EN / 32% BN @1280), "Send reply" (7%), "Open My
   Coins" (14–22%), and mid-scroll footer links ("Buyer protection"
   100% @390 BN). Loop 2 W2 proved no fixed bottom offset fixes this:
   raising the pill only trades one covered control for another.
   A scroll-direction hide does not fix it either — it re-shows the
   pill at rest, exactly where it covers the control.
   Decision: overlap-gated hide. The pill hides itself whenever an
   interactive element is underneath any sampled point of its rect,
   and shows again as soon as the spot is clear. It is therefore
   never (at rest, at any scroll position) on top of a control, while
   staying visible and reachable whenever it harms nothing. The panel
   is exempt while open — the pill is then the close toggle and the
   panel's own × also closes it. Detection is exact rectangle
   intersection against every interactive element on the page (any
   overlap > 0 hides the pill): point-sampling was tried first and
   missed thin edge slivers — a control sliding under the pill's top
   or side edge between sample points stayed covered. Rect
   intersection cannot miss. (Elements above the pill, e.g. the
   mobile bottom nav at z-index 90, can only make it hide when it is
   already unclickable there — harmless.) Visibility:hidden does not
   move the pill's rect, so the same test keeps it hidden while a
   control is still underneath and shows it again once clear.
   Wired to scroll (rAF-throttled), resize, #suite-main mutations
   (SPA tab switches repaint without scrolling), load, and delayed
   re-checks for late layout shifts (images). Styles are injected
   from here because the pill's CSS lives in market.css (not this
   worker's file) and the hide state is JS-owned.
   Loop 18 W1: the control-only rule still left the pill on top of
   plain text on the account settings tab (Privacy paragraph tail,
   Delete-account copy at some scroll positions — text is not
   interactive, so nothing hid the pill). A text rule everywhere
   would hide the pill on almost every content page (text fills the
   viewport's bottom-right at most scroll positions), so it is
   scoped to the settings tab: there the pill also hides over any
   settings text and shows again once the spot is clear. */
const EVA_PILL_INTERACTIVE = "a,button,input,select,textarea,[role='button'],summary";
/* Settings-tab text the pill must also get out of the way of.
   `label` included: a notification/language label's text sits under
   the pill at scroll 0 while its tiny checkbox/radio sits far left,
   so neither the control rule (input rect) nor the text rule (p/h3)
   fires for it — the label itself is the clickable surface. */
const EVA_PILL_SETTINGS_TEXT = "p,h2,h3,small,legend,label";
const evaOnSettingsTab = () => view === "account" && p.get("tab") === "settings";
/* Loop 23 W1 (L22-W4-2 upgraded): CONTENT-AWARE text rule. The Loop 18
   settings-only text rule and the Loop 22 footer rule were both scoped —
   the pill still sat on readable body text at first paint (coins exchange
   terms @390, "Review — +5 coins" + "Recent activity" @1280, the order
   summary H2 in BN @390). The pill now hides whenever its rect intersects
   ANY visible text-bearing element anywhere on the page (outside the
   header, the footer — already covered — and the widget itself). A
   text-bearing element is one with a direct non-blank text node: that
   keeps containers (which hold text only via children) out of the list
   while catching leaf text (p, h1–h6, li, dt/dd, td, span, label, …).
   The candidate list is cached and rebuilt only when the DOM mutates
   (MutationObserver marks it dirty) or the cache is >2s old, so the
   scroll handler stays cheap: it re-checks live rects, not the DOM.
   Visibility/opacity are checked only for an element that actually
   overlaps the pill rect, so the per-scroll cost is a rect walk that
   breaks on the first hit. Hiding is the safe direction: a pill that
   hides too eagerly costs one tap (Eva stays reachable via Help
   Center links); a pill that covers text hides shopper-visible copy. */
let evaTextCache = null;
let evaTextCacheAt = 0;
let evaTextDirty = true;
function evaTextElements() {
  const now = Date.now();
  if (evaTextCache && !evaTextDirty && now - evaTextCacheAt < 2000) return evaTextCache;
  const wrap = $("eva-widget");
  const out = [];
  for (const el of document.querySelectorAll("body *:not(script):not(style)")) {
    if (wrap && wrap.contains(el)) continue;
    if (el.closest("header") || el.closest("footer") || el.closest("svg") || el.closest('[aria-hidden="true"]')) continue;
    let hasText = false;
    for (const n of el.childNodes) {
      if (n.nodeType === 3 && n.textContent.trim()) { hasText = true; break; }
    }
    if (hasText) out.push(el);
  }
  evaTextCache = out;
  evaTextCacheAt = now;
  evaTextDirty = false;
  return out;
}
let evaPillWatchersBound = false;
function evaPillOverlapsControl() {
  const wrap = $("eva-widget");
  const pill = wrap?.querySelector(".eva-pill");
  if (!wrap || !pill) return false;
  /* Panel open: the pill is the close toggle — never hide it. */
  const panel = $("eva-panel");
  if (panel && !panel.hidden) return false;
  const r = pill.getBoundingClientRect();
  if (!r.width || !r.height) return false;
  /* Exact rect intersection: any overlap > 0 hides the pill.
     Point-sampling missed thin edge slivers (a control sliding under
     the pill's top/side edge between sample points stayed covered).
     The pill's own widget subtree is excluded; zero-size (display:
     none) elements have empty rects and are skipped by the test. */
  for (const el of document.querySelectorAll(EVA_PILL_INTERACTIVE)) {
    if (wrap.contains(el)) continue;
    const b = el.getBoundingClientRect();
    if (!b.width || !b.height) continue;
    if (b.right <= r.left || b.left >= r.right || b.bottom <= r.top || b.top >= r.bottom) continue;
    return true;
  }
  /* Loop 18 W1 (settings only): hide over settings text too. */
  if (evaOnSettingsTab()) {
    const main = $("suite-main");
    if (main) {
      for (const el of main.querySelectorAll(EVA_PILL_SETTINGS_TEXT)) {
        const b = el.getBoundingClientRect();
        if (!b.width || !b.height) continue;
        if (b.right <= r.left || b.left >= r.right || b.bottom <= r.top || b.top >= r.bottom) continue;
        return true;
      }
    }
  }
  /* Loop 23 W1 (L22-W4-2 upgraded): content-aware — hide over ANY
     readable text, not just settings text or the footer. Any rect
     intersection with a visible text-bearing element hides the pill;
     it shows again as soon as the spot is clear (the pill's own rect
     does not move while hidden, so the test keeps it hidden while
     text is still underneath). Tiny (≤1px) rects are sr-only text. */
  for (const el of evaTextElements()) {
    const b = el.getBoundingClientRect();
    if (!b.width || !b.height || b.width <= 1 || b.height <= 1) continue;
    if (b.right <= r.left || b.left >= r.right || b.bottom <= r.top || b.top >= r.bottom) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none" || cs.opacity === "0") continue;
    return true;
  }
  /* Loop 22 W1 (L21-W4-2): hide over the site footer too. The footer
     is prose as well as links — the interactive rule already hides the
     pill over footer LINKS, but the "Pay with" prose sits under the
     pill at page bottom (and, on short order pages, at scroll 0) with
     nothing to hide it: the footer's bottom padding only clears its
     LAST row at max scroll, while the fixed pill sweeps across the
     whole footer as the shopper scrolls through it. Any rect
     intersection with the footer hides the pill; it shows again as
     soon as the footer leaves the pill's band. On short pages where
     the footer fills the band at every scroll position the pill stays
     hidden — Eva is still one tap away via the Help Center links. */
  const footer = document.querySelector("footer");
  if (footer) {
    const f = footer.getBoundingClientRect();
    if (f.width && f.height && !(f.right <= r.left || f.left >= r.right || f.bottom <= r.top || f.top >= r.bottom)) return true;
  }
  return false;
}
function evaSyncPillVisibility() {
  const wrap = $("eva-widget");
  if (!wrap) return;
  wrap.classList.toggle("eva-pill-hidden", evaPillOverlapsControl());
}
function evaBindPillWatchers() {
  if (evaPillWatchersBound || !$("eva-widget")) return;
  evaPillWatchersBound = true;
  if (!$("eva-pill-hide-style")) {
    const style = document.createElement("style");
    style.id = "eva-pill-hide-style";
    style.textContent = [
      ".eva-pill { transition: opacity .18s ease, visibility .18s ease; }",
      /* Council L3 (S-FE-4): the wrapper itself kept pointer-events:auto
         while the pill was hidden, so the invisible 141x47 wrapper ate
         taps on controls underneath ("Mark as read"). The wrapper never
         takes taps; only the visible pill and the open panel do. */
      "#eva-widget { pointer-events: none; }",
      "#eva-widget .eva-pill, #eva-widget .eva-panel { pointer-events: auto; }",
      "#eva-widget.eva-pill-hidden .eva-pill { opacity: 0; visibility: hidden; pointer-events: none; }",
      "@media (prefers-reduced-motion: reduce) { .eva-pill { transition: none; } }",
    ].join("\n");
    document.head.append(style);
  }
  let rafId = 0;
  const schedule = () => {
    if (rafId) return;
    rafId = requestAnimationFrame(() => { rafId = 0; evaSyncPillVisibility(); });
  };
  window.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", schedule);
  /* SPA tab switches repaint #suite-main without scrolling — the pill
     can gain (or lose) a control underneath it with scrollY unchanged. */
  const main = $("suite-main");
  if (main && typeof MutationObserver === "function") {
    let debounce = 0;
    const obs = new MutationObserver(() => {
      /* Loop 23 W1: a repaint can add/remove text under the pill, so
         the cached text-element list must be rebuilt on the next sync. */
      evaTextDirty = true;
      clearTimeout(debounce);
      debounce = setTimeout(evaSyncPillVisibility, 150);
    });
    obs.observe(main, { childList: true, subtree: true });
  }
  /* Council L5 (SFE4, E1-P3-5): the site footer lives OUTSIDE
     #suite-main, so the main observer above never sees it paint.
     The pill mounts hidden and the first sync shows it while the
     footer is still empty; when the footer (trending chips) paints
     after the last 5s re-check, nothing re-syncs and the pill stays
     visible over the chips. Observe the whole body but react only
     to mutations that touch a footer — its late arrival, a repaint
     replacing the node, inner paints, or attribute changes — and
     re-sync on those. The filter keeps the cost to one cheap tag
     check per record; the sync itself stays debounced at 150ms. */
  if (typeof MutationObserver === "function" && document.body) {
    let fDebounce = 0;
    const fSchedule = () => {
      evaTextDirty = true;
      clearTimeout(fDebounce);
      fDebounce = setTimeout(evaSyncPillVisibility, 150);
    };
    const touchesFooter = (n) => {
      if (!n || n.nodeType !== 1) return false;
      return n.tagName === "FOOTER" || n.closest?.("footer") || n.querySelector?.("footer");
    };
    const bodyObs = new MutationObserver((muts) => {
      for (const m of muts) {
        if (touchesFooter(m.target)) { fSchedule(); return; }
        for (const n of m.addedNodes) if (touchesFooter(n)) { fSchedule(); return; }
        for (const n of m.removedNodes) if (touchesFooter(n)) { fSchedule(); return; }
      }
    });
    bodyObs.observe(document.body, { childList: true, subtree: true, attributes: true });
  }
  window.addEventListener("load", evaSyncPillVisibility);
  /* Late layout shifts (images) can move a control under the pill. */
  setTimeout(evaSyncPillVisibility, 400);
  setTimeout(evaSyncPillVisibility, 1200);
  /* Loop 23 W1: content settles slowly on some pages (store/account
     data arrives seconds after paint) — re-check with a fresh text
     list after the late paint, not just the cached one. */
  setTimeout(() => { evaTextDirty = true; evaSyncPillVisibility(); }, 2500);
  setTimeout(() => { evaTextDirty = true; evaSyncPillVisibility(); }, 5000);
  schedule();
}
function mountEvaWidget() {
  if (!EVA_WIDGET_VIEWS.has(view) || $("eva-widget")) return;
  const wrap = document.createElement("div");
  wrap.id = "eva-widget";
  /* Loop 2 fix-up (FX2-FE): the pill used to mount VISIBLE and only
     hide after the first post-render sync + debounce + .18s transition
     — a ~2s window where it covered "Mark as read" (and other controls)
     at rest. It now mounts hidden; the first sync (below, plus the rAF
     schedule in evaBindPillWatchers) shows it only if the spot is clear. */
  wrap.classList.add("eva-pill-hidden");
  wrap.innerHTML = `
    <button type="button" class="eva-pill" data-eva-toggle aria-expanded="false" aria-controls="eva-panel">${local("Need help?")}</button>
    <section class="eva-panel" id="eva-panel" hidden aria-label="${local("Eva automated help")}">
      <header class="eva-panel-head"><strong>Eva</strong><span class="muted">${local("Automated help")}</span>
        <button type="button" class="icon-button" data-eva-toggle aria-label="${local("Close help panel")}">×</button></header>
      <p class="muted eva-note">${local("Automated assistant — not a human agent.")} <a href="${helpUrl({ section: "eva" })}">${local("Open full page")}</a></p>
      ${evaPanelHTML("widget")}
    </section>`;
  document.body.append(wrap);
  evaBindPillWatchers();
  /* First sync immediately (not only on the next rAF/timeout): the pill
     starts hidden by default, so show it at once when nothing is under it. */
  evaSyncPillVisibility();
}

/* ---- Help tap targets + affiliate channel localisation (L5 SFE4) ---- */
/* Council L5 (SFE4, E7 P3-2): help nav links measured 16–21px tall
   (quick links, "More topics", index/search-result links) — below the
   24px tap floor. Help has no CSS file of its own (its rules live in
   market.css, owned elsewhere), so this module injects one small
   <style> for its own nav links. In-article body links are left
   alone: they are inline in flowing text, and a 24px box there would
   re-space every paragraph. */
let helpTapCssDone = false;
function ensureHelpTapCSS() {
  if (helpTapCssDone || !document.head) return;
  helpTapCssDone = true;
  const style = document.createElement("style");
  style.id = "help-tap-css";
  style.textContent = [
    ".help-root .help-quick a,",
    ".help-root .help-crumb a,",
    ".help-root .help-faq-head > a,",
    ".help-root .help-faq-topic p a,",
    ".help-root .help-popular-btn,",
    ".help-root .help-index-group li a,",
    ".help-root .help-index-main > ul li a,",
    ".help-root .help-search-results li a,",
    ".help-root .help-more p a,",
    ".help-root > p > a {",
    /* Council Loop 28 FE-4 (E5 P3-5/E6 tap44): primary help nav raised
       24px -> 44px (quick links, breadcrumb, More topics, index/search
       article links, Eva CTAs, back link). In-article body links stay
       inline text. Buttons below (FAQ topics/questions, index category
       tabs, Eva topics, recovery/order rows) get the same floor. */
    "  display: inline-flex; align-items: center; min-height: 44px;",
    "}",
    ".help-root .help-index-group li a,",
    ".help-root .help-index-main > ul li a,",
    ".help-root .help-search-results li a {",
    "  padding: 2px 0;",
    "}",
    /* D4-16: separator stays attached to its link (never stranded at a
       line start/end) and the centred lines balance; popular buttons
       stretch to equal row height with centred labels. */
    ".help-root .help-quick { text-wrap: balance; }",
    ".help-root .help-quick-item { white-space: nowrap; }",
    ".help-root .help-popular { align-items: stretch; }",
    ".help-root .help-popular-btn { display: flex; align-items: center; justify-content: center; height: 100%; text-align: center; }",
    /* Council L24 (FE-4, E7 P3): fixed-height order-list scroll region
       (3 rows of 70px + 2 gaps of 8px) so the async order fill lands
       in reserved space and cannot push the back link/footer (CLS).
       scrollbar-gutter keeps row width stable when the scrollbar
       appears; overscroll-behavior stops scroll chaining to the page. */
    ".help-root .help-faq-topic-btn, .help-root .help-faq-q-btn, .help-root .help-index-cat, .help-root .eva-topic, .help-root .help-recovery-row, .help-root .help-order-pick { min-height: 44px; box-sizing: border-box; }",
    /* Loop 28 FE-4 (E8 P3 h1->h3): order-picker subheads are h2 now;
       keep the old h3 look against .suite-main h2 clamp sizing. */
    ".help-root .help-picker-detail h2 { font-size: 18px; font-weight: 700; letter-spacing: normal; margin: 16px 0 8px; }",
    ".help-root .help-foreign summary { display: flex; align-items: center; min-height: 44px; cursor: pointer; font-weight: 700; color: var(--muted); }",
    ".help-root .help-picker-list { height: 226px; overflow-y: auto; scrollbar-gutter: stable; overscroll-behavior: contain; box-sizing: border-box; align-content: start; }",
  ].join("\n");
  document.head.append(style);
}

/* Council L5 (SFE4, E5-P2-1): the affiliate page (rendered by
   suite.js, outside this module's files) lists its 8 channel types
   as raw English strings — in the info block and in the
   register-interest <select> — on a fully Bangla page. The channel
   VALUES must stay English (the backend validates the signup against
   the English list), so this localizes only the displayed text, in
   BN only, re-applying after every suite.js repaint. Hand-translated;
   each label was checked to read naturally in Bangla. The text-node
   pass also catches the channel name inside the post-submit confirm
   and the enrolled-section sentences for signed-in affiliates. */
const AFFILIATE_CHANNEL_BN = {
  Influencer: "ইনফ্লুয়েন্সার",
  "Chat groups": "চ্যাট গ্রুপ",
  "Content / blog sites": "কনটেন্ট / ব্লগ সাইট",
  "Coupon sites": "কুপন সাইট",
  "Price comparison sites": "মূল্য তুলনা সাইট",
  "Cashback sites": "ক্যাশব্যাক সাইট",
  "Networks and agencies": "নেটওয়ার্ক ও এজেন্সি",
  "Deal sites": "ডিল সাইট",
};
function localizeAffiliateChannels() {
  if (storeLanguage() !== "bn") return;
  for (const li of document.querySelectorAll(".pkf-channels li")) {
    const bn = AFFILIATE_CHANNEL_BN[li.textContent.trim()];
    if (bn) li.textContent = bn;
  }
  for (const opt of document.querySelectorAll('select[name="channel"] option')) {
    const bn = AFFILIATE_CHANNEL_BN[opt.textContent.trim()];
    if (bn) opt.textContent = bn;
  }
  /* Any other visible occurrence of a channel name on the affiliate
     page (confirm / enrolled sentences) — exact-token replacement
     only, so nothing else on the page can be touched. */
  const main = $("suite-main");
  if (!main) return;
  const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    let v = node.nodeValue;
    for (const [en, bn] of Object.entries(AFFILIATE_CHANNEL_BN)) {
      if (v.includes(en)) v = v.split(en).join(bn);
    }
    if (v !== node.nodeValue) node.nodeValue = v;
  }
}
let affiliateWatchObs = null;
function watchAffiliate() {
  if (affiliateWatchObs) return;
  const main = $("suite-main");
  if (!main) return;
  localizeAffiliateChannels();
  affiliateWatchObs = new MutationObserver(() => {
    /* Stay armed across SPA view switches: only act on the
       affiliate view, so other commerce views pay nothing. */
    if (new URLSearchParams(location.search).get("view") !== "affiliate") return;
    localizeAffiliateChannels();
  });
  affiliateWatchObs.observe(main, { childList: true, subtree: true });
}

/* ---- Take over the help view after suite.js paints ---- */
/* Council L4 (S-FE-4, E7 P3-1): the old mount waited for suite.js to
   paint the FAQ first, then replaced it — and gave up after ~8s. If
   suite.js paint stalls or dies (its boot swallows paint errors),
   <main> stayed empty forever: verified live — with the paint dead,
   main measured 0 chars at 2s/10s/16s and the article never mounted.
   The article content is static (pickers self-load after paint), so
   mount it as soon as #suite-main exists, painted or not. A later
   suite.js paint() that wipes it is re-mounted at once by the
   persistent watcher below — the wipe/re-mount is one microtask, so
   the page never ships an empty <main>. Params are re-read from the
   live URL on every mount (SPA tab switches change them without a
   reload). */
function mountHelp() {
  const q = new URLSearchParams(location.search);
  if ((q.get("view") || "categories") !== "help") return false;
  const main = $("suite-main");
  if (!main || main.querySelector("[data-help-root]")) return false;
  const section = q.get("section") || "";
  const article = q.get("article") || "";
  if (!article) delete document.documentElement.dataset.helpNotFound;
  let html;
  if (article) html = articleHTML(article);
  else if (section === "eva") html = evaFullHTML();
  else if (section === "records") html = recordsHTML();
  else if (section === "index") html = indexHTML();
  else if (section) {
    const g = sectionGroup(section);
    html = g ? sectionHTML(g) : helpHomeHTML();
  } else html = helpHomeHTML();
  main.innerHTML = html;
  /* Council Loop 29 FE-4 (E6 P3-1): BN title suffix is নুক মার্কেট like
     every other surface — help was the last "· Nook Market" in BN. */
  document.title = `${main.querySelector("h1")?.textContent ?? local("Help Center")} · ${t("Nook Market", "নুক মার্কেট")}`;
  /* Council L5 (SFE4, E5-P1): restore the search query + focus the
     re-paint just destroyed, before the user types the next char. */
  const searchInput = $("help-search");
  if (searchInput) {
    if (helpSearchQuery) {
      searchInput.value = helpSearchQuery;
      renderSearchResults(helpSearchQuery);
    }
    if (helpSearchFocused) {
      searchInput.focus({ preventScroll: true });
      try {
        searchInput.setSelectionRange(searchInput.value.length, searchInput.value.length);
      } catch {
        /* setSelectionRange can throw on some input types; search is fine. */
      }
    }
  }
  /* Picker articles and service records load live data after the paint. */
  const pickerHost = $("help-picker");
  if (pickerHost) renderPicker(pickerHost.dataset.helpPicker, pickerHost);
  const recordsHost = main.querySelector("[data-service-records]");
  if (recordsHost) renderServiceRecords(recordsHost);
  return true;
}

/* Council L5 (SFE4, E5-P1): the help root is re-painted when the boot
   catalogue prefetch lands, and the repaint replaces the #help-search
   node — a query typed in the first seconds was lost with focus.
   Keep the query + focus in module state (the delegated input/focus
   listeners below maintain them) and give them back to the re-mounted
   input at once, so early typing is never lost. */
let helpSearchQuery = "";
let helpSearchFocused = false;

/* Re-mount whenever suite.js repaints #suite-main without our root
   (late first paint, re-paint after sign-in, SPA tab switch). Stays
   armed for the life of the page while the URL is still view=help;
   disconnects once navigation leaves the help view. */
let helpWatchObs = null;
function watchHelpMain() {
  if (helpWatchObs) return;
  const main = $("suite-main");
  if (!main) return;
  helpWatchObs = new MutationObserver(() => {
    if (new URLSearchParams(location.search).get("view") !== "help") {
      helpWatchObs.disconnect();
      helpWatchObs = null;
      return;
    }
    mountHelp();
  });
  helpWatchObs.observe(main, { childList: true });
}

function boot() {
  mountEvaWidget();
  ensureHelpTapCSS();
  /* Council L5 (SFE4, E5-P2-1): arm the affiliate localizer on every
     commerce load — it no-ops unless the view is affiliate, so SPA
     switches into the view are covered too. */
  watchAffiliate();
  if (view !== "help") return;
  if (mountHelp()) {
    watchHelpMain();
    return;
  }
  /* #suite-main is static HTML so this is only a fallback (e.g. the
     node was replaced) — keep trying briefly, then rely on the
     watcher. */
  let tries = 0;
  const timer = setInterval(() => {
    tries += 1;
    if (mountHelp() || tries > 120) {
      clearInterval(timer);
      watchHelpMain();
    }
  }, 250);
  watchHelpMain();
}

/* ---- Events (delegated; survives suite.js repaints) ---- */
document.addEventListener("click", async (event) => {
  const t = event.target.closest("[data-help-signin],[data-help-register],[data-help-faq-topic],[data-help-faq-q],[data-help-pick],[data-help-cancel],[data-help-recovery],[data-help-index-cat],[data-eva-toggle],[data-eva-topic],[data-eva-chip],[data-eva-rate],[data-eva-rate-n],[data-eva-history-toggle]");
  if (!t) return;
  if (t.hasAttribute("data-help-signin") || t.hasAttribute("data-help-register")) {
    const m = await import("./auth.js").catch(() => null);
    if (t.hasAttribute("data-help-register")) m?.showRegister?.();
    else m?.showLogin?.();
    return;
  }
  if (t.hasAttribute("data-help-faq-topic")) {
    const box = $(`help-faq-topic-${t.dataset.helpFaqTopic}`);
    if (!box) return;
    box.hidden = !box.hidden;
    t.setAttribute("aria-expanded", String(!box.hidden));
    return;
  }
  if (t.hasAttribute("data-help-faq-q")) {
    const qid = t.dataset.helpFaqQ;
    const box = $(`help-faq-a-${qid}`);
    if (!box) return;
    const open = box.hidden;
    box.hidden = !open;
    t.setAttribute("aria-expanded", String(open));
    if (open && !box.dataset.filled) {
      box.dataset.filled = "1";
      const a = ARTICLES[qid];
      if (a?.kind === "picker") {
        box.innerHTML = `<p><a class="solid" href="${articleUrl(qid)}">Open the order picker</a></p>`;
      } else if (a?.kind === "recovery") {
        box.innerHTML = `<p><a class="solid" href="${articleUrl(qid)}">Open account recovery options</a></p>`;
      } else {
        box.innerHTML = articleBody(a);
      }
    }
    return;
  }
  if (t.hasAttribute("data-help-pick")) {
    const detail = $("help-picker-detail");
    if (detail) await renderPickedOrder(t.dataset.helpKind, t.dataset.helpPick, detail);
    return;
  }
  if (t.hasAttribute("data-help-cancel")) {
    await doCancelOrder(t.dataset.helpCancel, t);
    return;
  }
  if (t.hasAttribute("data-help-recovery")) {
    const host = $("help-recovery-detail");
    if (host) host.innerHTML = `<p class="help-empty">${esc(local(RECOVERY_TEXT[t.dataset.helpRecovery] || ""))}</p>`;
    return;
  }
  if (t.hasAttribute("data-help-index-cat")) {
    document.querySelectorAll("[data-help-index-cat]").forEach((b) => b.classList.toggle("active", b === t));
    const cat = t.dataset.helpIndexCat;
    document.querySelectorAll("[data-help-group]").forEach((g) => {
      g.hidden = cat !== "all" && g.dataset.helpGroup !== cat;
    });
    return;
  }
  if (t.hasAttribute("data-eva-toggle")) {
    const panel = $("eva-panel");
    if (!panel) return;
    panel.hidden = !panel.hidden;
    document.querySelectorAll("[data-eva-toggle]").forEach((b) => b.setAttribute("aria-expanded", String(!panel.hidden)));
    return;
  }
  if (t.hasAttribute("data-eva-topic")) {
    evaAdd("you", EVA_TOPICS.find((x) => x.id === t.dataset.evaTopic)?.label ?? t.dataset.evaTopic);
    evaTyping();
    const answer = await evaAnswer(t.dataset.evaTopic);
    evaDropTyping();
    evaAdd("eva", answer);
    return;
  }
  if (t.hasAttribute("data-eva-chip")) {
    await evaHandleInput(t.dataset.evaChip);
    return;
  }
  if (t.hasAttribute("data-eva-rate")) {
    const host = t.closest(".eva-full-head");
    if (!host || host.querySelector("[data-eva-rate-pick]")) return;
    host.insertAdjacentHTML(
      "beforeend",
      `<span class="eva-rate-pick" data-eva-rate-pick>${[1, 2, 3, 4, 5].map((n) => `<button type="button" data-eva-rate-n="${n}" aria-label="${t(`Rate ${n} out of 5`, `৫-এর মধ্যে ${bnDigits(n)} রেট করুন`)}">${n}★</button>`).join("")}</span>`,
    );
    return;
  }
  if (t.hasAttribute("data-eva-history-toggle")) {
    const h = $("eva-history");
    if (h) h.hidden = !h.hidden;
    return;
  }
  if (t.hasAttribute("data-eva-rate-n")) {
    try {
      localStorage.setItem(EVA_RATE_KEY, t.dataset.evaRateN);
    } catch {
      /* Rating is local-only; a failed store just skips the thanks. */
    }
    const pick = t.closest("[data-eva-rate-pick]");
    if (pick) pick.outerHTML = `<span class="muted">Thanks — your rating is saved on this device.</span>`;
  }
});

document.addEventListener("submit", (event) => {
  const form = event.target.closest("[data-help-search-form],[data-eva-form],[data-help-order-lookup]");
  if (!form) return;
  event.preventDefault();
  if (form.hasAttribute("data-help-order-lookup")) {
    void lookupOrderByNumber(form);
    return;
  }
  if (form.hasAttribute("data-help-search-form")) {
    renderSearchResults(form.querySelector("input")?.value ?? "");
    return;
  }
  if (form.hasAttribute("data-eva-form")) {
    const input = form.querySelector("input[type=text]");
    const text = input?.value ?? "";
    if (input) input.value = "";
    evaHandleInput(text, form.dataset.evaScope);
  }
});

document.addEventListener("input", (event) => {
  const input = event.target.closest("#help-search");
  if (input) {
    /* Council L5 (SFE4, E5-P1): remember every keystroke so a
       repaint can give the query back to the new input node. */
    helpSearchQuery = input.value;
    renderSearchResults(input.value);
  }
});

/* Council L5 (SFE4, E5-P1): track whether the help search had focus.
   The boot repaint blurs the input ~1ms BEFORE it replaces the node,
   so a focusout handler that reads isConnected synchronously sees the
   node still connected and wrongly clears the flag — then mountHelp()
   restores the query but not the focus, and the rest of the typing
   goes nowhere (reproduced 11/12 forced-race runs: val kept the
   partial query, focus stayed lost). Defer the clear by 50ms and
   re-check then: if the node was replaced meanwhile it is detached
   and the flag stays set, so the re-mount restores focus. A genuine
   tab-away leaves the node connected and still clears the flag. */
document.addEventListener("focusin", (event) => {
  if (event.target?.id === "help-search") helpSearchFocused = true;
});
document.addEventListener("focusout", (event) => {
  if (event.target?.id !== "help-search") return;
  const node = event.target;
  setTimeout(() => {
    if (!node.isConnected) return;
    if (document.activeElement !== node) helpSearchFocused = false;
  }, 50);
});

document.addEventListener("change", (event) => {
  const file = event.target.closest("[data-eva-attach]");
  if (!file) return;
  file.value = "";
  evaAdd("you", "[Attached a file]");
  evaAdd("eva", "I can't view attached images or files — please describe the problem in words, and include the order number if it is about an order.");
});

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot);
} else {
  boot();
}
