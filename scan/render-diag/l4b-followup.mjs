// L4-B follow-up: disputes sub-tab, sale modal, coupon share modal,
// product create with a VALID (dept, sub) pair, finances volatility.
import { chromium } from "playwright-core";
import fs from "fs";

const DIR = "/home/hatch/workspace/nook/scan/render-diag/";
const BASE = "http://127.0.0.1:3000";
const R = { deep: {}, errors: [] };
const seen = new Set();
const noteErr = (s) => { const k = s.slice(0, 150); if (!seen.has(k)) { seen.add(k); R.errors.push(s.slice(0, 300)); } };

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => noteErr("PAGEERROR: " + String(e).split("\n")[0]));
page.on("console", (m) => { if (m.type() === "error" && !/huggingface|favicon/i.test(m.text())) noteErr("CONSOLE: " + m.text().slice(0, 200)); });
const shot = async (n) => { await page.screenshot({ path: DIR + n + ".png" }).catch(() => {}); };
const state = async () => await page.evaluate(() => {
  const c = document.querySelector(".seller-content");
  const dlg = document.querySelector("dialog[open]") || document.querySelector("[role='dialog']");
  return { contentText: c ? c.innerText.replace(/\s+/g, " ").slice(0, 2500) : "",
    modalText: dlg ? dlg.innerText.replace(/\s+/g, " ").slice(0, 1800) : "",
    modalTag: dlg ? dlg.tagName + "." + String(dlg.className).slice(0, 60) : null,
    notify: (document.querySelector(".notify, .toast, [role='status']")?.innerText ?? "").slice(0, 200) };
});

await page.goto(BASE + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(2500);
await page.$eval('[data-do="seller-demo-login"]', (b) => b.click());
await page.waitForTimeout(4000);

// 1. Disputes sub-tab
{
  await page.goto(`${BASE}/commerce.html?view=seller&tab=returns`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);
  const sub = await page.evaluate(() => {
    const els = [...document.querySelectorAll(".seller-content a, .seller-content button")];
    const hit = els.find((e) => /Disputes/.test(e.innerText));
    if (hit) { hit.click(); return hit.innerText.trim() + " href=" + (hit.getAttribute("href") ?? ""); } return null;
  });
  await page.waitForTimeout(2500);
  const list = await state();
  R.deep.disputesTab = { clicked: sub, ...list };
  await shot("l4b-follow-disputes-list-1280");
  const opened = await page.evaluate(() => {
    const b = document.querySelector("[data-do='seller-dispute']");
    if (b) { b.click(); return b.closest("tr")?.innerText.replace(/\s+/g, " | ").slice(0, 200) ?? ""; } return null;
  });
  await page.waitForTimeout(3000);
  const m = await page.evaluate(() => {
    const dlg = document.querySelector("dialog[open]") || document.querySelector("[role='dialog']");
    return { clicked: !!dlg, tag: dlg ? dlg.tagName : null, text: dlg ? dlg.innerText.replace(/\s+/g, " ").slice(0, 2500) : "",
      hasReply: !!document.querySelector("form[data-form='seller-dispute-reply']"),
      hasCounter: !!document.querySelector("form[data-form='seller-dispute-refund']"),
      hasResolve: !!document.querySelector("form[data-form='seller-dispute-accept']"),
      hasReject: !!document.querySelector("form[data-form='seller-dispute-reject']"),
      hasEscalate: !!document.querySelector("[data-do='seller-dispute-escalate']"),
      clock: /5-day/.test(dlg?.innerText ?? "") };
  });
  R.deep.disputeModal = { rowClicked: opened, ...m };
  await shot("l4b-follow-dispute-modal-1280");
  await page.keyboard.press("Escape");
  await page.evaluate(() => document.querySelector("[data-do='modal-close']")?.click());
  await page.waitForTimeout(600);
  console.log("DISPUTE:", JSON.stringify(R.deep.disputeModal).slice(0, 1200));
}

// 2. Sale modal via exact button text
{
  await page.goto(`${BASE}/commerce.html?view=seller&tab=promotions&sub=sale`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2500);
  const clicked = await page.evaluate(() => {
    const b = [...document.querySelectorAll(".seller-content button")].find((x) => /Create store sale/i.test(x.innerText));
    if (b) { b.click(); return b.innerText.trim(); } return null;
  });
  await page.waitForTimeout(1500);
  const m = await page.evaluate(() => {
    const dlg = document.querySelector("dialog[open]") || document.querySelector("[role='dialog']");
    return { open: !!dlg, tag: dlg ? dlg.tagName + "." + String(dlg.className).slice(0, 50) : null,
      text: dlg ? dlg.innerText.replace(/\s+/g, " ").slice(0, 1500) : "",
      selects: dlg ? [...dlg.querySelectorAll("select")].map((s) => ({ name: s.name, opts: [...s.options].map((o) => o.innerText.trim()).slice(0, 50) })) : [] };
  });
  R.deep.saleModal = { clicked, ...m };
  await shot("l4b-follow-sale-modal-1280");
  await page.keyboard.press("Escape");
  await page.evaluate(() => document.querySelector("[data-do='modal-close']")?.click());
  console.log("SALE:", JSON.stringify(m).slice(0, 900));
  fs.writeFileSync(DIR + "l4b-followup.json", JSON.stringify({ ...R, interim: "dispute+sale-done" }, null, 2));
}

// 3. Coupon share modal (create -> share -> delete)
{
  await page.goto(`${BASE}/commerce.html?view=seller&tab=discounts`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);
  await page.$eval("[data-do='seller-coupon-new']", (b) => b.click());
  await page.waitForTimeout(1200);
  const cf = (s) => page.locator("form[data-form='seller-coupon'] " + s);
  await cf("input[name='code']").fill("L4BSHARE10");
  await cf("input[name='percent']").fill("10");
  await cf("input[name='minimum']").fill("0");
  await cf("input[name='maxDiscount']").fill("0");
  await cf("button.solid").click();
  await page.waitForTimeout(3500);
  const shared = await page.evaluate(() => {
    const row = [...document.querySelectorAll("table tbody tr")].find((r) => r.innerText.includes("L4BSHARE10"));
    const b = [...(row?.querySelectorAll("button") ?? [])].find((x) => /share/i.test(x.innerText));
    if (b) { b.click(); return true; } return false;
  });
  await page.waitForTimeout(1500);
  const m = await page.evaluate((sharedFlag) => {
    // find ANY element containing the share heading, report its container
    const all = [...document.querySelectorAll("body *")].filter((e) => e.children.length === 0 && /Share coupon/.test(e.innerText ?? ""));
    const dlg = document.querySelector("dialog[open]");
    const modalDiv = document.querySelector(".suite-modal, .modal, [class*='modal']");
    return { shared: sharedFlag, dialogOpen: !!dlg,
      shareHeadingFound: all.length > 0,
      modalDiv: modalDiv ? modalDiv.tagName + "." + String(modalDiv.className).slice(0, 80) + " visible=" + (modalDiv.offsetParent !== null) : null,
      bodyHasShare: document.body.innerText.includes("Share coupon"),
      snippet: (document.body.innerText.match(/Share coupon.{0,300}/s) ?? [""])[0].replace(/\s+/g, " ") };
  }, shared);
  R.deep.couponShare = m;
  await shot("l4b-follow-coupon-share-1280");
  await page.keyboard.press("Escape");
  await page.evaluate(() => document.querySelector("[data-do='modal-close']")?.click());
  await page.waitForTimeout(500);
  // delete it
  await page.evaluate(() => {
    const row = [...document.querySelectorAll("table tbody tr")].find((r) => r.innerText.includes("L4BSHARE10"));
    [...(row?.querySelectorAll("button") ?? [])].find((x) => /delete/i.test(x.innerText))?.click();
  });
  await page.waitForTimeout(3000);
  R.deep.couponShareDelete = await state();
  console.log("SHARE:", JSON.stringify(m).slice(0, 700));
}

// 4. Product create with VALID pair: phones + Mobile Phones
{
  await page.goto(`${BASE}/commerce.html?view=seller&tab=products`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);
  const chips = await page.evaluate(() => {
    const c = document.querySelector(".seller-content");
    return { chips: (c?.innerText.match(/Active:.*?(?=\n|Product diagnosis)/s) ?? [""])[0].replace(/\s+/g, " ").slice(0, 200),
      pagination: (c?.innerText.match(/results?.{0,80}/s) ?? [""])[0].replace(/\s+/g, " ").slice(0, 160) };
  });
  R.deep.productsChips = chips;
  await page.$eval('button[data-do="seller-product-edit"]', (b) => b.click());
  await page.waitForTimeout(1500);
  const fl = (s) => page.locator("form[data-form='seller-product'] " + s);
  await fl("input[name='name']").fill("L4B Audit Test Phone Case Do Not Buy");
  await fl("input[name='brand']").fill("No Brand");
  await fl("select[name='category']").selectOption("phones");
  await page.waitForTimeout(700);
  const subOpts = await fl("select[name='subcategory']").locator("option").allInnerTexts();
  R.deep.productValidSubOpts = subOpts.slice(0, 30);
  await fl("select[name='subcategory']").selectOption({ label: "Mobile Phones" });
  await fl("input[name='photoFile']").setInputFiles(DIR + "l4b-test-product.png");
  await page.waitForTimeout(600);
  await page.locator("[data-ptab-btn='price']").click();
  await page.waitForTimeout(300);
  await fl("input[name='price']").fill("499");
  await page.locator("[data-ptab-btn='basic']").click();
  await page.waitForTimeout(300);
  await shot("l4b-follow-product-valid-filled-1280");
  await fl("button.solid[type='submit'], button.solid:not([type='button'])").first().click().catch(async () => {
    await page.evaluate(() => document.querySelector("form[data-form='seller-product']")?.requestSubmit());
  });
  await page.waitForTimeout(4500);
  const after = await state();
  R.deep.productValidCreate = { notify: after.notify, modalOpen: after.modalText.length > 0, contentHasTest: after.contentText.includes("L4B Audit Test") };
  await shot("l4b-follow-product-valid-after-1280");
  console.log("PRODUCT-VALID:", JSON.stringify(R.deep.productValidCreate), "subOpts:", JSON.stringify(subOpts.slice(0, 12)));
  if (after.contentText.includes("L4B Audit Test") || after.notify.toLowerCase().includes("created") || after.notify.toLowerCase().includes("saved")) {
    await page.goto(`${BASE}/commerce.html?view=seller&tab=products`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(3000);
    const list = await page.evaluate(() => {
      const row = [...document.querySelectorAll("table tbody tr")].find((r) => r.innerText.includes("L4B Audit Test"));
      return { found: !!row, text: row?.innerText.replace(/\s+/g, " | ").slice(0, 250) ?? "", img: row?.querySelector("img")?.src.slice(0, 100) ?? null };
    });
    R.deep.productValidList = list;
    // open edit to confirm the uploaded image persisted on the product
    if (list.found) {
      await page.evaluate(() => {
        const row = [...document.querySelectorAll("table tbody tr")].find((r) => r.innerText.includes("L4B Audit Test"));
        row?.querySelector("[data-do='seller-product-edit']")?.click();
      });
      await page.waitForTimeout(2000);
      R.deep.productValidEdit = await page.evaluate(() => {
        const f = document.querySelector("form[data-form='seller-product']");
        return { open: !!f, imgs: f ? [...f.querySelectorAll("img")].map((i) => i.src.slice(0, 110)) : [] };
      });
      await shot("l4b-follow-product-valid-edit-1280");
      await page.keyboard.press("Escape");
      await page.evaluate(() => document.querySelector("[data-do='modal-close']")?.click());
      await page.waitForTimeout(600);
      await page.evaluate(() => {
        const row = [...document.querySelectorAll("table tbody tr")].find((r) => r.innerText.includes("L4B Audit Test"));
        [...(row?.querySelectorAll("button") ?? [])].find((x) => /delete/i.test(x.innerText))?.click();
      });
      await page.waitForTimeout(1500);
      const confirmBtn = await page.$("dialog[open] button.solid, [role='dialog'] button.solid");
      if (confirmBtn) { await confirmBtn.click(); await page.waitForTimeout(3000); }
      await page.goto(`${BASE}/commerce.html?view=seller&tab=products`, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(3000);
      R.deep.productValidDelete = await page.evaluate(() => ({ stillThere: (document.querySelector(".seller-content")?.innerText ?? "").includes("L4B Audit Test") }));
    }
    console.log("PRODUCT-VALID-LIST:", JSON.stringify(list), "EDIT:", JSON.stringify(R.deep.productValidEdit), "DEL:", JSON.stringify(R.deep.productValidDelete));
  }
}

// 5. Finances volatility: two loads ~60s apart + notifications count
{
  const readFin = async () => {
    await page.goto(`${BASE}/commerce.html?view=seller&tab=finances`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(3000);
    return await page.evaluate(() => ({
      tiles: [...document.querySelectorAll(".metric-grid .metric")].map((m) => m.innerText.replace(/\s+/g, " ").slice(0, 60)),
      bell: (document.querySelector(".seller-content")?.innerText.match(/Notifications \((\d+)\)/) ?? [])[1] ?? null,
      perOrderRows: document.querySelectorAll(".seller-content table tbody tr").length,
    }));
  };
  R.deep.financesT1 = await readFin();
  await page.waitForTimeout(60000);
  R.deep.financesT2 = await readFin();
  console.log("FIN T1:", JSON.stringify(R.deep.financesT1.tiles));
  console.log("FIN T2:", JSON.stringify(R.deep.financesT2.tiles));
}

R.errors = R.errors;
fs.writeFileSync(DIR + "l4b-followup.json", JSON.stringify(R, null, 2));
console.log("ERRORS:", JSON.stringify(R.errors));
console.log("WROTE l4b-followup.json");
await browser.close();
