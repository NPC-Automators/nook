/* L24-A supplementary probe (own work, Loop 24): timed affiliate-race re-probe,
   wholesale BN h2 @1280 + precise @390 overflow element, auth dialog BN (proper),
   search sorts/filters, PDP variants/Q&A/reviews, account tabs, coins/coupons wallet,
   notifications, wishlist, Help/Eva, SuperDeals, transparency, BN leak sweep. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const fs = require('fs');
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const DIR = '/home/hatch/workspace/nook/scan/render-diag';
const EMAIL = 'l24a2-aff@nook.test';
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
  const reg = await api('/auth/register', 'POST', { name: 'L24A2 Aff', email: EMAIL, password: PASS, phone: '01712345679' });
  const token = (reg.json.data && reg.json.data.token) || reg.json.token;
  log('register-aff-buyer', { status: reg.status, hasToken: !!token });
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  async function newCtx(w, lang, tok) {
    const ctx = await browser.newContext({ viewport: { width: w, height: w < 500 ? 844 : 900 }, hasTouch: w < 500, isMobile: w < 500 });
    const p = await ctx.newPage();
    p.on('pageerror', e => out.errors.push(String(e).slice(0, 200)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate(([t, l]) => { try { if (t) localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); if (l) localStorage.setItem('nook-market-store-language', l); } catch (e) {} }, [tok || null, lang || null]);
    return { ctx, p };
  }
  const shot = (p, n) => p.screenshot({ path: `${DIR}/${n}.png` }).catch(() => {});

  // ---- A. Affiliate race, exact timings, 2x @1280 + 1x @390 ----
  const race = [];
  for (const [run, w] of [[0, 1280], [1, 1280], [2, 390]]) {
    const { ctx, p } = await newCtx(w, 'en', token);
    const t0 = Date.now();
    await p.goto(BASE + '/commerce.html?view=affiliate', { waitUntil: 'domcontentloaded' });
    const navMs = Date.now() - t0;
    let formAt = null;
    for (let i = 0; i < 60; i++) {
      const has = await p.evaluate(() => !!document.querySelector('form[data-pkf-form="affiliate"] input[name="name"]'));
      if (has) { formAt = Date.now() - t0; break; }
      await p.waitForTimeout(100);
    }
    await p.evaluate(() => {
      const f = document.querySelector('form[data-pkf-form="affiliate"]');
      f.querySelector('input[name="name"]').value = 'L24A2 Affiliate';
      f.querySelector('input[name="email"]').value = 'l24a2-aff@nook.test';
    });
    const filledAt = Date.now() - t0;
    const sample = () => p.evaluate(() => { const f = document.querySelector('form[data-pkf-form="affiliate"]'); return f ? { name: f.querySelector('input[name="name"]').value, email: f.querySelector('input[name="email"]').value } : 'no-form'; });
    const at = async (ms) => { const d = ms - (Date.now() - t0); if (d > 0) await p.waitForTimeout(d); return sample(); };
    const s15 = await at(1500), s30 = await at(3000), s50 = await at(5000), s80 = await at(8000);
    race.push({ run, w, navMs, formAtMs: formAt, filledAtMs: filledAt, at1500: s15, at3000: s30, at5000: s50, at8000: s80 });
    log('affiliate-race-run' + run, race[run]);
    await shot(p, `l24a2-affiliate-race-${run}-${w}`);
    await ctx.close();
  }
  const wiped = race.filter(r => r.at3000 === 'no-form' || r.at3000?.name === '');
  if (wiped.length) find('P1', 'affiliate form typing still wiped by late repaint', { wipedRuns: wiped.map(r => ({ run: r.run, w: r.w, filledAtMs: r.filledAtMs, at1500: r.at1500, at3000: r.at3000 })) });

  // ---- B. Wholesale BN h2 @1280 + precise overflow element @390 ----
  {
    const { ctx, p } = await newCtx(1280, 'bn', token);
    await p.goto(BASE + '/commerce.html?view=wholesale', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4500);
    const h2s = await p.evaluate(() => [...document.querySelectorAll('h2')].map(h => h.textContent.trim()).filter(Boolean));
    log('wholesale-bn-h2-1280', h2s);
    const eng = h2s.filter(h => /Business benefits|Top seller picks|Bulk saver hub|Picked for you|Products available in bulk/.test(h));
    if (eng.length) find('P2', 'wholesale BN h2s stay English @1280', eng);
    await shot(p, 'l24a2-wholesale-bn-1280');
    await ctx.close();
    const { ctx: c2, p: p2 } = await newCtx(390, 'bn', token);
    await p2.goto(BASE + '/commerce.html?view=wholesale', { waitUntil: 'domcontentloaded' });
    await p2.waitForTimeout(4500);
    const ov = await p2.evaluate(() => {
      const vw = window.innerWidth; const out = [];
      document.querySelectorAll('body *').forEach(el => {
        const r = el.getBoundingClientRect();
        if (r.right > vw + 0.5 && r.width > 0) {
          const cs = getComputedStyle(el);
          if (cs.position === 'fixed') return;
          let chain = []; let n = el;
          for (let i = 0; i < 4 && n && n !== document.body; i++) { chain.push(n.tagName + (n.id ? '#' + n.id : '') + '.' + String(n.className || '').split(' ')[0]); n = n.parentElement; }
          out.push({ tag: el.tagName, id: el.id || '', cls: String(el.className || '').slice(0, 50), right: Math.round(r.right * 10) / 10, w: Math.round(r.width), text: (el.textContent || '').trim().slice(0, 30), chain: chain.join(' > ') });
        }
      });
      out.sort((a, b) => b.right - a.right);
      return { scrollWidth: document.documentElement.scrollWidth, iw: vw, top: out.slice(0, 10) };
    });
    log('wholesale-bn-390-overflow-precise', ov);
    const bulk = ov.top.find(e => e.id === 'bulk-filter' || (e.chain || '').includes('bulk-filter'));
    if (ov.scrollWidth > 390) find('P2', 'wholesale BN @390 overflow persists', { scrollWidth: ov.scrollWidth, bulkOffender: bulk || ov.top[0] });
    await shot(p2, 'l24a2-wholesale-bn-390');
    await c2.close();
  }

  // ---- C. Auth dialog BN, proper (logged out, click header Sign in, read dialog) ----
  for (const [lang, label] of [['bn', 'bn'], ['en', 'en']]) {
    const { ctx, p } = await newCtx(1280, lang, null);
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(3500);
    const clicked = await p.evaluate(() => {
      const b = [...document.querySelectorAll('#market-header button, #market-header a, header button, header a')].find(x => /sign in|সাইন ইন/i.test(x.textContent) && x.getBoundingClientRect().width > 0);
      if (b) { b.click(); return b.textContent.trim().slice(0, 50); } return null;
    });
    await p.waitForTimeout(2000);
    const dlg = await p.evaluate(() => {
      const d = document.querySelector('dialog[open]') || document.querySelector('#panel') || document.querySelector('#suite-dialog');
      if (!d) return { open: false };
      return { open: true, title: (document.getElementById('panel-title')?.textContent || document.getElementById('modal-title')?.textContent || '').trim(), firstLines: d.innerText.slice(0, 220).replace(/\n/g, ' | ') };
    });
    log('auth-dialog-' + lang, { clicked, ...dlg });
    if (lang === 'bn' && /Sign in to Nook/.test(dlg.title || '')) find('P2', 'auth dialog title untranslated in BN', { title: dlg.title });
    if (lang === 'bn') await shot(p, 'l24a2-auth-bn-1280');
    await ctx.close();
  }

  // ---- D. Search sorts/filters ----
  {
    const { ctx, p } = await newCtx(1280, 'en', token);
    await p.goto(BASE + '/?q=shirt', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4000);
    const controls = await p.evaluate(() => ({
      selects: [...document.querySelectorAll('select')].map(s => ({ id: s.id, name: s.name, opts: [...s.options].map(o => o.textContent.trim()).slice(0, 10) })),
      sortBtns: [...document.querySelectorAll('button')].map(b => b.textContent.trim()).filter(t => /sort|price|newest|popular|relevan/i.test(t)).slice(0, 10),
      prices: [...document.querySelectorAll('.product-card')].slice(0, 8).map(c => c.innerText.match(/৳[\d,]+/)?.[0] || '?'),
    }));
    log('search-controls', controls);
    // try sort via select if present
    const sorted = await p.evaluate(async () => {
      const sels = [...document.querySelectorAll('select')];
      const sort = sels.find(s => /sort/i.test(s.id + s.name + s.outerHTML.slice(0, 200)));
      if (!sort) return { sortSelect: false };
      const opt = [...sort.options].find(o => /low|asc|cheapest/i.test(o.textContent + o.value));
      if (!opt) return { sortSelect: true, noLowOpt: [...sort.options].map(o => o.textContent) };
      sort.value = opt.value; sort.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(r => setTimeout(r, 1500));
      return { sortSelect: true, chose: opt.textContent, prices: [...document.querySelectorAll('.product-card')].slice(0, 8).map(c => c.innerText.match(/৳[\d,]+/)?.[0] || '?') };
    });
    log('search-sort-low', sorted);
    const nums = (sorted.prices || []).map(x => parseInt(String(x).replace(/[^\d]/g, ''), 10)).filter(n => !isNaN(n));
    if (nums.length >= 3) { const asc = nums.every((v, i) => i === 0 || v >= nums[i - 1]); log('search-sort-low-check', { nums, ascending: asc }); if (!asc) find('P2', 'search sort low-to-high not ascending in UI', { nums }); }
    await shot(p, 'l24a2-search-1280');
    await ctx.close();
  }

  // ---- E. PDP: variants, Q&A, reviews ----
  {
    const { ctx, p } = await newCtx(1280, 'en', token);
    await p.goto(BASE + '/commerce.html?view=product&id=' + PDP, { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4500);
    const pdp = await p.evaluate(() => {
      const txt = document.body.innerText;
      const price = (txt.match(/৳[\d,]+/g) || []).slice(0, 5);
      const variantBtns = [...document.querySelectorAll('button')].map(b => b.textContent.trim()).filter(t => /^[SMLX]{1,3}$/.test(t) || /^(S|M|L|XL|XXL)$/.test(t));
      return { sw: document.documentElement.scrollWidth, price, variantBtns: variantBtns.slice(0, 10),
        hasQA: /Questions & Answers|Q&A/i.test(txt), hasReviews: /Customer Reviews|Reviews/i.test(txt),
        reviewCount: (txt.match(/Customer Reviews \((\d+)\)/) || [])[1] || null,
        qaCount: (txt.match(/Questions & Answers \((\d+)\)/) || [])[1] || null,
        sections: [...document.querySelectorAll('h2,h3')].map(h => h.textContent.trim()).filter(Boolean).slice(0, 20) };
    });
    log('pdp-1280', pdp);
    // click a variant (L) and watch price change
    const vclick = await p.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'L' && x.getBoundingClientRect().width > 0);
      if (!b) return { clicked: false };
      const before = document.body.innerText.match(/৳[\d,]+/g)?.slice(0, 3);
      b.click(); return { clicked: true, before };
    });
    await p.waitForTimeout(1500);
    const after = await p.evaluate(() => ({ price: (document.body.innerText.match(/৳[\d,]+/g) || []).slice(0, 3) }));
    log('pdp-variant-L', { ...vclick, after });
    await shot(p, 'l24a2-pdp-1280');
    await ctx.close();
    // PDP @390 BN leak + overflow
    const { ctx: c3, p: p3 } = await newCtx(390, 'bn', token);
    await p3.goto(BASE + '/commerce.html?view=product&id=' + PDP, { waitUntil: 'domcontentloaded' });
    await p3.waitForTimeout(4000);
    const pdpBn = await p3.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, leaks: ['Add to cart', 'Buy now', 'Customer Reviews', 'Questions & Answers', 'Check availability', 'Similar items', 'See preview'].filter(s => document.body.innerText.includes(s)) }));
    log('pdp-bn-390', pdpBn);
    if (pdpBn.sw > 390) find('P2', 'PDP BN @390 overflow', pdpBn);
    if (pdpBn.leaks.length) find('P3', 'PDP BN English leftovers @390', pdpBn.leaks);
    await c3.close();
  }

  // ---- F. Account tabs enumeration + per-tab render ----
  {
    const { ctx, p } = await newCtx(1280, 'en', token);
    await p.goto(BASE + '/commerce.html?view=account', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4000);
    const tabs = await p.evaluate(() => [...document.querySelectorAll('a[href*="tab="], button[data-tab]')].map(a => ({ href: a.getAttribute('href') || '', text: a.textContent.trim().slice(0, 30) })).filter(t => t.href.includes('tab=')));
    log('account-tabs-found', tabs);
    await ctx.close();
    const tabIds = [...new Set(tabs.map(t => (t.href.match(/tab=([^&]+)/) || [])[1]).filter(Boolean))];
    for (const tab of tabIds) {
      const { ctx: c, p: pg } = await newCtx(1280, 'en', token);
      await pg.goto(BASE + '/commerce.html?view=account&tab=' + tab, { waitUntil: 'domcontentloaded' });
      await pg.waitForTimeout(3500);
      const info = await pg.evaluate(() => ({
        sw: document.documentElement.scrollWidth, h1: (document.querySelector('h1')?.textContent || '').trim().slice(0, 60),
        h2: [...document.querySelectorAll('h2')].map(h => h.textContent.trim()).slice(0, 6),
        bodyStart: document.body.innerText.slice(0, 160).replace(/\n/g, ' | '),
        smallBtns: [...document.querySelectorAll('button')].filter(b => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.height < 44; }).map(b => ({ h: Math.round(b.getBoundingClientRect().height), t: b.textContent.trim().slice(0, 30) })).slice(0, 6),
      }));
      log('account-tab-' + tab, info);
      if (info.sw > 1280) find('P2', 'account tab overflow @1280: ' + tab, info);
      await c.close();
    }
  }

  // ---- G. Coins / coupons wallet / notifications / wishlist (API + UI spot checks) ----
  {
    const coins = await api('/coins', 'GET', null, token);
    log('coins-api', { status: coins.status, body: JSON.stringify(coins.json).slice(0, 300) });
    const coupons = await api('/coupons', 'GET', null, token);
    log('coupons-api', { status: coupons.status, body: JSON.stringify(coupons.json).slice(0, 400) });
    const notif = await api('/notifications', 'GET', null, token);
    log('notifications-api', { status: notif.status, body: JSON.stringify(notif.json).slice(0, 300) });
    const wl = await api('/wishlist', 'GET', null, token);
    log('wishlist-api-empty', { status: wl.status, body: JSON.stringify(wl.json).slice(0, 200) });
    // wishlist add via UI on PDP then check account saved tab
    const { ctx, p } = await newCtx(1280, 'en', token);
    await p.goto(BASE + '/commerce.html?view=product&id=' + PDP, { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4000);
    const wclick = await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /wishlist|save|heart/i.test(x.getAttribute('aria-label') || '') || /Add to wishlist/i.test(x.textContent)); if (b) { b.click(); return b.getAttribute('aria-label') || b.textContent.trim().slice(0, 30); } return null; });
    await p.waitForTimeout(2000);
    const wl2 = await api('/wishlist', 'GET', null, token);
    log('wishlist-add-ui', { clicked: wclick, after: JSON.stringify(wl2.json).slice(0, 300) });
    await p.goto(BASE + '/commerce.html?view=account&tab=saved', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(3500);
    const saved = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, hasProduct: document.body.innerText.includes('Spykar'), bodyStart: document.body.innerText.slice(0, 200).replace(/\n/g, ' | ') }));
    log('wishlist-saved-tab', saved);
    if (wclick && !saved.hasProduct) find('P2', 'wishlist add via UI not reflected in Saved tab', { clicked: wclick, saved });
    await shot(p, 'l24a2-wishlist-saved-1280');
    await ctx.close();
  }

  // ---- H. Help / Eva ask ----
  {
    const { ctx, p } = await newCtx(1280, 'en', token);
    await p.goto(BASE + '/commerce.html?view=help', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4000);
    const help = await p.evaluate(() => ({
      sw: document.documentElement.scrollWidth, h1: (document.querySelector('h1')?.textContent || '').trim(),
      hasEva: /Eva/i.test(document.body.innerText), inputs: [...document.querySelectorAll('input[type="text"], input[type="search"], textarea')].map(i => i.placeholder || i.name).slice(0, 6),
    }));
    log('help-page', help);
    const asked = await p.evaluate(() => {
      const inp = [...document.querySelectorAll('input, textarea')].find(i => /ask|search|question/i.test((i.placeholder || '') + (i.name || '')) && i.getBoundingClientRect().width > 0);
      if (!inp) return { asked: false };
      inp.value = 'How do I track my order?'; inp.dispatchEvent(new Event('input', { bubbles: true }));
      const form = inp.closest('form'); if (form) { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); }
      else { const b = [...document.querySelectorAll('button')].find(x => /ask|search/i.test(x.textContent)); if (b) b.click(); }
      return { asked: true, ph: inp.placeholder };
    });
    await p.waitForTimeout(3000);
    const ans = await p.evaluate(() => ({ tail: document.body.innerText.slice(-600).replace(/\n/g, ' | '), hasTrack: /track/i.test(document.body.innerText) }));
    log('eva-ask', { ...asked, ...ans });
    await shot(p, 'l24a2-help-eva-1280');
    await ctx.close();
  }

  // ---- I. SuperDeals + transparency render ----
  for (const [name, url] of [['superdeals', '/commerce.html?view=superdeals'], ['transparency', '/commerce.html?view=transparency']]) {
    const { ctx, p } = await newCtx(1280, 'en', token);
    await p.goto(BASE + url, { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4000);
    const info = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, h1: (document.querySelector('h1')?.textContent || '').trim().slice(0, 70), cards: document.querySelectorAll('.product-card').length, bodyLen: document.body.innerText.length }));
    log(name + '-page', info);
    if (name === 'superdeals' && info.cards === 0) find('P2', 'SuperDeals page shows 0 product cards', info);
    await ctx.close();
  }

  // ---- J. BN broad leak sweep @390 (key views) ----
  const LEAKS = ['Add to cart', 'Buy now', 'Sign in', 'Create account', 'Search', 'Categories', 'My Orders', 'Order it again', 'Help Center', 'See preview', 'Similar items', 'Check availability', 'Hot deals', 'Business benefits', 'Top seller picks', 'Bulk saver hub', 'Picked for you', 'Products available in bulk', 'Customer Reviews', 'Questions & Answers', 'Place order', 'Track order', 'Confirm receipt', 'My Coupons', 'Notifications', 'Wishlist', 'Settings', 'Followed stores', 'Saved addresses', 'SuperDeals', 'Wholesale'];
  for (const [name, url] of [['home', '/'], ['search', '/?q=shirt'], ['pdp', '/commerce.html?view=product&id=' + PDP], ['account', '/commerce.html?view=account'], ['checkout', '/commerce.html?view=checkout'], ['wholesale', '/commerce.html?view=wholesale']]) {
    const { ctx, p } = await newCtx(390, 'bn', token);
    await p.goto(BASE + url, { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4000);
    const leaks = await p.evaluate((L) => { const t = document.body.innerText; return L.filter(s => t.includes(s)); }, LEAKS);
    const sw = await p.evaluate(() => document.documentElement.scrollWidth);
    log('bn-leak-' + name + '-390', { sw, leaks });
    if (sw > 390) find('P2', 'BN @390 overflow: ' + name, { sw });
    if (leaks.length) find('P3', 'BN English leftovers @390: ' + name, leaks);
    await ctx.close();
  }

  // cleanup affiliate test buyer
  const lg = await api('/auth/login', 'POST', { email: EMAIL, password: PASS });
  const tk = (lg.json.data && lg.json.data.token) || lg.json.token;
  if (tk) { const d = await api('/auth/account', 'DELETE', { password: PASS }, tk); log('cleanup-aff-buyer', { status: d.status, body: JSON.stringify(d.json).slice(0, 150) }); }
  fs.writeFileSync(DIR + '/l24a-audit2.json', JSON.stringify(out, null, 2));
  console.log('DONE2 findings:', out.findings.length, 'errors:', out.errors.length);
  await browser.close();
})().catch(e => { console.error('FATAL2', e); fs.writeFileSync(DIR + '/l24a-audit2.json', JSON.stringify(out, null, 2)); process.exit(1); });
