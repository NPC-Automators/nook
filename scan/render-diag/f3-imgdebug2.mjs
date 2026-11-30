import { chromium } from "playwright-core";
const BASE = "http://127.0.0.1:3000";
const SRC = "/uploads/be1e9e27-16b8-49ae-b5ac-aac4d747ed46.webp";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
let fails = 0, reqs = 0;
page.on("requestfailed", (r) => { if (r.url().includes("be1e9e27")) { fails++; console.log("REQFAILED #", fails); } });
page.on("request", (r) => { if (r.url().includes("be1e9e27")) { reqs++; console.log("REQ #", reqs, r.url().slice(-30)); } });
page.on("pageerror", (e) => console.log("PAGEERROR:", String(e).slice(0, 150)));
await page.route(new URL(SRC, BASE).href, (route) => route.abort("failed"));
// minimal repro: inject a dead img directly into the live page AFTER load
await page.goto(`${BASE}/commerce.html?view=search&q=sneakers`, { waitUntil: "domcontentloaded", timeout: 30000 });
await page.waitForSelector(".rich-card", { timeout: 25000 });
await page.waitForTimeout(2000);
const t0 = await page.evaluate((src) => {
  const before = document.querySelectorAll(".rich-card .product-no-image").length;
  // inject a fresh dead img into the first card
  const img = document.createElement("img");
  img.src = src;
  img.alt = "probe";
  document.querySelector(".rich-card .rich-image").appendChild(img);
  return { before, fallbackFn: typeof window.__nookImgFallback };
}, SRC);
console.log("INJECT:", JSON.stringify(t0));
await page.waitForTimeout(3000);
const t1 = await page.evaluate((src) => {
  const probe = [...document.querySelectorAll(".rich-card .rich-image img")].filter((i) => i.getAttribute("src") === src && i.alt === "probe");
  return {
    probeImgsLeft: probe.length,
    probeState: probe.map((i) => ({ complete: i.complete, naturalWidth: i.naturalWidth })),
    fallbackCount: document.querySelectorAll(".rich-card .product-no-image").length,
  };
}, SRC);
console.log("AFTER 3s:", JSON.stringify(t1), "reqs:", reqs, "fails:", fails);
await browser.close();
