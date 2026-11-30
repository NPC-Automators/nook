// Y3 Loop 22 touch-target work: BASELINE census (pre-fix) + overlay re-check.
// Same views/method as l22c-probeC C1+C2, plus per-button detail and 1280 spot checks.
const { chromium } = require('/home/hatch/workspace/nook/scan/render-diag/l22c-tools/node_modules/playwright-core');
const fs = require('fs');
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const BASE = 'http://localhost:3000';
const EXE = '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome';
const PDP = '00a854be-6820-46db-b84c-54d3145599dd';
const res = {};
function save(name) { fs.writeFileSync(OUT + name, JSON.stringify(res, null, 2)); }

async function census(page) {
  return page.evaluate(() => {
    const groups = {};
    const detail = [];
    let total = 0;
    document.querySelectorAll('button').forEach((b) => {
      const r = b.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return;
      const cs = getComputedStyle(b);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return;
      // visible only: offsetParent null means hidden — except position:fixed (offsetParent is null by spec)
      if (b.offsetParent === null && cs.position !== 'fixed') return;
      total++;
      if (r.height < 44 || r.width < 44) {
        const cls = (b.className && b.className.baseVal !== undefined ? b.className.baseVal : b.className || '(no-class)').toString().slice(0, 40);
        const key = cls + ' :: ' + (b.textContent || '').trim().slice(0, 28);
        groups[key] = groups[key] || { n: 0, w: Math.round(r.width), h: Math.round(r.height) };
        groups[key].n++;
        if (detail.length < 400) detail.push({ cls, text: (b.textContent || '').trim().slice(0, 40), w: Math.round(r.width), h: Math.round(r.height), tag: b.tagName });
      }
    });
    return { innerWidth: window.innerWidth, scrollWidth: document.documentElement.scrollWidth, overflowX: document.documentElement.scrollWidth > window.innerWidth, totalVisibleButtons: total, smallGroups: groups, smallDetail: detail };
  });
}

async function scrollThrough(page) {
  await page.evaluate(async () => {
    const h = document.body.scrollHeight;
    for (let y = 0; y <= h; y += 600) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 50)); }
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(800);
}

(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });
  const tag = process.argv[2] || 'baseline'; // 'baseline' | 'after'

  // 1. similar-btn overlay check @320/@390 (Y1 area — read-only check)
  for (const w of [320, 390]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 844 } });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e)));
    await page.goto(BASE + '/commerce.html?view=search&q=shoes', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    const info = await page.evaluate(() => {
      const btns = [...document.querySelectorAll('.similar-btn')].slice(0, 3).map((b) => {
        const r = b.getBoundingClientRect();
        const card = b.closest('article, .rich-card, [class*="card"]');
        const cardR = card ? card.getBoundingClientRect() : null;
        const cx = Math.min(r.left + r.width / 2, window.innerWidth - 1);
        const el = document.elementFromPoint(cx, r.top + r.height / 2);
        return { right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height), cardRight: cardR ? Math.round(cardR.right) : null, hitAtCentre: el ? (el.tagName + '.' + String(el.className || '').slice(0, 30)) : 'none', hitIsSelf: el === b || (el && b.contains(el)) };
      });
      const carts = [...document.querySelectorAll('.rich-cart')].slice(0, 3).map((b) => { const r = b.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; });
      return { vw: window.innerWidth, sw: document.documentElement.scrollWidth, btns, richCart: carts, overflowX: document.documentElement.scrollWidth > window.innerWidth };
    });
    res['similar-btn-' + w] = { ...info, pageErrors: errs };
    await page.screenshot({ path: OUT + 'y3-' + tag + '-search-similar-' + w + '.png' });
    await ctx.close();
  }

  // 2. button census @390, same views as probe C
  const views = [
    ['home', '/'], ['search', '/commerce.html?view=search&q=shoes'],
    ['pdp', '/commerce.html?view=product&id=' + PDP],
    ['store', '/commerce.html?view=store&id=demo-store'],
    ['deals', '/?department=deals#catalogue'], ['cart', '/commerce.html?view=cart'],
    ['coupons', '/commerce.html?view=coupons'], ['help', '/commerce.html?view=help'],
  ];
  for (const [name, url] of views) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e)));
    await page.goto(BASE + url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    await scrollThrough(page);
    res['btn-census-390-' + name] = { ...(await census(page)), pageErrors: errs };
    await page.screenshot({ path: OUT + 'y3-' + tag + '-' + name + '-390.png' });
    await ctx.close();
  }

  // 3. store tab click-through @390 (tabs + carousel arrows + sort pills live here)
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e)));
    await page.goto(BASE + '/commerce.html?view=store&id=demo-store', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    const tabs = {};
    for (const tab of ['home', 'products', 'blackfriday', 'feedback']) {
      const btn = await page.$('[data-store-tab="' + tab + '"]');
      if (!btn) { tabs[tab] = { found: false }; continue; }
      await btn.click().catch(() => {});
      await page.waitForTimeout(1200);
      await scrollThrough(page);
      tabs[tab] = await census(page);
    }
    res['store-tabs-390'] = { tabs, pageErrors: errs };
    await page.screenshot({ path: OUT + 'y3-' + tag + '-store-tab-products-390.png' });
    await ctx.close();
  }

  // 4. 1280px spot check: home + search + deals + store — overflow + small-button scan
  for (const [name, url] of [['home', '/'], ['search', '/commerce.html?view=search&q=shoes'], ['deals', '/?department=deals#catalogue'], ['store', '/commerce.html?view=store&id=demo-store']]) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e)));
    await page.goto(BASE + url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    await scrollThrough(page);
    res['check-1280-' + name] = { ...(await census(page)), pageErrors: errs };
    await page.screenshot({ path: OUT + 'y3-' + tag + '-' + name + '-1280.png' });
    await ctx.close();
  }

  save('y3-' + tag + '.json');
  await browser.close();
  console.log('DONE ' + tag);
})().catch((e) => { console.error(e); save('y3-' + (process.argv[2] || 'baseline') + '.json'); process.exit(1); });
