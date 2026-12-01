// L47-B orders re-probe: l47b-orders found the placed order via API
// (NK-20261129-0028, Repro Buyer) but its row was NOT in the 21-row UI table.
// Check: which order numbers the UI table shows, pagination/filter state,
// and how many placed orders the API lists. No mutations (no clicks that ship).
import { chromium } from "playwright-core";
import fs from "fs";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 47, lane: "l47b-orders2", errors: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
out.demoLogin = demo.status;
const list = await api("GET", "/seller/orders?per_page=100", STOK);
const items = list.j.items ?? [];
out.apiPlaced = items.filter((o) => o.status === "placed").map((o) => ({ number: o.order_number, buyer: o.recipient, created: o.created_at }));
out.apiTotal = items.length;
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(({ t }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: STOK });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
await page.goto(B + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
await sleep(4000);
out.ui = await page.evaluate(() => {
  const rows = [...document.querySelectorAll("#suite-main table tr")];
  const nums = rows.map((r) => (r.innerText.match(/NK-\d{8}-\d{4}/) || [null])[0]).filter(Boolean);
  const t = document.querySelector("#suite-main")?.innerText ?? "";
  return {
    rows: rows.length, orderNumbers: nums,
    hasPagination: /next|prev|page \d/i.test(t),
    paginationText: (t.match(/.{0,30}(page|showing).{0,60}/i) || [""])[0],
    hasStatusFilter: !!document.querySelector("#suite-main select"),
    filterValues: [...document.querySelectorAll("#suite-main select")].map((s) => ({ name: s.name, value: s.value, opts: [...s.options].map((o) => o.value).slice(0, 8) })),
  };
});
await ctx.close();
await browser.close();
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l47b-orders2.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
