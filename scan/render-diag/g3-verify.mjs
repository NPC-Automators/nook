import { chromium } from "playwright-core";
import fs from "fs";
const setup = JSON.parse(fs.readFileSync("/tmp/g3-setup.json", "utf8"));
const MUG = "5fc492bb-982e-45b5-bd21-2cda89b61609";
const ORDER_ID = setup.orders[0].id;
const ORDER_NO = setup.orders[0].order_number;
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const out = {};
const errs = [];
async function newPage(vp, token) {
  const ctx = await browser.newContext({ viewport: vp });
  if (token) await ctx.addInitScript((t) => localStorage.setItem("nook-token", t), token);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push(String(e)));
  return { ctx, page };
}
// ---- A1: PDP coupon (logged out, 1280) ----
{
  const { ctx, page } = await newPage({ width: 1280, height: 900 });
  await page.goto(`http://127.0.0.1:3000/commerce.html?view=product&id=${MUG}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(6000);
  out.pdp = await page.evaluate(() => ({
    strip: document.querySelector(".coupon-strip")?.innerText || null,
    lines: [...document.querySelectorAll(".pdp-coupon")].map((e) => e.innerText),
    bodyHasNOOKBF370: document.body.innerText.includes("NOOKBF370"),
  }));
  await page.screenshot({ path: "g3-pdp-coupon.png" });
  // Quick View via search
  await page.goto("http://127.0.0.1:3000/?search=Ceramic+Mug", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const btn = page.locator(".preview-btn").first();
  out.qv = { previewBtnFound: (await btn.count()) > 0 };
  if (await btn.count()) {
    // Dismiss the sale modal if it opened (it is a <dialog> overlay).
    const bfClose = page.locator("#bf-modal button").first();
    if (await page.locator("#bf-modal[open]").count()) { try { await bfClose.click({ timeout: 3000 }); } catch { /* fall through to force click */ } await page.waitForTimeout(800); }
    await btn.click({ force: true });
    await page.waitForTimeout(4000);
    out.qv.strip = await page.evaluate(() => document.querySelector(".coupon-strip")?.innerText || null);
    out.qv.bodyHasNOOKBF370 = await page.evaluate(() => document.body.innerText.includes("NOOKBF370"));
    await page.screenshot({ path: "g3-qv-coupon.png" });
  }
  await ctx.close();
}
// ---- A2: 390px overflow + tab, home hero ----
async function probe390(url, label) {
  const { ctx, page } = await newPage({ width: 390, height: 844 });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  out[label] = await page.evaluate(() => {
    const ad = document.querySelector(".left-ad");
    const cs = ad ? getComputedStyle(ad) : null;
    return { scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth, adDisplay: cs?.display || null, adVisible: !!ad && cs.display !== "none" && !ad.hidden, has11: document.body.innerText.includes("1/1"), kicker: document.querySelector(".sale-hero-kicker")?.innerText || null };
  });
  await ctx.close();
}
await probe390("http://127.0.0.1:3000/?department=deals", "deals390");
await probe390("http://127.0.0.1:3000/", "home390");
// ---- A3: 1280 tab visible + deals scroll ----
{
  const { ctx, page } = await newPage({ width: 1280, height: 900 });
  await page.goto("http://127.0.0.1:3000/?department=deals", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  out.deals1280 = await page.evaluate(() => {
    const ad = document.querySelector(".left-ad");
    const cs = ad ? getComputedStyle(ad) : null;
    return { scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth, adDisplay: cs?.display || null, adText: ad?.innerText?.replace(/\n/g, " ") || null };
  });
  await ctx.close();
}
// ---- A4: IPR logged out ----
{
  const { ctx, page } = await newPage({ width: 1280, height: 900 });
  await page.goto("http://127.0.0.1:3000/commerce.html?view=ipr", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  await page.fill('form[data-pkf-form="ipr-lookup"] input[name="ref"]', "NK-IPR-TEST1234");
  await page.click('form[data-pkf-form="ipr-lookup"] button[type="submit"]');
  await page.waitForTimeout(2500);
  out.ipr = await page.evaluate(() => ({
    resultText: (document.getElementById("pkf-ipr-lookup-result")?.innerText || "").trim(),
    dialogOpen: !!document.querySelector("dialog[open]"),
  }));
  await ctx.close();
}
// ---- B: buyer — storefront collect + order tracking ----
{
  const { ctx, page } = await newPage({ width: 1280, height: 900 }, setup.buyer_token);
  await page.goto("http://127.0.0.1:3000/commerce.html?view=store&id=demo-store", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(6000);
  const collectBtn = page.locator('[data-store-collect="G3TEST10"]').first();
  out.collect = { btnFound: (await collectBtn.count()) > 0 };
  if (await collectBtn.count()) {
    await collectBtn.click();
    await page.waitForTimeout(3000);
    out.collect.after = await page.evaluate(() => ({
      note: document.querySelector("[data-store-collect-note]")?.innerText || "",
      btnText: document.querySelector('[data-store-collect="G3TEST10"]')?.innerText || "",
      btnDisabled: document.querySelector('[data-store-collect="G3TEST10"]')?.disabled ?? null,
    }));
    await page.screenshot({ path: "g3-collect.png" });
  }
  // order detail
  await page.goto(`http://127.0.0.1:3000/commerce.html?view=order&id=${ORDER_ID}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  out.orderDetail = await page.evaluate((no) => ({
    hasNumber: document.body.innerText.includes(no),
    hasTimeline: !!document.querySelector(".order-timeline"),
    timelineText: document.querySelector(".order-timeline")?.innerText?.replace(/\n/g, " | ") || null,
    hasTrackBtn: [...document.querySelectorAll("button")].some((b) => b.innerText.trim() === "Track order"),
    hasStatusPlaced: document.body.innerText.includes("Order placed"),
  }), ORDER_NO);
  await page.screenshot({ path: "g3-order-detail.png" });
  const trackBtn = page.locator('button[data-do="track"]').first();
  out.track = { btnFound: (await trackBtn.count()) > 0 };
  if (await trackBtn.count()) {
    await trackBtn.click();
    await page.waitForTimeout(3000);
    out.track.modal = await page.evaluate(() => ({
      dialogOpen: !!document.querySelector("dialog[open]"),
      text: (document.querySelector("dialog[open]")?.innerText || document.body.innerText).slice(0, 600),
    }));
    await page.screenshot({ path: "g3-track-modal.png" });
  }
  await ctx.close();
}
// ---- C: seller — DS analysis spelling ----
{
  const { ctx, page } = await newPage({ width: 1280, height: 900 }, setup.seller_token);
  await page.goto("http://127.0.0.1:3000/commerce.html?view=seller&tab=ds-centre&sub=analysis", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(6000);
  out.ds = await page.evaluate(() => {
    const btns = [...document.querySelectorAll("button")].map((b) => b.innerText.trim());
    return { analyzeCount: btns.filter((t) => t === "Analyze").length, analyseCount: btns.filter((t) => t === "Analyse").length, bodyHasAnalyse: /Analyse/.test(document.body.innerText), bodyHasAnalyze: /Analyze/.test(document.body.innerText) };
  });
  // pick a product and submit the picker form
  const picked = await page.evaluate(() => {
    const sel = document.querySelector('form select[name="product"]');
    if (!sel) return null;
    sel.selectedIndex = 1;
    return sel.value;
  });
  out.ds.pickedProduct = picked;
  if (picked) {
    await page.locator('form:has(select[name="product"]) button[type="submit"]').click();
    await page.waitForTimeout(4000);
    out.ds.afterSubmit = await page.evaluate(() => ({
      url: location.href,
      headings: [...document.querySelectorAll("h1,h2,h3")].map((h) => h.innerText).slice(0, 12),
      bodySnippet: document.body.innerText.slice(0, 500),
    }));
    await page.screenshot({ path: "g3-ds-analysis.png" });
  }
  await ctx.close();
}
out.pageErrors = errs.slice(0, 5);
console.log(JSON.stringify(out, null, 1));
await browser.close();
