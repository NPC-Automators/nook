// V2 Loop 19 — final verification after the "Request payout" label fix.
// 1) Inventory exact-name search (precise selector) + Adjust E2E on the
//    searched row at 1280px and 390px.
// 2) Finances: tab button now "Request payout", modal title + submit match,
//    create 100 BDT payout via UI then cancel via UI.
// Usage: node scan/render-diag/v2-verify.mjs
import { chromium } from "playwright-core";
import fs from "node:fs";

const API = "http://127.0.0.1:3001";
const WEB = "http://127.0.0.1:3000";
const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const OUT = `${DIR}/v2-verify.json`;
const results = {};
const ok = (k, v) => { results[k] = v; console.log(`${v === true || (typeof v === "string" && v.startsWith("PASS")) ? "PASS" : "CHECK"} ${k}: ${JSON.stringify(v)}`); };

async function req(method, path, token, body) {
  const res = await fetch(API + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, text: text.slice(0, 300) };
}

const PRODUCT = "Gold Metal Hair Claw Clip";
const PRODUCT_ID = "ea11c3ba-f35e-43f2-a7c6-85caf77c2733";

const login = await req("POST", "/api/v1/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
if (login.status !== 200) throw new Error("seller login failed: " + login.text);
const tok = login.json.data.token;
ok("seller-login", login.status === 200);

const stockOf = async () => (await req("GET", `/api/v1/seller/inventory?q=${encodeURIComponent(PRODUCT)}&per_page=5`, tok)).json?.items?.[0]?.stock;
const baseStock = await stockOf();
ok("clip-stock-baseline", baseStock);

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const errs = [];
async function newPage(width, height) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push(`PAGEERROR: ${String(e).slice(0, 200)}`));
  page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface") && !m.text().includes("ERR_TUNNEL")) errs.push(`CONSOLE: ${m.text().slice(0, 200)}`); });
  await page.goto(`${WEB}/commerce.html?view=seller`, { waitUntil: "domcontentloaded" });
  await page.evaluate((t) => localStorage.setItem("nook-token", t), tok);
  await page.evaluate(() => localStorage.removeItem("nook-market-seller-api-cache"));
  return { ctx, page };
}
async function invState(page) {
  return await page.evaluate(() => {
    const main = document.querySelector("#suite-main") ?? document.body;
    const rows = [...main.querySelectorAll("table tbody tr")];
    return { url: location.href, rowCount: rows.length, adjustCount: [...main.querySelectorAll('button[data-do="seller-stock"]')].length, hasClip: main.innerText.includes("Gold Metal Hair Claw Clip") };
  });
}
async function searchClip(page) {
  await page.goto(`${WEB}/commerce.html?view=seller&tab=inventory`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3500);
  await page.fill('form.seller-filters:not(.seller-search) input[name="q"]', PRODUCT);
  await page.click('form.seller-filters:not(.seller-search) button[type="submit"]');
  const t0 = Date.now();
  let s = await invState(page);
  while (!s.hasClip && Date.now() - t0 < 12000) { await page.waitForTimeout(400); s = await invState(page); }
  return s;
}

// --- 1280px: search + Adjust E2E on the searched row -------------------------
const { ctx: ctx1280, page } = await newPage(1280, 900);
let s = await searchClip(page);
ok("1280-search-exact", s.hasClip && s.rowCount === 1 && s.adjustCount === 1 ? "PASS" : JSON.stringify(s));
await page.screenshot({ path: `${DIR}/v2-after-inventory-search-1280.png` });

await page.click('button[data-do="seller-stock"]');
await page.waitForTimeout(1200);
let modalOpen = await page.evaluate(() => document.body.innerText.includes("Adjust inventory"));
ok("1280-adjust-modal", modalOpen ? "PASS" : "modal did not open");
const unitsInput = await page.$('form[data-form="seller-stock"] input[name="units"]');
const curUnits = Number(await unitsInput.inputValue());
await unitsInput.fill(String(curUnits + 1));
await page.click('form[data-form="seller-stock"] button.solid');
await page.waitForTimeout(2500);
ok("1280-adjust-save", (await stockOf()) === curUnits + 1 ? `PASS stock ${curUnits}->${curUnits + 1}` : `stock=${await stockOf()} expected=${curUnits + 1}`);
// restore via the UI again (same searched row)
s = await searchClip(page);
await page.click('button[data-do="seller-stock"]');
await page.waitForTimeout(1200);
const unitsInput2 = await page.$('form[data-form="seller-stock"] input[name="units"]');
await unitsInput2.fill(String(baseStock));
await page.click('form[data-form="seller-stock"] button.solid');
await page.waitForTimeout(2500);
ok("1280-adjust-restore-ui", (await stockOf()) === baseStock ? `PASS restored ${baseStock} via UI` : `stock=${await stockOf()} expected=${baseStock}`);

// --- 1280px: Finances label + payout create/cancel via UI -------------------
await page.goto(`${WEB}/commerce.html?view=seller&tab=finances`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
const finLabels = await page.evaluate(() => {
  const main = document.querySelector("#suite-main") ?? document.body;
  const btns = [...main.querySelectorAll('button[data-do="seller-withdraw"]')].map((b) => b.innerText.trim());
  return { withdrawBtns: btns, hasWithdrawLabel: [...main.querySelectorAll("button")].some((b) => b.innerText.trim() === "Withdraw"), text: main.innerText.slice(0, 400) };
});
ok("1280-finances-button-label", finLabels.withdrawBtns.length === 1 && finLabels.withdrawBtns[0] === "Request payout" && !finLabels.hasWithdrawLabel ? "PASS" : JSON.stringify(finLabels.withdrawBtns));
await page.screenshot({ path: `${DIR}/v2-after-finances-1280.png` });

const fin = await req("GET", "/api/v1/seller/finances", tok);
const available = fin.json?.data?.available ?? fin.json?.available ?? null;
ok("finances-available", available);
await page.click('button[data-do="seller-withdraw"]');
await page.waitForTimeout(1200);
const payoutModal = await page.evaluate(() => {
  const form = document.querySelector('form[data-form="seller-payout"]');
  if (!form) return null;
  return { submitText: form.querySelector('button[type="submit"]')?.innerText.trim(), titleNear: form.closest("[role='dialog'],.modal,.drawer,section")?.innerText.slice(0, 120) ?? document.body.innerText.slice(0, 200) };
});
ok("1280-payout-modal", payoutModal && payoutModal.submitText === "Request payout" ? `PASS submit="${payoutModal.submitText}"` : JSON.stringify(payoutModal));
await page.fill('form[data-form="seller-payout"] input[name="amount"]', "100");
await page.click('form[data-form="seller-payout"] button.solid');
await page.waitForTimeout(2500);
const wds = await req("GET", "/api/v1/seller/finances/withdrawals?per_page=100", tok);
const mine = (wds.json?.items ?? wds.json?.data ?? []).filter((w) => w.status === "pending" && Number(w.amount) === 100);
const ref = mine.length ? mine[mine.length - 1].reference ?? mine[mine.length - 1].id : null;
ok("1280-payout-created", ref ? `PASS ref=${ref} pendingCount100=${mine.length}` : `no pending 100 withdrawal; resp=${JSON.stringify(wds.json)?.slice(0, 200)}`);
await page.screenshot({ path: `${DIR}/v2-after-payout-created-1280.png` });
if (ref) {
  await page.goto(`${WEB}/commerce.html?view=seller&tab=finances`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const cancelBtn = await page.$(`button[data-do="seller-withdrawal-cancel"][data-value="${ref}"]`);
  ok("1280-payout-cancel-btn", cancelBtn ? "PASS" : "FAIL: no Cancel button for " + ref);
  if (cancelBtn) {
    await cancelBtn.click();
    await page.waitForTimeout(2500);
    const wds2 = await req("GET", "/api/v1/seller/finances/withdrawals?per_page=100", tok);
    const row = (wds2.json?.items ?? wds2.json?.data ?? []).find((w) => (w.reference ?? w.id) === ref);
    ok("1280-payout-cancelled", row?.status === "cancelled" ? "PASS" : `status=${row?.status}`);
  }
}
await page.screenshot({ path: `${DIR}/v2-after-payout-cancelled-1280.png` });
await ctx1280.close();

// --- 390px: search + finances label ------------------------------------------
const { ctx: ctx390, page: page390 } = await newPage(390, 844);
s = await searchClip(page390);
ok("390-search-exact", s.hasClip && s.rowCount === 1 && s.adjustCount === 1 ? "PASS" : JSON.stringify(s));
await page390.screenshot({ path: `${DIR}/v2-after-inventory-search-390.png` });
await page390.goto(`${WEB}/commerce.html?view=seller&tab=finances`, { waitUntil: "domcontentloaded" });
await page390.waitForTimeout(4000);
const fin390 = await page390.evaluate(() => {
  const main = document.querySelector("#suite-main") ?? document.body;
  const btn = main.querySelector('button[data-do="seller-withdraw"]');
  const r = btn?.getBoundingClientRect();
  return { label: btn?.innerText.trim(), btnRight: r ? Math.round(r.right) : null, viewportW: innerWidth, overflowX: document.documentElement.scrollWidth > innerWidth };
});
ok("390-finances-button-label", fin390.label === "Request payout" && fin390.btnRight <= 390 && !fin390.overflowX ? "PASS" : JSON.stringify(fin390));
await page390.screenshot({ path: `${DIR}/v2-after-finances-390.png` });
await ctx390.close();

await browser.close();
const finalStock = await stockOf();
ok("final-clip-stock", finalStock === baseStock ? `PASS ${finalStock}` : `MISMATCH ${finalStock} vs ${baseStock}`);
ok("page-errors", errs.length === 0 ? "PASS (0)" : errs);
fs.writeFileSync(OUT, JSON.stringify({ product: PRODUCT, baseStock, finalStock, results, errs }, null, 2));
console.log("wrote", OUT);
