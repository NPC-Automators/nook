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
console.log("base", await page.evaluate(() => document.documentElement.scrollWidth));
for (const [sel, prop, val] of [
  [".seller-content", "minWidth", "0"],
  [".seller-layout", "gridTemplateColumns", "minmax(0,1fr)"],
  [".seller-content .table-wrap", "maxWidth", "100%"],
]) {
  const v = await page.evaluate(([s, p, v]) => {
    const el = document.querySelector(s);
    if (!el) return "missing " + s;
    el.style[p] = v;
    const w = document.documentElement.scrollWidth;
    el.style[p] = "";
    return w;
  }, [sel, prop, val]);
  console.log(sel, prop, val, "->", v);
}
await browser.close();
