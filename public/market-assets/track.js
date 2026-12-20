/* Buyer live tracking — FROZEN V1 (2026-12-20). By order id.
   Precise GPS only for current-stop buyer (backend withholds
   otherwise), no stop numbers, no fake ETA, honest freshness,
   buyer OTP shown only while current stop. */
import { api, getToken } from "./api.js";
import { t, storeLanguage, updateLanguage, bnDigits } from "./store-language.js";

/* Tile provider config. PILOT ONLY: public OSM tiles with attribution.
   Production swap = Stadia Maps (needs Mahin's account/API key) or
   self-hosted tiles — change URL + attribution here, nothing else. */
const TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const TILE_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
const POLL_LIVE_MS = 10000;   // reconciled config
const POLL_WAITING_MS = 60000;

const app = document.getElementById("app");
const params = new URLSearchParams(location.search);
const orderId = params.get("order");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = (n) => storeLanguage() === "bn" ? bnDigits(n) : String(n);

document.getElementById("lang-btn").textContent = storeLanguage() === "bn" ? "English" : "বাংলা";
document.getElementById("lang-btn").onclick = () => {
  updateLanguage(storeLanguage() === "bn" ? "en" : "bn");
  location.reload();
};

let map = null, marker = null, circle = null, anim = null, centered = false;
let lastData = null, myDistanceM = null;

function ensureMap(lat, lng) {
  if (map || typeof L === "undefined") return;
  map = L.map("map", { zoomControl: false }).setView([lat, lng], 15);
  L.tileLayer(TILE_URL, { attribution: TILE_ATTRIBUTION, maxZoom: 19 }).addTo(map);
  marker = L.marker([lat, lng], {
    icon: L.divIcon({ className: "", html: '<div class="rider-dot"></div>', iconSize: [22, 22], iconAnchor: [11, 11] }),
  }).addTo(map);
  circle = L.circle([lat, lng], { radius: 30, color: "#F45116", weight: 1, fillOpacity: 0.08 }).addTo(map);
  centered = true;
}
function moveMarker(lat, lng, accuracy) {
  ensureMap(lat, lng);
  if (!map) return;
  const start = marker.getLatLng(), t0 = performance.now();
  cancelAnimationFrame(anim);
  const frame = (now) => {
    const p = Math.min((now - t0) / 3000, 1);
    const cur = [start.lat + (lat - start.lat) * p, start.lng + (lng - start.lng) * p];
    marker.setLatLng(cur); circle.setLatLng(cur);
    if (p < 1) anim = requestAnimationFrame(frame);
  };
  anim = requestAnimationFrame(frame);
  if (accuracy) circle.setRadius(Math.min(accuracy, 500));
  if (!centered) { map.setView([lat, lng], 15); centered = true; }
}

function freshnessText(sec) {
  if (sec == null) return "";
  if (sec <= 30) return t("Live", "লাইভ");
  if (sec <= 90) return t("Updated about a minute ago", "প্রায় এক মিনিট আগে আপডেট");
  if (sec <= 300) return t("Last known location — weak GPS or network", "সর্বশেষ জানা লোকেশন — GPS বা নেটওয়ার্ক দুর্বল");
  if (sec <= 900) return t("Live location paused", "লাইভ লোকেশন থেমে আছে");
  return t("Live location temporarily unavailable", "লাইভ লোকেশন সাময়িকভাবে পাওয়া যাচ্ছে না");
}
function statusText(d) {
  const current = d.is_current_stop === true;
  if (d.status === "delivered") return t("Delivered", "ডেলিভারি সম্পন্ন");
  if (d.status === "failed_attempt")
    return t("Delivery attempt failed", "ডেলিভারি চেষ্টা ব্যর্থ হয়েছে");
  if (d.status === "returning" || d.status === "returned")
    return t("Parcel returning to seller", "পার্সেল বিক্রেতার কাছে ফিরছে");
  if (current) return t("Your delivery is next — rider is heading to you",
    "আপনার ডেলিভারি পরবর্তী — রাইডার আপনার দিকে আসছেন");
  if (d.status === "in_custody")
    return t("Your parcel is with the rider. The rider is completing other deliveries. We'll notify you when your delivery is next.",
      "আপনার পার্সেল রাইডারের কাছে আছে। রাইডার অন্য ডেলিভারি শেষ করছেন। আপনার ডেলিভারি পরবর্তী হলে জানাব।");
  return t("Rider assigned — waiting for pickup", "রাইডার দেওয়া হয়েছে — পিকআপের অপেক্ষায়");
}

function render(d) {
  lastData = d;
  const loc = d.location;
  if (loc) moveMarker(loc.lat, loc.lng, loc.accuracy_m);
  const custody = ["in_custody", "out_for_delivery"].includes(d.status);
  app.innerHTML = `
    <p class="big">${esc(statusText(d))}</p>
    <p class="muted">${esc(d.order_number ?? "")} · ${esc(d.store_name ?? "")}
      ${loc ? `· ${esc(freshnessText(loc.age_seconds ?? loc.freshness_seconds))}
        (${t("updated", "আপডেট")} ${num(loc.age_seconds ?? loc.freshness_seconds)}s ${t("ago", "আগে")})` : ""}
      ${!loc && custody ? `· ${t("Live map starts when your delivery is the rider's current stop.",
        "আপনার ডেলিভারি রাইডারের বর্তমান স্টপ হলে লাইভ ম্যাপ শুরু হবে।")}` : ""}
    </p>
    ${myDistanceM != null ? `<p>${t("Distance from your current location", "আপনার বর্তমান অবস্থান থেকে দূরত্ব")}:
      <strong>${num((myDistanceM / 1000).toFixed(1))} km</strong></p>` : ""}
    <p><strong>${esc(d.rider?.display_name ?? "")}</strong>
      ${d.rider?.vehicle_type ? `· ${esc(d.rider.vehicle_type)}` : ""}
      ${d.rider?.vehicle_number ? `· ${esc(d.rider.vehicle_number)}` : ""}<br>
      ${t("Cash to pay (COD)", "নগদ পরিশোধ (COD)")}: <strong>৳${num(d.cod_expected_taka ?? d.cod_amount_taka ?? 0)}</strong></p>
    ${d.buyer_otp ? `<p>${t("Delivery verification code — share only after receiving and checking your parcel",
      "ডেলিভারি যাচাই কোড — পার্সেল পেয়ে যাচাই করার পরই বলুন")}:<br>
      <strong style="font-size:28px;letter-spacing:4px">${esc(d.buyer_otp)}</strong></p>` : ""}
    <div class="row">
      ${d.rider?.phone ? `<a href="tel:${esc(d.rider.phone)}"><button type="button" style="width:100%">${t("Call rider", "রাইডারকে কল করুন")}</button></a>` : ""}
      <button class="ghost" id="dist-btn" type="button">${t("Distance from me", "আমার থেকে দূরত্ব")}</button>
      ${loc ? `<button class="ghost" id="recenter" type="button">${t("Recenter", "কেন্দ্রে আনুন")}</button>` : ""}
    </div>
    ${(custody || d.status === "delivered") && !d.buyer_confirmed ? `
      <p class="muted">${t("Only confirm after you receive and check your parcel.",
        "পার্সেল পেয়ে যাচাই করার পরই নিশ্চিত করুন।")}</p>
      <div class="row">
        <button id="confirm-btn" type="button">${t("I received my parcel", "আমি পার্সেল পেয়েছি")}</button>
        <button class="ghost" id="dispute-btn" type="button">${t("I did not receive it", "আমি পার্সেল পাইনি")}</button>
      </div>` : ""}
    ${d.buyer_confirmed ? `<p>${t("Receipt confirmed. Thank you!", "প্রাপ্তি নিশ্চিত হয়েছে। ধন্যবাদ!")}</p>` : ""}
    <p class="err" id="err"></p>`;
  const distBtn = document.getElementById("dist-btn");
  if (distBtn) distBtn.onclick = () => {
    if (!lastData?.location) {
      document.getElementById("err").textContent =
        t("Live location is not available yet.", "লাইভ লোকেশন এখনো পাওয়া যাচ্ছে না।");
      return;
    }
    navigator.geolocation?.getCurrentPosition((p) => {
      // Client-side only: buyer location is never uploaded.
      const R = 6371000, rad = (v) => v * Math.PI / 180;
      const a = { lat: p.coords.latitude, lng: p.coords.longitude }, b = lastData.location;
      const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
        Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
      myDistanceM = 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
      render(lastData);
    }, () => {
      document.getElementById("err").textContent =
        t("Could not get your location.", "আপনার লোকেশন পাওয়া যায়নি।");
    }, { timeout: 10000 });
  };
  const rc = document.getElementById("recenter");
  if (rc) rc.onclick = () => {
    if (map && lastData?.location) map.setView([lastData.location.lat, lastData.location.lng], 15);
  };
  const receipt = async (action, btn) => {
    btn.disabled = true;
    try {
      await api(`/api/v1/buyer/orders/${d.order_id}/receipt`, {
        method: "POST",
        headers: { "Idempotency-Key": crypto.randomUUID() },
        body: { action },
      });
      poll(true);
    } catch (e) {
      document.getElementById("err").textContent = e.message || String(e);
      btn.disabled = false;
    }
  };
  const cf = document.getElementById("confirm-btn");
  if (cf) cf.onclick = () => receipt("confirm", cf);
  const dp = document.getElementById("dispute-btn");
  if (dp) dp.onclick = () => receipt("dispute", dp);
}

let timer = null;
async function poll(now = false) {
  clearTimeout(timer);
  if (!orderId) {
    app.innerHTML = `<p class="err">${t("No delivery specified.", "কোনো ডেলিভারি নির্দিষ্ট করা হয়নি।")}</p>`;
    return;
  }
  if (!getToken()) {
    app.innerHTML = `<p>${t("Sign in to track your delivery.", "ডেলিভারি ট্র্যাক করতে সাইন ইন করুন।")}</p>
      <p><a href="/commerce.html">${t("Sign in on Nook", "Nook-এ সাইন ইন করুন")}</a></p>`;
    return;
  }
  try {
    const d = await api(`/api/v1/buyer/orders/${orderId}/tracking`);
    render(d);
    const terminal = ["delivered", "returned", "cancelled"].includes(d.status);
    if (!terminal) {
      const live = d.is_current_stop === true;
      timer = setTimeout(() => poll(), live ? POLL_LIVE_MS : POLL_WAITING_MS);
    }
  } catch (e) {
    app.innerHTML = `<p class="err">${esc(e.message || e)}</p>`;
    timer = setTimeout(() => poll(), POLL_WAITING_MS);
  }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") poll(true);
  else clearTimeout(timer);
});
poll();
