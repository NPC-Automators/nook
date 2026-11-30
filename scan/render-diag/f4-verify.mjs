// Loop 4 F4 verification (real Chromium, local http://127.0.0.1:3000):
// 1. Wishlist share link — owner copies link, logged-out visitor sees
//    items only (no edit buttons, no account info).
// 2. "Under ৳500" bargain rail — renders on home, every price < 500,
//    click opens the PDP.
// 3. Coins for reviews — fresh buyer (real order flow: cart -> checkout
//    -> seller delivers) submits a review in the browser (+5 toast),
//    a second review via API (+5 again), editing the first review pays
//    nothing more; Coins tab shows "Review bonus" + the earn rule.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const log = [];
const errs = [];
const step = (name, ok, detail = "") => { log.push({ step: name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`); };

async function api(path, { method = "GET", body, token } = {}) {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}
async function login(email, pw) {
  const r = await api("/api/v1/auth/login", { method: "POST", body: { email, password: pw } });
  if (r.status !== 200) throw new Error(`login ${email} -> ${r.status} ${r.text.slice(0, 200)}`);
  return r.json.data.token;
}
async function registerOrLogin(email, pw, name) {
  const r = await api("/api/v1/auth/register", { method: "POST", body: { email, password: pw, name } });
  if (r.status === 201 || r.status === 200) return r.json.data.token;
  return login(email, pw);
}

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const newCtx = async (tok, opts = {}) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["clipboard-read", "clipboard-write"], ...opts });
  if (tok) await ctx.addInitScript((t) => { localStorage.setItem("nook-token", t); }, tok);
  return ctx;
};

const BUYER_EMAIL = `f4-buyer-${Date.now()}@nook.demo`;
const BUYER_PW = "F4Buyer-2026!";
let buyerTok, buyerId, prodA, prodB, orderId;

// ---- Setup: buyer + 2 demo-store products + wishlist + delivered order ----
{
  buyerTok = await registerOrLogin(BUYER_EMAIL, BUYER_PW, "F4 Buyer");
  const me = await api("/api/v1/auth/me", { token: buyerTok });
  buyerId = me.json.data.id;
  step("buyer registered/logged in", !!buyerId, `id=${buyerId}`);
  const prods = await api("/api/v1/products?store=demo-store&per_page=5&in_stock=true&sort=orders", { token: buyerTok });
  const items = prods.json.items ?? [];
  [prodA, prodB] = items.slice(0, 2);
  step("two demo-store products picked", !!(prodA && prodB), `${prodA?.name ?? "?"} / ${prodB?.name ?? "?"}`);
  for (const p of [prodA, prodB]) {
    const r = await api("/api/v1/wishlist", { method: "POST", body: { product_id: p.id }, token: buyerTok });
    step(`wishlist add ${p.name.slice(0, 30)}`, r.status === 201 || r.status === 409, `status=${r.status}`);
  }
  // Address + cart + checkout (real order flow, no coupon).
  const addr = await api("/api/v1/addresses", { method: "POST", body: { label: "Home", recipient: "F4 Buyer", phone: "01712345678", address_line: "1 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205", is_default: true }, token: buyerTok });
  step("address created", addr.status === 201, `status=${addr.status} ${addr.text.slice(0, 120)}`);
  const addrId = addr.json?.data?.id ?? (Array.isArray(addr.json?.data) ? addr.json.data[0]?.id : null);
  for (const p of [prodA, prodB]) {
    const r = await api("/api/v1/cart", { method: "POST", body: { product_id: p.id, qty: 1 }, token: buyerTok });
    step(`cart add ${p.name.slice(0, 30)}`, r.status === 200 || r.status === 201, `status=${r.status}`);
  }
  const co = await api("/api/v1/checkout", { method: "POST", body: { address_id: addrId, phone: "01712345678", city: "Dhaka", payment_method: "cod" }, token: buyerTok });
  step("checkout placed", co.status === 200 || co.status === 201, `status=${co.status} ${co.text.slice(0, 160)}`);
  orderId = co.json?.data?.orders?.[0]?.id;
  step("order id captured", !!orderId, `order=${orderId}`);
  // Seller delivers: placed -> confirmed -> shipped -> delivered.
  const sellerTok = await login("demo-seller@nook.demo", "Demo-Seller-2026!");
  for (const st of ["confirmed", "shipped", "delivered"]) {
    const r = await api(`/api/v1/seller/orders/${orderId}/status`, { method: "PATCH", body: { status: st }, token: sellerTok });
    step(`seller marks ${st}`, r.status === 200, `status=${r.status} ${r.text.slice(0, 120)}`);
  }
  const coins0 = await api("/api/v1/coins", { token: buyerTok });
  step("coins balance readable before reviews", coins0.status === 200, `balance=${coins0.json?.data?.balance}`);
}

// ---- 2. Bargain rail (logged out, home) ----
let bargainHref = null;
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("home: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(6000);
  const rail = await page.evaluate(() => {
    const el = document.querySelector("#bargain-rail");
    if (!el) return null;
    const cards = [...el.querySelectorAll(".rail-card")].map((c) => ({
      name: c.querySelector("h3")?.innerText ?? "",
      priceText: c.querySelector(".rail-price .money")?.innerText ?? "",
      href: c.querySelector("a")?.getAttribute("href") ?? "",
    }));
    return { heading: el.innerText.slice(0, 200), cards };
  });
  step("bargain rail present on home", !!rail && rail.cards.length > 0, rail ? `${rail.cards.length} cards` : "no #bargain-rail");
  const bad = (rail?.cards ?? []).filter((c) => {
    const n = Number((c.priceText.replace(/[^\d.]/g, "") || "0"));
    return !(n > 0 && n < 500);
  });
  step("every bargain price < ৳500", !!rail && bad.length === 0, rail ? `prices: ${rail.cards.map((c) => c.priceText).join(", ")}` : "");
  step("rail heading says Under ৳500", !!rail && rail.heading.includes("Under ৳500"), (rail?.heading ?? "").split("\n").slice(0, 3).join(" | "));
  await page.screenshot({ path: `${OUT}/f4-bargain-1280.png` });
  if (rail?.cards?.length) {
    bargainHref = rail.cards[0].href;
    // Rail cards open the PDP in a new tab (same as the other deal
    // rails) — wait for the popup page, not a same-tab navigation.
    const [popup] = await Promise.all([
      ctx.waitForEvent("page"),
      page.click("#bargain-rail .rail-card a"),
    ]);
    await popup.waitForTimeout(4000);
    const url = popup.url();
    step("bargain card click opens PDP", url.includes("view=product"), url);
    await popup.screenshot({ path: `${OUT}/f4-bargain-pdp.png` });
  }
  await ctx.close();
}

// ---- 1. Wishlist share (owner copies link, logged-out visitor opens it) ----
let shareLink = null;
{
  const ctx = await newCtx(buyerTok);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("wishlist-owner: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/commerce.html?view=account&tab=saved`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const btn = await page.$(`[data-do="share-wishlist"]`);
  step("Share wishlist button on Wishlist tab", !!btn);
  if (btn) {
    await btn.click();
    await page.waitForTimeout(1200);
    try { shareLink = await page.evaluate(() => navigator.clipboard.readText()); } catch { shareLink = ""; }
    if (!shareLink) {
      shareLink = await page.evaluate(() => document.querySelector('#suite-dialog input[aria-label="Wishlist URL"]')?.value ?? "");
    }
    step("share link copied", !!shareLink && shareLink.includes("/commerce.html?view=wishlist&user="), shareLink || "(empty)");
    await page.screenshot({ path: `${OUT}/f4-wishlist-tab.png` });
  }
  await ctx.close();
}
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("shared-loggedout: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(shareLink, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const body = await page.evaluate(() => document.querySelector("main")?.innerText ?? "");
  const hasA = body.includes(prodA.name), hasB = body.includes(prodB.name);
  step("shared view (logged out) shows both items", hasA && hasB, `A=${hasA} B=${hasB}`);
  step("shared view has no Remove buttons", !/Remove/.test(body), body.slice(0, 200).replace(/\n/g, " | "));
  step("shared view has no Add to cart buttons", !/Add to cart/.test(body), "");
  step("shared view exposes no owner email/name", !body.includes("f4-buyer@nook.demo") && !body.includes("F4 Buyer"), "");
  step("shared view says read-only", /Read-only/i.test(body), "");
  await page.screenshot({ path: `${OUT}/f4-shared-loggedout.png` });
  // PDP link from the shared view works.
  await page.click(".suite-grid .mini-card a");
  await page.waitForTimeout(3000);
  step("shared item click opens PDP", page.url().includes("view=product"), page.url());
  await ctx.close();
  // Unknown-user share link -> honest empty state, not a crash.
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const p2 = await ctx2.newPage();
  await p2.goto(`${B}/commerce.html?view=wishlist&user=00000000-0000-0000-0000-000000000000`, { waitUntil: "domcontentloaded" });
  await p2.waitForTimeout(3000);
  const t2 = await p2.evaluate(() => document.querySelector("main")?.innerText ?? "");
  step("unknown-user share link shows honest unavailable state", /isn't available|not available/i.test(t2), t2.slice(0, 120).replace(/\n/g, " | "));
  await ctx2.close();
}

// ---- 3. Coins for reviews (browser submit #1, API #2, edit #1) ----
const reviewLedger = async () => {
  const r = await api("/api/v1/coins/ledger?limit=100&page=1", { token: buyerTok });
  return (r.json?.items ?? []).filter((e) => e.reason === "review");
};
{
  // Browser: submit review for prodA on its PDP.
  const ctx = await newCtx(buyerTok);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("review-browser: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/commerce.html?view=product&id=${prodA.id}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  // Eligibility ("Write a review" enabled) is checked when the Reviews
  // tab opens — open it first, then wait for the orders check.
  const tabBtn = await page.$(`[data-do="product-tab"][data-value="reviews"]`);
  step("Reviews tab button present on PDP", !!tabBtn);
  if (tabBtn) {
    await tabBtn.click();
    await page.waitForTimeout(5000);
  }
  const writeBtn = await page.$(`[data-do="review"]`);
  step("Write a review button present (delivered order)", !!writeBtn);
  if (writeBtn) {
    await writeBtn.click();
    await page.waitForTimeout(1200);
    await page.fill('#suite-dialog form[data-form="review"] textarea[name="copy"]', "F4 test review — arrived as described, good value.");
    await page.fill('#suite-dialog form[data-form="review"] input[name="title"]', "F4 review");
    await page.click('#suite-dialog form[data-form="review"] button.solid');
    await page.waitForTimeout(3000);
    const toast = await page.evaluate(() => document.body.innerText);
    step("review submit toast mentions +5 coins", toast.includes("+5 coins"), toast.slice(0, 300).replace(/\n/g, " | "));
    await page.screenshot({ path: `${OUT}/f4-review-toast.png` });
  }
  await ctx.close();
  const after1 = await reviewLedger();
  step("ledger shows exactly 1 review grant (+5) after first review", after1.length === 1 && after1[0].delta === 5, JSON.stringify(after1));
  // API: second review on prodB awards again.
  const r2 = await api(`/api/v1/products/${prodB.id}/reviews`, { method: "POST", body: { rating: 4, title: "F4 second", body: "F4 test review two — fine for the price." }, token: buyerTok });
  step("second review posted (API)", r2.status === 201, `status=${r2.status} ${r2.text.slice(0, 120)}`);
  const review2Id = r2.json?.data?.id;
  const after2 = await reviewLedger();
  step("ledger shows 2 review grants after second review", after2.length === 2 && after2.every((e) => e.delta === 5), JSON.stringify(after2.map((e) => e.delta)));
  // Edit the first review -> no third grant.
  const mine = await api(`/api/v1/products/${prodA.id}/reviews`, { token: buyerTok });
  const review1Id = (mine.json?.items ?? []).find((r) => r.user_id === buyerId)?.id;
  const edit = await api(`/api/v1/reviews/${review1Id}`, { method: "PATCH", body: { body: "F4 test review — edited wording, still good." }, token: buyerTok });
  step("editing first review succeeds", edit.status === 200, `status=${edit.status}`);
  const afterEdit = await reviewLedger();
  step("edit pays nothing more (still 2 review grants)", afterEdit.length === 2, JSON.stringify(afterEdit.map((e) => e.delta)));
  // Coins tab renders the rule + the Review bonus entries.
  const ctx2 = await newCtx(buyerTok);
  const p2 = await ctx2.newPage();
  p2.on("pageerror", (e) => errs.push("coins-tab: " + String(e).split("\n")[0].slice(0, 160)));
  await p2.goto(`${B}/commerce.html?view=account&tab=coins`, { waitUntil: "domcontentloaded" });
  await p2.waitForTimeout(4000);
  const coinsTxt = await p2.evaluate(() => document.querySelector("main")?.innerText ?? "");
  step("Coins tab lists Review earn rule (+5, once per review)", /Review — \+5 coins when you post a review \(once per review/.test(coinsTxt), "");
  step("Coins tab shows Review bonus ledger entries", (coinsTxt.match(/Review bonus/g) ?? []).length >= 2, `count=${(coinsTxt.match(/Review bonus/g) ?? []).length}`);
  await p2.screenshot({ path: `${OUT}/f4-coins-tab.png` });
  await ctx2.close();
}

const failed = log.filter((l) => !l.ok);
fs.writeFileSync(`${OUT}/f4-verify.json`, JSON.stringify({ steps: log, pageErrors: errs, prodA: prodA?.id, prodB: prodB?.id, orderId, shareLink }, null, 2));
console.log(`\n${log.length - failed.length}/${log.length} steps passed; page errors: ${errs.length}`);
if (errs.length) console.log("PAGE ERRORS:", errs.join(" || "));
await browser.close();
process.exit(failed.length ? 1 : 0);
