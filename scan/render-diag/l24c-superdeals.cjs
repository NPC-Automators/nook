/* L24-C follow-up: verify A2's SuperDeals 0-cards finding on /commerce.html?view=superdeals. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const EXE = '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome';
(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });
  for (const w of [1280, 390]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
    const p = await ctx.newPage();
    const errs = []; p.on('pageerror', e => errs.push(String(e).slice(0, 120)));
    await p.goto('http://localhost:3000/', { waitUntil: 'domcontentloaded' });
    await p.evaluate(() => localStorage.setItem('nook-bf-modal', '1'));
    await p.goto('http://localhost:3000/commerce.html?view=superdeals', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(5000);
    const r = await p.evaluate(() => ({ h1: document.querySelector('h1')?.textContent, rich: document.querySelectorAll('.rich-card').length, cards: document.querySelectorAll('.product-card').length, txt: (document.querySelector('#suite-main')?.innerText || '').slice(0, 300).replace(/\n/g, ' | '), sw: document.documentElement.scrollWidth }));
    console.log(w, JSON.stringify({ ...r, errs }));
    await ctx.close();
  }
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const p = await ctx.newPage();
  await p.goto('http://localhost:3000/', { waitUntil: 'domcontentloaded' });
  await p.evaluate(() => localStorage.setItem('nook-bf-modal', '1'));
  await p.goto('http://localhost:3000/?department=deals#catalogue', { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(5000);
  console.log('control-deals', await p.evaluate(() => ({ rich: document.querySelectorAll('.rich-card').length, cards: document.querySelectorAll('.product-card').length })));
  await browser.close();
})();
