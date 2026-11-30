/* L24-A role-play 2 (own work, Loop 24): fresh buyer2 — PDP UI add with variant,
   checkout payment kinds + coupons NOOKBF370/NOOKBF500, place order, cancel via UI,
   reorder via UI, ship+track via UI, deliver, confirm receipt, review + Q&A post,
   IPR submit + lookup, affiliate submit (post-settle fill). Cleanup via DELETE /auth/account. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const fs = require('fs');
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const DIR = '/home/hatch/workspace/nook/scan/render-diag';
const EMAIL = 'l24a2-buyer@nook.test';
const PASS = 'L24aBuyer!1';
const PDP = '00a854be-6820-46db-b84c-54d3145599dd'; // Spykar sweater
const out = { sections: {}, findings: [], errors: [] };
function log(k, d) { out.sections[k] = d; console.log(k, JSON.stringify(d).slice(0, 1200)); }
function find(sev, title, detail) { out.findings.push({ sev, title, detail }); console.log('FIND', sev, title, JSON.stringify(detail).slice(0, 600)); }
async function api(path, method, body, token) {
  const res = await fetch(API + path, { method: method || 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let json; try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 200) }; }
  return { status: res.status, json };
}
(async () => {
  // clean leftover buyer2 from any prior partial run
  const lg0 = await api('/auth/login', 'POST', { email: EMAIL, password: PASS });
  const tk0 = (lg0.json.data && lg0.json.data.token) || lg0.json.token;
  if (tk0) { const d0 = await api('/auth/account', 'DELETE', { password: PASS }, tk0); log('cleanup-leftover', { status: d0.status }); }
  const reg = await api('/auth/register', 'POST', { name: 'L24A2 Buyer', email: EMAIL, password: PASS, phone: '01712345678' });
  const token = (reg.json.data && reg.json.data.token) || reg.json.token;
  log('register', { status: reg.status, hasToken: !!token });
  const sLogin = await api('/auth/login', 'POST', { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const sToken = (sLogin.json.data && sLogin.json.data.token) || sLogin.json.token;
  const addr = await api('/addresses', 'POST', { label: 'Home', recipient: 'L24A2 Buyer', phone: '01712345678', address_line: 'House 12, Road 5, Dhanmondi', city: 'Dhaka', state: 'Dhaka', country: 'Bangladesh', postal_code: '1205', is_default: true }, token);
  log('address', { status: addr.status });
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  async function newCtx(w, lang) {
    const ctx = await browser.newContext({ viewport: { width: w, height: w < 500 ? 844 : 900 }, hasTouch: w < 500, isMobile: w < 500 });
    const p = await ctx.newPage();
    p.on('pageerror', e => out.errors.push(String(e).slice(0, 200)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate(([t, l]) => { try { if (t) localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); if (l) localStorage.setItem('nook-market-store-language', l); } catch (e) {} }, [token, lang || null]);
    return { ctx, p };
  }
  const shot = (p, n) => p.screenshot({ path: `${DIR}/${n}.png` }).catch(() => {});

  // ---- PDP UI add (variant L) ----
  {
    const { ctx, p } = await newCtx(1280, 'en');
    await p.goto(BASE + '/commerce.html?view=product&id=' + PDP, { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4500);
    const v = await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'L'); if (b) { b.click(); return true; } return false; });
    await p.waitForTimeout(1200);
    const added = await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /add to cart/i.test(x.textContent)); if (b) { b.click(); return true; } return false; });
    await p.waitForTimeout(2500);
    const cart = await api('/cart', 'GET', null, token);
    const lines = (cart.json.data?.stores || []).flatMap(s => s.lines || []);
    log('pdp-ui-add', { variantLClicked: v, addClicked: added, cartLines: lines.map(l => ({ name: (l.name || '').slice(0, 30), variant: l.variant_name || l.variant || '', qty: l.qty, price: l.price })) });
    if (!lines.length) find('P1', 'PDP UI Add to cart added nothing to cart', { v, added });
    await shot(p, 'l24a2-pdp-add-1280');
    await ctx.close();
  }

  // ---- Checkout: payment kinds + coupon validation via API + UI apply ----
  const prev = await api('/checkout/preview', 'POST', {}, token);
  log('preview-no-coupon', { status: prev.status, body: JSON.stringify(prev.json).slice(0, 400) });
  for (const code of ['NOOKBF370', 'NOOKBF500']) {
    const v = await api('/coupons/validate', 'POST', { code, items: [{ product_id: PDP, quantity: 1 }] }, token);
    log('coupon-validate-' + code, { status: v.status, body: JSON.stringify(v.json).slice(0, 300) });
  }
  {
    const { ctx, p } = await newCtx(390, 'en');
    await p.goto(BASE + '/commerce.html?view=checkout', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(5000);
    const co = await p.evaluate(() => {
      const txt = document.body.innerText;
      return { sw: document.documentElement.scrollWidth,
        payments: ['Cash on delivery', 'bKash', 'Nagad', 'Card'].filter(s => txt.includes(s)),
        hasCouponInput: !!document.querySelector('input[placeholder*="oupon" i], input[name*="oupon" i]'),
        totals: { subtotal: (txt.match(/Subtotal[^\n]*/i) || ['?'])[0], discount: (txt.match(/Discount[^\n]*/i) || ['?'])[0], total: (txt.match(/Total[^\n]*/i) || ['?'])[0] },
        bodyHas: txt.slice(0, 300).replace(/\n/g, ' | ') };
    });
    log('checkout-390-ui', co);
    // apply NOOKBF500 via UI coupon input if present
    const applied = await p.evaluate(() => {
      const inp = document.querySelector('input[placeholder*="oupon" i], input[name*="oupon" i]');
      if (!inp) return { applied: false, reason: 'no-input' };
      inp.value = 'NOOKBF500'; inp.dispatchEvent(new Event('input', { bubbles: true }));
      const b = [...document.querySelectorAll('button')].find(x => /apply/i.test(x.textContent) && x.closest('form') === inp.closest('form'));
      if (b) { b.click(); return { applied: true, clicked: 'apply' }; }
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      return { applied: true, clicked: 'enter' };
    });
    await p.waitForTimeout(3000);
    const afterCoupon = await p.evaluate(() => { const txt = document.body.innerText; return { discount: (txt.match(/Discount[^\n]*/i) || ['?'])[0], total: (txt.match(/Total[^\n]*/i) || ['?'])[0], has500: txt.includes('NOOKBF500') || txt.includes('500') }; });
    log('checkout-coupon-ui-500', { ...applied, ...afterCoupon });
    await shot(p, 'l24a2-checkout-390');
    // place order with payment = first available radio (default) via UI
    const placed = await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /place order/i.test(x.textContent)); if (b && !b.disabled) { b.click(); return true; } return false; });
    await p.waitForTimeout(5000);
    const conf = await p.evaluate(() => ({ url: location.href, tail: document.body.innerText.replace(/\n/g, ' | ').slice(0, 400) }));
    log('place-order-1', { clicked: placed, ...conf });
    await shot(p, 'l24a2-confirmation-390');
    await ctx.close();
  }
  const orders = await api('/orders', 'GET', null, token);
  const order1 = orders.json.data?.items?.[0] || orders.json.data?.orders?.[0] || orders.json.items?.[0] || null;
  log('order1-api', { number: order1?.order_number || order1?.number, id: order1?.id, status: order1?.status, total: order1?.total, payment: order1?.payment_method, discount: order1?.discount_total ?? order1?.discount });
  if (!order1) find('P1', 'no order after UI place-order (buyer2)', {});

  // ---- Cancel order1 via UI ----
  if (order1) {
    const { ctx, p } = await newCtx(390, 'en');
    await p.goto(BASE + '/commerce.html?view=orders', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4000);
    const cancel = await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /cancel/i.test(x.textContent)); if (b) { b.click(); return b.textContent.trim(); } return null; });
    await p.waitForTimeout(2500);
    // confirm dialog if any
    const confirmed = await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /confirm|yes,? cancel/i.test(x.textContent)); if (b) { b.click(); return b.textContent.trim(); } return null; });
    await p.waitForTimeout(3000);
    const st = await api('/orders/' + order1.id, 'GET', null, token);
    log('cancel-ui', { cancelBtn: cancel, confirmBtn: confirmed, statusAfter: st.json.data?.status || st.json.status, body: JSON.stringify(st.json).slice(0, 200) });
    if ((st.json.data?.status || st.json.status) !== 'cancelled') find('P2', 'order cancel via UI did not cancel', { cancel, confirmed, status: st.json.data?.status });
    await ctx.close();
    // ---- Reorder via UI (from cancelled order / orders page) ----
    const { ctx: c2, p: p2 } = await newCtx(390, 'en');
    await p2.goto(BASE + '/commerce.html?view=orders', { waitUntil: 'domcontentloaded' });
    await p2.waitForTimeout(4000);
    const reorder = await p2.evaluate(() => { const b = [...document.querySelectorAll('button, a')].find(x => /reorder|buy again|order again/i.test(x.textContent)); if (b) { b.click(); return b.textContent.trim().slice(0, 40); } return null; });
    await p2.waitForTimeout(3000);
    const cart2 = await api('/cart', 'GET', null, token);
    const lines2 = (cart2.json.data?.stores || []).flatMap(s => s.lines || []);
    log('reorder-ui', { clicked: reorder, cartLines: lines2.length, url: p2.url() });
    if (reorder && !lines2.length) find('P2', 'reorder click did not refill cart', { reorder });
    if (!reorder) log('reorder-ui', { note: 'no reorder/buy-again control found on orders page' });
    await c2.close();
  }

  // ---- Place order2 (API cart already has item if reorder worked; else add), ship, track via UI ----
  {
    let cart = await api('/cart', 'GET', null, token);
    let lines = (cart.json.data?.stores || []).flatMap(s => s.lines || []);
    if (!lines.length) { const prod = await api('/products/' + PDP, 'GET', null, token); const vs = prod.json.data?.variants || []; const vL = vs.find(v => v.size === 'L' || v.name === 'L'); await api('/cart', 'POST', { product_id: PDP, variant_id: vL?.id, quantity: 1 }, token); }
    const chk = await api('/checkout', 'POST', { payment_method: 'cod', coupon_codes: ['NOOKBF370'] }, token);
    log('place-order2-api', { status: chk.status, body: JSON.stringify(chk.json).slice(0, 400) });
    const orders2 = await api('/orders', 'GET', null, token);
    const order2 = (orders2.json.data?.items || orders2.json.items || []).find(o => o.status === 'placed') || null;
    log('order2-api', { number: order2?.order_number, id: order2?.id, status: order2?.status, total: order2?.total });
    if (order2) {
      const ship = await api(`/seller/orders/${order2.id}/status`, 'PATCH', { status: 'shipped', tracking: 'L24A2TRK002', courier: 'Pathao' }, sToken);
      log('ship-order2', { status: ship.status });
      const { ctx, p } = await newCtx(390, 'en');
      await p.goto(BASE + '/commerce.html?view=orders', { waitUntil: 'domcontentloaded' });
      await p.waitForTimeout(4000);
      const track = await p.evaluate(() => { const b = [...document.querySelectorAll('button, a')].find(x => /track/i.test(x.textContent)); if (b) { b.click(); return b.textContent.trim().slice(0, 40); } return null; });
      await p.waitForTimeout(3000);
      const trackView = await p.evaluate(() => ({ url: location.href, hasTracking: document.body.innerText.includes('L24A2TRK002'), hasPathao: /Pathao/i.test(document.body.innerText), tail: document.body.innerText.slice(0, 300).replace(/\n/g, ' | ') }));
      log('track-ui', { clicked: track, ...trackView });
      if (track && !trackView.hasTracking) find('P2', 'track view does not show tracking number', trackView);
      await shot(p, 'l24a2-track-390');
      await ctx.close();
      const del = await api(`/seller/orders/${order2.id}/status`, 'PATCH', { status: 'delivered' }, sToken);
      log('deliver-order2', { status: del.status });
      // confirm receipt via UI
      const { ctx: c3, p: p3 } = await newCtx(390, 'en');
      await p3.goto(BASE + '/commerce.html?view=orders', { waitUntil: 'domcontentloaded' });
      await p3.waitForTimeout(4000);
      const conf = await p3.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /confirm receipt/i.test(x.textContent)); if (b) { b.click(); return true; } return false; });
      await p3.waitForTimeout(3000);
      log('confirm-receipt-2', { clicked: conf });
      await c3.close();
      // ---- Review + Q&A on PDP ----
      const { ctx: c4, p: p4 } = await newCtx(1280, 'en');
      await p4.goto(BASE + '/commerce.html?view=product&id=' + PDP, { waitUntil: 'domcontentloaded' });
      await p4.waitForTimeout(4500);
      const review = await p4.evaluate(() => {
        const ta = [...document.querySelectorAll('textarea')].find(t => t.getBoundingClientRect().width > 0);
        if (!ta) return { posted: false, reason: 'no-textarea' };
        ta.value = 'L24A2 review: good quality sweater, fits true to size.'; ta.dispatchEvent(new Event('input', { bubbles: true }));
        const stars = [...document.querySelectorAll('button')].filter(b => /★|star/i.test(b.textContent + (b.getAttribute('aria-label') || '')));
        if (stars[4]) stars[4].click();
        const b = [...document.querySelectorAll('button')].find(x => /submit review|post review|write a review|submit/i.test(x.textContent));
        if (b) { b.click(); return { posted: true, btn: b.textContent.trim() }; }
        return { posted: false, reason: 'no-submit-btn' };
      });
      await p4.waitForTimeout(3000);
      const revAfter = await p4.evaluate(() => ({ hasMyReview: document.body.innerText.includes('L24A2 review'), reviewCount: (document.body.innerText.match(/Customer Reviews \((\d+)\)/) || [])[1] || null }));
      log('review-post', { ...review, ...revAfter });
      const qa = await p4.evaluate(() => {
        const inputs = [...document.querySelectorAll('input[type="text"], textarea')].filter(i => i.getBoundingClientRect().width > 0);
        const q = inputs.find(i => /question|ask/i.test((i.placeholder || '') + (i.name || '')));
        if (!q) return { posted: false, reason: 'no-q-input', placeholders: inputs.map(i => i.placeholder).slice(0, 5) };
        q.value = 'L24A2 question: is this machine washable?'; q.dispatchEvent(new Event('input', { bubbles: true }));
        const b = [...document.querySelectorAll('button')].find(x => /ask|submit question|post question/i.test(x.textContent));
        if (b) { b.click(); return { posted: true, btn: b.textContent.trim() }; }
        return { posted: false, reason: 'no-ask-btn' };
      });
      await p4.waitForTimeout(3000);
      const qaAfter = await p4.evaluate(() => ({ hasMyQ: document.body.innerText.includes('L24A2 question'), qaCount: (document.body.innerText.match(/Questions & Answers \((\d+)\)/) || [])[1] || null }));
      log('qa-post', { ...qa, ...qaAfter });
      if (review.posted && !revAfter.hasMyReview) find('P2', 'review posted in UI but not visible on PDP', revAfter);
      if (qa.posted && !qaAfter.hasMyQ) find('P2', 'question posted in UI but not visible on PDP', qaAfter);
      await shot(p4, 'l24a2-pdp-review-1280');
      await c4.close();
    }
  }

  // ---- IPR submit (post-settle fill) + lookup ----
  {
    const { ctx, p } = await newCtx(1280, 'en');
    await p.goto(BASE + '/commerce.html?view=ipr', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(6000); // let late repaint settle
    const filled = await p.evaluate(() => {
      const f = document.querySelector('form[data-pkf-form="ipr"], #suite-main form');
      if (!f) return { ok: false };
      const set = (sel, v) => { const el = f.querySelector(sel); if (el) { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); return true; } return false; };
      const r = { name: set('input[name*="name" i]', 'L24A2 Holder'), email: set('input[type="email"]', 'l24a2-ipr@nook.test') };
      return { ok: true, ...r, fields: [...f.querySelectorAll('input, select, textarea')].map(e => e.name || e.type).slice(0, 10) };
    });
    log('ipr-fill', filled);
    const submitted = await p.evaluate(() => { const b = [...document.querySelectorAll('#suite-main button[type="submit"], #suite-main button')].find(x => /submit|file|report/i.test(x.textContent)); if (b) { b.click(); return b.textContent.trim(); } return null; });
    await p.waitForTimeout(4000);
    const iprAfter = await p.evaluate(() => { const m = document.body.innerText.match(/NK-IPR-[A-Z0-9]+/); return { ref: m ? m[0] : null, tail: document.body.innerText.slice(-400).replace(/\n/g, ' | ') }; });
    log('ipr-submit', { submitted, ...iprAfter });
    if (submitted && !iprAfter.ref) find('P2', 'IPR submit clicked but no reference shown', iprAfter);
    await ctx.close();
  }

  // ---- Affiliate submit (post-settle fill) ----
  {
    const { ctx, p } = await newCtx(1280, 'en');
    await p.goto(BASE + '/commerce.html?view=affiliate', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(6000);
    const filled = await p.evaluate(() => {
      const f = document.querySelector('form[data-pkf-form="affiliate"]');
      if (!f) return { ok: false };
      f.querySelector('input[name="name"]').value = 'L24A2 Affiliate';
      f.querySelector('input[name="email"]').value = 'l24a2-aff2@nook.test';
      return { ok: true };
    });
    await p.evaluate(() => { const b = [...document.querySelectorAll('form[data-pkf-form="affiliate"] button[type="submit"]')][0]; if (b) b.click(); });
    await p.waitForTimeout(4000);
    const affAfter = await p.evaluate(() => ({ hasCode: /code [A-Z0-9-]+/i.test(document.body.innerText), tail: document.body.innerText.slice(-400).replace(/\n/g, ' | ') }));
    log('affiliate-submit-postsettle', { filled, ...affAfter });
    await ctx.close();
  }

  // ---- cleanup buyer2 ----
  const lg = await api('/auth/login', 'POST', { email: EMAIL, password: PASS });
  const tk = (lg.json.data && lg.json.data.token) || lg.json.token;
  if (tk) { const d = await api('/auth/account', 'DELETE', { password: PASS }, tk); log('cleanup-buyer2', { status: d.status, body: JSON.stringify(d.json).slice(0, 200) }); }
  fs.writeFileSync(DIR + '/l24a-roleplay2.json', JSON.stringify(out, null, 2));
  console.log('DONE-RP2 findings:', out.findings.length, 'errors:', out.errors.length);
  await browser.close();
})().catch(e => { console.error('FATAL-RP2', e); fs.writeFileSync(DIR + '/l24a-roleplay2.json', JSON.stringify(out, null, 2)); process.exit(1); });
