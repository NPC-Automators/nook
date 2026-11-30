// L4-F2 verify: seller-frontend fixes (KYC blank, coupon Share, product
// thumbnails, Products/Inventory pagination + chips, Customers,
// Pending caption, Published default, withdrawal badge casing).
// Real Chromium render against local :3000/:3001. Demo login uses the
// real one-click demo-login button in the browser.
import { chromium } from "playwright-core";
import fs from "node:fs";

const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const report = { tag: "l4f2", checks: [] };
const ok = (name, pass, detail) => {
  report.checks.push({ name, pass, detail: String(detail ?? "").slice(0, 500) });
  console.log(`${pass ? "PASS" : "FAIL"} ${name} :: ${String(detail ?? "").slice(0, 300)}`);
};

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
/* Thumbnail-src check only: the L4-C global img-fallback (capture-phase
   error listener in suite-data.js) swaps any failed <img> for the
   "Image unavailable" block — and in THIS VM's Chromium every
   Hugging Face load fails (egress proxy refuses CONNECT), so real
   thumbnails would be swapped before they can be counted. Pre-setting
   __nookImgFallbackInstalled keeps the listener off in this probe
   context only, so the emitted <img src>s can be counted; the
   fallback itself is untouched and verified separately by the L4-C
   worker. The emitted URLs are curl-checked for 200 outside the
   browser. */
await ctx.addInitScript(() => { window.__nookImgFallbackInstalled = true; });
const page = await ctx.newPage();
const pageErrors = [];
const consoleErrors = [];
const failedReqs = [];
const webp404 = [];
page.on("pageerror", (e) => pageErrors.push(String(e).split("\n")[0].slice(0, 240)));
page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text().slice(0, 200)); });
page.on("response", (r) => {
  if (r.status() >= 400) failedReqs.push(`${r.status()} ${r.url().slice(0, 160)}`);
  if (r.url().includes("/market-assets/products/")) webp404.push(`${r.status()} ${r.url().slice(0, 160)}`);
});
page.on("requestfailed", (r) => failedReqs.push(`FAILED ${r.url().slice(0, 160)} :: ${(r.failure()?.errorText ?? "").slice(0, 60)}`));

const mainText = () => page.evaluate(() => document.querySelector("#suite-main")?.innerText ?? "");
const waitRender = async (ms = 3500) => page.waitForTimeout(ms);

// --- demo login via the real one-click button ---
await page.goto(`${B}/commerce.html?view=seller`, { waitUntil: "domcontentloaded" });
await waitRender(4000);
const demoBtn = await page.$('[data-do="seller-demo-login"]');
ok("demo-login button present (logged out)", !!demoBtn, demoBtn ? "found" : "MISSING");
if (demoBtn) {
  await demoBtn.click();
  await waitRender(5000);
  const t = await mainText();
  ok("demo login lands on Seller Center as Demo Store", /Demo Store/.test(t) && /Overview/.test(t), t.slice(0, 200).replace(/\n/g, " | "));
}

// helper: go to a seller tab (full navigation) and return main text
async function goTab(tab, extra = "") {
  await page.goto(`${B}/commerce.html?view=seller&tab=${tab}${extra}`, { waitUntil: "domcontentloaded" });
  await waitRender(4000);
  return mainText();
}

// --- 1. KYC Verification tab (5 docs, no pageerror) ---
{
  const t = await goTab("verification");
  const rows = await page.evaluate(() => [...document.querySelectorAll("#suite-main table tbody tr")].length);
  const docNames = await page.evaluate(() => [...document.querySelectorAll("#suite-main table tbody tr td")].map((td) => td.textContent.trim()).join(" | ").slice(0, 300));
  ok("KYC tab renders docs table (5 docs)", rows === 5, `rows=${rows} :: ${docNames}`);
  ok("KYC tab shows Verified seller status", /Verified seller/.test(t), t.slice(0, 160).replace(/\n/g, " | "));
  await page.screenshot({ path: `${OUT}/l4f2-verification-1280.png`, fullPage: true });
}

// --- 3+4. Products tab: thumbnails, chips, pagination ---
let productsPage1Ids = [];
{
  const t = await goTab("products");
  const info = await page.evaluate(() => {
    const imgs = [...document.querySelectorAll("#suite-main table img")];
    const placeholders = [...document.querySelectorAll("#suite-main .product-no-image")].length;
    const rows = [...document.querySelectorAll("#suite-main table tbody tr")];
    return {
      imgCount: imgs.length,
      imgSrcs: imgs.slice(0, 3).map((i) => i.getAttribute("src")?.slice(0, 110)),
      webpFallback: imgs.filter((i) => (i.getAttribute("src") ?? "").includes("/market-assets/products/")).length,
      placeholders,
      rowCount: rows.length,
      pager: document.querySelector(".orders-pager")?.innerText.replace(/\n/g, " ") ?? "NO PAGER",
    };
  });
  productsPage1Ids = await page.evaluate(() => [...document.querySelectorAll("#suite-main table tbody tr")].map((tr) => tr.innerText.slice(0, 60)));
  const chips = (t.match(/(Active|Draft|Low stock|Out of stock): \d+/g) ?? []).join(", ");
  ok("Products tab shows 20 rows/page with pager", info.rowCount === 20 && /Page 1 of \d+/.test(info.pager), `rows=${info.rowCount} :: ${info.pager} :: chips: ${chips}`);
  ok("Products thumbnails use real image URLs (no /market-assets/products fallback)", info.imgCount > 0 && info.webpFallback === 0, `imgs=${info.imgCount} placeholders=${info.placeholders} src0=${info.imgSrcs[0] ?? "none"}`);
  await page.screenshot({ path: `${OUT}/l4f2-products-1280.png`, fullPage: true });
  // page 2 differs from page 1
  await goTab("products", "&page=2");
  const p2 = await page.evaluate(() => ({
    rows: document.querySelectorAll("#suite-main table tbody tr").length,
    first: document.querySelector("#suite-main table tbody tr")?.innerText.slice(0, 60) ?? "",
    pager: document.querySelector(".orders-pager")?.innerText.replace(/\n/g, " ") ?? "NO PAGER",
  }));
  ok("Products page 2 renders different rows", p2.rows === 20 && /Page 2 of/.test(p2.pager) && p2.first !== productsPage1Ids[0], `rows=${p2.rows} :: ${p2.pager} :: first=${p2.first.slice(0, 60)}`);
  // status filter goes to the server: out-of-stock filter
  await goTab("products", "&status=out");
  const outInfo = await page.evaluate(() => ({
    rows: document.querySelectorAll("#suite-main table tbody tr").length,
    pager: document.querySelector(".orders-pager")?.innerText.replace(/\n/g, " ") ?? "",
  }));
  ok("Products status=out filter renders (server-side)", outInfo.rows >= 1, `rows=${outInfo.rows} :: ${outInfo.pager}`);
  // search reaches past page 1: pick a product name from page 2 via API, search for it
  const tok = await page.evaluate(() => localStorage.getItem("nook-token"));
  const res = await fetch(`${API}/api/v1/seller/products?per_page=20&page=5`, { headers: { Authorization: `Bearer ${tok}` } });
  const j = await res.json();
  const probeName = j.items?.[0]?.name ?? "";
  if (probeName) {
    await goTab("products", `&q=${encodeURIComponent(probeName.slice(0, 20))}`);
    const found = await page.evaluate((n) => document.querySelector("#suite-main")?.innerText.includes(n), probeName);
    ok("Products search finds a listing from beyond page 1 (server-side)", found === true, `searched "${probeName.slice(0, 20)}" found=${found}`);
  }
}

// --- 4b. Inventory tab pagination ---
{
  await goTab("inventory");
  const info = await page.evaluate(() => ({
    rows: document.querySelectorAll("#suite-main table tbody tr").length,
    pager: document.querySelector(".orders-pager")?.innerText.replace(/\n/g, " ") ?? "NO PAGER",
  }));
  ok("Inventory tab paginated (20 rows, pager)", info.rows === 20 && /Page 1 of \d+/.test(info.pager), `rows=${info.rows} :: ${info.pager}`);
  await goTab("inventory", "&filter=out");
  const outInfo = await page.evaluate(() => ({
    rows: document.querySelectorAll("#suite-main table tbody tr").length,
    pager: document.querySelector(".orders-pager")?.innerText.replace(/\n/g, " ") ?? "",
    allZero: [...document.querySelectorAll("#suite-main table tbody tr")].every((tr) => /Out of stock/.test(tr.innerText)),
  }));
  ok("Inventory filter=out shows only out-of-stock rows", outInfo.rows >= 1 && outInfo.allZero, `rows=${outInfo.rows} allZero=${outInfo.allZero} :: ${outInfo.pager}`);
  await page.screenshot({ path: `${OUT}/l4f2-inventory-1280.png`, fullPage: true });
}

// --- 5. Customers tab: real buyers from orders ---
{
  const t = await goTab("customers");
  const info = await page.evaluate(() => ({
    rows: document.querySelectorAll("#suite-main table tbody tr").length,
    first: document.querySelector("#suite-main table tbody tr")?.innerText.replace(/\n/g, " | ").slice(0, 200) ?? "",
  }));
  ok("Customers tab lists real buyers (not empty)", info.rows > 0, `rows=${info.rows} :: ${info.first}`);
  await page.screenshot({ path: `${OUT}/l4f2-customers-1280.png`, fullPage: true });
}

// --- 6+8. Finances: Pending caption + withdrawal badge casing ---
{
  const t = await goTab("finances");
  const tiles = await page.evaluate(() => [...document.querySelectorAll("#suite-main .metric")].map((m) => m.innerText.replace(/\n/g, " | ")));
  const pending = tiles.find((x) => x.startsWith("Pending balance")) ?? "";
  ok("Pending-balance tile has its own correct caption", /placed, confirmed, shipped or delivered/.test(pending) && !/^Pending balance \| .*Completed orders · fee/.test(pending), pending.slice(0, 240));
  const wrows = await page.evaluate(() => [...document.querySelectorAll("#suite-main table tbody tr")].map((tr) => tr.innerText.replace(/\n/g, " | ").slice(0, 120)));
  const failedRow = wrows.find((r) => /618/.test(r)) ?? "";
  const cancelledRows = wrows.filter((r) => /Cancelled/.test(r)).length;
  ok("Withdrawals badges capitalized (Failed, not lowercase failed)", /Failed/.test(failedRow) && !/failed/.test(failedRow.replace("Failed", "")) && cancelledRows >= 1, `failedRow=${failedRow} :: cancelledRows=${cancelledRows}`);
  await page.screenshot({ path: `${OUT}/l4f2-finances-1280.png`, fullPage: true });
}

// --- 2. Coupon Share: create a real coupon via API, click Share in the browser ---
{
  const tok = await page.evaluate(() => localStorage.getItem("nook-token"));
  const code = "L4F2SHARE10";
  const cr = await fetch(`${API}/api/v1/seller/coupons`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
    body: JSON.stringify({ code, kind: "percent", percent: 10, off: 0, min_spend: 0, scope: "store" }),
  });
  const cj = await cr.json();
  ok("test coupon created via seller API", cr.status === 201 || cr.status === 200, `status=${cr.status} ${JSON.stringify(cj).slice(0, 120)}`);
  await goTab("discounts");
  const shareBtn = await page.$(`[data-do="seller-coupon-share"][data-value="${code}"]`);
  ok("Share button present on the real coupon", !!shareBtn, shareBtn ? "found" : "MISSING");
  if (shareBtn) {
    await shareBtn.click();
    await waitRender(1500);
    const modalText = await page.evaluate(() => document.querySelector("dialog[open]")?.innerText ?? "NO DIALOG");
    const hasCopy = await page.evaluate(() => !!document.querySelector('dialog[open] [data-do="seller-coupon-copy-link"]'));
    ok("Share modal opens with link + Copy link / Copy code", /Share coupon/.test(modalText) && /Copy link/.test(modalText) && /Copy code/.test(modalText) && hasCopy, modalText.slice(0, 260).replace(/\n/g, " | "));
    await page.screenshot({ path: `${OUT}/l4f2-coupon-share-1280.png`, fullPage: true });
    await page.keyboard.press("Escape");
  }
  // cleanup: hard-delete the never-redeemed test coupon
  const del = await fetch(`${API}/api/v1/seller/coupons/${encodeURIComponent(cj.data?.id ?? "")}`, { method: "DELETE", headers: { Authorization: `Bearer ${tok}` } });
  const dj = await del.json().catch(() => ({}));
  ok("test coupon cleaned up (hard-deleted)", del.status === 200 && dj.data?.deleted === true, `status=${del.status} ${JSON.stringify(dj).slice(0, 120)}`);
}

// --- 7. New product defaults to Published for KYC-approved seller ---
{
  await goTab("products");
  const addBtn = await page.$('[data-do="seller-product-edit"][data-value=""]');
  ok("Add product button present", !!addBtn, addBtn ? "found" : "MISSING");
  if (addBtn) {
    await addBtn.click();
    await waitRender(1500);
    const sel = await page.evaluate(() => {
      const s = document.querySelector('dialog[open] select[name="published"]');
      return s ? { value: s.value, selectedText: s.options[s.selectedIndex]?.textContent } : null;
    });
    ok("New product defaults to Published (KYC approved)", sel?.value === "yes", JSON.stringify(sel));
    await page.screenshot({ path: `${OUT}/l4f2-new-product-1280.png`, fullPage: true });
    await page.keyboard.press("Escape");
  }
}

// --- 1b. zero-docs branch (KYC read stubbed to empty docs, render-only check) ---
{
  const tok2 = await page.evaluate(() => localStorage.getItem("nook-token"));
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx2.addInitScript((t) => { localStorage.setItem("nook-token", t); }, tok2);
  const p2 = await ctx2.newPage();
  const errs2 = [];
  p2.on("pageerror", (e) => errs2.push(String(e).split("\n")[0].slice(0, 200)));
  await p2.route("**/api/v1/seller/kyc", (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ data: { store_id: "demo-store", status: "pending", rejection_reason: null, submitted_at: null, reviewed_at: null, reviewed_by: null, updated_at: "2026-11-30 00:00:00", documents: [], missing_kinds: ["nid_front", "nid_back", "owner_photo", "verification_video", "store_certificate"], can_resubmit: false } }),
  }));
  await p2.goto(`${B}/commerce.html?view=seller&tab=verification`, { waitUntil: "domcontentloaded" });
  await p2.waitForTimeout(4000);
  const t2 = await p2.evaluate(() => document.querySelector("#suite-main")?.innerText ?? "");
  ok("Zero-docs branch shows 'No documents uploaded yet' (stubbed KYC read)", /No documents uploaded yet/.test(t2) && errs2.length === 0, `pageerrors=${errs2.length} :: ${t2.slice(0, 200).replace(/\n/g, " | ")}`);
  await p2.screenshot({ path: `${OUT}/l4f2-verification-nodocs-1280.png`, fullPage: true });
  await ctx2.close();
}

// --- global: page errors + 404s ---
// JS exceptions must be zero. Console resource errors are reported
// separately: the /auth/me 401 is the pre-existing logged-out boot
// probe (W5-documented, not a page break) and Hugging Face failures
// are the VM-egress limit (L4-A proved all catalog image URLs 200
// server-side); neither is a failure of this fix batch.
const hfFails = failedReqs.filter((f) => f.includes("huggingface"));
const nonHfFails = failedReqs.filter((f) => !f.includes("huggingface") && !f.includes("/api/v1/auth/me"));
const knownConsole = consoleErrors.filter((c) => c.includes("huggingface") || c.includes("ERR_TUNNEL") || c.includes("/api/v1/auth/me"));
const otherConsole = consoleErrors.filter((c) => !knownConsole.includes(c));
ok("Zero JS page errors across all visited tabs", pageErrors.length === 0, pageErrors.join(" ;; ") || "none");
ok("Zero /market-assets/products/* requests (old 404 fallback gone)", webp404.length === 0, webp404.join(" ;; ") || "none");
ok("Zero non-HF, non-auth-me failed requests", nonHfFails.length === 0, `nonHF=${nonHfFails.length} ${nonHfFails.slice(0, 5).join(" ;; ")} || hfFails=${hfFails.length} (VM egress) || knownConsole=${knownConsole.length} (HF egress + logged-out /auth/me 401) || otherConsole=${otherConsole.length} ${otherConsole.slice(0, 3).join(" ;; ")}`);

fs.writeFileSync(`${OUT}/l4f2-verify.json`, JSON.stringify({ ...report, pageErrors, consoleErrors, failedReqs, webp404 }, null, 2));
console.log("wrote", `${OUT}/l4f2-verify.json`);
await browser.close();
const fails = report.checks.filter((c) => !c.pass).length;
console.log(`RESULT: ${report.checks.length - fails}/${report.checks.length} checks passed`);
process.exit(fails ? 1 : 0);
