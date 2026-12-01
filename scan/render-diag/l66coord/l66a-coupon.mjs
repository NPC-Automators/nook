// L66-A coupon re-probe (correct field): POST /checkout with coupon_codes: ["NOOKBF370"].
// Flow3 used singular coupon_code (silently ignored by serde) — probe artifact, NOT a finding.
import fs from "fs";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 66, lane: "l66a-coupon", flow: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const email = `l66a-coupon-${Date.now()}@nook.test`;
const pw = "L66a-Coupon-2026!";
const reg = await api("POST", "/auth/register", null, { email, password: pw, name: "L66A Coupon" });
const tok = reg.j.data?.token;
out.flow.register = { status: reg.status, hasToken: !!tok };
const add = await api("POST", "/cart", tok, { product_id: "00a854be-6820-46db-b84c-54d3145599dd", quantity: 1 });
out.flow.cartAdd = { status: add.status };
const addr = await api("POST", "/addresses", tok, { label: "Home", recipient: "L66A Coupon", phone: "01700000001", address_line: "1 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205" });
const addrId = addr.j.data?.id;
out.flow.address = { status: addr.status };
// preview first (server-side math)
const prev = await api("POST", "/checkout/preview", tok, { address_id: addrId, coupon_codes: ["NOOKBF370"] });
out.flow.preview = { status: prev.status, body: JSON.stringify(prev.j).slice(0, 400) };
// place with the coupon
const place = await api("POST", "/checkout", tok, { address_id: addrId, payment_method: "cod", coupon_codes: ["NOOKBF370"] });
const ord = place.j.data?.orders?.[0];
out.flow.placeOrder = { status: place.status, orderNo: ord?.order_number ?? null, orderId: ord?.id ?? null, subtotal: ord?.subtotal ?? null, discount: ord?.discount_total ?? null, total: ord?.total ?? null };
if (ord?.id) {
  const cancel = await api("POST", `/orders/${ord.id}/cancel`, tok, {});
  out.flow.cancelByUuid = { status: cancel.status };
}
const del = await api("DELETE", "/auth/account", tok, { password: pw });
const relogin = await api("POST", "/auth/login", null, { email, password: pw });
out.flow.cleanup = { deleteStatus: del.status, reloginStatus: relogin.status };
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l66coord/l66a-coupon.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out.flow, null, 2));
