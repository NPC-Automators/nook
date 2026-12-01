import { chromium } from "playwright-core";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
const page = await ctx.newPage();
// suite search: read the result item text for Spykar
await page.goto(B + "/commerce.html?view=search&q=Spykar", { waitUntil: "domcontentloaded" });
await sleep(4500);
console.log("SEARCH ITEM:", JSON.stringify(await page.evaluate(() => {
  const els = [...document.querySelectorAll("#suite-main *")].filter((e) => e.children.length === 0 && /Spykar/i.test(e.textContent || ""));
  const leaf = els[0];
  let n = leaf; for (let i = 0; i < 5 && n.parentElement; i++) n = n.parentElement;
  return n.innerText.slice(0, 400);
})));
// home card text for Spykar
await page.goto(B + "/", { waitUntil: "domcontentloaded" });
await sleep(4500);
console.log("HOME CARD:", JSON.stringify(await page.evaluate(() => {
  const c = [...document.querySelectorAll(".product-card")].find((x) => /Spykar/i.test(x.innerText));
  return c ? c.innerText.slice(0, 400) : "not-found";
})));
await browser.close();
