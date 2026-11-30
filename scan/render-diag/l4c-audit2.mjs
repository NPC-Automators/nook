// Round 2: correct /commerce.html routes, lazy-load scroll pass, eva pill check.
import { chromium } from "playwright-core";
import fs from "node:fs";
const BASE = "http://127.0.0.1:3000";
const OUT = new URL("./", import.meta.url).pathname;
const results = { pages: {}, failedLocal: [], failedExternal: [] };
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });

async function scrollAll(page) {
  await page.evaluate(async () => {
    await new Promise((res) => {
      let y = 0; const step = () => { y += 700; window.scrollTo(0, y); if (y < document.body.scrollHeight) setTimeout(step, 120); else res(); };
      step();
    });
  });
  await page.waitForTimeout(2500);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(800);
}

async function probe(name, url, width) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await ctx.newPage();
  page.on("requestfailed", (r) => {
    const u = r.url();
    (u.startsWith(BASE) ? results.failedLocal : results.failedExternal).push(`${name}@${width}: ${u.slice(0,130)} :: ${r.failure()?.errorText}`);
  });
  page.on("response", (r) => { if (r.status() >= 400 && r.url().startsWith(BASE)) results.failedLocal.push(`${name}@${width}: HTTP ${r.status()} ${r.url().slice(0,130)}`); });
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(3500);
  await scrollAll(page);
  const info = await page.evaluate(() => {
    const doc = document.documentElement;
    const imgs = [...document.querySelectorAll("img")];
    const broken = imgs.filter((i) => !(i.complete && i.naturalWidth > 0));
    const pill = document.querySelector(".eva-pill");
    let pillInfo = null;
    if (pill) {
      const r = pill.getBoundingClientRect();
      const hits = [...document.querySelectorAll("main a, main article, main section, main h1, main h2, main h3, main p, main button, main .rich-card, main .mini-card")]
        .filter((el) => { const b = el.getBoundingClientRect(); return b.width && b.height && !(b.right <= r.left || b.left >= r.right || b.bottom <= r.top || b.top >= r.bottom); })
        .slice(0, 8).map((el) => `${el.tagName}.${String(el.className).slice(0,50)} :: ${(el.textContent||"").trim().slice(0,70)}`);
      pillInfo = { rect: { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), vw: window.innerWidth }, intersecting: hits };
    }
    return {
      url: location.href, title: document.title.slice(0,80),
      scrollW: doc.scrollWidth, innerW: window.innerWidth, hOverflow: doc.scrollWidth > window.innerWidth + 1,
      imgTotal: imgs.length, brokenTotal: broken.length,
      brokenLocal: broken.filter((i) => (i.getAttribute("src")||"").startsWith("/")).map((i) => (i.getAttribute("src")||"").slice(0,110)).slice(0,10),
      brokenRemote: broken.filter((i) => !(i.getAttribute("src")||"").startsWith("/")).length,
      brokenRemoteSample: broken.filter((i) => !(i.getAttribute("src")||"").startsWith("/")).map((i) => (i.getAttribute("src")||"").slice(0,110)).slice(0,5),
      pill: pillInfo,
      evaWidget: !!document.querySelector("#eva-widget"),
      h1: [...document.querySelectorAll("h1,h2")].slice(0, 10).map((h) => h.textContent.trim().slice(0, 70)),
      text: document.body.innerText.slice(0, 500),
    };
  });
  await page.screenshot({ path: `${OUT}l4c2-${name}-${width}.png` });
  info.screenshot = `l4c2-${name}-${width}.png`;
  results.pages[`${name}@${width}`] = info;
  await ctx.close();
}

await probe("home", `${BASE}/`, 1280);
await probe("home", `${BASE}/`, 390);
await probe("pdp", `${BASE}/commerce.html?view=product&id=010f6e21-b791-461f-800f-c05a95c3e7e4`, 1280);
await probe("pdp", `${BASE}/commerce.html?view=product&id=010f6e21-b791-461f-800f-c05a95c3e7e4`, 390);
await probe("cart", `${BASE}/commerce.html?view=cart`, 1280);
await probe("account", `${BASE}/commerce.html?view=account`, 1280);
await probe("seller", `${BASE}/commerce.html?view=seller`, 1280);
await probe("seller", `${BASE}/commerce.html?view=seller`, 390);
await probe("seller-reg", `${BASE}/commerce.html?view=seller-register`, 1280);
await probe("coupons", `${BASE}/commerce.html?view=coupons`, 1280);
await probe("checkout", `${BASE}/commerce.html?view=checkout`, 1280);
await probe("orders", `${BASE}/commerce.html?view=orders`, 1280);
await probe("search", `${BASE}/commerce.html?view=search&q=earrings`, 1280);
await probe("search", `${BASE}/commerce.html?view=search&q=earrings`, 390);
await browser.close();
fs.writeFileSync(`${OUT}l4c-audit2.json`, JSON.stringify(results, null, 2));
console.log("DONE");
