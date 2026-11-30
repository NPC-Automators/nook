// L4-A part 3b: order (no-coupon, API) -> browser: orders, dispute, account, coins, coupons, store, help.
// AUDIT ONLY.
import { chromium } from "playwright-core";
import fs from "node:fs";

const BASE = "http://127.0.0.1:3000";
const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const OUT = {};

// --- API setup: fresh buyer + single-store order (no coupon) ---
const stamp = Date.now().toString(36);
const reg = await (await fetch(`${BASE}/api/v1/auth/register`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: `l4a-b4-${stamp}@example.com`, password: "AuditPass9!x", name: "L4A Buyer4" }),
})).json();
const token = reg?.data?.token;
const buyerId = reg?.data?.user?.id;
console.log("buyer:", buyerId, "token:", !!token);
const AC = "0399ee43-0f44-4a92-b91f-0203aa6134d3";
await fetch(`${BASE}/api/v1/cart`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ product_id: AC, qty: 1 }) });
const addrJ = await (await fetch(`${BASE}/api/v1/addresses`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ label: "Home", recipient: "L4A Buyer4", phone: "01712345678", address_line: "12 Test Road, Dhanmondi", city: "Dhaka", state: "Dhaka", country: "Bangladesh", postal_code: "1205", is_default: true }) })).json();
const addrId = addrJ?.data?.id;
const coRes = await fetch(`${BASE}/api/v1/checkout`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": `l4a-b4-${stamp}` }, body: JSON.stringify({ address_id: addrId, phone: "01712345678", city: "Dhaka", shipping_method: "standard", coupon_codes: [], payment_method: "cod" }) });
const coJ = await coRes.json().catch(() => ({}));
console.log("ORDER:", coRes.status, JSON.stringify(coJ).slice(0, 300));
const order = coJ?.data?.orders?.[0];
OUT.order = order ? { id: order.id, number: order.order_number, total: order.total, status: order.status } : { error: coRes.status };
fs.writeFileSync("/tmp/l4a-state.json", JSON.stringify({ token, buyerId, order: OUT.order }));

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => (OUT.pageErrors ??= []).push(String(e).split("\n")[0].slice(0, 200)));
page.on("response", (r) => { if (r.status() >= 400 && !r.url().includes("huggingface")) (OUT.failedReqs ??= []).push(`${r.status()} ${r.url().slice(0, 140)}`); });
await page.addInitScript((t) => localStorage.setItem("nook-token", t), token);
async function go(url) { await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 }); await page.waitForTimeout(2500); }
async function snap(slug) {
  await page.waitForTimeout(800);
  const s = await page.evaluate(() => ({
    url: location.href,
    h1: document.querySelector("h1")?.textContent?.trim() ?? "NO-H1",
    h2s: [...document.querySelectorAll("h2")].map((h) => h.textContent.trim().slice(0, 50)),
    bodyText: ((document.querySelector("#suite-main") || document.body).innerText || "").replace(/\s+/g, " ").slice(0, 2000),
  }));
  await page.screenshot({ path: `${DIR}/l4a-${slug}-1280.png` });
  OUT[slug] = { ...s, shot: `l4a-${slug}-1280.png` };
  console.log(`--- ${slug}: h1=${JSON.stringify(s.h1)}`);
  return s;
}
const step = async (name, fn) => { try { await fn(); console.log("STEP OK:", name); } catch (e) { OUT["ERR_" + name] = String(e).split("\n")[0].slice(0, 300); console.log("STEP FAIL:", name, String(e).split("\n")[0].slice(0, 200)); } };

// ---------- ORDERS list + detail ----------
await step("orders", async () => {
  await go(`${BASE}/commerce.html?view=orders`);
  await snap("orders");
  OUT.orders_extra = await page.evaluate(() => ({
    hasOrderNo: /NK-2026/.test(document.body.innerText),
    tabs: [...document.querySelectorAll(".orders-tabs a")].map((a) => a.textContent.trim()),
  }));
  if (order?.id) {
    await go(`${BASE}/commerce.html?view=order&id=${order.id}`);
    await snap("order-detail");
    OUT.order_detail_extra = await page.evaluate(() => {
      const t = document.body.innerText;
      return {
        hasTimeline: /status timeline|timeline/i.test(t),
        hasInvoice: /invoice/i.test(t), hasTrack: /track order/i.test(t),
        hasOpenDispute: /open dispute/i.test(t), hasReturn: /request a return/i.test(t),
        hasCancel: /cancel order/i.test(t), hasConfirmReceipt: /confirm receipt/i.test(t),
        hasProtection: /protection/i.test(t),
      };
    });
    console.log("  order detail:", JSON.stringify(OUT.order_detail_extra));
  }
});

// ---------- OPEN DISPUTE from order detail ----------
await step("open-dispute", async () => {
  if (!order?.id) { OUT.open_dispute = { skipped: "no order" }; return; }
  await go(`${BASE}/commerce.html?view=order&id=${order.id}`);
  await page.waitForTimeout(1500);
  const clicked = await page.evaluate(() => {
    const b = [...document.querySelectorAll("button, a")].find((x) => /open dispute/i.test(x.textContent) && x.offsetParent);
    if (b) { b.click(); return b.textContent.trim().slice(0, 40); } return null;
  });
  console.log("  open-dispute clicked:", clicked);
  await page.waitForTimeout(2000);
  OUT.dispute_form = await page.evaluate(() => {
    const dlg = document.querySelector("dialog[open]");
    const main = document.querySelector("#suite-main");
    return {
      dialogOpen: !!dlg,
      dialogText: (dlg?.innerText ?? "").replace(/\s+/g, " ").slice(0, 600),
      formInputs: [...document.querySelectorAll("dialog[open] input, dialog[open] select, dialog[open] textarea, #suite-main form input, #suite-main form select, #suite-main form textarea")].map((i) => `${i.tagName.toLowerCase()}[name=${i.name || i.id}]`).slice(0, 20),
    };
  });
  console.log("  dispute form:", JSON.stringify(OUT.dispute_form).slice(0, 800));
  await page.screenshot({ path: `${DIR}/l4a-dispute-form-1280.png` });
  // fill + submit the dispute form generically
  const submitted = await page.evaluate(() => {
    const scope = document.querySelector("dialog[open]") || document;
    const set = (el, v) => { const p = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype; try { Object.getOwnPropertyDescriptor(p, "value").set.call(el, v); } catch { el.value = v; } el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); };
    let n = 0;
    for (const i of scope.querySelectorAll("input, textarea, select")) {
      const key = `${i.name || ""} ${i.id || ""} ${(i.closest("label")?.textContent || "")}`.toLowerCase();
      if (i.type === "checkbox" || i.type === "radio" || i.type === "hidden") { if (/refund|return/.test(key) && i.type === "radio" && !i.checked) { /* leave */ } continue; }
      if (i.tagName === "SELECT") { if (i.options.length > 1) { i.selectedIndex = 1; i.dispatchEvent(new Event("change", { bubbles: true })); n++; } continue; }
      if (/reason|detail|descri|message|what happened/i.test(key)) { set(i, "L4A audit: item arrived damaged, testing dispute flow."); n++; }
    }
    // pick first radio in a reason/type group if any
    const radios = [...scope.querySelectorAll('input[type="radio"]')];
    if (radios.length && !radios.some((r) => r.checked)) { radios[0].checked = true; radios[0].dispatchEvent(new Event("change", { bubbles: true })); n++; }
    const btn = [...scope.querySelectorAll("button")].find((b) => /submit|open dispute|send|file/i.test(b.textContent) && b.offsetParent);
    if (btn) { btn.click(); return { filled: n, clicked: btn.textContent.trim().slice(0, 40) }; }
    return { filled: n, clicked: null };
  });
  console.log("  dispute submit:", JSON.stringify(submitted));
  await page.waitForTimeout(3500);
  OUT.dispute_submit = await page.evaluate(() => ({
    url: location.href,
    notify: document.querySelector("#suite-toast")?.textContent?.slice(0, 200) ?? "",
    bodyHas: /dispute/i.test(document.body.innerText),
  }));
  console.log("  after submit:", JSON.stringify(OUT.dispute_submit));
  await page.screenshot({ path: `${DIR}/l4a-dispute-after-submit-1280.png` });
});

// ---------- DISPUTES TAB: card, clock, reply, escalate ----------
await step("disputes-tab", async () => {
  await go(`${BASE}/commerce.html?view=orders&tab=disputes`);
  const s = await snap("disputes-tab");
  OUT.disputes_extra = await page.evaluate(() => {
    const t = document.body.innerText;
    return {
      hasCard: /dispute/i.test(t),
      clockText: (t.match(/(5[- ]day|days? (left|remaining)|respond (by|within)[^\n]{0,60}|escalat[^\n]{0,80})/gi) || []).slice(0, 5),
      hasReplyForm: !!document.querySelector('form[data-form="dispute-reply"]'),
      hasEscalate: /escalate to mediation/i.test(t),
      hasCounter: /counter-offer/i.test(t),
      disputeId: document.querySelector("[data-do='dispute-counter-accept'], [data-do='dispute-escalate']")?.getAttribute("data-value") ?? null,
    };
  });
  console.log("  disputes:", JSON.stringify(OUT.disputes_extra).slice(0, 900));
  // try replying in the dispute thread
  const replied = await page.evaluate(() => {
    const f = document.querySelector('form[data-form="dispute-reply"]');
    if (!f) return null;
    const ta = f.querySelector("textarea");
    if (ta) { const p = HTMLTextAreaElement.prototype; Object.getOwnPropertyDescriptor(p, "value").set.call(ta, "L4A audit reply: please advise on return steps."); ta.dispatchEvent(new Event("input", { bubbles: true })); }
    const b = f.querySelector("button");
    if (b) { b.click(); return "clicked send reply"; }
    return "no button";
  });
  console.log("  reply:", replied);
  await page.waitForTimeout(3000);
  OUT.dispute_reply = await page.evaluate(() => ({
    notify: document.querySelector("#suite-toast")?.textContent?.slice(0, 200) ?? "",
    threadHasReply: /L4A audit reply/i.test(document.body.innerText),
  }));
  console.log("  after reply:", JSON.stringify(OUT.dispute_reply));
  await page.screenshot({ path: `${DIR}/l4a-disputes-after-reply-1280.png` });
});

// ---------- ACCOUNT TABS ----------
for (const tab of ["overview", "coins", "coupons", "saved", "addresses", "profile", "followed", "notifications"]) {
  await step("account-" + tab, async () => {
    await go(`${BASE}/commerce.html?view=account&tab=${tab}`);
    await snap("account-" + tab);
  });
}

// ---------- COINS check-in ----------
await step("coins-checkin", async () => {
  await go(`${BASE}/commerce.html?view=account&tab=coins`);
  await page.waitForTimeout(1500);
  const before = await page.evaluate(() => (document.body.innerText.match(/(\d+)\s*coins/) || [])[1] ?? null);
  const clicked = await page.evaluate(() => {
    const b = [...document.querySelectorAll("button")].find((x) => /daily check-in/i.test(x.textContent) && x.offsetParent);
    if (b) { b.click(); return true; } return false;
  });
  await page.waitForTimeout(3000);
  const after = await page.evaluate(() => ({
    balance: (document.body.innerText.match(/(\d+)\s*coins/) || [])[1] ?? null,
    notify: document.querySelector("#suite-toast")?.textContent?.slice(0, 200) ?? "",
    checkedInToday: /checked in today/i.test(document.body.innerText),
  }));
  console.log("  coins:", JSON.stringify({ before, clicked, after }));
  OUT.coins_checkin = { before, clicked, after };
  await page.screenshot({ path: `${DIR}/l4a-coins-after-checkin-1280.png` });
});

// ---------- COUPON CENTER collect ----------
await step("coupon-center", async () => {
  await go(`${BASE}/?view=coupons#catalogue`);
  await page.waitForTimeout(2000);
  await snap("coupon-center");
  OUT.coupon_center_extra = await page.evaluate(() => {
    const t = document.body.innerText;
    return { hasCollect: /collect/i.test(t), codes: (t.match(/NOOK[A-Z0-9]+/g) || []).slice(0, 6) };
  });
  const clicked = await page.evaluate(() => {
    const b = [...document.querySelectorAll("button")].find((x) => /collect/i.test(x.textContent) && x.offsetParent);
    if (b) { b.click(); return b.textContent.trim().slice(0, 50); } return null;
  });
  console.log("  collect clicked:", clicked);
  await page.waitForTimeout(3000);
  OUT.coupon_collect = await page.evaluate(() => ({ notify: document.querySelector("#suite-toast")?.textContent?.slice(0, 200) ?? "" }));
  console.log("  after collect:", JSON.stringify(OUT.coupon_collect));
});

// ---------- STOREFRONT + HELP ----------
await step("storefront", async () => {
  await go(`${BASE}/commerce.html?view=store&id=loop2-demo-store`);
  await snap("storefront");
  OUT.storefront_extra = await page.evaluate(() => {
    const t = document.body.innerText;
    return { hasRating: /rating/i.test(t), hasFollowers: /follower/i.test(t), hasFeedback: /feedback/i.test(t), hasProducts: /Loop2 Demo/i.test(t) };
  });
  console.log("  storefront:", JSON.stringify(OUT.storefront_extra));
});
for (const v of ["help", "returns-policy", "protection", "disputes-reports"]) {
  await step("help-" + v, async () => {
    await go(`${BASE}/commerce.html?view=${v}`);
    await snap("help-" + v);
  });
}

await browser.close();
fs.writeFileSync(`${DIR}/l4a-buyer-audit-part3b.json`, JSON.stringify({ OUT }, null, 1));
console.log("PART3B DONE");
