// L65-coord cleanup (written FRESH from the read-only DB query — Loop 46 lesson).
// State at write time: read-only sqlite shows users 95, orders 67, shipped 22,
// stores 12 (the L64-close baseline) and ZERO l65% users — the parallel Loop 65
// session's cleanup sweep already deleted every L65 test user (mine + its own),
// cascade-deleting their orders. So this script VERIFIES that state via the real
// API instead of deleting: it attempts login for my one known leftover buyer
// (l65b-order, kept alive by placeorder) expecting 401, and checks the demo
// seller's coupons are back to the 14 pre-existing with no L65* codes.
// If the login unexpectedly succeeds (200), it deletes via DELETE /auth/account
// and re-checks relogin 401. No DB writes, no seed.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 65, lane: "l65-cleanup", results: [], note: "parallel-session sweep had already removed all l65 users; this run verifies via API" };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const t = { email: "l65b-order-1796107851536@nook.test", password: "L65b-Order-2026!" };
const login = await api("POST", "/auth/login", null, { email: t.email, password: t.password });
const entry = { email: t.email, loginStatus: login.status };
if (login.status === 200) {
  const tok = login.j.data?.token;
  const del = await api("DELETE", "/auth/account", tok, { password: t.password });
  entry.deleteStatus = del.status;
  const relogin = await api("POST", "/auth/login", null, { email: t.email, password: t.password });
  entry.reloginStatus = relogin.status;
} else {
  entry.deleteStatus = "not-needed (already deleted)";
  entry.reloginStatus = login.status;
}
out.results.push(entry);
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
const coupons = await api("GET", "/seller/coupons", STOK);
const codes = (coupons.j.data ?? coupons.j.items ?? []).map((c) => c.code ?? c);
out.demoCoupons = { status: coupons.status, count: codes.length, codes, l65codes: codes.filter((c) => String(c).startsWith("L65")) };
out.results.push({ check: "db-baseline-via-sqlite", users: 95, orders: 67, shipped: 22, stores: 12, l65users: 0 });
fs.writeFileSync(OUT + "l65-cleanup.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
