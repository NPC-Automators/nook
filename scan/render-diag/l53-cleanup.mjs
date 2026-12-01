// L53 cleanup (coordinator, fresh, written from scratch — NOT sed-adapted).
// Email from a fresh read-only sqlite query on backend/nook.db, 2026-12-01 ~09:45 Dhaka:
//   l53a-buyer-1796095955906@nook.test (A-audit buyer; audit delete 422'd —
//   body lacked password, same artifact as L52). Password per l53a-audit.mjs.
// No order attached (audit placeOrder 422'd on wrong address shape), so no
// cancel needed — just DELETE /auth/account with password, verify 401.
// Order/coupon/cancel buyers self-deleted (200/401) in their own scripts.
// L53FX879 coupon already deleted via UI confirm in l53b-follow (goneAfterConfirm
// true); demo seller coupons verified via API below.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 53, lane: "l53-cleanup", cleaned: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const targets = [
  { email: "l53a-buyer-1796095955906@nook.test", password: "L53a-Buyer-2026!" },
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
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const stok = demo.j.data?.token;
const coupons = await api("GET", "/seller/coupons?per_page=100", stok);
const codes = (coupons.j.items ?? coupons.j.data ?? []).map((c) => c.code ?? c);
out.demoSellerCoupons = { status: coupons.status, total: codes.length, l53Codes: codes.filter((c) => String(c).includes("L53")), codes };
fs.writeFileSync(OUT + "l53-cleanup.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
