// L66-A order re-probe: l66a-follow used POST /orders (405 — wrong endpoint;
// the real place-order endpoint is POST /checkout, per l26-follow3 and
// suite-data.js). Redo with /checkout + cancel + delete. No source edits.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/l66coord/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 66, lane: "l66a-order", orderFlow: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
{
  const email = `l66a-order-${Date.now()}@nook.test`;
  const pw = "L66a-Order-2026!";
  const reg = await api("POST", "/auth/register", null, { email, password: pw, name: "L66A Order" });
  const tok = reg.j.data?.token;
  out.orderFlow.register = { status: reg.status, hasToken: !!tok };
  if (tok) {
    const res = await fetch("http://127.0.0.1:3001/api/v1/products?per_page=1");
    const d = await res.json();
    const pid = d.items?.[0]?.id;
    const add = await api("POST", "/cart", tok, { product_id: pid, quantity: 1 });
    const addr = await api("POST", "/addresses", tok, { label: "Home", recipient: "L66A Order", phone: "01700000001", address_line: "1 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205" });
    const addrId = addr.j.data?.id ?? addr.j.id;
    out.orderFlow.cartAdd = { status: add.status };
    out.orderFlow.address = { status: addr.status, addrId: addrId ?? null };
    if (addrId) {
      const place = await api("POST", "/checkout", tok, { address_id: addrId, payment_method: "cod" });
      const orderNo = place.j.data?.orders?.[0]?.order_number ?? place.j.data?.order_number ?? null;
      out.orderFlow.checkout = { status: place.status, orderNo, body: JSON.stringify(place.j).slice(0, 300) };
      if (orderNo) {
        const cancel = await api("POST", `/orders/${orderNo}/cancel`, tok, {});
        out.orderFlow.cancel = { status: cancel.status, body: JSON.stringify(cancel.j).slice(0, 160) };
      }
    }
    const del = await api("DELETE", "/auth/account", tok, { password: pw });
    const relogin = await api("POST", "/auth/login", null, { email, password: pw });
    out.orderFlow.cleanup = { deleteStatus: del.status, reloginStatus: relogin.status };
  }
}
fs.writeFileSync(OUT + "l66a-order.json", JSON.stringify(out, null, 2));
console.log("L66-A order done.");
console.log(JSON.stringify(out.orderFlow));
