/* L24-C part 2 (mine): counts vs API + live TTFB medians (current tunnel URL, timeouts). */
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
async function api(path) {
  const res = await fetch(API + path, { headers: { 'Content-Type': 'application/json' } });
  const t = await res.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 200) }; }
  return { status: res.status, json: j };
}
(async () => {
  const stats = await api('/public/stats');
  const S = stats.json.data || {};
  log('api-stats', S);
  const shirt = await api('/products?q=shirt&per_page=1');
  const shirtTotal = shirt.json.data?.total ?? shirt.json.total;
  const deals = await api('/products?department=deals&per_page=1');
  const dealsTotal = deals.json.data?.total ?? deals.json.total;
  log('api-totals', { shirtTotal, dealsTotal });
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const p = await ctx.newPage(); p.on('pageerror', e => out.errors.push(String(e)));
  await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await p.evaluate(() => localStorage.setItem('nook-bf-modal', '1'));
  const grab = async (url, fn) => { await p.goto(BASE + url, { waitUntil: 'domcontentloaded' }); await p.waitForTimeout(4000); return p.evaluate(fn); };
  const home = await grab('/', () => { const t = document.body.innerText; const m = t.match(/1[–-]18 of ([\d,]+) results/); return { line: m ? m[0] : null, cards: document.querySelectorAll('.product-card').length }; });
  const search = await grab('/?q=shirt', () => { const t = document.body.innerText; const m = t.match(/1[–-]18 of ([\d,]+)/); return { line: m ? m[0] : null, cards: document.querySelectorAll('.product-card, .rich-card').length }; });
  const sd = await grab('/commerce.html?view=superdeals', () => { const t = document.body.innerText; const m = t.match(/1[–-]18 of ([\d,]+)/); return { line: m ? m[0] : null, rich: document.querySelectorAll('.rich-card').length }; });
  const store = await grab('/commerce.html?view=store&id=demo-store', () => { const t = document.body.innerText; const m = t.match(/([\d,]+) items/); return { items: m ? m[0] : null }; });
  const suppliers = await grab('/commerce.html?view=suppliers', () => ({ cards: document.querySelectorAll('.supplier-card').length, bodyHas12: /12/.test(document.body.innerText) }));
  log('counts', { home, search, superdeals: sd, store, suppliers });
  if (home.line && !home.line.includes(String(S.products))) find('P2', 'home results count != API products', { home, api: S.products });
  if (shirtTotal != null && search.line && !search.line.includes(String(shirtTotal))) find('P2', 'search shirt count != API', { search, shirtTotal });
  if (dealsTotal != null && sd.line && !sd.line.includes(String(dealsTotal))) find('P2', 'SuperDeals count != API deals total', { sd, dealsTotal });
  await ctx.close();
  await browser.close();
  // footer link statuses, local
  {
    const r = await api('/public/stats'); // keepalive noop
    const links = JSON.parse(fs.readFileSync(OUT + 'l24c-footer-links.json', 'utf8'));
    const bad = [];
    for (const l of links) {
      const u = l.href.startsWith('http') ? l.href : BASE + l.href;
      try { const res = await fetch(u, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(15000) }); if (res.status !== 200) bad.push({ href: l.href, status: res.status }); }
      catch (e) { bad.push({ href: l.href, status: 'ERR ' + String(e).slice(0, 60) }); }
    }
    log('footer-links-status-local', { n: links.length, bad });
    if (bad.length) find('P2', 'footer links non-200 locally', bad);
  }
  // live TTFB medians, 5 runs each, 20s cap
  function ttfb(url) {
    const vals = [];
    for (let i = 0; i < 5; i++) {
      try {
        const o = execSync(`curl -s -o /dev/null --max-time 20 -w "%{http_code} %{time_starttransfer}" "${url}"`, { timeout: 25000 }).toString().trim().split(' ');
        vals.push({ code: o[0], t: parseFloat(o[1]) });
      } catch (e) { vals.push({ code: 'ERR', t: null }); }
    }
    const ts = vals.map(v => v.t).filter(x => x != null).sort((a, b) => a - b);
    return { runs: vals, median: ts.length ? ts[Math.floor(ts.length / 2)] : null };
  }
  const live = {
    url: LIVE,
    home: ttfb(LIVE + '/'),
    productsApi: ttfb(LIVE + '/api/v1/products?per_page=1'),
    account: ttfb(LIVE + '/commerce.html?view=account'),
    stats: ttfb(LIVE + '/api/v1/public/stats'),
    pdpApi: ttfb(LIVE + '/api/v1/products/00a854be-6820-46db-b84c-54d3145599dd'),
  };
  log('live-ttfb', live);
  for (const [k, v] of Object.entries(live)) if (v && v.median != null && v.median > 2) find('P3', 'live TTFB median >2s: ' + k, v);
  fs.writeFileSync(OUT + 'l24c-part2.json', JSON.stringify(out, null, 2));
  console.log('DONE findings:', out.findings.length, 'errors:', out.errors.length);
})().catch(e => { console.error('FATAL', e); fs.writeFileSync(OUT + 'l24c-part2.json', JSON.stringify(out, null, 2)); process.exit(1); });
