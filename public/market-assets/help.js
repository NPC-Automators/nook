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
import { label as local, t, bnDigits } from "./store-language.js";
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
const A = (title, group, keywords, body) => ({ title, group, keywords, body });

const ARTICLES = {
  /* Popular solutions — interactive order pickers (no static text). */
  track: {
    title: "Track Parcel",
    group: "Shipping & delivery",
    keywords: "track parcel package delivery where is my order shipped",
    kind: "picker",
    picker: "track",
  },
  return: {
    title: "Return Goods",
    group: "Returns",
    keywords: "return goods send back refund return label",
    kind: "picker",
    picker: "return",
  },
  refund: {
    title: "Refund Progress",
    group: "Refunds",
    keywords: "refund progress status money back repaid",
    kind: "picker",
    picker: "refund",
  },
  cancel: {
    title: "Cancel Order",
    group: "Ordering & payment",
    keywords: "cancel order stop order undo purchase",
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
    "seller no response not replying silent ignores messages",
    `<p>If a seller does not reply to your message, open a dispute from the order and describe what you asked. Once a dispute is open, the seller has <strong>5 days</strong> to respond — the deadline shows on the dispute. If the seller still does not respond within 5 days, the dispute escalates to Nook mediation automatically, or you can escalate it yourself any time from the Disputes tab. The seller may also propose a partial refund (a counter-offer), which you can accept or reject.</p>
     <p>Open a dispute from <a href="/commerce.html?view=orders">Orders &amp; returns</a> — pick the order, choose <strong>Open dispute</strong>, and write what happened. Do not open a second dispute for the same order while one is already open. There is no 48-hour reply rule on Nook — the only response deadline is the 5-day dispute clock.</p>`,
  ),
  "product-issue": A(
    "Product Issue",
    "Returns",
    "product issue damaged broken wrong item defective faulty recall safety",
    `<p>If a product arrives damaged, faulty, or different from the listing, report it from the order: open <a href="/commerce.html?view=orders">Orders &amp; returns</a>, pick the order, and choose <strong>Open dispute</strong> (or <strong>Request a return</strong> on a delivered order). Pick the items, the reason, and whether you want a refund only or a return &amp; refund. Add photos of the problem as evidence where the dispute form asks for them.</p>
     <p>Buyer Protection covers delivered orders for <strong>15 days after delivery</strong> for general issues (and <strong>90 days</strong> for non-receipt). Report the issue inside that window.</p>
     <p>Nook does not publish a product-recall list yet. If a product you bought is recalled by its maker, report it the same way — through a dispute on the order — and stop using the item.</p>`,
  ),
  "speed-packages": A(
    "Speed Packages",
    "Shipping & delivery",
    "speed package fast delivery express quick shipping",
    `<p>Track a package from <a href="/commerce.html?view=orders">My Orders</a> — open the order and choose <strong>Track order</strong>. The order page shows its current status and status history, plus the carrier and tracking number the seller set when they shipped it — you can check that number on the courier's own website. Nook itself doesn't issue tracking numbers; the seller adds the carrier and tracking number when marking the order shipped.</p>
     <p>Return status updates after the seller confirms they received a returned item.</p>`,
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
  ),
  "acct-delete": A(
    "How do I delete my account?",
    "Account management",
    "delete account remove close my account erase data",
    `<p>Yes — delete your account from <a href="/commerce.html?view=account&tab=settings">Account → Settings → Delete my account</a>. You confirm once, and the account is permanently deleted and you are signed out. This cannot be undone.</p>`,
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
  ),
  "acct-register": A(
    "How do I register on Nook?",
    "Account management",
    "register sign up create account new account join",
    `<p>Choose <strong>Sign in</strong> in the header, then <strong>Create an account</strong> in the sign-in dialog. You need a name, an email address and a password. Your cart, wishlist, orders and coins are saved to the account once you are signed in.</p>
     <p><button type="button" class="solid" data-help-signin>Create an account</button></p>`,
  ),
  "acct-manage": A(
    "How do I manage my account?",
    "Account management",
    "manage account settings profile account center",
    `<p>Open <a href="/commerce.html?view=account">Account center</a>. It has 11 tabs: Overview, Wishlist, Profile, Addresses, Payment, Notifications, My Coupons, My Coins, Followed stores, Recently viewed and Settings. Your name and profile details live under the Profile tab.</p>`,
  ),
  "acct-unsubscribe": A(
    "How do I unsubscribe from email notifications?",
    "Account management",
    "unsubscribe email notifications stop emails marketing",
    `<p>Nook does not send marketing emails, so there is nothing to unsubscribe from. Order updates appear in <a href="/commerce.html?view=account&tab=notifications">Notifications</a> in your account instead of by email.</p>`,
  ),
  "acct-verify": A(
    "How to pass account verification?",
    "Account management",
    "account verification verify identity id check pass verification",
    `<p>Nook has no identity-verification step for buyers. Signing in with your email and password is the only check. If sign-in fails, check the email and password; there is no document upload or code check to pass.</p>`,
  ),
  /* Ordering & payment */
  "order-change": A(
    "How can I change my order details, such as shipping address, color, size, etc.?",
    "Ordering & payment",
    "change order details address color size variant edit order",
    `<p>An order cannot be changed after it is placed — not the address, colour, size or anything else. If the order has not shipped yet, <a href="${articleUrl("cancel")}">cancel it</a> and place a new order with the right details. If it has already shipped, it can no longer be cancelled or changed.</p>`,
  ),
  "order-address": A(
    "How do I save and manage my shipping address before payment?",
    "Ordering & payment",
    "save manage shipping address delivery address add address",
    `<p>Open <a href="/commerce.html?view=account&tab=addresses">Account center → Addresses</a> to add, set as default, or remove addresses. At checkout, pick an address from the delivery address list — the default address is pre-filled.</p>`,
  ),
  "order-cancelled-why": A(
    "Why was my order canceled?",
    "Ordering & payment",
    "why order canceled cancelled closed reason",
    `<p>An order is cancelled either by you (from the order, before it ships) or by the seller. Open the order in <a href="/commerce.html?view=orders">Orders &amp; returns</a> — its status history shows when it was cancelled. Cancelled orders stay visible in your order list with their items and total.</p>`,
  ),
  "order-bonus": A(
    "Bonus related questions",
    "Ordering & payment",
    "bonus balance bonus points bonus credit",
    `<p>Nook has no Bonus balance. Rewards on Nook are <strong>coins</strong>: check in daily for +20 coins, earn +5 when a delivery is confirmed, and earn +5 for each review you post (once per review). 100 coins are worth ৳10 off at checkout. See <a href="${articleUrl("coupon-coins")}">How do coins work?</a></p>`,
  ),
  "order-verifying": A(
    "Why does the order status say “Payment being verified”?",
    "Ordering & payment",
    "payment being verified payment pending verification",
    `<p>Nook does not use a “Payment being verified” status. Orders on Nook go Placed → Confirmed → Shipped → Delivered → Completed. No real money moves on Nook, so no order waits on a payment check. If an order stays on Placed, the seller has not confirmed it yet.</p>`,
  ),
  "order-cant-place": A(
    "Why can't I place an order?",
    "Ordering & payment",
    "cannot place order checkout fails order not placing",
    `<p>Check these, in order:</p><ol><li>You must be <strong>signed in</strong> — checkout needs an account.</li><li>Your cart must contain at least one <strong>available</strong> item. Items that went out of stock are marked unavailable and are not checked out.</li><li>A delivery address and a payment choice are required at checkout (no real money moves).</li></ol><p>If all three are true and checkout still fails, the order may have been placed already — check <a href="/commerce.html?view=orders">Orders &amp; returns</a> before trying again, so you do not order twice.</p>`,
  ),
  "order-closed": A(
    "My order was closed. What can I do?",
    "Ordering & payment",
    "order closed what to do closed order reopen",
    `<p>A closed order is a cancelled order — it cannot be reopened. Open it in <a href="/commerce.html?view=orders">Orders &amp; returns</a> to see its status history and what it contained. To buy the items again, use <strong>Reorder</strong> on the order, or add them to the cart from the product pages.</p>`,
  ),
  /* Shipping & delivery */
  "ship-pickup": A(
    "Where can I pick up my item?",
    "Shipping & delivery",
    "pick up item pickup point collection locker store pickup",
    `<p>Nook has no pickup points. Every order is delivered to the address on the order. Check the delivery address on the order detail page in <a href="/commerce.html?view=orders">Orders &amp; returns</a>.</p>`,
  ),
  "ship-fast": A(
    "Fast Delivery Policy",
    "Shipping & delivery",
    "fast delivery policy express delivery guarantee",
    `<p>Nook has no Fast Delivery programme and no delivery-speed guarantee. The delivery estimate for an order is shown on its order detail page (“Get it by”). Delivery speed depends on the seller and the shipping method chosen at checkout.</p>`,
  ),
  "ship-tracking-change": A(
    "Why does the shipment Tracking number change into a new one which shared with other orders?",
    "Shipping & delivery",
    "tracking number changed shared tracking number different",
    `<p>Nook does not issue carrier tracking numbers at all — there is no tracking number to change or share. The order status shown in <a href="/commerce.html?view=orders">Orders &amp; returns</a> is the tracking record for a Nook order.</p>`,
  ),
  "ship-when": A(
    "When will I receive my order?",
    "Shipping & delivery",
    "when will i receive my order delivery date arrival",
    `<p>Each order shows its own estimate: open the order in <a href="/commerce.html?view=orders">Orders &amp; returns</a> and look for “Get it by” on the order detail page. The estimate depends on the seller and the shipping method. If the date has passed and the order is not delivered, use the <a href="${articleUrl("track")}">Track Parcel</a> picker to check its current status.</p>`,
  ),
  "ship-seller-ship": A(
    "When will seller ship the goods?",
    "Shipping & delivery",
    "when will seller ship goods dispatch ship date",
    `<p>Orders placed now get a ship-by deadline: <strong>ship by 3 days after the order was placed</strong>. The deadline shows on the order detail page. (Older orders placed before the deadline rule may have none.) The seller confirms the order and then ships it; the order status changes to Shipped when they do. An order still unshipped past its ship-by date is auto-cancelled. If an order sits on Placed with no movement, open a dispute — once a dispute is open the seller has 5 days to respond.</p>`,
  ),
  "ship-faster": A(
    "How to make my packages arrive faster?",
    "Shipping & delivery",
    "make packages arrive faster quicker delivery speed up",
    `<p>Nook has no faster-delivery option to pick at checkout, and delivery speed cannot be changed after an order is placed. The estimate shown on the order detail page is the one the seller and shipping method give. For a future order, check the estimate before you pay.</p>`,
  ),
  /* Returns */
  "return-dropped": A(
    "Already dropped off the package but the page still shows it as not returned?",
    "Returns",
    "dropped off package returned not returned status not updated",
    `<p>The return status updates only when the seller confirms they received the package. If the status still has not updated after the seller confirms receipt, check the dispute for the order in <a href="/commerce.html?view=orders&tab=disputes">Orders &amp; returns → Disputes</a> and reply there.</p>`,
  ),
  "return-label": A(
    "How to use this Free returns label/QR code?",
    "Returns",
    "free returns label qr code print label return shipping",
    `<p>Nook issues no printable return label or QR code. Return instructions come through the dispute on the order: open <a href="/commerce.html?view=orders&tab=disputes">Orders &amp; returns → Disputes</a>, and follow what the seller writes there. If the seller has not written return instructions, reply in the dispute and ask for them.</p>`,
  ),
  "return-categories": A(
    "What are the detailed categories and items?",
    "Returns",
    "free return categories items exclusions not eligible return",
    `<p>Free returns do not apply to these categories:</p><div class="policy-table-wrap"><table class="commerce-table policy-table"><thead><tr><th scope="col">Category</th><th scope="col">Examples</th></tr></thead><tbody><tr><td>Formal clothing</td><td>Dresses, suits, formal attire</td></tr><tr><td>Hair</td><td>Human hair wigs</td></tr><tr><td>Accessories &amp; luggage</td><td>Shoes, bags &amp; luggage</td></tr><tr><td>Electronics</td><td>Phones, laptops, tablets, projectors, 3D printers, earphones, smart watches, gaming consoles</td></tr></tbody></table></div><p>Other items can be returned within the 15-day Buyer Protection window after delivery (90 days for non-receipt) — see the <a href="/commerce.html?view=returns-policy">Return &amp; refund policy</a>.</p>`,
  ),
  "return-cancel": A(
    "How can I cancel my return request?",
    "Returns",
    "cancel return request withdraw return undo return",
    `<p>Once a return request (a dispute) is open, there is no cancel button for it on Nook. The seller's response decides it: if the seller declines the return, the request ends; if they accept it, follow the return instructions. Reply in the dispute in <a href="/commerce.html?view=orders&tab=disputes">Orders &amp; returns → Disputes</a> if you no longer want to return the item.</p>`,
  ),
  "return-add-cancel": A(
    "How to add or cancel some return items?",
    "Returns",
    "add cancel return items change return items partial return",
    `<p>Return items are chosen when the dispute is opened — pick the items, the reason, and refund-only or return &amp; refund at that point. After the dispute is open, items cannot be added or removed from it. If you need to return a different item from the same order, that is a separate dispute, and only one open dispute per order is allowed — so settle the first one before opening another.</p>`,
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
    "refund not received delay refund completed where is refund",
    `<p>Refunds typically take <strong>3–20 working days</strong> to reach the original payment method after the refund is approved — the time depends on the bank or wallet, not on Nook. Check the refund in the <a href="${articleUrl("refund")}">Refund Progress</a> picker first: if it shows no refund in progress for the order, no refund was started. Note that no real money moves on Nook.</p>`,
  ),
  "refund-installment": A(
    "Refund Policy for Installment Payments",
    "Refunds",
    "installment payments refund emi refund policy",
    `<p>Nook has no installment payments, so there is no installment-refund policy. Orders are paid in one go at checkout (no real money moves), and refunds follow the normal rule: 3–20 working days to the original payment method once approved.</p>`,
  ),
  "refund-korea-bank": A(
    "Not applicable to Nook: Bank code & swift code reference for Korea bank transfer only",
    "Refunds",
    "bank code swift code korea bank transfer reference",
    `<p>Nook does not pay refunds by bank transfer, in Korea or anywhere else. Refunds go back to the original payment method, and no real money moves on Nook, so no bank codes or SWIFT references apply.</p>`,
  ),
  "refund-arn": A(
    "What is ARN?",
    "Refunds",
    "arn acquirer reference number refund reference bank",
    `<p>ARN stands for Acquirer Reference Number — a reference your bank can use to trace a card refund. Nook issues no ARN: no real money moves on Nook, so no real card refund — and no ARN — is ever created. If a refund shows as approved in the <a href="${articleUrl("refund")}">Refund Progress</a> picker, allow 3–20 working days for it to reach the original payment method.</p>`,
  ),
  "refund-issues": A(
    "Refund issues",
    "Refunds",
    "refund issues refund problem refund wrong amount",
    `<p>Most refund problems are one of these:</p><ul><li><strong>No refund started:</strong> a refund only starts when a dispute is resolved in your favour or the seller agrees to it. Check the <a href="${articleUrl("refund")}">Refund Progress</a> picker for the order.</li><li><strong>Still waiting:</strong> refunds take 3–20 working days after approval.</li><li><strong>Wrong amount:</strong> the refund amount is shown on the dispute once it is resolved — check it in <a href="/commerce.html?view=orders&tab=disputes">Orders &amp; returns → Disputes</a>.</li></ul><p>No real money moves on Nook.</p>`,
  ),
  "refund-when": A(
    "When will I get my refund?",
    "Refunds",
    "when will i get my refund refund time how long refund",
    `<p>Once a refund is approved, it typically takes <strong>3–20 working days</strong> to reach the original payment method, depending on the bank or wallet. Check whether a refund is in progress for your order with the <a href="${articleUrl("refund")}">Refund Progress</a> picker. No real money moves on Nook.</p>`,
  ),
  "coupon-not-received": A(
    "Coupon not received",
    "Refunds",
    "coupon not received missing coupon where is my coupon",
    `<p>Coupons you own are listed in <a href="/commerce.html?view=account&tab=coupons">Account center → Coupons</a>. Deal codes shown on the homepage or SuperDeals are copy-codes, not wallet coupons — copy the code and enter it at checkout; they never appear in the wallet. A code that does not apply at checkout will tell you why there (minimum spend, scope, or expiry).</p>`,
  ),
  /* Searching & communicating */
  "contact-seller": A(
    "How can I contact the seller?",
    "Searching & communicating",
    "contact seller message seller chat seller talk to seller",
    `<p>Seller messaging isn't available on Nook yet — there is no message centre, and the Message buttons have been removed. For anything that needs an answer, open a dispute from the order: once a dispute is open the seller has 5 days to respond, and the dispute escalates to Nook mediation if they don't.</p>`,
  ),
  "find-item": A(
    "How can I find a specific item?",
    "Searching & communicating",
    "find specific item search product find product",
    `<p>Use the search box in the header — type the product name, brand, or a keyword. Narrow results with the department filter, the price filter, or the sort order. Each product page also shows related items from the same store.</p>`,
  ),
  "seller-reliable": A(
    "How can I check if a seller is reliable?",
    "Searching & communicating",
    "check seller reliable trustworthy seller rating feedback",
    `<p>Open the store page: it shows the store's rating (when it has one), follower count, and feedback history — buyer reviews for the store with an average rating and a positive-feedback share. The product reviews on each listing are another signal. There is no 48-hour reply rule to judge a seller by; the dispute on an order carries a 5-day seller-response clock.</p>`,
  ),
  /* Coupons & promotions */
  "coupon-apply": A(
    "How can I apply coupon codes and other discounts?",
    "Coupons & promotions",
    "apply coupon codes discounts promo code use coupon checkout",
    `<p>Enter the code at checkout, in the coupon field. Up to <strong>3 codes can stack</strong> (the server checks each one, and the checkout total is the authority on what each code pays). Codes from your <a href="/commerce.html?view=account&tab=coupons">Coupons wallet</a> and copy-codes from deal tiles both work there.</p>`,
  ),
  "coupon-why-not": A(
    "Why can't I use some coupon codes?",
    "Coupons & promotions",
    "why cannot use coupon code invalid coupon expired not working",
    `<p>A code fails for one of these reasons, and checkout tells you which: the order is below the code's <strong>minimum spend</strong>, the code is for a different <strong>store or product</strong> than what is in the cart, the code has <strong>expired</strong>, or it was <strong>already redeemed</strong>. The wallet shows each code's terms next to it.</p>`,
  ),
  "coupon-get": A(
    "How can I get coupon codes and other discounts?",
    "Coupons & promotions",
    "get coupon codes discounts where coupons free coupons",
    `<p>Coupons you own live in <a href="/commerce.html?view=account&tab=coupons">Account center → Coupons</a>. On a store page, use the <strong>Collect</strong> button on a coupon tile to save it to your wallet. Deal codes are also shown as copy-code tiles on the homepage sale hero and the SuperDeals page — copy the code and enter it at checkout. There is no separate “claim” button on those tiles: copying the code is how you take it.</p>`,
  ),
  "coupon-affiliate": A(
    "Do you have an Affiliate Program?",
    "Coupons & promotions",
    "affiliate program earn commission promote products referral",
    `<p>Yes — Nook has a buyer-facing affiliate programme (invite-only pilot). Sign up from the <a href="/commerce.html?view=affiliate">Affiliate page</a> with your name, email and channel; approval is manual, and your affiliate code shows in your account once approved. You earn commission on sales made through your code — the rate is set per campaign, so no fixed rate is promised here.</p>`,
  ),
  "coupon-coins": A(
    "How do coins work?",
    "Coupons & promotions",
    "how do coins work coins earn coins spend coins wallet",
    `<p>Coins are Nook's reward currency. Earn <strong>+20 coins</strong> from the daily check-in in <a href="/commerce.html?view=account&tab=coins">Account center → Coins</a>, <strong>+5 coins</strong> when a delivery is confirmed, and <strong>+5 coins</strong> for each review you post (once per review you write — editing a review doesn't pay again). Spend them at checkout: <strong>100 coins are worth ৳10 off</strong>, up to half of the order subtotal. Your balance is in the Coins wallet — coins are not combined with a cash value anywhere else.</p>`,
  ),
  "coupon-combine": A(
    "Can coins be combined with other discounts?",
    "Coupons & promotions",
    "coins combined discounts stack coins coupon together",
    `<p>Yes. Coins and coupon codes can be used together at checkout — tick “use coins” and enter your coupon codes, and the checkout preview shows both discounts before you pay. Coins are worth ৳10 per 100 coins, up to half of the order subtotal.</p>`,
  ),
  /* Feedback */
  "feedback-leave": A(
    "How do I leave feedback?",
    "Feedback",
    "leave feedback write review rate product review",
    `<p>Open the product page and choose <strong>Write a review</strong> in the reviews section. Pick a star rating, write what you thought, and post it. Reviews are shown on the product page once posted.</p>`,
  ),
  "feedback-change": A(
    "How do I change feedback?",
    "Feedback",
    "change feedback edit review update review correct review",
    `<p>Yes — open the product page, find your own review in the reviews section and choose <strong>Edit</strong>. You can change the star rating, title and text; only your own reviews show the Edit button, and the server refuses edits to anyone else's review.</p>`,
  ),
  "feedback-hidden": A(
    "Why my feedback is not displayed?",
    "Feedback",
    "feedback not displayed review missing review not showing",
    `<p>Reviews appear on the product page once posted, newest first. If yours is missing, check that you posted it while signed in to this account — reviews posted while signed out are not saved. A review on the wrong product page will not show on the one you are looking at.</p>`,
  ),
  /* Rules & Policies */
  "rules-abuse": A(
    "Abuse of Reporting Rules",
    "Rules & Policies",
    "abuse of reporting rules false reports misuse report",
    `<p>Nook has no published Abuse of Reporting rules yet. Reports are made from the <a href="/commerce.html?view=disputes-reports">Disputes &amp; Reports</a> page. Reports that are not genuine are ignored; repeated misuse can lead to the report feature being unavailable for the account.</p>`,
  ),
  "rules-quarantine": A(
    "Notice on Quarantine-Subject Items",
    "Rules & Policies",
    "quarantine subject items restricted items prohibited notice",
    `<p>Nook publishes no quarantine-subject items list. What cannot be sold on Nook is covered in the <a href="/terms.html">Terms of Use</a>. If a listing looks unsafe or illegal, report it from the <a href="/commerce.html?view=disputes-reports">Disputes &amp; Reports</a> page.</p>`,
  ),
  "rules-promo-benefits": A(
    "Promotion Benefits Terms & Conditions",
    "Rules & Policies",
    "promotion benefits terms conditions promo benefits",
    `<p>Nook has no published Promotion Benefits terms yet. The promotions that exist are the ones shown on the site — deal prices, coupons and coins — and each of those states its own terms where it appears (minimum spend, expiry, stacking at checkout).</p>`,
  ),
  "rules-promo-terms": A(
    "Promotional Terms & Conditions",
    "Rules & Policies",
    "promotional terms conditions sale terms promo terms",
    `<p>Nook has no published Promotional terms document yet. Sale prices, coupons and coin rewards work as described on the pages that show them, and the checkout total is always the authority on what a promotion pays. The site's general rules are in the <a href="/terms.html">Terms of Use</a>.</p>`,
  ),
  "rules-coupon-terms": A(
    "Coupons Terms & Conditions",
    "Rules & Policies",
    "coupons terms conditions coupon rules voucher terms",
    `<p>Coupon rules on Nook: up to 3 codes stack at checkout; each code is checked by the server against its minimum spend, scope (sitewide, store or product) and expiry; an already-redeemed code cannot be used again. See <a href="${articleUrl("coupon-apply")}">How can I apply coupon codes</a> and <a href="${articleUrl("coupon-why-not")}">Why can't I use some coupon codes?</a></p>`,
  ),
  /* Tax & invoice */
  "tax-invoice": A(
    "How do I get an invoice/ receipt?",
    "Tax & invoice",
    "invoice receipt get invoice download receipt bill",
    `<p>Open the order in <a href="/commerce.html?view=orders">Orders &amp; returns</a> and choose <strong>Invoice</strong> on the order detail page. The invoice shows the order number, items, totals and payment method. Cancelled orders are marked as cancelled on the invoice.</p>`,
  ),
  "tax-nz": A(
    "Not applicable to Nook: Notice on New Zealand GST Tax",
    "Tax & invoice",
    "new zealand gst tax nz tax",
    `<p>Not applicable to Nook. Nook sells in Bangladesh only and does not handle New Zealand GST.</p>`,
  ),
  "tax-astep": A(
    "Not applicable to Nook: What is the US Sales Tax Exemption Program (ASTEP)?",
    "Tax & invoice",
    "us sales tax exemption program astep america tax exempt",
    `<p>Not applicable to Nook. Nook sells in Bangladesh only; there is no US sales-tax exemption programme.</p>`,
  ),
  "tax-korea": A(
    "Not applicable to Nook: Tax Policy on South Korea",
    "Tax & invoice",
    "tax policy south korea korean tax",
    `<p>Not applicable to Nook. Nook sells in Bangladesh only and does not handle South Korean tax.</p>`,
  ),
  "tax-eu": A(
    "Not applicable to Nook: Tax Policy on European Union",
    "Tax & invoice",
    "tax policy european union eu tax vat europe",
    `<p>Not applicable to Nook. Nook sells in Bangladesh only and does not handle European Union tax.</p>`,
  ),
};

/* All-categories index groups — the 10 live groups, in live order.
   Searching & communicating has 4 live questions (the live log lists
   4, not 5); the other groups have 5, Feedback has 3. Total 47. */
const GROUPS = [
  ["Account management", ["acct-violations", "acct-delete", "acct-find", "acct-password", "acct-register"]],
  ["Ordering & payment", ["order-change", "order-address", "order-cancelled-why", "order-bonus", "order-verifying"]],
  ["Shipping & delivery", ["ship-pickup", "track", "ship-fast", "ship-tracking-change", "ship-track"]],
  ["Returns", ["return-dropped", "return-label", "return-categories", "return-cancel", "return"]],
  ["Refunds", ["refund-request", "refund-delay", "refund-installment", "refund-korea-bank", "refund-arn"]],
  ["Searching & communicating", ["seller-nonresponse", "contact-seller", "find-item", "seller-reliable"]],
  ["Coupons & promotions", ["coupon-apply", "coupon-why-not", "coupon-get", "coupon-affiliate", "coupon-coins"]],
  ["Feedback", ["feedback-leave", "feedback-change", "feedback-hidden"]],
  ["Rules & Policies", ["rules-abuse", "rules-quarantine", "rules-promo-benefits", "rules-promo-terms", "rules-coupon-terms"]],
  ["Tax & invoice", ["tax-invoice", "tax-nz", "tax-astep", "tax-korea", "tax-eu"]],
];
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

async function renderPicker(kind, host) {
  pickerKind = kind;
  if (!isLoggedIn()) {
    host.innerHTML = signInNote("see your orders");
    return;
  }
  host.innerHTML = `<p class="muted">${local("Loading your orders…")}</p>`;
  const orders = await loadOrders();
  if (!orders || !orders.length) {
    host.innerHTML = noOrderFound;
    return;
  }
  /* Loop 22 W1 (L21-W4-3): the return picker must not offer cancelled
     orders — a cancelled order cannot be returned, so listing it invites
     a dead-end pick. Filter frontend-side, return kind only: track /
     refund / cancel legitimately list every order (cancel even explains
     the already-cancelled state in its detail view). */
  const shown = kind === "return" ? orders.filter((o) => o.status !== "cancelled") : orders;
  if (!shown.length) {
    host.innerHTML = noOrderFound;
    return;
  }
  const titles = {
    track: "Choose an order to track",
    return: "Choose an order to return",
    refund: "Choose an order to check its refund",
    cancel: "Choose an order to cancel",
  };
  host.innerHTML = `<p class="muted">${esc(local(titles[kind] || "Choose an order"))}</p>
    <form class="help-order-lookup" data-help-order-lookup><label class="sr-only" for="help-order-lookup">${local("Find an older order by number")}</label><input id="help-order-lookup" name="order" type="search" placeholder="${local("Find an older order by number")}" autocomplete="off"><button class="quiet" type="submit">${local("Find")}</button></form>
    <p class="muted" data-help-order-lookup-note>${local("Showing your 20 most recent orders.")}</p>
    <div class="help-order-list">${shown.map(orderLine).join("")}</div>
    <div class="help-picker-detail" id="help-picker-detail"></div>`;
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
      `<h3>${local("Delivery status")}</h3>
       ${track ? `<p>${t(`Tracking: ${track.courier ? esc(track.courier) + " · " : ""}${esc(track.number)}`, `ট্র্যাকিং: ${track.courier ? esc(track.courier) + " · " : ""}${esc(track.number)}`)}</p>` : `<p class="muted">${local("No tracking number has been added for this order yet.")}</p>`}
       ${timeline ? `<ol class="order-timeline">${timeline}</ol>` : `<p class="muted">${local("No status history recorded yet.")}</p>`}`;
  } else if (kind === "return") {
    host.innerHTML =
      head +
      (disputes.length
        ? `<h3>${local("Return / dispute for this order")}</h3>` +
          disputes
            .map((d) => `<p><strong>${esc(d.status)}</strong> — ${esc(d.reason ?? "")}${d.refund_amount ? ` · Refund ${money(d.refund_amount)}` : ""}</p>`)
            .join("") +
          `<p><a href="/commerce.html?view=orders&tab=disputes">${local("View in Disputes")}</a></p>`
        : `<h3>${local("Return this order")}</h3>
           <p>${t("Returns are opened from the order itself. On the order page, choose <strong>Request a return</strong> (delivered orders) or <strong>Open dispute</strong>, pick the items and the reason, and choose refund-only or return & refund. Buyer Protection covers delivered orders for 15 days after delivery (90 days for non-receipt).", "রিটার্ন অর্ডার থেকেই খোলা হয়। অর্ডারের পৃষ্ঠায় <strong>রিটার্নের অনুরোধ করুন</strong> (ডেলিভারি হওয়া অর্ডার) অথবা <strong>বিরোধ খুলুন</strong> বেছে নিন, পণ্য ও কারণ বেছে নিন, এবং শুধু ফেরত অথবা রিটার্ন ও ফেরত বেছে নিন। ক্রেতা সুরক্ষা ডেলিভারি হওয়া অর্ডারে ডেলিভারির পর ১৫ দিন (না পাওয়ার ক্ষেত্রে ৯০ দিন) পর্যন্ত প্রযোজ্য।")}</p>
           <p><a class="solid" href="/commerce.html?view=order&id=${esc(o.id)}">${local("Open the order to start a return")}</a></p>`);
  } else if (kind === "refund") {
    host.innerHTML =
      head +
      (disputes.length
        ? `<h3>${local("Refund for this order")}</h3>` +
          disputes
            .map(
              (d) =>
                `<p><strong>${esc(d.status)}</strong> — ${esc(d.reason ?? "")}${d.refund_amount ? t(` · Refund amount ${money(d.refund_amount)}`, ` · ফেরতের অঙ্ক ${money(d.refund_amount)}`) : t(" · No refund amount set yet", " · এখনো কোনো ফেরতের অঙ্ক নির্ধারণ হয়নি")}${d.resolution ? ` — ${esc(d.resolution)}` : ""}</p>`,
            )
            .join("") +
          `<p class="muted">${local("Refunds typically take 3–20 working days to reach the original payment method once approved.")}</p>`
        : `<h3>${local("Refund for this order")}</h3><p>${local("No refund in progress for this order. A refund only starts when a dispute on the order is resolved in your favour or the seller agrees to it.")}</p>
           <p><a class="solid" href="/commerce.html?view=order&id=${esc(o.id)}">${local("Open the order")}</a></p>`);
  } else if (kind === "cancel") {
    const canCancel = o.status === "placed" || o.status === "confirmed";
    host.innerHTML =
      head +
      (o.status === "cancelled"
        ? `<p>${local("This order is already cancelled.")}</p>`
        : canCancel
          ? `<h3>${local("Cancel this order")}</h3><p>${local("This order has not shipped yet, so it can be cancelled. Cancelling restores the items to stock.")}</p>
             <p><button type="button" class="solid" data-help-cancel="${esc(o.id)}">${local("Cancel this order")}</button></p>`
          : `<h3>${local("Cancel this order")}</h3><p>${t(`This order can't be cancelled anymore — it is ${esc(statusLabel(o.status).toLowerCase())}. Only orders that have not shipped yet (Placed or Confirmed) can be cancelled.`, `এই অর্ডারটি আর বাতিল করা যাবে না — এটি ${esc(statusLabel(o.status).toLowerCase())}। শুধু যেসব অর্ডার এখনো পাঠানো হয়নি (Placed অথবা Confirmed) সেগুলোই বাতিল করা যায়।`)}</p>`);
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
function searchIndex() {
  return Object.entries(ARTICLES).map(([id, a]) => ({
    id,
    title: a.title,
    group: a.group,
    /* L20-NEW-1: index the LOCALIZED title/group, not the raw English.
       The old haystack was English-only, so every Bengali query
       ("ফেরত", "অর্ডার", "কুপন", "ডেলিভারি") returned zero results.
       In EN local() returns the originals, so EN behaviour is
       byte-identical. Keywords stay English (untranslated strings),
       so English queries still match in BN too. */
    hay: `${local(a.title)} ${local(a.group)} ${local(a.keywords)}`.toLowerCase(),
  }));
}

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
      <a href="${articleUrl("track")}">${local("I haven't received my goods")}</a> ·
      <a href="${articleUrl("refund")}">${local("Refund issues")}</a> ·
      <a href="${articleUrl("product-issue")}">${local("Not satisfied with the product")}</a>
    </p>
  </section>
  <section class="help-section" aria-labelledby="help-popular">
    <h2 id="help-popular">${local("Popular solutions")}</h2>
    <div class="help-popular">${POPULAR.map(
      (s) => `<a class="help-popular-btn" href="${articleUrl(s.id)}">${esc(local(s.label))}</a>`,
    ).join("")}</div>
  </section>
  <section class="help-section" aria-labelledby="help-faq">
    <div class="help-faq-head"><h2 id="help-faq">${local("FAQs")}</h2><a href="${helpUrl({ section: "index" })}">${local("More topics")}</a></div>
    <div class="help-faqs">${FAQ_TOPICS.map(
      ([topic, qs], i) => `<div class="help-faq-topic">
        <button type="button" class="help-faq-topic-btn" data-help-faq-topic="${i}" aria-expanded="false">${esc(local(topic))} <span aria-hidden="true">›</span></button>
        <div class="help-faq-qs" id="help-faq-topic-${i}" hidden>
          ${qs
            .map(
              (qid) => `<div class="help-faq-q">
              <button type="button" class="help-faq-q-btn" data-help-faq-q="${esc(qid)}" aria-expanded="false">${esc(local(articleTitle(qid)))}</button>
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
  /* F2-19: tokenize — rank by how many query words match, so
     "refund delay bank" finds the refund articles instead of
     matching nothing on the whole phrase. */
  const words = q.split(/\s+/).filter(Boolean);
  const hits = searchIndex()
    .map((a) => ({ a, score: words.filter((w) => a.hay.includes(w)).length }))
    .filter((x) => x.score > 0)
    .sort((x, y) => y.score - x.score || x.a.title.localeCompare(y.a.title))
    .map((x) => x.a);
  host.hidden = false;
  host.innerHTML = hits.length
    ? `<ul>${hits.map((a) => `<li><a href="${articleUrl(a.id)}">${esc(local(a.title))}</a> <small class="muted">· ${esc(local(a.group))}</small></li>`).join("")}</ul>`
    : `<p class="help-empty">${t(`No help articles match “${esc(query.trim())}”. Try different words, or `, `“${esc(query.trim())}” এর সাথে কোনো সাহায্য নিবন্ধ মেলেনি। অন্য শব্দ চেষ্টা করুন, অথবা `)}<a href="${helpUrl({ section: "index" })}">${local("browse all categories")}</a>.</p>`;
}

/* ---- Article page ---- */
function articleHTML(id) {
  const a = ARTICLES[id];
  if (!a) {
    return `<div class="help-root" data-help-root>${crumbHTML([[local("Article not found")]])}<p class="help-empty">${local("This help article does not exist.")} <a href="${helpUrl()}">${local("Back to the Help Center")}</a></p></div>`;
  }
  let body = "";
  if (a.kind === "picker") {
    body = `<div id="help-picker" data-help-picker="${esc(a.picker)}"><p class="muted">${local("Loading your orders…")}</p></div>`;
  } else if (a.kind === "recovery") {
    body = `<p>${local("Choose how to find your account:")}</p>
      <div class="help-recovery">
        <button type="button" class="help-recovery-row" data-help-recovery="email">${local("By email address")} <span aria-hidden="true">›</span></button>
        <button type="button" class="help-recovery-row" data-help-recovery="phone">${local("By phone number")} <span aria-hidden="true">›</span></button>
        <button type="button" class="help-recovery-row" data-help-recovery="order">${local("By order information")} <span aria-hidden="true">›</span></button>
      </div>
      <div class="help-recovery-detail" id="help-recovery-detail"></div>`;
  } else {
    body = `<div class="help-article-body">${a.body}</div>`;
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
          <ul>${ids.map((id) => `<li><a href="${articleUrl(id)}">${esc(local(articleTitle(id)))}</a></li>`).join("")}</ul>
        </section>`,
      ).join("")}
      <p><a class="quiet" href="${helpUrl({ section: "eva" })}">${local("Ask Eva — automated help")}</a></p>
    </div>
  </div>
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
    return Promise.resolve("Enter coupon codes at checkout — up to 3 codes can stack, at most one Platform, one Store and one Select coupon; the server refuses two codes from the same bucket, and the checkout total is the authority on what each code pays. Your wallet codes are in Account center → Coupons.");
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
    <button type="button" class="eva-pill" data-eva-toggle aria-expanded="false">${local("Need help?")}</button>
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

/* ---- Take over the help view after suite.js paints ---- */
function mountHelp() {
  const main = $("suite-main");
  /* Only replace suite.js output once it has actually painted —
     mounting over an empty <main> would be wiped by paint(). */
  if (!main || !main.innerHTML.trim() || main.querySelector("[data-help-root]")) return false;
  const section = p.get("section") || "";
  const article = p.get("article") || "";
  let html;
  if (article) html = articleHTML(article);
  else if (section === "eva") html = evaFullHTML();
  else if (section === "records") html = recordsHTML();
  else if (section === "index") html = indexHTML();
  else html = helpHomeHTML();
  main.innerHTML = html;
  document.title = `${main.querySelector("h1")?.textContent ?? local("Help Center")} · Nook Market`;
  /* Picker articles and service records load live data after the paint. */
  const pickerHost = $("help-picker");
  if (pickerHost) renderPicker(pickerHost.dataset.helpPicker, pickerHost);
  const recordsHost = main.querySelector("[data-service-records]");
  if (recordsHost) renderServiceRecords(recordsHost);
  return true;
}

function boot() {
  mountEvaWidget();
  if (view !== "help") return;
  if (mountHelp()) return;
  /* suite.js paints asynchronously — wait for its content, then
     replace it. Give up after ~8s so a stuck paint is not hidden. */
  let tries = 0;
  const timer = setInterval(() => {
    tries += 1;
    if (mountHelp() || tries > 32) clearInterval(timer);
  }, 250);
  const main = $("suite-main");
  if (main) {
    const obs = new MutationObserver(() => {
      if (mountHelp()) obs.disconnect();
    });
    obs.observe(main, { childList: true });
    setTimeout(() => obs.disconnect(), 9000);
  }
}

/* ---- Events (delegated; survives suite.js repaints) ---- */
document.addEventListener("click", async (event) => {
  const t = event.target.closest("[data-help-signin],[data-help-faq-topic],[data-help-faq-q],[data-help-pick],[data-help-cancel],[data-help-recovery],[data-help-index-cat],[data-eva-toggle],[data-eva-topic],[data-eva-chip],[data-eva-rate],[data-eva-rate-n],[data-eva-history-toggle]");
  if (!t) return;
  if (t.hasAttribute("data-help-signin")) {
    const m = await import("./auth.js").catch(() => null);
    m?.showLogin?.();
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
        box.innerHTML = a?.body ?? "";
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
  if (input) renderSearchResults(input.value);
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
