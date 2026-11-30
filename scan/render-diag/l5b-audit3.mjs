// L5-B part 3 (AUDIT ONLY): positive control for Inventory Adjust.
// Find an inventory row whose product IS on the currently cached
// Products page, click its Adjust, and see if the modal opens.
// If it opens only for cached products, the failure is the
// sellerListings().find() gate in seller.js (seller-stock handler).
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const report = { tag: "l5b3", checks: [] };
const ok = (name, pass, detail) => {
  report.checks.push({ name, pass, detail: String(detail ?? "").slice(0, 600) });
  console.log(`${pass ? "PASS" : "FAIL"} ${name} :: ${String(detail ?? "").slice(0, 320)}`);
};
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { window.__nookImgFallbackInstalled = true; });
const page = await ctx.newPage();
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e).split("\n")[0].slice(0, 240)));
const waitRender = (ms = 4000) => page.waitForTimeout(ms);
async function goTab(tab, extra = "") {
  await page.goto(`${B}/commerce.html?view=seller&tab=${tab}${extra}`, { waitUntil: "domcontentloaded" });
  await waitRender();
}
await page.goto(`${B}/commerce.html?view=seller`, { waitUntil: "domcontentloaded" });
await waitRender();
const demoBtn = await page.$('[data-do="seller-demo-login"]');
if (demoBtn) { await demoBtn.click(); await waitRender(5000); }
const token = await page.evaluate(() => localStorage.getItem("nook-token"));

// Overlap analysis via API (same token the browser uses)
const prodRes = await fetch(`${API}/api/v1/seller/products?per_page=20&page=1`, { headers: { Authorization: `Bearer ${token}` } });
const prodJ = await prodRes.json();
const prodIds = new Set((prodJ.items ?? []).map((p) => p.id));
const invRes = await fetch(`${API}/api/v1/seller/inventory?per_page=20&page=1`, { headers: { Authorization: `Bearer ${token}` } });
const invJ = await invRes.json();
const invPage1 = invJ.items ?? [];
const overlap = invPage1.filter((r) => prodIds.has(r.product_id));
report.overlap = { productsPage1: prodIds.size, inventoryPage1: invPage1.length, overlap: overlap.map((r) => r.name) };
ok("CONTROL: overlap between Products p1 (20 newest) and Inventory p1 (20)", overlap.length > 0, `overlap=${overlap.length} of 20 :: ${overlap.map((r) => r.name).slice(0, 3).join(" | ") || "NONE"}`);

if (overlap.length) {
  const target = overlap[0];
  // Prime the browser's products cache with page 1, then open Inventory p1
  await goTab("products");
  await goTab("inventory");
  const btn = await page.$(`[data-do="seller-stock"][data-value="${target.product_id}"]`);
  ok("CONTROL: Adjust button present for the overlapping product", !!btn, target.name);
  if (btn) {
    await btn.click(); await waitRender(1500);
    const di = await page.evaluate(() => {
      const d = document.querySelector("dialog[open]");
      return d ? { open: true, title: d.innerText.slice(0, 100).replace(/\n/g, " | "), units: document.querySelector('dialog[open] input[name="units"]')?.value ?? null } : { open: false };
    });
    ok("CONTROL: Adjust modal OPENS when product is in cached Products page", di.open === true, JSON.stringify(di));
    if (di.open) {
      // Save the SAME stock value (no net change) to prove the save path works
      await page.evaluate(() => document.querySelector('dialog[open] form[data-form="seller-stock"] button.solid')?.click());
      await waitRender(3500);
      const toast = await page.evaluate(() => document.body.innerText.includes("Inventory updated"));
      ok("CONTROL: Adjust save (same stock) → 'Inventory updated.'", toast === true, `toast=${toast}`);
      await page.screenshot({ path: `${OUT}/l5b-inventory-adjust-control-1280.png`, fullPage: true });
    }
  }
  // History for that product should now have an entry (localStorage, written by the Adjust save)
  await goTab("products"); await goTab("inventory");
  const hb = await page.$(`[data-do="seller-stock-history"][data-value="${target.product_id}"]`);
  if (hb) {
    await hb.click(); await waitRender(1200);
    const ht = await page.evaluate(() => document.querySelector("dialog[open]")?.innerText ?? "NO DIALOG");
    ok("CONTROL: Stock History shows the Adjust entry just made", /Manual adjust/.test(ht), ht.slice(0, 200).replace(/\n/g, " | "));
    await page.screenshot({ path: `${OUT}/l5b-inventory-history-entry-1280.png`, fullPage: true });
    await page.keyboard.press("Escape");
  }
}
ok("GLOBAL: zero JS page errors", pageErrors.length === 0, pageErrors.join(" ;; ") || "none");
fs.writeFileSync(`${OUT}/l5b-audit3.json`, JSON.stringify({ ...report, pageErrors }, null, 2));
console.log("wrote", `${OUT}/l5b-audit3.json`);
await browser.close();
const fails = report.checks.filter((c) => !c.pass).length;
console.log(`RESULT: ${report.checks.length - fails}/${report.checks.length} checks passed`);
process.exit(fails ? 1 : 0);
