// l20-thumbprobe2.mjs — measure the actual .biz-hero thumbnail anchors/imgs EN vs BN.
import { sleep, launch, closeBrowser, newPage, gotoSettled } from "./f100-l1-w4-lib.mjs";
const browser = await launch();
for (const lang of ["en", "bn"]) {
  const { ctx, page } = await newPage(browser, 1280, lang, null);
  await gotoSettled(page, "/commerce.html?view=wholesale", 4000);
  const m = await page.evaluate(() => {
    const hero = document.querySelector(".biz-hero");
    const thumbs = [...hero.querySelectorAll("a")].map((a) => {
      const r = a.getBoundingClientRect();
      const im = a.querySelector("img, span, div");
      const ir = im ? im.getBoundingClientRect() : null;
      return { a: { w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x) }, inner: im ? { tag: im.tagName, cls: (im.className || "").toString().slice(0, 30), w: Math.round(ir.width), h: Math.round(ir.height) } : null };
    });
    return { heroW: Math.round(hero.getBoundingClientRect().width), heroRight: Math.round(hero.getBoundingClientRect().right), thumbs };
  });
  console.log(lang, JSON.stringify(m));
  await ctx.close();
}
await closeBrowser(browser);
