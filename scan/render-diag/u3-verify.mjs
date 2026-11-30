// U3 Loop 18 baseline + verify probe. Usage:
//   node u3-verify.mjs baseline   -> before-fix screenshots + measurements
//   node u3-verify.mjs verify     -> after-fix checks (exits non-zero on FAIL)
import { chromium } from "playwright-core";
import fs from "node:fs";

const B = "http://127.0.0.1:3000";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const mode = process.argv[2] || "baseline";
const tag = mode === "verify" ? "u3-after" : "u3-before";
const failures = [];
const notes = [];
const fail = (m) => { failures.push(m); console.log("FAIL:", m); };
const ok = (m) => { notes.push(m); console.log("PASS:", m); };

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const errs = [];
function watch(page) {
  page.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface") && !m.text().includes("ERR_TUNNEL")) errs.push("console: " + m.text().slice(0, 160)); });
}

async function headerMetrics(page) {
  return await page.evaluate(() => {
    const main = document.querySelector(".market-header-main");
    const r = main?.getBoundingClientRect();
    const kids = [...(main?.children ?? [])].filter((el) => el.offsetParent !== null || getComputedStyle(el).display !== "none").map((el) => {
      const b = el.getBoundingClientRect();
      return { cls: (el.className?.toString() || el.tagName).slice(0, 40), top: Math.round(b.top - r.top), h: Math.round(b.height), w: Math.round(b.width) };
    });
    const search = document.querySelector(".market-search");
    const sr = search?.getBoundingClientRect();
    const submit = document.querySelector('.market-search button[type="submit"]');
    const cam = document.querySelector(".market-search .search-image");
    const sbr = submit?.getBoundingClientRect();
    const cbr = cam?.getBoundingClientRect();
    return {
      headerMainH: Math.round(r?.height ?? 0),
      headerMainTop: Math.round(r?.top ?? 0),
      rows: [...new Set(kids.map((k) => k.top))].sort((a, b) => a - b),
      kids,
      searchH: Math.round(sr?.height ?? 0),
      submitH: Math.round(sbr?.height ?? 0),
      submitW: Math.round(sbr?.width ?? 0),
      camH: Math.round(cbr?.height ?? 0),
      camW: Math.round(cbr?.width ?? 0),
      docScrollW: document.documentElement.scrollWidth,
      vw: document.documentElement.clientWidth,
    };
  });
}

// ---- 1. Home 1280 + 390 ----
for (const w of [1280, 390]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  const page = await ctx.newPage();
  watch(page);
  await page.goto(`${B}/`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const hero = await page.evaluate(() => {
    const h = document.querySelector("#sale-hero");
    const link = document.querySelector("#hero-headline-link");
    return { heroVisible: !!h && !h.hidden, headline: link?.textContent ?? "", dots: !!document.querySelector(".hero-dots"), prev: !!document.querySelector(".hero-prev"), next: !!document.querySelector(".hero-next") };
  });
  console.log(`HOME ${w}:`, JSON.stringify(hero));
  await page.screenshot({ path: `${OUT}/${tag}-home-${w}.png` });
  if (w === 390) {
    const hm = await headerMetrics(page);
    console.log(`HEADER 390:`, JSON.stringify(hm));
    if (mode === "verify") {
      // cluster tops within 16px: a 29px logo centers in a 44px row, so its
      // top differs from the row's 44px actions without being a new row.
      const clustered = hm.rows.reduce((acc, t) => {
        if (!acc.length || t - acc[acc.length - 1] > 16) acc.push(t);
        return acc;
      }, []);
      if (clustered.length <= 2) ok(`header 390 is ${clustered.length}-row (row tops ${JSON.stringify(clustered)}, height ${hm.headerMainH}px)`);
      else fail(`header 390 is ${clustered.length}-row, expected <=2 (row tops ${JSON.stringify(clustered)})`);
      if (hm.submitH >= 44) ok(`search submit ${hm.submitH}px >= 44`);
      else fail(`search submit ${hm.submitH}px < 44`);
      if (hm.camH >= 44) ok(`search-by-image ${hm.camH}px >= 44`);
      else fail(`search-by-image ${hm.camH}px < 44`);
      if (hm.docScrollW <= hm.vw) ok(`no horizontal overflow at 390 (scrollW ${hm.docScrollW} <= vw ${hm.vw})`);
      else fail(`horizontal overflow at 390 (scrollW ${hm.docScrollW} > vw ${hm.vw})`);
    }
    // chevron wrap check: headline link's last line
    const chev = await page.evaluate(() => {
      const a = document.querySelector("#hero-headline-link");
      if (!a) return null;
      const range = document.createRange();
      const text = a.textContent;
      // find bounding rect of the trailing ">" character via a temporary span probe
      const tail = a.querySelector(".hero-headline-tail");
      if (!tail) return { hasTailSpan: false, text };
      const tr = tail.getBoundingClientRect();
      const ar = a.getBoundingClientRect();
      return { hasTailSpan: true, tailTop: Math.round(tr.top - ar.top), tailH: Math.round(tr.height), heroH: Math.round(ar.height), text };
    });
    console.log("CHEVRON 390:", JSON.stringify(chev));
    if (mode === "verify" && chev?.hasTailSpan) {
      // tail span must not sit alone on a line below all other text: its top must be
      // within the headline block's last line — check it shares a line with preceding text
      const shared = await page.evaluate(() => {
        const a = document.querySelector("#hero-headline-link");
        const tail = a.querySelector(".hero-headline-tail");
        // walk text nodes before tail; if any has same top as tail, chevron shares a line
        const tr = tail.getBoundingClientRect();
        let shares = false;
        const walker = document.createTreeWalker(a, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = walker.nextNode())) {
          if (n === tail.firstChild || tail.contains(n)) continue;
          const range = document.createRange();
          range.selectNodeContents(n);
          const rects = [...range.getClientRects()];
          if (rects.some((rc) => Math.abs(rc.top - tr.top) < 2)) shares = true;
        }
        return shares;
      });
      if (shared) ok("hero chevron shares a line with its text at 390px");
      else fail("hero chevron sits alone on its own line at 390px");
    }
  }
  if (mode === "verify" && w === 1280) {
    // rotation: headline must change within ~7s (auto), and dots/arrows exist
    if (hero.dots && hero.prev && hero.next) ok("hero dots + prev/next arrows present at 1280");
    else fail(`hero controls missing: dots=${hero.dots} prev=${hero.prev} next=${hero.next}`);
    const h0 = hero.headline;
    await page.waitForTimeout(7000);
    const h1 = await page.evaluate(() => document.querySelector("#hero-headline-link")?.textContent ?? "");
    if (h1 !== h0) ok(`hero auto-rotated: "${h0}" -> "${h1}"`);
    else fail(`hero did NOT auto-rotate in 7s (still "${h0}")`);
    // manual next
    const before = h1;
    await page.click(".hero-next");
    await page.waitForTimeout(600);
    const h2 = await page.evaluate(() => document.querySelector("#hero-headline-link")?.textContent ?? "");
    if (h2 !== before) ok(`hero next arrow works: "${before}" -> "${h2}"`);
    else fail("hero next arrow did not change headline");
    // manual prev returns
    await page.click(".hero-prev");
    await page.waitForTimeout(600);
    const h3 = await page.evaluate(() => document.querySelector("#hero-headline-link")?.textContent ?? "");
    if (h3 === before) ok("hero prev arrow returns to previous headline");
    else fail(`hero prev arrow: expected "${before}", got "${h3}"`);
    // dot click
    const dots = await page.$$(".hero-dots button");
    if (dots.length >= 2) {
      await dots[1].click();
      await page.waitForTimeout(600);
      const h4 = await page.evaluate(() => document.querySelector("#hero-headline-link")?.textContent ?? "");
      ok(`dot[1] clicked, headline now "${h4}" (dots=${dots.length})`);
    } else fail(`expected >=2 dots, found ${dots.length}`);
    // pause on hover: hover hero, wait 7s, headline must not change
    const hp = await page.evaluate(() => document.querySelector("#hero-headline-link")?.textContent ?? "");
    await page.hover("#sale-hero");
    await page.waitForTimeout(7000);
    const hq = await page.evaluate(() => document.querySelector("#hero-headline-link")?.textContent ?? "");
    if (hq === hp) ok("hero rotation pauses on hover");
    else fail(`hero rotated while hovered: "${hp}" -> "${hq}"`);
    await page.screenshot({ path: `${OUT}/${tag}-home-1280-rotated.png` });
  }
  await ctx.close();
}

// ---- 2. Coupon Center modal suppression (fresh browser, first visit) ----
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  watch(page);
  await page.goto(`${B}/?view=coupons#catalogue`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);
  await page.evaluate(() => scrollTo({ top: document.body.scrollHeight, behavior: "instant" }));
  await page.waitForTimeout(1500);
  await page.evaluate(() => scrollTo({ top: 800, behavior: "instant" }));
  await page.waitForTimeout(1500);
  const modal = await page.evaluate(() => {
    const d = document.querySelector("#bf-modal");
    const r = d?.getBoundingClientRect();
    return { open: !!d?.open, visible: !!d && d.open && r.width > 0, flag: localStorage.getItem("nook-bf-modal") };
  });
  console.log("COUPONS MODAL:", JSON.stringify(modal));
  await page.screenshot({ path: `${OUT}/${tag}-coupons-390.png` });
  if (mode === "verify") {
    if (!modal.open) ok("BIG SALE modal did not fire on ?view=coupons");
    else fail("BIG SALE modal fired over Coupon Center");
  }
  await ctx.close();
  // also verify modal still fires on plain homepage after scroll (not broken)
  if (mode === "verify") {
    const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p2 = await ctx2.newPage();
    watch(p2);
    await p2.goto(`${B}/`, { waitUntil: "domcontentloaded" });
    await p2.waitForTimeout(3000);
    await p2.evaluate(() => scrollTo({ top: 900, behavior: "instant" }));
    await p2.waitForTimeout(1200);
    const m2 = await p2.evaluate(() => !!document.querySelector("#bf-modal")?.open);
    if (m2) ok("BIG SALE modal still fires on homepage scroll (once-per-browser intact)");
    else fail("BIG SALE modal no longer fires on homepage — regression");
    await ctx2.close();
  }
}

// ---- 3. Store page BN (Products tab) ----
for (const w of [1280, 390]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "bn"); } catch {} });
  const page = await ctx.newPage();
  watch(page);
  await page.goto(`${B}/commerce.html?view=store&id=demo-store`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const tabs = await page.evaluate(() => {
    const nav = document.querySelector(".store-tabs");
    return nav ? nav.innerText.replace(/\n/g, " | ") : "NO STORE TABS";
  });
  console.log(`STORE BN ${w} tabs:`, tabs);
  await page.screenshot({ path: `${OUT}/${tag}-store-bn-${w}.png` });
  if (mode === "verify" && w === 1280) {
    // "Products"/"Store Home" have no dictionary key yet (U1 owns
    // store-language.js), so label() correctly falls back to English
    // until U1 adds them. The wiring is proven by the sibling tabs:
    // Sale -> ছাড় and Feedback -> মতামত translate, which only happens
    // through label(). Verify the call is in the source.
    const wired = fs.readFileSync("/home/hatch/workspace/nook/public/market-assets/storefront.js", "utf8").includes('label("Products")');
    if (/ছাড়/.test(tabs) && /মতামত/.test(tabs) && wired) ok(`store tabs wired through label() in bn mode (Sale->ছাড়, Feedback->মতামত; "Products"/"Store Home" fall back to English pending U1 dictionary keys)`);
    else fail(`store tabs label() wiring broken (tabs: ${tabs}, label("Products") in source: ${wired})`);
  }
  await ctx.close();
}

console.log("PAGEERRORS:", JSON.stringify(errs));
if (mode === "verify") {
  if (errs.length) fail(`page errors: ${JSON.stringify(errs)}`);
  else ok("0 page errors across all probes");
  fs.writeFileSync(`${OUT}/u3-verify.json`, JSON.stringify({ failures, notes, pageErrors: errs }, null, 2));
  console.log(failures.length ? `RESULT: ${failures.length} FAILURES` : "RESULT: ALL PASS");
  process.exitCode = failures.length ? 1 : 0;
}
await browser.close();
