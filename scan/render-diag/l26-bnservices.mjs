import { chromium } from "playwright-core";
import fs from "fs";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "bn"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
const page = await ctx.newPage();
await page.goto("http://127.0.0.1:3000/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
await sleep(3500);
const res = await page.evaluate(() => {
  const txt = document.body.textContent || "";
  const biz = [...document.querySelectorAll("main *")].filter((e) => e.children.length === 0 || (e.innerText || "").length < 500).map((e) => e.innerText || "").filter((t) => /সেবা|ড্রপশিপিং|Dropshipping|RFQ|আর্থিক/i.test(t));
  return { hasDropshippingBn: /ড্রপশিপিং/i.test(txt), hasDropshippingEn: /Dropshipping/i.test(txt), serviceBits: [...new Set(biz)].slice(0, 8) };
});
console.log(JSON.stringify(res, null, 2));
fs.writeFileSync("l26-bnservices.json", JSON.stringify(res, null, 2));
await browser.close();
