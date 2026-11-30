// L26 follow-up probes: resolve audit ambiguities before the fix batch.
// (1) home preview real-click timeout cause + intended behaviour
// (2) IPR BN "Report" leftover (3) wholesale sourcing-tab long-form BN
// (4) affiliate repaint trigger (5) seller dialog close-x 44px
// (6) wholesale services "Dropshipping" (7) PDP "1 Review" singular (Spykar).
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 26, lane: "followup", errors: [], preview: {}, iprBn: {}, sourcingBn: {}, affiliateRepaint: {}, closeX: {}, dropship: {}, singular: {} };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
async function ctxWith(w = 1280, lang = "en", token = null) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(({ t, l }) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: token, l: lang });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
  return { ctx, page };
}
const DEMO = { email: "demo-seller@nook.local", password: "demo1234" };

// ---------- (1) home preview ----------
{
  const { ctx, page } = await ctxWith();
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(4500);
  const probe = await page.evaluate(() => {
    const b = document.querySelector(".product-card .preview-btn");
    if (!b) return { found: false };
    const r = b.getBoundingClientRect();
    const cs = getComputedStyle(b);
    const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    const hover = b.closest(".card-hover");
    const hcs = hover ? getComputedStyle(hover) : null;
    return {
      found: true, rect: { w: Math.round(r.width), h: Math.round(r.height) },
      style: { visibility: cs.visibility, opacity: cs.opacity, pointerEvents: cs.pointerEvents, display: cs.display },
      hoverStyle: hcs ? { visibility: hcs.visibility, opacity: hcs.opacity, pointerEvents: hcs.pointerEvents } : null,
      atPoint: at ? (at.tagName + "." + (at.className && at.className.baseVal === undefined ? String(at.className).slice(0, 60) : "")) : null,
      atIsButton: at === b,
    };
  });
  out.preview.inspect = probe;
  // hover the card, then real-click
  const card = page.locator(".product-card").first();
  await card.hover();
  await sleep(600);
  const afterHover = await page.evaluate(() => {
    const b = document.querySelector(".product-card .preview-btn");
    const cs = getComputedStyle(b);
    const r = b.getBoundingClientRect();
    const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return { opacity: cs.opacity, visibility: cs.visibility, pointerEvents: cs.pointerEvents, atIsButton: at === b, atTag: at ? at.tagName + "." + String(at.className || "").slice(0, 40) : null };
  });
  out.preview.afterHover = afterHover;
  let click = {};
  try {
    await page.locator(".product-card .preview-btn").first().click({ timeout: 5000 });
    await sleep(1200);
    click = { ok: true, url: await page.evaluate(() => location.href), dialogOpen: await page.evaluate(() => !!document.querySelector("[data-dialog], .quick-view, dialog[open]")) };
  } catch (e) { click = { ok: false, error: String(e).split("\n").slice(0, 3).join(" | ") }; }
  out.preview.realClickAfterHover = click;
  await ctx.close();
}

// ---------- (2) IPR BN ----------
{
  const { ctx, page } = await ctxWith(1280, "bn");
  await page.goto(B + "/ipr.html", { waitUntil: "domcontentloaded" }).catch(() => {});
  await sleep(2500);
  const url = await page.evaluate(() => location.href);
  // find the IPR route: try links from footer/help if /ipr.html 404s
  out.iprBn.url = url;
  const txt = await page.evaluate(() => document.body.innerText);
  const latin = [...new Set((txt.match(/[A-Za-z][A-Za-z'’\-\s]{2,}/g) || []).map((s) => s.trim()).filter((s) => s.length > 2))].slice(0, 40);
  out.iprBn.latinStrings = latin;
  out.iprBn.hasReport = txt.includes("রিপোর্ট");
  out.iprBn.hasReportEn = /\bReport\b/.test(txt);
  await ctx.close();
}

// ---------- (3) wholesale sourcing tab BN ----------
{
  const { ctx, page } = await ctxWith(1280, "bn");
  await page.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const tabs = await page.evaluate(() => {
    const btns = [...document.querySelectorAll("button, [role=tab], a")].filter((b) => /Sourcing|সোর্সিং/i.test(b.innerText || ""));
    return btns.slice(0, 4).map((b) => b.innerText.trim().slice(0, 60));
  });
  out.sourcingBn.tabs = tabs;
  // click the sourcing tab if present
  const clicked = await page.evaluate(() => {
    const b = [...document.querySelectorAll("button, [role=tab]")].find((x) => /সোর্সিং|Sourcing/i.test(x.innerText || ""));
    if (b) { b.click(); return b.innerText.trim().slice(0, 60); } return null;
  });
  out.sourcingBn.clicked = clicked;
  await sleep(1500);
  const txt = await page.evaluate(() => document.body.innerText);
  const latin = [...new Set((txt.match(/[A-Za-z][A-Za-z'’\-\s]{3,}/g) || []).map((s) => s.trim()).filter((s) => s.length > 3))].slice(0, 40);
  out.sourcingBn.latinStrings = latin;
  out.sourcingBn.latinCount = latin.length;
  await ctx.close();
}

// ---------- (4) affiliate repaint: EN -> BN live switch, no reload ----------
{
  const { ctx, page } = await ctxWith(1280, "en");
  await page.goto(B + "/commerce.html?view=affiliate", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  const before = await page.evaluate(() => document.body.innerText.slice(0, 400));
  // switch language via the header language control if present, else localStorage + re-render trigger
  const switched = await page.evaluate(() => {
    const btn = [...document.querySelectorAll("button, select, a")].find((x) => /বাংলা|BN|Language/i.test(x.innerText || x.value || ""));
    if (btn) { btn.click(); return btn.tagName + ":" + (btn.innerText || btn.value || "").trim().slice(0, 30); }
    return null;
  });
  out.affiliateRepaint.switchControl = switched;
  await sleep(1500);
  let txt = await page.evaluate(() => document.body.innerText);
  const latinAfterSwitch = [...new Set((txt.match(/[A-Za-z][A-Za-z'’\-\s]{3,}/g) || []).map((s) => s.trim()).filter((s) => s.length > 3))].slice(0, 30);
  out.affiliateRepaint.latinAfterLiveSwitch = latinAfterSwitch;
  // now reload in BN and compare
  await page.evaluate(() => localStorage.setItem("nook-market-store-language", "bn"));
  await page.reload({ waitUntil: "domcontentloaded" });
  await sleep(3000);
  txt = await page.evaluate(() => document.body.innerText);
  const latinAfterReload = [...new Set((txt.match(/[A-Za-z][A-Za-z'’\-\s]{3,}/g) || []).map((s) => s.trim()).filter((s) => s.length > 3))].slice(0, 30);
  out.affiliateRepaint.latinAfterReloadBn = latinAfterReload;
  out.affiliateRepaint.beforeEn = before.includes("Affiliate");
  await ctx.close();
}

// ---------- (5) seller dialog close-x + (6) dropshipping + (7) singular need demo login ----------
let token = null;
{
  const r = await fetch(API + "/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(DEMO) });
  const j = await r.json().catch(() => ({}));
  token = j.token || j.data?.token || null;
  out.demoLogin = r.status;
}
if (token) {
  const { ctx, page } = await ctxWith(1280, "en", token);
  await page.goto(B + "/seller.html", { waitUntil: "domcontentloaded" });
  await sleep(4000);
  // open coupons tab then delete modal via API-created coupon is complex; instead measure any dialog close-x:
  // open the product wizard (Add product) and measure its close button
  const wiz = await page.evaluate(() => {
    const b = [...document.querySelectorAll("button")].find((x) => /Add product/i.test(x.innerText || ""));
    if (b) { b.click(); return true; } return false;
  });
  await sleep(1200);
  const closeProbe = await page.evaluate(() => {
    const dlg = document.querySelector("dialog[open], .modal, [role=dialog]");
    if (!dlg) return { dialog: false };
    const xs = [...dlg.querySelectorAll("button")].filter((b) => (b.innerText || "").trim() === "×" || /close/i.test(b.getAttribute("aria-label") || ""));
    return { dialog: true, closes: xs.map((b) => { const r = b.getBoundingClientRect(); return { h: Math.round(r.height), w: Math.round(r.width), label: b.getAttribute("aria-label") }; }) };
  });
  out.closeX.wizard = { opened: wiz, ...closeProbe };
  // close wizard via Escape / its close btn
  await page.keyboard.press("Escape");
  await sleep(500);
  await ctx.close();
}
// (6) wholesale services dropshipping string
{
  const { ctx, page } = await ctxWith(1280, "en");
  await page.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  const svc = await page.evaluate(() => {
    const btns = [...document.querySelectorAll("button, a")].filter((b) => /Services|সেবা/i.test(b.innerText || ""));
    return btns.slice(0, 3).map((b) => b.innerText.trim().slice(0, 40));
  });
  const clicked = await page.evaluate(() => {
    const b = [...document.querySelectorAll("button, a")].find((x) => /^(Services|সেবা)$/i.test((x.innerText || "").trim()));
    if (b) { b.click(); return true; } return false;
  });
  await sleep(1200);
  const txt = await page.evaluate(() => document.body.innerText);
  out.dropship = { svcButtons: svc, clicked, hasDropshipping: /Dropshipping/i.test(txt), hasDropshippingApi: /Dropshipping API/i.test(txt), snippet: txt.slice(0, 600) };
  await ctx.close();
}
// (7) PDP singular — find the 1-review product (Spykar per Loop 25)
{
  const { ctx, page } = await ctxWith(1280, "en");
  await page.goto(B + "/commerce.html?view=search&q=spykar", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  const first = await page.evaluate(() => {
    const a = document.querySelector(".product-card .product-title, [data-product]");
    return a ? (a.dataset.product || null) : null;
  });
  if (first) {
    await page.goto(B + "/commerce.html?view=product&id=" + first, { waitUntil: "domcontentloaded" });
    await sleep(3000);
    const txt = await page.evaluate(() => document.body.innerText);
    out.singular = { productId: first, has1Review: /1 Review(?![s])/.test(txt) || txt.includes("1 Review\n") || /\(1\)/.test(txt), has1Reviews: /1 Reviews/.test(txt), reviewLine: (txt.match(/Customer Reviews.*|.*Review.*/g) || []).slice(0, 5) };
  } else out.singular = { productId: null };
  await ctx.close();
}

fs.writeFileSync(OUT + "l26-followup.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
await browser.close();
