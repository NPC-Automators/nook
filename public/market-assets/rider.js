/* Rider page — FROZEN V1 (2026-12-20): in_custody/out_for_delivery,
   is_current_stop, per-delivery location POST with
   tracking_session_id, buyer OTP optional + explicit fallback,
   split complete/fail/start-return, COD remittance, emergency
   transfer acceptance. No queue/stop numbers. */
import { api, getToken } from "./api.js";
import { t, storeLanguage, updateLanguage } from "./store-language.js";

const GPS_MOVING_MS = 15000;      // reconciled config
const GPS_HEARTBEAT_MS = 45000;
const app = document.getElementById("app");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const isCustody = (d) => ["in_custody", "out_for_delivery"].includes(d.status);
const idem = () => ({ "Idempotency-Key": crypto.randomUUID() });
const isCurrentStop = (d) => d.is_current_stop === true;

document.getElementById("lang-btn").textContent = storeLanguage() === "bn" ? "English" : "বাংলা";
document.getElementById("lang-btn").onclick = () => {
  updateLanguage(storeLanguage() === "bn" ? "en" : "bn");
  location.reload();
};

let deliveries = [];
let watchId = null;
let wakeLock = null;
let lastSent = null;
let gpsState = "off"; // off | waiting | live | weak | denied

function gpsBanner() {
  const label = {
    off: t("GPS sharing is OFF", "GPS শেয়ারিং বন্ধ"),
    waiting: t("Waiting for GPS…", "GPS-এর জন্য অপেক্ষা…"),
    live: t("GPS LIVE — buyer can see you", "GPS লাইভ — ক্রেতা আপনাকে দেখতে পাচ্ছেন"),
    weak: t("GPS WEAK — keep this page open", "GPS দুর্বল — এই পেজটি খোলা রাখুন"),
    denied: t("GPS permission denied", "GPS অনুমতি দেওয়া হয়নি"),
  }[gpsState];
  const cls = gpsState === "live" ? "live" : (gpsState === "weak" || gpsState === "waiting") ? "weak" : "";
  return `<div id="gps-status" class="${cls}">${esc(label)}</div>
    <p class="muted">${t("Keep this page open while delivering. If you lock the phone or switch apps, live location may pause.",
      "ডেলিভারির সময় এই পেজটি খোলা রাখুন। ফোন লক করলে বা অ্যাপ বদলালে লাইভ লোকেশন থামতে পারে।")}</p>
    <div class="row"><button id="gps-toggle" type="button">${watchId === null
      ? t("Start GPS sharing", "GPS শেয়ারিং শুরু করুন")
      : t("Stop GPS sharing", "GPS শেয়ারিং বন্ধ করুন")}</button></div>`;
}

function haversineM(a, b) {
  const R = 6371000, rad = (v) => v * Math.PI / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
}

async function sendLocation(point) {
  const cur = deliveries.find((d) => isCurrentStop(d) && d.tracking_session_id);
  if (!cur) return;
  await api(`/api/v1/rider/deliveries/${cur.id}/location`, {
    method: "POST",
    body: { ...point, tracking_session_id: cur.tracking_session_id },
  });
}

async function onPosition(pos) {
  const point = {
    lat: pos.coords.latitude, lng: pos.coords.longitude,
    accuracy_m: pos.coords.accuracy, captured_at_ms: pos.timestamp,
  };
  gpsState = point.accuracy_m > 75 ? "weak" : "live";
  const now = Date.now();
  const shouldSend = !lastSent ||
    (now - lastSent.at >= GPS_MOVING_MS && haversineM(lastSent.point, point) >= 25) ||
    now - lastSent.at >= GPS_HEARTBEAT_MS;
  renderGpsOnly();
  if (!shouldSend) return;
  try {
    await sendLocation(point);
    lastSent = { point, at: now };
  } catch (e) {
    gpsState = "weak";
    renderGpsOnly();
  }
}

async function startGps() {
  if (!navigator.geolocation) { gpsState = "denied"; render(); return; }
  gpsState = "waiting";
  try { wakeLock = await navigator.wakeLock?.request("screen"); } catch {}
  watchId = navigator.geolocation.watchPosition(onPosition, () => {
    gpsState = "denied"; renderGpsOnly();
  }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
  render();
}
function stopGps() {
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  watchId = null; gpsState = "off";
  wakeLock?.release?.().catch(() => {}); wakeLock = null;
  render();
}
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState === "visible" && watchId !== null && !wakeLock) {
    try { wakeLock = await navigator.wakeLock?.request("screen"); } catch {}
  }
});

function renderGpsOnly() {
  const el = document.getElementById("gps-wrap");
  if (el) el.innerHTML = gpsBanner(), bindGps();
}
function bindGps() {
  const b = document.getElementById("gps-toggle");
  if (b) b.onclick = () => (watchId === null ? startGps() : stopGps());
}

function deliveryCard(d) {
  const custody = isCustody(d);
  return `<section class="card" data-id="${esc(d.id)}">
    <div><strong>${esc(d.order_number)}</strong> · ${esc(d.store_name ?? "")}
      ${isCurrentStop(d) ? `<span class="badge">${t("Current stop", "বর্তমান স্টপ")}</span>` : ""}
      ${custody && !isCurrentStop(d) ? `<span class="badge">${t("In your custody", "আপনার কাছে আছে")}</span>` : ""}
      ${d.pending_transfer_to_me ? `<span class="badge">${t("Emergency transfer to you", "জরুরি ট্রান্সফার")}</span>` : ""}
      ${d.status === "failed_attempt" ? `<span class="badge">${t("Attempt failed", "চেষ্টা ব্যর্থ")}</span>` : ""}
    </div>
    <p>${esc(d.recipient ?? "")} · ${esc(d.phone ?? "")}<br>
    ${esc(d.address ?? "")}, ${esc(d.city ?? "")}<br>
    <strong>COD: ৳${esc(d.cod_expected_taka ?? d.cod_amount_taka)}</strong></p>
    <p class="err" data-err></p>
    ${d.status === "assigned" ? `
      <label>${t("Handover OTP from seller", "বিক্রেতার কাছ থেকে হ্যান্ডওভার OTP")}
      <input data-otp inputmode="numeric" maxlength="6" autocomplete="one-time-code"></label>
      <button data-act="handover" type="button">${t("Accept parcel", "পার্সেল গ্রহণ করুন")}</button>` : ""}
    ${d.pending_transfer_to_me ? `
      <button data-act="accept-transfer" type="button">${t("Confirm receipt (accept custody)", "পেয়েছি নিশ্চিত করুন")}</button>` : ""}
    ${d.pending_transfer_from_me ? `
      <button data-act="release-transfer" type="button">${t("Confirm release to new rider", "নতুন রাইডারকে ছেড়ে দেওয়া নিশ্চিত করুন")}</button>` : ""}
    ${custody || d.status === "failed_attempt" ? `
      ${!isCurrentStop(d) ? `<button class="ghost" data-act="current" type="button">${t("Deliver this next", "এটি পরবর্তী ডেলিভারি করুন")}</button>` : ""}
      <label>${t("Buyer code (optional)", "ক্রেতার কোড (ঐচ্ছিক)")}
      <input data-buyer-otp inputmode="numeric" maxlength="6"></label>
      <label>${t("If buyer cannot give code, reason", "ক্রেতা কোড দিতে না পারলে কারণ")}
      <input data-fallback maxlength="500"></label>
      <label>${t("COD collected (৳)", "সংগৃহীত COD (৳)")}
      <input data-cod type="number" min="0" value="${esc(d.cod_expected_taka ?? 0)}"></label>
      <div class="row">
        <button data-act="complete" type="button">${t("Delivered", "ডেলিভারি সম্পন্ন")}</button>
        <button class="ghost" data-act="fail" type="button">${t("Cannot deliver", "ডেলিভারি সম্ভব নয়")}</button>
      </div>
      <label>${t("Failure reason (if cannot deliver)", "ব্যর্থতার কারণ (ডেলিভারি সম্ভব না হলে)")}
      <input data-reason maxlength="500"></label>
      <button class="ghost" data-act="start-return" type="button">${t("Start return to seller", "বিক্রেতার কাছে ফেরত শুরু করুন")}</button>` : ""}
    ${d.status === "delivered" ? `
      <label>${t("COD remitted to seller (৳)", "বিক্রেতাকে দেওয়া COD (৳)")}
      <input data-remit type="number" min="0" value="${esc(d.cod_collected_taka ?? 0)}"></label>
      <button data-act="cod-remittance" type="button">${t("Declare COD remitted", "COD দেওয়া হয়েছে জানান")}</button>` : ""}
  </section>`;
}

function render(invitations = []) {
  if (!getToken()) {
    app.innerHTML = `<h1>${t("Rider", "রাইডার")}</h1>
      <p>${t("Sign in with the email your store invited.", "আপনার স্টোর যে ইমেইলে আমন্ত্রণ জানিয়েছে তা দিয়ে সাইন ইন করুন।")}</p>
      <p><a href="/commerce.html">${t("Sign in on Nook", "Nook-এ সাইন ইন করুন")}</a></p>`;
    return;
  }
  app.innerHTML = `<h1>${t("My deliveries", "আমার ডেলিভারি")}</h1>
    <div id="gps-wrap">${gpsBanner()}</div>
    ${invitations.map((i) => `<section class="card">
      <p><strong>${esc(i.store_name)}</strong> ${t("invited you to deliver.", "আপনাকে ডেলিভারির জন্য আমন্ত্রণ জানিয়েছে।")}</p>
      <button data-invite="${esc(i.id)}" type="button">${t("Accept invitation", "আমন্ত্রণ গ্রহণ করুন")}</button>
    </section>`).join("")}
    ${deliveries.length ? deliveries.map(deliveryCard).join("")
      : `<p class="muted">${t("No deliveries assigned right now.", "এখন কোনো ডেলিভারি দেওয়া হয়নি।")}</p>`}`;
  bindGps();
  app.querySelectorAll("[data-invite]").forEach((b) => b.onclick = async () => {
    await api(`/api/v1/rider/invitations/${b.dataset.invite}/accept`, { method: "POST", body: {} });
    load();
  });
  app.querySelectorAll("[data-act]").forEach((b) => b.onclick = () => act(b));
}

async function act(btn) {
  const card = btn.closest("[data-id]");
  const id = card.dataset.id;
  const err = card.querySelector("[data-err]");
  err.textContent = "";
  btn.disabled = true;
  try {
    if (btn.dataset.act === "handover") {
      const otp = card.querySelector("[data-otp]").value.trim();
      const pos = await new Promise((res) =>
        navigator.geolocation?.getCurrentPosition(
          (p) => res({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy_m: p.coords.accuracy }),
          () => res({}), { timeout: 8000 }) ?? res({}));
      await api(`/api/v1/rider/deliveries/${id}/handover`,
        { method: "POST", headers: idem(), body: { otp, ...pos } });
      if (watchId === null) startGps();
    } else if (btn.dataset.act === "current") {
      await api(`/api/v1/rider/deliveries/${id}/current`,
        { method: "POST", headers: idem(), body: {} });
      if (watchId === null) startGps();
    } else if (btn.dataset.act === "complete") {
      const otp = card.querySelector("[data-buyer-otp]").value.trim();
      const fallback = card.querySelector("[data-fallback]").value.trim();
      await api(`/api/v1/rider/deliveries/${id}/complete`, {
        method: "POST", headers: idem(),
        body: {
          otp: otp || null,
          fallback_reason: otp ? null : (fallback || null),
          cod_collected_taka: Number(card.querySelector("[data-cod]").value || 0),
        },
      });
    } else if (btn.dataset.act === "fail") {
      const reason = card.querySelector("[data-reason]").value.trim();
      if (!reason) throw new Error(t("Write the failure reason first.", "আগে ব্যর্থতার কারণ লিখুন।"));
      await api(`/api/v1/rider/deliveries/${id}/fail`,
        { method: "POST", headers: idem(), body: { reason } });
    } else if (btn.dataset.act === "start-return") {
      const reason = card.querySelector("[data-reason]")?.value.trim() || null;
      await api(`/api/v1/rider/deliveries/${id}/start-return`,
        { method: "POST", headers: idem(), body: { reason } });
    } else if (btn.dataset.act === "accept-transfer") {
      await api(`/api/v1/rider/deliveries/${id}/accept-transfer`,
        { method: "POST", headers: idem(), body: {} });
    } else if (btn.dataset.act === "release-transfer") {
      await api(`/api/v1/rider/deliveries/${id}/release-transfer`,
        { method: "POST", headers: idem(), body: {} });
    } else if (btn.dataset.act === "cod-remittance") {
      await api(`/api/v1/rider/deliveries/${id}/cod-remittance`, {
        method: "POST", headers: idem(),
        body: { amount_taka: Number(card.querySelector("[data-remit]").value || 0) },
      });
    }
    load();
  } catch (e) {
    err.textContent = e.message || String(e);
    btn.disabled = false;
  }
}

async function load() {
  if (!getToken()) { render(); return; }
  try {
    const data = await api("/api/v1/rider/deliveries");
    deliveries = data.deliveries ?? [];
    render(data.invitations ?? []);
  } catch (e) {
    app.innerHTML = `<p class="err">${esc(e.message || e)}</p>`;
  }
}
load();
