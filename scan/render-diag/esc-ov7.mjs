import { chromium } from "playwright-core";
const B = "http://127.0.0.1:3000"; const API = "http://127.0.0.1:3001";
const r = await fetch(`${API}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" }) });
const tok = (await r.json()).data.token;
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
await ctx.addInitScript((t) => { localStorage.setItem("nook-token", t); }, tok);
const page = await ctx.newPage();
await page.goto(`${B}/commerce.html?view=seller&tab=returns&sub=disputes`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4500);
const base = await page.evaluate(() => document.documentElement.scrollWidth);
console.log("base docScroll", base);
for (const sel of [".seller-search", ".seller-content > section.surface.pad:last-of-type", ".suite-heading", ".kyc-banner", ".seller-sidebar"]) {
  const v = await page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el) return { sel: s, found: false };
    el.style.display = "none";
    const w = document.documentElement.scrollWidth;
    el.style.display = "";
    return { sel: s, docScrollHidden: w, elW: Math.round(el.getBoundingClientRect().width), elSW: el.scrollWidth };
  }, sel);
  console.log(JSON.stringify(v));
}
await browser.close();
