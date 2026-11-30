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
const res = await page.evaluate(() => {
  const vw = document.documentElement.clientWidth;
  const wide = [];
  document.querySelectorAll("main *, header *").forEach((el) => {
    const r = el.getBoundingClientRect();
    if (r.width > vw + 1) wide.push({ sel: el.tagName + "." + String(el.className).slice(0, 40), w: Math.round(r.width), left: Math.round(r.left) });
  });
  const main = document.querySelector("main");
  return { vw, docScroll: document.documentElement.scrollWidth, mainScroll: main?.scrollWidth, wide: wide.slice(0, 10) };
});
console.log(JSON.stringify(res, null, 1));
await page.screenshot({ path: "esc-p5-seller-390.png", fullPage: false });
await browser.close();
