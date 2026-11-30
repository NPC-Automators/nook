// L22-Y1 item-2 re-verify: buttons fully visible (box inside card,
// no text overflow, no overlap with the round quick-add cart).
const { chromium } = require('/home/hatch/workspace/nook/scan/render-diag/l22c-tools/node_modules/playwright-core');
const fs = require('fs');
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const BASE = 'http://localhost:3000';
const EXE = '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome';
(async () => {
  const res = {};
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });
  async function run(width, lang, touch, hover, tag) {
    const ctx = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: !!touch, isMobile: !!touch });
    await ctx.addInitScript((l) => { try { localStorage.setItem('nook-market-store-language', l); } catch (e) {} }, lang);
    const page = await ctx.newPage();
    const jsErrs = [];
    page.on('pageerror', (e) => jsErrs.push(String(e)));
    await page.goto(BASE + '/commerce.html?view=search&q=shoes', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    if (hover) {
      const card = await page.$('.search-grid .rich-card');
      if (card) { await card.hover({ position: { x: 20, y: 20 } }).catch(() => {}); }
      await page.waitForTimeout(600);
    }
    const m = await page.evaluate(() => {
      const vw = window.innerWidth;
      const cards = [...document.querySelectorAll('.search-grid .rich-card')];
      const inter = (a, b) => a && b && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
      const r = (el) => { const x = el.getBoundingClientRect(); return { l: x.left, r: x.right, t: x.top, b: x.bottom, w: x.width }; };
      let overViewport = 0, outsideCard = 0, textOverflow = 0, cartOverlap = 0, overlayUnderCart = 0;
      const samples = [];
      for (const card of cards) {
        const cr = r(card);
        const cart = card.querySelector('.rich-cart');
        const cartR = cart ? r(cart) : null;
        const hov = card.querySelector('.card-hover');
        if (hov && cartR && inter(r(hov), cartR)) overlayUnderCart++;
        for (const b of card.querySelectorAll('.preview-btn, .similar-btn')) {
          const br = r(b);
          if (br.r > vw + 0.5 || br.l < -0.5) overViewport++;
          if (br.l < cr.l - 0.5 || br.r > cr.r + 0.5) outsideCard++;
          if (b.scrollWidth > b.clientWidth + 1 || b.scrollHeight > b.clientHeight + 1) {
            textOverflow++;
            if (samples.length < 3) samples.push({ label: b.textContent.trim(), sw: b.scrollWidth, cw: b.clientWidth, sh: b.scrollHeight, ch: b.clientHeight });
          }
          if (cartR && inter(br, cartR)) cartOverlap++;
        }
      }
      const grid = document.querySelector('.search-grid');
      const hov0 = document.querySelector('.search-grid .card-hover');
      return { vw, cards: cards.length, cols: grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 0,
        overViewport, outsideCard, textOverflow, cartOverlap, overlayUnderCart, samples,
        overlayOpacity: hov0 ? getComputedStyle(hov0).opacity : null,
        labels: [...document.querySelectorAll('.search-grid .preview-btn')].slice(0, 2).map((b) => b.textContent.trim()),
        simLabels: [...document.querySelectorAll('.search-grid .similar-btn')].slice(0, 2).map((b) => b.textContent.trim()) };
    });
    // scroll grid into view for an honest screenshot (esp. touch)
    await page.evaluate(() => { document.querySelector('.search-grid .rich-card')?.scrollIntoView({ block: 'center' }); });
    await page.waitForTimeout(400);
    await page.screenshot({ path: OUT + `y1-search2-${tag}.png` });
    await ctx.close();
    res[tag] = { ...m, jsErrors: jsErrs };
  }
  await run(320, 'en', false, true, '320-en');
  await run(390, 'en', false, true, '390-en');
  await run(390, 'en', true, false, '390-touch-en');
  await run(320, 'bn', false, true, '320-bn');
  await run(390, 'bn', true, false, '390-touch-bn');
  await run(1280, 'en', false, true, '1280-en');
  fs.writeFileSync(OUT + 'y1-verify2.json', JSON.stringify(res, null, 2));
  await browser.close();
  console.log(JSON.stringify(res, null, 2));
})().catch((e) => { console.error(e); process.exit(1); });
