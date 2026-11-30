// G2 (Loop 5 fix batch) verification: Inventory Adjust P0, adminSearch P1,
// diagnosis P2, coupon-edit dropdown P2. Real Chromium against local :3000.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const report = { tag: "g2", checks: [] };
const ok = (name, pass, detail) => {
  report.checks.push({ name, pass, detail: String(detail ?? "").slice(0, 600) });
  console.log(`${pass ? "PASS" : "FAIL"} ${name} :: ${String(detail ?? "").slice(0, 320)}`);
};
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const pageErrors = [];
const failedReqs = [];
page.on("pageerror", (e) => pageErrors.push(String(e).split("\n")[0].slice(0, 240)));
page.on("response", (r) => { if (r.status() >= 400 && !r.url().includes("huggingface") && !r.url().includes("/api/v1/auth/me")) failedReqs.push(`${r.status()} ${r.url().slice(0, 160)}`); });
const mainText = () => page.evaluate(() => document.querySelector("#suite-main")?.innerText ?? "");
const waitRender = (ms = 4000) => page.waitForTimeout(ms);
const shot = (n) => page.screenshot({ path: `${OUT}/${n}`, fullPage: true });
const dialogInfo = () => page.evaluate(() => {
  const d = document.querySelector("dialog[open]");
  if (!d) return { open: false };
  return { open: true, title: d.innerText.slice(0, 160).replace(/\n/g, " | "), hasForm: !!d.querySelector("form"), formType: d.querySelector("form")?.dataset?.form ?? null };
});
const api = async (path, { method = "GET", body = null, token = null } = {}) => {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text: text.slice(0, 300) };
};
const waitForText = async (re, ms = 10000) => {
  // Toasts live in #suite-toast OUTSIDE #suite-main and hide after 2.4s,
  // so search the whole body (waitForFunction polls on rAF).
  try { await page.waitForFunction((src) => new RegExp(src, "i").test(document.body.innerText ?? ""), re.source, { timeout: ms }); return true; }
  catch { return false; }
};

// --- demo login via the real one-click button ---
await page.goto(`${B}/commerce.html?view=seller`, { waitUntil: "domcontentloaded" });
await waitRender();
const demoBtn = await page.$('[data-do="seller-demo-login"]');
if (demoBtn) { await demoBtn.click(); await waitRender(5000); }
ok("demo login lands on Seller Center", /Demo Store/.test(await mainText()), "ok");
const token = await page.evaluate(() => localStorage.getItem("nook-token"));
ok("demo token issued", !!token, `len=${(token ?? "").length}`);

// --- ITEM 1 (P0): Inventory Adjust WITHOUT visiting Products first ---
{
  await page.goto(`${B}/commerce.html?view=seller&tab=inventory`, { waitUntil: "domcontentloaded" });
  await waitRender();
  const t = await mainText();
  ok("1. inventory tab renders row 1 (7UP)", /7UP Lemon Lime Soda Cans 6-Pack/.test(t), t.slice(0, 120).replace(/\n/g, " | "));
  const invBefore = await api(`/api/v1/seller/inventory?page=1&per_page=20`, { token });
  const row1 = invBefore.json?.items?.[0];
  // Click Adjust on row 1.
  const adjBtn = await page.$('button[data-do="seller-stock"]');
  if (!adjBtn) { ok("1. Adjust button present on row 1", false, "no seller-stock button"); }
  else {
    await adjBtn.click();
    await page.waitForTimeout(1500);
    const d = await dialogInfo();
    ok("1. Adjust opens modal (no silent no-op)", d.open && /Adjust inventory/.test(d.title), JSON.stringify(d));
    const unitsVal = await page.evaluate(() => document.querySelector("dialog[open] input[name='units']")?.value ?? null);
    ok("1. modal shows REAL stock (278)", String(unitsVal) === String(row1?.stock), `input=${unitsVal} api=${row1?.stock}`);
    // Save stock+1, expect toast + server change; then restore.
    await page.fill("dialog[open] input[name='units']", String((row1?.stock ?? 0) + 1));
    await page.click("dialog[open] button:has-text('Save inventory')");
    const toasted = await waitForText(/Inventory updated\./, 8000);
    ok("1. save shows 'Inventory updated.'", toasted, "toast seen");
    // Poll the API until the PATCH lands (the toast element keeps its
    // old text after hiding, so a toast match alone proves nothing).
    let afterStock = null;
    for (let i = 0; i < 20; i++) {
      const r = await api(`/api/v1/seller/inventory?page=1&per_page=20`, { token });
      afterStock = r.json?.items?.[0]?.stock;
      if (afterStock === (row1?.stock ?? 0) + 1) break;
      await page.waitForTimeout(500);
    }
    ok("1. server stock changed 278 -> 279", afterStock === (row1?.stock ?? 0) + 1, `stock=${afterStock}`);
    // Restore.
    await page.waitForTimeout(1000);
    const adjBtn2 = await page.$('button[data-do="seller-stock"]');
    await adjBtn2.click();
    await page.waitForTimeout(1200);
    await page.fill("dialog[open] input[name='units']", String(row1?.stock ?? 0));
    await page.click("dialog[open] button:has-text('Save inventory')");
    await waitForText(/Inventory updated\./, 8000);
    let restoredStock = null;
    for (let i = 0; i < 20; i++) {
      const r = await api(`/api/v1/seller/inventory?page=1&per_page=20`, { token });
      restoredStock = r.json?.items?.[0]?.stock;
      if (restoredStock === row1?.stock) break;
      await page.waitForTimeout(500);
    }
    ok("1. stock restored to original", restoredStock === row1?.stock, `stock=${restoredStock}`);
    await shot("g2-inventory-1280.png");
    // Threshold + History still work.
    await page.waitForTimeout(1000);
    const thrBtn = await page.$('button[data-do="seller-threshold"]');
    await thrBtn.click();
    await page.waitForTimeout(800);
    const dThr = await dialogInfo();
    ok("1. Threshold modal still works", dThr.open && /Low-stock threshold/.test(dThr.title), JSON.stringify(dThr));
    await page.keyboard.press("Escape");
    await page.waitForTimeout(500);
    const histBtn = await page.$('button[data-do="seller-stock-history"]');
    await histBtn.click();
    await page.waitForTimeout(800);
    const dHist = await dialogInfo();
    ok("1. History modal still works", dHist.open && /Stock history/.test(dHist.title), JSON.stringify(dHist));
    await page.keyboard.press("Escape");
  }
}

// --- ITEM 2 (P1): adminSearch is server-side ---
{
  await page.goto(`${B}/commerce.html?view=seller&adminq=dress`, { waitUntil: "domcontentloaded" });
  const saw = await waitForText(/in the whole store match/, 10000);
  const t = await mainText();
  ok("2. adminq=dress searches whole store (12)", saw && /12 products in the whole store match/.test(t), (t.match(/\d+ products? in the whole store match/) ?? ["?"])[0]);
  ok("2. dress results include real dress products", /Gini and Jony Girls Printed Pink Dress/.test(t) && /ONLY Women Pink Dress/.test(t), "both dress names present");
  await shot("g2-adminq-dress-1280.png");
  await page.goto(`${B}/commerce.html?view=seller&adminq=earrings`, { waitUntil: "domcontentloaded" });
  const sawE = await waitForText(/in the whole store match/, 10000);
  const tE = await mainText();
  ok("2. adminq=earrings still works (13)", sawE && /13 products in the whole store match/.test(tE), (tE.match(/\d+ products? in the whole store match/) ?? ["?"])[0]);
  await page.goto(`${B}/commerce.html?view=seller&tab=products`, { waitUntil: "domcontentloaded" });
  await waitRender();
  const tP = await mainText();
  ok("2. clearing search restores Products list", /Products/.test(tP) && !/Results for/.test(tP), "products tab renders, no search header");
}

// --- ITEM 3 (P2): diagnosis covers the whole store (server-side) ---
{
  // Products page 5 row 1 must appear in diagnosis (filter=all, page 8).
  await page.goto(`${B}/commerce.html?view=seller&tab=products&sub=diagnosis&diag=all&page=8`, { waitUntil: "domcontentloaded" });
  const sawRose = await waitForText(/Classic Rose Eau de Parfum/, 10000);
  const t = await mainText();
  ok("3. diagnosis shows page-5+ product (Classic Rose, Fair 55)", sawRose && /Fair 55/.test(t), "Classic Rose row present");
  ok("3. 'covers the current page' copy is gone", !/covers the products on the current page/.test(t), "old limitation copy absent");
  ok("3. whole-store counts render (0/465/260/725)", /Needs work: 0/.test(t) && /Fair: 465/.test(t) && /Good: 260/.test(t) && /Total: 725/.test(t), (t.match(/Needs work: \d+|Fair: \d+|Good: \d+|Total: \d+/g) ?? []).join(" "));
  ok("3. copy says whole store", /covers every product in your store/.test(t), "whole-store copy present");
  await shot("g2-diagnosis-all-p8-1280.png");
  // Default needs_work view: store genuinely has 0 needs-work listings.
  await page.goto(`${B}/commerce.html?view=seller&tab=products&sub=diagnosis`, { waitUntil: "domcontentloaded" });
  await waitForText(/Needs work: 0/, 10000);
  const tN = await mainText();
  ok("3. default needs_work view honest (0 of 725)", /Needs work: 0/.test(tN), "zero needs-work shown with counts");
  // Needs-work path end-to-end: create a bare probe product, see it, delete it.
  const created = await api(`/api/v1/seller/products`, { method: "POST", token, body: { category: "women", name: "ZZZ G2 Diagnosis Probe", price: 100, stock: 1 } });
  ok("3. probe product created (real workflow)", created.status === 201, `status=${created.status} ${created.text.slice(0, 120)}`);
  const probeId = created.json?.data?.id;
  if (probeId) {
    await page.goto(`${B}/commerce.html?view=seller&tab=products&sub=diagnosis`, { waitUntil: "domcontentloaded" });
    const sawProbe = await waitForText(/ZZZ G2 Diagnosis Probe/, 10000);
    const tP = await mainText();
    ok("3. bare probe product surfaces as Needs work 20", sawProbe && /Needs work 20/.test(tP), "probe row present");
    await shot("g2-diagnosis-needswork-1280.png");
    // Fix-listing from diagnosis (beyond Products page 1) opens the editor.
    // Click via evaluate: the page can repaint between $ and click.
    const fixClicked = await page.evaluate(() => {
      const btn = document.querySelector('#suite-main button[data-do="seller-product-edit"]');
      if (btn) { btn.click(); return true; }
      return false;
    });
    if (fixClicked) {
      await page.waitForTimeout(2000);
      const d = await dialogInfo();
      ok("3. Fix listing opens editor for beyond-page-1 product", d.open && /Edit product/.test(d.title), JSON.stringify(d));
      await page.keyboard.press("Escape");
    } else ok("3. Fix listing button present", false, "no seller-product-edit button");
    const del = await api(`/api/v1/seller/products/${probeId}`, { method: "DELETE", token });
    ok("3. probe product deleted afterwards", del.status === 200, `status=${del.status}`);
    const gone = await api(`/api/v1/seller/diagnosis?filter=needs_work`, { token });
    ok("3. needs_work back to 0 after delete", gone.json?.total === 0, `total=${gone.json?.total}`);
  }
}

// --- ITEM 4 (P2 verify): coupon-edit product dropdown scope ---
{
  const created = await api(`/api/v1/seller/coupons`, { method: "POST", token, body: { code: "G2TEST10", kind: "percent", percent: 10, off: 0, min_spend: 0, scope: "store" } });
  ok("4. test coupon created via real seller API", created.status === 200 || created.status === 201, `status=${created.status} ${created.text.slice(0, 120)}`);
  const couponId = created.json?.data?.id;
  if (couponId) {
    await page.goto(`${B}/commerce.html?view=seller&tab=discounts`, { waitUntil: "domcontentloaded" });
    await waitForText(/G2TEST10/, 10000);
    // Click Edit on the G2TEST10 row.
    const editBtn = await page.evaluate(() => {
      const rows = [...document.querySelectorAll("#suite-main table tbody tr")];
      const row = rows.find((tr) => tr.innerText.includes("G2TEST10"));
      const btn = row?.querySelector('button[data-do="seller-coupon-edit"]');
      if (btn) { btn.click(); return true; }
      return false;
    });
    ok("4. Edit button clicked on test coupon", editBtn === true, "clicked");
    await page.waitForTimeout(2500);
    const d = await dialogInfo();
    ok("4. Edit coupon modal opens", d.open && /Edit coupon/.test(d.title), JSON.stringify(d));
    const hasSearch = await page.evaluate(() => !!document.querySelector("dialog[open] #coupon-product-q"));
    ok("4. product search box present in modal", hasSearch, "search input exists");
    const optCount = await page.evaluate(() => document.querySelectorAll("dialog[open] #coupon-product-select option").length);
    ok("4. dropdown filled from server (>20 options, not just cached page)", optCount > 20, `options=${optCount}`);
    // Search for a product that lives on Products page 5 (never on page 1).
    await page.fill("dialog[open] #coupon-product-q", "Classic Rose");
    await page.waitForTimeout(1500);
    const opts = await page.evaluate(() => [...document.querySelectorAll("dialog[open] #coupon-product-select option")].map((o) => o.textContent));
    ok("4. server search finds page-5 product in dropdown", opts.some((o) => o.includes("Classic Rose Eau de Parfum")), `options=${opts.slice(0, 8).join(" | ")}`);
    await shot("g2-coupon-edit-1280.png");
    await page.keyboard.press("Escape");
    const del = await api(`/api/v1/seller/coupons/${couponId}`, { method: "DELETE", token });
    ok("4. test coupon hard-deleted afterwards", del.status === 200, `status=${del.status} ${del.text.slice(0, 120)}`);
    const list = await api(`/api/v1/seller/coupons`, { token });
    const codes = (list.json?.data ?? []).map((c) => c.code);
    ok("4. G2TEST10 gone from coupon list", !codes.includes("G2TEST10"), `codes=${codes.join(",")}`);
  }
}

report.pageErrors = pageErrors;
report.failedReqs = failedReqs;
ok("no JS page errors", pageErrors.length === 0, pageErrors.join(" ;; ") || "0 errors");
ok("no failed non-image API requests", failedReqs.length === 0, failedReqs.slice(0, 5).join(" ;; ") || "none");
fs.writeFileSync(`${OUT}/g2-verify.json`, JSON.stringify(report, null, 2));
const fails = report.checks.filter((c) => !c.pass).length;
console.log(`\nG2: ${report.checks.length - fails}/${report.checks.length} PASS`);
await browser.close();
process.exit(fails ? 1 : 0);
