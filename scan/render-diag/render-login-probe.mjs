// Probe 2: seller page — dialog state, h1 over time, and account-page login modal.
import { chromium } from "playwright-core";

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("PAGEERROR: " + (e.stack || String(e)).split("\n").slice(0, 3).join(" | ")));
await page.goto("http://127.0.0.1:3000/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
let s = await page.evaluate(() => ({
  h1: document.querySelector("#suite-main h1")?.textContent ?? "NO-H1",
  dialogOpen: !!document.querySelector("dialog[open]"),
  dialogs: [...document.querySelectorAll("dialog")].map((d) => ({ open: d.open, text: d.innerText.slice(0, 120).replace(/\n/g, " | ") })),
  demoBtn: !!document.querySelector('[data-do="seller-demo-login"]'),
  signinBtn: !!document.querySelector('[data-do="seller-sign-in"]'),
}));
console.log("SELLER t=4s: " + JSON.stringify(s, null, 1));
// Account page: click Sign in, check modal + demo buttons.
await page.goto("http://127.0.0.1:3000/commerce.html?view=account", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3000);
s = await page.evaluate(() => ({ main: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 120).replace(/\n/g, " | ") }));
console.log("ACCOUNT: " + JSON.stringify(s));
const signin = await page.$('[data-do="sign-in"]');
console.log("account sign-in button:", !!signin);
if (signin) {
  await signin.click();
  await page.waitForTimeout(2000);
  s = await page.evaluate(() => ({
    dialogOpen: !!document.querySelector("dialog[open]"),
    dialogText: (document.querySelector("dialog[open]")?.innerText ?? "").slice(0, 400).replace(/\n/g, " | "),
  }));
  console.log("AFTER SIGN-IN CLICK: " + JSON.stringify(s, null, 1));
  // Click the demo seller login button inside the modal if present.
  const demo = await page.$('dialog[open] [data-do="seller-demo-login"], dialog[open] button:has-text("Demo seller")');
  console.log("demo button in modal:", !!demo);
  if (demo) {
    await demo.click();
    await page.waitForTimeout(5000);
    s = await page.evaluate(() => ({
      url: location.href,
      token: !!localStorage.getItem("nook-token"),
      main: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 250).replace(/\n/g, " | "),
    }));
    console.log("AFTER DEMO LOGIN: " + JSON.stringify(s, null, 1));
  }
}
await browser.close();
