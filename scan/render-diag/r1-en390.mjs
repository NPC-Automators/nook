import { chromium } from "playwright-core";
const B = "http://127.0.0.1:3000";
const browser = await chromium.launch({ args: ["--no-sandbox","--disable-dev-shm-usage","--disable-gpu"] });
for (const [name, url] of [["home","/"],["returns-policy","/commerce.html?view=returns-policy"],["pdp","/commerce.html?view=product&id=00a854be-6820-46db-b84c-54d3145599dd"]]) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errs = []; page.on("pageerror", e => errs.push(String(e).slice(0,150)));
  await page.goto(B + url, { waitUntil: "domcontentloaded" });
  await new Promise(r => setTimeout(r, 4000));
  const o = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
  console.log(`${o.sw === o.iw ? "PASS" : "FAIL"} en-390 ${name} scrollWidth=${o.sw} errors=${JSON.stringify(errs)}`);
  if (name === "returns-policy") await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/r1-verify-returns-390-en.png" });
  await ctx.close();
}
await browser.close();
