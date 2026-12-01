// L64 cleanup — FRESH targets from the read-only DB query (Loop 46 lesson:
// do NOT trust sed-adapted timestamps). Deletes via DELETE /auth/account only.
// Targets:
//   l64a-buyer-1796106251351@nook.test (A-audit buyer, pw L64a-Buyer-2026!)
//   l64b-order-1796106770073@nook.test (B placeorder, kept alive, pw L64b-Order-2026!)
//   l63b-order-1796106266332@nook.test (PARALLEL Loop 63 session residue, pw L63b-Order-2026!)
//   l63b-seller-1796106802251@nook.test (PARALLEL Loop 63 session residue, store l63b-store-mx4bm6a3, pw L63b-Seller-2026!)
import fs from "fs";
const API = "http://127.0.0.1:3001/api/v1";
const targets = [
  { email: "l64a-buyer-1796106251351@nook.test", password: "L64a-Buyer-2026!" },
  { email: "l64b-order-1796106770073@nook.test", password: "L64b-Order-2026!" },
  { email: "l63b-order-1796106266332@nook.test", password: "L63b-Order-2026!" },
  { email: "l63b-seller-1796106802251@nook.test", password: "L63b-Seller-2026!" },
];
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const out = { loop: 64, lane: "l64-cleanup", results: [] };
for (const t of targets) {
  const login = await api("POST", "/auth/login", null, { email: t.email, password: t.password });
  const tok = login.j.data?.token;
  let del = { status: null };
  let relogin = { status: null };
  if (tok) {
    del = await api("DELETE", "/auth/account", tok, { password: t.password });
    relogin = await api("POST", "/auth/login", null, { email: t.email, password: t.password });
  }
  out.results.push({ email: t.email, login: login.status, delete: del.status, relogin: relogin.status });
}
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l64-cleanup.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
