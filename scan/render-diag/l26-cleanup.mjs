// L26 cleanup: delete L26-A / L26-C test buyers (their DELETE calls used the
// wrong {} body — the endpoint needs {password}). Read-only DB lookup for
// emails (live DB is backend/nook.db), delete via the real API, verify 401.
import fs from "fs";
import { execSync } from "child_process";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 26, lane: "cleanup", buyers: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
execSync("sed -i 's|/home/hatch/workspace/nook/nook.db|/home/hatch/workspace/nook/backend/nook.db|' /tmp/l26-find-buyers.py");
const rows = execSync("python3 /tmp/l26-find-buyers.py").toString().trim().split("\n").filter(Boolean);
out.found = rows;
for (const em of rows) {
  const pw = em.startsWith("l26a-") ? "L26a-Buyer-2026!" : em.startsWith("l26c-") ? "L26c-Buyer-2026!" : em.startsWith("l26f2-") ? "L26f2-Buyer-2026!" : em.startsWith("l26f3-") ? "L26f3-Buyer-2026!" : null;
  if (!pw) { out.buyers[em] = "unknown password pattern"; continue; }
  const login = await api("POST", "/auth/login", null, { email: em, password: pw });
  const t = login.j.data?.token;
  if (!t) { out.buyers[em] = { login: login.status }; continue; }
  const del = await api("DELETE", "/auth/account", t, { password: pw });
  const relogin = await api("POST", "/auth/login", null, { email: em, password: pw });
  out.buyers[em] = { deleteStatus: del.status, deleteBody: JSON.stringify(del.j).slice(0, 160), reloginStatus: relogin.status };
}
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l26-cleanup.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
