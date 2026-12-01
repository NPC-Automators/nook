// L47-B orders filter diagnostic #2: capture network requests when the status
// filter changes, list ALL buttons/inputs around the orders toolbar, and check
// for any Apply/load-more/pagination control. Read-only (no ship/click that mutates).
import { chromium } from "playwright-core";
import fs from "fs";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 47, lane: "l47b-orders-diag2", errors: [], requests: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(({ t }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: STOK });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push(String(e).slice(0, 160)));
page.on("request", (req) => { if (req.url().includes("seller/orders")) out.requests.push({ when: "load", url: req.url() }); });
await page.goto(B + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
await sleep(4000);
out.toolbar = await page.evaluate(() => {
  const main = document.querySelector("#suite-main");
  const btns = [...main.querySelectorAll("button")].map((b) => ({ txt: (b.innerText || "").trim().slice(0, 40), type: b.type, disabled: b.disabled, dataDo: b.getAttribute("data-do") })).filter((b) => b.txt);
  const selects = [...main.querySelectorAll("select")].map((s) => ({ name: s.name, value: s.value }));
  const forms = [...main.querySelectorAll("form")].map((f) => ({ action: f.getAttribute("action"), dataForm: f.getAttribute("data-form") }));
  return { btns: btns.slice(0, 40), selects, forms };
});
out.requests = [];
page.on("request", (req) => { if (req.url().includes("seller/orders")) out.requests.push({ when: "after-filter", url: req.url() }); });
await page.selectOption("#suite-main select[name='status']", "placed");
await sleep(3000);
out.afterFilterRequests = out.requests;
out.afterFilter = await page.evaluate(() => {
  const rows = [...document.querySelectorAll("#suite-main table tr")];
  return { rows: rows.length, firstNum: (rows[1]?.innerText.match(/NK-\d{8}-\d{4}/) || [null])[0] };
});
// also try the pay filter + a text search box if present, and look for pagination text
out.footerText = await page.evaluate(() => {
  const t = document.querySelector("#suite-main")?.innerText ?? "";
  const m = t.match(/.{0,80}(page|showing|load more|next).{0,80}/gi);
  return m ? m.slice(0, 6) : [];
});
await ctx.close();
await browser.close();
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l47b-orders-diag2.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
