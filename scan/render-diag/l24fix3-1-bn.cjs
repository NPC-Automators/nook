// L24-B probe 1: BN carry-over sweep — every Seller Center tab/page in BN
// @1280 + @390. Lists each untranslated paragraph/heading with location,
// measures English copy remaining per page. Real Chromium only.
const { chromium } = require('/home/hatch/workspace/nook/scan/render-diag/l22c-tools/node_modules/playwright-core');
const fs = require('fs');
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const TABS = ['overview','notifications','products','inventory','orders','returns','drafts','abandoned','messages','customers','reviews','qa','analytics','promotions','marketing','discounts','campaigns','affiliate','store-profile','verification','store-categories','collections','content','markets','finances','shipping','payments','performance','staff','domains','settings','online-store','pos','b2b','apps','guides','ds-centre','developer'];
// Latin-heavy text detector: returns true if the string is mostly Latin letters
function isEnglishish(s) {
  const lat = (s.match(/[A-Za-z]/g) || []).length;
  const bn = (s.match(/[\u0980-\u09FF]/g) || []).length;
  return lat > 0 && lat > bn * 2 && s.trim().length >= 8;
}
(async () => {
  const out = { errors: [], tabs: {}, summary: {} };
  const demo = await api('POST', '/auth/login', null, { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const tok = demo.j.data?.token;
  out.demoLogin = demo.status;
  if (!tok) { fs.writeFileSync(OUT + 'l24fix3-1-bn.json', JSON.stringify(out, null, 2)); throw new Error('demo login failed ' + JSON.stringify(demo.j).slice(0, 200)); }
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  for (const width of [1280, 390]) {
    const ctx = await browser.newContext({ viewport: { width, height: 900 } });
    await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', 'bn'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, tok);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => out.errors.push(width + ' pageerror:' + String(e).slice(0, 200)));
    for (const tab of TABS) {
      await page.goto(BASE + '/commerce.html?view=seller&tab=' + tab, { waitUntil: 'domcontentloaded' });
      await sleep(2800);
      const data = await page.evaluate(() => {
        const sc = document.querySelector('.seller-content') || document.body;
        const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const texts = [];
        for (const el of sc.querySelectorAll('h1,h2,h3,h4,p,li,button,a,td,th,label,span,small,div')) {
          // only leaf-ish text: direct text nodes
          const t = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ').trim();
          if (t && vis(el)) texts.push({ tag: el.tagName.toLowerCase(), text: t.slice(0, 300) });
        }
        // dedupe identical (tag,text)
        const seen = new Set(); const uniq = [];
        for (const x of texts) { const k = x.tag + '|' + x.text; if (!seen.has(k)) { seen.add(k); uniq.push(x); } }
        return {
          h1: (document.querySelector('.seller-content h1')?.innerText ?? '').trim(),
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          scrollW: document.documentElement.scrollWidth,
          bodyTextLen: sc.innerText.length,
          bnChars: (sc.innerText.match(/[\u0980-\u09FF]/g) || []).length,
          latChars: (sc.innerText.match(/[A-Za-z]/g) || []).length,
          uniq,
        };
      });
      const en = data.uniq.filter((x) => isEnglishish(x.text));
      // Exclude known-acceptable: URLs/emails, numbers/currency, brand names, status codes
      const SKIP = /^(NK-|৳|http|www\.|@|[\d\s.,%৳+-]+$)/;
      const enReal = en.filter((x) => !SKIP.test(x.text) && !/^(Demo Store|Nook|AliExpress|Pathao|bKash|Nagad|NID|KYC|API|DS|SKU|COD)$/i.test(x.text.trim()));
      out.tabs[tab + '@' + width] = {
        h1: data.h1, overflow: data.overflow, bnChars: data.bnChars, latChars: data.latChars,
        enCount: enReal.length, enTotal: en.length,
        enItems: enReal.slice(0, 60),
      };
      if (width === 1280 && ['guides','verification','marketing','campaigns','affiliate','ds-centre','developer','store-profile','settings','collections','content','markets','shipping','payments','staff','domains','online-store','pos','b2b','apps','drafts','abandoned','messages','customers','reviews','qa','analytics','promotions','discounts','performance','store-categories'].includes(tab)) {
        await page.screenshot({ path: OUT + `l24fix3-bn-${tab}-1280.png`, fullPage: false });
      }
    }
    await ctx.close();
  }
  // summary: per-tab English remaining
  for (const tab of TABS) {
    out.summary[tab] = { en1280: out.tabs[tab + '@1280']?.enCount ?? null, en390: out.tabs[tab + '@390']?.enCount ?? null, h1_1280: out.tabs[tab + '@1280']?.h1, overflow1280: out.tabs[tab + '@1280']?.overflow, overflow390: out.tabs[tab + '@390']?.overflow };
  }
  fs.writeFileSync(OUT + 'l24fix3-1-bn.json', JSON.stringify(out, null, 2));
  console.log(JSON.stringify({ demoLogin: out.demoLogin, errors: out.errors, totalEn1280: TABS.reduce((a, t) => a + (out.tabs[t + '@1280']?.enCount || 0), 0), totalEn390: TABS.reduce((a, t) => a + (out.tabs[t + '@390']?.enCount || 0), 0) }, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
