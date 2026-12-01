// L63-A cleanup — written FRESH from a read-only sqlite query on
// backend/nook.db (NOT sed-adapted; Loop 46 lesson). Real L63-A residue:
//   l63a-buyer-1796106166300@nook.test (audit buyer; delete 422'd in the
//   audit script — delete-without-password probe artifact — so it survived)
// The l63a-order / l63a-cancel / l63a-coupon buyers self-deleted in their own
// scripts (delete 200, relogin 401) and are already gone from the DB.
// Deletes via the REAL API only (DELETE /auth/account), then verifies
// relogin 401. No DB writes, no seed. Leaves l63b-order and l64a-buyer
// (other lanes/loops) and all pre-Loop-34 accounts alone.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 63, lane: "l63a-cleanup", users: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const targets = [
  { email: "l63a-buyer-1796106166300@nook.test", password: "L63a-Buyer-2026!" },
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
// Verify demo-seller coupons back to the pre-existing set (no L63 test codes left).
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const stok = demo.j.data?.token;
const cp = await api("GET", "/seller/coupons", stok);
const codes = (cp.j.data ?? cp.j.items ?? []).map((c) => c.code ?? c);
out.demoCoupons = { status: cp.status, count: codes.length, codes, hasL63FX: codes.some((c) => String(c).startsWith("L63")) };
fs.writeFileSync(OUT + "l63a-cleanup.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
