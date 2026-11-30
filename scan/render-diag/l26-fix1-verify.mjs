// L26 fix-verify: home "See preview" quick view (EN+BN, 1280+390).
// Hover card -> real click -> panel opens, URL unchanged; qty stepper;
// Add to cart with qty 2 as a fresh buyer (API register); close-x 44px;
// cleanup: cart emptied via API, test account delete attempted via API.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 26, lane: "fix1-verify", errors: [], en1280: {}, bn1280: {}, en390: {}, cleanup: {} };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const email = "l26qv-" + Date.now() + "@example.test";
const reg = await api("POST", "/auth/register", null, { email, password: "L26qv-Buyer-2026!", name: "L26QV Buyer" });
const tok = reg.j.data?.token || reg.j.token || null;
out.register = { status: reg.status, hasToken: !!tok };
async function probe(w, lang, token) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(({ t, l }) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: token, l: lang });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(4500);
  const before = await page.evaluate(() => location.href);
  await page.locator(".product-card").first().hover();
  await sleep(600);
  const res = {};
  try {
    await page.locator(".product-card .preview-btn").first().click({ timeout: 8000 });
    await sleep(1200);
    res.clicked = true;
  } catch (e) { res.clicked = false; res.clickError = String(e).split("\n")[0]; }
  res.urlAfter = await page.evaluate(() => location.href);
  res.urlUnchanged = res.urlAfter === before;
  res.panel = await page.evaluate(() => {
    const dlg = document.querySelector("#panel[open]");
    if (!dlg) return { open: false };
    const close = dlg.querySelector(".panel-head .icon-button");
    const cr = close ? close.getBoundingClientRect() : null;
    const qtyBtns = [...dlg.querySelectorAll(".qv-home-qty-btn")].map((b) => { const r = b.getBoundingClientRect(); return { h: Math.round(r.height), w: Math.round(r.width) }; });
    const add = dlg.querySelector(".qv-home-add");
    const ar = add ? add.getBoundingClientRect() : null;
    return {
      open: true,
      title: document.querySelector("#panel-title")?.innerText || null,
      name: dlg.querySelector(".qv-home-name")?.innerText || null,
      hasPhoto: !!dlg.querySelector(".qv-home-photo img, .qv-home-photo .no-image"),
      hasQty: !!dlg.querySelector(".qv-home-qty"),
      qtyBtns,
      addH: ar ? Math.round(ar.height) : null,
      addText: add?.innerText?.trim() || null,
      viewDetailsHref: dlg.querySelector(".qv-home-foot a")?.getAttribute("href") || null,
      closeXY: cr ? { h: Math.round(cr.height), w: Math.round(cr.width) } : null,
      overflow: document.documentElement.scrollWidth > window.innerWidth,
    };
  });
  // qty stepper + add to cart (only on the 1280 EN run, logged in)
  if (token && lang === "en" && w === 1280 && res.panel.open) {
    await page.locator(".qv-home-qty-btn[data-qv-qty='1']").click();
    await sleep(300);
    res.qtyAfterPlus = await page.evaluate(() => document.querySelector(".qv-home-qty")?.innerText);
    const prodId = await page.evaluate(() => document.querySelector("[data-qv-add]")?.dataset.qvAdd);
    res.productId = prodId;
    await page.locator("[data-qv-add]").click();
    await sleep(2500);
    const cart = await api("GET", "/cart", token);
    const lines = cart.j.data?.lines ?? cart.j.lines ?? cart.j.data ?? [];
    res.cartLines = Array.isArray(lines) ? lines.map((l) => ({ id: l.product_id ?? l.productId, qty: l.qty ?? l.quantity })) : cart;
    res.toast = await page.evaluate(() => document.querySelector("#toast")?.innerText || null);
  }
  await ctx.close();
  return res;
}
out.en1280 = await probe(1280, "en", tok);
out.bn1280 = await probe(1280, "bn", tok);
out.en390 = await probe(390, "en", null);
// cleanup: empty cart via API, delete test account via API
if (tok) {
  const cart = await api("GET", "/cart", tok);
  const lines = cart.j.data?.lines ?? cart.j.lines ?? [];
  let cleared = 0;
  for (const l of (Array.isArray(lines) ? lines : [])) {
    const id = l.product_id ?? l.productId;
    const r = await api("PUT", "/cart/" + id, tok, { qty: 0 });
    if (r.status < 300) cleared++;
  }
  const cart2 = await api("GET", "/cart", tok);
  const lines2 = cart2.j.data?.lines ?? cart2.j.lines ?? [];
  out.cleanup = { cleared, linesLeft: Array.isArray(lines2) ? lines2.length : lines2, deleteStatus: (await api("DELETE", "/auth/account", tok, {})).status };
}
fs.writeFileSync(OUT + "l26-fix1-verify.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
await browser.close();
