// L25 merge demo-login E2E: sign-in dialog -> demo seller button -> Seller Center Overview.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/l66coord/";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 66, merge: "demo-login", errors: [] };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
await page.goto(B + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await sleep(3000);
// open sign-in dialog
await page.evaluate(() => { const b = [...document.querySelectorAll("button, a")].find((x) => /^\s*sign in\s*$/i.test(x.innerText || "")); b?.click(); });
await sleep(1500);
out.dialogOpen = await page.evaluate(() => !!document.querySelector("dialog[open]"));
out.demoBtn = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /demo seller login/i.test(x.innerText || "")); return b ? b.innerText.trim().slice(0, 60) : null; });
await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /demo seller login/i.test(x.innerText || "")); b?.click(); });
await sleep(4000);
out.afterLogin = await page.evaluate(() => ({
  tokenSet: !!localStorage.getItem("nook-token"),
  mainHead: (document.querySelector("#suite-main h1, #suite-main h2")?.innerText ?? "").trim().slice(0, 60),
  mainHasOverview: (document.querySelector("#suite-main")?.innerText ?? "").includes("Overview"),
  dialogOpen: !!document.querySelector("dialog[open]"),
}));
console.log(JSON.stringify(out, null, 1));
fs.writeFileSync(OUT + "l66merge-demo-login.json", JSON.stringify(out, null, 2));
console.log("DEMO-LOGIN DONE errors:", JSON.stringify(out.errors));
await browser.close();
