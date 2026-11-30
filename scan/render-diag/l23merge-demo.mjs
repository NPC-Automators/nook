import { chromium } from "playwright-core";
const B = "http://127.0.0.1:3000";
const browser = await chromium.launch({ executablePath: "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell", args: ["--no-sandbox","--disable-dev-shm-usage","--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e).slice(0,200)));
await page.goto(B + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3500);
let demo = await page.$('[data-demo-login-btn]');
console.log("demo button on load:", !!demo);
if (!demo) {
  // try opening the sign-in dialog
  const btns = await page.$$eval("button, a", els => els.map(e => e.innerText?.trim().slice(0,30)).filter(Boolean).slice(0,20));
  console.log("visible buttons:", JSON.stringify(btns));
  const signin = await page.$('text=Sign in');
  if (signin) { await signin.click(); await page.waitForTimeout(2000); demo = await page.$('[data-demo-login-btn]'); console.log("demo button after Sign in click:", !!demo); }
}
if (demo) {
  await demo.click();
  await page.waitForTimeout(5000);
  const s = await page.evaluate(() => ({ url: location.href, token: !!localStorage.getItem("nook-token"), h1: document.querySelector("#suite-main h1")?.textContent ?? "", main: (document.querySelector("#suite-main")?.innerText ?? "").slice(0,80) }));
  console.log("demo-login:", JSON.stringify(s), "pageerrors:", JSON.stringify(errs));
}
await browser.close();
