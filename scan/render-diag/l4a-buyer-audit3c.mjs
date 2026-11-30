// L4-A part 3c: reply visibility on fresh load, coupon-center collect, wishlist, PDP reviews/QA,
// SuperBuyer stats vs public stats, live-URL spot check. AUDIT ONLY.
import { chromium } from "playwright-core";
import fs from "node:fs";

const BASE = "http://127.0.0.1:3000";
const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const OUT = {};
const state = JSON.parse(fs.readFileSync("/tmp/l4a-state.json", "utf8"));
const token = state.token;

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => (OUT.pageErrors ??= []).push(String(e).split("\n")[0].slice(0, 200)));
await page.addInitScript((t) => localStorage.setItem("nook-token", t), token);
async function go(url) { await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 }); await page.waitForTimeout(2500); }
const step = async (name, fn) => { try { await fn(); console.log("STEP OK:", name); } catch (e) { OUT["ERR_" + name] = String(e).split("\n")[0].slice(0, 300); console.log("STEP FAIL:", name, String(e).split("\n")[0].slice(0, 200)); } };

// 1. Dispute reply visible on FRESH load?
await step("reply-fresh", async () => {
  await go(`${BASE}/commerce.html?view=orders&tab=disputes`);
  await page.waitForTimeout(1500);
  OUT.reply_fresh = await page.evaluate(() => ({
    threadHasReply: /L4A audit reply: please advise on return steps\./.test(document.body.innerText),
    threadSnippet: (document.body.innerText.match(/L4A audit[^\n]{0,120}/g) || []).slice(0, 4),
  }));
  console.log("  reply fresh:", JSON.stringify(OUT.reply_fresh));
  await page.screenshot({ path: `${DIR}/l4a-disputes-fresh-1280.png` });
});

// 2. Coupon center: find the section + collect buttons
await step("coupon-center2", async () => {
  await go(`${BASE}/?view=coupons#catalogue`);
  await page.waitForTimeout(2000);
  await page.evaluate(async () => { for (let y = 0; y <= document.body.scrollHeight; y += 600) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 80)); } });
  await page.waitForTimeout(1500);
  OUT.coupon_center2 = await page.evaluate(() => {
    const t = document.body.innerText;
    const btns = [...document.querySelectorAll("button")].filter((b) => /collect|get coupon|save coupon|claim/i.test(b.textContent)).map((b) => ({ text: b.textContent.trim().slice(0, 50), visible: !!b.offsetParent, disabled: b.disabled }));
    return {
      hasCenterHeading: /coupon center/i.test(t),
      centerSnippet: (t.match(/Coupon Center[^\n]{0,200}/i) || [])[0] ?? null,
      collectButtons: btns,
      codesShown: (t.match(/NOOK[A-Z0-9]+/g) || []).filter((v, i, a) => a.indexOf(v) === i),
    };
  });
  console.log("  coupon center2:", JSON.stringify(OUT.coupon_center2).slice(0, 900));
  await page.screenshot({ path: `${DIR}/l4a-coupon-center2-1280.png` });
  const clicked = await page.evaluate(() => {
    const b = [...document.querySelectorAll("button")].find((x) => /collect/i.test(x.textContent) && x.offsetParent && !x.disabled);
    if (b) { b.click(); return b.textContent.trim().slice(0, 60); } return null;
  });
  console.log("  collect clicked:", clicked);
  await page.waitForTimeout(3000);
  OUT.coupon_collect2 = await page.evaluate(() => ({ notify: document.querySelector("#suite-toast")?.textContent?.slice(0, 200) ?? "" }));
  console.log("  after collect:", JSON.stringify(OUT.coupon_collect2));
});

// 3. Wishlist save from PDP -> saved tab
await step("wishlist", async () => {
  await go(`${BASE}/commerce.html?view=product&id=5fc492bb-982e-45b5-bd21-2cda89b61609`);
  await page.waitForTimeout(1500);
  const clicked = await page.evaluate(() => {
    const b = [...document.querySelectorAll("button")].find((x) => /save to wishlist/i.test(x.textContent) && x.offsetParent);
    if (b) { b.click(); return true; } return false;
  });
  await page.waitForTimeout(2500);
  OUT.wishlist_save = await page.evaluate(() => ({ clicked: null, notify: document.querySelector("#suite-toast")?.textContent?.slice(0, 200) ?? "" }));
  OUT.wishlist_save.clicked = clicked;
  console.log("  wishlist save:", JSON.stringify(OUT.wishlist_save));
  await go(`${BASE}/commerce.html?view=account&tab=saved`);
  await page.waitForTimeout(1500);
  OUT.wishlist_tab = await page.evaluate(() => ({
    hasMug: /Loop2 Demo Ceramic Mug/.test(document.body.innerText),
    text: (document.body.innerText.match(/Your wishlist[^\n]{0,200}|Loop2 Demo Ceramic Mug[^\n]{0,80}/g) || []).slice(0, 3),
  }));
  console.log("  wishlist tab:", JSON.stringify(OUT.wishlist_tab));
});

// 4. PDP (real catalog product w/ no reviews): Q&A + reviews sections, gallery, coupon display
await step("pdp-real", async () => {
  const pid = "0399ee43-0f44-4a92-b91f-0203aa6134d3"; // White Split Air Conditioner
  await go(`${BASE}/commerce.html?view=product&id=${pid}`);
  await page.waitForTimeout(2000);
  OUT.pdp_real = await page.evaluate(() => {
    const t = document.body.innerText;
    const grab = (re) => (t.match(re) || [])[0] ?? null;
    return {
      h1: document.querySelector("h1")?.textContent?.trim(),
      qaSection: grab(/Q\s*&\s*A[^\n]{0,120}/i),
      qaEmpty: /no questions (yet|asked)|ask (a|the) first question|be the first to ask/i.test(t),
      reviewsSection: grab(/Customer reviews[^\n]{0,120}/i),
      reviewsEmpty: /no reviews (yet)?|not rated|be the first to review/i.test(t),
      hasCoupon: /coupon/i.test(t),
      galleryImgs: document.querySelectorAll("img").length,
    };
  });
  console.log("  pdp real:", JSON.stringify(OUT.pdp_real));
  await page.screenshot({ path: `${DIR}/l4a-pdp-ac-1280.png` });
});

// 5. SuperBuyer stats on home vs public stats {products:728, stores:12, orders:28, reviews:0}
await step("superbuyer", async () => {
  await go(`${BASE}/`);
  await page.waitForTimeout(2500);
  OUT.superbuyer = await page.evaluate(() => {
    const stats = [...document.querySelectorAll("[data-superbuyer-stat]")].map((el) => ({ k: el.getAttribute("data-superbuyer-stat"), v: el.textContent.trim().slice(0, 40) }));
    const section = document.querySelector(".superbuyer-stats")?.innerText?.replace(/\s+/g, " ").slice(0, 500) ?? null;
    return { stats, section };
  });
  console.log("  superbuyer:", JSON.stringify(OUT.superbuyer));
  const pub = await (await fetch(`${BASE}/api/v1/public/stats`)).json();
  OUT.public_stats = pub?.data ?? pub;
});

await browser.close();
fs.writeFileSync(`${DIR}/l4a-buyer-audit-part3c.json`, JSON.stringify({ OUT }, null, 1));
console.log("PART3C DONE");
