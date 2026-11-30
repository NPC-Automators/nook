import { chromium } from "playwright-core";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
const page = await ctx.newPage();
await page.goto("http://127.0.0.1:3000/commerce.html?view=search&q=sneakers", { waitUntil: "domcontentloaded", timeout: 30000 });
await page.waitForTimeout(5000);
const info = await page.evaluate(() => {
  const form = document.querySelector("form.search-facets");
  const kids = [...form.children].map((el) => {
    const r = el.getBoundingClientRect();
    return `${el.tagName}.${String(el.className).slice(0,40)} w=${Math.round(r.width)} scrollW=${el.scrollWidth} minW=${getComputedStyle(el).minWidth} whiteSpace=${getComputedStyle(el).whiteSpace}`;
  });
  // deepest wide leaves: elements whose scrollWidth > 366
  const deep = [...document.querySelectorAll(".search-facets *")]
    .filter((el) => el.scrollWidth > 366 && el.children.length === 0)
    .slice(0, 10)
    .map((el) => `${el.tagName}.${String(el.className).slice(0,40)} scrollW=${el.scrollWidth} text=${(el.textContent||"").trim().slice(0,50)}`);
  const inputs = [...document.querySelectorAll(".search-facets input")].map((el) => `${el.type}[name=${el.name}] w=${Math.round(el.getBoundingClientRect().width)} size=${el.size} styleW=${el.style.width}`);
  return { kids, deep, inputs, formPad: getComputedStyle(form).padding };
});
console.log(JSON.stringify(info, null, 1));
await browser.close();
