// T1: reproduce the blank commerce.html after the home-page modal login flow.
// Fresh context, step by step, pageerror attributed to the current URL.
import { chromium } from "playwright-core";
const BASE = "http://127.0.0.1:3000";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push({ url: page.url(), msg: String(e).split("\n")[0], stack: String(e.stack || "").split("\n").slice(0, 5).join(" | ") }));
page.on("console", (m) => { if (m.type() === "error" && !String(m.text()).includes("ERR_TUNNEL")) console.log("  console-error:", page.url(), String(m.text()).slice(0, 150)); });

const state = async (label) => {
  const s = await page.evaluate(() => ({
    headerLen: (document.querySelector("#suite-header")?.innerHTML || "").length,
    mainLen: (document.querySelector("#suite-main")?.innerHTML || "").length,
    mainText: (document.querySelector("#suite-main")?.textContent || "").trim().slice(0, 100),
    lsKeys: Object.keys(localStorage),
  }));
  console.log(label, "url=", page.url(), "header=", s.headerLen, "main=", s.mainLen, "mainText=", JSON.stringify(s.mainText), "ls=", JSON.stringify(s.lsKeys));
  console.log("  errors so far:", JSON.stringify(errors));
};

await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3000);
await state("home fresh");
await page.click('[data-header="account"]'); await page.waitForTimeout(700);
await page.click('[data-account="sign-in"]'); await page.waitForTimeout(1000);
await state("modal open");
await page.fill("[data-auth-form] input[name='email']", "wrong@nook.test");
await page.fill("[data-auth-form] input[name='password']", "Wrongpass1!");
await page.click("[data-auth-form] [type='submit']"); await page.waitForTimeout(2500);
await state("after wrong-creds login");
await page.click("[data-auth-switch]"); await page.waitForTimeout(700);
await state("register mode");
await page.keyboard.press("Escape"); await page.waitForTimeout(500);
await state("after Escape");
// localStorage dump (values truncated)
const ls = await page.evaluate(() => Object.fromEntries(Object.entries(localStorage).map(([k, v]) => [k, String(v).slice(0, 200)])));
console.log("localStorage:", JSON.stringify(ls, null, 1));
await page.goto(BASE + "/commerce.html?view=account", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3000);
await state("account after modal flow");
await page.goto(BASE + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3000);
await state("seller after modal flow");
await page.goto(BASE + "/commerce.html?view=seller-register&step=1", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3000);
await state("reg-step1 after modal flow");
await browser.close();
