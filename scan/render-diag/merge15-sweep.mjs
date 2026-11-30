// Loop 15 merge verification — 12-page render sweep + demo login E2E + Loop 15 fix spot-checks.
// Run: node merge15-sweep.mjs (from ~/workspace/nook/scan/render-diag)
import { chromium } from "playwright-core";
import fs from "node:fs";

const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const LOCAL = "http://127.0.0.1:3000";
const out = { steps: [], pageErrors: [], consoleErrors: [], failedRequests: [] };
const step = (name, ok, detail) => { out.steps.push({ name, ok, detail: String(detail ?? "").slice(0, 500) }); console.log(`${ok ? "PASS" : "FAIL"} ${name} :: ${String(detail ?? "").slice(0, 250)}`); };

// PDP id from live API
let pdpId = "7f5596e8";
try {
  const r = await fetch(LOCAL + "/api/v1/products?limit=1");
  const j = await r.json();
  const items = j.data ?? j.products ?? j.items ?? [];
  if (items[0]?.id) pdpId = items[0].id;
} catch (e) { console.log("API fetch failed, using fallback PDP id", e.message); }

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface") && !m.text().includes("ERR_TUNNEL")) out.consoleErrors.push(m.text().slice(0, 300)); });
page.on("pageerror", (e) => out.pageErrors.push(String(e).slice(0, 400)));
page.on("requestfailed", (r) => { const u = r.url(); if (!u.includes("huggingface") && !u.includes("googleapis")) out.failedRequests.push(u.slice(0, 200)); });

async function visit(name, url, mustContain) {
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(2500);
    const body = await page.evaluate(() => document.body.innerText.slice(0, 4000));
    const ok = mustContain.every((s) => body.toLowerCase().includes(s.toLowerCase()));
    step(name, ok, ok ? `contains: ${mustContain.join(" | ")}` : `MISSING one of: ${mustContain.join(" | ")} :: ${body.slice(0, 300)}`);
    return body;
  } catch (e) { step(name, false, "goto error: " + String(e).slice(0, 200)); return ""; }
}

await visit("1 home", LOCAL + "/", ["Nook"]);
await visit("2 search shoes", LOCAL + "/?q=shoes", ["results"]);
await visit("3 PDP", LOCAL + "/commerce.html?view=product&id=" + pdpId, ["Add to cart"]);
await visit("4 superdeals", LOCAL + "/?department=deals", ["Deal"]);
await visit("5 coupons logged-out", LOCAL + "/?view=coupons", ["NOOKBF500", "NOOKBF370"]);
await visit("6 help", LOCAL + "/commerce.html?view=help", ["Help"]);
await visit("7 cart empty", LOCAL + "/commerce.html?view=cart", ["cart"]);
await visit("8 checkout empty", LOCAL + "/commerce.html?view=checkout", ["check out"]);

// Bangla search spot-check (Q1 fix)
await visit("9 bangla search saree", LOCAL + "/?q=" + encodeURIComponent("শাড়ি"), ["1 result"]);

// Demo login E2E (L15-A carry-over fix)
try {
  await page.goto(LOCAL + "/commerce.html?view=seller", { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(2000);
  const demoBtn = page.locator("text=/demo seller/i").first();
  await demoBtn.click({ timeout: 10000 });
  await page.waitForTimeout(3000);
  const body = await page.evaluate(() => document.body.innerText.slice(0, 3000));
  const ok = /Seller Center|Dashboard|Demo Store/i.test(body);
  step("10 demo login E2E", ok, ok ? "Seller Center loaded as Demo Store" : body.slice(0, 300));
  await page.screenshot({ path: `${DIR}/merge15-seller-center.png` });
  // Seller tabs
  await visit("11 seller products", LOCAL + "/commerce.html?view=seller&tab=products", ["Product"]);
  await visit("12 seller disputes", LOCAL + "/commerce.html?view=seller&tab=returns&sub=disputes", ["Dispute"]);
} catch (e) { step("10 demo login E2E", false, String(e).slice(0, 300)); }

console.log(`\nPAGE ERRORS: ${out.pageErrors.length}`, out.pageErrors.slice(0, 5));
console.log(`CONSOLE ERRORS: ${out.consoleErrors.length}`, out.consoleErrors.slice(0, 5));
console.log(`FAILED REQUESTS: ${out.failedRequests.length}`, out.failedRequests.slice(0, 5));
fs.writeFileSync(`${DIR}/merge15-sweep.json`, JSON.stringify(out, null, 1));
await browser.close();
console.log("DONE", out.steps.filter((s) => s.ok).length + "/" + out.steps.length + " steps pass");
