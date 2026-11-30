import { chromium } from "playwright-core";
import fs from "fs";
const setup = JSON.parse(fs.readFileSync("/tmp/g3-setup.json", "utf8"));
const MUG = "5fc492bb-982e-45b5-bd21-2cda89b61609";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const out = {};
const errs = [];
// PDP logged out + logged in (buyer) + QV
for (const [label, token] of [["pdpLoggedOut", null], ["pdpBuyer", setup.buyer_token]]) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  if (token) await ctx.addInitScript((t) => localStorage.setItem("nook-token", t), token);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push(label + ": " + String(e)));
  await page.goto(`http://127.0.0.1:3000/commerce.html?view=product&id=${MUG}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(6000);
  out[label] = await page.evaluate(() => ({
    strip: document.querySelector(".coupon-strip")?.innerText || null,
    lines: [...document.querySelectorAll(".pdp-coupon")].map((e) => e.innerText),
  }));
  await page.screenshot({ path: `g3-${label}.png` });
  await ctx.close();
}
// QV logged out via search
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("qv: " + String(e)));
  await page.goto("http://127.0.0.1:3000/?search=Ceramic+Mug", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  if (await page.locator("#bf-modal[open]").count()) { try { await page.locator("#bf-modal button").first().click({ timeout: 3000 }); } catch {} await page.waitForTimeout(800); }
  await page.locator(".preview-btn").first().click({ force: true });
  await page.waitForTimeout(4000);
  out.qv = await page.evaluate(() => ({
    modalOpen: !!document.querySelector("dialog[open]"),
    strip: document.querySelector(".coupon-strip")?.innerText || null,
    title: document.querySelector(".qv-title")?.innerText || null,
  }));
  await page.screenshot({ path: "g3-qv-coupon2.png" });
  await ctx.close();
}
// DS analysis with a product picked — what does the result show?
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => localStorage.setItem("nook-token", t), setup.seller_token);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("ds: " + String(e)));
  await page.goto("http://127.0.0.1:3000/commerce.html?view=seller&tab=ds-centre&sub=analysis&product=7f5596e8-489b-46fc-83cf-996976808542", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(6000);
  out.dsResult = await page.evaluate(() => {
    const h = [...document.querySelectorAll("h1,h2,h3")].map((x) => x.innerText);
    const idx = h.indexOf("Product analysis");
    // grab the section after the Product analysis heading
    const heads = [...document.querySelectorAll("h2")];
    const pa = heads.find((x) => x.innerText.trim() === "Product analysis");
    let sectionText = "";
    if (pa) {
      let el = pa.parentElement;
      sectionText = el ? el.innerText.slice(0, 1200) : "";
    }
    return { headings: h.slice(0, 10), sectionText };
  });
  await page.screenshot({ path: "g3-ds-result.png" });
  await ctx.close();
}
out.pageErrors = errs.slice(0, 5);
console.log(JSON.stringify(out, null, 1));
await browser.close();
