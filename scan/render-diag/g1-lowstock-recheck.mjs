// G1 re-check: overview alert vs dashboard API, sampled 3x back-to-back
// (the first verify run saw a transient 59 on the overview tab while the
// API read 58 before/after — likely a concurrent worker's test product
// briefly existing; re-sample to confirm the three screens agree).
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const DIR = "/home/hatch/workspace/nook/scan/render-diag/";
const out = { samples: [] };
const login = await (await fetch(`${API}/api/v1/auth/login`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" }),
})).json();
const token = login.data.token;
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
await ctx.addInitScript((t) => localStorage.setItem("nook-token", t), token);
for (let i = 1; i <= 3; i++) {
  await page.goto(`${B}/commerce.html?view=seller&tab=overview`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const t = await page.evaluate(() => document.querySelector("#suite-main")?.innerText ?? "");
  const ov = (t.match(/(\d+) products? low on stock/) ?? [])[1] ?? null;
  const dash = await (await fetch(`${API}/api/v1/seller/dashboard`, { headers: { Authorization: `Bearer ${token}` } })).json();
  const inv = await (await fetch(`${API}/api/v1/seller/inventory?low_stock_only=true&per_page=1`, { headers: { Authorization: `Bearer ${token}` } })).json();
  const prods = await (await fetch(`${API}/api/v1/seller/products?per_page=1`, { headers: { Authorization: `Bearer ${token}` } })).json();
  const sample = { i, overview_alert: ov ? Number(ov) : null, dashboard_api: dash.data?.low_stock_count, inventory_low_api: inv.total, chip_api: prods.counts?.low_stock, out_api: prods.counts?.out_of_stock };
  out.samples.push(sample);
  console.log(JSON.stringify(sample));
}
const agree = out.samples.every((s) => s.overview_alert === s.dashboard_api && s.dashboard_api === s.inventory_low_api && s.inventory_low_api === s.chip_api);
console.log(agree ? "PASS all samples agree" : "FAIL samples disagree");
out.agree = agree;
fs.writeFileSync(`${DIR}g1-lowstock-recheck.json`, JSON.stringify(out, null, 2));
await page.screenshot({ path: `${DIR}g1-overview-recheck-1280.png` });
await browser.close();
