/* L24-A buyer audit: re-verify Loop 23 P1/P2/P3 fixes, full buyer flow, EN+BN sweep,
   carry-overs (a) affiliate race, (b) wholesale BN h2s, (c) auth title BN, (d) wholesale BN @390 overflow. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const fs = require('fs');
const EXE = '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const EMAIL = 'l24a-buyer@nook.test';
const AFFEMAIL = 'l24a-aff@nook.test';
const PASS = 'L24aBuyer!1';
const PDP = '00a854be-6820-46db-b84c-54d3145599dd'; // Spykar sweater
const out = { findings: [], checks: {}, errors: [] };
function log(k, d) { out.checks[k] = d; console.log(k, JSON.stringify(d)); }
function find(sev, title, detail) { out.findings.push({ sev, title, detail }); console.log('FIND', sev, title, JSON.stringify(detail)); }
async function api(path, method, body, token) {
  const res = await fetch(API + path, { method: method || 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 200) }; }
  return { status: res.status, json: j };
}
async function cartCount(token) {
  const c = await api('/cart', 'GET', null, token);
  const d = c.json.data || c.json;
  if (typeof d.item_count === 'number') return d.item_count;
  let n = 0; (d.stores || []).forEach(s => (s.lines || []).forEach(() => n++));
  return n;
}
(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });
  // ---- setup: buyer + demo seller tokens
  const reg0 = await api('/auth/login', 'POST', { email: EMAIL, password: PASS });
  const tok0 = (reg0.json.data && reg0.json.data.token) || reg0.json.token;
  if (tok0) { const d0 = await api('/auth/account', 'DELETE', { password: PASS }, tok0); log('cleanup-leftover-buyer', { status: d0.status }); }
  const reg = await api('/auth/register', 'POST', { name: 'L24A Buyer', email: EMAIL, password: PASS, phone: '01712345678' });
  const token = (reg.json.data && reg.json.data.token) || reg.json.token;
  log('register', { status: reg.status, hasToken: !!token });
  const sLogin = await api('/auth/login', 'POST', { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const sToken = (sLogin.json.data && sLogin.json.data.token) || sLogin.json.token;
  log('demo-seller-login', { status: sLogin.status, hasToken: !!sToken });
  if (!token || !sToken) { fs.writeFileSync(OUT + 'l24a-audit.json', JSON.stringify(out, null, 2)); await browser.close(); process.exit(1); }

  // ---- 1. Home/deals quick-add cart re-verify (signed in as demo seller)
  for (const [w, url, name] of [[1280, BASE + '/', 'home-1280'], [1280, BASE + '/?department=deals#catalogue', 'deals-1280']]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
    const p = await ctx.newPage(); p.on('pageerror', e => out.errors.push(name + ': ' + String(e)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate((t) => { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); }, sToken);
    await p.goto(url, { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(4000);
    const before = await cartCount(sToken);
    const probe = await p.evaluate(() => {
      const first = document.querySelector('.product-card');
      if (first) first.scrollIntoView({ block: 'center' });
      return 'scrolled';
    });
    await p.waitForTimeout(600);
    const probe2 = await p.evaluate(() => {
      const cards = [...document.querySelectorAll('.product-card')].slice(0, 8);
      return cards.map(c => {
        const cart = c.querySelector('.card-cart'); if (!cart) return null;
        const r = cart.getBoundingClientRect();
        return { rect: [Math.round(r.width), Math.round(r.height)], centreHit: (() => { const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return el ? (el.className && el.className.toString().slice(0, 40)) + '|' + (el.tagName) : 'null'; })() };
      });
    });
    // hover first card then real click on cart centre
    const box = await p.evaluate(() => { const c = document.querySelector('.product-card .card-cart'); if (!c) return null; const r = c.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
    let clicked = false, urlAfter = null;
    if (box) {
      await p.mouse.move(box.x - 100, box.y); await p.waitForTimeout(400);
      const card = await p.$('.product-card'); if (card) await card.hover();
      await p.waitForTimeout(400);
      const hoverHit = await p.evaluate((b) => { const el = document.elementFromPoint(b.x, b.y); return el ? el.tagName + '.' + String(el.className).slice(0, 50) : 'null'; }, box);
      await p.mouse.click(box.x, box.y); clicked = true; await p.waitForTimeout(2500);
      urlAfter = p.url();
      log('quickadd-' + name, { before, probe: probe2, box, hoverHit, clicked, urlAfter });
    } else log('quickadd-' + name, { before, probe, box: null });
    const after = await cartCount(sToken);
    log('quickadd-result-' + name, { before, after, delta: after - before, navigatedAway: urlAfter !== url && urlAfter !== null });
    if (after - before !== 1) find('P1', 'quick-add cart did not add exactly 1 (' + name + ')', { before, after, urlAfter });
    if (urlAfter && urlAfter !== url) find('P1', 'quick-add click navigated away (' + name + ')', { urlAfter });
    // cleanup cart lines
    const c = await api('/cart', 'GET', null, sToken);
    for (const s of (c.json.data?.stores || [])) for (const l of (s.lines || [])) await api('/cart/' + l.product_id, 'DELETE', null, sToken);
    await ctx.close();
  }
  // ---- 1b. @390 touch tap on home cart
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const p = await ctx.newPage(); p.on('pageerror', e => out.errors.push('home-390: ' + String(e)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate((t) => { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); }, sToken);
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(4000);
    const before = await cartCount(sToken);
    const box = await p.evaluate(() => { const c = document.querySelector('.product-card .card-cart'); if (!c) return null; c.scrollIntoView({ block: 'center' }); const r = c.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
    if (box) { await p.waitForTimeout(500); await p.touchscreen.tap(box.x, box.y); await p.waitForTimeout(2500); }
    const after = await cartCount(sToken);
    log('quickadd-home-390-touch', { before, after, delta: after - before, url: p.url() });
    if (after - before !== 1) find('P1', 'quick-add touch tap did not add exactly 1 @390', { before, after, url: p.url() });
    const c = await api('/cart', 'GET', null, sToken);
    for (const s of (c.json.data?.stores || [])) for (const l of (s.lines || [])) await api('/cart/' + l.product_id, 'DELETE', null, sToken);
    await ctx.close();
  }

  // ---- 2. Touch census re-verify @1280 + @390
  async function census(w, url, name) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
    const p = await ctx.newPage(); p.on('pageerror', e => out.errors.push(name + ': ' + String(e)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate((t) => { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); }, sToken);
    await p.goto(url, { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(4000);
    const m = await p.evaluate(() => {
      const meas = (sel) => [...document.querySelectorAll(sel)].map(e => { const r = e.getBoundingClientRect(); return Math.round(r.height); });
      const vis = (sel) => [...document.querySelectorAll(sel)].filter(e => e.getBoundingClientRect().width > 0).map(e => { const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; });
      return {
        save: vis('.icon-button.save, .save'), resultAction: vis('.result-action'),
        ratingStats: (() => { const b = [...document.querySelectorAll('button')].find(x => /store rating/i.test(x.textContent)); if (!b) return null; const r = b.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; })(),
        hotDeals: (() => { const b = [...document.querySelectorAll('button,a')].find(x => /Hot deals/i.test(x.textContent)); if (!b) return null; const r = b.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; })(),
        header: [...document.querySelectorAll('#market-header button, #market-header a, .market-nav button, .market-nav a')].filter(e => e.getBoundingClientRect().width > 0).map(e => { const r = e.getBoundingClientRect(); return [Math.round(r.height), (e.textContent || '').trim().slice(0, 30), (e.className || '').toString().slice(0, 30)]; }),
        headerSmall: [...document.querySelectorAll('#market-header button, #market-header a, .market-nav button, .market-nav a')].filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height < 44; }).map(e => { const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height), (e.textContent || '').trim().slice(0, 30), (e.className || '').toString().slice(0, 40)]; }),
        cardCart: vis('.card-cart'),
      };
    });
    log('census-' + name, m);
    const small = [];
    (m.save || []).forEach(s => { if (s[1] < 44) small.push('save ' + s); });
    (m.resultAction || []).forEach(s => { if (s[1] < 44) small.push('result-action ' + s); });
    if (m.ratingStats && m.ratingStats[1] < 44) small.push('rating-stats ' + m.ratingStats);
    if (m.hotDeals && m.hotDeals[1] < 44) small.push('hot-deals ' + m.hotDeals);
    (m.headerSmall || []).forEach(h => { small.push('header ' + JSON.stringify(h)); });
    if (small.length) find(w === 1280 ? 'P2' : 'P3', 'controls <44px (' + name + ')', small.slice(0, 12));
    await ctx.close();
  }
  await census(1280, BASE + '/', 'home-1280');
  await census(390, BASE + '/', 'home-390');
  await census(1280, BASE + '/commerce.html?view=store&id=demo-store', 'store-1280');
  await census(390, BASE + '/commerce.html?view=store&id=demo-store', 'store-390');

  // ---- 3. EN+BN sweep (13 views x 1280/390)
  const views = [['home', '/'], ['deals', '/?department=deals#catalogue'], ['search', '/?q=shirt'], ['pdp', '/commerce.html?view=product&id=' + PDP], ['cart', '/commerce.html?view=cart'], ['orders', '/commerce.html?view=orders'], ['account', '/commerce.html?view=account'], ['help', '/commerce.html?view=help'], ['store', '/commerce.html?view=store&id=demo-store'], ['wholesale', '/commerce.html?view=wholesale'], ['affiliate', '/commerce.html?view=affiliate'], ['ipr', '/commerce.html?view=ipr'], ['suppliers', '/commerce.html?view=suppliers']];
  for (const lang of ['en', 'bn']) {
    for (const w of [1280, 390]) {
      for (const [vn, vu] of views) {
        const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
        const p = await ctx.newPage();
        const errs = []; p.on('pageerror', e => errs.push(String(e).slice(0, 120)));
        await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
        await p.evaluate((o) => { localStorage.setItem('nook-token', o.T); localStorage.setItem('nook-bf-modal', '1'); if (o.L === 'bn') localStorage.setItem('nook-market-store-language', 'bn'); }, { L: lang, T: token });
        await p.goto(BASE + vu, { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(3500);
        const r = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, textLen: document.body.innerText.length, deadHash: [...document.querySelectorAll('a[href="#"]')].length }));
        if (r.sw > r.iw) find('P2', 'horizontal overflow ' + lang + ' ' + vn + ' @' + w, r);
        if (errs.length) find('P1', 'pageerror ' + lang + ' ' + vn + ' @' + w, errs);
        if (lang === 'bn') {
          const left = await p.evaluate(() => { const t = document.body.innerText; return ['See preview', 'Similar items', 'Check availability', 'Hot deals', 'Sign in to Nook'].filter(s => t.includes(s)); });
          if (left.length) find('P3', 'BN English leftovers ' + vn + ' @' + w, left);
        }
        await ctx.close();
      }
      log('sweep-' + lang + '-' + w, 'done 13 views');
    }
  }

  // ---- 4. Carry-over (a): affiliate race, fresh buyer
  {
    const regA = await api('/auth/register', 'POST', { name: 'L24A Aff', email: AFFEMAIL, password: PASS, phone: '01712345679' });
    const aTok = (regA.json.data && regA.json.data.token) || regA.json.token;
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage(); p.on('pageerror', e => out.errors.push('affiliate: ' + String(e)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate((t) => { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); }, aTok);
    await p.goto(BASE + '/commerce.html?view=affiliate', { waitUntil: 'domcontentloaded' });
    // fill ASAP once inputs appear
    let filledAt = null;
    for (let i = 0; i < 40; i++) {
      const has = await p.evaluate(() => !!document.querySelector('#suite-main form input'));
      if (has) break; await p.waitForTimeout(150);
    }
    const filled = await p.evaluate(() => {
      const ins = [...document.querySelectorAll('#suite-main form input')].filter(e => e.type === 'text' || e.type === 'email' || !e.type);
      if (ins.length < 2) return { n: ins.length };
      ins[0].value = 'L24A Affiliate'; ins[0].dispatchEvent(new Event('input', { bubbles: true }));
      ins[1].value = 'aff@l24a.test'; ins[1].dispatchEvent(new Event('input', { bubbles: true }));
      return { n: ins.length, v0: ins[0].value, v1: ins[1].value };
    });
    filledAt = Date.now();
    await p.waitForTimeout(1500);
    const at15 = await p.evaluate(() => [...document.querySelectorAll('#suite-main form input')].map(e => e.value));
    await p.waitForTimeout(1500);
    const at30 = await p.evaluate(() => [...document.querySelectorAll('#suite-main form input')].map(e => e.value));
    log('affiliate-race', { filled, at15, at30 });
    if (filled.v0 && (!at30[0] || !at30[1])) find('P1', 'affiliate form typing wiped by late repaint (carry-over a)', { filled, at15, at30 });
    else if (filled.v0) log('affiliate-race-pass', { survived: true });
    await ctx.close();
  }

  // ---- 5. Carry-overs (b)(c)(d): wholesale BN h2s, auth title BN, wholesale BN @390 overflow
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const p = await ctx.newPage(); p.on('pageerror', e => out.errors.push('wholesale-bn-390: ' + String(e)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate((t) => { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); localStorage.setItem('nook-market-store-language', 'bn'); }, token);
    await p.goto(BASE + '/commerce.html?view=wholesale', { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(4000);
    const wh = await p.evaluate(() => ({
      sw: document.documentElement.scrollWidth, iw: window.innerWidth,
      h2s: [...document.querySelectorAll('h2')].map(h => h.textContent.trim()),
      bulkSelect: (() => { const s = document.querySelector('#bulk-filter'); if (!s) return null; const r = s.getBoundingClientRect(); return { right: Math.round(r.right * 10) / 10, w: Math.round(r.width) }; })(),
    }));
    log('wholesale-bn-390', wh);
    if (wh.sw > wh.iw) find('P2', 'wholesale BN @390 overflow (carry-over d)', wh);
    const engH2 = wh.h2s.filter(h => /Business benefits|Top seller picks|Bulk saver hub|Picked for you|Products available in bulk/.test(h));
    if (engH2.length) find('P2', 'wholesale BN h2s stay English (carry-over b)', engH2);
    await ctx.close();
    // auth dialog title BN (logged out)
    const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p2 = await ctx2.newPage(); p2.on('pageerror', e => out.errors.push('auth-bn: ' + String(e)));
    await p2.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p2.evaluate(() => { localStorage.setItem('nook-bf-modal', '1'); localStorage.setItem('nook-market-store-language', 'bn'); });
    await p2.goto(BASE + '/', { waitUntil: 'domcontentloaded' }); await p2.waitForTimeout(3000);
    const clicked = await p2.evaluate(() => { const b = [...document.querySelectorAll('button,a')].find(x => /Sign in|সাইন ইন/i.test(x.textContent) && x.getBoundingClientRect().width > 0); if (b) { b.click(); return b.textContent.trim().slice(0, 40); } return null; });
    await p2.waitForTimeout(2000);
    const dlg = await p2.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.slice(0, 200).replace(/\n/g, ' | ') : 'no-dialog'; });
    log('auth-title-bn', { clicked, dlg });
    if (/Sign in to Nook/.test(dlg)) find('P3', 'auth dialog title untranslated in BN (carry-over c)', { dlg });
    await ctx2.close();
  }

  // ---- 6. Buyer role-play: address + UI checkout place order @390, ship/deliver, confirm receipt
  {
    const addr = await api('/addresses', 'POST', { label: 'Home', recipient: 'L24A Buyer', phone: '01712345678', address_line: 'House 12, Road 5, Dhanmondi', city: 'Dhaka', state: 'Dhaka', country: 'Bangladesh', postal_code: '1205', is_default: true }, token);
    log('address', { status: addr.status });
    const prod = await api('/products/' + PDP, 'GET', null, token);
    const variants = prod.json.data?.variants || prod.json.variants || [];
    const varL = variants.find(v => v.size === 'L' || v.name === 'L' || v.label === 'L');
    const add = await api('/cart', 'POST', { product_id: PDP, variant_id: varL?.id, quantity: 1 }, token);
    log('cart-add', { status: add.status });
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const p = await ctx.newPage(); p.on('pageerror', e => out.errors.push('checkout: ' + String(e)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate((t) => { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); }, token);
    await p.goto(BASE + '/commerce.html?view=checkout', { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(4000);
    const co = await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /place order/i.test(x.textContent)); return { sw: document.documentElement.scrollWidth, placeOrder: b ? { disabled: b.disabled, h: Math.round(b.getBoundingClientRect().height) } : 'no-btn', addressShown: document.body.innerText.includes('House 12') }; });
    log('checkout-390', co);
    if (co.sw > 390) find('P2', 'checkout overflow @390', co);
    const clicked = await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /place order/i.test(x.textContent)); if (b && !b.disabled) { b.click(); return true; } return false; });
    await p.waitForTimeout(5000);
    const after = await p.evaluate(() => ({ url: location.href, tail: document.body.innerText.replace(/\n/g, ' | ').slice(-300) }));
    log('place-order', { clicked, ...after });
    await ctx.close();
    const orders = await api('/orders', 'GET', null, token);
    const order = orders.json.data?.items?.[0] || orders.json.data?.orders?.[0] || orders.json.items?.[0] || null;
    log('order-placed', { number: order?.number, id: order?.id, status: order?.status });
    if (!order) find('P1', 'no order after UI place-order', {});
    else {
      const ship = await api(`/seller/orders/${order.id}/status`, 'PATCH', { status: 'shipped', tracking: 'L24ATRK001', courier: 'Pathao' }, sToken);
      const del = await api(`/seller/orders/${order.id}/status`, 'PATCH', { status: 'delivered' }, sToken);
      log('ship-deliver', { ship: ship.status, del: del.status });
      const ctx2 = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      const p2 = await ctx2.newPage(); p2.on('pageerror', e => out.errors.push('confirm: ' + String(e)));
      await p2.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      await p2.evaluate((t) => { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); }, token);
      await p2.goto(BASE + '/commerce.html?view=orders', { waitUntil: 'domcontentloaded' }); await p2.waitForTimeout(4000);
      const conf = await p2.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /confirm receipt/i.test(x.textContent)); if (b) { b.click(); return true; } return false; });
      await p2.waitForTimeout(3000);
      const afterConf = await p2.evaluate(() => document.body.innerText.slice(0, 400).replace(/\n/g, ' | '));
      log('confirm-receipt', { clicked: conf, afterConf });
      await ctx2.close();
    }
  }

  // ---- cleanup: delete test buyers via fresh login tokens
  for (const em of [EMAIL, AFFEMAIL]) {
    const lg = await api('/auth/login', 'POST', { email: em, password: PASS });
    const tk = (lg.json.data && lg.json.data.token) || lg.json.token;
    if (tk) { const d = await api('/auth/account', 'DELETE', { password: PASS }, tk); log('cleanup-' + em, { status: d.status, body: JSON.stringify(d.json).slice(0, 150) }); }
    else log('cleanup-' + em, { loginFailed: lg.status });
  }
  // demo seller cart should be empty
  log('demo-cart-final', { count: await cartCount(sToken) });
  fs.writeFileSync(OUT + 'l24a-audit.json', JSON.stringify(out, null, 2));
  console.log('DONE findings:', out.findings.length, 'errors:', out.errors.length);
  await browser.close();
})().catch(e => { console.error('FATAL', e); fs.writeFileSync(OUT + 'l24a-audit.json', JSON.stringify(out, null, 2)); process.exit(1); });
