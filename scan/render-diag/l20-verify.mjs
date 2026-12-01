// l20-verify.mjs — Loop 20 coordinator probe: carried re-verify (Loop 19 fixes
// + Loop 18 P0/Eva/order-detail) + fresh-eyes (store BN, order tracking,
// help search BN, DS Centre BN) + search-paint watch. Real Chromium, local :3000.
// RULE: never close over Node variables inside page.evaluate — pass as args.
import { chromium } from "playwright-core";
import fs from "node:fs";
import { OUT, B, EXE, sleep, loginToken, launch, closeBrowser, newPage, gotoSettled, saveJson } from "./f100-l1-w4-lib.mjs";

const API = "http://127.0.0.1:3001";
const out = { checks: [], pageErrors: [] };
const check = (name, pass, detail) => { out.checks.push({ name, pass, detail }); console.log((pass ? "PASS" : "FAIL") + " " + name + " :: " + detail); };
const browser = await launch();
const sellerTok = await loginToken();
const buyerTok = await loginToken("esc-test-buyer@nook.demo", "EscTest-2026!");
console.log("tokens seller:", !!sellerTok, "buyer:", !!buyerTok);

// order UUID for NK-20261130-0022 (buyer's own orders)
let orderId = null;
{
  const r = await fetch(`${API}/api/v1/orders`, { headers: { Authorization: `Bearer ${buyerTok}` } });
  const j = await r.json();
  const list = j.data || j.items || [];
  const o = list.find((x) => x.order_number === "NK-20261130-0022" || x.number === "NK-20261130-0022");
  orderId = o?.id || null;
  console.log("order NK-20261130-0022 id:", orderId, "buyer orders:", list.length);
}

// ---------- A. cart header @1280/1440/1024/390 ----------
async function cartHeader(w, tag) {
  const { ctx, page, errors } = await newPage(browser, w, "en", null);
  await gotoSettled(page, "/commerce.html?view=cart", 3000);
  const m = await page.evaluate(() => {
    const header = document.querySelector(".market-header-main");
    const cart = header?.querySelector(".market-cart");
    const pill = header?.querySelector(".all-categories-btn");
    const search = header?.querySelector(".market-search");
    const logo = header?.querySelector(".market-logo");
    return {
      cartY: cart ? Math.round(cart.getBoundingClientRect().y) : null,
      logoY: logo ? Math.round(logo.getBoundingClientRect().y) : null,
      pillW: pill ? Math.round(pill.getBoundingClientRect().width) : 0,
      pillDisplay: pill ? getComputedStyle(pill).display : "absent",
      searchW: search ? Math.round(search.getBoundingClientRect().width) : 0,
      headerH: header ? Math.round(header.getBoundingClientRect().height) : 0,
      docOverX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    };
  });
  await page.screenshot({ path: `${OUT}l20-cart-header-${tag}.png` });
  console.log(`cart ${tag}`, JSON.stringify(m));
  if (w >= 1025) check(`cart-header-${tag}-one-row`, m.cartY !== null && Math.abs(m.cartY - m.logoY) <= 3 && m.headerH <= 70, `cart y=${m.cartY} logo y=${m.logoY} h=${m.headerH} pill=${m.pillW} search=${m.searchW}`);
  else check(`cart-header-${tag}-no-overflow`, !m.docOverX, `pill=${m.pillW} (${m.pillDisplay}) search=${m.searchW} h=${m.headerH}`);
  out.pageErrors.push(...errors.map((e) => `${tag}: ${e}`));
  await ctx.close();
}
await cartHeader(1280, "1280");
await cartHeader(1440, "1440");
await cartHeader(1024, "1024");
await cartHeader(390, "390");

// ---------- B. sort toolbar BN + click ----------
{
  const { ctx, page, errors } = await newPage(browser, 1280, "bn", null);
  await gotoSettled(page, "/commerce.html?view=search&q=sneakers", 3500);
  const labels = await page.evaluate(() => [...document.querySelectorAll(".sort-toolbar a")].map((a) => a.textContent.trim()));
  console.log("sort bn labels", JSON.stringify(labels));
  check("sort-toolbar-bn-labels", labels.join(" | ") === "সেরা মিল | অর্ডার | মূল্য | ছাড় | সবচেয়ে নতুন | রেটিং", labels.join(" | "));
  await page.evaluate(() => { [...document.querySelectorAll(".sort-toolbar a")][3].click(); });
  await sleep(2500);
  const after = await page.evaluate(() => ({ url: location.href, firstPct: document.querySelector("#search-grid .discount-pct")?.textContent || null, cards: document.querySelectorAll("#search-grid .rich-card").length }));
  check("sort-toolbar-bn-click-discount", /[?&]sort=discount/.test(after.url) && after.cards > 0 && after.firstPct === "-49%", JSON.stringify(after));
  await page.screenshot({ path: `${OUT}l20-sort-bn-1280.png` });
  out.pageErrors.push(...errors.map((e) => `sort-bn: ${e}`));
  await ctx.close();
}

// ---------- C. P0 seller landing @390 EN+BN ----------
async function p0(lang) {
  const { ctx, page, errors } = await newPage(browser, 390, lang, null);
  await gotoSettled(page, "/commerce.html?view=seller", 3500);
  const m = await page.evaluate(() => {
    const btns = [...document.querySelectorAll(".seller-landing-demo .solid, a.solid, button.solid")].filter((b) => /Sign in|Register|সাইন ইন|রেজিস্টার/.test(b.textContent || ""));
    const demo = [...document.querySelectorAll("a, button")].find((b) => /demo seller|ডেমো বিক্রেতা/i.test(b.textContent || ""));
    const h1 = document.querySelector("h1");
    return {
      pair: btns.slice(0, 2).map((b) => { const r = b.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), y: Math.round(r.y), x: Math.round(r.x) }; }),
      demoW: demo ? Math.round(demo.getBoundingClientRect().width) : null,
      h1Lines: h1 ? h1.getBoundingClientRect().height : null,
      docOverX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      scrollW: document.documentElement.scrollWidth,
    };
  });
  await page.screenshot({ path: `${OUT}l20-p0-390-${lang}.png` });
  console.log(`p0 ${lang}`, JSON.stringify(m));
  const p = m.pair;
  check(`p0-${lang}-pair-equal`, p.length === 2 && p[0].w === p[1].w && p[0].h === p[1].h && p[0].y === p[1].y && Math.abs((p[1].x - (p[0].x + p[0].w)) - 10) <= 2, JSON.stringify(p));
  check(`p0-${lang}-no-overflow`, !m.docOverX, `scrollW=${m.scrollW}`);
  out.pageErrors.push(...errors.map((e) => `p0-${lang}: ${e}`));
  await ctx.close();
}
await p0("en");
await p0("bn");

// ---------- D. Eva FAB settings 4 combos ----------
async function eva(lang, w, tag) {
  const { ctx, page, errors } = await newPage(browser, w, lang, buyerTok);
  await gotoSettled(page, "/commerce.html?view=account&tab=settings", 3500);
  await sleep(400); // pill self-hides ~200ms after paint; wait past the debounce
  const m = await page.evaluate(() => {
    const fab = document.querySelector(".eva-fab, [class*=eva][class*=fab], #eva-fab");
    if (!fab) return { fab: null };
    const fr = fab.getBoundingClientRect();
    if (fr.width === 0) return { fab: "hidden" };
    const leaves = [...document.querySelectorAll("#suite-main p, #suite-main h2, #suite-main h3, #suite-main small, #suite-main legend, #suite-main label, #suite-main span, #suite-main li")].filter((e) => e.children.length === 0 && (e.textContent || "").trim());
    const covered = leaves.filter((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.bottom > fr.top && r.top < fr.bottom && r.right > fr.left && r.left < fr.right;
    }).map((e) => e.textContent.trim().slice(0, 40));
    return { fabRect: { x: Math.round(fr.x), y: Math.round(fr.y), w: Math.round(fr.width), h: Math.round(fr.height) }, covered };
  });
  console.log(`eva ${tag}`, JSON.stringify(m));
  check(`eva-${tag}-no-cover`, !!m.fab && (m.fab === "hidden" || m.covered.length === 0), JSON.stringify(m));
  out.pageErrors.push(...errors.map((e) => `eva-${tag}: ${e}`));
  await ctx.close();
}
await eva("en", 1280, "en-1280");
await eva("bn", 1280, "bn-1280");
await eva("en", 390, "en-390");
await eva("bn", 390, "bn-390");

// ---------- E+G. order detail BN + tracking (EN+BN, 1280+390) ----------
async function orderDetail(lang, w, tag) {
  const { ctx, page, errors } = await newPage(browser, w, lang, buyerTok);
  await gotoSettled(page, `/commerce.html?view=order&id=${orderId}`, 3500);
  const m = await page.evaluate(() => {
    const txt = document.querySelector("#suite-main")?.innerText || "";
    return {
      hasOrderNo: txt.includes("NK-20261130-0022"),
      hasBnDate: /ডিসে|জানু|ফেব্রু/.test(txt),
      hasEnDate: /\b(Dec|Jan|Feb|Nov)\s+\d{1,2}/.test(txt),
      hasStdBn: txt.includes("স্ট্যান্ডার্ড"),
      hasStandardRaw: /Delivery:\s*standard|standard\s*delivery/i.test(txt),
      hasCodBn: txt.includes("ক্যাশ অন ডেলিভারি"),
      hasCodRaw: /\bcod\b/i.test(txt) && !/ক্যাশ/.test(txt),
      hasTrackingRaw: /tracking:/i.test(txt),
      hasTrackingSection: /ট্র্যাকিং|Tracking/.test(txt),
      timelineItems: document.querySelectorAll("#suite-main [class*=timeline] li, #suite-main [class*=track] li").length,
      docOverX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    };
  });
  await page.screenshot({ path: `${OUT}l20-order-detail-${tag}.png` });
  console.log(`order-detail ${tag}`, JSON.stringify(m));
  if (lang === "bn") check(`order-detail-bn-${tag}`, m.hasOrderNo && m.hasBnDate && !m.hasEnDate && m.hasStdBn && m.hasCodBn && !m.hasTrackingRaw && m.hasTrackingSection, JSON.stringify(m));
  else check(`order-detail-en-${tag}`, m.hasOrderNo && m.hasTrackingSection && !m.hasTrackingRaw, JSON.stringify(m));
  check(`order-detail-${tag}-no-overflow`, !m.docOverX, `overX=${m.docOverX}`);
  out.pageErrors.push(...errors.map((e) => `order-${tag}: ${e}`));
  await ctx.close();
}
if (orderId) {
  await orderDetail("bn", 1280, "bn-1280");
  await orderDetail("bn", 390, "bn-390");
  await orderDetail("en", 1280, "en-1280");
  await orderDetail("en", 390, "en-390");
} else { check("order-detail-uuid-found", false, "NK-20261130-0022 not in buyer orders"); }

// ---------- F. fresh-eyes: seller store page BN ----------
async function storePage(lang, w, tag) {
  const { ctx, page, errors } = await newPage(browser, w, lang, null);
  await gotoSettled(page, "/commerce.html?view=store&id=demo-store", 4000);
  const m = await page.evaluate(() => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
    const main = document.querySelector("#suite-main") || document.body;
    // leaf text nodes that are plain Latin words (likely untranslated chrome)
    const latin = [...main.querySelectorAll("*")].filter((e) => e.children.length === 0 && /[A-Za-z]{3,}/.test(e.textContent || "")).map((e) => norm(e.textContent)).filter((t) => t.length < 80);
    return {
      h1: norm(document.querySelector("#suite-main h1, #suite-main h2")?.textContent),
      latinLeaves: [...new Set(latin)].slice(0, 40),
      docOverX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth,
    };
  });
  await page.screenshot({ path: `${OUT}l20-store-bn-${tag}.png` });
  console.log(`store ${tag}`, JSON.stringify(m));
  check(`store-bn-${tag}-no-overflow`, !m.docOverX, `scrollW=${m.scrollW} innerW=${m.innerW}`);
  out.pageErrors.push(...errors.map((e) => `store-${tag}: ${e}`));
  await ctx.close();
}
await storePage("bn", 1280, "bn-1280");
await storePage("bn", 390, "bn-390");

// ---------- H. fresh-eyes: help search BN ----------
async function helpSearch(lang, w, tag, query) {
  const { ctx, page, errors } = await newPage(browser, w, lang, null);
  await gotoSettled(page, "/commerce.html?view=help", 3500);
  await page.evaluate((q) => {
    const inp = document.querySelector("#help-search");
    if (inp) { inp.focus(); inp.value = q; inp.dispatchEvent(new Event("input", { bubbles: true })); }
  }, query);
  await sleep(1500);
  const m = await page.evaluate(() => {
    const host = document.querySelector("#help-search-results");
    return {
      resultsVisible: host ? !host.hidden : null,
      resultCount: host ? host.querySelectorAll("a, li, [role=option]").length : 0,
      resultText: host ? (host.innerText || "").replace(/\s+/g, " ").trim().slice(0, 200) : null,
      docOverX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    };
  });
  await page.screenshot({ path: `${OUT}l20-help-search-${tag}.png` });
  console.log(`help-search ${tag}`, JSON.stringify(m));
  check(`help-search-bn-${tag}-results`, m.resultsVisible && m.resultCount > 0, JSON.stringify(m));
  check(`help-search-bn-${tag}-no-overflow`, !m.docOverX, `overX=${m.docOverX}`);
  out.pageErrors.push(...errors.map((e) => `help-${tag}: ${e}`));
  await ctx.close();
}
await helpSearch("bn", 1280, "bn-1280", "ফেরত");
await helpSearch("bn", 390, "bn-390", "ফেরত");

// ---------- I. fresh-eyes: DS Centre EN+BN ----------
async function dsCentre(lang, w, tag) {
  const { ctx, page, errors } = await newPage(browser, w, lang, sellerTok);
  await gotoSettled(page, "/commerce.html?view=seller&tab=ds-centre", 4000);
  const m = await page.evaluate(() => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
    const main = document.querySelector("#suite-main");
    const latin = [...(main?.querySelectorAll("*") || [])].filter((e) => e.children.length === 0 && /[A-Za-z]{4,}/.test(e.textContent || "")).map((e) => norm(e.textContent)).filter((t) => t.length < 90);
    return {
      h2: norm(main?.querySelector("h2")?.textContent),
      subTabs: [...(main?.querySelectorAll(".pdp-shortcuts a, a.quiet") || [])].map((a) => norm(a.textContent)),
      latinLeaves: [...new Set(latin)].slice(0, 40),
      docOverX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    };
  });
  await page.screenshot({ path: `${OUT}l20-ds-centre-${tag}.png` });
  console.log(`ds ${tag}`, JSON.stringify(m));
  check(`ds-centre-${tag}-no-overflow`, !m.docOverX, `overX=${m.docOverX}`);
  out.pageErrors.push(...errors.map((e) => `ds-${tag}: ${e}`));
  await ctx.close();
}
await dsCentre("en", 1280, "en-1280");
await dsCentre("bn", 1280, "bn-1280");
await dsCentre("en", 390, "en-390");
await dsCentre("bn", 390, "bn-390");

// ---------- J. search paint watch (5 loads) ----------
{
  const times = [];
  for (let i = 0; i < 5; i++) {
    const { ctx, page, errors } = await newPage(browser, 1280, "en", null);
    const t0 = Date.now();
    await page.goto(`${B}/commerce.html?view=search&q=sneakers`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#search-grid .rich-card", { timeout: 15000 }).catch(() => null);
    times.push(Date.now() - t0);
    out.pageErrors.push(...errors.map((e) => `paint-${i}: ${e}`));
    await ctx.close();
  }
  times.sort((a, b) => a - b);
  const median = times[2];
  console.log("search paint times", JSON.stringify(times), "median", median);
  check("watch-search-paint", median < 1500, `median=${median}ms times=${times.join(",")}`);
}

await closeBrowser(browser);
saveJson("l20-verify.json", out);
const fails = out.checks.filter((c) => !c.pass);
console.log(`\nTOTAL ${out.checks.length} checks, ${fails.length} FAIL, pageErrors=${out.pageErrors.length}`);
for (const f of fails) console.log("FAIL:", f.name, "::", f.detail);
for (const e of out.pageErrors) console.log("PAGEERROR:", e);
process.exit(fails.length ? 1 : 0);
