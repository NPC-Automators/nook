// L24-F1 overflow cause pin: wholesale BN @390 — which element really widens the document?
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const browser = await chromium.launch({ executablePath: "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell", args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const out = {};
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); localStorage.setItem("nook-market-store-language", "bn"); });
const page = await ctx.newPage();
await page.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
const probe = await page.evaluate(() => {
  const r = { scrollW: document.documentElement.scrollWidth, bodyScrollW: document.body.scrollWidth };
  // Elements sticking past 390 whose ancestor chain has NO horizontal-scroll container
  function inScrollContainer(el) {
    let n = el.parentElement;
    while (n) { const o = getComputedStyle(n); if (/(auto|scroll)/.test(o.overflowX)) return n.tagName + "." + String(n.className).slice(0, 40); n = n.parentElement; }
    return null;
  }
  r.wideOutsideScroll = [...document.querySelectorAll("body *")].filter((el) => el.getBoundingClientRect().right > 390.5).map((el) => ({ tag: el.tagName, cls: String(el.className?.baseVal ?? el.className ?? "").slice(0, 50), id: el.id || "", right: +el.getBoundingClientRect().right.toFixed(1), scrollParent: inScrollContainer(el) })).filter((x) => !x.scrollParent).slice(0, 12);
  const sel = document.querySelector("#bulk-filter");
  if (sel) { const b = sel.getBoundingClientRect(); const lbl = sel.closest("label"); const lb = lbl?.getBoundingClientRect(); const sh = sel.closest(".small-heading")?.getBoundingClientRect(); r.bulkSelect = { right: +b.right.toFixed(1), width: +b.width.toFixed(1), labelRight: lb ? +lb.right.toFixed(1) : null, headingRight: sh ? +sh.right.toFixed(1) : null, headingW: sh ? +sh.width.toFixed(1) : null, selectStyle: getComputedStyle(sel).maxWidth, parentOverflowX: getComputedStyle(sel.closest(".small-heading")).overflowX }; }
  return r;
});
console.log("baseline:", JSON.stringify(probe, null, 2));
out.baseline = probe;
// Hide-candidate tests (each reverted right after measuring)
const hideTests = [
  ["hide-bulk-label", () => { const l = document.querySelector("#bulk-filter")?.closest("label"); if (l) l.style.display = "none"; }],
  ["hide-header-nav", () => { const n = document.querySelector(".market-nav"); if (n) n.style.display = "none"; }],
  ["hide-biz-search", () => { const f = document.querySelector(".biz-search"); if (f) f.style.display = "none"; }],
  ["hide-biz-bar", () => { const b = document.querySelector(".biz-bar"); if (b) b.style.display = "none"; }],
];
for (const [name, fn] of hideTests) {
  const w = await page.evaluate((fnsrc) => { const fn = eval(`(${fnsrc})`); fn(); return document.documentElement.scrollWidth; }, fn.toString());
  console.log(name, "-> scrollWidth", w);
  out[name] = w;
  await page.evaluate(() => { document.querySelectorAll("[style]").forEach((el) => { if (el.style.display === "none") el.style.display = ""; }); });
  await page.waitForTimeout(200);
}
const after = await page.evaluate(() => document.documentElement.scrollWidth);
console.log("restored scrollWidth:", after);
out.restored = after;
await browser.close();
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l24fix1-probe.json", JSON.stringify(out, null, 2));
