// L24-B probe 2c: product CRUD + image upload via the real seller UI (EN).
// Demo seller @1280 (functional) + @390 (overflow/button sizes). Real API for
// setup/verify only; all mutations through the UI except final cleanup checks.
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
  const out = { errors: [], steps: {} };
  const demo = await api('POST', '/auth/login', null, { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const tok = demo.j.data?.token; out.demoLogin = demo.status;
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', 'en'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, tok);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => out.errors.push('pageerror:' + String(e).slice(0, 200)));
  const dlgInfo = async () => page.evaluate(() => {
    const d = document.querySelector('dialog[open]');
    if (!d) return null;
    const btns = [...d.querySelectorAll('button')].map((b) => { const r = b.getBoundingClientRect(); return { txt: b.innerText.trim().slice(0, 30), w: Math.round(r.width), h: Math.round(r.height) }; });
    return { title: (d.querySelector('h2,h3')?.innerText ?? '').trim(), overflow: document.documentElement.scrollWidth - window.innerWidth, dlgW: Math.round(d.getBoundingClientRect().width), btns };
  });
  // ---- CREATE via wizard ----
  await page.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' });
  await sleep(2800);
  await page.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
  await sleep(1500);
  out.createDialog = await dlgInfo();
  await page.screenshot({ path: OUT + 'l24b-product-form-1280.png' });
  const fill = async (sel, val) => { const el = await page.$(sel); if (el) { await el.fill(val); return true; } return false; };
  out.fillName = await fill('dialog[open] input[name="name"]', 'L24B Audit Widget');
  // price panel
  await page.evaluate(() => document.querySelector('[data-ptab-btn="price"]')?.click());
  await sleep(600);
  out.fillPrice = await fill('dialog[open] input[name="price"]', '499');
  // logistics panel for stock
  await page.evaluate(() => document.querySelector('[data-ptab-btn="logistics"]')?.click());
  await sleep(600);
  out.fillUnits = await fill('dialog[open] input[name="units"]', '10');
  // back to basic for the image upload
  await page.evaluate(() => document.querySelector('[data-ptab-btn="basic"]')?.click());
  await sleep(600);
  // upload small image via the wizard file input
  const fileInput = await page.$('dialog[open] input[type="file"][name="photoFile"]');
  if (fileInput) { await fileInput.setInputFiles('/tmp/l24b-test.png'); out.uploadSmall = 'set'; } else out.uploadSmall = 'no-input';
  await sleep(800);
  // save
  const saveBtn = await page.$('dialog[open] form[data-form="seller-product"] button.solid');
  if (saveBtn) { await saveBtn.click(); await sleep(3000); }
  out.afterSaveDialog = await page.evaluate(() => !!document.querySelector('dialog[open]'));
  out.toast = await page.evaluate(() => document.body.innerText.match(/(Product[^\n]{0,120})/i)?.[0] ?? '');
  // find product via API
  const list = await api('GET', '/seller/products?search=L24B%20Audit%20Widget&per_page=20', tok);
  const items = list.j.items ?? list.j.data?.items ?? [];
  const prod = items.find((p) => (p.name || '').includes('L24B Audit'));
  out.created = prod ? { id: prod.id, name: prod.name, price: prod.price, status: prod.status, stock: prod.stock, images: prod.images ?? prod.image_urls ?? null } : null;
  console.log('created:', JSON.stringify(out.created));
  if (prod) {
    // PDP renders?
    await page.goto(BASE + '/product/' + prod.id, { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    out.pdp = await page.evaluate(() => ({ h1: document.querySelector('h1')?.innerText ?? '', hasPrice: document.body.innerText.includes('৳499'), overflow: document.documentElement.scrollWidth - window.innerWidth }));
    await page.screenshot({ path: OUT + 'l24b-product-pdp-1280.png' });
    // image URL reachable?
    const det = await api('GET', '/seller/products/' + encodeURIComponent(prod.id), tok);
    const imgs = det.j.images ?? det.j.data?.images ?? det.j.data?.image_urls ?? [];
    out.detailImages = imgs;
    if (imgs.length) { const r = await fetch(BASE + imgs[0]); out.imageUrlStatus = r.status; }
    // ---- EDIT: price 499 -> 599 + variant Size S/M/L ----
    await page.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' });
    await sleep(2800);
    const editClicked = await page.evaluate((id) => {
      const row = [...document.querySelectorAll('table.commerce-table tr, .seller-product')].find((r) => r.innerText.includes('L24B Audit'));
      const b = row?.querySelector('[data-do="seller-product-edit"]') || [...document.querySelectorAll('[data-do="seller-product-edit"]')].find((x) => x.getAttribute('data-value') === id);
      if (b) { b.click(); return true; } return false;
    }, prod.id);
    out.editClicked = editClicked;
    await sleep(1500);
    out.editDialog = await dlgInfo();
    // price panel first (price input is hidden on the basic panel)
    await page.evaluate(() => document.querySelector('[data-ptab-btn="price"]')?.click());
    await sleep(600);
    await fill('dialog[open] input[name="price"]', '599');
    await fill('dialog[open] input[name="vname0"]', 'Size');
    await fill('dialog[open] input[name="vopts0"]', 'S, M, L');
    // oversize image rejection: try uploading >5MB file in edit
    const fi2 = await page.$('dialog[open] input[type="file"][name="photoFile"]');
    if (fi2) { await fi2.setInputFiles('/tmp/l24b-big.png'); out.uploadBig = 'set'; await sleep(1000); } else out.uploadBig = 'no-input';
    out.bigUploadNote = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.match(/(5 MB[^\n]{0,100}|too large[^\n]{0,100}|exceeds[^\n]{0,100})/i)?.[0] ?? '' : ''; });
    const save2 = await page.$('dialog[open] form[data-form="seller-product"] button.solid');
    if (save2) { await save2.click(); await sleep(3000); }
    const det2 = await api('GET', '/seller/products/' + encodeURIComponent(prod.id), tok);
    out.afterEdit = { price: det2.j.price ?? det2.j.data?.price, variants: det2.j.variants ?? det2.j.data?.variants ?? null, images: det2.j.images ?? det2.j.data?.images ?? [] };
    console.log('afterEdit:', JSON.stringify(out.afterEdit));
    await page.screenshot({ path: OUT + 'l24b-product-edit-1280.png' });
    // ---- DELETE via UI ----
    await page.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' });
    await sleep(2800);
    const delClicked = await page.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find((x) => /Delete/i.test(x.innerText) && x.closest('tr')?.innerText.includes('L24B Audit'));
      if (b) { b.click(); return true; }
      // fallback: row action buttons
      const row = [...document.querySelectorAll('table.commerce-table tr')].find((r) => r.innerText.includes('L24B Audit'));
      const b2 = row ? [...row.querySelectorAll('button')].find((x) => /delete/i.test(x.getAttribute('data-do') || '')) : null;
      if (b2) { b2.click(); return 'data-do:' + b2.getAttribute('data-do'); }
      return false;
    });
    out.deleteClicked = delClicked;
    await sleep(1200);
    out.deleteDialog = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.slice(0, 300) : null; });
    await page.screenshot({ path: OUT + 'l24b-product-delete-1280.png' });
    const confirm = await page.$('dialog[open] button.solid');
    if (confirm) { await confirm.click(); await sleep(2500); }
    const afterDel = await api('GET', '/seller/products/' + encodeURIComponent(prod.id), tok);
    out.afterDeleteStatus = afterDel.status;
    const list2 = await api('GET', '/seller/products?search=L24B%20Audit%20Widget&per_page=20', tok);
    out.afterDeleteList = (list2.j.items ?? list2.j.data?.items ?? []).length;
  }
  // ---- @390 wizard measurements ----
  const ctx2 = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx2.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', 'en'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, tok);
  const p2 = await ctx2.newPage();
  p2.on('pageerror', (e) => out.errors.push('390 pageerror:' + String(e).slice(0, 200)));
  await p2.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' });
  await sleep(2800);
  await p2.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
  await sleep(1500);
  out.wizard390 = await p2.evaluate(() => {
    const d = document.querySelector('dialog[open]');
    if (!d) return null;
    const small = [...d.querySelectorAll('button')].map((b) => { const r = b.getBoundingClientRect(); return { txt: b.innerText.trim().slice(0, 25), w: Math.round(r.width), h: Math.round(r.height) }; }).filter((b) => b.h < 44);
    return { overflow: document.documentElement.scrollWidth - window.innerWidth, dlgW: Math.round(d.getBoundingClientRect().width), smallBtns: small };
  });
  await p2.screenshot({ path: OUT + 'l24b-product-form-390.png' });
  await ctx2.close();
  fs.writeFileSync(OUT + 'l24b-2c-product.json', JSON.stringify(out, null, 2));
  console.log(JSON.stringify({ created: out.created, afterEdit: out.afterEdit, afterDeleteStatus: out.afterDeleteStatus, afterDeleteList: out.afterDeleteList, errors: out.errors, wizard390: out.wizard390 }, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
