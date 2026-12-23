/* Admin chat moderation queue (2026-12-22). Loaded on admin.html;
   renders a floating panel button ONLY after the server confirms
   this session is an admin (2026-12-23 gate fix: signed-out and
   non-admin visitors get no button, no panel code path, and no
   moderation API call). Hiding is not the security boundary — every
   /api/v1/admin/chat/* endpoint enforces admin role + admin-OTP
   scope server-side (401/403 otherwise); this gate just stops the
   admin surface rendering for people who cannot use it. Uses the
   main token (admin OTP session is the same nook-token after OTP
   verify). */
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
async function api(path, opts = {}) {
  const token = localStorage.getItem("nook-token");
  const res = await fetch(path, { ...opts, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` } });
  const j = await res.json().catch(() => null);
  return { status: res.status, data: j?.data, error: j?.error };
}
async function verifiedAdmin() {
  const token = localStorage.getItem("nook-token");
  if (!token) return false; // signed out: render nothing, call nothing
  try {
    const res = await fetch("/api/v1/auth/me", { headers: { Authorization: `Bearer ${token}` } });
    if (res.status !== 200) return false;
    const j = await res.json().catch(() => null);
    const u = j?.data || {};
    return u.role === "admin" || (Array.isArray(u.roles) && u.roles.includes("admin"));
  } catch { return false; }
}
verifiedAdmin().then((ok) => { if (ok) mountButton(); });

function mountButton() {
const btn = document.createElement("button");
btn.textContent = "Chat moderation";
btn.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:9000;background:#F45116;color:#fff;border:0;border-radius:999px;padding:12px 18px;font-weight:700;cursor:pointer";
btn.onclick = async () => {
  const { status, data, error } = await api("/api/v1/admin/chat/queue");
  if (status === 401 || status === 403) { btn.remove(); return; } // session no longer admin: surface goes away
  const panel = document.createElement("div");
  panel.style.cssText = "position:fixed;inset:24px;z-index:9001;background:#fff;border-radius:16px;box-shadow:0 12px 40px rgba(0,0,0,.25);padding:20px;overflow:auto;font-family:inherit";
  if (status !== 200) {
    panel.innerHTML = `<h2>Chat moderation</h2><p>${esc(error?.message || "Not available")}</p><button onclick="this.parentElement.remove()">Close</button>`;
  } else {
    const ev = (data.events || []).map((e) => `<div style="border:1px solid #eee;border-radius:12px;padding:12px;margin:10px 0">
      <b>${esc(e.category)}</b> · ${esc(e.rule)} · severity ${e.severity} · ${esc(e.user_email || e.user_id)}<br>
      <span style="color:#555">${esc(e.body || "")}</span><br>
      <button data-decide="uphold" data-id="${e.id}">Uphold block</button>
      <button data-decide="overturn" data-id="${e.id}">Overturn</button></div>`).join("");
    const ap = (data.appeals || []).map((a) => `<div style="border:1px solid #F5C6B8;border-radius:12px;padding:12px;margin:10px 0">
      <b>Appeal</b> · ${esc(a.rule)} · ${esc(a.note || "")}<br>
      <button data-appeal="uphold" data-id="${a.id}">Uphold</button>
      <button data-appeal="overturn" data-id="${a.id}">Overturn + remove strike</button></div>`).join("");
    const rp = (data.reports || []).map((r) => `<div style="border:1px solid #eee;border-radius:12px;padding:12px;margin:10px 0">
      <b>Report</b> · ${esc(r.reason)} · thread ${esc(r.thread_id)}</div>`).join("");
    panel.innerHTML = `<h2>Chat moderation queue</h2><button onclick="this.parentElement.remove()">Close</button>
      <h3>Blocked (${(data.events || []).length})</h3>${ev || "<p>None</p>"}
      <h3>Appeals (${(data.appeals || []).length})</h3>${ap || "<p>None</p>"}
      <h3>Reports (${(data.reports || []).length})</h3>${rp || "<p>None</p>"}`;
    panel.querySelectorAll("[data-decide]").forEach((b) => b.onclick = async () => {
      await api(`/api/v1/admin/chat/events/${b.dataset.id}/decide`, { method: "POST", body: JSON.stringify({ decision: b.dataset.decide }) });
      panel.remove(); btn.click();
    });
    panel.querySelectorAll("[data-appeal]").forEach((b) => b.onclick = async () => {
      await api(`/api/v1/admin/chat/appeals/${b.dataset.id}/decide`, { method: "POST", body: JSON.stringify({ decision: b.dataset.appeal }) });
      panel.remove(); btn.click();
    });
  }
  document.body.appendChild(panel);
};
document.body.appendChild(btn);
}
