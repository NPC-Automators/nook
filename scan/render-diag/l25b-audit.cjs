/* L25-B seller audit: re-verify Loop 24 seller fixes (search inputs 44px, BN long-form
   38 tabs/wizard/register, auth title BN) + L24-B late findings (coupon Delete confirm,
   >5MB image at-selection, UUID filenames, no-department silent filing, variant stock
   two saves, fee copy, 40h inputs, headline browser-only, dialog close x) + seller flow.
   Real Chromium only. Frontend-only. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const fs = require('fs');
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { findings: [], checks: {}, errors: [] };
function log(k, d) { out.checks[k] = d; console.log(k, JSON.stringify(d)); }
function find(sev, title, detail) { out.findings.push({ sev, title, detail }); console.log('FIND', sev, title, JSON.stringify(detail)); }
async function api(path, method, body, token) {
  const res = await fetch(API + path, { method: method || 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 200) }; }
  return { status: res.status, json: j };
}
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const sLogin = await api('/auth/login', 'POST', { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const sToken = sLogin.json.data?.token || sLogin.json.token;
  log('demo-login', { status: sLogin.status, hasTok: !!sToken });
  if (!sToken) { fs.writeFileSync(OUT + 'l25b-audit.json', JSON.stringify(out, null, 2)); await browser.close(); process.exit(1); }
  const mkCtx = async (w, lang) => {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
    await ctx.addInitScript(([t, l]) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', l); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, [sToken, lang || 'en']);
    return ctx;
  };
  const gotoTab = async (p, tab) => { await p.goto(BASE + '/commerce.html?view=seller&tab=' + tab, { waitUntil: 'domcontentloaded' }); await sleep(3200); };

  // ---- 1. Search inputs 44px EN+BN 1280+390 (products tab)
  for (const [lang, w] of [['en', 1280], ['en', 390], ['bn', 1280], ['bn', 390]]) {
    const ctx = await mkCtx(w, lang);
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push(`inputs-${lang}-${w}: ` + String(e).slice(0, 160)));
    await gotoTab(p, 'products');
    const m = await p.evaluate(() => { const r = {}; for (const n of ['adminq', 'q']) { const el = document.querySelector(`input[name="${n}"]`); if (el) r[n] = Math.round(el.getBoundingClientRect().height); } return r; });
    log(`seller-inputs-${lang}-${w}`, m);
    for (const [n, h] of Object.entries(m)) if (h < 44) find('P2', `seller search input ${n} ${h}h @${w} ${lang}`, { n, h });
    await ctx.close();
  }

  // ---- 2. BN spot: auth dialog title + register step 1 + wizard basic
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(() => { try { localStorage.setItem('nook-market-store-language', 'bn'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} });
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('bn-spot: ' + String(e).slice(0, 160)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' }); await sleep(3000);
    await p.evaluate(() => { const b = document.querySelector('.account-signin, [data-do="account-signin"]') || [...document.querySelectorAll('button')].find((x) => /Sign in/i.test(x.textContent)); b?.click(); });
    await sleep(1200);
    // open dropdown then signin if needed
    const dlgTxt = await p.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.slice(0, 200) : document.querySelector('#suite-main')?.innerText.slice(0, 60) ?? ''; });
    log('auth-dialog-bn', { dlgTxt: dlgTxt.replace(/\n/g, ' | ').slice(0, 200) });
    if (/Sign in to Nook/.test(dlgTxt)) find('P3', 'auth dialog title still English in BN', {});
    await ctx.close();
  } catch (e) { out.errors.push('bn-spot: ' + String(e).slice(0, 200)); }
  try {
    const ctx = await mkCtx(1280, 'bn');
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('bn-reg: ' + String(e).slice(0, 160)));
    await p.goto(BASE + '/commerce.html?view=seller-register', { waitUntil: 'domcontentloaded' }); await sleep(3200);
    const regTxt = await p.evaluate(() => document.querySelector('#suite-main')?.innerText ?? '');
    const enReg = regTxt.split('\n').filter((s) => /^[A-Za-z][A-Za-z0-9 ,&'’.:!?()/-]{7,}$/.test(s.trim())).slice(0, 8);
    log('register-step1-bn', { enLines: enReg });
    if (enReg.length) find('P2', 'seller-register step 1 still English in BN', { enLines: enReg });
    await ctx.close();
  } catch (e) { out.errors.push('bn-reg: ' + String(e).slice(0, 200)); }

  // ---- 3. Coupon Delete confirmation (create via API, click delete in UI)
  try {
    const cc = await api('/seller/coupons', 'POST', { code: 'L25B1', type: 'percent', value: 10, min_spend: 0 }, sToken);
    log('coupon-create', { status: cc.status, body: JSON.stringify(cc.json).slice(0, 200) });
    const ctx = await mkCtx(1280, 'en');
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('coupon: ' + String(e).slice(0, 160)));
    let dialogSeen = null;
    p.on('dialog', async (d) => { dialogSeen = d.type() + ': ' + d.message().slice(0, 120); await d.dismiss(); });
    await gotoTab(p, 'discounts');
    const clicked = await p.evaluate(() => { const row = [...document.querySelectorAll('table.commerce-table tr')].find((r) => r.innerText.includes('L25B1')); const b = row?.querySelector('[data-do="seller-coupon-delete"]'); if (b) { b.click(); return true; } return false; });
    await sleep(1500);
    const after = await api('/seller/coupons', 'GET', null, sToken);
    const list = after.json.items || after.json.data?.items || after.json.data || [];
    const gone = Array.isArray(list) ? !list.some((c) => (c.code || '') === 'L25B1') : null;
    const dlgOpen = await p.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.slice(0, 200) : null; });
    log('coupon-delete', { clicked, dialogSeen, dlgOpen, gone });
    if (clicked && gone && !dialogSeen && !dlgOpen) find('P2', 'coupon Delete has no confirmation (deleted immediately)', { dialogSeen, dlgOpen });
    if (clicked && !gone) { // clean up via API if still present
      const all = Array.isArray(list) ? list.find((c) => (c.code || '') === 'L25B1') : null;
      if (all?.id) await api('/seller/coupons/' + all.id, 'DELETE', null, sToken);
    }
    await ctx.close();
  } catch (e) { out.errors.push('coupon: ' + String(e).slice(0, 200)); }

  // ---- 4. Verification tab: raw UUID filenames?
  try {
    const ctx = await mkCtx(1280, 'en');
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('verify-tab: ' + String(e).slice(0, 160)));
    await gotoTab(p, 'verification');
    const v = await p.evaluate(() => { const t = document.querySelector('.seller-content')?.innerText ?? ''; const uuids = t.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || []; return { uuidCount: uuids.length, sample: uuids.slice(0, 2), snippet: t.slice(0, 400).replace(/\n/g, ' | ') }; });
    log('verification-uuids', v);
    if (v.uuidCount) find('P2', 'raw UUID filenames shown on Verification tab', { count: v.uuidCount, sample: v.sample });
    await shot(p, 'l25b-verification-1280');
    await ctx.close();
  } catch (e) { out.errors.push('verify-tab: ' + String(e).slice(0, 200)); }

  // ---- 5. No-department product via wizard (do not touch department select)
  let testProdId = null;
  try {
    const ctx = await mkCtx(1280, 'en');
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('nodept: ' + String(e).slice(0, 160)));
    await gotoTab(p, 'products');
    await p.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
    await sleep(1500);
    const form = await p.evaluate(() => { const d = document.querySelector('dialog[open] form[data-form="seller-product"]'); return d ? { hasDept: !!d.querySelector('select[name="category"], select[name="department"]'), deptVal: d.querySelector('select[name="category"], select[name="department"]')?.value } : null; });
    log('wizard-form', form);
    const filled = await p.evaluate(() => {
      const d = document.querySelector('dialog[open] form[data-form="seller-product"]');
      if (!d) return null;
      const set = (el, v) => { if (!el) return false; const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const desc = Object.getOwnPropertyDescriptor(proto, 'value'); desc.set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); return true; };
      const name = d.querySelector('input[name="name"]');
      const price = d.querySelector('input[name="price"]');
      set(name, 'L25B NoDept Widget'); set(price, '777');
      return { name: !!name, price: !!price };
    });
    const saved = await p.evaluate(() => { const b = document.querySelector('dialog[open] form[data-form="seller-product"] button.solid'); if (b) { b.click(); return true; } return false; });
    await sleep(2500);
    const pr = await api('/seller/products?per_page=50', 'GET', null, sToken);
    const items = pr.json.items || pr.json.data?.items || pr.json.data || [];
    const mine = Array.isArray(items) ? items.find((x) => (x.name || '') === 'L25B NoDept Widget') : null;
    log('nodept-product', { filled, saved, found: !!mine, category: mine?.category, sub: mine?.sub, id: mine?.id });
    if (mine) { testProdId = mine.id; if ((mine.category || '') !== '' && mine.sub) find('P2', 'new product silently filed under a department without choosing one', { category: mine.category, sub: mine.sub }); }
    await ctx.close();
  } catch (e) { out.errors.push('nodept: ' + String(e).slice(0, 200)); }

  // ---- 6. Variant stock: does the stock field appear in the same edit that adds a variant?
  try {
    const ctx = await mkCtx(1280, 'en');
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('variant: ' + String(e).slice(0, 160)));
    await gotoTab(p, 'products');
    // open edit for the test product (no variants yet)
    const opened = await p.evaluate(() => { const row = [...document.querySelectorAll('table.commerce-table tr, .seller-product')].find((r) => r.innerText.includes('L25B NoDept')); const b = row?.querySelector('[data-do="seller-product-edit"]'); if (b) { b.click(); return true; } return false; });
    await sleep(1500);
    const v = await p.evaluate(() => {
      const d = document.querySelector('dialog[open] form[data-form="seller-product"]');
      if (!d) return null;
      const txt = d.innerText;
      return { hasVariantSection: /variant/i.test(txt), stockInputs: [...d.querySelectorAll('input')].filter((i) => /stock/i.test(i.name || '')).length, snippet: txt.slice(0, 300).replace(/\n/g, ' | ') };
    });
    log('variant-stock-same-edit', { opened, ...v });
    if (opened && v && v.stockInputs === 0) find('P3', 'variant stock field absent in the edit that creates the variant (two saves needed)', { hasVariantSection: v.hasVariantSection });
    await ctx.close();
  } catch (e) { out.errors.push('variant: ' + String(e).slice(0, 200)); }

  // ---- 7. Finances fee copy + 40h inputs census + headline disclosure + close x size
  try {
    const ctx = await mkCtx(1280, 'en');
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('census: ' + String(e).slice(0, 160)));
    await gotoTab(p, 'finances');
    const fee = await p.evaluate(() => { const t = document.querySelector('.seller-content')?.innerText ?? ''; const m = t.match(/5%[^\n]{0,120}/g) || []; return m.slice(0, 3); });
    log('fee-copy', { fee });
    if (fee.some((s) => /5% of the goods total/.test(s) && !/after refund/i.test(s))) find('P3', 'fee copy omits "after refunds"', { fee });
    // overview task rows + products View link
    await gotoTab(p, 'overview');
    const small = await p.evaluate(() => {
      const res = [];
      document.querySelectorAll('.seller-content a, .seller-content button').forEach((el) => { const r = el.getBoundingClientRect(); if (r.height > 0 && r.height < 44 && r.width > 20) res.push({ tag: el.tagName, txt: (el.innerText || '').trim().slice(0, 40), h: Math.round(r.height), w: Math.round(r.width) }); });
      return res.slice(0, 15);
    });
    log('overview-small-targets', { small });
    const taskRows = small.filter((s) => s.h <= 35);
    if (taskRows.length) find('P3', 'overview task rows / small targets <44h desktop', { taskRows: taskRows.slice(0, 6) });
    // store-profile headline disclosure
    await gotoTab(p, 'store-profile');
    const prof = await p.evaluate(() => { const t = document.querySelector('.seller-content')?.innerText ?? ''; return { hasHeadline: /Headline/i.test(t), browserOnlyNote: /browser-only|this browser|not saved|saved in this browser/i.test(t), headlineInNote: /Headline[^.]{0,80}browser/i.test(t), snippet: t.slice(0, 500).replace(/\n/g, ' | ') }; });
    log('store-profile-headline', prof);
    if (prof.hasHeadline && !prof.headlineInNote) find('P3', 'store-profile Headline saves browser-only without saying so', {});
    // dialog close x @1280
    await p.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
    await sleep(1500);
    const cx = await p.evaluate(() => { const d = document.querySelector('dialog[open]'); if (!d) return null; const btns = [...d.querySelectorAll('button')].filter((b) => /×|close/i.test(b.textContent || b.getAttribute('aria-label') || '')); return btns.map((b) => { const r = b.getBoundingClientRect(); return { h: Math.round(r.height), w: Math.round(r.width), cls: b.className.slice(0, 40) }; }); });
    log('dialog-close-x-1280', { cx });
    if (cx && cx.some((b) => b.h < 44)) find('P3', 'dialog close x <44px @1280', { cx });
    await ctx.close();
  } catch (e) { out.errors.push('census: ' + String(e).slice(0, 200)); }

  // ---- 8. >5MB image at-selection validation (wizard file input)
  try {
    // build a 7.7MB PNG (valid header + padding)
    const big = Buffer.alloc(7.7 * 1024 * 1024);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(big, 0);
    fs.writeFileSync('/tmp/l25b-big.png', big);
    const ctx = await mkCtx(1280, 'en');
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('bigimg: ' + String(e).slice(0, 160)));
    await gotoTab(p, 'products');
    await p.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
    await sleep(1500);
    const input = await p.$('dialog[open] form[data-form="seller-product"] input[type="file"]');
    let setResult = null;
    if (input) { await input.setInputFiles('/tmp/l25b-big.png'); await sleep(1200); }
    setResult = await p.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? { text: d.innerText.slice(0, 600).replace(/\n/g, ' | '), hasInlineError: /too large|5 ?MB|max/i.test(d.innerText) } : null; });
    log('big-image-at-selection', { inputFound: !!input, ...setResult });
    if (input && setResult && !setResult.hasInlineError) find('P2', '>5MB image shows no inline error at selection (fails only after save)', {});
    await ctx.close();
  } catch (e) { out.errors.push('bigimg: ' + String(e).slice(0, 200)); }

  // ---- cleanup test product via real API
  if (testProdId) {
    const del = await api('/seller/products/' + testProdId, 'DELETE', null, sToken);
    log('cleanup-product', { status: del.status, id: testProdId });
    const chk = await api('/seller/products/' + testProdId, 'GET', null, sToken);
    log('cleanup-product-check', { status: chk.status });
  }
  fs.writeFileSync(OUT + 'l25b-audit.json', JSON.stringify(out, null, 2));
  console.log('L25B DONE findings:', JSON.stringify(out.findings), 'errors:', JSON.stringify(out.errors));
  await browser.close();
})().catch((e) => { console.error('FATAL', e); fs.writeFileSync(OUT + 'l25b-audit.json', JSON.stringify(out, null, 2)); process.exit(1); });
async function shot(p, name) { try { await p.screenshot({ path: OUT + name + '.png' }); } catch (e) {} }
