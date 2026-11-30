import { chromium } from "playwright-core";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e)));
await page.goto("http://127.0.0.1:3000/commerce.html?view=product&id=5fc492bb-982e-45b5-bd21-2cda89b61609", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(5000);
// Open Quick View for the same product via the catalogue: go to search page and JS-click the preview button
await page.goto("http://127.0.0.1:3000/?search=Ceramic", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(5000);
const r = await page.evaluate(() => {
  const btn = document.querySelector('.preview-btn[data-product="5fc492bb-982e-45b5-bd21-2cda89b61609"]') || document.querySelector(".preview-btn");
  if (!btn) return { found: false };
  btn.click();
  return { found: true, product: btn.getAttribute("data-product") };
});
await page.waitForTimeout(4000);
const qv = await page.evaluate(() => {
  const dialogs = [...document.querySelectorAll("dialog[open]")].map((d) => ({ id: d.id, cls: d.className, text: d.innerText.slice(0, 400) }));
  return { dialogs, strip: document.querySelector(".coupon-strip")?.innerText || null, qvTitle: document.querySelector(".qv-title")?.innerText || null };
});
console.log(JSON.stringify({ click: r, qv, pageErrors: errs }, null, 1));
await page.screenshot({ path: "g3-qv-final.png" });
await browser.close();
