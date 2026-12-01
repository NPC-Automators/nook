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
const r = await p.evaluate(() => {
  const t = document.body.innerText || "";
  const btns = [...document.querySelectorAll("button, a, input")].map(e=>({tag:e.tagName, txt:(e.innerText||e.placeholder||e.title||e.getAttribute("aria-label")||"").trim().slice(0,60)}));
  const hit = (re) => btns.filter(x=>re.test(x.txt)).slice(0,5);
  const cam = document.querySelector(".search-image");
  return {
    hasImageSearchText: /image search/i.test(t),
    hasAiSearchText: /ai search/i.test(t),
    hasCameraBtn: !!document.querySelector("[data-image-search], [aria-label*='image' i], [title*='image search' i], .image-search, [data-do*='image' i]"),
    searchImageClass: !!cam,
    searchImageInfo: cam ? { tag: cam.tagName, aria: cam.getAttribute("aria-label"), title: cam.getAttribute("title"), visible: cam.offsetParent !== null } : null,
    imgBtns: hit(/image/i), aiBtns: hit(/\bAI\b/i),
    searchInputs: [...document.querySelectorAll("input")].map(i=>i.placeholder||i.getAttribute("aria-label")||"").slice(0,6)
  };
});
// click the camera button — "Search by image" must open (dialog/panel)
let open = {};
try {
  const cam = p.locator(".search-image").first();
  await cam.click({ timeout: 5000 });
  await new Promise(r=>setTimeout(r,1500));
  open = await p.evaluate(() => ({ dialogOpen: !!document.querySelector("dialog[open]"), dialogText: (document.querySelector("dialog[open]")?.innerText ?? "").slice(0, 160), bodyHasSearchByImage: /search by image/i.test(document.body.innerText || "") }));
} catch (e) { open = { error: String(e).slice(0, 200) }; }
const out = { loop: 66, lane: "l66a-imgsearch", ...r, open, pageErrors: errs };
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l66coord/l66a-imgsearch.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
await b.close();
