/* L24 F2 (this worker) verify: item1 adminq/q 44px EN+BN @1280/@390;
   item2 sidebar Customers duplication (EN+BN); re-verify shipped-cancel
   gating + notifications 0 UUIDs. Own filenames (l24fix2-verify2.*) so as
   not to clobber the sibling worker's l24fix2-verify.* evidence. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const fs = require('fs');
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const OUT = '/home/hatch/workspace/nook/scan/render-diag/l24fix2-verify2.json';
const EMAIL = 'l24fix2-buyer@nook.test';
const PASS = 'L24F2Buyer!1';
const PDP = '00a854be-6820-46db-b84c-54d3145599dd';
const out = { errors: [], results: {}, gating: {}, notif: {}, pass: null };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, method, body, token) {
  const res = await fetch(API + path, { method: method || 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 300) }; }
  return { status: res.status, json: j };
}
const measure = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return { h: Math.round(r.height), w: Math.round(r.width), minH: cs.minHeight }; };
(async () => {
  const demo = await api('/auth/login', 'POST', { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const tok = demo.json.data?.token;
  out.demoLogin = demo.status;
  if (!tok) throw new Error('demo login failed');
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  let allPass = true;
  const check = (label, ok, detail) => { if (!ok) allPass = false; console.log(ok ? 'PASS' : 'FAIL', label, JSON.stringify(detail ?? '')); };
  // ---- Part A+B: heights + sidebar, EN/BN x 1280/390 ----
  for (const lang of ['en', 'bn']) {
    for (const width of [1280, 390]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 } });
      await ctx.addInitScript((a) => { try { localStorage.setItem('nook-token', a.t); localStorage.setItem('nook-market-store-language', a.l); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, { t: tok, l: lang });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => out.errors.push(lang + '/' + width + ' pageerror:' + String(e).slice(0, 200)));
      await page.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' });
      await sleep(3500);
      const prod = await page.evaluate((mfn) => {
        const m = eval('(' + mfn + ')');
        const navs = [...document.querySelectorAll('.seller-sidebar nav')].map((n) => ({ heading: (n.querySelector('p') || {}).textContent?.trim(), items: [...n.querySelectorAll('a')].map((a) => a.textContent.trim()) }));
        return {
          adminq: m(document.querySelector('input[name="adminq"]')),
          q: m(document.querySelector('.seller-filters input[name="q"]')),
          catSelect: m(document.querySelector('.seller-filters select[name="cat"]')),
          statusSelect: m(document.querySelector('.seller-filters select[name="status"]')),
          addProduct: m(document.querySelector('[data-do="seller-product-edit"]')),
          rowBtn: m(document.querySelector('.seller-content .commerce-table button, .seller-content table button')),
          sidebar: navs,
        };
      }, measure.toString());
      out.results[lang + '-' + width] = { products: prod };
      check(lang + '/' + width + ' adminq==44', prod.adminq && prod.adminq.h === 44, prod.adminq);
      check(lang + '/' + width + ' q==44', prod.q && prod.q.h === 44, prod.q);
      check(lang + '/' + width + ' selects/add/row>=44', [prod.catSelect, prod.statusSelect, prod.addProduct, prod.rowBtn].every((v) => v && v.h >= 44), { cat: prod.catSelect, st: prod.statusSelect, add: prod.addProduct, row: prod.rowBtn });
      const custNav = prod.sidebar.find((n) => /customers|গ্রাহক/i.test(n.heading || ''));
      const dup = custNav ? custNav.items.filter((i) => i === custNav.heading).length : -1;
      check(lang + '/' + width + ' no sidebar item duplicates its section heading', dup === 0, { heading: custNav?.heading, items: custNav?.items });
      if (lang === 'en' && width === 1280) await page.screenshot({ path: '/home/hatch/workspace/nook/scan/render-diag/l24fix2-products-1280b.png' });
      // customers tab: h1 + inner h2 + screenshot (EN 1280 only)
      await page.goto(BASE + '/commerce.html?view=seller&tab=customers', { waitUntil: 'domcontentloaded' });
      await sleep(3000);
      const cust = await page.evaluate(() => ({ h1: document.querySelector('.seller-content h1')?.textContent?.trim(), h2: document.querySelector('.seller-content h2')?.textContent?.trim(), sidebarActive: document.querySelector('.seller-sidebar a[aria-current="page"]')?.textContent?.trim() }));
      out.results[lang + '-' + width].customersTab = cust;
      if (lang === 'en' && width === 1280) await page.screenshot({ path: '/home/hatch/workspace/nook/scan/render-diag/l24fix2-customers-1280.png' });
      if (lang === 'bn' && width === 1280) await page.screenshot({ path: '/home/hatch/workspace/nook/scan/render-diag/l24fix2-customers-1280-bn.png' });
      await ctx.close();
    }
  }
  // ---- Part C: gating re-verify (EN 1280) ----
  const lg0 = await api('/auth/login', 'POST', { email: EMAIL, password: PASS });
  const tok0 = lg0.json.data?.token;
  if (tok0) await api('/auth/account', 'DELETE', { password: PASS }, tok0);
  const reg = await api('/auth/register', 'POST', { name: 'L24F2 Buyer', email: EMAIL, password: PASS, phone: '01712345678' });
  const btok = reg.json.data?.token;
  out.gating.register = reg.status;
  if (btok) {
    const addr = await api('/addresses', 'POST', { label: 'Home', recipient: 'L24F2 Buyer', phone: '01712345678', address_line: 'House 12, Road 5, Dhanmondi', city: 'Dhaka', state: 'Dhaka', country: 'Bangladesh', postal_code: '1205', is_default: true }, btok);
    const prod = await api('/products/' + PDP, 'GET', null, btok);
    const variants = prod.json.data?.variants || prod.json.variants || [];
    const varL = variants.find((v) => v.size === 'L' || v.name === 'L');
    await api('/cart', 'POST', { product_id: PDP, variant_id: varL?.id, quantity: 1 }, btok);
    const placed = await api('/checkout', 'POST', { address_id: addr.json.data?.id, phone: '01712345678', payment_method: 'cod' }, btok);
    const ord = placed.json.data?.orders?.[0];
    out.gating.order = { status: placed.status, number: ord?.order_number };
    if (ord) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const p = await ctx.newPage();
      p.on('pageerror', (e) => out.errors.push('gating pageerror:' + String(e).slice(0, 200)));
      await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      await p.evaluate((t) => { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); }, tok);
      await p.goto(BASE + '/commerce.html?view=seller&tab=orders', { waitUntil: 'domcontentloaded' });
      await sleep(4000);
      const openManage = async (num) => {
        const ok = await p.evaluate((n) => {
          const row = [...document.querySelectorAll('#suite-main tr')].find((r) => r.innerText.includes(n));
          if (!row) return 'no-row';
          const b = [...row.querySelectorAll('button')].find((x) => /manage/i.test(x.textContent));
          if (!b) return 'no-manage-btn'; b.click(); return 'clicked';
        }, num);
        await sleep(2500);
        const modal = await p.evaluate(() => {
          const d = document.querySelector('dialog[open]'); if (!d) return { open: false };
          const fullUuid = (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(d.innerText) || [])[0] || null;
          return { open: true, title: (d.innerText.split('\n')[0] || '').slice(0, 120), btns: [...d.querySelectorAll('button')].map((b) => b.textContent.trim()).filter(Boolean), selects: [...d.querySelectorAll('select')].map((s) => [...s.options].map((o) => o.textContent.trim())), fullUuid, note: (d.innerText.match(/Already shipped[^\n]*/i) || [])[0] || null };
        });
        return { ok, modal };
      };
      let r = await openManage(ord.order_number);
      out.gating.managePlaced = r;
      check('gating placed offers Cancel', /cancel order/i.test((r.modal.btns || []).join(' ')), r.modal.btns);
      await p.evaluate(() => { const b = [...document.querySelectorAll('dialog[open] button')].find((x) => /confirm order/i.test(x.textContent)); if (b) b.click(); });
      await sleep(2500);
      // Confirm closes the dialog: re-open Manage on the now-confirmed order before shipping.
      r = await openManage(ord.order_number);
      out.gating.manageConfirmed = r;
      check('gating confirmed still offers Mark shipped + Cancel', /mark shipped/i.test((r.modal.btns || []).join(' ')) && /cancel order/i.test((r.modal.btns || []).join(' ')), r.modal.btns);
      await p.evaluate(() => { const b = [...document.querySelectorAll('dialog[open] button')].find((x) => /mark shipped/i.test(x.textContent)); if (b) b.click(); });
      await sleep(2000);
      const shipTitle = await p.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? (d.innerText.split('\n')[0] || '').slice(0, 140) : 'no-dialog'; });
      out.gating.shipModalTitle = shipTitle;
      const submitted = await p.evaluate(() => {
        const f = document.querySelector('dialog[open] form[data-form="seller-ship"]');
        if (!f) return 'no-ship-form';
        const tr = f.querySelector('input[name="tracking"]');
        if (tr) { tr.value = 'L24F2TRK001'; tr.dispatchEvent(new Event('input', { bubbles: true })); }
        const btn = f.querySelector('button.solid') || [...f.querySelectorAll('button')][0];
        if (!btn) return 'no-submit'; btn.click(); return 'clicked ' + btn.textContent.trim();
      });
      await sleep(3500);
      out.gating.shipSubmit = submitted;
      const st = await api('/seller/orders/' + ord.id, 'GET', null, tok);
      const status = (st.json.data || st.json)?.status;
      out.gating.shippedStatus = status;
      check('gating order reached shipped', status === 'shipped', { status });
      r = await openManage(ord.order_number);
      out.gating.manageShipped = r;
      const btns = (r.modal.btns || []).join(' | ');
      check('gating shipped: NO Cancel order', !/cancel order/i.test(btns), r.modal.btns);
      check('gating shipped: NO Mark shipped', !/mark shipped/i.test(btns), r.modal.btns);
      check('gating shipped: offers Mark delivered', /mark delivered/i.test(btns), r.modal.btns);
      check('gating shipped: offers Issue refund', /issue refund/i.test(btns), r.modal.btns);
      check('gating shipped: offers Message buyer + Print packing slip', /message buyer/i.test(btns) && /print packing slip/i.test(btns), r.modal.btns);
      const statusOpts = (r.modal.selects || [])[0] || [];
      check('gating shipped: dropdown [shipped, delivered] only', statusOpts.length === 2 && !statusOpts.some((o) => /cancel/i.test(o)) && /shipped/i.test(statusOpts[0]) && /delivered/i.test(statusOpts[1]), statusOpts);
      check('gating shipped: no raw UUID in modal', !r.modal.fullUuid, { fullUuid: r.modal.fullUuid });
      check('gating shipped: already-shipped note present', !!r.modal.note, { note: r.modal.note });
      await p.screenshot({ path: '/home/hatch/workspace/nook/scan/render-diag/l24fix2-shipped-modal-1280.png' });
      // ---- notifications: load all, scan for UUIDs ----
      await p.goto(BASE + '/commerce.html?view=seller&tab=notifications', { waitUntil: 'domcontentloaded' });
      await sleep(3500);
      for (let i = 0; i < 12; i++) {
        const clicked = await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find((x) => /load older notifications/i.test(x.textContent)); if (!b || b.disabled) return false; b.click(); return true; });
        if (!clicked) break;
        await sleep(1800);
      }
      const notif = await p.evaluate(() => {
        const txt = document.querySelector('.seller-content')?.innerText || '';
        const uuids = txt.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || [];
        const nks = txt.match(/NK-\d{8}-\d{4}/g) || [];
        const rows = document.querySelectorAll('.seller-content .seller-note').length;
        return { rows, uuidCount: uuids.length, uuidSample: uuids.slice(0, 3), nkCount: nks.length, nkSample: nks.slice(0, 3) };
      });
      out.notif = notif;
      check('notifications: 0 UUIDs', notif.uuidCount === 0, notif);
      check('notifications: NK numbers present', notif.nkCount > 0, { nkCount: notif.nkCount });
      await p.screenshot({ path: '/home/hatch/workspace/nook/scan/render-diag/l24fix2-notifications-1280.png' });
      await ctx.close();
    }
    const lg = await api('/auth/login', 'POST', { email: EMAIL, password: PASS });
    const tk = lg.json.data?.token;
    if (tk) { const d = await api('/auth/account', 'DELETE', { password: PASS }, tk); out.gating.cleanup = { status: d.status, body: JSON.stringify(d.json).slice(0, 150) }; }
  }
  out.pass = allPass && out.errors.length === 0;
  await browser.close();
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log('OVERALL', out.pass ? 'PASS' : 'FAIL', 'errors:', out.errors.length, 'wrote', OUT);
})().catch((e) => { console.error('FATAL', e); fs.writeFileSync(OUT, JSON.stringify(out, null, 2)); process.exit(1); });
