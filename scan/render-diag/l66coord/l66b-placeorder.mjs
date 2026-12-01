// L66-B place-order helper: the demo seller has ZERO placed orders left
// (56 total: 22 shipped / 26 cancelled / 6 delivered / 2 completed), so
// l66b-orders4 finds no target. Place one fresh buyer order against
// demo-store via the REAL checkout API (same shapes as l66b-order), keep
// the buyer alive for orders4/orders5e, delete it in the L66 cleanup.
// No seed, no DB writes, no source edits.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/l66coord/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 66, lane: "l66b-placeorder", orderFlow: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
{
  const email = `l66b-order-${Date.now()}@nook.test`;
  const pw = "L66b-Order-2026!";
  const reg = await api("POST", "/auth/register", null, { email, password: pw, name: "L66B Order" });
  const tok = reg.j.data?.token;
  out.orderFlow.register = { status: reg.status, hasToken: !!tok, email };
  if (tok) {
    const res = await fetch(API + "/products?per_page=1");
    const d = await res.json();
    const pid = d.items?.[0]?.id;
    const add = await api("POST", "/cart", tok, { product_id: pid, quantity: 1 });
    const addr = await api("POST", "/addresses", tok, { label: "Home", recipient: "L66B Order", phone: "01700000002", address_line: "2 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205" });
    const addrId = addr.j.data?.id ?? addr.j.id;
    out.orderFlow.cartAdd = { status: add.status };
    out.orderFlow.address = { status: addr.status, addrId: addrId ?? null };
    if (addrId) {
      const place = await api("POST", "/checkout", tok, { address_id: addrId, payment_method: "cod" });
      const o = place.j.data?.orders?.[0] ?? place.j.data ?? {};
      out.orderFlow.checkout = { status: place.status, orderNo: o.order_number ?? null, orderId: o.id ?? null, storeId: o.store_id ?? null, body: JSON.stringify(place.j).slice(0, 300) };
    }
    out.orderFlow.keptAlive = true;
    out.orderFlow.password = pw;
  }
}
fs.writeFileSync(OUT + "l66b-placeorder.json", JSON.stringify(out, null, 2));
console.log("L66-B placeorder done.");
console.log(JSON.stringify(out.orderFlow));
