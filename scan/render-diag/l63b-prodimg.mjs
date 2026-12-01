// L63-B re-proof: product create WITH a real image, checked on the DETAIL
// endpoint (the list endpoint returns images:null for every product, even ones
// with images — the freshseller list-shape check was a probe artifact).
// Fresh seller from l63b-freshseller.json; UI wizard create + UI delete.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fresh = JSON.parse(fs.readFileSync(OUT + "l63b-freshseller.json", "utf8"));
const out = { loop: 63, lane: "l63b-prodimg", errors: [], email: fresh.email };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const login = await api("POST", "/auth/login", null, { email: fresh.email, password: fresh.password });
const TOK = login.j.data?.token;
out.login = login.status;
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(({ t }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: TOK });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push(String(e).slice(0, 160)));
await page.goto(B + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
await sleep(4000);
const opened = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /add product|new product/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
await sleep(1500);
out.wizardOpened = opened;
const filled = await page.evaluate(() => {
  const d = document.querySelector("dialog[open]"); if (!d) return { open: false };
  const set = (name, val) => { const el = d.querySelector(`[name="${name}"]`); if (!el) return false; el.value = val; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true; };
  const dept = d.querySelector("select[name='category'], select[name='department']");
  if (dept && dept.options.length > 1) { dept.value = dept.options[1].value; dept.dispatchEvent(new Event("change", { bubbles: true })); }
  return { open: true, name: set("name", "L63B Test Product 2"), price: set("price", "799"), units: set("units", "5") };
});
out.filled = filled;
const fileInput = await page.$("dialog[open] input[type='file'][name='photoFile']");
if (fileInput) await fileInput.setInputFiles("/tmp/l63b-product.png");
out.imageAttached = !!fileInput;
await sleep(1200);
const saved = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /save product/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
await sleep(5000);
out.saved = saved;
out.toast = await page.evaluate(() => document.querySelector("#suite-toast")?.innerText?.slice(0, 200) ?? null);
let prodId = null;
{
  const list = await api("GET", "/seller/products?search=" + encodeURIComponent("L63B Test Product 2"), TOK);
  const items = list.j.items ?? list.j.data ?? [];
  const prod = items.find((p) => p.name === "L63B Test Product 2") ?? items[0];
  prodId = prod?.id ?? null;
  out.listCheck = { status: list.status, found: !!prod, listImages: prod?.images ?? null };
  if (prodId) {
    const one = await api("GET", "/seller/products/" + prodId, TOK);
    const d = one.j.data ?? one.j ?? {};
    out.detailCheck = { status: one.status, price: d.price ?? null, statusField: d.status ?? null, images: d.images ?? null, imageCount: (d.images ?? []).length };
  }
}
out.productId = prodId;
// UI delete + verify gone
if (prodId) {
  await page.goto(B + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
  await sleep(4000);
  await page.evaluate(() => {
    const row = [...document.querySelectorAll("#suite-main table tr")].find((r) => r.innerText.includes("L63B Test Product 2"));
    const b = row && [...row.querySelectorAll("button")].find((x) => /delete/i.test(x.innerText || ""));
    b?.click();
  });
  await sleep(1500);
  await page.evaluate(() => { const d = document.querySelector("dialog[open]"); const b = d && [...d.querySelectorAll("button")].find((x) => /delete|confirm|yes/i.test(x.innerText || "")); b?.click(); });
  await sleep(3000);
  const gone = await api("GET", "/seller/products/" + prodId, TOK);
  out.deletedGone = { getStatus: gone.status };
}
await ctx.close();
await browser.close();
fs.writeFileSync(OUT + "l63b-prodimg.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
