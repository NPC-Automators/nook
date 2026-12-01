// L29-A follow-up: (1) delete the leftover L29-A test buyer (L29-A run-1 delete
// 422'd — body lacked {password}; email recovered via READ-ONLY sqlite lookup,
// deletion via the real API, verify 401). (2) Re-prove place-order with the
// CORRECT address body (recipient + address_line + country + state; L29-A used
// the wrong shape and 422'd) + cancel + delete the fresh buyer.
// No source edits, no push.
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const API = "http://127.0.0.1:3001/api/v1";
const out = { loop: 29, lane: "l29a-follow", leftoverCleanup: {}, orderFlow: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
// (1) leftover L29-A buyer
{
  const email = "l29a-buyer-1796075057993@nook.test";
  const pw = "L29a-Buyer-2026!";
  const login = await api("POST", "/auth/login", null, { email, password: pw });
  const tok = login.j.data?.token;
  const cartBefore = tok ? await api("GET", "/cart", tok) : null;
  const del = tok ? await api("DELETE", "/auth/account", tok, { password: pw }) : { status: null };
  const relogin = await api("POST", "/auth/login", null, { email, password: pw });
  out.leftoverCleanup = { email, loginStatus: login.status, cartItemsBefore: JSON.stringify(cartBefore?.j ?? {}).slice(0, 120), deleteStatus: del.status, reloginStatus: relogin.status };
}
// (2) fresh buyer: register -> add to cart via API -> address (correct body) -> order -> cancel -> delete
{
  const email = `l29a-follow-${Date.now()}@nook.test`;
  const pw = "L29a-Follow-2026!";
  const reg = await api("POST", "/auth/register", null, { email, password: pw, name: "L29A Follow" });
  const tok = reg.j.data?.token;
  out.orderFlow.register = { status: reg.status, hasToken: !!tok };
  if (tok) {
    const res = await fetch("http://127.0.0.1:3001/api/v1/products?per_page=1");
    const d = await res.json();
    const pid = d.items?.[0]?.id;
    const add = await api("POST", "/cart", tok, { product_id: pid, quantity: 1 });
    const addr = await api("POST", "/addresses", tok, { label: "Home", recipient: "L29A Follow", phone: "01700000001", address_line: "1 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205" });
    const addrId = addr.j.data?.id ?? addr.j.id;
    out.orderFlow.cartAdd = { status: add.status };
    out.orderFlow.address = { status: addr.status, addrId: addrId ?? null };
    let orderNo = null;
    if (addrId) {
      const place = await api("POST", "/orders", tok, { address_id: addrId, payment_method: "cod" });
      orderNo = place.j.data?.orders?.[0]?.order_number ?? place.j.data?.order_number ?? null;
      out.orderFlow.placeOrder = { status: place.status, orderNo, body: JSON.stringify(place.j).slice(0, 200) };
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
fs.writeFileSync(OUT + "l29a-follow.json", JSON.stringify(out, null, 2));
console.log("L29-A follow done.");
console.log("leftoverCleanup:", JSON.stringify(out.leftoverCleanup));
console.log("orderFlow:", JSON.stringify(out.orderFlow));
