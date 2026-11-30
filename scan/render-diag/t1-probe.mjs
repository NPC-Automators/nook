// T1 (Loop 17) probe v2: login modal + seller registration alignment.
// Real Chromium, local :3000, 1280x900 + 390x844, EN. Geometry + screenshots.
// NOTE: every page.evaluate function is self-contained (no Node-scope refs).
import { chromium } from "playwright-core";
import fs from "node:fs";

const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const BASE = "http://127.0.0.1:3000";
const API = "/api/v1"; // same-origin via the frontend proxy (absolute :3001 hits CORS in-page)
const results = { pageErrors: [], consoleErrors: [], measures: {}, issues: [] };
const stamp = "t1";

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

async function newCtx(vp) {
  const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => results.pageErrors.push(String(e).split("\n")[0]));
  page.on("console", (m) => { if (m.type() === "error" && !String(m.text()).includes("Image unavailable") && !String(m.text()).includes("ERR_TUNNEL_CONNECTION_FAILED")) results.consoleErrors.push(String(m.text()).slice(0, 200)); });
  return { ctx, page };
}

// --- self-contained in-page helpers (defined inside each evaluate) ---
const measureModal = () => {
  const rr = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
    return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1),
      scrollW: el.scrollWidth, clientW: el.clientWidth, overflowX: el.scrollWidth > el.clientWidth + 1, display: cs.display, fontSize: cs.fontSize,
      text: (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 120) }; };
  const dlg = document.querySelector("dialog[open]");
  if (!dlg) return { dialog: null };
  const form = dlg.querySelector("[data-auth-form]");
  const labels = [...(form?.querySelectorAll("label") || [])].map((l) => ({ labelText: (l.childNodes[0]?.textContent || "").trim().slice(0, 40), label: rr(l), input: l.querySelector("input,select,textarea") ? rr(l.querySelector("input,select,textarea")) : null }));
  const buttons = [...(form?.querySelectorAll("button") || [])].map((b) => ({ text: (b.textContent || "").trim().replace(/\s+/g, " ").slice(0, 100), cls: b.className, box: rr(b) }));
  const notes = [...(form?.querySelectorAll(".panel-note") || [])].map((n) => rr(n));
  const title = dlg.querySelector("#panel-title, #modal-title");
  const closeBtn = dlg.querySelector(".panel-head button, button[aria-label*='lose' i]");
  const err = dlg.querySelector("[data-auth-error]");
  const hr = dlg.querySelector("[data-demo-login] hr");
  return { dialog: rr(dlg), title: title ? { text: title.textContent, box: rr(title) } : null,
    closeBtn: closeBtn ? rr(closeBtn) : null,
    error: err ? { hidden: err.hidden, text: err.textContent.slice(0, 150), box: rr(err) } : null,
    forgotLink: !!dlg.querySelector("[data-auth-forgot], a[href*='forgot' i], a[href*='reset' i]"),
    demoBuyerBtn: !!dlg.querySelector("[data-demo-login-btn*='buyer']"),
    demoWrap: dlg.querySelector("[data-demo-login]") ? rr(dlg.querySelector("[data-demo-login]")) : null,
    demoHr: hr ? rr(hr) : null,
    labels, buttons, notes, vw: innerWidth,
    pageOverflowX: document.documentElement.scrollWidth > innerWidth + 1 };
};

const measureDropdown = () => {
  const rr = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
    return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1),
      scrollW: el.scrollWidth, clientW: el.clientWidth, overflowX: el.scrollWidth > el.clientWidth + 1, display: cs.display,
      text: (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 80) }; };
  const menu = document.querySelector(".account-menu");
  if (!menu) return { menu: null };
  const items = [...menu.querySelectorAll("a, button")].map((a) => ({ text: (a.textContent || "").trim().replace(/\s+/g, " ").slice(0, 60), cls: a.className, box: rr(a) }));
  return { menu: rr(menu), items, overflowRight: menu.getBoundingClientRect().right > innerWidth + 1,
    overflowLeft: menu.getBoundingClientRect().left < -1, vw: innerWidth,
    pageOverflowX: document.documentElement.scrollWidth > innerWidth + 1 };
};

const meRole = () => {
  const t = localStorage.getItem("nook-token");
  if (!t) return Promise.resolve("no-token");
  return fetch("/api/v1/auth/me", { headers: { Authorization: "Bearer " + t } }).then((r) => r.json()).then((j) => j?.data?.user?.role || j?.role || JSON.stringify(j).slice(0, 100)).catch((e) => "err:" + e);
};

const toastText = () => {
  const els = [...document.querySelectorAll("[role='status'], .toast, .notify, [data-toast]")].map((e) => (e.textContent || "").trim()).filter(Boolean);
  return els.slice(0, 3);
};

async function runCombo(vp) {
  const key = `${vp.width}x${vp.height}`;
  const { ctx, page } = await newCtx(vp);
  results.measures[key] = {};
  try {
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(3500);
    await page.click('[data-header="account"]');
    await page.waitForTimeout(800);
    results.measures[key].dropdownLoggedOut = await page.evaluate(measureDropdown);
    await page.screenshot({ path: `${OUT}/${stamp}-dropdown-loggedout-${key}.png` });
    const signin = await page.$('[data-account="sign-in"]');
    if (signin) {
      await signin.click();
      await page.waitForTimeout(1200);
      results.measures[key].modalLogin = await page.evaluate(measureModal);
      const dlg = await page.$("dialog[open]");
      if (dlg) await dlg.screenshot({ path: `${OUT}/${stamp}-modal-login-${key}.png` });
      const title = await page.$("#panel-title");
      if (title) await title.screenshot({ path: `${OUT}/${stamp}-modal-title-${key}.png` });
      await page.click("[data-auth-form] [type='submit']");
      await page.waitForTimeout(600);
      results.measures[key].modalLoginErrorEmpty = await page.evaluate(measureModal);
      if (dlg) await dlg.screenshot({ path: `${OUT}/${stamp}-modal-login-error-${key}.png` });
      await page.fill("[data-auth-form] input[name='email']", "not-an-email");
      await page.fill("[data-auth-form] input[name='password']", "x");
      await page.click("[data-auth-form] [type='submit']");
      await page.waitForTimeout(600);
      results.measures[key].modalLoginErrorBadEmail = (await page.evaluate(measureModal)).error;
      await page.fill("[data-auth-form] input[name='email']", "wrong@nook.test");
      await page.fill("[data-auth-form] input[name='password']", "Wrongpass1!");
      await page.click("[data-auth-form] [type='submit']");
      await page.waitForTimeout(2500);
      results.measures[key].modalLoginErrorWrongCreds = (await page.evaluate(measureModal)).error;
      if (dlg) await dlg.screenshot({ path: `${OUT}/${stamp}-modal-login-wrongcreds-${key}.png` });
      await page.click("[data-auth-form] input[name='email']");
      await page.waitForTimeout(200);
      results.measures[key].modalFocus = await page.evaluate(() => {
        const el = document.activeElement; const cs = getComputedStyle(el);
        return { tag: el.tagName, outline: cs.outline, outlineColor: cs.outlineColor, boxShadow: cs.boxShadow.slice(0, 120), borderColor: cs.borderColor };
      });
      await page.click("[data-auth-switch]");
      await page.waitForTimeout(800);
      results.measures[key].modalRegister = await page.evaluate(measureModal);
      const dlg2 = await page.$("dialog[open]");
      if (dlg2) await dlg2.screenshot({ path: `${OUT}/${stamp}-modal-register-${key}.png` });
      await page.keyboard.press("Escape");
      await page.waitForTimeout(500);
    } else results.issues.push(`${key}: no [data-account="sign-in"] in dropdown`);
    await page.goto(BASE + "/commerce.html?view=account", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(3000);
    results.measures[key].accountLoggedOut = { url: page.url(), dialogOpen: await page.evaluate(() => !!document.querySelector("dialog[open]")), overflowX: await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1) };
    await page.screenshot({ path: `${OUT}/${stamp}-account-loggedout-${key}.png` });
    await page.keyboard.press("Escape"); await page.waitForTimeout(400);
    await page.goto(BASE + "/commerce.html?view=checkout", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(3000);
    results.measures[key].checkoutLoggedOut = { url: page.url(), dialogOpen: await page.evaluate(() => !!document.querySelector("dialog[open]")), overflowX: await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1) };
    await page.screenshot({ path: `${OUT}/${stamp}-checkout-loggedout-${key}.png` });
    await page.keyboard.press("Escape"); await page.waitForTimeout(400);
    await page.goto(BASE + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(3000);
    results.measures[key].sellerLoggedOut = await page.evaluate(() => {
      const rr = (el) => { if (!el) return null; const r = el.getBoundingClientRect();
        return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1),
          text: (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 90) }; };
      const main = document.querySelector("#suite-main") || document.body;
      const btns = [...main.querySelectorAll("button.solid, a.solid")].map((b) => ({ text: (b.textContent || "").trim().replace(/\s+/g, " ").slice(0, 80), cls: b.className, box: rr(b) }));
      const paras = [...main.querySelectorAll("p")].map((p) => rr(p));
      return { btns, paras, overflowX: document.documentElement.scrollWidth > innerWidth + 1, vw: innerWidth };
    });
    await page.screenshot({ path: `${OUT}/${stamp}-seller-loggedout-${key}.png` });
    for (let s = 1; s <= 6; s++) {
      await page.goto(BASE + `/commerce.html?view=seller-register&step=${s}`, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(2500);
      results.measures[key][`regStep${s}`] = await page.evaluate(() => {
        const rr = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
          return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1),
            scrollW: el.scrollWidth, clientW: el.clientWidth, overflowX: el.scrollWidth > el.clientWidth + 1, display: cs.display,
            text: (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 110) }; };
        const form = document.querySelector("[data-form='seller-register']");
        if (!form) return { form: null };
        const labels = [...form.querySelectorAll("label")].map((l) => ({ labelText: (l.childNodes[0]?.textContent || "").trim().slice(0, 40), label: rr(l), input: l.querySelector("input,select,textarea") ? rr(l.querySelector("input,select,textarea")) : null }));
        const buttons = [...form.querySelectorAll("button")].map((b) => ({ text: (b.textContent || "").trim().replace(/\s+/g, " ").slice(0, 60), cls: b.className, box: rr(b) }));
        const fieldsets = [...form.querySelectorAll("fieldset")].map((f) => rr(f));
        const diagram = [...document.querySelectorAll(".seller-steps-diagram li")].map((li) => ({ strong: li.querySelector("strong") ? rr(li.querySelector("strong")) : null, span: li.querySelector("span") ? rr(li.querySelector("span")) : null, li: rr(li) }));
        const pills = [...document.querySelectorAll(".seller-steps span")].map((p) => rr(p));
        const stepSection = document.querySelector(".seller-step");
        const backBtn = [...document.querySelectorAll(".seller-register button.quiet")].map((b) => rr(b));
        const note = document.querySelector(".seller-demo-note");
        return { form: rr(form), labels, buttons, fieldsets, diagram, pills, stepSection: stepSection ? rr(stepSection) : null, backBtn, note: note ? rr(note) : null,
          pageOverflowX: document.documentElement.scrollWidth > innerWidth + 1, docScrollW: document.documentElement.scrollWidth, vw: innerWidth,
          kycRows: [...document.querySelectorAll("[data-kyc-row]")].map((r) => rr(r)),
          h3: [...document.querySelectorAll(".seller-register h3")].map((h) => rr(h)) };
      });
      await page.screenshot({ path: `${OUT}/${stamp}-reg-step${s}-${key}.png` });
    }
  } catch (e) { results.issues.push(`${key}: probe error ${String(e).slice(0, 300)}`); }
  finally { await ctx.close(); }
}

for (const vp of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) await runCombo(vp);

// ---- E2E buyer register via modal UI + carry-over + cleanup (finally) ----
{
  const email = `t1-buyer-${Date.now()}@nook.test`;
  const password = "T1buyer-Test1!";
  const { ctx, page } = await newCtx({ width: 1280, height: 900 });
  try {
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(3000);
    await page.click('[data-header="account"]'); await page.waitForTimeout(600);
    await page.click('[data-account="sign-in"]'); await page.waitForTimeout(1000);
    await page.click("[data-auth-switch]"); await page.waitForTimeout(600);
    await page.fill("[data-auth-form] input[name='name']", "T1 Test Buyer");
    await page.fill("[data-auth-form] input[name='email']", email);
    await page.fill("[data-auth-form] input[name='password']", password);
    await page.fill("[data-auth-form] input[name='phone']", "01712345678");
    await page.click("[data-auth-form] [type='submit']");
    await page.waitForTimeout(3000);
    results.measures.e2eBuyerRegister = { email, role: await page.evaluate(meRole), dialogOpen: await page.evaluate(() => !!document.querySelector("dialog[open]")) };
    await page.goto(BASE + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(3000);
    await page.screenshot({ path: `${OUT}/${stamp}-seller-as-buyer-1280x900.png` });
    const demoBtn = await page.$('[data-do="seller-demo-login"]');
    if (demoBtn) {
      await demoBtn.click();
      await page.waitForTimeout(5000);
      results.measures.e2eBuyerToDemoSeller = { url: page.url(), role: await page.evaluate(meRole) };
      await page.screenshot({ path: `${OUT}/${stamp}-seller-after-demo-login-1280x900.png` });
      await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(3000);
      await page.click('[data-header="account"]'); await page.waitForTimeout(800);
      results.measures.e2eDemoSellerDropdown = await page.evaluate(measureDropdown);
      await page.screenshot({ path: `${OUT}/${stamp}-dropdown-authed-seller-1280x900.png` });
      const so = await page.$(".account-signout");
      if (so) { await so.click(); await page.waitForTimeout(2000); }
      results.measures.e2eSignout = { role: await page.evaluate(meRole), url: page.url() };
    } else results.issues.push("e2e: no seller-demo-login button on seller page as buyer");
  } catch (e) { results.issues.push(`e2e-buyer: ${String(e).slice(0, 300)}`); }
  finally {
    try {
      const del = await page.evaluate(async ({ email, password, API }) => {
        const lr = await fetch(API + "/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
        const lj = await lr.json().catch(() => ({}));
        const tok = lj.token || lj.data?.token;
        if (!tok) return { loginStatus: lr.status, body: JSON.stringify(lj).slice(0, 150) };
        const r = await fetch(API + "/auth/account", { method: "DELETE", headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok }, body: JSON.stringify({ password }) });
        return { loginStatus: lr.status, deleteStatus: r.status, body: (await r.text()).slice(0, 150) };
      }, { email, password, API });
      results.measures.e2eBuyerCleanup = del;
    } catch (e) { results.measures.e2eBuyerCleanup = { error: String(e).slice(0, 200) }; }
    await ctx.close();
  }
}

// ---- E2E seller registration via UI steps 1-5, step 6 layout, cleanup (finally) ----
{
  const email = `t1-seller-${Date.now()}@nook.test`;
  const password = "T1seller-Test1!";
  const { ctx, page } = await newCtx({ width: 1280, height: 900 });
  try {
    await page.goto(BASE + "/commerce.html?view=seller-register&step=1", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(3000);
    await page.fill("[data-form='seller-register'] input[name='name']", "T1 Test Seller");
    await page.fill("[data-form='seller-register'] input[name='email']", email);
    await page.fill("[data-form='seller-register'] input[name='phone']", "01712345678");
    await page.fill("[data-form='seller-register'] input[name='password']", password);
    await page.fill("[data-form='seller-register'] input[name='passwordConfirm']", password);
    await page.click("[data-form='seller-register'] button.solid");
    await page.waitForTimeout(2500);
    results.measures.e2eSellerReg = { email, stepAfter1: page.url() };
    await page.click("[data-form='seller-register'] button.solid");
    await page.waitForTimeout(2500);
    results.measures.e2eSellerReg.stepAfter2 = page.url();
    await page.check("[data-form='seller-register'] input[name='agreed']");
    await page.click("[data-form='seller-register'] button.solid");
    await page.waitForTimeout(2500);
    results.measures.e2eSellerReg.stepAfter3 = page.url();
    await page.fill("[data-form='seller-register'] input[name='storeName']", "T1 Test Store");
    await page.click("[data-form='seller-register'] button.solid");
    await page.waitForTimeout(2500);
    results.measures.e2eSellerReg.stepAfter4 = page.url();
    await page.fill("[data-form='seller-register'] input[name='payoutMobile']", "01712345678");
    await page.screenshot({ path: `${OUT}/${stamp}-seller-reg-e2e-step5-filled-1280x900.png` });
    await page.click("[data-form='seller-register'] button.solid");
    await page.waitForTimeout(4000);
    results.measures.e2eSellerReg.stepAfter5 = { url: page.url(), role: await page.evaluate(meRole), toast: await page.evaluate(toastText) };
    await page.screenshot({ path: `${OUT}/${stamp}-seller-reg-e2e-step6-1280x900.png` });
    results.measures.e2eSellerReg.step6_1280 = await page.evaluate(() => ({ overflowX: document.documentElement.scrollWidth > innerWidth + 1, docScrollW: document.documentElement.scrollWidth, vw: innerWidth }));
    const { ctx: ctx2, page: page2 } = await newCtx({ width: 390, height: 844 });
    try {
      await page2.goto(BASE + "/", { waitUntil: "domcontentloaded" });
      await page2.waitForTimeout(2000);
      await page2.evaluate(async ({ email, password, API }) => {
        const r = await fetch(API + "/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
        const j = await r.json().catch(() => ({}));
        const tok = j.token || j.data?.token;
        if (tok) localStorage.setItem("nook-token", tok);
      }, { email, password, API });
      await page2.goto(BASE + "/commerce.html?view=seller-register&step=6", { waitUntil: "domcontentloaded" });
      await page2.waitForTimeout(3500);
      results.measures.e2eSellerReg.step6_390 = await page2.evaluate(() => ({ overflowX: document.documentElement.scrollWidth > innerWidth + 1, docScrollW: document.documentElement.scrollWidth, vw: innerWidth }));
      await page2.screenshot({ path: `${OUT}/${stamp}-seller-reg-e2e-step6-390x844.png` });
    } finally { await ctx2.close(); }
  } catch (e) { results.issues.push(`e2e-seller: ${String(e).slice(0, 300)}`); }
  finally {
    try {
      const del = await page.evaluate(async ({ email, password, API }) => {
        const lr = await fetch(API + "/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
        const lj = await lr.json().catch(() => ({}));
        const tok = lj.token || lj.data?.token;
        if (!tok) return { loginStatus: lr.status, body: JSON.stringify(lj).slice(0, 150) };
        const r = await fetch(API + "/auth/account", { method: "DELETE", headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok }, body: JSON.stringify({ password }) });
        return { loginStatus: lr.status, deleteStatus: r.status, body: (await r.text()).slice(0, 150) };
      }, { email, password, API });
      results.measures.e2eSellerReg = { ...(results.measures.e2eSellerReg || {}), cleanup: del };
    } catch (e) { results.measures.e2eSellerReg = { ...(results.measures.e2eSellerReg || {}), cleanup: { error: String(e).slice(0, 200) } }; }
    await ctx.close();
  }
}

fs.writeFileSync(`${OUT}/${stamp}-probe.json`, JSON.stringify(results, null, 1));
console.log("DONE. pageErrors:", results.pageErrors.length, "consoleErrors:", results.consoleErrors.length, "issues:", results.issues.length);
console.log("pageErrors:", JSON.stringify(results.pageErrors));
console.log("consoleErrors:", JSON.stringify(results.consoleErrors.slice(0, 8)));
console.log("issues:", JSON.stringify(results.issues));
await browser.close();
