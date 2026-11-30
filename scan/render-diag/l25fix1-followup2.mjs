// L25 F1 follow-up 2: open quick view by dispatching click on the preview button.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 25, fix: "F1-followup2", errors: [] };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "bn"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
page.on("console", (m) => { if (m.type() === "error") out.errors.push("console: " + m.text().slice(0, 160)); });
await page.goto(B + "/", { waitUntil: "domcontentloaded" });
await sleep(5000);
out.clicked = await page.evaluate(() => {
  const b = document.querySelector("button.preview-btn");
  if (!b) return { found: false };
  b.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  return { found: true, label: b.innerText.trim(), product: b.getAttribute("data-value") };
});
await sleep(3000);
out.dialog = await page.evaluate(() => { const d = document.querySelector("#suite-dialog"); return d ? { open: d.open, cls: d.className, textLen: (d.innerText || "").length } : null; });
console.log("clicked:", JSON.stringify(out.clicked), "dialog:", JSON.stringify(out.dialog));
const qvText = await page.evaluate(() => document.querySelector("#suite-dialog")?.innerText ?? "");
out.quickView = {
  leftoverEnglish: ["Service commitment", "Shipping Free", "Return & refund policy", "Security & Privacy", "Sold By", "Quantity", "Add to cart", "View details", "Delivery Dec"].filter((s) => qvText.includes(s)),
  bengaliFound: ["সেবার অঙ্গীকার", "বিক্রেতা", "পরিমাণ", "কার্টে যোগ করুন", "বিস্তারিত দেখুন", "ফেরত ও রিফান্ড নীতি", "নিরাপত্তা ও গোপনীয়তা"].filter((s) => qvText.includes(s)),
};
console.log("quickView:", JSON.stringify(out.quickView));
console.log("qvText head:", JSON.stringify(qvText.slice(0, 900)));
await page.screenshot({ path: OUT + "l25fix1-quickview-bn-1280c.png" });
fs.writeFileSync(OUT + "l25fix1-followup2.json", JSON.stringify(out, null, 2));
console.log("F1-FOLLOWUP2 DONE errors:", JSON.stringify(out.errors));
await browser.close();
