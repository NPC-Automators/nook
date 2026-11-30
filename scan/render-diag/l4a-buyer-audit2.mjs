// L4-A part 2: cart -> checkout -> order -> dispute, plus account/coins/coupons/store/help.
// AUDIT ONLY. Fresh buyer via real API.
import { chromium } from "playwright-core";
import fs from "node:fs";

const BASE = "http://127.0.0.1:3000";
const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const OUT = {};
const failedReqs = [];
const pageErrors = [];

const stamp = Date.now().toString(36);
const regRes = await fetch(`${BASE}/api/v1/auth/register`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: `l4a-b2-${stamp}@example.com`, password: "AuditPass9!x", name: "L4A Buyer2" }),
});
const regJson = await regRes.json().catch(() => ({}));
const token = regJson?.data?.token ?? regJson?.token;
console.log("REGISTER", regRes.status, "token:", !!token);
if (!token) process.exit(1);

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

// --- 0. Single-image test: does THIS Chromium load an HF image at all? ---
{
  const c2 = await browser.newContext();
  const p2 = await c2.newPage();
  const ev = [];
  p2.on("requestfailed", (r) => ev.push("REQFAIL " + r.url().slice(0, 100) + " :: " + (r.failure()?.errorText ?? "")));
  p2.on("response", (r) => { if (r.url().includes("huggingface")) ev.push(`RESP ${r.status()} ${r.url().slice(0, 100)}`); });
  await p2.setContent(`<img id="t" src="https://huggingface.co/datasets/NexaAIalex/Accessories/resolve/main/1015697_1151374_1.png">`);
  await p2.waitForTimeout(15000);
  const st = await p2.evaluate(() => { const i = document.querySelector("#t"); return { complete: i.complete, nw: i.naturalWidth }; });
  console.log("HF SINGLE-IMG:", JSON.stringify({ ...st, ev }));
  OUT.hf_single_img = { ...st, ev };
  await c2.close();
}

const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => pageErrors.push(String(e).split("\n")[0].slice(0, 200)));
page.on("response", (r) => { if (r.status() >= 400) failedReqs.push(`${r.status()} ${r.url().slice(0, 160)}`); });
await page.addInitScript((t) => localStorage.setItem("nook-token", t), token);

async function snap(slug) {
  await page.waitForTimeout(1000);
  const s = await page.evaluate(() => {
    const main = document.querySelector("#suite-main") || document.querySelector("main") || document.body;
    return {
      url: location.href,
      h1: document.querySelector("h1")?.textContent?.trim() ?? "NO-H1",
      bodyText: (main.innerText || "").replace(/\s+/g, " ").slice(0, 2200),
    };
  });
  await page.screenshot({ path: `${DIR}/l4a-${slug}-1280.png` });
  OUT[slug] = { ...s, shot: `l4a-${slug}-1280.png` };
  console.log(`--- ${slug}: h1=${JSON.stringify(s.h1)}`);
  return s;
}
async function go(url) { await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 }); await page.waitForTimeout(2500); }
async function clickText(re, tag = "button") {
  return await page.evaluate((reSrc) => {
    const rx = new RegExp(reSrc, "i");
    const els = [...document.querySelectorAll("button, a, [role=button]")];
    const el = els.find((e) => rx.test(e.textContent || "") && e.offsetParent !== null);
    if (el) { el.click(); return el.textContent.trim().slice(0, 60); }
    return null;
  }, re.source);
}
const step = async (name, fn) => { try { await fn(); console.log("STEP OK:", name); } catch (e) { OUT["ERR_" + name] = String(e).split("\n")[0].slice(0, 300); console.log("STEP FAIL:", name, String(e).split("\n")[0].slice(0, 200)); } };

// ---------- SEARCH (proper: close modal, use #search + submit) ----------
await step("search", async () => {
  await go(`${BASE}/`);
  await clickText(/^×$|close/i).catch(() => {});
  await page.waitForTimeout(800);
  // close the Black Friday modal via its X button if present
  await page.evaluate(() => { const d = document.querySelector("dialog[open]"); if (d) { const b = d.querySelector("button"); b?.click(); } });
  await page.waitForTimeout(500);
  const box = await page.$("#search");
  console.log("  #search present:", !!box);
  await box.fill("headphones");
  const submit = await page.$('#search-form button[type="submit"], #search-form button');
  console.log("  search submit btn:", !!submit);
  if (submit) await submit.click(); else await box.press("Enter");
  await page.waitForTimeout(3000);
  const s = await snap("search2-headphones");
  OUT.search2_extra = await page.evaluate(() => ({
    url: location.href,
    gridCards: document.querySelectorAll("#product-grid .product-card, #product-grid article, .rich-card").length,
    gridText: (document.querySelector("#product-grid")?.innerText ?? "").slice(0, 500).replace(/\s+/g, " "),
    sortSelect: !!document.querySelector("#sort, select"),
    facets: [...document.querySelectorAll("#search-facets input, #search-facets select")].length,
  }));
  console.log("  search2:", JSON.stringify(OUT.search2_extra).slice(0, 600));
});

// ---------- PDP low-stock blush + add to cart ----------
const BLUSH = "43fd4d9e-a4e9-40d7-91f6-b15d2fe0d578";
const MUG = "5fc492bb-982e-45b5-bd21-2cda89b61609";
await step("pdp-add", async () => {
  await go(`${BASE}/commerce.html?view=product&id=${BLUSH}`);
  await snap("pdp-blush");
  const clicked = await page.evaluate(() => {
    const b = [...document.querySelectorAll("button")].find((x) => /add to cart/i.test(x.textContent) && x.offsetParent);
    if (b) { b.click(); return b.getAttribute("data-do"); } return null;
  });
  console.log("  add-to-cart clicked, data-do:", clicked);
  await page.waitForTimeout(2000);
  OUT.pdp_add = await page.evaluate(() => ({
    notify: document.querySelector(".notify, [role=status], .toast")?.textContent?.slice(0, 150) ?? null,
    cartCount: (document.body.innerText.match(/Cart\s*\n?\s*(\d+)/) || [])[1] ?? null,
    headerCart: document.querySelector("header")?.innerText.replace(/\s+/g, " ").slice(0, 200),
  }));
  console.log("  pdp_add:", JSON.stringify(OUT.pdp_add));
  // also add the mug
  await go(`${BASE}/commerce.html?view=product&id=${MUG}`);
  await page.waitForTimeout(1500);
  await page.evaluate(() => { [...document.querySelectorAll("button")].find((x) => /add to cart/i.test(x.textContent) && x.offsetParent)?.click(); });
  await page.waitForTimeout(2000);
});

// ---------- CART: qty clamp on stock-5 blush, then remove mug ----------
await step("cart", async () => {
  await go(`${BASE}/commerce.html?view=cart`);
  const c = await snap("cart2");
  OUT.cart2_extra = await page.evaluate(() => ({
    lines: [...document.querySelectorAll(".cart-line")].map((l) => l.innerText.replace(/\s+/g, " ").slice(0, 160)),
    qtyInputs: [...document.querySelectorAll("[data-cart-qty]")].map((i) => ({ max: i.getAttribute("max"), value: i.value })),
  }));
  console.log("  cart lines:", JSON.stringify(OUT.cart2_extra));
  // hammer + on the blush line (first cart-inc)
  const inc = await page.$('[data-do="cart-inc"]');
  console.log("  cart-inc present:", !!inc);
  if (inc) {
    for (let i = 0; i < 8; i++) { await inc.click().catch(() => {}); await page.waitForTimeout(400); }
    await page.waitForTimeout(1500);
    OUT.qty_clamp = await page.evaluate(() => ({
      qtyNow: [...document.querySelectorAll("[data-cart-qty]")].map((i) => i.value),
      notice: (document.body.innerText.match(/(only|most available|maximum|limit|stock)[^\n]{0,140}/gi) || []).slice(0, 4),
      notify: document.querySelector(".notify, [role=status]")?.textContent?.slice(0, 160) ?? null,
    }));
    console.log("  QTY CLAMP:", JSON.stringify(OUT.qty_clamp));
  }
  await page.screenshot({ path: `${DIR}/l4a-cart2-clamped-1280.png` });
  // remove the mug line (second cart-remove)
  const rems = await page.$$('[data-do="cart-remove"]');
  console.log("  remove buttons:", rems.length);
  if (rems.length > 1) { await rems[1].click(); await page.waitForTimeout(2000); }
  OUT.cart_after_remove = await page.evaluate(() => ({
    lines: [...document.querySelectorAll(".cart-line")].map((l) => l.innerText.replace(/\s+/g, " ").slice(0, 120)),
  }));
  console.log("  after remove:", JSON.stringify(OUT.cart_after_remove));
});

// ---------- CHECKOUT ----------
await step("checkout", async () => {
  await go(`${BASE}/commerce.html?view=checkout`);
  const s = await snap("checkout2");
  OUT.checkout2_extra = await page.evaluate(() => {
    const t = document.body.innerText;
    return {
      hasAddress: /address/i.test(t), hasShipping: /shipping|delivery/i.test(t),
      hasCoins: /coin/i.test(t), hasCoupon: /coupon/i.test(t), hasPayment: /payment/i.test(t),
      inputs: [...document.querySelectorAll("input, select, textarea")].map((i) => `${i.tagName.toLowerCase()}[name=${i.name || i.id || "?"}] ph=${(i.placeholder || "").slice(0, 30)}`).slice(0, 25),
      buttons: [...document.querySelectorAll("button")].map((b) => b.textContent.trim()).filter(Boolean).slice(0, 20),
    };
  });
  console.log("  checkout2:", JSON.stringify(OUT.checkout2_extra).slice(0, 1200));
});

// ---------- PLACE ORDER (fill address generically, then Place order) ----------
await step("place-order", async () => {
  const filled = await page.evaluate(() => {
    const set = (el, v) => { const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, "value").set.call(el, v); el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); };
    let n = 0;
    for (const i of document.querySelectorAll("input, textarea")) {
      const key = `${i.name || ""} ${i.id || ""} ${i.placeholder || ""} ${i.closest("label")?.textContent || ""}`.toLowerCase();
      if (i.type === "checkbox" || i.type === "radio" || i.type === "hidden" || i.disabled) continue;
      if (/phone|mobile/.test(key)) { set(i, "01700000000"); n++; }
      else if (/name/.test(key) && !/product|store/.test(key)) { set(i, "L4A Buyer"); n++; }
      else if (/address|street|house|road/.test(key)) { set(i, "12 Test Road, Dhanmondi"); n++; }
      else if (/city/.test(key)) { set(i, "Dhaka"); n++; }
      else if (/postal|zip|postcode/.test(key)) { set(i, "1205"); n++; }
    }
    return n;
  });
  console.log("  address fields filled:", filled);
  await page.waitForTimeout(1000);
  const clicked = await clickText(/place order/i);
  console.log("  place-order clicked:", clicked);
  await page.waitForTimeout(4000);
  const s = await snap("confirmation");
  OUT.confirm_extra = await page.evaluate(() => ({
    url: location.href,
    orderNo: (document.body.innerText.match(/(order\s*(#|no\.?|number)?\s*:?\s*[A-Z0-9-]{6,})/i) || [])[0] ?? null,
  }));
  console.log("  confirm:", JSON.stringify(OUT.confirm_extra));
});

await browser.close();
fs.writeFileSync(`${DIR}/l4a-buyer-audit-part2.json`, JSON.stringify({ OUT, failedReqs: [...new Set(failedReqs)], pageErrors }, null, 1));
console.log("PART2 DONE. failedReqs:", [...new Set(failedReqs)].slice(0, 15));
console.log("pageErrors:", pageErrors.slice(0, 8));
