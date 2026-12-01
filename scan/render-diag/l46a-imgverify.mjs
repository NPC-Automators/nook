// L46-A hand-verify: "Search by image" button found on home — locate it, check visibility, click it, record what opens.
import { chromium } from "playwright-core";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox","--disable-dev-shm-usage","--disable-gpu"] });
const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language","en"); localStorage.setItem("nook-bf-modal","1"); } catch(e){} });
const p = await ctx.newPage();
const errs = []; p.on("pageerror", e => errs.push(String(e).slice(0,160)));
await p.goto("http://127.0.0.1:3000/", { waitUntil: "domcontentloaded" });
await sleep(4000);
const info = await p.evaluate(() => {
  const els = [...document.querySelectorAll("button, a")].filter(e => /search by image/i.test(e.innerText||"") || /search by image/i.test(e.getAttribute("aria-label")||"") || /search by image/i.test(e.title||""));
  return els.map(e => {
    const r = e.getBoundingClientRect();
    let anc = []; let n = e.parentElement;
    for (let i=0;i<5 && n;i++){ anc.push(n.tagName+"."+(n.className||"").toString().slice(0,60)); n = n.parentElement; }
    const cs = getComputedStyle(e);
    return { tag: e.tagName, cls: (e.className||"").toString().slice(0,80), txt: (e.innerText||"").trim().slice(0,40),
      visible: e.offsetParent !== null, rect: {x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)},
      display: cs.display, opacity: cs.opacity, ancestors: anc };
  });
});
console.log("BUTTONS:", JSON.stringify(info, null, 2));
// click the first visible one and see what happens
let click = {};
try {
  const btn = p.locator("button:has-text('Search by image')").first();
  await btn.click({ timeout: 5000 });
  await sleep(1500);
  click = await p.evaluate(() => ({
    url: location.href,
    dialogOpen: !!document.querySelector("dialog[open]"),
    dialogText: document.querySelector("dialog[open]")?.innerText?.slice(0,300) ?? null,
    fileInput: !!document.querySelector("input[type=file]"),
    bodyHasUpload: /upload/i.test(document.body.innerText||"")
  }));
} catch (e) { click = { error: String(e).slice(0,200) }; }
console.log("CLICK:", JSON.stringify(click, null, 2));
console.log("ERRORS:", JSON.stringify(errs));
import fs from "fs";
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l46a-imgverify.json", JSON.stringify({ buttons: info, click, errs }, null, 2));
await b.close();
