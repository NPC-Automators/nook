import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const PID = "00a854be-6820-46db-b84c-54d3145599dd";
const out = { checks: {}, errs: {} };
const has = (text, s) => text.includes(s);
const hasAny = (text, arr) => arr.filter((s) => text.includes(s));
async function pageText(lang, url, w, waitFor) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript((l) => { try { localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, lang);
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  await page.goto(B + url, { waitUntil: "domcontentloaded", timeout: 30000 });
  if (waitFor) { try { await page.waitForSelector(waitFor, { timeout: 15000 }); } catch {} }
  await sleep(1200);
  const text = await page.evaluate(() => document.body.innerText);
  const extra = await page.evaluate(() => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0; };
    const meas = (els) => els.filter(vis).map((el) => { const r = el.getBoundingClientRect(); return { t: (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 40), w: Math.round(r.width), h: Math.round(r.height), cls: String(el.className || "").slice(0, 50) }; });
    const all = [...document.querySelectorAll("button, a, input")];
    return {
      railArrows: meas(all.filter((b) => b.classList.contains("rail-arrow"))),
      viewAll: meas(all.filter((b) => b.classList.contains("text-button") && /view all/i.test(b.textContent || ""))),
      couponMore: meas(all.filter((b) => b.classList.contains("hero-coupon-more"))),
      heroDots: meas([...document.querySelectorAll(".hero-dot")]),
      deptSearch: [...document.querySelectorAll("#department-search")].map((el) => { const r = el.getBoundingClientRect(); return { h: Math.round(r.height) }; }),
      variantBtns: meas(all.filter((b) => b.tagName === "BUTTON" && /^(S|M|L|XL)$/.test((b.textContent || "").trim()))),
      qtyBtns: meas(all.filter((b) => b.tagName === "BUTTON" && /^(−|\+)$/.test((b.textContent || "").trim()))),
      sizeGuide: meas(all.filter((b) => /size guide/i.test(b.textContent || ""))),
      couponStrip: meas(all.filter((b) => b.classList.contains("coupon-strip"))),
      retailWholesale: meas(all.filter((b) => b.tagName === "BUTTON" && /^(Retail|Wholesale)$/.test((b.textContent || "").trim()))),
      promptLinks: [...document.querySelectorAll(".biz-prompts a")].map((a) => ({ label: a.textContent.trim(), href: a.getAttribute("href") })),
    };
  });
  await ctx.close();
  return { text, errs, extra };
}
// --- 1. Affiliate + IPR + Transparency BN/EN, 1280 + 390
for (const w of [1280, 390]) {
  for (const [name, url] of [["affiliate", "/commerce.html?view=affiliate"], ["ipr", "/commerce.html?view=ipr"], ["transparency", "/commerce.html?view=transparency"]]) {
    const bn = await pageText("bn", url, w, ".policy-body, .surface");
    const en = await pageText("en", url, w, ".policy-body, .surface");
    const key = `${name}_bn_${w}`;
    out.checks[key] = {
      errs: bn.errs,
      homeCrumbBn: has(bn.text, "হোম"),
      homeCrumbEnStillEnglish: has(bn.text, "\nHome\n") ? "STILL-EN-Home-leaf?" : "no-EN-Home",
      enHasHome: has(en.text, "Home"),
    };
    if (name === "affiliate") {
      out.checks[key].bnStrings = hasAny(bn.text, ["অ্যাফিলিয়েট প্রোগ্রাম", "প্রচার করুন, আয় করুন, বড় হোন", "৭২৫টি পণ্য", "১২টি দোকান", "২৯টি বিভাগ", "শুধু আমন্ত্রিতদের পরীক্ষামূলক প্রোগ্রাম", "কমিশনের হার নির্ধারণ হয় ক্যাম্পেইন অনুযায়ী", "৪টি সহজ ধাপে প্রচার করুন ও আয় করুন", "১. পণ্য বেছে নিন", "২. আপনার চ্যানেলে প্রচার করুন", "৩. আরও ট্র্যাফিক", "৪. কমিশন পান"]);
      out.checks[key].enLeftovers = hasAny(bn.text, ["Affiliate programme", "Promote, earn and grow", "725 listings", "12 stores", "29 departments", "Invite-only pilot", "Commission rates are set per campaign", "Promote and earn in 4 simple steps", "Register your interest in the Nook Affiliate Programme"]);
      out.checks[key].enControl = hasAny(en.text, ["Affiliate programme", "Promote, earn and grow", "725 listings", "Nook Affiliate Programme"]);
    }
    if (name === "ipr") {
      out.checks[key].bnStrings = hasAny(bn.text, ["আইপিআর লঙ্ঘনের অভিযোগ জানান", "অভিযোগ যেভাবে কাজ করে — ৪ ধাপ", "১. অ্যাকাউন্ট নিবন্ধন", "২. আইপিআর যাচাইকরণ", "৩. বিজ্ঞপ্তি জমা", "৪. অবস্থা যাচাই", "বিজ্ঞপ্তি জমা দিন", "ট্রেডমার্ক", "কপিরাইট", "পেটেন্ট", "প্রমাণ শুধু লিংক", "আইপিআর বিজ্ঞপ্তি জমা দিন"]);
      out.checks[key].enLeftovers = hasAny(bn.text, ["Report IPR infringement", "How reporting works", "Account Registration", "IPR Authentication", "Notice Submission", "Status Check", "Submit a notice", "Trademark", "Copyright", "Patent", "Evidence is links only", "Submit IPR notice"]);
      out.checks[key].enControl = hasAny(en.text, ["Report IPR infringement", "How reporting works — 4 steps", "Submit IPR notice"]);
    }
    console.log(key, JSON.stringify(out.checks[key]));
  }
}
// --- 2. Wholesale BN/EN 1280 + 390 (prompts + bar title)
for (const w of [1280, 390]) {
  const bn = await pageText("bn", "/commerce.html?view=wholesale", w, "#bulk-grid");
  const en = await pageText("en", "/commerce.html?view=wholesale", w, "#bulk-grid");
  out.checks[`wholesale_bn_${w}`] = {
    errs: bn.errs,
    bizBarBn: has(bn.text, "নুক বিজনেস"),
    bizBarEnLeftover: has(bn.text, "Nook Business"),
    promptsBn: hasAny(bn.text, ["পুনঃবিক্রয়ের জন্য ফোনের কেস", "বাল্কে রান্নাঘরের গ্যাজেট", "পাইকারি LED স্ট্রিপ লাইট"]),
    promptsEnLeftover: hasAny(bn.text, ["Phone cases for resale", "Kitchen gadgets in bulk", "LED strip lights wholesale"]),
    promptHrefs: bn.extra.promptLinks,
    servicesBn: hasAny(bn.text, ["সেবা", "আর্থিক সেবা", "আইটেম বিশ্লেষণ", "ড্রপশিপিং API", "পণ্য সোর্সিংয়ের জন্য RFQ", "ব্যবসা শুরুর টিপস"]),
    festBn: has(bn.text, "পাইকারি উৎসব") && has(bn.text, "৫৫% পর্যন্ত ছাড়"),
    enControl: hasAny(en.text, ["Nook Business", "Phone cases for resale", "WHOLESALE FEST", "Up to 55% off"]),
  };
  console.log(`wholesale_bn_${w}`, JSON.stringify(out.checks[`wholesale_bn_${w}`]));
}
// --- 2b. Wholesale-cat saleBanner BN/EN
for (const lang of ["bn", "en"]) {
  const r = await pageText(lang, "/commerce.html?view=wholesale-cat&dept=men", 1280, ".wholesale-nav");
  out.checks[`wholesalecat_${lang}`] = { errs: r.errs, banner: lang === "bn" ? has(r.text, "বড় সেল — ৫৫% পর্যন্ত ছাড়") : has(r.text, "Big Sale — up to 55% off"), bannerEnLeftover: lang === "bn" ? has(r.text, "Big Sale — up to") : false };
  console.log(`wholesalecat_${lang}`, JSON.stringify(out.checks[`wholesalecat_${lang}`]));
}
// --- 3. Categories BN/EN
for (const lang of ["bn", "en"]) {
  const r = await pageText(lang, "/commerce.html?view=categories", 1280, ".department-card");
  out.checks[`categories_${lang}`] = lang === "bn"
    ? { errs: r.errs, bn: hasAny(r.text, ["বিভাগ ও তাদের উপবিভাগগুলো দেখুন।", "বড় সেল", "৫৫% পর্যন্ত ছাড়", "ডিল দেখুন", "একটি বিভাগ খুঁজুন", "৪৭টি বিভাগ"]), enLeftover: hasAny(r.text, ["Explore departments and their subcategories.", "Big Sale", "Up to 55% off", "Shop deals", "Find a category", "47 departments"]), deptSearchH: r.extra.deptSearch }
    : { errs: r.errs, en: hasAny(r.text, ["Explore departments and their subcategories.", "Big Sale", "Up to 55% off", "Shop deals", "Find a category", "47 departments"]), deptSearchH: r.extra.deptSearch };
  console.log(`categories_${lang}`, JSON.stringify(out.checks[`categories_${lang}`]));
}
// --- 4+5. PDP BN/EN 1280 + 390
for (const w of [1280, 390]) {
  for (const lang of ["en", "bn"]) {
    const r = await pageText(lang, "/commerce.html?view=product&id=" + PID, w, "#pdp-price-value");
    const k = `pdp_${lang}_${w}`;
    out.checks[k] = { errs: r.errs };
    if (lang === "en") {
      out.checks[k].reviews = has(r.text, "1 Review") && !has(r.text, "1 Reviews");
      out.checks[k].serviceEn = hasAny(r.text, ["Service commitment", "Shipping Free", "Delivery Dec 04 - Dec 06", "Return & refund policy ›", "Security & Privacy — Safe payments · Secure personal details"]);
      out.checks[k].shipsFrom = has(r.text, "Ships from Not listed");
      out.checks[k].controls = { variant: r.extra.variantBtns, qty: r.extra.qtyBtns, sizeGuide: r.extra.sizeGuide, coupon: r.extra.couponStrip, retailWholesale: r.extra.retailWholesale, railArrows: r.extra.railArrows };
    } else {
      out.checks[k].reviewsBn = has(r.text, "১টি রিভিউ") && !/[0-9] Reviews/.test(r.text);
      out.checks[k].serviceBn = hasAny(r.text, ["সেবার অঙ্গীকার", "ডেলিভারি বিনামূল্যে", "ডিসে ০৪ - ডিসে ০৬ এর মধ্যে পাবেন", "ফেরত ও রিফান্ড নীতি ›", "নিরাপত্তা ও গোপনীয়তা — নিরাপদ পেমেন্ট · নিরাপদ ব্যক্তিগত তথ্য"]);
      out.checks[k].serviceEnLeftover = hasAny(r.text, ["Service commitment", "Shipping Free", "Delivery Dec 04", "Return & refund policy", "Security & Privacy"]);
      out.checks[k].shipsFromBn = has(r.text, "পাঠানো হবে উল্লেখ নেই");
      out.checks[k].shipsFromEnLeftover = has(r.text, "Not listed");
    }
    console.log(k, JSON.stringify(out.checks[k]));
  }
}
// --- 6. Home controls 1280 + 390
for (const w of [1280, 390]) {
  const r = await pageText("en", "/", w, ".mini-card, .rich-card");
  out.checks[`home_${w}`] = { errs: r.errs, viewAll: r.extra.viewAll, couponMore: r.extra.couponMore, heroDots: r.extra.heroDots, railArrows: r.extra.railArrows };
  console.log(`home_${w}`, JSON.stringify(out.checks[`home_${w}`]));
  // hover a rail to reveal home arrows (desktop only)
  if (w === 1280) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
    const page = await ctx.newPage();
    await page.goto(B + "/", { waitUntil: "domcontentloaded" });
    try { await page.waitForSelector(".rail", { timeout: 15000 }); } catch {}
    await sleep(1200);
    await page.hover(".rail").catch(() => {});
    await sleep(800);
    out.checks.home_rail_hover = await page.evaluate(() => [...document.querySelectorAll(".rail-arrow")].filter((el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && cs.opacity !== "0" && cs.pointerEvents !== "none"; }).map((el) => { const r = el.getBoundingClientRect(); return { t: (el.textContent || "").trim(), w: Math.round(r.width), h: Math.round(r.height) }; }));
    console.log("home_rail_hover", JSON.stringify(out.checks.home_rail_hover));
    await ctx.close();
  }
}
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l25r1-verify.json", JSON.stringify(out, null, 1));
await browser.close();
console.log("WROTE l25r1-verify.json");
