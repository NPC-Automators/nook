import { chromium } from "playwright-core";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => localStorage.setItem("nook-market-store-language", "bn"));
const page = await ctx.newPage();
await page.goto("http://127.0.0.1:3000/commerce.html?view=product&id=00a854be-6820-46db-b84c-54d3145599dd", { waitUntil: "domcontentloaded" });
await new Promise((r) => setTimeout(r, 4000));
const hits = await page.evaluate(() => {
  const out = [];
  const walk = (el) => {
    for (const n of el.childNodes) {
      if (n.nodeType === 3 && /Dec|Get it by|days/.test(n.textContent)) {
        const p = n.parentElement;
        out.push({ tag: p?.tagName, cls: p?.className?.toString().slice(0, 60), id: p?.id, text: n.textContent.trim().slice(0, 120), parentHTML: p?.outerHTML?.slice(0, 220) });
      } else if (n.nodeType === 1) walk(n);
    }
  };
  walk(document.body);
  return out;
});
console.log(JSON.stringify(hits, null, 1));
await browser.close();
