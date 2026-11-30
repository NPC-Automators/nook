/* L25 fix verify round 3: re-run variant-live + no-dept-blocked with the CORRECT
   form selector (dialog holds TWO forms; the product form is
   form[data-form="seller-product"]). Real Chromium only. */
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
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, sToken);
  const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('v3: ' + String(e).slice(0, 160)));
  const FSEL = 'dialog[open] form[data-form="seller-product"]';
  await p.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' }); await sleep(3200);
  await p.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
  await sleep(1500);
  // no-dept save blocked (correct form)
  const fill = await p.evaluate((FSEL) => {
    const f = document.querySelector(FSEL);
    if (!f) return null;
    const set = (el, v) => { if (!el) return false; const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value'); d.set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); return true; };
    return { name: set(f.querySelector('input[name="name"]'), 'L25V NoDept Probe'), price: set(f.querySelector('input[name="price"]'), '555') };
  }, FSEL);
  await p.evaluate((FSEL) => { document.querySelector(FSEL)?.querySelector('button.solid')?.click(); }, FSEL);
  await sleep(2500);
  const blocked = await p.evaluate(() => ({ notify: (document.querySelector('.notify, [role="status"], .toast')?.innerText ?? document.body.innerText.match(/Choose a department\./)?.[0] ?? ''), dialogOpen: !!document.querySelector('dialog[open]') }));
  const pr = await api('/seller/products?per_page=50', 'GET', null, sToken);
  const items = pr.json.items || pr.json.data?.items || pr.json.data || [];
  const created = Array.isArray(items) && items.some((x) => (x.name || '') === 'L25V NoDept Probe');
  log('nodept-save-blocked-v3', { fill, ...blocked, created });
  if (fill?.name && fill?.price && /Choose a department/.test(blocked.notify) && !created) ok('nodept-save-blocked'); else bad('nodept-save-blocked', { fill, ...blocked, created });
  // variant live (correct form)
  await p.evaluate((FSEL) => { document.querySelector(FSEL)?.closest('dialog')?.querySelector('[data-ptab-btn="price"]')?.click(); }, FSEL);
  await sleep(800);
  await p.evaluate((FSEL) => {
    const f = document.querySelector(FSEL);
    const set = (el, v) => { if (!el) return; const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value'); d.set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
    set(f.querySelector('input[name="vname0"]'), 'Size');
    set(f.querySelector('input[name="vopts0"]'), 'S, M');
  }, FSEL);
  await sleep(1000);
  const vs = await p.evaluate((FSEL) => { const f = document.querySelector(FSEL); return { hasStockS: !!f.querySelector('input[name="vs_Size:S"]'), hasStockM: !!f.querySelector('input[name="vs_Size:M"]'), boxLen: (document.querySelector('#variant-stocks')?.innerHTML ?? '').length }; }, FSEL);
  log('variant-live-stocks-v3', vs);
  if (vs.hasStockS && vs.hasStockM) ok('variant-stock-same-edit'); else bad('variant-stock-same-edit', vs);
  // end-to-end: set stock for the new variant + save with a department, verify API stock
  await p.evaluate((FSEL) => {
    const f = document.querySelector(FSEL);
    const set = (el, v) => { if (!el) return; const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value'); d.set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
    set(f.querySelector('input[name="vs_Size:S"]'), '7');
    set(f.querySelector('input[name="vs_Size:M"]'), '9');
    const cat = f.querySelector('select[name="category"]'); if (cat) { cat.value = 'men'; cat.dispatchEvent(new Event('change', { bubbles: true })); }
  }, FSEL);
  await sleep(800);
  await p.evaluate((FSEL) => { document.querySelector(FSEL)?.querySelector('button.solid')?.click(); }, FSEL);
  await sleep(3000);
  const pr2 = await api('/seller/products?per_page=50', 'GET', null, sToken);
  const items2 = pr2.json.items || pr2.json.data?.items || pr2.json.data || [];
  const mine = Array.isArray(items2) ? items2.find((x) => (x.name || '') === 'L25V NoDept Probe') : null;
  let det = null;
  if (mine) { const d2 = await api('/seller/products/' + mine.id, 'GET', null, sToken); det = d2.json; }
  log('variant-e2e', { found: !!mine, id: mine?.id, category: mine?.category, variants: det?.variants ?? det?.data?.variants ?? null });
  const vars = det?.variants || det?.data?.variants || [];
  const sVar = vars.find((v) => v.name === 'Size: S');
  const mVar = vars.find((v) => v.name === 'Size: M');
  if (mine && mine.category === 'men' && sVar?.stock === 7 && mVar?.stock === 9) ok('variant-stock-saved-same-edit');
  else bad('variant-stock-saved-same-edit', { found: !!mine, category: mine?.category, sVar, mVar });
  if (mine) { const del = await api('/seller/products/' + mine.id, 'DELETE', null, sToken); log('cleanup-e2e-product', { status: del.status }); }
  fs.writeFileSync(OUT + 'l25fix-verify3.json', JSON.stringify(out, null, 2));
  console.log('L25FIX VERIFY3 pass:', out.pass.length, 'fail:', JSON.stringify(out.fail), 'errors:', JSON.stringify(out.errors));
  await browser.close();
})().catch((e) => { console.error('FATAL', e); fs.writeFileSync(OUT + 'l25fix-verify3.json', JSON.stringify(out, null, 2)); process.exit(1); });
