// L48 cleanup (coordinator, fresh, written from scratch — NOT sed-adapted).
// Emails from a fresh read-only sqlite query, 2026-12-01 ~08:27 Dhaka:
//   l48a-buyer-1796091206325@nook.test (A-audit buyer; audit delete 422'd —
//   body lacked password, same artifact as L47). Password per l48a-audit.mjs.
// No order attached (audit placeOrder 422'd on wrong address shape), so no
// cancel needed — just DELETE /auth/account with password, verify 401.
// Order/coupon/cancel buyers self-deleted (200/401) in their own scripts.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 48, lane: "l48-cleanup", cleaned: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const targets = [
  { email: "l48a-buyer-1796091206325@nook.test", password: "L48a-Buyer-2026!" },
];
for (const t of targets) {
  const rec = { email: t.email };
  const login = await api("POST", "/auth/login", null, { email: t.email, password: t.password });
  rec.login = login.status;
  const tok = login.j.data?.token;
  if (tok) {
    const del = await api("DELETE", "/auth/account", tok, { password: t.password });
    const relogin = await api("POST", "/auth/login", null, { email: t.email, password: t.password });
    rec.delete = { status: del.status, reloginStatus: relogin.status };
  }
  out.cleaned.push(rec);
}
fs.writeFileSync(OUT + "l48-cleanup.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
