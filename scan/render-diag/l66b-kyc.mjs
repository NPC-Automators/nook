// L66-B: 3 demo sellers login 200 with correct KYC states.
// demo-store approved, demo-direct-store pending, demo-business-store rejected.
// Real API only, read-only. No source edits, no push.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 66, lane: "l66b-kyc", sellers: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const cases = [
  { email: "demo-seller@nook.demo", store: "demo-store", expect: "approved" },
  { email: "demo-direct-seller@nook.demo", store: "demo-direct-store", expect: "pending" },
  { email: "demo-business-seller@nook.demo", store: "demo-business-store", expect: "rejected" },
];
for (const c of cases) {
  const login = await api("POST", "/auth/login", null, { email: c.email, password: "Demo-Seller-2026!" });
  const tok = login.j.data?.token ?? null;
  let kyc = null, me = null;
  if (tok) {
    const k = await api("GET", "/seller/kyc", tok);
    kyc = { status: k.status, kycStatus: k.j.data?.status ?? null, docs: (k.j.data?.documents ?? []).length, rejectionReason: k.j.data?.rejection_reason ?? null };
    const m = await api("GET", "/seller/me", tok);
    me = { status: m.status, storeId: m.j.data?.id ?? null, name: m.j.data?.name ?? null };
  }
  out.sellers.push({ ...c, login: login.status, kyc, me, match: kyc?.kycStatus === c.expect && me?.storeId === c.store });
}
fs.writeFileSync(OUT + "l66b-kyc.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
