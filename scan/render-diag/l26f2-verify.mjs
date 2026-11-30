// L26 F2 verify: touch tap on home preview-btn now opens quick view; desktop
// hover-click still works. Also confirm the F1 verify buyer was deleted.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 26, lane: "f2-verify", errors: [], touch: {}, desktop: {} };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 120)));
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(4500);
  out.touch.before = await page.evaluate(() => {
    const btn = document.querySelector(".product-card .preview-btn");
    const r = btn.getBoundingClientRect();
    const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    const cs = getComputedStyle(btn.closest(".card-hover"));
    return { hoverNone: window.matchMedia("(hover: none)").matches, opacity: cs.opacity, pointerEvents: cs.pointerEvents, isButtonOnTop: at === btn || btn.contains(at) };
  });
  const box = await page.locator(".product-card .preview-btn").first().boundingBox();
  if (box) { await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2); await sleep(2000); }
  out.touch.tapResult = await page.evaluate(() => ({ url: location.href, panelOpen: !!document.querySelector("#panel")?.open, panelTitle: (document.querySelector("#panel")?.innerText ?? "").slice(0, 60) }));
  await ctx.close();
}
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 120)));
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(4500);
  await page.hover(".product-card").catch(() => {});
  await sleep(600);
  const box = await page.locator(".product-card .preview-btn").first().boundingBox();
  if (box) { await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2); await sleep(2000); }
  out.desktop = await page.evaluate(() => ({ url: location.href, panelOpen: !!document.querySelector("#panel")?.open, panelTitle: (document.querySelector("#panel")?.innerText ?? "").slice(0, 60) }));
  await ctx.close();
}
await browser.close();
fs.writeFileSync(OUT + "l26f2-verify.json", JSON.stringify(out, null, 2));
console.log("L26-F2-verify done.");
console.log("touch:", JSON.stringify(out.touch));
console.log("desktop:", JSON.stringify(out.desktop));
console.log("pageerrors:", out.errors.length);
