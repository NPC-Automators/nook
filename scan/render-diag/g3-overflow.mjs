import { chromium } from "playwright-core";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
for (const [label, url] of [["deals", "http://127.0.0.1:3000/?department=deals"], ["home", "http://127.0.0.1:3000/"]]) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const r = await page.evaluate(() => {
    const info = (el) => {
      const cs = getComputedStyle(el);
      const b = el.getBoundingClientRect();
      return { tag: el.tagName, cls: String(el.className).slice(0, 50), id: el.id || "", sw: el.scrollWidth, cw: el.clientWidth, right: Math.round(b.right), ox: cs.overflowX, w: Math.round(b.width) };
    };
    const out = { docScroll: document.documentElement.scrollWidth, bodyScroll: document.body.scrollWidth };
    out.directChildren = [...document.body.children].map(info);
    // find the nav container
    const nav = document.querySelector("header nav, .market-nav, nav");
    out.nav = nav ? info(nav) : null;
    out.navParent = nav?.parentElement ? info(nav.parentElement) : null;
    out.navGrand = nav?.parentElement?.parentElement ? info(nav.parentElement.parentElement) : null;
    // elements whose own scrollWidth > 390 and are direct-ish contributors
    const wide = [];
    document.querySelectorAll("body *").forEach((el) => {
      if (el.scrollWidth > 392 && el.children.length < 30) {
        const b = el.getBoundingClientRect();
        if (b.width > 390 || el.scrollWidth > 392) wide.push({ ...info(el), text: (el.textContent || "").slice(0, 30) });
      }
    });
    out.wideOwn = wide.slice(0, 12);
    return out;
  });
  console.log(label, JSON.stringify(r, null, 1));
  await ctx.close();
}
await browser.close();
