/* L25 fix verification: F1 buyer (radar/tabs/services/PDP service-commitment/
   affiliate confirm persistence) + F2-gap CSS (seller inputs 44px, seller-alert)
   + re-verify concurrent F2 seller fixes (coupon modal, >5MB inline error,
   UUID short names, variant live stocks, no-department block, fee copy,
   headline note, View links, close x). Real Chromium only. Frontend-only. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const fs = require('fs');
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { pass: [], fail: [], checks: {}, errors: [] };
function log(k, d) { out.checks[k] = d; console.log(k, JSON.stringify(d)); }
function ok(name) { out.pass.push(name); console.log('PASS', name); }
function bad(name, detail) { out.fail.push({ name, detail }); console.log('FAIL', name, JSON.stringify(detail)); }
async function api(path, method, body, token) {
  const res = await fetch(API + path, { method: method || 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 200) }; }
  return { status: res.status, json: j };
}
const PDP = '00a854be-6820-46db-b84c-54d3145599dd';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const sLogin = await api('/auth/login', 'POST', { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const sToken = sLogin.json.data?.token || sLogin.json.token;
  const mkCtx = async (w, lang, tok) => {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
    await ctx.addInitScript(([t, l]) => { try { if (t) localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', l); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, [tok || null, lang || 'en']);
    return ctx;
  };

  // ---- F1-1 radar + tabs BN
  try {
    const ctx = await mkCtx(1280, 'bn');
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('radar: ' + String(e).slice(0, 160)));
    await p.goto(BASE + '/commerce.html?view=wholesale&tab=radar', { waitUntil: 'domcontentloaded' }); await sleep(3500);
    const r = await p.evaluate(() => ({ h2s: [...document.querySelectorAll('h2')].map((h) => h.textContent.trim()).filter(Boolean), tabs: [...document.querySelectorAll('.biz-tabs a')].map((a) => a.textContent.trim()), featured: document.querySelector('.radar-featured .muted')?.textContent.trim() ?? '' }));
    log('radar-bn', r);
    if (r.h2s.includes('শীর্ষ দোকান') && r.tabs.includes('সোর্সিং') && r.tabs.includes('শপ রাডার') && !r.h2s.includes('Top stores')) ok('radar-bn-h2-tabs'); else bad('radar-bn-h2-tabs', r);
    if (/বিক্রি/.test(r.featured) && !/sold/.test(r.featured)) ok('radar-bn-featured-counts'); else bad('radar-bn-featured-counts', r);
    await ctx.close();
  } catch (e) { out.errors.push('radar: ' + String(e).slice(0, 200)); }

  // ---- F1-2 wholesale services BN + modal
  try {
    const ctx = await mkCtx(1280, 'bn');
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('ws-bn: ' + String(e).slice(0, 160)));
    await p.goto(BASE + '/commerce.html?view=wholesale', { waitUntil: 'domcontentloaded' }); await sleep(3500);
    const w = await p.evaluate(() => ({ summary: document.querySelector('.biz-services summary')?.textContent.trim() ?? '', buttons: [...document.querySelectorAll('.biz-services button')].map((b) => b.textContent.trim()), kicker: document.querySelector('.biz-hero-kicker')?.textContent.trim() ?? '', barLinks: [...document.querySelectorAll('.biz-bar a')].map((a) => a.textContent.trim()) }));
    log('wholesale-bn', w);
    const wantBtns = ['আর্থিক সেবা', 'আইটেম বিশ্লেষণ', 'ড্রপশিপিং API', 'পণ্য সোর্সিংয়ের জন্য RFQ', 'ব্যবসা শুরুর টিপস'];
    if (w.summary === 'সেবা' && JSON.stringify(w.buttons) === JSON.stringify(wantBtns) && w.kicker === 'পাইকারি উৎসব') ok('wholesale-bn-services'); else bad('wholesale-bn-services', w);
    // click Financial services -> modal BN
    await p.evaluate(() => { [...document.querySelectorAll('.biz-services button')].find((b) => b.textContent.includes('আর্থিক'))?.click(); });
    await sleep(1200);
    const modalTxt = await p.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.slice(0, 300) : document.body.innerText.slice(0, 100); });
    log('wholesale-service-modal-bn', { modalTxt: modalTxt.replace(/\n/g, ' | ').slice(0, 260) });
    if (/অটো-পে/.test(modalTxt) && !/Auto-pay/.test(modalTxt)) ok('wholesale-service-modal-bn'); else bad('wholesale-service-modal-bn', { modalTxt: modalTxt.slice(0, 200) });
    // sourcing subtitle BN
    const sub = await p.evaluate(() => { const h = [...document.querySelectorAll('h2')].find((x) => x.textContent.includes('সেরা বিক্রেতাদের')); return h?.parentElement?.querySelector('.muted')?.textContent.trim() ?? ''; });
    log('wholesale-sourcing-subtitle-bn', { sub });
    if (sub === 'বিক্রি অনুযায়ী শীর্ষ দোকান') ok('wholesale-sourcing-subtitle-bn'); else bad('wholesale-sourcing-subtitle-bn', { sub });
    await ctx.close();
  } catch (e) { out.errors.push('ws-bn: ' + String(e).slice(0, 200)); }

  // ---- F1-3 PDP service-commitment BN + EN control
  try {
    const ctx = await mkCtx(1280, 'bn');
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('pdp-bn: ' + String(e).slice(0, 160)));
    await p.goto(BASE + '/commerce.html?view=product&id=' + PDP, { waitUntil: 'domcontentloaded' }); await sleep(3500);
    const sc = await p.evaluate(() => document.querySelector('.service-commitment')?.innerText ?? '');
    log('pdp-service-commitment-bn', { sc: sc.replace(/\n/g, ' | ') });
    if (/সেবার অঙ্গীকার/.test(sc) && !/Service commitment/.test(sc) && /এর মধ্যে পাবেন/.test(sc) && !/Delivery Dec/.test(sc)) ok('pdp-service-commitment-bn'); else bad('pdp-service-commitment-bn', { sc: sc.slice(0, 200) });
    await ctx.close();
    const ctx2 = await mkCtx(1280, 'en');
    const p2 = await ctx2.newPage();
    await p2.goto(BASE + '/commerce.html?view=product&id=' + PDP, { waitUntil: 'domcontentloaded' }); await sleep(3500);
    const scEn = await p2.evaluate(() => document.querySelector('.service-commitment')?.innerText ?? '');
    log('pdp-service-commitment-en', { scEn: scEn.replace(/\n/g, ' | ') });
    if (/Service commitment/.test(scEn) && /Delivery Dec/.test(scEn) && !/সেবার/.test(scEn)) ok('pdp-service-commitment-en'); else bad('pdp-service-commitment-en', { scEn: scEn.slice(0, 200) });
    await ctx2.close();
  } catch (e) { out.errors.push('pdp: ' + String(e).slice(0, 200)); }

  // ---- F1-4 affiliate confirm persistence
  try {
    const reg = await api('/auth/register', 'POST', { name: 'L25F Aff', email: 'l25fix-aff@nook.test', password: 'L25fAff!1', phone: '01712345681' });
    const tok = reg.json.data?.token || reg.json.token;
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, tok);
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('aff: ' + String(e).slice(0, 160)));
    await p.goto(BASE + '/commerce.html?view=affiliate', { waitUntil: 'domcontentloaded' }); await sleep(2500);
    await p.evaluate(() => {
      const f = document.querySelector('form[data-pkf-form="affiliate"]');
      const set = (el, v) => { if (!el) return; const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const d = Object.getOwnPropertyDescriptor(proto, 'value'); d.set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
      set(f.querySelector('input[name="name"]'), 'L25F Aff');
      set(f.querySelector('input[name="email"]'), 'l25fix-aff@nook.test');
      const sel = f.querySelector('select'); if (sel && sel.options.length > 1) set(sel, sel.options[1].value);
      const btn = [...f.querySelectorAll('button')].find((b) => /Register interest/i.test(b.textContent)); btn?.click();
    });
    await sleep(1500);
    const s1 = await p.evaluate(() => ({ confirm: !!document.querySelector('.pkf-confirm'), code: (document.querySelector('#suite-main')?.innerText.match(/NK-AF-[0-9A-F]+/) || [null])[0] }));
    await sleep(5000);
    const s2 = await p.evaluate(() => ({ confirm: !!document.querySelector('.pkf-confirm'), enrolled: /Your affiliate signup/.test(document.querySelector('#suite-main')?.innerText ?? ''), code: (document.querySelector('#suite-main')?.innerText.match(/NK-AF-[0-9A-F]+/) || [null])[0] }));
    log('affiliate-confirm-persist', { s1, s2 });
    if (s1.confirm && s1.code && s2.confirm && s2.code && s2.enrolled) ok('affiliate-confirm-persists-with-enrolled'); else bad('affiliate-confirm-persists-with-enrolled', { s1, s2 });
    await ctx.close();
    const d = await api('/auth/account', 'DELETE', { password: 'L25fAff!1' }, tok);
    log('cleanup-aff', { status: d.status });
  } catch (e) { out.errors.push('aff: ' + String(e).slice(0, 200)); }

  // ---- F2-verify: coupon delete modal (confirm + cancel paths)
  try {
    const mk = async (code) => api('/seller/coupons', 'POST', { code, kind: 'percent', percent: 10, off: 0, min_spend: 0, scope: 'store' }, sToken);
    await mk('L25V1');
    const ctx = await mkCtx(1280, 'en', sToken);
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('coupon-v: ' + String(e).slice(0, 160)));
    await p.goto(BASE + '/commerce.html?view=seller&tab=discounts', { waitUntil: 'domcontentloaded' }); await sleep(3200);
    const clicked = await p.evaluate(() => { const row = [...document.querySelectorAll('table.commerce-table tr')].find((r) => r.innerText.includes('L25V1')); const b = row?.querySelector('[data-do="seller-coupon-delete"]'); if (b) { b.click(); return true; } return false; });
    await sleep(1500);
    const modalTxt = await p.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.slice(0, 300) : null; });
    const stillThere = async () => { const l = await api('/seller/coupons', 'GET', null, sToken); const list = l.json.items || l.json.data?.items || l.json.data || []; return Array.isArray(list) && list.some((c) => (c.code || '') === 'L25V1'); };
    log('coupon-delete-modal', { clicked, modalTxt: modalTxt?.replace(/\n/g, ' | '), stillThere: await stillThere() });
    if (clicked && modalTxt && /Delete coupon/.test(modalTxt) && /L25V1/.test(modalTxt) && (await stillThere())) ok('coupon-delete-asks-first'); else bad('coupon-delete-asks-first', { clicked, modalTxt: modalTxt?.slice(0, 150) });
    // confirm the delete
    await p.evaluate(() => { const d = document.querySelector('dialog[open]'); const b = d?.querySelector('form[data-form="seller-coupon-delete-confirm"] button.solid'); b?.click(); });
    await sleep(2500);
    const gone = !(await stillThere());
    log('coupon-delete-confirmed', { gone });
    if (gone) ok('coupon-delete-confirmed-deletes'); else bad('coupon-delete-confirmed-deletes', { gone });
    // cancel path
    await mk('L25V2');
    await p.goto(BASE + '/commerce.html?view=seller&tab=discounts', { waitUntil: 'domcontentloaded' }); await sleep(3200);
    await p.evaluate(() => { const row = [...document.querySelectorAll('table.commerce-table tr')].find((r) => r.innerText.includes('L25V2')); row?.querySelector('[data-do="seller-coupon-delete"]')?.click(); });
    await sleep(1200);
    await p.evaluate(() => { const d = document.querySelector('dialog[open]'); const x = d?.querySelector('[data-do="modal-close"], .icon-button, button[aria-label="Close"]'); x?.click(); });
    await sleep(1200);
    const l2 = await api('/seller/coupons', 'GET', null, sToken);
    const list2 = l2.json.items || l2.json.data?.items || l2.json.data || [];
    const v2 = Array.isArray(list2) ? list2.find((c) => (c.code || '') === 'L25V2') : null;
    log('coupon-delete-cancel-path', { stillThere: !!v2 });
    if (v2) { ok('coupon-delete-cancel-keeps'); await api('/seller/coupons/' + v2.id, 'DELETE', null, sToken); } else bad('coupon-delete-cancel-keeps', {});
    await ctx.close();
  } catch (e) { out.errors.push('coupon-v: ' + String(e).slice(0, 200)); }

  // ---- F2-verify: >5MB inline error + UUID short names + variant live + no-dept
  try {
    const ctx = await mkCtx(1280, 'en', sToken);
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('seller-v: ' + String(e).slice(0, 160)));
    // verification UUIDs
    await p.goto(BASE + '/commerce.html?view=seller&tab=verification', { waitUntil: 'domcontentloaded' }); await sleep(3200);
    const v = await p.evaluate(() => { const t = document.querySelector('.seller-content')?.innerText ?? ''; return { fullUuid: UUID_RE.test(t), shortForm: /\b[0-9a-f]{8}…\.[a-z]+\b/i.test(t) }; });
    log('verification-uuids-after', v);
    if (!v.fullUuid && v.shortForm) ok('verification-uuids-shortened'); else bad('verification-uuids-shortened', v);
    // add-product: no-department default + >5MB + variant live
    await p.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' }); await sleep(3200);
    await p.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
    await sleep(1500);
    const dept = await p.evaluate(() => { const s = document.querySelector('dialog[open] form select[name="category"]'); const sub = document.querySelector('dialog[open] form select[name="subcategory"]'); return s ? { val: s.value, firstOpt: s.options[0]?.textContent.trim(), subVal: sub?.value ?? null, subFirst: sub?.options[0]?.textContent.trim() } : null; });
    log('nodept-default', dept);
    if (dept && dept.val === '' && /Choose a department/.test(dept.firstOpt) && dept.subVal === '') ok('nodept-empty-default'); else bad('nodept-empty-default', dept);
    // >5MB
    const input = await p.$('dialog[open] form input[type="file"][name="photoFile"]');
    let imgRes = null;
    if (input) { await input.setInputFiles('/tmp/l25b-big.png'); await sleep(1200); imgRes = await p.evaluate(() => { const el = document.querySelector('dialog[open] [data-photo-error]'); return el ? { hidden: el.hidden, text: el.textContent.trim().slice(0, 120) } : null; }); }
    log('big-image-inline', { inputFound: !!input, ...imgRes });
    if (imgRes && !imgRes.hidden && /too large/i.test(imgRes.text)) ok('big-image-inline-error'); else bad('big-image-inline-error', imgRes);
    // variant live: go to price panel, type variant
    await p.evaluate(() => { const b = document.querySelector('dialog[open] [data-ptab-btn="price"]'); b?.click(); });
    await sleep(800);
    await p.evaluate(() => {
      const set = (el, v) => { if (!el) return; const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value'); d.set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
      const f = document.querySelector('dialog[open] form');
      set(f.querySelector('input[name="vname0"]'), 'Size');
      set(f.querySelector('input[name="vopts0"]'), 'S, M');
    });
    await sleep(1000);
    const vs = await p.evaluate(() => { const f = document.querySelector('dialog[open] form'); return { hasStock: !!f.querySelector('input[name="vs_Size:S"]'), hasStockM: !!f.querySelector('input[name="vs_Size:M"]'), boxHtml: (document.querySelector('#variant-stocks')?.innerText ?? '').slice(0, 120) }; });
    log('variant-live-stocks', vs);
    if (vs.hasStock && vs.hasStockM) ok('variant-stock-same-edit'); else bad('variant-stock-same-edit', vs);
    // close x @1280
    const cx = await p.evaluate(() => { const d = document.querySelector('dialog[open]'); const b = d?.querySelector('button.icon-button[aria-label="Close"], dialog[open] .icon-button'); if (!b) return null; const r = b.getBoundingClientRect(); return { h: Math.round(r.height), w: Math.round(r.width) }; });
    log('dialog-close-x-after', { cx });
    if (cx && cx.h >= 44) ok('dialog-close-x-44'); else bad('dialog-close-x-44', { cx });
    await ctx.close();
  } catch (e) { out.errors.push('seller-v: ' + String(e).slice(0, 200)); }

  // ---- F2-verify: fee copy + headline note
  try {
    const ctx = await mkCtx(1280, 'en', sToken);
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('copy-v: ' + String(e).slice(0, 160)));
    await p.goto(BASE + '/commerce.html?view=seller&tab=finances', { waitUntil: 'domcontentloaded' }); await sleep(3200);
    const fee = await p.evaluate(() => (document.querySelector('.seller-content')?.innerText ?? '').match(/5% of the goods total[^\n]{0,60}/g) || []);
    log('fee-copy-after', { fee });
    if (fee.length && fee.every((s) => /after refunds/.test(s))) ok('fee-copy-after-refunds'); else bad('fee-copy-after-refunds', { fee });
    await p.goto(BASE + '/commerce.html?view=seller&tab=store-profile', { waitUntil: 'domcontentloaded' }); await sleep(3200);
    const note = await p.evaluate(() => (document.querySelector('.seller-content')?.innerText ?? '').match(/Banner, logo[^\n]{0,200}/)?.[0] ?? '');
    log('headline-note-after', { note });
    if (/headline/.test(note)) ok('headline-in-browser-only-note'); else bad('headline-in-browser-only-note', { note });
    await ctx.close();
  } catch (e) { out.errors.push('copy-v: ' + String(e).slice(0, 200)); }

  // ---- F2-gap: 40h inputs census + seller-alert + task-links (with computed style)
  try {
    const ctx = await mkCtx(1280, 'en', sToken);
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('census-v: ' + String(e).slice(0, 160)));
    const measure = async () => p.evaluate(() => {
      const res = [];
      document.querySelectorAll('.seller-content input, .seller-content select, .seller-content textarea').forEach((el) => { const r = el.getBoundingClientRect(); if (r.height > 0 && r.height < 44 && r.width > 15 && el.type !== 'checkbox' && el.type !== 'radio' && el.type !== 'hidden') { const cs = getComputedStyle(el); res.push({ tag: el.tagName, type: el.type || '', name: el.name || '', h: Math.round(r.height), minH: cs.minHeight }); } });
      return res.slice(0, 10);
    });
    let allOk = true;
    for (const tab of ['store-profile', 'settings', 'affiliate', 'verification', 'orders', 'products']) {
      await p.goto(BASE + '/commerce.html?view=seller&tab=' + tab, { waitUntil: 'domcontentloaded' }); await sleep(3000);
      const m = await measure();
      log('census-after-' + tab, { small: m });
      if (m.length) { allOk = false; bad('inputs-44-' + tab, { n: m.length, sample: m.slice(0, 4) }); }
    }
    if (allOk) ok('seller-inputs-44-all-tabs');
    // view links + alerts + task links
    await p.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' }); await sleep(3200);
    const viewH = await p.evaluate(() => { const a = [...document.querySelectorAll('.seller-content td a')].find((x) => x.textContent.trim() === 'View'); if (!a) return null; const r = a.getBoundingClientRect(); return { h: Math.round(r.height), minH: getComputedStyle(a).minHeight }; });
    log('view-link-after', { viewH });
    if (viewH && viewH.h >= 44) ok('products-view-link-44'); else bad('products-view-link-44', { viewH });
    await p.goto(BASE + '/commerce.html?view=seller&tab=overview', { waitUntil: 'domcontentloaded' }); await sleep(3200);
    const rows = await p.evaluate(() => {
      const out2 = {};
      const al = document.querySelector('.seller-alert');
      out2.alert = al ? { h: Math.round(al.getBoundingClientRect().height), minH: getComputedStyle(al).minHeight, display: getComputedStyle(al).display } : null;
      const tl = document.querySelector('.task-links a');
      out2.taskLink = tl ? { h: Math.round(tl.getBoundingClientRect().height), minH: getComputedStyle(tl).minHeight, txt: tl.textContent.trim().slice(0, 30) } : null;
      return out2;
    });
    log('overview-rows-after', rows);
    if (rows.alert && rows.alert.h >= 44) ok('seller-alert-44'); else bad('seller-alert-44', rows);
    if (rows.taskLink && rows.taskLink.h >= 44) ok('task-links-44'); else bad('task-links-44', rows);
    await ctx.close();
  } catch (e) { out.errors.push('census-v: ' + String(e).slice(0, 200)); }

  fs.writeFileSync(OUT + 'l25fix-verify.json', JSON.stringify(out, null, 2));
  console.log('L25FIX VERIFY pass:', out.pass.length, 'fail:', JSON.stringify(out.fail), 'errors:', JSON.stringify(out.errors));
  await browser.close();
})().catch((e) => { console.error('FATAL', e); fs.writeFileSync(OUT + 'l25fix-verify.json', JSON.stringify(out, null, 2)); process.exit(1); });
