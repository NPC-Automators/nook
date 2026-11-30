// L25 F1 pre-probe: wholesale/categories/PDP in BN — which bits are REALLY English?
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 25, fix: "F1-preprobe", errors: [] };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "bn"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
const grab = async (url) => {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await sleep(3500);
  return page.evaluate(() => (document.querySelector("#suite-main") ?? document.body).innerText);
};
out.wholesaleBn = await grab(B + "/commerce.html?view=wholesale");
out.categoriesBn = await grab(B + "/commerce.html?view=categories");
out.pdpBn = await grab(B + "/commerce.html?view=product&id=1");
fs.writeFileSync(OUT + "l25f1-preprobe.json", JSON.stringify(out, null, 2));
for (const [k, v] of Object.entries({ wholesale: out.wholesaleBn, categories: out.categoriesBn, pdp: out.pdpBn })) {
  console.log("=====", k, "=====");
  console.log(String(v).slice(0, 2600));
}
console.log("errors:", JSON.stringify(out.errors));
await browser.close();
