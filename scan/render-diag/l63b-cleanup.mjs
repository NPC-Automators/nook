// L63 cleanup verification — written FRESH from a read-only sqlite query on
// backend/nook.db (NOT sed-adapted). The fresh query found ZERO l63b residue:
// no users LIKE 'l63b%', no stores LIKE 'l63b%', no products, no coupons.
// Cause (verified): the PARALLEL Loop 64 session's l64-cleanup.mjs (06:37 UTC)
// explicitly listed both L63 accounts as "PARALLEL Loop 63 session residue"
// and deleted them via the real API while L63 was still running — the L63
// buyer (order NK-20261201-0085, cascade-deleted with the account) and the
// fresh seller (store l63b-store-mx4bm6a3, cascade-deleted). This script
// verifies via the REAL API that both accounts are gone (login 401) and that
// the demo seller's coupons are back to the 14 pre-existing. No DB writes.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 63, lane: "l63b-cleanup", users: [], note: "L63 accounts already deleted by parallel L64 cleanup (l64-cleanup.mjs 06:37 UTC); verifying via API." };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
// Accounts recorded in l63b-placeorder.json / l63b-freshseller.json; fresh
// sqlite query confirmed neither exists in the DB anymore.
const targets = [
  { email: "l63b-order-1796106266332@nook.test", password: "L63b-Order-2026!" },
  { email: "l63b-seller-1796106802251@nook.test", password: "L63b-Seller-2026!" },
];
for (const t of targets) {
  const login = await api("POST", "/auth/login", null, { email: t.email, password: t.password });
  out.users.push({ email: t.email, loginStatus: login.status, deletedConfirmed: login.status === 401 });
}
// Verify demo-seller coupons back to the 14 pre-existing via API.
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const stok = demo.j.data?.token;
const cp = await api("GET", "/seller/coupons", stok);
const codes = (cp.j.data ?? cp.j.items ?? []).map((c) => c.code ?? c);
out.demoCoupons = { status: cp.status, count: codes.length, hasL63: codes.some((c) => String(c).startsWith("L63")) };
fs.writeFileSync(OUT + "l63b-cleanup.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
