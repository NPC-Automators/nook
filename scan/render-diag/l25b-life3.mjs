// L25-B lifecycle attempt 3: fresh order -> orders page 1 numbers + pager + search -> Manage -> confirm/ship -> shipped Manage.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 25, lane: "B-life3", errors: [], r: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
const EMAIL = "l25b4-buyer@nook.test", PASS = "L25b4Buyer-1!";
const reg = await api("POST", "/auth/register", null, { name: "L25B4 Buyer", email: EMAIL, password: PASS, phone: "01712345681" });
const BTOK = reg.j.data?.token ?? reg.j.token;
const addr = await api("POST", "/addresses", BTOK, { recipient: "L25B4 Buyer", phone: "01712345681", address_line: "4 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205", is_default: true });
const addrId = addr.j.data?.id ?? addr.j.id;
const prods = await api("GET", "/products?per_page=1", BTOK);
const p0 = (prods.j.items ?? prods.j.data?.items ?? [])[0];
await api("POST", "/cart", BTOK, { product_id: p0.id, qty: 1 });
const co = await api("POST", "/checkout", BTOK, { address_id: addrId, phone: "01712345681", payment_method: "cod" });
const orderNo = co.j.data?.order_number ?? co.j.order_number;
const orderId = co.j.data?.id ?? co.j.id;
out.r.order = { no: orderNo, id: orderId, checkout: co.status };
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(({ t }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: STOK });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push(String(e).slice(0, 160)));
await page.goto(B + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
await sleep(5000);
out.r.page1 = await page.evaluate(() => {
  const nums = [...document.querySelectorAll("#suite-main table tr td")].map((td) => td.innerText.trim()).filter((t) => /^NK-\d{8}-\d{4}$/.test(t));
  const pager = [...document.querySelectorAll("#suite-main a, #suite-main button")].filter((x) => /next|prev|page \d|›|»/i.test(x.innerText || "")).map((x) => x.innerText.trim().slice(0, 30));
  const header = (document.querySelector("#suite-main")?.innerText.match(/Orders\n\d+ results/) ?? [""])[0];
  return { shownOrderNumbers: nums, pager, header };
});
out.r.orderOnPage1 = out.r.page1.shownOrderNumbers.includes(orderNo);
// search for the order number via the orders search box
const searched = await page.evaluate((on) => {
  const inp = [...document.querySelectorAll('#suite-main input')].find((i) => /search|q/i.test(i.name || i.placeholder || ""));
  if (!inp) return { input: false };
  inp.value = on; inp.dispatchEvent(new Event("input", { bubbles: true }));
  const form = inp.closest("form");
  if (form) { const btn = form.querySelector('button[type="submit"], button.solid'); btn?.click(); return { input: true, submitted: !!btn }; }
  return { input: true, submitted: false };
}, orderNo);
await sleep(4000);
out.r.search = { ...searched, orderOnPageAfterSearch: await page.evaluate((on) => document.body.innerText.includes(on), orderNo), pageText: await page.evaluate(() => document.querySelector("#suite-main")?.innerText.slice(0, 600) ?? "") };
const opened = await page.evaluate((on) => {
  const row = [...document.querySelectorAll("#suite-main tr, #suite-main article, #suite-main li")].find((r) => r.innerText.includes(on));
  if (!row) return { found: false };
  const b = [...row.querySelectorAll("button, a")].find((x) => /manage|view/i.test(x.innerText || ""));
  if (b) { b.click(); return { found: true, btn: b.innerText.trim() }; } return { found: true, btn: false };
}, orderNo);
await sleep(2500);
out.r.opened = opened;
const dlg = async () => page.evaluate(() => {
  const d = document.querySelector("dialog[open]");
  if (!d) return null;
  return { title: (d.querySelector("h2")?.innerText ?? "").trim(), btns: [...d.querySelectorAll("button")].map((b) => b.innerText.trim().slice(0, 30)), hasCancel: /cancel order/i.test(d.innerText) };
});
out.r.managePlaced = await dlg();
const confirm = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /confirm order/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
await sleep(3000);
const st1 = await api("GET", "/seller/orders/" + encodeURIComponent(orderId), STOK);
out.r.afterConfirm = { confirm, apiStatus: st1.j.data?.status ?? st1.j.status };
await page.goto(B + "/commerce.html?view=seller&tab=orders&q=" + encodeURIComponent(orderNo), { waitUntil: "domcontentloaded" });
await sleep(4000);
const opened2 = await page.evaluate((on) => {
  const row = [...document.querySelectorAll("#suite-main tr, #suite-main article, #suite-main li")].find((r) => r.innerText.includes(on));
  const b = row ? [...row.querySelectorAll("button, a")].find((x) => /manage|view/i.test(x.innerText || "")) : null;
  if (b) { b.click(); return true; } return false;
}, orderNo);
await sleep(2000);
const ship = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /mark shipped/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
await sleep(1500);
const shipSubmit = await page.evaluate(() => {
  const d = document.querySelector("dialog[open]");
  if (!d) return { dlg: false };
  const tr = d.querySelector('input[name="tracking_number"], input[name="tracking"]');
  if (tr) { tr.value = "L25BTRK004"; tr.dispatchEvent(new Event("input", { bubbles: true })); }
  const b = [...d.querySelectorAll("button")].find((x) => /mark shipped/i.test(x.innerText || ""));
  if (b) { b.click(); return { dlg: true, trackingFilled: !!tr }; } return { dlg: true, btn: false };
});
await sleep(3000);
const st2 = await api("GET", "/seller/orders/" + encodeURIComponent(orderId), STOK);
out.r.shipped = { opened2, ship, shipSubmit, apiStatus: st2.j.data?.status ?? st2.j.status, tracking: st2.j.data?.tracking_number ?? st2.j.tracking_number };
await page.goto(B + "/commerce.html?view=seller&tab=orders&q=" + encodeURIComponent(orderNo), { waitUntil: "domcontentloaded" });
await sleep(4000);
await page.evaluate((on) => {
  const row = [...document.querySelectorAll("#suite-main tr, #suite-main article, #suite-main li")].find((r) => r.innerText.includes(on));
  const b = row ? [...row.querySelectorAll("button, a")].find((x) => /manage|view/i.test(x.innerText || "")) : null;
  b?.click();
}, orderNo);
await sleep(2000);
out.r.manageShipped = await page.evaluate(() => {
  const d = document.querySelector("dialog[open]");
  if (!d) return null;
  return { title: (d.querySelector("h2")?.innerText ?? "").trim(), btns: [...d.querySelectorAll("button")].map((b) => b.innerText.trim().slice(0, 30)), hasCancel: /cancel order/i.test(d.innerText), dropdown: [...d.querySelectorAll("select option")].map((o) => o.textContent.trim()) };
});
await page.screenshot({ path: OUT + "l25b4-shipped-modal-1280.png" });
await ctx.close();
const del = await api("DELETE", "/auth/account", BTOK, { password: PASS });
out.r.cleanup = { status: del.status, orders_deleted: del.j?.orders_deleted ?? del.j?.data?.orders_deleted };
fs.writeFileSync(OUT + "l25b-life3.json", JSON.stringify(out, null, 2));
console.log("LIFE3:", JSON.stringify(out.r).slice(0, 2500), "errors:", JSON.stringify(out.errors));
await browser.close();
