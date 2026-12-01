// l20-fixverify.mjs — verify L20-NEW-1 (help search BN): BN queries now return
// results; EN queries unchanged. Also re-check the served file has the marker.
import fs from "node:fs";
import { OUT, sleep, launch, closeBrowser, newPage, gotoSettled, saveJson } from "./f100-l1-w4-lib.mjs";
const out = { checks: [] };
const check = (name, pass, detail) => { out.checks.push({ name, pass, detail }); console.log((pass ? "PASS" : "FAIL") + " " + name + " :: " + detail); };

// served-file marker check first (SW stale-while-revalidate lesson)
const served = await (await fetch("http://127.0.0.1:3000/market-assets/help.js")).text();
check("fix-marker-served", served.includes("local(a.title)} ${local(a.group)} ${local(a.keywords)}"), served.includes("L20-NEW-1") ? "L20-NEW-1 marker in served help.js" : "marker text absent");

const browser = await launch();
async function helpQ(lang, q, tag) {
  const { ctx, page, errors } = await newPage(browser, 1280, lang, null);
  await gotoSettled(page, "/commerce.html?view=help", 3500);
  await page.evaluate((qq) => {
    const inp = document.querySelector("#help-search");
    if (inp) { inp.focus(); inp.value = qq; inp.dispatchEvent(new Event("input", { bubbles: true })); }
  }, q);
  await sleep(1500);
  const m = await page.evaluate(() => {
    const host = document.querySelector("#help-search-results");
    const links = host ? [...host.querySelectorAll("a")].map((a) => a.textContent.trim()) : [];
    return { visible: host ? !host.hidden : null, count: links.length, links: links.slice(0, 4), text: host ? (host.innerText || "").replace(/\s+/g, " ").trim().slice(0, 120) : null };
  });
  console.log(`help "${q}" (${lang})`, JSON.stringify(m));
  const noMatch = /মেলেনি|No help articles match/.test(m.text || "");
  check(`help-search-${tag}`, m.visible && m.count > 0 && !noMatch, JSON.stringify(m));
  await ctx.close();
}
await helpQ("bn", "ফেরত", "bn-return");
await helpQ("bn", "অর্ডার", "bn-order");
await helpQ("bn", "কুপন", "bn-coupon");
await helpQ("bn", "ডেলিভারি", "bn-delivery");
await helpQ("en", "return", "en-return");
await helpQ("en", "order", "en-order");
await helpQ("en", "coupon", "en-coupon");
await helpQ("en", "delivery", "en-delivery");
await closeBrowser(browser);
saveJson("l20-fixverify.json", out);
const fails = out.checks.filter((c) => !c.pass);
console.log(`\nTOTAL ${out.checks.length} checks, ${fails.length} FAIL`);
for (const f of fails) console.log("FAIL:", f.name, "::", f.detail);
process.exit(fails.length ? 1 : 0);
