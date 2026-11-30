// L24-B probe 2g (final functional bits): inventory stock adjust via UI,
// review reply save + reload persistence, store-profile headline save,
// overview alert counts vs API, notifications unread count vs API.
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
  // API truth: orders awaiting shipment + unread count
  const ord = await api('GET', '/seller/orders?per_page=100', tok);
  const allOrders = ord.j.items ?? ord.j.data?.items ?? [];
  out.apiAwaiting = allOrders.filter((o) => ['placed', 'confirmed'].includes(o.status)).length;
  const unread = await api('GET', '/notifications/unread-count', tok);
  out.apiUnread = unread.j.data?.unread_count ?? unread.j.unread_count;
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', 'en'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, tok);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => out.errors.push('pageerror:' + String(e).slice(0, 200)));
  // overview alerts
  await page.goto(BASE + '/commerce.html?view=seller&tab=overview', { waitUntil: 'domcontentloaded' });
  await sleep(2800);
  out.overview = await page.evaluate(() => {
    const t = document.querySelector('.seller-content').innerText;
    return { awaitingLine: (t.match(/\d+ orders? awaiting shipment/) || [null])[0], lowStockLine: (t.match(/\d+ products? low on stock/) || [null])[0], notifBadge: (document.querySelector('.seller-sidebar')?.innerText.match(/Notifications \((\d+)\)/) || [null, null])[1] };
  });
  // inventory: pick first row, read stock, change it
  await page.goto(BASE + '/commerce.html?view=seller&tab=inventory', { waitUntil: 'domcontentloaded' });
  await sleep(2800);
  out.inventory = await page.evaluate(() => {
    const row = document.querySelector('table.commerce-table tbody tr');
    if (!row) return { error: 'no rows' };
    const inputs = [...row.querySelectorAll('input')].map((i) => ({ name: i.name, type: i.type, value: i.value }));
    const btns = [...row.querySelectorAll('button')].map((b) => b.innerText.trim().slice(0, 30));
    return { firstRowText: row.innerText.slice(0, 200), inputs, btns };
  });
  const invInput = await page.$('table.commerce-table tbody tr input[type="number"]');
  if (invInput) {
    const before = await invInput.inputValue();
    const newVal = String(Number(before || 0) + 1);
    await invInput.fill(newVal);
    out.inventory.before = before; out.inventory.setTo = newVal;
    // find the row's save/update button
    const saved = await page.evaluate(() => {
      const row = document.querySelector('table.commerce-table tbody tr');
      const b = [...(row?.querySelectorAll('button') ?? [])].find((x) => /Save|Update|Apply/i.test(x.innerText));
      if (b) { b.click(); return b.innerText.trim(); } return null;
    });
    out.inventory.saveClicked = saved;
    await sleep(2500);
    out.inventory.after = await page.evaluate(() => document.querySelector('table.commerce-table tbody tr input[type="number"]')?.value ?? null);
    await page.screenshot({ path: OUT + 'l24b-inventory-1280.png' });
  }
  // reviews: reply + reload
  await page.goto(BASE + '/commerce.html?view=seller&tab=reviews', { waitUntil: 'domcontentloaded' });
  await sleep(2800);
  const repBox = await page.$('form[data-form="seller-feedback-reply"] textarea[name="reply"]');
  if (repBox) {
    await repBox.fill('L24B test seller reply — thanks for shopping with us!');
    const rb = await page.$('form[data-form="seller-feedback-reply"] button');
    if (rb) { await rb.click(); await sleep(1500); }
    out.reviewReply = await page.evaluate(() => ({ savedText: (document.querySelector('.seller-reply')?.innerText ?? '').slice(0, 120) }));
    await page.goto(BASE + '/commerce.html?view=seller&tab=reviews', { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    out.reviewReplyAfterReload = await page.evaluate(() => ({ savedText: (document.querySelector('.seller-reply')?.innerText ?? '').slice(0, 120) }));
    await page.screenshot({ path: OUT + 'l24b-reviews-1280.png' });
  } else out.reviewReply = { error: 'no reply form found' };
  // store profile: headline save
  await page.goto(BASE + '/commerce.html?view=seller&tab=store-profile', { waitUntil: 'domcontentloaded' });
  await sleep(2800);
  const hl = await page.$('form[data-form="seller-store-profile"] input[name="headline"], .seller-content input[name="headline"]');
  out.profileHeadlineInput = !!hl;
  if (hl) {
    await hl.fill('L24B Test Headline');
    const sb = await page.$('form[data-form="seller-store-profile"] button.solid, .seller-content form button.solid');
    if (sb) { await sb.click(); await sleep(2500); out.profileSaved = true; }
    const st = await api('GET', '/seller/store', tok);
    out.profileApi = { headline: (st.j.data ?? st.j).headline ?? (st.j.data ?? st.j).tagline ?? null, keys: Object.keys(st.j.data ?? st.j).slice(0, 20) };
    // restore original headline
    await hl.fill('');
    const sb2 = await page.$('form[data-form="seller-store-profile"] button.solid, .seller-content form button.solid');
    if (sb2) { await sb2.click(); await sleep(2000); }
  }
  await page.screenshot({ path: OUT + 'l24b-store-profile-1280.png' });
  fs.writeFileSync(OUT + 'l24b-2g-final.json', JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
