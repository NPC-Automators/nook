// L46-A hand-verify 2: click the real .search-image header button (icon button, label via aria/title) and record what opens.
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
const before = await p.evaluate(() => {
  const e = document.querySelector(".search-image");
  return e ? { aria: e.getAttribute("aria-label"), title: e.title, html: e.outerHTML.slice(0,300) } : null;
});
console.log("BEFORE:", JSON.stringify(before));
let click = {};
try {
  await p.locator(".search-image").first().click({ timeout: 5000 });
  await sleep(2000);
  click = await p.evaluate(() => ({
    url: location.href,
    dialogOpen: !!document.querySelector("dialog[open]"),
    dialogText: (document.querySelector("dialog[open]")?.innerText || "").slice(0,400),
    fileInputs: [...document.querySelectorAll("input[type=file]")].length,
    dropzone: !!document.querySelector("[data-dropzone], .dropzone, [class*=dropzone i]"),
    bodySnippet: (document.body.innerText||"").slice(0,200)
  }));
} catch (e) { click = { error: String(e).slice(0,300) }; }
console.log("AFTER-CLICK:", JSON.stringify(click, null, 2));
console.log("ERRORS:", JSON.stringify(errs));
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l46a-imgclick.json", JSON.stringify({ before, click, errs }, null, 2));
await b.close();
