// L5-A part 5 (final): storefront coupon Collect, end to end, via the real
// seller flow. Creates ONE test store coupon (demo seller, L5ATEST10),
// collects it as a fresh buyer in the browser, then hard-deletes it.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const stamp = Date.now().toString(36);
const log = [];
const errs = [];
const step = (name, ok, detail = "") => { log.push({ step: name, ok, detail: String(detail).slice(0, 600) }); console.log(`${ok ? "PASS" : "FAIL"} ${name} ${String(detail).slice(0, 220)}`); };
async function api(path, { method = "GET", body, token } = {}) {
  const r = await fetch(`${API}${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const WALLET = "651a2d87-b7fc-4ba9-b8a1-149918c9f05e";
const CODE = "L5ATEST10";
let couponId = null;
const sellerTok = (await api("/api/v1/auth/login", { method: "POST", body: { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" } })).json.data.token;
{
  const r = await api("/api/v1/seller/coupons", { method: "POST", body: { code: CODE, kind: "percent", percent: 10, off: 0, min_spend: 0, max_discount: 0, expires_at: "2026-12-31 23:59:59", scope: "store" }, token: sellerTok });
  couponId = r.json?.data?.id ?? r.json?.id ?? null;
  step("test store coupon created via real seller API", r.status === 201 || r.status === 200, `status=${r.status} id=${couponId} ${r.text.slice(0, 150)}`);
}
const tokE = (await api("/api/v1/auth/register", { method: "POST", body: { email: `l5a-e-${stamp}@nook.demo`, password: "L5aBuyer-2026!", name: "L5E Buyer" } })).json.data.token;
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["clipboard-read", "clipboard-write"] });
await ctx.addInitScript((t) => { localStorage.setItem("nook-token", t); }, tokE);
const page = await ctx.newPage();
page.on("pageerror", (e) => errs.push("collect: " + String(e).split("\n")[0].slice(0, 160)));
// PDP first: does the store coupon surface on a demo-store product page?
await page.goto(`${B}/commerce.html?view=product&id=${WALLET}`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6000);
const pTxt = await page.evaluate(() => document.body.innerText);
step("FRESH PDP shows store coupon line for L5ATEST10", /L5ATEST10/.test(pTxt), (pTxt.match(/Store coupon[^\n]*/g) ?? []).join(" | ") || pTxt.slice(0, 200).replace(/\n/g, " | "));
await page.screenshot({ path: `${OUT}/l5a-pdp-store-coupon.png` });
// Storefront Collect.
await page.goto(`${B}/commerce.html?view=store&id=demo-store`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(5000);
const sTxt = await page.evaluate(() => document.querySelector("main")?.innerText ?? "");
step("FRESH storefront Discounts & coupons shows L5ATEST10", /L5ATEST10/.test(sTxt), sTxt.slice(0, 400).replace(/\n/g, " | "));
const collectBtn = await page.$(`[data-store-collect="${CODE}"]`);
step("FRESH storefront Collect button present for L5ATEST10", !!collectBtn);
if (collectBtn) {
  await collectBtn.click(); await page.waitForTimeout(3000);
  const after = await page.evaluate(() => document.body.innerText);
  step("FRESH Collect click confirms collected", /collected — it'?s in your wallet now|already in your wallet/i.test(after), after.match(/Coupon L5ATEST10[^\n]*/g)?.join(" | ") ?? after.slice(0, 250).replace(/\n/g, " | "));
  await page.screenshot({ path: `${OUT}/l5a-storefront-collected.png` });
  const wallet = await api("/api/v1/coupons", { token: tokE });
  step("FRESH wallet API lists collected L5ATEST10", JSON.stringify(wallet.json ?? {}).includes(CODE), `status=${wallet.status} ${JSON.stringify(wallet.json).slice(0, 300)}`);
}
await ctx.close();
// Cleanup: hard-delete the test coupon (never used).
if (couponId) {
  const r = await api(`/api/v1/seller/coupons/${couponId}`, { method: "DELETE", token: sellerTok });
  step("test coupon hard-deleted after probe", r.status === 200 || r.status === 204, `status=${r.status} ${r.text.slice(0, 120)}`);
}
const failed = log.filter((l) => !l.ok);
fs.writeFileSync(`${OUT}/l5a-verify5.json`, JSON.stringify({ steps: log, pageErrors: errs, couponId }, null, 2));
console.log(`\n${log.length - failed.length}/${log.length} passed; page errors: ${errs.length}`);
await browser.close();
process.exit(failed.length ? 1 : 0);
