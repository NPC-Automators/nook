// L46 cleanup: delete BOTH leftover L46-A test buyers (audit delete 422'd — body
// lacked `password`; correct body proven in l46a-order/l46-cancel). Emails
// recovered via READ-ONLY sqlite query on the live DB (no DB writes):
//   l46a-buyer-1796087599386@nook.test (pre-existing 07:15 run's audit buyer)
//   l46a-buyer-1796088195759@nook.test (this worker's own audit buyer)
// l46b-seller-1796088429813@nook.test is lane B's — NOT touched.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 46, lane: "l46-cleanup", leftoverCleanup: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
for (const email of ["l46a-buyer-1796087599386@nook.test", "l46a-buyer-1796088195759@nook.test"]) {
  const pw = "L46a-Buyer-2026!";
  const rec = {};
  const login = await api("POST", "/auth/login", null, { email, password: pw });
  const tok = login.j.data?.token;
  rec.login = { status: login.status, hasToken: !!tok };
  if (tok) {
    const cart = await api("GET", "/cart", tok);
    rec.cartBefore = { status: cart.status, body: JSON.stringify(cart.j).slice(0, 120) };
    const del = await api("DELETE", "/auth/account", tok, { password: pw });
    const relogin = await api("POST", "/auth/login", null, { email, password: pw });
    rec.delete = { status: del.status, reloginStatus: relogin.status };
  }
  out.leftoverCleanup[email] = rec;
}
fs.writeFileSync(OUT + "l46-cleanup.json", JSON.stringify(out, null, 2));
console.log("L46 cleanup:", JSON.stringify(out.leftoverCleanup));
