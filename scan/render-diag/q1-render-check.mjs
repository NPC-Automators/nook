// Q1 Loop 15 — render sanity after backend deploy: homepage + Bangla
// search must render product cards with zero page errors. Coupon Center
// logged-out content is Q2's check (frontend not landed yet); this only
// proves the deploy did not regress rendering.
import { chromium } from "playwright-core";
import fs from "node:fs";

const out = { pages: [], pageErrors: [], failedRequests: [] };
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });

async function check(name, url, shot) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.pageErrors.push(`${name}: ${String(e).split("\n")[0]}`));
  page.on("requestfailed", (r) => {
    if (!r.url().includes("huggingface") && !r.url().includes("hf.co")) {
      out.failedRequests.push(`${name}: ${r.url().slice(0, 120)}`);
    }
  });
  const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(4000);
  const bodyText = (await page.evaluate(() => document.body.innerText)).slice(0, 400);
  const cards = await page.evaluate(() => document.querySelectorAll("a[href*='/product'], a[href*='product'], [data-product-id], .product-card").length);
  const imgs = await page.evaluate(() => document.querySelectorAll("img").length);
  out.pages.push({ name, http: res?.status(), cards, imgs, textHead: bodyText.replace(/\n+/g, " | ").slice(0, 200) });
  await page.screenshot({ path: shot });
  await ctx.close();
}

await check("home", "http://localhost:3000/", "q1-render-home-1280.png");
await check("bangla-search", "http://localhost:3000/commerce.html?view=search&q=" + encodeURIComponent("শাড়ি"), "q1-render-bangla-search-1280.png");
await browser.close();
fs.writeFileSync("q1-render-check.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
