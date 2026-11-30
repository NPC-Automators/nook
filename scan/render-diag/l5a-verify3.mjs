// L5-A part 3: resolve 3 ambiguous FAILs from part 2 (probe errors suspected).
// 1) R3 cap: correct cart-API shape + immediate cap-notice capture (fresh buyer).
// 2) Storefront: correct URL ?view=store&id=demo-store; coupon Collect.
// 3) Coupon wallet: correct endpoint GET /api/v1/coupons.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const stamp = Date.now().toString(36);
const log = [];
const errs = [];
const step = (name, ok, detail = "") => { log.push({ step: name, ok, detail: String(detail).slice(0, 600) }); console.log(`${ok ? "PASS" : "FAIL"} ${name} ${String(detail).slice(0, 200)}`); };
async function api(path, { method = "GET", body, token } = {}) {
  const r = await fetch(`${API}${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}
async function login(email, pw) {
  const r = await api("/api/v1/auth/login", { method: "POST", body: { email, password: pw } });
  if (r.status !== 200) throw new Error(`login ${r.status} ${r.text.slice(0, 150)}`);
  return r.json.data.token;
}
async function register(email, pw, name) {
  const r = await api("/api/v1/auth/register", { method: "POST", body: { email, password: pw, name } });
  if (r.status !== 201 && r.status !== 200) throw new Error(`register ${r.status} ${r.text.slice(0, 150)}`);
  return r.json.data.token;
}
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const newCtx = async (tok, opts = {}) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["clipboard-read", "clipboard-write"], ...opts });
  if (tok) await ctx.addInitScript((t) => { localStorage.setItem("nook-token", t); }, tok);
  return ctx;
};
const WALLET = "651a2d87-b7fc-4ba9-b8a1-149918c9f05e";
const tokA = await login("l5a-a-mx2h8p9l@nook.demo", "L5aBuyer-2026!");
const tokB = await login("l5a-b2-mx2har2l@nook.demo", "L5aBuyer-2026!");

// 1a) Buyer B cart API shape (qty check for part-2 run)
{
  const r = await api("/api/v1/cart", { token: tokB });
  fs.writeFileSync(`${OUT}/l5a-cart-api.json`, JSON.stringify(r.json, null, 2));
  const j = JSON.stringify(r.json);
  const walletHit = j.includes(WALLET);
  step("R3 (recheck) buyer B cart API contains wallet line", walletHit, `status=${r.status} keys=${Object.keys(r.json ?? {}).join(",")} snippet=${j.slice(0, 300)}`);
}

// 1b) Fresh buyer C: rapid + clicks, capture notice immediately + after settle
const tokC = await register(`l5a-c-${stamp}@nook.demo`, "L5aBuyer-2026!", "L5C Buyer");
{
  await api("/api/v1/cart", { method: "POST", body: { product_id: WALLET, qty: 1 }, token: tokC });
  const ctx = await newCtx(tokC);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("cap: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/commerce.html?view=cart`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  for (let i = 0; i < 8; i++) { await page.click(`[data-do="cart-inc"]`).catch(() => {}); }
  await page.waitForTimeout(600);
  const immediate = await page.evaluate(() => document.body.innerText);
  const noticeNow = /Only \d+ in stock|most available|reduced from/i.test(immediate);
  step("R3 cap notice visible immediately after rapid clicks", noticeNow, immediate.match(/Only \d+ in stock[^\n]*|most available[^\n]*|reduced from[^\n]*/i)?.[0] ?? immediate.slice(0, 300).replace(/\n/g, " | "));
  await page.screenshot({ path: `${OUT}/l5a-cart-cap-notice.png` });
  await page.waitForTimeout(4000);
  const settled = await page.evaluate(() => document.querySelector("main")?.innerText ?? "");
  const qtyShown = (settled.match(/Qty[\s\S]{0,40}?(\d+)/) ?? [])[1];
  const r = await api("/api/v1/cart", { token: tokC });
  step("R3 (recheck) 8 rapid + clicks clamp at stock 3", JSON.stringify(r.json).includes('"qty":3') || qtyShown === "3", `rendered qty=${qtyShown} api=${JSON.stringify(r.json).slice(0, 300)}`);
  step("R3 cap notice still visible after settle (or toast shown earlier)", noticeNow || /Only \d+ in stock|most available/i.test(settled), settled.slice(0, 300).replace(/\n/g, " | "));
  await ctx.close();
}

// 2) Storefront with correct URL
{
  const ctx = await newCtx(tokA);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("storefront: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/commerce.html?view=store&id=demo-store`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4500);
  const sTxt = await page.evaluate(() => document.querySelector("main")?.innerText ?? "");
  step("FRESH storefront renders Demo Store (correct URL)", /Demo Store/.test(sTxt), sTxt.slice(0, 200).replace(/\n/g, " | "));
  const collectBtn = await page.$(`button:has-text("Collect"), [data-do*="coupon"], [data-do*="collect"]`);
  step("FRESH storefront shows a coupon Collect action", !!collectBtn, collectBtn ? "found" : sTxt.slice(0, 500).replace(/\n/g, " | "));
  if (collectBtn) {
    await collectBtn.click(); await page.waitForTimeout(2500);
    const afterTxt = await page.evaluate(() => document.body.innerText);
    step("FRESH storefront coupon Collect responds", /Collected|Claimed|already|in your wallet|Coupon collected/i.test(afterTxt), afterTxt.slice(0, 300).replace(/\n/g, " | "));
    await page.screenshot({ path: `${OUT}/l5a-storefront-coupon.png` });
  }
  // PDP coupon section (wallet PDP lists NOOKBF500/370) — is there a Collect there?
  await page.goto(`${B}/commerce.html?view=product&id=${WALLET}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const pTxt = await page.evaluate(() => document.body.innerText);
  const pdpCollect = await page.$(`button:has-text("Collect"), [data-do*="coupon"]`);
  step("FRESH PDP shows product coupons (NOOKBF500)", /NOOKBF500/.test(pTxt), pTxt.match(/NOOKBF500[^\n]*/)?.[0] ?? "");
  step("FRESH PDP has coupon Collect action", !!pdpCollect, pdpCollect ? "found" : "");
  await ctx.close();
}

// 3) Coupon wallet via correct endpoint
{
  const r = await api("/api/v1/coupons", { token: tokA });
  const j = JSON.stringify(r.json ?? {});
  step("FRESH coupon wallet API (GET /api/v1/coupons) readable", r.status === 200, `status=${r.status} ${j.slice(0, 300)}`);
  step("FRESH wallet lists NOOKBF500 (redeemed at checkout)", /NOOKBF500/.test(j), j.slice(0, 300));
  fs.writeFileSync(`${OUT}/l5a-coupons-api.json`, JSON.stringify(r.json, null, 2));
}
const failed = log.filter((l) => !l.ok);
fs.writeFileSync(`${OUT}/l5a-verify3.json`, JSON.stringify({ steps: log, pageErrors: errs }, null, 2));
console.log(`\n${log.length - failed.length}/${log.length} steps passed; page errors: ${errs.length}`);
if (errs.length) console.log("PAGE ERRORS:", errs.join(" || "));
await browser.close();
process.exit(failed.length ? 1 : 0);
