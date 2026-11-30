// R1: diagnose the residual 10px horizontal overflow at 390px.
import { chromium } from "playwright-core";
const B = "http://127.0.0.1:3000";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
for (const [name, url] of [
  ["home", "/"],
  ["returns-policy", "/commerce.html?view=returns-policy"],
  ["transparency", "/commerce.html?view=transparency"],
]) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto(B + url, { waitUntil: "domcontentloaded" });
  await new Promise((r) => setTimeout(r, 4000));
  const r = await page.evaluate(() => {
    const out = { sw: document.documentElement.scrollWidth, iw: window.innerWidth, wide: [] };
    const seen = new Set();
    for (const el of document.querySelectorAll("body *")) {
      const b = el.getBoundingClientRect();
      if (b.right > 390.5 && b.width > 0) {
        const chain = [];
        let p = el;
        for (let d = 0; d < 4 && p && p !== document.body; d++) {
          chain.push(`${p.tagName.toLowerCase()}${p.id ? "#" + p.id : ""}${typeof p.className === "string" && p.className ? "." + p.className.trim().split(/\s+/).join(".") : ""}`);
          p = p.parentElement;
        }
        const key = chain.join(" < ");
        if (seen.has(key)) continue;
        seen.add(key);
        out.wide.push({ right: Math.round(b.right), left: Math.round(b.left), w: Math.round(b.width), chain, text: (el.textContent || "").trim().slice(0, 50) });
      }
      if (out.wide.length >= 15) break;
    }
    return out;
  });
  console.log(`=== ${name} sw=${r.sw} ===`);
  for (const w of r.wide) console.log(JSON.stringify(w));
  await ctx.close();
}
await browser.close();
