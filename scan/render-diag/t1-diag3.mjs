// T1: computed-style check for the account dropdown buttons + auth form submit.
import { chromium } from "playwright-core";
const BASE = "http://127.0.0.1:3000";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3000);
await page.click('[data-header="account"]');
await page.waitForTimeout(800);
const dd = await page.evaluate(() => {
  const cs = (el) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect();
    return { cls: el.className, tag: el.tagName, x: +r.x.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1),
      width: s.width, marginLeft: s.marginLeft, marginRight: s.marginRight, paddingLeft: s.paddingLeft, paddingRight: s.paddingRight,
      boxSizing: s.boxSizing, display: s.display }; };
  const menu = document.querySelector(".account-menu");
  const auth = document.querySelector(".account-auth");
  return { menu: cs(menu), authWrap: auth ? cs(auth) : null,
    signin: cs(document.querySelector(".account-signin")),
    register: cs(document.querySelector(".account-register")),
    favStores: cs(document.querySelector(".account-menu a.account-authed-only")),
    favDisplay: getComputedStyle(document.querySelector(".account-menu a.account-authed-only")).display,
    signoutDisplay: getComputedStyle(document.querySelector(".account-signout")).display };
});
console.log(JSON.stringify(dd, null, 1));
// Modal submit computed style + the .solid rules that apply at 1280 vs 390
await page.click('[data-account="sign-in"]');
await page.waitForTimeout(1000);
const modal = await page.evaluate(() => {
  const cs = (el) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect();
    return { cls: el.className, x: +r.x.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1),
      width: s.width, display: s.display, marginTop: s.marginTop }; };
  const form = document.querySelector("[data-auth-form]");
  return { submit: cs(form.querySelector("[type='submit']")),
    demoBtn: cs(form.querySelector("[data-demo-login-btn]")),
    switchBtn: cs(form.querySelector("[data-auth-switch]")),
    switchNote: cs(form.querySelector(".panel-note:last-of-type")),
    textButtonDisplay: getComputedStyle(form.querySelector("[data-auth-switch]")).display,
    noteDisplay: getComputedStyle(form.querySelector(".panel-note:last-of-type")).display,
    formWidth: form.getBoundingClientRect().width };
});
console.log(JSON.stringify(modal, null, 1));
await browser.close();
