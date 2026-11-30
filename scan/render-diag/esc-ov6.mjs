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
  const layout = document.querySelector(".seller-layout");
  const content = document.querySelector(".seller-content");
  const cs = getComputedStyle(layout);
  const wide = [];
  content?.querySelectorAll("*").forEach((el) => {
    const r = el.getBoundingClientRect();
    if (r.width > 390) wide.push({ sel: el.tagName + "." + String(el.className).slice(0, 35), w: Math.round(r.width) });
  });
  // top-level descendants of seller-content
  const kids = [...(content?.children ?? [])].map((el) => ({ sel: el.tagName + "." + String(el.className).slice(0, 30), w: Math.round(el.getBoundingClientRect().width), sw: el.scrollWidth }));
  return { gridCols: cs.gridTemplateColumns, layoutW: Math.round(layout.getBoundingClientRect().width), contentW: Math.round(content.getBoundingClientRect().width), contentSW: content.scrollWidth, kids, wide: wide.slice(0, 8) };
});
console.log(JSON.stringify(res, null, 1));
await browser.close();
