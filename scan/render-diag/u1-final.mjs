import { chromium } from "playwright-core";
const B = "http://127.0.0.1:3000";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const errs = [];
for (const w of [1280, 390]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(() => localStorage.setItem("nook-market-store-language", "bn"));
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push(`final-${w}: ${String(e).split("\n")[0].slice(0, 160)}`));
  await page.goto(`${B}/commerce.html?view=department&id=prime`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const t = await page.evaluate(() => document.querySelector(".empty-suite")?.innerText ?? null);
  console.log(w, JSON.stringify(t));
  await page.screenshot({ path: `${OUT}/u1-final-f2-empty-bn-${w}.png` });
  await ctx.close();
}
console.log("PAGEERRORS:", JSON.stringify(errs));
await browser.close();
