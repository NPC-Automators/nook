// Y3: measure cart-page "you may also like" rail .rich-cart @390, signed in as demo seller.
// Token read from /tmp/y3-token (never printed). No writes; cleanup is via API afterwards.
const { chromium } = require('/home/hatch/workspace/nook/scan/render-diag/l22c-tools/node_modules/playwright-core');
const fs = require('fs');
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const BASE = 'http://localhost:3000';
const EXE = '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome';
const tok = fs.readFileSync('/tmp/y3-token', 'utf8').trim();
const res = {};
(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); } catch (e) {} }, tok);
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e)));
  await page.goto(BASE + '/commerce.html?view=cart', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  await page.evaluate(async () => {
    const h = document.body.scrollHeight;
    for (let y = 0; y <= h; y += 600) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 50)); }
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(800);
  res['cart-filled-390'] = await page.evaluate(() => {
    const all = [...document.querySelectorAll('.rich-cart')].map((b) => { const r = b.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), visible: r.width > 0 && r.height > 0 }; });
    const t = document.body.innerText;
    return {
      totalRichCart: all.length, richCart: all,
      hasRailHeading: /You may also like/i.test(t),
      cartHasItem: t.includes('Spykar Men Stripes Grey Sweaters'),
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
      innerWidth: window.innerWidth,
    };
  });
  res['cart-filled-390'].pageErrors = errs;
  await page.screenshot({ path: OUT + 'y3-after-cart-filled-signedin-390.png', fullPage: false });
  // scroll to rail for a second shot
  await page.evaluate(() => { const el = [...document.querySelectorAll('h2')].find((h) => /You may also like/i.test(h.textContent || '')); if (el) el.scrollIntoView({ block: 'start' }); });
  await page.waitForTimeout(600);
  await page.screenshot({ path: OUT + 'y3-after-cart-rail-390.png' });
  fs.writeFileSync(OUT + 'y3-cart-rail-signedin.json', JSON.stringify(res, null, 2));
  await ctx.close();
  await browser.close();
  console.log('DONE cart-signedin');
})().catch((e) => { console.error(e); fs.writeFileSync(OUT + 'y3-cart-rail-signedin.json', JSON.stringify(res, null, 2)); process.exit(1); });
