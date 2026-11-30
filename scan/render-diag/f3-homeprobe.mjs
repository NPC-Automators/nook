import { chromium } from "playwright-core";
const BASE = "http://127.0.0.1:3000";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("PAGEERROR:", String(e).slice(0, 200)));
page.on("console", (m) => { if (m.type() === "error") console.log("CONSOLE-ERR:", m.text().slice(0, 200)); });
await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
for (const t of [3, 8, 15, 25]) {
  await page.waitForTimeout(t === 3 ? 3000 : t - [3, 8, 15][[3, 8, 15].indexOf(t) - 1] || 5000);
  const m = await page.evaluate(() => ({
    richCards: document.querySelectorAll(".rich-card").length,
    richImgs: document.querySelectorAll(".rich-card img").length,
    gridH3: [...document.querySelectorAll("h3")].slice(0, 3).map((h) => h.textContent.trim()),
    mainText: (document.querySelector("#main")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 200),
  }));
  console.log(`t~${t}s:`, JSON.stringify(m));
}
await browser.close();
