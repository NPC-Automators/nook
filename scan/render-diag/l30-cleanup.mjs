// L30 cleanup: delete the leftover L30-A test buyer (audit delete 422'd — body
// lacked {password}; email recovered via READ-ONLY sqlite lookup, deletion via
// the real API, verify 401). No source edits, no push.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 30, lane: "l30-cleanup", leftoverCleanup: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
{
  const email = "l30a-buyer-1796075613037@nook.test";
  const pw = "L30a-Buyer-2026!";
  const login = await api("POST", "/auth/login", null, { email, password: pw });
  const tok = login.j.data?.token;
  const cartBefore = tok ? await api("GET", "/cart", tok) : null;
  const del = tok ? await api("DELETE", "/auth/account", tok, { password: pw }) : { status: null };
  const relogin = await api("POST", "/auth/login", null, { email, password: pw });
  out.leftoverCleanup = { email, loginStatus: login.status, cartItemsBefore: JSON.stringify(cartBefore?.j ?? {}).slice(0, 120), deleteStatus: del.status, reloginStatus: relogin.status };
  // verify no other l30a test buyers remain (read-only check via login attempts is enough: list is known)
  const check = await api("POST", "/auth/login", null, { email: "l30a-follow-1@nook.test", password: "x" });
  out.leftoverCleanup.extraCheck = { status: check.status };
}
fs.writeFileSync(OUT + "l30-cleanup.json", JSON.stringify(out, null, 2));
console.log("L30 cleanup:", JSON.stringify(out.leftoverCleanup));
