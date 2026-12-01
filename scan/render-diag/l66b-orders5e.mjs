// L66-B shipped-detail verify: L66 own order NK-20261201-0106 (shipped in L66 via orders4 with TRK-L66B-001).
// (L64 mutation NK-20261201-0100 is GONE - cascade-deleted by L64 cleanup; re-pointed to L66 order.)
// the reload drops the filter) and confirm shipped detail state. Read-only except
// opening the dialog; closes it after.
import { chromium } from "playwright-core";
import fs from "fs";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 66, lane: "l66b-orders5e", errors: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
out.demoLogin = demo.status;
const chk = await api("GET", "/seller/orders/0a052798-a21e-4c1a-90e3-6c5ffda7dca4", STOK);
out.apiCheck = { status: chk.status, orderStatus: chk.j.data?.status, carrier: chk.j.data?.carrier, tracking: chk.j.data?.tracking_number };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(({ t }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: STOK });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push(String(e).slice(0, 160)));
await page.goto(B + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
await sleep(3500);
out.selBefore = await page.evaluate(() => { const s = document.querySelector("#suite-main select[name='status']"); return s ? { value: s.value, opts: [...s.options].map(o=>o.value) } : null; });
await page.selectOption("#suite-main select[name='status']", "shipped").catch((e) => { out.selErr = String(e).slice(0,120); });
out.selAfter = await page.evaluate(() => { const s = document.querySelector("#suite-main select[name='status']"); return s ? s.value : null; });
out.applyBtn = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /apply filters/i.test(x.innerText || "")); if (b) { b.click(); return b.innerText.trim(); } return null; });
await sleep(3000);
out.rowsAfterFilter = await page.evaluate(() => { const rows = [...document.querySelectorAll("#suite-main table tr")]; return { rows: rows.length, nums: rows.slice(0,25).map(r => (r.innerText.match(/NK-\d+-\d+/)||[])[0] || "").filter(Boolean) }; });
out.nextLink = await page.evaluate(() => { const els=[...document.querySelectorAll("#suite-main a, #suite-main button")]; const b=els.find(x=>/next/i.test(x.innerText||"")); if(!b) return {found:false}; b.click(); return {found:true, tag:b.tagName, txt:(b.innerText||"").trim()}; });
await sleep(3000);
out.rowsPage2 = await page.evaluate(() => { const rows=[...document.querySelectorAll("#suite-main table tr")]; const m = document.querySelector("#suite-main").innerText.match(/Page \d+ of \d+/); return { rows: rows.length, hasTarget: rows.some(r=>r.innerText.includes("NK-20261201-0106")), pageText: m ? m[0] : null }; });
const clicked = await page.evaluate(() => {
  const rows = [...document.querySelectorAll("#suite-main table tr")];
  const row = rows.find((r) => r.innerText.includes("NK-20261201-0106"));
  if (!row) return { found: false, rows: rows.length };
  const b = [...row.querySelectorAll("button")].find((x) => /manage/i.test(x.innerText || ""));
  if (!b) return { found: true, btn: false };
  b.click(); return { found: true, btn: true };
});
await sleep(2000);
out.manage = clicked;
out.detailShipped = await page.evaluate(() => {
  const d = document.querySelector("dialog[open]");
  if (!d) return { open: false };
  const statusSel = d.querySelector("form[data-form='seller-order'] select[name='status']");
  return { open: true, title: d.querySelector("h2")?.innerText ?? null, statusOptions: statusSel ? [...statusSel.options].map((o) => o.value) : null, actionButtons: [...d.querySelectorAll("button[data-do]")].map((b) => b.getAttribute("data-do")), hasCancelText: /cancel order/i.test(d.innerText), shippedNote: /can't be cancelled/i.test(d.innerText), trackingShown: d.innerText.includes("TRK-L66B-001") };
});
await page.keyboard.press("Escape");
await ctx.close();
await browser.close();
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l66b-orders5e.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
