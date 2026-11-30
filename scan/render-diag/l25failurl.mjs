import { chromium } from "playwright-core";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const failed = [];
page.on("requestfailed", (r) => failed.push(r.url().slice(0, 110) + " :: " + (r.failure()?.errorText ?? "")));
page.on("response", (r) => { if (r.status() >= 400) failed.push(r.url().slice(0, 110) + " :: HTTP " + r.status()); });
await page.goto("http://127.0.0.1:3000/", { waitUntil: "domcontentloaded" });
await sleep(6000);
const counts = {};
for (const f of failed) { const host = (f.match(/^https?:\/\/([^/]+)/) || ["", "?"])[1]; counts[host] = (counts[host] || 0) + 1; }
console.log("failed total:", failed.length);
console.log("by host:", JSON.stringify(counts));
console.log("samples:", JSON.stringify(failed.slice(0, 8), null, 1));
const brokenImgs = await page.evaluate(() => [...document.querySelectorAll("img")].filter((i) => i.complete && i.naturalWidth === 0 && i.src).length);
console.log("brokenImgs on home:", brokenImgs);
await browser.close();
