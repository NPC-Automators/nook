// L24 F3 EN regression spot-check: a few seller tabs + register step 1 +
// wizard basic panel in EN @1280 — English copy intact, no Bengali leakage.
const { chromium } = require('/home/hatch/workspace/nook/scan/render-diag/l22c-tools/node_modules/playwright-core');
const fs = require('fs');
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const out = { errors: [], surfaces: {} };
  const demo = await fetch(API + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' }) }).then((r) => r.json());
  const tok = demo.data?.token;
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', 'en'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, tok);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => out.errors.push('en pageerror:' + String(e).slice(0, 200)));
  const snap = async (key, sel) => {
    const d = await page.evaluate((s) => {
      const sc = document.querySelector(s) || document.body;
      const txt = sc.innerText;
      return { h1: (document.querySelector('.seller-content h1, h1')?.innerText ?? '').trim(), bnChars: (txt.match(/[\u0980-\u09FF]/g) || []).length, latChars: (txt.match(/[A-Za-z]/g) || []).length, head: txt.slice(0, 400).replace(/\n/g, ' | ') };
    }, sel);
    out.surfaces[key] = d;
  };
  for (const tab of ['overview', 'products', 'verification', 'guides', 'customers', 'ds-centre']) {
    await page.goto(BASE + '/commerce.html?view=seller&tab=' + tab, { waitUntil: 'domcontentloaded' });
    await sleep(2600);
    await snap('en-tab-' + tab, '.seller-content');
  }
  // register step 1 (logged-out context)
  const ctx0 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx0.addInitScript(() => { try { localStorage.setItem('nook-market-store-language', 'en'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} });
  const p0 = await ctx0.newPage();
  await p0.goto(BASE + '/commerce.html?view=seller-register&step=1', { waitUntil: 'domcontentloaded' });
  await sleep(2200);
  const reg = await p0.evaluate(() => { const t = document.body.innerText; return { bnChars: (t.match(/[\u0980-\u09FF]/g) || []).length, head: t.slice(0, 400).replace(/\n/g, ' | ') }; });
  out.surfaces['en-register-step1'] = reg;
  await ctx0.close();
  // wizard basic panel (EN)
  await page.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' });
  await sleep(2800);
  await page.evaluate(() => { const b = document.querySelector('[data-do="seller-product-edit"]'); if (b) b.click(); });
  await sleep(1500);
  await page.evaluate(() => { const b = document.querySelector('[data-ptab-btn="basic"]'); if (b) b.click(); });
  await sleep(600);
  const wiz = await page.evaluate(() => {
    const dlg = document.querySelector('dialog[open]');
    if (!dlg) return null;
    const t = dlg.innerText;
    return { bnChars: (t.match(/[\u0980-\u09FF]/g) || []).length, title: (dlg.querySelector('h2,h3')?.innerText ?? '').trim(), head: t.slice(0, 500).replace(/\n/g, ' | ') };
  });
  out.surfaces['en-wizard-basic'] = wiz;
  fs.writeFileSync(OUT + 'l24fix3-en.json', JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
