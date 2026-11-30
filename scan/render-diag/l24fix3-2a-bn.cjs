// L24-B probe 2a: BN carry-over part 2 — registration wizard (steps 1-6),
// product wizard (5 panels), DS Centre sub-tabs, promotions subs, campaign form.
// Counts English UI copy per surface in BN @1280 + @390.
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
function isEn(s) { const lat = (s.match(/[A-Za-z]/g) || []).length; const bn = (s.match(/[\u0980-\u09FF]/g) || []).length; return lat > 0 && lat > bn * 2 && s.trim().length >= 8; }
(async () => {
  const out = { errors: [], surfaces: {} };
  const demo = await api('POST', '/auth/login', null, { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const tok = demo.j.data?.token; out.demoLogin = demo.status;
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const collect = async (page, rootSel) => page.evaluate((sel) => {
    const sc = document.querySelector(sel) || document.body;
    const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const texts = [];
    for (const el of sc.querySelectorAll('h1,h2,h3,h4,p,li,button,a,td,th,label,span,small,div,legend,option')) {
      const t = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ').trim();
      if (t && vis(el)) texts.push({ tag: el.tagName.toLowerCase(), text: t.slice(0, 300) });
    }
    const seen = new Set(); const uniq = [];
    for (const x of texts) { const k = x.tag + '|' + x.text; if (!seen.has(k)) { seen.add(k); uniq.push(x); } }
    return { h1: (document.querySelector('h1')?.innerText ?? '').trim(), overflow: document.documentElement.scrollWidth - window.innerWidth, bnChars: (sc.innerText.match(/[\u0980-\u09FF]/g) || []).length, latChars: (sc.innerText.match(/[A-Za-z]/g) || []).length, uniq };
  }, rootSel);
  const enItems = (d) => d.uniq.filter((x) => isEn(x.text));
  for (const width of [1280, 390]) {
    // ---- logged-out register wizard ----
    const ctx0 = await browser.newContext({ viewport: { width, height: 900 } });
    await ctx0.addInitScript(() => { try { localStorage.setItem('nook-market-store-language', 'bn'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} });
    const p0 = await ctx0.newPage();
    p0.on('pageerror', (e) => out.errors.push(width + ' reg pageerror:' + String(e).slice(0, 200)));
    for (let step = 1; step <= 6; step++) {
      await p0.goto(BASE + '/commerce.html?view=seller-register&step=' + step, { waitUntil: 'domcontentloaded' });
      await sleep(2200);
      const d = await collect(p0, '.seller-register');
      const en = enItems(d);
      out.surfaces[`register-step${step}@${width}`] = { h1: d.h1, overflow: d.overflow, bnChars: d.bnChars, latChars: d.latChars, enCount: en.length, enItems: en.slice(0, 40) };
      if (width === 1280) await p0.screenshot({ path: OUT + `l24fix3-bn-reg-step${step}-1280.png` });
    }
    await ctx0.close();
    // ---- demo seller: product wizard + ds subs + promotions subs + campaign form ----
    const ctx = await browser.newContext({ viewport: { width, height: 900 } });
    await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', 'bn'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, tok);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => out.errors.push(width + ' seller pageerror:' + String(e).slice(0, 200)));
    // product wizard: open products tab, click Add product
    await page.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' });
    await sleep(2800);
    const addClicked = await page.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find((x) => /Add product/i.test(x.innerText) || x.getAttribute('data-do') === 'seller-product-new');
      if (b) { b.click(); return b.innerText.trim().slice(0, 40); } return null;
    });
    out.addProductBtn = addClicked;
    await sleep(1500);
    const dlgOpen = await page.evaluate(() => !!document.querySelector('dialog[open]'));
    out.wizardDialogOpen = dlgOpen;
    // collect each wizard panel by clicking its tab button
    for (const panel of ['basic', 'price', 'logistics', 'detail', 'other']) {
      await page.evaluate((p) => { const b = document.querySelector(`[data-ptab-btn="${p}"]`); if (b) b.click(); }, panel);
      await sleep(600);
      const d = await page.evaluate((p) => {
        const dlg = document.querySelector('dialog[open]') || document.body;
        const panel = dlg.querySelector(`[data-ptab-panel="${p}"]`) || dlg;
        const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const texts = [];
        for (const el of panel.querySelectorAll('h1,h2,h3,h4,p,li,button,a,label,span,small,legend')) {
          const t = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ').trim();
          if (t && vis(el)) texts.push({ tag: el.tagName.toLowerCase(), text: t.slice(0, 300) });
        }
        const seen = new Set(); const uniq = [];
        for (const x of texts) { const k = x.tag + '|' + x.text; if (!seen.has(k)) { seen.add(k); uniq.push(x); } }
        return { overflow: document.documentElement.scrollWidth - window.innerWidth, uniq };
      }, panel);
      const en = enItems(d);
      out.surfaces[`wizard-${panel}@${width}`] = { overflow: d.overflow, enCount: en.length, enItems: en.slice(0, 40) };
      if (width === 1280) await page.screenshot({ path: OUT + `l24fix3-bn-wizard-${panel}-1280.png` });
    }
    await page.evaluate(() => document.querySelector('dialog[open]')?.close());
    await sleep(500);
    // DS Centre subs
    for (const sub of ['analysis', 'api', 'financial']) {
      await page.goto(BASE + '/commerce.html?view=seller&tab=ds-centre&sub=' + sub, { waitUntil: 'domcontentloaded' });
      await sleep(2500);
      const d = await collect(page, '.seller-content');
      const en = enItems(d);
      out.surfaces[`ds-${sub}@${width}`] = { h1: d.h1, overflow: d.overflow, enCount: en.length, enItems: en.slice(0, 40) };
    }
    // Promotions subs
    for (const sub of ['coupons', 'sale', 'bundles', 'campaigns', 'follow', 'coins']) {
      await page.goto(BASE + '/commerce.html?view=seller&tab=promotions&sub=' + sub, { waitUntil: 'domcontentloaded' });
      await sleep(2500);
      const d = await collect(page, '.seller-content');
      const en = enItems(d);
      out.surfaces[`promo-${sub}@${width}`] = { h1: d.h1, overflow: d.overflow, enCount: en.length, enItems: en.slice(0, 30) };
    }
    // Campaign create dialog (marketing tab, Create campaign button)
    await page.goto(BASE + '/commerce.html?view=seller&tab=marketing', { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    const campClicked = await page.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find((x) => /Create campaign/i.test(x.innerText));
      if (b) { b.click(); return true; } return false;
    });
    await sleep(1200);
    const campDlg = await page.evaluate(() => {
      const dlg = document.querySelector('dialog[open]');
      if (!dlg) return null;
      return { text: dlg.innerText.slice(0, 1200) };
    });
    out.campaignDialog = { clicked: campClicked, text: campDlg?.text ?? null };
    if (campDlg && width === 1280) await page.screenshot({ path: OUT + 'l24fix3-bn-campaign-dialog-1280.png' });
    await page.evaluate(() => document.querySelector('dialog[open]')?.close());
    await ctx.close();
  }
  fs.writeFileSync(OUT + 'l24fix3-2a-bn.json', JSON.stringify(out, null, 2));
  console.log(JSON.stringify({ demoLogin: out.demoLogin, errors: out.errors, addProductBtn: out.addProductBtn, wizardDialogOpen: out.wizardDialogOpen, counts: Object.fromEntries(Object.entries(out.surfaces).map(([k, v]) => [k, v.enCount])) }, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
