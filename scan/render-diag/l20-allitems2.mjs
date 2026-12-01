// l20-allitems2.mjs — direct URL to the all-items tab (?tab=all-items) @390.
import { OUT, B, sleep, launch, closeBrowser, newPage, gotoSettled, saveJson } from "./f100-l1-w4-lib.mjs";
const out = { checks: [] };
const check = (name, pass, detail) => { out.checks.push({ name, pass, detail }); console.log((pass ? "PASS" : "FAIL") + " " + name + " :: " + detail); };
const browser = await launch();
async function probe(lang, w, tag) {
  const { ctx, page, errors } = await newPage(browser, w, lang, null);
  await gotoSettled(page, "/commerce.html?view=store&id=demo-store&tab=all-items", 4000);
  const m = await page.evaluate(() => {
    const aside = document.querySelector(".store-categories, [class*=store-categories], aside");
    const grid = document.querySelector(".store-products, [class*=product-grid], #suite-main .rich-card");
    return {
      url: location.href,
      scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth,
      docOverX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      asideW: aside ? Math.round(aside.getBoundingClientRect().width) : null,
      cards: document.querySelectorAll("#suite-main .rich-card").length,
    };
  });
  await page.screenshot({ path: `${OUT}l20-allitems2-${tag}.png` });
  console.log(`allitems2 ${tag}`, JSON.stringify(m));
  check(`allitems2-${tag}-no-overflow`, !m.docOverX, `scrollW=${m.scrollW} innerW=${m.innerW} asideW=${m.asideW} cards=${m.cards}`);
  await ctx.close();
}
await probe("en", 390, "en-390");
await probe("bn", 390, "bn-390");
await closeBrowser(browser);
saveJson("l20-allitems2.json", out);
const fails = out.checks.filter((c) => !c.pass);
console.log(`TOTAL ${out.checks.length}, ${fails.length} FAIL`);
process.exit(fails.length ? 1 : 0);
