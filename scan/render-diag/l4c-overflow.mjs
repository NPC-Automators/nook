import { chromium } from "playwright-core";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 900 } });
const page = await ctx.newPage();
await page.goto("http://127.0.0.1:3000/commerce.html?view=search&q=earrings", { waitUntil: "domcontentloaded", timeout: 30000 });
await page.waitForTimeout(4000);
const wide = await page.evaluate(() => {
  const out = [];
  document.querySelectorAll(".search-layout *").forEach((el) => {
    const b = el.getBoundingClientRect();
    if (b.width > 360) out.push(`${el.tagName}.${String(el.className).slice(0,60)} w=${Math.round(b.width)} scrollW=${el.scrollWidth} :: ${(el.textContent||"").trim().slice(0,80)}`);
  });
  const f = document.querySelector(".search-facets");
  return { formW: f ? f.getBoundingClientRect().width : null, formScrollW: f ? f.scrollWidth : null, kids: out.slice(0, 15) };
});
console.log(JSON.stringify(wide, null, 1));
await browser.close();
