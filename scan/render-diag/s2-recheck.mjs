// S2 Loop 17 focused re-check: F3 BN note on reload + F2 cart placeholders
// in REAL bn mode. (Prior run's ctx addInitScript forced "en" on every
// navigation, clobbering the bn switch — probe artifact, not a code bug.)
import { chromium } from "playwright-core";
import fs from "node:fs";

const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const LOCAL = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const stamp = Date.now().toString(36);
const EMAIL = `s2-recheck-${stamp}@nook.test`;
const PW = "S2-Recheck-2026!";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { steps: [], pageErrors: [] };
const step = (name, ok, detail) => { out.steps.push({ name, ok, detail: String(detail ?? "").slice(0, 500) }); console.log(`${ok ? "PASS" : "FAIL"} ${name} :: ${String(detail ?? "").slice(0, 300)}`); };

const j = async (path, opts = {}) => {
  const r = await fetch(API + path, { ...opts, headers: { "Content-Type": "application/json", ...(opts.headers ?? {}) } });
  const txt = await r.text();
  let body; try { body = JSON.parse(txt); } catch { body = txt; }
  return { status: r.status, body };
};
const reg = await j("/api/v1/auth/register", { method: "POST", body: JSON.stringify({ email: EMAIL, password: PW, name: "S2 Recheck" }) });
const login = await j("/api/v1/auth/login", { method: "POST", body: JSON.stringify({ email: EMAIL, password: PW }) });
const token = login.body?.token ?? login.body?.data?.token;
const H = { Authorization: "Bearer " + token };
const checkin = await j("/api/v1/coins/check-in", { method: "POST", headers: H, body: JSON.stringify({}) });
const coins = await j("/api/v1/coins", { headers: H });
step("setup buyer holds 20 coins", (coins.body?.balance ?? coins.body?.data?.balance) === 20, `checkin=${checkin.status} balance=${coins.body?.balance ?? coins.body?.data?.balance}`);

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const p = await ctx.newPage();
p.on("pageerror", (e) => out.pageErrors.push(String(e).slice(0, 300)));
// EN first: tick the box
await p.addInitScript((tok) => {
  localStorage.setItem("nook-token", tok);
  localStorage.setItem("nook-market-store-language", "en");
}, token);
await p.goto(LOCAL + "/", { waitUntil: "domcontentloaded" });
await sleep(5000);
await p.evaluate(() => document.querySelector("[data-add]")?.click());
await sleep(3000);
await p.goto(LOCAL + "/commerce.html?view=checkout", { waitUntil: "domcontentloaded" });
await sleep(5000);
await p.click("#use-coins");
await sleep(2000);
const enNote = await p.evaluate(() => document.querySelector("#coins-min-note")?.textContent.trim() ?? "NO NOTE");
step("F3 EN note on tick", enNote === "You need at least 100 coins to use them at checkout — you have 20.", enNote);
// switch to bn for all FURTHER navigations: a second init script runs
// after the first, so bn wins
await p.addInitScript(() => localStorage.setItem("nook-market-store-language", "bn"));
await p.reload({ waitUntil: "domcontentloaded" });
await sleep(5000);
const bnState = await p.evaluate(() => ({
  lang: document.documentElement.lang,
  stored: localStorage.getItem("nook-market-store-language"),
  note: document.querySelector("#coins-min-note")?.textContent.trim() ?? "NO NOTE",
  checked: document.querySelector("#use-coins")?.checked ?? false,
}));
step("F3 page is bn after reload", bnState.lang === "bn" && bnState.stored === "bn", JSON.stringify({ lang: bnState.lang, stored: bnState.stored }));
step("F3 Bangla note on reload with persisted tick", bnState.note === "চেকআউটে কয়েন ব্যবহার করতে কমপক্ষে ১০০ কয়েন লাগবে — আপনার 20টি কয়েন আছে।" && bnState.checked === true, JSON.stringify(bnState));
await p.screenshot({ path: `${DIR}/s2-checkout-coins-bn2.png` });
// cart in bn mode
await p.goto(LOCAL + "/commerce.html?view=cart", { waitUntil: "domcontentloaded" });
await sleep(4000);
const cart = await p.evaluate(() => ({
  lang: document.documentElement.lang,
  ph: [...document.querySelectorAll(".product-no-image")].map((s) => ({ text: s.textContent.trim(), where: s.closest("article")?.className ?? "?" })),
}));
const cartBad = cart.ph.filter((x) => x.text !== "ছবি পাওয়া যায়নি");
step("F2 cart placeholders in Bangla", cart.lang === "bn" && cartBad.length === 0, `lang=${cart.lang} n=${cart.ph.length} bad=${JSON.stringify(cartBad.slice(0, 4))}`);
await p.screenshot({ path: `${DIR}/s2-cart-bn.png` });

const del = await j("/api/v1/auth/account", { method: "DELETE", headers: H, body: JSON.stringify({ password: PW }) });
step("cleanup test buyer deleted", del.status === 200, `status=${del.status}`);
const meAfter = await j("/api/v1/auth/me", { headers: H });
step("cleanup token revoked after delete", meAfter.status === 401, `status=${meAfter.status}`);
fs.writeFileSync(`${DIR}/s2-recheck.json`, JSON.stringify(out, null, 2));
console.log("PAGEERRORS:", JSON.stringify(out.pageErrors));
await browser.close();
const failed = out.steps.filter((s) => !s.ok);
console.log(failed.length === 0 ? "ALL STEPS PASS" : `${failed.length} STEPS FAIL`);
process.exit(failed.length === 0 ? 0 : 1);
