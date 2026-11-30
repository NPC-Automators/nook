// U2 follow-up: payout-button red check (via Withdraw) + tunnel-error URL inventory.
import { chromium } from "playwright-core";
const API = "http://127.0.0.1:3001";
const WEB = "http://127.0.0.1:3000";
const RED = "rgb(240, 6, 51)";
async function req(method, path, token, body) {
  const res = await fetch(API + path, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text: text.slice(0, 200) };
}
const login = await req("POST", "/api/v1/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const sellerTok = login.json.data.token;
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const failed = [];
page.on("response", (r) => { if (r.status() >= 400) failed.push(`${r.status()} ${r.url().slice(0, 120)}`); });
page.on("requestfailed", (r) => failed.push(`REQFAIL ${r.url().slice(0, 120)} :: ${(r.failure()?.errorText ?? "")}`));
await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.evaluate((t) => localStorage.setItem("nook-token", t), sellerTok);
await page.evaluate(() => localStorage.removeItem("nook-market-seller-api-cache"));
await page.goto(WEB + "/commerce.html?view=seller&tab=finances", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(5000);
const w = await page.evaluate(() => {
  const b = document.querySelector('button[data-do="seller-withdraw"]');
  if (!b) return "Withdraw button not found";
  b.click();
  return "clicked Withdraw";
});
console.log("withdraw:", w);
await page.waitForTimeout(1500);
const bg = await page.evaluate(() => {
  const b = [...document.querySelectorAll("dialog[open] button")].find((x) => x.textContent.trim() === "Request payout");
  if (!b) return "modal button not found; dialog open=" + !!document.querySelector("dialog[open]");
  return { bg: getComputedStyle(b).backgroundColor, cls: b.className, hover: null };
});
console.log("fix7-request-payout-red:", JSON.stringify(bg), bg?.bg === RED ? "PASS" : "CHECK");
await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/u2-after-payout-modal.png" });
await page.keyboard.press("Escape");
// Which URLs fail with tunnel errors? Visit products tab (remote images) + overview.
await page.goto(WEB + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(5000);
await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(5000);
console.log("failed-requests:", JSON.stringify([...new Set(failed)], null, 1));
await browser.close();
