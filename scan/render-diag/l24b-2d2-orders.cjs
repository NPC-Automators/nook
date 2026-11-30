// L24-B probe 2d2 (redo of 2d with correct UI hooks + polling waits):
// Manage dialog action buttons (Confirm/Mark shipped/Cancel), ship form,
// dispute reply textarea[name=text], counter-offer form, escalate confirm.
const { chromium } = require('/home/hatch/workspace/nook/scan/render-diag/l22c-tools/node_modules/playwright-core');
const fs = require('fs');
const OUT = '/home/hatch/workspace/nook/scan/render-diag/';
const BASE = 'http://localhost:3000';
const API = 'http://localhost:3001/api/v1';
const EXE = '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const CLIP = 'ea11c3ba-f35e-43f2-a7c6-85caf77c2733';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
(async () => {
  const out = { errors: [] };
  const reg = await api('POST', '/auth/register', null, { email: 'l24b-buyer2@nook.test', password: 'L24bTest-2026!', name: 'L24B Buyer2', phone: '01712345678' });
  const bTok = reg.j.data?.token; out.setupRegister = reg.status;
  const addr = await api('POST', '/addresses', bTok, { recipient: 'L24B Buyer2', phone: '01712345678', address_line: '2 Test Road', city: 'Dhaka', country: 'Bangladesh', state: 'Dhaka', postal_code: '1205', is_default: true });
  const addrId = addr.j.data?.id;
  const orders = [];
  for (let i = 0; i < 3; i++) {
    await api('POST', '/cart', bTok, { product_id: CLIP, qty: 1 });
    const co = await api('POST', '/checkout', bTok, { address_id: addrId, phone: '01712345678', payment_method: 'cod' });
    const o = co.j.data?.orders?.[0];
    orders.push({ number: o?.order_number, id: o?.id });
  }
  out.setupOrders = orders;
  const [oA, oB, oC] = orders;
  const disp = await api('POST', '/disputes', bTok, { order_id: oC.id, type: 'refund', reason: 'L24B audit dispute 2 — item not as described, want partial refund' });
  out.disputeCreate = { status: disp.status, id: disp.j.data?.id ?? disp.j.id };
  const demo = await api('POST', '/auth/login', null, { email: 'demo-seller@nook.demo', password: 'Demo-Seller-2026!' });
  const tok = demo.j.data?.token;
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem('nook-token', t); localStorage.setItem('nook-market-store-language', 'en'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} }, tok);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => out.errors.push('pageerror:' + String(e).slice(0, 200)));
  const orderStatus = async (num) => {
    const r = await api('GET', '/seller/orders?search=' + encodeURIComponent(num) + '&per_page=5', tok);
    const it = (r.j.items ?? r.j.data?.items ?? []).find((x) => (x.order_number || x.number) === num);
    return it ? (it.status ?? it.state) : 'not-found:' + JSON.stringify(r.j).slice(0, 150);
  };
  const waitDlgBtn = async (re, timeoutMs = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const found = await page.evaluate((src) => {
        const rx = new RegExp(src, 'i');
        const d = document.querySelector('dialog[open]');
        const b = [...(d?.querySelectorAll('button') ?? [])].find((x) => rx.test(x.innerText) && !x.disabled);
        return b ? b.innerText.trim() : null;
      }, re.source);
      if (found) return found;
      await sleep(300);
    }
    return null;
  };
  const clickDlgBtn = async (re) => page.evaluate((src) => {
    const rx = new RegExp(src, 'i');
    const d = document.querySelector('dialog[open]');
    const b = [...(d?.querySelectorAll('button') ?? [])].find((x) => rx.test(x.innerText) && !x.disabled);
    if (b) { b.click(); return b.innerText.trim(); } return null;
  }, re.source);
  const dlgButtons = async () => page.evaluate(() => {
    const d = document.querySelector('dialog[open]');
    if (!d) return null;
    return [...d.querySelectorAll('button')].map((b) => { const r = b.getBoundingClientRect(); return { txt: b.innerText.trim().slice(0, 35), h: Math.round(r.height), w: Math.round(r.width), disabled: b.disabled }; });
  });
  const closeDlg = async () => page.evaluate(() => document.querySelector('dialog[open]')?.close());
  const openManage = async (num) => {
    await page.goto(BASE + '/commerce.html?view=seller&tab=orders&q=' + encodeURIComponent(num), { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    await page.evaluate((n) => {
      const row = [...document.querySelectorAll('table.commerce-table tr')].find((r) => r.innerText.includes(n));
      row?.querySelector('button[data-do="seller-order"]')?.click();
    }, num);
    return waitDlgBtn(/Confirm order|Mark shipped|Mark delivered|Cancel order/);
  };
  // --- A: confirm ---
  out.manageA = await openManage(oA.number);
  out.dlgPlaced = await dlgButtons();
  out.clickConfirm = await clickDlgBtn(/Confirm order/);
  await sleep(2500);
  out.statusAfterConfirm = await orderStatus(oA.number);
  await page.screenshot({ path: OUT + 'l24b-order-confirmed-1280.png' });
  // --- A: ship ---
  out.manageA2 = await openManage(oA.number);
  out.dlgConfirmed = await dlgButtons();
  out.clickShip = await clickDlgBtn(/Mark shipped/);
  await sleep(1500);
  out.shipDialog = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? { text: d.innerText.slice(0, 400), inputs: [...d.querySelectorAll('input,select')].map((i) => i.name || i.type) } : null; });
  await page.screenshot({ path: OUT + 'l24b-order-ship-form-1280.png' });
  const trk = await page.$('dialog[open] input[name="tracking"]');
  if (trk) { await trk.fill('L24BTRK002'); out.trackingFilled = true; }
  const courier = await page.$('dialog[open] select[name="courier"]');
  if (courier) { await courier.selectOption({ label: 'Pathao' }).catch(async () => { await courier.selectOption({ index: 1 }); }); out.courierSet = true; }
  const shipSubmit = await page.$('dialog[open] form[data-form="seller-order"] button.solid, dialog[open] button.solid');
  if (shipSubmit) { await shipSubmit.click(); await sleep(3000); out.shipSubmitted = true; }
  out.statusAfterShip = await orderStatus(oA.number);
  // shipped: cancel absence re-verify
  out.manageA3 = await openManage(oA.number);
  out.dlgShipped = await dlgButtons();
  out.shippedHasCancel = (out.dlgShipped || []).some((b) => /cancel order/i.test(b.txt));
  out.shippedDropdown = await page.evaluate(() => { const s = document.querySelector('dialog[open] select[name="status"]'); return s ? [...s.options].map((o) => o.value) : null; });
  await page.screenshot({ path: OUT + 'l24b-order-shipped2-1280.png' });
  // --- A: deliver ---
  out.clickDeliver = await clickDlgBtn(/Mark delivered/);
  await sleep(2500);
  out.statusAfterDeliver = await orderStatus(oA.number);
  await closeDlg();
  // --- B: cancel from placed ---
  out.manageB = await openManage(oB.number);
  out.dlgPlacedB = await dlgButtons();
  out.clickCancelB = await clickDlgBtn(/Cancel order/);
  await sleep(1500);
  out.cancelDialogB = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.slice(0, 300) : null; });
  await page.screenshot({ path: OUT + 'l24b-order-cancel-1280.png' });
  const cancelConfirm = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); const b = [...(d?.querySelectorAll('button') ?? [])].find((x) => /Yes, cancel|Confirm|Cancel order/i.test(x.innerText) && !x.disabled && x.innerText.trim().length < 30); if (b) { b.click(); return b.innerText.trim(); } return null; });
  out.cancelConfirm = cancelConfirm;
  await sleep(2500);
  out.statusAfterCancelB = await orderStatus(oB.number);
  // --- dispute on C ---
  await page.goto(BASE + '/commerce.html?view=seller&tab=returns', { waitUntil: 'domcontentloaded' });
  await sleep(2800);
  await page.evaluate(() => { const b = [...document.querySelectorAll('button[data-do="seller-dispute"]')].find((x) => x.closest('tr')?.innerText.includes('L24B audit dispute 2')); if (b) b.click(); });
  await sleep(1500);
  out.disputeDialog = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.slice(0, 500) : null; });
  const replyBox = await page.$('dialog[open] form[data-form="seller-dispute-reply"] textarea[name="text"]');
  if (replyBox) { await replyBox.fill('L24B seller reply 2 — sorry about this, we will make it right.'); out.replyFilled = true; }
  const replySubmit = await page.$('dialog[open] form[data-form="seller-dispute-reply"] button.solid');
  if (replySubmit) { await replySubmit.click(); await sleep(2500); out.replySubmitted = true; }
  out.disputeAfterReply = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.slice(0, 600) : 'dialog-closed'; });
  await page.screenshot({ path: OUT + 'l24b-dispute-replied2-1280.png' });
  // counter-offer in the same (reopened) dialog
  let hasDlg = await page.evaluate(() => !!document.querySelector('dialog[open]'));
  if (!hasDlg) {
    await page.goto(BASE + '/commerce.html?view=seller&tab=returns', { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    await page.evaluate(() => { const b = [...document.querySelectorAll('button[data-do="seller-dispute"]')].find((x) => x.closest('tr')?.innerText.includes('L24B audit dispute 2')); if (b) b.click(); });
    await sleep(1500);
  }
  const amt = await page.$('dialog[open] form[data-form="seller-dispute-refund"] input[name="amount"]');
  if (amt) { await amt.fill('500'); out.counterAmountFilled = true; }
  const coSubmit = await page.$('dialog[open] form[data-form="seller-dispute-refund"] button');
  if (coSubmit) { await coSubmit.click(); await sleep(2500); out.counterSubmitted = true; }
  out.disputeAfterCounter = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.slice(0, 600) : 'dialog-closed'; });
  // escalate: reopen if needed, click Escalate then Yes
  hasDlg = await page.evaluate(() => !!document.querySelector('dialog[open]'));
  if (!hasDlg) {
    await page.goto(BASE + '/commerce.html?view=seller&tab=returns', { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    await page.evaluate(() => { const b = [...document.querySelectorAll('button[data-do="seller-dispute"]')].find((x) => x.closest('tr')?.innerText.includes('L24B audit dispute 2')); if (b) b.click(); });
    await sleep(1500);
  }
  out.escalateClicked = await clickDlgBtn(/Escalate to Nook/);
  await sleep(1500);
  out.escalateConfirmDlg = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.slice(0, 300) : null; });
  out.escalateConfirmed = await clickDlgBtn(/Yes, escalate now/);
  await sleep(2500);
  const dispCheck = await api('GET', '/seller/disputes?per_page=100', tok);
  const drows = dispCheck.j.items ?? dispCheck.j.data?.items ?? [];
  out.disputeFinal = drows.find((x) => (x.order_number === oC.number)) || null;
  const del = await api('DELETE', '/auth/account', bTok, { password: 'L24bTest-2026!' });
  out.cleanup = { status: del.status, j: del.j };
  fs.writeFileSync(OUT + 'l24b-2d2-orders.json', JSON.stringify(out, null, 2));
  console.log(JSON.stringify({ orders, statusAfterConfirm: out.statusAfterConfirm, statusAfterShip: out.statusAfterShip, shippedHasCancel: out.shippedHasCancel, shippedDropdown: out.shippedDropdown, statusAfterDeliver: out.statusAfterDeliver, statusAfterCancelB: out.statusAfterCancelB, replySubmitted: out.replySubmitted, counterSubmitted: out.counterSubmitted, escalateConfirmed: out.escalateConfirmed, disputeFinal: out.disputeFinal, cleanup: out.cleanup, errors: out.errors }, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
