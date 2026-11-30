import { chromium } from "playwright-core";
const B = "http://127.0.0.1:3000";
const browser = await chromium.launch({ executablePath: "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell", args: ["--no-sandbox","--disable-dev-shm-usage","--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e).slice(0,200)));
await page.goto(B + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3500);
// click the Sign in button inside the seller main area
const clicked = await page.evaluate(() => {
  const btns = [...document.querySelectorAll("#suite-main button")];
  const b = btns.find(x => /sign in/i.test(x.innerText || ""));
  if (b) { b.click(); return b.innerText.trim().slice(0,40); }
  return null;
});
console.log("clicked main sign-in:", JSON.stringify(clicked));
await page.waitForTimeout(2000);
const demo = await page.$('dialog[open] [data-demo-login-btn]');
console.log("demo button in open dialog:", !!demo, "dialog open:", await page.evaluate(() => !!document.querySelector("dialog[open]")));
if (demo) {
  await demo.click();
  await page.waitForTimeout(5000);
  const s = await page.evaluate(() => ({ url: location.href, token: !!localStorage.getItem("nook-token"), h1: document.querySelector("#suite-main h1")?.textContent ?? "", main: (document.querySelector("#suite-main")?.innerText ?? "").slice(0,80) }));
  console.log("demo-login:", JSON.stringify(s), "pageerrors:", JSON.stringify(errs));
} else {
  console.log("dialog html snippet:", (await page.evaluate(() => document.querySelector("dialog")?.outerHTML?.slice(0,300) ?? "no dialog")));
}
await browser.close();
