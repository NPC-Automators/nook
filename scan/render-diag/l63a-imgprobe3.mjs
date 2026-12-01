// L63-A: locate the "Upload a photo" UI revealed by .search-image click.
import { chromium } from "playwright-core";
import fs from "fs";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const b = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox","--disable-dev-shm-usage","--disable-gpu"] });
const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language","en"); localStorage.setItem("nook-bf-modal","1"); } catch(e){} });
const p = await ctx.newPage();
await p.goto("http://127.0.0.1:3000/", { waitUntil: "domcontentloaded" });
await new Promise(r=>setTimeout(r,4000));
await p.locator(".search-image").first().click({ timeout: 5000 });
await new Promise(r=>setTimeout(r,2000));
const info = await p.evaluate(() => {
  const els = [...document.querySelectorAll("body *")].filter(e => e.children.length === 0 && /upload a photo/i.test(e.textContent || ""));
  return els.map(e => {
    const r = e.getBoundingClientRect();
    let anc = e, chain = [];
    for (let i = 0; i < 4 && anc; i++) { chain.push(anc.tagName + "." + (anc.className?.toString?.().split(" ")[0] || "")); anc = anc.parentElement; }
    return { tag: e.tagName, text: (e.textContent||"").trim().slice(0,80), visible: r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== "hidden", rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }, chain };
  });
});
const panel = await p.evaluate(() => {
  const up = [...document.querySelectorAll("body *")].find(e => e.children.length === 0 && /upload a photo/i.test(e.textContent || ""));
  if (!up) return null;
  let host = up; for (let i = 0; i < 6 && host; i++) { if (host.querySelector && host.querySelector("input[type=file], button")) break; host = host.parentElement; }
  if (!host) return null;
  return { hostTag: host.tagName, hostCls: host.className?.toString?.().slice(0,100), text: (host.innerText||"").slice(0,300), buttons: [...host.querySelectorAll("button")].map(x => (x.innerText||"").trim().slice(0,40)), hasFileInput: !!host.querySelector("input[type=file]") };
});
const out = { loop: 63, lane: "l63a-imgprobe3", uploadEls: info, panel };
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l63a-imgprobe3.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
await b.close();
