// L5-B part 3b (AUDIT ONLY): positive control for Inventory Adjust.
// Find which Products page holds Inventory-p1 row 1's product, load
// that Products page (so it IS in the cache), then open Inventory and
// click that row's Adjust.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const report = { tag: "l5b3b", checks: [] };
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
const invRes = await fetch(`${API}/api/v1/seller/inventory?per_page=20&page=1`, { headers: { Authorization: `Bearer ${token}` } });
const invJ = await invRes.json();
const target = (invJ.items ?? [])[0];
let foundPage = null;
for (let p = 1; p <= 37 && !foundPage; p++) {
  const r = await fetch(`${API}/api/v1/seller/products?per_page=20&page=${p}`, { headers: { Authorization: `Bearer ${token}` } });
  const j = await r.json();
  if ((j.items ?? []).some((x) => x.id === target.product_id)) foundPage = p;
}
report.target = { name: target?.name, product_id: target?.product_id, stock: target?.stock, productsPage: foundPage };
ok("CONTROL setup: Inventory-p1 row 1 found on some Products page", foundPage !== null, `target=${target?.name} productsPage=${foundPage}`);
if (foundPage) {
  await goTab("products", `&page=${foundPage}`);
  await goTab("inventory");
  const btn = await page.$(`[data-do="seller-stock"][data-value="${target.product_id}"]`);
  ok("CONTROL: Adjust button present for target row", !!btn, target.name);
  if (btn) {
    await btn.click(); await waitRender(1500);
    const di = await page.evaluate(() => {
      const d = document.querySelector("dialog[open]");
      return d ? { open: true, title: d.innerText.slice(0, 100).replace(/\n/g, " | "), units: document.querySelector('dialog[open] input[name="units"]')?.value ?? null } : { open: false };
    });
    ok("CONTROL: Adjust modal OPENS once product is in cached Products page", di.open === true, JSON.stringify(di));
    if (di.open) {
      await page.evaluate(() => document.querySelector('dialog[open] form[data-form="seller-stock"] button.solid')?.click());
      await waitRender(3500);
      const toast = await page.evaluate(() => document.body.innerText.includes("Inventory updated"));
      ok("CONTROL: Adjust save (same stock) → 'Inventory updated.'", toast === true, `toast=${toast} unitsShown=${di.units}`);
      await page.screenshot({ path: `${OUT}/l5b-inventory-adjust-control-1280.png`, fullPage: true });
      // History now shows the entry
      await goTab("products", `&page=${foundPage}`); await goTab("inventory");
      const hb = await page.$(`[data-do="seller-stock-history"][data-value="${target.product_id}"]`);
      if (hb) {
        await hb.click(); await waitRender(1200);
        const ht = await page.evaluate(() => document.querySelector("dialog[open]")?.innerText ?? "NO DIALOG");
        ok("CONTROL: Stock History shows the Adjust entry just made", /Manual adjust/.test(ht), ht.slice(0, 200).replace(/\n/g, " | "));
        await page.screenshot({ path: `${OUT}/l5b-inventory-history-entry-1280.png`, fullPage: true });
        await page.keyboard.press("Escape");
      }
    }
  }
}
ok("GLOBAL: zero JS page errors", pageErrors.length === 0, pageErrors.join(" ;; ") || "none");
fs.writeFileSync(`${OUT}/l5b-audit3b.json`, JSON.stringify({ ...report, pageErrors }, null, 2));
console.log("wrote", `${OUT}/l5b-audit3b.json`);
await browser.close();
const fails = report.checks.filter((c) => !c.pass).length;
console.log(`RESULT: ${report.checks.length - fails}/${report.checks.length} checks passed`);
process.exit(fails ? 1 : 0);
