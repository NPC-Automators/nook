import { chromium } from "playwright-core";
const B = "http://127.0.0.1:3000";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
for (const w of [1280, 390]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(() => localStorage.setItem("nook-market-store-language", "bn"));
  const page = await ctx.newPage();
  await page.goto(`${B}/commerce.html?view=store&id=demo-store`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const tabs = await page.evaluate(() => {
    const nav = document.querySelector(".store-tabs");
    if (!nav) return null;
    return [...nav.children].map((c) => c.innerText.replace(/\n/g, " ").trim()).filter(Boolean);
  });
  console.log(w, JSON.stringify(tabs));
  await ctx.close();
}
await browser.close();
