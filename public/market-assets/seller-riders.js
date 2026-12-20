/* Seller riders + live delivery — FROZEN V1 (2026-12-20):
   invite/list/PATCH riders, assign-rider, handover OTP (5 min),
   confirm-return, COD receipt declaration. */
import { api, getToken } from "./api.js";
import { t, storeLanguage, updateLanguage } from "./store-language.js";

const app = document.getElementById("app");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
document.getElementById("lang-btn").textContent = storeLanguage() === "bn" ? "English" : "বাংলা";
document.getElementById("lang-btn").onclick = () => {
  updateLanguage(storeLanguage() === "bn" ? "en" : "bn");
  location.reload();
};

let riders = [], deliveries = [], otpShown = null;

function render() {
  if (!getToken()) {
    app.innerHTML = `<p>${t("Sign in as a seller first.", "আগে বিক্রেতা হিসেবে সাইন ইন করুন।")}</p>
      <p><a href="/commerce.html?view=seller">${t("Seller Center", "সেলার সেন্টার")}</a></p>`;
    return;
  }
  const active = riders.filter((r) => r.status === "active");
  app.innerHTML = `<h1>${t("Riders & live delivery", "রাইডার ও লাইভ ডেলিভারি")}</h1>
  <section class="card"><h2>${t("Invite a rider", "রাইডার আমন্ত্রণ জানান")}</h2>
    <p class="muted">${t("The rider signs in with this email and accepts the invitation. One account works as buyer, seller and rider.",
      "রাইডার এই ইমেইল দিয়ে সাইন ইন করে আমন্ত্রণ গ্রহণ করবেন। এক অ্যাকাউন্টেই ক্রেতা, বিক্রেতা ও রাইডার হওয়া যায়।")}</p>
    <input id="inv-email" type="email" placeholder="${t("Rider email", "রাইডারের ইমেইল")}">
    <input id="inv-name" placeholder="${t("Display name", "প্রদর্শিত নাম")}">
    <input id="inv-phone" placeholder="${t("Phone (shown to buyer)", "ফোন (ক্রেতা দেখতে পাবেন)")}">
    <select id="inv-vehicle">
      <option value="motorcycle">${t("Motorcycle", "মোটরসাইকেল")}</option>
      <option value="bicycle">${t("Bicycle", "সাইকেল")}</option>
      <option value="car">${t("Car", "গাড়ি")}</option>
      <option value="van">${t("Van", "ভ্যান")}</option>
      <option value="walking">${t("Walking", "হেঁটে")}</option>
      <option value="other">${t("Other", "অন্যান্য")}</option>
    </select>
    <button id="inv-btn" type="button">${t("Send invitation", "আমন্ত্রণ পাঠান")}</button>
    <p class="err" id="inv-err"></p></section>

  <section class="card"><h2>${t("My riders", "আমার রাইডার")}</h2>
    ${riders.length ? riders.map((r) => `<p><strong>${esc(r.display_name)}</strong>
      · ${esc(r.invited_email)} · ${esc(r.status)} ${r.phone ? `· ${esc(r.phone)}` : ""}
      ${r.status === "active" ? `<button class="ghost" data-patch="${esc(r.id)}" data-status="suspended" type="button">${t("Suspend", "স্থগিত করুন")}</button>` : ""}
      ${r.status === "suspended" ? `<button class="ghost" data-patch="${esc(r.id)}" data-status="active" type="button">${t("Reactivate", "আবার চালু করুন")}</button>` : ""}
      </p>`).join("")
      : `<p class="muted">${t("No riders yet.", "এখনো কোনো রাইডার নেই।")}</p>`}</section>

  <section class="card"><h2>${t("Assign a rider to an order", "অর্ডারে রাইডার দিন")}</h2>
    <p class="muted">${t("Order must be confirmed. Copy the order ID from Seller Center orders.",
      "অর্ডার নিশ্চিত থাকতে হবে। সেলার সেন্টারের অর্ডার থেকে অর্ডার ID কপি করুন।")}</p>
    <input id="as-order" placeholder="${t("Order ID", "অর্ডার ID")}">
    <select id="as-rider">${active.map((r) =>
      `<option value="${esc(r.id)}">${esc(r.display_name)}</option>`).join("")}</select>
    <button id="as-btn" type="button" ${active.length ? "" : "disabled"}>${t("Assign rider", "রাইডার দিন")}</button>
    <p class="err" id="as-err"></p></section>

  <section class="card"><h2>${t("Deliveries", "ডেলিভারি")}</h2>
    ${otpShown ? `<p class="muted">${t("Handover OTP — tell the rider this code when handing over the parcel. It expires soon and works once.",
      "হ্যান্ডওভার OTP — পার্সেল দেওয়ার সময় রাইডারকে এই কোডটি বলুন। এটি শীঘ্রই মেয়াদোত্তীর্ণ হবে এবং একবারই কাজ করবে।")}</p>
      <p class="otp">${esc(otpShown)}</p>` : ""}
    ${deliveries.length ? deliveries.map((d) => `<p>
      <strong>${esc(d.order_number)}</strong> · ${esc(d.rider_display_name)}
      · ${esc(d.status)} · COD ৳${esc(d.cod_expected_taka ?? d.cod_amount_taka)} · ${esc(d.cod_status ?? "")}
      ${d.status === "assigned" ? `<button class="ghost" data-otp="${esc(d.id)}" type="button">
        ${t("Handover OTP", "হ্যান্ডওভার OTP")}</button>` : ""}
      ${d.status === "returning" ? `<button class="ghost" data-confirm-return="${esc(d.id)}" type="button">
        ${t("Confirm parcel returned", "পার্সেল ফেরত নিশ্চিত করুন")}</button>` : ""}
      ${d.status === "delivered" && d.cod_status !== "received" ? `
        <input data-cod-received="${esc(d.id)}" type="number" min="0"
          placeholder="${t("COD received (৳)", "প্রাপ্ত COD (৳)")}">
        <button class="ghost" data-cod-receipt="${esc(d.id)}" type="button">
        ${t("Confirm COD received", "COD প্রাপ্তি নিশ্চিত করুন")}</button>` : ""}
    </p>`).join("") : `<p class="muted">${t("No deliveries yet.", "এখনো কোনো ডেলিভারি নেই।")}</p>`}
    <p class="err" id="dl-err"></p></section>`;

  document.getElementById("inv-btn").onclick = async () => {
    const err = document.getElementById("inv-err"); err.textContent = "";
    try {
      await api("/api/v1/seller/riders/invite", { method: "POST", body: {
        email: document.getElementById("inv-email").value.trim(),
        display_name: document.getElementById("inv-name").value.trim() || null,
        phone: document.getElementById("inv-phone").value.trim() || null,
        vehicle_type: document.getElementById("inv-vehicle").value,
      }});
      load();
    } catch (e) { err.textContent = e.message || String(e); }
  };
  const asBtn = document.getElementById("as-btn");
  if (asBtn) asBtn.onclick = async () => {
    const err = document.getElementById("as-err"); err.textContent = "";
    try {
      await api(`/api/v1/seller/orders/${document.getElementById("as-order").value.trim()}/assign-rider`,
        { method: "POST", headers: { "Idempotency-Key": crypto.randomUUID() },
          body: { store_rider_id: document.getElementById("as-rider").value } });
      load();
    } catch (e) { err.textContent = e.message || String(e); }
  };
  app.querySelectorAll("[data-patch]").forEach((b) => b.onclick = async () => {
    try {
      await api(`/api/v1/seller/riders/${b.dataset.patch}`,
        { method: "PATCH", body: { status: b.dataset.status } });
      load();
    } catch (e) { document.getElementById("dl-err").textContent = e.message || String(e); }
  });
  app.querySelectorAll("[data-confirm-return]").forEach((b) => b.onclick = async () => {
    try {
      await api(`/api/v1/seller/deliveries/${b.dataset.confirmReturn}/confirm-return`,
        { method: "POST", headers: { "Idempotency-Key": crypto.randomUUID() }, body: {} });
      load();
    } catch (e) { document.getElementById("dl-err").textContent = e.message || String(e); }
  });
  app.querySelectorAll("[data-cod-receipt]").forEach((b) => b.onclick = async () => {
    try {
      const input = app.querySelector(`[data-cod-received="${b.dataset.codReceipt}"]`);
      await api(`/api/v1/seller/deliveries/${b.dataset.codReceipt}/cod-receipt`,
        { method: "POST", headers: { "Idempotency-Key": crypto.randomUUID() },
          body: { amount_taka: Number(input.value || 0) } });
      load();
    } catch (e) { document.getElementById("dl-err").textContent = e.message || String(e); }
  });
  app.querySelectorAll("[data-otp]").forEach((b) => b.onclick = async () => {
    try {
      const res = await api(`/api/v1/seller/deliveries/${b.dataset.otp}/handover-otp`,
        { method: "POST", body: {} });
      otpShown = res.otp;
      render();
    } catch (e) {
      document.getElementById("dl-err").textContent = e.message || String(e);
    }
  });
}

async function load() {
  if (!getToken()) { render(); return; }
  try {
    const [r, d] = await Promise.all([
      api("/api/v1/seller/riders"),
      api("/api/v1/seller/deliveries"),
    ]);
    riders = r.items ?? [];
    deliveries = d.items ?? [];
    render();
  } catch (e) {
    app.innerHTML = `<p class="err">${esc(e.message || e)}</p>`;
  }
}
load();
