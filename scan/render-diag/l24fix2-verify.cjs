/* L24 F2 post-fix verify: adminq + q >= 44px @1280/@390 EN+BN; regression:
   selects, Add product, row buttons still 44; sel checkboxes untouched;
   inventory/orders q inputs also >= 44; 0 page errors. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const fs = require('fs');
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const OUT = '/home/hatch/workspace/nook/scan/render-diag/l24fix2-verify.json';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const measure = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return { h: Math.round(r.height), w: Math.round(r.width), minH: cs.minHeight }; };
(async () => {
  const out = { errors: [], results: {}, pass: null };
  const demo = await fetch(API + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' }) });
  const dj = await demo.json();
  const tok = dj.data?.token;
  out.demoLogin = demo.status;
  if (!tok) { fs.writeFileSync(OUT, JSON.stringify(out, null, 2)); throw new Error('demo login failed'); }
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  let allPass = true;
  for (const lang of ['en', 'bn']) {
    for (const width of [1280, 390]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 } });
      await ctx.addInitScript((a) => { try { localStorage.setItem('nook-token', a.t); localStorage.setItem('nook-market-store-language', a.l); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, { t: tok, l: lang });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => out.errors.push(lang + '/' + width + ' pageerror:' + String(e).slice(0, 200)));
      // products tab
      await page.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' });
      await sleep(3500);
      const prod = await page.evaluate((measureFn) => {
        const m = eval('(' + measureFn + ')');
        const rowBtn = document.querySelector('.seller-content .commerce-table button, .seller-content table button');
        const selBox = document.querySelector('.seller-content input[name="sel"]');
        return {
          adminq: m(document.querySelector('input[name="adminq"]')),
          q: m(document.querySelector('.seller-filters input[name="q"]')),
          catSelect: m(document.querySelector('.seller-filters select[name="cat"]')),
          statusSelect: m(document.querySelector('.seller-filters select[name="status"]')),
          sortSelect: m(document.querySelector('.seller-filters select[name="sort"]')),
          addProduct: m(document.querySelector('[data-do="seller-product-edit"]')),
          applyBtn: m(document.querySelector('.seller-filters button[type="submit"]')),
          rowBtn: m(rowBtn),
          selCheckbox: selBox ? { w: Math.round(selBox.getBoundingClientRect().width), h: Math.round(selBox.getBoundingClientRect().height), minH: getComputedStyle(selBox).minHeight } : null,
        };
      }, measure.toString());
      // inventory + orders tabs (other seller-filters search inputs)
      await page.goto(BASE + '/commerce.html?view=seller&tab=inventory', { waitUntil: 'domcontentloaded' });
      await sleep(3000);
      const inv = await page.evaluate((measureFn) => { const m = eval('(' + measureFn + ')'); return { q: m(document.querySelector('.seller-filters input[name="q"]')), filterSelect: m(document.querySelector('.seller-filters select[name="filter"]')) }; }, measure.toString());
      await page.goto(BASE + '/commerce.html?view=seller&tab=orders', { waitUntil: 'domcontentloaded' });
      await sleep(3000);
      const ord = await page.evaluate((measureFn) => { const m = eval('(' + measureFn + ')'); return { q: m(document.querySelector('.seller-filters input[name="q"]')), statusSelect: m(document.querySelector('.seller-filters select[name="status"]')), fromDate: m(document.querySelector('.seller-filters input[name="from"]')), toDate: m(document.querySelector('.seller-filters input[name="to"]')) }; }, measure.toString());
      const res = { products: prod, inventory: inv, orders: ord };
      out.results[lang + '-' + width] = res;
      const check = (label, v, min) => { const ok = v && v.h >= min; if (!ok) allPass = false; console.log(ok ? 'PASS' : 'FAIL', lang, width, label, JSON.stringify(v)); };
      check('adminq>=44', prod.adminq, 44);
      check('q>=44', prod.q, 44);
      check('catSelect>=44', prod.catSelect, 44);
      check('statusSelect>=44', prod.statusSelect, 44);
      check('addProduct>=44', prod.addProduct, 44);
      check('applyBtn>=44', prod.applyBtn, 44);
      check('rowBtn>=44', prod.rowBtn, 44);
      check('inv-q>=44', inv.q, 44);
      check('ord-q>=44', ord.q, 44);
      check('ord-from>=44', ord.fromDate, 44);
      console.log(lang, width, 'selCheckbox (must stay 13w, NOT 44h):', JSON.stringify(prod.selCheckbox));
      if (prod.selCheckbox && prod.selCheckbox.h >= 44) { console.log('NOTE sel checkbox height changed:', prod.selCheckbox); }
      if (lang === 'en' && width === 1280) {
        await page.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' });
        await sleep(3000);
        await page.screenshot({ path: '/home/hatch/workspace/nook/scan/render-diag/l24fix2-products-1280.png' });
      }
      await ctx.close();
    }
  }
  out.pass = allPass && out.errors.length === 0;
  await browser.close();
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log('OVERALL', out.pass ? 'PASS' : 'FAIL', 'errors:', out.errors.length, 'wrote', OUT);
})();
