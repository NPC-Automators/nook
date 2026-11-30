// W1 (Loop 3 fix batch): Seller Center Finances tab render check.
// Logs in as the demo seller (one-click demo login), opens the
// Finances & payouts tab, and reports page errors + whether the
// finances content (per-order rows, withdrawals) renders.
// Usage: node scan/render-diag/w1-finances-probe.mjs
import { chromium } from "playwright-core";

const errors = [];
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => errors.push("PAGEERROR: " + String(e).split("\n")[0]));
page.on("console", (m) => {
  if (m.type() !== "error") return;
  // The signed-out /auth/me session probe logs a 401 resource error
  // on initial load; that is expected noise, not a page failure.
  if (/Failed to load resource.*401/.test(m.text())) return;
  errors.push("CONSOLE-ERROR: " + m.text().slice(0, 200));
});
page.on("requestfailed", (r) => errors.push("REQFAIL: " + r.url().slice(0, 120) + " " + (r.failure()?.errorText ?? "")));
page.on("response", (r) => {
  // The signed-out session probe (GET /auth/me before demo login)
  // is expected noise, not a page failure.
  if (r.url().includes("/api/v1/auth/me") && r.status() === 401) return;
  if (r.status() >= 400) errors.push(`HTTP${r.status()}: ${r.url().slice(0, 160)}`);
});

await page.goto("http://127.0.0.1:3000/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3000);
const btn = await page.$('[data-do="seller-demo-login"]');
console.log("demo-login button present:", !!btn);
if (btn) {
  // A <dialog> may overlay the button; a JS click bypasses hit-testing.
  await page.evaluate(() => document.querySelector('[data-do="seller-demo-login"]')?.click());
  await page.waitForTimeout(5000);
}
// Open the Finances tab.
const clicked = await page.evaluate(() => {
  const els = [...document.querySelectorAll("a, button")];
  const t = els.find((el) => /Finances & payouts/.test(el.textContent ?? ""));
  if (t) { t.click(); return true; }
  return false;
});
console.log("finances tab clicked:", clicked);
await page.waitForTimeout(5000);
const s = await page.evaluate(() => {
  const main = document.querySelector("#suite-main")?.innerText ?? "";
  return {
    url: location.href,
    head: main.slice(0, 400).replace(/\n/g, " | "),
    hasFinancesHeading: /Finances/i.test(main),
    hasPerOrderRow: /NK-20261129-0013/.test(main),
    hasWithdrawalRef: /PY-2026-/.test(main),
    hasRefunded: /[Rr]efund/.test(main),
    bodyLen: document.body.innerText.length,
  };
});
console.log(JSON.stringify(s, null, 2));
console.log("PAGE/CONSOLE/REQUEST ERRORS:", errors.length);
for (const e of errors) console.log("  " + e);
await browser.close();
process.exit(errors.length ? 1 : 0);
