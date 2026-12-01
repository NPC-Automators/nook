// L46-A hand-verify 4: click .search-image and check #search-image-panel hidden state + rect (it is a div panel, not a dialog).
import { chromium } from "playwright-core";
import fs from "fs";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox","--disable-dev-shm-usage","--disable-gpu"] });
const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language","en"); localStorage.setItem("nook-bf-modal","1"); } catch(e){} });
const p = await ctx.newPage();
const errs = []; p.on("pageerror", e => errs.push(String(e).slice(0,160)));
await p.goto("http://127.0.0.1:3000/", { waitUntil: "domcontentloaded" });
await sleep(4000);
const panelState = () => p.evaluate(() => {
  const el = document.querySelector("#search-image-panel");
  if (!el) return { exists: false };
  const r = el.getBoundingClientRect();
  return { exists: true, hidden: el.hidden, display: getComputedStyle(el).display,
    rect: {x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)},
    text: (el.innerText||"").slice(0,200) };
});
const before = await panelState();
await p.locator(".search-image").first().click({ timeout: 5000 });
await sleep(1200);
const after = await panelState();
// also click Upload a photo inside the panel and watch for filechooser
let fc = { got: false };
if (!after.hidden) {
  const fcp = p.waitForEvent("filechooser", { timeout: 5000 }).then(f => ({ got: true })).catch(() => ({ got: false }));
  try { await p.locator("[data-image-panel='upload']").first().click({ timeout: 5000 }); } catch (e) { fc = { error: String(e).slice(0,150) }; }
  fc = await fcp;
  await sleep(800);
}
const afterUpload = await panelState();
console.log("BEFORE:", JSON.stringify(before));
console.log("AFTER-CLICK:", JSON.stringify(after));
console.log("UPLOAD-FILECHOOSER:", JSON.stringify(fc));
console.log("AFTER-UPLOAD:", JSON.stringify(afterUpload));
console.log("ERRORS:", JSON.stringify(errs));
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l46a-imgclick3.json", JSON.stringify({ before, after, fc, afterUpload, errs }, null, 2));
await b.close();
