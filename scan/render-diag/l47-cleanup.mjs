// L47 cleanup (coordinator, fresh): delete the two L47 test buyers left behind.
// Emails from FRESH read-only sqlite query on the live DB (never sed-adapted):
//   l47a-buyer-1796090390914@nook.test (A-audit buyer; audit delete 422'd — body lacked password)
//   l47a-order-1796090647199@nook.test (order-flow buyer; cancel-by-number 404 artifact + delete 500 under parallel contention)
// Order NK-20261201-0030 (placed) is cancelled by UUID first, then the buyer is deleted.
// Real API only, no DB writes.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 47, lane: "l47-cleanup", leftoverCleanup: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
// order buyer: cancel its placed order by UUID first
{
  const email = "l47a-order-1796090647199@nook.test";
  const pw = "L47a-Order-2026!";
  const rec = {};
  const login = await api("POST", "/auth/login", null, { email, password: pw });
  const tok = login.j.data?.token;
  rec.login = { status: login.status, hasToken: !!tok };
  if (tok) {
    const cancel = await api("POST", "/orders/c9c331fc-d5bc-4680-9b4d-ad89b267e6b8/cancel", tok, {});
    rec.cancelByUuid = { status: cancel.status };
    const cart = await api("GET", "/cart", tok);
    rec.cartBefore = { status: cart.status, body: JSON.stringify(cart.j).slice(0, 120) };
    const del = await api("DELETE", "/auth/account", tok, { password: pw });
    const relogin = await api("POST", "/auth/login", null, { email, password: pw });
    rec.delete = { status: del.status, reloginStatus: relogin.status };
  }
  out.leftoverCleanup[email] = rec;
}
// audit buyer
{
  const email = "l47a-buyer-1796090390914@nook.test";
  const pw = "L47a-Buyer-2026!";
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
fs.writeFileSync(OUT + "l47-cleanup.json", JSON.stringify(out, null, 2));
console.log("L47 cleanup:", JSON.stringify(out.leftoverCleanup));
