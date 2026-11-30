// V2 Loop 19 — diagnostic: why does the Inventory search form submit not
// apply q? Enumerate live forms, test precise Apply click, Enter key, and
// direct ?q= navigation. No data mutations.
import { chromium } from "playwright-core";
import fs from "node:fs";

const API = "http://127.0.0.1:3001";
const WEB = "http://127.0.0.1:3000";
const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const OUT = `${DIR}/v2-inventory-diag.json`;
const results = {};
const ok = (k, v) => { results[k] = v; console.log(`${v === true || (typeof v === "string" && v.startsWith("PASS")) ? "PASS" : "CHECK"} ${k}: ${JSON.stringify(v)}`); };

async function req(method, path, token, body) {
  const res = await fetch(API + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, text: text.slice(0, 300) };
}

const login = await req("POST", "/api/v1/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const tok = login.json.data.token;

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push("PAGEERROR: " + String(e).slice(0, 200)));
page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface") && !m.text().includes("ERR_TUNNEL")) errs.push("CONSOLE: " + m.text().slice(0, 200)); });
await page.goto(`${WEB}/commerce.html?view=seller`, { waitUntil: "domcontentloaded" });
await page.evaluate((t) => localStorage.setItem("nook-token", t), tok);
await page.evaluate(() => localStorage.removeItem("nook-market-seller-api-cache"));

async function invState() {
  return await page.evaluate(() => {
    const main = document.querySelector("#suite-main") ?? document.body;
    const rows = [...main.querySelectorAll("table tbody tr")];
    return {
      url: location.href,
      rowCount: rows.length,
      adjustCount: [...main.querySelectorAll('button[data-do="seller-stock"]')].length,
      hasClip: main.innerText.includes("Gold Metal Hair Claw Clip"),
      firstNames: rows.slice(0, 3).map((r) => r.innerText.split("\n")[0].trim()),
      qValue: document.querySelector('form.seller-filters:not(.seller-search) input[name="q"]')?.value ?? null,
    };
  });
}

// 1. enumerate forms on the inventory tab
await page.goto(`${WEB}/commerce.html?view=seller&tab=inventory`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
const forms = await page.evaluate(() => [...document.querySelectorAll("form")].map((f) => ({
  cls: f.className, action: f.getAttribute("action"), role: f.getAttribute("role"),
  inputs: [...f.querySelectorAll("input,select")].map((i) => `${i.tagName.toLowerCase()}[name=${i.name}]${i.required ? ":required" : ""}`),
  submitBtns: [...f.querySelectorAll('button[type="submit"],input[type="submit"]')].map((b) => (b.innerText ?? b.value ?? "").trim()),
})));
ok("forms-on-inventory-tab", forms);
const looseCount = await page.evaluate(() => document.querySelectorAll('form.seller-filters button[type="submit"]').length);
ok("loose-selector-submit-count", looseCount);

// 2. precise Apply click on the inventory form
await page.fill('form.seller-filters:not(.seller-search) input[name="q"]', "Gold Metal Hair Claw Clip");
await page.click('form.seller-filters:not(.seller-search) button[type="submit"]');
await page.waitForTimeout(2500);
let s = await invState();
ok("precise-apply-click", s);
await page.screenshot({ path: `${DIR}/v2-diag-apply-click-1280.png` });

// 3. Enter key inside the q input (fresh load first)
await page.goto(`${WEB}/commerce.html?view=seller&tab=inventory`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3500);
await page.fill('form.seller-filters:not(.seller-search) input[name="q"]', "Gold Metal Hair Claw Clip");
await page.press('form.seller-filters:not(.seller-search) input[name="q"]', "Enter");
await page.waitForTimeout(2500);
s = await invState();
ok("enter-key-submit", s);

// 4. direct navigation with ?q= in the URL
await page.goto(`${WEB}/commerce.html?view=seller&tab=inventory&q=Gold%20Metal%20Hair%20Claw%20Clip`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
s = await invState();
ok("direct-url-q", s);
await page.screenshot({ path: `${DIR}/v2-diag-direct-url-1280.png` });

ok("page-errors", errs.length === 0 ? "PASS (0)" : errs);
await browser.close();
fs.writeFileSync(OUT, JSON.stringify({ results, errs }, null, 2));
console.log("wrote", OUT);
