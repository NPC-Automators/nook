// L46 cleanup (coordinator, corrected): the sed-adapted l46-cleanup.mjs carried
// L45-era emails (1796087599386/1796088195759) — those accounts do not exist as
// L46 users. The only L46 test user left in the DB (read-only sqlite query) is
// the coordinator's own A-audit buyer below. Delete via real API only.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 46, lane: "l46-cleanup2", leftoverCleanup: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const email = "l46a-buyer-1796089400683@nook.test";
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
fs.writeFileSync(OUT + "l46-cleanup2.json", JSON.stringify(out, null, 2));
console.log("L46 cleanup2:", JSON.stringify(out.leftoverCleanup));
