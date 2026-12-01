/* Loop 20 SW repro — Phases A/B/C in ONE script, one persistent context.
   Marker: biz-bar title + "Request a quote" pill heights @390 on the
   wholesale page (EN). NEW (L20-S1 fix): title 1 line (h=21, nowrap) +
   pill whole (h=44). OLD: title wraps 2 lines (h~42) + pill wraps
   (h~66). Marker lives in suite.css — a stale-while-revalidate SHELL
   file. Old tree = current public/ + server.mjs with ONLY the three L20
   changes reverted (suite.css biz-bar, market.css help-quick,
   help.js searchIndex). Servers spawned here on :3100, killed via spawn
   handle (exact PID, no pkill). Live :3000 untouched. */
const { chromium } = require("playwright-core");
const { spawn, execSync } = require("node:child_process");
const fs = require("fs");
const B = "http://127.0.0.1:3100";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const PROFILE = `${OUT}/l20-sw-prof`;
const OLD = `${OUT}/l20-sw-old`;
const REAL = "/home/hatch/workspace/nook";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUp() {
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    try { const r = await fetch(B + "/", { signal: AbortSignal.timeout(2000) }); if (r.ok) return; } catch {}
  }
  throw new Error("server never came up");
}

(async () => {
  // Build old tree.
  execSync(`rm -rf ${OLD} ${PROFILE} && mkdir -p ${OLD} && cp -r ${REAL}/public ${REAL}/server.mjs ${OLD}/`);
  // (1) suite.css: revert the L20-S1 biz-bar change.
  const suitePath = `${OLD}/public/market-assets/suite.css`;
  let suite = fs.readFileSync(suitePath, "utf8");
  const bizNew = `.biz-bar { display: flex; gap: 18px; align-items: center; background: #191919; color: #fff; border-radius: 10px; padding: 10px 14px; margin: 12px 0; flex-wrap: wrap; row-gap: 10px; }`;
  const bizOld = `.biz-bar { display: flex; gap: 18px; align-items: center; background: #191919; color: #fff; border-radius: 10px; padding: 10px 14px; margin: 12px 0; }`;
  if (!suite.includes(bizNew)) throw new Error("L20 biz-bar rule not found in old-tree css");
  suite = suite.replace(bizNew, bizOld);
  const nowrapNew = `/* L20-S1: at 390px the bar's items broke MID-LABEL ("Nook / Business",
   "Request / a quote") with mismatched heights in one row. Items never
   break now — the bar wraps only BETWEEN whole items (a 3+1 wrap at
   390 EN; BN still fits one row). The Services dropdown is absolutely
   positioned, so no overflow-x here — it would clip the menu. */
.biz-bar-title, .biz-bar .biz-services summary, .biz-bar a { white-space: nowrap; }
`;
  if (!suite.includes(nowrapNew)) throw new Error("L20 biz-bar nowrap rule not found");
  suite = suite.replace(nowrapNew, "");
  fs.writeFileSync(suitePath, suite);
  // (2) market.css: revert the L20-S2 help-quick change.
  const marketPath = `${OLD}/public/market-assets/market.css`;
  let market = fs.readFileSync(marketPath, "utf8");
  const hqNew = `/* L20-S2: at 390px the last quick link broke MID-PHRASE ("Not satisfied
   with the / product"). Links never break now — wraps happen only
   between whole links. */
.help-quick a { color: #e60023; white-space: nowrap; }`;
  const hqOld = `.help-quick a { color: #e60023; }`;
  if (!market.includes(hqNew)) throw new Error("L20 help-quick rule not found");
  market = market.replace(hqNew, hqOld);
  fs.writeFileSync(marketPath, market);
  // (3) help.js: revert the L20-NEW-1 searchIndex change.
  const helpPath = `${OLD}/public/market-assets/help.js`;
  let help = fs.readFileSync(helpPath, "utf8");
  const hayNew = `    /* L20-NEW-1: index the LOCALIZED title/group, not the raw English.
       The old haystack was English-only, so every Bengali query
       ("ফেরত", "অর্ডার", "কুপন", "ডেলিভারি") returned zero results.
       In EN local() returns the originals, so EN behaviour is
       byte-identical. Keywords stay English (untranslated strings),
       so English queries still match in BN too. */
    hay: \`\${local(a.title)} \${local(a.group)} \${local(a.keywords)}\`.toLowerCase(),`;
  const hayOld = `    hay: \`\${a.title} \${a.group} \${a.keywords}\`.toLowerCase(),`;
  if (!help.includes(hayNew)) throw new Error("L20 searchIndex change not found");
  help = help.replace(hayNew, hayOld);
  fs.writeFileSync(helpPath, help);
  console.log("old tree built, L20 changes reverted; old sw.js =", (fs.readFileSync(`${OLD}/public/sw.js`, "utf8").match(/nook-v\d+/) || ["?"])[0]);

  async function serve(cwd) {
    const server = spawn("node", ["server.mjs"], { cwd, env: { ...process.env, PORT: "3100" }, stdio: "ignore" });
    await waitUp();
    console.log("server up pid", server.pid, "cwd", cwd);
    return server;
  }

  const ctx = await chromium.launchPersistentContext(PROFILE, {
    headless: true,
    viewport: { width: 390, height: 800 },
    executablePath: "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell",
  });
  const page = ctx.pages()[0] || await ctx.newPage();
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });

  async function measure(tag) {
    const m = await page.evaluate(async () => {
      const title = document.querySelector(".biz-bar-title");
      const pills = [...document.querySelectorAll(".biz-bar a")];
      const quote = pills[pills.length - 1];
      const tr = title ? title.getBoundingClientRect() : null;
      const qr = quote ? quote.getBoundingClientRect() : null;
      return {
        titleH: tr ? Math.round(tr.height) : null,
        quoteH: qr ? Math.round(qr.height) : null,
        quoteText: quote ? quote.textContent.trim() : null,
        caches: (await caches.keys()).sort(),
        controlled: !!navigator.serviceWorker?.controller,
      };
    });
    // NEW: title 21 + quote pill 44. OLD: title ~42 + quote pill ~66.
    const verdict = (m.titleH !== null && m.titleH <= 28 && m.quoteH !== null && m.quoteH <= 48) ? "NEW" : "OLD";
    console.log(`${tag}: marker=${verdict} titleH=${m.titleH} quoteH=${m.quoteH} caches=${JSON.stringify(m.caches)} controlled=${m.controlled}`);
    await page.screenshot({ path: `${OUT}/l20-sw-${tag}-wholesale-390.png` });
    return { tag, verdict, ...m };
  }

  const results = {};
  // Phase A: old tree + v23, fresh profile, FIRST navigation is the marker page.
  let server = await serve(OLD);
  await page.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
  await sleep(2000);
  results.A = await measure("phaseA");
  server.kill(); await sleep(800);

  // Phase B: real tree on disk, sw.js still v23, same profile — staleness?
  server = await serve(REAL);
  await page.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
  await sleep(2000);
  results.B = await measure("phaseB");
  server.kill(); await sleep(800);

  // Phase C: bump real sw.js v23 -> v24, same persistent context, Loop 15 pattern.
  const swPath = `${REAL}/public/sw.js`;
  let sw = fs.readFileSync(swPath, "utf8");
  if (!sw.includes('"nook-v23"')) throw new Error("real sw.js is not v23, refusing to bump");
  sw = sw.replace('"nook-v23"', '"nook-v24"');
  fs.writeFileSync(swPath, sw);
  console.log("real public/sw.js bumped v23 -> v24");
  server = await serve(REAL);
  await page.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
  await sleep(2500);
  results.C1 = await measure("phaseC1");
  await page.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
  await sleep(2500);
  results.C2 = await measure("phaseC2");
  server.kill(); await sleep(800);

  await ctx.close();
  fs.writeFileSync(`${OUT}/l20-sw-repro.json`, JSON.stringify(results, null, 2));
  console.log("DONE", JSON.stringify({ A: results.A.verdict, B: results.B.verdict, C1: results.C1.verdict, C2: results.C2.verdict }));
  if (results.A.verdict !== "OLD" || results.B.verdict !== "OLD" || results.C2.verdict !== "NEW") {
    console.log("REPRO INCONCLUSIVE — see JSON");
    process.exit(1);
  }
})().catch((e) => { console.error("REPRO ERROR", e); process.exit(1); });
