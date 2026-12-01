// L48-C flow: fresh buyer via real API only -> cart + checkout render
// (1280/390 x EN/BN, overflow + totals/address/payment copy) -> demo-seller
// login via UI -> seller dashboard + orders render -> buyer self-delete.
// No order placed, no DB writes, no seed.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 48, lane: "l48c-flow", errors: [], buyer: {}, render: {}, seller: {}, cleanup: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
async function ctxWith(w, lang, token) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(({ t, l }) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: token, l: lang });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
  return { ctx, page };
}
// --- fresh buyer via real API ---
const email = `l48c-flow-${Date.now()}@nook.test`;
const pw = "L48c-Flow-2026!";
const reg = await api("POST", "/auth/register", null, { email, password: pw, name: "L48C Flow" });
const tok = reg.j.data?.token;
out.buyer.register = { status: reg.status, hasToken: !!tok, email };
if (!tok) { fs.writeFileSync(OUT + "l48c-flow.json", JSON.stringify(out, null, 2)); console.log("NO TOKEN, abort"); await browser.close(); process.exit(1); }
const pres = await fetch(API + "/products?per_page=1"); const pd = await pres.json(); const pid = pd.items?.[0]?.id;
const add = await api("POST", "/cart", tok, { product_id: pid, quantity: 1 });
const addr = await api("POST", "/addresses", tok, { label: "Home", recipient: "L48C Flow", phone: "01700000001", address_line: "1 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205" });
out.buyer.cartAdd = { status: add.status };
out.buyer.address = { status: addr.status, addrId: addr.j.data?.id ?? addr.j.id ?? null };
const cart = await api("GET", "/cart", tok);
out.buyer.cartCount = { status: cart.status, items: cart.j.data?.items?.length ?? cart.j.items?.length ?? null, subtotal: cart.j.data?.subtotal ?? null };
// --- render cart + checkout with filled cart ---
for (const view of ["cart", "checkout"]) {
  for (const lang of ["en", "bn"]) {
    for (const w of [1280, 390]) {
      const { ctx, page } = await ctxWith(w, lang, tok);
      try {
        await page.goto(B + `/commerce.html?view=${view}`, { waitUntil: "domcontentloaded", timeout: 30000 });
        await sleep(4000);
        const info = await page.evaluate(() => {
          const t = document.querySelector("#suite-main")?.innerText ?? "";
          return { sw: document.documentElement.scrollWidth, iw: window.innerWidth, overflow: document.documentElement.scrollWidth > window.innerWidth,
            len: t.length, hasTotal: /Total|মোট/i.test(t), hasPlaceOrder: /Place order|অর্ডার করুন/i.test(t), hasAddress: /address|ঠিকানা/i.test(t),
            hasPayment: /Payment|পেমেন্ট|Cash on delivery/i.test(t), snippet: t.slice(0, 180) };
        });
        out.render[`${view}-${lang}-${w}`] = info;
      } catch (e) { out.render[`${view}-${lang}-${w}`] = { error: String(e).slice(0, 160) }; }
      await ctx.close();
    }
  }
}
// --- demo seller login via UI -> seller dashboard + orders ---
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
  await page.goto(B + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  await page.evaluate(() => { const b = [...document.querySelectorAll("button, a")].find((x) => /^\s*sign in\s*$/i.test(x.innerText || "")); b?.click(); });
  await sleep(1500);
  out.seller.dialogOpen = await page.evaluate(() => !!document.querySelector("dialog[open]"));
  await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /demo seller login/i.test(x.innerText || "")); b?.click(); });
  await sleep(4000);
  out.seller.afterLogin = await page.evaluate(() => ({ tokenSet: !!localStorage.getItem("nook-token"), mainHasOverview: (document.querySelector("#suite-main")?.innerText ?? "").includes("Overview") }));
  for (const [name, url] of [["sellerDash", B + "/commerce.html?view=seller"], ["sellerOrders", B + "/commerce.html?view=seller&tab=orders"]]) {
    for (const w of [1280, 390]) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.goto(url, { waitUntil: "domcontentloaded" });
      await sleep(3500);
      out.seller[`${name}-${w}`] = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, overflow: document.documentElement.scrollWidth > window.innerWidth, len: (document.querySelector("#suite-main")?.innerText ?? "").length, snippet: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 160) }));
    }
  }
  await ctx.close();
}
// --- cleanup: delete fresh buyer via real API ---
const del = await api("DELETE", "/auth/account", tok, { password: pw });
const relogin = await api("POST", "/auth/login", null, { email, password: pw });
out.cleanup = { deleteStatus: del.status, reloginStatus: relogin.status, email };
await browser.close();
fs.writeFileSync(OUT + "l48c-flow.json", JSON.stringify(out, null, 2));
console.log("L48-C flow done.");
console.log(JSON.stringify(out, null, 1).slice(0, 4000));
console.log("pageerrors:", out.errors.length, JSON.stringify(out.errors.slice(0, 5)));
