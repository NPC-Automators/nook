// Y2 verify item 1: seller-register step-1 typing must survive the late
// catalogue repaint. Cold load, fill name+email at ~500ms AND at ~800ms,
// poll values every 150ms for 4s. Each timing run twice. Logged out.
const { chromium } = require('/home/hatch/workspace/nook/scan/render-diag/l22c-tools/node_modules/playwright-core');
const fs = require('fs');
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const BASE = 'http://localhost:3000';
const EXE = '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const runs = {};
  const errs = [];
  for (const run of [{ tag: 'fill500a', at: 500 }, { tag: 'fill500b', at: 500 }, { tag: 'fill800a', at: 800 }, { tag: 'fill800b', at: 800 }]) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 844 } });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errs.push(run.tag + ' pageerror:' + String(e).slice(0, 200)));
    const t0 = Date.now();
    await page.goto(BASE + '/commerce.html?view=seller-register', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.seller-register input[name="email"]', { timeout: 10000 });
    const waitMs = run.at - (Date.now() - t0);
    if (waitMs > 0) await sleep(waitMs);
    const filledAt = Date.now() - t0;
    await page.fill('.seller-register input[name="name"]', 'Y2 Race');
    await page.fill('.seller-register input[name="email"]', 'y2-race@nook.test');
    const samples = [];
    while (Date.now() - t0 < 4000) {
      const s = await page.evaluate(() => {
        const n = document.querySelector('.seller-register input[name="name"]');
        const e = document.querySelector('.seller-register input[name="email"]');
        const a = document.activeElement;
        return { t: Math.round(performance.now()), name: n ? n.value : null, email: e ? e.value : null, active: a ? (a.getAttribute('name') || a.tagName) : null };
      });
      samples.push(s);
      await sleep(150);
    }
    const last = samples[samples.length - 1];
    const survived = last.name === 'Y2 Race' && last.email === 'y2-race@nook.test';
    const everLost = samples.some((s) => s.email !== 'y2-race@nook.test' && s.t > filledAt);
    runs[run.tag] = { typeAtMs: run.at, filledAtMs: filledAt, survived, everLostAfterFill: everLost, finalName: last.name, finalEmail: last.email, finalActive: last.active, samples };
    console.log(run.tag, 'filledAt=' + filledAt, 'survived=' + survived, 'everLost=' + everLost, 'finalActive=' + last.active);
    await page.screenshot({ path: OUT + 'y2-race-' + run.tag + '.png' });
    await ctx.close();
  }
  const pass = Object.values(runs).every((r) => r.survived && !r.everLostAfterFill);
  fs.writeFileSync(OUT + 'y2-race.json', JSON.stringify({ pass, errors: errs, runs }, null, 1));
  await browser.close();
  console.log('RACE pass=' + pass, 'errors=' + JSON.stringify(errs));
  console.log('DONE -> ' + OUT + 'y2-race.json');
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
