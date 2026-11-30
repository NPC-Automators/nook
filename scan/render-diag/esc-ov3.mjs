import { chromium } from "playwright-core";
const B = "http://127.0.0.1:3000"; const API = "http://127.0.0.1:3001";
const r = await fetch(`${API}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "esc-test-buyer@nook.demo", password: "EscTest-2026!" }) });
const tok = (await r.json()).data.token;
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
await ctx.addInitScript((t) => { localStorage.setItem("nook-token", t); }, tok);
const page = await ctx.newPage();
await page.goto(`${B}/commerce.html?view=orders&tab=disputes`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
const res = await page.evaluate(() => {
  const hdr = document.querySelector("header.market-header");
  const out = [];
  const walk = (el, d) => {
    const r = el.getBoundingClientRect();
    out.push({ d, tag: el.tagName, cls: String(el.className).slice(0, 45), w: Math.round(r.width), sw: el.scrollWidth, left: Math.round(r.left) });
    if (d < 3) [...el.children].forEach((c) => walk(c, d + 1));
  };
  walk(hdr, 0);
  return out.filter((x) => x.w > 390 || x.sw > 390);
});
console.log(JSON.stringify(res, null, 1));
await browser.close();
