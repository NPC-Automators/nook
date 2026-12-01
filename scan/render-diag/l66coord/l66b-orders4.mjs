// L66-B orders follow-up: placed -> shipped via UI (correct order_number field).
// The l66b-extra orders probe used o.number (null in the API list shape);
// the real field is order_number. Hand-verified re-probe in the real browser.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/l66coord/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 66, lane: "B-seller-orders4", errors: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
out.demoLogin = demo.status;
const list = await api("GET", "/seller/orders?per_page=100", STOK);
const items = list.j.items ?? [];
// L66-coord: target THIS loop's own placeorder order (read from file), not any
// other lane's placed order that may be sitting on demo-store.
let targetNum = null;
try { targetNum = JSON.parse(fs.readFileSync(OUT + "l66b-placeorder.json", "utf8")).orderFlow?.checkout?.orderNo ?? null; } catch (e) {}
const placed = (targetNum ? items.find((o) => o.order_number === targetNum && o.status === "placed") : null) ?? items.find((o) => o.status === "placed");
out.targetNum = targetNum;
out.placed = placed ? { id: placed.id, number: placed.order_number, status: placed.status, buyer: placed.recipient } : null;
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(({ t }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: STOK });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
await page.goto(B + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
await sleep(3500);
// L66 note: the API-first placed order may sit beyond page 1 of the
// newest-first table (20/page). Narrow via the status filter so its row is visible.
await page.selectOption("#suite-main select[name='status']", "placed").catch(() => {});
// The filter only applies via the "Apply filters" submit button (diag2: changing
// the select alone fires no request and leaves the table unchanged).
await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /apply filters/i.test(x.innerText || "")); b?.click(); });
await sleep(3000);
out.filterApplied = await page.evaluate((num) => {
  const rows = [...document.querySelectorAll("#suite-main table tr")];
  return { rows: rows.length, hasTarget: rows.some((r) => r.innerText.includes(num)) };
}, placed ? placed.order_number : "");
const managed = await page.evaluate((num) => {
  const rows = [...document.querySelectorAll("#suite-main table tr")];
  const row = rows.find((r) => num && r.innerText.includes(num));
  if (!row) return { found: false, rows: rows.length };
  const b = [...row.querySelectorAll("button")].find((x) => /manage/i.test(x.innerText || ""));
  if (!b) return { found: true, btn: false };
  b.click(); return { found: true, btn: true };
}, placed.order_number);
await sleep(2000);
out.manage = managed;
out.detailPlaced = await page.evaluate(() => {
  const d = document.querySelector("dialog[open]");
  if (!d) return { open: false };
  const statusSel = d.querySelector("form[data-form='seller-order'] select[name='status']");
  return { open: true, title: d.querySelector("h2")?.innerText ?? null, statusOptions: statusSel ? [...statusSel.options].map((o) => o.value) : null, actionButtons: [...d.querySelectorAll("button[data-do]")].map((b) => b.getAttribute("data-do")), timeline: d.innerText.includes("Placed") };
});
const shipClicked = await page.evaluate(() => { const b = document.querySelector("dialog[open] button[data-do='seller-ship']"); if (b) { b.click(); return true; } return false; });
await sleep(1500);
out.shipModal = { clicked: shipClicked, ...(await page.evaluate(() => { const d = document.querySelector("dialog[open]"); const f = d?.querySelector("form[data-form='seller-ship']"); return f ? { form: true, couriers: [...f.querySelector("select[name='courier']").options].map((o) => o.value).slice(0, 5), hasTracking: !!f.querySelector("input[name='tracking']") } : { form: false }; })) };
if (out.shipModal.form) {
  const c = await page.$("dialog[open] select[name='courier']");
  if (c) { const opts = await c.evaluate((s) => [...s.options].map((o) => o.value)); await c.selectOption(opts[0]); }
  await page.fill("dialog[open] input[name='tracking']", "TRK-L66B-001");
  await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /mark shipped/i.test(x.innerText || "")); b?.click(); });
  await sleep(3500);
  const after = await api("GET", "/seller/orders/" + placed.id, STOK);
  out.afterShip = { apiStatus: after.status, status: after.j.data?.status ?? null, carrier: after.j.data?.carrier ?? null, tracking: after.j.data?.tracking_number ?? null };
  // reopen Manage on the now-shipped order
  await page.goto(B + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  await page.evaluate((num) => { const rows = [...document.querySelectorAll("#suite-main table tr")]; const row = rows.find((r) => num && r.innerText.includes(num)); const b = row && [...row.querySelectorAll("button")].find((x) => /manage/i.test(x.innerText || "")); b?.click(); }, placed.order_number);
  await sleep(2000);
  out.detailShipped = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]");
    if (!d) return { open: false };
    const statusSel = d.querySelector("form[data-form='seller-order'] select[name='status']");
    return { open: true, title: d.querySelector("h2")?.innerText ?? null, statusOptions: statusSel ? [...statusSel.options].map((o) => o.value) : null, actionButtons: [...d.querySelectorAll("button[data-do]")].map((b) => b.getAttribute("data-do")), hasCancelText: /cancel order/i.test(d.innerText), shippedNote: /can't be cancelled/i.test(d.innerText), trackingShown: d.innerText.includes("TRK-L66B-001") };
  });
  await page.keyboard.press("Escape");
}
await ctx.close();
await browser.close();
fs.writeFileSync(OUT + "l66b-orders4.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
console.log("pageerrors:", out.errors.length);
