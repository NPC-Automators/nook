// L57 cleanup — written fresh from a read-only sqlite query on
// ~/workspace/nook/backend/nook.db (NOT ~/workspace/nook/nook.db, which has
// no users table). Deletes the one remaining L57 test buyer via the real API
// only (login + DELETE /auth/account); no direct DB writes, no seeds.
import fs from "fs";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 57, lane: "cleanup", deleted: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
// Email from the fresh read-only query (l57a-buyer-1796099681568@nook.test);
// password from the l57a-audit.mjs register call that created it.
const email = "l57a-buyer-1796099681568@nook.test";
const login = await api("POST", "/auth/login", null, { email, password: "L57a-Buyer-2026!" });
out.login = login.status;
const tok = login.j.data?.token;
if (tok) {
  const del = await api("DELETE", "/auth/account", tok, { password: "L57a-Buyer-2026!" });
  out.deleteStatus = del.status;
  const relogin = await api("POST", "/auth/login", null, { email, password: "L57a-Buyer-2026!" });
  out.reloginStatus = relogin.status;
  out.deleted.push(email);
}
// Demo-seller coupons back to the 14 pre-existing?
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const stok = demo.j.data?.token;
const coupons = await api("GET", "/seller/coupons", stok);
const list = coupons.j.data ?? coupons.j.items ?? [];
out.demoCoupons = { status: coupons.status, count: Array.isArray(list) ? list.length : null, codes: Array.isArray(list) ? list.map((c) => c.code) : null };
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l57-cleanup.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
