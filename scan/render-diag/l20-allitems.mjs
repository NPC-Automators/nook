// l20-allitems.mjs — Loop 19 leftover candidate: store all-items tab @390
// horizontal overflow (was scrollW 472, pre-existing). EN+BN.
import { OUT, B, sleep, launch, closeBrowser, newPage, gotoSettled, saveJson } from "./f100-l1-w4-lib.mjs";
const out = { checks: [] };
const check = (name, pass, detail) => { out.checks.push({ name, pass, detail }); console.log((pass ? "PASS" : "FAIL") + " " + name + " :: " + detail); };
const browser = await launch();
async function probe(lang, w, tag) {
  const { ctx, page, errors } = await newPage(browser, w, lang, null);
  await gotoSettled(page, "/commerce.html?view=store&id=demo-store", 4000);
  // click the Products / all-items tab
  const clicked = await page.evaluate(() => {
    const tabs = [...document.querySelectorAll("#suite-main a, #suite-main button, [role=tab]")];
    const t = tabs.find((e) => /^(Products|পণ্য)$/.test((e.textContent || "").trim()));
    if (t) { t.click(); return t.textContent.trim(); }
    return null;
  });
  await sleep(2500);
  const m = await page.evaluate(() => {
    const main = document.querySelector("#suite-main");
    const wide = [...document.querySelectorAll("body *")].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.right > window.innerWidth + 1 || r.left < -1); }).slice(0, 6).map((e) => ({ tag: e.tagName, cls: (e.className || "").toString().slice(0, 60), right: Math.round(e.getBoundingClientRect().right), w: Math.round(e.getBoundingClientRect().width) }));
    return { tabClicked: null, scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth, docOverX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1, wide };
  });
  m.tabClicked = clicked;
  await page.screenshot({ path: `${OUT}l20-allitems-${tag}.png` });
  console.log(`allitems ${tag}`, JSON.stringify(m));
  check(`allitems-${tag}-no-overflow`, !m.docOverX, `scrollW=${m.scrollW} innerW=${m.innerW} wide=${JSON.stringify(m.wide)}`);
  await ctx.close();
}
await probe("en", 390, "en-390");
await probe("bn", 390, "bn-390");
await probe("en", 1280, "en-1280");
await closeBrowser(browser);
saveJson("l20-allitems.json", out);
const fails = out.checks.filter((c) => !c.pass);
console.log(`TOTAL ${out.checks.length}, ${fails.length} FAIL`);
process.exit(fails.length ? 1 : 0);
