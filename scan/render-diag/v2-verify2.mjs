// V2 Loop 19 — verification gap-fill: read the payout modal's submit text
// from the live DOM (no submit), and list pending withdrawals for residue
// accounting. No mutations except opening/closing the modal.
import { chromium } from "playwright-core";
import fs from "node:fs";

const API = "http://127.0.0.1:3001";
const WEB = "http://127.0.0.1:3000";
const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const OUT = `${DIR}/v2-verify2.json`;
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

// finances shape + pending withdrawals (residue accounting)
const fin = await req("GET", "/api/v1/seller/finances", tok);
ok("finances-shape", JSON.stringify(fin.json).slice(0, 300));
const wds = await req("GET", "/api/v1/seller/finances/withdrawals?per_page=100", tok);
const items = wds.json?.items ?? wds.json?.data ?? [];
ok("withdrawals-summary", { total: items.length, pending: items.filter((w) => w.status === "pending").map((w) => ({ ref: w.reference, amount: w.amount, created: w.created_at })), cancelled100: items.filter((w) => w.status === "cancelled" && Number(w.amount) === 100).map((w) => w.reference) });

// live DOM: open payout modal, read title + submit text, close without submit
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push("PAGEERROR: " + String(e).slice(0, 200)));
page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface") && !m.text().includes("ERR_TUNNEL")) errs.push("CONSOLE: " + m.text().slice(0, 200)); });
await page.goto(`${WEB}/commerce.html?view=seller`, { waitUntil: "domcontentloaded" });
await page.evaluate((t) => localStorage.setItem("nook-token", t), tok);
await page.goto(`${WEB}/commerce.html?view=seller&tab=finances`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
await page.click('button[data-do="seller-withdraw"]');
await page.waitForTimeout(1200);
const modal = await page.evaluate(() => {
  const form = document.querySelector('form[data-form="seller-payout"]');
  if (!form) return null;
  const box = form.closest("dialog, [role='dialog'], .modal, .drawer, div");
  let title = "";
  let el = form.parentElement;
  for (let i = 0; i < 5 && el; i++) { const h = el.querySelector("h1,h2,h3"); if (h) { title = h.innerText.trim(); break; } el = el.parentElement; }
  return {
    title,
    submitText: form.querySelector("button.solid")?.innerText.trim(),
    amountLabel: form.querySelector("label")?.innerText.slice(0, 80),
    tabButtonLabel: document.querySelector('button[data-do="seller-withdraw"]')?.innerText.trim(),
  };
});
ok("payout-modal-live", modal && modal.title === "Request payout" && modal.submitText === "Request payout" ? `PASS title="${modal.title}" submit="${modal.submitText}" tabBtn="${modal.tabButtonLabel}" amountLabel="${modal.amountLabel}"` : JSON.stringify(modal));
await page.screenshot({ path: `${DIR}/v2-after-payout-modal-1280.png` });
await page.keyboard.press("Escape");
await page.waitForTimeout(800);
const modalGone = await page.evaluate(() => !document.querySelector('form[data-form="seller-payout"]'));
ok("payout-modal-closed-no-submit", modalGone ? "PASS" : "modal still present");
// confirm no new withdrawal was created by merely opening/closing
const wds2 = await req("GET", "/api/v1/seller/finances/withdrawals?per_page=100", tok);
const items2 = wds2.json?.items ?? wds2.json?.data ?? [];
ok("no-withdrawal-from-modal-open", items2.length === items.length ? "PASS" : `before=${items.length} after=${items2.length}`);
ok("page-errors", errs.length === 0 ? "PASS (0)" : errs);
await browser.close();
fs.writeFileSync(OUT, JSON.stringify({ results, errs }, null, 2));
console.log("wrote", OUT);
