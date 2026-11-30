// L26 fix-verify: verify the concurrent Loop 26 F1 home quick-view fix in the real
// browser (do NOT redo it) + touch reachability probe for .card-hover on mobile.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 26, lane: "fix-verify", errors: [], quickView: {}, touch: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

// (1) quick view EN: hover card, real mouse click on preview-btn
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 120)));
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(4500);
  const before = await page.evaluate(() => location.href);
  await page.hover(".product-card").catch(() => {});
  await sleep(600);
  const box = await page.locator(".product-card .preview-btn").first().boundingBox();
  let clicked = {};
  if (box) {
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await sleep(2000);
    clicked = await page.evaluate(() => {
      const panel = document.querySelector("#panel, [id*='panel'], aside[open], dialog[open]");
      const body = document.querySelector("#panel-body, .panel-body");
      return {
        url: location.href,
        panelOpen: !!(document.querySelector("#panel")?.open ?? document.querySelector("dialog[open]")),
        panelText: (document.querySelector("#panel")?.innerText ?? document.querySelector("dialog[open]")?.innerText ?? "").slice(0, 400),
        closeBtn: (() => { const x = document.querySelector("#panel .icon-button, dialog[open] .icon-button, .panel-head .icon-button"); if (!x) return null; const r = x.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })(),
      };
    });
  }
  out.quickView.enMouseClick = { beforeUrl: before, box: box ? { w: Math.round(box.width), h: Math.round(box.height) } : null, ...clicked };
  // qty stepper +2 then close via panel X
  const stepper = await page.evaluate(() => {
    const plus = [...document.querySelectorAll("#panel button, dialog[open] button")].find((b) => b.dataset.qvQty === "1" || (b.innerText || "").trim() === "+");
    if (!plus) return { plusFound: false };
    plus.click(); plus.click();
    return { plusFound: true, qty: document.querySelector(".qv-home-qty")?.innerText ?? null };
  });
  await sleep(500);
  out.quickView.stepper = stepper;
  // close panel
  await page.evaluate(() => { const x = document.querySelector("#panel .icon-button, .panel-head .icon-button"); x?.click(); });
  await sleep(800);
  out.quickView.afterClose = await page.evaluate(() => ({ panelOpen: !!(document.querySelector("#panel")?.open ?? document.querySelector("dialog[open]")), url: location.href }));
  await ctx.close();
}

// (2) quick view BN label + logged-in Add to cart
{
  const email = `l26qv-buyer-${Date.now()}@nook.test`;
  const pw = "L26qv-Buyer-2026!";
  const reg = await api("POST", "/auth/register", null, { email, password: pw, name: "L26QV Buyer" });
  const tok = reg.j.data?.token;
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(({ t, l }) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: tok, l: "bn" });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 120)));
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(4500);
  const bnLabel = await page.evaluate(() => { const b = document.querySelector(".product-card .preview-btn"); return b ? b.innerText.trim() : null; });
  await page.hover(".product-card").catch(() => {});
  await sleep(600);
  const box = await page.locator(".product-card .preview-btn").first().boundingBox();
  if (box) { await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2); await sleep(2000); }
  const bnPanel = await page.evaluate(() => ({ title: document.querySelector("#panel")?.innerText?.slice(0, 200) ?? "", url: location.href }));
  // add to cart x1 from quick view (logged in)
  const added = await page.evaluate(() => { const b = document.querySelector("[data-qv-add]"); if (!b) return { found: false }; b.click(); return { found: true }; });
  await sleep(2500);
  const cart = await api("GET", "/cart", tok);
  const cartCount = JSON.stringify(cart.j).length;
  out.quickView.bn = { bnLabel, ...bnPanel, added, cartApiStatus: cart.status, cartJsonLen: cartCount };
  await ctx.close();
  // cleanup buyer (cart empties with account)
  if (tok) { const del = await api("DELETE", "/auth/account", tok, { password: pw }); out.quickView.cleanup = { deleteStatus: del.status }; }
}

// (3) touch reachability @390 (hasTouch -> hover:none media)
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 120)));
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(4500);
  out.touch = await page.evaluate(() => {
    const btn = document.querySelector(".product-card .preview-btn");
    if (!btn) return { found: false };
    const r = btn.getBoundingClientRect();
    const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    const hoverNone = window.matchMedia("(hover: none)").matches;
    const cs = getComputedStyle(btn.closest(".card-hover"));
    return { hoverNone, opacity: cs.opacity, pointerEvents: cs.pointerEvents, elementAtPoint: at ? `${at.tagName}.${String(at.className).slice(0, 40)}` : null, isButtonOnTop: at === btn || btn.contains(at), rect: { w: Math.round(r.width), h: Math.round(r.height) } };
  });
  // try tapping the preview button directly
  const box = await page.locator(".product-card .preview-btn").first().boundingBox().catch(() => null);
  if (box) {
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await sleep(2000);
    out.touch.tapResult = await page.evaluate(() => ({ url: location.href, panelOpen: !!(document.querySelector("#panel")?.open ?? document.querySelector("dialog[open]")), panelSnippet: (document.querySelector("#panel")?.innerText ?? "").slice(0, 120) }));
  }
  await ctx.close();
}
await browser.close();
fs.writeFileSync(OUT + "l26fix-verify.json", JSON.stringify(out, null, 2));
console.log("L26-fix-verify done.");
console.log("quickView EN:", JSON.stringify(out.quickView.enMouseClick).slice(0, 700));
console.log("stepper:", JSON.stringify(out.quickView.stepper), "afterClose:", JSON.stringify(out.quickView.afterClose));
console.log("quickView BN:", JSON.stringify(out.quickView.bn).slice(0, 500));
console.log("touch:", JSON.stringify(out.touch).slice(0, 600));
console.log("pageerrors:", out.errors.length, JSON.stringify(out.errors.slice(0, 3)));
