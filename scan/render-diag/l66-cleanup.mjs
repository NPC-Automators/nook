// L66 coordinator cleanup — FRESH targets from read-only sqlite query on
// ~/workspace/nook/backend/nook.db at 2026-12-01 ~07:20 UTC (Loop 66 lesson:
// never sed old timestamps). MY users only — the parallel duplicate session
// is STILL RUNNING (PID 47902, l66coord/l66c-audit.mjs); its residue
// l66b-order-1796109259080@nook.test (order NK-20261201-0110, shipped) is
// NOT touched here (Loop 65 lesson: never delete residue the duplicate
// still owns while it runs). Delete via real API only (DELETE /auth/account).
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 66, lane: "l66-cleanup", targets: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const TARGETS = [
  // B placeorder buyer, order NK-20261201-0106 shipped TRK-L66B-001 (kept alive for orders4/5)
  { email: "l66b-order-1796108857959@nook.test", password: "L66b-Order-2026!" },
  // B freshseller crashed run 1 (KYC fixture ENOENT), store l66b-store-mx4cz98q
  { email: "l66b-seller-1796109092234@nook.test", password: "L66b-Seller-2026!" },
  // B freshseller run 3 (passed), store l66b-store-mx4d1k3c
  { email: "l66b-seller-1796109199608@nook.test", password: "L66b-Seller-2026!" },
];
for (const t of TARGETS) {
  const login = await api("POST", "/auth/login", null, { email: t.email, password: t.password });
  const tok = login.j.data?.token;
  let del = null, relogin = null;
  if (tok) {
    del = await api("DELETE", "/auth/account", tok, { password: t.password });
    relogin = await api("POST", "/auth/login", null, { email: t.email, password: t.password });
  }
  out.targets.push({ email: t.email, login: login.status, delete: del?.status ?? null, relogin: relogin?.status ?? null });
  console.log(t.email, "login", login.status, "delete", del?.status ?? null, "relogin", relogin?.status ?? null);
}
fs.writeFileSync(OUT + "l66-cleanup.json", JSON.stringify(out, null, 2));
console.log("L66 cleanup done.");
