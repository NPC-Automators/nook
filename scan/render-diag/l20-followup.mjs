// l20-followup.mjs — corrected re-checks of the 9 l20-verify FAILs (all suspected
// probe bugs): (1) BN P0 pair selector missed "নিবন্ধন করুন"; (2) Eva FAB is
// #eva-widget .eva-pill, not .eva-fab; (3) BN date regex missed নভে (Nov);
// (4) EN order-detail criteria wrongly asserted BN-only rules.
import fs from "node:fs";
import { OUT, B, sleep, loginToken, launch, closeBrowser, newPage, gotoSettled, saveJson } from "./f100-l1-w4-lib.mjs";

const API = "http://127.0.0.1:3001";
const out = { checks: [], pageErrors: [] };
const check = (name, pass, detail) => { out.checks.push({ name, pass, detail }); console.log((pass ? "PASS" : "FAIL") + " " + name + " :: " + detail); };
const browser = await launch();
const sellerTok = await loginToken();
const buyerTok = await loginToken("esc-test-buyer@nook.demo", "EscTest-2026!");

// ---------- 1. P0 BN pair, corrected selector ----------
{
  const { ctx, page, errors } = await newPage(browser, 390, "bn", null);
  await gotoSettled(page, "/commerce.html?view=seller", 3500);
  const m = await page.evaluate(() => {
    const btns = [...document.querySelectorAll(".seller-landing-demo .solid, a.solid, button.solid")].filter((b) => /সাইন ইন|নিবন্ধন/.test(b.textContent || ""));
    return btns.slice(0, 2).map((b) => { const r = b.getBoundingClientRect(); return { t: b.textContent.trim().slice(0, 24), w: Math.round(r.width), h: Math.round(r.height), y: Math.round(r.y), x: Math.round(r.x) }; });
  });
  console.log("p0 bn corrected", JSON.stringify(m));
  check("p0-bn-pair-equal", m.length === 2 && m[0].w === m[1].w && m[0].h === m[1].h && m[0].y === m[1].y && Math.abs((m[1].x - (m[0].x + m[0].w)) - 10) <= 2, JSON.stringify(m));
  out.pageErrors.push(...errors.map((e) => `p0-bn: ${e}`));
  await ctx.close();
}

// ---------- 2. Eva pill #eva-widget .eva-pill, 4 combos ----------
async function eva(lang, w, tag) {
  const { ctx, page, errors } = await newPage(browser, w, lang, buyerTok);
  await gotoSettled(page, "/commerce.html?view=account&tab=settings", 3500);
  await sleep(400);
  const m = await page.evaluate(() => {
    const pill = document.querySelector("#eva-widget .eva-pill");
    if (!pill) return { pill: null };
    const r = pill.getBoundingClientRect();
    const cs = getComputedStyle(pill);
    const visible = r.width > 0 && r.height > 0 && cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity) > 0;
    if (!visible) return { pill: "hidden-by-design", display: cs.display, visibility: cs.visibility };
    const leaves = [...document.querySelectorAll("#suite-main p, #suite-main h2, #suite-main h3, #suite-main small, #suite-main legend, #suite-main label")].filter((e) => e.children.length === 0 && (e.textContent || "").trim());
    const covered = leaves.filter((e) => {
      const b = e.getBoundingClientRect();
      return b.width > 0 && b.bottom > r.top && b.top < r.bottom && b.right > r.left && b.left < r.right;
    }).map((e) => e.textContent.trim().slice(0, 40));
    return { pillRect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }, covered };
  });
  console.log(`eva ${tag}`, JSON.stringify(m));
  check(`eva-${tag}-no-cover`, m.pill === "hidden-by-design" || (m.pillRect && m.covered.length === 0), JSON.stringify(m));
  out.pageErrors.push(...errors.map((e) => `eva-${tag}: ${e}`));
  await ctx.close();
}
await eva("en", 1280, "en-1280");
await eva("bn", 1280, "bn-1280");
await eva("en", 390, "en-390");
await eva("bn", 390, "bn-390");

// ---------- 3. order detail BN date, corrected month regex ----------
{
  const r = await fetch(`${API}/api/v1/orders`, { headers: { Authorization: `Bearer ${buyerTok}` } });
  const j = await r.json();
  const list = j.data || j.items || [];
  const o = list.find((x) => x.order_number === "NK-20261130-0022");
  const { ctx, page, errors } = await newPage(browser, 1280, "bn", buyerTok);
  await gotoSettled(page, `/commerce.html?view=order&id=${o.id}`, 3500);
  const m = await page.evaluate(() => {
    const txt = document.querySelector("#suite-main")?.innerText || "";
    const dateLine = (txt.match(/Demo Store · [^\n]+/) || [null])[0];
    return { dateLine, hasBnMonth: /নভে|ডিসে|জানু|ফেব্রু|মার্চ|এপ্রিল|মে|জুন|জুলাই|আগ|সেপ্ট|অক্টো/.test(txt), hasEnMonth: /\b(Nov|Dec|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct)\s+\d{1,2}/.test(txt) };
  });
  console.log("order bn date", JSON.stringify(m));
  check("order-detail-bn-date", !!m.dateLine && m.hasBnMonth && !m.hasEnMonth, JSON.stringify(m));
  out.pageErrors.push(...errors.map((e) => `order-bn-date: ${e}`));
  await ctx.close();
}

// ---------- 4. EN order detail, corrected criteria ----------
{
  const r = await fetch(`${API}/api/v1/orders`, { headers: { Authorization: `Bearer ${buyerTok}` } });
  const j = await r.json();
  const list = j.data || j.items || [];
  const o = list.find((x) => x.order_number === "NK-20261130-0022");
  const { ctx, page, errors } = await newPage(browser, 1280, "en", buyerTok);
  await gotoSettled(page, `/commerce.html?view=order&id=${o.id}`, 3500);
  const m = await page.evaluate(() => {
    const txt = document.querySelector("#suite-main")?.innerText || "";
    return { hasOrderNo: txt.includes("NK-20261130-0022"), hasTrackingSection: /Tracking/.test(txt), timelineItems: document.querySelectorAll("#suite-main [class*=timeline] li, #suite-main [class*=track] li").length, docOverX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 };
  });
  console.log("order en corrected", JSON.stringify(m));
  check("order-detail-en", m.hasOrderNo && m.hasTrackingSection && m.timelineItems >= 1 && !m.docOverX, JSON.stringify(m));
  out.pageErrors.push(...errors.map((e) => `order-en: ${e}`));
  await ctx.close();
}

// ---------- 5. help search BN: does it return results for other BN queries? ----------
async function helpQ(q, tag) {
  const { ctx, page, errors } = await newPage(browser, 1280, "bn", null);
  await gotoSettled(page, "/commerce.html?view=help", 3500);
  await page.evaluate((qq) => {
    const inp = document.querySelector("#help-search");
    if (inp) { inp.focus(); inp.value = qq; inp.dispatchEvent(new Event("input", { bubbles: true })); }
  }, q);
  await sleep(1500);
  const m = await page.evaluate(() => {
    const host = document.querySelector("#help-search-results");
    return { visible: host ? !host.hidden : null, count: host ? host.querySelectorAll("a, li, [role=option]").length : 0, text: host ? (host.innerText || "").replace(/\s+/g, " ").trim().slice(0, 160) : null };
  });
  console.log(`help-search bn "${q}"`, JSON.stringify(m));
  check(`help-search-bn-${tag}`, m.visible && m.count > 0 && !/মেলেনি/.test(m.text || ""), JSON.stringify(m));
  out.pageErrors.push(...errors.map((e) => `help-${tag}: ${e}`));
  await ctx.close();
}
await helpQ("অর্ডার", "order");
await helpQ("কুপন", "coupon");
await helpQ("ডেলিভারি", "delivery");

await closeBrowser(browser);
saveJson("l20-followup.json", out);
const fails = out.checks.filter((c) => !c.pass);
console.log(`\nTOTAL ${out.checks.length} checks, ${fails.length} FAIL, pageErrors=${out.pageErrors.length}`);
for (const f of fails) console.log("FAIL:", f.name, "::", f.detail);
for (const e of out.pageErrors) console.log("PAGEERROR:", e);
process.exit(fails.length ? 1 : 0);
