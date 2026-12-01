// L65-A cleanup — target from FRESH read-only DB query (Loop 46 lesson):
//   l65a-buyer-1796107647079@nook.test (audit buyer left alive by a concurrent
//   unpatched duplicate run of l65a-audit.mjs: addr 422 -> no order -> delete 422).
// Deletes via DELETE /auth/account only. Real API, no DB writes.
import fs from "fs";
const API = "http://127.0.0.1:3001/api/v1";
const targets = [
  { email: "l65a-buyer-1796107647079@nook.test", password: "L65a-Buyer-2026!" },
];
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const out = { loop: 65, lane: "l65a-cleanup", results: [] };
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
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l65a-cleanup.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
