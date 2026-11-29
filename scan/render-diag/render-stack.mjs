// P0-RENDER: capture full stack traces of page errors on local pages.
import { chromium } from "playwright-core";

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
for (const url of ["http://127.0.0.1:3000/", "http://127.0.0.1:3000/commerce.html?view=account", "http://127.0.0.1:3000/commerce.html?view=seller"]) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  console.log(`\n===== ${url} =====`);
  page.on("pageerror", (e) => console.log("PAGEERROR:\n" + (e.stack || String(e))));
  page.on("console", (m) => { if (m.type() === "error") console.log("CONSOLE-ERROR: " + m.text().slice(0, 300) + "\n  @ " + (m.location()?.url ?? "") + ":" + (m.location()?.lineNumber ?? "")); });
  page.on("requestfailed", (r) => console.log("REQFAIL: " + r.url().slice(0, 120) + " :: " + r.failure()?.errorText));
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 }).catch((e) => console.log("GOTO-ERR " + String(e).slice(0, 200)));
  await page.waitForTimeout(5000);
  const state = await page.evaluate(() => ({
    header: (document.querySelector("#market-header")?.innerText ?? "").slice(0, 120),
    cards: document.querySelectorAll(".product-card").length,
    main: (document.querySelector("#main, #suite-main, main")?.innerText ?? "").slice(0, 200),
  }));
  console.log("STATE: " + JSON.stringify(state));
  await ctx.close();
}
await browser.close();
