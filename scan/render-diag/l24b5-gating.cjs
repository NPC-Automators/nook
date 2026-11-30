/* L24-B final gating probe: ship via the seller-ship modal (submit button text is
   "Mark shipped", not "Save status"), then reopen Manage on the SHIPPED order. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const fs = require('fs');
const EXE = '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const EMAIL = 'l24b5-buyer@nook.test';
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
  if (tok0) await api('/auth/account', 'DELETE', { password: PASS }, tok0);
  const reg = await api('/auth/register', 'POST', { name: 'L24B5 Buyer', email: EMAIL, password: PASS, phone: '01712345678' });
  const token = (reg.json.data && reg.json.data.token) || reg.json.token;
  const addr = await api('/addresses', 'POST', { label: 'Home', recipient: 'L24B5 Buyer', phone: '01712345678', address_line: 'House 12, Road 5, Dhanmondi', city: 'Dhaka', state: 'Dhaka', country: 'Bangladesh', postal_code: '1205', is_default: true }, token);
  const prod = await api('/products/' + PDP, 'GET', null, token);
  const variants = prod.json.data?.variants || prod.json.variants || [];
  const varL = variants.find(v => v.size === 'L' || v.name === 'L');
  await api('/cart', 'POST', { product_id: PDP, variant_id: varL?.id, quantity: 1 }, token);
  const placed = await api('/checkout', 'POST', { address_id: addr.json.data?.id, phone: '01712345678', payment_method: 'cod' }, token);
  const ord = placed.json.data?.orders?.[0];
  log('order', { status: placed.status, number: ord?.order_number, id8: (ord?.id || '').slice(0, 8) });
  if (!ord) { find('P1', 'setup: no order placed', {}); }
  else {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage(); p.on('pageerror', e => out.errors.push('ship5: ' + String(e)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate((t) => { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); }, sToken);
    await p.goto(BASE + '/commerce.html?view=seller&tab=orders', { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(4000);
    const openManage = async (num) => {
      const ok = await p.evaluate((n) => {
        const row = [...document.querySelectorAll('#suite-main tr')].find(r => r.innerText.includes(n));
        if (!row) return 'no-row';
        const b = [...row.querySelectorAll('button')].find(x => /manage/i.test(x.textContent));
        if (!b) return 'no-manage-btn'; b.click(); return 'clicked';
      }, num);
      await p.waitForTimeout(2500);
      const modal = await p.evaluate(() => {
        const d = document.querySelector('dialog[open]'); if (!d) return { open: false };
        const fullUuid = (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(d.innerText) || [])[0] || null;
        return { open: true, title: (d.innerText.split('\n')[0] || '').slice(0, 120),
          btns: [...d.querySelectorAll('button')].map(b => b.textContent.trim()).filter(Boolean),
          selects: [...d.querySelectorAll('select')].map(s => [...s.options].map(o => o.textContent.trim())),
          fullUuid, note: (d.innerText.match(/Already shipped[^\n]*/i) || [])[0] || null };
      });
      return { ok, modal };
    };
    let r = await openManage(ord.order_number);
    log('manage-placed', r);
    await p.evaluate(() => { const b = [...document.querySelectorAll('dialog[open] button')].find(x => /confirm order/i.test(x.textContent)); if (b) b.click(); });
    await p.waitForTimeout(2500);
    r = await openManage(ord.order_number);
    log('manage-confirmed', r);
    // click Mark shipped -> ship modal
    await p.evaluate(() => { const b = [...document.querySelectorAll('dialog[open] button')].find(x => /mark shipped/i.test(x.textContent)); if (b) b.click(); });
    await p.waitForTimeout(2000);
    const shipModal = await p.evaluate(() => {
      const d = document.querySelector('dialog[open]'); if (!d) return { open: false };
      return { open: true, title: (d.innerText.split('\n')[0] || '').slice(0, 140),
        forms: [...d.querySelectorAll('form')].map(f => f.getAttribute('data-form')),
        btns: [...d.querySelectorAll('button')].map(b => b.textContent.trim()).filter(Boolean),
        fullUuid: (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(d.innerText) || [])[0] || null };
    });
    log('ship-modal', shipModal);
    if (shipModal.fullUuid) find('P2', 'ship dialog shows raw UUID', shipModal);
    // fill tracking + submit via the form's solid button
    const submitted = await p.evaluate(() => {
      const f = document.querySelector('dialog[open] form[data-form="seller-ship"]');
      if (!f) return 'no-ship-form';
      const tr = f.querySelector('input[name="tracking"]');
      if (tr) { tr.value = 'L24B5TRK001'; tr.dispatchEvent(new Event('input', { bubbles: true })); }
      const btn = f.querySelector('button.solid') || [...f.querySelectorAll('button')][0];
      if (!btn) return 'no-submit';
      btn.click(); return 'clicked ' + btn.textContent.trim();
    });
    await p.waitForTimeout(3500);
    log('ship-submit', { submitted });
    const st = await api(`/seller/orders/${ord.id}`, 'GET', null, sToken);
    const status = (st.json.data || st.json)?.status;
    log('order-status-api', { status: st.status, s: status });
    if (status !== 'shipped') find('P1', 'ship via UI did not reach shipped status', { status });
    else {
      r = await openManage(ord.order_number);
      log('manage-shipped', r);
      const btns = (r.modal.btns || []).join(' | ');
      if (/cancel order/i.test(btns)) find('P1', 'REGRESSION: shipped order still offers Cancel in UI', { btns });
      else log('gating-shipped-cancel-absent', { pass: true });
      if (/mark shipped/i.test(btns)) find('P2', 'shipped order still offers Mark shipped in UI', { btns });
      else log('gating-shipped-markshipped-absent', { pass: true });
      if (/cancel/i.test(JSON.stringify(r.modal.selects || []))) find('P1', 'REGRESSION: shipped order dropdown still offers Cancelled', { selects: r.modal.selects });
      else log('gating-shipped-dropdown', { pass: true, selects: r.modal.selects });
      if (r.modal.fullUuid) find('P2', 'Manage modal on shipped order shows raw UUID', { uuid: r.modal.fullUuid });
      else log('gating-shipped-no-uuid', { pass: true });
      if (!r.modal.note) find('P3', 'shipped order Manage modal lacks the already-shipped explanation note', { btns });
      await p.screenshot({ path: OUT + 'l24b5-shipped-modal-1280.png' });
    }
    await ctx.close();
  }
  const lg = await api('/auth/login', 'POST', { email: EMAIL, password: PASS });
  const tk = (lg.json.data && lg.json.data.token) || lg.json.token;
  if (tk) { const d = await api('/auth/account', 'DELETE', { password: PASS }, tk); log('cleanup-buyer', { status: d.status, body: JSON.stringify(d.json).slice(0, 150) }); }
  fs.writeFileSync(OUT + 'l24b5-gating.json', JSON.stringify(out, null, 2));
  console.log('DONE findings:', out.findings.length, 'errors:', out.errors.length);
  await browser.close();
})().catch(e => { console.error('FATAL', e); fs.writeFileSync(OUT + 'l24b5-gating.json', JSON.stringify(out, null, 2)); process.exit(1); });
