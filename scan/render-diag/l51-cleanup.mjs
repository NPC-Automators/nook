// L51 cleanup (coordinator, fresh, written from scratch — NOT sed-adapted).
// Email from a fresh read-only sqlite query, 2026-12-01 ~09:20 Dhaka:
//   l51a-buyer-1796094158435@nook.test (A-audit buyer; audit delete 422'd —
//   body lacked password, same artifact as L50). Password per l51a-audit.mjs.
// No order attached (audit placeOrder 422'd on wrong address shape), so no
// cancel needed — just DELETE /auth/account with password, verify 401.
// Order/coupon/cancel buyers self-deleted (200/401) in their own scripts.
// L51FX500 coupon already deleted via UI confirm in l51b-follow (goneAfterConfirm
// true); demo seller coupons back to the 14 pre-existing, verified via API.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 51, lane: "l51-cleanup", cleaned: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const targets = [
  { email: "l51a-buyer-1796094158435@nook.test", password: "L51a-Buyer-2026!" },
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
fs.writeFileSync(OUT + "l51-cleanup.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
