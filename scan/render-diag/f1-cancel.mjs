const BASE = "http://127.0.0.1:3000";
const j = async (r) => r.json().catch(() => ({}));
async function api(path, { token, method = "GET", body } = {}) {
  const r = await fetch(`${BASE}${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await j(r) };
}
const jobs = [
  ["f1-buyer1-mx2gwjxo@nook.test", ["31e4a9c2-ecde-4ff9-947b-a9863bb0c7db", "2eb2b072-0bdf-4c9f-a8cf-97361b625a64"]],
  ["f1-buyer1-mx2gwzlt@nook.test", ["06970d99-a11e-49a0-836c-84717e4e737f", "9965b186-2619-418c-848d-322d614e8952"]],
  ["f1-buyer2-mx2gwzlt@nook.test", ["346d50fe-8e3a-4e1c-9614-3020b8aac656"]],
];
for (const [email, ids] of jobs) {
  const login = await api("/api/v1/auth/login", { method: "POST", body: { email, password: "VerifyPass9!x" } });
  const token = login.body?.data?.token;
  if (!token) { console.log("login fail", email, JSON.stringify(login.body).slice(0, 150)); continue; }
  for (const id of ids) {
    const c = await api(`/api/v1/orders/${id}/cancel`, { token, method: "POST", body: {} });
    console.log("cancel", id.slice(0, 8), "->", c.status, c.body?.data?.order?.status ?? JSON.stringify(c.body).slice(0, 150));
  }
}
