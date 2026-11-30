// Pass 2 probe: seller dispute modals per state + mobile overflow culprit finder.
import { chromium } from "playwright-core";
import fs from "node:fs";

const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const tag = process.argv[2] || "p2";
const width = Number(process.argv[3] || 1280);

async function login(email, pw) {
  const r = await fetch(`${API}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: pw }) });
  const d = await r.json();
  if (!r.ok) throw new Error(`login ${email}: ${r.status}`);
  return d.data.token;
}
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const report = { tag, width, modals: [], overflow: {} };

const ctx = await browser.newContext({ viewport: { width, height: 900 } });
await ctx.addInitScript((t) => { localStorage.setItem("nook-token", t); }, await login("demo-seller@nook.demo", "Demo-Seller-2026!"));
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 200)));
page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("ERR_TUNNEL") && !m.text().includes("huggingface")) errs.push("console: " + m.text().slice(0, 160)); });
await page.goto(`${B}/commerce.html?view=seller&tab=returns&sub=disputes`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
// dump table rows exactly
const rows = await page.evaluate(() => [...document.querySelectorAll("#suite-main table tbody tr")].map((tr) => [...tr.querySelectorAll("td")].map((td) => td.innerText.replace(/\n/g, " / ").slice(0, 90))));
console.log("TABLE ROWS:", JSON.stringify(rows, null, 1));
// open each dispute modal by clicking its Open dispute button
const ids = ["6a6c9a09-283e-4557-a5b7-7a16f64f11b5", "cc8177bd-31bb-4bfa-b857-a8c227371f39", "0e20016e-9384-44cb-b9fb-09f7ff17f18b", "1daafd5a-7226-4816-9996-7563794079c7"];
for (const id of ids) {
  const btn = await page.$(`[data-do="seller-dispute"][data-value="${id}"]`);
  if (!btn) { console.log("NO BTN", id); continue; }
  await btn.click();
  await page.waitForTimeout(1200);
  const info = await page.evaluate(() => {
    const dlg = document.querySelector("#suite-dialog, dialog[open]");
    const txt = dlg?.innerText ?? "";
    const forms = [...(dlg?.querySelectorAll("form") ?? [])].map((f) => f.getAttribute("data-form"));
    const btns = [...(dlg?.querySelectorAll("button") ?? [])].map((b) => b.textContent.trim());
    const bubbles = [...(dlg?.querySelectorAll(".seller-bubble") ?? [])].map((b) => b.innerText.slice(0, 120));
    const modalOverflow = dlg ? dlg.scrollWidth > dlg.clientWidth + 1 : null;
    return { title: dlg?.querySelector("h2, h3")?.textContent ?? "", text: txt.replace(/\n/g, " | ").slice(0, 1200), forms, btns, bubbles, modalOverflow };
  });
  report.modals.push({ id, ...info });
  console.log(`MODAL ${id.slice(0, 8)} :: forms=${JSON.stringify(info.forms)} btns=${JSON.stringify(info.btns)} bubbles=${info.bubbles.length}`);
  console.log("  TEXT:", info.text.slice(0, 900));
  await page.screenshot({ path: `${OUT}/esc-${tag}-modal-${id.slice(0, 8)}-${width}.png` });
  // close modal
  await page.keyboard.press("Escape");
  await page.evaluate(() => { document.querySelector("#suite-dialog")?.close?.(); });
  await page.waitForTimeout(400);
}
// mobile overflow culprit (390px buyer disputes page)
{
  const ctx2 = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx2.addInitScript((t) => { localStorage.setItem("nook-token", t); }, await login("esc-test-buyer@nook.demo", "EscTest-2026!"));
  const p2 = await ctx2.newPage();
  await p2.goto(`${B}/commerce.html?view=orders&tab=disputes`, { waitUntil: "domcontentloaded" });
  await p2.waitForTimeout(4000);
  const over = await p2.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const bad = [];
    document.querySelectorAll("*").forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.width > vw + 1 && !["HTML", "BODY"].includes(el.tagName)) {
        const cls = (el.className?.toString() ?? "").slice(0, 60);
        bad.push(`${el.tagName}.${cls} w=${Math.round(r.width)} left=${Math.round(r.left)}`);
      }
    });
    return { vw, docScroll: document.documentElement.scrollWidth, bad: bad.slice(0, 15) };
  });
  report.overflow = over;
  console.log("OVERFLOW 390 buyer-disputes:", JSON.stringify(over, null, 1));
  await ctx2.close();
}
report.pageErrors = errs;
console.log("PAGEERRORS:", JSON.stringify(errs));
fs.writeFileSync(`${OUT}/esc-${tag}-${width}.json`, JSON.stringify(report, null, 2));
await browser.close();
