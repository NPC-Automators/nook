// Cancel F1 test orders (buyer API) + delete F1 probe products (demo seller).
import { chromium } from "playwright-core";
const BASE = "http://127.0.0.1:3000";
const j = async (r) => r.json().catch(() => ({}));
async function api(path, { token, method = "GET", body } = {}) {
  const r = await fetch(`${BASE}${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await j(r) };
}
// order ids from DB (read-only lookup done by hand): fetch via list orders per buyer.
for (const email of ["f1-buyer1-mx2gwjxo@nook.test", "f1-buyer1-mx2gwzlt@nook.test", "f1-buyer2-mx2gwzlt@nook.test"]) {
  const login = await api("/api/v1/auth/login", { method: "POST", body: { email, password: "VerifyPass9!x" } });
  const token = login.body?.data?.token;
  if (!token) { console.log("login fail", email); continue; }
  const list = await api("/api/v1/orders?limit=50", { token });
  const mine = (list.body?.data?.items ?? list.body?.data ?? []).filter((o) => (o.order_number ?? "").startsWith("NK-20261129-00"));
  for (const o of mine) {
    const id = o.id, num = o.order_number;
    if (o.status !== "placed") { console.log("skip", num, o.status); continue; }
    const c = await api(`/api/v1/orders/${id}/cancel`, { token, method: "POST", body: {} });
    console.log("cancel", num, "->", c.status, c.body?.data?.order?.status ?? JSON.stringify(c.body).slice(0, 120));
  }
}
// Delete probe products via demo-seller browser session.
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
await page.goto(`${BASE}/commerce.html?view=seller`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(2500);
await page.$('[data-do="seller-demo-login"]').then((b) => b?.click());
await page.waitForTimeout(4000);
const token = await page.evaluate(() => localStorage.getItem("nook-token"));
const ids = ["c0a1a592-fc96-4a9c-b2ae-f5d4b2b3e5e6","d5a9342a-a93a-4a72-805c-b170b7f792e4","1c0c16b7-0ae0-48ac-a489-a7e4a3cdbab6","b8311e1b-1b82-4d7a-a6ed-3910e11eb511","c4ef53da-2567-4cd3-965b-4b9367156b0f","7c3620a0-220a-498d-ab51-914cd30829b2","22e1f72b-60fb-4df4-b496-f8bff2d4f3da"];
for (const id of ids) {
  const r = await api(`/api/v1/seller/products/${id}`, { token, method: "DELETE" });
  console.log("delete product", id.slice(0, 8), "->", r.status);
}
await browser.close();
console.log("CLEANUP DONE");
