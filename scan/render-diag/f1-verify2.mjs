// F1 follow-up render probe: buyer invoice (coupon code line) + seller
// products tab (all 7 taxonomy probe products visible).
import { chromium } from "playwright-core";
import fs from "node:fs";

const BASE = "http://127.0.0.1:3000";
const DIR = "/home/hatch/workspace/nook/scan/render-diag/";
const OUT = { started: new Date().toISOString() };

// Buyer login via real API.
const login = await (await fetch(`${BASE}/api/v1/auth/login`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: "f1-buyer1-mx2gwzlt@nook.test", password: "VerifyPass9!x" }),
})).json();
const token = login?.data?.token;
if (!token) throw new Error("buyer login failed: " + JSON.stringify(login).slice(0, 200));
console.log("buyer login ok");

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => (OUT.errors ??= []).push("PAGEERROR: " + String(e).split("\n")[0].slice(0, 200)));
await page.addInitScript((t) => localStorage.setItem("nook-token", t), token);

// Order detail -> click Invoice.
await page.goto(`${BASE}/commerce.html?view=order&id=06970d99-a11e-49a0-836c-84717e4e737f`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3000);
const invBtn = await page.$("[data-do='invoice-download'], button:has-text('Invoice')");
console.log("invoice button:", !!invBtn);
if (invBtn) { await invBtn.click(); await page.waitForTimeout(2500); }
const invText = await page.evaluate(() => document.body.innerText.replace(/\s+/g, " ").slice(0, 2500));
OUT.invoice_render = { hasCode: /NOOKBF500/.test(invText), has103: /103/.test(invText), hasOrderNo: /NK-20261129-0038/.test(invText), text: invText.slice(0, 1200) };
await page.screenshot({ path: `${DIR}f1-invoice-1280.png` });
console.log("INVOICE:", JSON.stringify({ hasCode: OUT.invoice_render.hasCode, has103: OUT.invoice_render.has103, hasOrderNo: OUT.invoice_render.hasOrderNo }));

// Seller: demo login, products tab full text.
const sctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const spage = await sctx.newPage();
spage.on("pageerror", (e) => (OUT.errors ??= []).push("SELLER PAGEERROR: " + String(e).split("\n")[0].slice(0, 200)));
await spage.goto(`${BASE}/commerce.html?view=seller`, { waitUntil: "domcontentloaded" });
await spage.waitForTimeout(2500);
await spage.$('[data-do="seller-demo-login"]').then((b) => b?.click());
await spage.waitForTimeout(4000);
await spage.goto(`${BASE}/commerce.html?view=seller&tab=products`, { waitUntil: "domcontentloaded" });
await spage.waitForTimeout(5000);
const full = await spage.evaluate(() => (document.querySelector("#suite-main") || document.body).innerText.replace(/\s+/g, " "));
OUT.seller_products = {
  probeCount: (full.match(/F1 Taxonomy Probe/g) || []).length,
  hasAllPairs: ["women-casual-and-day-dresses", "men-jeans", "phones-mobile-phones", "tech-headphones-and-earphones", "home-bedding-sets-and-components", "sports-running-and-walking-shoes", "motorcycles-covers-and-weather-protection"].every((s) => full.includes(s)),
  textLen: full.length,
};
await spage.screenshot({ path: `${DIR}f1-seller-products-1280.png` });
console.log("SELLER PRODUCTS:", JSON.stringify({ probeCount: OUT.seller_products.probeCount, hasAllPairs: OUT.seller_products.hasAllPairs, textLen: OUT.seller_products.textLen }));
// Also check the product detail page of one probe product renders.
await spage.goto(`${BASE}/commerce.html?view=seller&tab=products`, { waitUntil: "domcontentloaded" });
await spage.waitForTimeout(3000);

fs.writeFileSync(`${DIR}f1-verify2.json`, JSON.stringify(OUT, null, 2));
console.log("WROTE f1-verify2.json");
await browser.close();
