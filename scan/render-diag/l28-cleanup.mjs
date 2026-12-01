// L28 cleanup: delete the L28-A test buyer (its DELETE used wrong {} body —
// endpoint needs {password}). Email recovered via read-only sqlite lookup
// (backend/nook.db, SELECT only). Delete via the real API, verify 401.
import fs from "fs";
const API = "http://127.0.0.1:3001/api/v1";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const out = { loop: 28, lane: "cleanup", buyers: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const em = "l28a-buyer-1796074124792@nook.test";
const pw = "L27a-Buyer-2026!";
const login = await api("POST", "/auth/login", null, { email: em, password: pw });
const t = login.j.data?.token;
if (!t) { out.buyers[em] = { login: login.status }; }
else {
  const cart = await api("GET", "/cart", t);
  const del = await api("DELETE", "/auth/account", t, { password: pw });
  const relogin = await api("POST", "/auth/login", null, { email: em, password: pw });
  out.buyers[em] = { cartItemsBefore: JSON.stringify(cart.j).slice(0, 120), deleteStatus: del.status, reloginStatus: relogin.status };
}
fs.writeFileSync(OUT + "l28-cleanup.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
