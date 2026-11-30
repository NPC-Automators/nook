// merge18-sweep.mjs — Loop 18 merge verification (FRONTEND-ONLY gates):
// 12-page render sweep + targeted checks of Loop 18 fixes + demo login E2E.
// Real Chromium (playwright-core, chromium-1148) against local :3000.
import { chromium } from 'playwright-core';
import fs from 'fs';

const BASE = 'http://localhost:3000';
const results = [];
const pageErrors = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let browser;
try {
  browser = await chromium.launch({ executablePath: '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome' });
} catch {
  browser = await chromium.launch();
}
const page = await browser.newPage();
page.on('pageerror', (e) => pageErrors.push(String(e.message || e).slice(0, 200)));

async function check(name, url, width = 1280, height = 900) {
  await page.setViewportSize({ width, height });
  const errs = [];
  const onErr = (e) => errs.push(String(e.message || e).slice(0, 200));
  page.on('pageerror', onErr);
  try {
    const t0 = Date.now();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(2500);
    const body = await page.evaluate(() => ({
      len: document.body ? document.body.innerText.trim().length : 0,
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
    }));
    const ok = body.len > 200 && !body.overflowX && errs.length === 0;
    results.push({ name, url, width, ttfbMs: Date.now() - t0, bodyLen: body.len, overflowX: body.overflowX, pageErrors: errs, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name} [${width}px] len=${body.len} overflow=${body.overflowX} errs=${errs.length}`);
  } catch (e) {
    results.push({ name, url, width, ok: false, error: String(e).slice(0, 200) });
    console.log(`FAIL ${name} [${width}px] EXCEPTION ${String(e).slice(0, 200)}`);
  }
  page.off('pageerror', onErr);
}

// 12-page sweep @1280
await check('home', `${BASE}/`);
await check('superdeals', `${BASE}/?view=superdeals`);
await check('search', `${BASE}/?view=search&q=shirt`);
await check('pdp', `${BASE}/?view=product&id=p1001`);
await check('department', `${BASE}/?view=department&id=electronics`);
await check('store', `${BASE}/commerce.html?view=store&id=demo-store`);
await check('coupons', `${BASE}/?view=coupons`);
await check('help', `${BASE}/commerce.html?view=help`);
await check('seller-login', `${BASE}/commerce.html?view=seller`);
await check('seller-register', `${BASE}/commerce.html?view=seller-register`);
await check('account-loggedout', `${BASE}/?view=account`);
await check('cart', `${BASE}/?view=cart`);
// 390px spot checks
await check('home-390', `${BASE}/`, 390, 844);
await check('seller-register-390', `${BASE}/commerce.html?view=seller-register`, 390, 844);
await check('pdp-390', `${BASE}/?view=product&id=p1001`, 390, 844);

// --- Targeted Loop 18 fix checks ---
// T1: BN logged-out cart (F-1 dispute: U1 says Bangla, L18-A said English — settle it)
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const p = await ctx.newPage();
  await p.goto(`${BASE}/?view=cart`, { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  await p.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  // switch to Bangla via the language control, then reload cart logged-out
  await p.evaluate(() => { try { localStorage.setItem('nook-lang', 'bn'); } catch (e) {} });
  await p.goto(`${BASE}/?view=cart`, { waitUntil: 'domcontentloaded' });
  await sleep(2000);
  const t = await p.evaluate(() => document.body.innerText);
  const hasBn = /শপিং কার্ট|সাইন ইন করুন/.test(t);
  const hasEnPrompt = /Sign in to see your cart/.test(t);
  console.log(`T1 BN-LOGGEDOUT-CART ${hasBn && !hasEnPrompt ? 'PASS' : 'FAIL'} bn=${hasBn} enPrompt=${hasEnPrompt}`);
  results.push({ name: 'bn-loggedout-cart', ok: hasBn && !hasEnPrompt });
  await ctx.close();
} catch (e) { console.log('T1 FAIL', String(e).slice(0, 150)); results.push({ name: 'bn-loggedout-cart', ok: false }); }

// T2: PDP price prominence + red Buy now (F-5)
try {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${BASE}/?view=product&id=p1001`, { waitUntil: 'domcontentloaded' });
  await sleep(2500);
  const m = await page.evaluate(() => {
    const price = document.querySelector('.pdp-price, [class*="price"]');
    const h1 = document.querySelector('.pdp-info h1, .pdp h1');
    const buy = [...document.querySelectorAll('button')].find((b) => /buy now/i.test(b.textContent || ''));
    const cs = (el, prop) => el ? getComputedStyle(el)[prop] : null;
    return {
      priceSize: cs(price, 'fontSize'), priceColor: cs(price, 'color'),
      h1Size: cs(h1, 'fontSize'),
      buyBg: buy ? cs(buy, 'backgroundColor') : null,
    };
  });
  const ok = m.priceSize === '40px' && m.buyBg === 'rgb(240, 6, 51)';
  console.log(`T2 PDP-PRICE-CTA ${ok ? 'PASS' : 'FAIL'} price=${m.priceSize} ${m.priceColor} h1=${m.h1Size} buyBg=${m.buyBg}`);
  results.push({ name: 'pdp-price-cta', ok, ...m });
} catch (e) { console.log('T2 FAIL', String(e).slice(0, 150)); results.push({ name: 'pdp-price-cta', ok: false }); }

// T3: BN store tabs (U3 wiring + U1 keys)
try {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${BASE}/commerce.html?view=store&id=demo-store`, { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  await page.evaluate(() => { try { localStorage.setItem('nook-lang', 'bn'); } catch (e) {} });
  await page.goto(`${BASE}/commerce.html?view=store&id=demo-store`, { waitUntil: 'domcontentloaded' });
  await sleep(2000);
  const tabs = await page.evaluate(() => document.body.innerText.match(/স্টোর হোম|পণ্য|ছাড়|মতামত/g) || []);
  const hasEnTab = /Products ⌄|Store Home/.test(await page.evaluate(() => document.body.innerText));
  console.log(`T3 BN-STORE-TABS ${tabs.length >= 4 && !hasEnTab ? 'PASS' : 'FAIL'} bnTabs=${tabs.length} enTabLeft=${hasEnTab}`);
  results.push({ name: 'bn-store-tabs', ok: tabs.length >= 4 && !hasEnTab });
} catch (e) { console.log('T3 FAIL', String(e).slice(0, 150)); results.push({ name: 'bn-store-tabs', ok: false }); }

// T4: seller sidebar taps at 390px (P1) — demo login first, then tap each sidebar link
try {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => pageErrors.push('T4:' + String(e.message || e).slice(0, 150)));
  await p.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  await p.evaluate(() => {
    const b = [...document.querySelectorAll('header button, header a')].find((x) => /^\s*sign in\s*$/i.test(x.textContent || ''));
    if (b) b.click();
  });
  await sleep(1200);
  await p.click('[data-demo-login-btn]');
  await sleep(3000);
  const landed = await p.evaluate(() => /seller/i.test(location.href) && /Seller Center/i.test(document.body.innerText));
  let tapped = 0, failed = [];
  if (landed) {
    const links = await p.$$eval('.seller-sidebar nav a', (as) => as.map((a) => a.textContent.trim()));
    for (const label of links.slice(0, 12)) {
      try {
        await p.evaluate((lbl) => {
          const a = [...document.querySelectorAll('.seller-sidebar nav a')].find((x) => x.textContent.trim() === lbl);
          if (a) a.click();
        }, label);
        await sleep(600);
        tapped++;
      } catch (e) { failed.push(label); }
    }
  }
  console.log(`T4 SIDEBAR-390 ${landed && tapped >= 10 && failed.length === 0 ? 'PASS' : 'FAIL'} landed=${landed} tapped=${tapped} failed=${JSON.stringify(failed)}`);
  results.push({ name: 'sidebar-390-taps', ok: landed && tapped >= 10 && failed.length === 0, tapped });
  await p.screenshot({ path: '/home/hatch/workspace/nook/scan/render-diag/merge18-sidebar-390.png' });
  await ctx.close();
} catch (e) { console.log('T4 FAIL', String(e).slice(0, 150)); results.push({ name: 'sidebar-390-taps', ok: false }); }

// T5: demo login E2E @1280
try {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('header button, header a')].find((x) => /^\s*sign in\s*$/i.test(x.textContent || ''));
    if (b) b.click();
  });
  await sleep(1200);
  await page.click('[data-demo-login-btn]');
  await sleep(3500);
  const after = await page.evaluate(() => ({
    url: location.href,
    sellerCenter: /Seller Center/i.test(document.body.innerText),
    demoStore: /Demo Store/i.test(document.body.innerText),
    len: document.body.innerText.trim().length,
  }));
  const ok = /seller/i.test(after.url) && after.sellerCenter && after.len > 200;
  console.log(`T5 DEMO-LOGIN ${ok ? 'PASS' : 'FAIL'} url=${after.url} len=${after.len}`);
  results.push({ name: 'demo-login-e2e', ok, url: after.url });
  await page.screenshot({ path: '/home/hatch/workspace/nook/scan/render-diag/merge18-demo-login.png' });
} catch (e) { console.log('T5 FAIL', String(e).slice(0, 150)); results.push({ name: 'demo-login-e2e', ok: false }); }

await browser.close();
const fails = results.filter((r) => !r.ok);
console.log(`\nSWEEP: ${results.length - fails.length}/${results.length} PASS, ${fails.length} FAIL. Total pageErrors: ${pageErrors.length}`);
if (fails.length) console.log('FAILS:', JSON.stringify(fails, null, 2));
fs.writeFileSync('/home/hatch/workspace/nook/scan/render-diag/merge18-sweep.json', JSON.stringify({ results, pageErrors }, null, 2));
process.exit(fails.length ? 1 : 0);
