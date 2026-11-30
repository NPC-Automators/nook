// L25 F1 verify: affiliate/IPR/transparency/wholesale/categories/PDP/quick-view in BN,
// "1 Review" singular, small controls @1280. Real Chromium (headless_shell-1148).
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 25, fix: "F1-buyer", errors: [] };
const PID = "00a854be-6820-46db-b84c-54d3145599dd"; // Spykar sweater, 1 review
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "bn"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
const grab = async (url, wait = 3500) => {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await sleep(wait);
  return page.evaluate(() => (document.querySelector("#suite-main") ?? document.body).innerText);
};
const has = (t, s) => String(t).includes(s);
const check = (name, text, enGone, bnPresent) => {
  const gone = enGone.filter((s) => has(text, s));
  const present = bnPresent.filter((s) => has(text, s));
  return { name, leftoverEnglish: gone, bengaliFound: present, bengaliMissing: bnPresent.filter((s) => !has(text, s)) };
};
out.affiliate = check("affiliate", await grab(B + "/commerce.html?view=affiliate"),
  ["Affiliate programme", "Promote, earn and grow", "Nook Affiliate Programme", "Register your interest", "Invite-only pilot", "Promote and earn in 4 simple steps", "Frequently asked questions", "How does the Affiliate Program work?", "Who can join?", "What kind of support does Nook provide?", "How do I join?", "Your name", "Contact email", "Primary channel", "Register interest", "Channels"],
  ["অ্যাফিলিয়েট প্রোগ্রাম", "প্রচার করুন, আয় করুন", "আগ্রহ নিবন্ধন করুন", "শুধু আমন্ত্রিতদের পরীক্ষামূলক", "৪টি সহজ ধাপে", "সচরাচর জিজ্ঞাসিত প্রশ্ন", "প্রধান চ্যানেল"]);
out.ipr = check("ipr", await grab(B + "/commerce.html?view=ipr"),
  ["Report IPR infringement", "How reporting works", "Submit a notice", "IPR type", "Rights-holder name", "Contact email", "Listing URL or product", "Description", "Evidence links", "Submit IPR notice", "Check a report's status", "Reference number", "Check status", "My reports", "What happens next"],
  ["আইপিআর লঙ্ঘনের অভিযোগ", "অভিযোগ যেভাবে কাজ করে", "বিজ্ঞপ্তি জমা দিন", "আইপিআর ধরন", "অধিকারীর নাম", "প্রমাণের লিংক", "প্রতিবেদনের অবস্থা দেখুন", "আমার প্রতিবেদন", "এরপর কী হবে"]);
out.transparency = check("transparency", await grab(B + "/commerce.html?view=transparency"),
  ["Transparency Center", "Nook Transparency Center", "Policies", "Enforcement Actions", "Ad Repository", "DSA-related Information", "Live listings", "Active stores"],
  ["স্বচ্ছতা কেন্দ্র", "নীতিমালা", "প্রতিবেদন", "প্রয়োগমূলক ব্যবস্থা", "বিজ্ঞাপন সংগ্রহশালা"]);
out.wholesale = check("wholesale", await grab(B + "/commerce.html?view=wholesale"),
  ["Up to 55% off", "Verify identity to access benefits", "Identity verification isn't open in Nook yet", "Based on products you viewed", "Popular right now", "Nothing to reorder yet", "No bulk savings right now", "Bulk pricing, quotes, samples and Buyer Protection", "20+ units — per-unit prices for bulk orders", "Try:", "Keyword search — names"],
  ["% পর্যন্ত ছাড়", "সুবিধা পেতে পরিচয় যাচাই করুন", "পরিচয় যাচাই এখনো চালু হয়নি", "আপনি যে পণ্যগুলো দেখেছেন", "এখন জনপ্রিয়", "আবার অর্ডার করার কিছু নেই", "কোনো বাল্ক সাশ্রয় নেই", "চেষ্টা করুন:"]);
out.categories = check("categories", await grab(B + "/commerce.html?view=categories"),
  ["Explore departments and their subcategories.", "Big Sale", "Up to 55% off", "Shop deals", "Find a category", "47 departments", "1 items", "Browse department"],
  ["বিভাগ ও তাদের উপবিভাগগুলো দেখুন", "বড় সেল", "ডিল দেখুন", "একটি বিভাগ খুঁজুন", "৪৭টি বিভাগ", "১টি পণ্য"]);
console.log(JSON.stringify({ aff: out.affiliate, ipr: out.ipr, tr: out.transparency, ws: out.wholesale, cat: out.categories }, null, 1));
// PDP BN + quick view BN + singular + controls
const pdp = await grab(B + "/commerce.html?view=product&id=" + PID, 4500);
out.pdp = check("pdp", pdp,
  ["Service commitment", "Shipping Free", "Return & refund policy", "Security & Privacy", "Not listed", "1 Reviews"],
  ["সেবার অঙ্গীকার", "পাঠানো হবে", "ফেরত ও রিফান্ড নীতি"]);
out.pdpReviewsTab = await page.evaluate(() => {
  const tabs = [...document.querySelectorAll("#suite-main a, #suite-main button")].map((e) => e.innerText.trim()).filter((t) => /Review/i.test(t) || /রিভিউ/.test(t));
  return tabs.slice(0, 6);
});
// quick view: open home, click See preview on first rich card
await page.goto(B + "/", { waitUntil: "domcontentloaded" });
await sleep(4000);
await page.evaluate(() => { const b = [...document.querySelectorAll("button.preview-btn")][0]; b?.scrollIntoView(); b?.click(); });
await sleep(2500);
const qvText = await page.evaluate(() => document.querySelector("#suite-dialog")?.innerText ?? "");
out.quickView = check("quickview", qvText,
  ["Service commitment", "Shipping Free", "Delivery Dec", "Return & refund policy", "Security & Privacy", "Sold By", "Quantity", "Add to cart", "View details"],
  ["সেবার অঙ্গীকার", "বিক্রেতা", "পরিমাণ", "কার্টে যোগ করুন", "বিস্তারিত দেখুন"]);
out.quickViewDialog = await page.evaluate(() => { const d = document.querySelector("#suite-dialog"); return d ? { open: d.open } : null; });
await page.screenshot({ path: OUT + "l25fix1-quickview-bn-1280.png" });
await page.evaluate(() => document.querySelector("#suite-dialog .icon-button")?.click());
await sleep(600);
// small controls @1280 (EN context not needed — measure geometry on PDP + home)
await page.goto(B + "/commerce.html?view=product&id=" + PID, { waitUntil: "domcontentloaded" });
await sleep(4000);
out.controls = await page.evaluate(() => {
  const m = (sel) => [...document.querySelectorAll(sel)].slice(0, 5).map((el) => { const r = el.getBoundingClientRect(); return { cls: (el.className || "").toString().slice(0, 30), txt: (el.innerText || "").trim().slice(0, 18), w: Math.round(r.width), h: Math.round(r.height) }; });
  return {
    variantBtns: m(".variant-row .variant, .variant"),
    qtyBtns: m(".qty-btn"),
    qtyInput: m(".qty-stepper input"),
    couponStrip: m(".coupon-strip"),
    choiceToggle: m(".choice-toggle button"),
    sizeGuide: m(".size-guide-link"),
    dirSearch: m("#department-search"),
  };
});
// EN singular check: switch to EN, read reviews tab + quick-view meta
await ctx.addInitScript(() => {});
await page.evaluate(() => { try { localStorage.setItem("nook-market-store-language", "en"); } catch (e) {} });
await page.goto(B + "/commerce.html?view=product&id=" + PID, { waitUntil: "domcontentloaded" });
await sleep(4000);
out.singularEn = await page.evaluate(() => {
  const t = (document.querySelector("#suite-main") ?? document.body).innerText;
  return { has1Review: t.includes("1 Review"), has1Reviews: t.includes("1 Reviews"), tabs: [...document.querySelectorAll("#suite-main a, #suite-main button")].map((e) => e.innerText.trim()).filter((x) => /Review/.test(x)).slice(0, 4) };
});
await page.goto(B + "/", { waitUntil: "domcontentloaded" });
await sleep(3500);
out.heroDots = await page.evaluate(() => [...document.querySelectorAll(".hero-dot")].slice(0, 4).map((el) => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; }));
fs.writeFileSync(OUT + "l25fix1-verify.json", JSON.stringify(out, null, 2));
console.log("PDP:", JSON.stringify(out.pdp));
console.log("QV:", JSON.stringify(out.quickView));
console.log("controls:", JSON.stringify(out.controls).slice(0, 1200));
console.log("singularEn:", JSON.stringify(out.singularEn), "heroDots:", JSON.stringify(out.heroDots));
console.log("L25-F1-VERIFY DONE errors:", JSON.stringify(out.errors));
await browser.close();
