// L26 F2 diag: what covers the home preview-btn on touch @390? Is the handler
// itself fine (dispatched click) vs hit-testing (real tap)?
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 26, lane: "f2-diag", errors: [], cover: {}, dispatch: {} };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 120)));
await page.goto(B + "/", { waitUntil: "domcontentloaded" });
await sleep(4500);
out.cover = await page.evaluate(() => {
  const btn = document.querySelector(".product-card .preview-btn");
  const r = btn.getBoundingClientRect();
  const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
  const at = document.elementFromPoint(cx, cy);
  const describe = (el) => el ? { tag: el.tagName, cls: String(el.className).slice(0, 80), id: el.id || null, rect: (() => { const q = el.getBoundingClientRect(); return { x: Math.round(q.x), y: Math.round(q.y), w: Math.round(q.width), h: Math.round(q.height) }; })(), z: getComputedStyle(el).zIndex, pos: getComputedStyle(el).position } : null;
  return {
    viewport: { w: window.innerWidth, h: window.innerHeight, scrollY: Math.round(window.scrollY) },
    btnRect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
    inViewport: r.y >= 0 && r.y + r.height <= window.innerHeight,
    atPoint: describe(at),
    btnZ: getComputedStyle(btn).zIndex, btnPos: getComputedStyle(btn).position,
    hoverZ: getComputedStyle(btn.closest(".card-hover")).zIndex,
    cardIndex: [...document.querySelectorAll(".product-card")].indexOf(btn.closest(".product-card")),
  };
});
// scroll button into view, then tap via touchscreen at its center
await page.evaluate(() => { document.querySelector(".product-card .preview-btn")?.scrollIntoView({ block: "center" }); });
await sleep(800);
out.cover.afterScroll = await page.evaluate(() => {
  const btn = document.querySelector(".product-card .preview-btn");
  const r = btn.getBoundingClientRect();
  const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  return { btnRect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }, atPoint: at ? `${at.tagName}.${String(at.className).slice(0, 60)}` : null, isButtonOnTop: at === btn || btn.contains(at) };
});
const box = await page.locator(".product-card .preview-btn").first().boundingBox();
if (box) { await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2); await sleep(2000); }
out.dispatch.tapAfterScroll = await page.evaluate(() => ({ url: location.href, panelOpen: !!document.querySelector("#panel")?.open, panelTitle: (document.querySelector("#panel")?.innerText ?? "").slice(0, 60) }));
// dispatched click (isolates handler from hit-testing)
if (!out.dispatch.tapAfterScroll.panelOpen) {
  await page.evaluate(() => { document.querySelector(".product-card .preview-btn")?.click(); });
  await sleep(2000);
  out.dispatch.dispatchedClick = await page.evaluate(() => ({ url: location.href, panelOpen: !!document.querySelector("#panel")?.open, panelTitle: (document.querySelector("#panel")?.innerText ?? "").slice(0, 60) }));
}
await ctx.close();
await browser.close();
fs.writeFileSync(OUT + "l26f2-diag.json", JSON.stringify(out, null, 2));
console.log("L26-F2-diag done.");
console.log("cover:", JSON.stringify(out.cover, null, 1).slice(0, 1500));
console.log("dispatch:", JSON.stringify(out.dispatch));
console.log("pageerrors:", out.errors.length);
