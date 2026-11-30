// L24-F3 baseline/verify probe: BN long-form census — every Seller Center
// tab (38) + DS/promotion subs + register steps 1-6 + product wizard
// (5 panels) + campaign dialog + auth dialog, BN @1280 + @390, plus EN
// spot checks. Uncapped enItems (slice 0,500) so capped surfaces
// (ds-centre 75, register step 2) are fully inventoried.
// Usage: node l24fix3-probe.cjs <out.json> [bn|en]  (default bn)
// Real Chromium only; executablePath pinned to the 1148 shell on this VM.
const { chromium } = require('/home/hatch/workspace/nook/scan/render-diag/l22c-tools/node_modules/playwright-core');
const fs = require('fs');
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MODE = process.argv[3] || 'bn';
const OUTNAME = process.argv[2] || 'l24fix3-baseline.json';
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
function isEn(s) { const lat = (s.match(/[A-Za-z]/g) || []).length; const bn = (s.match(/[\u0980-\u09FF]/g) || []).length; return lat > 0 && lat > bn * 2 && s.trim().length >= 8; }
const TABS = ['overview','notifications','products','inventory','orders','returns','drafts','abandoned','messages','customers','reviews','qa','analytics','promotions','marketing','discounts','campaigns','affiliate','store-profile','verification','store-categories','collections','content','markets','finances','shipping','payments','performance','staff','domains','settings','online-store','pos','b2b','apps','guides','ds-centre','developer'];
const SUBS = [['ds-centre','analysis'],['ds-centre','api'],['ds-centre','financial'],['promotions','coupons'],['promotions','sale'],['promotions','bundles'],['promotions','campaigns'],['promotions','follow'],['promotions','coins']];
(async () => {
  const out = { mode: MODE, errors: [], tabs: {}, surfaces: {} };
  const demo = await api('POST', '/auth/login', null, { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const tok = demo.j.data?.token;
  out.demoLogin = demo.status;
  if (!tok) { fs.writeFileSync(OUT + OUTNAME, JSON.stringify(out, null, 2)); throw new Error('demo login failed ' + JSON.stringify(demo.j).slice(0, 200)); }
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const collect = (sel) => `(sel) => {
    const sc = document.querySelector(sel) || document.body;
    const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const texts = [];
    for (const el of sc.querySelectorAll('h1,h2,h3,h4,p,li,button,a,td,th,label,span,small,div,legend,option,dt,dd,strong')) {
      const t = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ').trim();
      if (t && vis(el)) texts.push({ tag: el.tagName.toLowerCase(), text: t.slice(0, 500) });
    }
    const seen = new Set(); const uniq = [];
    for (const x of texts) { const k = x.tag + '|' + x.text; if (!seen.has(k)) { seen.add(k); uniq.push(x); } }
    return { h1: (document.querySelector('.seller-content h1, h1')?.innerText ?? '').trim(), overflow: document.documentElement.scrollWidth - window.innerWidth, bnChars: (sc.innerText.match(/[\u0980-\u09FF]/g) || []).length, latChars: (sc.innerText.match(/[A-Za-z]/g) || []).length, uniq };
  }`;
  for (const width of [1280, 390]) {
    // ---- 38 tabs (logged in as demo seller) ----
    const ctx = await browser.newContext({ viewport: { width, height: 900 } });
    await ctx.addInitScript((a) => { try { localStorage.setItem('nook-token', a.t); if (a.m === 'bn') localStorage.setItem('nook-market-store-language', 'bn'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, { t: tok, m: MODE });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => out.errors.push(width + ' tabs pageerror:' + String(e).slice(0, 200)));
    for (const tab of TABS) {
      await page.goto(BASE + '/commerce.html?view=seller&tab=' + tab, { waitUntil: 'domcontentloaded' });
      await sleep(2600);
      const d = await page.evaluate(eval(collect()));
      const en = d.uniq.filter((x) => isEn(x.text));
      out.tabs[tab + '@' + width] = { h1: d.h1, overflow: d.overflow, bnChars: d.bnChars, latChars: d.latChars, enCount: en.length, enItems: en.slice(0, 500) };
    }
    // ---- sub-tabs ----
    for (const [tab, sub] of SUBS) {
      await page.goto(BASE + '/commerce.html?view=seller&tab=' + tab + '&sub=' + sub, { waitUntil: 'domcontentloaded' });
      await sleep(2200);
      const d = await page.evaluate(eval(collect()));
      const en = d.uniq.filter((x) => isEn(x.text));
      out.surfaces[tab + '-' + sub + '@' + width] = { overflow: d.overflow, bnChars: d.bnChars, latChars: d.latChars, enCount: en.length, enItems: en.slice(0, 500) };
    }
    // ---- auth dialog (logged out context, BN/EN per MODE) ----
    const ctxA = await browser.newContext({ viewport: { width, height: 900 } });
    await ctxA.addInitScript((a) => { try { if (a.m === 'bn') localStorage.setItem('nook-market-store-language', 'bn'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, { m: MODE });
    const pa = await ctxA.newPage();
    pa.on('pageerror', (e) => out.errors.push(width + ' auth pageerror:' + String(e).slice(0, 200)));
    await pa.goto(BASE + '/commerce.html?view=seller', { waitUntil: 'domcontentloaded' });
    await sleep(2200);
    const authClicked = await pa.evaluate(() => { const b = document.querySelector('[data-do="seller-sign-in"]'); if (b) { b.click(); return true; } return false; });
    await sleep(1200);
    const auth = await pa.evaluate(() => {
      const dlg = document.querySelector('dialog[open]') || document.body;
      const title = dlg.querySelector('#modal-title, #panel-title')?.textContent?.trim() ?? '';
      const texts = [];
      for (const el of dlg.querySelectorAll('h1,h2,label,p,button,span,small')) {
        const t = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ').trim();
        if (t) texts.push({ tag: el.tagName.toLowerCase(), text: t.slice(0, 300) });
      }
      return { title, texts };
    });
    out.surfaces['auth@' + width] = { clicked: authClicked, title: auth.title, enCount: auth.texts.filter((x) => isEn(x.text)).length, enItems: auth.texts.filter((x) => isEn(x.text)).slice(0, 100), allTexts: auth.texts.slice(0, 40) };
    await ctxA.close();
    // ---- register steps (logged out) ----
    const ctx0 = await browser.newContext({ viewport: { width, height: 900 } });
    await ctx0.addInitScript((a) => { try { if (a.m === 'bn') localStorage.setItem('nook-market-store-language', 'bn'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, { m: MODE });
    const p0 = await ctx0.newPage();
    p0.on('pageerror', (e) => out.errors.push(width + ' reg pageerror:' + String(e).slice(0, 200)));
    for (let step = 1; step <= 6; step++) {
      await p0.goto(BASE + '/commerce.html?view=seller-register&step=' + step, { waitUntil: 'domcontentloaded' });
      await sleep(2200);
      const d = await p0.evaluate(eval(collect()));
      const en = d.uniq.filter((x) => isEn(x.text));
      out.surfaces['register-step' + step + '@' + width] = { h1: d.h1, overflow: d.overflow, bnChars: d.bnChars, latChars: d.latChars, enCount: en.length, enItems: en.slice(0, 500) };
      if (width === 1280) await p0.screenshot({ path: OUT + `l24fix3-reg-step${step}-1280.png` });
    }
    await ctx0.close();
    // ---- product wizard (logged in) ----
    await page.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' });
    await sleep(2800);
    const addClicked = await page.evaluate(() => { const b = document.querySelector('[data-do="seller-product-edit"]'); if (b) { b.click(); return b.innerText.trim().slice(0, 40); } return null; });
    out.wizardAddBtn = addClicked;
    await sleep(1500);
    for (const panel of ['basic', 'price', 'logistics', 'detail', 'other']) {
      await page.evaluate((p) => { const b = document.querySelector(`[data-ptab-btn="${p}"]`); if (b) b.click(); }, panel);
      await sleep(600);
      const d = await page.evaluate((p) => {
        const dlg = document.querySelector('dialog[open]') || document.body;
        const pan = dlg.querySelector(`[data-ptab-panel="${p}"]`) || dlg;
        const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const texts = [];
        for (const el of pan.querySelectorAll('h1,h2,h3,h4,p,li,button,a,label,span,small,div,legend,option')) {
          const t = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ').trim();
          if (t && vis(el)) texts.push({ tag: el.tagName.toLowerCase(), text: t.slice(0, 500) });
        }
        const seen = new Set(); const uniq = [];
        for (const x of texts) { const k = x.tag + '|' + x.text; if (!seen.has(k)) { seen.add(k); uniq.push(x); } }
        return { overflow: document.documentElement.scrollWidth - window.innerWidth, uniq };
      }, panel);
      const en = d.uniq.filter((x) => isEn(x.text));
      out.surfaces['wizard-' + panel + '@' + width] = { overflow: d.overflow, enCount: en.length, enItems: en.slice(0, 500) };
      if (width === 1280) await page.screenshot({ path: OUT + `l24fix3-wizard-${panel}-1280.png` });
    }
    // ---- campaign dialog ----
    await page.evaluate(() => document.querySelector('dialog[open]')?.close());
    await sleep(500);
    await page.goto(BASE + '/commerce.html?view=seller&tab=marketing', { waitUntil: 'domcontentloaded' });
    await sleep(2200);
    const campClicked = await page.evaluate(() => { const b = document.querySelector('[data-do="seller-campaign-new"]'); if (b) { b.click(); return true; } return false; });
    await sleep(1000);
    const camp = await page.evaluate(() => {
      const dlg = document.querySelector('dialog[open]');
      if (!dlg) return null;
      const texts = [];
      for (const el of dlg.querySelectorAll('h1,h2,label,p,button,span,small')) {
        const t = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ').trim();
        if (t) texts.push({ tag: el.tagName.toLowerCase(), text: t.slice(0, 300) });
      }
      return { title: dlg.querySelector('#modal-title')?.textContent?.trim() ?? '', texts };
    });
    out.surfaces['campaign@' + width] = { clicked: campClicked, title: camp?.title ?? null, enCount: camp ? camp.texts.filter((x) => isEn(x.text)).length : null, enItems: camp ? camp.texts.filter((x) => isEn(x.text)).slice(0, 100) : null };
    await ctx.close();
  }
  // summary
  out.summary = {};
  for (const tab of TABS) out.summary[tab] = { en1280: out.tabs[tab + '@1280']?.enCount ?? null, en390: out.tabs[tab + '@390']?.enCount ?? null, h1_1280: out.tabs[tab + '@1280']?.h1, overflow1280: out.tabs[tab + '@1280']?.overflow, overflow390: out.tabs[tab + '@390']?.overflow };
  out.totalEn1280 = TABS.reduce((a, t) => a + (out.tabs[t + '@1280']?.enCount || 0), 0);
  out.totalEn390 = TABS.reduce((a, t) => a + (out.tabs[t + '@390']?.enCount || 0), 0);
  fs.writeFileSync(OUT + OUTNAME, JSON.stringify(out, null, 2));
  console.log(JSON.stringify({ mode: MODE, demoLogin: out.demoLogin, errors: out.errors, totalEn1280: out.totalEn1280, totalEn390: out.totalEn390, regEn: [1,2,3,4,5,6].map((s) => out.surfaces['register-step' + s + '@1280']?.enCount), wizEn: ['basic','price','logistics','detail','other'].map((p) => out.surfaces['wizard-' + p + '@1280']?.enCount), authTitle: out.surfaces['auth@1280']?.title, campaignEn: out.surfaces['campaign@1280']?.enCount }, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
