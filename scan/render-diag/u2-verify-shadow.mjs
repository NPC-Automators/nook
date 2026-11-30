// U2: re-verify fix 6 shadow after position fix — screenshot + pixel sample.
import { chromium } from "playwright-core";
import fs from "node:fs";
const API = "http://127.0.0.1:3001";
const WEB = "http://127.0.0.1:3000";
async function req(method, path, token, body) {
  const res = await fetch(API + path, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text: text.slice(0, 200) };
}
const login = await req("POST", "/api/v1/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const sellerTok = login.json.data.token;
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.evaluate((t) => localStorage.setItem("nook-token", t), sellerTok);
await page.evaluate(() => localStorage.removeItem("nook-market-seller-api-cache"));
await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(5000);
const info = await page.evaluate(() => {
  const sec = [...document.querySelectorAll("section")].find((s) => s.querySelector("h2")?.textContent?.trim() === "Recent orders");
  const w = sec?.querySelector(".table-wrap");
  const cs = getComputedStyle(w);
  sec.scrollIntoView({ block: "start" });
  return { scrollW: w.scrollWidth, clientW: w.clientWidth, bgPos: cs.backgroundPosition, bgAttach: cs.backgroundAttachment };
});
console.log("table-wrap:", JSON.stringify(info));
// Pixel-sample the screenshot: right-edge band should be darker than mid-table.
await page.waitForTimeout(500);
const buf = await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/u2-after-recent-orders-390.png" });
await browser.close();
console.log("saved u2-after-recent-orders-390.png");
