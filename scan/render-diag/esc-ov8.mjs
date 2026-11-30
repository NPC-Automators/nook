import { chromium } from "playwright-core";
const B = "http://127.0.0.1:3000"; const API = "http://127.0.0.1:3001";
const r = await fetch(`${API}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" }) });
const tok = (await r.json()).data.token;
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
await ctx.addInitScript((t) => { localStorage.setItem("nook-token", t); }, tok);
const page = await ctx.newPage();
await page.goto(`${B}/commerce.html?view=seller&tab=returns&sub=disputes`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4500);
const res = await page.evaluate(() => {
  const wrap = document.querySelector(".seller-content .table-wrap");
  const table = wrap?.querySelector("table");
  const sec = wrap?.closest("section");
  const cs = wrap ? getComputedStyle(wrap) : null;
  const cells = table ? [...table.querySelectorAll("tbody tr:first-child td")].map((td) => Math.round(td.getBoundingClientRect().width)) : [];
  return {
    wrapW: wrap ? Math.round(wrap.getBoundingClientRect().width) : null, wrapSW: wrap?.scrollWidth,
    wrapOverflowX: cs?.overflowX, wrapDisplay: cs?.display,
    tableW: table ? Math.round(table.getBoundingClientRect().width) : null, tableSW: table?.scrollWidth,
    secW: sec ? Math.round(sec.getBoundingClientRect().width) : null,
    cells, sectionMinWidth: sec ? getComputedStyle(sec).minWidth : null,
    contentMinWidth: getComputedStyle(document.querySelector(".seller-content")).minWidth,
  };
});
console.log(JSON.stringify(res, null, 1));
await browser.close();
