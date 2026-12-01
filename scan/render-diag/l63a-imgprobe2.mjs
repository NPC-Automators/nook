// L63-A: does .search-image open the native file chooser (expected image-search UX)?
import { chromium } from "playwright-core";
import fs from "fs";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const b = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox","--disable-dev-shm-usage","--disable-gpu"] });
const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language","en"); localStorage.setItem("nook-bf-modal","1"); } catch(e){} });
const p = await ctx.newPage();
const errs = []; p.on("pageerror", (e) => errs.push(String(e).slice(0,120)));
await p.goto("http://127.0.0.1:3000/", { waitUntil: "domcontentloaded" });
await new Promise(r=>setTimeout(r,4000));
const fcPromise = p.waitForEvent("filechooser", { timeout: 8000 }).then(fc => ({ fired: true, accept: fc.element()?.getAttribute?.("accept") ?? null })).catch(() => ({ fired: false }));
await p.locator(".search-image").first().click({ timeout: 5000 });
const fc = await fcPromise;
const after = await p.evaluate(() => ({
  toasts: [...document.querySelectorAll("[class*=toast], [role=status], [role=alert]")].map(e => (e.innerText||"").slice(0,120)),
  uploadText: (document.body.innerText || "").match(/.{0,50}upload.{0,80}/i)?.[0] ?? null
}));
const out = { loop: 63, lane: "l63a-imgprobe2", fileChooser: fc, after, pageErrors: errs };
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l63a-imgprobe2.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
await b.close();
