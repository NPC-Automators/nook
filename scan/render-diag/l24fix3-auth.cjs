// L24 F3 auth verification: full sign-in dialog in BN + EN @1280 + @390.
// Opens via header account button -> dropdown -> .account-signin (L24-A path).
// Captures title, labels, placeholders, buttons, demo block; also the
// register (create account) dialog. Real Chromium only.
const { chromium } = require('/home/hatch/workspace/nook/scan/render-diag/l22c-tools/node_modules/playwright-core');
const fs = require('fs');
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const BASE = 'http://localhost:3000';
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function isEn(s) { const lat = (s.match(/[A-Za-z]/g) || []).length; const bn = (s.match(/[\u0980-\u09FF]/g) || []).length; return lat > 0 && lat > bn * 2 && s.trim().length >= 8; }
(async () => {
  const out = { errors: [], dialogs: {} };
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  for (const lang of ['bn', 'en']) {
    for (const width of [1280, 390]) {
      for (const mode of ['signin', 'register']) {
        const ctx = await browser.newContext({ viewport: { width, height: 900 } });
        const p = await ctx.newPage();
        p.on('pageerror', (e) => out.errors.push(`${lang}@${width} ${mode} pageerror:` + String(e).slice(0, 200)));
        await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
        await p.evaluate((l) => { try { localStorage.setItem('nook-bf-modal', '1'); localStorage.setItem('nook-market-store-language', l); } catch (e) {} }, lang);
        await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
        await sleep(6000);
        await p.evaluate(() => { const b = document.querySelector('.market-header-action.market-account'); if (b) b.click(); });
        await sleep(1500);
        const sel = mode === 'signin' ? '.account-signin' : '.account-register';
        const clicked = await p.evaluate((s) => { const b = document.querySelector(s); if (b) { b.click(); return b.textContent.trim().slice(0, 50); } return null; }, sel);
        await sleep(4000);
        const dlg = await p.evaluate(() => {
          const d = document.querySelector('dialog[open]');
          if (!d) return null;
          const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          const texts = [];
          for (const el of d.querySelectorAll('h1,h2,h3,p,li,button,a,label,span,small,strong,code')) {
            const t = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ').trim();
            if (t && vis(el)) texts.push({ tag: el.tagName.toLowerCase(), text: t.slice(0, 300) });
          }
          const seen = new Set(); const uniq = [];
          for (const x of texts) { const k = x.tag + '|' + x.text; if (!seen.has(k)) { seen.add(k); uniq.push(x); } }
          const placeholders = [...d.querySelectorAll('input[placeholder]')].map((i) => i.getAttribute('placeholder'));
          return {
            title: (document.getElementById('panel-title')?.textContent || document.getElementById('modal-title')?.textContent || '').trim(),
            fullText: d.innerText.replace(/\n/g, ' | ').slice(0, 1500),
            bnChars: (d.innerText.match(/[\u0980-\u09FF]/g) || []).length,
            placeholders, uniq,
          };
        });
        const key = `${mode}-${lang}@${width}`;
        if (!dlg) { out.dialogs[key] = { clicked, error: 'no dialog' }; }
        else {
          const en = dlg.uniq.filter((x) => isEn(x.text));
          const enPlaceholders = dlg.placeholders.filter((t) => isEn(t));
          out.dialogs[key] = { clicked, title: dlg.title, bnChars: dlg.bnChars, fullText: dlg.fullText, placeholders: dlg.placeholders, enCount: en.length, enItems: en.slice(0, 40), enPlaceholders };
          await p.screenshot({ path: OUT + `l24fix3-auth-${key}.png` }).catch(() => {});
        }
        await ctx.close();
      }
    }
  }
  fs.writeFileSync(OUT + 'l24fix3-auth.json', JSON.stringify(out, null, 2));
  console.log(JSON.stringify({ errors: out.errors, counts: Object.fromEntries(Object.entries(out.dialogs).map(([k, v]) => [k, v.enCount ?? v.error])) }, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
