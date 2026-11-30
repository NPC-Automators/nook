// L25-A follow-up: (1) buyer flow redo (select-aware fill); (2) BN buyer-pages full
// Latin-leaf dump with classification; (3) strict small-target census with context.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 25, lane: "A-follow", errors: {}, flow: {}, bnBuyer: {}, small: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const prodRes = await fetch(API + "/products?per_page=1").then((r) => r.json()).catch(() => ({}));
const pid = prodRes.items?.[0]?.id ?? prodRes.data?.items?.[0]?.id ?? "";

// ---------- (1) buyer flow ----------
{
  const EMAIL = "l25a2-buyer@nook.test", PASS = "L25a2Buyer-1!";
  const reg = await api("POST", "/auth/register", null, { name: "L25A2 Buyer", email: EMAIL, password: PASS, phone: "01712345678" });
  let tok = reg.j.data?.token ?? reg.j.token;
  if (!tok) { const lg = await api("POST", "/auth/login", null, { email: EMAIL, password: PASS }); tok = lg.j.data?.token ?? lg.j.token; }
  out.flow.register = { status: reg.status, hasToken: !!tok };
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, tok);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => (out.errors.flow = (out.errors.flow ?? []).concat(String(e).slice(0, 160))));
  page.on("dialog", async (d) => { out.flow.nativeDialog = d.type() + ": " + d.message().slice(0, 120); await d.accept(); });
  await page.goto(B + "/commerce.html?view=product&id=" + encodeURIComponent(pid), { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const added = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /add to cart/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
  await sleep(2500);
  out.flow.addToCart = added;
  await page.goto(B + "/commerce.html?view=cart", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.flow.cartText = await page.evaluate(() => document.querySelector("#suite-main")?.innerText.slice(0, 200) ?? "");
  const co = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button, #suite-main a")].find((x) => /checkout|place order/i.test(x.innerText || "")); if (b) { b.click(); return b.innerText.trim().slice(0, 40); } return null; });
  await sleep(3000);
  out.flow.checkoutBtn = co;
  out.flow.checkoutFields = await page.evaluate(() => [...document.querySelectorAll("#suite-main input, #suite-main select, #suite-main textarea")].map((e) => ({ name: e.name, tag: e.tagName, type: e.type ?? "" })));
  // select-aware fill
  const fillField = async (name, val) => {
    const el = await page.$(`#suite-main [name="${name}"]`);
    if (!el) return "missing";
    const tag = await el.evaluate((e) => e.tagName);
    try {
      if (tag === "SELECT") { await el.selectOption({ label: val }).catch(async () => { await el.selectOption({ value: val }); }); return "select:" + val; }
      await el.fill(val); return "filled";
    } catch (e) { return "ERR:" + String(e).slice(0, 80); }
  };
  out.flow.filled = {};
  out.flow.filled.recipient = await fillField("recipient", "L25A2 Buyer");
  out.flow.filled.phone = await fillField("phone", "01712345678");
  out.flow.filled.address = await fillField("address", "House 1, Road 2, Dhanmondi, Dhaka");
  out.flow.filled.state = await fillField("state", "Dhaka");
  out.flow.filled.city = await fillField("city", "Dhaka");
  out.flow.filled.zip = await fillField("zip", "1212");
  const placed = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /place order/i.test(x.innerText || "")); if (b) { b.click(); return b.innerText.trim().slice(0, 40); } return null; });
  await sleep(4000);
  out.flow.placeBtn = placed;
  out.flow.afterPlace = await page.evaluate(() => ({ url: location.href, text: document.querySelector("#suite-main")?.innerText.slice(0, 300) ?? "", toast: document.querySelector("#suite-toast")?.innerText?.slice(0, 160) ?? "" }));
  const orders = await api("GET", "/orders", tok);
  const items = orders.j.data?.items ?? orders.j.items ?? [];
  out.flow.ordersApi = { status: orders.status, count: items.length, first: items[0]?.order_number ?? items[0]?.id ?? null };
  // orders page: open detail, cancel via UI
  await page.goto(B + "/commerce.html?view=orders", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.flow.ordersPage = await page.evaluate(() => document.querySelector("#suite-main")?.innerText.slice(0, 300) ?? "");
  const opened = await page.evaluate(() => {
    const el = [...document.querySelectorAll('#suite-main a, #suite-main button')].find((x) => /view|details|manage/i.test(x.innerText || ""));
    if (el) { el.click(); return el.innerText.trim().slice(0, 30); } return null;
  });
  await sleep(2500);
  out.flow.orderDetailOpened = opened;
  out.flow.orderDetail = await page.evaluate(() => document.querySelector("#suite-main")?.innerText.slice(0, 400) ?? "");
  const cancel = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /cancel order/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
  await sleep(3000);
  out.flow.cancelClicked = cancel;
  out.flow.afterCancel = await page.evaluate(() => ({ text: document.querySelector("#suite-main")?.innerText.slice(0, 300) ?? "", toast: document.querySelector("#suite-toast")?.innerText?.slice(0, 160) ?? "" }));
  const orders2 = await api("GET", "/orders", tok);
  const items2 = orders2.j.data?.items ?? orders2.j.items ?? [];
  out.flow.ordersAfterCancel = items2.map((o) => ({ n: o.order_number, s: o.status }));
  await page.screenshot({ path: OUT + "l25a2-orders-1280.png" });
  const del = await api("DELETE", "/auth/account", tok, { password: PASS });
  out.flow.cleanup = { status: del.status, orders_deleted: del.j?.orders_deleted ?? del.j?.data?.orders_deleted };
  const relog = await api("POST", "/auth/login", null, { email: EMAIL, password: PASS });
  out.flow.reloginAfterDelete = relog.status;
  await ctx.close();
  console.log("flow:", JSON.stringify(out.flow).slice(0, 1800));
}

// ---------- (2) BN buyer-pages full Latin dump ----------
{
  const views = [["home", "/"], ["search", "/?q=shoes"], ["deals", "/?department=deals#catalogue"], ["pdp", "/commerce.html?view=product&id=" + encodeURIComponent(pid)], ["cart", "/commerce.html?view=cart"], ["orders", "/commerce.html?view=orders"], ["account", "/commerce.html?view=account"], ["help", "/commerce.html?view=help"], ["wholesale", "/commerce.html?view=wholesale"], ["store", "/commerce.html?view=store&id=demo-store"], ["categories", "/commerce.html?view=categories"], ["protection", "/commerce.html?view=protection"], ["affiliate", "/commerce.html?view=affiliate"], ["ipr", "/commerce.html?view=ipr"]];
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "bn"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => (out.errors.bn = (out.errors.bn ?? []).concat(String(e).slice(0, 160))));
  for (const [name, url] of views) {
    await page.goto(B + url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await sleep(3500);
    const leaves = await page.evaluate(() => {
      const all = [];
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
      let n;
      while ((n = walk.nextNode())) {
        if (n.children.length === 0) {
          const t = (n.textContent || "").trim();
          if (/[A-Za-z]{2,}/.test(t) && t.length < 200) all.push(t.slice(0, 140));
        }
      }
      return all;
    });
    // classify: data = noscript fallback, brand/coupon/SKU/product names (inside product cards), country/currency, chips, social brands
    const ui = leaves.filter((t) => {
      if (/needs JavaScript enabled/i.test(t)) return false;
      if (/^(App Store|Google Play)/.test(t)) return false;
      if (/^(Bangladesh|English|BDT|BD)$/.test(t)) return false;
      if (/^(headphones|sneakers|watch|lipstick|backpack|perfume|laptop sleeve|sari)$/.test(t)) return false;
      if (/Facebook|Instagram|YouTube/i.test(t)) return false;
      if (/^(ADIDAS|NOOKBF\d+|L2\d\w+|SKU|Demo Store)/.test(t)) return false;
      return true;
    });
    out.bnBuyer[name] = { totalLatin: leaves.length, uiCandidateCount: ui.length, ui: ui.slice(0, 60) };
    console.log(`BN ${name}: latin=${leaves.length} uiCandidates=${ui.length}`);
  }
  await ctx.close();
}

// ---------- (3) strict small-target census ----------
{
  const views = [["home", "/"], ["search", "/?q=shoes"], ["deals", "/?department=deals#catalogue"], ["categories", "/commerce.html?view=categories"], ["pdp", "/commerce.html?view=product&id=" + encodeURIComponent(pid)], ["account", "/commerce.html?view=account"]];
  for (const w of [1280, 390]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
    await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
    const page = await ctx.newPage();
    page.on("pageerror", (e) => (out.errors.small = (out.errors.small ?? []).concat(String(e).slice(0, 160))));
    for (const [name, url] of views) {
      await page.goto(B + url, { waitUntil: "domcontentloaded", timeout: 30000 });
      await sleep(3500);
      const small = await page.evaluate(() => {
        const res = [];
        for (const el of document.querySelectorAll("a,button,input,select,textarea")) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0 || r.height >= 44) continue;
          const cs = getComputedStyle(el);
          if (cs.display === "none" || cs.visibility === "hidden") continue;
          // must be effectively visible: some ancestor chain visible + not in a closed dialog/menu
          if (el.closest("dialog:not([open])")) continue;
          const inCard = !!el.closest(".product-card,.rich-card");
          const inNav = !!el.closest("nav,.market-nav,header");
          const inFooter = !!el.closest("footer");
          res.push({ tag: el.tagName, txt: (el.innerText || el.value || el.getAttribute("aria-label") || el.name || el.placeholder || "").trim().slice(0, 40), h: Math.round(r.height), w: Math.round(r.width), ctx: inCard ? "card" : inNav ? "nav" : inFooter ? "footer" : "page" });
        }
        return res;
      });
      const byCtx = {};
      for (const s of small) byCtx[s.ctx] = (byCtx[s.ctx] ?? 0) + 1;
      out.small[`${w}-${name}`] = { count: small.length, byCtx, samples: small.filter((s) => s.ctx !== "card").slice(0, 15), cardSamples: small.filter((s) => s.ctx === "card").slice(0, 5) };
      console.log(`small ${w} ${name}: count=${small.length} byCtx=${JSON.stringify(byCtx)}`);
    }
    await ctx.close();
  }
}
fs.writeFileSync(OUT + "l25a-follow.json", JSON.stringify(out, null, 2));
console.log("L25-A-FOLLOW DONE errors:", JSON.stringify(out.errors));
await browser.close();
