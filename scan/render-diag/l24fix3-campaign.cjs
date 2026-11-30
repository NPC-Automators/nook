// L24 F3 campaign-dialog recheck (clean re-run): BN @1280 + @390, full dialog text.
const { chromium } = require('/home/hatch/workspace/nook/scan/render-diag/l22c-tools/node_modules/playwright-core');
const fs = require('fs');
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const out = { errors: [], dialogs: {} };
  const demo = await fetch(API + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' }) }).then((r) => r.json());
  const tok = demo.data?.token;
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  for (const width of [1280, 390]) {
    const ctx = await browser.newContext({ viewport: { width, height: 900 } });
    await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', 'bn'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, tok);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => out.errors.push(width + ' pageerror:' + String(e).slice(0, 200)));
    await page.goto(BASE + '/commerce.html?view=seller&tab=marketing', { waitUntil: 'domcontentloaded' });
    await sleep(2800);
    const clicked = await page.evaluate(() => { const b = document.querySelector('[data-do="seller-campaign-new"]'); if (b) { b.click(); return true; } return false; });
    await sleep(1500);
    const d = await page.evaluate(() => {
      const dlg = document.querySelector('dialog[open]');
      if (!dlg) return null;
      return { title: (document.getElementById('modal-title')?.textContent || '').trim(), text: dlg.innerText.replace(/\n/g, ' | ').slice(0, 1200), bnChars: (dlg.innerText.match(/[\u0980-\u09FF]/g) || []).length };
    });
    out.dialogs['campaign@' + width] = { clicked, ...d };
    if (d) await page.screenshot({ path: OUT + `l24fix3-campaign-${width}.png` });
    await ctx.close();
  }
  fs.writeFileSync(OUT + 'l24fix3-campaign.json', JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
