// l20w3-verify.mjs — Loop 19 W3: decisions filings ONLY. NO code, NO post, NO delete.
// Re-verifies live state for: (1) Q&A junk cleanup, (2) X3 metric grid, (3) X5 meta-copy,
// (4) X6 Campaigns vs Promotions, (5) X9 dept banner, (6) Q&A submit decision,
// (7) /stores residue. Read-only probes; logins used only to VIEW pages.
import { chromium } from "playwright-core";
import fs from "fs";
import { OUT, B, EXE, sleep, loginToken, launch, closeBrowser, newPage, gotoSettled, saveJson } from "./f100-l1-w4-lib.mjs";

const API = "http://127.0.0.1:3001";
const STRAW = "010f6e21-845a-4fa6-90a1-cd610ec4bca3";
const res = { qa: {}, x3: {}, x5: {}, x6: {}, x9: {}, stores: {}, home: {}, newItems: {} };

// ---------- 1. Q&A junk — API ----------
{
  const r = await fetch(`${API}/api/v1/products/${STRAW}/qa`);
  const j = await r.json();
  const items = j.data || j.items || j || [];
  const list = Array.isArray(items) ? items : (items.items || []);
  res.qa.api = {
    status: r.status,
    count: list.length,
    questions: list.map((q) => ({
      id: q.id, len: (q.question || "").length,
      head: (q.question || "").slice(0, 60),
      allX: /^[x]+$/.test(q.question || ""),
      answer: q.answer ?? null, created_at: q.created_at,
    })),
  };
  console.log("qa api", JSON.stringify(res.qa.api, null, 1));
}

// ---------- 7. /stores — API ----------
{
  const r = await fetch(`${API}/api/v1/stores`);
  const j = await r.json();
  const list = j.data || j.items || [];
  res.stores.api = {
    status: r.status, count: list.length,
    stores: list.map((s) => ({ id: s.id || s.slug, name: s.name, products: s.product_count ?? s.products ?? null })),
  };
  const st = await (await fetch(`${API}/api/v1/public/stats`)).json();
  res.stores.publicStats = st.data || st;
  console.log("stores", res.stores.api.count, JSON.stringify(res.stores.api.stores));
  const w = await (await fetch(`${API}/api/v1/products?category=women&limit=1`)).json();
  res.x9.womenTotal = (w.data && w.data.total) ?? w.total ?? null;
  console.log("women total", res.x9.womenTotal);
}

// ---------- browser ----------
const browser = await launch();
const sellerTok = await loginToken();
const buyerTok = await (async () => {
  const r = await fetch(`${API}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "esc-test-buyer@nook.demo", password: "EscTest-2026!" }) });
  return (await r.json()).data?.token || null;
})();
console.log("tokens seller:", !!sellerTok, "buyer:", !!buyerTok);

// ---------- 1+6. Q&A tab in browser (buyer, EN + BN) ----------
async function qaTab(lang) {
  const { ctx, page, errors } = await newPage(browser, 1280, lang, buyerTok);
  await gotoSettled(page, `/commerce.html?view=product&id=${STRAW}`, 4000);
  const clicked = await page.evaluate(() => {
    const els = [...document.querySelectorAll("button, a, [role=tab]")];
    const t = els.find((e) => /Questions|প্রশ্ন/i.test(e.textContent || "") && (e.textContent || "").trim().length < 60);
    if (t) { t.click(); return t.textContent.trim(); }
    return null;
  });
  await sleep(1500);
  const m = await page.evaluate(() => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
    const main = document.querySelector("#suite-main") || document.body;
    const ta = document.querySelector("textarea[data-qa-question], textarea[maxlength='1000'], textarea");
    const btn = [...document.querySelectorAll("button")].find((b) => /Ask a question|প্রশ্ন করুন/.test(b.textContent || ""));
    const note = [...document.querySelectorAll("p, small, div")].map((e) => norm(e.textContent)).find((t) => /Questions are public|প্রশ্নগুলো সবার/.test(t) && t.length < 300);
    const awaiting = [...new Set([...document.querySelectorAll("#suite-main *")].filter((e) => e.children.length === 0).map((e) => norm(e.textContent)).filter((t) => /Awaiting|অপেক্ষায়/.test(t)))];
    const qHeads = [...document.querySelectorAll("#suite-main *")].filter((e) => e.children.length === 0 && /^Q:/.test(norm(e.textContent))).map((e) => norm(e.textContent).slice(0, 110));
    return {
      tabClicked: null,
      textarea: ta ? { maxlength: ta.getAttribute("maxlength"), placeholder: ta.getAttribute("placeholder"), required: ta.hasAttribute("required") } : null,
      button: btn ? norm(btn.textContent) : null,
      note: note || null,
      awaiting,
      qHeads,
      bodyHasXRun: (main.innerText || "").includes("xxxxxxxxxxxxxxxxxxxx"),
      // L7: x-run wrap check — does any Q&A question text overflow horizontally?
      qaOverflow: (() => {
        const qa = [...document.querySelectorAll("#suite-main *")].filter((e) => (e.textContent || "").includes("xxxx") && e.children.length === 0);
        return {
          xRuns: qa.length,
          maxScrollVsClient: qa.map((e) => ({ sw: e.scrollWidth, cw: e.clientWidth, over: e.scrollWidth > e.clientWidth + 1 })).slice(0, 4),
          docOverflowsX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        };
      })(),
    };
  });
  m.tabClicked = clicked;
  await page.screenshot({ path: `${OUT}l20w3-qa-straw-${lang}-1280.png` });
  // also capture the Q&A section close-up (scroll to it)
  await page.evaluate(() => {
    const els = [...document.querySelectorAll("button, a, [role=tab]")];
    const t = els.find((e) => /Questions|প্রশ্ন/i.test(e.textContent || "") && (e.textContent || "").trim().length < 60);
    if (t) t.scrollIntoView({ block: "start" });
  });
  await sleep(600);
  await page.screenshot({ path: `${OUT}l20w3-qa-section-${lang}-1280.png` });
  res.qa[lang] = { ...m, pageErrors: errors };
  console.log(`qa ${lang}`, JSON.stringify(m));
  await ctx.close();
}
await qaTab("en");
await qaTab("bn");

// ---------- 2. X3 metric grids (seller) — labels + VALUES ----------
async function metrics(tab, tag, w, lang) {
  const { ctx, page, errors } = await newPage(browser, w, lang, sellerTok);
  await gotoSettled(page, `/commerce.html?view=seller&tab=${tab}`, 4000);
  const m = await page.evaluate(() => [...document.querySelectorAll(".metric-grid")].map((g) => {
    const cards = [...g.querySelectorAll(".metric")];
    const rows = {};
    cards.forEach((c) => { const y = Math.round(c.getBoundingClientRect().y); rows[y] = (rows[y] || 0) + 1; });
    return {
      cards: cards.length, rowsByY: Object.values(rows),
      cardsDetail: cards.map((c) => {
        const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
        const label = norm(c.querySelector("span")?.textContent);
        const value = norm([...c.querySelectorAll("*")].find((e) => e.children.length === 0 && /৳|\d/.test(e.textContent || ""))?.textContent);
        return { label, value };
      }),
    };
  }));
  await page.screenshot({ path: `${OUT}l20w3-metrics-${tab}-${tag}.png` });
  res.x3[`${tab}_${tag}`] = { grids: m, pageErrors: errors };
  console.log(`x3 ${tab} ${tag}`, JSON.stringify(m));
  await ctx.close();
}
await metrics("overview", "en-1280", 1280, "en");
await metrics("finances", "en-1280", 1280, "en");
await metrics("overview", "bn-390", 390, "bn");
await metrics("finances", "bn-390", 390, "bn");

// ---------- 3. X5 Phase-3 texts (seller, EN 1280) ----------
for (const tab of ["orders", "campaigns", "store-profile", "analytics", "messages"]) {
  const { ctx, page, errors } = await newPage(browser, 1280, "en", sellerTok);
  await gotoSettled(page, `/commerce.html?view=seller&tab=${tab}`, 4000);
  const m = await page.evaluate(() => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
    const phase3 = [...document.querySelectorAll("#suite-main p, #suite-main li, #suite-main div")].map((p) => norm(p.textContent)).filter((t) => /Phase 3/i.test(t) && t.length < 600);
    return [...new Set(phase3)];
  });
  res.x5[tab] = { phase3: m, pageErrors: errors };
  console.log(`x5 ${tab}`, m.length, "Phase-3 paras");
  await ctx.close();
}

// ---------- 4. X6: nav tabs + events ----------
{
  const { ctx, page, errors } = await newPage(browser, 1280, "en", sellerTok);
  await gotoSettled(page, "/commerce.html?view=seller&tab=campaigns", 4000);
  const camp = await page.evaluate(() => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
    const main = document.querySelector("#suite-main");
    const text = main?.innerText || "";
    const nav = document.querySelector(".seller-nav") || document.querySelector("aside") || document.querySelector("nav");
    const navItems = nav ? [...nav.querySelectorAll("a, button")].map((a) => ({ text: norm(a.textContent), href: a.getAttribute("href") || a.dataset.tab || "" })).filter((x) => x.text) : [];
    return {
      h1: norm(document.querySelector("#suite-main h1")?.textContent),
      h2s: [...document.querySelectorAll("#suite-main h2")].map((h) => norm(h.textContent)),
      navItems,
      navCampaignsPromotions: navItems.filter((i) => /campaign|promotion|marketing/i.test(i.text)),
      events: ["Nook Big Sale", "Winter Fest", "SuperDeals Week"].map((n) => ({ name: n, present: text.includes(n) })),
      hasAnyDate: /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b.{0,12}\d{1,2}|\d{4}-\d{2}-\d{2}/.test(text),
      noDatesNote: text.includes("has not published dates"),
      joinButtons: [...document.querySelectorAll("#suite-main button")].map((b) => norm(b.textContent)).filter((t) => /Join event/i.test(t)).length,
    };
  });
  await page.screenshot({ path: `${OUT}l20w3-campaigns-en-1280.png` });
  res.x6.campaignsTab = { ...camp, pageErrors: errors };
  console.log("x6 campaigns", JSON.stringify(camp));
  await ctx.close();
}
{
  const { ctx, page, errors } = await newPage(browser, 1280, "en", sellerTok);
  await gotoSettled(page, "/commerce.html?view=seller&tab=promotions&sub=campaigns", 4000);
  const prom = await page.evaluate(() => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
    const main = document.querySelector("#suite-main");
    const text = main?.innerText || "";
    return {
      h1: norm(document.querySelector("#suite-main h1")?.textContent),
      h2s: [...document.querySelectorAll("#suite-main h2")].map((h) => norm(h.textContent)),
      events: ["Nook Big Sale", "Winter Fest", "SuperDeals Week"].map((n) => ({ name: n, present: text.includes(n) })),
      hasAnyDate: /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b.{0,12}\d{1,2}|\d{4}-\d{2}-\d{2}/.test(text),
      noDatesNote: text.includes("has not published dates"),
    };
  });
  res.x6.promotionsSubCampaigns = { ...prom, pageErrors: errors };
  console.log("x6 promotions sub=campaigns", JSON.stringify(prom));
  await ctx.close();
}

// ---------- 5. X9 dept banner (women, EN + BN, 1280) ----------
async function dept(lang) {
  const { ctx, page, errors } = await newPage(browser, 1280, lang, null);
  await gotoSettled(page, "/commerce.html?view=department&id=women", 4000);
  const m = await page.evaluate(() => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
    const b = document.querySelector(".landing-banner");
    const r = b ? b.getBoundingClientRect() : null;
    return {
      banner: b ? { children: b.children.length, childTags: [...b.children].map((c) => c.tagName), h1: norm(b.querySelector("h1")?.textContent), text: norm(b.textContent), w: Math.round(r.width), h: Math.round(r.height) } : null,
      subTiles: document.querySelectorAll(".landing-tiles > *").length,
      brandCircles: document.querySelectorAll(".landing-brands > *").length,
      hasCountLine: /products|পণ্য/.test(document.querySelector(".landing-banner")?.textContent || "") && /\d/.test(document.querySelector(".landing-banner")?.textContent || ""),
    };
  });
  await page.screenshot({ path: `${OUT}l20w3-x9-dept-women-${lang}-1280.png` });
  res.x9[lang] = { ...m, pageErrors: errors };
  console.log(`x9 ${lang}`, JSON.stringify(m));
  await ctx.close();
}
await dept("en");
await dept("bn");

// ---------- 7b. home "12 Stores" stat ----------
{
  const { ctx, page, errors } = await newPage(browser, 1280, "en", null);
  await gotoSettled(page, "/", 4000);
  const m = await page.evaluate(() => {
    const t = document.body.innerText || "";
    const m2 = t.match(/(\d+)\s*Stores?/);
    return { storesStat: m2 ? m2[0] : null };
  });
  res.home = { ...m, pageErrors: errors };
  console.log("home", JSON.stringify(m));
  await ctx.close();
}

// ---------- 7c. empty storefront direct URL ----------
{
  const { ctx, page, errors } = await newPage(browser, 1280, "en", null);
  await gotoSettled(page, "/commerce.html?view=store&id=loop2-test-44", 4000);
  const m = await page.evaluate(() => {
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
    return { title: norm(document.querySelector("#suite-main h1, #suite-main h2")?.textContent), bodySnippet: norm(document.querySelector("#suite-main")?.innerText).slice(0, 200) };
  });
  await page.screenshot({ path: `${OUT}l20w3-stores-empty-loop2-test-44-1280.png` });
  res.stores.emptyStorefront = { ...m, pageErrors: errors };
  console.log("empty storefront", JSON.stringify(m));
  await ctx.close();
}


// ---------- NEW items (Loop 13 filings, first JSON capture — baseline for Loop 15 diff) ----------
{
  // storeSection("about") — dead-code check (code grep, read-only)
  const suite = fs.readFileSync("/home/hatch/workspace/nook/public/market-assets/suite.js", "utf8");
  const pubFiles = fs.readdirSync("/home/hatch/workspace/nook/public").filter(f => f.endsWith(".html"));
  let storeTabCount = 0, storeContentCount = 0;
  for (const f of [...pubFiles.map(f => "/home/hatch/workspace/nook/public/" + f), ...fs.readdirSync("/home/hatch/workspace/nook/public/market-assets").map(f => "/home/hatch/workspace/nook/public/market-assets/" + f)]) {
    if (!fs.statSync(f).isFile()) continue;
    const t = fs.readFileSync(f, "utf8");
    storeTabCount += (t.match(/data-do="store-tab"/g) || []).length;
    storeContentCount += (t.match(/id="store-content"/g) || []).length;
  }
  const ordersRs = fs.readFileSync("/home/hatch/workspace/nook/backend/src/routes/orders.rs", "utf8").split("\n");
  res.newItems.storeSectionAbout = {
    definedAt: (suite.match(/function storeSection\(key\)/) || [null])[0] ? "suite.js:2524" : null,
    dataDoStoreTabElements: storeTabCount,
    storeContentIdElements: storeContentCount,
    rawStoreSince: suite.includes("${store.since}"),
    soleCallerStill4382: suite.includes('$("store-content").innerHTML = storeSection(value)'),
  };
  console.log("storeSection", JSON.stringify(res.newItems.storeSectionAbout));
  // Spykar + Black Bow reviews_count vs live /reviews total
  const check = async (id, name) => {
    const p = await (await fetch(`${API}/api/v1/products/${id}`)).json();
    const rv = await (await fetch(`${API}/api/v1/products/${id}/reviews`)).json();
    const tot = (rv.data && rv.data.total) ?? rv.total ?? (Array.isArray(rv.data) ? rv.data.length : null);
    return { name, reviews_count: p.reviews_count ?? p.data?.reviews_count, rating: p.rating ?? p.data?.rating, liveReviewsTotal: tot };
  };
  res.newItems.reviewsCount = {
    spykar: await check("00a854be-6820-46db-b84c-54d3145599dd", "Spykar"),
    blackBow: await check("1597f9bb-5257-4062-9cf6-ce4c7ae8a21a", "Black Bow"),
  };
  console.log("reviewsCount", JSON.stringify(res.newItems.reviewsCount));
  // "1 item(s)" — source line + live seller notifications feed
  res.newItems.itemS = {
    sourceLine1212: ordersRs[1211] ? ordersRs[1211].trim().slice(0, 120) : null,
    sourceHasItemS: ordersRs.some(l => l.includes('item(s)')),
  };
  const ntok = sellerTok;
  const nr = await fetch(`${API}/api/v1/notifications`, { headers: { Authorization: `Bearer ${ntok}` } });
  const nj = await nr.json();
  const nlist = nj.data || nj.items || [];
  const bodies = nlist.map(n => n.body || n.message || n.text || "");
  res.newItems.itemS.notifications = {
    status: nr.status, total: nlist.length,
    itemSCount: bodies.filter(b => b.includes("item(s)")).length,
    samples: bodies.filter(b => b.includes("item(s)")).slice(0, 5),
  };
  console.log("itemS", JSON.stringify(res.newItems.itemS));
}

await closeBrowser(browser);
saveJson("l20w3-verify.json", res);
console.log("DONE");
