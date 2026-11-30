// Y3: verify .rich-cart on PDP "You may also like" rail + cart-page rail (filled cart via real UI).
// Cleanup via the cart page's own remove UI; context is throwaway (localStorage dies with it).
const { chromium } = require('/home/hatch/workspace/nook/scan/render-diag/l22c-tools/node_modules/playwright-core');
const fs = require('fs');
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const BASE = 'http://localhost:3000';
const EXE = '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome';
const PDP = '00a854be-6820-46db-b84c-54d3145599dd';
const res = {};
(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e)));

  // PDP rail: measure .rich-cart inside .pdp-rail
  await page.goto(BASE + '/commerce.html?view=product&id=' + PDP, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  res['pdp-rail-rich-cart'] = await page.evaluate(() => {
    const all = [...document.querySelectorAll('.rich-cart')].map((b) => { const r = b.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), visible: r.width > 0 && r.height > 0 }; });
    const rail = [...document.querySelectorAll('.pdp-rail .rich-cart')].map((b) => { const r = b.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; });
    return { totalRichCart: all.length, railRichCart: rail, overflowX: document.documentElement.scrollWidth > window.innerWidth };
  });
  await page.screenshot({ path: OUT + 'y3-after-pdp-rail-390.png' });

  // Fill cart via real UI: click first search quick-add, then measure cart rail.
  await page.goto(BASE + '/commerce.html?view=search&q=shoes', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  const added = await page.evaluate(() => {
    const b = document.querySelector('.rich-cart');
    if (!b) return { found: false };
    b.click();
    return { found: true, label: b.getAttribute('aria-label') };
  });
  res['cart-add-click'] = added;
  await page.waitForTimeout(2500);
  await page.goto(BASE + '/commerce.html?view=cart', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await page.evaluate(async () => {
    const h = document.body.scrollHeight;
    for (let y = 0; y <= h; y += 600) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 50)); }
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(800);
  res['cart-filled'] = await page.evaluate(() => {
    const all = [...document.querySelectorAll('.rich-cart')].map((b) => { const r = b.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), visible: r.width > 0 && r.height > 0 }; });
    const btns = [...document.querySelectorAll('button')].map((b) => (b.textContent || '').trim().slice(0, 30)).filter(Boolean);
    return { totalRichCart: all.length, richCart: all, cartButtons: btns.slice(0, 40), overflowX: document.documentElement.scrollWidth > window.innerWidth, bodyHasText: document.body.innerText.includes('You may also like') };
  });
  await page.screenshot({ path: OUT + 'y3-after-cart-filled-390.png' });

  // Cleanup via real UI: click every remove/clear control, then verify empty.
  const cleanup = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const clicked = [];
    for (let round = 0; round < 4; round++) {
      const btns = [...document.querySelectorAll('button')].filter((b) => {
        const t = (b.textContent || '').trim().toLowerCase();
        const a = (b.getAttribute('aria-label') || '').toLowerCase();
        return /remove|clear cart|delete/.test(t) || /remove|delete/.test(a);
      });
      if (!btns.length) break;
      for (const b of btns) { clicked.push((b.textContent || b.getAttribute('aria-label') || '').trim().slice(0, 30)); b.click(); await sleep(600); }
      await sleep(800);
    }
    return { clicked };
  });
  await page.waitForTimeout(1500);
  res['cart-cleanup'] = {
    ...cleanup,
    after: await page.evaluate(() => ({ richCartLeft: document.querySelectorAll('.rich-cart').length, cartEmptyText: /cart is empty|your cart is empty|no items/i.test(document.body.innerText), bodySnippet: document.body.innerText.slice(0, 200) })),
    pageErrors: errs,
  };
  await page.screenshot({ path: OUT + 'y3-after-cart-cleaned-390.png' });
  fs.writeFileSync(OUT + 'y3-cart-rail.json', JSON.stringify(res, null, 2));
  await ctx.close();
  await browser.close();
  console.log('DONE cart-rail');
})().catch((e) => { console.error(e); fs.writeFileSync(OUT + 'y3-cart-rail.json', JSON.stringify(res, null, 2)); process.exit(1); });
