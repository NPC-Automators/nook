import { chromium } from "playwright-core";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "bn"); } catch {} });
const page = await ctx.newPage();
await page.goto("http://127.0.0.1:3000/", { waitUntil: "domcontentloaded" });
await new Promise((r) => setTimeout(r, 4000));
const rail = await page.evaluate(() => ({
  rails: document.querySelectorAll(".floating-rail").length,
  spans: [...document.querySelectorAll(".floating-rail span")].map((s) => ({ t: s.innerText, cls: s.className, parent: s.parentElement?.tagName + "." + (s.parentElement?.className ?? "") + (s.parentElement?.id ? "#" + s.parentElement.id : "") })),
  cartBtn: document.querySelector('.floating-rail [data-panel="cart"]')?.outerHTML?.slice(0, 300),
}));
console.log(JSON.stringify(rail, null, 1));
await browser.close();
