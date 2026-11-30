// T1: delete v2 probe test accounts via real API (node fetch, no CORS).
const API = "http://127.0.0.1:3001/api/v1";
const accounts = [
  ["t1-buyer-1796045249280@nook.test", "T1buyer-Test1!"],
  ["t1-seller-1796045261599@nook.test", "T1seller-Test1!"],
];
for (const [email, password] of accounts) {
  const lr = await fetch(API + "/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
  const lj = await lr.json().catch(() => ({}));
  const tok = lj.token || lj.data?.token;
  if (!tok) { console.log(email, "login failed", lr.status, JSON.stringify(lj).slice(0, 120)); continue; }
  const r = await fetch(API + "/auth/account", { method: "DELETE", headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok }, body: JSON.stringify({ password }) });
  console.log(email, "delete", r.status, (await r.text()).slice(0, 120));
}
