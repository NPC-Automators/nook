// L29-A cancel re-probe: cancel by order UUID (the frontend passes o.id; the
// earlier 404s used order_number, which the route never accepted — same as
// L26-follow3). Register -> cart -> address -> /checkout -> cancel by UUID ->
// verify status -> delete buyer. No source edits.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 29, lane: "l29a-cancel", flow: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
{
  const email = `l29a-cancel-${Date.now()}@nook.test`;
  const pw = "L29a-Cancel-2026!";
  const reg = await api("POST", "/auth/register", null, { email, password: pw, name: "L29A Cancel" });
  const tok = reg.j.data?.token;
  out.flow.register = { status: reg.status, hasToken: !!tok };
  if (tok) {
    const res = await fetch("http://127.0.0.1:3001/api/v1/products?per_page=1");
    const d = await res.json();
    await api("POST", "/cart", tok, { product_id: d.items?.[0]?.id, quantity: 1 });
    const addr = await api("POST", "/addresses", tok, { label: "Home", recipient: "L29A Cancel", phone: "01700000001", address_line: "1 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205" });
    const addrId = addr.j.data?.id ?? addr.j.id;
    const place = await api("POST", "/checkout", tok, { address_id: addrId, payment_method: "cod" });
    const ord = place.j.data?.orders?.[0];
    out.flow.checkout = { status: place.status, orderNo: ord?.order_number ?? null, orderId: ord?.id ?? null };
    if (ord?.id) {
      const cancel = await api("POST", `/orders/${ord.id}/cancel`, tok, {});
      out.flow.cancelByUuid = { status: cancel.status, newStatus: cancel.j.data?.status ?? null, body: JSON.stringify(cancel.j).slice(0, 160) };
      const after = await api("GET", `/orders/${ord.id}`, tok);
      out.flow.afterCancel = { status: after.status, orderStatus: after.j.data?.status ?? null };
    }
    const del = await api("DELETE", "/auth/account", tok, { password: pw });
    const relogin = await api("POST", "/auth/login", null, { email, password: pw });
    out.flow.cleanup = { deleteStatus: del.status, reloginStatus: relogin.status };
  }
}
fs.writeFileSync(OUT + "l29a-cancel.json", JSON.stringify(out, null, 2));
console.log("L29-A cancel done.");
console.log(JSON.stringify(out.flow));
