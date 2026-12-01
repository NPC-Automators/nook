// l20-sweep-fixverify.mjs — verify S1 (biz-bar @390) + S2 (help quick-links @390),
// EN+BN, before/after measurement + screenshots.
import { OUT, sleep, launch, closeBrowser, newPage, gotoSettled, saveJson } from "./f100-l1-w4-lib.mjs";
const out = { checks: [] };
const check = (name, pass, detail) => { out.checks.push({ name, pass, detail }); console.log((pass ? "PASS" : "FAIL") + " " + name + " :: " + detail); };
const browser = await launch();

async function bizBar(lang, w, tag) {
  const { ctx, page, errors } = await newPage(browser, w, lang, null);
  await gotoSettled(page, "/commerce.html?view=wholesale", 3500);
  const m = await page.evaluate(() => {
    const bar = document.querySelector(".biz-bar");
    if (!bar) return { bar: null };
    const items = [...bar.children].map((e) => {
      const r = e.getBoundingClientRect();
      const cs = getComputedStyle(e);
      return { tag: e.tagName, cls: (e.className || "").toString().slice(0, 20), text: (e.textContent || "").trim().slice(0, 22), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), wrap: cs.whiteSpace };
    });
    const rows = {};
    items.forEach((it) => { rows[it.y] = (rows[it.y] || 0) + 1; });
    return { items, rowCount: Object.keys(rows).length, rowSizes: Object.values(rows), barH: Math.round(bar.getBoundingClientRect().height), docOverX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 };
  });
  await page.screenshot({ path: `${OUT}l20-s1-bizbar-${tag}.png` });
  console.log(`bizbar ${tag}`, JSON.stringify(m));
  // every item whole (no 2-line item): each item's height must be a single-line height (<= ~48 for a pill, <= ~26 for text)
  const whole = m.items.every((it) => (it.tag === "A" ? it.h <= 48 : it.h <= 28));
  const evenRows = m.items.filter((it, i, arr) => arr.findIndex((x) => x.y === it.y) === i).length; // distinct y values
  check(`s1-bizbar-${tag}-items-whole`, whole, JSON.stringify(m.items));
  check(`s1-bizbar-${tag}-no-overflow`, !m.docOverX, `overX=${m.docOverX} rows=${m.rowCount} barH=${m.barH}`);
  await ctx.close();
}
await bizBar("en", 390, "en-390");
await bizBar("bn", 390, "bn-390");
await bizBar("en", 1280, "en-1280");
await bizBar("bn", 1280, "bn-1280");

async function helpQuick(lang, w, tag) {
  const { ctx, page, errors } = await newPage(browser, w, lang, null);
  await gotoSettled(page, "/commerce.html?view=help", 3500);
  const m = await page.evaluate(() => {
    const p = document.querySelector(".help-quick");
    if (!p) return { p: null };
    const links = [...p.querySelectorAll("a")].map((a) => {
      const r = a.getBoundingClientRect();
      return { text: (a.textContent || "").trim().slice(0, 30), h: Math.round(r.height), y: Math.round(r.y), wrap: getComputedStyle(a).whiteSpace };
    });
    return { links, docOverX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 };
  });
  await page.screenshot({ path: `${OUT}l20-s2-helpquick-${tag}.png` });
  console.log(`helpquick ${tag}`, JSON.stringify(m));
  // each link is one line: height of a single line at 14px font ≈ 19-21px
  const whole = m.links.every((l) => l.h <= 24 && l.wrap === "nowrap");
  check(`s2-helpquick-${tag}-links-whole`, whole && m.links.length === 3, JSON.stringify(m.links));
  check(`s2-helpquick-${tag}-no-overflow`, !m.docOverX, `overX=${m.docOverX}`);
  await ctx.close();
}
await helpQuick("en", 390, "en-390");
await helpQuick("bn", 390, "bn-390");
await helpQuick("en", 1280, "en-1280");
await helpQuick("bn", 1280, "bn-1280");

await closeBrowser(browser);
saveJson("l20-sweep-fixverify.json", out);
const fails = out.checks.filter((c) => !c.pass);
console.log(`\nTOTAL ${out.checks.length} checks, ${fails.length} FAIL`);
for (const f of fails) console.log("FAIL:", f.name, "::", f.detail);
process.exit(fails.length ? 1 : 0);
