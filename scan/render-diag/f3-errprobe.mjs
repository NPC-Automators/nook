import { chromium } from "playwright-core";
const BASE = "http://127.0.0.1:3000";
const regRes = await fetch(`${BASE}/api/v1/auth/register`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: `f3-err-${Date.now().toString(36)}@example.com`, password: "FixPass9!x", name: "F3 Err" }),
});
const token = (await regRes.json())?.data?.token;
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("PAGEERROR:", String(e.stack ?? e).slice(0, 600)));
page.on("console", (m) => { if (m.type() === "error") console.log("CONSOLE-ERR:", m.text().slice(0, 300)); });
await page.addInitScript((t) => localStorage.setItem("nook-token", t), token);
await fetch(`${BASE}/api/v1/cart`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ product_id: "651a2d87-b7fc-4ba9-b8a1-149918c9f05e", qty: 1 }) });
await page.goto(`${BASE}/commerce.html?view=checkout`, { waitUntil: "domcontentloaded", timeout: 30000 });
await page.waitForTimeout(6000);
const info = await page.evaluate(() => ({
  url: location.href,
  hasCheckoutForm: !!document.querySelector('[data-form="checkout"]'),
  hasRecipient: !!document.querySelector('[data-form="checkout"] [name="recipient"]'),
  h1: document.querySelector("h1")?.textContent?.trim() ?? null,
  bodyStart: (document.querySelector("#suite-main")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 300),
}));
console.log(JSON.stringify(info, null, 1));
await browser.close();
