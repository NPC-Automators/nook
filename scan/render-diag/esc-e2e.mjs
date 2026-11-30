// Pass 9 E2E: buyer escalate w/ confirm -> seller counter-offer on the
// escalated dispute -> buyer sees pending offer -> buyer accepts D2's
// offer w/ confirm -> buyer rejects D1's offer. All in the real browser.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const D1 = "1daafd5a-7226-4816-9996-7563794079c7";
const D2 = "6a6c9a09-283e-4557-a5b7-7a16f64f11b5";
async function login(email, pw) {
  const r = await fetch(`${API}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: pw }) });
  return (await r.json()).data.token;
}
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const log = [];
const step = (name, ok, detail = "") => { log.push({ step: name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`); };
const errs = [];
const newCtx = async (tok) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => { localStorage.setItem("nook-token", t); }, tok);
  return ctx;
};
const cardText = async (page, orderNo) => page.evaluate((on) => {
  const card = [...document.querySelectorAll("article.dispute-card")].find((a) => a.innerText.includes(on));
  return card?.innerText ?? null;
}, orderNo);

// 1. Buyer escalates D1 via confirm modal
{
  const ctx = await newCtx(await login("esc-test-buyer@nook.demo", "EscTest-2026!"));
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("buyer: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/commerce.html?view=orders&tab=disputes`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const btn = await page.$(`[data-do="dispute-escalate"][data-value="${D1}"]`);
  step("D1 escalate button present", !!btn);
  await btn.click();
  await page.waitForTimeout(900);
  const modalTxt = await page.evaluate(() => document.querySelector("#suite-dialog")?.innerText ?? "");
  step("escalate confirm modal shown", modalTxt.includes("Escalate to Nook mediation?"), modalTxt.slice(0, 120).replace(/\n/g, " | "));
  await page.screenshot({ path: `${OUT}/esc-p9-escalate-confirm.png` });
  const confirm = await page.$(`[data-do="dispute-escalate-confirm"][data-value="${D1}"]`);
  await confirm.click();
  await page.waitForTimeout(2500);
  const t = await cardText(page, "NK-20261129-0019");
  step("D1 escalated in UI", !!t && t.includes("Escalated — in mediation") && t.includes("In Nook mediation since"), (t ?? "").slice(0, 200).replace(/\n/g, " | "));
  step("D1 reply form gone after escalate", !!t && !t.includes("Send reply"));
  step("D1 escalate button gone after escalate", !(await page.$(`[data-do="dispute-escalate"][data-value="${D1}"]`)));
  await page.screenshot({ path: `${OUT}/esc-p9-d1-escalated.png` });
  await ctx.close();
}
// 2. Seller counter-offers 100 on the ESCALATED D1
{
  const ctx = await newCtx(await login("demo-seller@nook.demo", "Demo-Seller-2026!"));
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("seller: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/commerce.html?view=seller&tab=returns&sub=disputes`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  await page.click(`[data-do="seller-dispute"][data-value="${D1}"]`);
  await page.waitForTimeout(2000);
  const forms = await page.evaluate(() => [...document.querySelectorAll("#suite-dialog form")].map((f) => f.getAttribute("data-form")));
  step("escalated D1 modal still has action forms", forms.includes("seller-dispute-reply") && forms.includes("seller-dispute-refund"), JSON.stringify(forms));
  const max = await page.evaluate(() => document.querySelector('#suite-dialog form[data-form="seller-dispute-refund"] input[name="amount"]')?.getAttribute("max"));
  step("counter-offer max capped at goods total", max === "650", "max=" + max);
  await page.fill('#suite-dialog form[data-form="seller-dispute-refund"] input[name="amount"]', "100");
  await page.click('#suite-dialog form[data-form="seller-dispute-refund"] button');
  await page.waitForTimeout(2500);
  const dlgOpen = await page.evaluate(() => !!document.querySelector("dialog[open]"));
  step("counter-offer submit closes modal (success)", !dlgOpen);
  await ctx.close();
}
// 3. Buyer sees pending 100 offer on escalated D1; accepts D2's 200 offer; rejects D1's offer
{
  const ctx = await newCtx(await login("esc-test-buyer@nook.demo", "EscTest-2026!"));
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("buyer2: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/commerce.html?view=orders&tab=disputes`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  let t = await cardText(page, "NK-20261129-0019");
  step("D1 escalated + pending 100 offer visible", !!t && t.includes("Counter-offer: ৳100 partial refund") && t.includes("Escalated — in mediation"), (t ?? "").slice(0, 300).replace(/\n/g, " | "));
  // accept D2's offer with confirm
  await page.click(`[data-do="dispute-counter-accept"][data-value="${D2}"]`);
  await page.waitForTimeout(900);
  const modalTxt = await page.evaluate(() => document.querySelector("#suite-dialog")?.innerText ?? "");
  step("accept confirm modal shows amount", modalTxt.includes("Accept this counter-offer?") && modalTxt.includes("৳200"), modalTxt.slice(0, 140).replace(/\n/g, " | "));
  await page.screenshot({ path: `${OUT}/esc-p9-accept-confirm.png` });
  await page.click(`[data-do="dispute-counter-accept-confirm"][data-value="${D2}"]`);
  await page.waitForTimeout(2500);
  t = await cardText(page, "NK-20261129-0020");
  step("D2 resolved with ৳200 refund after accept", !!t && t.includes("Resolved") && t.includes("Refund ৳200"), (t ?? "").slice(0, 300).replace(/\n/g, " | "));
  // reject D1's offer
  await page.click(`[data-do="dispute-counter-reject"][data-value="${D1}"]`);
  await page.waitForTimeout(2500);
  t = await cardText(page, "NK-20261129-0019");
  step("D1 offer rejected, dispute stays escalated", !!t && t.includes("Counter-offer ৳100 — rejected") && t.includes("Escalated — in mediation"), (t ?? "").slice(0, 300).replace(/\n/g, " | "));
  await page.screenshot({ path: `${OUT}/esc-p9-final-buyer.png`, fullPage: true });
  await ctx.close();
}
console.log("PAGEERRORS:", JSON.stringify(errs));
fs.writeFileSync(`${OUT}/esc-p9-e2e.json`, JSON.stringify({ steps: log, pageErrors: errs }, null, 2));
await browser.close();
