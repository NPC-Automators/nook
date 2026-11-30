// L24-B probe 2f: full seller registration via the UI (fresh seller, 6 steps
// incl. KYC file uploads) + pending-seller publish gate + seller login page.
// EN @1280 (+ @390 spot-checks). Cleanup: delete the test seller via API.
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
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  // ---- logged-out seller landing ----
  const ctx0 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx0.addInitScript(() => { try { localStorage.setItem('nook-market-store-language', 'en'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} });
  const p0 = await ctx0.newPage();
  p0.on('pageerror', (e) => out.errors.push('landing pageerror:' + String(e).slice(0, 200)));
  await p0.goto(BASE + '/commerce.html?view=seller', { waitUntil: 'domcontentloaded' });
  await sleep(2500);
  out.landing = await p0.evaluate(() => ({ h1: document.querySelector('h1')?.innerText ?? '', text: document.body.innerText.slice(0, 700), overflow: document.documentElement.scrollWidth - window.innerWidth, signInBtn: !!document.querySelector('[data-do="seller-sign-in"]'), demoBtn: !!document.querySelector('[data-do="seller-demo-login"]') }));
  await p0.screenshot({ path: OUT + 'l24b-seller-landing-1280.png' });
  // sign-in dialog opens?
  await p0.evaluate(() => document.querySelector('[data-do="seller-sign-in"]')?.click());
  await sleep(1500);
  out.signinDialog = await p0.evaluate(() => { const d = document.querySelector('dialog[open]'); return d ? d.innerText.slice(0, 300) : 'no-dialog'; });
  await p0.screenshot({ path: OUT + 'l24b-seller-signin-1280.png' });
  await p0.evaluate(() => document.querySelector('dialog[open]')?.close());
  // ---- registration walk ----
  await p0.goto(BASE + '/commerce.html?view=seller-register&step=1', { waitUntil: 'domcontentloaded' });
  await sleep(2000);
  const fill = async (pg, sel, val) => { const el = await pg.$(sel); if (el) { await el.fill(val); return true; } return false; };
  const submitStep = async (pg) => { const b = await pg.$('form[data-form="seller-register"] button.solid'); if (b) { await b.click(); return true; } return false; };
  const measure = async (pg) => pg.evaluate(() => {
    const f = document.querySelector('.seller-register, .seller-content');
    const small = [...(f?.querySelectorAll('button') ?? [])].map((b) => { const r = b.getBoundingClientRect(); return { txt: b.innerText.trim().slice(0, 30), h: Math.round(r.height) }; }).filter((b) => b.h > 0 && b.h < 44);
    return { url: location.href, h1: document.querySelector('h1')?.innerText ?? '', overflow: document.documentElement.scrollWidth - window.innerWidth, smallBtns: small };
  });
  // step 1
  await fill(p0, 'form[data-form="seller-register"] input[name="name"]', 'L24B Seller');
  await fill(p0, 'form[data-form="seller-register"] input[name="email"]', 'l24b-seller@nook.test');
  await fill(p0, 'form[data-form="seller-register"] input[name="phone"]', '01712345679');
  await fill(p0, 'form[data-form="seller-register"] input[name="password"]', 'L24bSeller-2026!');
  await fill(p0, 'form[data-form="seller-register"] input[name="passwordConfirm"]', 'L24bSeller-2026!');
  out.steps.s1fill = await measure(p0);
  await submitStep(p0); await sleep(2500);
  out.steps.s2 = await measure(p0);
  await p0.screenshot({ path: OUT + 'l24b-reg-step2-1280.png' });
  // step 2: defaults (Direct store, own brand) + pick 1 category plan
  const cat = await p0.$('form[data-form="seller-register"] input[name="catplan_women"]');
  if (cat) await cat.check();
  await submitStep(p0); await sleep(2500);
  out.steps.s3 = await measure(p0);
  // step 3: agree
  const agree = await p0.$('form[data-form="seller-register"] input[name="agreed"]');
  if (agree) await agree.check();
  await submitStep(p0); await sleep(2500);
  out.steps.s4 = await measure(p0);
  await p0.screenshot({ path: OUT + 'l24b-reg-step4-1280.png' });
  // step 4
  await fill(p0, 'form[data-form="seller-register"] input[name="storeName"]', 'L24B Test Store');
  await fill(p0, 'form[data-form="seller-register"] textarea[name="description"]', 'L24B audit test store — temporary.');
  await submitStep(p0); await sleep(2500);
  out.steps.s5 = await measure(p0);
  // step 5: bKash + mobile
  await fill(p0, 'form[data-form="seller-register"] input[name="payoutMobile"]', '01712345679');
  await submitStep(p0); await sleep(4000);
  out.steps.s6 = await measure(p0);
  await p0.screenshot({ path: OUT + 'l24b-reg-step6-1280.png' });
  // who am I now?
  const me = await p0.evaluate(() => localStorage.getItem('nook-token') ? 'has-token' : 'no-token');
  out.afterStep5 = { token: me, url: await p0.evaluate(() => location.href) };
  // step 6: upload NID front + owner photo + video
  const kyc = async (kind, file) => {
    const input = await p0.$(`input[data-kyc-kind="${kind}"]`);
    if (!input) return 'no-input:' + kind;
    await input.setInputFiles(file);
    await sleep(2500);
    return p0.evaluate((k) => { const row = document.querySelector(`[data-kyc-row]:has(input[data-kyc-kind="${k}"])`); return row ? row.innerText.replace(/\n/g, ' | ').slice(0, 200) : 'no-row'; }, kind);
  };
  out.kycNidFront = await kyc('nid_front', '/tmp/l24b-test.png');
  out.kycOwnerPhoto = await kyc('owner_photo', '/tmp/l24b-test.png');
  out.kycVideo = await kyc('verification_video', '/tmp/l24b-test.mp4');
  await p0.screenshot({ path: OUT + 'l24b-reg-step6-uploaded-1280.png' });
  // verification tab status via API (need token: read from browser localStorage)
  const sTok = await p0.evaluate(() => localStorage.getItem('nook-token'));
  const kycApi = await api('GET', '/seller/kyc', sTok);
  out.kycApi = kycApi.j.data ?? kycApi.j;
  // continue to seller center
  const cont = await p0.$('form[data-form="seller-register"] button.solid');
  if (cont) { await cont.click(); await sleep(3000); }
  out.afterContinue = await p0.evaluate(() => ({ url: location.href, h1: document.querySelector('h1')?.innerText ?? '' }));
  await p0.screenshot({ path: OUT + 'l24b-reg-sellercenter-1280.png' });
  // @390 registration step 1 overflow
  const ctx390 = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx390.addInitScript(() => { try { localStorage.setItem('nook-market-store-language', 'en'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} });
  const p390 = await ctx390.newPage();
  p390.on('pageerror', (e) => out.errors.push('390 pageerror:' + String(e).slice(0, 200)));
  await p390.goto(BASE + '/commerce.html?view=seller-register&step=2', { waitUntil: 'domcontentloaded' });
  await sleep(2000);
  out.reg390 = await p390.evaluate(() => ({ overflow: document.documentElement.scrollWidth - window.innerWidth, h1: document.querySelector('h1')?.innerText ?? '' }));
  await p390.screenshot({ path: OUT + 'l24b-reg-step2-390.png' });
  await ctx390.close();
  await ctx0.close();
  // ---- pending seller publish gate (Demo Direct via dialog button) ----
  const ctxD = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctxD.addInitScript(() => { try { localStorage.setItem('nook-market-store-language', 'en'); localStorage.setItem('nook-bf-modal', '1'); } catch (e) {} });
  const pD = await ctxD.newPage();
  pD.on('pageerror', (e) => out.errors.push('direct pageerror:' + String(e).slice(0, 200)));
  await pD.goto(BASE + '/commerce.html?view=seller', { waitUntil: 'domcontentloaded' });
  await sleep(2500);
  await pD.evaluate(() => document.querySelector('[data-do="seller-sign-in"]')?.click());
  await sleep(1500);
  const dBtn = await pD.$('[data-demo-login-btn="demo-direct-seller@nook.demo"]');
  if (dBtn) { await dBtn.click(); await sleep(4000); out.directLogin = true; }
  await pD.goto(BASE + '/commerce.html?view=seller&tab=products', { waitUntil: 'domcontentloaded' });
  await sleep(2800);
  await pD.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
  await sleep(1500);
  const fillD = async (sel, val) => { const el = await pD.$(sel); if (el) { await el.fill(val); return true; } return false; };
  await fillD('dialog[open] input[name="name"]', 'L24B Pending Gate Widget');
  await pD.evaluate(() => document.querySelector('[data-ptab-btn="price"]')?.click());
  await sleep(600);
  await fillD('dialog[open] input[name="price"]', '299');
  await pD.evaluate(() => document.querySelector('[data-ptab-btn="logistics"]')?.click());
  await sleep(600);
  await fillD('dialog[open] input[name="units"]', '5');
  await pD.evaluate(() => document.querySelector('[data-ptab-btn="other"]')?.click());
  await sleep(600);
  out.directPublishDefault = await pD.evaluate(() => { const s = document.querySelector('dialog[open] select[name="published"]'); return s ? s.value : null; });
  // force Published and save
  await pD.evaluate(() => { const s = document.querySelector('dialog[open] select[name="published"]'); if (s) { s.value = 'yes'; s.dispatchEvent(new Event('change', { bubbles: true })); } });
  const dSave = await pD.$('dialog[open] form[data-form="seller-product"] button.solid');
  if (dSave) { await dSave.click(); await sleep(3000); }
  out.directToast = await pD.evaluate(() => document.body.innerText.slice(-500));
  const dTok = await pD.evaluate(() => localStorage.getItem('nook-token'));
  const dList = await api('GET', '/seller/products?search=L24B%20Pending%20Gate&per_page=5', dTok);
  out.directProduct = (dList.j.items ?? dList.j.data?.items ?? [])[0] || null;
  if (out.directProduct) {
    const dd = await api('DELETE', '/seller/products/' + encodeURIComponent(out.directProduct.id), dTok);
    out.directProductDeleted = dd.status;
  }
  await ctxD.close();
  // ---- cleanup test seller ----
  const del = await api('DELETE', '/auth/account', sTok, { password: 'L24bSeller-2026!' });
  out.cleanup = { status: del.status, j: del.j };
  fs.writeFileSync(OUT + 'l24b-2f-register.json', JSON.stringify(out, null, 2));
  console.log(JSON.stringify({ landing: out.landing, signinDialog: out.signinDialog, steps: out.steps, kycApi: out.kycApi, afterContinue: out.afterContinue, reg390: out.reg390, directLogin: out.directLogin, directPublishDefault: out.directPublishDefault, directProduct: out.directProduct, cleanup: out.cleanup, errors: out.errors }, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
