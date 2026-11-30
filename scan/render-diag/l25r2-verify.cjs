/* L25 R2 reconciliation verify: headline round-trip (VERIFY FIRST), reply-time BN,
   + regression re-verify of the 4 carry-over P2s effort 1 claims fixed.
   Real Chromium only (headless_shell-1148), local :3000. Demo seller only.
   Test coupon/product created via UI/API and deleted via real API/UI. No backend
   changes, no push. Headline restored to its prior value at the end. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const fs = require('fs');
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const BASE = 'http://127.0.0.1:3000';
const API = 'http://127.0.0.1:3001/api/v1';
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 25, worker: 'R2', pass: [], fail: [], checks: {}, errors: [] };
function log(k, d) { out.checks[k] = d; console.log(k, JSON.stringify(d)); }
function ok(n) { out.pass.push(n); console.log('PASS', n); }
function bad(n, d) { out.fail.push({ name: n, detail: d }); console.log('FAIL', n, JSON.stringify(d)); }
async function api(path, method, body, token) {
  const res = await fetch(API + path, { method: method || 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 200) }; }
  return { status: res.status, json: j };
}
const setInput = (el, v) => {
  const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  d.set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true }));
};
(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const login = await api('/auth/login', 'POST', { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const TOK = login.json.data?.token || login.json.token;
  log('demo-login', { status: login.status, hasToken: !!TOK });
  async function sellerCtx(w, lang) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
    await ctx.addInitScript(({ t, l }) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', l); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, { t: TOK, l: lang });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => out.errors.push('pageerror: ' + String(e).slice(0, 160)));
    return { ctx, page };
  }
  const toastOf = (page) => page.evaluate(() => document.querySelector('#suite-toast')?.innerText?.slice(0, 200) ?? '');
  const headlineState = (page) => page.evaluate(() => {
    const i = document.querySelector('#suite-main input[name="headline"]');
    let extras = null; try { extras = JSON.parse(localStorage.getItem('nook-market-seller-store') || 'null'); } catch {}
    return { inputValue: i ? i.value : null, extrasHeadline: extras ? (extras.headline ?? null) : null, extrasKeys: extras ? Object.keys(extras) : null };
  });
  const saveProfile = (page) => page.evaluate(() => {
    const b = [...document.querySelectorAll('#suite-main button')].find((x) => /save store profile/i.test(x.innerText || ''));
    if (b) { b.click(); return true; } return false;
  });

  // ---------- 1. HEADLINE round-trip, EN @1280 ----------
  {
    const { ctx, page } = await sellerCtx(1280, 'en');
    await page.goto(BASE + '/commerce.html?view=seller&tab=store-profile', { waitUntil: 'domcontentloaded' });
    await sleep(3500);
    const before = await headlineState(page);
    log('headline-before', before);
    const prior = before.inputValue ?? '';
    const setOk = await page.evaluate(() => {
      const i = document.querySelector('#suite-main input[name="headline"]');
      if (!i) return false;
      const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      d.set.call(i, 'L25R2 Test Headline'); i.dispatchEvent(new Event('input', { bubbles: true })); return true;
    });
    const clicked = await saveProfile(page);
    await sleep(1200);
    const after1s = await headlineState(page);
    const toast1 = await toastOf(page);
    await sleep(2500);
    const after3s = await headlineState(page);
    const toast3 = await toastOf(page);
    log('headline-after-save', { setOk, clicked, after1s, toast1, after3s, toast3 });
    // reload (fresh render from extras)
    await page.reload({ waitUntil: 'domcontentloaded' });
    await sleep(3500);
    const afterReload = await headlineState(page);
    log('headline-after-reload', afterReload);
    // navigate away and back (repaint via navigation)
    await page.goto(BASE + '/commerce.html?view=seller&tab=overview', { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    await page.goto(BASE + '/commerce.html?view=seller&tab=store-profile', { waitUntil: 'domcontentloaded' });
    await sleep(3500);
    const afterNav = await headlineState(page);
    log('headline-after-nav-away-back', afterNav);
    await page.screenshot({ path: OUT + 'l25r2-headline-1280.png' });
    const holds = after1s.inputValue === 'L25R2 Test Headline' && after3s.inputValue === 'L25R2 Test Headline'
      && afterReload.inputValue === 'L25R2 Test Headline' && afterNav.inputValue === 'L25R2 Test Headline'
      && after3s.extrasHeadline === 'L25R2 Test Headline';
    if (holds) ok('headline-round-trip-holds'); else bad('headline-round-trip-holds', { after1s, after3s, afterReload, afterNav });
    // restore prior value
    await page.evaluate((prior) => {
      const i = document.querySelector('#suite-main input[name="headline"]');
      if (!i) return;
      const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      d.set.call(i, prior); i.dispatchEvent(new Event('input', { bubbles: true }));
    }, prior);
    await saveProfile(page);
    await sleep(2000);
    const restored = await headlineState(page);
    log('headline-restored', { prior, restored });
    if (restored.inputValue === prior) ok('headline-restored'); else bad('headline-restored', { prior, restored });
    await ctx.close();
  }

  // ---------- 2. REPLY-TIME options, BN @1280 + @390, EN control ----------
  {
    const { ctx, page } = await sellerCtx(1280, 'bn');
    await page.goto(BASE + '/commerce.html?view=seller&tab=store-profile', { waitUntil: 'domcontentloaded' });
    await sleep(3500);
    const bn1280 = await page.evaluate(() => {
      const s = document.querySelector('#suite-main select[name="reply"]');
      return s ? [...s.options].map((o) => ({ value: o.value, text: o.textContent.trim(), selected: o.selected })) : null;
    });
    log('reply-time-bn-1280', bn1280);
    await page.screenshot({ path: OUT + 'l25r2-reply-bn-1280.png' });
    const wantBn = ['১ ঘণ্টার মধ্যে', '৬ ঘণ্টার মধ্যে', '১২ ঘণ্টার মধ্যে', '২৪ ঘণ্টার মধ্যে'];
    const bnOk = Array.isArray(bn1280) && bn1280.map((o) => o.text).join('|') === wantBn.join('|')
      && bn1280.every((o) => o.value.startsWith('Within'));
    if (bnOk) ok('reply-time-bn-1280'); else bad('reply-time-bn-1280', bn1280);
    await ctx.close();
    const c390 = await sellerCtx(390, 'bn');
    await c390.page.goto(BASE + '/commerce.html?view=seller&tab=store-profile', { waitUntil: 'domcontentloaded' });
    await sleep(3500);
    const bn390 = await c390.page.evaluate(() => {
      const s = document.querySelector('#suite-main select[name="reply"]');
      return s ? [...s.options].map((o) => o.textContent.trim()) : null;
    });
    log('reply-time-bn-390', bn390);
    if (Array.isArray(bn390) && bn390.join('|') === wantBn.join('|')) ok('reply-time-bn-390'); else bad('reply-time-bn-390', bn390);
    await c390.ctx.close();
    const cEn = await sellerCtx(1280, 'en');
    await cEn.page.goto(BASE + '/commerce.html?view=seller&tab=store-profile', { waitUntil: 'domcontentloaded' });
    await sleep(3500);
    const en = await cEn.page.evaluate(() => {
      const s = document.querySelector('#suite-main select[name="reply"]');
      return s ? [...s.options].map((o) => o.textContent.trim()) : null;
    });
    log('reply-time-en-1280', en);
    if (Array.isArray(en) && en.join('|') === 'Within 1 hour|Within 6 hours|Within 12 hours|Within 24 hours') ok('reply-time-en-unchanged'); else bad('reply-time-en-unchanged', en);
    await cEn.ctx.close();
  }

  // ---------- 3a. COUPON Delete confirm ----------
  {
    const { ctx, page } = await sellerCtx(1280, 'en');
    const dialogs = [];
    page.on('dialog', async (d) => { dialogs.push(d.type() + ': ' + d.message().slice(0, 120)); await d.dismiss(); });
    await page.goto(BASE + '/commerce.html?view=seller&tab=promotions', { waitUntil: 'domcontentloaded' });
    await sleep(3500);
    const code = 'L25R2DEL';
    // create via UI
    const createdUi = await page.evaluate(() => {
      const b = [...document.querySelectorAll('#suite-main button')].find((x) => /create coupon/i.test(x.innerText || ''));
      if (b) { b.click(); return true; } return false;
    });
    await sleep(1200);
    let createdOk = false;
    if (createdUi) {
      const f = async (n, v) => { const el = await page.$(`dialog[open] [name="${n}"]`); if (el) { await el.fill(v); return true; } return false; };
      await f('code', code);
      await f('percent', '10');
      await page.evaluate(() => { const b = [...document.querySelectorAll('dialog[open] button')].find((x) => /save coupon/i.test(x.innerText || '')); b?.click(); });
      await sleep(3000);
      const list = await api('/seller/coupons', 'GET', null, TOK);
      createdOk = JSON.stringify(list.json).includes(code);
    }
    if (!createdOk) {
      const r = await api('/seller/coupons', 'POST', { code, kind: 'percent', percent: 10, off: 0, min_spend: 0, scope: 'store', max_discount: 0 }, TOK);
      log('coupon-create-api-fallback', { status: r.status });
      createdOk = r.status === 201 || r.status === 200;
      await page.reload({ waitUntil: 'domcontentloaded' }); await sleep(3500);
    }
    log('coupon-created', { createdUi, createdOk, code });
    const del = await page.evaluate((cd) => {
      const rows = [...document.querySelectorAll('#suite-main table tr')];
      const row = rows.find((r) => r.innerText.includes(cd));
      if (!row) return { found: false };
      const b = [...row.querySelectorAll('button')].find((x) => /delete/i.test(x.innerText || ''));
      if (!b) return { found: true, btn: false };
      b.click(); return { found: true, btn: true };
    }, code);
    await sleep(1800);
    const modalAfter = await page.evaluate(() => {
      const d = document.querySelector('dialog[open]');
      return d ? { title: (d.querySelector('h2')?.innerText ?? '').trim(), text: d.innerText.slice(0, 300), buttons: [...d.querySelectorAll('button')].map((b) => b.innerText.trim().slice(0, 30)) } : null;
    });
    const listAfter = await api('/seller/coupons', 'GET', null, TOK);
    const stillThere = JSON.stringify(listAfter.json).includes(code);
    log('coupon-delete-click', { ...del, nativeDialogs: dialogs, modalAfter, stillThere });
    await page.screenshot({ path: OUT + 'l25r2-coupon-confirm-1280.png' });
    if (del.btn && modalAfter && /delete coupon/i.test(modalAfter.title || '') && stillThere && dialogs.length === 0) ok('coupon-delete-confirms-first'); else bad('coupon-delete-confirms-first', { del, modalAfter, stillThere, dialogs });
    // cancel path: close modal, coupon must survive
    await page.evaluate(() => { document.querySelector('dialog[open] .icon-button')?.click(); });
    await sleep(800);
    if (await page.evaluate(() => !!document.querySelector('dialog[open]'))) await page.keyboard.press('Escape');
    await sleep(800);
    const listCancel = await api('/seller/coupons', 'GET', null, TOK);
    const survivesCancel = JSON.stringify(listCancel.json).includes(code);
    log('coupon-delete-cancel-path', { survivesCancel, dialogStillOpen: await page.evaluate(() => !!document.querySelector('dialog[open]')) });
    if (survivesCancel) ok('coupon-delete-cancel-keeps-coupon'); else bad('coupon-delete-cancel-keeps-coupon', { survivesCancel });
    // confirm path: delete again, confirm in modal
    await page.evaluate((cd) => {
      const row = [...document.querySelectorAll('#suite-main table tr')].find((r) => r.innerText.includes(cd));
      [...(row?.querySelectorAll('button') ?? [])].find((x) => /delete/i.test(x.innerText || ''))?.click();
    }, code);
    await sleep(1500);
    const confirmed = await page.evaluate(() => {
      const d = document.querySelector('dialog[open]');
      const b = d ? [...d.querySelectorAll('button')].find((x) => /delete coupon/i.test(x.innerText || '')) : null;
      if (b) { b.click(); return true; } return false;
    });
    await sleep(3000);
    const listGone = await api('/seller/coupons', 'GET', null, TOK);
    const gone = !JSON.stringify(listGone.json).includes(code);
    const toastC = await toastOf(page);
    log('coupon-delete-confirm-path', { confirmed, gone, toast: toastC });
    if (confirmed && gone) ok('coupon-delete-confirm-deletes'); else bad('coupon-delete-confirm-deletes', { confirmed, gone, toast: toastC });
    // safety cleanup via API if still present
    if (!gone) {
      const all = await api('/seller/coupons', 'GET', null, TOK);
      const row = (all.json.data ?? all.json ?? []).find?.((c) => (c.code ?? c.f0) === code);
      if (row?.id) { const d = await api('/seller/coupons/' + encodeURIComponent(row.id), 'DELETE', null, TOK); log('coupon-cleanup-api', { status: d.status }); }
    }
    await ctx.close();
  }

  // ---------- 3b. >5MB image at selection ----------
  {
    const { ctx, page } = await sellerCtx(1280, 'en');
    await page.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' });
    await sleep(3500);
    await page.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
    await sleep(1500);
    const FSEL = 'dialog[open] form[data-form="seller-product"]';
    await page.setInputFiles(FSEL + ' input[name="photoFile"]', '/tmp/l25r2-big.png');
    await sleep(900);
    const img = await page.evaluate((FSEL) => {
      const f = document.querySelector(FSEL);
      const err = f?.querySelector('[data-photo-error]');
      const inp = f?.querySelector('input[name="photoFile"]');
      return { errText: err ? err.textContent.trim() : null, errHidden: err ? err.hidden : null, errVisible: err ? (err.offsetParent !== null || !err.hidden) : null, filesLen: inp ? inp.files.length : null };
    }, FSEL);
    log('big-image-at-selection', img);
    await page.screenshot({ path: OUT + 'l25r2-bigimage-1280.png' });
    if (img.errText && /too large/i.test(img.errText) && img.errHidden === false && img.filesLen === 0) ok('big-image-inline-error'); else bad('big-image-inline-error', img);
    // fill + save; toast must have no raw API prefix
    await page.evaluate((FSEL) => {
      const f = document.querySelector(FSEL);
      const set = (el, v) => { if (!el) return; const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value'); d.set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
      set(f.querySelector('input[name="name"]'), 'L25R2 Big Image Probe');
      set(f.querySelector('input[name="price"]'), '777');
      const cat = f.querySelector('select[name="category"]');
      if (cat) { cat.value = 'men'; cat.dispatchEvent(new Event('change', { bubbles: true })); }
    }, FSEL);
    await sleep(600);
    await page.evaluate((FSEL) => { document.querySelector(FSEL)?.querySelector('button.solid')?.click(); }, FSEL);
    await sleep(3000);
    const toastB = await toastOf(page);
    const pr = await api('/seller/products?per_page=50', 'GET', null, TOK);
    const items = pr.json.items || pr.json.data?.items || pr.json.data || [];
    const mine = Array.isArray(items) ? items.find((x) => (x.name || '') === 'L25R2 Big Image Probe') : null;
    log('big-image-after-save', { toast: toastB, created: !!mine, id: mine?.id, dialogStillOpen: await page.evaluate(() => !!document.querySelector('dialog[open]')) });
    if (!/bad request/i.test(toastB)) ok('big-image-toast-no-raw-prefix'); else bad('big-image-toast-no-raw-prefix', { toast: toastB });
    if (mine) { const d = await api('/seller/products/' + mine.id, 'DELETE', null, TOK); log('big-image-product-cleanup', { status: d.status }); }
    await ctx.close();
  }

  // ---------- 3c. Verification docs: no full UUID filenames ----------
  {
    const { ctx, page } = await sellerCtx(1280, 'en');
    await page.goto(BASE + '/commerce.html?view=seller&tab=verification', { waitUntil: 'domcontentloaded' });
    await sleep(4000);
    const ver = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('#suite-main table tr')].map((r) => [...r.querySelectorAll('td')].map((c) => c.innerText.trim()));
      const body = document.querySelector('#suite-main')?.innerText ?? '';
      const fullUuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.test(body);
      return { rows, fullUuidPresent: fullUuid };
    });
    log('verification-docs', ver);
    await page.screenshot({ path: OUT + 'l25r2-verification-1280.png' });
    if (!ver.fullUuidPresent && ver.rows.length > 0) ok('verification-no-full-uuid'); else bad('verification-no-full-uuid', ver);
    await ctx.close();
  }

  // ---------- 3d. Department explicit choice ----------
  {
    const { ctx, page } = await sellerCtx(1280, 'en');
    await page.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' });
    await sleep(3500);
    await page.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
    await sleep(1500);
    const FSEL = 'dialog[open] form[data-form="seller-product"]';
    const dept = await page.evaluate((FSEL) => {
      const f = document.querySelector(FSEL);
      const cat = f?.querySelector('select[name="category"]');
      const sub = f?.querySelector('select[name="subcategory"]');
      return { catValue: cat ? cat.value : null, catSelectedIndex: cat ? cat.selectedIndex : null, firstOption: cat ? cat.options[0]?.textContent.trim() : null, subText: sub ? sub.innerText.trim() : null };
    }, FSEL);
    log('dept-default', dept);
    if (dept.catValue === '' && /choose a department/i.test(dept.firstOption || '') && /choose a department first/i.test(dept.subText || '')) ok('dept-explicit-empty-choice'); else bad('dept-explicit-empty-choice', dept);
    await page.evaluate((FSEL) => {
      const f = document.querySelector(FSEL);
      const set = (el, v) => { if (!el) return; const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value'); d.set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
      set(f.querySelector('input[name="name"]'), 'L25R2 NoDept Probe');
      set(f.querySelector('input[name="price"]'), '555');
    }, FSEL);
    await page.evaluate((FSEL) => { document.querySelector(FSEL)?.querySelector('button.solid')?.click(); }, FSEL);
    await sleep(2500);
    const blocked = await page.evaluate(() => ({ notify: document.querySelector('#suite-toast')?.innerText?.slice(0, 200) ?? '', dialogOpen: !!document.querySelector('dialog[open]') }));
    const pr = await api('/seller/products?per_page=50', 'GET', null, TOK);
    const items = pr.json.items || pr.json.data?.items || pr.json.data || [];
    const created = Array.isArray(items) && items.some((x) => (x.name || '') === 'L25R2 NoDept Probe');
    log('dept-save-blocked', { ...blocked, created });
    if (/Choose a department/.test(blocked.notify) && blocked.dialogOpen && !created) ok('dept-save-blocked-no-product'); else bad('dept-save-blocked-no-product', { ...blocked, created });
    await page.keyboard.press('Escape');
    await ctx.close();
  }

  // ---------- 7. 390px headline spot (EN) ----------
  {
    const { ctx, page } = await sellerCtx(390, 'en');
    await page.goto(BASE + '/commerce.html?view=seller&tab=store-profile', { waitUntil: 'domcontentloaded' });
    await sleep(3500);
    const before = await headlineState(page);
    await page.evaluate(() => {
      const i = document.querySelector('#suite-main input[name="headline"]');
      const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      d.set.call(i, 'L25R2 390 Headline'); i.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await saveProfile(page);
    await sleep(2500);
    const after = await headlineState(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await sleep(3500);
    const afterReload = await headlineState(page);
    log('headline-390', { before, after, afterReload });
    if (after.inputValue === 'L25R2 390 Headline' && afterReload.inputValue === 'L25R2 390 Headline') ok('headline-390-holds'); else bad('headline-390-holds', { after, afterReload });
    const prior = before.inputValue ?? '';
    await page.evaluate((prior) => {
      const i = document.querySelector('#suite-main input[name="headline"]');
      const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      d.set.call(i, prior); i.dispatchEvent(new Event('input', { bubbles: true }));
    }, prior);
    await saveProfile(page);
    await sleep(2000);
    const restored = await headlineState(page);
    log('headline-390-restored', { prior, restored });
    await ctx.close();
  }

  fs.writeFileSync(OUT + 'l25r2-verify.json', JSON.stringify(out, null, 2));
  console.log('L25R2 pass:', out.pass.length, 'fail:', JSON.stringify(out.fail), 'errors:', JSON.stringify(out.errors));
  await browser.close();
})().catch((e) => { console.error('FATAL', e); try { fs.writeFileSync(OUT + 'l25r2-verify.json', JSON.stringify(out, null, 2)); } catch {} process.exit(1); });
