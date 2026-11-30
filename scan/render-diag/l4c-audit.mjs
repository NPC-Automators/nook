// L4-C audit probe (audit only, no fixes). Renders Nook locally in Chromium.
import { chromium } from "playwright-core";
import fs from "node:fs";

const BASE = "http://127.0.0.1:3000";
const OUT = new URL("./", import.meta.url).pathname;
const results = { pages: {}, consoleErrors: [], failedRequests: [] };

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });

async function probePage(name, url, width, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await ctx.newPage();
  page.on("console", (m) => { if (m.type() === "error") results.consoleErrors.push(`${name}@${width}: ${m.text().slice(0, 200)}`); });
  page.on("requestfailed", (r) => results.failedRequests.push(`${name}@${width}: ${r.url().slice(0, 140)} :: ${r.failure()?.errorText}`));
  page.on("response", (r) => { if (r.status() >= 400 && !r.url().includes("favicon")) results.failedRequests.push(`${name}@${width}: HTTP ${r.status()} ${r.url().slice(0, 140)}`); });
  const t0 = Date.now();
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(opts.wait ?? 4000);
    if (opts.extraWait) await page.waitForTimeout(opts.extraWait);
  } catch (e) {
    results.pages[`${name}@${width}`] = { url, error: String(e).slice(0, 200) };
    await ctx.close();
    return null;
  }
  const info = await page.evaluate(() => {
    const doc = document.documentElement;
    const imgs = [...document.querySelectorAll("img")].map((i) => ({ src: (i.getAttribute("src") || "").slice(0, 120), ok: i.complete && i.naturalWidth > 0 }));
    const sb = [...document.querySelectorAll("[data-superbuyer-stat]")].map((el) => ({ k: el.getAttribute("data-superbuyer-stat"), t: el.textContent.trim() }));
    const pill = document.querySelector(".eva-pill");
    let pillOverlap = null;
    if (pill) {
      const r = pill.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const at = document.elementFromPoint(cx, cy);
      // elements intersecting the pill rect (excluding the widget itself)
      const hits = [...document.querySelectorAll("main a, main article, main section, main h1, main h2, main h3, main p, main button")]
        .filter((el) => { const b = el.getBoundingClientRect(); return b.width && b.height && !(b.right <= r.left || b.left >= r.right || b.bottom <= r.top || b.top >= r.bottom); })
        .slice(0, 8).map((el) => `${el.tagName}.${String(el.className).slice(0, 40)} :: ${(el.textContent || "").trim().slice(0, 60)}`);
      pillOverlap = { rect: { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }, topElementAtCenter: at ? `${at.tagName}.${String(at.className).slice(0, 60)}` : null, intersectingMainEls: hits };
    }
    return {
      title: document.title,
      url: location.href,
      ms: 0,
      scrollW: doc.scrollWidth, innerW: window.innerWidth,
      hOverflow: doc.scrollWidth > window.innerWidth + 1,
      bodyText: document.body.innerText.slice(0, 600),
      imgTotal: imgs.length, imgBroken: imgs.filter((i) => !i.ok).length,
      imgBrokenList: imgs.filter((i) => !i.ok).slice(0, 10),
      superbuyer: sb,
      pill: pillOverlap,
      h1: [...document.querySelectorAll("h1,h2")].slice(0, 12).map((h) => h.textContent.trim().slice(0, 80)),
    };
  });
  info.ms = Date.now() - t0;
  if (opts.sampleStats) {
    // re-sample superbuyer stats twice more
    for (let i = 0; i < 2; i++) {
      await page.waitForTimeout(3000);
      info[`superbuyer_t+${(i + 1) * 3 + 4}s`] = await page.evaluate(() => [...document.querySelectorAll("[data-superbuyer-stat]")].map((el) => el.textContent.trim()));
    }
  }
  const shot = `${OUT}l4c-${name}-${width}.png`;
  await page.screenshot({ path: shot, fullPage: false });
  info.screenshot = shot;
  results.pages[`${name}@${width}`] = info;
  await ctx.close();
  return page;
}

// Home at both widths (with stat re-sampling at 1280)
await probePage("home", `${BASE}/`, 1280, { sampleStats: true });
await probePage("home", `${BASE}/`, 390);
// Discover a real product + store link from the home DOM
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const pg = await ctx.newPage();
await pg.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
await pg.waitForTimeout(5000);
const links = await pg.evaluate(() => {
  const prod = [...document.querySelectorAll('a[href*="view=product"]')].slice(0, 3).map((a) => a.getAttribute("href"));
  const store = [...document.querySelectorAll('a[href*="view=store"]')].slice(0, 2).map((a) => a.getAttribute("href"));
  return { prod, store };
});
await ctx.close();
results.discoveredLinks = links;
console.log("links:", JSON.stringify(links));

const prodUrl = links.prod[0] ? `${BASE}${links.prod[0]}` : `${BASE}/?view=product&id=010f6e21`;
const storeUrl = links.store[0] ? `${BASE}${links.store[0]}` : `${BASE}/?view=store&id=loop2-demo-store`;
await probePage("pdp", prodUrl, 1280);
await probePage("pdp", prodUrl, 390);
await probePage("store", storeUrl, 1280);
await probePage("store", storeUrl, 390);
await probePage("search", `${BASE}/?view=search&q=earrings`, 1280);
await probePage("search", `${BASE}/?view=search&q=earrings`, 390);
await probePage("cart", `${BASE}/?view=cart`, 1280);
await probePage("account", `${BASE}/?view=account`, 1280);
await probePage("seller", `${BASE}/?view=seller`, 1280);
await probePage("seller", `${BASE}/?view=seller`, 390);
await probePage("coupons", `${BASE}/?view=coupons`, 1280);
await probePage("choice", `${BASE}/?view=search&choice=1`, 1280);

await browser.close();
fs.writeFileSync(`${OUT}l4c-audit.json`, JSON.stringify(results, null, 2));
console.log("DONE", JSON.stringify(Object.keys(results.pages)));
