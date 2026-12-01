// L47 cancel re-probe: l47a-order's cancel used the order NUMBER and 404'd.
// Prior loops (L26-follow3, L29) state cancel takes the order UUID. Re-prove
// with a fresh buyer: register -> cart -> address -> checkout -> cancel by UUID
// -> verify status via GET -> delete buyer. Real API only, no source edits.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 47, lane: "l47-cancel-isolated", flow: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
{
  const email = `l47-cancel-isolated-${Date.now()}@nook.test`;
  const pw = "L47-Cancel-2026!";
  const reg = await api("POST", "/auth/register", null, { email, password: pw, name: "L47 Cancel" });
  const tok = reg.j.data?.token;
  out.flow.register = { status: reg.status, hasToken: !!tok };
  if (tok) {
    const res = await fetch(API + "/products?per_page=1");
    const d = await res.json();
    const pid = d.items?.[0]?.id;
    const add = await api("POST", "/cart", tok, { product_id: pid, quantity: 1 });
    const addr = await api("POST", "/addresses", tok, { label: "Home", recipient: "L47 Cancel", phone: "01700000001", address_line: "1 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205" });
    const addrId = addr.j.data?.id ?? addr.j.id;
    out.flow.cartAdd = { status: add.status };
    out.flow.address = { status: addr.status, addrId: addrId ?? null };
    if (addrId) {
      const place = await api("POST", "/checkout", tok, { address_id: addrId, payment_method: "cod" });
      const ord = place.j.data?.orders?.[0] ?? null;
      out.flow.checkout = { status: place.status, orderNo: ord?.order_number ?? null, orderId: ord?.id ?? null };
      if (ord?.id) {
        const cancel = await api("POST", `/orders/${ord.id}/cancel`, tok, {});
        out.flow.cancelByUuid = { status: cancel.status, body: JSON.stringify(cancel.j).slice(0, 200) };
        const got = await api("GET", `/orders/${ord.id}`, tok);
        out.flow.verifyGet = { status: got.status, orderStatus: got.j.data?.status ?? got.j.data?.order?.status ?? JSON.stringify(got.j).slice(0, 120) };
      }
    }
    const del = await api("DELETE", "/auth/account", tok, { password: pw });
    const relogin = await api("POST", "/auth/login", null, { email, password: pw });
    out.flow.cleanup = { deleteStatus: del.status, reloginStatus: relogin.status };
  }
}
fs.writeFileSync(OUT + "l47-cancel-isolated.json", JSON.stringify(out, null, 2));
console.log("L47 cancel:", JSON.stringify(out.flow));
