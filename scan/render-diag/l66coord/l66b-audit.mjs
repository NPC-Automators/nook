// L66-B seller audit: re-verify Loop 25 F2 seller fixes + fresh seller pass.
// Real Chromium (headless_shell-1148), local :3000. Demo seller only; test
// products/coupons created via UI/API and deleted via real API/UI. No backend changes, no push.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/l66coord/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 66, lane: "B-seller", errors: [], f2reverify: {}, fresh: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
out.demoLogin = demo.status;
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
  return { title: (d.querySelector("h2")?.innerText ?? "").trim().slice(0, 80), text: d.innerText.slice(0, 300), closeX: (() => { const x = d.querySelector(".icon-button"); if (!x) return null; const r = x.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })() };
});

// ---------- F2 re-verify: coupon Delete confirm ----------
{
  const { ctx, page } = await sellerCtx();
  const dialogs = [];
  page.on("dialog", async (d) => { dialogs.push(d.type()); await d.dismiss(); });
  await page.goto(B + "/commerce.html?view=seller&tab=promotions", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const code = "L66B" + String(Math.floor(Math.random() * 900 + 100));
  const created = await api("POST", "/seller/coupons", STOK, { code, percent: 10 });
  out.f2reverify.couponCreateApi = { status: created.status, body: JSON.stringify(created.j).slice(0, 120) };
  await page.reload({ waitUntil: "domcontentloaded" }); await sleep(3500);
  const del = await page.evaluate((cd) => {
    const rows = [...document.querySelectorAll("#suite-main table tr")];
    const row = rows.find((r) => r.innerText.includes(cd));
    if (!row) return { found: false };
    const b = [...row.querySelectorAll("button")].find((x) => /delete/i.test(x.innerText || ""));
    if (!b) return { found: true, btn: false };
    b.click(); return { found: true, btn: true };
  }, code);
  await sleep(1500);
  const modal = await dlgInfo(page);
  const stillBefore = JSON.stringify((await api("GET", "/seller/coupons", STOK)).j).includes(code);
  // dismiss via close X if present, else cancel button
  const dismissed = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]"); if (!d) return false;
    const b = [...d.querySelectorAll("button")].find((x) => /cancel|close/i.test(x.innerText || "") || x.classList.contains("icon-button"));
    if (b) { b.click(); return true; } return false;
  });
  await sleep(1200);
  const stillAfterDismiss = JSON.stringify((await api("GET", "/seller/coupons", STOK)).j).includes(code);
  // now confirm delete for real
  const del2 = await page.evaluate((cd) => {
    const rows = [...document.querySelectorAll("#suite-main table tr")];
    const row = rows.find((r) => r.innerText.includes(cd));
    if (!row) return { found: false };
    const b = [...row.querySelectorAll("button")].find((x) => /delete/i.test(x.innerText || ""));
    if (!b) return { found: true, btn: false };
    b.click(); return { found: true, btn: true };
  }, code);
  await sleep(1500);
  const confirmed = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]"); if (!d) return { modal: false };
    const b = [...d.querySelectorAll("button")].find((x) => /delete|confirm/i.test(x.innerText || ""));
    if (b) { b.click(); return { modal: true, clicked: b.innerText.trim() }; } return { modal: true, clicked: null };
  });
  await sleep(2000);
  const gone = !JSON.stringify((await api("GET", "/seller/coupons", STOK)).j).includes(code);
  out.f2reverify.couponDelete = { ...del, nativeDialogs: dialogs, modal, stillBeforeConfirm: stillBefore, dismissed, stillAfterDismiss, del2, confirmed, goneAfterConfirm: gone };
  await ctx.close();
}

// ---------- F2 re-verify: >5MB at-selection + UUID short forms + dept-required + variant stock + fee + headline + reply-time + 44px census ----------
{
  const { ctx, page } = await sellerCtx();
  await page.goto(B + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  // open Add product wizard
  const opened = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /add product|new product/i.test(x.innerText || "")); if (b) { b.click(); return b.innerText.trim(); } return null; });
  await sleep(1500);
  const wizard = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]");
    if (!d) return { open: false };
    const deptSel = d.querySelector("select[name='category'], select[name='department']");
    const subSel = d.querySelector("select[name='sub'], select[name='subcategory']");
    return { open: true, deptValue: deptSel?.value ?? null, deptFirstOption: deptSel?.options?.[0]?.text ?? null, deptOptions: deptSel ? [...deptSel.options].slice(0, 3).map((o) => o.text) : [], subText: subSel?.options?.[0]?.text ?? null, photoError: !!d.querySelector("[data-photo-error]") };
  });
  out.f2reverify.wizardDept = { opened, ...wizard };
  // variant stock same-edit: type vname/vopts, check vs_ inputs appear in same edit
  const variant = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]"); if (!d) return { open: false };
    const set = (name, val) => { const el = d.querySelector(`[name="${name}"]`); if (!el) return false; el.value = val; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true; };
    const r1 = set("vname0", "Size"); const r2 = set("vopts0", "S, M, L");
    return { setName: r1, setOpts: r2, after: [...d.querySelectorAll("[name^='vs_']")].map((e) => e.name) };
  });
  await sleep(800);
  const variantAfter = await page.evaluate(() => { const d = document.querySelector("dialog[open]"); return d ? [...d.querySelectorAll("[name^='vs_']")].map((e) => e.name) : []; });
  out.f2reverify.variantSameEdit = { ...variant, afterWait: variantAfter };
  // >5MB at-selection: attach a 7MB file via the photo input if present
  const bigImg = await (async () => {
    const input = await page.$("dialog[open] input[type='file']");
    if (!input) return { fileInput: false };
    const buf = Buffer.alloc(7 * 1024 * 1024, 0);
    // write a temp file with PNG header so magic-byte checks see a PNG
    const pngHead = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    pngHead.copy(buf, 0);
    fs.writeFileSync("/tmp/l66b-big.png", buf);
    await input.setInputFiles("/tmp/l66b-big.png");
    await sleep(1200);
    return await page.evaluate(() => {
      const d = document.querySelector("dialog[open]");
      const err = d?.querySelector("[data-photo-error]");
      return { fileInput: true, errorVisible: !!err && !err.hidden, errorText: err?.innerText?.slice(0, 160) ?? null, filesAttached: d?.querySelector("input[type='file']")?.files?.length ?? null };
    });
  })();
  out.f2reverify.bigImage = bigImg;
  // close wizard without saving (escape / close X)
  await page.keyboard.press("Escape"); await sleep(800);
  // fee copy + UUID short forms + headline + reply-time + census on seller pages
  await page.goto(B + "/commerce.html?view=seller&tab=finances", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.f2reverify.feeCopy = await page.evaluate(() => { const t = document.querySelector("#suite-main")?.innerText ?? ""; return { hasAfterRefunds: t.includes("after refunds"), snippet: (t.match(/.{0,40}5% of the goods total.{0,60}/) || [""])[0] }; });
  await page.goto(B + "/commerce.html?view=seller&tab=verification", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.f2reverify.uuids = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    const full = t.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) || [];
    const short = t.match(/[0-9a-f]{8}…\.(png|jpg|jpeg|webp|mp4)/g) || [];
    return { fullUuidCount: full.length, shortForms: short.slice(0, 6) };
  });
  // headline persistence
  await page.goto(B + "/commerce.html?view=seller&tab=store-profile", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const headline = await page.evaluate(() => {
    const inp = document.querySelector("#suite-main input[name='headline']");
    if (!inp) return { found: false };
    inp.value = "L66B Headline Test"; inp.dispatchEvent(new Event("input", { bubbles: true }));
    const b = [...document.querySelectorAll("#suite-main button")].find((x) => /^save$/i.test((x.innerText || "").trim()));
    if (b) { b.click(); return { found: true, saved: true }; } return { found: true, saved: false };
  });
  await sleep(2000);
  const headlineAfter = await page.evaluate(() => {
    const inp = document.querySelector("#suite-main input[name='headline']");
    const note = (document.querySelector("#suite-main")?.innerText ?? "").match(/.{0,60}headline.{0,80}/i)?.[0] ?? null;
    return { value: inp?.value ?? null, note };
  });
  await page.reload({ waitUntil: "domcontentloaded" }); await sleep(3000);
  const headlineReload = await page.evaluate(() => document.querySelector("#suite-main input[name='headline']")?.value ?? null);
  // clear it back
  await page.evaluate(() => { const inp = document.querySelector("#suite-main input[name='headline']"); if (inp) { inp.value = ""; inp.dispatchEvent(new Event("input", { bubbles: true })); const b = [...document.querySelectorAll("#suite-main button")].find((x) => /^save$/i.test((x.innerText || "").trim())); b?.click(); } });
  await sleep(1500);
  out.f2reverify.headline = { ...headline, afterSave: headlineAfter, afterReload: headlineReload };
  // reply-time BN options
  await page.evaluate(() => { try { localStorage.setItem("nook-market-store-language", "bn"); } catch (e) {} });
  await page.goto(B + "/commerce.html?view=seller&tab=store-profile", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.f2reverify.replyTimeBn = await page.evaluate(() => {
    const sel = document.querySelector("#suite-main select[name='reply'], #suite-main select[name='replyTime']");
    return sel ? [...sel.options].map((o) => o.text) : { found: false };
  });
  // 44px census seller @1280 EN
  await page.evaluate(() => { try { localStorage.setItem("nook-market-store-language", "en"); } catch (e) {} });
  await page.goto(B + "/commerce.html?view=seller&tab=store-profile", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.f2reverify.census1280 = await page.evaluate(() => {
    const small = [];
    document.querySelectorAll(".seller-content input:not([type='hidden']):not([type='checkbox']):not([type='radio']), .seller-content select, .seller-content textarea").forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.height > 0 && r.height < 44) small.push({ name: el.name || el.type || el.tagName, h: Math.round(r.height) });
    });
    const sidebar = [...document.querySelectorAll(".seller-sidebar a, .seller-nav a")].map((a) => { const r = a.getBoundingClientRect(); return { txt: (a.innerText || "").trim().slice(0, 24), h: Math.round(r.height) }; }).filter((x) => x.h > 0 && x.h < 44);
    const viewLinks = [...document.querySelectorAll(".seller-content td a")].map((a) => { const r = a.getBoundingClientRect(); return { h: Math.round(r.height) }; }).filter((x) => x.h > 0 && x.h < 44);
    return { smallInputs: small, sidebarSmall: sidebar, viewLinksSmall: viewLinks };
  });
  // dialog close X @1280
  const { ctx: ctx2, page: p2 } = await sellerCtx();
  await p2.goto(B + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  const dlgBtn = await p2.$("dialog[open] [data-demo-login-btn], dialog[open] .icon-button");
  out.f2reverify.closeX1280 = await p2.evaluate(() => { const x = document.querySelector("dialog[open] .icon-button"); if (!x) return null; const r = x.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; });
  await ctx2.close();
  await ctx.close();
}

// ---------- Fresh seller pass: orders tab, store profile save, KYC status, seller home ----------
{
  const { ctx, page } = await sellerCtx();
  await page.goto(B + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.fresh.orders = await page.evaluate(() => ({ len: (document.querySelector("#suite-main")?.innerText ?? "").length, hasTable: !!document.querySelector("#suite-main table"), snippet: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 160) }));
  await page.goto(B + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.fresh.products = await page.evaluate(() => ({ len: (document.querySelector("#suite-main")?.innerText ?? "").length, viewLinks: [...document.querySelectorAll(".seller-content td a")].slice(0, 3).map((a) => { const r = a.getBoundingClientRect(); return Math.round(r.height); }) }));
  // seller at 390px
  const { ctx: ctx3, page: p3 } = await sellerCtx(390);
  await p3.goto(B + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.fresh.products390 = await p3.evaluate(() => ({ overflow: document.documentElement.scrollWidth > window.innerWidth, sw: document.documentElement.scrollWidth, len: (document.querySelector("#suite-main")?.innerText ?? "").length }));
  await ctx3.close();
  await ctx.close();
}
await browser.close();
fs.writeFileSync(OUT + "l66b-audit.json", JSON.stringify(out, null, 2));
console.log("L66-B done.");
console.log("couponDelete:", JSON.stringify(out.f2reverify.couponDelete).slice(0, 500));
console.log("wizardDept:", JSON.stringify(out.f2reverify.wizardDept));
console.log("variant:", JSON.stringify(out.f2reverify.variantSameEdit));
console.log("bigImage:", JSON.stringify(out.f2reverify.bigImage));
console.log("fee:", JSON.stringify(out.f2reverify.feeCopy));
console.log("uuids:", JSON.stringify(out.f2reverify.uuids));
console.log("headline:", JSON.stringify(out.f2reverify.headline));
console.log("replyBn:", JSON.stringify(out.f2reverify.replyTimeBn));
console.log("census:", JSON.stringify(out.f2reverify.census1280));
console.log("closeX:", JSON.stringify(out.f2reverify.closeX1280));
console.log("fresh:", JSON.stringify(out.fresh).slice(0, 600));
console.log("pageerrors:", out.errors.length, JSON.stringify(out.errors.slice(0, 5)));
