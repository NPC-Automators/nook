// L50 cleanup (coordinator, fresh, written from scratch — NOT sed-adapted).
// Email from a fresh read-only sqlite query, 2026-12-01 ~09:05 Dhaka:
//   l50a-buyer-1796093258720@nook.test (A-audit buyer; audit delete 422'd —
//   body lacked password, same artifact as L49). Password per l50a-audit.mjs.
// No order attached (audit placeOrder 422'd on wrong address shape), so no
// cancel needed — just DELETE /auth/account with password, verify 401.
// Order/coupon/cancel buyers self-deleted (200/401) in their own scripts.
// L50FX947 coupon already deleted via UI confirm in l50b-follow (goneAfterConfirm
// true); demo seller coupons back to the 14 pre-existing, verified via API.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 50, lane: "l50-cleanup", cleaned: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const targets = [
  { email: "l50a-buyer-1796093258720@nook.test", password: "L50a-Buyer-2026!" },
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
fs.writeFileSync(OUT + "l50-cleanup.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
