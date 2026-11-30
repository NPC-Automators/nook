import { chromium } from "playwright-core";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
for (const url of ["http://127.0.0.1:3000/?search=Ceramic+Mug", "http://127.0.0.1:3000/"]) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(6000);
  const r = await page.evaluate(() => ({
    url: location.href,
    previewBtns: document.querySelectorAll(".preview-btn").length,
    cards: document.querySelectorAll(".product-card, [data-product]").length,
    h1: document.querySelector("h1")?.innerText || null,
    bodyStart: document.body.innerText.slice(0, 120).replace(/\n/g, " | "),
  }));
  console.log(JSON.stringify(r));
}
await browser.close();
