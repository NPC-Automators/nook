// merge17-fixups.mjs — re-check the two sweep misses with corrected probes:
// 1) Help Center lives at /commerce.html?view=help (no public/help.html exists)
// 2) Demo login E2E via [data-demo-login-btn] in the auth modal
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
const page = await browser.newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(String(e.message || e).slice(0, 150)));

// 1) Help
await page.setViewportSize({ width: 1280, height: 900 });
await page.goto(`${BASE}/commerce.html?view=help`, { waitUntil: 'domcontentloaded', timeout: 30000 });
await sleep(2500);
const help = await page.evaluate(() => ({
  len: document.body.innerText.trim().length,
  overflowX: document.documentElement.scrollWidth > window.innerWidth,
  head: document.body.innerText.slice(0, 120).replace(/\n/g, ' | '),
}));
console.log(`HELP ${help.len > 500 && !help.overflowX ? 'PASS' : 'FAIL'} len=${help.len} overflow=${help.overflowX} :: ${help.head}`);

// 2) Demo login E2E
await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
await sleep(1500);
const signin = await page.evaluate(() => {
  const btns = [...document.querySelectorAll('header button, header a')];
  const b = btns.find((x) => /^\s*sign in\s*$/i.test(x.textContent || ''));
  if (b) { b.click(); return (b.textContent || '').trim(); }
  return null;
});
console.log('header Sign in clicked:', signin);
await sleep(1200);
const demoVisible = await page.evaluate(() => {
  const b = document.querySelector('[data-demo-login-btn]');
  return b ? { label: b.textContent.trim(), visible: !!b.offsetParent } : null;
});
console.log('demo button:', JSON.stringify(demoVisible));
if (demoVisible) {
  await page.click('[data-demo-login-btn]');
  await sleep(3500);
  const after = await page.evaluate(() => ({
    url: location.href,
    hasSellerCenter: /Seller Center/i.test(document.body.innerText),
    hasDemoStore: /Demo Store/i.test(document.body.innerText),
    len: document.body.innerText.trim().length,
  }));
  const ok = /seller/i.test(after.url) && after.hasSellerCenter && after.len > 200;
  console.log(`DEMO LOGIN ${ok ? 'PASS' : 'FAIL'} url=${after.url} sellerCenter=${after.hasSellerCenter} demoStore=${after.hasDemoStore} len=${after.len}`);
  await page.screenshot({ path: '/home/hatch/workspace/nook/scan/render-diag/merge17-demo-login.png' });
  fs.writeFileSync('/home/hatch/workspace/nook/scan/render-diag/merge17-fixups.json', JSON.stringify({ help, signin, demoVisible, after, demoOk: ok, pageErrors: errs }, null, 2));
} else {
  console.log('DEMO LOGIN FAIL — no demo button found');
  fs.writeFileSync('/home/hatch/workspace/nook/scan/render-diag/merge17-fixups.json', JSON.stringify({ help, signin, demoVisible, demoOk: false, pageErrors: errs }, null, 2));
}
console.log('pageErrors:', errs.length, errs.slice(0, 3));
await browser.close();
process.exit(demoVisible ? 0 : 1);
