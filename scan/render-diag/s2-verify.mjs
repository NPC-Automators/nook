// S2 Loop 17 render verification (real Chromium, local :3000).
// Fix 1: bn dept select (early untrimmed + settled trimmed snapshots).
// Fix 2: bn "Image unavailable" -> ছবি পাওয়া যায়নি (home + cart).
// Fix 3: coins note with a 20-coin buyer (EN exact wording, then BN).
// Fix 4: bn SuperDeals badges -> সুপারডিলস.
// Fix 5: bn store page leaks.
import { chromium } from "playwright-core";
import fs from "node:fs";

const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const LOCAL = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const stamp = Date.now().toString(36);
const EMAIL = `s2-coins-${stamp}@nook.test`;
const PW = "S2-Coins-2026!";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { steps: [], pageErrors: [] };
const step = (name, ok, detail) => { out.steps.push({ name, ok, detail: String(detail ?? "").slice(0, 500) }); console.log(`${ok ? "PASS" : "FAIL"} ${name} :: ${String(detail ?? "").slice(0, 300)}`); };

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

// ---------- Part 1: bn logged-out home + store ----------
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.pageErrors.push(String(e).slice(0, 300)));
await page.addInitScript(() => localStorage.setItem("nook-market-store-language", "bn"));

// poll the dept select from navigation start to catch the pre-trim list;
// keep the LONGEST snapshot (untrimmed = 49 options, trimmed = ~31)
const navP = page.goto(LOCAL + "/", { waitUntil: "commit" });
let early = [];
for (let i = 0; i < 60; i++) {
  await sleep(150);
  const opts = await page.evaluate(() => {
    const s = document.querySelector("#search-department");
    return s ? [...s.options].map((o) => o.value + "=" + o.textContent.trim()) : null;
  }).catch(() => null);
  if (opts && opts.length > early.length) early = opts;
  if (early.length >= 49) break;
}
await navP.catch(() => {});
await sleep(5000);
const settled = await page.evaluate(() => [...document.querySelectorAll("#search-department option")].map((o) => o.value + "=" + o.textContent.trim()));
const primeEarly = early?.find((o) => o.startsWith("prime="));
step("F1 early select snapshot (info only — first paint is static 42)", true, `earlyN=${early.length} prime=${primeEarly ?? "ABSENT (expected: the 5 API rows join on merge, after first paint)"}`);
// render proof for prime: header search suggestions use departmentLabel
// with the merged index — typing "stream" must suggest it in Bangla
await page.fill("#search", "stream");
await sleep(2500);
const suggest = await page.evaluate(() => [...document.querySelectorAll("#search-suggest [data-suggest-dept]")].map((b) => b.dataset.suggestDept + "=" + b.textContent.trim()));
step("F1 prime suggested in Bangla via header search", suggest.some((s) => s === "prime=স্ট্রিমিং ও ভিডিও"), JSON.stringify(suggest));
await page.screenshot({ path: `${DIR}/s2-suggest-bn.png` });
const badSettled = settled.filter((o) => {
  const [, txt] = o.split("=");
  return !/[\u0980-\u09FF]/.test(txt) && txt !== "All";
});
step("F1 settled dept select all Bangla", badSettled.length === 0, `n=${settled.length} bad=${JSON.stringify(badSettled)}`);
const primeSettledCheck = settled.find((o) => o.startsWith("prime="));
step("F1 note: prime trimmed from settled select (0 products, expected)", !primeSettledCheck, primeSettledCheck ?? "absent (trimmed)");

const badges = await page.evaluate(() => [...document.querySelectorAll(".superdeals-badge")].map((b) => b.textContent.trim()));
step("F4 SuperDeals badges in Bangla", badges.length > 0 && badges.every((b) => b === "সুপারডিলস"), JSON.stringify([...new Set(badges)]) + ` n=${badges.length}`);
const placeholders = await page.evaluate(() => [...document.querySelectorAll(".product-no-image")].map((s) => s.textContent.trim()));
step("F2 home image placeholders in Bangla", placeholders.length > 0 && placeholders.every((t) => t === "ছবি পাওয়া যায়নি"), JSON.stringify([...new Set(placeholders)]) + ` n=${placeholders.length}`);
await page.screenshot({ path: `${DIR}/s2-home-bn.png` });

// store page (still logged out, bn)
await page.goto(LOCAL + "/commerce.html?view=store&id=demo-store", { waitUntil: "domcontentloaded" });
await sleep(5000);
const store = await page.evaluate(() => {
  const t = document.body.innerText;
  return {
    shipNoteEn: /Free shipping on orders over/.test(t),
    couponsEn: /Sign in to see this store's coupons/.test(t),
    searchEn: /Search in this store/.test(t),
    ordersEn: [...document.querySelectorAll("[data-store-sort]")].some((b) => b.textContent.trim() === "Orders"),
    sorts: [...document.querySelectorAll("[data-store-sort]")].map((b) => b.textContent.trim()),
    placeholder: document.querySelector("[data-store-search]")?.placeholder ?? "NO INPUT",
    pill: document.querySelector("[data-store-search-pill]")?.textContent.trim() ?? "NO PILL",
    shipBn: /বিনামূল্যে ডেলিভারি/.test(t),
    couponsBn: /এই দোকানের কুপন দেখতে সাইন ইন করুন/.test(t),
  };
});
step("F5 store ship-note translated", !store.shipNoteEn && store.shipBn, JSON.stringify(store.shipBn));
step("F5 store coupons sign-in translated", !store.couponsEn && store.couponsBn, JSON.stringify(store.couponsBn));
step("F5 store search pill translated (home tab; input lives on all-items tab)", !store.searchEn && store.pill === "এই দোকানে খুঁজুন", JSON.stringify({ pill: store.pill, placeholder: store.placeholder }));
step("F5 store sorts translated (home tab)", !store.ordersEn && JSON.stringify(store.sorts) === JSON.stringify(["সেরা মিল", "অর্ডার", "নতুন", "মূল্য"]), JSON.stringify(store.sorts));
// all-items tab: the search input + the second sort render live here
await page.goto(LOCAL + "/commerce.html?view=store&id=demo-store&tab=all-items", { waitUntil: "domcontentloaded" });
await sleep(5000);
const storeAll = await page.evaluate(() => ({
  placeholder: document.querySelector("[data-store-search]")?.placeholder ?? "NO INPUT",
  sorts: [...document.querySelectorAll("[data-store-sort]")].map((b) => b.textContent.trim()),
  searchEn: /Search in this store/.test(document.body.innerText),
}));
step("F5 store search input placeholder translated (all-items tab)", storeAll.placeholder === "এই দোকানে খুঁজুন", JSON.stringify(storeAll.placeholder));
step("F5 store sorts translated (all-items tab)", JSON.stringify(storeAll.sorts) === JSON.stringify(["সেরা মিল", "অর্ডার", "নতুন", "মূল্য"]) && !storeAll.searchEn, JSON.stringify(storeAll.sorts));
await page.screenshot({ path: `${DIR}/s2-store-bn-allitems.png` });
await page.screenshot({ path: `${DIR}/s2-store-bn.png` });
await ctx.close();

// ---------- Part 2: coins buyer (API setup, real browser checkout) ----------
const j = async (path, opts = {}) => {
  const r = await fetch(API + path, { ...opts, headers: { "Content-Type": "application/json", ...(opts.headers ?? {}) } });
  const txt = await r.text();
  let body; try { body = JSON.parse(txt); } catch { body = txt; }
  return { status: r.status, body };
};
const reg = await j("/api/v1/auth/register", { method: "POST", body: JSON.stringify({ email: EMAIL, password: PW, name: "S2 Coins" }) });
step("setup buyer registered", reg.status === 201 || reg.status === 200, `status=${reg.status} ${JSON.stringify(reg.body).slice(0, 200)}`);
const login = await j("/api/v1/auth/login", { method: "POST", body: JSON.stringify({ email: EMAIL, password: PW }) });
const token = login.body?.token ?? login.body?.data?.token;
step("setup buyer logged in", !!token, `status=${login.status}`);
const H = { Authorization: "Bearer " + token };
const checkin = await j("/api/v1/coins/check-in", { method: "POST", headers: H, body: JSON.stringify({}) });
const coins = await j("/api/v1/coins", { headers: H });
const balance = coins.body?.balance ?? coins.body?.data?.balance;
step("setup buyer holds 20 coins", balance === 20, `checkin=${checkin.status} balance=${balance}`);

const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const p2 = await ctx2.newPage();
p2.on("pageerror", (e) => out.pageErrors.push("coins: " + String(e).slice(0, 300)));
await p2.addInitScript((tok) => {
  localStorage.setItem("nook-token", tok);
  localStorage.setItem("nook-market-store-language", "en");
}, token);
await p2.goto(LOCAL + "/", { waitUntil: "domcontentloaded" });
await sleep(5000);
// add first product to cart via the card button
const added = await p2.evaluate(async () => {
  const btn = document.querySelector("[data-add]");
  if (!btn) return "NO ADD BUTTON";
  btn.click();
  return "clicked";
});
await sleep(3000);
step("setup product added to cart", added === "clicked", added);
await p2.goto(LOCAL + "/commerce.html?view=checkout", { waitUntil: "domcontentloaded" });
await sleep(5000);
const checkoutState = await p2.evaluate(() => ({
  hasBox: !!document.querySelector("#use-coins"),
  coinsLine: document.querySelector("#checkout-coins")?.textContent ?? "?",
  total: document.querySelector("#checkout-total")?.textContent ?? "?",
  bodyHasAddressForm: !!document.querySelector('[data-form="checkout"]'),
}));
step("checkout renders with use-coins box", checkoutState.hasBox, JSON.stringify(checkoutState));
// fill address form if the checkout needs it (L17-A pattern); harmless if already filled
const fill = await p2.evaluate(async () => {
  const set = (sel, v) => { const el = document.querySelector(sel); if (el) { el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); } };
  set('input[name="recipient"]', "S2 Coins");
  set('input[name="phone"]', "01712345678");
  set('input[name="address"]', "House 1, Road 2, Dhanmondi");
  set('input[name="zip"]', "1205");
  return "filled";
});
await sleep(1500);
const before = await p2.evaluate(() => ({
  coins: document.querySelector("#checkout-coins")?.textContent ?? "?",
  total: document.querySelector("#checkout-total")?.textContent ?? "?",
}));
await p2.click("#use-coins");
await sleep(2500);
const after = await p2.evaluate(() => ({
  note: document.querySelector("#coins-min-note")?.textContent.trim() ?? "NO NOTE",
  coins: document.querySelector("#checkout-coins")?.textContent ?? "?",
  total: document.querySelector("#checkout-total")?.textContent ?? "?",
  checked: document.querySelector("#use-coins")?.checked ?? false,
}));
step("F3 ticking use-coins shows honest explanation (EN)", after.note === "You need at least 100 coins to use them at checkout — you have 20.", JSON.stringify(after));
step("F3 coins discount stays ৳0", after.coins === "৳0" || after.coins === "0", `coins=${after.coins}`);
step("F3 total unchanged by tick", before.total === after.total, `before=${before.total} after=${after.total}`);
await p2.screenshot({ path: `${DIR}/s2-checkout-coins-en.png` });
// flip to bn, reload: persisted tick must show the Bangla note
await p2.evaluate(() => localStorage.setItem("nook-market-store-language", "bn"));
await p2.goto(LOCAL + "/commerce.html?view=checkout", { waitUntil: "domcontentloaded" });
await sleep(5000);
const bnReload = await p2.evaluate(() => ({
  note: document.querySelector("#coins-min-note")?.textContent.trim() ?? "NO NOTE",
  checked: document.querySelector("#use-coins")?.checked ?? false,
  coinsLine: [...document.querySelectorAll(".order-summary p, aside p")].map((p) => p.textContent.trim()).find((t) => t.startsWith("Coins (")) ?? "?",
}));
step("F3 Bangla note on reload with persisted tick", bnReload.note === "চেকআউটে কয়েন ব্যবহার করতে কমপক্ষে ১০০ কয়েন লাগবে — আপনার 20টি কয়েন আছে।", JSON.stringify(bnReload));
await p2.screenshot({ path: `${DIR}/s2-checkout-coins-bn.png` });
// cart failed-image placeholder in bn mode — capture ancestry so the
// render path is identifiable (productImage vs a raw suite.js copy)
await p2.goto(LOCAL + "/commerce.html?view=cart", { waitUntil: "domcontentloaded" });
await sleep(4000);
const cartPh = await p2.evaluate(() => [...document.querySelectorAll(".product-no-image")].map((s) => ({
  text: s.textContent.trim(),
  where: s.closest("article")?.className ?? s.parentElement?.className ?? "?",
})));
const cartBad = cartPh.filter((p) => p.text !== "ছবি পাওয়া যায়নি");
step("F2 cart image placeholders in Bangla (if any shown)", cartBad.length === 0, JSON.stringify(cartPh.slice(0, 8)) + ` n=${cartPh.length}`);

// ---------- cleanup: delete the test buyer via the real API ----------
const del = await j("/api/v1/auth/account", { method: "DELETE", headers: H, body: JSON.stringify({ password: PW }) });
step("cleanup test buyer deleted", del.status === 200, `status=${del.status} ${JSON.stringify(del.body).slice(0, 200)}`);
const meAfter = await j("/api/v1/auth/me", { headers: H });
step("cleanup token revoked after delete", meAfter.status === 401, `status=${meAfter.status}`);

fs.writeFileSync(`${DIR}/s2-verify.json`, JSON.stringify(out, null, 2));
console.log("PAGEERRORS:", JSON.stringify(out.pageErrors));
await browser.close();
const failed = out.steps.filter((s) => !s.ok);
console.log(failed.length === 0 ? "ALL STEPS PASS" : `${failed.length} STEPS FAIL`);
process.exit(failed.length === 0 ? 0 : 1);
