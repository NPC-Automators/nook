// L59 cleanup — written FRESH from a read-only sqlite query on
// backend/nook.db (NOT sed-adapted; Loop 46 lesson). The sed-adapted draft
// carried the stale L58 timestamp email (l59a-buyer-1796100674178) —
// discarded. Real L59 residue users, from the fresh query:
//   l59a-buyer-1796101602476@nook.test (corrupted first A run)
//   l59a-buyer-1796101931855@nook.test (clean A re-run)
//   l59b-order-1796102256374@nook.test (B placeorder, kept alive for orders4)
// Deletes via the REAL API only (DELETE /auth/account — NOT /auth/me,
// which 405s), then verifies relogin 401. No DB writes, no seed.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 59, lane: "l59-cleanup", users: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const targets = [
  { email: "l59a-buyer-1796101602476@nook.test", password: "L59a-Buyer-2026!" },
  { email: "l59a-buyer-1796101931855@nook.test", password: "L59a-Buyer-2026!" },
  { email: "l59b-order-1796102256374@nook.test", password: "L59b-Order-2026!" },
];
for (const t of targets) {
  const login = await api("POST", "/auth/login", null, { email: t.email, password: t.password });
  const tok = login.j.data?.token;
  let del = null, relogin = null;
  if (tok) {
    del = await api("DELETE", "/auth/account", tok, { password: t.password });
    relogin = await api("POST", "/auth/login", null, { email: t.email, password: t.password });
  }
  out.users.push({ email: t.email, loginStatus: login.status, deleteStatus: del?.status ?? null, reloginStatus: relogin?.status ?? null });
}
// Verify demo-seller coupons back to the 14 pre-existing via API.
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const stok = demo.j.data?.token;
const cp = await api("GET", "/seller/coupons", stok);
const codes = (cp.j.data ?? cp.j.items ?? []).map((c) => c.code ?? c);
out.demoCoupons = { status: cp.status, count: codes.length, hasL59FX: codes.some((c) => String(c).startsWith("L59")) };
fs.writeFileSync(OUT + "l59-cleanup.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
