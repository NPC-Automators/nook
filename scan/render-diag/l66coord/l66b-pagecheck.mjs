import { chromium } from "playwright-core";
import fs from "fs";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 66, lane: "l66b-pagecheck", errors: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(({ t }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: STOK });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push(String(e).slice(0, 160)));
await page.goto(B + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
await sleep(3500);
await page.selectOption("#suite-main select[name='status']", "shipped").catch(() => {});
await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /apply filters/i.test(x.innerText || "")); b?.click(); });
await sleep(3000);
out.probe = await page.evaluate(() => {
  const main = document.querySelector("#suite-main");
  const txt = main.innerText;
  const showing = txt.match(/showing[^\n]*/i)?.[0] ?? null;
  const ofTotal = txt.match(/\d+\s*(–|-|of)\s*\d+\s*of\s*\d+/i)?.[0] ?? null;
  const pagBtns = [...main.querySelectorAll("button, a")].filter((el) => /^(prev|next|\d+|‹|›|«|»|load more)$/i.test((el.innerText || "").trim()) || /page/i.test(el.getAttribute("aria-label") || "")).map((el) => ({ tag: el.tagName, txt: (el.innerText || "").trim(), aria: el.getAttribute("aria-label"), disabled: el.disabled }));
  const allBtnLabels = [...main.querySelectorAll("button")].map((b) => (b.innerText || "").trim()).filter((t, i, a) => t && a.indexOf(t) === i && t !== "Manage");
  const rowCount = main.querySelectorAll("table tr").length;
  const hasTarget = txt.includes("NK-20261201-0110");
  return { showing, ofTotal, pagBtns, allBtnLabels, rowCount, hasTarget, tailText: txt.slice(-600) };
});
await ctx.close();
await browser.close();
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l66coord/l66b-pagecheck.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
