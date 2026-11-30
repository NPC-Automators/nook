// L27 cleanup: delete the concurrent worker's orphaned l27a-buyer account.
// Email recovered via a READ-ONLY sqlite query (no DB writes, no seeding);
// the deletion itself goes through the real API only.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 27, lane: "cleanup", accounts: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const targets = [
  { email: "l27a-buyer-1796073598428@nook.test", password: "L27a-Buyer-2026!", note: "concurrent worker L27-A buyer (register 21:19:59 UTC, delete 422 without password, cart held 1 item)" },
];
for (const t of targets) {
  const login = await api("POST", "/auth/login", null, { email: t.email, password: t.password });
  const tok = login.j.data?.token;
  const entry = { email: t.email, note: t.note, loginStatus: login.status, hasToken: !!tok };
  if (tok) {
    const cart = await api("GET", "/cart", tok);
    entry.cartLines = (cart.j.data?.items ?? cart.j.items ?? []).length;
    const del = await api("DELETE", "/auth/account", tok, { password: t.password });
    const relogin = await api("POST", "/auth/login", null, { email: t.email, password: t.password });
    entry.deleteStatus = del.status; entry.reloginStatus = relogin.status;
  }
  out.accounts.push(entry);
}
fs.writeFileSync(OUT + "l27-cleanup.json", JSON.stringify(out, null, 2));
console.log("L27-CLEANUP done.", JSON.stringify(out.accounts));
