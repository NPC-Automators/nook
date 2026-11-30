// merge18-diag2.mjs — full cart BN text dump + real-UUID PDP check
import { chromium } from 'playwright-core';
import fs from 'fs';
const BASE = 'http://localhost:3000';
const PID = '00a854be-6820-46db-b84c-54d3145599dd';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let browser;
try {
  browser = await chromium.launch({ executablePath: '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome' });
} catch {
  browser = await chromium.launch();
}
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const p = await ctx.newPage();
await p.goto(`${BASE}/?view=cart`, { waitUntil: 'domcontentloaded' });
await sleep(2000);
await p.evaluate(() => { localStorage.clear(); sessionStorage.clear(); localStorage.setItem('nook-market-store-language', 'bn'); });
await p.goto(`${BASE}/?view=cart`, { waitUntil: 'domcontentloaded' });
await sleep(3000);
const cartText = await p.evaluate(() => document.body.innerText);
fs.writeFileSync('/home/hatch/workspace/nook/scan/render-diag/merge18-cart-bn.txt', cartText);
console.log('CART len=', cartText.length, 'has শপিং কার্ট:', /শপিং কার্ট/.test(cartText), 'has সাইন ইন:', /সাইন ইন/.test(cartText), 'has Sign in:', /Sign in/.test(cartText));
// find the cart main section: text between header nav and footer
const idx = cartText.indexOf('কার্ট');
console.log('first কার্ট at', idx, 'context:', JSON.stringify(cartText.slice(Math.max(0, idx - 100), idx + 400)));
await ctx.close();
// Real PDP
const p2 = await browser.newPage();
await p2.setViewportSize({ width: 1280, height: 900 });
await p2.goto(`${BASE}/?view=product&id=${PID}`, { waitUntil: 'domcontentloaded' });
await sleep(4000);
const m = await p2.evaluate(() => {
  const cs = (el, prop) => el ? getComputedStyle(el)[prop] : null;
  const price = document.querySelector('#pdp-price-value');
  const h1 = document.querySelector('.pdp .pdp-info h1');
  const buy = document.querySelector('[data-do="buy-now"]') || [...document.querySelectorAll('button')].find((b) => /buy now/i.test(b.textContent || ''));
  return {
    len: document.body.innerText.trim().length,
    priceSize: cs(price, 'fontSize'), priceColor: cs(price, 'color'),
    h1Size: cs(h1, 'fontSize'), h1Text: h1 ? h1.textContent.trim().slice(0, 60) : null,
    buyBg: buy ? cs(buy, 'backgroundColor') : null, buyFound: !!buy,
  };
});
console.log('PDP-REAL', JSON.stringify(m));
const ok = m.priceSize === '40px' && m.buyBg === 'rgb(240, 6, 51)';
console.log(`T2-REAL PDP-PRICE-CTA ${ok ? 'PASS' : 'FAIL'}`);
fs.writeFileSync('/home/hatch/workspace/nook/scan/render-diag/merge18-fixups2.json', JSON.stringify({ t2real: { ...m, ok } }, null, 2));
await browser.close();
