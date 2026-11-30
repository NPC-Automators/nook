import { chromium } from "playwright-core";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
const page = await ctx.newPage();
await page.goto(`http://127.0.0.1:3000/commerce.html?view=orders&tab=disputes`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
const res = await page.evaluate(() => ({ docScroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth, main: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 120).replace(/\n/g, " | ") }));
console.log(JSON.stringify(res));
await browser.close();
