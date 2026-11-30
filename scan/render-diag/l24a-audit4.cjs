/* L24-A final probe 4 (own work): tracking with CORRECT field tracking_number;
   PDP tabs (reviews -> Write a review -> post; Q&A -> ask -> verify);
   PDP Save to wishlist button; Eva send; auth dialog BN patient probe. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const fs = require('fs');
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const DIR = '/home/hatch/workspace/nook/scan/render-diag';
const EMAIL = 'l24a4-buyer@nook.test';
const PASS = 'L24aBuyer!1';
const PDP = '00a854be-6820-46db-b84c-54d3145599dd';
const out = { sections: {}, findings: [], errors: [] };
function log(k, d) { out.sections[k] = d; console.log(k, JSON.stringify(d).slice(0, 1400)); }
function find(sev, title, detail) { out.findings.push({ sev, title, detail }); console.log('FIND', sev, title, JSON.stringify(detail).slice(0, 600)); }
async function api(path, method, body, token) {
  const res = await fetch(API + path, { method: method || 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let json; try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 200) }; }
  return { status: res.status, json };
}
(async () => {
  const lg0 = await api('/auth/login', 'POST', { email: EMAIL, password: PASS });
  const tk0 = (lg0.json.data && lg0.json.data.token) || lg0.json.token;
  if (tk0) { const d0 = await api('/auth/account', 'DELETE', { password: PASS }, tk0); log('cleanup-leftover', { status: d0.status }); }
  const reg = await api('/auth/register', 'POST', { name: 'L24A4 Buyer', email: EMAIL, password: PASS, phone: '01712345678' });
  const token = (reg.json.data && reg.json.data.token) || reg.json.token;
  const sLogin = await api('/auth/login', 'POST', { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const sToken = (sLogin.json.data && sLogin.json.data.token) || sLogin.json.token;
  const addr = await api('/addresses', 'POST', { label: 'Home', recipient: 'L24A4 Buyer', phone: '01712345678', address_line: 'House 12, Road 5, Dhanmondi', city: 'Dhaka', state: 'Dhaka', country: 'Bangladesh', postal_code: '1205', is_default: true }, token);
  const addrId = addr.json.data?.id;
  const prod = await api('/products/' + PDP, 'GET', null, token);
  const vL = (prod.json.data?.variants || []).find(v => v.size === 'L' || v.name === 'L');
  await api('/cart', 'POST', { product_id: PDP, variant_id: vL?.id, quantity: 1 }, token);
  const chk = await api('/checkout', 'POST', { address_id: addrId, payment_method: 'cod', coupon_codes: [] }, token);
  log('place-order', { status: chk.status });
  const orders = await api('/orders', 'GET', null, token);
  const order = (orders.json.data?.items || orders.json.items || []).find(o => o.status === 'placed');
  log('order', { number: order?.order_number, id: order?.id });
  // ship with CORRECT field name
  const ship = await api(`/seller/orders/${order.id}/status`, 'PATCH', { status: 'shipped', tracking_number: 'L24A4TRK004', courier: 'Pathao' }, sToken);
  log('ship-correct-field', { status: ship.status, body: JSON.stringify(ship.json).slice(0, 300) });
  const detailApi = await api('/orders/' + order.id, 'GET', null, token);
  log('order-detail-api', { carrier: detailApi.json.data?.carrier, tracking_number: detailApi.json.data?.tracking_number, status: detailApi.json.data?.status });

  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  async function newCtx(w, lang) {
    const ctx = await browser.newContext({ viewport: { width: w, height: w < 500 ? 844 : 900 }, hasTouch: w < 500, isMobile: w < 500 });
    const p = await ctx.newPage();
    p.on('pageerror', e => out.errors.push(String(e).slice(0, 200)));
    p.on('dialog', d => d.accept());
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate(([t, l]) => { try { if (t) localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); if (l) localStorage.setItem('nook-market-store-language', l); } catch (e) {} }, [token, lang || null]);
    return { ctx, p };
  }
  const shot = (p, n) => p.screenshot({ path: `${DIR}/${n}.png` }).catch(() => {});

  // ---- track modal with real tracking number ----
  {
    const { ctx, p } = await newCtx(390, 'en');
    await p.goto(BASE + '/commerce.html?view=order&id=' + order.id, { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4000);
    const det = await p.evaluate(() => ({ hasTracking: document.body.innerText.includes('L24A4TRK004'), snippet: (document.body.innerText.match(/Tracking[^\n]*/i) || ['none'])[0] }));
    log('order-detail-page-tracking', det);
    await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /^track order/i.test(x.textContent.trim())); if (b) b.click(); });
    await p.waitForTimeout(2500);
    const modal = await p.evaluate(() => { const d = document.querySelector('dialog[open], #panel, #suite-dialog'); return d ? d.innerText.slice(0, 450).replace(/\n/g, ' | ') : 'no-modal'; });
    log('track-modal-real', { hasNumber: /L24A4TRK004/.test(modal), modal });
    if (!/L24A4TRK004/.test(modal)) find('P1', 'track modal hides tracking number even when stored', { modal: modal.slice(0, 300) });
    await shot(p, 'l24a4-track-modal-390');
    await ctx.close();
  }
  // deliver, then PDP tabs
  const del = await api(`/seller/orders/${order.id}/status`, 'PATCH', { status: 'delivered' }, sToken);
  log('deliver', { status: del.status });
  {
    const { ctx, p } = await newCtx(1280, 'en');
    await p.goto(BASE + '/commerce.html?view=product&id=' + PDP, { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4500);
    // wishlist: "Save to wishlist" text button
    const wl = await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /save to wishlist/i.test(x.textContent)); if (b) { b.click(); return b.textContent.trim(); } return null; });
    await p.waitForTimeout(2000);
    const wlApi = await api('/wishlist', 'GET', null, token);
    log('pdp-save-wishlist', { clicked: wl, api: JSON.stringify(wlApi.json).slice(0, 250) });
    const wlItems = wlApi.json.items || wlApi.json.data || [];
    if (wl && !wlItems.length) find('P2', '"Save to wishlist" clicked but wishlist API empty', { clicked: wl });
    if (!wl) find('P2', 'no "Save to wishlist" button on PDP', {});
    // reviews tab
    const tabClick = await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /Customer Reviews \(\d+\)/.test(x.textContent)); if (b) { b.click(); return b.textContent.trim(); } return null; });
    await p.waitForTimeout(3000);
    const revState = await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /write a review/i.test(x.textContent)); return b ? { found: true, disabled: b.disabled } : { found: false }; });
    log('reviews-tab', { tabClick, ...revState });
    if (revState.found && !revState.disabled) {
      await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /write a review/i.test(x.textContent)); b.click(); });
      await p.waitForTimeout(2000);
      const form = await p.evaluate(() => !!document.querySelector('form[data-form="review"]'));
      if (form) {
        await p.evaluate(() => { const f = document.querySelector('form[data-form="review"]'); f.querySelector('select[name="stars"]').value = '5'; f.querySelector('input[name="title"]').value = 'L24A4 great sweater'; const ta = f.querySelector('textarea[name="copy"]'); ta.value = 'L24A4 review: good quality, fits true to size, fast delivery.'; ta.dispatchEvent(new Event('input', { bubbles: true })); f.querySelector('button[type="submit"]').click(); });
        await p.waitForTimeout(3000);
        const after = await p.evaluate(() => ({ hasMine: document.body.innerText.includes('L24A4 review'), count: (document.body.innerText.match(/Customer Reviews \((\d+)\)/) || [])[1] || null }));
        log('review-posted', after);
        if (!after.hasMine) find('P2', 'review submitted but not visible on PDP', after);
      } else log('review-form', { form: false });
    } else if (revState.found && revState.disabled) find('P2', '"Write a review" still disabled after delivered order', revState);
    else find('P2', 'no "Write a review" button in reviews tab after delivered order', revState);
    // Q&A tab
    const qaTab = await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /Questions & Answers/.test(x.textContent)); if (b) { b.click(); return b.textContent.trim(); } return null; });
    await p.waitForTimeout(3000);
    const qaForm = await p.evaluate(() => !!document.querySelector('form[data-form="qa-ask"]'));
    log('qa-tab', { qaTab, formPresent: qaForm });
    if (qaForm) {
      await p.evaluate(() => { const f = document.querySelector('form[data-form="qa-ask"]'); f.querySelector('textarea[name="question"]').value = 'L24A4 question: is this machine washable?'; f.querySelector('button[type="submit"]').click(); });
      await p.waitForTimeout(3000);
      const qaAfter = await p.evaluate(() => ({ hasMine: document.body.innerText.includes('L24A4 question') }));
      log('qa-posted', qaAfter);
      if (!qaAfter.hasMine) find('P2', 'question submitted but not visible on PDP', qaAfter);
    } else find('P2', 'Q&A tab opened but no ask form', { qaTab });
    await shot(p, 'l24a4-pdp-tabs-1280');
    await ctx.close();
  }

  // ---- Eva send ----
  {
    const { ctx, p } = await newCtx(1280, 'en');
    await p.goto(BASE + '/commerce.html?view=help&section=eva', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4000);
    const asked = await p.evaluate(() => {
      const inp = [...document.querySelectorAll('input, textarea')].find(i => (i.placeholder || '').includes('Type your question') && i.getBoundingClientRect().width > 0);
      if (!inp) return { asked: false };
      inp.value = 'How do I track my order?'; inp.dispatchEvent(new Event('input', { bubbles: true }));
      const b = [...document.querySelectorAll('button')].find(x => /send/i.test(x.textContent) && x.getBoundingClientRect().width > 0);
      if (b) { b.click(); return { asked: true, via: 'send-btn' }; }
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      return { asked: true, via: 'enter' };
    });
    await p.waitForTimeout(5000);
    const ans = await p.evaluate(() => { const t = document.body.innerText; return { hasQ: t.includes('How do I track my order?'), hasAnswer: /track/i.test(t.slice(t.indexOf('How do I track') + 30, t.indexOf('How do I track') + 600)), tail: t.slice(-500).replace(/\n/g, ' | ') }; });
    log('eva-ask', { ...asked, ...ans });
    if (asked.asked && !ans.hasQ) find('P2', 'Eva question not shown after send', ans);
    await shot(p, 'l24a4-eva-1280');
    await ctx.close();
  }

  // ---- auth dialog BN, patient ----
  for (const lang of ['bn', 'en']) {
    const { ctx, p } = await newCtx(1280, lang, null);
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    let seen = null;
    for (let i = 0; i < 24; i++) {
      seen = await p.evaluate(() => /Sign in|সাইন ইন/.test(document.body.innerText));
      if (seen) break;
      await p.waitForTimeout(500);
    }
    const clicked = await p.evaluate(() => { const b = [...document.querySelectorAll('button, a')].find(x => /sign in|সাইন ইন/i.test(x.textContent) && x.getBoundingClientRect().width > 0); if (b) { b.click(); return b.textContent.trim().slice(0, 60); } return null; });
    await p.waitForTimeout(4000);
    const dlg = await p.evaluate(() => {
      const d = document.querySelector('dialog[open]');
      return { dialogOpen: !!d, title: (document.getElementById('panel-title')?.textContent || document.getElementById('modal-title')?.textContent || '').trim(), dialogText: d ? d.innerText.slice(0, 300).replace(/\n/g, ' | ') : '' };
    });
    log('auth-dialog-patient-' + lang, { signinTextSeen: seen, clicked, ...dlg });
    if (lang === 'bn') await shot(p, 'l24a4-auth-bn-1280');
    if (lang === 'bn' && /Sign in to Nook/.test(dlg.title || dlg.dialogText || '')) find('P2', 'auth dialog title untranslated in BN', { title: dlg.title });
    await ctx.close();
  }

  // cleanup buyer4
  const lg = await api('/auth/login', 'POST', { email: EMAIL, password: PASS });
  const tk = (lg.json.data && lg.json.data.token) || lg.json.token;
  if (tk) { const d = await api('/auth/account', 'DELETE', { password: PASS }, tk); log('cleanup-buyer4', { status: d.status, body: JSON.stringify(d.json).slice(0, 200) }); }
  fs.writeFileSync(DIR + '/l24a-audit4.json', JSON.stringify(out, null, 2));
  console.log('DONE4 findings:', out.findings.length, 'errors:', out.errors.length);
  await browser.close();
})().catch(e => { console.error('FATAL4', e); fs.writeFileSync(DIR + '/l24a-audit4.json', JSON.stringify(out, null, 2)); process.exit(1); });
