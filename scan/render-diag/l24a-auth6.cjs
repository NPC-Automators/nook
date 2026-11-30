const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const BASE = 'http://localhost:3000';
const DIR = '/home/hatch/workspace/nook/scan/render-diag';
(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  for (const lang of ['bn', 'en']) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    p.on('pageerror', e => console.log('pageerror', String(e).slice(0, 150)));
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.evaluate((l) => { try { localStorage.setItem('nook-bf-modal', '1'); localStorage.setItem('nook-market-store-language', l); } catch (e) {} }, lang);
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(6000);
    await p.evaluate(() => { const b = document.querySelector('.market-header-action.market-account'); if (b) b.click(); });
    await p.waitForTimeout(1500);
    const drop = await p.evaluate(() => ({ signinVisible: (() => { const b = document.querySelector('.account-signin'); return b ? b.getBoundingClientRect().width > 0 : 'missing'; })(), registerVisible: (() => { const b = document.querySelector('.account-register'); return b ? b.getBoundingClientRect().width > 0 : 'missing'; })() }));
    console.log('auth6-dropdown-' + lang, JSON.stringify(drop));
    await p.evaluate(() => { const b = document.querySelector('.account-signin'); if (b) b.click(); });
    await p.waitForTimeout(4000);
    const dlg = await p.evaluate(() => {
      const d = document.querySelector('dialog[open]');
      return { dialogOpen: !!d, title: (document.getElementById('panel-title')?.textContent || document.getElementById('modal-title')?.textContent || '').trim(), dialogText: d ? d.innerText.slice(0, 350).replace(/\n/g, ' | ') : '' };
    });
    console.log('auth6-dialog-' + lang, JSON.stringify(dlg).slice(0, 900));
    await p.screenshot({ path: `${DIR}/l24a6-auth-${lang}-1280.png` }).catch(() => {});
    await ctx.close();
  }
  await browser.close();
})().catch(e => { console.error('FATAL6', e); process.exit(1); });
