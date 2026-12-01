// l20-allitems3.mjs — scroll the all-items tab @390 to confirm products render below categories.
import { OUT, sleep, launch, closeBrowser, newPage, gotoSettled, saveJson } from "./f100-l1-w4-lib.mjs";
const browser = await launch();
const { ctx, page } = await newPage(browser, 390, "en", null);
await gotoSettled(page, "/commerce.html?view=store&id=demo-store&tab=all-items", 4000);
await page.evaluate(() => window.scrollTo(0, 1200));
await sleep(2000);
const m = await page.evaluate(() => ({
  scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth,
  docOverX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
  cards: document.querySelectorAll("#suite-main .rich-card").length,
  gridCards: document.querySelectorAll(".rich-card").length,
  scrollH: document.documentElement.scrollHeight,
}));
console.log(JSON.stringify(m));
await page.screenshot({ path: `${OUT}l20-allitems3-en-390.png` });
await ctx.close();
await closeBrowser(browser);
saveJson("l20-allitems3.json", m);
