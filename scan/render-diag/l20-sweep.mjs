// l20-sweep.mjs — SAME-KIND sweep (Loop 20, user order 04:11 Dhaka): hunt the
// Sign-in/Register defect class site-wide — mismatched button heights,
// uneven baselines, ragged wraps, clipped nav/strip items, uneven icon
// spacing, awkward heading wraps, horizontal overflow. Every page, EN+BN,
// 1280+390, real Chromium, screenshots for eye review.
// Usage: node l20-sweep.mjs <lang> <width> <batch>  (batch 1=buyer, 2=seller)
import fs from "node:fs";
import { OUT, B, sleep, loginToken, launch, closeBrowser, newPage, gotoSettled, saveJson } from "./f100-l1-w4-lib.mjs";

const lang = process.argv[2] || "en";
const W = parseInt(process.argv[3] || "1280", 10);
const batch = process.argv[4] || "1";
const tag = `${lang}-${W}-b${batch}`;

const STRAW = "010f6e21-845a-4fa6-90a1-cd610ec4bca3";
const ORDER = "1ffc6eed-a559-44f5-887e-7f3ef0869d22"; // NK-20261130-0022

const BUYER_PAGES = [
  ["home", "/"],
  ["search", "/commerce.html?view=search&q=sneakers"],
  ["pdp", `/commerce.html?view=product&id=${STRAW}`],
  ["cart", "/commerce.html?view=cart"],
  ["account", "/commerce.html?view=account"],
  ["orders", "/commerce.html?view=account&tab=orders"],
  ["wishlist", "/commerce.html?view=account&tab=wishlist"],
  ["coupons", "/commerce.html?view=account&tab=coupons"],
  ["coins", "/commerce.html?view=account&tab=coins"],
  ["settings", "/commerce.html?view=account&tab=settings"],
  ["order-detail", `/commerce.html?view=order&id=${ORDER}`],
  ["help", "/commerce.html?view=help"],
  ["store", "/commerce.html?view=store&id=demo-store"],
  ["store-allitems", "/commerce.html?view=store&id=demo-store&tab=all-items"],
  ["store-feedback", "/commerce.html?view=store&id=demo-store&tab=feedback"],
  ["dept-women", "/commerce.html?view=department&id=women"],
  ["wholesale", "/commerce.html?view=wholesale"],
  ["deals", "/commerce.html?view=deals"],
];
const SELLER_PAGES = [
  ["seller-landing-out", "/commerce.html?view=seller"],
  ["seller-overview", "/commerce.html?view=seller&tab=overview"],
  ["seller-products", "/commerce.html?view=seller&tab=products"],
  ["seller-orders", "/commerce.html?view=seller&tab=orders"],
  ["seller-finances", "/commerce.html?view=seller&tab=finances"],
  ["seller-notifications", "/commerce.html?view=seller&tab=notifications"],
  ["seller-ds", "/commerce.html?view=seller&tab=ds-centre"],
  ["seller-campaigns", "/commerce.html?view=seller&tab=campaigns"],
  ["seller-guides", "/commerce.html?view=seller&tab=guides"],
  ["seller-settings", "/commerce.html?view=seller&tab=settings"],
  ["seller-register", "/commerce.html?view=seller-register"],
  ["seller-landing-in", "/commerce.html?view=seller"],
];
const PAGES = batch === "2" ? SELLER_PAGES : BUYER_PAGES;

const browser = await launch();
const sellerTok = await loginToken();
const buyerTok = await loginToken("esc-test-buyer@nook.demo", "EscTest-2026!");
const out = { lang, width: W, batch, pages: {}, pageErrors: [] };

for (const [name, url] of PAGES) {
  const tok = batch === "2" ? sellerTok : (name === "seller-landing-out" ? null : buyerTok);
  // seller landing "in" uses the seller token; landing "out" is logged out
  const useTok = name === "seller-landing-in" ? sellerTok : tok;
  try {
    const { ctx, page, errors } = await newPage(browser, W, lang, useTok);
    await gotoSettled(page, url, 3500);
    const m = await page.evaluate(() => {
      const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
      const res = {
        docOverX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        scrollW: document.documentElement.scrollWidth,
        h1: norm(document.querySelector("#suite-main h1, main h1, h1")?.textContent),
        rows: [], clipped: [],
      };
      // --- sibling button/link groups with mismatched heights (same parent, same y-band) ---
      const els = [...document.querySelectorAll("#suite-main button, #suite-main a, .market-header-main button, .market-header-main a, #suite-main input[type=button], #suite-main input[type=submit]")].filter((e) => {
        const r = e.getBoundingClientRect();
        const cs = getComputedStyle(e);
        return r.width > 0 && r.height > 0 && cs.display !== "none" && cs.visibility !== "hidden";
      });
      const byParent = new Map();
      for (const e of els) {
        const p = e.parentElement;
        if (!p) continue;
        const key = p.tagName + "." + (p.className || "").toString().slice(0, 40) + "@" + Math.round(e.getBoundingClientRect().y / 4);
        if (!byParent.has(key)) byParent.set(key, []);
        byParent.get(key).push(e);
      }
      for (const [key, group] of byParent) {
        if (group.length < 2) continue;
        const hs = group.map((e) => Math.round(e.getBoundingClientRect().height));
        const ys = group.map((e) => Math.round(e.getBoundingClientRect().y));
        const hSpread = Math.max(...hs) - Math.min(...hs);
        const ySpread = Math.max(...ys) - Math.min(...ys);
        if (hSpread > 2 || ySpread > 2) {
          res.rows.push({
            parent: key,
            members: group.slice(0, 5).map((e) => ({ t: norm(e.textContent).slice(0, 28), h: Math.round(e.getBoundingClientRect().height), y: Math.round(e.getBoundingClientRect().y), w: Math.round(e.getBoundingClientRect().width) })),
            hSpread, ySpread,
          });
        }
      }
      // --- clipped leaf text (scrollWidth > clientWidth, not in a scroller) ---
      for (const el of document.querySelectorAll("#suite-main *, .market-header-main *")) {
        if (res.clipped.length >= 8) break;
        if (el.children.length !== 0) continue;
        const t = norm(el.textContent);
        if (!t) continue;
        const cs = getComputedStyle(el);
        if (cs.overflowX !== "visible") continue;
        if (el.scrollWidth > el.clientWidth + 1) {
          res.clipped.push({ tag: el.tagName, cls: (el.className || "").toString().slice(0, 40), text: t.slice(0, 44), sw: el.scrollWidth, cw: el.clientWidth });
        }
      }
      return res;
    });
    out.pages[name] = { url, ...m, pageErrors: errors };
    out.pageErrors.push(...errors.map((e) => `${name}: ${e}`));
    await page.screenshot({ path: `${OUT}l20-sweep-${tag}-${name}.png` });
    const flags = [];
    if (m.docOverX) flags.push(`OVERFLOW scrollW=${m.scrollW}`);
    if (m.rows.length) flags.push(`${m.rows.length} ragged row(s)`);
    if (m.clipped.length) flags.push(`${m.clipped.length} clipped`);
    console.log(`${name} ${flags.join(" | ") || "clean"}`);
    await ctx.close();
  } catch (e) {
    out.pages[name] = { url, error: String(e).slice(0, 200) };
    console.log(`${name} ERROR ${String(e).slice(0, 120)}`);
  }
}
await closeBrowser(browser);
saveJson(`l20-sweep-${tag}.json`, out);
const flagged = Object.entries(out.pages).filter(([, p]) => p.docOverX || (p.rows && p.rows.length) || (p.clipped && p.clipped.length));
console.log(`\nBATCH ${tag}: ${PAGES.length} pages, ${flagged.length} flagged, pageErrors=${out.pageErrors.length}`);
for (const [n, p] of flagged) console.log("FLAGGED:", n, JSON.stringify({ over: p.docOverX, rows: (p.rows || []).length, clipped: (p.clipped || []).length }));
