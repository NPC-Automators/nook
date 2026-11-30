// L27 carry-over #1 verify: home quick-view side panel (Loop 26 F1) + touch fix (F2).
// Mouse EN+BN @1280, touch @390, stepper, logged-in Add to cart, URL unchanged, 44px.
// Real Chromium (headless_shell-1148), local :3000. No backend changes, no push.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 27, lane: "qv-verify", errors: [], en1280: {}, bn1280: {}, touch390: {}, addToCart: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
async function ctxWith(w = 1280, lang = "en", token = null, touch = false) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 }, ...(touch ? { hasTouch: true, isMobile: true } : {}) });
  await ctx.addInitScript(({ t, l }) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: token, l: lang });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
  return { ctx, page };
}
const panelInfo = async (page) => page.evaluate(() => {
  const p = document.querySelector("#panel");
  if (!p || !p.open) return { open: false };
  const txt = p.innerText ?? "";
  const size = (sel) => { const el = p.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; };
  return {
    open: true, url: location.href,
    title: (p.querySelector("h2, .panel-title")?.innerText ?? "").trim().slice(0, 60),
    text: txt.slice(0, 420),
    hasQtyStepper: /Quantity|পরিমাণ/.test(txt), hasAddToCart: /Add to cart|কার্টে যোগ করুন/.test(txt),
    hasViewDetails: /View details|বিবরণ দেখুন/.test(txt), hasSave: /Save|সংরক্ষণ|সেভ|Save /.test(txt),
    closeX: size(".panel-head .icon-button, .icon-button"),
    qtyBtns: [...p.querySelectorAll("button")].filter((b) => b.innerText.trim() === "+" || b.innerText.trim() === "−" || b.innerText.trim() === "-").map((b) => { const r = b.getBoundingClientRect(); return Math.round(r.height); }),
  };
});
const openPanel = async (page, useTouch) => {
  await page.evaluate(() => { document.querySelector(".product-card")?.scrollIntoView({ block: "center" }); });
  await sleep(600);
  if (!useTouch) { await page.hover(".product-card").catch(() => {}); await sleep(500); }
  const box = await page.locator(".product-card .preview-btn").first().boundingBox();
  if (!box) return { box: false };
  if (useTouch) await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  else await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await sleep(2000);
  return { box: true };
};
// EN @1280 mouse
{
  const { ctx, page } = await ctxWith(1280, "en");
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(4500);
  out.en1280.btns = await page.evaluate(() => {
    const all = [...document.querySelectorAll(".product-card .preview-btn")];
    return { count: all.length, dataPreview: all.filter((b) => b.dataset.preview).length, label: all[0]?.innerText.trim() ?? null };
  });
  const urlBefore = await page.evaluate(() => location.href);
  await openPanel(page, false);
  out.en1280 = { ...out.en1280, urlBefore, ...(await panelInfo(page)) };
  const step = await page.evaluate(() => {
    const p = document.querySelector("#panel"); if (!p || !p.open) return { open: false };
    const plus = [...p.querySelectorAll("button")].find((b) => b.innerText.trim() === "+");
    if (!plus) return { plus: false };
    plus.click(); plus.click();
    return { plus: true, qtyInput: p.querySelector(".qty-stepper input, input[type='number']")?.value ?? null };
  });
  await sleep(800);
  out.en1280.stepper = step;
  await page.evaluate(() => { document.querySelector("#panel")?.querySelector(".panel-head .icon-button")?.click(); });
  await sleep(800);
  out.en1280.closed = await page.evaluate(() => ({ open: !!document.querySelector("#panel")?.open }));
  await ctx.close();
}
// BN @1280 mouse
{
  const { ctx, page } = await ctxWith(1280, "bn");
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(4500);
  const urlBefore = await page.evaluate(() => location.href);
  await openPanel(page, false);
  const info = await panelInfo(page);
  const latin = (info.text.match(/[A-Za-z]{4,}/g) || []).filter((w) => !["Nook", "Demo", "Store", "Spykar", "Men", "Stripes", "Grey", "Sweaters"].includes(w));
  out.bn1280 = { urlBefore, ...info, latinWords: [...new Set(latin)].slice(0, 12) };
  await ctx.close();
}
// Touch @390
{
  const { ctx, page } = await ctxWith(390, "en", null, true);
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(4500);
  out.touch390.before = await page.evaluate(() => {
    const btn = document.querySelector(".product-card .preview-btn");
    const cs = getComputedStyle(btn.closest(".card-hover"));
    return { hoverNone: window.matchMedia("(hover: none)").matches, opacity: cs.opacity, pointerEvents: cs.pointerEvents };
  });
  await openPanel(page, true);
  out.touch390 = { ...out.touch390, ...(await panelInfo(page)) };
  // desktop hover still works (same page, mouse)
  await page.evaluate(() => { document.querySelector("#panel")?.querySelector(".panel-head .icon-button")?.click(); });
  await sleep(800);
  await openPanel(page, false);
  out.touch390.desktopHoverAfterTouch = await panelInfo(page);
  await ctx.close();
}
// Logged-in Add to cart from the panel (qty 2), then cleanup via real API.
{
  const email = `l27qv-buyer-${Date.now()}@nook.test`;
  const pw = "L27qv-Buyer-2026!";
  const reg = await api("POST", "/auth/register", null, { email, password: pw, name: "L27QV Buyer" });
  const tok = reg.j.data?.token;
  out.addToCart = { register: reg.status, hasToken: !!tok };
  if (tok) {
    const { ctx, page } = await ctxWith(1280, "en", tok);
    await page.goto(B + "/", { waitUntil: "domcontentloaded" });
    await sleep(4500);
    await openPanel(page, false);
    const added = await page.evaluate(() => {
      const p = document.querySelector("#panel"); if (!p || !p.open) return { open: false };
      const plus = [...p.querySelectorAll("button")].find((b) => b.innerText.trim() === "+");
      if (plus) plus.click();
      const add = [...p.querySelectorAll("button")].find((b) => /Add to cart/i.test(b.innerText || ""));
      if (!add) return { open: true, addBtn: false };
      add.click(); return { open: true, addBtn: true };
    });
    await sleep(2500);
    const cart = await api("GET", "/cart", tok);
    const lines = cart.j.data?.items ?? cart.j.items ?? [];
    out.addToCart = { ...out.addToCart, ...added, cartStatus: cart.status, lines: lines.map((l) => ({ qty: l.quantity ?? l.qty, id: String(l.product_id ?? l.id ?? "").slice(0, 8) })) };
    for (const l of lines) { await api("DELETE", `/cart/${l.product_id ?? l.id}`, tok); }
    const del = await api("DELETE", "/auth/account", tok, { password: pw });
    const relogin = await api("POST", "/auth/login", null, { email, password: pw });
    out.addToCart.cleanup = { deleteStatus: del.status, reloginStatus: relogin.status };
    await ctx.close();
  }
}
await browser.close();
fs.writeFileSync(OUT + "l27-qv-verify.json", JSON.stringify(out, null, 2));
console.log("L27-QV done.");
console.log("en1280:", JSON.stringify(out.en1280).slice(0, 900));
console.log("bn1280:", JSON.stringify(out.bn1280).slice(0, 700));
console.log("touch390:", JSON.stringify(out.touch390).slice(0, 700));
console.log("addToCart:", JSON.stringify(out.addToCart));
console.log("pageerrors:", out.errors.length, JSON.stringify(out.errors.slice(0, 5)));
