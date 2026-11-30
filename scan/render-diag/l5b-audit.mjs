// L5-B audit (AUDIT ONLY): Loop 4 seller regression + product creation via
// real UI + fresh sweep of seller areas. Real Chromium render vs local
// :3000/:3001. Demo login via the real one-click button. No fixes.
import { chromium } from "playwright-core";
import fs from "node:fs";

const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const IMG = "/home/hatch/workspace/nook/scan/render-diag/l4b-test-product.png";
const report = { tag: "l5b", checks: [] };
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
const webp404 = [];
page.on("pageerror", (e) => pageErrors.push(String(e).split("\n")[0].slice(0, 240)));
page.on("response", (r) => {
  if (r.status() >= 400) failedReqs.push(`${r.status()} ${r.url().slice(0, 160)}`);
  if (r.url().includes("/market-assets/products/")) webp404.push(`${r.status()} ${r.url().slice(0, 160)}`);
});
const mainText = () => page.evaluate(() => document.querySelector("#suite-main")?.innerText ?? "");
const waitRender = (ms = 4000) => page.waitForTimeout(ms);
async function goTab(tab, extra = "") {
  await page.goto(`${B}/commerce.html?view=seller&tab=${tab}${extra}`, { waitUntil: "domcontentloaded" });
  await waitRender();
  return mainText();
}
const shot = (n) => page.screenshot({ path: `${OUT}/${n}`, fullPage: true });

// --- demo login ---
await page.goto(`${B}/commerce.html?view=seller`, { waitUntil: "domcontentloaded" });
await waitRender();
const demoBtn = await page.$('[data-do="seller-demo-login"]');
ok("demo-login button present", !!demoBtn, demoBtn ? "found" : "MISSING");
if (demoBtn) { await demoBtn.click(); await waitRender(5000); }
{
  const t = await mainText();
  ok("demo login lands on Seller Center as Demo Store", /Demo Store/.test(t), t.slice(0, 150).replace(/\n/g, " | "));
}
const tok = () => page.evaluate(() => localStorage.getItem("nook-token"));

// ===== 1. REGRESSION =====
// KYC
{
  const t = await goTab("verification");
  const rows = await page.evaluate(() => [...document.querySelectorAll("#suite-main table tbody tr")].length);
  const names = await page.evaluate(() => [...document.querySelectorAll("#suite-main table tbody tr td")].map((td) => td.textContent.trim()).join(" | ").slice(0, 260));
  ok("REG KYC: docs table renders 5 docs", rows === 5, `rows=${rows} :: ${names}`);
  ok("REG KYC: Verified seller status shown", /Verified seller/.test(t), t.slice(0, 120).replace(/\n/g, " | "));
  await shot("l5b-verification-1280.png");
}
// Products: thumbnails, chips, pagination
let chips = {};
{
  const t = await goTab("products");
  const info = await page.evaluate(() => {
    const imgs = [...document.querySelectorAll("#suite-main table img")];
    return {
      imgCount: imgs.length,
      webpFallback: imgs.filter((i) => (i.getAttribute("src") ?? "").includes("/market-assets/products/")).length,
      placeholders: [...document.querySelectorAll("#suite-main .product-no-image")].length,
      rowCount: [...document.querySelectorAll("#suite-main table tbody tr")].length,
      pager: document.querySelector(".orders-pager")?.innerText.replace(/\n/g, " ") ?? "NO PAGER",
      src0: imgs[0]?.getAttribute("src")?.slice(0, 110) ?? "none",
    };
  });
  const m = t.match(/(Active|Draft|Low stock|Out of stock): (\d+)/g) ?? [];
  chips = Object.fromEntries(m.map((s) => { const [k, v] = s.split(": "); return [k, Number(v)]; }));
  ok("REG Products: 20 rows, pager Page 1 of 37, 725 products", info.rowCount === 20 && /Page 1 of 37 · 725 products/.test(info.pager), `rows=${info.rowCount} :: ${info.pager} :: chips ${m.join(", ")}`);
  ok("REG Products: real thumbnails, zero /market-assets/products fallback", info.imgCount > 0 && info.webpFallback === 0, `imgs=${info.imgCount} placeholders=${info.placeholders} src0=${info.src0}`);
  await shot("l5b-products-1280.png");
  await goTab("products", "&page=2");
  const p2 = await page.evaluate(() => ({ rows: document.querySelectorAll("#suite-main table tbody tr").length, pager: document.querySelector(".orders-pager")?.innerText.replace(/\n/g, " ") ?? "" }));
  ok("REG Products: page 2 paginates", p2.rows === 20 && /Page 2 of 37/.test(p2.pager), `${p2.rows} :: ${p2.pager}`);
}
// Inventory pagination + low-stock total (follow-up)
let invLowTotal = null, invTotal = null;
{
  await goTab("inventory");
  const info = await page.evaluate(() => ({
    rows: document.querySelectorAll("#suite-main table tbody tr").length,
    pager: document.querySelector(".orders-pager")?.innerText.replace(/\n/g, " ") ?? "NO PAGER",
  }));
  invTotal = Number((info.pager.match(/· (\d+) products/) ?? [])[1] ?? NaN);
  ok("REG Inventory: paginated 20 rows, Page 1 of 37", info.rows === 20 && /Page 1 of 37/.test(info.pager), `rows=${info.rows} :: ${info.pager}`);
  await goTab("inventory", "&filter=low");
  const low = await page.evaluate(() => ({
    rows: document.querySelectorAll("#suite-main table tbody tr").length,
    pager: document.querySelector(".orders-pager")?.innerText.replace(/\n/g, " ") ?? "",
  }));
  invLowTotal = Number((low.pager.match(/· (\d+) products/) ?? [])[1] ?? NaN);
  ok("REG Inventory: filter=low renders (server-side)", low.rows >= 1, `rows=${low.rows} :: ${low.pager}`);
  await shot("l5b-inventory-low-1280.png");
}
// Customers
{
  const t = await goTab("customers");
  const info = await page.evaluate(() => ({
    rows: document.querySelectorAll("#suite-main table tbody tr").length,
    first: document.querySelector("#suite-main table tbody tr")?.innerText.replace(/\n/g, " | ").slice(0, 180) ?? "",
  }));
  ok("REG Customers: real buyers listed", info.rows > 0, `rows=${info.rows} :: ${info.first}`);
  await shot("l5b-customers-1280.png");
}
// Finances: tiles each own caption + withdrawal casing + pending withdrawals?
let finTiles = [], pendingWithdrawals = 0;
{
  const t = await goTab("finances");
  finTiles = await page.evaluate(() => [...document.querySelectorAll("#suite-main .metric")].map((m) => m.innerText.replace(/\n/g, " | ")));
  const caps = finTiles.map((x) => x.split(" | ").slice(2).join(" | "));
  const uniqueCaps = new Set(caps);
  ok("REG Finances: each tile has its own caption (no duplicated caption)", finTiles.length >= 3 && uniqueCaps.size === caps.length, finTiles.map((x) => x.slice(0, 120)).join(" ;; "));
  const wrows = await page.evaluate(() => [...document.querySelectorAll("#suite-main table tbody tr")].map((tr) => tr.innerText.replace(/\n/g, " | ").slice(0, 110)));
  const lowerBadges = wrows.filter((r) => /\b(failed|cancelled|pending|completed)\b/.test(r));
  pendingWithdrawals = await page.evaluate(() => [...document.querySelectorAll("#suite-main table tbody tr")].filter((tr) => /Pending/.test(tr.innerText)).length);
  ok("REG Finances: withdrawal badges capitalized (no lowercase status words)", lowerBadges.length === 0, `rows=${wrows.length} sample=${wrows[0] ?? "none"} pendingRows=${pendingWithdrawals}`);
  await shot("l5b-finances-1280.png");
  report.finTiles = finTiles;
  report.withdrawalRowsSample = wrows.slice(0, 4);
}
// Coupon Share
{
  const token = await tok();
  const code = "L5BSHARE10";
  const cr = await fetch(`${API}/api/v1/seller/coupons`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ code, kind: "percent", percent: 10, off: 0, min_spend: 0, scope: "store" }) });
  const cj = await cr.json().catch(() => ({}));
  ok("REG Coupon: test coupon created (setup)", cr.status === 200 || cr.status === 201, `status=${cr.status}`);
  await goTab("discounts");
  const shareBtn = await page.$(`[data-do="seller-coupon-share"][data-value="${code}"]`);
  ok("REG Coupon: Share button present", !!shareBtn, shareBtn ? "found" : "MISSING");
  if (shareBtn) {
    await shareBtn.click(); await waitRender(1500);
    const modalText = await page.evaluate(() => document.querySelector("dialog[open]")?.innerText ?? "NO DIALOG");
    ok("REG Coupon: Share modal opens with link + Copy link / Copy code", /Share coupon/.test(modalText) && /Copy link/.test(modalText) && /Copy code/.test(modalText), modalText.slice(0, 280).replace(/\n/g, " | "));
    await shot("l5b-coupon-share-1280.png");
    await page.keyboard.press("Escape");
  }
  const del = await fetch(`${API}/api/v1/seller/coupons/${encodeURIComponent(cj.data?.id ?? "")}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
  ok("REG Coupon: test coupon cleaned up", del.status === 200, `status=${del.status}`);
}
// New product defaults Published
{
  await goTab("products");
  const addBtn = await page.$('[data-do="seller-product-edit"][data-value=""]');
  ok("REG New-product: Add button present", !!addBtn, addBtn ? "found" : "MISSING");
  if (addBtn) {
    await addBtn.click(); await waitRender(1500);
    const sel = await page.evaluate(() => { const s = document.querySelector('dialog[open] select[name="published"]'); return s ? { value: s.value, text: s.options[s.selectedIndex]?.textContent } : null; });
    ok("REG New-product: defaults to Published (KYC-approved)", sel?.value === "yes", JSON.stringify(sel));
    await page.keyboard.press("Escape"); await waitRender(800);
  }
}

// ===== 2. PRODUCT CREATION VIA REAL UI =====
// Helper: create one product through the modal form.
async function createProductViaUI({ name, dept, sub, price, stock }) {
  await goTab("products");
  const addBtn = await page.$('[data-do="seller-product-edit"][data-value=""]');
  if (!addBtn) return { created: false, detail: "no Add button" };
  await addBtn.click(); await waitRender(1500);
  const form = await page.$('dialog[open] form[data-form="seller-product"]');
  if (!form) return { created: false, detail: "modal form did not open" };
  // Basic tab: name, department (+subcategory rebuild), image upload
  await page.fill('dialog[open] input[name="name"]', name);
  await page.selectOption('dialog[open] select[name="category"]', dept);
  await waitRender(600);
  const subOptions = await page.evaluate(() => [...document.querySelectorAll('dialog[open] select[name="subcategory"] option')].map((o) => o.textContent.trim()));
  const subOk = subOptions.includes(sub);
  if (subOk) await page.selectOption('dialog[open] select[name="subcategory"]', { label: sub });
  const fileInput = await page.$('dialog[open] input[name="photoFile"]');
  if (fileInput) await fileInput.setInputFiles(IMG);
  // Price tab: price
  await page.click('dialog[open] [data-ptab-btn="price"]'); await waitRender(400);
  await page.fill('dialog[open] input[name="price"]', String(price));
  // Logistics tab: units
  await page.click('dialog[open] [data-ptab-btn="logistics"]'); await waitRender(400);
  await page.fill('dialog[open] input[name="units"]', String(stock));
  // Other tab: confirm published default
  await page.click('dialog[open] [data-ptab-btn="other"]'); await waitRender(400);
  const pubVal = await page.evaluate(() => document.querySelector('dialog[open] select[name="published"]')?.value);
  // Save
  await page.click('dialog[open] form[data-form="seller-product"] button.solid');
  await waitRender(5000);
  const dialogOpen = await page.evaluate(() => !!document.querySelector("dialog[open]"));
  // Search for it in Products list
  await goTab("products", `&q=${encodeURIComponent(name.slice(0, 30))}`);
  const found = await page.evaluate((n) => {
    const rows = [...document.querySelectorAll("#suite-main table tbody tr")];
    const row = rows.find((r) => r.innerText.includes(n));
    if (!row) return null;
    const img = row.querySelector("img");
    return { text: row.innerText.replace(/\n/g, " | ").slice(0, 220), imgSrc: img?.getAttribute("src")?.slice(0, 120) ?? "NO IMG", status: row.innerText.includes("Active") ? "Active" : row.innerText.includes("Draft") ? "Draft" : "?" };
  }, name);
  return { created: !!found, subOk, subOptions: subOptions.slice(0, 5), pubVal, dialogStillOpen: dialogOpen, found };
}

const stamp = "L5B-" + Date.now().toString().slice(-6);
const testProducts = [
  { name: `${stamp} Audit Day Dress`, dept: "women", sub: "Casual & Day Dresses", price: 1499, stock: 12 },
  { name: `${stamp} Audit Mens Shirt`, dept: "men", sub: "Shirts", price: 999, stock: 8 },
  { name: `${stamp} Audit Headphones`, dept: "tech", sub: "Headphones & Earphones", price: 2499, stock: 5 },
];
const createdIds = [];
for (const p of testProducts) {
  const r = await createProductViaUI(p);
  ok(`CREATE ${p.dept}/${p.sub}: saves via UI + appears in Products list`, r.created === true, `subInList=${r.subOk} pubDefault=${r.pubVal} dialogStillOpen=${r.dialogStillOpen} :: ${JSON.stringify(r.found ?? r.detail ?? r)}`);
  if (r.created) createdIds.push(p.name);
  await shot(`l5b-created-${p.dept}-1280.png`);
}
// Delete test products via UI
for (const p of testProducts) {
  await goTab("products", `&q=${encodeURIComponent(p.name.slice(0, 30))}`);
  const delBtn = await page.$('[data-do="seller-delete"]');
  if (!delBtn) { ok(`DELETE ${p.name}: Delete button present`, false, "no Delete button on search row"); continue; }
  await delBtn.click(); await waitRender(1200);
  const confirmBtn = await page.$('dialog[open] form[data-form="seller-delete"] button.solid');
  ok(`DELETE ${p.name}: confirm modal opens`, !!confirmBtn, confirmBtn ? "found" : "MISSING");
  if (confirmBtn) { await confirmBtn.click(); await waitRender(4000); }
  await goTab("products", `&q=${encodeURIComponent(p.name.slice(0, 30))}`);
  const gone = await page.evaluate((n) => !document.querySelector("#suite-main")?.innerText.includes(n), p.name);
  ok(`DELETE ${p.name}: gone from Products list after UI delete`, gone === true, gone ? "absent" : "STILL PRESENT");
}

// ===== 3. FRESH SWEEP =====
// 3a. Order Manage detail
{
  await goTab("orders");
  const first = await page.evaluate(() => {
    const row = document.querySelector("#suite-main table tbody tr");
    return row ? row.innerText.replace(/\n/g, " | ").slice(0, 200) : "NO ORDERS";
  });
  const manageBtn = await page.$('[data-do="seller-order"]');
  ok("SWEEP Orders: Manage button present on first order", !!manageBtn, first);
  if (manageBtn) {
    await manageBtn.click(); await waitRender(2500);
    const modalText = await page.evaluate(() => document.querySelector("dialog[open]")?.innerText ?? "NO DIALOG");
    const hasStatus = await page.evaluate(() => !!document.querySelector('dialog[open] select[name="status"]'));
    const hasCourier = await page.evaluate(() => !!document.querySelector('dialog[open] select[name="courier"]'));
    const hasTracking = await page.evaluate(() => !!document.querySelector('dialog[open] input[name="tracking"]'));
    const hasPrint = /Print packing slip/.test(modalText);
    const hasFee = /fee|Fee/.test(modalText);
    ok("SWEEP Orders Manage: detail renders (status+courier+tracking+fee+print)", /Manage/.test(modalText) && hasStatus && hasCourier && hasTracking, `status=${hasStatus} courier=${hasCourier} tracking=${hasTracking} print=${hasPrint} fee=${hasFee} :: ${modalText.slice(0, 300).replace(/\n/g, " | ")}`);
    await shot("l5b-order-manage-1280.png");
    await page.keyboard.press("Escape"); await waitRender(800);
  }
}
// 3b. Inventory Adjust / Threshold / History
{
  await goTab("inventory");
  const rowInfo = await page.evaluate(() => {
    const row = document.querySelector("#suite-main table tbody tr");
    return row ? { name: row.innerText.split("\n")[0], stock: row.innerText.replace(/\n/g, " | ").slice(0, 120) } : null;
  });
  // Adjust: set same stock value, expect "Inventory updated."
  const adjBtn = await page.$('[data-do="seller-stock"]');
  ok("SWEEP Inventory: Adjust button present", !!adjBtn, JSON.stringify(rowInfo));
  if (adjBtn) {
    await adjBtn.click(); await waitRender(1200);
    const cur = await page.evaluate(() => document.querySelector('dialog[open] input[name="units"]')?.value);
    await page.click('dialog[open] form[data-form="seller-stock"] button.solid');
    await waitRender(3500);
    const t = await mainText();
    // toast text lives in a notification area; check page text for the toast
    const toast = await page.evaluate(() => document.body.innerText.includes("Inventory updated"));
    ok("SWEEP Inventory Adjust: save same stock → 'Inventory updated.'", toast === true, `curStock=${cur} toastFound=${toast}`);
    await shot("l5b-inventory-adjust-1280.png");
  }
  // Threshold
  await goTab("inventory");
  const thrBtn = await page.$('[data-do="seller-threshold"]');
  if (thrBtn) {
    await thrBtn.click(); await waitRender(1200);
    const mt = await page.evaluate(() => document.querySelector("dialog[open]")?.innerText ?? "NO DIALOG");
    ok("SWEEP Inventory Threshold: explains fixed 5-unit threshold", /fixed|5 units/.test(mt), mt.slice(0, 200).replace(/\n/g, " | "));
    await page.keyboard.press("Escape"); await waitRender(600);
  } else ok("SWEEP Inventory Threshold: button present", false, "MISSING");
  // History
  await goTab("inventory");
  const histBtn = await page.$('[data-do="seller-stock-history"]');
  if (histBtn) {
    await histBtn.click(); await waitRender(1200);
    const mt = await page.evaluate(() => document.querySelector("dialog[open]")?.innerText ?? "NO DIALOG");
    ok("SWEEP Inventory History: modal renders (empty-state or entries)", /Stock history/.test(mt), mt.slice(0, 220).replace(/\n/g, " | "));
    await shot("l5b-inventory-history-1280.png");
    await page.keyboard.press("Escape");
  } else ok("SWEEP Inventory History: button present", false, "MISSING");
}
// 3c. Shipping template creation (+ cleanup delete)
{
  await goTab("shipping");
  const addBtn = await page.$('[data-do="seller-template-new"]');
  ok("SWEEP Shipping: Add template button present", !!addBtn, addBtn ? "found" : "MISSING");
  if (addBtn) {
    await addBtn.click(); await waitRender(1200);
    await page.fill('dialog[open] input[name="name"]', "L5B Audit Template");
    await page.fill('dialog[open] input[name="dhakaRate"]', "70");
    await page.fill('dialog[open] input[name="outsideRate"]', "130");
    await page.click('dialog[open] form[data-form="seller-template"] button.solid');
    await waitRender(2500);
    const t = await mainText();
    const appears = t.includes("L5B Audit Template");
    ok("SWEEP Shipping: template saves and appears in list", appears === true, appears ? "row present" : t.slice(0, 200).replace(/\n/g, " | "));
    await shot("l5b-shipping-template-1280.png");
    if (appears) {
      const delBtn = await page.$('[data-do="seller-template-delete"]');
      if (delBtn) { await delBtn.click(); await waitRender(2000); }
      const t2 = await mainText();
      ok("SWEEP Shipping: test template deleted afterwards", !t2.includes("L5B Audit Template"), "cleanup done");
    }
  }
}
// 3d. Settings save/toggle round-trip (weekly summary), verify server-side
{
  await goTab("settings");
  const before = await page.evaluate(() => {
    const f = document.querySelector('form[data-form="seller-settings"]');
    const weekly = f?.querySelector('input[name="weekly"]');
    return { weeklyChecked: weekly?.checked ?? null, serverNote: document.querySelector("#suite-main")?.innerText.includes("Saved to your account") };
  });
  const token = await tok();
  const srvBefore = await (await fetch(`${API}/api/v1/users/me/notifications`, { headers: { Authorization: `Bearer ${token}` } })).json().catch(() => ({}));
  // flip weekly
  await page.evaluate(() => { const w = document.querySelector('form[data-form="seller-settings"] input[name="weekly"]'); if (w) w.click(); });
  await page.click('form[data-form="seller-settings"] button.solid');
  await waitRender(3000);
  await goTab("settings");
  const after = await page.evaluate(() => document.querySelector('form[data-form="seller-settings"] input[name="weekly"]')?.checked ?? null);
  const srvAfter = await (await fetch(`${API}/api/v1/users/me/notifications`, { headers: { Authorization: `Bearer ${token}` } })).json().catch(() => ({}));
  ok("SWEEP Settings: weekly pref flip survives reload (server-side)", after === !before.weeklyChecked && srvAfter?.data?.weekly_summary === after, `before=${before.weeklyChecked} afterReload=${after} serverWeekly=${srvAfter?.data?.weekly_summary} serverNote=${before.serverNote}`);
  // restore original
  await page.evaluate(() => { const w = document.querySelector('form[data-form="seller-settings"] input[name="weekly"]'); if (w) w.click(); });
  await page.click('form[data-form="seller-settings"] button.solid');
  await waitRender(3000);
  await goTab("settings");
  const restored = await page.evaluate(() => document.querySelector('form[data-form="seller-settings"] input[name="weekly"]')?.checked ?? null);
  ok("SWEEP Settings: weekly pref restored to original value", restored === before.weeklyChecked, `restored=${restored} original=${before.weeklyChecked}`);
  await shot("l5b-settings-1280.png");
  report.settingsBefore = { ...before, server: srvBefore?.data ?? null };
  report.settingsAfter = { after, server: srvAfter?.data ?? null };
}
// 3e. Product search beyond page 1 + sort options
{
  const token = await tok();
  const res = await fetch(`${API}/api/v1/seller/products?per_page=20&page=5`, { headers: { Authorization: `Bearer ${token}` } });
  const j = await res.json();
  const probeName = j.items?.[0]?.name ?? "";
  if (probeName) {
    await goTab("products", `&q=${encodeURIComponent(probeName.slice(0, 20))}`);
    const found = await page.evaluate((n) => document.querySelector("#suite-main")?.innerText.includes(n), probeName);
    ok("SWEEP Products search: finds listing from beyond page 1", found === true, `searched "${probeName.slice(0, 20)}" found=${found}`);
  } else ok("SWEEP Products search: finds listing from beyond page 1", false, "no page-5 product from API");
  // sort price-asc
  await goTab("products", "&sort=price-asc");
  const asc = await page.evaluate(() => [...document.querySelectorAll("#suite-main table tbody tr")].map((tr) => { const m = tr.innerText.match(/৳([\d,]+)/); return m ? Number(m[1].replace(/,/g, "")) : null; }).filter((x) => x != null));
  const ascSorted = asc.every((v, i) => i === 0 || asc[i - 1] <= v);
  ok("SWEEP Products sort price low→high is ordered", ascSorted === true && asc.length >= 2, `first5=${asc.slice(0, 5).join(",")}`);
  await goTab("products", "&sort=price-desc");
  const desc = await page.evaluate(() => [...document.querySelectorAll("#suite-main table tbody tr")].map((tr) => { const m = tr.innerText.match(/৳([\d,]+)/); return m ? Number(m[1].replace(/,/g, "")) : null; }).filter((x) => x != null));
  const descSorted = desc.every((v, i) => i === 0 || desc[i - 1] >= v);
  ok("SWEEP Products sort price high→low is ordered", descSorted === true && desc.length >= 2, `first5=${desc.slice(0, 5).join(",")}`);
  await shot("l5b-products-sort-desc-1280.png");
}
// 3f. Withdrawal Cancel path — only if a pending withdrawal exists
{
  ok("SWEEP Withdrawal Cancel: pending withdrawal exists to test", pendingWithdrawals > 0, pendingWithdrawals > 0 ? `${pendingWithdrawals} pending row(s)` : "NO pending withdrawals exist — cancel path NOT tested (per task: do not create one)");
  if (pendingWithdrawals > 0) {
    await goTab("finances");
    const cancelBtn = await page.$('[data-do="seller-withdrawal-cancel"]');
    ok("SWEEP Withdrawal Cancel: Cancel button present on pending row", !!cancelBtn, cancelBtn ? "found" : "MISSING");
  }
}
// 3g. Low-stock follow-up: Products chip vs Inventory filter=low total vs Overview
{
  await goTab("overview");
  const ov = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    const m = t.match(/(\d+) products? low on stock/);
    return { alert: m ? m[0] : null, snippet: t.slice(0, 300) };
  });
  const ovLow = ov.alert ? Number(ov.alert.match(/(\d+)/)[1]) : null;
  report.lowStock = { productsChip: chips["Low stock"] ?? null, inventoryFilterLowTotal: invLowTotal, overviewAlert: ovLow, inventoryTotal: invTotal };
  const agree = chips["Low stock"] === invLowTotal && invLowTotal === ovLow;
  ok("FOLLOW-UP Low stock: Products chip == Inventory low total == Overview alert", agree === true, `chip=${chips["Low stock"]} invLow=${invLowTotal} overview=${ovLow}`);
  await shot("l5b-overview-1280.png");
}

// ===== global errors =====
const hfFails = failedReqs.filter((f) => f.includes("huggingface"));
const nonHfFails = failedReqs.filter((f) => !f.includes("huggingface") && !f.includes("/api/v1/auth/me"));
ok("GLOBAL: zero JS page errors", pageErrors.length === 0, pageErrors.join(" ;; ") || "none");
ok("GLOBAL: zero /market-assets/products/* requests", webp404.length === 0, webp404.join(" ;; ") || "none");
ok("GLOBAL: zero non-HF, non-auth-me failed requests", nonHfFails.length === 0, `nonHF=${nonHfFails.length} ${nonHfFails.slice(0, 5).join(" ;; ")} || hfFails=${hfFails.length} (VM egress)`);

fs.writeFileSync(`${OUT}/l5b-audit.json`, JSON.stringify({ ...report, pageErrors, failedReqs, webp404, createdTestProducts: createdIds }, null, 2));
console.log("wrote", `${OUT}/l5b-audit.json`);
await browser.close();
const fails = report.checks.filter((c) => !c.pass).length;
console.log(`RESULT: ${report.checks.length - fails}/${report.checks.length} checks passed`);
process.exit(fails ? 1 : 0);
