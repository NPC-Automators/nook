// L24-C Diagnosis totals via correct route (products sub=diagnosis), demo seller.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const browser = await chromium.launch({ executablePath: "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell", args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); });
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 160)));
await page.goto(B + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3500);
const signin = await page.$('#suite-main button:has-text("Sign in")');
if (signin) { await signin.click(); await page.waitForTimeout(2500); }
const demo = await page.$("dialog[open] [data-demo-login-btn]");
console.log("demo btn:", !!demo);
if (demo) {
  await demo.click(); await page.waitForTimeout(5000);
  await page.goto(B + "/commerce.html?view=seller&tab=products&sub=diagnosis", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(7000);
  const diag = await page.evaluate(() => { const t = document.querySelector("#suite-main")?.innerText || ""; const m = t.match(/Needs work \d+ · Fair \d+ · Good \d+ · Total \d+/i); const rows = (t.match(/Needs work/g) || []).length; return { totals: m ? m[0] : null, head: t.slice(0, 400).replace(/\n+/g, " | ") }; });
  console.log("diagnosis:", JSON.stringify(diag));
  fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l24c-diagnosis.json", JSON.stringify({ ...diag, pageErrors: errs }, null, 2));
  await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/l24c-diagnosis3.png" });
}
await browser.close();
console.log("DIAG DONE");
