// L45-A hand-verify 3: does .search-image open a file chooser? Listen for filechooser + inspect the page's file input.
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
const inputs = await p.evaluate(() => [...document.querySelectorAll("input[type=file]")].map(e => ({ id: e.id, name: e.name, accept: e.accept, hidden: e.hidden, display: getComputedStyle(e).display, cls: (e.className||"").toString().slice(0,60), parentCls: (e.parentElement?.className||"").toString().slice(0,60) })));
console.log("FILE-INPUTS:", JSON.stringify(inputs));
// wait for filechooser while clicking
const fcPromise = p.waitForEvent("filechooser", { timeout: 5000 }).then(fc => ({ got: true, multiple: fc.isMultiple() })).catch(() => ({ got: false }));
await p.locator(".search-image").first().click({ timeout: 5000 });
const fc = await fcPromise;
await sleep(1500);
const after = await p.evaluate(() => ({
  url: location.href,
  dialogOpen: !!document.querySelector("dialog[open]"),
  dialogText: (document.querySelector("dialog[open]")?.innerText || "").slice(0,300),
  toast: (document.querySelector("[role=status], .toast, [class*=toast i]")?.innerText || "").slice(0,200)
}));
console.log("FILECHOOSER:", JSON.stringify(fc));
console.log("AFTER:", JSON.stringify(after));
console.log("ERRORS:", JSON.stringify(errs));
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l45a-imgclick2.json", JSON.stringify({ inputs, fc, after, errs }, null, 2));
await b.close();
