/* L24-B follow-up: redo shipped-cancel gating with order ids from GET /orders (checkout
   response shape mis-parsed in run 1); identify the two 40h seller filter inputs. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const fs = require('fs');
const EXE = '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const EMAIL = 'l24b4-buyer@nook.test';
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
  const reg0 = await api('/auth/login', 'POST', { email: EMAIL, password: PASS });
  const tok0 = (reg0.json.data && reg0.json.data.token) || reg0.json.token;
  if (tok0) { const d0 = await api('/auth/account', 'DELETE', { password: PASS }, tok0); log('cleanup-leftover-buyer', { status: d0.status }); }
  const reg = await api('/auth/register', 'POST', { name: 'L24B2 Buyer', email: EMAIL, password: PASS, phone: '01712345678' });
  const token = (reg.json.data && reg.json.data.token) || reg.json.token;
  const addr = await api('/addresses', 'POST', { label: 'Home', recipient: 'L24B2 Buyer', phone: '01712345678', address_line: 'House 12, Road 5, Dhanmondi', city: 'Dhaka', state: 'Dhaka', country: 'Bangladesh', postal_code: '1205', is_default: true }, token);
  const addrId = addr.json.data?.id;
  const prod = await api('/products/' + PDP, 'GET', null, token);
  const variants = prod.json.data?.variants || prod.json.variants || [];
  const varL = variants.find(v => v.size === 'L' || v.name === 'L');
  for (let i = 0; i < 2; i++) {
    await api('/cart', 'POST', { product_id: PDP, variant_id: varL?.id, quantity: 1 }, token);
    const placed = await api('/checkout', 'POST', { address_id: addrId, phone: '01712345678', payment_method: 'cod' }, token);
    log('checkout-raw-' + i, { status: placed.status, body: JSON.stringify(placed.json).slice(0, 300) });
  }
  const orders = await api('/orders?per_page=5', 'GET', null, token);
  const items = orders.json.data?.items || orders.json.data?.orders || orders.json.items || [];
  log('buyer-orders', { n: items.length, list: items.map(o => ({ number: o.order_number, status: o.status, id8: (o.id || '').slice(0, 8) })) });
  const [o0, o1] = items;
  if (!o0 || !o1) { find('P1', 'setup failed: <2 orders visible to buyer', { n: items.length }); }
  else {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage(); p.on('pageerror', e => out.errors.push('gating2: ' + String(e)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate((t) => { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); }, sToken);
    await p.goto(BASE + '/commerce.html?view=seller&tab=orders', { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(4000);
    const manage = async (num) => {
      const ok = await p.evaluate((n) => {
        const rows = [...document.querySelectorAll('#suite-main tr')];
        const row = rows.find(r => r.innerText.includes(n));
        if (!row) return 'no-row';
        const b = [...row.querySelectorAll('button')].find(x => /manage/i.test(x.textContent));
        if (!b) return 'no-manage-btn';
        b.click(); return 'clicked';
      }, num);
      await p.waitForTimeout(2500);
      const modal = await p.evaluate(() => {
        const d = document.querySelector('dialog[open]');
        if (!d) return { open: false };
        return { open: true, title: (d.innerText.split('\n')[0] || '').slice(0, 120),
          btns: [...d.querySelectorAll('button')].map(b => b.textContent.trim()).filter(Boolean),
          selects: [...d.querySelectorAll('select')].map(s => [...s.options].map(o => o.textContent.trim())),
          uuidInTitle: /[0-9a-f]{8}-[0-9a-f]{4}/i.test((d.innerText.split('\n')[0] || '')),
          uuidAnywhere: (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(d.innerText) || [])[0] || null,
          head600: d.innerText.slice(0, 600).replace(/\n/g, ' | '),
          note: (d.innerText.match(/Already shipped[^\n]*/i) || [])[0] || null };
      });
      return { ok, modal };
    };
    let r = await manage(o0.order_number);
    log('manage-placed', r);
    const conf = await p.evaluate(() => { const b = [...document.querySelectorAll('dialog[open] button')].find(x => /confirm order/i.test(x.textContent)); if (b) { b.click(); return true; } return false; });
    await p.waitForTimeout(2500); log('confirm-click', { conf });
    r = await manage(o0.order_number);
    log('manage-confirmed', r);
    const ship = await p.evaluate(() => { const b = [...document.querySelectorAll('dialog[open] button')].find(x => /mark shipped/i.test(x.textContent)); if (b) { b.click(); return true; } return false; });
    await p.waitForTimeout(2000);
    const shipForm = await p.evaluate(() => {
      const d = document.querySelector('dialog[open]'); if (!d) return 'no-dialog';
      const ins = [...d.querySelectorAll('input')];
      const tr = ins.find(i => /track/i.test((i.placeholder || '') + (i.name || '') + (i.id || '')));
      if (tr) { tr.value = 'L24B4TRK001'; tr.dispatchEvent(new Event('input', { bubbles: true })); }
      const btn = [...d.querySelectorAll('button')].find(x => /save status/i.test(x.textContent));
      if (btn) { btn.click(); return 'submitted btn=' + btn.textContent.trim() + ' tracking=' + (tr ? tr.value : 'none'); }
      return 'no-submit-btn inputs=' + ins.map(i => i.name || i.id || i.placeholder).join(',');
    });
    await p.waitForTimeout(3000);
    log('ship-ui', { ship, shipForm });
    const st = await api(`/seller/orders/${o0.id}`, 'GET', null, sToken);
    log('order0-status-api', { status: st.status, s: (st.json.data || st.json)?.status });
    r = await manage(o0.order_number);
    log('manage-shipped', r);
    const btns = (r.modal.btns || []).join(' | ');
    if (/cancel order/i.test(btns)) find('P1', 'shipped order still offers Cancel in UI', { btns });
    else log('gating-shipped-cancel-absent', { pass: true });
    if (/mark shipped/i.test(btns)) find('P2', 'shipped order still offers Mark shipped in UI', { btns });
    if (/cancel/i.test(JSON.stringify(r.modal.selects || []))) find('P1', 'shipped order dropdown still offers Cancelled', { selects: r.modal.selects });
    else log('gating-shipped-dropdown', { pass: true, selects: r.modal.selects });
    if (r.modal.uuidInTitle) find('P2', 'Manage modal title shows raw UUID', { title: r.modal.title });
    await p.screenshot({ path: OUT + 'l24b2-shipped-modal-1280.png' });
    await p.evaluate(() => { const d = document.querySelector('dialog[open]'); if (d) d.close(); });
    const r1 = await manage(o1.order_number);
    log('manage-placed-2nd', r1);
    const b1 = (r1.modal.btns || []).join(' | ');
    if (!/cancel order/i.test(b1)) find('P2', 'placed order lost Cancel option', { btns: b1 });
    if (!/mark shipped/i.test(b1)) find('P2', 'placed order lost Mark shipped option', { btns: b1 });
    // identify the two 40h filter inputs
    await p.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(4000);
    const inputs = await p.evaluate(() => [...document.querySelectorAll('#suite-main input')].filter(e => e.getBoundingClientRect().width > 0).map(e => {
      const r = e.getBoundingClientRect(); const cs = getComputedStyle(e);
      return { name: e.name || e.id, ph: e.placeholder || '', cls: (e.className || '').toString().slice(0, 60), w: Math.round(r.width), h: Math.round(r.height), minH: cs.minHeight, height: cs.height, inFilters: !!e.closest('.seller-filters'), parentCls: (e.parentElement?.className || '').toString().slice(0, 60) };
    }));
    log('seller-inputs-products-tab', inputs);
    const small40 = inputs.filter(i => i.h < 44);
    if (small40.length) find('P2', 'seller filter/search inputs <44px', small40);
    await ctx.close();
  }
  // cleanup
  if (o1) { const c = await api(`/seller/orders/${o1.id}/status`, 'PATCH', { status: 'cancelled' }, sToken); log('cleanup-cancel-order1', { status: c.status }); }
  const lg = await api('/auth/login', 'POST', { email: EMAIL, password: PASS });
  const tk = (lg.json.data && lg.json.data.token) || lg.json.token;
  if (tk) { const d = await api('/auth/account', 'DELETE', { password: PASS }, tk); log('cleanup-buyer', { status: d.status, body: JSON.stringify(d.json).slice(0, 150) }); }
  fs.writeFileSync(OUT + 'l24b4-gating.json', JSON.stringify(out, null, 2));
  console.log('DONE findings:', out.findings.length, 'errors:', out.errors.length);
  await browser.close();
})().catch(e => { console.error('FATAL', e); fs.writeFileSync(OUT + 'l24b4-gating.json', JSON.stringify(out, null, 2)); process.exit(1); });
