import { chromium } from "playwright-core";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--ignore-certificate-errors", "--proxy-server=http://hatch-egress-proxy:3128"] });
const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
const page = await ctx.newPage();
try {
  const res = await page.goto("https://example.com/", { waitUntil: "domcontentloaded", timeout: 30000 });
  console.log("example ->", res?.status(), (await page.title()).slice(0, 60));
} catch (e) { console.log("example -> ERROR", String(e).split("\n")[0].slice(0, 160)); }
await browser.close();
