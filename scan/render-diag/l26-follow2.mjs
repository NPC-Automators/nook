// L26 follow-up 2: (1) home preview-btn REAL pointer probe, (2) singular on the
// 1-review Spykar PDP, (3) IPR BN wording dump, (4) close X with long wait,
// (5) buyer flow completion with correct API shapes, (6) wholesale services
// list, (7) Coupon Center content, (8) cleanup of L26-A/L26-C test buyers.
import { chromium } from "playwright-core";
import fs from "fs";
import { execSync } from "child_process";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 26, lane: "follow2", errors: [], previewPointer: {}, singular: {}, iprBn: {}, closeX: {}, flow: {}, wholesale: {}, couponCenter: {}, cleanup: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
async function ctxWith(w = 1280, lang = "en", token = null) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(({ t, l }) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: token, l: lang });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 120)));
  return { ctx, page };
}

// (1) preview real pointer
{
  const { ctx, page } = await ctxWith();
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(4500);
  const probe = await page.evaluate(() => {
    const card = document.querySelector(".product-card");
    const btn = card?.querySelector(".preview-btn");
    if (!btn) return { found: false };
    const r = btn.getBoundingClientRect();
    const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
    const at = document.elementFromPoint(cx, cy);
    const cs = getComputedStyle(btn);
    return {
      rect: { w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), y: Math.round(r.y) },
      center: { x: Math.round(cx), y: Math.round(cy) },
      elementAtPoint: at ? `${at.tagName}.${String(at.className).slice(0, 60)}` : null,
      isButtonOnTop: at === btn || btn.contains(at),
      pointerEvents: cs.pointerEvents, opacity: cs.opacity, visibility: cs.visibility,
      hoverOpacity: (() => { const h = card.querySelector(".card-hover"); return h ? getComputedStyle(h).opacity : null; })(),
    };
  });
  // hover the card, then re-probe + real mouse click at center
  await page.hover(".product-card").catch(() => {});
  await sleep(600);
  const probeHover = await page.evaluate(() => {
    const btn = document.querySelector(".product-card .preview-btn");
    const r = btn.getBoundingClientRect();
    const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
    const at = document.elementFromPoint(cx, cy);
    return { elementAtPoint: at ? `${at.tagName}.${String(at.className).slice(0, 60)}` : null, isButtonOnTop: at === btn || btn.contains(at), hoverOpacity: getComputedStyle(document.querySelector(".product-card .card-hover")).opacity };
  });
  const before = await page.evaluate(() => location.href);
  let mouseClick = {};
  try {
    const btn = page.locator(".product-card .preview-btn").first();
    const box = await btn.boundingBox();
    if (box) {
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await sleep(2500);
      mouseClick = await page.evaluate(() => ({ url: location.href, dialogOpen: !!document.querySelector("dialog[open]") }));
    } else mouseClick = { noBox: true };
  } catch (e) { mouseClick = { error: String(e).slice(0, 200) }; }
  out.previewPointer = { beforeHover: probe, afterHover: probeHover, beforeUrl: before, mouseClick };
  await ctx.close();
}

// (2) singular on Spykar PDP (the 1-review product)
{
  const res = await fetch(B + "/api/v1/products?q=Spykar&per_page=5"); const d = await res.json();
  const prod = (d.items || []).find((p) => (p.name || "").includes("Spykar")) || d.items?.[0];
  const { ctx, page } = await ctxWith(1280, "en");
  await page.goto(B + `/commerce.html?view=product&id=${encodeURIComponent(prod.id)}`, { waitUntil: "domcontentloaded" });
  await sleep(4000);
  const en = await page.evaluate(() => { const t = document.querySelector("#suite-main")?.innerText ?? ""; return { has1Reviews: t.includes("1 Reviews"), has1Review: /1 Review[^s]/.test(t) || t.includes("1 Review ·") || t.includes("1 Review\n"), tabLabel: (t.match(/Customer Reviews \(\d+\)/) || [null])[0], reviewLine: (t.match(/mean [\d.]+ from \d+ reviews?/) || [null])[0] }; });
  await page.evaluate(() => { try { localStorage.setItem("nook-market-store-language", "bn"); } catch (e) {} });
  await page.goto(B + `/commerce.html?view=product&id=${encodeURIComponent(prod.id)}`, { waitUntil: "domcontentloaded" });
  await sleep(4000);
  const bn = await page.evaluate(() => { const t = document.querySelector("#suite-main")?.innerText ?? ""; return { has1Reviews: t.includes("1 Reviews"), hasSingular: t.includes("১টি রিভিউ") }; });
  out.singular = { product: prod.name, en, bn };
  await ctx.close();
}

// (3) IPR BN wording
{
  const { ctx, page } = await ctxWith(1280, "bn");
  await page.goto(B + "/commerce.html?view=ipr", { waitUntil: "domcontentloaded" });
  await sleep(4000);
  out.iprBn = await page.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 1200));
  await ctx.close();
}

// (4) close X long wait
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  await page.goto(B + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await sleep(8000);
  out.closeX = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]");
    if (!d) return { dialogOpen: false, mainSnippet: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 120) };
    const x = d.querySelector(".icon-button");
    if (!x) return { dialogOpen: true, closeBtn: null };
    const r = x.getBoundingClientRect();
    return { dialogOpen: true, closeBtn: { w: Math.round(r.width), h: Math.round(r.height) } };
  });
  await ctx.close();
}

// (5) buyer flow with correct shapes
{
  const email = `l26f2-buyer-${Date.now()}@nook.test`;
  const pw = "L26f2-Buyer-2026!";
  const reg = await api("POST", "/auth/register", null, { email, password: pw, name: "L26F2 Buyer" });
  const tok = reg.j.data?.token;
  out.flow.register = reg.status;
  if (tok) {
    const addr = await api("POST", "/addresses", tok, { label: "Home", recipient: "L26F2 Buyer", phone: "01700000001", address_line: "1 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205" });
    const addrId = addr.j.data?.id ?? addr.j.id;
    out.flow.address = { status: addr.status, addrId: !!addrId };
    const res = await fetch(B + "/api/v1/products?per_page=1"); const dd = await res.json(); const pid = dd.items?.[0]?.id;
    const add = await api("POST", "/cart", tok, { product_id: pid, quantity: 1 });
    out.flow.addToCart = add.status;
    if (addrId) {
      const place = await api("POST", "/orders", tok, { address_id: addrId, payment_method: "cod" });
      const orderNo = place.j.data?.orders?.[0]?.order_number ?? place.j.data?.order_number ?? null;
      out.flow.place = { status: place.status, orderNo, body: JSON.stringify(place.j).slice(0, 200) };
      if (orderNo) {
        const cancel = await api("POST", `/orders/${orderNo}/cancel`, tok, {});
        out.flow.cancel = { status: cancel.status, body: JSON.stringify(cancel.j).slice(0, 160) };
      }
    }
    const del = await api("DELETE", "/auth/account", tok, { password: pw });
    const relogin = await api("POST", "/auth/login", null, { email, password: pw });
    out.flow.cleanup = { deleteStatus: del.status, deleteBody: JSON.stringify(del.j).slice(0, 160), reloginStatus: relogin.status };
  }
}

// (6) wholesale services list + (7) coupon center
{
  const { ctx, page } = await ctxWith();
  await page.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.wholesale = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    const m = t.match(/Services[\s\S]{0,900}/);
    return { servicesBlock: m ? m[0].slice(0, 900) : null, hasDropshippingWord: /dropship/i.test(t), hasApiWord: /API/.test(t) };
  });
  await page.goto(B + "/?view=coupons#catalogue", { waitUntil: "domcontentloaded" });
  await sleep(4000);
  out.couponCenter = await page.evaluate(() => ({
    bodySnippet: document.body.innerText.slice(0, 400),
    couponCards: document.querySelectorAll("[class*='coupon']").length,
    productCards: document.querySelectorAll(".product-card").length,
  }));
  await ctx.close();
}

// (8) cleanup L26-A + L26-C test buyers (read-only DB lookup for emails, delete via real API)
{
  const rows = execSync("python3 /tmp/l26-find-buyers.py").toString().trim().split("\n").filter(Boolean);
  out.cleanup.found = rows;
  for (const em of rows) {
    const pw = em.startsWith("l26a-") ? "L26a-Buyer-2026!" : em.startsWith("l26c-") ? "L26c-Buyer-2026!" : null;
    if (!pw) { out.cleanup[em] = "unknown password pattern"; continue; }
    const login = await api("POST", "/auth/login", null, { email: em, password: pw });
    const t = login.j.data?.token;
    if (!t) { out.cleanup[em] = { login: login.status }; continue; }
    const del = await api("DELETE", "/auth/account", t, { password: pw });
    const relogin = await api("POST", "/auth/login", null, { email: em, password: pw });
    out.cleanup[em] = { deleteStatus: del.status, reloginStatus: relogin.status };
  }
}
await browser.close();
fs.writeFileSync(OUT + "l26-follow2.json", JSON.stringify(out, null, 2));
console.log("L26-follow2 done.");
console.log("previewPointer:", JSON.stringify(out.previewPointer).slice(0, 900));
console.log("singular:", JSON.stringify(out.singular));
console.log("iprBn head:", JSON.stringify(out.iprBn).slice(0, 500));
console.log("closeX:", JSON.stringify(out.closeX));
console.log("flow:", JSON.stringify(out.flow).slice(0, 700));
console.log("wholesale:", JSON.stringify(out.wholesale).slice(0, 900));
console.log("couponCenter:", JSON.stringify(out.couponCenter).slice(0, 500));
console.log("cleanup:", JSON.stringify(out.cleanup).slice(0, 600));
console.log("pageerrors:", out.errors.length);
