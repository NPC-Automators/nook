/* Buyer–seller chat UI (2026-12-22). Text-only, EN+BN, WS + polling fallback.
   Buyer portal: floating Messages + product Chat button.
   Seller portal (seller-nook.*): inbox uses seller OTP token. */
import { getToken, getSellerToken, ensureSellerToken } from "./api.js";

const bn = () => { try { return localStorage.getItem("nook-market-store-language") === "bn"; } catch { return false; } };
const L = (en, b) => (bn() ? b : en);
const isSellerPortal = location.hostname.startsWith("seller-");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const CHIPS = [
  ["Is this in stock?", "এটা কি স্টকে আছে?"],
  ["What sizes are available?", "কি কি সাইজ আছে?"],
  ["What colors are available?", "কি কি কালার আছে?"],
  ["What is the delivery charge?", "ডেলিভারি চার্জ কত?"],
  ["Is cash on delivery available?", "ক্যাশ অন ডেলিভারি আছে কি?"],
  ["How many days for delivery?", "ডেলিভারি পেতে কত দিন লাগবে?"],
  ["Can I exchange the size?", "সাইজ বদলানো যাবে কি?"],
  ["Is the price fixed?", "দাম কি ফিক্সড?"],
];
const TEMPLATES = [
  ["Yes, it is in stock.", "হ্যাঁ, স্টকে আছে।"],
  ["Delivery charge is 60 taka inside Dhaka, 120 outside.", "ঢাকার ভেতরে ডেলিভারি ৬০ টাকা, বাইরে ১২০ টাকা।"],
  ["Cash on delivery is available.", "ক্যাশ অন ডেলিভারি আছে।"],
  ["Delivery takes 2-3 days.", "ডেলিভারি পেতে ২-৩ দিন লাগবে।"],
  ["Sorry, the price is fixed.", "দুঃখিত, দাম ফিক্সড।"],
  ["Please order on Nook so you stay protected. I cannot share my number here.", "সুরক্ষিত থাকতে Nook-এই অর্ডার করুন। এখানে নম্বর দেওয়া যাবে না।"],
];

let panel = null, currentThread = null, pollTimer = null, ws = null, lastSeq = 0;

async function api(path, opts = {}) {
  let token = getToken();
  if (isSellerPortal && path.startsWith("/api/v1/seller/")) {
    token = getSellerToken() || (await ensureSellerToken().catch(() => null));
  }
  const res = await fetch(path, {
    ...opts,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(opts.headers || {}) },
  });
  const j = await res.json().catch(() => null);
  return { status: res.status, data: j?.data, error: j?.error };
}
const base = () => (isSellerPortal ? "/api/v1/seller/chat" : "/api/v1/chat");

function ensurePanel() {
  if (panel) return panel;
  panel = document.createElement("div");
  panel.className = "nk-chat-panel";
  panel.setAttribute("role", "dialog");
  panel.innerHTML = `<div class="nk-chat-head"><span class="nk-avatar nk-chat-av" data-nk-head-av hidden></span><b></b><button aria-label="Close">×</button></div>
    <div class="nk-safety">${L("Never pay in advance outside Nook.", "Nook-এর বাইরে কখনো অগ্রিম টাকা পাঠাবেন না।")}</div>
    <div class="nk-body" style="flex:1;display:flex;flex-direction:column;min-height:0"></div>`;
  panel.querySelector("button").onclick = closePanel;
  document.body.appendChild(panel);
  return panel;
}
function closePanel() {
  panel?.remove(); panel = null; currentThread = null;
  clearInterval(pollTimer); ws?.close(); ws = null;
}
function bodyEl() { return ensurePanel().querySelector(".nk-body"); }
function setTitle(t) { ensurePanel().querySelector(".nk-chat-head b").textContent = t;
  const av = ensurePanel().querySelector("[data-nk-head-av]");
  if (av && t && t !== L("Messages", "মেসেজ")) { av.hidden = false; av.textContent = String(t).trim().slice(0, 1).toUpperCase(); }
  else if (av) av.hidden = true; }

async function openInbox() {
  if (!getToken()) {
    setTitle(L("Messages", "মেসেজ"));
    const el0 = bodyEl();
    el0.innerHTML = `<div class="nk-empty"><p>${L("Please sign in to chat with sellers.", "বিক্রেতাদের সাথে চ্যাট করতে সাইন ইন করুন।")}</p><button type="button" class="nk-signin-btn" style="background:#F45116;color:#fff;border:0;border-radius:999px;padding:10px 20px;font-weight:700;cursor:pointer">${L("Sign in", "সাইন ইন")}</button></div>`;
    el0.querySelector(".nk-signin-btn").onclick = () => {
      closePanel();
      const btn = document.querySelector('[data-account="sign-in"]');
      if (btn) btn.click(); else location.href = "/login.html";
    };
    return;
  }
  setTitle(L("Messages", "মেসেজ"));
  const el = bodyEl();
  el.innerHTML = `<div class="nk-empty">${L("Loading…", "লোড হচ্ছে…")}</div>`;
  const { data } = await api(`${base()}/threads`);
  const threads = data?.threads || [];
  if (!threads.length) {
    el.innerHTML = `<div class="nk-empty">${L("No conversations yet. Chat with a seller from any product page.", "এখনো কোনো কথোপকথন নেই। যেকোনো প্রোডাক্ট পেজ থেকে বিক্রেতার সাথে চ্যাট করুন।")}</div>`;
    return;
  }
  el.innerHTML = `<div class="nk-chat-list">${threads.map((t) => {
    const name = isSellerPortal ? (t.buyer_name || "Buyer") : t.store_name;
    const presence = t.presence === "online" || t.presence === "offline" ? t.presence : null;
    return `
    <button class="nk-thread" data-id="${t.id}">
      <span class="nk-avatar nk-chat-av">${esc(String(name || "?").trim().slice(0, 1).toUpperCase())}${t.unread ? `<span class="nk-av-badge nk-av-count">${t.unread > 99 ? "99+" : t.unread}</span>` : ""}${presence ? `<span class="nk-av-badge nk-av-presence ${presence}" aria-label="${presence}"></span>` : ""}${t.store_verified === true ? `<span class="nk-av-badge nk-av-verified"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 13 4 4L19 7"/></svg></span>` : ""}</span>
      <span style="flex:1;min-width:0"><span class="t">${esc(name)}</span>
      <span class="p" style="display:block">${esc(t.last_message_preview || "")}</span></span>
    </button>`; }).join("")}</div>`;
  el.querySelectorAll(".nk-thread").forEach((b) => b.onclick = () => openThread(b.dataset.id));
}

async function openThread(threadId, title) {
  currentThread = threadId; lastSeq = 0;
  setTitle(title || L("Chat", "চ্যাট"));
  const el = bodyEl();
  const chips = isSellerPortal ? TEMPLATES : CHIPS;
  el.innerHTML = `<div class="nk-msgs"></div>
    <div class="nk-chips" style="justify-content:flex-end">
      <button class="nk-chip nk-report">${L("Report", "রিপোর্ট করুন")}</button>
      <button class="nk-chip nk-block">${L("Block", "ব্লক করুন")}</button>
    </div>
    <div class="nk-chips">${chips.map((c, i) => `<button class="nk-chip" data-i="${i}">${esc(L(c[0], c[1]))}</button>`).join("")}</div>
    <form class="nk-composer"><textarea rows="1" maxlength="2000" placeholder="${L("Write a message…", "মেসেজ লিখুন…")}"></textarea>
    <button type="submit">${L("Send", "পাঠান")}</button></form>`;
  el.querySelector(".nk-report").onclick = async (e) => {
    const reason = prompt(L("Why are you reporting this conversation?", "কেন এই কথোপকথন রিপোর্ট করছেন?"));
    if (reason === null) return;
    const { status } = await api(`/api/v1/chat/threads/${threadId}/report`, {
      method: "POST", body: JSON.stringify({ reason: reason || "reported from chat" }),
    });
    e.target.textContent = status === 200 ? L("Reported", "রিপোর্ট হয়েছে") : L("Report failed", "রিপোর্ট ব্যর্থ");
    e.target.disabled = status === 200;
  };
  el.querySelector(".nk-block").onclick = async (e) => {
    if (!confirm(L("Block this user? They will no longer be able to message you in this conversation.",
      "এই ব্যবহারকারীকে ব্লক করবেন? তিনি এই কথোপকথনে আর মেসেজ পাঠাতে পারবেন না।"))) return;
    const { status } = await api(`/api/v1/chat/threads/${threadId}/block-user`, {
      method: "POST", body: "{}",
    });
    e.target.textContent = status === 200 ? L("Blocked", "ব্লক হয়েছে") : L("Block failed", "ব্লক ব্যর্থ");
    e.target.disabled = status === 200;
  };
  el.querySelectorAll(".nk-chip[data-i]").forEach((b) => b.onclick = () => {
    const c = chips[Number(b.dataset.i)];
    const ta = el.querySelector("textarea");
    ta.value = L(c[0], c[1]); ta.focus();
  });
  el.querySelector("form").onsubmit = async (e) => {
    e.preventDefault();
    const ta = el.querySelector("textarea");
    const text = ta.value.trim();
    if (!text) return;
    const { status, data } = await api(`${base()}/threads/${threadId}/messages`, {
      method: "POST",
      body: JSON.stringify({ body: text, client_msg_id: `${Date.now()}-${Math.random().toString(36).slice(2)}` }),
    });
    if (status === 422 && data?.blocked) {
      appendMsg({ body: text, mine: true, moderation_state: "blocked", id: data.message_id,
        reason: L(data.reason_en, data.reason_bn) });
      return; // draft kept in textarea? clear to avoid resend loop; text shown in blocked bubble
    }
    ta.value = "";
    if (data?.nudge) appendMsg({ body: L(data.nudge.reason_en, data.nudge.reason_bn), kind: "system" });
    await refreshMessages(true);
  };
  await refreshMessages(true);
  await api(`${base()}/threads/${threadId}/read`, { method: "POST", body: "{}" });
  connectWs();
  clearInterval(pollTimer);
  pollTimer = setInterval(() => { if (currentThread) refreshMessages(false); }, 8000);
}

function appendMsg(m) {
  const box = panel?.querySelector(".nk-msgs");
  if (!box) return;
  const d = document.createElement("div");
  if (m.kind === "context_product") {
    let p = {}; try { p = JSON.parse(m.body); } catch {}
    d.className = "nk-ctx";
    d.innerHTML = `${p.image_path ? `<img src="${esc(p.image_path)}" alt="">` : ""}
      <span><span class="n">${esc(p.name || "")}</span><br><span class="pr">৳${esc(p.price ?? "")}</span></span>`;
  } else if (m.kind === "system") {
    d.className = "nk-msg sys";
    d.textContent = String(m.body || "").replace(/^AUTO:/, L("Auto-reply: ", "অটো-রিপ্লাই: "));
  } else if (m.moderation_state === "blocked") {
    d.className = "nk-msg blocked";
    d.innerHTML = `${esc(m.body)}<br><small>${esc(m.reason || L("This message was blocked for your safety.", "আপনার সুরক্ষার জন্য এই মেসেজটি ব্লক করা হয়েছে।"))}</small>
      <button class="appeal">${L("This was a mistake — appeal", "এটা ভুল হয়েছে — আপিল করুন")}</button>`;
    d.querySelector(".appeal").onclick = async (e) => {
      await api(`/api/v1/chat/messages/${m.id}/appeal`, { method: "POST", body: "{}" });
      e.target.textContent = L("Appeal sent", "আপিল পাঠানো হয়েছে");
      e.target.disabled = true;
    };
  } else {
    d.className = `nk-msg ${m.mine ? "me" : "them"}`;
    d.textContent = m.body;
  }
  box.appendChild(d);
  box.scrollTop = box.scrollHeight;
}

async function refreshMessages(full) {
  if (!currentThread || !panel) return;
  const { data } = await api(`${base()}/threads/${currentThread}/messages?after_seq=${full ? 0 : lastSeq}`);
  const msgs = data?.messages || [];
  if (full) { const box = panel.querySelector(".nk-msgs"); if (box) box.innerHTML = ""; lastSeq = 0; }
  for (const m of msgs) {
    if (m.seq && m.seq <= lastSeq && !full) continue;
    appendMsg(m);
    if (m.seq) lastSeq = Math.max(lastSeq, m.seq);
  }
  if (data?.thread?.store_name && !isSellerPortal) setTitle(data.thread.store_name);
}

async function connectWs() {
  try {
    const { data } = await api(`${base()}/ws-ticket`, { method: "POST", body: "{}" });
    if (!data?.ticket) return;
    ws?.close();
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/api/v1/chat/ws?ticket=${data.ticket}`);
    ws.onopen = () => panel?.querySelector("[data-nk-head-av]")?.classList.add("nk-avatar-ring");
    ws.onmessage = (e) => {
      try {
        const v = JSON.parse(e.data);
        if (v.type === "message.created" && v.thread_id === currentThread) refreshMessages(false);
      } catch {}
    };
    ws.onclose = () => { ws = null; panel?.querySelector("[data-nk-head-av]")?.classList.remove("nk-avatar-ring"); }; // polling fallback continues
  } catch { /* polling fallback */ }
}

export async function openChatForProduct(productId) {
  if (!getToken()) { alert(L("Please sign in to chat with the seller.", "বিক্রেতার সাথে চ্যাট করতে সাইন ইন করুন।")); return; }
  const { status, data, error } = await api("/api/v1/chat/threads", {
    method: "POST", body: JSON.stringify({ product_id: productId }),
  });
  if (status !== 200 || !data?.thread_id) {
    alert(error?.message || L("Chat is not available for this product.", "এই প্রোডাক্টের জন্য চ্যাট পাওয়া যাচ্ছে না।"));
    return;
  }
  ensurePanel();
  openThread(data.thread_id, data.store_name);
}
window.NookChat = { openChatForProduct, openInbox };

function mountFab() {
  if (document.querySelector(".nk-chat-fab")) return;
  const fab = document.createElement("button");
  fab.className = "nk-chat-fab";
  fab.innerHTML = `${L("Messages", "মেসেজ")}<span class="nk-badge" hidden></span>`;
  fab.onclick = () => { ensurePanel(); openInbox(); };
  document.body.appendChild(fab);
  const update = async () => {
    if (!getToken()) return;
    const { data } = await api(`${base()}/unread-count`).catch(() => ({}));
    const badge = fab.querySelector(".nk-badge");
    if (data?.unread) { badge.hidden = false; badge.textContent = data.unread; }
    else badge.hidden = true;
  };
  update(); setInterval(update, 30000);
}

/* Product page: inject Chat button next to buy actions when a product
   view is present (URL carries product id in hash/query on this SPA). */
function productIdFromUrl() {
  const u = new URL(location.href);
  return u.searchParams.get("product") || u.searchParams.get("id")
    || (location.hash.match(/product[/=]([\w-]+)/) || [])[1] || null;
}
function injectProductChat() {
  const pid = productIdFromUrl();
  if (!pid || isSellerPortal) return;
  if (document.querySelector(".nk-product-chat-btn")) return;
  const anchor = [...document.querySelectorAll("button")].find((b) =>
    /add to cart|buy now|কার্টে|কিনুন/i.test(b.textContent || ""));
  if (!anchor?.parentElement) return;
  const btn = document.createElement("button");
  btn.className = "nk-product-chat-btn";
  btn.textContent = L("Chat with seller", "বিক্রেতার সাথে চ্যাট করুন");
  btn.onclick = () => openChatForProduct(pid);
  anchor.parentElement.insertBefore(btn, anchor);
}

const link = document.createElement("link");
link.rel = "stylesheet"; link.href = "/market-assets/chat.css";
document.head.appendChild(link);
mountFab();
injectProductChat();
new MutationObserver(() => injectProductChat()).observe(document.body, { childList: true, subtree: true });
