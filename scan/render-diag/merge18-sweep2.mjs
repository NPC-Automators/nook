// merge18-sweep2.mjs — CORRECTED Loop 18 merge sweep.
// Lesson from sweep v1: product/account/cart/orders/checkout/department/store/help/seller
// views live on commerce.html, NOT on the index page (/?view=... falls back to home).
// This version asserts view-specific markers, not just body length.
import { chromium } from 'playwright-core';
import fs from 'fs';

const BASE = 'http://localhost:3000';
const PID = '00a854be-6820-46db-b84c-54d3145599dd'; // Spykar sweater (real UUID)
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

async function check(name, url, marker, width = 1280, height = 900) {
  await page.setViewportSize({ width, height });
  const errs = [];
  const onErr = (e) => errs.push(String(e.message || e).slice(0, 200));
  page.on('pageerror', onErr);
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(2500);
    const r = await page.evaluate((mk) => {
      const txt = document.body.innerText;
      return { len: txt.trim().length, overflowX: document.documentElement.scrollWidth > window.innerWidth, markerFound: mk ? new RegExp(mk).test(txt) : true };
    }, marker);
    const ok = r.len > 200 && !r.overflowX && errs.length === 0 && r.markerFound;
    results.push({ name, url, width, bodyLen: r.len, overflowX: r.overflowX, markerFound: r.markerFound, pageErrors: errs, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name} [${width}px] len=${r.len} overflow=${r.overflowX} marker=${r.markerFound} errs=${errs.length}`);
  } catch (e) {
    results.push({ name, url, width, ok: false, error: String(e).slice(0, 200) });
    console.log(`FAIL ${name} [${width}px] EXCEPTION ${String(e).slice(0, 200)}`);
  }
  page.off('pageerror', onErr);
}

await check('home', `${BASE}/`, "Today's deals");
await check('superdeals', `${BASE}/?view=superdeals`, 'SuperDeals|Super Deals');
await check('search', `${BASE}/?view=search&q=shirt`, 'results|of \\d+');
await check('pdp', `${BASE}/commerce.html?view=product&id=${PID}`, 'Spykar');
await check('department', `${BASE}/commerce.html?view=department&id=electronics`, 'Electronics');
await check('store', `${BASE}/commerce.html?view=store&id=demo-store`, 'Demo Store');
await check('coupons', `${BASE}/?view=coupons`, 'NOOKBF370');
await check('help', `${BASE}/commerce.html?view=help`, 'Help Center|Eva');
await check('seller-login', `${BASE}/commerce.html?view=seller`, 'Register.*open a store|Sign in');
await check('seller-register', `${BASE}/commerce.html?view=seller-register`, 'Start selling in 6 steps|Create your seller account');
await check('account-loggedout', `${BASE}/commerce.html?view=account`, 'Sign in|My Account|Welcome');
await check('cart', `${BASE}/commerce.html?view=cart`, 'Cart|Your cart');
await check('home-390', `${BASE}/`, "Today's deals", 390, 844);
await check('seller-register-390', `${BASE}/commerce.html?view=seller-register`, 'Start selling|Create your seller', 390, 844);
await check('pdp-390', `${BASE}/commerce.html?view=product&id=${PID}`, 'Spykar', 390, 844);

// T1 redo: BN logged-out cart on the CORRECT url
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const p = await ctx.newPage();
  await p.goto(`${BASE}/commerce.html?view=cart`, { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  await p.evaluate(() => { localStorage.clear(); sessionStorage.clear(); localStorage.setItem('nook-market-store-language', 'bn'); });
  await p.goto(`${BASE}/commerce.html?view=cart`, { waitUntil: 'domcontentloaded' });
  await sleep(2500);
  const t = await p.evaluate(() => document.body.innerText);
  const hasBn = /শপিং কার্ট|কার্ট দেখতে সাইন ইন করুন/.test(t);
  const hasEnPrompt = /Sign in to see your cart/.test(t);
  console.log(`T1 BN-LOGGEDOUT-CART ${hasBn && !hasEnPrompt ? 'PASS' : 'FAIL'} bn=${hasBn} enPrompt=${hasEnPrompt}`);
  results.push({ name: 'bn-loggedout-cart', ok: hasBn && !hasEnPrompt });
  await p.screenshot({ path: '/home/hatch/workspace/nook/scan/render-diag/merge18-cart-bn.png' });
  await ctx.close();
} catch (e) { console.log('T1 FAIL', String(e).slice(0, 150)); results.push({ name: 'bn-loggedout-cart', ok: false }); }

// T2 redo: PDP price + Buy now on the CORRECT url
try {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${BASE}/commerce.html?view=product&id=${PID}`, { waitUntil: 'domcontentloaded' });
  await sleep(3000);
  const m = await page.evaluate(() => {
    const cs = (el, prop) => el ? getComputedStyle(el)[prop] : null;
    const price = document.querySelector('#pdp-price-value');
    const h1 = document.querySelector('.pdp .pdp-info h1');
    const buy = document.querySelector('[data-do="buy-now"]') || [...document.querySelectorAll('button')].find((b) => /buy now/i.test(b.textContent || ''));
    return { priceSize: cs(price, 'fontSize'), priceColor: cs(price, 'color'), h1Size: cs(h1, 'fontSize'), buyBg: buy ? cs(buy, 'backgroundColor') : null, buyFound: !!buy };
  });
  const ok = m.priceSize === '40px' && m.buyBg === 'rgb(240, 6, 51)';
  console.log(`T2 PDP-PRICE-CTA ${ok ? 'PASS' : 'FAIL'} price=${m.priceSize} h1=${m.h1Size} buyBg=${m.buyBg}`);
  results.push({ name: 'pdp-price-cta', ok, ...m });
  await page.screenshot({ path: '/home/hatch/workspace/nook/scan/render-diag/merge18-pdp.png' });
} catch (e) { console.log('T2 FAIL', String(e).slice(0, 150)); results.push({ name: 'pdp-price-cta', ok: false }); }

await browser.close();
const fails = results.filter((r) => !r.ok);
console.log(`\nSWEEP2: ${results.length - fails.length}/${results.length} PASS, ${fails.length} FAIL. Total pageErrors: ${pageErrors.length}`);
if (fails.length) console.log('FAILS:', JSON.stringify(fails, null, 2));
fs.writeFileSync('/home/hatch/workspace/nook/scan/render-diag/merge18-sweep2.json', JSON.stringify({ results, pageErrors }, null, 2));
process.exit(fails.length ? 1 : 0);
