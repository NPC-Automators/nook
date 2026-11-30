// L14 fix verification (API half 2): product-image cleanup on account
// delete. Fresh seller -> KYC doc -> admin approves KYC -> product +
// image upload -> delete account -> image file + KYC dir must be gone.
import { writeFileSync, existsSync } from "node:fs";
const API = "http://127.0.0.1:3001";
const UP = "/home/hatch/workspace/nook/backend/uploads";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/l14fix-api2-verify.json";
const RUN = Date.now().toString(36);
const PW = "L14fix-Test-2026!";
const SELLER = `l14fix-seller2-${RUN}@nook.test`;
const ADMIN = "admin@nook.demo";
const ADMIN_PW = "Demo-Admin-2026!";
const log = [];
const step = (n, d) => { log.push({ n, ...d }); console.log("##", n, JSON.stringify(d).slice(0, 700)); };
const api = async (path, method = "GET", body, token, form) => {
  const r = await fetch(`${API}${path}`, { method, headers: { ...(form ? {} : { "Content-Type": "application/json" }), ...(token ? { Authorization: "Bearer " + token } : {}) }, body: form ?? (body ? JSON.stringify(body) : undefined) });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
  return { status: r.status, json: j, text: t.slice(0, 300) };
};
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const admin = await api("/api/v1/auth/login", "POST", { email: ADMIN, password: ADMIN_PW });
const adminTok = admin.json?.data?.token ?? null;
step("admin-login", { status: admin.status, ok: !!adminTok });
let sellerTok = null, storeId = null, imgUrl = null, prodId = null;
{
  const r = await api("/api/v1/seller/register", "POST", { account: { name: "L14 Fix Seller2", email: SELLER, password: PW, phone: "01712345678" }, store_type: "marketplace", agreement_accepted: true, store: { name: `L14 Fix Store2 ${RUN}`, slug: `l14fix-store2-${RUN}`, description: "L14 fix verification store 2" }, payout: { method: "bKash", account: "01712345678" } }, null);
  sellerTok = r.json?.data?.token ?? null;
  step("seller-register", { status: r.status, ok: !!sellerTok });
  const s = await api("/api/v1/seller/store", "GET", null, sellerTok);
  storeId = s.json?.data?.id ?? null;
  step("seller-store", { status: s.status, storeId });
  // Approval requires the FULL set (all five kinds — the Loop 3 P2
  // zero-document-approval fix). verification_video gets a minimal
  // MP4 header (magic bytes ftyp) — accepted as a video by the
  // magic-byte check.
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(16)]);
  for (const [kind, blob, name] of [
    ["nid_front", new Blob([png], { type: "image/png" }), "nid-front.png"],
    ["nid_back", new Blob([png], { type: "image/png" }), "nid-back.png"],
    ["owner_photo", new Blob([png], { type: "image/png" }), "owner.png"],
    ["trade_license", new Blob([png], { type: "image/png" }), "license.png"],
    ["verification_video", new Blob([mp4], { type: "video/mp4" }), "verify.mp4"],
  ]) {
    const form = new FormData();
    form.append("kind", kind);
    form.append("file", blob, name);
    const k = await api("/api/v1/seller/kyc/documents", "POST", null, sellerTok, form);
    step(`kyc-upload-${kind}`, { status: k.status });
  }
  const rev = await api(`/api/v1/seller/admin/kyc/${encodeURIComponent(storeId)}/review`, "POST", { decision: "approve" }, adminTok);
  step("kyc-approve", { status: rev.status, kycStatus: rev.json?.data?.status });
  const depts = await api("/api/v1/departments", "GET");
  const deptId = depts.json?.data?.[0]?.id ?? "footwear";
  const pr = await api("/api/v1/seller/products", "POST", { category: deptId, name: `L14 Fix Product2 ${RUN}`, description: "Verification product 2.", price: 500, stock: 5, brand: "L14Fix", images: [], status: "active" }, sellerTok);
  prodId = pr.json?.data?.id ?? null;
  step("product-create", { status: pr.status, id: prodId });
  if (prodId) {
    const f2 = new FormData();
    f2.append("image", new Blob([png], { type: "image/png" }), "prod.png");
    const up = await api(`/api/v1/seller/products/${encodeURIComponent(prodId)}/images`, "POST", null, sellerTok, f2);
    imgUrl = up.json?.data?.url ?? null;
    step("product-image-upload", { status: up.status, url: imgUrl });
    if (imgUrl) step("product-image-on-disk", { exists: existsSync(`${UP}/${imgUrl.replace("/uploads/", "")}`) });
  }
  step("kyc-dir-before-delete", { exists: existsSync(`${UP}/kyc/${storeId}`) });
  const del = await api("/api/v1/auth/account", "DELETE", { password: PW }, sellerTok);
  step("seller-account-delete", { status: del.status, deleted: del.json?.data?.deleted });
  step("kyc-dir-after-delete", { exists: existsSync(`${UP}/kyc/${storeId}`) });
  if (imgUrl) {
    step("product-image-after-delete", { exists: existsSync(`${UP}/${imgUrl.replace("/uploads/", "")}`) });
    const g = await fetch(`${API}${imgUrl}`);
    step("product-image-http-after-delete", { status: g.status });
  }
  const loginAgain = await api("/api/v1/auth/login", "POST", { email: SELLER, password: PW });
  step("seller-login-after-delete", { status: loginAgain.status });
}
writeFileSync(OUT, JSON.stringify({ log }, null, 2));
console.log("WROTE", OUT);
