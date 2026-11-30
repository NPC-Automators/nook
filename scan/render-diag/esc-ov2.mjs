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
  const out = [];
  const kids = [...document.body.children];
  for (const el of kids) { const r = el.getBoundingClientRect(); out.push({ tag: el.tagName, cls: String(el.className).slice(0, 40), w: Math.round(r.width), scrollW: el.scrollWidth }); }
  const nav = document.querySelector(".market-nav, nav");
  const hdr = document.querySelector("#market-header");
  const navKids = nav ? [...nav.querySelectorAll("*")].filter((e) => e.getBoundingClientRect().width > 390).slice(0, 5).map((e) => e.tagName + "." + String(e.className).slice(0, 30) + " w=" + Math.round(e.getBoundingClientRect().width)) : [];
  return { bodyKids: out, hdrW: hdr ? Math.round(hdr.getBoundingClientRect().width) : null, hdrScroll: hdr?.scrollWidth, navKids };
});
console.log(JSON.stringify(res, null, 1));
await browser.close();
