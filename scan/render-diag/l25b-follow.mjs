// L25-B follow-up: (a) lifecycle redo with correct API shapes (L24-B 2d2);
// (b) scoped 40h census excluding the sidebar; (c) big-image at-selection error-element check.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 25, lane: "B-follow", errors: {}, lifecycle: {}, census: {}, bigImage: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;

// ---------- (a) lifecycle ----------
{
  const EMAIL = "l25b2-buyer@nook.test", PASS = "L25b2Buyer-1!";
  const reg = await api("POST", "/auth/register", null, { name: "L25B2 Buyer", email: EMAIL, password: PASS, phone: "01712345679" });
  const BTOK = reg.j.data?.token ?? reg.j.token;
  const addr = await api("POST", "/addresses", BTOK, { recipient: "L25B2 Buyer", phone: "01712345679", address_line: "2 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205", is_default: true });
  const addrId = addr.j.data?.id ?? addr.j.id;
  const prods = await api("GET", "/products?per_page=1", BTOK);
  const p0 = (prods.j.items ?? prods.j.data?.items ?? [])[0];
  const cart = await api("POST", "/cart", BTOK, { product_id: p0.id, qty: 1 });
  const co = await api("POST", "/checkout", BTOK, { address_id: addrId, phone: "01712345679", payment_method: "cod" });
  const orderNo = co.j.data?.order_number ?? co.j.order_number;
  const orderId = co.j.data?.id ?? co.j.id;
  out.lifecycle.setup = { reg: reg.status, addr: addr.status, addrId: !!addrId, cart: cart.status, checkout: co.status, orderNo, orderId };
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(({ t }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: STOK });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => (out.errors.lifecycle = (out.errors.lifecycle ?? []).concat(String(e).slice(0, 160))));
  const dlgInfo = async () => page.evaluate(() => {
    const d = document.querySelector("dialog[open]");
    if (!d) return null;
    return { title: (d.querySelector("h2")?.innerText ?? "").trim().slice(0, 90), btns: [...d.querySelectorAll("button")].map((b) => b.innerText.trim().slice(0, 30)), text: d.innerText.slice(0, 500) };
  });
  const openManage = async () => {
    await page.goto(B + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
    await sleep(3500);
    return page.evaluate((on) => {
      const row = [...document.querySelectorAll("#suite-main table tr")].find((r) => r.innerText.includes(on));
      if (!row) return { row: false };
      const b = [...row.querySelectorAll("button, a")].find((x) => /manage|view/i.test(x.innerText || ""));
      if (b) { b.click(); return { row: true, btn: b.innerText.trim() }; } return { row: true, btn: false };
    }, orderNo);
  };
  out.lifecycle.managePlaced = await openManage();
  await sleep(2000);
  out.lifecycle.managePlacedDlg = await dlgInfo();
  const confirm = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /confirm order/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
  await sleep(2500);
  out.lifecycle.confirmClicked = confirm;
  out.lifecycle.manageConfirmed = await openManage();
  await sleep(2000);
  const ship = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /mark shipped/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
  await sleep(1500);
  const shipSubmit = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]");
    if (!d) return { dlg: false };
    const tr = d.querySelector('input[name="tracking_number"], input[name="tracking"]');
    if (tr) { tr.value = "L25BTRK002"; tr.dispatchEvent(new Event("input", { bubbles: true })); }
    const b = [...d.querySelectorAll("button")].find((x) => /mark shipped/i.test(x.innerText || ""));
    if (b) { b.click(); return { dlg: true, trackingFilled: !!tr }; } return { dlg: true, btn: false };
  });
  await sleep(3000);
  const st = await api("GET", "/seller/orders/" + encodeURIComponent(orderId), STOK);
  out.lifecycle.shipped = { ship, shipSubmit, apiStatus: st.j.data?.status ?? st.j.status, carrier: st.j.data?.carrier ?? st.j.carrier, tracking: st.j.data?.tracking_number ?? st.j.tracking_number };
  out.lifecycle.manageShippedOpen = await openManage();
  await sleep(2000);
  const mg = await dlgInfo();
  out.lifecycle.manageShipped = { ...mg, hasCancel: /cancel order/i.test(mg?.text ?? ""), dropdown: await page.evaluate(() => [...document.querySelectorAll("dialog[open] select option")].map((o) => o.textContent.trim())) };
  await page.screenshot({ path: OUT + "l25b2-shipped-modal-1280.png" });
  await ctx.close();
  const del = await api("DELETE", "/auth/account", BTOK, { password: PASS });
  out.lifecycle.cleanup = { status: del.status, orders_deleted: del.j?.orders_deleted ?? del.j?.data?.orders_deleted };
  console.log("lifecycle:", JSON.stringify(out.lifecycle).slice(0, 1400));
}

// ---------- (b) scoped census (content only, no sidebar) ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(({ t }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: STOK });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => (out.errors.census = (out.errors.census ?? []).concat(String(e).slice(0, 160))));
  const smallIn = async (sel) => page.evaluate((s) => [...document.querySelectorAll(s)].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.height < 44; }).map((el) => ({ tag: el.tagName, name: el.name || (el.innerText || "").trim().slice(0, 40), h: Math.round(el.getBoundingClientRect().height), w: Math.round(el.getBoundingClientRect().width) })), sel);
  await page.goto(B + "/commerce.html?view=seller&tab=store-profile", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.census.storeProfileForm = await smallIn(".seller-content form input, .seller-content form select, .seller-content form textarea, .seller-content form button");
  await page.goto(B + "/commerce.html?view=seller&tab=affiliate", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.census.affiliate = await smallIn(".seller-content input, .seller-content select, .seller-content button, .seller-content a");
  await page.goto(B + "/commerce.html?view=seller&tab=verification", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.census.verification = await smallIn(".seller-content input, .seller-content select, .seller-content button");
  await page.goto(B + "/commerce.html?view=seller&tab=overview", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.census.overviewContent = await smallIn(".seller-content a, .seller-content button");
  out.census.overviewTasks = await page.evaluate(() => {
    const sec = [...document.querySelectorAll(".seller-content section, .seller-content div")].find((e) => /needs attention|to do|tasks/i.test(e.querySelector("h2,h3")?.textContent ?? ""));
    if (!sec) return { found: false };
    return { found: true, heading: sec.querySelector("h2,h3")?.textContent?.trim(), rows: [...sec.querySelectorAll("a, button")].map((el) => ({ txt: (el.innerText || "").trim().slice(0, 50), h: Math.round(el.getBoundingClientRect().height) })).slice(0, 12) };
  });
  await page.goto(B + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.census.productsViewLinks = await page.evaluate(() => [...document.querySelectorAll(".seller-content table a")].filter((a) => /view/i.test(a.innerText || "")).slice(0, 6).map((a) => ({ txt: a.innerText.trim(), h: Math.round(a.getBoundingClientRect().height), w: Math.round(a.getBoundingClientRect().width) })));
  out.census.productsContentSmall = await smallIn(".seller-content input, .seller-content select, .seller-content button, .seller-content table a");
  // sidebar link heights (separate, for the record)
  out.census.sidebarLinks = await page.evaluate(() => [...document.querySelectorAll(".seller-sidebar nav a")].slice(0, 5).map((a) => ({ txt: a.innerText.trim().slice(0, 30), h: Math.round(a.getBoundingClientRect().height) })));
  console.log("census:", JSON.stringify(out.census).slice(0, 2000));
  await ctx.close();
}

// ---------- (c) big-image at-selection: new error element? ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(({ t }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: STOK });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => (out.errors.bigImage = (out.errors.bigImage ?? []).concat(String(e).slice(0, 160))));
  await page.goto(B + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  await page.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
  await sleep(1500);
  const before = await page.evaluate(() => document.querySelector("dialog[open]")?.innerText ?? "");
  const fi = await page.$('dialog[open] input[type="file"][name="photoFile"]');
  if (fi) await fi.setInputFiles("/tmp/l24b-big.png");
  await sleep(1500);
  out.bigImage = await page.evaluate((bef) => {
    const d = document.querySelector("dialog[open]");
    const after = d?.innerText ?? "";
    const newLines = after.split("\n").filter((l) => !bef.includes(l));
    const errEls = [...d.querySelectorAll('[role="alert"], .error, .field-error, [aria-invalid="true"]')].map((e) => e.innerText.trim().slice(0, 120));
    const fileRow = d.querySelector('input[name="photoFile"]')?.closest("label")?.innerText?.slice(0, 300) ?? "";
    return { newLinesAfterSelection: newLines.slice(0, 10), errEls, fileRow };
  }, before);
  await page.screenshot({ path: OUT + "l25b2-bigimage-1280.png" });
  // close without saving (Esc / close x) so nothing is created
  await page.evaluate(() => document.querySelector("#suite-dialog .icon-button")?.click());
  await sleep(800);
  console.log("bigImage:", JSON.stringify(out.bigImage).slice(0, 900));
  await ctx.close();
}
fs.writeFileSync(OUT + "l25b-follow.json", JSON.stringify(out, null, 2));
console.log("L25-B-FOLLOW DONE errors:", JSON.stringify(out.errors));
await browser.close();
