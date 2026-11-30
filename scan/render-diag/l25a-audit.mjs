// L25-A buyer audit: sweep EN/BN x 1280/390 + buyer roleplay + chrome BN + dialog close x.
// Real Chromium (headless_shell-1148), local :3000. No backend changes; test buyer deleted via API.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 25, lane: "A-buyer", errors: [], sweep: {}, flow: {}, chromeBn: {}, closeBtn: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

// ---------- sweep ----------
const prodRes = await fetch(API + "/products?per_page=1").then((r) => r.json()).catch(() => ({}));
const pid = prodRes.items?.[0]?.id ?? prodRes.data?.items?.[0]?.id ?? "";
const views = [
  ["home", "/"], ["search", "/?q=shoes"], ["deals", "/?department=deals#catalogue"],
  ["pdp", "/commerce.html?view=product&id=" + encodeURIComponent(pid)],
  ["cart", "/commerce.html?view=cart"], ["orders", "/commerce.html?view=orders"],
  ["account", "/commerce.html?view=account"], ["help", "/commerce.html?view=help"],
  ["wholesale", "/commerce.html?view=wholesale"], ["store", "/commerce.html?view=store&id=demo-store"],
  ["categories", "/commerce.html?view=categories"], ["protection", "/commerce.html?view=protection"],
  ["affiliate", "/commerce.html?view=affiliate"], ["ipr", "/commerce.html?view=ipr"],
];
for (const lang of ["en", "bn"]) {
  for (const w of [1280, 390]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
    await ctx.addInitScript((l) => { try { localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, lang);
    const page = await ctx.newPage();
    const errs = [];
    page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
    for (const [name, url] of views) {
      try {
        await page.goto(B + url, { waitUntil: "domcontentloaded", timeout: 30000 });
        await sleep(3500);
        const info = await page.evaluate(() => {
          const sw = document.documentElement.scrollWidth, iw = window.innerWidth;
          const small = [...document.querySelectorAll("a,button,input,select,textarea,[role=button]")].filter((el) => {
            const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && r.height < 44 && cs.visibility !== "hidden" && cs.display !== "none" && el.offsetParent !== null;
          }).map((el) => ({ tag: el.tagName, txt: (el.innerText || el.value || el.getAttribute("aria-label") || el.name || "").trim().slice(0, 40), h: Math.round(el.getBoundingClientRect().height), w: Math.round(el.getBoundingClientRect().width) }));
          // Latin-leaf leak scan (BN only meaningful): visible leaf text with >=3 Latin letters, outside product cards
          const latin = [];
          const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
          let n;
          while ((n = walk.nextNode())) {
            if (n.children.length === 0 && n.closest(".product-card,.rich-card") === null) {
              const t = (n.textContent || "").trim();
              if (/[A-Za-z]{3,}/.test(t) && t.length < 120 && !/^\d+$/.test(t)) latin.push(t.slice(0, 80));
            }
          }
          const hashLinks = [...document.querySelectorAll('a[href="#"]')].length;
          const imgs = [...document.querySelectorAll("img")].filter((i) => i.complete && i.naturalWidth === 0 && i.src).length;
          return { scrollW: sw, innerW: iw, overflow: sw - iw, smallCount: small.length, small: small.slice(0, 10), latinCount: latin.length, latin: latin.slice(0, 25), hashLinks, brokenImgs: imgs, h1: document.querySelector("h1")?.textContent?.trim().slice(0, 60) ?? "", title: document.title.slice(0, 60) };
        });
        out.sweep[`${lang}-${w}-${name}`] = { ...info, pageErrors: errs.splice(0) };
        console.log(`${lang} ${w} ${name}: overflow=${info.overflow} small=${info.smallCount} latin=${info.latinCount} errs=${errs.length}`);
      } catch (e) { out.sweep[`${lang}-${w}-${name}`] = { error: String(e).slice(0, 200) }; console.log(`${lang} ${w} ${name}: ERROR ${String(e).slice(0, 120)}`); }
    }
    await ctx.close();
  }
}

// ---------- BN page chrome (carry-over 10) ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "bn"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("chromeBn pageerror: " + String(e).slice(0, 160)));
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(4000);
  out.chromeBn = await page.evaluate(() => ({
    skipLink: document.querySelector("a.skip")?.textContent?.trim() ?? null,
    trendingTitle: document.querySelector("#trending-title")?.textContent?.trim() ?? null,
    trendingChips: [...document.querySelectorAll("#trending-chips *")].map((e) => e.textContent.trim()).slice(0, 8),
    footerSocialHeading: [...document.querySelectorAll("footer h3")].map((e) => e.textContent.trim()),
    socialNames: document.querySelector(".social-names")?.textContent?.trim() ?? null,
    socialNote: [...document.querySelectorAll("footer .muted")].map((e) => e.textContent.trim()).filter((t) => /social|Nook has/i.test(t)),
    shortcutsHint: document.querySelector("#nook-shortcuts-hint")?.textContent?.trim() ?? null,
    legalNook: [...document.querySelectorAll(".footer-legal *")].map((e) => e.textContent.trim()).slice(0, 12),
    langAttr: document.documentElement.lang,
  }));
  // open shortcuts dialog via hint (BN) and read its heading
  try {
    await page.evaluate(() => document.querySelector("#nook-shortcuts-hint")?.click());
    await sleep(800);
    out.chromeBn.shortcutsDialog = await page.evaluate(() => {
      const d = document.querySelector("#nook-shortcuts-dialog");
      return d ? { open: d.open, text: d.innerText.slice(0, 300) } : null;
    });
  } catch (e) { out.chromeBn.shortcutsDialog = { error: String(e).slice(0, 120) }; }
  console.log("chromeBn:", JSON.stringify(out.chromeBn).slice(0, 900));
  await ctx.close();
}

// ---------- dialog close x @1280 + @390 ----------
for (const w of [1280, 390]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push(`close${w} pageerror: ` + String(e).slice(0, 160)));
  await page.goto(B + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /sign in/i.test(x.innerText || "")); b?.click(); });
  await sleep(1800);
  const m = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]");
    if (!d) return { open: false };
    const btn = d.querySelector(".icon-button");
    const r = btn?.getBoundingClientRect();
    const cs = btn ? getComputedStyle(btn) : null;
    return { open: true, x: btn ? { w: Math.round(r.width), h: Math.round(r.height), minH: cs?.minHeight, minW: cs?.minWidth } : null };
  });
  out.closeBtn[w] = m;
  console.log(`close x @${w}:`, JSON.stringify(m));
  await page.screenshot({ path: OUT + `l25a-auth-dialog-${w}.png` });
  await ctx.close();
}

// ---------- buyer roleplay ----------
{
  const EMAIL = "l25a-buyer@nook.test", PASS = "L25aBuyer-1!";
  const reg = await api("POST", "/auth/register", null, { name: "L25A Buyer", email: EMAIL, password: PASS, phone: "01712345678" });
  let tok = reg.j.data?.token ?? reg.j.token ?? null;
  if (!tok) { const lg = await api("POST", "/auth/login", null, { email: EMAIL, password: PASS }); tok = lg.j.data?.token ?? lg.j.token; }
  out.flow.register = { status: reg.status, hasToken: !!tok };
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, tok);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("flow pageerror: " + String(e).slice(0, 160)));
  page.on("dialog", async (d) => { out.flow.nativeDialog = d.type() + ": " + d.message().slice(0, 120); await d.accept(); });
  // PDP: variant + add to cart
  await page.goto(B + "/commerce.html?view=product&id=" + encodeURIComponent(pid), { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.flow.pdp = await page.evaluate(() => ({ title: document.querySelector("#suite-main")?.innerText.slice(0, 120) ?? "", hasAdd: [...document.querySelectorAll("button")].some((b) => /add to cart/i.test(b.innerText || "")) }));
  const added = await page.evaluate(() => {
    const b = [...document.querySelectorAll("#suite-main button")].find((x) => /add to cart/i.test(x.innerText || ""));
    if (b) { b.click(); return true; } return false;
  });
  await sleep(2500);
  out.flow.addToCartClicked = added;
  out.flow.cartCount = await page.evaluate(() => document.body.innerText.match(/Cart \((\d+)\)/)?.[1] ?? document.querySelector(".cart-count")?.textContent ?? "?");
  // cart -> checkout
  await page.goto(B + "/commerce.html?view=cart", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.flow.cart = await page.evaluate(() => ({ text: document.querySelector("#suite-main")?.innerText.slice(0, 200) ?? "" }));
  const co = await page.evaluate(() => {
    const b = [...document.querySelectorAll("#suite-main button, #suite-main a")].find((x) => /checkout|place order/i.test(x.innerText || ""));
    if (b) { b.click(); return b.innerText.trim().slice(0, 40); } return null;
  });
  await sleep(3000);
  out.flow.checkoutBtn = co;
  out.flow.checkoutFields = await page.evaluate(() => [...document.querySelectorAll("#suite-main input, #suite-main select, #suite-main textarea")].map((e) => ({ name: e.name, type: e.type, ph: (e.placeholder || "").slice(0, 30) })));
  // fill address generically
  const fill = async (name, val) => { const el = await page.$(`#suite-main [name="${name}"]`); if (el) { await el.fill(val); return true; } return false; };
  out.flow.filled = {};
  for (const [n, v] of [["name", "L25A Buyer"], ["fullName", "L25A Buyer"], ["phone", "01712345678"], ["address", "House 1, Road 2, Dhanmondi, Dhaka"], ["city", "Dhaka"], ["district", "Dhaka"]]) out.flow.filled[n] = await fill(n, v);
  const placed = await page.evaluate(() => {
    const b = [...document.querySelectorAll("#suite-main button")].find((x) => /place order/i.test(x.innerText || ""));
    if (b) { b.click(); return b.innerText.trim().slice(0, 40); } return null;
  });
  await sleep(4000);
  out.flow.placeBtn = placed;
  out.flow.afterPlace = await page.evaluate(() => ({ url: location.href, text: document.querySelector("#suite-main")?.innerText.slice(0, 250) ?? "" }));
  const orders = await api("GET", "/orders", tok);
  out.flow.ordersApi = { status: orders.status, count: (orders.j.data?.items ?? orders.j.items ?? []).length, first: (orders.j.data?.items ?? orders.j.items ?? [])[0]?.order_number ?? (orders.j.data?.items ?? orders.j.items ?? [])[0]?.id ?? null };
  // orders page + cancel via UI if possible
  await page.goto(B + "/commerce.html?view=orders", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.flow.ordersPage = await page.evaluate(() => document.querySelector("#suite-main")?.innerText.slice(0, 200) ?? "");
  await page.screenshot({ path: OUT + "l25a-orders-1280.png" });
  // cleanup: delete buyer via API (deletes orders too)
  const del = await api("DELETE", "/auth/account", tok, { password: PASS });
  out.flow.cleanup = { status: del.status, j: del.j };
  const relog = await api("POST", "/auth/login", null, { email: EMAIL, password: PASS });
  out.flow.reloginAfterDelete = relog.status;
  await ctx.close();
  console.log("flow:", JSON.stringify(out.flow).slice(0, 1500));
}
fs.writeFileSync(OUT + "l25a-audit.json", JSON.stringify(out, null, 2));
console.log("L25-A DONE errors:", JSON.stringify(out.errors));
await browser.close();
