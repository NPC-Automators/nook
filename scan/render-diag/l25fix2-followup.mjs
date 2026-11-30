// L25 F2 follow-up: headline reload persistence (correct namespaced key)
// + confirm the 13h census hits are checkboxes/toggles, not text inputs.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 25, fix: "F2-followup", errors: [] };
const r = await fetch(API + "/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" }) });
const STOK = (await r.json()).data?.token;
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript((t) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, STOK);
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
await page.goto(B + "/commerce.html?view=seller&tab=store-profile", { waitUntil: "domcontentloaded" });
await sleep(3000);
await page.evaluate(() => { const i = document.querySelector('#suite-main input[name="headline"]'); if (i) { i.value = "L25F2 Reload Test"; i.dispatchEvent(new Event("input", { bubbles: true })); } });
await page.evaluate(() => { const b = [...document.querySelectorAll('#suite-main button')].find((x) => /save store profile/i.test(x.innerText || "")); b?.click(); });
await sleep(2500);
out.headlineKey = await page.evaluate(() => { const ex = JSON.parse(localStorage.getItem("nook-market-seller-store") ?? "{}"); return { headlineInStore: ex.headline ?? null }; });
await page.reload({ waitUntil: "domcontentloaded" });
await sleep(3000);
out.headlineAfterReload = await page.evaluate(() => document.querySelector('#suite-main input[name="headline"]')?.value ?? null);
console.log("headline:", JSON.stringify(out));
// restore blank
await page.evaluate(() => { const i = document.querySelector('#suite-main input[name="headline"]'); if (i) { i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); } });
await page.evaluate(() => { const b = [...document.querySelectorAll('#suite-main button')].find((x) => /save store profile/i.test(x.innerText || "")); b?.click(); });
await sleep(2000);
out.headlineRestored = await page.evaluate(() => (JSON.parse(localStorage.getItem("nook-market-seller-store") ?? "{}").headline ?? null));
// 13h inputs: type check
await page.goto(B + "/commerce.html?view=seller&tab=settings", { waitUntil: "domcontentloaded" });
await sleep(3000);
out.settings13h = await page.evaluate(() => [...document.querySelectorAll(".seller-content input")].filter((el) => { const r = el.getBoundingClientRect(); return r.height > 0 && r.height < 44; }).map((el) => ({ name: el.name, type: el.type, h: Math.round(el.getBoundingClientRect().height) })));
await page.goto(B + "/commerce.html?view=seller&tab=store-profile", { waitUntil: "domcontentloaded" });
await sleep(3000);
out.storeProfile13h = await page.evaluate(() => [...document.querySelectorAll(".seller-content form input")].filter((el) => { const r = el.getBoundingClientRect(); return r.height > 0 && r.height < 44; }).map((el) => ({ name: el.name, type: el.type, h: Math.round(el.getBoundingClientRect().height) })));
console.log("13h:", JSON.stringify({ settings: out.settings13h, storeProfile: out.storeProfile13h }));
fs.writeFileSync(OUT + "l25fix2-followup.json", JSON.stringify(out, null, 2));
console.log("F2-FOLLOWUP DONE errors:", JSON.stringify(out.errors));
await browser.close();
