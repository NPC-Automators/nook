// R1 Loop 16 fix probe: baseline + verify. Usage: node r1-probe.mjs <tag>
// tag = baseline | verify. Writes r1-<tag>.json + r1-<tag>-*.png
import { chromium } from "playwright-core";
import fs from "node:fs";

const TAG = process.argv[2] || "baseline";
const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const EMAIL = "r1-test-buyer@nook.test";
const PW = "R1-Test-2026!";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- test buyer login + cart via real API ---
const loginRes = await fetch(`${API}/api/v1/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: EMAIL, password: PW }),
});
const loginJson = await loginRes.json();
const token = loginJson?.data?.token;
if (!token) { console.error("LOGIN FAILED", loginRes.status, JSON.stringify(loginJson).slice(0, 300)); process.exit(1); }
const prodRes = await fetch(`${API}/api/v1/products?per_page=5`);
const prodJson = await prodRes.json();
const items = prodJson?.data?.items ?? prodJson?.items ?? [];
const prod = items.find((p) => (p.stock ?? 1) > 0) ?? items[0];
const PID = prod?.id;
console.log("buyer ok, product:", PID, prod?.name);
await fetch(`${API}/api/v1/cart`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
  body: JSON.stringify({ product_id: PID, quantity: 1 }),
}).then(async (r) => console.log("cart add:", r.status, (await r.text()).slice(0, 160)));

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const out = { tag: TAG, productId: PID, checks: {} };
const check = (name, pass, detail) => { out.checks[name] = { pass, detail }; console.log(`${pass ? "PASS" : "FAIL"} ${name} :: ${detail}`); };

async function newPage({ w, h, bn, authed }) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  await ctx.addInitScript(({ bn, token }) => {
    try {
      if (bn) localStorage.setItem("nook-market-store-language", "bn");
      if (token) localStorage.setItem("nook-token", token);
    } catch {}
  }, { bn, token: authed ? token : null });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  return { ctx, page, errs };
}
async function shot(page, name) {
  await page.screenshot({ path: `${DIR}/r1-${TAG}-${name}.png` });
}
const txt = (page) => page.evaluate(() => document.body.innerText);
const overflow = (page) => page.evaluate(() => ({
  sw: document.documentElement.scrollWidth, iw: window.innerWidth,
  tables: [...document.querySelectorAll("table.policy-table")].map((t) => Math.round(t.getBoundingClientRect().width)),
}));

// --- 1. returns-policy @390 bn ---
{
  const { ctx, page, errs } = await newPage({ w: 390, h: 844, bn: true, authed: false });
  await page.goto(`${B}/commerce.html?view=returns-policy`, { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const o = await overflow(page);
  check("returns-policy 390 no-h-overflow", o.sw === o.iw, `scrollWidth=${o.sw} innerWidth=${o.iw} tables=${JSON.stringify(o.tables)}`);
  check("returns-policy 390 no-pageerrors", errs.length === 0, JSON.stringify(errs));
  await shot(page, "returns-390");
  await ctx.close();
}
// --- 2. help return-categories article @390 bn ---
{
  const { ctx, page, errs } = await newPage({ w: 390, h: 844, bn: true, authed: false });
  await page.goto(`${B}/commerce.html?view=help&article=return-categories`, { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const o = await overflow(page);
  const body = await txt(page);
  check("help return-categories 390 no-h-overflow", o.sw === o.iw, `scrollWidth=${o.sw} innerWidth=${o.iw} tables=${JSON.stringify(o.tables)} articleShown=${/Formal clothing/.test(body)}`);
  await shot(page, "help-return-cats-390");
  await ctx.close();
}
// --- 3. transparency @390 bn ---
{
  const { ctx, page, errs } = await newPage({ w: 390, h: 844, bn: true, authed: false });
  await page.goto(`${B}/commerce.html?view=transparency`, { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const o = await overflow(page);
  const wide = await page.evaluate(() => {
    const bad = [];
    for (const el of document.querySelectorAll("body *")) {
      const r = el.getBoundingClientRect();
      if (r.right > 391 && r.width > 0) bad.push(`${el.tagName}.${String(el.className).split(" ")[0]} right=${Math.round(r.right)} w=${Math.round(r.width)} :: ${(el.textContent || "").trim().slice(0, 60)}`);
      if (bad.length >= 8) break;
    }
    return bad;
  });
  check("transparency 390 no-h-overflow", o.sw === o.iw, `scrollWidth=${o.sw} innerWidth=${o.iw} tables=${JSON.stringify(o.tables)} wide=${JSON.stringify(wide)}`);
  await shot(page, "transparency-390");
  await ctx.close();
}
// --- 4. home bn @1280: header nav select + free-shipping note ---
{
  const { ctx, page, errs } = await newPage({ w: 1280, h: 900, bn: true, authed: false });
  await page.goto(`${B}/`, { waitUntil: "domcontentloaded" });
  await sleep(5000);
  const r = await page.evaluate(() => {
    const opt = document.querySelector('#search-department option[value="deals"]');
    const ship = [...document.querySelectorAll(".ship-note")].map((e) => e.textContent.trim()).slice(0, 3);
    const dealsH = [...document.querySelectorAll("h3")].map((e) => e.textContent.trim()).filter((t) => /অফার|deals/i.test(t));
    const hasBnDeals = document.body.innerText.includes("আজকের অফার");
    return { opt: opt?.textContent?.trim(), ship, dealsH, hasBnDeals };
  });
  check("header nav deals option Bangla", r.opt === "আজকের অফার", JSON.stringify(r.opt));
  check("home ship-note Bangla", r.ship.length > 0 && r.ship.every((s) => !/Free shipping/.test(s)), JSON.stringify(r.ship));
  check("home deals heading Bangla", r.hasBnDeals, JSON.stringify({ dealsH: r.dealsH, hasBnDeals: r.hasBnDeals }));
  await shot(page, "home-bn-1280");
  await ctx.close();
}
// --- 5. PDP bn @1280 + @390 ---
for (const w of [1280, 390]) {
  const { ctx, page, errs } = await newPage({ w, h: 900, bn: true, authed: false });
  await page.goto(`${B}/commerce.html?view=product&id=${PID}`, { waitUntil: "domcontentloaded" });
  await sleep(4500);
  const r = await page.evaluate(() => {
    const t = document.body.innerText;
    const moreTab = document.querySelector('[data-do="product-tab"][data-value="more"]');
    const h2s = [...document.querySelectorAll("h2")].map((e) => e.textContent.trim());
    const stockLine = (t.match(/.*(In stock|স্টকে আছে).*/g) || []).slice(0, 3);
    const freeLine = (t.match(/.*(Free shipping on orders|বিনামূল্যে ডেলিভারি).*/g) || []).slice(0, 3);
    return {
      moreTab: moreTab?.textContent?.trim(),
      moreH2: h2s.filter((s) => /More to love|আরও পছন্দের/.test(s)),
      stockLine, freeLine,
      hasEnglishMore: /More to love/.test(t),
      hasEnglishStock: /In stock \(\d+ units\)/.test(t),
      hasEnglishFree: /Free shipping on orders over/.test(t),
    };
  });
  check(`PDP ${w} more-tab Bangla`, r.moreTab === "আরও পছন্দের পণ্য", JSON.stringify(r.moreTab));
  check(`PDP ${w} more-h2 Bangla`, r.moreH2.length > 0 && r.moreH2.every((s) => s === "আরও পছন্দের পণ্য"), JSON.stringify(r.moreH2));
  check(`PDP ${w} stock line Bangla`, !r.hasEnglishStock && r.stockLine.length > 0, JSON.stringify(r.stockLine));
  check(`PDP ${w} free-ship bullet Bangla`, !r.hasEnglishFree, JSON.stringify(r.freeLine));
  check(`PDP ${w} no-pageerrors`, errs.length === 0, JSON.stringify(errs));
  await shot(page, `pdp-bn-${w}`);
  await ctx.close();
}
// --- 6. cart logged-out bn @390 ---
{
  const { ctx, page, errs } = await newPage({ w: 390, h: 844, bn: true, authed: false });
  await page.goto(`${B}/commerce.html?view=cart`, { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const r = await page.evaluate(() => {
    const t = document.body.innerText;
    return {
      hasEnglishPrompt: /Sign in to see your cart/.test(t),
      hasBanglaPrompt: /কার্ট দেখতে সাইন ইন করুন/.test(t),
      signInBtn: document.querySelector('button[data-do="sign-in"]')?.textContent?.trim(),
    };
  });
  check("cart logged-out prompt Bangla", !r.hasEnglishPrompt && r.hasBanglaPrompt, JSON.stringify(r));
  check("cart logged-out button Bangla", r.signInBtn === "সাইন ইন", JSON.stringify(r));
  await shot(page, "cart-bn-390");
  await ctx.close();
}
// --- 7. checkout logged-in bn @1280 + @390 ---
for (const w of [1280, 390]) {
  const { ctx, page, errs } = await newPage({ w, h: 900, bn: true, authed: true });
  await page.goto(`${B}/commerce.html?view=checkout`, { waitUntil: "domcontentloaded" });
  await sleep(5000);
  const r = await page.evaluate(() => {
    const t = document.body.innerText;
    return {
      hasEnglishTax: /Tax \(VAT\)/.test(t),
      hasBanglaTax: /কর \(ভ্যাট\)/.test(t),
      hasEnglishSafe: /Safe payments/.test(t),
      hasBanglaSafe: /নিরাপদ পেমেন্ট/.test(t),
      summaryShown: /Order summary|অর্ডারের সারাংশ/.test(t),
    };
  });
  check(`checkout ${w} tax Bangla`, !r.hasEnglishTax && r.hasBanglaTax, JSON.stringify(r));
  check(`checkout ${w} safe-payments Bangla`, !r.hasEnglishSafe && r.hasBanglaSafe, JSON.stringify(r));
  check(`checkout ${w} summary renders`, r.summaryShown, JSON.stringify(r));
  await shot(page, `checkout-bn-${w}`);
  await ctx.close();
}
// --- 8. returns-policy @1280 sanity (no regression) ---
{
  const { ctx, page, errs } = await newPage({ w: 1280, h: 900, bn: false, authed: false });
  await page.goto(`${B}/commerce.html?view=returns-policy`, { waitUntil: "domcontentloaded" });
  await sleep(3000);
  const o = await overflow(page);
  check("returns-policy 1280 no-h-overflow", o.sw === o.iw, `scrollWidth=${o.sw} innerWidth=${o.iw}`);
  await ctx.close();
}
fs.writeFileSync(`${DIR}/r1-${TAG}.json`, JSON.stringify(out, null, 2));
console.log(`WROTE r1-${TAG}.json`);
await browser.close();
