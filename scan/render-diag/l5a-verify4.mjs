// L5-A part 4 (final): fresh-buyer PDP coupon strip + storefront coupon presence.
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
const tokD = (await api("/api/v1/auth/register", { method: "POST", body: { email: `l5a-d-${stamp}@nook.demo`, password: "L5aBuyer-2026!", name: "L5D Buyer" } })).json.data.token;
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["clipboard-read", "clipboard-write"] });
await ctx.addInitScript((t) => { localStorage.setItem("nook-token", t); }, tokD);
const page = await ctx.newPage();
page.on("pageerror", (e) => errs.push("pdp-coupon: " + String(e).split("\n")[0].slice(0, 160)));
await page.goto(`${B}/commerce.html?view=product&id=${WALLET}`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6000);
const pTxt = await page.evaluate(() => document.body.innerText);
const strip = await page.$(`.coupon-strip`);
step("FRESH PDP (never redeemed) shows coupon strip", !!strip, strip ? (await strip.innerText()).slice(0, 120) : pTxt.slice(0, 300).replace(/\n/g, " | "));
step("FRESH PDP coupon strip names NOOKBF500/370", /NOOKBF500|NOOKBF370/.test(pTxt), (pTxt.match(/NOOKBF\d+[^\n]*/g) ?? []).join(" | "));
if (strip) {
  await strip.click(); await page.waitForTimeout(2500);
  const after = await page.evaluate(() => document.body.innerText);
  let clip = "";
  try { clip = await page.evaluate(() => navigator.clipboard.readText()); } catch {}
  step("FRESH PDP coupon strip click copies code / shows collect feedback", /NOOKBF500|NOOKBF370|copied|Coupon/i.test(after), `clipboard=${clip} | ` + after.slice(0, 250).replace(/\n/g, " | "));
  await page.screenshot({ path: `${OUT}/l5a-pdp-coupon.png` });
}
// Storefront: any coupon mention at all?
await page.goto(`${B}/commerce.html?view=store&id=demo-store`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4500);
const sTxt = await page.evaluate(() => document.querySelector("main")?.innerText ?? "");
step("FRESH storefront has NO coupon section/action (confirm absence)", !/Coupon|Collect/i.test(sTxt), `coupon-mentions=${(sTxt.match(/Coupon|Collect/gi) ?? []).length} | ` + sTxt.slice(0, 250).replace(/\n/g, " | "));
await page.screenshot({ path: `${OUT}/l5a-storefront-1280.png` });
const failed = log.filter((l) => !l.ok);
fs.writeFileSync(`${OUT}/l5a-verify4.json`, JSON.stringify({ steps: log, pageErrors: errs }, null, 2));
console.log(`\n${log.length - failed.length}/${log.length} passed; page errors: ${errs.length}`);
await browser.close();
process.exit(failed.length ? 1 : 0);
