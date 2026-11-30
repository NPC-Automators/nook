// L24-F1 follow-up: does the affiliate confirm survive, or does a later repaint restore the form?
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const EMAIL = "l24fix1-aff3@nook.test";
const PW = "L24f1Test!99";
const out = {};
async function api(path, { method = "GET", token, body } = {}) {
  const r = await fetch(B + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 200) }; }
  return { status: r.status, j };
}
const reg = await api("/api/v1/auth/register", { method: "POST", body: { name: "L24F1 Aff3", email: EMAIL, password: PW, phone: "01700000003" } });
const token = reg.j?.token || reg.j?.data?.token;
console.log("register:", reg.status, "token:", !!token);
const browser = await chromium.launch({ executablePath: "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell", args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript((t) => { localStorage.setItem("nook-bf-modal", "1"); localStorage.setItem("nook-token", t); }, token);
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 160)));
await page.goto(B + "/commerce.html?view=affiliate", { waitUntil: "domcontentloaded" });
await page.waitForSelector('form[data-pkf-form="affiliate"] input[name="name"]', { timeout: 15000 });
await page.fill('input[name="name"]', "L24F1 Tester3");
await page.fill('input[name="email"]', "l24f1-aff3@nook.test");
await page.click('form[data-pkf-form="affiliate"] button[type="submit"]');
for (const wait of [500, 2000, 5000, 10000]) {
  await page.waitForTimeout(wait === 500 ? 500 : wait - [500, 2000, 5000][[500, 2000, 5000, 10000].indexOf(wait) - 1]);
  const s = await page.evaluate(() => ({
    hasConfirm: !!document.querySelector(".pkf-confirm"),
    confirmText: (document.querySelector(".pkf-confirm")?.innerText || "").slice(0, 80),
    hasForm: !!document.querySelector('form[data-pkf-form="affiliate"]'),
    hasEnrolled: (document.querySelector("#suite-main")?.innerText || "").includes("Your affiliate signup"),
    formName: document.querySelector('form[data-pkf-form="affiliate"] input[name="name"]')?.value ?? null,
  }));
  console.log(`t+${wait}ms:`, JSON.stringify(s));
  out[`t${wait}`] = s;
  if (wait === 2000) await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/l24fix1-affiliate-confirm-1280.png" });
}
out.pageErrors = errs;
await ctx.close();
await browser.close();
const del = await api("/api/v1/auth/account", { method: "DELETE", token, body: { password: PW } });
console.log("cleanup delete:", del.status, JSON.stringify(del.j).slice(0, 120));
out.cleanup = { status: del.status };
const re = await api("/api/v1/auth/me", { token });
console.log("relogin after delete (expect 401):", re.status);
out.cleanupRelogin = { status: re.status };
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l24fix1-affiliate-confirm.json", JSON.stringify(out, null, 2));
