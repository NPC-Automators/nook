// L65-B lane cleanup — MY targets only, from the fresh read-only DB query
// (Loop 46 lesson: never sed old timestamps).
//   l65b-order-1796107467454@nook.test (placeorder buyer, order NK-20261201-0093, pw L65b-Order-2026!)
//   l65b-seller-1796108012607@nook.test (freshseller, store l65b-store-mx4cc473, pw L65b-Seller-2026!)
// NOT deleted: l65b-order-1796107851536@nook.test (order NK-20261201-0100) —
// created by a SECOND concurrent runner of these same L65-B scripts, not by
// this session; deleting it would cascade-delete that runner's shipped order.
// Deletes via DELETE /auth/account only, then verifies relogin 401.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 65, lane: "l65b-cleanup", results: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const targets = [
  { email: "l65b-order-1796107467454@nook.test", password: "L65b-Order-2026!" },
  { email: "l65b-seller-1796108012607@nook.test", password: "L65b-Seller-2026!" },
];
for (const t of targets) {
  const login = await api("POST", "/auth/login", null, { email: t.email, password: t.password });
  const tok = login.j.data?.token;
  let del = { status: null, j: null };
  let relogin = { status: null };
  if (tok) {
    del = await api("DELETE", "/auth/account", tok, { password: t.password });
    relogin = await api("POST", "/auth/login", null, { email: t.email, password: t.password });
  }
  out.results.push({ email: t.email, login: login.status, delete: del.status, deleteBody: JSON.stringify(del.j).slice(0, 160), relogin: relogin.status });
}
fs.writeFileSync(OUT + "l65b-cleanup.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
