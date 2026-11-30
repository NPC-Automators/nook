// Round 3: correct PDP id, search@390 overflow culprit, pill-at-bottom, coupons route.
import { chromium } from "playwright-core";
import fs from "node:fs";
const BASE = "http://127.0.0.1:3000";
const OUT = new URL("./", import.meta.url).pathname;
const results = {};
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });
async function scrollAll(page) {
  await page.evaluate(async () => { await new Promise((res) => { let y=0; const step=()=>{ y+=700; window.scrollTo(0,y); if(y<document.body.scrollHeight) setTimeout(step,120); else res(); }; step(); }); });
  await page.waitForTimeout(2000);
}
async function probe(name, url, width, extra) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await ctx.newPage();
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(3500);
  await scrollAll(page);
  const info = await page.evaluate((extra) => {
    const doc = document.documentElement;
    const out = { url: location.href, scrollW: doc.scrollWidth, innerW: window.innerWidth,
      hOverflow: doc.scrollWidth > window.innerWidth + 1,
      h1: [...document.querySelectorAll("h1,h2")].slice(0,8).map(h=>h.textContent.trim().slice(0,70)),
      text: document.body.innerText.slice(0,400) };
    if (extra === "overflow") {
      const vw = window.innerWidth; const wide = [];
      document.querySelectorAll("body *").forEach((el) => { const b = el.getBoundingClientRect(); if (b.width > vw + 1 || b.right > vw + 1) { const cs = getComputedStyle(el); if (cs.position !== "fixed") wide.push(`${el.tagName}.${String(el.className).slice(0,50)} w=${Math.round(b.width)} right=${Math.round(b.right)} :: ${(el.textContent||"").trim().slice(0,60)}`); } });
      out.widest = wide.slice(0, 12);
    }
    if (extra === "pillBottom") {
      window.scrollTo(0, document.body.scrollHeight);
      const pill = document.querySelector(".eva-pill");
      if (pill) { const r = pill.getBoundingClientRect();
        const hits = [...document.querySelectorAll("main a, main article, main section, main h1, main h2, main h3, main p, main button, footer a, footer p")]
          .filter((el) => { const b = el.getBoundingClientRect(); return b.width && b.height && !(b.right<=r.left||b.left>=r.right||b.bottom<=r.top||b.top>=r.bottom); })
          .slice(0,8).map((el)=>`${el.tagName}.${String(el.className).slice(0,50)} :: ${(el.textContent||"").trim().slice(0,60)}`);
        out.pillBottom = { rect:{l:Math.round(r.left),t:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height)}, intersecting: hits };
      } else out.pillBottom = null;
      window.scrollTo(0,0);
    }
    return out;
  }, extra || null);
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}l4c3-${name}-${width}.png` });
  results[`${name}@${width}`] = info;
  await ctx.close();
}
const PDP = `${BASE}/commerce.html?view=product&id=c3c39a2d-4e6f-4239-b253-416952cfb1dd`;
await probe("pdp", PDP, 1280);
await probe("pdp", PDP, 390);
await probe("search", `${BASE}/commerce.html?view=search&q=earrings`, 390, "overflow");
await probe("account", `${BASE}/commerce.html?view=account`, 1280, "pillBottom");
await probe("coupons", `${BASE}/?view=coupons`, 1280);
await probe("coupons", `${BASE}/?view=coupons`, 390);
await browser.close();
fs.writeFileSync(`${OUT}l4c-audit3.json`, JSON.stringify(results, null, 2));
console.log("DONE");
