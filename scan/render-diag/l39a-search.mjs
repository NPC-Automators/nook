import { chromium } from "playwright-core";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
for (const q of ["sneakers", "Spykar", "earrings"]) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 120)));
  await page.goto(B + `/commerce.html?view=search&q=${q}`, { waitUntil: "domcontentloaded" });
  await sleep(3000);
  const a = await page.evaluate(() => ({ cards3s: document.querySelectorAll(".product-card").length, prev3s: document.querySelectorAll('.preview-btn[data-do="see-preview"]').length }));
  await sleep(3000);
  const b = await page.evaluate(() => ({ cards6s: document.querySelectorAll(".product-card").length, main: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 220) }));
  console.log(q, JSON.stringify({ ...a, ...b, errs }));
  await ctx.close();
}
await browser.close();
