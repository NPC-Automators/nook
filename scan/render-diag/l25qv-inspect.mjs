import { chromium } from "playwright-core";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "bn"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
const page = await ctx.newPage();
await page.goto("http://127.0.0.1:3000/", { waitUntil: "domcontentloaded" });
await sleep(5000);
const info = await page.evaluate(() => [...document.querySelectorAll("button.preview-btn")].slice(0, 6).map((b) => ({
  label: b.innerText.trim(), value: b.getAttribute("data-value"), do: b.getAttribute("data-do"),
  parent: b.closest("article, section, div")?.className?.toString().slice(0, 60) ?? null,
})));
console.log(JSON.stringify(info, null, 1));
await browser.close();
