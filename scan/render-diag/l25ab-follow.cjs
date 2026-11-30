/* L25 follow-up probes for inconclusives from L25-A/B:
   1. coupon Delete confirm (correct create payload)
   2. >5MB image: text diff before/after setInputFiles (static hint excluded)
   3. dialog close x size @1280 (fresh dialog)
   4. 40h inputs census desktop (store-profile/settings/affiliate/verification file
      inputs, orders bulk-ship select + tracking input, products View link)
   5. affiliate submit proper (real submit button, code/enrolled check)
   6. BN UI-copy candidates: PDP "Service commitment"/"Shipping Free"/"Delivery …";
      wholesale "Sourcing"/"Shop Radar"/"Services"/"Financial services"/"Item analysis"/
      "Dropshipping API"/"RFQ for product sourcing"/"Tips for starting your business"/
      "WHOLESALE FEST"/"Phone cases for resale" etc. — with element context.
   Real Chromium only. Frontend-only. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const fs = require('fs');
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { findings: [], checks: {}, errors: [] };
function log(k, d) { out.checks[k] = d; console.log(k, JSON.stringify(d)); }
function find(sev, title, detail) { out.findings.push({ sev, title, detail }); console.log('FIND', sev, title, JSON.stringify(detail)); }
async function api(path, method, body, token) {
  const res = await fetch(API + path, { method: method || 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 200) }; }
  return { status: res.status, json: j };
}
const PDP = '00a854be-6820-46db-b84c-54d3145599dd';
(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const sLogin = await api('/auth/login', 'POST', { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const sToken = sLogin.json.data?.token || sLogin.json.token;
  const mkCtx = async (w, lang, tok) => {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
    await ctx.addInitScript(([t, l]) => { try { if (t) localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', l); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, [tok || null, lang || 'en']);
    return ctx;
  };

  // ---- 1. coupon Delete confirm (correct payload)
  try {
    const cc = await api('/seller/coupons', 'POST', { code: 'L25B1', kind: 'percent', percent: 10, off: 0, min_spend: 0, scope: 'store' }, sToken);
    log('coupon-create2', { status: cc.status, id: cc.json.data?.id || cc.json.id || JSON.stringify(cc.json).slice(0, 120) });
    const ctx = await mkCtx(1280, 'en', sToken);
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('coupon2: ' + String(e).slice(0, 160)));
    let dialogSeen = null;
    p.on('dialog', async (d) => { dialogSeen = d.type() + ': ' + d.message().slice(0, 140); await d.dismiss(); });
    await p.goto(BASE + '/commerce.html?view=seller&tab=discounts', { waitUntil: 'domcontentloaded' }); await sleep(3200);
    const clicked = await p.evaluate(() => { const row = [...document.querySelectorAll('table.commerce-table tr')].find((r) => r.innerText.includes('L25B1')); const b = row?.querySelector('[data-do="seller-coupon-delete"]'); if (b) { b.click(); return b.innerText.trim() || b.getAttribute('data-do'); } return null; });
    await sleep(1800);
    const after = await api('/seller/coupons', 'GET', null, sToken);
    const list = after.json.items || after.json.data?.items || after.json.data || [];
    const gone = Array.isArray(list) ? !list.some((c) => (c.code || '') === 'L25B1') : null;
    const dlgOpen = await p.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.slice(0, 200) : null; });
    log('coupon-delete2', { clicked, dialogSeen, dlgOpen, gone });
    if (clicked && gone && !dialogSeen && !dlgOpen) find('P2', 'coupon Delete has no confirmation (deleted immediately)', { dialogSeen });
    else if (clicked && !gone) find('P3', 'coupon Delete DID ask for confirmation', { dialogSeen, dlgOpen });
    // cleanup if still present
    if (!gone) { const row = Array.isArray(list) ? list.find((c) => (c.code || '') === 'L25B1') : null; if (row?.id) await api('/seller/coupons/' + row.id, 'DELETE', null, sToken); }
    await ctx.close();
  } catch (e) { out.errors.push('coupon2: ' + String(e).slice(0, 200)); }

  // ---- 2. >5MB image diff
  try {
    const ctx = await mkCtx(1280, 'en', sToken);
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('bigimg2: ' + String(e).slice(0, 160)));
    await p.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' }); await sleep(3200);
    await p.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
    await sleep(1500);
    const before = await p.evaluate(() => document.querySelector('dialog[open]')?.innerText ?? '');
    const input = await p.$('dialog[open] form[data-form="seller-product"] input[type="file"]');
    if (input) { await input.setInputFiles('/tmp/l25b-big.png'); await sleep(1500); }
    const afterTxt = await p.evaluate(() => document.querySelector('dialog[open]')?.innerText ?? '');
    const newText = afterTxt.split('\n').filter((l) => l.trim() && !before.includes(l.trim())).slice(0, 8);
    const fileShown = await p.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? /l25b-big|7\.7 ?MB|7,|too large|exceeds/i.test(d.innerText) : false; });
    log('big-image-diff', { inputFound: !!input, newText, fileShown });
    if (input && !newText.some((l) => /too large|exceed|5 ?MB|max/i.test(l))) find('P2', '>5MB image: no inline error at selection', { newText });
    await ctx.close();
  } catch (e) { out.errors.push('bigimg2: ' + String(e).slice(0, 200)); }

  // ---- 3. dialog close x @1280 (fresh dialog)
  try {
    const ctx = await mkCtx(1280, 'en', sToken);
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('closex: ' + String(e).slice(0, 160)));
    await p.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' }); await sleep(3200);
    await p.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
    await sleep(1800);
    const cx = await p.evaluate(() => { const d = document.querySelector('dialog[open]'); if (!d) return { open: false }; const cands = [...d.querySelectorAll('button')].map((b) => ({ txt: (b.textContent || '').trim().slice(0, 20), aria: b.getAttribute('aria-label') || '', cls: (b.className || '').slice(0, 50), h: Math.round(b.getBoundingClientRect().height), w: Math.round(b.getBoundingClientRect().width) })); return { open: true, cands: cands.slice(0, 8) }; });
    log('dialog-close-x2', cx);
    const small = (cx.cands || []).filter((b) => (/^×$/.test(b.txt) || /close/i.test(b.aria)) && b.h < 44);
    if (small.length) find('P3', 'dialog close x <44px @1280', { small });
    await ctx.close();
  } catch (e) { out.errors.push('closex: ' + String(e).slice(0, 200)); }

  // ---- 4. 40h inputs census desktop @1280
  try {
    const ctx = await mkCtx(1280, 'en', sToken);
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('census2: ' + String(e).slice(0, 160)));
    const measure = async () => p.evaluate(() => {
      const res = [];
      document.querySelectorAll('.seller-content input, .seller-content select, .seller-content textarea, .seller-content button, .seller-content a').forEach((el) => { const r = el.getBoundingClientRect(); if (r.height > 0 && r.height < 44 && r.width > 15) { const cs = getComputedStyle(el); res.push({ tag: el.tagName, type: el.type || '', name: el.name || '', txt: (el.innerText || el.value || '').trim().slice(0, 36), h: Math.round(r.height), minH: cs.minHeight }); } });
      return res.slice(0, 25);
    });
    for (const tab of ['store-profile', 'settings', 'affiliate', 'verification', 'orders', 'products']) {
      await p.goto(BASE + '/commerce.html?view=seller&tab=' + tab, { waitUntil: 'domcontentloaded' }); await sleep(3000);
      const m = await measure();
      log('census-' + tab + '-1280', { small: m });
      if (m.length) find('P3', `small targets <44h on seller ${tab} @1280`, { n: m.length, sample: m.slice(0, 6) });
    }
    await ctx.close();
  } catch (e) { out.errors.push('census2: ' + String(e).slice(0, 200)); }

  // ---- 5. affiliate submit proper
  try {
    const reg = await api('/auth/register', 'POST', { name: 'L25A Aff2', email: 'l25a-aff2@nook.test', password: 'L25aAff2!1', phone: '01712345680' });
    const tok = reg.json.data?.token || reg.json.token;
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, tok);
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('affsub: ' + String(e).slice(0, 160)));
    await p.goto(BASE + '/commerce.html?view=affiliate', { waitUntil: 'domcontentloaded' }); await sleep(2500);
    const filled = await p.evaluate(() => {
      const f = document.querySelector('form[data-pkf-form="affiliate"]');
      if (!f) return null;
      const set = (el, v) => { if (!el) return; const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const d = Object.getOwnPropertyDescriptor(proto, 'value'); d.set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
      set(f.querySelector('input[name="name"]'), 'L25A Aff2');
      set(f.querySelector('input[name="email"]'), 'l25a-aff2@nook.test');
      const sel = f.querySelector('select'); if (sel && sel.options.length > 1) set(sel, sel.options[1].value);
      const ta = f.querySelector('textarea'); if (ta) set(ta, 'loop25 submit check');
      const btn = [...f.querySelectorAll('button')].find((b) => /register|submit|join|apply/i.test(b.textContent));
      return { hasForm: true, btn: btn ? btn.textContent.trim().slice(0, 40) : null };
    });
    if (filled?.btn) {
      await p.evaluate(() => { const f = document.querySelector('form[data-pkf-form="affiliate"]'); const btn = [...f.querySelectorAll('button')].find((b) => /register|submit|join|apply/i.test(b.textContent)); btn?.click(); });
      await sleep(1200);
      const s1 = await p.evaluate(() => document.querySelector('#suite-main')?.innerText ?? '');
      await sleep(2000);
      const s2 = await p.evaluate(() => document.querySelector('#suite-main')?.innerText ?? '');
      log('affiliate-submit2', { filled, codeAt1200: /NK-AF-[0-9A-F]+/.test(s1), codeAt3200: /NK-AF-[0-9A-F]+/.test(s2), confirmAt1200: /Interest registered/i.test(s1), enrolledAt3200: /Your affiliate signup/i.test(s2), s1head: s1.slice(0, 200).replace(/\n/g, ' | '), s2head: s2.slice(0, 200).replace(/\n/g, ' | ') });
      if (/NK-AF-[0-9A-F]+/.test(s1) && !/Interest registered/i.test(s1)) find('P3', 'affiliate confirm flash: code shown but "Interest registered" text absent at 1.2s', {});
    } else log('affiliate-submit2', { filled, note: 'no submit button found' });
    await ctx.close();
    const d = await api('/auth/account', 'DELETE', { password: 'L25aAff2!1' }, tok);
    log('cleanup-aff2', { status: d.status });
  } catch (e) { out.errors.push('affsub: ' + String(e).slice(0, 200)); }

  // ---- 6. BN UI-copy candidates with context
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', 'bn'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, sToken);
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('bnctx: ' + String(e).slice(0, 160)));
    const locate = async (terms) => p.evaluate((terms) => {
      const res = {};
      for (const term of terms) {
        const els = [...document.querySelectorAll('#suite-main *')].filter((el) => el.childNodes.length && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.includes(term)));
        res[term] = els.slice(0, 3).map((el) => ({ tag: el.tagName, cls: (el.className || '').toString().slice(0, 40), parent: el.parentElement?.className?.toString().slice(0, 40) || '', txt: el.textContent.trim().slice(0, 80) }));
      }
      return res;
    }, terms);
    await p.goto(BASE + '/commerce.html?view=product&id=' + PDP, { waitUntil: 'domcontentloaded' }); await sleep(3200);
    const pdpCtx = await locate(['Service commitment', 'Shipping Free', 'Delivery Dec']);
    log('pdp-bn-context', pdpCtx);
    for (const [term, hits] of Object.entries(pdpCtx)) if (hits.length) find('P3', `PDP BN UI copy still English: "${term}"`, { hits });
    await p.goto(BASE + '/commerce.html?view=wholesale', { waitUntil: 'domcontentloaded' }); await sleep(3200);
    const wsCtx = await locate(['Sourcing', 'Shop Radar', 'Services', 'Financial services', 'Item analysis', 'Dropshipping API', 'RFQ for product sourcing', 'Tips for starting your business', 'WHOLESALE FEST', 'Phone cases for resale', 'Kitchen gadgets in bulk', 'LED strip lights wholesale']);
    log('wholesale-bn-context', wsCtx);
    for (const [term, hits] of Object.entries(wsCtx)) if (hits.length) find('P3', `wholesale BN UI copy still English: "${term}"`, { hits: hits.slice(0, 2) });
    await ctx.close();
  } catch (e) { out.errors.push('bnctx: ' + String(e).slice(0, 200)); }

  fs.writeFileSync(OUT + 'l25ab-follow.json', JSON.stringify(out, null, 2));
  console.log('L25AB FOLLOW DONE findings:', JSON.stringify(out.findings), 'errors:', JSON.stringify(out.errors));
  await browser.close();
})().catch((e) => { console.error('FATAL', e); fs.writeFileSync(OUT + 'l25ab-follow.json', JSON.stringify(out, null, 2)); process.exit(1); });
