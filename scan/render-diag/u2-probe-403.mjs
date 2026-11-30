// U2 — probe buyer 403 paths: (a) register step 6 as buyer, (b) stale seller-role cache as buyer.
import { chromium } from "playwright-core";
const API = "http://127.0.0.1:3001";
const WEB = "http://127.0.0.1:3000";
async function req(method, path, token, body) {
  const res = await fetch(API + path, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text: text.slice(0, 200) };
}
const stamp = Date.now().toString(36);
const buyerEmail = `u2-buyer2-${stamp}@nook.test`;
const PW = "U2-Probe-2026!";
const reg = await req("POST", "/api/v1/auth/register", null, { email: buyerEmail, password: PW, name: "U2 Buyer2" });
const buyerTok = reg.json.data.token;
console.log("buyer", buyerEmail, reg.status);

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

// (a) buyer at register step 6
let ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
let page = await ctx.newPage();
let failed = []; let cerrs = [];
page.on("response", (r) => { if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`); });
page.on("console", (m) => { if (m.type() === "error") cerrs.push(m.text().slice(0, 200)); });
await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.evaluate((t) => localStorage.setItem("nook-token", t), buyerTok);
await page.evaluate(() => { localStorage.removeItem("nook-market-seller-api-cache"); localStorage.removeItem("seller-register-draft"); });
await page.goto(WEB + "/commerce.html?view=seller-register&step=6", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6000);
console.log("STEP6 failed-requests:", JSON.stringify(failed, null, 1));
console.log("STEP6 console-errors:", JSON.stringify(cerrs, null, 1));
await ctx.close();

// (b) buyer with stale cached seller role
ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
page = await ctx.newPage();
failed = []; cerrs = [];
page.on("response", (r) => { if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`); });
page.on("console", (m) => { if (m.type() === "error") cerrs.push(m.text().slice(0, 200)); });
await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.evaluate((t) => {
  localStorage.setItem("nook-token", t);
  // stale cache: previous session was a seller
  localStorage.setItem("nook-market-seller-api-cache", JSON.stringify({ me: { id: "x", email: "demo-seller@nook.demo", name: "Demo", role: "seller" } }));
}, buyerTok);
await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6000);
console.log("STALE-ROLE failed-requests:", JSON.stringify(failed, null, 1));
console.log("STALE-ROLE console-errors:", JSON.stringify(cerrs, null, 1));
await ctx.close();
await browser.close();
const del = await req("DELETE", "/api/v1/auth/account", buyerTok, { password: PW });
console.log("cleanup delete:", del.status);
