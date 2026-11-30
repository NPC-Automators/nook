/* L24-A auth-dialog last attempt: logged-out BN home, long warm wait, dump header
   buttons + screenshot, click Sign in, read dialog title from every candidate. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const fs = require('fs');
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
    await p.evaluate((l) => { try { localStorage.setItem('nook-bf-modal', '1'); if (l) localStorage.setItem('nook-market-store-language', l); } catch (e) {} }, lang);
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(8000);
    const hdr = await p.evaluate(() => ({
      headerText: (document.querySelector('#market-header')?.innerText || '').slice(0, 400).replace(/\n/g, ' | '),
      acctBtns: [...document.querySelectorAll('button, a')].filter(x => /sign|সাইন|register|রেজিস্টার|account|অ্যাকাউন্ট/i.test(x.textContent)).map(x => ({ tag: x.tagName, cls: String(x.className).slice(0, 40), text: x.textContent.trim().slice(0, 50), visible: x.getBoundingClientRect().width > 0 })),
      bodyHasSignin: /Sign in|সাইন ইন/.test(document.body.innerText),
      mainLen: document.body.innerText.length,
    }));
    console.log('auth5-header-' + lang, JSON.stringify(hdr).slice(0, 1200));
    const clicked = await p.evaluate(() => { const b = [...document.querySelectorAll('button, a')].find(x => /sign in|সাইন ইন/i.test(x.textContent) && x.getBoundingClientRect().width > 0); if (b) { b.click(); return b.textContent.trim().slice(0, 60); } return null; });
    await p.waitForTimeout(5000);
    const dlg = await p.evaluate(() => {
      const d = document.querySelector('dialog[open]');
      return { dialogOpen: !!d, title: (document.getElementById('panel-title')?.textContent || document.getElementById('modal-title')?.textContent || '').trim(), dialogText: d ? d.innerText.slice(0, 350).replace(/\n/g, ' | ') : '' };
    });
    console.log('auth5-dialog-' + lang, JSON.stringify({ clicked, ...dlg }).slice(0, 900));
    await p.screenshot({ path: `${DIR}/l24a5-auth-${lang}-1280.png` }).catch(() => {});
    await ctx.close();
  }
  await browser.close();
})().catch(e => { console.error('FATAL5', e); process.exit(1); });
