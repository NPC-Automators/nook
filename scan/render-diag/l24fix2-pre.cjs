/* L24 F2 pre-fix probe: measure adminq + q inputs @1280/@390 EN+BN and list
   every matching CSS rule that sets min-height, so the winning rule is proven. */
const { chromium } = require('/home/hatch/workspace/nook/node_modules/playwright-core');
const fs = require('fs');
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const OUT = '/home/hatch/workspace/nook/scan/render-diag/l24fix2-pre.json';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const out = { errors: [], results: {} };
  const demo = await fetch(API + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' }) });
  const dj = await demo.json();
  const tok = dj.data?.token;
  out.demoLogin = demo.status;
  if (!tok) { fs.writeFileSync(OUT, JSON.stringify(out, null, 2)); throw new Error('demo login failed'); }
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  for (const lang of ['en', 'bn']) {
    for (const width of [1280, 390]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 } });
      await ctx.addInitScript((a) => { try { localStorage.setItem('nook-token', a.t); localStorage.setItem('nook-market-store-language', a.l); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, { t: tok, l: lang });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => out.errors.push(lang + '/' + width + ' pageerror:' + String(e).slice(0, 200)));
      await page.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' });
      await sleep(3500);
      const data = await page.evaluate(() => {
        const probe = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          // every matching rule (incl. inside @media that currently applies) setting min-height
          const winners = [];
          const walk = (rules, media) => {
            for (const rule of rules) {
              if (rule instanceof CSSMediaRule) { if (matchMedia(rule.conditionText).matches) walk(rule.cssRules, rule.conditionText); continue; }
              if (rule instanceof CSSStyleRule) {
                let m = false; try { m = el.matches(rule.selectorText); } catch (e) {}
                if (m && rule.style.getPropertyValue('min-height')) {
                  winners.push({ sel: rule.selectorText, minHeight: rule.style.getPropertyValue('min-height'), media: media || null, href: (rule.parentStyleSheet?.href || '(inline)').split('/').pop() });
                }
              }
            }
          };
          for (const sh of document.styleSheets) { try { walk(sh.cssRules, null); } catch (e) {} }
          return { w: Math.round(r.width), h: Math.round(r.height), minH: cs.minHeight, height: cs.height, rules: winners };
        };
        const btn = (re) => { const b = [...document.querySelectorAll('.seller-content button, .seller-content a')].find(x => re.test(x.textContent || '')); if (!b) return null; const r = b.getBoundingClientRect(); const cs = getComputedStyle(b); return { text: (b.textContent || '').trim().slice(0, 30), h: Math.round(r.height), minH: cs.minHeight }; };
        const sel = (name) => { const s = document.querySelector(`.seller-filters select[name="${name}"]`); if (!s) return null; const r = s.getBoundingClientRect(); const cs = getComputedStyle(s); return { h: Math.round(r.height), minH: cs.minHeight }; };
        return {
          adminq: probe('input[name="adminq"]'),
          q: probe('.seller-filters input[name="q"]'),
          catSelect: sel('cat'), statusSelect: sel('status'),
          addProduct: btn(/add product/i),
        };
      });
      out.results[lang + '-' + width] = data;
      console.log(lang, width, JSON.stringify(data));
      await ctx.close();
    }
  }
  await browser.close();
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log('wrote', OUT);
})();
