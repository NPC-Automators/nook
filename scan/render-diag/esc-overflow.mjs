// Overflow hunt: buyer disputes @390 — which element sticks out, and when?
import { chromium } from "playwright-core";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
async function login(email, pw) {
  const r = await fetch(`${API}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: pw }) });
  return (await r.json()).data.token;
}
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
await ctx.addInitScript((t) => { localStorage.setItem("nook-token", t); }, await login("esc-test-buyer@nook.demo", "EscTest-2026!"));
const page = await ctx.newPage();
await page.goto(`${B}/commerce.html?view=orders&tab=disputes`, { waitUntil: "domcontentloaded" });
for (const wait of [1000, 3000, 5000]) {
  await page.waitForTimeout(wait === 1000 ? 1000 : 2000);
  const res = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const wide = [];
    const walk = (el, depth) => {
      const r = el.getBoundingClientRect();
      if (r.width > vw + 1 || r.right > vw + 1) {
        const sel = el.tagName.toLowerCase() + "." + String(el.className?.toString() ?? "").split(" ").slice(0, 2).join(".");
        wide.push({ sel, w: Math.round(r.width), right: Math.round(r.right), left: Math.round(r.left), text: (el.innerText ?? "").slice(0, 40).replace(/\n/g, " ") });
      }
      if (depth < 6) [...el.children].forEach((c) => walk(c, depth + 1));
    };
    walk(document.body, 0);
    return { vw, docScroll: document.documentElement.scrollWidth, wide: wide.slice(0, 12) };
  });
  console.log(`t=${wait}ms docScroll=${res.docScroll}`, JSON.stringify(res.wide, null, 1));
}
await browser.close();
