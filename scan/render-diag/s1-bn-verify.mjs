// S1 Loop 17 Bangla verification — real Chromium, bn mode, local :3000.
// Setup via real UI/API only: register buyer, add sweater M to cart, fill
// checkout, place COD order; then sweep every fixed surface in bn mode with
// leak assertions (English strings that must be ABSENT + Bangla that must be
// PRESENT). Cleanup via real API: cancel order, delete test buyer account.
import { chromium } from "playwright-core";
import fs from "node:fs";

const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const LOCAL = "http://127.0.0.1:3000";
const stamp = Date.now().toString(36);
const EMAIL = `s1-buyer-${stamp}@nook.test`;
const PW = "S1-Test-2026!";
const SWEATER = "00a854be-6820-46db-b84c-54d3145599dd";
const out = { email: EMAIL, steps: [], consoleErrors: [], pageErrors: [], failed: [] };
const shot = (p, n) => p.screenshot({ path: `${DIR}/s1-${n}.png` }).catch(() => {});
const step = (name, ok, detail) => { out.steps.push({ name, ok, detail: String(detail ?? "").slice(0, 700) }); console.log(`${ok ? "PASS" : "FAIL"} ${name} :: ${String(detail ?? "").slice(0, 300)}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bnCount = (t) => (t.match(/[\u0980-\u09FF]/g) || []).length;
const mainText = () => page.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? document.body.innerText));
const check = (name, text, { absent = [], present = [], bnMin = 1 } = {}) => {
  const leaked = absent.filter((s) => text.includes(s));
  const missing = present.filter((s) => !text.includes(s));
  const n = bnCount(text);
  step(name, leaked.length === 0 && missing.length === 0 && n >= bnMin,
    `bnChars=${n} leaked=${JSON.stringify(leaked)} missingBn=${JSON.stringify(missing)}`);
};

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("dialog", async (d) => { await d.accept(); });
page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface")) out.consoleErrors.push(m.text().slice(0, 300)); });
page.on("pageerror", (e) => out.pageErrors.push(String(e).slice(0, 400)));
page.on("response", (r) => { if (r.status() >= 400 && !r.url().includes("huggingface")) out.failed.push(`${r.status()} ${r.url().slice(0, 150)}`); });
page.on("requestfailed", (r) => { if (!r.url().includes("huggingface")) out.failed.push(`REQFAIL ${r.url().slice(0, 150)} :: ${r.failure()?.errorText}`); });

// ---------- 1. REGISTER (en mode) ----------
await page.goto(LOCAL + "/", { waitUntil: "domcontentloaded" }); await sleep(3000);
await page.click('[data-header="account"]').catch(() => {}); await sleep(700);
await page.click('[data-account="sign-in"]').catch(() => {}); await sleep(1000);
const sw = await page.$("[data-auth-switch]");
let registered = false;
if (sw) {
  await sw.click(); await sleep(800);
  await page.fill('dialog[open] input[name="name"]', "S1 Buyer").catch(() => {});
  await page.fill('dialog[open] input[name="email"]', EMAIL);
  await page.fill('dialog[open] input[name="password"]', PW);
  const ph = await page.$('dialog[open] input[name="phone"]'); if (ph) await ph.fill("01712345678");
  await page.click('dialog[open] [type="submit"]').catch(() => {}); await sleep(3000);
  const me = await page.evaluate(async () => { const tok = Object.entries(localStorage).find(([k]) => /token/i.test(k))?.[1]; if (!tok) return "NO TOKEN"; const r = await fetch("/api/v1/auth/me", { headers: { Authorization: "Bearer " + tok } }); return r.status + " " + (await r.text()).slice(0, 200); });
  registered = /buyer/.test(me);
  step("setup: UI registration creates buyer", registered, me);
} else step("setup: UI registration creates buyer", false, "no auth switch");

// ---------- 2. ADD TO CART (en mode) ----------
if (registered) {
  await page.goto(LOCAL + `/commerce.html?view=product&id=${SWEATER}`, { waitUntil: "domcontentloaded" }); await sleep(3500);
  await page.click('[data-do="variant"]:has-text("M")').catch(() => {}); await sleep(800);
  const addBtn = await page.$('button:has-text("Add to cart")');
  if (addBtn) { await addBtn.click(); await sleep(2500); }
  step("setup: sweater M added to cart", !!addBtn, addBtn ? "clicked" : "no Add to cart button");
}

// ---------- 3. SWITCH TO BN ----------
await ctx.addInitScript(() => localStorage.setItem("nook-market-store-language", "bn"));
await page.goto(LOCAL + "/", { waitUntil: "domcontentloaded" }); await sleep(4000);
const bnHome = await page.evaluate(() => document.body.innerText);
step("bn mode active (home shows Bangla)", bnCount(bnHome) > 50, `bnChars=${bnCount(bnHome)} sample=${bnHome.slice(0, 200).replace(/\n/g, " | ")}`);

// ---------- 4. PDP (bn) ----------
await page.goto(LOCAL + `/commerce.html?view=product&id=${SWEATER}`, { waitUntil: "domcontentloaded" }); await sleep(4000);
let t = await page.evaluate(() => document.body.innerText);
check("PDP bn: audit strings translated", t, {
  absent: ["Enlarge", "1 Reviews", "35 sold", "50% off", "Tax excluded, add at checkout if applicable", "Size guide", "Report this item", "Standard delivery", "Express delivery", "Economy delivery", "3–5 days", "Platform coupon:", "off orders over"],
  present: ["বড় করুন", "৫০% ছাড়", "কর অন্তর্ভুক্ত নয়", "শেয়ার করুন", "এই পণ্যটি রিপোর্ট করুন", "স্ট্যান্ডার্ড ডেলিভারি", "প্ল্যাটফর্ম কুপন"],
  bnMin: 50,
});
await shot(page, "pdp-bn");
// NOTE: the PDP's only remaining "Dec 03" is inside the service-commitment
// block (suite.js:1366/:3257) — task explicitly forbids touching it.
// Document it here instead of failing the PDP check.
const svcBlock = await page.evaluate(() => { const el = document.querySelector(".service-commitment"); return el ? el.innerText : "NO-BLOCK"; });
step("PDP svc-commitment block: OUT OF SCOPE per task (date stays English)", svcBlock.includes("Dec"), svcBlock.replace(/\n/g, " | ").slice(0, 220));

// ---------- 5. FILLED CART (bn) ----------
await page.goto(LOCAL + "/commerce.html?view=cart", { waitUntil: "domcontentloaded" }); await sleep(3500);
t = await mainText();
check("cart bn: audit strings translated", t, {
  absent: ["1 items", "Clear cart", "Buy from this Seller", "Change variant", "Save for later", "Security & Privacy", "Only selected items check out"],
  present: ["কার্ট", "কার্ট মুছুন", "এই বিক্রেতার কাছ থেকে কিনুন", "ধরন বদলান", "পরে কেনার জন্য রাখুন", "নিরাপত্তা ও গোপনীয়তা"],
  bnMin: 30,
});
step("cart bn: still holds sweater", /Spykar/.test(t), t.slice(0, 200).replace(/\n/g, " | "));
await shot(page, "cart-bn");

// ---------- 6. FILLED CHECKOUT (bn) + breadcrumb ----------
await page.goto(LOCAL + "/commerce.html?view=checkout", { waitUntil: "domcontentloaded" }); await sleep(4000);
const coForm = await page.$('[data-form="checkout"]');
step("checkout bn: form present (non-empty cart)", !!coForm, coForm ? "found" : "missing");
let orderPlaced = false;
if (coForm) {
  const fill = async (sel, v) => { const el = await page.$(`[data-form="checkout"] ${sel}`); if (el) await el.fill(v).catch(() => {}); };
  await fill('input[name="recipient"]', "S1 Buyer");
  await fill('input[name="phone"]', "01712345678");
  await fill('input[name="address"]', "House 1, Road 2, Dhanmondi");
  await fill('textarea[name="address"]', "House 1, Road 2, Dhanmondi");
  await fill('input[name="zip"]', "1212");
  const stateSel = await page.$('[data-form="checkout"] select[name="state"]');
  if (stateSel) { const opts = await stateSel.evaluate((e) => [...e.options].map((o) => o.value)); const v = opts.find((o) => o && o !== ""); if (v) await stateSel.selectOption(v).catch(() => {}); }
  const city = await page.$('[data-form="checkout"] select[name="city"]');
  if (city) { const opts = await city.evaluate((e) => [...e.options].map((o) => o.value)); const v = opts.find((o) => o && o !== ""); if (v) await city.selectOption(v).catch(() => {}); }
  const cod = await page.$('[data-form="checkout"] input[name="payment"][value*="cod" i], [data-form="checkout"] input[name="payment"][value*="cash" i]');
  if (cod) await cod.check().catch(() => {});
  await sleep(800);
  t = await mainText();
  const crumbTxt = await page.evaluate(() => document.querySelector("nav.crumb")?.innerText ?? "NO-CRUMB");
  check("checkout bn: form + breadcrumb translated", t, {
    absent: ["Place order", "Use my coins at checkout", "Get it by", "Standard delivery", "Express delivery", "Economy delivery", "Delivery options", "Payment method"],
    present: ["অর্ডার করুন", "আসলে কোনো পেমেন্ট নেওয়া হয় না", "ডেলিভারি চার্জ প্রতি অর্ডারে একবার", "চেকআউটে আমার কয়েন ব্যবহার করুন", "এর মধ্যে পাবেন", "ডেলিভারির উপায়", "পেমেন্ট পদ্ধতি"],
    bnMin: 30,
  });
  step("checkout bn: breadcrumb is Bangla", crumbTxt.includes("চেকআউট") && !crumbTxt.includes("Checkout"), `crumb=${crumbTxt.replace(/\n/g, " | ")}`);
  await shot(page, "checkout-filled-bn");
  await page.click('[data-form="checkout"] button.solid[type="submit"], [data-form="checkout"] button.solid').catch(() => {});
  await sleep(4000);
  const after = await page.evaluate(() => ({ url: location.href, text: (document.querySelector("#suite-main")?.innerText ?? document.body.innerText).slice(0, 500).replace(/\n/g, " | ") }));
  orderPlaced = /অর্ডার নিশ্চিত হয়েছে/.test(after.text) || /placed=/.test(after.url);
  step("order placed (COD)", orderPlaced, JSON.stringify(after).slice(0, 300));
  await shot(page, "order-confirmation-bn");
  fs.writeFileSync(`${DIR}/s1-order-url.txt`, after.url);
}

// ---------- 7. ORDERS LIST (bn) ----------
await page.goto(LOCAL + "/commerce.html?view=orders", { waitUntil: "domcontentloaded" }); await sleep(3500);
t = await mainText();
check("orders list bn: audit strings translated", t, {
  absent: ["Placed", "Processing", "To review", "Disputes", "Buyer Protection", "Search orders", "Invoice", "Reorder", "Delete order", "Cancel order", "Track your orders and manage disputes."],
  present: ["অর্ডার হয়েছে", "প্রক্রিয়াধীন", "রিভিউ করতে হবে", "বিরোধ", "ক্রেতা সুরক্ষা", "অর্ডার খুঁজুন", "ইনভয়েস", "আবার অর্ডার করুন", "অর্ডার মুছুন", "অর্ডার বাতিল করুন"],
  bnMin: 30,
});
step("orders list bn: shows the new order", /৳/.test(t) && !/No orders yet/.test(t), t.slice(0, 300).replace(/\n/g, " | "));
await shot(page, "orders-list-bn");

// ---------- 8. ORDER DETAIL (bn) + invoice popup ----------
const orderLink = await page.$('#suite-main a[href*="view=order&id"]');
if (orderLink) {
  await orderLink.click(); await sleep(3500);
  t = await mainText();
  check("order detail bn: audit strings translated", t, {
    absent: ["Status timeline", "Order summary", "Paid with cod"],
    present: ["পণ্য", "অবস্থার সময়রেখা", "ডেলিভারি", "অর্ডারের সারাংশ"],
    bnMin: 30,
  });
  await shot(page, "order-detail-bn");
  // track modal (orders surface)
  const trackBtn = await page.$('#suite-main [data-do="track"]');
  if (trackBtn) {
    await trackBtn.click(); await sleep(3000);
    const modalTxt = await page.evaluate(() => document.querySelector("dialog[open]")?.innerText ?? "NO-DIALOG");
    check("track modal bn: translated", modalTxt, {
      absent: ["Get it by", "Current status", "Tracking number:", "Copy tracking number"],
      present: ["ট্র্যাক করুন", "এর মধ্যে পাবেন", "অর্ডার দেওয়া হয়েছে"],
      bnMin: 10,
    });
    await shot(page, "track-modal-bn");
    await page.keyboard.press("Escape").catch(() => {}); await sleep(800);
  } else step("track modal bn: translated", false, "no track button on detail");
  // invoice modal (dialog) + print doc (window.open from modal's Print button)
  const invBtn = await page.$('#suite-main [data-do="invoice"]');
  if (invBtn) {
    await invBtn.click(); await sleep(3000);
    const modalTxt = await page.evaluate(() => document.querySelector("dialog[open]")?.innerText ?? "NO-DIALOG");
    check("invoice modal bn: labels translated", modalTxt, {
      absent: ["Printable invoice", "Order", "Status", "Subtotal", "Discounts", "Tax (VAT)", "Coins discount", "Payment"],
      present: ["প্রিন্টযোগ্য ইনভয়েস", "অর্ডার", "অবস্থা", "উপমোট", "ছাড়সমূহ", "কর (ভ্যাট)", "কয়েন ছাড়", "মোট"],
      bnMin: 10,
    });
    await shot(page, "invoice-modal-bn");
    const printBtn = await page.$('dialog[open] [data-do="invoice-download"]');
    if (printBtn) {
      const [pop] = await Promise.all([
        page.waitForEvent("popup", { timeout: 8000 }).catch(() => null),
        printBtn.click().catch(() => {}),
      ]);
      if (pop) {
        await pop.waitForLoadState("domcontentloaded").catch(() => {}); await sleep(1500);
        const invTxt = await pop.evaluate(() => document.body.innerText).catch(() => "");
        check("invoice doc bn: labels translated", invTxt, {
          absent: ["Nook Market — Invoice", "Order:", "Placed:", "Payment:", "Buyer:", "Store:", "Unit price", "Discount", "Total after refund"],
          present: ["ইনভয়েস", "অর্ডার:", "মোট"],
          bnMin: 10,
        });
        await pop.screenshot({ path: `${DIR}/s1-invoice-bn.png` }).catch(() => {});
        await pop.close().catch(() => {});
      } else step("invoice doc bn: labels translated", false, "no popup opened from Print button");
    } else step("invoice doc bn: labels translated", false, "no Print button in invoice modal");
    await page.keyboard.press("Escape").catch(() => {}); await sleep(800);
  } else step("invoice modal bn: labels translated", false, "no invoice button on detail");
} else step("order detail bn: audit strings translated", false, "no order link in list");

// ---------- 9. ACCOUNT TABS SWEEP (bn) ----------
const tabChecks = {
  overview: { absent: ["Welcome,", "Manage your shopping and sourcing activity.", "My orders", "Buy again", "Followed stores"], present: ["স্বাগতম,", "আপনার কেনাকাটা ও সোর্সিং কার্যক্রম পরিচালনা করুন।"] },
  saved: { absent: [], present: [] },
  profile: { absent: [], present: [] },
  addresses: { absent: [], present: [] },
  payment: { absent: [], present: [] },
  notifications: { absent: [], present: [] },
  coupons: { absent: ["Coupons wallet"], present: ["কুপন ওয়ালেট"] },
  coins: { absent: ["Exchange coins for coupons"], present: ["কুপনের জন্য কয়েন বদলান"] },
  followed: { absent: [], present: [] },
  recent: { absent: [], present: [] },
  settings: { absent: [], present: [] },
};
for (const tab of Object.keys(tabChecks)) {
  await page.goto(`${LOCAL}/commerce.html?view=account&tab=${tab}`, { waitUntil: "domcontentloaded" }); await sleep(2200);
  t = await mainText();
  const broken = t.includes("Something went wrong");
  check(`account tab ${tab} bn`, t, { ...tabChecks[tab], bnMin: 10 });
  step(`account tab ${tab} bn: renders (no crash)`, t.length > 10 && !broken, t.slice(0, 120).replace(/\n/g, " | "));
  await shot(page, `acct-${tab}-bn`);
}

// ---------- 10. HELP CENTER (bn) ----------
await page.goto(LOCAL + "/commerce.html?view=help", { waitUntil: "domcontentloaded" }); await sleep(3500);
t = await mainText();
check("help home bn: chrome translated", t, {
  absent: ["Help Center", "Find Account", "Track Parcel", "Return Goods", "Refund Progress", "Cancel Order"],
  present: ["সহায়তা কেন্দ্র", "অ্যাকাউন্ট খুঁজুন", "পার্সেল ট্র্যাক করুন", "পণ্য ফেরত দিন", "রিফান্ডের অগ্রগতি", "অর্ডার বাতিল করুন"],
  bnMin: 20,
});
const helpSearch = await page.evaluate(() => {
  const inp = document.querySelector('#suite-main input[type="search"], #suite-main input[name="q"], #suite-main input[placeholder]');
  const btn = [...document.querySelectorAll("#suite-main button")].map((b) => b.textContent.trim()).find((x) => x);
  return { placeholder: inp?.getAttribute("placeholder") ?? "NO-INPUT", buttons: [...document.querySelectorAll("#suite-main button")].map((b) => b.textContent.trim()).filter(Boolean).slice(0, 8) };
});
step("help bn: search placeholder + button Bangla", /[\u0980-\u09FF]/.test(helpSearch.placeholder) && helpSearch.buttons.some((b) => b.includes("খুঁজুন")), JSON.stringify(helpSearch));
await shot(page, "help-home-bn");
// one article
const artLink = await page.$('#suite-main a[href*="article"], #suite-main a[href*="qid"]');
if (artLink) {
  await artLink.click(); await sleep(3000);
  const artCrumb = await page.evaluate(() => document.querySelector("nav.help-crumb")?.innerText ?? "NO-CRUMB");
  step("help article bn: breadcrumb Bangla", artCrumb.includes("সহায়তা কেন্দ্র") && !artCrumb.includes("Help Center"), `crumb=${artCrumb.replace(/\n/g, " | ")}`);
  await shot(page, "help-article-bn");
} else step("help article bn: breadcrumb Bangla", false, "no article link on help home");
// Eva section
await page.goto(LOCAL + "/commerce.html?view=help&section=eva", { waitUntil: "domcontentloaded" }); await sleep(3500);
t = await mainText();
step("help Eva bn: chrome renders with Bangla", bnCount(t) > 10, t.slice(0, 200).replace(/\n/g, " | "));
await shot(page, "help-eva-bn");

// ---------- 11. COUPON CENTER (bn) ----------
await page.goto(LOCAL + "/?view=coupons", { waitUntil: "domcontentloaded" }); await sleep(3500);
t = await page.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? document.body.innerText));
check("coupon center bn: audit strings translated", t, {
  absent: ["Platform coupons", "Store coupons", "Valid until", "Coupons are copy-code tiles"],
  present: ["প্ল্যাটফর্ম কুপন", "স্টোর কুপন", "পর্যন্ত বৈধ", "কুপনগুলো কপি-কোড টাইল"],
  bnMin: 20,
});
await shot(page, "coupon-center-bn");

// ---------- 12. FOOTERS (bn) ----------
// home footer
await page.goto(LOCAL + "/", { waitUntil: "domcontentloaded" }); await sleep(4000);
let ft = await page.evaluate(() => document.querySelector("footer")?.innerText ?? "NO-FOOTER");
check("home footer bn: leaf strings translated", ft, {
  absent: ["Help Center", "Get the Nook app", "Customer service", "Shopping with us", "Collaborate with us", "Stay connected", "Pay with", "Browse by Category", "Multi-Language Sites", "View more"],
  present: ["সহায়তা কেন্দ্র", "নুক অ্যাপটি নিন"],
  bnMin: 10,
});
await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await sleep(800);
await shot(page, "home-footer-bn");
// commerce footer
await page.goto(LOCAL + "/commerce.html?view=orders", { waitUntil: "domcontentloaded" }); await sleep(3500);
ft = await page.evaluate(() => document.querySelector("footer")?.innerText ?? "NO-FOOTER");
check("commerce footer bn: leaf strings translated", ft, {
  absent: ["Today's deals", "Sell on Nook", "Help center", "Get the Nook app", "Trending searches", "Customer service", "Shopping with us", "Collaborate with us", "Stay connected", "Pay with", "No live payment is collected."],
  present: ["আজকের অফার", "নুকে বিক্রি করুন", "সহায়তা কেন্দ্র", "নুক অ্যাপটি নিন", "জনপ্রিয় খোঁজ"],
  bnMin: 10,
});
await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await sleep(800);
await shot(page, "commerce-footer-bn");

// ---------- 13. CLEANUP via real API/UI ----------
// cancel the order via UI (order detail), then delete the buyer account.
await page.goto(LOCAL + "/commerce.html?view=orders", { waitUntil: "domcontentloaded" }); await sleep(3000);
const ol2 = await page.$('#suite-main a[href*="view=order&id"]');
let cancelled = "no-order-link";
if (ol2) {
  await ol2.click(); await sleep(3000);
  const cancelBtn = await page.$('button:has-text("অর্ডার বাতিল করুন"), button:has-text("Cancel order"), [data-do="cancel-order"]');
  if (cancelBtn) {
    await cancelBtn.click(); await sleep(1500);
    const cf = await page.$('dialog[open] button:has-text("Confirm"), dialog[open] button.solid');
    if (cf) { await cf.click(); await sleep(2500); }
    await sleep(1500);
    const det2 = await page.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 600).replace(/\n/g, " | "));
    cancelled = /বাতিল|cancel/i.test(det2) ? "cancelled" : "unclear: " + det2;
  } else cancelled = "no-cancel-button";
}
step("cleanup: test order cancelled", cancelled === "cancelled", cancelled);
const del = await page.evaluate(async (pw) => {
  const tok = Object.entries(localStorage).find(([k]) => /token/i.test(k))?.[1];
  if (!tok) return "no token";
  const r = await fetch("/api/v1/auth/account", { method: "DELETE", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ password: pw }) });
  return r.status + " " + (await r.text()).slice(0, 300);
}, PW);
step("cleanup: test buyer account deleted via API", /^20/.test(del) || /deleted/i.test(del), del);
const meAfter = await page.evaluate(async () => { const tok = Object.entries(localStorage).find(([k]) => /token/i.test(k))?.[1]; if (!tok) return "no token stored (signed out)"; const r = await fetch("/api/v1/auth/me", { headers: { Authorization: "Bearer " + tok } }); return r.status + " " + (await r.text()).slice(0, 200); });
console.log("ME-AFTER-DELETE:", meAfter);
out.meAfterDelete = meAfter;

await browser.close();
fs.writeFileSync(`${DIR}/s1-verify.json`, JSON.stringify(out, null, 2));
const fails = out.steps.filter((s) => !s.ok);
console.log(`STEPS: ${out.steps.length - fails.length}/${out.steps.length} pass. FAILS:`, JSON.stringify(fails.map((f) => f.name)));
console.log("consoleErrors:", JSON.stringify(out.consoleErrors.slice(0, 10)));
console.log("pageErrors:", JSON.stringify(out.pageErrors.slice(0, 10)));
console.log("failedReqs:", JSON.stringify(out.failed.slice(0, 10)));
