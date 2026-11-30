// Loop 3 W4 verification: real Chromium against local :3000 (+ live spot
// checks). Asserts rendered DOM for: affiliate stats wiring + honest
// copy, IPR status path + honest "what happens next", seller notif
// prefs persisting across reload, ?coupon= landing, promotions
// campaigns (no fake dates) + sale modal (all 42 departments).
// Affiliate + IPR use a FRESH buyer account (registered via the real
// API each run) so earlier probe runs can't pollute the state; seller
// prefs / promotions / coupon use the demo seller.
import { chromium } from "playwright-core";
import fs from "node:fs";

const LOCAL = "http://127.0.0.1:3000";
const LIVE = fs.readFileSync("/home/hatch/workspace/nook/.live-url", "utf8").trim();
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const results = {};
const text = (page, sel) => page.evaluate((s) => document.querySelector(s)?.innerText ?? "MISSING:" + s, sel);
const has = (page, needle) => page.evaluate((n) => document.body.innerText.includes(n), needle);

async function newPage() {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const rec = { pageErrors: [], consoleErrors: [], failedResponses: [] };
  page.on("pageerror", (e) => rec.pageErrors.push(String(e).slice(0, 300)));
  page.on("console", (m) => { if (m.type() === "error") rec.consoleErrors.push(m.text().slice(0, 300)); });
  page.on("response", (r) => { if (r.status() >= 400 && !r.url().includes("/affiliate/me") && !r.url().includes("/auth/me")) rec.failedResponses.push(`${r.status()} ${r.url().slice(0, 140)}`); });
  return { ctx, page, rec };
}
function done(name, rec, extra) {
  results[name] = { ...rec, ...extra };
  console.log(`\n=== ${name} ===\n` + JSON.stringify(results[name], null, 1));
}
async function freshBuyerToken() {
  const email = `w4verify-${Date.now().toString(36)}@nook.test`;
  const r = await fetch(LOCAL + "/api/v1/auth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "W4verify-pass1", name: "W4 Verify", phone: "01712345678" }) });
  const j = await r.json();
  return { email, token: j?.data?.token };
}
async function loginAs(page, token) {
  await page.goto(LOCAL + "/", { waitUntil: "domcontentloaded" });
  await page.evaluate((t) => localStorage.setItem("nook-token", t), token);
}

// ---- 1. Logged-out: affiliate + IPR honest copy -------------------------
{
  const { ctx, page, rec } = await newPage();
  await page.goto(LOCAL + "/commerce.html?view=affiliate", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  done("affiliate-logged-out", rec, {
    hasRegisterForm: await has(page, "Register your interest"),
    heroStatesPilot: await has(page, "invite-only pilot"),
    noEarnPromise: !(await has(page, "Earn commission from orders you bring")),
    noStatsSection: !(await has(page, "Your affiliate stats")),
  });
  await page.goto(LOCAL + "/commerce.html?view=ipr", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  done("ipr-logged-out", rec, {
    hasNoDashboardNote: await has(page, "no admin review dashboard yet"),
    noTakedownPromise: !(await has(page, "the listing can be taken down while the claim is checked")),
    hasStatusLegend: await has(page, "under review — an admin is checking it"),
  });
  await ctx.close();
}

// ---- 2. Fresh buyer: affiliate signup -> real stats; IPR file -> status --
{
  const { ctx, page, rec } = await newPage();
  const { email, token } = await freshBuyerToken();
  await loginAs(page, token);

  await page.goto(LOCAL + "/commerce.html?view=affiliate", { waitUntil: "domcontentloaded" });
  await page.waitForSelector("form[data-pkf-form='affiliate']", { timeout: 15000 });
  await page.fill("form[data-pkf-form='affiliate'] input[name='name']", "W4 Verify");
  await page.fill("form[data-pkf-form='affiliate'] input[name='email']", email);
  await page.selectOption("form[data-pkf-form='affiliate'] select[name='channel']", "Influencer");
  await page.click("form[data-pkf-form='affiliate'] button[type='submit']");
  await page.waitForTimeout(3000);
  // Confirm may be replaced by the second paint (page re-renders with
  // the "Your affiliate signup" section once the record exists).
  const affConfirm = (await has(page, "Interest registered")) || (await has(page, "Your affiliate signup"));
  const affCode = await page.evaluate(() => (document.body.innerText.match(/NK-AF-[A-Z0-9]+/) ?? [null])[0]);
  await page.goto(LOCAL + "/commerce.html?view=affiliate", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  done("affiliate-stats", rec, {
    affConfirm, affCode,
    hasStatsSection: await has(page, "Your affiliate stats"),
    clicksZero: await has(page, "Clicks: 0"),
    ordersZero: await has(page, "Orders: 0"),
    commissionsZero: await has(page, "Commissions earned: ৳0"),
    statusPending: await has(page, "pending"),
  });

  await page.goto(LOCAL + "/commerce.html?view=ipr", { waitUntil: "domcontentloaded" });
  await page.waitForSelector("form[data-pkf-form='ipr']", { timeout: 15000 });
  await page.selectOption("form[data-pkf-form='ipr'] select[name='right_type']", "trademark");
  await page.fill("form[data-pkf-form='ipr'] input[name='holder_name']", "W4 Verify Brand");
  await page.fill("form[data-pkf-form='ipr'] input[name='contact_email']", email);
  await page.fill("form[data-pkf-form='ipr'] input[name='listing']", "Demo Store sneakers listing");
  await page.fill("form[data-pkf-form='ipr'] textarea[name='description']", "This listing copies our registered trademark logo and name.");
  await page.click("form[data-pkf-form='ipr'] button[type='submit']");
  await page.waitForTimeout(3000);
  const iprRef = await page.evaluate(() => (document.body.innerText.match(/NK-IPR-[A-Z0-9]+/) ?? [null])[0]);
  // Confirm may be replaced by the second paint (page re-renders with
  // the new report under "My reports").
  const iprConfirm = (await has(page, "Notice submitted")) || (await has(page, "My reports"));
  await page.waitForTimeout(2000);
  const mineShowsRef = iprRef ? await has(page, iprRef) : false;
  let lookupShowsMeaning = false;
  if (iprRef) {
    await page.fill("form[data-pkf-form='ipr-lookup'] input[name='ref']", iprRef);
    await page.click("form[data-pkf-form='ipr-lookup'] button[type='submit']");
    await page.waitForTimeout(3000);
    lookupShowsMeaning = await has(page, "received — filed, waiting");
  }
  done("ipr-flow", rec, { iprConfirm, iprRef, mineShowsRef, lookupShowsMeaning });
  await ctx.close();
}

// ---- 3. Demo seller: notif prefs persist; promotions honest -------------
{
  const { ctx, page, rec } = await newPage();
  await page.goto(LOCAL + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const demo = (await page.$("dialog[open] [data-demo-login-btn]")) ?? (await page.$("[data-do='seller-demo-login']"));
  const demoClicked = !!demo;
  if (demo) { await demo.click(); await page.waitForTimeout(6000); }
  const sellerH1 = await text(page, "#suite-main h1");
  done("demo-login", rec, { demoClicked, sellerH1 });

  await page.goto(LOCAL + "/commerce.html?view=seller&tab=settings", { waitUntil: "domcontentloaded" });
  await page.waitForSelector("form[data-form='seller-settings']", { timeout: 15000 });
  await page.waitForTimeout(3000);
  const prefsNoteServer = await has(page, "Saved to your account");
  const weeklyBefore = await page.evaluate(() => document.querySelector("input[name='weekly']")?.checked);
  const returnsBefore = await page.evaluate(() => document.querySelector("input[name='returns']")?.checked);
  // Flip both toggles so persistence is observable either way.
  await page.evaluate(() => { document.querySelector("input[name='weekly']")?.click(); });
  await page.evaluate(() => { document.querySelector("input[name='returns']")?.click(); });
  await page.click("form[data-form='seller-settings'] button.solid");
  await page.waitForTimeout(3000);
  await page.goto(LOCAL + "/commerce.html?view=seller&tab=settings", { waitUntil: "domcontentloaded" });
  await page.waitForSelector("form[data-form='seller-settings']", { timeout: 15000 });
  await page.waitForTimeout(3000);
  const weeklyAfter = await page.evaluate(() => document.querySelector("input[name='weekly']")?.checked);
  const returnsAfter = await page.evaluate(() => document.querySelector("input[name='returns']")?.checked);
  const serverPrefs = await page.evaluate(async () => {
    try {
      const t = localStorage.getItem("nook-token");
      const r = await fetch("/api/v1/users/me/notifications", { headers: t ? { authorization: "Bearer " + t } : {} });
      return await r.json();
    } catch (e) { return { error: String(e) }; }
  });
  done("seller-notif-prefs", rec, {
    prefsNoteServer, weeklyBefore, returnsBefore, weeklyAfter, returnsAfter,
    weeklyFlipped: weeklyAfter === !weeklyBefore, returnsFlipped: returnsAfter === !returnsBefore,
    serverNoteAfter: await has(page, "Saved to your account"),
    serverPrefs: JSON.stringify(serverPrefs?.data ?? serverPrefs)?.slice(0, 220),
  });

  await page.goto(LOCAL + "/commerce.html?view=seller&tab=promotions&sub=campaigns", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const campText = await text(page, "#suite-main");
  done("promotions-campaigns", rec, {
    hasBigSale: campText.includes("Nook Big Sale"),
    noDec5: !campText.includes("Dec 5"),
    noDec20: !campText.includes("Dec 20"),
    noJan5: !campText.includes("Jan 5"),
    hasNoDatesNote: campText.includes("has not published dates"),
  });
  await page.goto(LOCAL + "/commerce.html?view=seller&tab=promotions&sub=sale", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const saleBtn = await page.$("button:has-text('Create store sale')");
  let deptOptions = null;
  if (saleBtn) {
    await saleBtn.click();
    await page.waitForTimeout(2000);
    deptOptions = await page.evaluate(() => {
      const dlg = document.querySelector("dialog[open]");
      const sel = dlg?.querySelector("select[name='scope']");
      return sel ? [...sel.options].map((o) => o.textContent).length : null;
    });
  }
  done("promotions-sale-modal", rec, { deptOptions, deptOptionsIs42plus: deptOptions !== null && deptOptions >= 43 });
  await ctx.close();
}

// ---- 4. ?coupon= landing -------------------------------------------------
{
  const { ctx, page, rec } = await newPage();
  await page.goto(LOCAL + "/commerce.html?view=store&id=demo-store&coupon=NOOKBF370", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  done("coupon-logged-out", rec, {
    showsCode: await has(page, "NOOKBF370"),
    signInPrompt: await has(page, "sign in to see what it's worth"),
  });
  await page.goto(LOCAL + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const demo2 = (await page.$("dialog[open] [data-demo-login-btn]")) ?? (await page.$("[data-do='seller-demo-login']"));
  if (demo2) { await demo2.click(); await page.waitForTimeout(6000); }
  await page.goto(LOCAL + "/commerce.html?view=store&id=demo-store&coupon=NOOKBF370", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const bannerBefore = await has(page, "Shared coupon");
  const bannerAmount = await has(page, "৳370");
  const collectBtn = await page.$("[data-store-collect='NOOKBF370']");
  let collectResult = null;
  if (collectBtn && !(await collectBtn.isDisabled())) {
    await collectBtn.click();
    await page.waitForTimeout(3000);
    collectResult = await has(page, "collected");
  }
  done("coupon-logged-in", rec, { bannerBefore, bannerAmount, collectClicked: !!collectBtn, collectResult });
  await page.goto(LOCAL + "/commerce.html?view=store&id=demo-store&coupon=BOGUS123", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  done("coupon-bogus", rec, { showsNotExist: await has(page, "doesn't exist") });
  await ctx.close();
}

// ---- 5. Live URL spot checks (re-read; rotates hourly) ------------------
// Guarded: a dead/flaky tunnel must not lose the local results.
try {
  const proxyUrl = new URL(process.env.HTTPS_PROXY || process.env.https_proxy || "");
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 }, proxy: { server: `${proxyUrl.protocol}//${proxyUrl.hostname}:${proxyUrl.port}`, username: decodeURIComponent(proxyUrl.username), password: decodeURIComponent(proxyUrl.password) } });
  const lp = await ctx2.newPage();
  const lrec = { pageErrors: [], failedResponses: [] };
  lp.on("pageerror", (e) => lrec.pageErrors.push(String(e).slice(0, 300)));
  lp.on("response", (r) => { if (r.status() >= 400) lrec.failedResponses.push(`${r.status()} ${r.url().slice(0, 140)}`); });
  await lp.goto(LIVE + "/commerce.html?view=affiliate", { waitUntil: "domcontentloaded", timeout: 60000 });
  await lp.waitForTimeout(5000);
  const enter = await lp.$('text="Enter site"');
  if (enter) { await enter.click().catch(() => {}); await lp.waitForTimeout(5000); }
  done("affiliate-live", lrec, { url: LIVE, hasPilot: await has(lp, "invite-only pilot") });
  await lp.goto(LIVE + "/commerce.html?view=ipr", { waitUntil: "domcontentloaded", timeout: 60000 });
  await lp.waitForTimeout(5000);
  done("ipr-live", lrec, { hasDashboardNote: await has(lp, "no admin review dashboard yet") });
  await ctx2.close();
} catch (e) {
  results["live-spot-check"] = { error: "live tunnel unreachable from Chromium: " + String(e).slice(0, 200) + " (curl through the same URL returns 200; see handoff)" };
  console.log("\n=== live-spot-check ===\n" + JSON.stringify(results["live-spot-check"], null, 1));
}

await browser.close();
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/w4-verify.json", JSON.stringify(results, null, 2));
console.log("\nWROTE w4-verify.json");
