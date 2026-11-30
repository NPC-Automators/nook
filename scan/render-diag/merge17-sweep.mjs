// merge17-sweep.mjs — Loop 17 merge verification: 12-page render sweep + demo login E2E
// Real Chromium (playwright-core, chromium-1148) against local :3000.
// Usage: node scan/render-diag/merge17-sweep.mjs
import { chromium } from 'playwright-core';

const BASE = 'http://localhost:3000';
const results = [];
const pageErrors = [];
let browser;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function check(page, name, url, width = 1280, height = 900) {
  await page.setViewportSize({ width, height });
  const errs = [];
  const onErr = (e) => errs.push(String(e.message || e).slice(0, 200));
  page.on('pageerror', onErr);
  try {
    const t0 = Date.now();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(2500);
    const ttfb = Date.now() - t0;
    const body = await page.evaluate(() => {
      const b = document.body ? document.body.innerText.trim() : '';
      return { len: b.length, overflowX: document.documentElement.scrollWidth > window.innerWidth, text: b.slice(0, 120) };
    });
    const ok = body.len > 200 && !body.overflowX && errs.length === 0;
    results.push({ name, url, width, ttfbMs: ttfb, bodyLen: body.len, overflowX: body.overflowX, pageErrors: errs, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name} [${width}px] ttfb~${ttfb}ms len=${body.len} overflow=${body.overflowX} errs=${errs.length} :: ${body.text.replace(/\n/g, ' | ').slice(0, 100)}`);
  } catch (e) {
    results.push({ name, url, width, ok: false, error: String(e).slice(0, 200) });
    console.log(`FAIL ${name} [${width}px] EXCEPTION ${String(e).slice(0, 200)}`);
  }
  page.off('pageerror', onErr);
}

try {
  browser = await chromium.launch({ executablePath: '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome' });
} catch {
  browser = await chromium.launch();
}
const page = await browser.newPage();
page.on('pageerror', (e) => pageErrors.push(String(e.message || e).slice(0, 200)));

// 12-page sweep @1280
await check(page, 'home', `${BASE}/`);
await check(page, 'superdeals', `${BASE}/?view=superdeals`);
await check(page, 'search', `${BASE}/?view=search&q=shirt`);
await check(page, 'pdp', `${BASE}/?view=product&id=p1001`);
await check(page, 'department', `${BASE}/?view=department&id=electronics`);
await check(page, 'store', `${BASE}/commerce.html?view=store&id=demo-store`);
await check(page, 'coupons', `${BASE}/?view=coupons`);
await check(page, 'help', `${BASE}/help.html`);
await check(page, 'seller-login', `${BASE}/commerce.html?view=seller`);
await check(page, 'seller-register', `${BASE}/commerce.html?view=seller-register`);
await check(page, 'account-loggedout', `${BASE}/?view=account`);
await check(page, 'cart', `${BASE}/?view=cart`);
// 390px spot checks
await check(page, 'home-390', `${BASE}/`, 390, 844);
await check(page, 'seller-register-390', `${BASE}/commerce.html?view=seller-register`, 390, 844);
await check(page, 'login-modal-390', `${BASE}/`, 390, 844);

// Demo login E2E: open login modal, click demo seller login, expect Seller Center
try {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  // open auth modal via header sign-in button
  const opened = await page.evaluate(() => {
    const btns = [...document.querySelectorAll('button, a')];
    const b = btns.find((x) => /sign in/i.test(x.textContent || '') && x.offsetParent);
    if (b) { b.click(); return true; }
    return false;
  });
  await sleep(1200);
  const modalInfo = await page.evaluate(() => {
    const dlg = document.querySelector('.auth-modal, [class*="auth"], dialog');
    return { opened: !!dlg, text: (dlg ? dlg.innerText : document.body.innerText).slice(0, 200) };
  });
  console.log('LOGIN MODAL opened=', opened, 'has demo button:', /demo seller/i.test(modalInfo.text));
  const demoClicked = await page.evaluate(() => {
    const btns = [...document.querySelectorAll('button')];
    const b = btns.find((x) => /demo seller/i.test(x.textContent || '') && x.offsetParent);
    if (b) { b.click(); return true; }
    return false;
  });
  await sleep(3000);
  const after = await page.evaluate(() => ({
    url: location.href,
    role: (document.body.innerText.match(/Demo Store|Seller Center/i) || ['?'])[0],
    len: document.body.innerText.trim().length,
  }));
  const demoOk = demoClicked && /seller/i.test(after.url) && after.len > 200;
  console.log(`DEMO LOGIN ${demoOk ? 'PASS' : 'FAIL'} clicked=${demoClicked} url=${after.url} marker=${after.role} len=${after.len}`);
  results.push({ name: 'demo-login-e2e', ok: demoOk, url: after.url });
  await page.screenshot({ path: '/home/hatch/workspace/nook/scan/render-diag/merge17-demo-login.png' });
} catch (e) {
  console.log('DEMO LOGIN FAIL EXCEPTION', String(e).slice(0, 200));
  results.push({ name: 'demo-login-e2e', ok: false, error: String(e).slice(0, 200) });
}

await browser.close();
const fails = results.filter((r) => !r.ok);
console.log(`\nSWEEP: ${results.length - fails.length}/${results.length} PASS, ${fails.length} FAIL. Total pageErrors: ${pageErrors.length}`);
if (fails.length) console.log('FAILS:', JSON.stringify(fails, null, 2));
import fs from 'fs';
fs.writeFileSync('/home/hatch/workspace/nook/scan/render-diag/merge17-sweep.json', JSON.stringify({ results, pageErrors }, null, 2));
process.exit(fails.length ? 1 : 0);
