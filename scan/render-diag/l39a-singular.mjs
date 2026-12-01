// L39-A direct 1-review PDP probe (one-off, not part of l39a-audit).
// PDPs: 00a854be (reviews_count=2, DB rows=1) and 1597f9bb (DB rows=1).
import { chromium } from "playwright-core";
import fs from "fs";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const out = {};
for (const pid of ["00a854be-6820-46db-b84c-54d3145599dd", "1597f9bb-5257-4062-9cf6-ce4c7ae8a21a"]) {
  for (const lang of ["en", "bn"]) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript((l) => { try { localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, lang);
    const page = await ctx.newPage();
    await page.goto(B + `/commerce.html?view=product&id=${pid}`, { waitUntil: "domcontentloaded" });
    await sleep(4000);
    const info = await page.evaluate(() => {
      const t = document.querySelector("#suite-main")?.innerText ?? "";
      const link = document.querySelector(".review-link")?.innerText ?? "";
      const has1Reviews = t.includes("1 Reviews");
      const has1Review = /(^|\n|[^0-9])1 Review([^s]|$)/.test(t);
      return { link: link.slice(0, 160), has1Reviews, has1Review, hasSingularBn: t.includes("১টি রিভিউ"), reviewEntries: document.querySelectorAll(".review-item, [data-review]").length, snippet: (t.match(/.{0,40}Review.{0,40}/g) || []).slice(0, 4) };
    });
    out[`${pid.slice(0, 8)}-${lang}`] = info;
    // card meta on search for same product (EN only)
    if (lang === "en") {
      await page.goto(B + "/commerce.html?view=search&q=" + encodeURIComponent(pid.slice(0, 8)), { waitUntil: "domcontentloaded" });
      await sleep(3500);
      out[`${pid.slice(0, 8)}-card`] = await page.evaluate((id) => {
        const card = [...document.querySelectorAll(".product-card")].find((c) => (c.innerHTML || "").includes(id));
        return card ? card.innerText.slice(0, 220) : "card-not-found";
      }, pid);
    }
    await ctx.close();
  }
}
await browser.close();
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l39a-singular.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 1));
