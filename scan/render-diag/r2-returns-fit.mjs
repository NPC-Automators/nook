// R2 follow-up: Returns table must fit its section at 1280px after the
// Reason-wrap CSS fix (was 1563px in a 1001px section; Action column
// off-viewport). Writes r2-returns-fit.json + r2-returns-tab-fit.png.
import { chromium } from "playwright-core";
import { writeFileSync } from "node:fs";
const DIR = "/home/hatch/workspace/nook/scan/render-diag/";
const out = { steps: [] };
function log(s, st, d) { out.steps.push({ step: s, status: st, detail: d }); console.log(`${st} ${s} ${d ?? ""}`); }
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => log("pageerror", "INFO", String(e).split("\n")[0].slice(0, 150)));
await page.goto("http://127.0.0.1:3000/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
const b = await page.$('[data-do="seller-demo-login"]');
if (b) { await b.click(); await page.waitForTimeout(5000); }
await page.goto("http://127.0.0.1:3000/commerce.html?view=seller&tab=returns", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
await page.screenshot({ path: DIR + "r2-returns-tab-fit.png" });
const m = await page.evaluate(() => {
  const sec = document.querySelector("#suite-main section.returns-table");
  const tbl = sec?.querySelector("table");
  const btn = sec?.querySelector('[data-do="seller-dispute"]');
  const r = btn?.getBoundingClientRect();
  return {
    sectionClass: !!sec, secClient: sec?.clientWidth, tblClient: tbl?.clientWidth,
    docScroll: document.documentElement.scrollWidth, win: innerWidth,
    actionBtn: btn ? { x: Math.round(r.x), right: Math.round(r.right), visible: r.right <= innerWidth && r.width > 0 } : null,
    rows: tbl ? tbl.querySelectorAll("tbody tr").length : 0,
  };
});
log("returns-table-fits", m.tblClient <= m.secClient && m.docScroll <= m.win ? "OK" : "FAIL", JSON.stringify(m));
log("returns-action-button-in-viewport", m.actionBtn?.visible ? "OK" : "FAIL", JSON.stringify(m.actionBtn));
out.measure = m;
await browser.close();
writeFileSync(DIR + "r2-returns-fit.json", JSON.stringify(out, null, 2));
console.log("WROTE r2-returns-fit.json");
