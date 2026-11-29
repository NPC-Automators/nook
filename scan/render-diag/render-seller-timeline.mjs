// Probe 3: sample seller page h1 + dialog state every 250ms for 6s.
import { chromium } from "playwright-core";

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("PAGEERROR: " + (e.stack || String(e)).split("\n").slice(0, 2).join(" | ")));
await page.goto("http://127.0.0.1:3000/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
let last = "";
for (let i = 0; i < 24; i++) {
  await page.waitForTimeout(250);
  const s = await page.evaluate(() => ({
    h1: document.querySelector("#suite-main h1")?.textContent ?? "NO-H1",
    dlg: !!document.querySelector("dialog[open]"),
  }));
  const line = `${(i + 1) * 250}ms h1=${JSON.stringify(s.h1)} dlg=${s.dlg}`;
  if (line !== last) { console.log(line); last = line; }
}
await browser.close();
