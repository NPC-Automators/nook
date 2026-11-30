// L14 fix verification (API half): affiliate /me 200 contract, address
// round-trip (smoke 5a fields), account-delete file cleanup (KYC +
// product images), and setup for the render half (buyer + Demo Store
// order + open dispute for the seller modal test).
import { writeFileSync, existsSync } from "node:fs";
const API = "http://127.0.0.1:3001";
const UP = "/home/hatch/workspace/nook/backend/uploads";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/l14fix-api-verify.json";
const RUN = Date.now().toString(36);
const PW = "L14fix-Test-2026!";
const BUYER = `l14fix-buyer-${RUN}@nook.test`;
const SELLER = `l14fix-seller-${RUN}@nook.test`;
const DEMO_PROD = "a43c3661-289f-4ed8-ae45-665f887f0c3e"; // Navy Thermal, Demo Store (L14-A)
const log = [];
const step = (n, d) => { log.push({ n, ...d }); console.log("##", n, JSON.stringify(d).slice(0, 700)); };
const api = async (path, method = "GET", body, token, form) => {
  const r = await fetch(`${API}${path}`, { method, headers: { ...(form ? {} : { "Content-Type": "application/json" }), ...(token ? { Authorization: "Bearer " + token } : {}) }, body: form ?? (body ? JSON.stringify(body) : undefined) });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
  return { status: r.status, json: j, text: t.slice(0, 300) };
};
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

// ---- buyer + affiliate /me contract ----
let buyerTok = null;
{
  const r = await api("/api/v1/auth/register", "POST", { email: BUYER, password: PW, name: "L14 Fix Buyer", phone: "01712345678" });
  buyerTok = r.json?.data?.token ?? null;
  step("buyer-register", { status: r.status, ok: !!buyerTok });
}
{
  const r = await api("/api/v1/affiliate/me", "GET", null, buyerTok);
  step("affiliate-me-nonenrolled", { status: r.status, already: r.json?.data?.already_signed_up, hasRecordFields: r.json?.data?.id !== undefined || r.json?.data?.code !== undefined, body: r.status !== 200 ? r.text : undefined });
}
let affCode = null;
{
  const r = await api("/api/v1/affiliate/signup", "POST", { name: "L14 Fix Buyer", email: BUYER, channel: "Influencer" }, buyerTok);
  affCode = r.json?.data?.code ?? null;
  step("affiliate-signup", { status: r.status, code: affCode, already: r.json?.data?.already_signed_up });
  const m = await api("/api/v1/affiliate/me", "GET", null, buyerTok);
  step("affiliate-me-enrolled", { status: m.status, already: m.json?.data?.already_signed_up, code: m.json?.data?.code, codeMatches: m.json?.data?.code === affCode, statusField: m.json?.data?.status });
}
// ---- address round-trip (smoke 5a) ----
let addressId = null;
{
  const r = await api("/api/v1/addresses", "POST", { label: "Home", recipient: "L14 Fix Buyer", phone: "01712345678", address_line: "1 Fix Street", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1212", is_default: true }, buyerTok);
  const d = r.json?.data;
  addressId = d?.id ?? null;
  step("address-create", { status: r.status, id: addressId, country: d?.country, state: d?.state, postal: d?.postal_code, roundTrip: d?.country === "Bangladesh" && d?.state === "Dhaka" && d?.postal_code === "1212" });
}
// ---- Demo Store order + dispute (for render half) ----
let orderId = null, orderNumber = null, disputeId = null;
{
  const c = await api("/api/v1/cart", "POST", { product_id: DEMO_PROD, qty: 1 }, buyerTok);
  step("cart-add-demo-product", { status: c.status });
  const p = await api("/api/v1/checkout/preview", "POST", { address_id: addressId, city: "Dhaka", shipping_method: "standard" }, buyerTok);
  step("checkout-preview", { status: p.status, placeable: p.json?.data?.placeable, total: p.json?.data?.total });
  const co = await api("/api/v1/checkout", "POST", { address_id: addressId, phone: "01712345678", shipping_method: "standard", payment_method: "cod" }, buyerTok);
  const orders = co.json?.data?.orders ?? [];
  orderId = orders[0]?.id ?? null; orderNumber = orders[0]?.order_number ?? null;
  step("checkout", { status: co.status, orders: orders.length, number: orderNumber, store: orders[0]?.store_id ?? orders[0]?.store_name ?? null });
  if (orderId) {
    const d = await api("/api/v1/disputes", "POST", { order_id: orderId, type: "not_received", reason: "L14 fix verification dispute — order has not arrived." }, buyerTok);
    disputeId = d.json?.data?.id ?? null;
    step("dispute-open", { status: d.status, id: disputeId, disputeStatus: d.json?.data?.status });
  }
}
// ---- seller: KYC + product image, then account delete ----
let sellerTok = null, storeId = null, kycFile = null, imgUrl = null, prodId = null;
{
  const r = await api("/api/v1/seller/register", "POST", { account: { name: "L14 Fix Seller", email: SELLER, password: PW, phone: "01712345678" }, store_type: "marketplace", agreement_accepted: true, store: { name: `L14 Fix Store ${RUN}`, slug: `l14fix-store-${RUN}`, description: "L14 fix verification store" }, payout: { method: "bKash", account: "01712345678" } }, null);
  sellerTok = r.json?.data?.token ?? null;
  step("seller-register", { status: r.status, ok: !!sellerTok, role: r.json?.data?.user?.role });
  const s = await api("/api/v1/seller/store", "GET", null, sellerTok);
  storeId = s.json?.data?.id ?? null;
  step("seller-store", { status: s.status, storeId });
  const form = new FormData();
  form.append("kind", "nid_front");
  form.append("file", new Blob([png], { type: "image/png" }), "nid.png");
  const k = await api("/api/v1/seller/kyc/documents", "POST", null, sellerTok, form);
  step("kyc-upload", { status: k.status, id: k.json?.data?.id ?? null });
  const kycDir = `${UP}/kyc/${storeId}`;
  step("kyc-file-on-disk", { dir: kycDir, exists: existsSync(kycDir) });
  const depts = await api("/api/v1/departments", "GET");
  const deptId = depts.json?.data?.[0]?.id ?? "footwear";
  const pr = await api("/api/v1/seller/products", "POST", { category: deptId, name: `L14 Fix Product ${RUN}`, description: "Verification product.", price: 500, stock: 5, brand: "L14Fix", images: [], status: "active" }, sellerTok);
  prodId = pr.json?.data?.id ?? null;
  step("product-create", { status: pr.status, id: prodId });
  if (prodId) {
    const f2 = new FormData();
    f2.append("image", new Blob([png], { type: "image/png" }), "prod.png");
    const up = await api(`/api/v1/seller/products/${encodeURIComponent(prodId)}/images`, "POST", null, sellerTok, f2);
    imgUrl = up.json?.data?.url ?? null;
    step("product-image-upload", { status: up.status, url: imgUrl });
    if (imgUrl) step("product-image-on-disk", { file: `${UP}/${imgUrl.replace("/uploads/", "")}`, exists: existsSync(`${UP}/${imgUrl.replace("/uploads/", "")}`) });
  }
  // Diagnosis on this 1-product store is NOT the 0-product case; the
  // render half uses a separate fresh seller for that.
  const del = await api("/api/v1/auth/account", "DELETE", { password: PW }, sellerTok);
  step("seller-account-delete", { status: del.status, deleted: del.json?.data?.deleted, storeDeleted: del.json?.data?.store_deleted });
  step("kyc-dir-after-delete", { exists: existsSync(`${UP}/kyc/${storeId}`) });
  if (imgUrl) {
    step("product-image-after-delete", { exists: existsSync(`${UP}/${imgUrl.replace("/uploads/", "")}`) });
    const g = await fetch(`${API}${imgUrl}`);
    step("product-image-http-after-delete", { status: g.status });
  }
  const loginAgain = await api("/api/v1/auth/login", "POST", { email: SELLER, password: PW });
  step("seller-login-after-delete", { status: loginAgain.status });
  const st = await api(`/api/v1/stores/${encodeURIComponent(storeId)}`, "GET");
  step("store-after-delete", { status: st.status });
}
writeFileSync(OUT, JSON.stringify({ buyer: BUYER, orderId, orderNumber, disputeId, log }, null, 2));
console.log("WROTE", OUT);
