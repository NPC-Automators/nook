// L66-A genuine coupon Delete modal verification. Prior-loop probes used
// { code, percent } which 422s (missing `kind` etc.) so no coupon ever existed
// to delete. The UI's own create body (seller.js WELCOME10) is
// { code, kind, percent, off, min_spend, max_discount, expires_at, scope } —
// use it, then exercise the Delete modal in the real browser: open, dismiss
// (coupon survives), re-open, confirm (coupon gone via API). Demo seller only.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/l66coord/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 66, lane: "l66a-coupondel", errors: [], flow: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
out.flow.demoLogin = demo.status;
const code = "L66A" + String(Math.floor(Math.random() * 900 + 100));
const expiry = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 19) + "Z";
const created = await api("POST", "/seller/coupons", STOK, { code, kind: "percent", percent: 10, off: 0, min_spend: 1000, max_discount: 0, expires_at: expiry, scope: "store" });
out.flow.create = { status: created.status, body: JSON.stringify(created.j).slice(0, 160) };
if (created.status === 201 || created.status === 200) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(({ t }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: STOK });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
  const dialogs = [];
  page.on("dialog", async (d) => { dialogs.push(d.type()); await d.dismiss(); });
  await page.goto(B + "/commerce.html?view=seller&tab=promotions", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const del = await page.evaluate((cd) => {
    const rows = [...document.querySelectorAll("#suite-main table tr")];
    const row = rows.find((r) => r.innerText.includes(cd));
    if (!row) return { found: false };
    const b = [...row.querySelectorAll("button")].find((x) => /delete/i.test(x.innerText || ""));
    if (!b) return { found: true, btn: false };
    b.click(); return { found: true, btn: true };
  }, code);
  await sleep(1500);
  const modal = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]");
    if (!d) return null;
    const x = d.querySelector(".icon-button");
    const xr = x ? x.getBoundingClientRect() : null;
    return { title: (d.querySelector("h2")?.innerText ?? "").trim().slice(0, 80), text: d.innerText.slice(0, 300), closeX: xr ? { w: Math.round(xr.width), h: Math.round(xr.height) } : null, buttons: [...d.querySelectorAll("button")].map((b) => (b.innerText || "").trim().slice(0, 30)) };
  });
  const stillBefore = JSON.stringify((await api("GET", "/seller/coupons", STOK)).j).includes(code);
  const dismissed = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]"); if (!d) return false;
    const b = [...d.querySelectorAll("button")].find((x) => /cancel|close/i.test(x.innerText || "") || x.classList.contains("icon-button"));
    if (b) { b.click(); return b.innerText.trim() || b.className; } return false;
  });
  await sleep(1200);
  const modalClosedAfterDismiss = !(await page.evaluate(() => !!document.querySelector("dialog[open]")));
  const stillAfterDismiss = JSON.stringify((await api("GET", "/seller/coupons", STOK)).j).includes(code);
  const del2 = await page.evaluate((cd) => {
    const rows = [...document.querySelectorAll("#suite-main table tr")];
    const row = rows.find((r) => r.innerText.includes(cd));
    if (!row) return { found: false };
    const b = [...row.querySelectorAll("button")].find((x) => /delete/i.test(x.innerText || ""));
    if (!b) return { found: true, btn: false };
    b.click(); return { found: true, btn: true };
  }, code);
  await sleep(1500);
  const confirmed = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]"); if (!d) return { modal: false };
    const b = [...d.querySelectorAll("button")].find((x) => /delete coupon/i.test(x.innerText || ""));
    if (b) { b.click(); return { modal: true, clicked: b.innerText.trim() }; } return { modal: true, clicked: null };
  });
  await sleep(2000);
  const gone = !JSON.stringify((await api("GET", "/seller/coupons", STOK)).j).includes(code);
  out.flow.deleteModal = { code, ...del, nativeDialogs: dialogs, modal, stillBeforeConfirm: stillBefore, dismissed, modalClosedAfterDismiss, stillAfterDismiss, del2, confirmed, goneAfterConfirm: gone };
  await ctx.close();
}
await browser.close();
fs.writeFileSync(OUT + "l66a-coupondel.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out.flow, null, 2));
console.log("pageerrors:", out.errors.length);
