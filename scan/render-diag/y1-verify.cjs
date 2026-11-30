// L22-Y1 verification: items 1-4. Fresh buyers via real API only;
// cleanup via real API only (clear cart, delete address, delete account).
// Passwords are generated per-run and never printed.
const { chromium } = require('/home/hatch/workspace/nook/scan/render-diag/l22c-tools/node_modules/playwright-core');
const { execSync } = require('child_process');
const fs = require('fs');
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001';
const EXE = '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome';
const SPYKAR = '00a854be-6820-46db-b84c-54d3145599dd';
const CURL_ENV = { ...process.env, no_proxy: 'localhost,127.0.0.1', http_proxy: '', https_proxy: '', HTTP_PROXY: '', HTTPS_PROXY: '' };

function api(method, path, token, body) {
  const args = ['curl', '-s', '-w', '\n%{http_code}', '-X', method, `${API}${path}`];
  if (token) args.push('-H', `Authorization: Bearer ${token}`);
  if (body) args.push('-H', 'Content-Type: application/json', '-d', JSON.stringify(body));
  const out = execSync(args.map((a) => `'${String(a).replace(/'/g, `'\\''`)}'`).join(' '), { env: CURL_ENV, encoding: 'utf8' });
  const cut = out.lastIndexOf('\n');
  return { status: Number(out.slice(cut + 1).trim()), json: JSON.parse(out.slice(0, cut) || '{}') };
}

(async () => {
  const res = { errors: [] };
  const ts = Date.now();
  const pw = `Y1v-${ts}-xQ9!`;
  // --- setup: buyer WITH saved address + cart; buyer WITHOUT address + cart
  const mkBuyer = (tag, withAddr) => {
    const email = `y1-${tag}-${ts}@nook.test`;
    const r = api('POST', '/api/v1/auth/register', null, { email, password: pw, name: 'Y1 Buyer', phone: '01712345678' });
    if (r.status !== 201) throw new Error(`register ${tag} -> ${r.status} ${JSON.stringify(r.json)}`);
    const token = r.json.data.token;
    let addrId = null;
    if (withAddr) {
      const a = api('POST', '/api/v1/addresses', token, { label: 'Home', recipient: 'Test Buyer', phone: '01712345678', address_line: 'House 12, Road 5, Dhanmondi, Dhaka — Apartment 4B, Building C', city: 'Dhaka', state: 'Dhaka', country: 'Bangladesh', postal_code: '1205', is_default: true });
      if (a.status !== 201) throw new Error(`address -> ${a.status} ${JSON.stringify(a.json)}`);
      addrId = a.json.data.id;
    }
    const c = api('POST', '/api/v1/cart', token, { product_id: SPYKAR, qty: 1 });
    if (c.status !== 200 && c.status !== 201) throw new Error(`cart -> ${c.status} ${JSON.stringify(c.json)}`);
    return { email, token, addrId };
  };
  const buyerAddr = mkBuyer('addr', true);
  const buyerNoAddr = mkBuyer('noaddr', false);
  res.setup = { addrBuyer: { hasAddress: true, addrId: Boolean(buyerAddr.addrId) }, noAddrBuyer: { hasAddress: false } };

  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });
  const pageErrors = [];
  async function newPage(width, lang, token, touch) {
    const ctx = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: !!touch, isMobile: !!touch });
    await ctx.addInitScript(({ lang: l, token: t }) => {
      try {
        localStorage.setItem('nook-market-store-language', l);
        if (t) localStorage.setItem('nook-token', t);
      } catch (e) {}
    }, { lang, token });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => pageErrors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error') pageErrors.push('console: ' + m.text()); });
    return { ctx, page };
  }
  const measureCheckout = async (page) => page.evaluate(() => {
    const sel = document.querySelector('#checkout-address');
    const btn = [...document.querySelectorAll('button')].find((b) => /Place order/i.test(b.textContent || ''));
    const r = (el) => el ? { l: Math.round(el.getBoundingClientRect().left), r: Math.round(el.getBoundingClientRect().right), w: Math.round(el.getBoundingClientRect().width) } : null;
    return {
      scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth,
      hasSavedAddrSelect: Boolean(sel), selectRect: r(sel),
      selectOptionLen: sel ? (sel.options[sel.selectedIndex]?.textContent || '').length : 0,
      placeOrder: btn ? { ...r(btn), visible: btn.offsetParent !== null, disabled: btn.disabled } : null,
    };
  });

  // --- ITEM 1: checkout with saved address at 320/390/1280; control no-address at 390
  res.item1 = {};
  for (const w of [320, 390, 1280]) {
    const { ctx, page } = await newPage(w, 'en', buyerAddr.token, false);
    await page.goto(BASE + '/commerce.html?view=checkout', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    await page.waitForSelector('#checkout-address', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(500);
    res.item1['w' + w] = await measureCheckout(page);
    await page.screenshot({ path: OUT + `y1-checkout-${w}.png` });
    await ctx.close();
  }
  {
    const { ctx, page } = await newPage(390, 'en', buyerNoAddr.token, false);
    await page.goto(BASE + '/commerce.html?view=checkout', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    res.item1.controlNoAddr390 = await measureCheckout(page);
    await page.screenshot({ path: OUT + 'y1-checkout-390-noaddr.png' });
    await ctx.close();
  }

  // --- ITEM 2: search overlay geometry, EN + BN, desktop hover + touch
  res.item2 = {};
  async function searchGeo(width, lang, touch, hover) {
    const { ctx, page } = await newPage(width, lang, null, touch);
    await page.goto(BASE + '/commerce.html?view=search&q=shoes', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    const before = await page.evaluate(() => {
      const vw = window.innerWidth;
      const cards = [...document.querySelectorAll('.search-grid .rich-card')];
      const btns = [...document.querySelectorAll('.search-grid .preview-btn, .search-grid .similar-btn')];
      const over = btns.filter((b) => b.getBoundingClientRect().right > vw + 0.5 || b.getBoundingClientRect().left < -0.5);
      const grid = document.querySelector('.search-grid');
      const cols = grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 0;
      const labels = [...document.querySelectorAll('.search-grid .preview-btn')].slice(0, 3).map((b) => b.textContent.trim());
      const simLabels = [...document.querySelectorAll('.search-grid .similar-btn')].slice(0, 3).map((b) => b.textContent.trim());
      return { vw, cards: cards.length, cols, btns: btns.length, overCount: over.length,
        overSample: over.slice(0, 3).map((b) => ({ r: Math.round(b.getBoundingClientRect().right), label: b.textContent.trim().slice(0, 30) })),
        labels, simLabels };
    });
    let hoverState = null;
    if (hover) {
      const card = await page.$('.search-grid .rich-card');
      if (card) { await card.hover({ position: { x: 20, y: 20 } }).catch(() => {}); }
      await page.waitForTimeout(600);
      hoverState = await page.evaluate(() => {
        const h = document.querySelector('.search-grid .card-hover');
        return h ? { opacity: getComputedStyle(h).opacity } : null;
      });
    }
    await page.screenshot({ path: OUT + `y1-search-${width}${touch ? '-touch' : ''}${lang === 'bn' ? '-bn' : ''}.png` });
    await ctx.close();
    return { ...before, hoverState };
  }
  res.item2.en320 = await searchGeo(320, 'en', false, true);
  res.item2.en390 = await searchGeo(390, 'en', false, true);
  res.item2.en390touch = await searchGeo(390, 'en', true, false);
  res.item2.en1280 = await searchGeo(1280, 'en', false, true);
  res.item2.bn320 = await searchGeo(320, 'bn', false, true);
  res.item2.bn390touch = await searchGeo(390, 'bn', true, false);

  // --- ITEM 3: BN strings on home + store page; EN regression check
  async function collectTexts(url, lang, width) {
    const { ctx, page } = await newPage(width, lang, null, false);
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3000);
    const out = await page.evaluate(() => {
      const ratings = [...document.querySelectorAll('.listing-rating')].slice(0, 8).map((el) => el.textContent.trim().replace(/\s+/g, ' '));
      const preview = [...document.querySelectorAll('.preview-btn')].slice(0, 3).map((b) => b.textContent.trim());
      const similar = [...document.querySelectorAll('.similar-btn')].slice(0, 3).map((b) => b.textContent.trim());
      const body = document.body.innerText;
      return { ratings, preview, similar,
        hasNotRated: /Not rated/.test(body), hasSoldEn: /\d[\d,]*\+? sold/.test(body),
        hasBnSold: /বিক্রি/.test(body), hasBnNotRated: /রেটিং নেই/.test(body),
        hasSeePreviewEn: preview.includes('See preview'), hasSimilarEn: similar.includes('Similar items') };
    });
    await ctx.close();
    return out;
  }
  res.item3 = {};
  res.item3.homeBN = await collectTexts(BASE + '/', 'bn', 390);
  res.item3.homeEN = await collectTexts(BASE + '/', 'en', 390);
  res.item3.storeBN = await collectTexts(BASE + '/commerce.html?view=store&id=demo-store', 'bn', 390);
  res.item3.storeEN = await collectTexts(BASE + '/commerce.html?view=store&id=demo-store', 'en', 390);
  {
    const { ctx, page } = await newPage(390, 'bn', null, false);
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3000);
    await page.screenshot({ path: OUT + 'y1-home-390-bn.png' });
    await ctx.close();
    const { ctx: c2, page: p2 } = await newPage(390, 'bn', null, false);
    await p2.goto(BASE + '/commerce.html?view=store&id=demo-store', { waitUntil: 'domcontentloaded' });
    await p2.waitForTimeout(3000);
    await p2.screenshot({ path: OUT + 'y1-store-390-bn.png' });
    await c2.close();
  }

  // --- ITEM 4: sitemap
  res.item4 = {};
  const sm = execSync(`curl -s ${BASE}/sitemap.xml`, { env: CURL_ENV, encoding: 'utf8' });
  const locs = [...sm.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  res.item4.totalLocs = locs.length;
  res.item4.bareProduct = locs.filter((u) => /view=product(?!&id=|&[^ ]*id=)/.test(u) && !/id=/.test(u));
  res.item4.gated = locs.filter((u) => /view=(cart|checkout|orders|account)(&|$)/.test(u));
  res.item4.badStatus = [];
  for (const u of [...new Set(locs)]) {
    const path = u.replace(/^https?:\/\/[^/]+/, '');
    const code = execSync(`curl -s -o /dev/null -w '%{http_code}' '${BASE}${path}'`, { env: CURL_ENV, encoding: 'utf8' }).trim();
    if (code !== '200') res.item4.badStatus.push({ u, code });
  }
  // graceful bare/unknown views, 0 page errors
  for (const v of ['product', 'bogus-view-xyz']) {
    const { ctx, page } = await newPage(1280, 'en', null, false);
    const errs0 = pageErrors.length;
    await page.goto(BASE + `/commerce.html?view=${v}`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    const t = await page.evaluate(() => document.body.innerText.slice(0, 400));
    res.item4['view_' + v] = { newPageErrors: pageErrors.length - errs0, bodyHasNotFound: /not found/i.test(t) || /no results|empty/i.test(t), bodyLen: t.length };
    await ctx.close();
  }
  res.pageErrors = pageErrors.slice(0, 10);
  res.pageErrorCount = pageErrors.length;

  // --- cleanup via real API only
  res.cleanup = {};
  for (const [tag, b] of [['addr', buyerAddr], ['noaddr', buyerNoAddr]]) {
    const c = api('DELETE', '/api/v1/cart', b.token);
    let a = null;
    if (b.addrId) a = api('DELETE', `/api/v1/addresses/${b.addrId}`, b.token);
    const d = api('DELETE', '/api/v1/auth/account', b.token);
    res.cleanup[tag] = { clearCart: c.status, deleteAddress: a ? a.status : 'n/a', deleteAccount: d.status };
  }
  fs.writeFileSync(OUT + 'y1-verify.json', JSON.stringify(res, null, 2));
  await browser.close();
  console.log(JSON.stringify(res, null, 2));
})().catch((e) => { console.error('VERIFY FAILED', e); process.exit(1); });
