// L45 coordinator hand-verify: (1) home "Search by image" camera button —
// does the entry point exist, does the panel open, does an upload run a search?
// (2) seller placed->shipped UI path — can a placed order be opened + shipped?
// Real Chromium (headless_shell-1148), local :3000. Read-only + UI only.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 45, lane: "l45-imgcheck", errors: [], imageSearch: {}, shipPath: {} };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

// ---------- (1) image search ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("img pageerror: " + String(e).slice(0, 160)));
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(4000);
  const btn = await page.evaluate(() => {
    const b = document.querySelector("button.search-image, button[aria-label='Search by image']");
    if (!b) return { found: false };
    const r = b.getBoundingClientRect();
    return { found: true, cls: b.className, aria: b.getAttribute("aria-label"), visible: b.offsetParent !== null, rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } };
  });
  out.imageSearch.button = btn;
  // dispatched click (real click timed out in the A worker's probe — hover/overlay race)
  const clicked = await page.evaluate(() => {
    const b = document.querySelector("button.search-image, button[aria-label='Search by image']");
    if (!b) return false;
    b.click();
    return true;
  });
  await sleep(1500);
  const panel = await page.evaluate(() => {
    const els = [...document.querySelectorAll("div, section, dialog")].filter((e) => /Drag an image here/.test(e.innerText || "") && e.innerText.length < 400);
    const vis = els.filter((e) => e.offsetParent !== null || getComputedStyle(e).display !== "none");
    return { panelFound: els.length, visiblePanels: vis.length, text: (vis[0]?.innerText ?? els[0]?.innerText ?? "").slice(0, 300) };
  });
  out.imageSearch.panelAfterClick = panel;
  // upload a file named sneakers.png via the panel's file input
  const input = await page.$("input[type='file'][accept*='image']");
  let upload = { inputFound: !!input };
  if (input) {
    try {
      await input.setInputFiles("/tmp/l45-sneakers.png");
      await sleep(3000);
      upload.after = await page.evaluate(() => ({ url: location.href, mainText: (document.querySelector("#suite-main, #market-main")?.innerText ?? document.body.innerText).slice(0, 400) }));
    } catch (e) { upload.error = String(e).slice(0, 200); }
  }
  out.imageSearch.upload = upload;
  // AI search entry point anywhere in header?
  out.imageSearch.aiSearch = await page.evaluate(() => {
    const els = [...document.querySelectorAll("button, a, input")].filter((e) => /ai search/i.test(e.innerText || "") || /ai search/i.test(e.getAttribute("aria-label") || "") || /ai search/i.test(e.getAttribute("placeholder") || ""));
    return { count: els.length, sample: els.slice(0, 3).map((e) => ({ tag: e.tagName, txt: (e.innerText || "").trim().slice(0, 40), aria: e.getAttribute("aria-label") })) };
  });
  await ctx.close();
}

// ---------- (2) seller placed -> shipped ----------
{
  const login = await fetch(API + "/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" }) });
  const lj = await login.json().catch(() => ({}));
  const tok = lj.data?.token;
  out.shipPath.login = { status: login.status, hasToken: !!tok };
  if (tok) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(({ t }) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: tok });
    const page = await ctx.newPage();
    page.on("pageerror", (e) => out.errors.push("ship pageerror: " + String(e).slice(0, 160)));
    await page.goto(B + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
    await sleep(4000);
    const tab = await page.evaluate(() => {
      const t = document.querySelector("#suite-main")?.innerText ?? "";
      return { len: t.length, hasPlaced: /placed/i.test(t), snippet: t.slice(0, 300) };
    });
    out.shipPath.ordersTab = tab;
    // click first placed-order row / manage button if present
    const clicked = await page.evaluate(() => {
      const btns = [...document.querySelectorAll("#suite-main button, #suite-main a")];
      const m = btns.find((b) => /manage/i.test(b.innerText || ""));
      if (m) { m.click(); return { what: "manage", txt: m.innerText.trim().slice(0, 40) }; }
      const row = document.querySelector("#suite-main table tbody tr");
      if (row) { row.click(); return { what: "row" }; }
      return { what: "none", btnSample: btns.slice(0, 8).map((b) => (b.innerText || "").trim().slice(0, 30)) };
    });
    await sleep(2500);
    const after = await page.evaluate(() => {
      const t = document.querySelector("#suite-main")?.innerText ?? "";
      const shipBtns = [...document.querySelectorAll("#suite-main button")].filter((b) => /ship/i.test(b.innerText || "")).map((b) => (b.innerText || "").trim().slice(0, 40));
      return { url: location.href, shipButtons: shipBtns, snippet: t.slice(0, 300) };
    });
    out.shipPath.openOrder = { clicked, after };
    await ctx.close();
  }
}
await browser.close();
fs.writeFileSync(OUT + "l45-imgcheck.json", JSON.stringify(out, null, 2));
console.log("L45-imgcheck done:", JSON.stringify(out, null, 2).slice(0, 3000));
