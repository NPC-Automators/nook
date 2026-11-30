/* L25 R2 390px spot-check: the 4 regression P2s at 390px (EN).
   Coupon created via real API, deleted via the UI confirm. No backend changes. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const fs = require('fs');
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const BASE = 'http://127.0.0.1:3000';
const API = 'http://127.0.0.1:3001/api/v1';
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 25, worker: 'R2-390', pass: [], fail: [], checks: {}, errors: [] };
function log(k, d) { out.checks[k] = d; console.log(k, JSON.stringify(d)); }
function ok(n) { out.pass.push(n); console.log('PASS', n); }
function bad(n, d) { out.fail.push({ name: n, detail: d }); console.log('FAIL', n, JSON.stringify(d)); }
async function api(path, method, body, token) {
  const res = await fetch(API + path, { method: method || 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 200) }; }
  return { status: res.status, json: j };
}
(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const login = await api('/auth/login', 'POST', { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const TOK = login.json.data?.token || login.json.token;
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', 'en'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, TOK);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => out.errors.push('pageerror: ' + String(e).slice(0, 160)));
  const FSEL = 'dialog[open] form[data-form="seller-product"]';

  // (a) coupon delete modal @390
  const code = 'L25R2390';
  const cr = await api('/seller/coupons', 'POST', { code, kind: 'percent', percent: 10, off: 0, min_spend: 0, scope: 'store', max_discount: 0 }, TOK);
  log('coupon-390-created', { status: cr.status });
  await page.goto(BASE + '/commerce.html?view=seller&tab=promotions', { waitUntil: 'domcontentloaded' });
  await sleep(3500);
  await page.evaluate((cd) => {
    const row = [...document.querySelectorAll('#suite-main table tr')].find((r) => r.innerText.includes(cd));
    [...(row?.querySelectorAll('button') ?? [])].find((x) => /delete/i.test(x.innerText || ''))?.click();
  }, code);
  await sleep(1800);
  const modal390 = await page.evaluate(() => {
    const d = document.querySelector('dialog[open]');
    return d ? { title: (d.querySelector('h2')?.innerText ?? '').trim(), hasConfirm: [...d.querySelectorAll('button')].some((b) => /delete coupon/i.test(b.innerText || '')) } : null;
  });
  const still = JSON.stringify((await api('/seller/coupons', 'GET', null, TOK)).json).includes(code);
  log('coupon-390-modal', { modal390, stillThere: still });
  if (modal390 && /delete coupon/i.test(modal390.title || '') && modal390.hasConfirm && still) ok('coupon-delete-390'); else bad('coupon-delete-390', { modal390, still });
  await page.screenshot({ path: OUT + 'l25r2-coupon-confirm-390.png' });
  await page.evaluate(() => { const d = document.querySelector('dialog[open]'); [...d.querySelectorAll('button')].find((x) => /delete coupon/i.test(x.innerText || ''))?.click(); });
  await sleep(3000);
  const gone = !JSON.stringify((await api('/seller/coupons', 'GET', null, TOK)).json).includes(code);
  log('coupon-390-confirmed', { gone });
  if (gone) ok('coupon-delete-confirm-390'); else bad('coupon-delete-confirm-390', { gone });

  // (b) big image @390
  await page.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' });
  await sleep(3500);
  await page.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
  await sleep(1500);
  await page.setInputFiles(FSEL + ' input[name="photoFile"]', '/tmp/l25r2-big.png');
  await sleep(900);
  const img390 = await page.evaluate((FSEL) => {
    const f = document.querySelector(FSEL);
    const err = f?.querySelector('[data-photo-error]');
    return { errText: err ? err.textContent.trim() : null, errHidden: err ? err.hidden : null, filesLen: f?.querySelector('input[name="photoFile"]')?.files.length ?? null };
  }, FSEL);
  log('big-image-390', img390);
  if (img390.errText && /too large/i.test(img390.errText) && img390.errHidden === false) ok('big-image-390'); else bad('big-image-390', img390);
  await page.keyboard.press('Escape');
  await sleep(500);

  // (c) verification @390
  await page.goto(BASE + '/commerce.html?view=seller&tab=verification', { waitUntil: 'domcontentloaded' });
  await sleep(4000);
  const ver390 = await page.evaluate(() => {
    const body = document.querySelector('#suite-main')?.innerText ?? '';
    return { fullUuid: /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.test(body), shortSample: (body.match(/[0-9a-f]{8}…\.[a-z0-9]+/i) || [null])[0] };
  });
  log('verification-390', ver390);
  if (!ver390.fullUuid && ver390.shortSample) ok('verification-390'); else bad('verification-390', ver390);

  // (d) dept default @390
  await page.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' });
  await sleep(3500);
  await page.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
  await sleep(1500);
  const dept390 = await page.evaluate((FSEL) => {
    const f = document.querySelector(FSEL);
    const cat = f?.querySelector('select[name="category"]');
    const sub = f?.querySelector('select[name="subcategory"]');
    return { catValue: cat ? cat.value : null, firstOption: cat ? cat.options[0]?.textContent.trim() : null, subText: sub ? sub.innerText.trim() : null };
  }, FSEL);
  log('dept-390', dept390);
  if (dept390.catValue === '' && /choose a department/i.test(dept390.firstOption || '')) ok('dept-390'); else bad('dept-390', dept390);

  fs.writeFileSync(OUT + 'l25r2-verify-390.json', JSON.stringify(out, null, 2));
  console.log('L25R2-390 pass:', out.pass.length, 'fail:', JSON.stringify(out.fail), 'errors:', JSON.stringify(out.errors));
  await browser.close();
})().catch((e) => { console.error('FATAL', e); try { fs.writeFileSync(OUT + 'l25r2-verify-390.json', JSON.stringify(out, null, 2)); } catch {} process.exit(1); });
