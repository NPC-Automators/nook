// W5 P0-SLOW: local Playwright waterfall — every request with timing,
// time to first product card, time to network-idle, errors.
// Local only (:3000); the tunnel is measured with curl (see handoff).
import { chromium } from "playwright-core";

const LOCAL = "http://127.0.0.1:3000";
const url = process.argv[2] || LOCAL + "/";
const waitMs = Number(process.argv[3] || 15000);

const browser = await chromium.launch({
  args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
});
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const t0 = Date.now();
const reqs = [];
const pageErrors = [];
const consoleErrors = [];
const failed = [];
page.on("pageerror", (e) => pageErrors.push(String(e).slice(0, 300)));
page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text().slice(0, 300)); });
page.on("requestfailed", (r) => failed.push(`${r.url()} :: ${r.failure()?.errorText}`));
page.on("response", (r) => { if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`); });
page.on("request", (r) => {
  const rec = { url: r.url().replace(LOCAL, "L"), start: Date.now() - t0, end: null, ms: null, status: null, size: null };
  reqs.push(rec);
  r.response().then(async (res) => {
    if (!res) return;
    rec.end = Date.now() - t0;
    rec.ms = rec.end - rec.start;
    rec.status = res.status();
    try { const b = await res.body().catch(() => null); rec.size = b ? b.length : null; } catch { rec.size = null; }
  }).catch(() => {});
});
// Poll for first card + stats text.
let firstCardAt = null;
let statsAt = null;
const poll = setInterval(async () => {
  try {
    if (firstCardAt === null) {
      const n = await page.evaluate(() => document.querySelectorAll(".product-card").length).catch(() => 0);
      if (n > 0) firstCardAt = Date.now() - t0;
    }
    if (statsAt === null) {
      const t = await page.evaluate(() => document.querySelector(".superbuyer-stats")?.innerText ?? "").catch(() => "");
      if (t && !t.includes("—")) statsAt = Date.now() - t0;
    }
  } catch {}
}, 100);

await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
const dclAt = Date.now() - t0;
await page.waitForTimeout(waitMs);
clearInterval(poll);
const cards = await page.evaluate(() => document.querySelectorAll(".product-card").length);
const skeletons = await page.evaluate(() => document.querySelectorAll(".skeleton, [class*='skeleton']").length);
const statsText = await page.evaluate(() => document.querySelector(".superbuyer-stats")?.innerText?.replace(/\n/g, " | ") ?? "NO STATS EL");
const gridText = await page.evaluate(() => document.querySelector("#product-grid")?.innerText?.slice(0, 200) ?? "NO GRID");
await browser.close();

console.log(`URL ${url}`);
console.log(`domcontentloaded: ${dclAt}ms | firstCard: ${firstCardAt}ms | statsFilled: ${statsAt}ms | cards@+${waitMs}ms: ${cards} | skeletons: ${skeletons}`);
console.log(`stats: ${statsText}`);
console.log(`grid head: ${gridText.replace(/\n/g, " ")}`);
console.log(`pageErrors: ${JSON.stringify(pageErrors)} consoleErrors: ${JSON.stringify(consoleErrors.slice(0, 5))} failed: ${JSON.stringify(failed.slice(0, 10))}`);
console.log(`--- requests: ${reqs.length} ---`);
for (const r of reqs) console.log(`${String(r.start).padStart(6)}ms +${String(r.ms ?? "?").padStart(6)}ms ${r.status ?? "?"} ${String(r.size ?? "?").padStart(7)}B ${r.url.slice(0, 150)}`);
const apiReqs = reqs.filter((r) => r.url.includes("/api/"));
console.log(`--- API requests: ${apiReqs.length}, total API wall (sum ms): ${apiReqs.reduce((a, r) => a + (r.ms || 0), 0)}ms ---`);
const imgReqs = reqs.filter((r) => /\.(webp|png|jpg|jpeg|avif)$/.test(r.url) || r.url.includes("/uploads/") || r.url.includes("huggingface"));
console.log(`--- image requests: ${imgReqs.length} ---`);
