// L25 F1 follow-up: EN "1 Review" singular + quick-view BN open via real click.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 25, fix: "F1-followup", errors: [] };
const PID = "00a854be-6820-46db-b84c-54d3145599dd";
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
// EN PDP
const ctxEn = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctxEn.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
const pEn = await ctxEn.newPage();
pEn.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
await pEn.goto(B + "/commerce.html?view=product&id=" + PID, { waitUntil: "domcontentloaded" });
await sleep(4500);
out.singularEn = await pEn.evaluate(() => {
  const t = (document.querySelector("#suite-main") ?? document.body).innerText;
  return { reviewLines: t.split("\n").filter((l) => /Review/i.test(l)).slice(0, 6), has1Review: t.includes("1 Review"), has1Reviews: t.includes("1 Reviews") };
});
console.log("singularEn:", JSON.stringify(out.singularEn));
await ctxEn.close();
// BN quick view via real hover + click
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "bn"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
await page.goto(B + "/", { waitUntil: "domcontentloaded" });
await sleep(5000);
out.qvButtons = await page.evaluate(() => document.querySelectorAll("button.preview-btn").length);
console.log("preview buttons on home:", out.qvButtons);
const btn = page.locator("button.preview-btn").first();
await btn.scrollIntoViewIfNeeded();
await btn.hover({ force: true });
await sleep(800);
await btn.click({ force: true });
await sleep(3000);
out.qvDialog = await page.evaluate(() => { const d = document.querySelector("#suite-dialog"); return d ? { open: d.open, cls: d.className, textLen: (d.innerText || "").length, text: (d.innerText || "").slice(0, 1200) } : null; });
console.log("qvDialog:", JSON.stringify(out.qvDialog).slice(0, 1400));
const qvText = out.qvDialog?.text ?? "";
out.quickView = {
  leftoverEnglish: ["Service commitment", "Shipping Free", "Return & refund policy", "Security & Privacy", "Sold By", "Quantity", "Add to cart", "View details"].filter((s) => qvText.includes(s)),
  bengaliFound: ["সেবার অঙ্গীকার", "বিক্রেতা", "পরিমাণ", "কার্টে যোগ করুন", "বিস্তারিত দেখুন"].filter((s) => qvText.includes(s)),
};
console.log("quickView:", JSON.stringify(out.quickView));
await page.screenshot({ path: OUT + "l25fix1-quickview-bn-1280b.png" });
// categories directory search input height @1280
await page.goto(B + "/commerce.html?view=categories", { waitUntil: "domcontentloaded" });
await sleep(3000);
out.dirSearch = await page.evaluate(() => { const el = document.querySelector("#department-search"); if (!el) return null; const r = el.getBoundingClientRect(); return { h: Math.round(r.height), w: Math.round(r.width) }; });
console.log("dirSearch:", JSON.stringify(out.dirSearch));
fs.writeFileSync(OUT + "l25fix1-followup.json", JSON.stringify(out, null, 2));
console.log("F1-FOLLOWUP DONE errors:", JSON.stringify(out.errors));
await browser.close();
