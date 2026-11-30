// L24-B probe 2d: orders lifecycle + disputes via the real seller UI (EN).
// Fresh buyer -> 3 orders on Demo Store (clip ea11c3ba). Seller UI: confirm,
// ship, deliver (A); cancel from placed (B); shipped-cancel absence re-check;
// dispute on (C): reply + counter-offer + escalate via UI. Cleanup: delete buyer.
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
  const out = { errors: [], steps: {} };
  // setup buyer + 3 orders
  const reg = await api('POST', '/auth/register', null, { email: 'l24b-buyer@nook.test', password: 'L24bTest-2026!', name: 'L24B Buyer', phone: '01712345678' });
  const bTok = reg.j.data?.token; out.setupRegister = reg.status;
  const addr = await api('POST', '/addresses', bTok, { recipient: 'L24B Buyer', phone: '01712345678', address_line: '2 Test Road', city: 'Dhaka', country: 'Bangladesh', state: 'Dhaka', postal_code: '1205', is_default: true });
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
  // dispute on C via buyer API
  const disp = await api('POST', '/disputes', bTok, { order_id: oC.id, type: 'refund', reason: 'L24B audit dispute — item not as described, want partial refund' });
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
    const it = (r.j.items ?? r.j.data?.items ?? []).find((x) => (x.order_number || x.number) === num) || (r.j.items ?? [])[0];
    return it ? (it.status ?? it.state) : 'not-found';
  };
  const openManage = async (num) => {
    await page.goto(BASE + '/commerce.html?view=seller&tab=orders&q=' + encodeURIComponent(num), { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    return page.evaluate((n) => {
      const row = [...document.querySelectorAll('table.commerce-table tr')].find((r) => r.innerText.includes(n));
      const b = row?.querySelector('button[data-do="seller-order"]');
      if (b) { b.click(); return true; } return false;
    }, num);
  };
  const dlgButtons = async () => page.evaluate(() => {
    const d = document.querySelector('dialog[open]');
    if (!d) return null;
    return [...d.querySelectorAll('button')].map((b) => { const r = b.getBoundingClientRect(); return { txt: b.innerText.trim().slice(0, 35), h: Math.round(r.height), disabled: b.disabled, do: b.getAttribute('data-do') || '' }; });
  });
  const closeDlg = async () => page.evaluate(() => document.querySelector('dialog[open]')?.close());
  const clickDlgBtn = async (re) => page.evaluate((src) => {
    const rx = new RegExp(src, 'i');
    const d = document.querySelector('dialog[open]');
    const b = [...(d?.querySelectorAll('button') ?? [])].find((x) => rx.test(x.innerText) && !x.disabled);
    if (b) { b.click(); return b.innerText.trim(); } return null;
  }, re.source);
  // --- order A: confirm -> ship -> deliver ---
  out.manageA = await openManage(oA.number);
  out.dlgPlaced = await dlgButtons();
  await page.screenshot({ path: OUT + 'l24b-order-manage-placed-1280.png' });
  out.clickConfirm = await clickDlgBtn(/Confirm order/i);
  await sleep(2500);
  out.statusAfterConfirm = await orderStatus(oA.number);
  // ship: reopen manage, click Mark shipped, fill tracking
  out.manageA2 = await openManage(oA.number);
  out.dlgConfirmed = await dlgButtons();
  out.clickShip = await clickDlgBtn(/Mark shipped/i);
  await sleep(1200);
  out.shipForm = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? { inputs: [...d.querySelectorAll('input,select')].map((i) => i.name || i.type), text: d.innerText.slice(0, 300) } : null; });
  const trk = await page.$('dialog[open] input[name="tracking"], dialog[open] input[name="tracking_number"]');
  if (trk) await trk.fill('L24BTRK001');
  const shipSubmit = await page.$('dialog[open] form button.solid, dialog[open] button.solid');
  if (shipSubmit) { await shipSubmit.click(); await sleep(3000); }
  out.statusAfterShip = await orderStatus(oA.number);
  await page.screenshot({ path: OUT + 'l24b-order-shipped-1280.png' });
  // shipped-cancel absence (F2 re-verify)
  out.manageA3 = await openManage(oA.number);
  out.dlgShipped = await dlgButtons();
  out.shippedHasCancel = (out.dlgShipped || []).some((b) => /cancel/i.test(b.txt));
  out.shippedDropdown = await page.evaluate(() => { const s = document.querySelector('dialog[open] select[name="status"]'); return s ? [...s.options].map((o) => o.value) : null; });
  await closeDlg();
  // deliver
  out.manageA4 = await openManage(oA.number);
  out.clickDeliver = await clickDlgBtn(/Mark delivered/i);
  await sleep(2500);
  out.statusAfterDeliver = await orderStatus(oA.number);
  await closeDlg();
  // --- order B: cancel from placed ---
  out.manageB = await openManage(oB.number);
  out.clickCancelB = await clickDlgBtn(/Cancel order/i);
  await sleep(1200);
  out.cancelDialogB = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.slice(0, 250) : null; });
  const cancelSubmit = await page.$('dialog[open] form button.solid, dialog[open] button.solid');
  if (cancelSubmit) { await cancelSubmit.click(); await sleep(2500); }
  out.statusAfterCancelB = await orderStatus(oB.number);
  // --- dispute on C: reply + counter-offer + escalate ---
  await page.goto(BASE + '/commerce.html?view=seller&tab=returns', { waitUntil: 'domcontentloaded' });
  await sleep(2800);
  out.returnsOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  const dispOpened = await page.evaluate((n) => {
    const row = [...document.querySelectorAll('table.commerce-table tr')].find((r) => r.innerText.includes(n) || r.innerText.includes('L24B audit dispute'));
    const b = row?.querySelector('button[data-do="seller-dispute"], button[data-do="seller-return"]') || [...document.querySelectorAll('button')].find((x) => /Manage|View|Reply/i.test(x.innerText) && x.closest('tr')?.innerText.includes('L24B audit dispute'));
    if (b) { b.click(); return { txt: b.innerText.trim(), do: b.getAttribute('data-do') }; } return null;
  }, oC.number);
  out.disputeOpened = dispOpened;
  await sleep(1500);
  out.disputeDialog = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.slice(0, 600) : null; });
  await page.screenshot({ path: OUT + 'l24b-dispute-modal-1280.png' });
  // reply
  const replyBox = await page.$('dialog[open] textarea[name="message"], dialog[open] textarea[name="reply"]');
  if (replyBox) { await replyBox.fill('L24B seller reply — sorry about this, we will make it right.'); out.replyFilled = true; }
  const replyBtn = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); const b = [...(d?.querySelectorAll('button') ?? [])].find((x) => /Send reply|Reply/i.test(x.innerText) && !x.disabled); if (b) { b.click(); return b.innerText.trim(); } return null; });
  out.replyClicked = replyBtn;
  await sleep(2500);
  out.disputeAfterReply = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.slice(0, 500) : 'dialog-closed'; });
  // counter-offer: reopen if closed
  let dlgNow = await page.evaluate(() => !!document.querySelector('dialog[open]'));
  if (!dlgNow) {
    await page.goto(BASE + '/commerce.html?view=seller&tab=returns', { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find((x) => /Manage|View|Reply/i.test(x.innerText) && x.closest('tr')?.innerText.includes('L24B audit dispute')); if (b) b.click(); });
    await sleep(1500);
  }
  const coBtn = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); const b = [...(d?.querySelectorAll('button') ?? [])].find((x) => /Counter(-| )offer/i.test(x.innerText) && !x.disabled); if (b) { b.click(); return b.innerText.trim(); } return null; });
  out.counterClicked = coBtn;
  await sleep(1200);
  const amt = await page.$('dialog[open] input[name="amount"], dialog[open] input[name="offer"], dialog[open] input[type="number"]');
  if (amt) { await amt.fill('500'); out.counterAmountFilled = true; }
  const coSubmit = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); const b = [...(d?.querySelectorAll('button.solid') ?? [])].find((x) => /Send|Offer|Submit|Confirm/i.test(x.innerText)); if (b) { b.click(); return b.innerText.trim(); } return null; });
  out.counterSubmit = coSubmit;
  await sleep(2500);
  out.disputeAfterCounter = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.slice(0, 500) : 'dialog-closed'; });
  // escalate
  dlgNow = await page.evaluate(() => !!document.querySelector('dialog[open]'));
  if (!dlgNow) {
    await page.goto(BASE + '/commerce.html?view=seller&tab=returns', { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find((x) => /Manage|View|Reply/i.test(x.innerText) && x.closest('tr')?.innerText.includes('L24B audit dispute')); if (b) b.click(); });
    await sleep(1500);
  }
  const escBtn = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); const b = [...(d?.querySelectorAll('button') ?? [])].find((x) => /Escalate/i.test(x.innerText) && !x.disabled); if (b) { b.click(); return b.innerText.trim(); } return null; });
  out.escalateClicked = escBtn;
  await sleep(2500);
  out.disputeAfterEscalate = await page.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.slice(0, 400) : 'dialog-closed'; });
  const dispCheck = await api('GET', '/seller/disputes?per_page=100', tok);
  const drows = dispCheck.j.items ?? dispCheck.j.data?.items ?? [];
  out.disputeFinal = drows.find((x) => (x.id === (disp.j.data?.id ?? disp.j.id)) || (x.order_number === oC.number) || JSON.stringify(x).includes('L24B audit')) || null;
  // cleanup buyer (deletes orders with it)
  const del = await api('DELETE', '/auth/account', bTok, { password: 'L24bTest-2026!' });
  out.cleanup = { status: del.status, j: del.j };
  fs.writeFileSync(OUT + 'l24b-2d-orders.json', JSON.stringify(out, null, 2));
  console.log(JSON.stringify({ orders, statusAfterConfirm: out.statusAfterConfirm, statusAfterShip: out.statusAfterShip, shippedHasCancel: out.shippedHasCancel, shippedDropdown: out.shippedDropdown, statusAfterDeliver: out.statusAfterDeliver, statusAfterCancelB: out.statusAfterCancelB, disputeOpened: out.disputeOpened, replyClicked: out.replyClicked, counterClicked: out.counterClicked, escalateClicked: out.escalateClicked, disputeFinal: out.disputeFinal, cleanup: out.cleanup, errors: out.errors }, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
