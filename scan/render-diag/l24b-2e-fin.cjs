// L24-B probe 2e: finances (5% fee math UI vs API + withdrawal request/cancel),
// coupons create/edit/delete via UI, EN alignment sweep (overflow + <44px
// buttons) over all Seller Center tabs @1280 + @390.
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
(async () => {
  const out = { errors: [], fin: {}, coupon: {}, sweep: {} };
  const demo = await api('POST', '/auth/login', null, { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const tok = demo.j.data?.token; out.demoLogin = demo.status;
  // API finances truth
  const fin = await api('GET', '/seller/finances', tok);
  out.fin.api = fin.j.data ?? fin.j;
  const wds = await api('GET', '/seller/finances/withdrawals?per_page=100', tok);
  out.fin.withdrawalsApi = (wds.j.data?.items ?? wds.j.items ?? []).map((w) => ({ ref: w.reference, amount: w.amount, status: w.status }));
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', 'en'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, tok);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => out.errors.push('pageerror:' + String(e).slice(0, 200)));
  // ---- finances tab render vs API ----
  await page.goto(BASE + '/commerce.html?view=seller&tab=finances', { waitUntil: 'domcontentloaded' });
  await sleep(2800);
  out.fin.ui = await page.evaluate(() => {
    const sc = document.querySelector('.seller-content');
    return { text: sc.innerText.slice(0, 2500), overflow: document.documentElement.scrollWidth - window.innerWidth };
  });
  await page.screenshot({ path: OUT + 'l24b-finances-1280.png' });
  // ---- withdrawal: request ৳10 via UI then cancel it ----
  const wdBtn = await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find((x) => /Request payout|Withdraw/i.test(x.innerText)); if (b) { b.click(); return b.innerText.trim(); } return null; });
  out.fin.withdrawBtn = wdBtn;
  await sleep(1200);
  const amt = await page.$('dialog[open] form[data-form="seller-payout"] input[name="amount"]');
  if (amt) { await amt.fill('10'); out.fin.withdrawAmountFilled = true; }
  const wdSubmit = await page.$('dialog[open] form[data-form="seller-payout"] button.solid');
  if (wdSubmit) { await wdSubmit.click(); await sleep(2500); out.fin.withdrawSubmitted = true; }
  const wds2 = await api('GET', '/seller/finances/withdrawals?per_page=100', tok);
  const newWd = (wds2.j.data?.items ?? wds2.j.items ?? []).find((w) => w.status === 'pending' && Number(w.amount) === 10);
  out.fin.newWithdrawal = newWd ? { ref: newWd.reference, amount: newWd.amount, status: newWd.status } : null;
  if (newWd) {
    await page.goto(BASE + '/commerce.html?view=seller&tab=finances', { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    const clicked = await page.evaluate((ref) => { const b = [...document.querySelectorAll('button[data-do="seller-withdrawal-cancel"]')].find((x) => x.getAttribute('data-value') === ref); if (b) { b.click(); return true; } return false; }, newWd.reference);
    out.fin.cancelClicked = clicked;
    await sleep(1200);
    const conf = await page.$('dialog[open] button.solid');
    if (conf) { await conf.click(); await sleep(2500); }
    const wds3 = await api('GET', '/seller/finances/withdrawals?per_page=100', tok);
    out.fin.afterCancel = (wds3.j.data?.items ?? wds3.j.items ?? []).find((w) => w.reference === newWd.reference) || null;
  }
  // ---- coupons: create L24B10, edit 10->15, delete ----
  await page.goto(BASE + '/commerce.html?view=seller&tab=discounts', { waitUntil: 'domcontentloaded' });
  await sleep(2500);
  const cAdd = await page.evaluate(() => { const b = [...document.querySelectorAll('.seller-content button')].find((x) => /Create coupon|Add coupon/i.test(x.innerText)); if (b) { b.click(); return b.innerText.trim(); } return null; });
  out.coupon.addBtn = cAdd;
  await sleep(1200);
  out.coupon.formFields = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? { inputs: [...d.querySelectorAll('input,select,textarea')].map((i) => i.name || i.type), text: d.innerText.slice(0, 300) } : null; });
  await page.screenshot({ path: OUT + 'l24b-coupon-form-1280.png' });
  const fill = async (sel, val) => { const el = await page.$(sel); if (el) { await el.fill(val); return true; } return false; };
  await fill('dialog[open] input[name="code"]', 'L24B10');
  await fill('dialog[open] input[name="percent"]', '10');
  const cSave = await page.$('dialog[open] form button.solid, dialog[open] button.solid');
  if (cSave) { await cSave.click(); await sleep(2500); }
  const cl = await api('GET', '/seller/coupons', tok);
  const coupons = cl.j.items || cl.j.data?.items || cl.j.data || [];
  out.coupon.created = Array.isArray(coupons) ? coupons.find((c) => (c.code || c.f0) === 'L24B10') || null : null;
  await page.screenshot({ path: OUT + 'l24b-coupon-created-1280.png' });
  // edit 10 -> 15 via UI
  if (out.coupon.created) {
    await page.goto(BASE + '/commerce.html?view=seller&tab=discounts', { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    const ed = await page.evaluate(() => { const row = [...document.querySelectorAll('table.commerce-table tr')].find((r) => r.innerText.includes('L24B10')); const b = row?.querySelector('button[data-do="seller-coupon-edit"], button'); if (b) { b.click(); return b.innerText.trim() || b.getAttribute('data-do'); } return null; });
    out.coupon.editClicked = ed;
    await sleep(1200);
    await fill('dialog[open] input[name="percent"]', '15');
    const eSave = await page.$('dialog[open] form button.solid, dialog[open] button.solid');
    if (eSave) { await eSave.click(); await sleep(2500); }
    const cl2 = await api('GET', '/seller/coupons', tok);
    const c2 = cl2.j.items || cl2.j.data?.items || cl2.j.data || [];
    out.coupon.afterEdit = Array.isArray(c2) ? c2.find((c) => (c.code || c.f0) === 'L24B10') || null : null;
    // delete via UI
    await page.goto(BASE + '/commerce.html?view=seller&tab=discounts', { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    const delBtn = await page.evaluate(() => { const row = [...document.querySelectorAll('table.commerce-table tr')].find((r) => r.innerText.includes('L24B10')); const b = row ? [...row.querySelectorAll('button')].find((x) => /Delete|Remove/i.test(x.innerText) || /delete/i.test(x.getAttribute('data-do') || '')) : null; if (b) { b.click(); return b.innerText.trim() || b.getAttribute('data-do'); } return null; });
    out.coupon.deleteClicked = delBtn;
    await sleep(1200);
    out.coupon.deleteDialog = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.slice(0, 250) : null; });
    const dConf = await page.$('dialog[open] button.solid');
    if (dConf) { await dConf.click(); await sleep(2500); }
    const cl3 = await api('GET', '/seller/coupons', tok);
    const c3 = cl3.j.items || cl3.j.data?.items || cl3.j.data || [];
    out.coupon.afterDelete = Array.isArray(c3) ? c3.find((c) => (c.code || c.f0) === 'L24B10') || null : null;
  }
  await ctx.close();
  // ---- EN alignment sweep: overflow + small buttons per tab ----
  for (const width of [1280, 390]) {
    const c2 = await browser.newContext({ viewport: { width, height: 900 } });
    await c2.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', 'en'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, tok);
    const p2 = await c2.newPage();
    p2.on('pageerror', (e) => out.errors.push(width + ' sweep pageerror:' + String(e).slice(0, 200)));
    for (const tab of TABS) {
      await p2.goto(BASE + '/commerce.html?view=seller&tab=' + tab, { waitUntil: 'domcontentloaded' });
      await sleep(2200);
      const m = await p2.evaluate(() => {
        const sc = document.querySelector('.seller-content') || document.body;
        const small = [...sc.querySelectorAll('button, a, input, select')].map((el) => { const r = el.getBoundingClientRect(); return { tag: el.tagName.toLowerCase(), txt: (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 30), w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x) }; }).filter((b) => b.h > 0 && b.h < 44 && b.w > 0);
        const over = [...sc.querySelectorAll('*')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.right > window.innerWidth + 1 || r.left < -1); }).slice(0, 5).map((el) => ({ tag: el.tagName.toLowerCase(), cls: (el.className || '').toString().slice(0, 40), right: Math.round(el.getBoundingClientRect().right) }));
        return { overflow: document.documentElement.scrollWidth - window.innerWidth, h1: (document.querySelector('.seller-content h1')?.innerText ?? '').trim(), smallBtns: small.slice(0, 12), smallCount: small.length, overEls: over };
      });
      out.sweep[tab + '@' + width] = m;
    }
    await c2.close();
  }
  fs.writeFileSync(OUT + 'l24b-2e-fin.json', JSON.stringify(out, null, 2));
  console.log(JSON.stringify({ finApi: out.fin.api, newWithdrawal: out.fin.newWithdrawal, afterCancel: out.fin.afterCancel, couponCreated: out.coupon.created, couponAfterEdit: out.coupon.afterEdit, couponAfterDelete: out.coupon.afterDelete, errors: out.errors }, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
