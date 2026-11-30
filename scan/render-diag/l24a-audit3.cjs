/* L24-A follow-up probe 3 (own work): re-verify roleplay2 inconclusives with correct
   handlers — native confirm() auto-accept for cancel, Track modal read, review dialog,
   Q&A form, full IPR fill, coupon validate with qty payload, PDP wishlist heart,
   Eva section ask, SuperDeals real card count, precise wholesale overflow offender,
   auth dialog BN with screenshots, account 42h buttons @390, PDP variant prices. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const fs = require('fs');
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const DIR = '/home/hatch/workspace/nook/scan/render-diag';
const EMAIL = 'l24a3-buyer@nook.test';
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
  const reg = await api('/auth/register', 'POST', { name: 'L24A3 Buyer', email: EMAIL, password: PASS, phone: '01712345678' });
  const token = (reg.json.data && reg.json.data.token) || reg.json.token;
  log('register', { status: reg.status, hasToken: !!token });
  const sLogin = await api('/auth/login', 'POST', { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const sToken = (sLogin.json.data && sLogin.json.data.token) || sLogin.json.token;
  const addr = await api('/addresses', 'POST', { label: 'Home', recipient: 'L24A3 Buyer', phone: '01712345678', address_line: 'House 12, Road 5, Dhanmondi', city: 'Dhaka', state: 'Dhaka', country: 'Bangladesh', postal_code: '1205', is_default: true }, token);
  const addrId = addr.json.data?.id || addr.json.id;
  log('address', { status: addr.status, addrId });
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  async function newCtx(w, lang) {
    const ctx = await browser.newContext({ viewport: { width: w, height: w < 500 ? 844 : 900 }, hasTouch: w < 500, isMobile: w < 500 });
    const p = await ctx.newPage();
    p.on('pageerror', e => out.errors.push(String(e).slice(0, 200)));
    p.on('dialog', d => { out.sections['dialog-seen'] = (out.sections['dialog-seen'] || '') + ' | ' + d.type() + ': ' + d.message().slice(0, 120); d.accept(); });
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate(([t, l]) => { try { if (t) localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); if (l) localStorage.setItem('nook-market-store-language', l); } catch (e) {} }, [token, lang || null]);
    return { ctx, p };
  }
  const shot = (p, n) => p.screenshot({ path: `${DIR}/${n}.png` }).catch(() => {});

  // ---- coupons: validate with correct qty payload ----
  {
    const prod = await api('/products/' + PDP, 'GET', null, token);
    const vs = prod.json.data?.variants || [];
    const vL = vs.find(v => v.size === 'L' || v.name === 'L');
    for (const code of ['NOOKBF370', 'NOOKBF500']) {
      const v = await api('/coupons/validate', 'POST', { code, items: [{ product_id: PDP, variant_id: vL?.id, qty: 1 }] }, token);
      log('coupon-validate-' + code, { status: v.status, body: JSON.stringify(v.json).slice(0, 300) });
    }
    const wallet = await api('/coupons', 'GET', null, token);
    const codes = (wallet.json.data || []).map(c => ({ code: c.code, kind: c.kind, off: c.off, percent: c.percent, min: c.min_spend, scope: c.scope }));
    log('wallet-codes', codes);
  }

  // ---- place order A via API (with address) for cancel test ----
  const prod = await api('/products/' + PDP, 'GET', null, token);
  const vL = (prod.json.data?.variants || []).find(v => v.size === 'L' || v.name === 'L');
  await api('/cart', 'POST', { product_id: PDP, variant_id: vL?.id, quantity: 1 }, token);
  const chkA = await api('/checkout', 'POST', { address_id: addrId, payment_method: 'cod', coupon_codes: [] }, token);
  log('place-orderA-api', { status: chkA.status, body: JSON.stringify(chkA.json).slice(0, 300) });
  const ordersA = await api('/orders', 'GET', null, token);
  const orderA = (ordersA.json.data?.items || ordersA.json.items || [])[0];
  log('orderA', { number: orderA?.order_number, id: orderA?.id, status: orderA?.status, total: orderA?.total });

  // ---- cancel order A via UI with confirm() accepted ----
  if (orderA) {
    const { ctx, p } = await newCtx(390, 'en');
    await p.goto(BASE + '/commerce.html?view=orders', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4000);
    const clicked = await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /cancel order/i.test(x.textContent)); if (b) { b.click(); return true; } return false; });
    await p.waitForTimeout(4000);
    const st = await api('/orders/' + orderA.id, 'GET', null, token);
    log('cancel-ui-accept', { clicked, dialogs: out.sections['dialog-seen'], statusAfter: st.json.data?.status, notify: await p.evaluate(() => document.body.innerText.includes('Order cancelled')) });
    if ((st.json.data?.status) !== 'cancelled') find('P1', 'order cancel via UI (confirm accepted) did not cancel', { clicked, status: st.json.data?.status });
    await shot(p, 'l24a3-cancel-390');
    await ctx.close();
  }

  // ---- order B: place via API, ship, track modal via UI ----
  await api('/cart', 'POST', { product_id: PDP, variant_id: vL?.id, quantity: 1 }, token);
  const chkB = await api('/checkout', 'POST', { address_id: addrId, payment_method: 'cod', coupon_codes: [] }, token);
  log('place-orderB-api', { status: chkB.status, body: JSON.stringify(chkB.json).slice(0, 250) });
  const ordersB = await api('/orders', 'GET', null, token);
  const orderB = (ordersB.json.data?.items || ordersB.json.items || []).find(o => o.status === 'placed');
  log('orderB', { number: orderB?.order_number, id: orderB?.id, status: orderB?.status });
  if (orderB) {
    const ship = await api(`/seller/orders/${orderB.id}/status`, 'PATCH', { status: 'shipped', tracking: 'L24A3TRK003', courier: 'Pathao' }, sToken);
    log('ship-orderB', { status: ship.status });
    const { ctx, p } = await newCtx(390, 'en');
    await p.goto(BASE + '/commerce.html?view=order&id=' + orderB.id, { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4000);
    const detail = await p.evaluate(() => ({ hasTracking: document.body.innerText.includes('L24A3TRK003'), hasPathao: /Pathao/i.test(document.body.innerText), sw: document.documentElement.scrollWidth }));
    log('order-detail-shipped', detail);
    const trackClicked = await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /^track order/i.test(x.textContent.trim())); if (b) { b.click(); return true; } return false; });
    await p.waitForTimeout(2500);
    const modal = await p.evaluate(() => { const d = document.querySelector('dialog[open], #panel, #suite-dialog'); return d ? d.innerText.slice(0, 500).replace(/\n/g, ' | ') : 'no-modal'; });
    log('track-modal', { trackClicked, modal });
    if (trackClicked && !/L24A3TRK003/.test(modal)) find('P2', 'Track modal does not show tracking number', { modal: modal.slice(0, 300) });
    await shot(p, 'l24a3-track-modal-390');
    await ctx.close();
    const del = await api(`/seller/orders/${orderB.id}/status`, 'PATCH', { status: 'delivered' }, sToken);
    log('deliver-orderB', { status: del.status });
    const coinsAfter = await api('/coins', 'GET', null, token);
    log('coins-after-delivery', { status: coinsAfter.status, body: JSON.stringify(coinsAfter.json).slice(0, 200) });
  }

  // ---- PDP: variant prices S/M, wishlist heart, review dialog, Q&A form ----
  {
    const { ctx, p } = await newCtx(1280, 'en');
    await p.goto(BASE + '/commerce.html?view=product&id=' + PDP, { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4500);
    const priceOf = () => p.evaluate(() => (document.body.innerText.match(/৳[\d,]+/g) || [])[0]);
    const base = await priceOf();
    for (const size of ['S', 'M']) {
      await p.evaluate((s) => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === s); if (b) b.click(); }, size);
      await p.waitForTimeout(1200);
      log('pdp-variant-price-' + size, { price: await priceOf(), base });
    }
    // wishlist: heart/save button on PDP
    const wlBtn = await p.evaluate(() => {
      const btns = [...document.querySelectorAll('button')].filter(b => b.getBoundingClientRect().width > 0);
      const heart = btns.find(b => /wishlist|save/i.test((b.getAttribute('aria-label') || '') + (b.title || '') + b.className) || b.classList.contains('save'));
      if (heart) { heart.click(); return heart.className.slice(0, 60) + ' | ' + (heart.getAttribute('aria-label') || heart.title || ''); }
      return null;
    });
    await p.waitForTimeout(2000);
    const wl = await api('/wishlist', 'GET', null, token);
    log('pdp-wishlist', { clicked: wlBtn, wishlist: JSON.stringify(wl.json).slice(0, 250) });
    if (wlBtn && !(wl.json.items || []).length && !(wl.json.data || []).length) find('P2', 'PDP wishlist heart clicked but wishlist API still empty', { clicked: wlBtn });
    if (!wlBtn) find('P2', 'no wishlist/save control found on PDP', {});
    // review via "Write a review" button -> dialog form
    const revBtn = await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /write a review/i.test(x.textContent)); if (b) { b.click(); return true; } return false; });
    await p.waitForTimeout(2000);
    const revForm = await p.evaluate(() => { const f = document.querySelector('form[data-form="review"]'); return f ? { has: true, fields: [...f.querySelectorAll('input, select, textarea')].map(e => e.name).join(',') } : { has: false, dialogText: (document.querySelector('dialog[open]')?.innerText || '').slice(0, 200) }; });
    log('review-dialog', { revBtn, ...revForm });
    if (revForm.has) {
      await p.evaluate(() => { const f = document.querySelector('form[data-form="review"]'); f.querySelector('select[name="stars"]').value = '5'; f.querySelector('input[name="title"]').value = 'L24A3 great sweater'; const ta = f.querySelector('textarea[name="copy"]'); ta.value = 'L24A3 review: good quality, fits true to size, fast delivery.'; ta.dispatchEvent(new Event('input', { bubbles: true })); f.querySelector('button[type="submit"]').click(); });
      await p.waitForTimeout(3000);
      const revAfter = await p.evaluate(() => ({ hasMine: document.body.innerText.includes('L24A3 review'), count: (document.body.innerText.match(/Customer Reviews \((\d+)\)/) || [])[1] || null }));
      log('review-posted', revAfter);
      if (!revAfter.hasMine) find('P2', 'review submitted but not visible on PDP', revAfter);
    } else if (revBtn) find('P2', '"Write a review" clicked but no review form appeared', revForm);
    // Q&A form
    const qa = await p.evaluate(() => { const f = document.querySelector('form[data-form="qa-ask"]'); if (!f) return { has: false }; f.querySelector('textarea[name="question"]').value = 'L24A3 question: is this machine washable?'; f.querySelector('button[type="submit"]').click(); return { has: true }; });
    await p.waitForTimeout(3000);
    const qaAfter = await p.evaluate(() => ({ hasMine: document.body.innerText.includes('L24A3 question'), count: (document.body.innerText.match(/Questions & Answers \((\d+)\)/) || [])[1] || null }));
    log('qa-posted', { ...qa, ...qaAfter });
    if (qa.has && !qaAfter.hasMine) find('P2', 'question submitted but not visible on PDP', qaAfter);
    await shot(p, 'l24a3-pdp-review-1280');
    await ctx.close();
  }

  // ---- IPR full fill ----
  {
    const { ctx, p } = await newCtx(1280, 'en');
    await p.goto(BASE + '/commerce.html?view=ipr', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(6000);
    const filled = await p.evaluate(() => {
      const f = document.querySelector('#suite-main form');
      if (!f) return { ok: false };
      const set = (sel, v) => { const el = f.querySelector(sel); if (!el) return false; el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; };
      return { ok: true,
        right_type: set('select[name="right_type"]', [...f.querySelector('select[name="right_type"]').options].map(o => o.value).find(v => /trademark|copyright/i.test(v)) || f.querySelector('select[name="right_type"]').options[1]?.value),
        holder: set('input[name="holder_name"]', 'L24A3 Holder'), email: set('input[name="contact_email"]', 'l24a3-ipr@nook.test'),
        listing: set('input[name="listing"]', 'https://localhost:3000/commerce.html?view=product&id=' + '00a854be-6820-46db-b84c-54d3145599dd'),
        desc: set('textarea[name="description"]', 'L24A3 test notice: this listing uses my test trademark.'),
        evidence: set('input[name="evidence_urls"], textarea[name="evidence_urls"]', 'https://example.com/evidence') };
    });
    log('ipr-full-fill', filled);
    const sub = await p.evaluate(() => { const b = [...document.querySelectorAll('#suite-main button[type="submit"]')].find(x => /submit/i.test(x.textContent)); if (b) { b.click(); return b.textContent.trim(); } return null; });
    await p.waitForTimeout(4000);
    const after = await p.evaluate(() => { const m = document.body.innerText.match(/NK-IPR-[A-Z0-9]+/); const err = document.querySelector('[data-pkf-error]:not([hidden])')?.textContent || ''; return { ref: m ? m[0] : null, err }; });
    log('ipr-full-submit', { sub, ...after });
    if (sub && !after.ref) find('P2', 'IPR full submit clicked but no reference shown', after);
    await ctx.close();
  }

  // ---- Eva ask (help section=eva) ----
  {
    const { ctx, p } = await newCtx(1280, 'en');
    await p.goto(BASE + '/commerce.html?view=help&section=eva', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4000);
    const eva = await p.evaluate(() => ({ hasEva: /Eva/i.test(document.body.innerText), inputs: [...document.querySelectorAll('input, textarea')].filter(i => i.getBoundingClientRect().width > 0).map(i => ({ ph: i.placeholder || '', name: i.name || '' })).slice(0, 6) }));
    log('eva-page', eva);
    const asked = await p.evaluate(() => {
      const inp = [...document.querySelectorAll('input, textarea')].find(i => /ask eva|ask|message/i.test((i.placeholder || '') + (i.name || '')) && i.getBoundingClientRect().width > 0);
      if (!inp) return { asked: false };
      inp.value = 'How do I track my order?'; inp.dispatchEvent(new Event('input', { bubbles: true }));
      const b = [...document.querySelectorAll('button')].find(x => /send|ask/i.test(x.textContent) && x.getBoundingClientRect().width > 0);
      if (b) b.click(); else inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      return { asked: true, ph: inp.placeholder };
    });
    await p.waitForTimeout(4000);
    const ans = await p.evaluate(() => ({ hasQ: document.body.innerText.includes('How do I track my order?'), tail: document.body.innerText.slice(-700).replace(/\n/g, ' | ') }));
    log('eva-ask', { ...asked, ...ans });
    if (asked.asked && !ans.hasQ) find('P2', 'Eva question not echoed in chat after send', ans);
    await shot(p, 'l24a3-eva-1280');
    await ctx.close();
  }

  // ---- SuperDeals real card count ----
  {
    const { ctx, p } = await newCtx(1280, 'en');
    await p.goto(BASE + '/commerce.html?view=superdeals', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4500);
    const sd = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, richCards: document.querySelectorAll('#search-grid .rich-card, #search-grid article').length, gridChildren: document.querySelectorAll('#search-grid > *').length, productCards: document.querySelectorAll('.product-card').length, h1: document.querySelector('h1')?.textContent || '', sample: document.body.innerText.slice(0, 220).replace(/\n/g, ' | ') }));
    log('superdeals-real', sd);
    if (!sd.richCards && !sd.gridChildren) find('P2', 'SuperDeals page renders no deal cards', sd);
    await shot(p, 'l24a3-superdeals-1280');
    await ctx.close();
  }

  // ---- precise wholesale overflow offender (exclude scroll-container descendants) ----
  {
    const { ctx, p } = await newCtx(390, 'bn');
    await p.goto(BASE + '/commerce.html?view=wholesale', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4500);
    const ov = await p.evaluate(() => {
      const vw = window.innerWidth;
      const inScroll = (el) => { let n = el.parentElement; while (n && n !== document.body) { const cs = getComputedStyle(n); if (/(auto|scroll)/.test(cs.overflowX)) return n.tagName + '.' + String(n.className).split(' ')[0]; n = n.parentElement; } return null; };
      const bad = [];
      document.querySelectorAll('body *').forEach(el => {
        const r = el.getBoundingClientRect();
        if (r.right > vw + 0.5 && r.width > 0 && el.children.length === 0) {
          const sc = inScroll(el);
          if (sc) return; // inside horizontal scroller — not page overflow
          bad.push({ tag: el.tagName, id: el.id || '', cls: String(el.className || '').slice(0, 40), right: Math.round(r.right * 10) / 10, text: (el.textContent || '').trim().slice(0, 40) });
        }
      });
      const bulk = (() => { const s = document.querySelector('#bulk-filter'); if (!s) return null; const r = s.getBoundingClientRect(); const lab = s.closest('label'); const lr = lab ? lab.getBoundingClientRect() : null; return { selectRight: Math.round(r.right * 10) / 10, selectW: Math.round(r.width), labelRight: lr ? Math.round(lr.right * 10) / 10 : null, labelCls: lab ? String(lab.className).slice(0, 40) : null }; })();
      return { scrollWidth: document.documentElement.scrollWidth, iw: vw, bulk, bad: bad.sort((a, b) => b.right - a.right).slice(0, 8) };
    });
    log('wholesale-overflow-precise2', ov);
    await ctx.close();
  }

  // ---- auth dialog BN proper (longer wait + screenshot + title candidates) ----
  for (const lang of ['bn', 'en']) {
    const { ctx, p } = await newCtx(1280, lang, null);
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(3500);
    const clicked = await p.evaluate(() => { const b = [...document.querySelectorAll('#market-header button, #market-header a')].find(x => /sign in|সাইন ইন/i.test(x.textContent) && x.getBoundingClientRect().width > 0); if (b) { b.click(); return b.textContent.trim().slice(0, 50); } return null; });
    await p.waitForTimeout(4000);
    const dlg = await p.evaluate(() => {
      const d = document.querySelector('dialog[open]');
      const panel = document.getElementById('panel');
      const title = document.getElementById('panel-title')?.textContent || document.getElementById('modal-title')?.textContent || '';
      return { dialogOpen: !!d, dialogText: d ? d.innerText.slice(0, 300).replace(/\n/g, ' | ') : '', panelVisible: panel ? getComputedStyle(panel).display : 'no-panel', title: title.trim(), bodyHasSignin: /Sign in|সাইন ইন/.test(document.body.innerText) };
    });
    log('auth-dialog2-' + lang, { clicked, ...dlg });
    if (lang === 'bn') await shot(p, 'l24a3-auth-bn-1280');
    if (lang === 'bn' && /Sign in to Nook/.test(dlg.title)) find('P2', 'auth dialog title untranslated in BN', { title: dlg.title });
    await ctx.close();
  }

  // ---- account 42h buttons @390 ----
  {
    const { ctx, p } = await newCtx(390, 'en');
    for (const tab of ['coins', 'coupons', 'settings', 'profile', 'addresses']) {
      await p.goto(BASE + '/commerce.html?view=account&tab=' + tab, { waitUntil: 'domcontentloaded' });
      await p.waitForTimeout(3000);
      const small = await p.evaluate(() => [...document.querySelectorAll('button')].filter(b => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.height < 44; }).map(b => ({ h: Math.round(b.getBoundingClientRect().height), t: b.textContent.trim().slice(0, 32) })).slice(0, 6));
      log('account-390-small-' + tab, { sw: await p.evaluate(() => document.documentElement.scrollWidth), small });
    }
    await ctx.close();
  }

  // ---- cleanup buyer3 ----
  const lg = await api('/auth/login', 'POST', { email: EMAIL, password: PASS });
  const tk = (lg.json.data && lg.json.data.token) || lg.json.token;
  if (tk) { const d = await api('/auth/account', 'DELETE', { password: PASS }, tk); log('cleanup-buyer3', { status: d.status, body: JSON.stringify(d.json).slice(0, 200) }); }
  fs.writeFileSync(DIR + '/l24a-audit3.json', JSON.stringify(out, null, 2));
  console.log('DONE3 findings:', out.findings.length, 'errors:', out.errors.length);
  await browser.close();
})().catch(e => { console.error('FATAL3', e); fs.writeFileSync(DIR + '/l24a-audit3.json', JSON.stringify(out, null, 2)); process.exit(1); });
