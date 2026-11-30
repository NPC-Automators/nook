// Y2 verify item 2 (+ item 1 regressions): signed-in buyer notice on cold
// load, full 409 walk-through to step 5, "Use a different email" focus poll
// (100ms x 4s — must be focused at END and hold for the last 1s), then a
// second 409 walk-through for the "Sign in instead" prefill + password focus.
const { chromium } = require('/home/hatch/workspace/nook/scan/render-diag/l22c-tools/node_modules/playwright-core');
const fs = require('fs');
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const BASE = 'http://localhost:3000';
const EXE = '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome';
const BUYER_TOKEN = fs.readFileSync('/tmp/y2-buyer-token.txt', 'utf8').trim();
const BUYER_EMAIL = 'y2-buyer@nook.test';
const PW = 'Y2-Test-2026!';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 844 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); } catch (e) {} }, BUYER_TOKEN);
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push('pageerror:' + String(e).slice(0, 200)));
  const out = {};

  // 1. signed-in buyer notice on cold load (step 1)
  await page.goto(BASE + '/commerce.html?view=seller-register', { waitUntil: 'domcontentloaded' });
  await sleep(3500);
  const notice = await page.evaluate(() => document.querySelector('.seller-register')?.innerText ?? '');
  out.notice = { hasNotice: notice.includes('You\u2019re signed in as') && notice.includes(BUYER_EMAIL), text: notice.slice(0, 220) };
  console.log('notice:', JSON.stringify(out.notice));
  await page.screenshot({ path: OUT + 'y2-409-notice.png' });

  // helper: walk steps 1..5 with the colliding (buyer) email
  async function walkTo409() {
    await page.fill('.seller-register input[name="name"]', 'Y2 Buyer');
    await page.fill('.seller-register input[name="email"]', BUYER_EMAIL);
    await page.fill('.seller-register input[name="phone"]', '01712345678');
    await page.fill('.seller-register input[name="password"]', PW);
    await page.fill('.seller-register input[name="passwordConfirm"]', PW);
    await page.click('.seller-register form button.solid'); await sleep(1500); // -> step 2
    await page.click('.seller-register form button.solid'); await sleep(1500); // -> step 3
    await page.check('.seller-register input[name="agreed"]');
    await page.click('.seller-register form button.solid'); await sleep(1500); // -> step 4
    const storeName = await page.$('.seller-register input[name="storeName"]');
    if (storeName) { const v = await storeName.inputValue(); if (!v) await page.fill('.seller-register input[name="storeName"]', 'Y2 Test Store'); }
    await page.click('.seller-register form button.solid'); await sleep(1500); // -> step 5
    await page.fill('.seller-register input[name="payoutMobile"]', '01712345678');
    await page.click('.seller-register form button.solid'); await sleep(3000); // register POST -> 409 dialog
    const dlg = await page.evaluate(() => document.querySelector('dialog[open]')?.innerText ?? '');
    return dlg;
  }

  // 2. first 409 -> "Use a different email" -> focus poll
  const dlg1 = await walkTo409();
  out.dialog1 = { shown: dlg1.includes('already registered') && dlg1.includes('Use a different email'), text: dlg1.slice(0, 200) };
  console.log('dialog1:', JSON.stringify(out.dialog1));
  await page.screenshot({ path: OUT + 'y2-409-dialog.png' });
  const btn = await page.$('[data-do="seller-register-conflict-new-email"]');
  out.newEmailBtn = !!btn;
  let focusSamples = [];
  if (btn) {
    await btn.click().catch(() => {});
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      const s = await page.evaluate(() => {
        const e = document.querySelector('.seller-register input[name="email"]');
        const a = document.activeElement;
        return { t: Math.round(performance.now()), email: !!e, val: e ? e.value : null, active: a ? (a.getAttribute('name') || a.tagName) : null };
      });
      focusSamples.push(s);
    }
  }
  const last = focusSamples[focusSamples.length - 1] || {};
  const last10 = focusSamples.slice(-10);
  out.focusPoll = {
    n: focusSamples.length,
    emailCleared: last.val === '',
    focusedAtEnd: last.active === 'email',
    heldLast1s: last10.length === 10 && last10.every((s) => s.active === 'email'),
    emailFocusHits: focusSamples.filter((s) => s.active === 'email').length,
    firstFocusAt: (focusSamples.find((s) => s.active === 'email') || {}).t ?? null,
    samples: focusSamples,
  };
  console.log('focusPoll:', JSON.stringify({ n: out.focusPoll.n, cleared: out.focusPoll.emailCleared, end: out.focusPoll.focusedAtEnd, held1s: out.focusPoll.heldLast1s, hits: out.focusPoll.emailFocusHits }));
  await page.screenshot({ path: OUT + 'y2-409-newemail.png' });

  // 3. second 409 -> "Sign in instead" prefill + password focus
  const dlg2 = await walkTo409();
  out.dialog2 = { shown: dlg2.includes('already registered') };
  const signinBtn = await page.$('[data-do="seller-register-conflict-signin"]');
  out.signinBtn = !!signinBtn;
  if (signinBtn) {
    await signinBtn.click().catch(() => {});
    await sleep(800);
    const si = await page.evaluate(() => {
      const em = document.querySelector('#suite-dialog input[name="email"], #panel input[name="email"]');
      const pw = document.querySelector('#suite-dialog input[name="password"], #panel input[name="password"]');
      return { emailVal: em ? em.value : null, pwFocused: document.activeElement === pw, dialogOpen: !!document.querySelector('dialog[open]') };
    });
    out.signin = si;
    console.log('signin:', JSON.stringify(si));
    await page.screenshot({ path: OUT + 'y2-409-signin.png' });
  }
  out.errors = errs;
  out.pass = out.notice.hasNotice && out.dialog1.shown && out.focusPoll.emailCleared && out.focusPoll.focusedAtEnd && out.focusPoll.heldLast1s
    && out.dialog2.shown && out.signinBtn && out.signin && out.signin.emailVal === BUYER_EMAIL && out.signin.pwFocused && errs.length === 0;
  fs.writeFileSync(OUT + 'y2-409.json', JSON.stringify(out, null, 1));
  await browser.close();
  console.log('409 pass=' + out.pass);
  console.log('DONE -> ' + OUT + 'y2-409.json');
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
