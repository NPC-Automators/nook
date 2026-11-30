// merge18-fixups.mjs — re-check the 3 sweep misses with corrected probes:
// T1/T3 used the wrong language key (nook-lang); real key is nook-market-store-language.
// T2 used wrong selectors; real hooks: #pdp-price-value, .pdp-info h1, [data-do="buy-now"].
import { chromium } from 'playwright-core';
import fs from 'fs';

const BASE = 'http://localhost:3000';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let browser;
try {
  browser = await chromium.launch({ executablePath: '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome' });
} catch {
  browser = await chromium.launch();
}
const results = [];
const errs = [];

// T1: BN logged-out cart, fresh context, correct lang key
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errs.push('T1:' + String(e.message || e).slice(0, 150)));
  await p.goto(`${BASE}/?view=cart`, { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  await p.evaluate(() => { localStorage.clear(); sessionStorage.clear(); localStorage.setItem('nook-market-store-language', 'bn'); });
  await p.goto(`${BASE}/?view=cart`, { waitUntil: 'domcontentloaded' });
  await sleep(2000);
  const t = await p.evaluate(() => document.body.innerText);
  const hasBn = /শপিং কার্ট|সাইন ইন করুন/.test(t);
  const hasEnPrompt = /Sign in to see your cart/.test(t);
  console.log(`T1 BN-LOGGEDOUT-CART ${hasBn && !hasEnPrompt ? 'PASS' : 'FAIL'} bn=${hasBn} enPrompt=${hasEnPrompt}`);
  results.push({ name: 'bn-loggedout-cart', ok: hasBn && !hasEnPrompt });
  await p.screenshot({ path: '/home/hatch/workspace/nook/scan/render-diag/merge18-cart-bn.png' });
  await ctx.close();
} catch (e) { console.log('T1 FAIL', String(e).slice(0, 150)); results.push({ name: 'bn-loggedout-cart', ok: false }); }

// T2: PDP price + title + Buy now, correct selectors
try {
  const p = await browser.newPage();
  p.on('pageerror', (e) => errs.push('T2:' + String(e.message || e).slice(0, 150)));
  await p.setViewportSize({ width: 1280, height: 900 });
  await p.goto(`${BASE}/?view=product&id=p1001`, { waitUntil: 'domcontentloaded' });
  await sleep(2500);
  const m = await p.evaluate(() => {
    const cs = (el, prop) => el ? getComputedStyle(el)[prop] : null;
    const price = document.querySelector('#pdp-price-value');
    const h1 = document.querySelector('.pdp .pdp-info h1');
    const buy = document.querySelector('[data-do="buy-now"]') || [...document.querySelectorAll('button')].find((b) => /buy now/i.test(b.textContent || ''));
    return {
      priceSize: cs(price, 'fontSize'), priceColor: cs(price, 'color'),
      h1Size: cs(h1, 'fontSize'),
      buyBg: buy ? cs(buy, 'backgroundColor') : null,
      buyFound: !!buy,
    };
  });
  const ok = m.priceSize === '40px' && m.buyBg === 'rgb(240, 6, 51)';
  console.log(`T2 PDP-PRICE-CTA ${ok ? 'PASS' : 'FAIL'} price=${m.priceSize} ${m.priceColor} h1=${m.h1Size} buyBg=${m.buyBg} found=${m.buyFound}`);
  results.push({ name: 'pdp-price-cta', ok, ...m });
  await p.screenshot({ path: '/home/hatch/workspace/nook/scan/render-diag/merge18-pdp.png' });
  await p.close();
} catch (e) { console.log('T2 FAIL', String(e).slice(0, 150)); results.push({ name: 'pdp-price-cta', ok: false }); }

// T3: BN store tabs, correct lang key
try {
  const p = await browser.newPage();
  p.on('pageerror', (e) => errs.push('T3:' + String(e.message || e).slice(0, 150)));
  await p.setViewportSize({ width: 1280, height: 900 });
  await p.goto(`${BASE}/commerce.html?view=store&id=demo-store`, { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  await p.evaluate(() => { localStorage.setItem('nook-market-store-language', 'bn'); });
  await p.goto(`${BASE}/commerce.html?view=store&id=demo-store`, { waitUntil: 'domcontentloaded' });
  await sleep(2000);
  const txt = await p.evaluate(() => document.body.innerText);
  const tabs = txt.match(/স্টোর হোম|পণ্য|ছাড়|মতামত/g) || [];
  const hasEnTab = /Products ⌄|Store Home/.test(txt);
  console.log(`T3 BN-STORE-TABS ${tabs.length >= 4 && !hasEnTab ? 'PASS' : 'FAIL'} bnTabs=${tabs.length} enTabLeft=${hasEnTab}`);
  results.push({ name: 'bn-store-tabs', ok: tabs.length >= 4 && !hasEnTab });
  await p.screenshot({ path: '/home/hatch/workspace/nook/scan/render-diag/merge18-store-bn.png' });
  await p.close();
} catch (e) { console.log('T3 FAIL', String(e).slice(0, 150)); results.push({ name: 'bn-store-tabs', ok: false }); }

await browser.close();
const fails = results.filter((r) => !r.ok);
console.log(`\nFIXUPS: ${results.length - fails.length}/${results.length} PASS. pageErrors: ${errs.length}`);
fs.writeFileSync('/home/hatch/workspace/nook/scan/render-diag/merge18-fixups.json', JSON.stringify({ results, pageErrors: errs }, null, 2));
process.exit(fails.length ? 1 : 0);
