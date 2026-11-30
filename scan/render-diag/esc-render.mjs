// Escalation-slice render probe: logs in via API, seeds localStorage, renders
// buyer Disputes tab + seller dispute modal at desktop/mobile, dumps proof.
import { chromium } from "playwright-core";
import fs from "node:fs";

const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const tag = process.argv[2] || "p1";
const width = Number(process.argv[3] || 1280);
const height = Number(process.argv[4] || 900);

async function login(email, pw) {
  const r = await fetch(`${API}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: pw }) });
  const d = await r.json();
  if (!r.ok) throw new Error(`login ${email}: ${r.status} ${JSON.stringify(d).slice(0, 200)}`);
  return d.data.token;
}

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const report = { tag, width, views: [] };

async function shot(ctx, name, url, probe, actions) {
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 240)));
  page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface") && !m.text().includes("ERR_TUNNEL")) errs.push("console: " + m.text().slice(0, 160)); });
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(4000);
  if (actions) await actions(page);
  await page.waitForTimeout(800);
  const info = await probe(page).catch((e) => ({ probeError: String(e).slice(0, 200) }));
  const png = `${OUT}/esc-${tag}-${name}-${width}.png`;
  await page.screenshot({ path: png, fullPage: true });
  const row = { name, url, pageErrors: errs, png: png.replace("/home/hatch/workspace/", ""), ...info };
  report.views.push(row);
  console.log(`${errs.length ? "FAIL" : "ok  "} ${name} :: ${JSON.stringify(info).slice(0, 600)}${errs.length ? " :: " + errs.join(" ;; ") : ""}`);
  await page.close();
}

const disputeText = async (page) => page.evaluate(() => {
  const sec = [...document.querySelectorAll("#suite-main section")].find((s) => s.querySelector("h2")?.textContent === "Disputes");
  const main = document.querySelector("#suite-main");
  const cards = [...(sec?.querySelectorAll("article.dispute-card, article.list-line") ?? [])].map((a) => ({
    text: a.innerText.replace(/\n/g, " | ").slice(0, 500),
    buttons: [...a.querySelectorAll("button")].map((b) => b.textContent.trim()),
    badge: a.querySelector(".suite-badge")?.textContent.trim() ?? null,
    overflowX: a.scrollWidth > a.clientWidth + 1,
    badgeTop: (() => { const b = a.querySelector(".suite-badge"); if (!b) return null; const r = b.getBoundingClientRect(), ar = a.getBoundingClientRect(); return Math.round(r.top - ar.top); })(),
    cardH: Math.round(a.getBoundingClientRect().height),
  }));
  return {
    h1: main?.querySelector("h1")?.textContent ?? "",
    disputeCount: cards.length,
    cards,
    bodyOverflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    bodyScrollW: document.documentElement.scrollWidth, bodyClientW: document.documentElement.clientWidth,
  };
});

// ---- buyer context ----
{
  const tok = await login("esc-test-buyer@nook.demo", "EscTest-2026!");
  const ctx = await browser.newContext({ viewport: { width, height } });
  await ctx.addInitScript((t) => { localStorage.setItem("nook-token", t); }, tok);
  await shot(ctx, "buyer-disputes", `${B}/commerce.html?view=orders&tab=disputes`, disputeText);
  await shot(ctx, "buyer-dispute-form", `${B}/commerce.html?view=disputes-reports`, async (page) => page.evaluate(() => ({ text: document.querySelector("#suite-main")?.innerText.slice(0, 300).replace(/\n/g, " | ") ?? "" })));
  await ctx.close();
}
// ---- seller context ----
{
  const tok = await login("demo-seller@nook.demo", "Demo-Seller-2026!");
  const ctx = await browser.newContext({ viewport: { width, height } });
  await ctx.addInitScript((t) => { localStorage.setItem("nook-token", t); }, tok);
  await shot(ctx, "seller-returns", `${B}/commerce.html?view=seller&tab=returns&sub=disputes`, async (page) => page.evaluate(() => {
    const main = document.querySelector("#suite-main");
    return { text: (main?.innerText ?? "").slice(0, 500).replace(/\n/g, " | "), rows: document.querySelectorAll("#suite-main table tbody tr").length, bodyOverflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 };
  }));
  await ctx.close();
}
fs.writeFileSync(`${OUT}/esc-${tag}-${width}.json`, JSON.stringify(report, null, 2));
console.log("wrote", `${OUT}/esc-${tag}-${width}.json`);
await browser.close();
