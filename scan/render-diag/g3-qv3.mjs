import { chromium } from "playwright-core";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e)));
await page.goto("http://127.0.0.1:3000/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6000);
const r = await page.evaluate(() => {
  const btn = document.querySelector(".preview-btn");
  if (!btn) return { found: false };
  const pid = btn.getAttribute("data-product");
  btn.click();
  return { found: true, pid };
});
await page.waitForTimeout(4000);
const qv = await page.evaluate(() => ({
  dialogs: [...document.querySelectorAll("dialog[open]")].map((d) => d.id || d.className),
  strip: document.querySelector(".coupon-strip")?.innerText || null,
  qvTitle: document.querySelector(".qv-title")?.innerText || null,
}));
console.log(JSON.stringify({ click: r, qv, pageErrors: errs }, null, 1));
await page.screenshot({ path: "g3-qv-final.png" });
await browser.close();
