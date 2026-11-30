// L22-Y1 follow-up: (a) full-body graceful-state check for bare/unknown
// views; (b) separate JS pageerrors from console resource errors and
// capture the failing request URLs (tunnel failures).
const { chromium } = require('/home/hatch/workspace/nook/scan/render-diag/l22c-tools/node_modules/playwright-core');
const fs = require('fs');
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const BASE = 'http://localhost:3000';
const EXE = '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome';
(async () => {
  const res = {};
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });
  for (const [tag, url] of [['bare-product', '/commerce.html?view=product'], ['bad-view', '/commerce.html?view=bogus-view-xyz']]) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 844 } });
    await ctx.addInitScript(() => { try { localStorage.setItem('nook-market-store-language', 'en'); } catch (e) {} });
    const page = await ctx.newPage();
    const jsErrs = []; const failedReqs = [];
    page.on('pageerror', (e) => jsErrs.push(String(e)));
    page.on('requestfailed', (r) => failedReqs.push(r.url().slice(0, 120) + ' :: ' + (r.failure()?.errorText || '')));
    await page.goto(BASE + url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    const body = await page.evaluate(() => document.body.innerText);
    res[tag] = { jsErrors: jsErrs, bodyHasNotFound: /product not found|not found/i.test(body),
      mainSnippet: body.replace(/\n+/g, ' | ').slice(0, 600) };
    await page.screenshot({ path: OUT + `y1-${tag}.png` });
    await ctx.close();
  }
  // failing-request sample on the home page (characterise tunnel errors)
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await ctx.addInitScript(() => { try { localStorage.setItem('nook-market-store-language', 'en'); } catch (e) {} });
    const page = await ctx.newPage();
    const failedReqs = []; const jsErrs = [];
    page.on('pageerror', (e) => jsErrs.push(String(e)));
    page.on('requestfailed', (r) => failedReqs.push(r.url().slice(0, 140) + ' :: ' + (r.failure()?.errorText || '')));
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3000);
    const hosts = {};
    for (const f of failedReqs) { const h = (f.match(/^https?:\/\/([^/]+)/) || [])[1] || 'relative'; hosts[h] = (hosts[h] || 0) + 1; }
    res.homeFailedReqs = { total: failedReqs.length, hosts, jsErrors: jsErrs, sample: [...new Set(failedReqs)].slice(0, 8) };
    await ctx.close();
  }
  fs.writeFileSync(OUT + 'y1-followup.json', JSON.stringify(res, null, 2));
  await browser.close();
  console.log(JSON.stringify(res, null, 2));
})().catch((e) => { console.error(e); process.exit(1); });
