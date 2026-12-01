// L47-B orders diagnostic: does the status filter narrow the seller orders table?
// Steps: load orders tab, dump page-1 numbers; select status=placed; dump again
// (value, rows, numbers); then try pagination Next; dump again. Read-only.
import { chromium } from "playwright-core";
import fs from "fs";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 47, lane: "l47b-orders-diag", errors: [] };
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
const dump = () => page.evaluate(() => {
  const rows = [...document.querySelectorAll("#suite-main table tr")];
  const nums = rows.map((r) => (r.innerText.match(/NK-\d{8}-\d{4}/) || [null])[0]).filter(Boolean);
  const sel = document.querySelector("#suite-main select[name='status']");
  const pager = [...document.querySelectorAll("#suite-main button, #suite-main a")].map((b) => (b.innerText || "").trim()).filter((t) => /^(next|prev|›|‹|\d+)$/i.test(t));
  return { rows: rows.length, nums, statusValue: sel?.value ?? null, pagerBtns: pager.slice(0, 12) };
});
await page.goto(B + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
await sleep(4000);
out.before = await dump();
const selRes = await page.selectOption("#suite-main select[name='status']", "placed").catch((e) => ({ error: String(e).slice(0, 120) }));
out.selectResult = selRes;
await sleep(3000);
out.afterFilter = await dump();
// try pagination: click a Next/› button if present
const nextClicked = await page.evaluate(() => {
  const b = [...document.querySelectorAll("#suite-main button, #suite-main a")].find((x) => /^(next|›)$/i.test((x.innerText || "").trim()) && !x.disabled);
  if (!b) return false;
  b.click(); return true;
});
await sleep(3000);
out.nextClicked = nextClicked;
out.afterNext = await dump();
await ctx.close();
await browser.close();
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l47b-orders-diag.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
