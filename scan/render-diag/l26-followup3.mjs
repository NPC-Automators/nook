// L26 follow-up round 3: (1) BN wholesale services row + textContent
// English-sentence scan (collapsed <details> included), (2) seller dialog
// close-x live measurement (Add-product modal + coupon Delete modal).
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 26, lane: "followup3", errors: [], wholesaleBn: {}, closeX: {} };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
async function ctxWith(w = 1280, lang = "en", token = null) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(({ t, l }) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: token, l: lang });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
  return { ctx, page };
}
// (1) BN wholesale deep scan
{
  const { ctx, page } = await ctxWith(1280, "bn");
  await page.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.wholesaleBn.servicesRow = await page.evaluate(() => {
    const els = [...document.querySelectorAll("main *")].filter((e) => /Financial|আর্থিক/i.test(e.innerText || "") && (e.innerText || "").length < 400 && e.children.length <= 8);
    return els.slice(0, 2).map((e) => e.innerText.replace(/\s+/g, " ").slice(0, 300));
  });
  // English sentences in full textContent (catches collapsed details):
  // split into sentences, keep ones with >=4 latin words, drop names/URLs/numbers
  out.wholesaleBn.englishSentences = await page.evaluate(() => {
    const txt = document.body.textContent || "";
    const sents = txt.split(/[.\n]+/).map((s) => s.trim()).filter((s) => {
      const words = s.split(/\s+/).filter((w) => /^[A-Za-z][A-Za-z'’\-]*$/.test(w));
      return words.length >= 4 && !/^(http|www)/i.test(s) && !/Nook Business|Demo Store/i.test(s);
    });
    return [...new Set(sents)].slice(0, 30);
  });
  await ctx.close();
}
// (2) seller close-x
{
  const r = await fetch(API + "/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" }) });
  const j = await r.json().catch(() => ({}));
  const token = j.data?.token || j.token || null;
  out.closeX.login = r.status;
  if (token) {
    const { ctx, page } = await ctxWith(1280, "en", token);
    await page.goto(B + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
    await sleep(4000);
    const measureX = () => page.evaluate(() => {
      const dlg = document.querySelector("#suite-dialog[open]");
      if (!dlg) return { dialog: false };
      const b = dlg.querySelector(".panel-head .icon-button");
      if (!b) return { dialog: true, button: false };
      const r = b.getBoundingClientRect();
      return { dialog: true, button: true, h: Math.round(r.height), w: Math.round(r.width), visible: b.offsetParent !== null };
    });
    // Add product modal
    const opened = await page.evaluate(() => {
      const b = [...document.querySelectorAll("a, button")].find((x) => /Add product/i.test(x.innerText || ""));
      if (b) { b.click(); return b.innerText.trim().slice(0, 40); } return null;
    });
    await sleep(1500);
    out.closeX.addProduct = { opened, ...(await measureX()) };
    await page.keyboard.press("Escape");
    await sleep(600);
    // Coupons tab -> create coupon via UI -> Delete modal
    await page.goto(B + "/commerce.html?view=seller&tab=discounts", { waitUntil: "domcontentloaded" });
    await sleep(3000);
    const create = await page.evaluate(() => {
      const b = [...document.querySelectorAll("a, button")].find((x) => /Create coupon/i.test(x.innerText || ""));
      if (b) { b.click(); return true; } return false;
    });
    await sleep(1200);
    out.closeX.couponCreateClicked = create;
    const filled = await page.evaluate(() => {
      const dlg = document.querySelector("#suite-dialog[open]");
      if (!dlg) return { dialog: false };
      const code = dlg.querySelector("input[name=code]");
      const off = dlg.querySelector("input[name=off], input[name=percent]");
      if (code) { code.value = "L26X001"; code.dispatchEvent(new Event("input", { bubbles: true })); }
      return { dialog: true, hasCode: !!code, hasOff: !!off };
    });
    out.closeX.couponForm = filled;
    // submit the coupon form
    const saved = await page.evaluate(() => {
      const dlg = document.querySelector("#suite-dialog[open]");
      if (!dlg) return false;
      const btn = [...dlg.querySelectorAll("button")].find((x) => /Save|Create/i.test(x.innerText || "") && x.type === "submit");
      if (btn) { btn.click(); return true; }
      const form = dlg.querySelector("form");
      if (form) { form.requestSubmit(); return "form"; }
      return false;
    });
    await sleep(2000);
    out.closeX.couponSaved = saved;
    // find Delete button for L26X001
    const del = await page.evaluate(() => {
      const row = [...document.querySelectorAll("tr, li, div")].find((e) => (e.innerText || "").includes("L26X001") && e.querySelector("button"));
      if (!row) return { found: false };
      const b = [...row.querySelectorAll("button")].find((x) => /Delete/i.test(x.innerText || ""));
      if (b) { b.click(); return { found: true }; }
      return { found: false };
    });
    await sleep(1200);
    out.closeX.deleteModal = { ...del, ...(await measureX()) };
    out.closeX.deleteModalTitle = await page.evaluate(() => document.querySelector("#modal-title")?.innerText || null);
    // cancel (keep coupon) then delete it via API cleanup
    await page.keyboard.press("Escape");
    await sleep(500);
    const cleanup = await fetch(API + "/seller/coupons", { headers: { Authorization: "Bearer " + token } }).then((x) => x.json()).catch(() => ({}));
    const list = cleanup.data ?? cleanup.coupons ?? cleanup ?? [];
    const mine = (Array.isArray(list) ? list : []).find((c) => (c.code || c.f0) === "L26X001");
    if (mine) {
      const dr = await fetch(API + "/seller/coupons/" + (mine.id || mine.f1), { method: "DELETE", headers: { Authorization: "Bearer " + token } });
      out.closeX.cleanupDelete = dr.status;
    } else out.closeX.cleanupDelete = "not-found";
    await ctx.close();
  }
}
fs.writeFileSync(OUT + "l26-followup3.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
await browser.close();
