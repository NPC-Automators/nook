// merge18-diag.mjs — dump actual rendered text for the two still-failing checks
import { chromium } from 'playwright-core';
const BASE = 'http://localhost:3000';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let browser;
try {
  browser = await chromium.launch({ executablePath: '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome' });
} catch {
  browser = await chromium.launch();
}
// Cart BN logged-out
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const p = await ctx.newPage();
await p.goto(`${BASE}/?view=cart`, { waitUntil: 'domcontentloaded' });
await sleep(2000);
await p.evaluate(() => { localStorage.clear(); sessionStorage.clear(); localStorage.setItem('nook-market-store-language', 'bn'); });
await p.goto(`${BASE}/?view=cart`, { waitUntil: 'domcontentloaded' });
await sleep(3000);
const cart = await p.evaluate(() => ({
  lang: document.documentElement.lang,
  stored: localStorage.getItem('nook-market-store-language'),
  text: document.body.innerText.slice(0, 600),
}));
console.log('CART lang=', cart.lang, 'stored=', cart.stored);
console.log('CART TEXT:\n' + cart.text);
await ctx.close();
// PDP
const p2 = await browser.newPage();
await p2.setViewportSize({ width: 1280, height: 900 });
await p2.goto(`${BASE}/?view=product&id=p1001`, { waitUntil: 'domcontentloaded' });
await sleep(5000);
const pdp = await p2.evaluate(() => ({
  len: document.body.innerText.trim().length,
  priceEl: !!document.querySelector('#pdp-price-value'),
  pdpPrice: !!document.querySelector('.pdp-price'),
  h1: !!document.querySelector('.pdp-info h1'),
  buyNow: [...document.querySelectorAll('button')].map((b) => b.textContent.trim()).filter((t) => /buy/i.test(t)),
  head: document.body.innerText.slice(0, 300),
}));
console.log('PDP len=', pdp.len, 'priceEl=', pdp.priceEl, 'pdpPrice=', pdp.pdpPrice, 'h1=', pdp.h1, 'buyBtns=', JSON.stringify(pdp.buyNow));
console.log('PDP HEAD:\n' + pdp.head);
await browser.close();
