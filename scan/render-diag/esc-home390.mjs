import { chromium } from "playwright-core";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
const page = await ctx.newPage();
await page.goto(`http://127.0.0.1:3000/`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4500);
const res = await page.evaluate(() => {
  const vw = document.documentElement.clientWidth;
  const wide = [];
  document.querySelectorAll("body *").forEach((el) => {
    const r = el.getBoundingClientRect();
    if (r.right > vw + 1) wide.push({ sel: el.tagName + "." + String(el.className).slice(0, 35), w: Math.round(r.width), right: Math.round(r.right) });
  });
  return { vw, docScroll: document.documentElement.scrollWidth, wide: wide.slice(0, 8) };
});
console.log(JSON.stringify(res, null, 1));
await browser.close();
