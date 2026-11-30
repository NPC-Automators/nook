/* L25 fix verify round 2: (a) affiliate confirm survives a forced repaint
   (dispatch nook:auth-changed -> paint() re-runs affiliatePage() in the same
   JS context); (b) re-run the seller-v block that died on a ReferenceError
   (UUID regex used inside page.evaluate). Real Chromium only. */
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
(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const sLogin = await api('/auth/login', 'POST', { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const sToken = sLogin.json.data?.token || sLogin.json.token;

  // ---- (a) affiliate repaint test
  try {
    const reg = await api('/auth/register', 'POST', { name: 'L25F Aff2', email: 'l25fix-aff2@nook.test', password: 'L25fAff2!1', phone: '01712345682' });
    const tok = reg.json.data?.token || reg.json.token;
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, tok);
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('aff2: ' + String(e).slice(0, 160)));
    await p.goto(BASE + '/commerce.html?view=affiliate', { waitUntil: 'domcontentloaded' }); await sleep(2500);
    await p.evaluate(() => {
      const f = document.querySelector('form[data-pkf-form="affiliate"]');
      const set = (el, v) => { if (!el) return; const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const d = Object.getOwnPropertyDescriptor(proto, 'value'); d.set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
      set(f.querySelector('input[name="name"]'), 'L25F Aff2');
      set(f.querySelector('input[name="email"]'), 'l25fix-aff2@nook.test');
      const sel = f.querySelector('select'); if (sel && sel.options.length > 1) set(sel, sel.options[1].value);
      [...f.querySelectorAll('button')].find((b) => /Register interest/i.test(b.textContent))?.click();
    });
    await sleep(1500);
    const pre = await p.evaluate(() => ({ confirm: !!document.querySelector('.pkf-confirm'), code: (document.querySelector('#suite-main')?.innerText.match(/NK-AF-[0-9A-F]+/) || [null])[0] }));
    // force the repaint the app itself uses (auth-changed -> paint())
    await p.evaluate(() => window.dispatchEvent(new Event('nook:auth-changed')));
    await sleep(2500);
    const post = await p.evaluate(() => ({ confirm: !!document.querySelector('.pkf-confirm'), enrolled: /Your affiliate signup/.test(document.querySelector('#suite-main')?.innerText ?? ''), code: (document.querySelector('#suite-main')?.innerText.match(/NK-AF-[0-9A-F]+/) || [null])[0], confirmHead: document.querySelector('.pkf-confirm')?.innerText.slice(0, 120) ?? '' }));
    log('affiliate-repaint', { pre, post });
    if (pre.confirm && pre.code && post.confirm && post.code && post.enrolled && post.code === pre.code) ok('affiliate-confirm-survives-repaint'); else bad('affiliate-confirm-survives-repaint', { pre, post });
    await p.screenshot({ path: OUT + 'l25fix2-affiliate-after-repaint-1280.png' });
    await ctx.close();
    const d = await api('/auth/account', 'DELETE', { password: 'L25fAff2!1' }, tok);
    log('cleanup-aff2', { status: d.status });
  } catch (e) { out.errors.push('aff2: ' + String(e).slice(0, 200)); }

  // ---- (b) seller-v block re-run (regex inlined in evaluate)
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, sToken);
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('seller-v2: ' + String(e).slice(0, 160)));
    const gotoTab = async (tab) => { await p.goto(BASE + '/commerce.html?view=seller&tab=' + tab, { waitUntil: 'domcontentloaded' }); await sleep(3200); };
    await gotoTab('verification');
    const v = await p.evaluate(() => { const t = document.querySelector('.seller-content')?.innerText ?? ''; return { fullUuid: /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(t), shortForm: /[0-9a-f]{8}…\.[a-z]+/i.test(t), sample: (t.match(/[0-9a-f]{8}…\.[a-z]+/i) || [null])[0] }; });
    log('verification-uuids-after', v);
    if (!v.fullUuid && v.shortForm) ok('verification-uuids-shortened'); else bad('verification-uuids-shortened', v);
    await gotoTab('products');
    await p.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
    await sleep(1500);
    const dept = await p.evaluate(() => { const s = document.querySelector('dialog[open] form select[name="category"]'); const sub = document.querySelector('dialog[open] form select[name="subcategory"]'); return s ? { val: s.value, firstOpt: s.options[0]?.textContent.trim(), subVal: sub?.value ?? null, subFirst: sub?.options[0]?.textContent.trim() } : null; });
    log('nodept-default', dept);
    if (dept && dept.val === '' && /Choose a department/.test(dept.firstOpt) && dept.subVal === '') ok('nodept-empty-default'); else bad('nodept-empty-default', dept);
    // no-department save blocked: fill name+price only, save, expect notify + no product
    await p.evaluate(() => {
      const f = document.querySelector('dialog[open] form');
      const set = (el, v) => { if (!el) return; const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value'); d.set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
      set(f.querySelector('input[name="name"]'), 'L25V NoDept Probe');
      set(f.querySelector('input[name="price"]'), '555');
      f.querySelector('button.solid')?.click();
    });
    await sleep(2500);
    const blocked = await p.evaluate(() => { const t = document.body.innerText; return { notifyShown: /Choose a department/.test(t), dialogStillOpen: !!document.querySelector('dialog[open]') }; });
    const pr = await api('/seller/products?per_page=50', 'GET', null, sToken);
    const items = pr.json.items || pr.json.data?.items || pr.json.data || [];
    const created = Array.isArray(items) && items.some((x) => (x.name || '') === 'L25V NoDept Probe');
    log('nodept-save-blocked', { ...blocked, created });
    if (blocked.notifyShown && !created) ok('nodept-save-blocked'); else bad('nodept-save-blocked', { ...blocked, created });
    // close dialog if still open (click its close x)
    if (blocked.dialogStillOpen) await p.evaluate(() => { const d = document.querySelector('dialog[open]'); d?.querySelector('.icon-button[aria-label="Close"]')?.click(); });
    await sleep(800);
    // >5MB inline error (fresh dialog)
    await p.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
    await sleep(1500);
    const input = await p.$('dialog[open] form input[type="file"][name="photoFile"]');
    let imgRes = null;
    if (input) { await input.setInputFiles('/tmp/l25b-big.png'); await sleep(1200); imgRes = await p.evaluate(() => { const el = document.querySelector('dialog[open] [data-photo-error]'); return el ? { hidden: el.hidden, text: el.textContent.trim().slice(0, 120) } : null; }); }
    log('big-image-inline', { inputFound: !!input, ...imgRes });
    if (imgRes && !imgRes.hidden && /too large/i.test(imgRes.text)) ok('big-image-inline-error'); else bad('big-image-inline-error', imgRes);
    // variant live stocks
    await p.evaluate(() => { document.querySelector('dialog[open] [data-ptab-btn="price"]')?.click(); });
    await sleep(800);
    await p.evaluate(() => {
      const set = (el, v) => { if (!el) return; const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value'); d.set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
      const f = document.querySelector('dialog[open] form');
      set(f.querySelector('input[name="vname0"]'), 'Size');
      set(f.querySelector('input[name="vopts0"]'), 'S, M');
    });
    await sleep(1000);
    const vs = await p.evaluate(() => { const f = document.querySelector('dialog[open] form'); return { hasStockS: !!f.querySelector('input[name="vs_Size:S"]'), hasStockM: !!f.querySelector('input[name="vs_Size:M"]') }; });
    log('variant-live-stocks', vs);
    if (vs.hasStockS && vs.hasStockM) ok('variant-stock-same-edit'); else bad('variant-stock-same-edit', vs);
    const cx = await p.evaluate(() => { const d = document.querySelector('dialog[open]'); const b = d?.querySelector('button.icon-button[aria-label="Close"]'); if (!b) return null; const r = b.getBoundingClientRect(); return { h: Math.round(r.height), w: Math.round(r.width) }; });
    log('dialog-close-x-after', { cx });
    if (cx && cx.h >= 44) ok('dialog-close-x-44'); else bad('dialog-close-x-44', { cx });
    await ctx.close();
  } catch (e) { out.errors.push('seller-v2: ' + String(e).slice(0, 200)); }

  fs.writeFileSync(OUT + 'l25fix-verify2.json', JSON.stringify(out, null, 2));
  console.log('L25FIX VERIFY2 pass:', out.pass.length, 'fail:', JSON.stringify(out.fail), 'errors:', JSON.stringify(out.errors));
  await browser.close();
})().catch((e) => { console.error('FATAL', e); fs.writeFileSync(OUT + 'l25fix-verify2.json', JSON.stringify(out, null, 2)); process.exit(1); });
