// L24-B probe 2c2: follow-ups from 2c — (a) PDP via correct URL,
// (b) >5MB image: capture the exact toast text after save,
// (c) variant stock: does the 2nd edit expose per-variant stock fields?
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
(async () => {
  const out = { errors: [] };
  const demo = await api('POST', '/auth/login', null, { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const tok = demo.j.data?.token;
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', 'en'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, tok);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => out.errors.push('pageerror:' + String(e).slice(0, 200)));
  const fill = async (sel, val) => { const el = await page.$(sel); if (el) { await el.fill(val); return true; } return false; };
  const toastText = async () => page.evaluate(() => {
    const n = document.querySelector('.toast, [role="status"], .notify, #notify');
    return n ? n.innerText : document.body.innerText.slice(-600);
  });
  // create via API for speed (product itself already proven via UI in 2c),
  // then do the UI edits that matter here.
  const created = await api('POST', '/seller/products', tok, { name: 'L24B Audit Widget 2', category: 'women', price: 499, stock: 10, status: 'active', variants: [{ name: 'Size: S', price_delta: 0, stock: 0 }, { name: 'Size: M', price_delta: 0, stock: 0 }] });
  const prod = created.j.data ?? created.j;
  out.created = { status: created.status, id: prod.id, name: prod.name };
  // (a) PDP
  await page.goto(BASE + '/commerce.html?view=product&id=' + prod.id, { waitUntil: 'domcontentloaded' });
  await sleep(2500);
  out.pdp = await page.evaluate(() => ({ h1: document.querySelector('h1')?.innerText ?? '', hasPrice: document.body.innerText.includes('৳499'), overflow: document.documentElement.scrollWidth - window.innerWidth }));
  await page.screenshot({ path: OUT + 'l24b-product-pdp2-1280.png' });
  // (b) edit: set >5MB file, save, capture toast
  await page.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' });
  await sleep(2800);
  await page.evaluate((id) => { const b = [...document.querySelectorAll('[data-do="seller-product-edit"]')].find((x) => x.getAttribute('data-value') === id); if (b) b.click(); }, prod.id);
  await sleep(1500);
  const fi = await page.$('dialog[open] input[type="file"][name="photoFile"]');
  if (fi) { await fi.setInputFiles('/tmp/l24b-big.png'); out.bigSet = true; }
  await sleep(500);
  out.dialogTextAfterBig = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? (d.innerText.match(/(5 MB|too large|exceeds|large)[^\n]*/i)?.[0] ?? 'no-inline-message') : 'no-dialog'; });
  const saveBtn = await page.$('dialog[open] form[data-form="seller-product"] button.solid');
  if (saveBtn) { await saveBtn.click(); await sleep(3000); }
  out.toastAfterBigSave = await toastText();
  const det = await api('GET', '/seller/products/' + encodeURIComponent(prod.id), tok);
  out.imagesAfterBig = (det.j.data ?? det.j).images;
  // (c) 2nd edit: do per-variant stock fields appear?
  await page.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' });
  await sleep(2800);
  await page.evaluate((id) => { const b = [...document.querySelectorAll('[data-do="seller-product-edit"]')].find((x) => x.getAttribute('data-value') === id); if (b) b.click(); }, prod.id);
  await sleep(1500);
  await page.evaluate(() => document.querySelector('[data-ptab-btn="price"]')?.click());
  await sleep(600);
  out.variantStockFields = await page.evaluate(() => [...document.querySelectorAll('dialog[open] input[name^="vs_"]')].map((i) => ({ name: i.name, value: i.value, visible: i.offsetParent !== null })));
  if (out.variantStockFields.length) {
    await fill('dialog[open] input[name="vs_Size: S"]', '5');
    await fill('dialog[open] input[name="vs_Size: M"]', '7');
    const sv = await page.$('dialog[open] form[data-form="seller-product"] button.solid');
    if (sv) { await sv.click(); await sleep(3000); }
    const det2 = await api('GET', '/seller/products/' + encodeURIComponent(prod.id), tok);
    out.variantsAfterStockEdit = (det2.j.data ?? det2.j).variants;
  }
  // cleanup: delete via API (UI delete already proven in 2c)
  const del = await api('DELETE', '/seller/products/' + encodeURIComponent(prod.id), tok);
  out.deleted = del.status;
  fs.writeFileSync(OUT + 'l24b-2c2-follow.json', JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
