import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const out = {};
for (const w of [1280, 390]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  try { await page.waitForSelector(".mini-card, .rich-card", { timeout: 15000 }); } catch {}
  await sleep(1500);
  out["home_" + w] = await page.evaluate(() => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.opacity !== "0" && cs.pointerEvents !== "none"; };
    const meas = (els) => els.filter(vis).map((el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return { tag: el.tagName, t: (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 40), w: Math.round(r.width), h: Math.round(r.height), cls: String(el.className || "").slice(0, 60), display: cs.display, pe: cs.pointerEvents, op: cs.opacity }; });
    const all = [...document.querySelectorAll("button, a, input")];
    return {
      railArrows: meas(all.filter((b) => b.classList.contains("rail-arrow"))),
      tileArrows: meas(all.filter((b) => b.classList.contains("tile-arrow"))),
      viewAll: meas(all.filter((b) => /view all/i.test(b.textContent || "") && (b.textContent || "").trim().length < 30)),
      couponCenter: meas(all.filter((b) => /coupon center/i.test(b.textContent || ""))),
      heroDots: meas(all.filter((b) => (b.getAttribute("aria-label") || "").match(/slide|dot/i) || b.classList.contains("hero-dot"))),
      dots: meas([...document.querySelectorAll(".hero-dots button, [class*='dot'] button, .dots button")]),
    };
  });
  console.log(`--- HOME ${w}`, JSON.stringify(out["home_" + w], null, 1));
  await ctx.close();
  // categories directory search input, products loaded
  const ctx2 = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx2.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page2 = await ctx2.newPage();
  await page2.goto(B + "/commerce.html?view=categories", { waitUntil: "domcontentloaded" });
  try { await page2.waitForSelector(".department-card", { timeout: 15000 }); } catch {}
  await sleep(1200);
  out["catSearch_" + w] = await page2.evaluate(() => [...document.querySelectorAll("#department-search, input[type=search]")].map((el) => { const r = el.getBoundingClientRect(); return { id: el.id, ph: el.placeholder || "", h: Math.round(r.height), w: Math.round(r.width) }; }).filter((x) => x.h > 0));
  console.log(`--- CATSEARCH ${w}`, JSON.stringify(out["catSearch_" + w]));
  await ctx2.close();
}
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l25r1-preprobe3.json", JSON.stringify(out, null, 1));
await browser.close();
console.log("WROTE l25r1-preprobe3.json");
