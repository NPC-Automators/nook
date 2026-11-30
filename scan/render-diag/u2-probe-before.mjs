// U2 Loop 18 — BEFORE probe: buyer visit console/403 inventory + 390px sidebar baseline.
// Usage: node scan/render-diag/u2-probe-before.mjs
import { chromium } from "playwright-core";
import fs from "node:fs";

const API = "http://127.0.0.1:3001";
const WEB = "http://127.0.0.1:3000";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/u2-probe-before.json";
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

const stamp = Date.now().toString(36);
const buyerEmail = `u2-buyer-${stamp}@nook.test`;
const BUYER_PW = "U2-Probe-2026!";
const reg = await req("POST", "/api/v1/auth/register", null, { email: buyerEmail, password: BUYER_PW, name: "U2 Buyer" });
if (reg.status !== 201 && reg.status !== 200) throw new Error("buyer register failed: " + reg.text);
const buyerTok = reg.json.data.token;
ok("buyer-register", buyerEmail);

const sellerLogin = await req("POST", "/api/v1/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
if (sellerLogin.status !== 200) throw new Error("seller login failed: " + sellerLogin.text);
const sellerTok = sellerLogin.json.data.token;
ok("seller-login", true);

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

// --- A. Buyer visit to Seller Center: capture console errors + failed responses ---
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const failedReqs = [];
const consoleErrs = [];
page.on("response", (r) => { if (r.status() >= 400) failedReqs.push(`${r.status()} ${r.url()}`); });
page.on("console", (m) => { if (m.type() === "error") consoleErrs.push(m.text().slice(0, 300)); });
page.on("pageerror", (e) => consoleErrs.push("PAGEERROR: " + String(e).slice(0, 300)));
await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.evaluate((t) => localStorage.setItem("nook-token", t), buyerTok);
await page.evaluate(() => { localStorage.removeItem("nook-market-seller-api-cache"); localStorage.removeItem("seller-register-draft"); });
await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6000);
ok("buyer-visit-failed-requests", failedReqs);
ok("buyer-visit-console-errors", consoleErrs);
const buyerText = await page.evaluate(() => document.querySelector("#suite-main")?.innerText ?? "");
ok("buyer-visit-shows-buyer-landing", buyerText.includes("signed in as a buyer"));
await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/u2-before-buyer-seller-1280.png" });

// Buyer visit at 390px too
await page.setViewportSize({ width: 390, height: 844 });
await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
ok("buyer-visit-390-failed-requests", failedReqs);
ok("buyer-visit-390-console-errors", consoleErrs);
await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/u2-before-buyer-seller-390.png" });
await ctx.close();

// --- B. Demo seller: 390px sidebar baseline + elementFromPoint on Products link ---
const ctx2 = await browser.newContext({ viewport: { width: 390, height: 844 } });
const p2 = await ctx2.newPage();
const errs2 = [];
p2.on("pageerror", (e) => errs2.push("PAGEERROR: " + String(e).slice(0, 200)));
p2.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface")) errs2.push("CONSOLE: " + m.text().slice(0, 200)); });
await p2.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await p2.evaluate((t) => localStorage.setItem("nook-token", t), sellerTok);
await p2.evaluate(() => localStorage.removeItem("nook-market-seller-api-cache"));
await p2.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await p2.waitForTimeout(6000);
await p2.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/u2-before-sidebar-390.png" });
const sidebarProbe = await p2.evaluate(() => {
  const links = [...document.querySelectorAll(".seller-sidebar nav a")].map((a) => {
    const r = a.getBoundingClientRect();
    const el = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return { text: a.textContent.trim(), href: a.getAttribute("href"), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), hit: el === a || a.contains(el) ? "self" : (el?.tagName + "." + (el?.className ?? "") + " :: " + (el?.textContent ?? "").trim().slice(0, 40)) };
  });
  const sb = document.querySelector(".seller-sidebar")?.getBoundingClientRect();
  return { sidebarBox: sb ? { x: Math.round(sb.x), y: Math.round(sb.y), w: Math.round(sb.width), h: Math.round(sb.height) } : null, links };
});
ok("sidebar-390-before", sidebarProbe);
ok("seller-page-errors", errs2);
await browser.close();

// Cleanup: delete probe buyer via API (account delete).
const del = await req("DELETE", "/api/v1/auth/account", buyerTok);
ok("buyer-cleanup-delete", del.status);
fs.writeFileSync(OUT, JSON.stringify(results, null, 2));
console.log("wrote", OUT);
