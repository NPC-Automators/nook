// l20-allitems4.mjs — scroll to bottom of all-items tab @390; do products exist at all?
import { OUT, sleep, launch, closeBrowser, newPage, gotoSettled, saveJson } from "./f100-l1-w4-lib.mjs";
const browser = await launch();
const { ctx, page } = await newPage(browser, 390, "en", null);
await gotoSettled(page, "/commerce.html?view=store&id=demo-store&tab=all-items", 4000);
await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
await sleep(2500);
const m = await page.evaluate(() => ({
  scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth,
  docOverX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
  richCards: document.querySelectorAll(".rich-card").length,
  productLinks: [...document.querySelectorAll("#suite-main a")].filter((a) => /\/commerce\.html\?view=product/.test(a.href)).length,
  scrollY: Math.round(window.scrollY), scrollH: document.documentElement.scrollHeight,
  tailText: (document.querySelector("#suite-main")?.innerText || "").replace(/\s+/g, " ").trim().slice(-300),
}));
console.log(JSON.stringify(m, null, 1));
await page.screenshot({ path: `${OUT}l20-allitems4-en-390.png` });
await ctx.close();
await closeBrowser(browser);
saveJson("l20-allitems4.json", m);
