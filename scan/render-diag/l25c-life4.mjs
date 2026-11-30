// L25 final audit probe: seller gating re-verify (correct checkout shape data.orders[0])
// + PDP EN fresh-eyes (reviews/Q&A/bundle/recently-viewed).
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 25, lane: "C-life4", errors: [], gating: {}, pdp: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
const EMAIL = "l25c-buyer@nook.test", PASS = "L25cBuyer-1!";
const reg = await api("POST", "/auth/register", null, { name: "L25C Buyer", email: EMAIL, password: PASS, phone: "01712345682" });
const BTOK = reg.j.data?.token ?? reg.j.token;
const addr = await api("POST", "/addresses", BTOK, { recipient: "L25C Buyer", phone: "01712345682", address_line: "5 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205", is_default: true });
const addrId = addr.j.data?.id ?? addr.j.id;
const prods = await api("GET", "/products?per_page=1", BTOK);
const p0 = (prods.j.items ?? prods.j.data?.items ?? [])[0];
await api("POST", "/cart", BTOK, { product_id: p0.id, qty: 1 });
const co = await api("POST", "/checkout", BTOK, { address_id: addrId, phone: "01712345682", payment_method: "cod" });
const o = co.j.data?.orders?.[0] ?? co.j.data ?? {};
const orderNo = o.order_number, orderId = o.id;
out.gating.order = { no: orderNo, id: orderId, checkout: co.status };
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(({ t }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: STOK });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push(String(e).slice(0, 160)));
const dlg = async () => page.evaluate(() => {
  const d = document.querySelector("dialog[open]");
  if (!d) return null;
  return { title: (d.querySelector("h2")?.innerText ?? "").trim(), btns: [...d.querySelectorAll("button")].map((b) => b.innerText.trim().slice(0, 30)), hasCancel: /cancel order/i.test(d.innerText), dropdown: [...d.querySelectorAll("select option")].map((x) => x.textContent.trim()) };
});
const openManage = async () => {
  await page.goto(B + "/commerce.html?view=seller&tab=orders&q=" + encodeURIComponent(orderNo), { waitUntil: "domcontentloaded" });
  await sleep(4000);
  return page.evaluate((on) => {
    const row = [...document.querySelectorAll("#suite-main tr")].find((r) => r.innerText.includes(on));
    if (!row) return { row: false };
    const b = [...row.querySelectorAll("button, a")].find((x) => /manage/i.test(x.innerText || ""));
    if (b) { b.click(); return { row: true }; } return { row: true, btn: false };
  }, orderNo);
};
out.gating.openPlaced = await openManage();
await sleep(2000);
out.gating.managePlaced = await dlg();
const confirm = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /confirm order/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
await sleep(3000);
const st1 = await api("GET", "/seller/orders/" + encodeURIComponent(orderId), STOK);
out.gating.afterConfirm = { confirm, apiStatus: st1.j.data?.status ?? st1.j.status };
out.gating.openConfirmed = await openManage();
await sleep(2000);
const ship = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /mark shipped/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
await sleep(1500);
const shipSubmit = await page.evaluate(() => {
  const d = document.querySelector("dialog[open]");
  if (!d) return { dlg: false };
  const tr = d.querySelector('input[name="tracking_number"], input[name="tracking"]');
  if (tr) { tr.value = "L25CTRK001"; tr.dispatchEvent(new Event("input", { bubbles: true })); }
  const b = [...d.querySelectorAll("button")].find((x) => /mark shipped/i.test(x.innerText || ""));
  if (b) { b.click(); return { dlg: true, trackingFilled: !!tr }; } return { dlg: true, btn: false };
});
await sleep(3000);
const st2 = await api("GET", "/seller/orders/" + encodeURIComponent(orderId), STOK);
out.gating.shipped = { ship, shipSubmit, apiStatus: st2.j.data?.status ?? st2.j.status, carrier: st2.j.data?.carrier, tracking: st2.j.data?.tracking_number };
out.gating.openShipped = await openManage();
await sleep(2000);
out.gating.manageShipped = await dlg();
await page.screenshot({ path: OUT + "l25c-shipped-modal-1280.png" });
// PDP EN fresh-eyes
await page.goto(B + "/commerce.html?view=product&id=" + encodeURIComponent(p0.id), { waitUntil: "domcontentloaded" });
await sleep(3500);
out.pdp.overview = await page.evaluate(() => {
  const t = document.querySelector("#suite-main")?.innerText ?? "";
  return { hasReviewsTab: /Customer Reviews/.test(t), hasQA: /Q&A/.test(t), hasBundle: /Frequently bought together/i.test(t), hasRecentlyViewed: /Recently viewed/i.test(t), tabLabel: (t.match(/Customer Reviews \(\d+\)/) ?? [null])[0] };
});
const clickTab = async (re) => page.evaluate((src) => { const rx = new RegExp(src, "i"); const b = [...document.querySelectorAll("#suite-main button, #suite-main a")].find((x) => rx.test(x.innerText || "")); if (b) { b.click(); return b.innerText.trim().slice(0, 50); } return null; }, re);
out.pdp.reviewsTab = await clickTab("Customer Reviews");
await sleep(1500);
out.pdp.reviewsSection = await page.evaluate(() => { const t = document.querySelector("#suite-main")?.innerText ?? ""; return { snippet: (t.match(/ratings? · mean[\s\S]{0,120}/) ?? [""])[0], allFilter: (t.match(/All \(\d+\)/) ?? [null])[0] }; });
out.pdp.qaTab = await clickTab("Q&A");
await sleep(1500);
out.pdp.qaSection = await page.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 400));
await ctx.close();
const del = await api("DELETE", "/auth/account", BTOK, { password: PASS });
out.gating.cleanup = { status: del.status, orders_deleted: del.j?.orders_deleted ?? del.j?.data?.orders_deleted };
fs.writeFileSync(OUT + "l25c-life4.json", JSON.stringify(out, null, 2));
console.log("LIFE4 gating:", JSON.stringify(out.gating).slice(0, 1600));
console.log("LIFE4 pdp:", JSON.stringify(out.pdp).slice(0, 900), "errors:", JSON.stringify(out.errors));
await browser.close();
