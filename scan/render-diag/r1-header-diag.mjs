// R1: measure header-main children at 390px in bn mode.
import { chromium } from "playwright-core";
const B = "http://127.0.0.1:3000";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "bn"); } catch {} });
const page = await ctx.newPage();
await page.goto(B + "/commerce.html?view=returns-policy", { waitUntil: "domcontentloaded" });
await new Promise((r) => setTimeout(r, 4000));
const r = await page.evaluate(() => {
  const main = document.querySelector(".market-header-main");
  const cs = getComputedStyle(main);
  const kids = [...main.children].map((el) => {
    const b = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return { tag: el.tagName, cls: String(el.className).split(" ")[0], gridCol: s.gridColumn, gridRow: s.gridRow, left: Math.round(b.left), right: Math.round(b.right), w: Math.round(b.width), text: (el.textContent || "").trim().slice(0, 40) };
  });
  return { mainW: Math.round(main.getBoundingClientRect().width), mainRight: Math.round(main.getBoundingClientRect().right), cols: cs.gridTemplateColumns, kids };
});
console.log(JSON.stringify(r, null, 1));
await browser.close();
