// Q3 post-fix render verification: disputes table @1280, DS Centre checkbox,
// inventory search input + q= request wiring. Writes q3-verify.json.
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
const invRequests = [];
p.on("request", (r) => { if (r.url().includes("/seller/inventory")) invRequests.push(r.url()); });
await p.goto(`${BASE}/commerce.html?view=seller`, { waitUntil: "domcontentloaded" });
await p.waitForTimeout(4000);
const demoBtn = await p.$('[data-do="seller-demo-login"]');
if (demoBtn) { await demoBtn.click(); await p.waitForTimeout(5000); }
log("demo-login", (await p.evaluate(() => document.querySelector("#suite-main")?.innerText ?? "")).includes("Demo Store") ? "OK" : "FAIL", "");

// --- Fix 3: disputes table @1280 ---
await p.goto(`${BASE}/commerce.html?view=seller&tab=returns&sub=disputes`, { waitUntil: "domcontentloaded" });
await p.waitForTimeout(4000);
await p.screenshot({ path: DIR + "q3-after-disputes-1280.png" });
const disp = await p.evaluate(() => {
  const wrap = document.querySelector(".disputes-table .table-wrap") ?? document.querySelector(".table-wrap");
  const tbl = document.querySelector(".disputes-table .commerce-table") ?? document.querySelector(".commerce-table");
  if (!wrap || !tbl) return { table: false };
  const ths = [...tbl.querySelectorAll("thead th")];
  const lastTh = ths[ths.length - 1];
  const r = lastTh?.getBoundingClientRect();
  const wrapR = wrap.getBoundingClientRect();
  const section = document.querySelector(".disputes-table");
  return { table: true, sectionClass: !!section, rows: tbl.querySelectorAll("tbody tr").length, wrapScrollW: wrap.scrollWidth, wrapClientW: wrap.clientWidth, needsHScroll: wrap.scrollWidth > wrap.clientWidth + 1, actionColRight: r ? Math.round(r.right) : null, wrapRight: Math.round(wrapR.right), viewportW: innerWidth };
});
log("fix3-disputes-table-no-hscroll", !disp.needsHScroll && disp.actionColRight <= disp.viewportW ? "OK" : "FAIL", JSON.stringify(disp));
out.disputes = disp;

// --- Fix 4: DS Centre checkbox ---
await p.goto(`${BASE}/commerce.html?view=seller&tab=ds-centre&sub=find`, { waitUntil: "domcontentloaded" });
await p.waitForTimeout(4000);
await p.screenshot({ path: DIR + "q3-after-ds-centre-1280.png" });
const ds = await p.evaluate(() => {
  const label = document.querySelector("label.facet-check");
  if (!label) return { found: false };
  const cb = label.querySelector('input[type="checkbox"]');
  const cbR = cb.getBoundingClientRect();
  const labelR = label.getBoundingClientRect();
  const range = document.createRange();
  const textNode = [...label.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
  let textR = null;
  if (textNode) { range.selectNodeContents(textNode); textR = range.getBoundingClientRect().toJSON(); }
  const cs = getComputedStyle(label);
  const cbCs = getComputedStyle(cb);
  return { found: true, labelDisplay: cs.display, labelH: Math.round(labelR.height), cb: { x: Math.round(cbR.x), y: Math.round(cbR.y), w: Math.round(cbR.width), h: Math.round(cbR.height), minH: cbCs.minHeight }, text: textR ? { x: Math.round(textR.x), y: Math.round(textR.y), w: Math.round(textR.width), h: Math.round(textR.height) } : null, sameRow: textR ? Math.abs(cbR.y + cbR.height / 2 - (textR.y + textR.height / 2)) < 6 : null, gapPx: textR ? Math.round(textR.x - (cbR.x + cbR.width)) : null };
});
log("fix4-ds-checkbox-attached", ds.sameRow && ds.gapPx !== null && ds.gapPx >= 0 && ds.gapPx <= 12 && ds.cb.h <= 24 ? "OK" : "FAIL", JSON.stringify(ds));
out.dsCentre = ds;

// --- Fix 2: inventory search ---
invRequests.length = 0;
await p.goto(`${BASE}/commerce.html?view=seller&tab=inventory`, { waitUntil: "domcontentloaded" });
await p.waitForTimeout(4000);
await p.screenshot({ path: DIR + "q3-after-inventory-1280.png" });
const inv = await p.evaluate(() => {
  const form = [...document.querySelectorAll("form.seller-filters")].find((f) => f.querySelector('input[name="filter"], select[name="filter"]'));
  const q = form?.querySelector('input[name="q"]');
  return { form: !!form, hasQ: !!q, placeholder: q?.placeholder ?? null, value: q?.value ?? null };
});
log("fix2-inventory-search-input", inv.hasQ ? "OK" : "FAIL", JSON.stringify(inv));
out.inventoryInput = inv;
// type a query for a known in-stock product and submit; watch the request
const qInput = await p.$('form.seller-filters input[name="q"]');
if (qInput) {
  invRequests.length = 0;
  await qInput.fill("Velvet Bow");
  // scope the submit to the INVENTORY form (form 0 on the page is a
  // "Search workspace" form — an unscoped button.solid click submits that one)
  const invForm = await p.evaluateHandle(() => [...document.querySelectorAll("form.seller-filters")].find((f) => f.querySelector('select[name="filter"]')));
  const applyBtn = await invForm.asElement().$("button.solid");
  await applyBtn.click();
  await p.waitForTimeout(4000);
  await p.screenshot({ path: DIR + "q3-after-inventory-search.png" });
  const sent = invRequests.find((u) => u.includes("q="));
  const res = await p.evaluate(() => {
    const rows = [...document.querySelectorAll(".commerce-table tbody tr")].map((tr) => tr.innerText.replace(/\n/g, " | ").slice(0, 120));
    const heading = document.querySelector(".small-heading")?.innerText?.replace(/\n/g, " | ") ?? "";
    return { url: location.href, heading, rows: rows.slice(0, 5), rowCount: rows.length };
  });
  log("fix2-search-sends-q", sent ? "OK" : "FAIL", `requests=${JSON.stringify(invRequests)} url=${res.url}`);
  log("fix2-search-finds-product", res.rows.some((r) => /velvet/i.test(r)) && res.rows.length <= 5 ? "OK" : "FAIL", JSON.stringify(res));
  out.inventorySearch = { sentQ: sent ?? null, ...res };
}
await ctx.close();
await browser.close();
writeFileSync(DIR + "q3-verify.json", JSON.stringify(out, null, 2));
console.log("WROTE q3-verify.json");
