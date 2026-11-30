// L24-B probe 2b (redo): product wizard BN (all 5 panels) + campaign dialog BN
// + pending/rejected demo sellers' verification pages (EN + BN).
// Uses data-do selectors (labels are translated in BN).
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
  const collectDlg = async (page) => page.evaluate(() => {
    const dlg = document.querySelector('dialog[open]');
    if (!dlg) return null;
    const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const texts = [];
    for (const el of dlg.querySelectorAll('h1,h2,h3,h4,p,li,button,a,label,span,small,legend,option')) {
      const t = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ').trim();
      if (t && vis(el)) texts.push({ tag: el.tagName.toLowerCase(), text: t.slice(0, 300) });
    }
    const seen = new Set(); const uniq = [];
    for (const x of texts) { const k = x.tag + '|' + x.text; if (!seen.has(k)) { seen.add(k); uniq.push(x); } }
    return { title: (dlg.querySelector('h2,h3')?.innerText ?? '').trim(), overflow: document.documentElement.scrollWidth - window.innerWidth, uniq };
  });
  for (const width of [1280, 390]) {
    const ctx = await browser.newContext({ viewport: { width, height: 900 } });
    await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', 'bn'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, tok);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => out.errors.push(width + ' pageerror:' + String(e).slice(0, 200)));
    // --- product wizard ---
    await page.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' });
    await sleep(2800);
    const addClicked = await page.evaluate(() => {
      const b = document.querySelector('[data-do="seller-product-edit"]');
      if (b) { b.click(); return b.innerText.trim().slice(0, 40); } return null;
    });
    out['addBtn@' + width] = addClicked;
    await sleep(1500);
    const dlgTitle = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? (d.querySelector('h2,h3')?.innerText ?? '').trim() : null; });
    out['wizardTitle@' + width] = dlgTitle;
    for (const panel of ['basic', 'price', 'logistics', 'detail', 'other']) {
      await page.evaluate((p) => { const b = document.querySelector(`[data-ptab-btn="${p}"]`); if (b) b.click(); }, panel);
      await sleep(600);
      const d = await collectDlg(page);
      if (!d) { out.surfaces[`wizard-${panel}@${width}`] = { error: 'no dialog' }; continue; }
      // restrict to the visible panel only
      const panelItems = await page.evaluate((p) => {
        const dlg = document.querySelector('dialog[open]');
        const pan = dlg.querySelector(`[data-ptab-panel="${p}"]`);
        if (!pan) return null;
        const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const texts = [];
        for (const el of pan.querySelectorAll('h1,h2,h3,h4,p,li,button,a,label,span,small,legend')) {
          const t = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ').trim();
          if (t && vis(el)) texts.push({ tag: el.tagName.toLowerCase(), text: t.slice(0, 300) });
        }
        const seen = new Set(); const uniq = [];
        for (const x of texts) { const k = x.tag + '|' + x.text; if (!seen.has(k)) { seen.add(k); uniq.push(x); } }
        return uniq;
      }, panel);
      const en = (panelItems || []).filter((x) => isEn(x.text));
      out.surfaces[`wizard-${panel}@${width}`] = { title: d.title, overflow: d.overflow, enCount: en.length, enItems: en.slice(0, 40) };
      if (width === 1280) await page.screenshot({ path: OUT + `l24fix3-bn-wizard2-${panel}-1280.png` });
    }
    await page.evaluate(() => document.querySelector('dialog[open]')?.close());
    await sleep(500);
    // --- campaign dialog ---
    await page.goto(BASE + '/commerce.html?view=seller&tab=marketing', { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    const campClicked = await page.evaluate(() => { const b = document.querySelector('[data-do="seller-campaign-new"]'); if (b) { b.click(); return true; } return false; });
    await sleep(1200);
    const camp = await collectDlg(page);
    out['campaign@' + width] = { clicked: campClicked, title: camp?.title ?? null, enCount: camp ? camp.uniq.filter((x) => isEn(x.text)).length : null, enItems: camp ? camp.uniq.filter((x) => isEn(x.text)).slice(0, 30) : null };
    if (camp && width === 1280) await page.screenshot({ path: OUT + 'l24fix3-bn-campaign-dialog2-1280.png' });
    await page.evaluate(() => document.querySelector('dialog[open]')?.close());
    await ctx.close();
    // --- pending / rejected demo sellers: verification + overview, EN and BN ---
    for (const [key, email] of [['direct', 'demo-direct-seller@nook.demo'], ['business', 'demo-business-seller@nook.demo']]) {
      for (const lang of ['en', 'bn']) {
        const c2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        await c2.addInitScript((l) => { try { localStorage.setItem('nook-market-store-language', l); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, lang);
        const p2 = await c2.newPage();
        p2.on('pageerror', (e) => out.errors.push(key + lang + ' pageerror:' + String(e).slice(0, 200)));
        await p2.goto(BASE + '/commerce.html?view=seller', { waitUntil: 'domcontentloaded' });
        await sleep(2500);
        await p2.evaluate(() => { const b = document.querySelector('[data-do="seller-sign-in"]'); if (b) b.click(); });
        await sleep(1500);
        const btn = await p2.$(`[data-demo-login-btn="${email}"]`);
        if (!btn) { out.surfaces[`${key}-login-${lang}`] = { error: 'no demo button for ' + email }; await c2.close(); continue; }
        await btn.click(); await sleep(4000);
        for (const tab of ['overview', 'verification']) {
          await p2.goto(BASE + '/commerce.html?view=seller&tab=' + tab, { waitUntil: 'domcontentloaded' });
          await sleep(2500);
          const d = await p2.evaluate(() => {
            const sc = document.querySelector('.seller-content') || document.body;
            return { h1: (document.querySelector('.seller-content h1')?.innerText ?? '').trim(), overflow: document.documentElement.scrollWidth - window.innerWidth, text: sc.innerText.slice(0, 1500) };
          });
          out.surfaces[`${key}-${tab}-${lang}`] = { h1: d.h1, overflow: d.overflow, text: d.text };
          if (lang === 'en') await p2.screenshot({ path: OUT + `l24fix3-${key}-${tab}-1280.png` });
        }
        await c2.close();
      }
    }
  }
  fs.writeFileSync(OUT + 'l24fix3-2b-bn.json', JSON.stringify(out, null, 2));
  console.log(JSON.stringify({ demoLogin: out.demoLogin, errors: out.errors, addBtn1280: out['addBtn@1280'], wizardTitle1280: out['wizardTitle@1280'], counts: Object.fromEntries(Object.entries(out.surfaces).map(([k, v]) => [k, v.enCount ?? v.error ?? 'ok'])) }, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
