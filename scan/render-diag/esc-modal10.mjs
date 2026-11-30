// Final modal sweep: D4 open + D1/D2/D3/cc8177bd/0e20016e states.
import { chromium } from "playwright-core";
const B = "http://127.0.0.1:3000"; const API = "http://127.0.0.1:3001";
const r = await fetch(`${API}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" }) });
const tok = (await r.json()).data.token;
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript((t) => { localStorage.setItem("nook-token", t); }, tok);
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 160)));
await page.goto(`${B}/commerce.html?view=seller&tab=returns&sub=disputes`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
for (const id of ["5e37dfdf-83fa-494f-90fc-9b5ab26c8117", "1daafd5a-7226-4816-9996-7563794079c7", "6a6c9a09-283e-4557-a5b7-7a16f64f11b5", "c2571b3f-88f3-4e3e-a15e-b7d170c75526"]) {
  await page.click(`[data-do="seller-dispute"][data-value="${id}"]`);
  await page.waitForTimeout(2200);
  const t = await page.evaluate(() => document.querySelector("#suite-dialog")?.innerText ?? "");
  console.log(`MODAL ${id.slice(0,8)}:`, t.replace(/\n/g, " | ").slice(0, 420));
  await page.keyboard.press("Escape");
  await page.evaluate(() => { document.querySelector("#suite-dialog")?.close?.(); });
  await page.waitForTimeout(300);
}
console.log("pageErrors:", JSON.stringify(errs));
// home @390 sanity for the header fix
const ctx2 = await browser.newContext({ viewport: { width: 390, height: 844 } });
const p2 = await ctx2.newPage();
await p2.goto(`${B}/`, { waitUntil: "domcontentloaded" });
await p2.waitForTimeout(4000);
const home = await p2.evaluate(() => ({ docScroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth, h1: document.querySelector("h1")?.textContent ?? "" }));
console.log("HOME 390:", JSON.stringify(home));
await browser.close();
