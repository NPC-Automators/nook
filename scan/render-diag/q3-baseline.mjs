// Q3 baseline: disputes table overflow @1280 + DS Centre checkbox detach + inventory tab.
// Renders the CURRENT (pre-fix) state for before/after comparison.
import { chromium } from "playwright-core";
import { writeFileSync } from "node:fs";

const BASE = "http://127.0.0.1:3000";
const DIR = "/home/hatch/workspace/nook/scan/render-diag/";
const out = { steps: [] };
function log(step, status, detail) {
  out.steps.push({ step, status, detail });
  console.log(`${status === "OK" ? "PASS" : status === "FAIL" ? "FAIL" : "INFO"} ${step} ${status} ${detail ?? ""}`);
}
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const p = await ctx.newPage();
p.on("pageerror", (e) => log("pageerror", "INFO", String(e).split("\n")[0].slice(0, 200)));
await p.goto(`${BASE}/commerce.html?view=seller`, { waitUntil: "domcontentloaded" });
await p.waitForTimeout(4000);
const demoBtn = await p.$('[data-do="seller-demo-login"]');
if (demoBtn) { await demoBtn.click(); await p.waitForTimeout(5000); }
log("demo-login", (await p.evaluate(() => document.querySelector("#suite-main")?.innerText ?? "")).includes("Demo Store") ? "OK" : "FAIL", "");

// --- Disputes table @1280 ---
await p.goto(`${BASE}/commerce.html?view=seller&tab=returns&sub=disputes`, { waitUntil: "domcontentloaded" });
await p.waitForTimeout(4000);
await p.screenshot({ path: DIR + "q3-baseline-disputes-1280.png" });
const disp = await p.evaluate(() => {
  const wrap = document.querySelector(".table-wrap");
  const tbl = document.querySelector(".commerce-table");
  if (!wrap || !tbl) return { table: false };
  const ths = [...tbl.querySelectorAll("thead th")].map((t) => t.textContent.trim());
  const lastTh = tbl.querySelectorAll("thead th")[ths.length - 1];
  const r = lastTh?.getBoundingClientRect();
  const wrapR = wrap.getBoundingClientRect();
  const rows = tbl.querySelectorAll("tbody tr").length;
  return { table: true, headers: ths, rows, wrapScrollW: wrap.scrollWidth, wrapClientW: wrap.clientWidth, needsHScroll: wrap.scrollWidth > wrap.clientWidth + 1, actionColRight: r ? Math.round(r.right) : null, wrapRight: Math.round(wrapR.right), viewportW: innerWidth };
});
log("baseline-disputes-table", disp.needsHScroll ? "FAIL" : "OK", JSON.stringify(disp));
out.disputes = disp;

// --- DS Centre find filter row @1280 ---
await p.goto(`${BASE}/commerce.html?view=seller&tab=ds-centre&sub=find`, { waitUntil: "domcontentloaded" });
await p.waitForTimeout(4000);
await p.screenshot({ path: DIR + "q3-baseline-ds-centre-1280.png" });
const ds = await p.evaluate(() => {
  const label = document.querySelector("label.facet-check");
  if (!label) return { found: false };
  const cb = label.querySelector('input[type="checkbox"]');
  const cbR = cb.getBoundingClientRect();
  const labelR = label.getBoundingClientRect();
  // text node position: measure via range over the label's text
  const range = document.createRange();
  const textNode = [...label.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
  let textR = null;
  if (textNode) { range.selectNodeContents(textNode); textR = range.getBoundingClientRect().toJSON(); }
  const cs = getComputedStyle(label);
  return { found: true, labelDisplay: cs.display, labelH: Math.round(labelR.height), cb: { x: Math.round(cbR.x), y: Math.round(cbR.y), w: Math.round(cbR.width), h: Math.round(cbR.height) }, text: textR ? { x: Math.round(textR.x), y: Math.round(textR.y), w: Math.round(textR.width), h: Math.round(textR.height) } : null, sameRow: textR ? Math.abs(cbR.y + cbR.height / 2 - (textR.y + textR.height / 2)) < 6 : null, gapPx: textR ? Math.round(textR.x - (cbR.x + cbR.width)) : null };
});
log("baseline-ds-checkbox", ds.sameRow && ds.gapPx !== null && ds.gapPx >= 0 && ds.gapPx <= 12 ? "OK" : "FAIL", JSON.stringify(ds));
out.dsCentre = ds;

// --- Inventory tab (no search input yet?) ---
await p.goto(`${BASE}/commerce.html?view=seller&tab=inventory`, { waitUntil: "domcontentloaded" });
await p.waitForTimeout(4000);
await p.screenshot({ path: DIR + "q3-baseline-inventory-1280.png" });
const inv = await p.evaluate(() => {
  const form = document.querySelector("form.seller-filters");
  const q = form?.querySelector('input[name="q"]');
  return { form: !!form, hasQ: !!q, inputs: form ? [...form.querySelectorAll("input,select")].map((i) => i.name || i.type) : [] };
});
log("baseline-inventory-search", inv.hasQ ? "OK" : "FAIL", JSON.stringify(inv));
out.inventory = inv;

await ctx.close();
await browser.close();
writeFileSync(DIR + "q3-baseline.json", JSON.stringify(out, null, 2));
console.log("WROTE q3-baseline.json");
