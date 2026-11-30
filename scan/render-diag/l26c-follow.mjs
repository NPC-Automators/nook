// L26-C follow-up: L26-C run-1 used wrong URLs for coins/coupons/notifications
// (top-level ?view=... on commerce.html) and dropshipping (no such view).
// Real routes: account tabs ?view=account&tab=coins|coupons|notifications,
// Coupon Center /?view=coupons#catalogue, wholesale services section.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 26, lane: "C-follow", errors: [], routes: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
// temp buyer for account tabs (deleted via real API at the end)
const email = `l26c-buyer-${Date.now()}@nook.test`;
const reg = await api("POST", "/auth/register", null, { email, password: "L26c-Buyer-2026!", name: "L26C Buyer" });
const TOK = reg.j.data?.token;
out.register = reg.status;
async function ctxWith(w = 1280, lang = "en", token = null) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(({ t, l }) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: token, l: lang });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 120)));
  return { ctx, page };
}
if (TOK) {
  const { ctx, page } = await ctxWith(1280, "en", TOK);
  for (const tab of ["coins", "coupons", "notifications", "saved", "profile"]) {
    await page.goto(B + `/commerce.html?view=account&tab=${tab}`, { waitUntil: "domcontentloaded" });
    await sleep(3000);
    out.routes["account-" + tab] = await page.evaluate(() => ({ len: (document.querySelector("#suite-main")?.innerText ?? "").length, snippet: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 160), notFound: (document.querySelector("#suite-main")?.innerText ?? "").includes("Page not found") }));
  }
  await ctx.close();
  // Coupon Center on the market home (logged out is fine)
  const { ctx: ctx2, page: p2 } = await ctxWith(1280, "en");
  await p2.goto(B + "/?view=coupons#catalogue", { waitUntil: "domcontentloaded" });
  await sleep(4000);
  out.routes.couponCenter = await p2.evaluate(() => ({ len: (document.querySelector("#market-main")?.innerText ?? "").length, snippet: (document.querySelector("#market-main")?.innerText ?? "").slice(0, 160), cards: document.querySelectorAll(".product-card, .coupon-card").length, notFound: (document.querySelector("#market-main")?.innerText ?? "").includes("Page not found") }));
  // wholesale services / dropshipping section
  await p2.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.routes.wholesaleServices = await p2.evaluate(() => { const t = document.querySelector("#suite-main")?.innerText ?? ""; return { len: t.length, hasDropshipping: /dropshipping/i.test(t), hasServices: /services/i.test(t), snippet: t.slice(0, 200) }; });
  await ctx2.close();
  const del = await api("DELETE", "/auth/account", TOK, {});
  const relogin = await api("POST", "/auth/login", null, { email, password: "L26c-Buyer-2026!" });
  out.cleanup = { deleteStatus: del.status, reloginStatus: relogin.status };
} else out.routes.error = "register failed: " + JSON.stringify(reg.j).slice(0, 200);
await browser.close();
fs.writeFileSync(OUT + "l26c-follow.json", JSON.stringify(out, null, 2));
console.log("L26-C-follow done.");
console.log(JSON.stringify(out, null, 2).slice(0, 2500));
console.log("pageerrors:", out.errors.length);
