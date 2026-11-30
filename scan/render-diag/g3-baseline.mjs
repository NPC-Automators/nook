import { chromium } from "playwright-core";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const out = {};
async function probe390(url, label) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const r = await page.evaluate(() => {
    const vw = 390;
    const wide = [];
    document.querySelectorAll("body *").forEach((el) => {
      const b = el.getBoundingClientRect();
      if (b.right > vw + 1 && b.width > 4) wide.push({ tag: el.tagName, cls: String(el.className).slice(0, 40), right: Math.round(b.right), w: Math.round(b.width), text: (el.textContent || "").slice(0, 40) });
    });
    const ad = document.querySelector(".left-ad");
    const adR = ad ? ad.getBoundingClientRect() : null;
    // elements overlapped by the fixed tab: check elements whose rect intersects ad rect
    let overlapped = [];
    if (adR && !ad.hidden) {
      document.querySelectorAll("body *").forEach((el) => {
        if (el.closest(".left-ad")) return;
        const b = el.getBoundingClientRect();
        if (b.width && b.height && b.left < adR.right && b.right > adR.left && b.top < adR.bottom && b.bottom > adR.top && el.children.length === 0 && (el.textContent || "").trim()) {
          overlapped.push({ tag: el.tagName, text: (el.textContent || "").trim().slice(0, 50), cls: String(el.className).slice(0, 30) });
        }
      });
    }
    return { scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth, wide: wide.slice(0, 10), adVisible: !!adR && !ad.hidden, adRect: adR ? { l: Math.round(adR.left), r: Math.round(adR.right), t: Math.round(adR.top), b: Math.round(adR.bottom) } : null, overlapped: overlapped.slice(0, 6) };
  });
  out[label] = { ...r, pageErrors: errs.slice(0, 3) };
  await ctx.close();
}
// PDP coupon (mug has NOOKBF370 in detail)
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto("http://127.0.0.1:3000/commerce.html?view=product&id=5fc492bb-982e-45b5-bd21-2cda89b61609", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(6000);
  out.pdp = await page.evaluate(() => ({
    hasCouponStrip: !!document.querySelector(".coupon-strip"),
    hasPdpCoupon: !!document.querySelector(".pdp-coupon"),
    bodyHasNOOKBF: document.body.innerText.includes("NOOKBF"),
    bodyHasCoupon: /coupon/i.test(document.body.innerText),
    title: (document.querySelector("h1") || {}).textContent || "",
    snippet: (document.querySelector(".pdp-price-box")?.innerText || "").slice(0, 300),
  }));
  out.pdp.pageErrors = errs.slice(0, 3);
  await ctx.close();
}
// IPR logged out
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await page.goto("http://127.0.0.1:3000/commerce.html?view=ipr", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  await page.fill('form[data-pkf-form="ipr-lookup"] input[name="ref"]', "NK-IPR-TEST1234");
  await page.click('form[data-pkf-form="ipr-lookup"] button[type="submit"]');
  await page.waitForTimeout(2500);
  out.iprLoggedOut = await page.evaluate(() => ({
    resultText: (document.getElementById("pkf-ipr-lookup-result")?.innerText || "").trim(),
    bodyHasSignIn: /sign in/i.test(document.body.innerText),
    dialogOpen: !!document.querySelector("dialog[open]"),
  }));
  await ctx.close();
}
// Home 390 hero counter
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto("http://127.0.0.1:3000/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  out.home390hero = await page.evaluate(() => ({
    has11: document.body.innerText.includes("1/1"),
    kicker: document.querySelector(".sale-hero-kicker")?.innerText || null,
  }));
  await ctx.close();
}
await probe390("http://127.0.0.1:3000/?department=deals", "deals390");
await probe390("http://127.0.0.1:3000/", "home390");
console.log(JSON.stringify(out, null, 1));
await browser.close();
