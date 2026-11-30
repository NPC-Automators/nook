// L26 follow-up round 2: (1) IPR page BN leftovers via real route,
// (2) wholesale sourcing-tab long-form BN, (3) wholesale "Dropshipping"
// anywhere in full textContent, (4) seller dialog close-x sizes (coupon
// delete modal + product wizard) with correct demo creds.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 26, lane: "followup2", errors: [], iprBn: {}, sourcingBn: {}, dropship: {}, closeX: {} };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
async function ctxWith(w = 1280, lang = "en", token = null) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(({ t, l }) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: token, l: lang });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
  return { ctx, page };
}
const latinWords = (txt) => [...new Set((txt.match(/[A-Za-z][A-Za-z'’\-\s]{3,}/g) || []).map((s) => s.trim()).filter((s) => s.length > 3))];

// (1) IPR BN
{
  const { ctx, page } = await ctxWith(1280, "bn");
  await page.goto(B + "/commerce.html?view=ipr", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const main = await page.evaluate(() => { const m = document.querySelector("main") || document.body; return m.innerText; });
  out.iprBn.latin = latinWords(main).slice(0, 40);
  out.iprBn.hasReportBn = main.includes("রিপোর্ট");
  out.iprBn.hasReportEn = /\bReport\b/.test(main);
  out.iprBn.url = await page.evaluate(() => location.href);
  await ctx.close();
}
// (2) sourcing tab BN — default wholesale view IS sourcing; scan main text
// (3) dropshipping in full textContent (EN)
{
  const { ctx, page } = await ctxWith(1280, "bn");
  await page.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const main = await page.evaluate(() => { const m = document.querySelector("main") || document.body; return m.innerText; });
  const full = await page.evaluate(() => document.body.textContent);
  out.sourcingBn.latin = latinWords(main).slice(0, 50);
  out.sourcingBn.hasDropshippingBn = /Dropshipping/i.test(full);
  out.dropship.bnHas = /Dropshipping/i.test(full);
  out.dropship.bnHasApi = /Dropshipping API/i.test(full);
  await ctx.close();
  const { ctx: ctx2, page: page2 } = await ctxWith(1280, "en");
  await page2.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const fullEn = await page2.evaluate(() => document.body.textContent);
  const mainEn = await page2.evaluate(() => { const m = document.querySelector("main") || document.body; return m.innerText; });
  out.dropship.enHas = /Dropshipping/i.test(fullEn);
  out.dropship.enHasApi = /Dropshipping API/i.test(fullEn);
  // where does "Dropshipping" appear, if anywhere? find surrounding text
  const idx = fullEn.search(/Dropshipping/i);
  out.dropship.context = idx >= 0 ? fullEn.slice(Math.max(0, idx - 120), idx + 160).replace(/\s+/g, " ") : null;
  // services section: is there a services/details block?
  out.dropship.servicesSection = await page2.evaluate(() => {
    const els = [...document.querySelectorAll("details, section, div")].filter((e) => /Trade services/i.test(e.querySelector(":scope > *")?.innerText || "") && (e.innerText || "").length < 3000);
    return els.slice(0, 2).map((e) => (e.innerText || "").slice(0, 500));
  });
  await ctx2.close();
}
// (4) seller close-x
{
  const r = await fetch(API + "/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" }) });
  const j = await r.json().catch(() => ({}));
  const token = j.data?.token || j.token || null;
  out.closeX.login = r.status;
  if (token) {
    const { ctx, page } = await ctxWith(1280, "en", token);
    await page.goto(B + "/seller.html", { waitUntil: "domcontentloaded" });
    await sleep(4000);
    // go to coupons tab via sidebar link
    const nav = await page.evaluate(() => {
      const a = [...document.querySelectorAll("a, button")].find((x) => /Coupons/i.test(x.innerText || "") && (x.getAttribute("href") || "").includes("coupon"));
      if (a) { a.click(); return a.getAttribute("href") || a.innerText; }
      const b = [...document.querySelectorAll("a, button")].find((x) => /^\s*Coupons\s*$/i.test(x.innerText || ""));
      if (b) { b.click(); return "clicked-btn"; }
      return null;
    });
    out.closeX.couponsNav = nav;
    await sleep(2000);
    // create a coupon via API first so Delete exists? Use UI create if quick; else measure wizard close-x
    const wiz = await page.evaluate(() => {
      const b = [...document.querySelectorAll("button")].find((x) => /Add product/i.test(x.innerText || ""));
      if (b) { b.click(); return true; } return false;
    });
    await sleep(1500);
    out.closeX.wizard = { opened: wiz, ...(await page.evaluate(() => {
      const dlg = document.querySelector("dialog[open], .modal, [role=dialog]");
      if (!dlg) return { dialog: false };
      const xs = [...dlg.querySelectorAll("button")].filter((b) => (b.innerText || "").trim() === "×" || /close/i.test(b.getAttribute("aria-label") || ""));
      return { dialog: true, closes: xs.map((b) => { const r = b.getBoundingClientRect(); return { h: Math.round(r.height), w: Math.round(r.width), label: b.getAttribute("aria-label"), cls: String(b.className).slice(0, 40) }; }) };
    })) };
    await page.keyboard.press("Escape");
    await sleep(500);
    // coupon delete modal: create coupon via API with correct payload (learn shape from seller.js? try minimal then UI)
    await ctx.close();
  }
}
fs.writeFileSync(OUT + "l26-followup2.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
await browser.close();
