// W5: focused probe — is the login dialog open on seller page, and what blocks the demo button?
import { chromium } from "playwright-core";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
await page.goto("http://127.0.0.1:3000/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(5000);
const s = await page.evaluate(() => {
  const dlg = document.querySelector("#suite-dialog");
  const btn = document.querySelector('[data-do="seller-demo-login"]');
  const r = btn?.getBoundingClientRect();
  const atPoint = r ? document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) : null;
  return {
    dialogOpen: dlg ? dlg.open : "NO DIALOG EL",
    dialogText: dlg ? dlg.innerText.slice(0, 200).replace(/\n/g, " | ") : "",
    btnText: btn?.innerText ?? "NO BTN",
    btnRect: r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null,
    elementAtBtnCenter: atPoint ? `${atPoint.tagName}#${atPoint.id} .${String(atPoint.className).slice(0, 60)} :: ${atPoint.innerText?.slice(0, 80) ?? ""}` : "none",
  };
});
console.log(JSON.stringify(s, null, 1));
console.log("pageErrors:", JSON.stringify(errs));
await browser.close();
