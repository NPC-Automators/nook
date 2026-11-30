import { chromium } from "playwright-core";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e)));
await page.goto("http://127.0.0.1:3000/commerce.html?view=search&q=Ceramic", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6000);
const before = await page.evaluate(() => ({
  richCards: document.querySelectorAll(".rich-card").length,
  previewBtns: document.querySelectorAll('[data-do="see-preview"]').length,
  h1: document.querySelector("h1")?.innerText || null,
}));
console.log("before", JSON.stringify(before));
const r = await page.evaluate(() => {
  const btn = document.querySelector('[data-do="see-preview"]');
  if (!btn) return { found: false };
  btn.click();
  return { found: true, pid: btn.getAttribute("data-value") };
});
await page.waitForTimeout(4000);
const qv = await page.evaluate(() => ({
  strip: document.querySelector(".coupon-strip")?.innerText || null,
  qvTitle: document.querySelector(".qv-title")?.innerText || null,
  modalText: (document.querySelector("#suite-dialog")?.innerText || "").slice(0, 300),
}));
console.log(JSON.stringify({ click: r, qv, pageErrors: errs }, null, 1));
await page.screenshot({ path: "g3-qv-modal.png" });
await browser.close();
