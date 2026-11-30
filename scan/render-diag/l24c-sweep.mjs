// L24-C sweep A: logged-out views x EN/BN x 1280/390, real Chromium local :3000.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const PDP = "00a854be-6820-46db-b84c-54d3145599dd";
const browser = await chromium.launch({ executablePath: "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell", args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const VIEWS = [
  ["home", "/"], ["deals", "/?department=deals#catalogue"], ["search", "/?q=shirt"],
  ["pdp", `/commerce.html?view=product&id=${PDP}`],
  ["store", "/commerce.html?view=store&id=demo-store"],
  ["wholesale", "/commerce.html?view=wholesale"], ["help", "/commerce.html?view=help"],
  ["cart", "/commerce.html?view=cart"], ["account", "/commerce.html?view=account"],
  ["orders", "/commerce.html?view=orders"], ["rfq", "/commerce.html?view=rfq"],
  ["ipr", "/commerce.html?view=ipr"], ["transparency", "/commerce.html?view=transparency"],
  ["affiliate", "/commerce.html?view=affiliate"],
];
const rows = [];
for (const lang of ["en", "bn"]) {
  for (const w of [1280, 390]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
    await ctx.addInitScript((l) => { localStorage.setItem("nook-bf-modal", "1"); localStorage.setItem("nook-market-store-language", l); }, lang);
    for (const [name, url] of VIEWS) {
      const page = await ctx.newPage();
      const errs = [];
      page.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 200)));
      page.on("console", (m) => { if (m.type() === "error" && !/huggingface|ERR_TUNNEL|401|Failed to load resource/i.test(m.text())) errs.push("console: " + m.text().slice(0, 160)); });
      let info = {};
      try {
        await page.goto(B + url, { waitUntil: "domcontentloaded", timeout: 30000 });
        await page.waitForTimeout(3500);
        info = await page.evaluate(() => {
          const main = document.querySelector("#suite-main") || document.body;
          const txt = (main.innerText || "").replace(/\n+/g, " | ").slice(0, 220);
          const h1 = document.querySelector("h1")?.textContent?.trim() ?? "";
          const h2s = [...document.querySelectorAll("h2")].map((h) => h.textContent.trim()).slice(0, 12);
          const imgs = [...document.querySelectorAll("img")];
          const broken = imgs.filter((i) => i.complete && i.naturalWidth === 0 && i.src && !i.src.startsWith("data:")).length;
          const hashLinks = [...document.querySelectorAll('a[href="#"]')].length;
          return { h1, h2s, txt, scrollW: document.documentElement.scrollWidth, vw: innerWidth, overflow: document.documentElement.scrollWidth > innerWidth, cards: document.querySelectorAll(".product-card, .rich-card").length, imgs: imgs.length, brokenImgs: broken, hashLinks, hero: (document.querySelector(".hero, [class*=hero]")?.innerText || "").replace(/\n+/g, " | ").slice(0, 160) };
        });
      } catch (e) { errs.push("goto: " + String(e).split("\n")[0].slice(0, 160)); }
      rows.push({ lang, w, name, url, pageErrors: errs, ...info });
      console.log(`${errs.length ? "FAIL" : "ok  "} ${lang} ${w} ${name} ovf=${info.overflow} cards=${info.cards} broken=${info.brokenImgs} hash=${info.hashLinks}${errs.length ? " :: " + errs.join(" ;; ") : ""}`);
      await page.close();
    }
    await ctx.close();
  }
}
// footer links on home EN 1280
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); });
  const page = await ctx.newPage();
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3500);
  const links = await page.evaluate(() => [...document.querySelectorAll("footer a, [class*=footer] a")].map((a) => ({ t: (a.textContent || "").trim().slice(0, 40), href: a.getAttribute("href") })));
  console.log("FOOTER LINKS", JSON.stringify(links));
  fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l24c-footer-links.json", JSON.stringify(links, null, 2));
  await ctx.close();
}
await browser.close();
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l24c-sweepA.json", JSON.stringify(rows, null, 2));
const fails = rows.filter((r) => r.pageErrors.length);
const ovf = rows.filter((r) => r.overflow);
console.log(`\nSWEEP A: ${rows.length} loads, ${fails.length} with errors, ${ovf.length} overflow, brokenImgs total ${rows.reduce((s, r) => s + (r.brokenImgs || 0), 0)}`);
