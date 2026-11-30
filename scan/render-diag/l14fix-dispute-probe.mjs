import { chromium } from "playwright-core";
const BASE = "http://127.0.0.1:3000";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const pg = await ctx.newPage();
pg.on("dialog", (d) => d.dismiss());
await pg.goto(BASE + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" }); await pg.waitForTimeout(3000);
const demoBtn = pg.locator('[data-do="seller-demo-login"]').first();
if (await demoBtn.count()) { await demoBtn.click(); await pg.waitForTimeout(5000); }
await pg.goto(BASE + "/commerce.html?view=seller&tab=returns", { waitUntil: "domcontentloaded" }); await pg.waitForTimeout(6000);
const text = await pg.evaluate(() => document.body.innerText.slice(0, 3000));
console.log("=== RETURNS TAB TEXT ===\n" + text);
const links = await pg.evaluate(() => [...document.querySelectorAll("a")].map((a) => a.textContent.trim()).filter((t) => /return|dispute/i.test(t)).slice(0, 20));
console.log("=== LINKS ===", JSON.stringify(links));
await pg.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/l14fix-returns-tab.png" });
await browser.close();
