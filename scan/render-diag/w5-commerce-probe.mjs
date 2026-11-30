// W5: time-to-content for commerce pages (account / seller), local.
import { chromium } from "playwright-core";
const url = process.argv[2];
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const t0 = Date.now();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
page.on("response", (r) => { if (r.status() >= 500) errs.push(`${r.status()} ${r.url()}`); });
await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
console.log(`DCL ${Date.now() - t0}ms`);
// Poll main text length + skeleton presence.
let firstContentAt = null;
for (let i = 0; i < 120; i++) {
  const s = await page.evaluate(() => {
    const m = document.querySelector("#main, main, #suite-main");
    const txt = (m?.innerText ?? "").trim();
    const skel = document.querySelectorAll(".skeleton, [class*='skeleton']").length;
    return { len: txt.length, skel, head: txt.slice(0, 160).replace(/\n/g, " | ") };
  }).catch(() => ({ len: 0, skel: 0, head: "" }));
  if (firstContentAt === null && s.len > 200) { firstContentAt = Date.now() - t0; console.log(`firstContent(${s.len} chars) at ${firstContentAt}ms skeletons=${s.skel}\n  head: ${s.head}`); }
  if (firstContentAt !== null && i > 20) break;
  await page.waitForTimeout(250);
}
const final = await page.evaluate(() => {
  const m = document.querySelector("#main, main, #suite-main");
  const txt = (m?.innerText ?? "").trim();
  return { len: txt.length, head: txt.slice(0, 400).replace(/\n/g, " | ") };
});
console.log(`final main len=${final.len}\n  ${final.head}`);
console.log(`pageErrors/5xx: ${JSON.stringify(errs)}`);
await browser.close();
