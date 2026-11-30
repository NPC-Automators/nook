import { chromium } from "playwright-core";
import fs from "node:fs";
const BASE = "http://127.0.0.1:3000";
const DIR = "/home/hatch/workspace/nook/scan/render-diag/";
const login = await (await fetch(`${BASE}/api/v1/auth/login`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: "f1-buyer1-mx2gwzlt@nook.test", password: "VerifyPass9!x" }),
})).json();
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
await page.addInitScript((t) => localStorage.setItem("nook-token", t), login.data.token);
await page.goto(`${BASE}/commerce.html?view=order&id=06970d99-a11e-49a0-836c-84717e4e737f`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3000);
const popupPromise = ctx.waitForEvent("page", { timeout: 5000 }).catch(() => null);
await page.$("[data-do='invoice-download'], button:has-text('Invoice')").then((b) => b?.click());
const popup = await popupPromise;
console.log("popup opened:", !!popup);
let target = popup || page;
await target.waitForTimeout(2000);
const txt = await target.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
console.log("has NOOKBF500:", /NOOKBF500/.test(txt), "| has 103:", /103/.test(txt), "| has order no:", /NK-20261129-0038/.test(txt));
console.log("invoice text:", txt.slice(0, 900));
await target.screenshot({ path: `${DIR}f1-invoice-1280.png` });
await browser.close();
