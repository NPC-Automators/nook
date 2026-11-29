// P0-RENDER diagnosis: load Nook pages in real Chromium, capture console
// errors, page errors, failed requests, and rendered DOM state.
import { chromium } from "playwright-core";
import fs from "node:fs";

const LIVE = fs.readFileSync("/home/hatch/workspace/nook/.live-url", "utf8").trim();
const LOCAL = "http://127.0.0.1:3000";
const targets = [
  { name: "home-local", url: LOCAL + "/" },
  { name: "home-live", url: LIVE + "/" },
  { name: "home-live-deals", url: LIVE + "/?department=deals#catalogue" },
  { name: "account-live", url: LIVE + "/commerce.html?view=account" },
  { name: "seller-live", url: LIVE + "/commerce.html?view=seller" },
];

const browser = await chromium.launch({
  args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
});
const out = {};
for (const t of targets) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const rec = { url: t.url, consoleErrors: [], pageErrors: [], failedRequests: [], failedResponses: [] };
  page.on("console", (m) => { if (m.type() === "error") rec.consoleErrors.push(m.text().slice(0, 500)); });
  page.on("pageerror", (e) => rec.pageErrors.push(String(e).slice(0, 800)));
  page.on("requestfailed", (r) => rec.failedRequests.push(`${r.url().slice(0, 160)} :: ${r.failure()?.errorText}`));
  page.on("response", (r) => { if (r.status() >= 400) rec.failedResponses.push(`${r.status()} ${r.url().slice(0, 160)}`); });
  try {
    await page.goto(t.url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(6000);
    rec.title = await page.title();
    rec.bodyTextLen = (await page.evaluate(() => document.body.innerText.length));
    rec.headerText = await page.evaluate(() => document.querySelector("#market-header")?.innerText?.slice(0, 200) ?? "NO #market-header");
    rec.productCards = await page.evaluate(() => document.querySelectorAll(".product-card").length);
    rec.skeletons = await page.evaluate(() => document.querySelectorAll(".skeleton, [class*='skeleton']").length);
    rec.mainText = await page.evaluate(() => {
      const m = document.querySelector("#main, #suite-main, main");
      return m ? m.innerText.slice(0, 600) : "NO MAIN";
    });
    rec.dialogPresent = await page.evaluate(() => !!document.querySelector("dialog"));
  } catch (e) {
    rec.gotoError = String(e).slice(0, 300);
  }
  out[t.name] = rec;
  await ctx.close();
  console.log(`=== ${t.name} ===`);
  console.log(JSON.stringify(rec, null, 1));
}
await browser.close();
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/render-check.json", JSON.stringify(out, null, 2));
console.log("WROTE render-check.json");
