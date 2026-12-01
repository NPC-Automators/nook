// L28 touch re-verify: @390 touch context, tap a home "See preview" button ->
// quick-view panel must open (Loop 26 F2 hover:none rule), URL unchanged.
// Real Chromium headless_shell-1148, local :3000. No edits, no push.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 28, lane: "touch-verify", errors: [], touch: {} };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push(String(e).slice(0, 160)));
await page.goto(B + "/", { waitUntil: "domcontentloaded" });
await sleep(4500);
const probe = await page.evaluate(() => {
  const b = document.querySelector(".product-card .preview-btn");
  if (!b) return { found: false };
  const cs = getComputedStyle(b);
  const card = b.closest(".product-card");
  const hover = card?.querySelector(".card-hover");
  const hcs = hover ? getComputedStyle(hover) : null;
  return { found: true, hoverNone: matchMedia("(hover: none)").matches, btnOpacity: cs.opacity, btnPointerEvents: cs.pointerEvents, hoverOpacity: hcs?.opacity, hoverPointerEvents: hcs?.pointerEvents, rect: (() => { const r = b.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })() };
});
out.touch.computed = probe;
const btn = page.locator(".product-card .preview-btn").first();
await btn.scrollIntoViewIfNeeded();
await sleep(500);
const before = await page.evaluate(() => location.href);
await btn.tap({ timeout: 8000 });
await sleep(1500);
out.touch.afterTap = await page.evaluate(() => ({ url: location.href, dialogOpen: !!document.querySelector("dialog[open], .quick-view-panel, [class*='quick-view']"), bodyHasQuick: (document.body.innerText || "").includes("Quick view") }));
out.touch.urlUnchanged = out.touch.afterTap.url === before;
await browser.close();
fs.writeFileSync(OUT + "l28-touch-verify.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
