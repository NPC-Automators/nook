import { chromium } from "playwright-core";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const b = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox","--disable-dev-shm-usage","--disable-gpu"] });
const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language","en"); localStorage.setItem("nook-bf-modal","1"); } catch(e){} });
const p = await ctx.newPage();
await p.goto("http://127.0.0.1:3000/", { waitUntil: "domcontentloaded" });
await new Promise(r=>setTimeout(r,4000));
const r = await p.evaluate(() => {
  const t = document.body.innerText || "";
  const btns = [...document.querySelectorAll("button, a, input")].map(e=>({tag:e.tagName, txt:(e.innerText||e.placeholder||e.title||e.getAttribute("aria-label")||"").trim().slice(0,60)}));
  const hit = (re) => btns.filter(x=>re.test(x.txt)).slice(0,5);
  return {
    hasImageSearchText: /image search/i.test(t),
    hasAiSearchText: /ai search/i.test(t),
    hasCameraBtn: !!document.querySelector("[data-image-search], [aria-label*='image' i], [title*='image search' i], .image-search, [data-do*='image' i]"),
    imgBtns: hit(/image/i), aiBtns: hit(/\bAI\b/i),
    searchInputs: [...document.querySelectorAll("input")].map(i=>i.placeholder||i.getAttribute("aria-label")||"").slice(0,6)
  };
});
console.log(JSON.stringify(r,null,2));
await b.close();
