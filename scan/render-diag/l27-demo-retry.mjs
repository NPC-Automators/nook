// L27 demo-login retry: capture network + console around the demo button click.
import { chromium } from "playwright-core";
import fs from "fs";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 27, lane: "demo-retry", errors: [], net: [], console: [] };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") out.console.push(m.type() + ": " + m.text().slice(0, 160)); });
page.on("response", (r) => { if (r.url().includes("/api/") || r.url().includes("auth")) out.net.push({ url: r.url().slice(0, 110), status: r.status() }); });
page.on("requestfailed", (r) => out.net.push({ url: r.url().slice(0, 110), failed: r.failure()?.errorText ?? "?" }));
await page.goto(B + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await sleep(3000);
await page.evaluate(() => { const b = [...document.querySelectorAll("button, a")].find((x) => /^\s*sign in\s*$/i.test(x.innerText || "")); b?.click(); });
await sleep(1500);
out.dialogOpen = await page.evaluate(() => !!document.querySelector("dialog[open]"));
out.demoBtn = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /demo seller login/i.test(x.innerText || "")); return b ? b.innerText.trim().slice(0, 60) : null; });
const t0 = Date.now();
await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /demo seller login/i.test(x.innerText || "")); b?.click(); });
for (let i = 0; i < 8; i++) {
  await sleep(1000);
  const s = await page.evaluate(() => ({ token: !!localStorage.getItem("nook-token"), dialogOpen: !!document.querySelector("dialog[open]"), h1: (document.querySelector("#suite-main h1, #suite-main h2")?.innerText ?? "").trim().slice(0, 50) }));
  out["t+" + (i + 1) + "s"] = s;
  if (s.token && !s.dialogOpen) break;
}
console.log(JSON.stringify(out, null, 1));
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l27-demo-retry.json", JSON.stringify(out, null, 2));
await browser.close();
