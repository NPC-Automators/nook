// L25-B lifecycle attempt 2: dump the seller orders page to find why the row lookup missed.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 25, lane: "B-life2", errors: [], lifecycle: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
const EMAIL = "l25b3-buyer@nook.test", PASS = "L25b3Buyer-1!";
const reg = await api("POST", "/auth/register", null, { name: "L25B3 Buyer", email: EMAIL, password: PASS, phone: "01712345680" });
const BTOK = reg.j.data?.token ?? reg.j.token;
const addr = await api("POST", "/addresses", BTOK, { recipient: "L25B3 Buyer", phone: "01712345680", address_line: "3 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205", is_default: true });
const addrId = addr.j.data?.id ?? addr.j.id;
const prods = await api("GET", "/products?per_page=1", BTOK);
const p0 = (prods.j.items ?? prods.j.data?.items ?? [])[0];
await api("POST", "/cart", BTOK, { product_id: p0.id, qty: 1 });
const co = await api("POST", "/checkout", BTOK, { address_id: addrId, phone: "01712345680", payment_method: "cod" });
const orderNo = co.j.data?.order_number ?? co.j.order_number;
const orderId = co.j.data?.id ?? co.j.id;
out.lifecycle.setup = { reg: reg.status, addr: addr.status, checkout: co.status, orderNo, orderId };
const sellerOrders = await api("GET", "/seller/orders?per_page=5", STOK);
out.lifecycle.sellerOrdersApi = { status: sellerOrders.status, sample: JSON.stringify(sellerOrders.j).slice(0, 600) };
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(({ t }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: STOK });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push(String(e).slice(0, 160)));
await page.goto(B + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
await sleep(5000);
out.lifecycle.ordersPageText = await page.evaluate(() => document.querySelector("#suite-main")?.innerText.slice(0, 1500) ?? "");
out.lifecycle.orderNoOnPage = await page.evaluate((on) => document.body.innerText.includes(on), orderNo);
out.lifecycle.rowCount = await page.evaluate(() => document.querySelectorAll("#suite-main table tr").length);
out.lifecycle.manageBtns = await page.evaluate(() => [...document.querySelectorAll('#suite-main button, #suite-main a')].filter((x) => /manage/i.test(x.innerText || "")).length);
await page.screenshot({ path: OUT + "l25b3-orders-1280.png" });
// try opening Manage via the row that contains the order number anywhere in #suite-main
const opened = await page.evaluate((on) => {
  const all = [...document.querySelectorAll("#suite-main tr, #suite-main article, #suite-main li")];
  const row = all.find((r) => r.innerText.includes(on));
  if (!row) return { found: false };
  const b = [...row.querySelectorAll("button, a")].find((x) => /manage|view/i.test(x.innerText || ""));
  if (b) { b.click(); return { found: true, btn: b.innerText.trim() }; } return { found: true, btn: false };
}, orderNo);
await sleep(2500);
out.lifecycle.opened = opened;
out.lifecycle.dlg = await page.evaluate(() => {
  const d = document.querySelector("dialog[open]");
  if (!d) return null;
  return { title: (d.querySelector("h2")?.innerText ?? "").trim(), btns: [...d.querySelectorAll("button")].map((b) => b.innerText.trim().slice(0, 30)) };
});
if (out.lifecycle.dlg) {
  const confirm = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /confirm order/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
  await sleep(3000);
  const st = await api("GET", "/seller/orders/" + encodeURIComponent(orderId), STOK);
  out.lifecycle.afterConfirm = { confirm, apiStatus: st.j.data?.status ?? st.j.status };
  // ship via UI
  await page.goto(B + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
  await sleep(5000);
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
    if (tr) { tr.value = "L25BTRK003"; tr.dispatchEvent(new Event("input", { bubbles: true })); }
    const b = [...d.querySelectorAll("button")].find((x) => /mark shipped/i.test(x.innerText || ""));
    if (b) { b.click(); return { dlg: true, trackingFilled: !!tr }; } return { dlg: true, btn: false };
  });
  await sleep(3000);
  const st2 = await api("GET", "/seller/orders/" + encodeURIComponent(orderId), STOK);
  out.lifecycle.shipped = { opened2, ship, shipSubmit, apiStatus: st2.j.data?.status ?? st2.j.status, tracking: st2.j.data?.tracking_number ?? st2.j.tracking_number };
  await page.goto(B + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
  await sleep(5000);
  await page.evaluate((on) => {
    const row = [...document.querySelectorAll("#suite-main tr, #suite-main article, #suite-main li")].find((r) => r.innerText.includes(on));
    const b = row ? [...row.querySelectorAll("button, a")].find((x) => /manage|view/i.test(x.innerText || "")) : null;
    b?.click();
  }, orderNo);
  await sleep(2000);
  out.lifecycle.manageShipped = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]");
    if (!d) return null;
    return { title: (d.querySelector("h2")?.innerText ?? "").trim(), btns: [...d.querySelectorAll("button")].map((b) => b.innerText.trim().slice(0, 30)), hasCancel: /cancel order/i.test(d.innerText), dropdown: [...d.querySelectorAll("select option")].map((o) => o.textContent.trim()) };
  });
  await page.screenshot({ path: OUT + "l25b3-shipped-modal-1280.png" });
}
await ctx.close();
const del = await api("DELETE", "/auth/account", BTOK, { password: PASS });
out.lifecycle.cleanup = { status: del.status, orders_deleted: del.j?.orders_deleted ?? del.j?.data?.orders_deleted };
fs.writeFileSync(OUT + "l25b-life2.json", JSON.stringify(out, null, 2));
console.log("LIFE2:", JSON.stringify(out.lifecycle).slice(0, 2000), "errors:", JSON.stringify(out.errors));
await browser.close();
