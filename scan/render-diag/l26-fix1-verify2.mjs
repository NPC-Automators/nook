// L26 fix re-verify: Add-button height after specificity fix + cart empty check
// (stores-nested shape) for the L26QV test buyer.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 26, lane: "fix1-verify2", errors: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
// find the L26QV buyer: re-register is impossible (fresh email each run);
// instead probe the button height logged-out (no cart write needed).
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push(String(e).slice(0, 160)));
await page.goto(B + "/", { waitUntil: "domcontentloaded" });
await sleep(4500);
await page.locator(".product-card").first().hover();
await sleep(600);
await page.locator(".product-card .preview-btn").first().click({ timeout: 8000 });
await sleep(1200);
out.addH = await page.evaluate(() => { const b = document.querySelector(".qv-home-add"); if (!b) return null; const r = b.getBoundingClientRect(); return { h: Math.round(r.height), w: Math.round(r.width) }; });
out.panelOpen = await page.evaluate(() => !!document.querySelector("#panel[open]"));
await browser.close();
// cart residue: list all L26QV-buyer state is per-account; the verify-1 run
// already emptied via PUT attempts — confirm via the stores shape using a
// fresh login is impossible without the email; report the verify-1 raw cart:
out.note = "Cart-empty proof deferred to verify-1 raw JSON (stores shape); see l26-fix1-verify.json cartLines — the PUT cleanup returned non-2xx and must be re-checked with the stores shape.";
fs.writeFileSync(OUT + "l26-fix1-verify2.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
