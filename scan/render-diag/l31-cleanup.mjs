// L31 cleanup: delete the leftover L31-A test buyer (audit delete 422'd — body
// lacked `password`; correct body proven in l31a-order/l31-cancel). Email
// recovered via READ-ONLY sqlite query on the live DB copy (see log).
// Residue finding while doing this: NK-20261130-0192/0194/0196/0197/0198/0199
// do NOT exist in the DB at all — account delete cascade-deletes the buyer's
// orders (0 orphan orders). The Loop 30 "placed under deleted buyers" note
// is corrected: those orders are gone, not orphaned.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 31, lane: "l31-cleanup", leftoverCleanup: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
{
  const email = "l31a-buyer-1796076502120@nook.test";
  const pw = "L31a-Buyer-2026!";
  const login = await api("POST", "/auth/login", null, { email, password: pw });
  const tok = login.j.data?.token;
  out.leftoverCleanup.login = { status: login.status, hasToken: !!tok };
  if (tok) {
    const cart = await api("GET", "/cart", tok);
    out.leftoverCleanup.cartBefore = { status: cart.status, items: JSON.stringify(cart.j).slice(0, 120) };
    const del = await api("DELETE", "/auth/account", tok, { password: pw });
    const relogin = await api("POST", "/auth/login", null, { email, password: pw });
    out.leftoverCleanup.delete = { status: del.status, reloginStatus: relogin.status };
  }
}
fs.writeFileSync(OUT + "l31-cleanup.json", JSON.stringify(out, null, 2));
console.log("L31 cleanup:", JSON.stringify(out.leftoverCleanup));
