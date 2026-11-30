// L27 follow-up 2: close three probe gaps from the first follow-up round.
// (1) cart GET response shape after a UI add (qv-verify + cleanup read 0 lines —
// shape mismatch suspected), (2) home quick-view stepper actually changes the
// displayed qty (+ twice -> 3), (3) coupon Delete modal dismiss via the × button
// keeps the coupon (l27-follow's /cancel/i selector found no button).
// Real Chromium, local :3000. Test accounts deleted via real API.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 27, lane: "follow2", errors: [], cartShape: {}, stepperQty: {}, couponDismiss: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
async function ctxWith(w = 1280, lang = "en", token = null) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(({ t, l }) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: token, l: lang });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
  return { ctx, page };
}
// (1) cart shape + (2) panel stepper qty — same buyer
{
  const email = `l27f2-buyer-${Date.now()}@nook.test`;
  const pw = "L27f2-Buyer-2026!";
  const reg = await api("POST", "/auth/register", null, { email, password: pw, name: "L27F2 Buyer" });
  const tok = reg.j.data?.token;
  out.cartShape.register = reg.status;
  if (tok) {
    const { ctx, page } = await ctxWith(1280, "en", tok);
    const res = await fetch(B + "/api/v1/products?per_page=1"); const d = await res.json(); const pid = d.items?.[0]?.id;
    // PDP add to cart via UI
    await page.goto(B + `/commerce.html?view=product&id=${encodeURIComponent(pid)}`, { waitUntil: "domcontentloaded" });
    await sleep(4000);
    const added = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /add to cart/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
    await sleep(2500);
    const cart = await api("GET", "/cart", tok);
    out.cartShape = { ...out.cartShape, added, status: cart.status, topKeys: Object.keys(cart.j.data ?? cart.j ?? {}), raw: JSON.stringify(cart.j).slice(0, 500) };
    // home quick view stepper: open panel, click + twice, read qty display
    await page.goto(B + "/", { waitUntil: "domcontentloaded" });
    await sleep(4500);
    await page.hover(".product-card").catch(() => {});
    await sleep(500);
    const box = await page.locator(".product-card .preview-btn").first().boundingBox();
    if (box) { await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2); await sleep(2000); }
    const qtyBefore = await page.evaluate(() => { const p = document.querySelector("#panel"); return p ? (p.innerText.match(/Quantity\s*\n?[−\-]?\n?(\d+)/)?.[1] ?? p.innerText.slice(p.innerText.indexOf("Quantity"), p.innerText.indexOf("Quantity") + 40)) : null; });
    await page.evaluate(() => {
      const p = document.querySelector("#panel"); if (!p) return;
      const plus = [...p.querySelectorAll("button")].find((b) => b.innerText.trim() === "+");
      plus?.click(); plus?.click();
    });
    await sleep(1000);
    const qtyAfter = await page.evaluate(() => { const p = document.querySelector("#panel"); return p ? (p.innerText.match(/Quantity\s*\n?[−\-]?\n?(\d+)/)?.[1] ?? p.innerText.slice(p.innerText.indexOf("Quantity"), p.innerText.indexOf("Quantity") + 40)) : null; });
    out.stepperQty = { qtyBefore, qtyAfter, panelOpen: await page.evaluate(() => !!document.querySelector("#panel")?.open) };
    const del = await api("DELETE", "/auth/account", tok, { password: pw });
    const relogin = await api("POST", "/auth/login", null, { email, password: pw });
    out.cartShape.cleanup = { deleteStatus: del.status, reloginStatus: relogin.status };
    await ctx.close();
  }
}
// (3) coupon dismiss via ×
{
  const { ctx, page } = await ctxWith(1280, "en", STOK);
  await page.goto(B + "/commerce.html?view=seller&tab=promotions", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const code = "L27F2" + String(Math.floor(Math.random() * 900 + 100));
  const created = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /create coupon/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
  await sleep(1200);
  let createdOk = false;
  if (created) {
    const f = async (n, v) => { const el = await page.$(`dialog[open] [name="${n}"]`); if (el) { await el.fill(v); return true; } return false; };
    await f("code", code); await f("percent", "10");
    const save = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /save|create/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
    await sleep(3000);
    createdOk = JSON.stringify((await api("GET", "/seller/coupons", STOK)).j).includes(code);
  }
  out.couponDismiss.create = { clicked: created, code, inApi: createdOk };
  if (createdOk) {
    await page.evaluate((cd) => { const row = [...document.querySelectorAll("#suite-main table tr")].find((r) => r.innerText.includes(cd)); const b = row && [...row.querySelectorAll("button")].find((x) => /delete/i.test(x.innerText || "")); b?.click(); }, code);
    await sleep(1500);
    const modalBtns = await page.evaluate(() => { const d = document.querySelector("dialog[open]"); return d ? [...d.querySelectorAll("button")].map((b) => ({ txt: (b.innerText || "").trim(), cls: b.className.slice(0, 40) })) : null; });
    const dismissedX = await page.evaluate(() => { const d = document.querySelector("dialog[open]"); if (!d) return false; const x = d.querySelector(".icon-button"); if (!x) return false; x.click(); return true; });
    await sleep(1200);
    const stillAfterX = JSON.stringify((await api("GET", "/seller/coupons", STOK)).j).includes(code);
    const modalClosed = await page.evaluate(() => !document.querySelector("dialog[open]"));
    // now delete for real
    await page.evaluate((cd) => { const row = [...document.querySelectorAll("#suite-main table tr")].find((r) => r.innerText.includes(cd)); const b = row && [...row.querySelectorAll("button")].find((x) => /delete/i.test(x.innerText || "")); b?.click(); }, code);
    await sleep(1500);
    const confirmed = await page.evaluate(() => { const d = document.querySelector("dialog[open]"); if (!d) return { modal: false }; const b = [...d.querySelectorAll("button")].find((x) => /delete coupon|confirm/i.test(x.innerText || "")); if (b) { b.click(); return { modal: true, clicked: b.innerText.trim() }; } return { modal: true, clicked: null }; });
    await sleep(2000);
    const gone = !JSON.stringify((await api("GET", "/seller/coupons", STOK)).j).includes(code);
    out.couponDismiss.verify = { modalBtns, dismissedX, stillAfterX, modalClosed, confirmed, goneAfterConfirm: gone };
  }
  await ctx.close();
}
await browser.close();
fs.writeFileSync(OUT + "l27-follow2.json", JSON.stringify(out, null, 2));
console.log("L27-FOLLOW2 done.");
console.log("cartShape:", JSON.stringify(out.cartShape).slice(0, 700));
console.log("stepperQty:", JSON.stringify(out.stepperQty));
console.log("couponDismiss:", JSON.stringify(out.couponDismiss).slice(0, 700));
console.log("pageerrors:", out.errors.length, JSON.stringify(out.errors.slice(0, 5)));
