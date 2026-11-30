// L25 F2 verify: coupon confirm, big-image validation, UUID short names, dept choice,
// variant stock same-edit, fee copy, 44h targets, headline persist, close x, reply BN.
// Real Chromium (headless_shell-1148), local :3000. Demo seller only; test data cleaned via API/UI.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 25, fix: "F2-seller", errors: [], v: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
async function sellerCtx(w = 1280, lang = "en") {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(({ t, l }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: STOK, l: lang });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
  return { ctx, page };
}
const dlgInfo = async (page) => page.evaluate(() => {
  const d = document.querySelector("dialog[open]");
  if (!d) return null;
  const x = d.querySelector(".icon-button");
  const xr = x?.getBoundingClientRect();
  return { title: (d.querySelector("h2")?.innerText ?? "").trim().slice(0, 90), closeX: x ? { w: Math.round(xr.width), h: Math.round(xr.height) } : null, btns: [...d.querySelectorAll("button")].map((b) => b.innerText.trim().slice(0, 30)) };
});
const toast = async (page) => page.evaluate(() => document.querySelector("#suite-toast")?.innerText?.slice(0, 220) ?? "");

// ---------- 1. coupon delete confirm ----------
{
  const { ctx, page } = await sellerCtx();
  await page.goto(B + "/commerce.html?view=seller&tab=promotions", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /create coupon/i.test(x.innerText || "")); b?.click(); });
  await sleep(1200);
  const code = "L25F2A" + String(Math.floor(Math.random() * 900 + 100));
  const f = async (n, v) => { const el = await page.$(`dialog[open] [name="${n}"]`); if (el) { await el.fill(v); return true; } return false; };
  await f("code", code); await f("percent", "10");
  await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /save coupon/i.test(x.innerText || "")); b?.click(); });
  await sleep(3000);
  const inApi = async () => JSON.stringify((await api("GET", "/seller/coupons", STOK)).j).includes(code);
  const created = await inApi();
  // click Delete -> confirm modal must appear, coupon must survive until confirmed
  await page.evaluate((cd) => {
    const row = [...document.querySelectorAll("#suite-main table tr")].find((r) => r.innerText.includes(cd));
    [...row.querySelectorAll("button")].find((x) => /delete/i.test(x.innerText || ""))?.click();
  }, code);
  await sleep(1500);
  const modal1 = await dlgInfo(page);
  const stillThereAfterModal = await inApi();
  // dismiss via x -> coupon stays
  await page.evaluate(() => document.querySelector("#suite-dialog .icon-button")?.click());
  await sleep(1200);
  const stillThereAfterDismiss = await inApi();
  // delete again -> confirm -> gone
  await page.evaluate((cd) => {
    const row = [...document.querySelectorAll("#suite-main table tr")].find((r) => r.innerText.includes(cd));
    [...row.querySelectorAll("button")].find((x) => /delete/i.test(x.innerText || ""))?.click();
  }, code);
  await sleep(1500);
  const modal2 = await dlgInfo(page);
  await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /delete coupon/i.test(x.innerText || "")); b?.click(); });
  await sleep(3000);
  const goneAfterConfirm = !(await inApi());
  out.v.couponDelete = { created, modalOnDelete: modal1?.title ?? null, stillThereAfterModal, stillThereAfterDismiss, modal2Title: modal2?.title ?? null, goneAfterConfirm, toast: await toast(page) };
  console.log("coupon:", JSON.stringify(out.v.couponDelete));
  await ctx.close();
}

// ---------- 2. big image at-selection + 3. UUIDs + 4. dept + 5. variants ----------
{
  const { ctx, page } = await sellerCtx();
  await page.goto(B + "/commerce.html?view=seller&tab=verification", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.v.uuids = await page.evaluate(() => {
    const txt = document.querySelector("#suite-main")?.innerText ?? "";
    const full = txt.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? [];
    const short = txt.match(/[0-9a-f]{8}…\.(png|mp4|jpg|jpeg|webp)/gi) ?? [];
    return { fullUuidCount: full.length, shortFormCount: short.length, shortSamples: short.slice(0, 4) };
  });
  console.log("uuids:", JSON.stringify(out.v.uuids));
  await page.goto(B + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  await page.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
  await sleep(1500);
  out.v.deptDefault = await page.evaluate(() => {
    const sel = document.querySelector('dialog[open] select[name="category"]');
    const sub = document.querySelector('dialog[open] select[name="subcategory"]');
    return sel ? { firstValue: sel.options[0]?.value, firstText: sel.options[0]?.textContent?.trim(), selectedValue: sel.value, subFirst: sub?.options[0]?.textContent?.trim() ?? null } : { noSelect: true };
  });
  const fill = async (n, v) => { const el = await page.$(`dialog[open] [name="${n}"]`); if (el) { await el.fill(v); return true; } return false; };
  await fill("name", "L25F2 No Dept Widget");
  await page.evaluate(() => document.querySelector('[data-ptab-btn="price"]')?.click());
  await sleep(500);
  await fill("price", "499");
  // save WITHOUT choosing a department -> must be blocked
  await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /save/i.test(x.innerText || "")); b?.click(); });
  await sleep(2500);
  const list1 = await api("GET", "/seller/products?per_page=100", STOK);
  const blocked = !(JSON.stringify(list1.j).includes("L25F2 No Dept Widget"));
  out.v.deptBlocked = { dialogStillOpen: await page.evaluate(() => !!document.querySelector("dialog[open]")), toast: await toast(page), blocked };
  // big image at-selection on the same open wizard
  await page.evaluate(() => document.querySelector('[data-ptab-btn="basic"]')?.click());
  await sleep(500);
  const fi = await page.$('dialog[open] input[type="file"][name="photoFile"]');
  if (fi) await fi.setInputFiles("/tmp/l24b-big.png");
  await sleep(1200);
  out.v.bigImage = await page.evaluate(() => {
    const err = document.querySelector("dialog[open] [data-photo-error]");
    const inp = document.querySelector('dialog[open] input[name="photoFile"]');
    return { errorVisible: err ? !err.hidden : null, errorText: err?.textContent?.slice(0, 140) ?? null, filesAttached: inp?.files?.length ?? -1 };
  });
  console.log("dept/big:", JSON.stringify({ dept: out.v.deptDefault, blocked: out.v.deptBlocked, big: out.v.bigImage }));
  // choose department explicitly + small image + variants in the SAME edit
  await page.evaluate(() => { const s = document.querySelector('dialog[open] select[name="category"]'); if (s) { s.value = "women"; s.dispatchEvent(new Event("change", { bubbles: true })); } });
  await sleep(600);
  const fi2 = await page.$('dialog[open] input[type="file"][name="photoFile"]');
  if (fi2) await fi2.setInputFiles("/tmp/l24b-test.png");
  await sleep(800);
  out.v.smallImage = await page.evaluate(() => {
    const err = document.querySelector("dialog[open] [data-photo-error]");
    const inp = document.querySelector('dialog[open] input[name="photoFile"]');
    return { errorVisible: err ? !err.hidden : null, filesAttached: inp?.files?.length ?? -1, fileName: inp?.files?.[0]?.name ?? null };
  });
  await page.evaluate(() => document.querySelector('[data-ptab-btn="price"]')?.click());
  await sleep(500);
  await fill("vname0", "Size");
  await fill("vopts0", "S, M, L");
  await sleep(800);
  out.v.variantSameEdit = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]");
    return { stockInputs: [...d.querySelectorAll('input[name^="vs_"]')].map((i) => i.name), hasFieldset: /Stock & price per variant/.test(d.innerText) };
  });
  const setS = await page.evaluate(() => { const i = document.querySelector('dialog[open] input[name="vs_Size:S"]'); if (i) { i.value = "7"; i.dispatchEvent(new Event("input", { bubbles: true })); return true; } return false; });
  await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /save/i.test(x.innerText || "")); b?.click(); });
  await sleep(4000);
  out.v.variantSaveToast = await toast(page);
  const list2 = await api("GET", "/seller/products?per_page=100", STOK);
  const items = list2.j.data?.items ?? list2.j.items ?? list2.j.data ?? [];
  const mine = (Array.isArray(items) ? items : []).find((p) => p.name === "L25F2 No Dept Widget");
  let det = null;
  if (mine?.id) det = (await api("GET", "/seller/products/" + encodeURIComponent(mine.id), STOK)).j.data ?? {};
  out.v.variantProduct = { setS, product: mine ? { id: mine.id, category: mine.category, sub: mine.sub, status: mine.status } : null, detailVariants: det?.variants ?? null, detailImages: det?.images ?? null };
  console.log("variant:", JSON.stringify(out.v.variantProduct).slice(0, 700));
  if (mine?.id) { const d = await api("DELETE", "/seller/products/" + encodeURIComponent(mine.id), STOK); out.v.variantProduct.cleanupDelete = d.status; }
  await page.screenshot({ path: OUT + "l25fix2-wizard-1280.png" });
  await ctx.close();
}

// ---------- 6. fee copy + 7. 44h census + 8. headline + 9. close x + 10. reply BN ----------
{
  const { ctx, page } = await sellerCtx();
  await page.goto(B + "/commerce.html?view=seller&tab=finances", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.v.feeCopy = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    return { hasAfterRefunds: t.includes("after refunds"), lines: t.split("\n").filter((l) => /5%|fee/i.test(l)).slice(0, 6) };
  });
  const smallIn = async (sel) => page.evaluate((s) => [...document.querySelectorAll(s)].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.height < 44; }).map((el) => ({ tag: el.tagName, name: el.name || (el.innerText || "").trim().slice(0, 30), h: Math.round(el.getBoundingClientRect().height) })), sel);
  await page.goto(B + "/commerce.html?view=seller&tab=store-profile", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.v.census = {};
  out.v.census.storeProfileForm = await smallIn(".seller-content form input, .seller-content form select, .seller-content form textarea, .seller-content form button");
  out.v.census.sidebar = await page.evaluate(() => [...document.querySelectorAll(".seller-sidebar nav a")].filter((el) => { const r = el.getBoundingClientRect(); return r.height > 0 && r.height < 44; }).map((el) => ({ txt: el.innerText.trim().slice(0, 25), h: Math.round(el.getBoundingClientRect().height) })));
  // headline persist
  const setHl = await page.evaluate(() => { const i = document.querySelector('#suite-main input[name="headline"]'); if (i) { i.value = "L25F2 Headline Test"; i.dispatchEvent(new Event("input", { bubbles: true })); return true; } return false; });
  await page.evaluate(() => { const b = [...document.querySelectorAll('#suite-main button')].find((x) => /save store profile/i.test(x.innerText || "")); b?.click(); });
  await sleep(3000);
  out.v.headline = await page.evaluate((sh) => {
    const extras = JSON.parse(localStorage.getItem("seller-store") ?? "{}");
    return { setHl: sh, inputAfterSave: document.querySelector('#suite-main input[name="headline"]')?.value ?? null, extrasHeadline: extras.headline ?? null, noteMentionsHeadline: (document.querySelector("#suite-main")?.innerText ?? "").includes("headline are saved in this browser only") };
  }, setHl);
  // restore headline to blank
  await page.evaluate(() => { const i = document.querySelector('#suite-main input[name="headline"]'); if (i) { i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); } });
  await page.evaluate(() => { const b = [...document.querySelectorAll('#suite-main button')].find((x) => /save store profile/i.test(x.innerText || "")); b?.click(); });
  await sleep(2000);
  await page.goto(B + "/commerce.html?view=seller&tab=settings", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.v.census.settings = await smallIn(".seller-content input, .seller-content select, .seller-content button");
  await page.goto(B + "/commerce.html?view=seller&tab=verification", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.v.census.verification = await smallIn(".seller-content input, .seller-content select, .seller-content button");
  await page.goto(B + "/commerce.html?view=seller&tab=overview", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.v.census.overview = await smallIn(".seller-content a, .seller-content button");
  await page.goto(B + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.v.census.orders = await smallIn(".seller-content input, .seller-content select, .seller-content button");
  await page.goto(B + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.v.census.productsView = await page.evaluate(() => [...document.querySelectorAll(".seller-content table a")].filter((a) => /view/i.test(a.innerText || "")).slice(0, 4).map((a) => ({ txt: a.innerText.trim(), h: Math.round(a.getBoundingClientRect().height), w: Math.round(a.getBoundingClientRect().width) })));
  out.v.census.productsSmall = await smallIn(".seller-content input, .seller-content select, .seller-content button, .seller-content table a");
  // close x @1280 in wizard
  await page.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
  await sleep(1500);
  out.v.closeX1280 = await dlgInfo(page);
  await page.evaluate(() => document.querySelector("#suite-dialog .icon-button")?.click());
  await sleep(600);
  console.log("fee/headline/census/closeX:", JSON.stringify({ fee: out.v.feeCopy, headline: out.v.headline, closeX: out.v.closeX1280 }).slice(0, 800));
  console.log("census:", JSON.stringify(out.v.census).slice(0, 1500));
  await ctx.close();
  // reply-time options in BN
  const bn = await sellerCtx(1280, "bn");
  await bn.page.goto(B + "/commerce.html?view=seller&tab=store-profile", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.v.replyBn = await bn.page.evaluate(() => [...document.querySelectorAll('#suite-main select[name="reply"] option')].map((o) => o.textContent.trim()));
  await bn.ctx.close();
  console.log("replyBn:", JSON.stringify(out.v.replyBn));
}
fs.writeFileSync(OUT + "l25fix2-verify.json", JSON.stringify(out, null, 2));
console.log("L25-F2-VERIFY DONE errors:", JSON.stringify(out.errors));
await browser.close();
