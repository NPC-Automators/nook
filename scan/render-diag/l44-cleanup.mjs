// L44 cleanup: delete the leftover L44-A test buyer (audit delete 422'd — body
// lacked `password`; correct body proven in l44a-order/l44-cancel). Email
// recovered via READ-ONLY sqlite query on the live DB (no DB writes).
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 44, lane: "l44-cleanup", leftoverCleanup: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
{
  const email = "l44a-buyer-1796086743840@nook.test"; // from fresh read-only sqlite query (NOT sed — sed carried L43's timestamp)
  const pw = "L44a-Buyer-2026!";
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
fs.writeFileSync(OUT + "l44-cleanup.json", JSON.stringify(out, null, 2));
console.log("L44 cleanup:", JSON.stringify(out.leftoverCleanup));
