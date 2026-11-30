// L24-F1 verification: affiliate race + wholesale BN h2s/Search + overflow + logo.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const EMAIL = "l24fix1-aff@nook.test";
const PW = "L24f1Test!99";
const out = { pageErrors: [] };
async function api(path, { method = "GET", token, body } = {}) {
  const r = await fetch(B + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 200) }; }
  return { status: r.status, j };
}
const reg = await api("/api/v1/auth/register", { method: "POST", body: { name: "L24F1 Affiliate", email: EMAIL, password: PW, phone: "01700000002" } });
console.log("register:", reg.status, JSON.stringify(reg.j).slice(0, 160));
const token = reg.j?.token || reg.j?.data?.token;
out.register = { status: reg.status, hasToken: !!token };

const browser = await chromium.launch({ executablePath: "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell", args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

// --- 1. Affiliate race: fill ASAP after cold load, sample to 5s, then submit ---
// Run 1 @1280: fresh account (logged in) + real submit. Run 2 @390: logged
// out — the form still renders, and a second submit under the same
// account would show the enrolled section instead of the form.
for (const [run, width] of [[1, 1280], [2, 390]]) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 } });
  if (run === 1) await ctx.addInitScript((t) => { localStorage.setItem("nook-bf-modal", "1"); localStorage.setItem("nook-token", t); }, token);
  else await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.pageErrors.push(`aff-run${run}: ` + String(e).split("\n")[0].slice(0, 160)));
  const t0 = Date.now();
  await page.goto(B + "/commerce.html?view=affiliate", { waitUntil: "domcontentloaded" });
  await page.waitForSelector('form[data-pkf-form="affiliate"] input[name="name"]', { timeout: 15000 });
  const filledAt = Date.now() - t0;
  await page.fill('input[name="name"]', "L24F1 Tester");
  await page.fill('input[name="email"]', "l24f1-aff@nook.test");
  await page.fill('textarea[name="note"]', "Loop 24 fix check");
  await page.selectOption('select[name="channel"]', { index: 1 });
  const samples = [];
  for (const wait of [1500, 3000, 5000]) {
    const target = filledAt + wait;
    const delay = Math.max(0, target - (Date.now() - t0));
    await page.waitForTimeout(delay);
    samples.push(await page.evaluate(() => {
      const f = document.querySelector('form[data-pkf-form="affiliate"]');
      return f ? { name: f.name.value, email: f.email.value, channel: f.channel.value, note: f.note.value } : null;
    }));
  }
  const survived = samples.every((s) => s && s.name === "L24F1 Tester" && s.email === "l24f1-aff@nook.test" && s.note === "Loop 24 fix check");
  // Submit (only run 1 — run 2 is logged out, so submit would ask to sign in)
  let submit = null;
  if (run === 1) {
    await page.click('form[data-pkf-form="affiliate"] button[type="submit"]');
    await page.waitForTimeout(3000);
    submit = await page.evaluate(() => ({ confirm: !!document.querySelector(".pkf-confirm"), text: (document.querySelector(".pkf-confirm")?.innerText || "").slice(0, 200) }));
    await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/l24fix1-affiliate-1280.png" });
  } else {
    await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/l24fix1-affiliate-390.png" });
  }
  out[`affiliateRace-run${run}`] = { width, filledAtMs: filledAt, samples, survived, submit };
  console.log(`affiliate run${run} @${width}: filledAt=${filledAt}ms survived=${survived} submit=${JSON.stringify(submit)}`);
  await ctx.close();
}

// --- 2/3/4/5. Wholesale BN + EN, 1280 + 390: h2s, Search, overflow, logo ---
for (const lang of ["bn", "en"]) {
  for (const width of [1280, 390]) {
    const ctx = await browser.newContext({ viewport: { width, height: 900 } });
    await ctx.addInitScript((l) => { localStorage.setItem("nook-bf-modal", "1"); if (l === "bn") localStorage.setItem("nook-market-store-language", "bn"); }, lang);
    const page = await ctx.newPage();
    page.on("pageerror", (e) => out.pageErrors.push(`wholesale-${lang}-${width}: ` + String(e).split("\n")[0].slice(0, 160)));
    await page.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(4000);
    const r = await page.evaluate(() => {
      const h2s = [...document.querySelectorAll("#suite-main h2")].map((h) => h.textContent.trim());
      const searchBtn = document.querySelector('.biz-search button[type="submit"]')?.textContent.trim();
      const searchPh = document.querySelector("#biz-q")?.getAttribute("placeholder");
      const logo = document.querySelector(".market-logo")?.getBoundingClientRect();
      const sel = document.querySelector("#bulk-filter")?.getBoundingClientRect();
      return { scrollW: document.documentElement.scrollWidth, h2s, searchBtn, searchPh, logoH: logo ? Math.round(logo.height) : null, logoW: logo ? Math.round(logo.width) : null, bulkRight: sel ? +sel.right.toFixed(1) : null };
    });
    out[`wholesale-${lang}-${width}`] = r;
    console.log(`wholesale ${lang} @${width}: scrollW=${r.scrollW} logoH=${r.logoH} searchBtn=${JSON.stringify(r.searchBtn)} bulkRight=${r.bulkRight} h2s=${JSON.stringify(r.h2s)}`);
    await page.screenshot({ path: `/home/hatch/workspace/nook/scan/render-diag/l24fix1-wholesale-${lang}-${width}.png` });
    await ctx.close();
  }
}
// Logo on home too (header is global) @1280 + @390 EN
for (const width of [1280, 390]) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 } });
  await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); });
  const page = await ctx.newPage();
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);
  const r = await page.evaluate(() => { const l = document.querySelector(".market-logo")?.getBoundingClientRect(); const hdr = document.querySelector(".market-header-main")?.getBoundingClientRect(); return { logoH: l ? Math.round(l.height) : null, headerH: hdr ? Math.round(hdr.height) : null, scrollW: document.documentElement.scrollWidth }; });
  out[`home-logo-${width}`] = r;
  console.log(`home logo @${width}:`, JSON.stringify(r));
  await ctx.close();
}
await browser.close();

// --- cleanup: delete the test affiliate account via the real API ---
if (token) {
  const del = await api("/api/v1/auth/account", { method: "DELETE", token, body: { password: PW } });
  console.log("cleanup DELETE /auth/account:", del.status, JSON.stringify(del.j).slice(0, 200));
  out.cleanup = { status: del.status, j: del.j };
  const relogin = await api("/api/v1/auth/me", { token });
  out.cleanupRelogin = { status: relogin.status };
  console.log("relogin after delete (expect 401):", relogin.status);
}
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l24fix1-verify.json", JSON.stringify(out, null, 2));
