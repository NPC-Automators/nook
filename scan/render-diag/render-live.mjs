// P0-RENDER LIVE verification: real Chromium via egress proxy against the
// CURRENT Pinggy URL. Renders home, deals, account, seller, PDP; clicks the
// demo-seller login; asserts rendered DOM (not API codes).
import { chromium } from "playwright-core";
import fs from "node:fs";

const LIVE = fs.readFileSync("/home/hatch/workspace/nook/.live-url", "utf8").trim();
console.log("LIVE URL: " + LIVE);
// Egress proxy needs auth (from env HTTPS_PROXY, never logged).
const proxyUrl = new URL(process.env.HTTPS_PROXY || process.env.https_proxy || "");
const PROXY = { server: `${proxyUrl.protocol}//${proxyUrl.hostname}:${proxyUrl.port}`, username: decodeURIComponent(proxyUrl.username), password: decodeURIComponent(proxyUrl.password) };
const browser = await chromium.launch({
  args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
});
const results = {};
async function check(name, url, probe) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, proxy: PROXY });
  const page = await ctx.newPage();
  const rec = { url, pageErrors: [], failedRequests: [] };
  page.on("pageerror", (e) => rec.pageErrors.push((e.stack || String(e)).split("\n").slice(0, 3).join(" | ").slice(0, 300)));
  page.on("requestfailed", (r) => { if (!r.url().includes("huggingface")) rec.failedRequests.push(r.url().slice(0, 120) + " :: " + r.failure()?.errorText); });
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForTimeout(4000);
    // Pinggy interstitial: click through if present.
    const enter = await page.$('text="Enter site"');
    if (enter) { await enter.click().catch(() => {}); await page.waitForTimeout(5000); }
    rec.after = await probe(page);
  } catch (e) { rec.error = String(e).slice(0, 300); }
  results[name] = rec;
  console.log(`\n=== ${name} ===\n` + JSON.stringify(rec, null, 1));
  await ctx.close();
  return page;
}

await check("home-live", LIVE + "/", async (page) => ({
  header: (await page.evaluate(() => document.querySelector("#market-header")?.innerText ?? "")).slice(0, 80),
  cards: await page.evaluate(() => document.querySelectorAll(".product-card").length),
  mainHead: (await page.evaluate(() => document.querySelector("#main")?.innerText ?? "")).slice(0, 120),
}));
await check("deals-live", LIVE + "/?department=deals#catalogue", async (page) => ({
  cards: await page.evaluate(() => document.querySelectorAll(".product-card").length),
}));
await check("account-live", LIVE + "/commerce.html?view=account", async (page) => ({
  main: (await page.evaluate(() => document.querySelector("#suite-main")?.innerText ?? "")).slice(0, 160),
  header: (await page.evaluate(() => document.querySelector("#suite-header")?.innerText ?? "")).slice(0, 60),
}));
// Seller + demo login in one context (login persists in that context).
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, proxy: PROXY });
  const page = await ctx.newPage();
  const rec = { url: LIVE + "/commerce.html?view=seller", pageErrors: [] };
  page.on("pageerror", (e) => rec.pageErrors.push((e.stack || String(e)).split("\n").slice(0, 3).join(" | ").slice(0, 300)));
  try {
  await page.goto(rec.url, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForTimeout(4000);
  const enter = await page.$('text="Enter site"');
  if (enter) { await enter.click().catch(() => {}); await page.waitForTimeout(5000); }
  rec.h1 = await page.evaluate(() => document.querySelector("#suite-main h1")?.textContent ?? "NO-H1");
  rec.dialogOpen = await page.evaluate(() => !!document.querySelector("dialog[open]"));
  rec.dialogText = await page.evaluate(() => (document.querySelector("dialog[open]")?.innerText ?? "").slice(0, 200));
  const demo = await page.$('dialog[open] [data-demo-login-btn]');
  rec.demoBtnPresent = !!demo;
  if (demo) {
    await demo.click();
    await page.waitForTimeout(6000);
    rec.afterLogin = await page.evaluate(() => ({
      url: location.href,
      token: !!localStorage.getItem("nook-token"),
      h1: document.querySelector("#suite-main h1")?.textContent ?? "NO-H1",
      storeName: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 80),
    }));
  }
  results["seller-demo-login-live"] = rec;
  console.log(`\n=== seller-demo-login-live ===\n` + JSON.stringify(rec, null, 1));
  } catch (e) { rec.error = String(e).slice(0, 300); results["seller-demo-login-live"] = rec; console.log(`\n=== seller-demo-login-live (ERROR) ===\n` + JSON.stringify(rec, null, 1)); }
  await ctx.close();
}
// PDP: first product id from the live API.
{
  const res = await fetch(LIVE + "/api/v1/products?per_page=1");
  const data = await res.json();
  const id = data.items?.[0]?.id;
  const name = data.items?.[0]?.name;
  console.log("PDP product: " + id + " :: " + name);
  if (id) {
    await check("pdp-live", LIVE + `/commerce.html?view=product&id=${encodeURIComponent(id)}`, async (page) => ({
      main: (await page.evaluate(() => document.querySelector("#suite-main")?.innerText ?? "")).slice(0, 300),
    }));
  }
}
await browser.close();
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/render-live.json", JSON.stringify(results, null, 2));
console.log("\nWROTE render-live.json");
