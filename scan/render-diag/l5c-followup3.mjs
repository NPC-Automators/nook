// L5-C run 3 (AUDIT ONLY): remainder after run-2 crash — protection tabs,
// IPR lookup, affiliate 731, seller low-stock counts, coupon edit, order track.
import { chromium } from "playwright-core";
import fs from "fs";
const DIR = "/home/hatch/workspace/nook/scan/render-diag/";
const BASE = "http://127.0.0.1:3000";
const R = { started: new Date().toISOString(), pages: {}, notes: [], errors: [] };
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
async function state(pg) {
  return await pg.evaluate(() => {
    const main = document.querySelector("#suite-main") || document.querySelector("main") || document.body;
    const txt = (main.innerText ?? "").replace(/\s+/g, " ").trim();
    return { url: location.href, title: document.title, h1: document.querySelector("h1")?.innerText?.trim() ?? "",
      h2s: [...document.querySelectorAll("h2")].map((h) => h.innerText.trim()).slice(0, 12),
      textLen: txt.length, text: txt.slice(0, 2200),
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  });
}
async function shot(pg, n) { await pg.screenshot({ path: DIR + n + ".png" }).catch(() => {}); }

const bctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
// Protection tabs via in-page click by exact text within #suite-main
{
  const pg = await bctx.newPage();
  await pg.goto(BASE + "/commerce.html?view=protection", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3000);
  const tabs = await pg.evaluate(() => [...document.querySelectorAll("#suite-main button, #suite-main a")].map((b) => (b.innerText || "").trim()).filter((t) => /shipping|returns|payments/i.test(t)));
  R.notes.push({ protectionTabsInMain: tabs });
  for (const label of [...new Set(tabs)]) {
    await pg.evaluate((lbl) => {
      const el = [...document.querySelectorAll("#suite-main button, #suite-main a")].find((b) => (b.innerText || "").trim() === lbl);
      if (el) el.click();
    }, label);
    await pg.waitForTimeout(1200);
    R.notes.push({ ["protectionTab:" + label]: await pg.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 1000)) });
  }
  console.log("protection:", JSON.stringify(R.notes).slice(0, 900));
  await shot(pg, "l5c3-protection-afterclick-1280");
  await pg.close();
}
// IPR lookup proper
{
  const pg = await bctx.newPage();
  await pg.goto(BASE + "/commerce.html?view=ipr", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3000);
  R.notes.push({ iprInputs: await pg.evaluate(() => [...document.querySelectorAll("#suite-main input, #suite-main select, #suite-main button")].map((el) => ({ tag: el.tagName, type: el.type, name: el.name, ph: el.placeholder, txt: (el.innerText || "").trim().slice(0, 40) }))) });
  const lookup = await pg.$("#suite-main input[placeholder*='NK-IPR' i], #suite-main input[name*='ref' i], #suite-main input[placeholder*='reference' i]");
  if (lookup) {
    await lookup.fill("NK-IPR-0000");
    await lookup.press("Enter").catch(() => {});
    await pg.waitForTimeout(2500);
    R.notes.push({ iprLookupFakeRef: await pg.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 1200)) });
    await shot(pg, "l5c3-ipr-lookup-1280");
    console.log("ipr lookup done");
  } else R.notes.push({ iprLookupFakeRef: "NO LOOKUP INPUT FOUND" });
  await pg.close();
}
// affiliate 731 + Under-500 visible heading + home 390 nav overflow comparison
{
  const pg = await bctx.newPage();
  await pg.goto(BASE + "/commerce.html?view=affiliate", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3000);
  R.notes.push({ affiliate731: await pg.evaluate(() => {
    const els = [...document.querySelectorAll("#suite-main *")].filter((e) => /731 listings/.test(e.textContent ?? "") && e.children.length < 4);
    return els.slice(0, 3).map((e) => ({ tag: e.tagName, txt: (e.innerText || "").slice(0, 200) }));
  }) });
  await pg.goto(BASE + "/", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(5000);
  R.notes.push({ under500Heading: await pg.evaluate(() => {
    const els = [...document.querySelectorAll("h2, h3")].map((h) => h.innerText.trim());
    return { headings: els.filter((h) => /Under|500|Bargain/i.test(h)), bargainRailText: (document.querySelector("#bargain-rail")?.parentElement?.innerText ?? "").replace(/\s+/g, " ").slice(0, 300) };
  }) });
  await pg.setViewportSize({ width: 390, height: 900 });
  await pg.waitForTimeout(1500);
  R.notes.push({ home390overflow: await pg.evaluate(() => ({ scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth })) });
  await pg.close();
  console.log("affiliate/under500:", JSON.stringify(R.notes.slice(-2)).slice(0, 700));
}
await bctx.close();

// seller
const sctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const sp = await sctx.newPage();
await sp.goto(BASE + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await sp.waitForTimeout(2500);
const db = await sp.$('[data-do="seller-demo-login"]');
if (db) { await db.click(); await sp.waitForTimeout(4000); }
await sp.close();
{
  const pg = await sctx.newPage();
  await pg.goto(BASE + "/commerce.html?view=seller&tab=inventory", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3500);
  const invAll = await pg.evaluate(() => (document.querySelector(".seller-content")?.innerText ?? "").match(/(\d+) results/)?.[0] ?? "");
  const lowBtn = await pg.$(".seller-content button:has-text('Low stock'), .seller-content label:has-text('Low stock')");
  let invLow = "NO LOW-STOCK CONTROL FOUND";
  if (lowBtn) {
    await lowBtn.click().catch(() => {}); await pg.waitForTimeout(1500);
    const apply = await pg.$(".seller-content button:has-text('Apply')");
    if (apply) { await apply.click().catch(() => {}); await pg.waitForTimeout(2000); }
    invLow = await pg.evaluate(() => ({ resultsLine: (document.querySelector(".seller-content")?.innerText ?? "").match(/(\d+) results/)?.[0] ?? "", rows: document.querySelectorAll(".seller-content table tbody tr").length, head: (document.querySelector(".seller-content")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 350) }));
  }
  await pg.goto(BASE + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3500);
  const prodChips = await pg.evaluate(() => (document.querySelector(".seller-content")?.innerText ?? "").match(/Active: \d+.*?Out of stock: \d+/)?.[0] ?? "");
  // products status filter is a <select>? inspect
  const prodFilter = await pg.evaluate(() => [...document.querySelectorAll(".seller-content select")].map((s) => ({ name: s.name, opts: [...s.options].map((o) => o.textContent.trim()) })));
  let prodLow = null;
  const sel = await pg.$(".seller-content select");
  if (sel) {
    const opts = await pg.evaluate(() => [...document.querySelectorAll(".seller-content select")].flatMap((s) => [...s.options].map((o) => o.value)));
    // try selecting a low-stock value if present
    const lowVal = opts.find((v) => /low/i.test(v));
    if (lowVal) {
      await pg.evaluate((v) => { const s = [...document.querySelectorAll(".seller-content select")].find((x) => [...x.options].some((o) => o.value === v)); if (s) { s.value = v; s.dispatchEvent(new Event("change", { bubbles: true })); } }, lowVal);
      await pg.waitForTimeout(2000);
      prodLow = await pg.evaluate(() => ({ rows: document.querySelectorAll(".seller-content table tbody tr").length, head: (document.querySelector(".seller-content")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 350) }));
    }
  }
  R.notes.push({ followupA_counts: { invAll, invLow, prodChips, prodFilter, prodLow } });
  console.log("FUP-A:", JSON.stringify(R.notes.at(-1).followupA_counts).slice(0, 800));
  await shot(pg, "l5c3-products-lowstock-1280");
  await pg.close();
}
{
  const pg = await sctx.newPage();
  await pg.goto(BASE + "/commerce.html?view=seller&tab=promotions&sub=coupons", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3500);
  const info = await pg.evaluate(() => ({ btns: [...document.querySelectorAll(".seller-content button")].map((b) => (b.innerText || "").trim()).filter(Boolean), rows: document.querySelectorAll(".seller-content table tbody tr").length, text: (document.querySelector(".seller-content")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 1000) }));
  R.notes.push({ promoCoupons: info });
  console.log("promo coupons:", JSON.stringify(info).slice(0, 500));
  const editBtn = await pg.$(".seller-content button:has-text('Edit')");
  if (editBtn) {
    await editBtn.click(); await pg.waitForTimeout(2500);
    R.notes.push({ couponEditModal: await pg.evaluate(() => {
      const dlg = document.querySelector("dialog[open], .modal.open, [role='dialog']");
      const sels = [...document.querySelectorAll("select")].map((s) => ({ name: s.name || s.id, options: s.options.length, first5: [...s.options].slice(0, 5).map((o) => o.textContent.trim()) }));
      return { dialogOpen: !!dlg, text: (dlg?.innerText ?? "").slice(0, 1000), selects: sels };
    }) });
    await shot(pg, "l5c3-coupon-edit-1280");
    console.log("coupon edit:", JSON.stringify(R.notes.at(-1).couponEditModal).slice(0, 700));
  } else R.notes.push({ couponEditModal: "NO EDIT BUTTON on promotions/coupons" });
  await pg.close();
}
{
  const pg = await sctx.newPage();
  await pg.goto(BASE + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3500);
  const nums = await pg.evaluate(() => [...new Set([...(document.querySelector(".seller-content")?.innerText ?? "").matchAll(/NK-\d+-\d+/g)].map((m) => m[0]))].slice(0, 3));
  R.notes.push({ sellerOrderNums: nums });
  if (nums[0]) {
    await pg.goto(`${BASE}/commerce.html?view=order&id=${nums[0]}`, { waitUntil: "domcontentloaded" });
    await pg.waitForTimeout(3500);
    const s = await state(pg);
    R.pages["order-loggedin@1280"] = s;
    R.notes.push({ orderLoggedinText: s.text.slice(0, 1500) });
    await shot(pg, "l5c3-order-loggedin-1280");
    console.log("order loggedin:", nums[0], "h1=", s.h1, "len=", s.textLen);
    const track = await pg.$("#suite-main button:has-text('Track order')");
    if (track) { await track.click(); await pg.waitForTimeout(2500);
      R.notes.push({ trackAfterClick: await pg.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 1500)) });
      await shot(pg, "l5c3-order-tracked-1280");
      console.log("track clicked");
    } else R.notes.push({ trackAfterClick: "NO TRACK BUTTON" });
  }
  await pg.close();
}
await sctx.close();
await browser.close();
fs.writeFileSync(DIR + "l5c-followup3.json", JSON.stringify(R, null, 2));
console.log("DONE3 pages:", Object.keys(R.pages).length);
