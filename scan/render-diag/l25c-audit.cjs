/* L25-C fresh-eyes + perf: sweep vs AliExpress (honesty re-check, footer links, counts
   vs API), live TTFB medians, local perf numbers, carry-overs (a) affiliate confirm
   flash, (b) radar-tab h2 "Top stores" BN, (c) cold first-content variance.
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
const liveUrl = () => fs.readFileSync('/home/hatch/workspace/nook/.live-url', 'utf8').trim();
(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const sLogin = await api('/auth/login', 'POST', { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const sToken = sLogin.json.data?.token || sLogin.json.token;

  // ---- 1. Sweep 14 views x EN/BN x 1280/390
  const VIEWS = [['home', '/'], ['deals', '/?department=deals#catalogue'], ['search', '/?q=shirt'], ['pdp', '/commerce.html?view=product&id=00a854be-6820-46db-b84c-54d3145599dd'], ['cart', '/commerce.html?view=cart'], ['orders', '/commerce.html?view=orders'], ['account', '/commerce.html?view=account'], ['help', '/commerce.html?view=help'], ['store', '/commerce.html?view=store&id=demo-store'], ['wholesale', '/commerce.html?view=wholesale'], ['radar', '/commerce.html?view=wholesale&tab=radar'], ['affiliate', '/commerce.html?view=affiliate'], ['ipr', '/commerce.html?view=ipr'], ['suppliers', '/commerce.html?view=suppliers']];
  const sweep = [];
  for (const lang of ['en', 'bn']) {
    for (const w of [1280, 390]) {
      const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
      await ctx.addInitScript(([t, l]) => { try { if (t) localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', l); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, [sToken, lang]);
      const p = await ctx.newPage();
      for (const [name, url] of VIEWS) {
        const errs = [];
        p.on('pageerror', (e) => errs.push(String(e).slice(0, 120)));
        try {
          await p.goto(BASE + url, { waitUntil: 'domcontentloaded', timeout: 30000 }); await sleep(2800);
          const m = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, h1: document.querySelector('h1')?.textContent?.trim() ?? '', deadHref: [...document.querySelectorAll('a[href="#"], a[href=""]')].length, txt: (document.querySelector('#suite-main')?.innerText ?? document.body.innerText).slice(0, 40) }));
          sweep.push({ view: name, lang, w, ...m, pageErrors: errs });
          if (errs.length) find('P2', `page errors on ${name} ${lang} @${w}`, { errs });
          if (m.sw !== w) find('P2', `overflow on ${name} ${lang} @${w}`, { sw: m.sw });
          if (m.deadHref) find('P3', `dead href="#" links on ${name} ${lang} @${w}`, { n: m.deadHref });
        } catch (e) { sweep.push({ view: name, lang, w, error: String(e).slice(0, 160) }); out.errors.push(`sweep ${name} ${lang} ${w}: ` + String(e).slice(0, 160)); }
      }
      await ctx.close();
    }
  }
  log('sweep', { loads: sweep.length, withErrors: sweep.filter((s) => (s.pageErrors || []).length).length, overflow: sweep.filter((s) => s.sw && s.sw !== s.iw).map((s) => `${s.view}/${s.lang}@${s.w}=${s.sw}`), deadHrefViews: sweep.filter((s) => s.deadHref).map((s) => `${s.view}/${s.lang}@${s.w}:${s.deadHref}`) });

  // ---- 2. Counts vs API
  try {
    const pr = await api('/products?per_page=1');
    const total = pr.json.total ?? pr.json.data?.total ?? null;
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' }); await sleep(3500);
    const homeTxt = await p.evaluate(() => document.body.innerText.match(/1–18 of ([\d,]+) results/)?.[1] ?? null);
    await p.goto(BASE + '/?q=shirt', { waitUntil: 'domcontentloaded' }); await sleep(3000);
    const searchTxt = await p.evaluate(() => document.body.innerText.match(/1–18 of ([\d,]+) results/)?.[1] ?? null);
    const sh = await api('/products?q=shirt&per_page=1');
    const shTotal = sh.json.total ?? sh.json.data?.total ?? null;
    await p.goto(BASE + '/commerce.html?view=store&id=demo-store', { waitUntil: 'domcontentloaded' }); await sleep(3000);
    const storeTxt = await p.evaluate(() => document.body.innerText.match(/([\d,]+) items/)?.[1] ?? null);
    log('counts', { apiTotal: total, homeShows: homeTxt, searchApi: shTotal, searchShows: searchTxt, storeShows: storeTxt });
    if (total != null && homeTxt && +homeTxt.replace(/,/g, '') !== total) find('P2', 'home count contradicts API total', { apiTotal: total, homeShows: homeTxt });
    if (shTotal != null && searchTxt && +searchTxt.replace(/,/g, '') !== shTotal) find('P2', 'search count contradicts API total', { apiTotal: shTotal, searchShows: searchTxt });
    await ctx.close();
  } catch (e) { out.errors.push('counts: ' + String(e).slice(0, 200)); }

  // ---- 3. Radar tab BN (carry-over b) + EN control
  for (const lang of ['bn', 'en']) {
    try {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      await ctx.addInitScript((l) => { try { localStorage.setItem('nook-market-store-language', l); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, lang);
      const p = await ctx.newPage();
      await p.goto(BASE + '/commerce.html?view=wholesale&tab=radar', { waitUntil: 'domcontentloaded' }); await sleep(3500);
      const h2s = await p.evaluate(() => [...document.querySelectorAll('h2')].map((h) => h.textContent.trim()).filter(Boolean));
      const tabs = await p.evaluate(() => [...document.querySelectorAll('.biz-tabs a')].map((a) => a.textContent.trim()));
      log('radar-' + lang, { h2s, tabs });
      if (lang === 'bn' && h2s.includes('Top stores')) find('P3', 'radar-tab h2 "Top stores" still English in BN', { h2s });
      if (lang === 'bn' && tabs.includes('Shop Radar')) find('P3', 'radar tab label "Shop Radar" still English in BN', { tabs });
      await ctx.close();
    } catch (e) { out.errors.push('radar-' + lang + ': ' + String(e).slice(0, 200)); }
  }

  // ---- 4. Honesty spot checks (served JS + render)
  try {
    const files = ['suite.js', 'market.js', 'seller.js', 'help.js', 'storefront.js'];
    const hits = {};
    for (const f of files) {
      const t = await (await fetch(BASE + '/market-assets/' + f)).text();
      hits[f] = { fivePct: (t.match(/Extra 5% off with coins/g) || []).length, welcomeDeal: (t.match(/Welcome deal/g) || []).length, fakeStats: (t.match(/5M\+|20M\+/g) || []).length };
    }
    log('honesty-served-js', hits);
    for (const [f, h] of Object.entries(hits)) {
      if (h.fivePct) find('P1', `"Extra 5% off with coins" back in ${f}`, h);
      if (h.welcomeDeal) find('P2', `"Welcome deal" label present in ${f}`, h);
    }
    // SuperBuyer stats live?
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' }); await sleep(3500);
    const stats = await p.evaluate(() => { const t = document.body.innerText; const m = t.match(/([\d,]+)\+?\s*(products|departments|stores)/gi) || []; return m.slice(0, 6); });
    log('superbuyer-stats', { stats });
    await ctx.close();
  } catch (e) { out.errors.push('honesty: ' + String(e).slice(0, 200)); }

  // ---- 5. Footer links resolve (local + live, capped)
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' }); await sleep(3500);
    const links = await p.evaluate(() => [...document.querySelectorAll('footer a, #market-footer a')].map((a) => a.getAttribute('href')).filter((h) => h && !h.startsWith('#') && !h.startsWith('javascript')));
    const localRes = [];
    for (const h of [...new Set(links)]) {
      try { const r = await fetch(BASE + h, { signal: AbortSignal.timeout(8000) }); localRes.push({ h, s: r.status }); } catch (e) { localRes.push({ h, s: 'ERR ' + String(e).slice(0, 40) }); }
    }
    const badLocal = localRes.filter((r) => r.s !== 200 && r.s !== 302);
    log('footer-links-local', { n: links.length, bad: badLocal });
    if (badLocal.length) find('P2', 'footer links fail locally', { bad: badLocal });
    const live = liveUrl();
    const liveRes = [];
    for (const h of [...new Set(links)].slice(0, 18)) {
      try { const r = await fetch(live + h, { signal: AbortSignal.timeout(15000) }); liveRes.push({ h, s: r.status }); } catch (e) { liveRes.push({ h, s: 'ERR ' + String(e).slice(0, 40) }); }
    }
    const badLive = liveRes.filter((r) => r.s !== 200 && r.s !== 302);
    log('footer-links-live', { live, n: liveRes.length, bad: badLive });
    if (badLive.length) find('P3', 'footer links fail on live tunnel', { bad: badLive });
    await ctx.close();
  } catch (e) { out.errors.push('footer: ' + String(e).slice(0, 200)); }

  // ---- 6. Live TTFB medians (5 runs each, current tunnel, capped)
  try {
    const live = liveUrl();
    const paths = [['home', '/'], ['products-api', '/api/v1/products?per_page=1'], ['account', '/commerce.html?view=account'], ['pdp-api', '/api/v1/products/00a854be-6820-46db-b84c-54d3145599dd']];
    const ttfb = {};
    for (const [name, path] of paths) {
      const times = [];
      for (let i = 0; i < 5; i++) {
        try { const t0 = Date.now(); const r = await fetch(live + path, { signal: AbortSignal.timeout(15000) }); await r.text(); times.push(Date.now() - t0); } catch (e) { times.push(null); }
      }
      const ok = times.filter((t) => t != null).sort((a, b) => a - b);
      ttfb[name] = { medianMs: ok.length ? ok[Math.floor(ok.length / 2)] : null, runs: times, live };
    }
    log('live-ttfb', ttfb);
  } catch (e) { out.errors.push('ttfb: ' + String(e).slice(0, 200)); }

  // ---- 7. Local perf: cold first-content, fresh contexts, 2 runs
  try {
    const perf = {};
    const pages = [['home', '/'], ['deals', '/?department=deals#catalogue'], ['search', '/?q=shirt'], ['pdp', '/commerce.html?view=product&id=00a854be-6820-46db-b84c-54d3145599dd'], ['account', '/commerce.html?view=account'], ['seller', '/commerce.html?view=seller'], ['wholesale', '/commerce.html?view=wholesale']];
    for (const [name, url] of pages) {
      perf[name] = [];
      for (let run = 0; run < 2; run++) {
        const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        const p = await ctx.newPage();
        const t0 = Date.now();
        await p.goto(BASE + url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        const dcl = Date.now() - t0;
        // first content: wait until main has >200 chars of text
        let first = null;
        for (let i = 0; i < 40; i++) { await sleep(250); const len = await p.evaluate(() => (document.querySelector('#suite-main')?.innerText ?? document.body.innerText ?? '').length); if (len > 200) { first = Date.now() - t0; break; } }
        perf[name].push({ dclMs: dcl, firstContentMs: first });
        await ctx.close();
      }
    }
    log('local-perf', perf);
    const ranges = { home: [1600, 2000], deals: [3300, 4200], pdp: [2000, 2300] };
    for (const [k, [lo, hi]] of Object.entries(ranges)) {
      const vals = perf[k].map((r) => r.firstContentMs).filter((v) => v != null);
      const worst = Math.max(...vals);
      if (worst > hi * 1.5) find('P3', `cold first-content regressed on ${k} (${worst}ms vs Loop 24 ${lo}–${hi}ms)`, { vals });
    }
  } catch (e) { out.errors.push('perf: ' + String(e).slice(0, 200)); }

  fs.writeFileSync(OUT + 'l25c-audit.json', JSON.stringify(out, null, 2));
  console.log('L25C DONE findings:', JSON.stringify(out.findings), 'errors:', JSON.stringify(out.errors));
  await browser.close();
})().catch((e) => { console.error('FATAL', e); fs.writeFileSync(OUT + 'l25c-audit.json', JSON.stringify(out, null, 2)); process.exit(1); });
