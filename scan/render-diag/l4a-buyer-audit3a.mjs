// L4-A part 3a: search (real submit), slow qty-clamp, checkout place-order diagnosis.
// AUDIT ONLY. Fresh buyer via real API.
import { chromium } from "playwright-core";
import fs from "node:fs";

const BASE = "http://127.0.0.1:3000";
const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const OUT = {};
const apiLog = [];

const stamp = Date.now().toString(36);
const regRes = await fetch(`${BASE}/api/v1/auth/register`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: `l4a-b3-${stamp}@example.com`, password: "AuditPass9!x", name: "L4A Buyer3" }),
});
const regJson = await regRes.json().catch(() => ({}));
const token = regJson?.data?.token ?? regJson?.token;
const buyerId = regJson?.data?.user?.id;
console.log("REGISTER", regRes.status, "buyer:", buyerId);
if (!token) process.exit(1);

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => (OUT.pageErrors ??= []).push(String(e).split("\n")[0].slice(0, 200)));
page.on("response", async (r) => {
  const u = r.url();
  if (/\/api\/v1\/(orders|checkout|cart|coupons)/.test(u)) {
    let body = "";
    try { body = (await r.text()).slice(0, 300); } catch {}
    apiLog.push(`${r.request().method()} ${r.status()} ${u.replace(BASE, "")} :: ${body}`);
  }
});
await page.addInitScript((t) => localStorage.setItem("nook-token", t), token);
async function go(url) { await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 }); await page.waitForTimeout(2500); }
async function snap(slug) {
  await page.waitForTimeout(800);
  const s = await page.evaluate(() => ({
    url: location.href,
    h1: document.querySelector("h1")?.textContent?.trim() ?? "NO-H1",
    bodyText: ((document.querySelector("#suite-main") || document.body).innerText || "").replace(/\s+/g, " ").slice(0, 2000),
  }));
  await page.screenshot({ path: `${DIR}/l4a-${slug}-1280.png` });
  OUT[slug] = { ...s, shot: `l4a-${slug}-1280.png` };
  console.log(`--- ${slug}: h1=${JSON.stringify(s.h1)} url=${s.url}`);
  return s;
}
const step = async (name, fn) => { try { await fn(); console.log("STEP OK:", name); } catch (e) { OUT["ERR_" + name] = String(e).split("\n")[0].slice(0, 300); console.log("STEP FAIL:", name, String(e).split("\n")[0].slice(0, 200)); } };

// ---------- SEARCH, real submit button ----------
await step("search-real", async () => {
  await go(`${BASE}/`);
  // dismiss Black Friday modal if present
  await page.evaluate(() => { const d = document.querySelector("dialog[open]"); d?.querySelector("button")?.click(); });
  await page.waitForTimeout(600);
  await page.fill("#search", "headphones");
  const sub = await page.$('#search-form button[type="submit"]');
  console.log("  real submit btn:", !!sub, "text:", sub ? (await sub.textContent())?.trim().slice(0, 40) : null);
  await sub.click();
  await page.waitForTimeout(3500);
  const s = await snap("search3-headphones");
  OUT.search3_extra = await page.evaluate(() => ({
    url: location.href,
    gridNames: [...document.querySelectorAll("#product-grid h3")].slice(0, 10).map((h) => h.textContent.trim()),
    gridCount: document.querySelectorAll("#product-grid h3").length,
    resultHeader: (document.body.innerText.match(/(\d+)\s+results?|results for[^\n]{0,60}|No results[^\n]{0,80}/i) || [])[0] ?? null,
    sortOptions: [...document.querySelectorAll("#sort option")].map((o) => o.textContent.trim()),
  }));
  console.log("  search3:", JSON.stringify(OUT.search3_extra).slice(0, 700));
  // sort: pick "Price: Low to High" if offered
  const sort = await page.$("#sort");
  if (sort) {
    const opts = await page.$$eval("#sort option", (os) => os.map((o) => ({ v: o.value, t: o.textContent.trim() })));
    console.log("  sort opts:", JSON.stringify(opts));
    const low = opts.find((o) => /low to high/i.test(o.t));
    if (low) {
      await page.selectOption("#sort", low.v);
      await page.waitForTimeout(3000);
      OUT.search_sort = await page.evaluate(() => ({
        firstPrices: [...document.querySelectorAll("#product-grid .money")].slice(0, 5).map((m) => m.textContent.trim()),
        firstNames: [...document.querySelectorAll("#product-grid h3")].slice(0, 3).map((h) => h.textContent.trim()),
      }));
      console.log("  sorted:", JSON.stringify(OUT.search_sort));
    }
  }
});

// ---------- QTY CLAMP, slow clicks ----------
const BLUSH = "43fd4d9e-a4e9-40d7-91f6-b15d2fe0d578";
const MUG = "5fc492bb-982e-45b5-bd21-2cda89b61609";
await step("qty-clamp-slow", async () => {
  await go(`${BASE}/commerce.html?view=product&id=${BLUSH}`);
  await page.waitForTimeout(1500);
  await page.evaluate(() => { [...document.querySelectorAll("button")].find((x) => /add to cart/i.test(x.textContent) && x.offsetParent)?.click(); });
  await page.waitForTimeout(2000);
  await go(`${BASE}/commerce.html?view=cart`);
  await page.waitForTimeout(1500);
  const read = () => page.evaluate(() => ({
    qty: [...document.querySelectorAll("[data-cart-qty]")].map((i) => i.value),
    notify: document.querySelector(".notify, [role=status]")?.textContent?.slice(0, 160) ?? "",
    incDisabled: [...document.querySelectorAll('[data-do="cart-inc"]')].map((b) => b.disabled),
  }));
  console.log("  start:", JSON.stringify(await read()));
  OUT.clamp_steps = [];
  for (let i = 0; i < 6; i++) {
    await page.click('[data-do="cart-inc"]').catch((e) => OUT.clamp_steps.push({ click: i, err: String(e).slice(0, 80) }));
    await page.waitForTimeout(2000);
    const r = await read();
    OUT.clamp_steps.push({ click: i + 1, ...r });
    console.log(`  after inc #${i + 1}:`, JSON.stringify(r));
  }
  await snap("cart3-clamp");
});

// ---------- CHECKOUT: inline form only (scoped), Place order, capture API ----------
await step("checkout-place", async () => {
  // add mug too so cart has 2 lines
  await go(`${BASE}/commerce.html?view=product&id=${MUG}`);
  await page.waitForTimeout(1200);
  await page.evaluate(() => { [...document.querySelectorAll("button")].find((x) => /add to cart/i.test(x.textContent) && x.offsetParent)?.click(); });
  await page.waitForTimeout(1500);
  await go(`${BASE}/commerce.html?view=checkout`);
  await page.waitForTimeout(2000);
  const pre = await page.evaluate(() => ({
    placeable: document.querySelector("#checkout-placeable")?.textContent?.trim() ?? "",
    placeBtnDisabled: [...document.querySelectorAll('form[data-form="checkout"] button')].map((b) => ({ t: b.textContent.trim(), dis: b.disabled })),
    headerSearchVal: document.querySelector("#search")?.value ?? null,
  }));
  console.log("  checkout pre:", JSON.stringify(pre));
  // fill ONLY inside form[data-form=checkout]
  const filled = await page.evaluate(() => {
    const form = document.querySelector('form[data-form="checkout"]');
    if (!form) return -1;
    const set = (el, v) => { const p = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(p, "value").set.call(el, v); el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); };
    let n = 0;
    for (const i of form.querySelectorAll("input, textarea")) {
      const key = `${i.name || ""} ${i.id || ""} ${i.placeholder || ""}`.toLowerCase();
      if (["checkbox", "radio", "hidden"].includes(i.type) || i.disabled) continue;
      if (/phone/.test(key)) { set(i, "01712345678"); n++; }
      else if (/recipient/.test(key)) { set(i, "L4A Buyer"); n++; }
      else if (/address/.test(key) && !/apt/.test(key)) { set(i, "12 Test Road, Dhanmondi"); n++; }
      else if (/zip/.test(key)) { set(i, "1205"); n++; }
    }
    // selects inside the form: state + city (pick Dhaka)
    for (const s of form.querySelectorAll("select")) {
      const opts = [...s.options].map((o) => o.value);
      if (s.name === "state" && opts.includes("Dhaka")) { s.value = "Dhaka"; s.dispatchEvent(new Event("change", { bubbles: true })); n++; }
      if (s.name === "city" && opts.includes("Dhaka")) { s.value = "Dhaka"; s.dispatchEvent(new Event("change", { bubbles: true })); n++; }
    }
    return n;
  });
  console.log("  scoped fields filled:", filled);
  await page.waitForTimeout(800);
  const headerAfter = await page.evaluate(() => document.querySelector("#search")?.value ?? null);
  console.log("  header search after scoped fill:", JSON.stringify(headerAfter));
  // click Place order inside the checkout form
  await page.evaluate(() => {
    const f = document.querySelector('form[data-form="checkout"]');
    [...f.querySelectorAll("button")].find((b) => /place order/i.test(b.textContent))?.click();
  });
  await page.waitForTimeout(5000);
  const post = await page.evaluate(() => ({
    url: location.href,
    h1: document.querySelector("h1")?.textContent?.trim() ?? "NO-H1",
    notify: document.querySelector(".notify, [role=status]")?.textContent?.slice(0, 300) ?? "",
    placeable: document.querySelector("#checkout-placeable")?.textContent?.trim() ?? "",
    bodyStart: ((document.querySelector("#suite-main") || document.body).innerText || "").replace(/\s+/g, " ").slice(0, 600),
  }));
  console.log("  after place-order:", JSON.stringify(post).slice(0, 900));
  OUT.place_order_1 = post;
  await snap("checkout3-after-place");
});

// ---------- If still on checkout: save address, then place again ----------
await step("checkout-place-2", async () => {
  const onCheckout = (await page.evaluate(() => location.href)).includes("view=checkout");
  console.log("  still on checkout?", onCheckout);
  if (!onCheckout) { OUT.place_order_2 = { skipped: "already left checkout" }; return; }
  // open Add new address details + fill + save
  await page.evaluate(() => { const d = document.querySelector("details.checkout-add-address"); if (d) d.open = true; });
  await page.waitForTimeout(800);
  const filled = await page.evaluate(() => {
    const form = document.querySelector('form[data-form="checkout-address"]');
    if (!form) return -1;
    const set = (el, v) => { const p = HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(p, "value").set.call(el, v); el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); };
    let n = 0;
    for (const i of form.querySelectorAll("input")) {
      const key = `${i.name || ""}`.toLowerCase();
      if (["checkbox", "radio", "hidden"].includes(i.type)) continue;
      if (key === "label") { set(i, "Home"); n++; }
      else if (key === "recipient") { set(i, "L4A Buyer"); n++; }
      else if (key === "phone") { set(i, "01712345678"); n++; }
      else if (key === "address") { set(i, "12 Test Road, Dhanmondi"); n++; }
      else if (key === "zip") { set(i, "1205"); n++; }
    }
    for (const s of form.querySelectorAll("select")) {
      const opts = [...s.options].map((o) => o.value);
      if (s.name === "state" && opts.includes("Dhaka")) { s.value = "Dhaka"; s.dispatchEvent(new Event("change", { bubbles: true })); n++; }
      if (s.name === "city" && opts.includes("Dhaka")) { s.value = "Dhaka"; s.dispatchEvent(new Event("change", { bubbles: true })); n++; }
    }
    return n;
  });
  console.log("  address form filled:", filled);
  await page.evaluate(() => { const f = document.querySelector('form[data-form="checkout-address"]'); [...f.querySelectorAll("button")].find((b) => /save address/i.test(b.textContent))?.click(); });
  await page.waitForTimeout(3000);
  OUT.address_saved = await page.evaluate(() => ({
    notify: document.querySelector(".notify, [role=status]")?.textContent?.slice(0, 200) ?? "",
    hasSavedSelect: !!document.querySelector("#checkout-address"),
    bodyHas: /saved address|Home — L4A/i.test(document.body.innerText),
  }));
  console.log("  address saved:", JSON.stringify(OUT.address_saved));
  await page.evaluate(() => {
    const f = document.querySelector('form[data-form="checkout"]');
    [...f.querySelectorAll("button")].find((b) => /place order/i.test(b.textContent))?.click();
  });
  await page.waitForTimeout(5000);
  OUT.place_order_2 = await page.evaluate(() => ({
    url: location.href,
    h1: document.querySelector("h1")?.textContent?.trim() ?? "NO-H1",
    notify: document.querySelector(".notify, [role=status]")?.textContent?.slice(0, 300) ?? "",
    bodyStart: ((document.querySelector("#suite-main") || document.body).innerText || "").replace(/\s+/g, " ").slice(0, 800),
  }));
  console.log("  after 2nd place-order:", JSON.stringify(OUT.place_order_2).slice(0, 900));
  await snap("checkout3-after-place2");
});

// ---------- Verify order exists via API ----------
{
  const r = await fetch(`${BASE}/api/v1/orders`, { headers: { Authorization: `Bearer ${token}` } });
  const j = await r.json().catch(() => ({}));
  const items = j?.data?.items ?? j?.items ?? j?.data ?? [];
  console.log("ORDERS API:", r.status, "count:", Array.isArray(items) ? items.length : JSON.stringify(j).slice(0, 300));
  OUT.orders_api = { status: r.status, count: Array.isArray(items) ? items.length : null, first: Array.isArray(items) && items[0] ? { id: items[0].id, number: items[0].order_number ?? items[0].number, total: items[0].total, status: items[0].status } : null };
  fs.writeFileSync("/tmp/l4a-state.json", JSON.stringify({ token, buyerId, email: `l4a-b3-${stamp}@example.com`, order: OUT.orders_api?.first ?? null }));
}
OUT.apiLog = apiLog;
await browser.close();
fs.writeFileSync(`${DIR}/l4a-buyer-audit-part3a.json`, JSON.stringify({ OUT }, null, 1));
console.log("PART3A DONE");
