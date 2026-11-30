import { chromium } from "playwright-core";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 900 } });
const page = await ctx.newPage();
await page.goto("http://127.0.0.1:3000/commerce.html?view=search&q=earrings", { waitUntil: "domcontentloaded", timeout: 30000 });
await page.waitForTimeout(4000);
console.log(await page.evaluate(() => {
  const f = document.querySelector(".search-facets");
  const chain = [];
  let el = f;
  while (el && el !== document.body) { const b = el.getBoundingClientRect(); const cs = getComputedStyle(el); chain.push(`${el.tagName}.${String(el.className).slice(0,60)} w=${Math.round(b.width)} minW=${cs.minWidth} gridCols=${cs.gridTemplateColumns.slice(0,40)}`); el = el.parentElement; }
  // widest single descendant by scrollWidth inside the form
  let worst = null;
  f.querySelectorAll("*").forEach((d) => { if (!worst || d.scrollWidth > worst.scrollWidth) worst = d; });
  const wb = worst.getBoundingClientRect();
  return { chain, worst: `${worst.tagName}.${String(worst.className).slice(0,60)} scrollW=${worst.scrollWidth} w=${Math.round(wb.width)} :: ${(worst.textContent||"").trim().slice(0,100)}` };
}));
await browser.close();
