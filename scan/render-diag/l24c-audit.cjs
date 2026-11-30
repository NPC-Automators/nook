/* L24-C fresh-eyes + perf: logged-out sweep (21 views x EN/BN x 1280/390), honesty re-check,
   footer links, counts vs API, live TTFB medians, local perf numbers. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const fs = require('fs');
const { execSync } = require('child_process');
const EXE = '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const LIVE = fs.readFileSync('/home/hatch/workspace/nook/.live-url', 'utf8').trim();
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
  const stats = await api('/public/stats', 'GET');
  log('api-stats', stats.json.data || stats.json);
  const S = stats.json.data || {};

  // ---- Sweep A: 21 views x EN/BN x 1280/390 logged out
  const views = [
    ['home', '/'], ['deals', '/?department=deals#catalogue'], ['search-shirt', '/?q=shirt'],
    ['search-empty', '/?q=zzzzqqqq'], ['pdp', '/commerce.html?view=product&id=00a854be-6820-46db-b84c-54d3145599dd'],
    ['cart', '/commerce.html?view=cart'], ['account', '/commerce.html?view=account'],
    ['orders', '/commerce.html?view=orders'], ['help', '/commerce.html?view=help'],
    ['store', '/commerce.html?view=store&id=demo-store'], ['wholesale', '/commerce.html?view=wholesale'],
    ['affiliate', '/commerce.html?view=affiliate'], ['ipr', '/commerce.html?view=ipr'],
    ['transparency', '/commerce.html?view=transparency'], ['suppliers', '/commerce.html?view=suppliers'],
    ['seller-li', '/commerce.html?view=seller'], ['seller-register', '/commerce.html?view=seller-register'],
    ['rfq', '/commerce.html?view=rfq'], ['coupons', '/commerce.html?view=coupons'],
    ['coins', '/commerce.html?view=coins'], ['sitemap', '/sitemap.xml'],
  ];
  let loads = 0, overflows = 0, pageErrs = 0, deadHash = 0;
  const sweepRows = [];
  for (const lang of ['en', 'bn']) for (const w of [1280, 390]) for (const [vn, vu] of views) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
    const p = await ctx.newPage();
    const errs = []; p.on('pageerror', e => errs.push(String(e).slice(0, 120)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate((L) => { localStorage.setItem('nook-bf-modal', '1'); if (L === 'bn') localStorage.setItem('nook-market-store-language', 'bn'); }, lang);
    await p.goto(BASE + vu, { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(3500);
    const r = await p.evaluate(() => ({
      sw: document.documentElement.scrollWidth, iw: window.innerWidth,
      textLen: document.body.innerText.length,
      deadHash: [...document.querySelectorAll('a[href="#"]')].length,
      fakeTimer: /(\d{2}:\d{2}:\d{2}|ends in|hurry|only \d+ left)/i.test(document.body.innerText) ? document.body.innerText.match(/(\d{2}:\d{2}:\d{2}|ends in[^.\n]{0,40}|hurry[^.\n]{0,40})/i)?.[0] : null,
    }));
    loads++;
    if (r.sw > r.iw) { overflows++; find('P2', 'overflow ' + lang + ' ' + vn + ' @' + w, r); }
    if (errs.length) { pageErrs++; find('P1', 'pageerror ' + lang + ' ' + vn + ' @' + w, errs); }
    if (r.deadHash) { deadHash += r.deadHash; find('P3', 'dead href="#" ' + lang + ' ' + vn + ' @' + w, { n: r.deadHash }); }
    if (r.fakeTimer) find('P2', 'possible fake countdown/urgency ' + lang + ' ' + vn, { m: r.fakeTimer });
    sweepRows.push({ lang, w, vn, ...r, errs: errs.length });
    await ctx.close();
  }
  log('sweepA', { loads, overflows, pageErrs, deadHash });
  fs.writeFileSync(OUT + 'l24c-sweepA.json', JSON.stringify(sweepRows, null, 2));

  // ---- Counts vs API (logged out, EN @1280)
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage(); p.on('pageerror', e => out.errors.push('counts: ' + String(e)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate(() => localStorage.setItem('nook-bf-modal', '1'));
    const grab = async (url, fn) => { await p.goto(BASE + url, { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(4000); return p.evaluate(fn); };
    const home = await grab('/', () => { const t = document.body.innerText; const m = t.match(/1[–-]18 of ([\d,]+) results/); return { resultsLine: m ? m[0] : null, cards: document.querySelectorAll('.product-card').length }; });
    const search = await grab('/?q=shirt', () => { const t = document.body.innerText; const m = t.match(/1[–-]18 of ([\d,]+)/); return { line: m ? m[0] : null, cards: document.querySelectorAll('.product-card, .rich-card').length }; });
    const deals = await grab('/?department=deals#catalogue', () => { const t = document.body.innerText; const m = t.match(/1[–-]18 of ([\d,]+)/); return { line: m ? m[0] : null, cards: document.querySelectorAll('.product-card').length }; });
    const store = await grab('/commerce.html?view=store&id=demo-store', () => { const t = document.body.innerText; const m = t.match(/([\d,]+) items/); return { items: m ? m[0] : null, cards: document.querySelectorAll('.product-card, .rich-card').length }; });
    const suppliers = await grab('/commerce.html?view=suppliers', () => ({ cards: document.querySelectorAll('.supplier-card, article').length, text: document.body.innerText.slice(0, 200).replace(/\n/g, ' | ') }));
    log('counts', { apiStats: S, home, search, deals, store, suppliers });
    const apiShirt = await api('/products?q=shirt&per_page=1', 'GET');
    const shirtTotal = apiShirt.json.data?.total ?? apiShirt.json.total;
    log('counts-api-cross', { shirtTotal, homeTotal: S.products });
    if (home.resultsLine && !home.resultsLine.includes(String(S.products))) find('P2', 'home results count != API products', { home, api: S.products });
    if (shirtTotal != null && search.line && !search.line.includes(String(shirtTotal))) find('P2', 'search shirt count != API', { search, shirtTotal });
    if (store.items && !store.items.startsWith(String(S.stores ? '' : ''))) { /* store items is per-store, not global; skip */ }
    await ctx.close();
  }

  // ---- Footer links resolve (local + live)
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(3000);
    const links = await p.evaluate(() => [...document.querySelectorAll('footer a')].map(a => a.getAttribute('href')).filter(h => h && !h.startsWith('#') && !h.startsWith('mailto:')));
    const uniq = [...new Set(links)];
    const res = [];
    for (const h of uniq) {
      const u = h.startsWith('http') ? h : BASE + h;
      try { const r = await fetch(u, { method: 'GET', redirect: 'follow' }); res.push({ h, status: r.status }); } catch (e) { res.push({ h, status: 'ERR ' + String(e).slice(0, 60) }); }
    }
    log('footer-links-local', { n: uniq.length, bad: res.filter(x => x.status !== 200) });
    if (res.some(x => x.status !== 200)) find('P2', 'footer links non-200 locally', res.filter(x => x.status !== 200));
    // live footer links (home only, via live URL)
    const liveBad = [];
    try {
      const r = await fetch(LIVE + '/', { redirect: 'follow' });
      log('footer-links-live-home', { status: r.status });
      if (r.status !== 200) liveBad.push({ home: r.status });
    } catch (e) { liveBad.push({ home: 'ERR ' + String(e).slice(0, 80) }); }
    if (liveBad.length) find('P3', 'live home not 200', liveBad);
    await ctx.close();
  }

  // ---- Honesty re-check: Eva, feedback, affiliate (logged-in demo seller), IPR lookup of L23 report
  {
    const sLogin = await api('/auth/login', 'POST', { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
    const sToken = (sLogin.json.data && sLogin.json.data.token) || sLogin.json.token;
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage(); p.on('pageerror', e => out.errors.push('honesty: ' + String(e)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate((t) => { localStorage.setItem('nook-token', t); localStorage.setItem('nook-bf-modal', '1'); }, sToken);
    await p.goto(BASE + '/commerce.html?view=help', { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(3500);
    const eva = await p.evaluate(() => {
      const t = document.body.innerText;
      return { hasEva: /Eva/i.test(t), automatedLabel: /Automated help/i.test(t), input: !!document.querySelector('#suite-main input, #suite-main textarea') };
    });
    log('eva', eva);
    if (eva.hasEva && !eva.automatedLabel) find('P3', 'Eva automated label missing', eva);
    await p.goto(BASE + '/commerce.html?view=affiliate', { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(3500);
    const aff = await p.evaluate(() => { const t = document.body.innerText; return { code: (t.match(/NK-AF-[A-Z0-9]+/) || [])[0] || null, pending: /pending/i.test(t), noTrackingNote: /no click-tracking/i.test(t) }; });
    log('affiliate-demo', aff);
    await ctx.close();
  }

  // ---- Local perf: DCL + first-content, fresh contexts, 2 runs each
  {
    const perf = {};
    for (const [vn, vu, sel] of [['home', '/', '#main'], ['search', '/?q=shirt', '#main'], ['pdp', '/commerce.html?view=product&id=00a854be-6820-46db-b84c-54d3145599dd', '#suite-main'], ['wholesale', '/commerce.html?view=wholesale', '#suite-main'], ['deals', '/?department=deals#catalogue', '#main']]) {
      const runs = [];
      for (let i = 0; i < 2; i++) {
        const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        const p = await ctx.newPage();
        const t0 = Date.now();
        await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
        await p.evaluate(() => localStorage.setItem('nook-bf-modal', '1'));
        const t1 = Date.now();
        await p.goto(BASE + vu, { waitUntil: 'domcontentloaded' });
        // poll for first content
        let first = null;
        for (let k = 0; k < 40; k++) {
          const has = await p.evaluate((s) => { const el = document.querySelector(s); return el && el.innerText.trim().length > 50; }, sel);
          if (has) { first = Date.now() - t1; break; }
          await p.waitForTimeout(150);
        }
        const nav = await p.evaluate(() => { const n = performance.getEntriesByType('navigation')[0]; return n ? { dcl: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd) } : null; });
        runs.push({ firstContentMs: first, dclMs: nav?.dcl, loadMs: nav?.load });
        await ctx.close();
      }
      perf[vn] = runs;
    }
    log('local-perf', perf);
  }

  // ---- Live TTFB medians (5 curl runs each)
  function ttfb(url) {
    const vals = [];
    for (let i = 0; i < 5; i++) {
      try {
        const o = execSync(`curl -s -o /dev/null -w "%{http_code} %{time_starttransfer}" "${url}"`, { timeout: 30000 }).toString().trim().split(' ');
        vals.push({ code: o[0], t: parseFloat(o[1]) });
      } catch (e) { vals.push({ code: 'ERR', t: null }); }
    }
    const ts = vals.map(v => v.t).filter(x => x != null).sort((a, b) => a - b);
    return { runs: vals, median: ts.length ? ts[Math.floor(ts.length / 2)] : null };
  }
  const live = {
    home: ttfb(LIVE + '/'),
    productsApi: ttfb(LIVE + '/api/v1/products?per_page=1'),
    account: ttfb(LIVE + '/commerce.html?view=account'),
    stats: ttfb(LIVE + '/api/v1/public/stats'),
    pdpApi: ttfb(LIVE + '/api/v1/products/00a854be-6820-46db-b84c-54d3145599dd'),
  };
  log('live-ttfb', live);
  for (const [k, v] of Object.entries(live)) if (v.median != null && v.median > 2) find('P3', 'live TTFB median >2s: ' + k, v);

  fs.writeFileSync(OUT + 'l24c-audit.json', JSON.stringify(out, null, 2));
  console.log('DONE findings:', out.findings.length, 'errors:', out.errors.length);
  await browser.close();
})().catch(e => { console.error('FATAL', e); fs.writeFileSync(OUT + 'l24c-audit.json', JSON.stringify(out, null, 2)); process.exit(1); });
