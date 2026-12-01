// l20-thumbprobe.mjs — measure wholesale hero thumbnails EN vs BN @1280.
import { sleep, launch, closeBrowser, newPage, gotoSettled } from "./f100-l1-w4-lib.mjs";
const browser = await launch();
for (const lang of ["en", "bn"]) {
  const { ctx, page } = await newPage(browser, 1280, lang, null);
  await gotoSettled(page, "/commerce.html?view=wholesale", 4000);
  const m = await page.evaluate(() => {
    const hero = document.querySelector(".wholesale-hero, [class*=wholesale-hero], section[class*=hero]");
    const imgs = [...document.querySelectorAll("#suite-main img")].slice(0, 12).map((im) => ({ src: (im.currentSrc || im.src || "").slice(0, 60), w: Math.round(im.getBoundingClientRect().width), h: Math.round(im.getBoundingClientRect().height), natural: im.naturalWidth, complete: im.complete }));
    return { heroClass: hero?.className || null, imgs };
  });
  console.log(lang, JSON.stringify(m, null, 1));
  await ctx.close();
}
await closeBrowser(browser);
