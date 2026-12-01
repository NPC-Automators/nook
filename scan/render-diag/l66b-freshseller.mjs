// L66-B fresh seller pass: register via the REAL 5-step UI (steps 1-5), upload
// all 5 KYC docs via the step-6 UI, verify "Under review", create a product with
// a real image via the UI wizard (draft — KYC not approved), edit its price via
// the UI, delete it via the UI, verify gone. Real Chromium headless_shell-1148,
// local :3000. Cleanup is done by the L66 cleanup script (real API account
// delete); this script only records the credentials in l66b-freshseller.json.
// No source edits, no push.
import { chromium } from "playwright-core";
import { writeFileSync } from "node:fs";
const BASE = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const DIR = "/home/hatch/workspace/nook/scan/render-diag/";
const KYC_DIR = "/tmp/l66b-kyc";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ts = Date.now();
const EMAIL = `l66b-seller-${ts}@nook.test`;
const PW = "L66b-Seller-2026!";
const SLUG = `l66b-store-${ts.toString(36)}`;
const STORE_NAME = `L66B Test Store ${ts.toString(36).slice(-4)}`;
const out = { loop: 66, lane: "l66b-freshseller", errors: [], steps: [], email: EMAIL, password: PW, slug: SLUG, storeName: STORE_NAME };
function log(step, status, detail) { out.steps.push({ step, status, detail }); console.log(`${status} ${step} ${detail ?? ""}`); }
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const VALUES = {
  country: "Bangladesh", name: "L66B Seller", email: EMAIL,
  phone: "01777777777", password: PW, passwordConfirm: PW,
  storeName: STORE_NAME, slug: SLUG, city: "Dhaka",
  description: "L66B audit test store - delete me.", payoutMobile: "01777777777",
  accountNumber: "01777777777", accountName: "L66B Seller", bankName: "bKash",
};
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
const page = await ctx.newPage();
page.on("pageerror", (e) => { out.errors.push(String(e).split("\n")[0].slice(0, 150)); log("pageerror", "INFO", String(e).split("\n")[0].slice(0, 150)); });
await page.goto(`${BASE}/commerce.html?view=seller-register`, { waitUntil: "domcontentloaded" });
await sleep(4000);

// ---- Steps 1-5 via the real UI ----
let lastStep = null, stuckCount = 0, reachedStep6 = false;
for (let iter = 0; iter < 8; iter++) {
  const state = await page.evaluate(() => {
    const f = document.querySelector('form[data-form="seller-register"]');
    if (!f) return { form: false, url: location.href, main: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 300).replace(/\n/g, " | ") };
    return {
      form: true, url: location.href,
      step: f.querySelector('input[name="step"]')?.value,
      heading: (document.querySelector("#suite-main h1, #suite-main h2")?.textContent ?? ""),
      fields: [...f.querySelectorAll("input, select, textarea")].map((el) => ({
        tag: el.tagName, type: el.type || el.tagName, name: el.name, req: el.required,
        val: el.type === "radio" || el.type === "checkbox" ? el.value : (el.value ?? ""),
        checked: el.checked ?? undefined, disabled: el.disabled,
        label: (el.closest("label")?.textContent ?? "").trim().slice(0, 70),
        opts: el.tagName === "SELECT" ? [...el.options].map((o) => o.value) : undefined,
      })),
      submitLabel: f.querySelector('button[type="submit"], button.solid')?.textContent?.trim(),
    };
  });
  log(`register-step-dump-iter${iter}`, "INFO", JSON.stringify(state).slice(0, 900));
  if (!state.form) { log("register-no-more-form", "INFO", `url=${state.url} main=${state.main}`); break; }
  if (Number(state.step) === 6) { reachedStep6 = true; log("register-reached-step6", "OK", state.url); break; }
  out[`step${state.step}Fields`] = state.fields;
  for (const fld of state.fields) {
    if (fld.disabled || fld.type === "hidden" || fld.type === "file") continue;
    const sel = `form[data-form="seller-register"] [name="${fld.name}"]`;
    try {
      if (fld.tag === "SELECT") {
        const want = VALUES[fld.name];
        if (want && (fld.opts ?? []).includes(want)) await page.selectOption(sel, want);
        else if ((fld.opts ?? []).length > 1) await page.selectOption(sel, { index: 1 });
        else if ((fld.opts ?? []).length === 1) await page.selectOption(sel, { index: 0 });
      } else if (fld.type === "radio") {
        const want = fld.name === "sellerType" ? "Individual" : fld.name === "storeType" ? "Marketplace Store" : fld.name === "brandType" ? "Own brand" : null;
        if (want && fld.val === want) await page.check(`${sel}[value="${want}"]`);
        else if (fld.name === "sellerType" && fld.val === "Individual") await page.check(`${sel}[value="Individual"]`);
      } else if (fld.type === "checkbox") {
        if (/agree|accept|terms|confirm/i.test(fld.label)) await page.check(sel);
      } else {
        const v = VALUES[fld.name];
        if (v !== undefined) await page.fill(sel, v);
        else if (fld.req) await page.fill(sel, "L66B test");
      }
    } catch (e) { log(`register-fill-${fld.name}`, "INFO", `fill failed: ${String(e).split("\n")[0].slice(0, 120)}`); }
  }
  const submitBtn = await page.$('form[data-form="seller-register"] button[type="submit"], form[data-form="seller-register"] button.solid');
  if (!submitBtn) { log("register-no-submit", "FAIL", `step ${state.step} has no submit button`); break; }
  await submitBtn.click();
  await sleep(3500);
  const after = await page.evaluate(() => ({ url: location.href, alert: (document.querySelector('[role="alert"]')?.textContent ?? "").trim().slice(0, 300), main: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 250).replace(/\n/g, " | ") }));
  log(`register-submit-step${state.step}`, "INFO", JSON.stringify(after));
  if (after.url.includes(`step=${state.step}`) && after.alert) log(`register-step${state.step}-blocked`, "FAIL", `still on step ${state.step}: ${after.alert}`);
  if (state.step === lastStep) { stuckCount++; if (stuckCount >= 2) { log("register-stuck", "FAIL", `step ${state.step} submitted ${stuckCount + 1}x without advancing; alert=${after.alert}`); break; } } else { stuckCount = 0; lastStep = state.step; }
  if (!after.url.includes("seller-register")) { log("register-left-wizard", "OK", after.main.slice(0, 200)); break; }
}
out.reachedStep6 = reachedStep6;
if (!reachedStep6) { log("register-did-not-reach-step6", "FAIL", "aborting fresh-seller pass"); await browser.close(); writeFileSync(DIR + "l66b-freshseller.json", JSON.stringify(out, null, 2)); console.log("L66-B freshseller ABORTED before step 6"); process.exit(0); }

// ---- Token + store + KYC status after registration ----
let TOK = await page.evaluate(() => { try { return localStorage.getItem("nook-token"); } catch (e) { return null; } });
if (!TOK) {
  const login = await api("POST", "/auth/login", null, { email: EMAIL, password: PW });
  TOK = login.j.data?.token ?? null;
  log("fresh-login-after-register", TOK ? "OK" : "FAIL", `status=${login.status}`);
}
out.tokenAcquired = !!TOK;
if (TOK) {
  const me = await api("GET", "/seller/me", TOK);
  out.store = { status: me.status, id: me.j.data?.id ?? null, slug: me.j.data?.slug ?? null, name: me.j.data?.name ?? null, body: JSON.stringify(me.j).slice(0, 300) };
  log("fresh-store-created", me.status === 200 ? "OK" : "FAIL", JSON.stringify(out.store).slice(0, 300));
  const kyc0 = await api("GET", "/seller/kyc", TOK);
  out.kycBefore = { status: kyc0.status, kycStatus: kyc0.j.data?.status ?? null, docs: (kyc0.j.data?.documents ?? []).length, missing: kyc0.j.data?.missing_kinds ?? null };
  log("fresh-kyc-before", "INFO", JSON.stringify(out.kycBefore));
}

// ---- Step 6: upload all 5 KYC docs via the real UI file inputs ----
const KINDS = [
  ["nid_front", `${KYC_DIR}/demo-l66b-store-nid_front.png`],
  ["nid_back", `${KYC_DIR}/demo-l66b-store-nid_back.png`],
  ["owner_photo", `${KYC_DIR}/demo-l66b-store-owner_photo.png`],
  ["verification_video", `${KYC_DIR}/demo-l66b-store-verification_video.mp4`],
  ["trade_license", `${KYC_DIR}/demo-l66b-store-trade_license.png`],
];
out.kycUploads = {};
for (const [kind, file] of KINDS) {
  const input = await page.$(`input[type="file"][data-kyc-kind="${kind}"]`);
  if (!input) { out.kycUploads[kind] = { input: false }; log(`kyc-upload-${kind}`, "FAIL", "file input missing on step 6"); continue; }
  await input.setInputFiles(file);
  await sleep(5000);
  const st = await page.evaluate((k) => {
    const row = document.querySelector(`input[data-kyc-kind="${k}"]`)?.closest("[data-kyc-row]");
    return row?.querySelector("[data-kyc-status]")?.textContent?.trim() ?? null;
  }, kind);
  out.kycUploads[kind] = { input: true, statusText: st };
  log(`kyc-upload-${kind}`, /Uploaded/.test(st ?? "") ? "OK" : "INFO", st);
}
await sleep(2000);
if (TOK) {
  const kyc1 = await api("GET", "/seller/kyc", TOK);
  out.kycAfter = { status: kyc1.status, kycStatus: kyc1.j.data?.status ?? null, docs: (kyc1.j.data?.documents ?? []).map((d) => d.kind), missing: kyc1.j.data?.missing_kinds ?? null };
  log("fresh-kyc-after", out.kycAfter.kycStatus === "under_review" ? "OK" : "FAIL", JSON.stringify(out.kycAfter));
}
// Step-6 page text + Verification tab text for "Under review"
out.step6Text = await page.evaluate(() => ({ hasUnderReview: /under review/i.test(document.querySelector("#suite-main")?.innerText ?? ""), snippet: (document.querySelector("#suite-main")?.innerText ?? "").match(/.{0,50}under review.{0,80}/i)?.[0] ?? null }));
await page.goto(`${BASE}/commerce.html?view=seller&tab=verification`, { waitUntil: "domcontentloaded" });
await sleep(4000);
out.verificationTab = await page.evaluate(() => {
  const t = document.querySelector("#suite-main")?.innerText ?? "";
  return { hasUnderReview: /under review/i.test(t), docsRows: document.querySelectorAll("#suite-main table tr").length, snippet: (t.match(/.{0,50}under review.{0,80}/i) || [null])[0] };
});
log("verification-tab-under-review", out.verificationTab.hasUnderReview ? "OK" : "FAIL", JSON.stringify(out.verificationTab));

// ---- Product create with a real image via the UI wizard (draft) ----
const PROD_NAME = "L66B Test Product";
const PROD_IMG = "/tmp/l66b-product.png";
await page.goto(`${BASE}/commerce.html?view=seller&tab=products`, { waitUntil: "domcontentloaded" });
await sleep(4000);
const opened = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /add product|new product/i.test(x.innerText || "")); if (b) { b.click(); return b.innerText.trim(); } return null; });
await sleep(1500);
out.productWizardOpened = opened;
log("product-wizard-open", opened ? "OK" : "FAIL", opened);
let prodId = null;
if (opened) {
  // Fill via DOM (panels are tabbed/hidden — same approach as the L62 audit probe)
  const filled = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]"); if (!d) return { open: false };
    const set = (name, val) => { const el = d.querySelector(`[name="${name}"]`); if (!el) return false; el.value = val; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true; };
    const dept = d.querySelector("select[name='category'], select[name='department']");
    let deptSet = false;
    if (dept && dept.options.length > 1) { dept.value = dept.options[1].value; dept.dispatchEvent(new Event("change", { bubbles: true })); deptSet = dept.value; }
    return { open: true, name: set("name", "L66B Test Product"), price: set("price", "499"), units: set("units", "10"), deptOptions: dept ? dept.options.length : 0, deptSet };
  });
  out.productFilled = filled;
  log("product-filled", filled.name && filled.price ? "OK" : "FAIL", JSON.stringify(filled));
  const fileInput = await page.$("dialog[open] input[type='file'][name='photoFile']");
  if (fileInput) { await fileInput.setInputFiles(PROD_IMG); await sleep(1200); }
  out.productImageAttached = !!fileInput;
  const saved = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /save product/i.test(x.innerText || "")); if (b) { b.click(); return b.innerText.trim(); } return null; });
  await sleep(4000);
  out.productSaved = saved;
  log("product-saved", saved ? "OK" : "FAIL", saved);
  if (TOK) {
    const list = await api("GET", "/seller/products?search=" + encodeURIComponent(PROD_NAME), TOK);
    const items = list.j.items ?? list.j.data ?? [];
    const prod = items.find((p) => p.name === PROD_NAME) ?? items[0];
    prodId = prod?.id ?? null;
    out.productApi = { status: list.status, found: !!prod, id: prodId, price: prod?.price ?? null, statusField: prod?.status ?? null, images: prod?.images ?? null, body: JSON.stringify(prod ?? {}).slice(0, 400) };
    log("product-api-check", prod && (prod.images ?? []).length > 0 ? "OK" : "FAIL", JSON.stringify(out.productApi).slice(0, 400));
  }
}
out.productId = prodId;

// ---- Edit price via the UI ----
if (prodId) {
  await page.goto(`${BASE}/commerce.html?view=seller&tab=products`, { waitUntil: "domcontentloaded" });
  await sleep(4000);
  const editOpened = await page.evaluate((pid) => {
    const rows = [...document.querySelectorAll("#suite-main table tr")];
    const row = rows.find((r) => r.innerText.includes("L66B Test Product"));
    if (!row) return { found: false, rows: rows.length };
    const b = [...row.querySelectorAll("button")].find((x) => /edit/i.test(x.innerText || ""));
    if (!b) return { found: true, btn: false };
    b.click(); return { found: true, btn: true };
  }, prodId);
  await sleep(2500);
  out.editOpened = editOpened;
  const priceSet = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]"); if (!d) return { open: false };
    const el = d.querySelector("[name='price']"); if (!el) return { open: true, priceInput: false };
    el.value = "599"; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true }));
    return { open: true, priceInput: true, value: el.value };
  });
  out.editPriceSet = priceSet;
  const saved2 = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /save product/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
  await sleep(4000);
  out.editSaved = saved2;
  if (TOK) {
    const one = await api("GET", "/seller/products/" + prodId, TOK);
    out.productAfterEdit = { status: one.status, price: one.j.data?.price ?? one.j?.price ?? null };
    log("product-edit-price", out.productAfterEdit.price === 599 ? "OK" : "FAIL", JSON.stringify(out.productAfterEdit));
  }
}

// ---- UI delete ----
if (prodId) {
  await page.goto(`${BASE}/commerce.html?view=seller&tab=products`, { waitUntil: "domcontentloaded" });
  await sleep(4000);
  const delClicked = await page.evaluate(() => {
    const rows = [...document.querySelectorAll("#suite-main table tr")];
    const row = rows.find((r) => r.innerText.includes("L66B Test Product"));
    if (!row) return { found: false };
    const b = [...row.querySelectorAll("button")].find((x) => /delete/i.test(x.innerText || ""));
    if (!b) return { found: true, btn: false };
    b.click(); return { found: true, btn: true };
  });
  await sleep(1500);
  const confirmInfo = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]");
    if (!d) return { modal: false };
    const b = [...d.querySelectorAll("button")].find((x) => /delete|confirm|yes/i.test(x.innerText || ""));
    if (b) { b.click(); return { modal: true, clicked: b.innerText.trim() }; }
    return { modal: true, clicked: null };
  });
  await sleep(3000);
  out.deleteUi = { ...delClicked, ...confirmInfo };
  log("product-ui-delete", delClicked.btn ? "OK" : "FAIL", JSON.stringify(out.deleteUi));
  if (TOK) {
    const gone1 = await api("GET", "/seller/products/" + prodId, TOK);
    const list2 = await api("GET", "/seller/products?search=" + encodeURIComponent(PROD_NAME), TOK);
    const items2 = list2.j.items ?? list2.j.data ?? [];
    out.productGone = { getStatus: gone1.status, stillInSearch: items2.some((p) => p.id === prodId) };
    log("product-gone", gone1.status === 404 && !out.productGone.stillInSearch ? "OK" : "FAIL", JSON.stringify(out.productGone));
  }
}
await ctx.close();
await browser.close();
writeFileSync(DIR + "l66b-freshseller.json", JSON.stringify(out, null, 2));
console.log("L66-B freshseller done.");
console.log("reachedStep6:", reachedStep6, "kycAfter:", JSON.stringify(out.kycAfter), "productId:", prodId, "productGone:", JSON.stringify(out.productGone));
console.log("pageerrors:", out.errors.length, JSON.stringify(out.errors.slice(0, 5)));
