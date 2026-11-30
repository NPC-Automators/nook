// L5-B part 2 (AUDIT ONLY): resume after crash at Inventory Adjust.
// Hypothesis: Adjust clicked while products cache held a 0-row search
// result, so sellerListings().find() missed and the handler returned
// false with no modal. Test both the normal flow (products p1 loaded
// first) and the stale-cache flow.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const report = { tag: "l5b2", checks: [] };
const ok = (name, pass, detail) => {
  report.checks.push({ name, pass, detail: String(detail ?? "").slice(0, 600) });
  console.log(`${pass ? "PASS" : "FAIL"} ${name} :: ${String(detail ?? "").slice(0, 320)}`);
};
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { window.__nookImgFallbackInstalled = true; });
const page = await ctx.newPage();
const pageErrors = [];
const failedReqs = [];
page.on("pageerror", (e) => pageErrors.push(String(e).split("\n")[0].slice(0, 240)));
page.on("response", (r) => { if (r.status() >= 400 && !r.url().includes("huggingface") && !r.url().includes("/api/v1/auth/me")) failedReqs.push(`${r.status()} ${r.url().slice(0, 160)}`); });
const mainText = () => page.evaluate(() => document.querySelector("#suite-main")?.innerText ?? "");
const waitRender = (ms = 4000) => page.waitForTimeout(ms);
async function goTab(tab, extra = "") {
  await page.goto(`${B}/commerce.html?view=seller&tab=${tab}${extra}`, { waitUntil: "domcontentloaded" });
  await waitRender();
  return mainText();
}
const shot = (n) => page.screenshot({ path: `${OUT}/${n}`, fullPage: true });
const dialogInfo = () => page.evaluate(() => {
  const d = document.querySelector("dialog[open]");
  if (!d) return { open: false };
  return { open: true, title: d.innerText.slice(0, 120).replace(/\n/g, " | "), hasForm: !!d.querySelector("form"), formType: d.querySelector("form")?.dataset?.form ?? null, buttons: [...d.querySelectorAll("button")].map((b) => b.textContent.trim()).join(",") };
});

await page.goto(`${B}/commerce.html?view=seller`, { waitUntil: "domcontentloaded" });
await waitRender();
const demoBtn = await page.$('[data-do="seller-demo-login"]');
if (demoBtn) { await demoBtn.click(); await waitRender(5000); }
ok("demo login lands on Seller Center", /Demo Store/.test(await mainText()), "ok");
const tok = () => page.evaluate(() => localStorage.getItem("nook-token"));

// --- Low-stock follow-up FIRST (numbers may shift after Adjust test) ---
let chipLow = null, invLowTotal = null, invLowOutRows = 0, ovLow = null;
{
  const t = await goTab("products");
  const m = t.match(/Low stock: (\d+)/);
  chipLow = m ? Number(m[1]) : null;
  await goTab("inventory", "&filter=low");
  const low = await page.evaluate(() => ({
    pager: document.querySelector(".orders-pager")?.innerText.replace(/\n/g, " ") ?? "",
    rows: [...document.querySelectorAll("#suite-main table tbody tr")].map((tr) => tr.innerText.replace(/\n/g, " | ")),
  }));
  invLowTotal = Number((low.pager.match(/· (\d+) products/) ?? [])[1] ?? NaN);
  invLowOutRows = low.rows.filter((r) => /Out of stock/.test(r)).length;
  // page through all low pages via API to count out-of-stock inside low set
  const token = await tok();
  let outInLow = 0, lowTotalApi = 0, pageN = 1;
  while (true) {
    const r = await fetch(`${API}/api/v1/seller/inventory?low_stock_only=true&page=${pageN}&per_page=20`, { headers: { Authorization: `Bearer ${token}` } });
    const j = await r.json();
    lowTotalApi = j.total ?? lowTotalApi;
    for (const it of j.items ?? []) if (it.stock === 0) outInLow++;
    if (pageN >= (j.total_pages ?? 1)) break;
    pageN++;
  }
  report.lowStockDetail = { chipLow, invLowTotal, invLowPage1OutRows: invLowOutRows, apiLowTotal: lowTotalApi, apiOutInLow: outInLow };
  ok("FOLLOW-UP Low stock: chip vs Inventory-low total", chipLow === invLowTotal, `chip=${chipLow} invLowTotal=${invLowTotal} apiLowTotal=${lowTotalApi} outOfStockInsideLowSet=${outInLow} (page1 out rows=${invLowOutRows})`);
  await goTab("overview");
  const ov = await page.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").match(/(\d+) products? low on stock/)?.[0] ?? null);
  ovLow = ov ? Number(ov.match(/(\d+)/)[1]) : null;
  ok("FOLLOW-UP Low stock: Overview alert vs chip", ovLow === chipLow, `overview=${ovLow} chip=${chipLow} invLow=${invLowTotal}`);
  await shot("l5b-overview-1280.png");
}

// --- Inventory Adjust, normal flow: load Products p1 first so cache is full ---
{
  await goTab("products"); // prime products cache with page 1
  await goTab("inventory");
  const rowName = await page.evaluate(() => document.querySelector("#suite-main table tbody tr")?.innerText.split("\n")[0] ?? "none");
  const adjBtn = await page.$('[data-do="seller-stock"]');
  ok("SWEEP Inventory Adjust: button present (primed cache)", !!adjBtn, `first row=${rowName}`);
  if (adjBtn) {
    await adjBtn.click(); await waitRender(1500);
    const di = await dialogInfo();
    ok("SWEEP Inventory Adjust: modal opens (primed cache)", di.open === true && di.formType === "seller-stock", JSON.stringify(di));
    if (di.open) {
      const cur = await page.evaluate(() => document.querySelector('dialog[open] input[name="units"]')?.value);
      await page.evaluate(() => document.querySelector('dialog[open] form[data-form="seller-stock"] button.solid')?.click());
      await waitRender(3500);
      const toast = await page.evaluate(() => document.body.innerText.includes("Inventory updated"));
      ok("SWEEP Inventory Adjust: save same stock → 'Inventory updated.'", toast === true, `curStock=${cur} toast=${toast}`);
      await shot("l5b-inventory-adjust-1280.png");
    }
  }
  // Threshold
  await goTab("products"); await goTab("inventory");
  const thrBtn = await page.$('[data-do="seller-threshold"]');
  if (thrBtn) {
    await thrBtn.click(); await waitRender(1200);
    const di = await dialogInfo();
    ok("SWEEP Inventory Threshold: modal explains fixed 5-unit threshold", di.open === true && /fixed|5 units/.test(di.title), JSON.stringify(di));
    await page.keyboard.press("Escape"); await waitRender(600);
  } else ok("SWEEP Inventory Threshold: button present", false, "MISSING");
  // History
  await goTab("products"); await goTab("inventory");
  const histBtn = await page.$('[data-do="seller-stock-history"]');
  if (histBtn) {
    await histBtn.click(); await waitRender(1200);
    const di = await dialogInfo();
    ok("SWEEP Inventory History: modal renders", di.open === true && /Stock history/.test(di.title), JSON.stringify(di));
    await shot("l5b-inventory-history-1280.png");
    await page.keyboard.press("Escape");
  } else ok("SWEEP Inventory History: button present", false, "MISSING");
}
// --- Stale-cache case: search Products for nonsense, then Inventory Adjust ---
{
  await goTab("products", "&q=zzzz-no-such-product-zzz");
  const rows = await page.evaluate(() => document.querySelectorAll("#suite-main table tbody tr").length);
  await goTab("inventory");
  const adjBtn = await page.$('[data-do="seller-stock"]');
  if (adjBtn) {
    await adjBtn.click(); await waitRender(1500);
    const di = await dialogInfo();
    ok("SWEEP Inventory Adjust after empty Products search: modal opens (stale-cache bug if not)", di.open === true, `productsSearchRows=${rows} dialog=${JSON.stringify(di)}`);
    if (di.open) await page.keyboard.press("Escape");
    await shot("l5b-inventory-adjust-stale-1280.png");
  } else ok("SWEEP Inventory Adjust after empty search: button present", false, "MISSING");
  // also Threshold + History in stale-cache state
  await goTab("inventory");
  const thrBtn = await page.$('[data-do="seller-threshold"]');
  if (thrBtn) { await thrBtn.click(); await waitRender(1200); const di = await dialogInfo(); ok("SWEEP Threshold after empty search: modal opens", di.open === true, JSON.stringify(di)); if (di.open) await page.keyboard.press("Escape"); }
}

// --- Shipping template creation + cleanup ---
{
  await goTab("shipping");
  const addBtn = await page.$('[data-do="seller-template-new"]');
  ok("SWEEP Shipping: Add template button present", !!addBtn, addBtn ? "found" : "MISSING");
  if (addBtn) {
    await addBtn.click(); await waitRender(1200);
    await page.fill('dialog[open] input[name="name"]', "L5B Audit Template");
    await page.fill('dialog[open] input[name="dhakaRate"]', "70");
    await page.fill('dialog[open] input[name="outsideRate"]', "130");
    await page.evaluate(() => document.querySelector('dialog[open] form[data-form="seller-template"] button.solid')?.click());
    await waitRender(2500);
    const t = await mainText();
    ok("SWEEP Shipping: template saves and appears in list", t.includes("L5B Audit Template"), t.slice(0, 200).replace(/\n/g, " | "));
    await shot("l5b-shipping-template-1280.png");
    const delBtn = await page.$('[data-do="seller-template-delete"]');
    if (delBtn) { await delBtn.click(); await waitRender(2000); }
    ok("SWEEP Shipping: test template deleted afterwards", !(await mainText()).includes("L5B Audit Template"), "cleanup done");
  }
}

// --- Settings round-trip (weekly summary), server-verified, restored ---
{
  await goTab("settings");
  const before = await page.evaluate(() => ({
    weekly: document.querySelector('form[data-form="seller-settings"] input[name="weekly"]')?.checked ?? null,
    serverNote: document.querySelector("#suite-main")?.innerText.includes("Saved to your account"),
  }));
  const token = await tok();
  const srvBefore = await (await fetch(`${API}/api/v1/users/me/notifications`, { headers: { Authorization: `Bearer ${token}` } })).json().catch(() => ({}));
  await page.evaluate(() => document.querySelector('form[data-form="seller-settings"] input[name="weekly"]')?.click());
  await page.evaluate(() => document.querySelector('form[data-form="seller-settings"] button.solid')?.click());
  await waitRender(3000);
  await goTab("settings");
  const after = await page.evaluate(() => document.querySelector('form[data-form="seller-settings"] input[name="weekly"]')?.checked ?? null);
  const srvAfter = await (await fetch(`${API}/api/v1/users/me/notifications`, { headers: { Authorization: `Bearer ${token}` } })).json().catch(() => ({}));
  ok("SWEEP Settings: weekly flip survives reload (server-side)", after === !before.weekly && srvAfter?.data?.weekly_summary === after, `before=${before.weekly} after=${after} server=${srvAfter?.data?.weekly_summary} serverNote=${before.serverNote}`);
  await page.evaluate(() => document.querySelector('form[data-form="seller-settings"] input[name="weekly"]')?.click());
  await page.evaluate(() => document.querySelector('form[data-form="seller-settings"] button.solid')?.click());
  await waitRender(3000);
  await goTab("settings");
  const restored = await page.evaluate(() => document.querySelector('form[data-form="seller-settings"] input[name="weekly"]')?.checked ?? null);
  ok("SWEEP Settings: weekly restored to original", restored === before.weekly, `restored=${restored} original=${before.weekly}`);
  await shot("l5b-settings-1280.png");
  report.settings = { before, srvBefore: srvBefore?.data ?? null, after, srvAfter: srvAfter?.data ?? null, restored };
}

// --- Product search beyond page 1 + sorts ---
{
  const token = await tok();
  const res = await fetch(`${API}/api/v1/seller/products?per_page=20&page=5`, { headers: { Authorization: `Bearer ${token}` } });
  const j = await res.json();
  const probeName = j.items?.[0]?.name ?? "";
  if (probeName) {
    await goTab("products", `&q=${encodeURIComponent(probeName.slice(0, 20))}`);
    const found = await page.evaluate((n) => document.querySelector("#suite-main")?.innerText.includes(n), probeName);
    ok("SWEEP Products search: finds listing from beyond page 1", found === true, `searched "${probeName.slice(0, 20)}" found=${found}`);
  } else ok("SWEEP Products search: finds listing from beyond page 1", false, "no page-5 product");
  await goTab("products", "&sort=price-asc");
  const asc = await page.evaluate(() => [...document.querySelectorAll("#suite-main table tbody tr")].map((tr) => { const m = tr.innerText.match(/৳([\d,]+)/); return m ? Number(m[1].replace(/,/g, "")) : null; }).filter((x) => x != null));
  ok("SWEEP Products sort price low→high ordered", asc.length >= 2 && asc.every((v, i) => i === 0 || asc[i - 1] <= v), `first5=${asc.slice(0, 5).join(",")}`);
  await goTab("products", "&sort=price-desc");
  const desc = await page.evaluate(() => [...document.querySelectorAll("#suite-main table tbody tr")].map((tr) => { const m = tr.innerText.match(/৳([\d,]+)/); return m ? Number(m[1].replace(/,/g, "")) : null; }).filter((x) => x != null));
  ok("SWEEP Products sort price high→low ordered", desc.length >= 2 && desc.every((v, i) => i === 0 || desc[i - 1] >= v), `first5=${desc.slice(0, 5).join(",")}`);
  await shot("l5b-products-sort-desc-1280.png");
}

// --- Withdrawal Cancel: only if pending exists ---
{
  await goTab("finances");
  const pending = await page.evaluate(() => [...document.querySelectorAll("#suite-main table tbody tr")].filter((tr) => /Pending/.test(tr.innerText)).length);
  ok("SWEEP Withdrawal Cancel: pending withdrawal exists to test", pending > 0, pending > 0 ? `${pending} pending` : "NO pending withdrawals — cancel path NOT tested (per task, none created)");
  if (pending > 0) {
    const cb = await page.$('[data-do="seller-withdrawal-cancel"]');
    ok("SWEEP Withdrawal Cancel: Cancel button present", !!cb, cb ? "found" : "MISSING");
  }
}

ok("GLOBAL: zero JS page errors", pageErrors.length === 0, pageErrors.join(" ;; ") || "none");
ok("GLOBAL: zero non-HF failed requests", failedReqs.length === 0, failedReqs.slice(0, 5).join(" ;; ") || "none");
fs.writeFileSync(`${OUT}/l5b-audit2.json`, JSON.stringify({ ...report, pageErrors, failedReqs }, null, 2));
console.log("wrote", `${OUT}/l5b-audit2.json`);
await browser.close();
const fails = report.checks.filter((c) => !c.pass).length;
console.log(`RESULT: ${report.checks.length - fails}/${report.checks.length} checks passed`);
process.exit(fails ? 1 : 0);
