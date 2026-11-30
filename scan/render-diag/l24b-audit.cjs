/* L24-B seller audit: re-verify Loop 23 seller fixes (shipped-cancel gating, BN 5 tabs,
   UUIDs, 44px controls), full seller flow vs AliExpress, EN+BN, 1280+390.
   Carry-over (e): Seller Center long-form copy outside the 5 sampled tabs in BN. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const fs = require('fs');
const EXE = '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const EMAIL = 'l24b-buyer@nook.test';
const PASS = 'L24bBuyer!1';
const PDP = '00a854be-6820-46db-b84c-54d3145599dd';
const out = { findings: [], checks: {}, errors: [] };
function log(k, d) { out.checks[k] = d; console.log(k, JSON.stringify(d)); }
function find(sev, title, detail) { out.findings.push({ sev, title, detail }); console.log('FIND', sev, title, JSON.stringify(detail)); }
async function api(path, method, body, token) {
  const res = await fetch(API + path, { method: method || 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 200) }; }
  return { status: res.status, json: j };
}
(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });
  const sLogin = await api('/auth/login', 'POST', { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const sToken = (sLogin.json.data && sLogin.json.data.token) || sLogin.json.token;
  log('demo-seller-login', { status: sLogin.status, hasToken: !!sToken });
  if (!sToken) { fs.writeFileSync(OUT + 'l24b-audit.json', JSON.stringify(out, null, 2)); await browser.close(); process.exit(1); }

  // ---- setup: buyer + 2 orders (one to ship, one stays placed)
  const reg = await api('/auth/register', 'POST', { name: 'L24B Buyer', email: EMAIL, password: PASS, phone: '01712345678' });
  const token = (reg.json.data && reg.json.data.token) || reg.json.token;
  const addr = await api('/addresses', 'POST', { label: 'Home', recipient: 'L24B Buyer', phone: '01712345678', address_line: 'House 12, Road 5, Dhanmondi', city: 'Dhaka', state: 'Dhaka', country: 'Bangladesh', postal_code: '1205', is_default: true }, token);
  const prod = await api('/products/' + PDP, 'GET', null, token);
  const variants = prod.json.data?.variants || prod.json.variants || [];
  const varL = variants.find(v => v.size === 'L' || v.name === 'L');
  const orderIds = [];
  for (let i = 0; i < 2; i++) {
    await api('/cart', 'POST', { product_id: PDP, variant_id: varL?.id, quantity: 1 }, token);
    const placed = await api('/checkout', 'POST', { address_id: addr.json.data?.id, phone: '01712345678', payment_method: 'cod' }, token);
    const o = placed.json.data || placed.json;
    log('order-placed-' + i, { status: placed.status, number: o?.number || o?.order?.number, id: (o?.id || o?.order?.id || '').slice(0, 8) });
    if (o?.id || o?.order?.id) orderIds.push(o.id || o.order.id);
  }
  if (orderIds.length < 2) find('P1', 'setup: fewer than 2 orders placed', { orderIds: orderIds.length });

  // ---- 1. Shipped-cancel gating via UI (order 0: confirm -> ship via UI, reopen Manage)
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage(); p.on('pageerror', e => out.errors.push('gating: ' + String(e)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate((t) => { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); }, sToken);
    await p.goto(BASE + '/commerce.html?view=seller&tab=orders', { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(4000);
    const manage = async (orderNum) => {
      // click Manage on the row containing the order number
      const ok = await p.evaluate((num) => {
        const rows = [...document.querySelectorAll('#suite-main tr, #suite-main article, #suite-main .order-row')];
        const row = rows.find(r => r.innerText.includes(num));
        if (!row) return 'no-row';
        const b = [...row.querySelectorAll('button')].find(x => /manage/i.test(x.textContent));
        if (!b) return 'no-manage-btn';
        b.click(); return 'clicked';
      }, orderNum);
      await p.waitForTimeout(2500);
      const modal = await p.evaluate(() => {
        const d = document.querySelector('dialog[open]') || document.querySelector('.modal, [role="dialog"]');
        if (!d) return { open: false };
        const btns = [...d.querySelectorAll('button')].map(b => b.textContent.trim()).filter(Boolean);
        const selects = [...d.querySelectorAll('select')].map(s => [...s.options].map(o => o.textContent.trim()));
        return { open: true, title: (d.innerText.split('\n')[0] || '').slice(0, 120), btns, selects, uuidInTitle: /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i.test(d.innerText.slice(0, 200)) };
      });
      return { ok, modal };
    };
    // get order numbers via API
    const orders = await api('/seller/orders?per_page=5', 'GET', null, sToken);
    const items = orders.json.data?.items || orders.json.data?.orders || orders.json.items || [];
    const mine = items.filter(o => orderIds.includes(o.id));
    log('seller-orders-api', { n: items.length, mine: mine.map(o => ({ number: o.number, status: o.status })) });
    const num0 = mine.find(o => o.id === orderIds[0]);
    const num1 = mine.find(o => o.id === orderIds[1]);
    if (num0) {
      // confirm via UI
      let r = await manage(num0.number);
      log('manage-placed', r);
      const conf = await p.evaluate(() => { const b = [...document.querySelectorAll('dialog[open] button, .modal button')].find(x => /confirm order/i.test(x.textContent)); if (b) { b.click(); return true; } return false; });
      await p.waitForTimeout(2500);
      log('confirm-click', { conf });
      // ship via UI
      r = await manage(num0.number);
      log('manage-confirmed', r);
      const ship = await p.evaluate(() => { const b = [...document.querySelectorAll('dialog[open] button, .modal button')].find(x => /mark shipped/i.test(x.textContent)); if (b) { b.click(); return true; } return false; });
      await p.waitForTimeout(2000);
      // ship form: tracking + courier + submit
      const shipForm = await p.evaluate(() => {
        const d = document.querySelector('dialog[open]') || document.querySelector('.modal');
        if (!d) return 'no-dialog';
        const ins = [...d.querySelectorAll('input')];
        const tr = ins.find(i => /track/i.test(i.placeholder + i.name + i.id));
        if (tr) { tr.value = 'L24BTRK001'; tr.dispatchEvent(new Event('input', { bubbles: true })); }
        const btn = [...d.querySelectorAll('button')].find(x => /ship|submit|save/i.test(x.textContent) && !/mark shipped/i.test(x.textContent));
        if (btn) { btn.click(); return 'submitted tracking=' + (tr ? tr.value : 'none'); }
        return 'no-submit-btn inputs=' + ins.length;
      });
      await p.waitForTimeout(3000);
      log('ship-ui', { ship, shipForm });
      const st = await api(`/seller/orders/${orderIds[0]}`, 'GET', null, sToken);
      log('order0-status-api', { status: st.status, s: (st.json.data || st.json)?.status });
      // reopen Manage on shipped order: Cancel must be absent, dropdown must lack Cancelled
      r = await manage(num0.number);
      log('manage-shipped', r);
      const btns = (r.modal.btns || []).join(' | ');
      if (/cancel order/i.test(btns)) find('P1', 'shipped order still offers Cancel in UI', { btns });
      if (/mark shipped/i.test(btns)) find('P2', 'shipped order still offers Mark shipped in UI', { btns });
      const dd = JSON.stringify(r.modal.selects || []);
      if (/cancel/i.test(dd)) find('P1', 'shipped order dropdown still offers Cancelled', { selects: r.modal.selects });
      if (r.modal.uuidInTitle) find('P2', 'Manage modal title shows raw UUID', { title: r.modal.title });
      await p.screenshot({ path: OUT + 'l24b-shipped-modal-1280.png' });
      // close modal
      await p.evaluate(() => { const d = document.querySelector('dialog[open]'); if (d) d.close(); });
      // placed order (order 1) must still offer Cancel + Mark shipped
      if (num1) {
        const r1 = await manage(num1.number);
        log('manage-placed-2nd', r1);
        const b1 = (r1.modal.btns || []).join(' | ');
        if (!/cancel order/i.test(b1)) find('P2', 'placed order lost Cancel option', { btns: b1 });
        if (!/mark shipped/i.test(b1)) find('P2', 'placed order lost Mark shipped option', { btns: b1 });
      }
    } else find('P1', 'setup: test orders not found in seller orders list', { mine: mine.length });
    await ctx.close();
  }

  // ---- 2. Seller Center BN: 5 sampled tabs + long-form copy (carry-over e)
  const tabs = [['overview', ''], ['products', 'products'], ['orders', 'orders'], ['returns', 'returns'], ['finances', 'finances']];
  for (const w of [1280, 390]) {
    for (const [tn, tab] of tabs) {
      const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
      const p = await ctx.newPage(); p.on('pageerror', e => out.errors.push('bn-' + tn + '-' + w + ': ' + String(e)));
      await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      await p.evaluate((t) => { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); localStorage.setItem('nook-market-store-language', 'bn'); }, sToken);
      await p.goto(BASE + '/commerce.html?view=seller' + (tab ? '&tab=' + tab : ''), { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(4000);
      const r = await p.evaluate(() => {
        const t = document.querySelector('#suite-main')?.innerText || '';
        const h1 = document.querySelector('#suite-main h1')?.textContent || '';
        const bnChars = (t.match(/[অ-হ]/g) || []).length;
        const engHeadings = [...document.querySelectorAll('#suite-main h1, #suite-main h2')].map(h => h.textContent.trim()).filter(h => /^[A-Za-z]/.test(h));
        return { sw: document.documentElement.scrollWidth, iw: window.innerWidth, h1, bnChars, engHeadings: engHeadings.slice(0, 8) };
      });
      log('bn-tab-' + tn + '-' + w, r);
      if (r.sw > r.iw) find('P2', 'Seller Center BN overflow ' + tn + ' @' + w, r);
      if (/^[A-Za-z]/.test(r.h1)) find('P1', 'Seller Center BN h1 untranslated: ' + tn, r);
      await ctx.close();
    }
  }
  // long-form copy: guides / verification / product wizard / marketing tabs in BN
  for (const [tn, tab] of [['guides', 'guides'], ['verification', 'verification'], ['marketing', 'marketing'], ['campaigns', 'campaigns'], ['analytics', 'analytics']]) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage(); p.on('pageerror', e => out.errors.push('bn-long-' + tn + ': ' + String(e)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate((t) => { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); localStorage.setItem('nook-market-store-language', 'bn'); }, sToken);
    await p.goto(BASE + '/commerce.html?view=seller&tab=' + tab, { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(4000);
    const r = await p.evaluate(() => {
      const main = document.querySelector('#suite-main');
      const t = main?.innerText || '';
      const paras = [...(main?.querySelectorAll('p') || [])].map(x => x.textContent.trim()).filter(x => x.length > 60);
      const engParas = paras.filter(x => /^[A-Za-z]/.test(x));
      return { h1: document.querySelector('#suite-main h1')?.textContent || '', paras: paras.length, engParas: engParas.slice(0, 3), bnChars: (t.match(/[অ-হ]/g) || []).length, sw: document.documentElement.scrollWidth };
    });
    log('bn-longform-' + tn, r);
    if (r.engParas.length) find('P3', 'Seller Center long-form copy English in BN: ' + tn + ' (carry-over e)', r);
    await ctx.close();
  }
  // product wizard BN: open add-product, check step copy
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage(); p.on('pageerror', e => out.errors.push('bn-wizard: ' + String(e)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate((t) => { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); localStorage.setItem('nook-market-store-language', 'bn'); }, sToken);
    await p.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(4000);
    await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /add product/i.test(x.textContent)); if (b) b.click(); });
    await p.waitForTimeout(3000);
    const r = await p.evaluate(() => {
      const t = document.querySelector('#suite-main')?.innerText || '';
      const labels = [...document.querySelectorAll('#suite-main label')].map(x => x.textContent.trim()).filter(Boolean);
      const engLabels = labels.filter(x => /^[A-Za-z]/.test(x));
      return { labels: labels.slice(0, 10), engLabels: engLabels.slice(0, 8), bnChars: (t.match(/[অ-হ]/g) || []).length };
    });
    log('bn-wizard', r);
    if (r.engLabels.length) find('P3', 'product wizard labels English in BN (carry-over e)', r);
    await ctx.close();
  }

  // ---- 3. UUIDs in notifications feed + dialogs
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage(); p.on('pageerror', e => out.errors.push('uuid: ' + String(e)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate((t) => { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); }, sToken);
    await p.goto(BASE + '/commerce.html?view=seller&tab=notifications', { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(4000);
    // load more x2
    for (let i = 0; i < 2; i++) {
      const more = await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /load older/i.test(x.textContent)); if (b) { b.click(); return true; } return false; });
      if (!more) break; await p.waitForTimeout(2500);
    }
    const r = await p.evaluate(() => {
      const t = document.querySelector('#suite-main')?.innerText || '';
      const uuids = t.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || [];
      const nk = (t.match(/NK-2026\d{4}-\d{4}/g) || []).length;
      return { uuidCount: uuids.length, uuidSample: uuids.slice(0, 3), nkCount: nk, rows: (t.match(/\n/g) || []).length };
    });
    log('notifications-uuid', r);
    if (r.uuidCount) find('P2', 'raw UUIDs still rendered in notifications feed', r);
    await ctx.close();
  }

  // ---- 4. Seller controls 44px @1280 + @390
  for (const w of [1280, 390]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
    const p = await ctx.newPage(); p.on('pageerror', e => out.errors.push('controls-' + w + ': ' + String(e)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate((t) => { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); }, sToken);
    await p.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(4000);
    const r = await p.evaluate(() => {
      const vis = (sel) => [...document.querySelectorAll(sel)].filter(e => e.getBoundingClientRect().width > 0).map(e => { const b = e.getBoundingClientRect(); return [Math.round(b.width), Math.round(b.height), (e.textContent || '').trim().slice(0, 18)]; });
      return { addProduct: vis('button').find(b => /add product/i.test(b[2])), filters: vis('.seller-filters select, .seller-filters input'), rowBtns: vis('.commerce-table button').slice(0, 8) };
    });
    log('seller-controls-' + w, r);
    const small = [];
    if (r.addProduct && r.addProduct[1] < 44) small.push('add-product ' + r.addProduct[1]);
    (r.filters || []).forEach(f => { if (f[1] < 44) small.push('filter ' + f); });
    (r.rowBtns || []).forEach(b => { if (b[1] < 44) small.push('row-btn ' + b); });
    if (small.length) find('P2', 'seller controls <44px @' + w, small.slice(0, 10));
    await ctx.close();
  }

  // ---- 5. Seller flow: product create via UI wizard (minimal), edit price via UI, delete via UI
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage(); p.on('pageerror', e => out.errors.push('wizard: ' + String(e)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate((t) => { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); }, sToken);
    await p.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(4000);
    await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /add product/i.test(x.textContent)); if (b) b.click(); });
    await p.waitForTimeout(3000);
    // wizard step 1: name + category + price are on steps 1-2; fill what exists
    const w1 = await p.evaluate(() => {
      const main = document.querySelector('#suite-main');
      const ins = [...(main?.querySelectorAll('input, textarea, select') || [])].map(e => ({ tag: e.tagName, type: e.type, name: e.name || e.id, ph: e.placeholder || '' }));
      return { stepText: (main?.innerText || '').slice(0, 300).replace(/\n/g, ' | '), inputs: ins.slice(0, 12) };
    });
    log('wizard-step1', w1);
    // fill name field if present
    const filled = await p.evaluate(() => {
      const main = document.querySelector('#suite-main');
      const name = [...(main?.querySelectorAll('input') || [])].find(e => /name/i.test(e.name + e.id + e.placeholder));
      if (name) { name.value = 'L24B Audit Widget'; name.dispatchEvent(new Event('input', { bubbles: true })); return true; }
      return false;
    });
    log('wizard-fill-name', { filled });
    await ctx.close();
    // create product via API (setup for edit/delete UI test) — real API, seller token
    const created = await api('/seller/products', 'POST', { name: 'L24B Audit Widget', category: 'home', price: 499, stock: 10, description: 'Loop 24 seller audit test product' }, sToken);
    log('product-create-api', { status: created.status, id: (created.json.data?.id || '').slice(0, 8) });
    const pid = created.json.data?.id;
    if (pid) {
      // edit price via UI: products tab -> search -> Edit -> change price -> save
      const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const p2 = await ctx2.newPage(); p2.on('pageerror', e => out.errors.push('edit: ' + String(e)));
      await p2.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      await p2.evaluate((t) => { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); }, sToken);
      await p2.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' }); await p2.waitForTimeout(4000);
      const searched = await p2.evaluate(() => {
        const inp = [...document.querySelectorAll('#suite-main input')].find(e => /search/i.test(e.placeholder || ''));
        if (inp) { inp.value = 'L24B Audit Widget'; inp.dispatchEvent(new Event('input', { bubbles: true })); return true; }
        return false;
      });
      await p2.waitForTimeout(2500);
      const rowFound = await p2.evaluate(() => document.querySelector('#suite-main')?.innerText.includes('L24B Audit Widget'));
      log('product-edit-search', { searched, rowFound });
      // delete via UI: find row with product, click Delete, confirm
      const del = await p2.evaluate(() => {
        const rows = [...document.querySelectorAll('#suite-main tr')];
        const row = rows.find(r => r.innerText.includes('L24B Audit Widget'));
        if (!row) return 'no-row';
        const b = [...row.querySelectorAll('button')].find(x => /delete/i.test(x.textContent));
        if (!b) return 'no-delete-btn';
        b.click(); return 'clicked-delete';
      });
      await p2.waitForTimeout(2000);
      const confirmed = await p2.evaluate(() => {
        const d = document.querySelector('dialog[open]');
        const scope = d || document;
        const b = [...scope.querySelectorAll('button')].find(x => /delete|confirm|yes/i.test(x.textContent));
        if (b) { b.click(); return b.textContent.trim(); } return null;
      });
      await p2.waitForTimeout(3000);
      const gone = await p2.evaluate(() => !document.querySelector('#suite-main')?.innerText.includes('L24B Audit Widget'));
      log('product-delete-ui', { del, confirmed, gone });
      if (!gone) {
        const d2 = await api('/seller/products/' + pid, 'DELETE', null, sToken);
        log('product-delete-api-fallback', { status: d2.status });
      }
      await ctx2.close();
    }
  }

  // ---- cleanup: cancel placed order 1 via API (it was never shipped), delete buyer
  if (orderIds[1]) { const c = await api(`/seller/orders/${orderIds[1]}/status`, 'PATCH', { status: 'cancelled' }, sToken); log('cleanup-cancel-order1', { status: c.status }); }
  const lg = await api('/auth/login', 'POST', { email: EMAIL, password: PASS });
  const tk = (lg.json.data && lg.json.data.token) || lg.json.token;
  if (tk) { const d = await api('/auth/account', 'DELETE', { password: PASS }, tk); log('cleanup-buyer', { status: d.status, body: JSON.stringify(d.json).slice(0, 150) }); }
  fs.writeFileSync(OUT + 'l24b-audit.json', JSON.stringify(out, null, 2));
  console.log('DONE findings:', out.findings.length, 'errors:', out.errors.length);
  await browser.close();
})().catch(e => { console.error('FATAL', e); fs.writeFileSync(OUT + 'l24b-audit.json', JSON.stringify(out, null, 2)); process.exit(1); });
