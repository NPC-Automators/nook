// P0-RENDER broad sweep: every main page in real Chromium (local :3000,
// same files the tunnel serves). Reports pageerrors + rendered proof.
import { chromium } from "playwright-core";

const B = "http://127.0.0.1:3000";
const browser = await chromium.launch({ executablePath: "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell", args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const rows = [];
async function load(ctx, name, url, probe) {
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push((e.stack || String(e)).split("\n").slice(0, 2).join(" | ").slice(0, 240)));
  page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface") && !m.text().includes("401")) errs.push("console: " + m.text().slice(0, 160)); });
  let info = {};
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(4500);
    info = await probe(page);
  } catch (e) { errs.push("goto: " + String(e).split("\n")[0].slice(0, 160)); }
  rows.push({ name, url, pageErrors: errs, ...info });
  console.log(`${errs.length ? "FAIL" : "ok  "} ${name} :: ${JSON.stringify(info)}${errs.length ? " :: " + errs.join(" ;; ") : ""}`);
  await page.close();
}
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const text = (sel) => `(document.querySelector(${JSON.stringify(sel)})?.innerText ?? "").slice(0,90).replace(/\\n/g," | ")`;
await load(ctx, "home", B + "/", async (p) => ({ header: await p.evaluate(() => document.querySelector("#market-header")?.innerText.slice(0, 40) ?? ""), cards: await p.evaluate(() => document.querySelectorAll(".product-card").length) }));
await load(ctx, "deals", B + "/?department=deals#catalogue", async (p) => ({ cards: await p.evaluate(() => document.querySelectorAll(".product-card").length) }));
await load(ctx, "search", B + "/?q=sneakers", async (p) => ({ cards: await p.evaluate(() => document.querySelectorAll(".product-card").length) }));
await load(ctx, "account", B + "/commerce.html?view=account", async (p) => ({ main: await p.evaluate(() => document.querySelector("#suite-main")?.innerText.slice(0, 80) ?? "") }));
await load(ctx, "seller-loggedout", B + "/commerce.html?view=seller", async (p) => ({ h1: await p.evaluate(() => document.querySelector("#suite-main h1")?.textContent ?? ""), dlg: await p.evaluate(() => !!document.querySelector("dialog[open]")) }));
await load(ctx, "seller-register", B + "/commerce.html?view=seller-register", async (p) => ({ h1: await p.evaluate(() => document.querySelector("#suite-main h1")?.textContent ?? ""), main: await p.evaluate(() => document.querySelector("#suite-main")?.innerText.slice(0, 80) ?? "") }));
await load(ctx, "cart", B + "/commerce.html?view=cart", async (p) => ({ main: await p.evaluate(() => document.querySelector("#suite-main")?.innerText.slice(0, 80) ?? "") }));
await load(ctx, "orders", B + "/commerce.html?view=orders", async (p) => ({ main: await p.evaluate(() => document.querySelector("#suite-main")?.innerText.slice(0, 80) ?? "") }));
await load(ctx, "help", B + "/commerce.html?view=help", async (p) => ({ main: await p.evaluate(() => document.querySelector("#suite-main")?.innerText.slice(0, 80) ?? "") }));
await load(ctx, "store", B + "/commerce.html?view=store&id=demo-store", async (p) => ({ main: await p.evaluate(() => document.querySelector("#suite-main")?.innerText.slice(0, 90) ?? "") }));
await load(ctx, "wholesale", B + "/commerce.html?view=wholesale", async (p) => ({ main: await p.evaluate(() => document.querySelector("#suite-main")?.innerText.slice(0, 80) ?? "") }));
// PDP (first catalog product)
{
  const res = await fetch(B + "/api/v1/products?per_page=1");
  const d = await res.json();
  const id = d.items?.[0]?.id;
  await load(ctx, "pdp", B + `/commerce.html?view=product&id=${encodeURIComponent(id)}`, async (p) => ({ main: await p.evaluate(() => document.querySelector("#suite-main")?.innerText.slice(0, 120) ?? "") }));
}
// Demo login flow in a fresh context, then seller center + add-product surface.
{
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx2.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push((e.stack || String(e)).split("\n").slice(0, 2).join(" | ").slice(0, 240)));
  await page.goto(B + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3500);
  const demo = await page.$('dialog[open] [data-demo-login-btn]');
  console.log(`demo button: ${!!demo}`);
  if (demo) {
    await demo.click();
    await page.waitForTimeout(5000);
    const s = await page.evaluate(() => ({ url: location.href, token: !!localStorage.getItem("nook-token"), h1: document.querySelector("#suite-main h1")?.textContent ?? "", store: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 60) }));
    console.log(`demo-login: ${JSON.stringify(s)} errs=${JSON.stringify(errs)}`);
    rows.push({ name: "demo-login", pageErrors: errs, ...s });
    await page.goto(B + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(4000);
    const s2 = await page.evaluate(() => ({ h1: document.querySelector("#suite-main h1")?.textContent ?? "", main: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 120) }));
    console.log(`seller-products-tab: ${JSON.stringify(s2)}`);
    rows.push({ name: "seller-products-tab", pageErrors: errs, ...s2 });
  }
  await ctx2.close();
}
await browser.close();
const fails = rows.filter((r) => r.pageErrors.length);
console.log(`\nSWEEP: ${rows.length} pages, ${fails.length} with errors.`);
import fs from "node:fs";
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l66coord/l66merge-sweep.json", JSON.stringify(rows, null, 2));
