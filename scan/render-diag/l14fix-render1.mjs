// L14 fix verification (render half 1): header stale-role repro,
// affiliate page (no 404s, signup form), department select trim,
// store filter trim, Buy-again tile, logged-out seller 401.
import { chromium } from "playwright-core";
import { writeFileSync } from "node:fs";
const BASE = "http://127.0.0.1:3000";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const BUYER = "l14fix-buyer-mx35lkpn@nook.test";
const PW = "L14fix-Test-2026!";
const log = [];
const step = (n, d) => { log.push({ n, ...d }); console.log("##", n, JSON.stringify(d).slice(0, 800)); };
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
async function newPage() {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pg = await ctx.newPage();
  const consoleErrs = [], badResponses = [];
  pg.on("console", (m) => { if (m.type() === "error") consoleErrs.push(m.text().slice(0, 300)); });
  pg.on("response", (r) => { if (r.status() >= 400) badResponses.push(`${r.status()} ${r.url().replace(BASE, "")}`); });
  pg.on("dialog", (d) => d.dismiss());
  return { ctx, pg, consoleErrs, badResponses };
}
const sellerLink = (pg) => pg.evaluate(() => {
  const a = [...document.querySelectorAll(".account-menu a")].find((x) => /seller/i.test(x.textContent));
  return a ? a.textContent.trim() : null;
});
const openAccountMenu = async (pg) => {
  const btn = pg.locator("button.market-account").first();
  if (await btn.count()) { await btn.click(); await pg.waitForTimeout(900); }
};
const uiSignIn = async (pg, email, pw) => {
  await openAccountMenu(pg);
  const b = pg.locator("button.account-signin").first();
  if (await b.count()) { await b.click(); await pg.waitForTimeout(1200); }
  const dlg = await pg.evaluate(() => !!document.querySelector("dialog[open]"));
  if (!dlg) return { dialog: false };
  const form = pg.locator('form[data-auth-form="login"]');
  if (!(await form.count())) return { dialog: true, form: false };
  await form.locator('input[name="email"]').fill(email);
  await form.locator('input[name="password"]').fill(pw);
  await form.locator('button[type="submit"]').click();
  await pg.waitForTimeout(3500);
  return { dialog: true, form: true };
};

// ---------- 1. header stale-role: full real-UI repro ----------
{
  const { ctx, pg, consoleErrs, badResponses } = await newPage();
  await pg.goto(BASE + "/", { waitUntil: "domcontentloaded" }); await pg.waitForTimeout(2000);
  const s1 = await uiSignIn(pg, BUYER, PW);
  const me0 = await pg.evaluate(async () => { const t = localStorage.getItem("nook-token"); const r = await fetch("/api/v1/auth/me", { headers: t ? { Authorization: "Bearer " + t } : {} }); const j = await r.json().catch(() => null); return j?.data; });
  step("h-signed-in-as-buyer", { ...s1, role: me0?.role, email: me0?.email });
  await pg.goto(BASE + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" }); await pg.waitForTimeout(3000);
  const demoBtn = pg.locator('[data-do="seller-demo-login"]').first();
  if (await demoBtn.count()) { await demoBtn.click(); await pg.waitForTimeout(5000); }
  const me1 = await pg.evaluate(async () => { const t = localStorage.getItem("nook-token"); const r = await fetch("/api/v1/auth/me", { headers: t ? { Authorization: "Bearer " + t } : {} }); const j = await r.json().catch(() => null); return j?.data; });
  step("h-demo-logged-in", { role: me1?.role, email: me1?.email });
  await pg.goto(BASE + "/", { waitUntil: "domcontentloaded" }); await pg.waitForTimeout(2500);
  await openAccountMenu(pg);
  step("h-link-as-seller", { link: await sellerLink(pg) });
  const signout = pg.locator('[data-account="sign-out"]').first();
  if (await signout.count()) { await signout.click(); await pg.waitForTimeout(2500); }
  const s2 = await uiSignIn(pg, BUYER, PW);
  const me2 = await pg.evaluate(async () => { const t = localStorage.getItem("nook-token"); const r = await fetch("/api/v1/auth/me", { headers: t ? { Authorization: "Bearer " + t } : {} }); const j = await r.json().catch(() => null); return j?.data; });
  step("h-signed-in-as-buyer-again", { ...s2, role: me2?.role });
  await pg.waitForTimeout(1500);
  await openAccountMenu(pg);
  const linkBack = await sellerLink(pg);
  step("h-link-back-as-buyer", { link: linkBack, verdict: linkBack === "Seller Log In" ? "FIXED" : "STILL STALE" });
  await pg.reload({ waitUntil: "domcontentloaded" }); await pg.waitForTimeout(3000);
  await openAccountMenu(pg);
  const linkReload = await sellerLink(pg);
  step("h-link-after-reload", { link: linkReload, verdict: linkReload === "Seller Log In" ? "FIXED" : "STILL STALE" });
  await pg.screenshot({ path: OUT + "l14fix-h-header-buyer.png" });

  // ---------- 2. affiliate page as non-affiliate (buyer has a record now — use fresh buyer) ----------
  // NOTE: this buyer signed up for affiliate in the API half, so use a
  // second fresh buyer for the non-affiliate check.
  const buyer2Email = `l14fix-buyer2-${Date.now().toString(36)}@nook.test`;
  const r = await fetch("http://127.0.0.1:3001/api/v1/auth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: buyer2Email, password: PW, name: "L14 Fix Buyer2", phone: "01712345678" }) });
  const j = await r.json().catch(() => null);
  const tok2 = j?.data?.token ?? null;
  step("aff-setup-buyer2", { status: r.status, ok: !!tok2, email: buyer2Email });
  if (tok2) {
    await pg.evaluate((t) => { localStorage.setItem("nook-token", t); }, tok2);
    // clear per-page error collectors by reloading with a fresh listener set
    await pg.goto(BASE + "/commerce.html?view=affiliate", { waitUntil: "domcontentloaded" }); await pg.waitForTimeout(4000);
    const bodyText = await pg.evaluate(() => document.body.innerText.slice(0, 4000));
    step("aff-page", {
      hasSignupForm: /Register your interest/.test(bodyText),
      showsEnrolledSection: /Your affiliate signup/.test(bodyText),
      badResponses: badResponses.filter((x) => x.includes("affiliate")),
      consoleErrs: consoleErrs.filter((x) => /affiliate|404/i.test(x)),
    });
    await pg.screenshot({ path: OUT + "l14fix-affiliate.png" });
  }

  // ---------- 3. department select trim (home) ----------
  await pg.goto(BASE + "/", { waitUntil: "domcontentloaded" }); await pg.waitForTimeout(5000);
  const deptOpts = await pg.evaluate(() => [...document.querySelectorAll("#search-department option")].map((o) => ({ v: o.value, t: o.textContent.trim() })));
  step("dept-select", { count: deptOpts.length, hasBooks: deptOpts.some((o) => /book/i.test(o.t) && o.v !== "all"), values: deptOpts.map((o) => o.v).slice(0, 35) });

  // ---------- 4. store filter trim (search facets) ----------
  await pg.goto(BASE + "/?q=shoes", { waitUntil: "domcontentloaded" }); await pg.waitForTimeout(6000);
  const sellerOpts = await pg.evaluate(() => {
    const sel = document.querySelector('select[name="seller"]');
    return sel ? [...sel.options].map((o) => o.textContent.trim()) : null;
  });
  step("store-filter", { present: sellerOpts !== null, count: sellerOpts?.length, hasLoop2: sellerOpts?.some((t) => /loop2/i.test(t)), options: sellerOpts });

  // ---------- 5. Buy again tile (account overview) ----------
  await pg.evaluate((t) => { localStorage.setItem("nook-token", t); }, tok2);
  await pg.goto(BASE + "/commerce.html?view=account", { waitUntil: "domcontentloaded" }); await pg.waitForTimeout(4000);
  const tiles = await pg.evaluate(() => [...document.querySelectorAll(".account-tile")].map((a) => ({ t: a.textContent.trim().replace(/\s+/g, " "), href: a.getAttribute("href") })));
  step("account-tiles", { hasBuyAgain: tiles.some((x) => /^Buy again/.test(x.t)), buyAgainHref: tiles.find((x) => /^Buy again/.test(x.t))?.href, tiles: tiles.map((x) => x.t) });
  await ctx.close();
}

// ---------- 6. logged-out seller page: no 401 console error ----------
{
  const { ctx, pg, consoleErrs, badResponses } = await newPage();
  await pg.goto(BASE + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" }); await pg.waitForTimeout(5000);
  step("loggedout-seller", {
    authMe401: badResponses.filter((x) => x.includes("/auth/me")),
    allBad: badResponses.slice(0, 10),
    console401: consoleErrs.filter((x) => /401/i.test(x)),
    consoleErrs: consoleErrs.slice(0, 5),
  });
  await pg.screenshot({ path: OUT + "l14fix-seller-loggedout.png" });
  await ctx.close();
}
await browser.close();
writeFileSync(OUT + "l14fix-render1.json", JSON.stringify({ log }, null, 2));
console.log("WROTE", OUT + "l14fix-render1.json");
