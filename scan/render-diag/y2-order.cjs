// Y2 verify items 3 + 4: Confirm order from the Manage modal (placed ->
// confirmed via UI, API + UI, timeline, no double-confirm, ship still works
// from confirmed), then bulk-ship failure copy on an already-shipped order.
// Order NK-20261130-0147 (placed, Demo Store) was created via real checkout.
const { chromium } = require('/home/hatch/workspace/nook/scan/render-diag/l22c-tools/node_modules/playwright-core');
const fs = require('fs');
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const BASE = 'http://localhost:3000';
const EXE = '/home/hatch/.cache/ms-playwright/chromium-1148/chrome-linux/chrome';
const DEMO_TOKEN = fs.readFileSync('/tmp/y2-demo-token.txt', 'utf8').trim();
const ORDER_NUM = 'NK-20261130-0147';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); } catch (e) {} }, DEMO_TOKEN);
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push('pageerror:' + String(e).slice(0, 200)));
  const out = {};
  const apiStatus = async () => page.evaluate(async (num) => {
    const tok = localStorage.getItem('nook-token');
    const r = await fetch('/api/v1/seller/orders?per_page=100', { headers: { Authorization: 'Bearer ' + tok } });
    const j = await r.json();
    const items = j.items || j.data?.items || [];
    const o = items.find((x) => (x.order_number || x.number) === num);
    return o ? { status: o.status, number: o.order_number || o.number, id: o.id } : null;
  }, ORDER_NUM);
  const openManage = async () => {
    const h = await page.evaluateHandle((num) => {
      const rows = [...document.querySelectorAll('table.commerce-table tr')];
      const row = rows.find((r) => r.innerText.includes(num));
      return row ? row.querySelector('button[data-do="seller-order"]') : null;
    }, ORDER_NUM);
    const el = h.asElement();
    if (!el) return false;
    await el.click();
    await sleep(1800);
    return true;
  };
  const dlgText = async () => page.evaluate(() => document.querySelector('dialog[open]')?.innerText ?? '');
  const dlgHtml = async () => page.evaluate(() => document.querySelector('dialog[open]')?.innerHTML ?? '');

  await page.goto(BASE + '/commerce.html?view=seller&tab=orders', { waitUntil: 'domcontentloaded' });
  await sleep(3000);
  out.before = await apiStatus();
  console.log('before:', JSON.stringify(out.before));
  // --- item 3: Confirm button present on placed order
  const opened = await openManage();
  out.manageOpened = opened;
  const mt = await dlgText();
  out.confirmBtnPresent = /Confirm order/.test(mt) && !!(await page.$('button[data-do="seller-confirm-order"]'));
  console.log('confirmBtnPresent:', out.confirmBtnPresent);
  await page.screenshot({ path: OUT + 'y2-order-manage-placed.png' });
  if (out.confirmBtnPresent) {
    await page.click('button[data-do="seller-confirm-order"]');
    await sleep(3000);
    const toast = await page.evaluate(() => document.body.innerText.match(/Order confirmed[^\n]*/i)?.[0] ?? '');
    out.confirmToast = toast;
    out.dialogClosedAfterConfirm = !(await page.evaluate(() => !!document.querySelector('dialog[open]')));
    out.afterConfirmApi = await apiStatus();
    console.log('toast:', JSON.stringify(toast), 'api:', JSON.stringify(out.afterConfirmApi), 'dialogClosed:', out.dialogClosedAfterConfirm);
    // reopen: status Confirmed, timeline Confirmed bold, no Confirm button
    await openManage();
    const mt2 = await dlgText();
    const html2 = await dlgHtml();
    out.reopen = {
      statusConfirmed: /Status\s*\nConfirmed/.test(mt2) || mt2.includes('Confirmed'),
      timelineConfirmedBold: /<strong>Confirmed<\/strong>/.test(html2),
      confirmBtnAbsent: !(await page.$('button[data-do="seller-confirm-order"]')),
      text: mt2.slice(0, 300),
    };
    console.log('reopen:', JSON.stringify({ statusConfirmed: out.reopen.statusConfirmed, timeline: out.reopen.timelineConfirmedBold, absent: out.reopen.confirmBtnAbsent }));
    await page.screenshot({ path: OUT + 'y2-order-manage-confirmed.png' });
    // close dialog, then Mark shipped still works from confirmed
    await page.evaluate(() => document.querySelector('dialog[open]')?.close());
    await openManage();
    const shipBtn = await page.$('button[data-do="seller-ship"]');
    out.shipBtnPresent = !!shipBtn;
    if (shipBtn) {
      await shipBtn.click(); await sleep(1200);
      await page.fill('form[data-form="seller-ship"] input[name="tracking"]', 'TRY2SHIP01');
      await page.click('form[data-form="seller-ship"] button.solid'); await sleep(3000);
      out.afterShipApi = await apiStatus();
      console.log('afterShipApi:', JSON.stringify(out.afterShipApi));
      await page.screenshot({ path: OUT + 'y2-order-shipped.png' });
    }
  }
  // --- item 4: bulk-ship failure copy (order is now shipped -> must fail with corrected copy)
  await page.goto(BASE + '/commerce.html?view=seller&tab=orders', { waitUntil: 'domcontentloaded' });
  await sleep(3000);
  const bulk = await page.evaluate((num) => {
    const rows = [...document.querySelectorAll('table.commerce-table tr')];
    const row = rows.find((r) => r.innerText.includes(num));
    const cb = row?.querySelector('input[name="osel"]');
    if (cb) { cb.click(); return true; }
    return false;
  }, ORDER_NUM);
  out.bulkSelected = bulk;
  if (bulk) {
    await page.selectOption('form[data-form="seller-orders-bulk"] select[name="courier"]', 'Pathao');
    await page.fill('form[data-form="seller-orders-bulk"] input[name="tracking"]', 'TRY2BULK01');
    await page.evaluate(() => {
      const ids = [...document.querySelectorAll('input[name=osel]:checked')].map((x) => x.value);
      document.getElementById('obulk-ids').value = ids.join(',');
      document.getElementById('obulk-action').value = 'ship';
      document.querySelector('form[data-form="seller-orders-bulk"]').requestSubmit();
    });
    await sleep(3500);
    const bodyText = await page.evaluate(() => document.body.innerText);
    out.bulkToast = {
      hasCorrected: /already shipped, delivered, completed or cancelled can.t be marked shipped/.test(bodyText),
      hasOldFalse: /not yet confirmed can.t ship/.test(bodyText),
      match: bodyText.match(/[0-9]+ orders? marked shipped[^\n]*/i)?.[0] ?? bodyText.match(/failed \(an order[^\n]*/i)?.[0] ?? '',
    };
    console.log('bulkToast:', JSON.stringify(out.bulkToast));
    await page.screenshot({ path: OUT + 'y2-order-bulkfail.png' });
  }
  out.errors = errs;
  out.pass = out.before?.status === 'placed' && out.confirmBtnPresent && /Order confirmed/i.test(out.confirmToast || '')
    && out.afterConfirmApi?.status === 'confirmed' && out.reopen?.statusConfirmed && out.reopen?.timelineConfirmedBold
    && out.reopen?.confirmBtnAbsent && out.afterShipApi?.status === 'shipped'
    && out.bulkToast?.hasCorrected && !out.bulkToast?.hasOldFalse && errs.length === 0;
  fs.writeFileSync(OUT + 'y2-order.json', JSON.stringify(out, null, 1));
  await browser.close();
  console.log('ORDER pass=' + out.pass);
  console.log('DONE -> ' + OUT + 'y2-order.json');
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
