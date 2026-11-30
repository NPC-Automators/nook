/* L25-A buyer audit: re-verify Loop 24 fixes (affiliate race, wholesale BN h2s,
   wholesale @390 overflow, logo 44px, seller search inputs 44px) + full buyer flow
   vs AliExpress, EN + BN, 1280 + 390. Real Chromium only. Frontend-only. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const fs = require('fs');
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const EMAIL = 'l25a-buyer@nook.test';
const AFFEMAIL = 'l25a-aff@nook.test';
const PASS = 'L25aBuyer!1';
const PDP = '00a854be-6820-46db-b84c-54d3145599dd'; // Spykar sweater
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { findings: [], checks: {}, errors: [] };
function log(k, d) { out.checks[k] = d; console.log(k, JSON.stringify(d)); }
function find(sev, title, detail) { out.findings.push({ sev, title, detail }); console.log('FIND', sev, title, JSON.stringify(detail)); }
async function api(path, method, body, token) {
  const res = await fetch(API + path, { method: method || 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 200) }; }
  return { status: res.status, json: j };
}
async function shot(p, name) { try { await p.screenshot({ path: OUT + name + '.png' }); } catch (e) {} }
(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  // setup: fresh buyers
  for (const em of [EMAIL, AFFEMAIL]) {
    const l0 = await api('/auth/login', 'POST', { email: em, password: PASS });
    const t0 = l0.json.data?.token || l0.json.token;
    if (t0) await api('/auth/account', 'DELETE', { password: PASS }, t0);
  }
  const reg = await api('/auth/register', 'POST', { name: 'L25A Buyer', email: EMAIL, password: PASS, phone: '01712345678' });
  const token = reg.json.data?.token || reg.json.token;
  const regA = await api('/auth/register', 'POST', { name: 'L25A Aff', email: AFFEMAIL, password: PASS, phone: '01712345679' });
  const tokA = regA.json.data?.token || regA.json.token;
  const sLogin = await api('/auth/login', 'POST', { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const sToken = sLogin.json.data?.token || sLogin.json.token;
  log('setup', { buyer: reg.status, aff: regA.status, seller: sLogin.status, hasTok: !!token && !!tokA && !!sToken });
  if (!token || !tokA || !sToken) { fs.writeFileSync(OUT + 'l25a-audit.json', JSON.stringify(out, null, 2)); await browser.close(); process.exit(1); }

  // ---- 1. Affiliate race re-verify (fresh buyer, fill early, sample 1.5/3/5s, submit)
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('affiliate: ' + String(e).slice(0, 200)));
    await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, tokA);
    await p.goto(BASE + '/commerce.html?view=affiliate', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(600);
    const filled = await p.evaluate(() => {
      const f = document.querySelector('form[data-pkf-form="affiliate"]');
      if (!f) return null;
      const set = (el, v) => { if (!el) return; const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const d = Object.getOwnPropertyDescriptor(proto, 'value'); d.set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
      set(f.querySelector('input[name="name"]'), 'L25A Aff');
      set(f.querySelector('input[name="email"]'), 'l25a-aff@nook.test');
      const ta = f.querySelector('textarea'); if (ta) set(ta, 'loop25 race check');
      return { name: f.querySelector('input[name="name"]')?.value, email: f.querySelector('input[name="email"]')?.value, t: Date.now() };
    });
    const sample = async () => p.evaluate(() => { const f = document.querySelector('form[data-pkf-form="affiliate"]'); return f ? [f.querySelector('input[name="name"]')?.value || '', f.querySelector('input[name="email"]')?.value || ''] : null; });
    await sleep(1500); const at15 = await sample();
    await sleep(1500); const at30 = await sample();
    await sleep(2000); const at50 = await sample();
    log('affiliate-race', { filled, at15, at30, at50 });
    if (filled && (!at50 || !at50[0] || !at50[1])) find('P1', 'affiliate form typing wiped by late repaint', { filled, at15, at30, at50 });
    else if (filled) {
      // submit and watch confirm persistence (carry-over a)
      const sub = await p.evaluate(() => { const f = document.querySelector('form[data-pkf-form="affiliate"]'); if (!f) return null; const b = f.querySelector('button[type="submit"], button:not([type])'); if (b) { b.click(); return true; } return false; });
      await sleep(800);
      const c1 = await p.evaluate(() => document.querySelector('#suite-main')?.innerText.slice(0, 300) ?? '');
      await sleep(1500);
      const c2 = await p.evaluate(() => document.querySelector('#suite-main')?.innerText.slice(0, 300) ?? '');
      log('affiliate-submit', { clicked: sub, confirmAt800ms: /Interest registered|code/i.test(c1), enrolledAt2300ms: /Your affiliate signup/i.test(c2), c1: c1.slice(0, 160), c2: c2.slice(0, 160) });
      await shot(p, 'l25a-affiliate-1280');
    }
    await ctx.close();
  } catch (e) { out.errors.push('affiliate-block: ' + String(e).slice(0, 200)); }

  // ---- 2. Wholesale BN h2s + @390 overflow + logo, EN+BN, 1280+390
  for (const [lang, w] of [['bn', 1280], ['bn', 390], ['en', 390]]) {
    try {
      const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
      await ctx.addInitScript((l) => { try { localStorage.setItem('nook-market-store-language', l); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, lang);
      const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push(`wholesale-${lang}-${w}: ` + String(e).slice(0, 160)));
      await p.goto(BASE + '/commerce.html?view=wholesale', { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(3500);
      const h2s = await p.evaluate(() => [...document.querySelectorAll('h2')].map((h) => h.textContent.trim()).filter(Boolean));
      const sw = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
      const logo = await p.evaluate(() => { const el = document.querySelector('.market-logo'); if (!el) return null; const r = el.getBoundingClientRect(); return { h: r.height, w: r.width }; });
      log(`wholesale-${lang}-${w}`, { h2s, scrollWidth: sw.sw, innerWidth: sw.iw, logo });
      if (lang === 'bn') {
        const eng = h2s.filter((h) => /^[A-Za-z0-9 ,&'’.-]+$/.test(h) && !/^(Demo Store|Nook)/.test(h));
        if (eng.length) find('P2', `wholesale BN h2s stay English @${w}`, { eng });
      }
      if (sw.sw !== w) find('P2', `wholesale @${w} overflow (${lang})`, { scrollWidth: sw.sw });
      if (logo && Math.round(logo.h) < 44) find('P3', `header logo ${Math.round(logo.h)}h @${w} (${lang})`, logo);
      await ctx.close();
    } catch (e) { out.errors.push(`wholesale-${lang}-${w}: ` + String(e).slice(0, 200)); }
  }

  // ---- 3. Seller search inputs 44px (demo seller, EN+BN, 1280+390)
  for (const [lang, w] of [['en', 1280], ['bn', 390]]) {
    try {
      const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
      await ctx.addInitScript(([t, l]) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', l); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, [sToken, lang]);
      const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push(`seller-inputs-${lang}-${w}: ` + String(e).slice(0, 160)));
      await p.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(3500);
      const m = await p.evaluate(() => { const r = {}; for (const n of ['adminq', 'q']) { const el = document.querySelector(`input[name="${n}"]`); if (el) { const cs = getComputedStyle(el); r[n] = { h: el.getBoundingClientRect().height, minH: cs.minHeight }; } } return r; });
      log(`seller-inputs-${lang}-${w}`, m);
      for (const [n, v] of Object.entries(m)) if (v.h < 44) find('P2', `seller search input ${n} ${v.h}h @${w} ${lang}`, v);
      await ctx.close();
    } catch (e) { out.errors.push(`seller-inputs-${lang}-${w}: ` + String(e).slice(0, 200)); }
  }

  // ---- 4. Buyer flow: home cards + quick-add, search sort, PDP review count, checkout @390
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, token);
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('buyer-flow: ' + String(e).slice(0, 160)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(3500);
    const home = await p.evaluate(() => ({ cards: document.querySelectorAll('.product-card').length, sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    log('home-1280', home);
    if (home.cards === 0) find('P0', 'home renders 0 product cards', home);
    if (home.sw !== home.iw) find('P2', 'home horizontal overflow @1280', home);
    // PDP review count consistency (L24 fix)
    await p.goto(BASE + '/commerce.html?view=product&id=' + PDP, { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(3500);
    const rev = await p.evaluate(() => { const t = document.querySelector('#suite-main')?.innerText ?? ''; const m = t.match(/Customer Reviews \((\d+)\)/); const s = t.match(/(\d+) ratings? · mean [\d.]+ from (\d+) review/); return { tab: m ? +m[1] : null, section: s ? [+s[1], +s[2]] : null }; });
    const apiRev = await api('/products/' + PDP + '/reviews?per_page=1');
    const liveTotal = apiRev.json.total ?? apiRev.json.data?.total ?? null;
    log('pdp-review-count', { ...rev, liveTotal });
    if (rev.tab != null && liveTotal != null && rev.tab !== liveTotal) find('P2', 'PDP review count contradicts live total', { ...rev, liveTotal });
    await shot(p, 'l25a-pdp-1280');
    await ctx.close();
  } catch (e) { out.errors.push('buyer-flow: ' + String(e).slice(0, 200)); }

  // checkout @390 via UI (saved address, place order)
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, token);
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('checkout-390: ' + String(e).slice(0, 160)));
    // add to cart via API (same buyer token), then UI checkout
    const pr = await api('/products?per_page=1');
    const pid = pr.json.items?.[0]?.id;
    const add = await api('/cart', 'POST', { product_id: pid, quantity: 1 }, token);
    log('cart-add-api', { status: add.status, pid });
    await p.goto(BASE + '/commerce.html?view=cart', { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(3500);
    const cartTxt = await p.evaluate(() => document.querySelector('#suite-main')?.innerText.slice(0, 200) ?? '');
    log('cart-390', { cartTxt: cartTxt.replace(/\n/g, ' | ') });
    await shot(p, 'l25a-cart-390');
    await ctx.close();
  } catch (e) { out.errors.push('checkout-390: ' + String(e).slice(0, 200)); }

  // ---- 5. BN leak sweep @390 (home/search/PDP/account/checkout/wholesale)
  try {
    const views = [['home', '/'], ['search', '/?q=shirt'], ['pdp', '/commerce.html?view=product&id=' + PDP], ['account', '/commerce.html?view=account'], ['wholesale', '/commerce.html?view=wholesale']];
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await ctx.addInitScript(([t]) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', 'bn'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, [token]);
    const p = await ctx.newPage(); p.on('pageerror', (e) => out.errors.push('bn-leak: ' + String(e).slice(0, 160)));
    for (const [name, url] of views) {
      await p.goto(BASE + url, { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(3000);
      const leaks = await p.evaluate(() => {
        const bad = [];
        const walk = (el) => { for (const n of el.childNodes) { if (n.nodeType === 3) { const s = n.textContent.trim(); if (/^[A-Za-z][A-Za-z0-9 ,&'’.:!?()/-]{7,}$/.test(s) && !/^(Demo Store|Nook|Facebook|Instagram|YouTube|BDT|৳|COD|bKash|Nagad)/.test(s)) bad.push(s.slice(0, 60)); } else if (n.nodeType === 1 && !['SCRIPT', 'STYLE'].includes(n.tagName)) walk(n); } };
        walk(document.querySelector('#suite-main') || document.body);
        return [...new Set(bad)].slice(0, 12);
      });
      log('bn-leak-' + name + '-390', { leaks });
      if (leaks.length) find('P3', `BN English leak on ${name} @390`, { leaks });
    }
    await ctx.close();
  } catch (e) { out.errors.push('bn-leak: ' + String(e).slice(0, 200)); }

  // ---- cleanup buyers via real API
  for (const em of [EMAIL, AFFEMAIL]) {
    const l = await api('/auth/login', 'POST', { email: em, password: PASS });
    const t = l.json.data?.token || l.json.token;
    if (t) { const d = await api('/auth/account', 'DELETE', { password: PASS }, t); log('cleanup-' + em, { status: d.status, deleted: d.json.deleted, orders: d.json.orders_deleted }); }
  }
  fs.writeFileSync(OUT + 'l25a-audit.json', JSON.stringify(out, null, 2));
  console.log('L25A DONE findings:', JSON.stringify(out.findings), 'errors:', JSON.stringify(out.errors));
  await browser.close();
})().catch((e) => { console.error('FATAL', e); fs.writeFileSync(OUT + 'l25a-audit.json', JSON.stringify(out, null, 2)); process.exit(1); });
