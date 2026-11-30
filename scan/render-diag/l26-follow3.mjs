// L26 follow-up 3: (1) buyer checkout via correct POST /checkout + cancel + delete,
// (2) BN singular dump on Spykar PDP, (3) auth-dialog open probe (poll 10s +
// click Sign in), (4) wholesale Services item clicks (dropshipping entry?).
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 26, lane: "follow3", errors: [], flow: {}, singularBn: {}, authDialog: {}, wholesaleServices: {} };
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

// (1) checkout flow
{
  const email = `l26f3-buyer-${Date.now()}@nook.test`;
  const pw = "L26f3-Buyer-2026!";
  const reg = await api("POST", "/auth/register", null, { email, password: pw, name: "L26F3 Buyer" });
  const tok = reg.j.data?.token;
  out.flow.register = reg.status;
  if (tok) {
    const addr = await api("POST", "/addresses", tok, { label: "Home", recipient: "L26F3 Buyer", phone: "01700000001", address_line: "1 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205" });
    const addrId = addr.j.data?.id ?? addr.j.id;
    const res = await fetch(B + "/api/v1/products?per_page=1"); const dd = await res.json(); const pid = dd.items?.[0]?.id;
    const add = await api("POST", "/cart", tok, { product_id: pid, quantity: 1 });
    const place = await api("POST", "/checkout", tok, { address_id: addrId, payment_method: "cod" });
    const orderNo = place.j.data?.orders?.[0]?.order_number ?? null;
    out.flow.checkout = { status: place.status, orderNo, body: JSON.stringify(place.j).slice(0, 300) };
    if (orderNo) {
      const cancel = await api("POST", `/orders/${orderNo}/cancel`, tok, {});
      out.flow.cancel = { status: cancel.status, body: JSON.stringify(cancel.j).slice(0, 160) };
    }
    const del = await api("DELETE", "/auth/account", tok, { password: pw });
    const relogin = await api("POST", "/auth/login", null, { email, password: pw });
    out.flow.cleanup = { deleteStatus: del.status, reloginStatus: relogin.status };
  }
}

// (2) BN singular dump
{
  const res = await fetch(B + "/api/v1/products?q=Spykar&per_page=5"); const d = await res.json();
  const prod = (d.items || []).find((p) => (p.name || "").includes("Spykar")) || d.items?.[0];
  const { ctx, page } = await ctxWith(1280, "bn");
  await page.goto(B + `/commerce.html?view=product&id=${encodeURIComponent(prod.id)}`, { waitUntil: "domcontentloaded" });
  await sleep(4000);
  out.singularBn = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    const idx = t.search(/রিভিউ|পর্যালোচনা/);
    return { tabLabel: (t.match(/গ্রাহকের রিভিউ[^\n]*/) || [null])[0], reviewSection: idx >= 0 ? t.slice(Math.max(0, idx - 120), idx + 300) : null, hasSingular: t.includes("১টি রিভিউ"), hasReviewsWord: /রিভিউ/.test(t) };
  });
  await ctx.close();
}

// (3) auth dialog probe
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  await page.goto(B + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  const timeline = [];
  for (let i = 0; i < 10; i++) {
    await sleep(1000);
    timeline.push(await page.evaluate(() => ({ t: Math.round(performance.now() / 1000), dialogOpen: !!document.querySelector("dialog[open]"), dialogCount: document.querySelectorAll("dialog").length })));
    if (timeline[timeline.length - 1].dialogOpen) break;
  }
  let afterSignIn = null;
  if (!timeline[timeline.length - 1].dialogOpen) {
    const clicked = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button, #suite-main a")].find((x) => /sign in/i.test(x.innerText || "")); if (b) { b.click(); return b.innerText.trim(); } return null; });
    await sleep(2000);
    afterSignIn = { clicked, dialogOpen: !!await page.evaluate(() => !!document.querySelector("dialog[open]")), closeX: await page.evaluate(() => { const x = document.querySelector("dialog[open] .icon-button"); if (!x) return null; const r = x.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; }) };
  } else {
    afterSignIn = { autoOpened: true, closeX: await page.evaluate(() => { const x = document.querySelector("dialog[open] .icon-button"); if (!x) return null; const r = x.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; }) };
  }
  out.authDialog = { timeline, afterSignIn };
  await ctx.close();
}

// (4) wholesale services clicks
{
  const { ctx, page } = await ctxWith();
  await page.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const services = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    // find clickable service entries near "Services"
    const btns = [...document.querySelectorAll("#suite-main button, #suite-main a")].map((b) => (b.innerText || "").trim()).filter(Boolean);
    return { buttonsSample: btns.slice(0, 40), hasDropshippingWord: /dropship/i.test(t) };
  });
  out.wholesaleServices.static = services;
  // click each service-ish button and record resulting text for dropshipping mentions
  const hits = {};
  for (const label of ["Financial services", "Item analysis", "Dropshipping API", "Services"]) {
    const clicked = await page.evaluate((lb) => { const b = [...document.querySelectorAll("#suite-main button, #suite-main a, #suite-main [role='button']")].find((x) => (x.innerText || "").trim().toLowerCase().includes(lb.toLowerCase())); if (b) { b.click(); return true; } return false; }, label);
    await sleep(1500);
    const txt = await page.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 600));
    hits[label] = { clicked, hasDropshipping: /dropship/i.test(txt), snippet: txt.slice(0, 300) };
    await page.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
    await sleep(2500);
  }
  out.wholesaleServices.clicks = hits;
  await ctx.close();
}
await browser.close();
fs.writeFileSync(OUT + "l26-follow3.json", JSON.stringify(out, null, 2));
console.log("L26-follow3 done.");
console.log("flow:", JSON.stringify(out.flow).slice(0, 600));
console.log("singularBn:", JSON.stringify(out.singularBn).slice(0, 700));
console.log("authDialog:", JSON.stringify(out.authDialog).slice(0, 700));
console.log("wholesale:", JSON.stringify(out.wholesaleServices).slice(0, 1200));
console.log("pageerrors:", out.errors.length);
