// l20w3-live.mjs — one live-URL Playwright reachability attempt (no retry).
import fs from "fs";
import { launch } from "./f100-l1-w4-lib.mjs";
const url = fs.readFileSync("/home/hatch/workspace/nook/.live-url", "utf8").trim();
const out = { url, playwright: null };
const t0 = Date.now();
let browser = null;
try {
  browser = await launch();
  const page = await browser.newPage();
  await page.goto(url + "/", { waitUntil: "commit", timeout: 15000 });
  out.playwright = { ok: true, title: await page.title(), ms: Date.now() - t0 };
} catch (e) {
  out.playwright = { ok: false, error: String(e.message || e).slice(0, 200), ms: Date.now() - t0 };
} finally { if (browser) await browser.close(); }
fs.writeFileSync("l20w3-live.json", JSON.stringify(out, null, 1));
console.log(JSON.stringify(out));
