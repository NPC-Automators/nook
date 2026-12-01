// L45-A buyer flow-2: full fresh buyer pass beyond the adapted L44 scripts —
// PDP variants reprice / reviews tab / Q&A ask-form / FBT bundle / service
// commitment / Share / Size guide; search sort+filter chips; cart qty/remove;
// checkout WITH coupon NOOKBF370; orders list/detail; reorder; coins check-in;
// My Coupons; all account tabs; notifications links; recently viewed; wishlist.
// Real Chromium (headless_shell-1148), local :3000. No backend changes, no push.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 45, lane: "l45a-flow2", errors: [], pdp: {}, search: {}, cart: {}, checkoutCoupon: {}, orders: {}, coins: {}, couponsTab: {}, accountTabs: {}, notifications: {}, recentlyViewed: {}, wishlist: {}, cleanup: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const email = `l45a-flow2-${Date.now()}@nook.test`;
const pw = "L45a-Flow2-2026!";
const reg = await api("POST", "/auth/register", null, { email, password: pw, name: "L45A Flow2" });
const tok = reg.j.data?.token;
out.register = { status: reg.status, hasToken: !!tok };
if (!tok) { fs.writeFileSync(OUT + "l45a-flow2.json", JSON.stringify(out, null, 2)); await browser.close(); console.log("L45-A flow2: register failed"); process.exit(0); }
const addr = await api("POST", "/addresses", tok, { label: "Home", recipient: "L45A Flow2", phone: "01700000001", address_line: "1 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205" });
out.address = { status: addr.status, addrId: addr.j.data?.id ?? null };
const PID = "00a854be-6820-46db-b84c-54d3145599dd"; // Spykar sweater: base 2699, variants L +100 / XL +150
const PDP = B + `/commerce.html?view=product&id=${PID}`;
async function ctxWith(w = 1280, lang = "en") {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(({ t, l }) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: tok, l: lang });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
  return { ctx, page };
}

// ---------- PDP ----------
{
  const { ctx, page } = await ctxWith();
  await page.goto(PDP, { waitUntil: "domcontentloaded" });
  await sleep(4500);
  const feat = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    const priceText = () => (document.querySelector(".price-now, [class*=price-now i], .pdp-price")?.innerText ?? "").trim();
    return {
      priceBefore: priceText(),
      hasReviewsTab: /reviews/i.test(t),
      hasQA: /Q&A|Questions/i.test(t),
      hasFBT: /Frequently bought together/i.test(t),
      hasService: /Service commitment/i.test(t),
      hasShare: !!([...document.querySelectorAll("#suite-main button, #suite-main a")].find((x) => /share/i.test(x.innerText || "") || /share/i.test(x.getAttribute("aria-label") || ""))),
      hasSizeGuide: !!([...document.querySelectorAll("#suite-main button, #suite-main a")].find((x) => /size guide/i.test(x.innerText || ""))),
      variantBtns: [...document.querySelectorAll("#suite-main .variant, #suite-main [class*=variant i] button")].map((b) => b.innerText.trim()).slice(0, 8),
      reviewCountText: (t.match(/Customer Reviews \(\d+\)|1 Review|\(\d+\)/) || [null])[0],
    };
  });
  out.pdp.features = feat;
  // variant reprice: click L then XL, read price each time
  const clickVariant = async (name) => {
    const ok = await page.evaluate((n) => {
      const b = [...document.querySelectorAll("#suite-main .variant, #suite-main button")].find((x) => (x.innerText || "").trim() === n);
      if (b) { b.click(); return true; } return false;
    }, name);
    await sleep(1200);
    const price = await page.evaluate(() => (document.querySelector(".price-now, [class*=price-now i], .pdp-price")?.innerText ?? document.querySelector("#suite-main")?.innerText?.match(/৳[\d,]+/)?.[0] ?? "").trim());
    return { clicked: ok, price };
  };
  out.pdp.variantL = await clickVariant("L");
  out.pdp.variantXL = await clickVariant("XL");
  out.pdp.variantM = await clickVariant("M");
  // reviews tab: click it, count review entries
  const rev = await page.evaluate(() => {
    const b = [...document.querySelectorAll("#suite-main button, #suite-main [role=tab]")].find((x) => /reviews/i.test(x.innerText || ""));
    if (b) { b.click(); return true; } return false;
  });
  await sleep(1500);
  out.pdp.reviewsTab = { clicked: rev, ...(await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    return { hasCustomerReviews: /Customer Reviews/.test(t), snippet: (t.match(/Customer Reviews[\s\S]{0,120}/) || [""])[0].slice(0, 120) };
  })) };
  // Q&A: open ask form (do NOT submit — no residue)
  const qa = await page.evaluate(() => {
    const b = [...document.querySelectorAll("#suite-main button, #suite-main a")].find((x) => /ask a question|ask/i.test(x.innerText || ""));
    if (b) { b.click(); return b.innerText.trim().slice(0, 40); } return null;
  });
  await sleep(1200);
  out.pdp.qaAsk = { clicked: qa, ...(await page.evaluate(() => {
    const dlg = document.querySelector("dialog[open]");
    return { dialogOpen: !!dlg, dialogText: (dlg?.innerText ?? "").slice(0, 200), hasTextarea: !!document.querySelector("dialog[open] textarea, dialog[open] input[type=text]") };
  })) };
  // close any dialog
  await page.evaluate(() => { document.querySelector("dialog[open] [data-close], dialog[open] button[aria-label*=lose i]")?.click(); });
  await page.keyboard.press("Escape").catch(() => {});
  await sleep(500);
  // wishlist add from PDP
  const wish = await page.evaluate(() => {
    const b = [...document.querySelectorAll("#suite-main button")].find((x) => /wishlist|heart/i.test(x.innerText || "") || /wishlist/i.test(x.getAttribute("aria-label") || ""));
    if (b) { b.click(); return (b.innerText || b.getAttribute("aria-label") || "").trim().slice(0, 40); } return null;
  });
  await sleep(1500);
  out.pdp.wishlistAdd = { clicked: wish };
  out.wishlist.viaPdp = out.pdp.wishlistAdd;
  // Share click
  const share = await page.evaluate(() => {
    const b = [...document.querySelectorAll("#suite-main button, #suite-main a")].find((x) => /share/i.test(x.innerText || "") || /share/i.test(x.getAttribute("aria-label") || ""));
    if (b) { b.click(); return true; } return false;
  });
  await sleep(1200);
  out.pdp.shareClick = { clicked: share, ...(await page.evaluate(() => ({
    dialogOpen: !!document.querySelector("dialog[open]"),
    dialogText: (document.querySelector("dialog[open]")?.innerText ?? "").slice(0, 200),
    copiedToast: (document.querySelector("[role=status]")?.innerText ?? "").slice(0, 120),
  }))) };
  await page.keyboard.press("Escape").catch(() => {});
  // Size guide click
  const sg = await page.evaluate(() => {
    const b = [...document.querySelectorAll("#suite-main button, #suite-main a")].find((x) => /size guide/i.test(x.innerText || ""));
    if (b) { b.click(); return true; } return false;
  });
  await sleep(1200);
  out.pdp.sizeGuide = { clicked: sg, ...(await page.evaluate(() => ({
    dialogOpen: !!document.querySelector("dialog[open]"),
    dialogText: (document.querySelector("dialog[open]")?.innerText ?? "").slice(0, 200),
  }))) };
  await page.keyboard.press("Escape").catch(() => {});
  // add to cart via UI (variant M selected, base price)
  const added = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /add to cart/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
  await sleep(2000);
  out.cart.addedViaPdp = added;
  await ctx.close();
}

// ---------- Search: sort + filter chips ----------
{
  const { ctx, page } = await ctxWith();
  await page.goto(B + "/?q=sneakers", { waitUntil: "domcontentloaded" });
  await sleep(4000);
  out.search.presence = await page.evaluate(() => {
    const t = document.body.innerText || "";
    const btns = [...document.querySelectorAll("button, select")].map((b) => (b.innerText || b.value || "").trim()).filter(Boolean);
    return {
      hasSort: /sort/i.test(t),
      sortBtns: btns.filter((x) => /sort|price|newest|popular|rating/i.test(x)).slice(0, 8),
      chipCount: document.querySelectorAll("[class*=chip i], [class*=filter i]").length,
      cards: document.querySelectorAll(".product-card").length,
    };
  });
  // apply a sort option if present
  const sorted = await page.evaluate(() => {
    const sel = document.querySelector("select");
    if (sel) { const opts = [...sel.options].map((o) => o.text); if (opts.length > 1) { sel.selectedIndex = 1; sel.dispatchEvent(new Event("change", { bubbles: true })); return { via: "select", options: opts }; } return { via: "select", options: opts }; }
    const b = [...document.querySelectorAll("button")].find((x) => /price.*low|lowest price|sort/i.test(x.innerText || ""));
    if (b) { b.click(); return { via: "button", label: b.innerText.trim().slice(0, 40) }; }
    return { via: null };
  });
  await sleep(2500);
  out.search.sortApply = { ...sorted, cardsAfter: await page.evaluate(() => document.querySelectorAll(".product-card").length), errors: out.errors.length };
  await ctx.close();
}

// ---------- Cart: qty + / remove ----------
{
  const { ctx, page } = await ctxWith();
  await page.goto(B + "/commerce.html?view=cart", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.cart.before = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    return { snippet: t.slice(0, 300), qtyInput: document.querySelector("#suite-main input[type=number], #suite-main .qty-stepper input")?.value ?? null };
  });
  // qty + once
  const qtyPlus = await page.evaluate(() => {
    const b = [...document.querySelectorAll("#suite-main button")].find((x) => (x.innerText || "").trim() === "+" || /increase|plus/i.test(x.getAttribute("aria-label") || ""));
    if (b) { b.click(); return true; } return false;
  });
  await sleep(2500);
  out.cart.qtyPlus = { clicked: qtyPlus, ...(await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    return { qtyInput: document.querySelector("#suite-main input[type=number], #suite-main .qty-stepper input")?.value ?? null, totalMatch: (t.match(/৳[\d,]+/g) || []).slice(0, 6) };
  })) };
  // remove item
  const rem = await page.evaluate(() => {
    const b = [...document.querySelectorAll("#suite-main button")].find((x) => /remove|delete/i.test(x.innerText || "") || /remove/i.test(x.getAttribute("aria-label") || ""));
    if (b) { b.click(); return (b.innerText || b.getAttribute("aria-label") || "").trim().slice(0, 30); } return null;
  });
  await sleep(2500);
  out.cart.remove = { clicked: rem, ...(await page.evaluate(() => ({ text: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 200) }))) };
  await ctx.close();
}

// ---------- Checkout WITH coupon (UI apply, then place via API with coupon code) ----------
{
  // re-add one item via API so cart is non-empty
  const cartAdd = await api("POST", "/cart", tok, { product_id: PID, quantity: 1 });
  out.checkoutCoupon.cartReAdd = { status: cartAdd.status };
  const { ctx, page } = await ctxWith();
  await page.goto(B + "/commerce.html?view=checkout", { waitUntil: "domcontentloaded" });
  await sleep(4000);
  out.checkoutCoupon.page = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    const inputs = [...document.querySelectorAll("#suite-main input")].map((i) => ({ ph: i.placeholder || "", name: i.name || "", type: i.type })).slice(0, 12);
    return { hasCoupon: /coupon/i.test(t), couponSnippet: (t.match(/coupon[\s\S]{0,80}/i) || [""])[0], inputs, textStart: t.slice(0, 250) };
  });
  // type NOOKBF370 into coupon input and apply
  const applied = await page.evaluate(() => {
    const inp = [...document.querySelectorAll("#suite-main input")].find((i) => /coupon|code/i.test((i.placeholder || "") + (i.name || "") + (i.getAttribute("aria-label") || "")));
    if (!inp) return { found: false };
    inp.value = "NOOKBF370";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    const btn = [...document.querySelectorAll("#suite-main button")].find((x) => /apply/i.test(x.innerText || ""));
    if (btn) { btn.click(); return { found: true, applyClicked: true }; }
    return { found: true, applyClicked: false };
  });
  await sleep(2500);
  out.checkoutCoupon.uiApply = { ...applied, ...(await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    return { discountShown: /discount|৳-?370|saved/i.test(t), snippet: (t.match(/coupon[\s\S]{0,120}/i) || [""])[0].slice(0, 120), totals: (t.match(/৳[\d,]+/g) || []).slice(0, 8) };
  })) };
  // place order via API with the coupon code (UI place-order is form-fragile)
  const place = await api("POST", "/orders", tok, { address_id: out.address.addrId, payment_method: "cod", coupon_code: "NOOKBF370" });
  const ord = place.j.data?.orders?.[0];
  out.checkoutCoupon.placeOrder = { status: place.status, orderNo: ord?.order_number ?? null, orderId: ord?.id ?? null, subtotal: ord?.subtotal ?? null, discount: ord?.discount_total ?? null, total: ord?.total ?? null, bodyStart: JSON.stringify(place.j).slice(0, 300) };
  out.orders.placed = { orderNo: ord?.order_number ?? null, orderId: ord?.id ?? null };
  await ctx.close();
}

// ---------- Orders list/detail + reorder ----------
{
  const { ctx, page } = await ctxWith();
  await page.goto(B + "/commerce.html?view=account&tab=orders", { waitUntil: "domcontentloaded" });
  await sleep(4000);
  const listUrl = await page.evaluate(() => location.href);
  out.orders.list = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? document.body.innerText ?? "";
    return { url: location.href, len: t.length, hasPlacedOrder: t.includes("NK-20261201"), snippet: t.slice(0, 300) };
  });
  out.orders.list.url = listUrl;
  // open order detail (click the order number / row)
  const opened = await page.evaluate(() => {
    const b = [...document.querySelectorAll("#suite-main a, #suite-main button, #suite-main [role=button]")].find((x) => /NK-20261201/.test(x.innerText || ""));
    if (b) { b.click(); return (b.innerText || "").trim().slice(0, 40); } return null;
  });
  await sleep(2500);
  out.orders.detail = { clicked: opened, ...(await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    return { url: location.href, len: t.length, hasReorder: /reorder|buy again/i.test(t), hasCancel: /cancel/i.test(t), snippet: t.slice(0, 300) };
  })) };
  // reorder if present
  if (out.orders.detail.hasReorder) {
    const re = await page.evaluate(() => {
      const b = [...document.querySelectorAll("#suite-main button, #suite-main a")].find((x) => /reorder|buy again/i.test(x.innerText || ""));
      if (b) { b.click(); return true; } return false;
    });
    await sleep(2500);
    const cart = await api("GET", "/cart", tok);
    out.orders.reorder = { clicked: re, cartStatus: cart.status, cartBody: JSON.stringify(cart.j).slice(0, 200) };
  } else out.orders.reorder = { clicked: false, reason: "no reorder control on detail" };
  await ctx.close();
}

// ---------- Coins check-in + My Coupons + account tabs + notifications + recently viewed + wishlist ----------
{
  const { ctx, page } = await ctxWith();
  const tabCheck = async (name, url) => {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await sleep(3500);
    return await page.evaluate(() => {
      const t = document.querySelector("#suite-main")?.innerText ?? document.body.innerText ?? "";
      return { url: location.href, len: t.length, snippet: t.slice(0, 220), pageErrors: 0 };
    });
  };
  out.accountTabs.overview = await tabCheck("overview", B + "/commerce.html?view=account");
  out.accountTabs.wishlist = await tabCheck("wishlist", B + "/commerce.html?view=account&tab=wishlist");
  out.wishlist.tab = out.accountTabs.wishlist;
  out.accountTabs.profile = await tabCheck("profile", B + "/commerce.html?view=account&tab=profile");
  out.accountTabs.addresses = await tabCheck("addresses", B + "/commerce.html?view=account&tab=addresses");
  out.accountTabs.payment = await tabCheck("payment", B + "/commerce.html?view=account&tab=payment");
  out.accountTabs.notifications = await tabCheck("notifications", B + "/commerce.html?view=account&tab=notifications");
  out.accountTabs.settings = await tabCheck("settings", B + "/commerce.html?view=account&tab=settings");
  // coins tab + check-in
  await page.goto(B + "/commerce.html?view=account&tab=coins", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.coins.tab = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    return { len: t.length, snippet: t.slice(0, 250), hasCheckIn: /check.?in/i.test(t) };
  });
  if (out.coins.tab.hasCheckIn) {
    const ci = await page.evaluate(() => {
      const b = [...document.querySelectorAll("#suite-main button")].find((x) => /check.?in/i.test(x.innerText || ""));
      if (b) { b.click(); return (b.innerText || "").trim().slice(0, 40); } return null;
    });
    await sleep(2500);
    out.coins.checkIn = { clicked: ci, ...(await page.evaluate(() => {
      const t = document.querySelector("#suite-main")?.innerText ?? "";
      return { snippet: t.slice(0, 250) };
    })) };
  }
  // My Coupons tab
  await page.goto(B + "/commerce.html?view=account&tab=coupons", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.couponsTab = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    return { url: location.href, len: t.length, snippet: t.slice(0, 250), hasNookbf: /NOOKBF/i.test(t) };
  });
  // notifications: click first link if any
  await page.goto(B + "/commerce.html?view=account&tab=notifications", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.notifications = await page.evaluate(() => {
    const links = [...document.querySelectorAll("#suite-main a")].map((a) => ({ txt: (a.innerText || "").trim().slice(0, 50), href: a.getAttribute("href") }));
    return { linkCount: links.length, links: links.slice(0, 5), text: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 200) };
  });
  if (out.notifications.linkCount > 0) {
    await page.evaluate(() => { document.querySelector("#suite-main a")?.click(); });
    await sleep(2500);
    out.notifications.afterClick = await page.evaluate(() => ({ url: location.href, len: (document.querySelector("#suite-main")?.innerText ?? "").length }));
  }
  // recently viewed: home after PDP visits
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(4000);
  out.recentlyViewed = await page.evaluate(() => {
    const t = document.body.innerText || "";
    return { hasSection: /recently viewed/i.test(t), snippet: (t.match(/recently viewed[\s\S]{0,150}/i) || [""])[0].slice(0, 150) };
  });
  await ctx.close();
}

// ---------- Cleanup: cancel placed order (by UUID), delete buyer ----------
{
  const oid = out.orders.placed.orderId;
  if (oid) {
    const cancel = await api("POST", `/orders/${oid}/cancel`, tok, {});
    out.cleanup.cancel = { status: cancel.status };
  }
  const del = await api("DELETE", "/auth/account", tok, { password: pw });
  const relogin = await api("POST", "/auth/login", null, { email, password: pw });
  out.cleanup.delete = { status: del.status, reloginStatus: relogin.status };
}
fs.writeFileSync(OUT + "l45a-flow2.json", JSON.stringify(out, null, 2));
await browser.close();
console.log("L45-A flow2 done. errors:", JSON.stringify(out.errors));
console.log("pdp:", JSON.stringify(out.pdp).slice(0, 800));
console.log("checkoutCoupon:", JSON.stringify(out.checkoutCoupon).slice(0, 600));
console.log("orders:", JSON.stringify(out.orders).slice(0, 600));
console.log("cleanup:", JSON.stringify(out.cleanup));
