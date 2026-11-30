// L26 follow-up 4: wholesale Services <details> — open it, click each service,
// verify the honest modal. Plus check the NK-20261130-0192 order residue
// (buyer deleted after a failed cancel-by-number — is the order still live?).
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 26, lane: "follow4", errors: [], services: {}, orderResidue: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 120)));
await page.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
await sleep(3500);
out.services.detailsPresent = await page.evaluate(() => !!document.querySelector("details.biz-services"));
await page.evaluate(() => { const s = document.querySelector("details.biz-services summary"); s?.click(); });
await sleep(800);
const btns = await page.evaluate(() => [...document.querySelectorAll("details.biz-services button")].map((b) => ({ txt: (b.textContent || "").trim(), val: b.dataset.value })));
out.services.buttons = btns;
for (const { txt, val } of btns) {
  await page.evaluate((v) => { const b = document.querySelector(`details.biz-services button[data-value="${v}"]`); b?.click(); }, val);
  await sleep(1200);
  const modal = await page.evaluate(() => { const d = document.querySelector("dialog[open]"); return d ? { title: (d.querySelector("h2")?.innerText ?? "").trim(), text: d.innerText.slice(0, 220) } : null; });
  out.services[val] = { label: txt, modal };
  await page.evaluate(() => { const d = document.querySelector("dialog[open]"); d?.close(); });
  await sleep(500);
}
// BN: same for one service
await page.evaluate(() => { try { localStorage.setItem("nook-market-store-language", "bn"); } catch (e) {} });
await page.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
await sleep(3500);
await page.evaluate(() => { document.querySelector("details.biz-services summary")?.click(); });
await sleep(800);
await page.evaluate(() => { document.querySelector('details.biz-services button[data-value="api"]')?.click(); });
await sleep(1200);
out.services.bnApi = await page.evaluate(() => { const d = document.querySelector("dialog[open]"); return d ? d.innerText.slice(0, 220) : null; });
await ctx.close();
await browser.close();
// order residue: demo seller's orders list
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
const orders = await api("GET", "/seller/orders?per_page=5", STOK);
const txt = JSON.stringify(orders.j);
out.orderResidue = { status: orders.status, has0192: txt.includes("NK-20261130-0192"), snippet: txt.slice(0, 400) };
fs.writeFileSync(OUT + "l26-follow4.json", JSON.stringify(out, null, 2));
console.log("L26-follow4 done.");
console.log("services:", JSON.stringify(out.services).slice(0, 1400));
console.log("orderResidue:", JSON.stringify(out.orderResidue).slice(0, 400));
console.log("pageerrors:", out.errors.length);
