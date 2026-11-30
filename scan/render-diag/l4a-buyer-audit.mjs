// L4-A buyer-side audit probe (AUDIT ONLY — no fixes).
// Renders real pages in Chromium against local http://127.0.0.1:3000,
// drives the real buyer flow with a fresh test account via the real API.
import { chromium } from "playwright-core";
import fs from "node:fs";

const BASE = "http://127.0.0.1:3000";
const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const OUT = {};
const failedReqs = [];
const pageErrors = [];
const consoleErrors = [];

const stamp = Date.now().toString(36);
const EMAIL = `l4a-audit-${stamp}@example.com`;
const PASS = "AuditPass9!x";

// --- 1. Register a fresh buyer via the real API (through the :3000 proxy) ---
const regRes = await fetch(`${BASE}/api/v1/auth/register`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: EMAIL, password: PASS, name: "L4A Buyer" }),
});
const regJson = await regRes.json().catch(() => ({}));
console.log("REGISTER", regRes.status, JSON.stringify(regJson).slice(0, 300));
const token = regJson?.data?.token ?? regJson?.token;
if (!token) { console.log("FATAL: no token from register"); process.exit(1); }

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => pageErrors.push(String(e).split("\n")[0].slice(0, 200)));
page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text().slice(0, 200)); });
page.on("response", (r) => { if (r.status() >= 400) failedReqs.push(`${r.status()} ${r.url().slice(0, 160)}`); });

// seed token before any navigation
await page.addInitScript((t) => localStorage.setItem("nook-token", t), token);

async function scrollThrough() {
  await page.evaluate(async () => {
    for (let y = 0; y <= document.body.scrollHeight; y += 700) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 120)); }
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(2500);
}

async function snap(slug, extra = {}) {
  await scrollThrough();
  const s = await page.evaluate(() => {
    const imgs = [...document.querySelectorAll("img")].map((i) => ({
      src: (i.getAttribute("src") || "").slice(0, 140),
      broken: !i.complete || i.naturalWidth === 0,
      alt: (i.alt || "").slice(0, 40),
    }));
    const main = document.querySelector("#suite-main") || document.querySelector("main") || document.body;
    return {
      url: location.href,
      title: document.title,
      h1: document.querySelector("h1")?.textContent?.trim() ?? "NO-H1",
      h2s: [...document.querySelectorAll("h2")].map((h) => h.textContent.trim().slice(0, 60)),
      bodyText: (main.innerText || "").replace(/\s+/g, " ").slice(0, 1800),
      imgTotal: imgs.length,
      brokenImgs: imgs.filter((i) => i.broken),
      links404: [],
    };
  });
  const shot = `${DIR}/l4a-${slug}-1280.png`;
  await page.screenshot({ path: shot, fullPage: false });
  OUT[slug] = { ...s, shot: `l4a-${slug}-1280.png`, ...extra };
  console.log(`--- ${slug}: h1=${JSON.stringify(s.h1)} imgs=${s.imgTotal} broken=${s.brokenImgs.length}`);
  if (s.brokenImgs.length) console.log("    BROKEN: " + JSON.stringify(s.brokenImgs.slice(0, 8)));
  return s;
}

async function go(url) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(2500);
}

// ---------- HOME ----------
await go(`${BASE}/`);
let home = await snap("home");
OUT.home_extra = await page.evaluate(() => ({
  productCards: document.querySelectorAll(".product-card, [data-product-id], .hero-product-tile").length,
  searchInput: !!document.querySelector('input[type="search"], input[name="q"], input[placeholder*="earch" i]'),
  deptTiles: [...document.querySelectorAll("a")].filter((a) => /department/i.test(a.href)).length,
  superbuyerText: (document.body.innerText.match(/Super ?Buyer[^\n]{0,120}/gi) || []).slice(0, 3),
  moreToLove: /More to love/i.test(document.body.innerText),
}));

// ---------- SEARCH ----------
const searchBox = await page.$('input[type="search"], header input, input[placeholder*="earch" i]');
if (searchBox) {
  await searchBox.fill("headphones");
  await searchBox.press("Enter");
  await page.waitForTimeout(2500);
  await snap("search-headphones");
  OUT.search_extra = await page.evaluate(() => ({
    url: location.href,
    resultCards: document.querySelectorAll(".product-card, [data-product-id]").length,
    filterText: (document.body.innerText.match(/filter|sort|price|rating/gi) || []).length,
    sortSelect: !!document.querySelector("select"),
  }));
} else { OUT.search_extra = { error: "no search input found on home" }; }

// ---------- PDP (first real product from API) ----------
const plist = await (await fetch(`${BASE}/api/v1/products?limit=5`)).json();
const prod = plist.items?.[0];
console.log("PDP product:", prod?.id, prod?.name, "img:", prod?.image_path);
await go(`${BASE}/commerce.html?view=product&id=${prod.id}`);
let pdp = await snap("pdp");
OUT.pdp_extra = await page.evaluate(() => {
  const t = document.body.innerText;
  return {
    hasPrice: /৳/.test(t),
    hasCoupon: /coupon/i.test(t),
    hasQA: /Q\s*&\s*A|question/i.test(t),
    hasReviews: /review/i.test(t),
    hasGallery: document.querySelectorAll("img").length,
    addBtn: !!document.querySelector('[data-do*="cart" i]') || [...document.querySelectorAll("button")].some((b) => /add to cart/i.test(b.textContent)),
    bodyHas: { soldBy: /sold by/i.test(t), stock: /stock|in stock|only \d+ left/i.test(t) },
  };
});

// "More to love" rail images: collect all img URLs on PDP and check status
const pdpImgs = await page.evaluate(() => [...new Set([...document.querySelectorAll("img")].map((i) => i.getAttribute("src") || ""))].filter(Boolean));
const imgStatus = [];
for (const src of pdpImgs) {
  const abs = src.startsWith("http") ? src : BASE + src;
  try {
    const r = await fetch(abs, { method: "GET" });
    imgStatus.push({ src: src.slice(0, 120), status: r.status });
  } catch (e) { imgStatus.push({ src: src.slice(0, 120), status: "FETCH-ERR " + String(e).slice(0, 60) }); }
}
OUT.pdp_img_status = imgStatus;
console.log("PDP img statuses:", JSON.stringify(imgStatus.filter((i) => i.status !== 200)));

// ---------- ADD TO CART ----------
const addBtn = await page.$('[data-do="add-to-cart"], [data-do*="add-to-cart" i]');
console.log("add-to-cart button present:", !!addBtn);
if (addBtn) {
  await addBtn.click();
  await page.waitForTimeout(2000);
  OUT.cart_add = await page.evaluate(() => ({
    bodyHasAdded: /added to cart|in your cart/i.test(document.body.innerText),
    cartCount: document.querySelector(".cart-count, [data-cart-count]")?.textContent ?? null,
    dialog: document.querySelector("dialog[open]")?.innerText?.slice(0, 200) ?? null,
  }));
  console.log("CART ADD:", JSON.stringify(OUT.cart_add));
}

// ---------- CART ----------
await go(`${BASE}/commerce.html?view=cart`);
await snap("cart");
OUT.cart_extra = await page.evaluate(() => {
  const t = document.body.innerText;
  return {
    hasItems: /Loop2|৳/.test(t),
    qtyInput: !!document.querySelector('input[type="number"], [data-do*="qty" i]'),
    checkoutLink: !!document.querySelector('a[href*="checkout"], [data-do*="checkout" i]'),
  };
});

// qty clamp: try to raise qty far beyond stock via the + button repeatedly / input
const qtyPlus = await page.$('[data-do="cart-qty-plus"], [data-do*="qty-plus" i], [data-do="qty-inc"]');
if (qtyPlus) {
  for (let i = 0; i < 12; i++) { await qtyPlus.click().catch(() => {}); await page.waitForTimeout(150); }
  await page.waitForTimeout(1200);
  OUT.qty_clamp = await page.evaluate(() => ({
    text: (document.body.innerText.match(/(only|maximum|limit|stock|available)[^\n]{0,120}/gi) || []).slice(0, 4),
    qtyShown: document.querySelector('input[type="number"]')?.value ?? null,
  }));
  console.log("QTY CLAMP:", JSON.stringify(OUT.qty_clamp));
} else { OUT.qty_clamp = { note: "no qty-plus button found; selector check needed" }; }

// ---------- CHECKOUT ----------
await go(`${BASE}/commerce.html?view=checkout`);
await snap("checkout");
OUT.checkout_extra = await page.evaluate(() => {
  const t = document.body.innerText;
  return {
    hasAddress: /address/i.test(t),
    hasShipping: /shipping|delivery/i.test(t),
    hasCoins: /coin/i.test(t),
    hasCoupon: /coupon/i.test(t),
    hasPayment: /payment|pay/i.test(t),
    placeOrderBtn: !!document.querySelector('[data-do*="place-order" i]') || [...document.querySelectorAll("button")].some((b) => /place order/i.test(b.textContent)),
  };
});

await browser.close();
fs.writeFileSync(`${DIR}/l4a-buyer-audit-part1.json`, JSON.stringify({ OUT, failedReqs: [...new Set(failedReqs)], pageErrors, consoleErrors: [...new Set(consoleErrors)] }, null, 1));
console.log("PART1 DONE. failedReqs:", [...new Set(failedReqs)].slice(0, 20));
console.log("pageErrors:", pageErrors.slice(0, 10));
console.log("consoleErrors:", [...new Set(consoleErrors)].slice(0, 10));
