// L66 cleanup — written FRESH from the read-only DB query (Loop 46 lesson).
// State at write time (2026-12-01 ~07:2x UTC, read-only sqlite on
// ~/workspace/nook/backend/nook.db): users 96, orders 68, shipped 23, stores 12.
// Exactly ONE L66 user survives: l66b-order-1796109259080@nook.test (placeorder
// buyer, kept alive; password L66b-Order-2026! from l66b-placeorder.json).
// Its order NK-20261201-0110 (shipped, TRK-L66B-001) cascade-deletes with it.
// All other L66 buyers self-deleted in their own scripts (200/401); all other
// L66 orders cascade-deleted with them. Demo-seller coupons already back to the
// 14 pre-existing (0 L66 codes in product_coupons, verified via sqlite).
// NOTE: the sed-copied draft of this file (from l65coord) wrongly claimed a
// parallel Loop 66 session had swept the users — that was a sed artifact of the
// L65 text (its parallel session); the DB shows only MY buyer exists. No
// parallel-session residue observed this loop. Real API only. No DB writes.
import fs from "fs";
const API = "http://127.0.0.1:3001/api/v1";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/l66coord/";
const out = { loop: 66, lane: "l66-cleanup", steps: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const EMAIL = "l66b-order-1796109259080@nook.test";
const PASS = "L66b-Order-2026!";
const login = await api("POST", "/auth/login", null, { email: EMAIL, password: PASS });
out.steps.push({ step: "login", email: EMAIL, status: login.status });
const tok = login.j.data?.token ?? login.j.token ?? null;
if (tok) {
  const del = await api("DELETE", "/auth/account", tok, { password: PASS });
  out.steps.push({ step: "deleteAccount", status: del.status });
  const relogin = await api("POST", "/auth/login", null, { email: EMAIL, password: PASS });
  out.steps.push({ step: "reloginExpect401", status: relogin.status });
} else {
  out.steps.push({ step: "noToken", note: "login failed — buyer already gone; verify counts below" });
}
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
const coupons = await api("GET", "/seller/coupons", STOK);
const codes = (coupons.j.data ?? coupons.j.items ?? []).map((c) => c.code ?? c);
out.steps.push({ step: "demoCoupons", status: coupons.status, count: codes.length, l66codes: codes.filter((c) => String(c).startsWith("L66")) });
fs.writeFileSync(OUT + "l66-cleanup.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
