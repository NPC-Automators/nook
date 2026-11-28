import { stockFor } from "./discovery.js";
import { products as catalogProducts } from "./catalog.js";
import { departments, departmentMap } from "./taxonomy.js";
import {
  esc,
  url,
  cash,
  image,
  productImage,
  read,
  write,
  recordId,
  categoryName,
  sellerStoreId,
  stores as baseStores,
  reviews as storeReviews,
  quoteStatus,
  updateQuote,
  returnStatus,
  returnStatuses,
  normalizePromoCode,
  validPromoCode,
  merchantListings,
} from "./suite-data.js";

/* Phase 3E — Seller Center. Frontend-only demo state lives in localStorage
   under the nook-market- prefix (see SELLER-SPEC.md §24). */

const BD_PHONE = /^01[3-9]\d{8}$/;
const SLUG_RE = /^[a-z0-9-]+$/;
const PAYOUT_METHODS = ["bKash", "Nagad", "Bank transfer"];
const CITIES = ["Dhaka", "Chattogram", "Sylhet", "Rajshahi", "Khulna", "Barishal", "Rangpur", "Mymensingh", "Other district"];
const COURIERS = ["Pathao", "Steadfast", "RedX"];
const ORDER_STATUSES = ["Awaiting payment", "Unfulfilled", "Processing", "Shipped", "Delivered", "Completed", "Cancelled", "Refund requested", "Returned"];
/* Order state machine (F4-03): only these transitions are legal. Terminal
   states (Completed, Cancelled, Returned) accept nothing. */
const ORDER_TRANSITIONS = {
  "Awaiting payment": ["Unfulfilled", "Cancelled"],
  Unfulfilled: ["Processing", "Shipped", "Cancelled"],
  Processing: ["Shipped", "Cancelled"],
  Shipped: ["Delivered"],
  Delivered: ["Completed", "Refund requested"],
  Completed: [],
  Cancelled: [],
  "Refund requested": ["Returned", "Completed"],
  Returned: [],
};
const orderTransitionsFrom = (status) => [status, ...(ORDER_TRANSITIONS[status] ?? [])];
const FULFILLMENT = ["Unfulfilled", "Processing", "Shipped", "Delivered"];
const BUYERS = [
  ["Tanvir H.", "Dhaka"],
  ["Nusrat J.", "Chattogram"],
  ["Rafid K.", "Sylhet"],
  ["Mehjabin S.", "Dhaka"],
  ["Arif B.", "Rajshahi"],
  ["Sadia R.", "Dhaka"],
];

const groups = [
  ["Overview", [["overview", "Overview"], ["notifications", "Notifications"]]],
  [
    "Selling",
    [
      ["products", "Products"],
      ["inventory", "Inventory"],
      ["orders", "Orders"],
      ["returns", "Returns & disputes"],
      ["drafts", "Draft orders"],
      ["abandoned", "Abandoned checkouts"],
    ],
  ],
  [
    "Customers",
    [
      ["messages", "Messages"],
      ["customers", "Customers"],
      ["reviews", "Reviews"],
    ],
  ],
  [
    "Growth",
    [
      ["analytics", "Analytics"],
      ["promotions", "Promotions"],
      ["marketing", "Marketing"],
      ["discounts", "Coupons"],
      ["campaigns", "Campaigns"],
      ["affiliate", "Affiliate & partners"],
    ],
  ],
  [
    "Store",
    [
      ["store-profile", "Store profile"],
      ["store-categories", "Store categories"],
      ["collections", "Collections"],
      ["content", "Content"],
      ["markets", "Markets"],
    ],
  ],
  [
    "Business",
    [
      ["finances", "Finances & payouts"],
      ["shipping", "Shipping & delivery"],
      ["payments", "Payments"],
      ["performance", "Performance"],
      ["staff", "Users & permissions"],
      ["domains", "Domains"],
      ["settings", "Settings"],
    ],
  ],
  [
    "Sales channels",
    [
      ["online-store", "Online Store"],
      ["pos", "Point of Sale"],
      ["b2b", "Wholesale & B2B"],
      ["apps", "Apps"],
    ],
  ],
  [
    "Help",
    [
      ["guides", "Seller guides & policies"],
      ["ds-centre", "DS Centre"],
      ["developer", "Developer & API"],
    ],
  ],
];
const labels = Object.fromEntries(groups.flatMap(([, tabs]) => tabs));
const route = (tab, extra = {}) => url("seller", { tab, ...extra });
const btn = (label, action, value) =>
  `<button class="quiet" type="button" data-do="${action}" data-value="${esc(value)}">${esc(label)}</button>`;
const badge = (label, red = false) =>
  `<span class="suite-badge ${red ? "red" : ""}">${esc(label)}</span>`;
const table = (heads, rows) =>
  `<div class="table-wrap"><table class="commerce-table"><thead><tr>${heads.map((h) => "<th>" + esc(h) + "</th>").join("")}</tr></thead><tbody>${rows.map((row) => "<tr>" + row.map((c) => "<td>" + c + "</td>").join("") + "</tr>").join("")}</tbody></table></div>`;
const blank = (name) => `<p class="muted">No ${esc(name.toLowerCase())} yet.</p>`;
const resultCount = (count) => count + (count === 1 ? " result" : " results");
const list = (name) => read("seller-" + name, []);
const orderData = () => read("orders", []);
const returnTransitions = {
  Requested: ["Approved", "Declined"],
  Approved: ["Received"],
  Declined: [],
  Received: [],
};
const orderStatus = (order, statuses) => statuses[order.id] ?? FULFILLMENT[0];
const listings = () => [
  ...merchantListings().map((item) => ({ ...item, draft: !item.published })),
  ...catalogProducts,
];
const sellerListings = () => list("products");
const todayStr = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
const daysAgo = (n) => {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString();
};
const fmtDate = (iso) =>
  new Date(iso).toLocaleDateString("en-BD", { timeZone: "Asia/Dhaka" });
const download = (filename, text, type = "text/csv") => {
  const blob = new Blob([text], { type });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
};
/* File picker that stores a demo data URL into a hidden field of the same
   form (static demo: no upload, file never leaves the browser). */
const uploadField = (name, label) =>
  `<label>${esc(label)}<input type="hidden" name="${name}"><input type="file" accept="image/*" onchange="var f=this.files[0];if(!f)return;if(f.size>300000){alert('Image too large for the demo — pick a smaller file (under 300 KB).');this.value='';return}var r=new FileReader();r.onload=function(){var h=this.closest('label').querySelector('input[type=hidden]');if(h)h.value=r.result}.bind(r);r.readAsDataURL(f)"><small class="muted">Demo only — stored in your browser, max 300 KB.</small></label>`;

/* ---------- stores / multi-store ---------- */
const registeredStores = () => read("seller-registered-stores", []);
const activeStoreId = () => read("seller-active-store", sellerStoreId);
const activeStore = () => {
  const id = activeStoreId();
  const reg = registeredStores().find((s) => s.id === id);
  if (reg) return reg;
  const base = baseStores.find((s) => s.id === id) ?? baseStores[0];
  const profile = read("seller-profile", null);
  return { ...base, type: profile?.storeType ?? "Marketplace Store" };
};
const storeInitials = (name) =>
  name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("") || "NK";
/* Per-store payout/contact details (F4-05): a registered store carries its
   own payout method, payout detail, email and phone on its record. The
   legacy single global "seller-profile" is only the fallback for the
   default Urban store. */
const storeProfile = (storeId) => {
  const reg = registeredStores().find((s) => s.id === storeId);
  if (reg) return { payoutMethod: reg.payoutMethod, payoutDetail: reg.payoutDetail, email: reg.email, phone: reg.phone };
  return read("seller-profile", null);
};
/* Demo store reputation, stable per store — same formula as suite.js
   storeRating/storeStats, so the profile card matches the PDP store card. */
const hashStr = (s) => {
  let h = 0;
  for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
};
const storeStats = (store) => {
  const h = hashStr(store.id);
  return { feedback: 82 + (h % 17), followers: 120 + (h % 2300) };
};
const storeRating = (store) => (storeStats(store).feedback / 20).toFixed(1);
const stars = (rating) =>
  "★".repeat(Math.round(rating)) + "☆".repeat(Math.max(0, 5 - Math.round(rating)));
/* Seller dispute response window (F4-07): 3 days from when the dispute
   was opened. */
const disputeDeadline = (d) => {
  const at = Date.parse(d.at ?? d.messages?.[0]?.at ?? "");
  return Number.isFinite(at) ? new Date(at + 3 * 864e5) : null;
};
/* All catalogue product coupon codes — seller codes may not collide with
   them (F3-09). */
const productCouponCodes = () =>
  new Set(catalogProducts.filter((p) => p.coupon?.code).map((p) => normalizePromoCode(p.coupon.code)));
/* A name with no Latin letters (e.g. Bangla-only) has no slug to derive —
   fall back to a unique generated slug instead of the shared literal
   "my-store", which blocked every second such store. */
const slugify = (name) =>
  name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) ||
  "store-" + Math.random().toString(36).slice(2, 8);
/* A slug is the store's id in every lookup (storefront, switcher, sidebar),
   so it must be unique against base-store ids/slugs as well as registered
   stores — not just the display name. */
const slugIsTaken = (slug) =>
  [...baseStores.map((s) => s.id.toLowerCase()), ...baseStores.map((s) => (s.slug ?? "").toLowerCase()), ...registeredStores().map((s) => s.id.toLowerCase()), ...registeredStores().map((s) => (s.slug ?? "").toLowerCase())].includes((slug || "").toLowerCase());

/* ---------- seed data (SELLER-SPEC §23) ---------- */
function seedAll() {
  if (read("seller-seeded", false)) return;
  const pick = (re) =>
    catalogProducts.find((p) => re.test(p.name)) ?? catalogProducts[0];
  const itemsFor = (i) => {
    const pool = [
      [pick(/sneaker|shoe/i), 1],
      [pick(/kurta/i), 1],
      [pick(/watch/i), 1],
      [pick(/headphone|earbud/i), 2],
      [pick(/bag|backpack/i), 1],
      [pick(/t-shirt|tshirt/i), 2],
    ];
    return [pool[i % pool.length], pool[(i + 2) % pool.length]].slice(0, 1 + (i % 2));
  };
  const statuses = ["Unfulfilled", "Unfulfilled", "Unfulfilled", "Processing", "Processing", "Shipped", "Shipped", "Shipped", "Delivered", "Delivered", "Delivered", "Completed"];
  const payments = ["bKash", "bKash", "bKash", "bKash", "bKash", "Nagad", "Nagad", "Nagad", "Cash on delivery", "Cash on delivery", "Cash on delivery", "Card"];
  const mockOrders = Array.from({ length: 12 }, (_, i) => {
    const [buyer, city] = BUYERS[i % BUYERS.length];
    const items = itemsFor(i).map(([p, q]) => [p.id, q]);
    const sub = items.reduce((s, [id, q]) => s + (catalogProducts.find((p) => p.id === id)?.price ?? 500) * q, 0);
    const total = sub + (city === "Dhaka" ? 60 : 120);
    return {
      id: "NK-" + (1001 + i),
      buyer, city,
      phone: "01" + (300000000 + i * 1379131),
      address: (12 + i) + " Lake Road, " + city,
      items, total, payment: payments[i],
      createdAt: daysAgo([0, 0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 13][i]),
      status: statuses[i],
    };
  });
  write("seller-mock-orders", mockOrders);
  const statusMap = {};
  mockOrders.forEach((o) => { statusMap[o.id] = o.status; });
  write("seller-order-status", { ...statusMap, ...read("seller-order-status", {}) });
  write("seller-order-tracking", {
    "NK-1006": { courier: "Pathao", tracking: "TRK88412093", shippedAt: daysAgo(4) },
    "NK-1007": { courier: "Steadfast", tracking: "SF77120934", shippedAt: daysAgo(3) },
    "NK-1008": { courier: "RedX", tracking: "RX55201987", shippedAt: daysAgo(2) },
  });
  write("seller-messages", [
    { id: "TH-1", buyer: "Nusrat J.", orderId: "NK-1004", unread: true, messages: [
      { from: "buyer", text: "Is the kurta true to size? I usually wear M.", at: daysAgo(0) },
      { from: "buyer", text: "Also, does it shrink after washing?", at: daysAgo(0) } ] },
    { id: "TH-2", buyer: "Tanvir H.", orderId: "NK-1002", unread: true, messages: [
      { from: "buyer", text: "When will my order arrive? I paid by bKash yesterday.", at: daysAgo(1) } ] },
    { id: "TH-3", buyer: "Rafid K.", orderId: "NK-1006", unread: false, messages: [
      { from: "buyer", text: "Thanks, received in good condition.", at: daysAgo(3) },
      { from: "seller", text: "Glad to hear it — enjoy!", at: daysAgo(3) } ] },
    { id: "TH-4", buyer: "Sadia R.", orderId: "NK-1010", unread: false, messages: [
      { from: "buyer", text: "Do you have this in blue?", at: daysAgo(2) },
      { from: "seller", text: "Yes — blue is in stock in sizes S to XL.", at: daysAgo(2) } ] },
  ]);
  write("seller-returns", [
    { order: "NK-1007", reason: "Size issue", status: "Requested", refund: 1992, photos: "Buyer attached 2 photos", at: daysAgo(1) },
    { order: "NK-1003", reason: "Changed mind", status: "Approved", refund: 3112, photos: "", at: daysAgo(4) },
  ]);
  write("seller-disputes", [
    { id: "DSP-1", orderId: "NK-1009", buyer: "Mehjabin S.", reason: "Item not as described", status: "Open",
      messages: [{ from: "buyer", text: "The colour is much darker than the photos.", at: daysAgo(1) }] },
  ]);
  write("seller-payouts", [
    { id: "PY-2026-1136", method: "Bank transfer", amount: 15200, status: "Completed", at: daysAgo(11), ref: "PY-2026-1136" },
    { id: "PY-2026-1138", method: "bKash", amount: 18400, status: "Completed", at: daysAgo(8), ref: "PY-2026-1138" },
    { id: "PY-2026-1140", method: "Nagad", amount: 12750, status: "Completed", at: daysAgo(4), ref: "PY-2026-1140" },
    { id: "PY-2026-1141", method: "bKash", amount: 9320, status: "Pending", at: daysAgo(2), ref: "PY-2026-1141" },
  ]);
  write("seller-balance", { available: 42350, pending: 18720 });
  const days = Array.from({ length: 30 }, (_, i) => {
    const d = new Date();
    d.setDate(d.getDate() - (29 - i));
    const weekend = [5, 6].includes(d.getDay());
    const wave = Math.abs(Math.sin(i * 1.7)) ;
    return {
      date: d.toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" }),
      sales: Math.round((weekend ? 18500 : 9200) * (0.35 + wave * 0.65) + (i % 5) * 420),
      orders: Math.round((weekend ? 14 : 7) * (0.4 + wave * 0.6) + (i % 3)),
      visitors: Math.round((weekend ? 1500 : 800) * (0.5 + wave * 0.5) + (i % 7) * 37),
    };
  });
  write("seller-analytics", { days });
  write("seller-customers", BUYERS.map(([name, city], i) => {
    const mine = mockOrders.filter((o) => o.buyer === name);
    const spent = mine.reduce((s, o) => s + o.total, 0);
    return { name, city, orders: mine.length, spent, lastOrder: mine[0]?.createdAt ?? daysAgo(6),
      segment: spent >= 20000 ? "VIP" : mine.length >= 2 ? "Regular" : "New", notes: "" };
  }));
  write("seller-notifications", [
    { id: "NT-1", text: "New order NK-1012 from Sadia R. — ৳2,340", tab: "orders", at: daysAgo(0), read: false },
    { id: "NT-2", text: "Nusrat J. sent a message about order NK-1004", tab: "messages", at: daysAgo(0), read: false },
    { id: "NT-3", text: "Return requested for order NK-1007 (Size issue)", tab: "returns", at: daysAgo(1), read: false },
    { id: "NT-4", text: "Payout PY-2026-1141 (৳9,320) is pending", tab: "finances", at: daysAgo(2), read: true },
    { id: "NT-5", text: "Nook Big Sale nominations close Dec 1 — 5 products can be nominated", tab: "campaigns", at: daysAgo(2), read: true },
    { id: "NT-6", text: "2 products are low on stock", tab: "inventory", at: daysAgo(2), read: true },
    { id: "NT-7", text: "Tanvir H. asked about order NK-1002", tab: "messages", at: daysAgo(1), read: false },
    { id: "NT-8", text: "Payout PY-2026-1140 (৳12,750) completed via Nagad", tab: "finances", at: daysAgo(4), read: true },
  ]);
  write("seller-shipping-templates", [
    { id: "TPL-STD", name: "Standard", zones: [{ zone: "Dhaka", rate: 60, window: "1–2 days" }, { zone: "Outside Dhaka", rate: 120, window: "2–4 days" }], freeOver: 2000, isDefault: true },
    { id: "TPL-EXP", name: "Express", zones: [{ zone: "Dhaka", rate: 120, window: "Same day" }, { zone: "Outside Dhaka", rate: 200, window: "1–2 days" }], freeOver: 0, isDefault: false },
  ]);
  write("seller-affiliate", { code: "NOOK-UT-2026", earned: 400, referrals: [
    { name: "Rafi Traders", at: daysAgo(9), status: "Paid" },
    { name: "Dhaka Fashion Hub", at: daysAgo(6), status: "First listing" },
    { name: "Chittagong Crafts", at: daysAgo(2), status: "Signed up" } ] });
  if (!read("seller-discounts", []).length)
    write("seller-discounts", [
      { id: "REC-WELCOME", f0: "WELCOME10", f1: 10, f2: 1000, active: true, used: 14, start: daysAgo(20), end: daysAgo(-10), limit: 100, scope: "Store coupon", store: sellerStoreId },
      { id: "REC-EID", f0: "EID20", f1: 20, f2: 3000, active: true, used: 6, start: daysAgo(15), end: daysAgo(-20), limit: 50, scope: "Store coupon", store: sellerStoreId },
    ]);
  write("seller-promotions", { sales: [], bundles: [{ id: "BND-1", name: "Buy 2 get 10% off", qty: 2, off: 10, products: [] }], campaigns: [] });
  write("seller-store", read("seller-store", { logo: "", logoColor: "#181818", banner: "black", announcement: "Eid Sale — up to 40% off storewide", announcementUntil: daysAgo(-7), featured: [], storeCategories: [{ id: "CAT-NEW", name: "New In", products: [] }, { id: "CAT-U1000", name: "Under ৳1,000", products: [] }], vacationUntil: "" }));
  write("seller-stock-history", read("seller-stock-history", {}));
  write("seller-seeded", true);
}
const allOrders = () => {
  const local = orderData().map((o) => ({ ...o, buyer: o.buyer ?? "Demo buyer", source: "local" }));
  const mock = read("seller-mock-orders", []);
  const ids = new Set(local.map((o) => o.id));
  return [...local, ...mock.filter((o) => !ids.has(o.id))].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
};
const inboxThreads = () => {
  const threads = read("seller-messages", []);
  const drafts = read("messages", []).filter((m) => m.supplier === activeStoreId() || m.supplier === sellerStoreId);
  let changed = false;
  for (const d of drafts) {
    if (!threads.some((t) => t.id === "TH-DRAFT-" + d.id)) {
      threads.unshift({ id: "TH-DRAFT-" + d.id, buyer: "Buyer (from storefront)", orderId: "—", unread: true,
        messages: [{ from: "buyer", text: d.message, at: new Date().toISOString() }] });
      changed = true;
    }
  }
  if (changed) write("seller-messages", threads);
  return threads;
};
const qualityScore = (p) => {
  let score = 0;
  const hints = [];
  if (p.name) score += 20; else hints.push("Add a product title");
  if ((p.photos?.length ?? 0) >= 3 || p.photo) score += 25; else hints.push("Add " + (3 - (p.photos?.length ?? 0)) + " more photos to reach Good");
  if ((p.description ?? "").length >= 50) score += 20; else hints.push("Write a description of at least 50 characters");
  if ((p.specs?.length ?? 0) >= 3) score += 20; else hints.push("Add at least 3 specification rows");
  if ((p.variants?.length ?? 0) > 0) score += 15; else hints.push("Add size or colour variants");
  return { score, label: score >= 80 ? "Good" : score >= 50 ? "Fair" : "Needs work", hint: hints[0] ?? "Listing looks good." };
};

/* ---------- generic record tabs kept from before ---------- */
const configurations = {
  drafts: {
    intro: "Prepare an order before confirming it.",
    action: "Create draft order",
    fields: [["Name", "text"], ["Email (optional)", "text"], ["Amount (BDT)", "number"]],
  },
  collections: {
    intro: "Group products into collections shoppers can browse.",
    action: "Create collection",
    fields: [["Collection name", "text"], ["Description", "textarea"]],
  },
  content: {
    intro: "Draft storefront pages and articles.",
    action: "Create content",
    fields: [["Title", "text"], ["Body", "textarea"]],
  },
  markets: {
    intro: "Set up audience, currency, and availability by market.",
    action: "Add market",
    fields: [["Market name", "text"], ["Currency", "text"], ["Region", "text"]],
  },
  "online-store": {
    intro: "Edit the storefront in this browser.",
    action: "Edit storefront",
    singleton: true,
    fields: [["Storefront name", "text"], ["Headline", "text"], ["Store description", "textarea"]],
  },
  pos: {
    intro: "Set up in-person sales locations.",
    action: "Add retail location",
    fields: [["Location name", "text"], ["Address", "text"]],
  },
  apps: {
    intro: "Review proposed connections and app permissions.",
    action: "Add an app plan",
    fields: [["App name", "text"], ["Purpose", "textarea"]],
  },
};

/* ---------- shell ---------- */
export function sellerPage(params) {
  seedAll();
  const tab = params.get("tab");
  const current = Object.hasOwn(labels, tab) ? tab : "overview";
  const query = params.get("adminq")?.slice(0, 120).trim();
  const title = query ? "Search Seller Center" : labels[current];
  const store = activeStore();
  const storeExtras = read("seller-store", {});
  const welcome = read("seller-welcome", false);
  if (welcome) write("seller-welcome", false);
  const owned = [baseStores.find((s) => s.id === sellerStoreId), ...registeredStores()];
  const unread = read("seller-notifications", []).filter((n) => !n.read).length;
  return `<div class="seller-layout"><aside class="surface seller-sidebar" aria-label="Seller Center navigation"><div class="seller-brand"><span class="seller-avatar" ${storeExtras.logo ? `style="background-image:url('${esc(storeExtras.logo)}');background-size:cover;color:transparent"` : ""}>${esc(store.initial ?? storeInitials(store.name))}</span><div><strong>${esc(store.name)}</strong><small>${esc(store.type ?? "Marketplace Store")} · ★ 4.8 · 1,240 followers</small><small><a href="${url("store", { id: store.id })}">View storefront ↗</a>${owned.length > 1 ? ` · <a href="#" data-do="seller-switch-store" data-value="">Switch store</a>` : ""}</small></div></div>${groups.map(([gtitle, tabs]) => `<nav aria-label="${gtitle}"><p>${gtitle}</p>${tabs.map(([id, name]) => `<a href="${route(id)}" aria-current="${id === current ? "page" : "false"}">${name}${id === "messages" && inboxThreads().some((t) => t.unread) ? " ●" : ""}${id === "notifications" && unread ? ` (${unread})` : ""}</a>`).join("")}</nav>`).join("")}<p class="muted seller-side-foot"><a href="${url("seller-register")}">+ Open a store</a></p></aside><section class="seller-content"><div class="suite-heading"><div><h1>${title}</h1><p>${esc(store.name)} · Manage your store in this demo workspace.</p></div><div class="pdp-shortcuts"><a class="quiet" href="${route("notifications")}">🔔 Notifications${unread ? ` (${unread})` : ""}</a><a class="quiet" href="/">View marketplace ↗</a></div></div>${welcome ? `<p class="seller-welcome">Welcome to Nook! Your store is live in this demo.</p>` : ""}<form class="seller-filters seller-search" action="/commerce.html" role="search" aria-label="Seller Center search"><input type="hidden" name="view" value="seller"><label>Search Seller Center<input type="search" name="adminq" value="${esc(query)}" placeholder="Products, orders, messages, coupons or payouts" maxlength="120" required></label><button class="solid" type="submit">Search workspace</button></form>${query ? adminSearch(query) : content(current, params)}</section></div>`;
}

function adminSearch(query) {
  const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const rows = [
    ...Object.entries(labels).map(([id, name]) => ["Navigation", name, route(id)]),
    ...listings().map((entry) => ["Product", entry.name, entry.draft ? route("products") : url("product", { id: entry.id }), entry.id]),
    ...allOrders().map((order) => ["Order", order.id + " · " + (order.buyer ?? ""), url("seller", { tab: "orders", q: order.id }), order.city]),
    ...read("quotes", []).map((request) => ["Sourcing", request.id + " · " + request.product, route("b2b")]),
    ...inboxThreads().map((t) => ["Message", t.buyer + " · " + (t.orderId ?? ""), route("messages", { thread: t.id })]),
    ...list("discounts").map((d) => ["Coupon", String(d.f0 ?? ""), route("discounts")]),
    ...read("seller-payouts", []).map((p) => ["Payout", p.id + " · " + p.method, route("finances")]),
  ].filter(([type, name, , hint]) => {
    const text = [type, name, hint].join(" ").toLowerCase();
    return tokens.every((token) => text.includes(token));
  });
  return `<section class="surface pad"><div class="small-heading"><h2>Results for “${esc(query)}”</h2><span>${resultCount(rows.length)}</span></div>${
    rows.length
      ? table(["Type", "Result"], rows.slice(0, 30).map(([type, name, path]) => [esc(type), `<a href="${path}">${esc(name)} ↗</a>`]))
      : "<p class='muted'>No matches. Try a product name, order ID, or seller section.</p>"
  }${rows.length > 30 ? "<p class='muted'>Showing the first 30 matches.</p>" : ""}</section>`;
}

/* ---------- registration (5 steps, SELLER-SPEC §3) ---------- */
export function sellerRegisterPage(params) {
  seedAll();
  const step = Math.min(5, Math.max(1, Number(params.get("step") || 1) || 1));
  const draft = read("seller-register-draft", {});
  const steps = ["Account", "Store type", "Agreement", "Store info", "Payout & setup"];
  const pill = `<div class="seller-steps" role="list">${steps.map((s, i) => `<span role="listitem" class="${i + 1 === step ? "on" : i + 1 < step ? "done" : ""}">${i + 1}. ${s}</span>`).join("")}</div>`;
  /* Back submits the current step's form with intent=back (formNoValidate,
     so empty required fields don't block it) — the submit handler saves
     the draft before navigating, so typed data is never lost. */
  const back = step > 1 ? `<button type="button" class="quiet" onclick="var f=this.closest('section').querySelector('form');var b=document.createElement('button');b.type='submit';b.name='intent';b.value='back';b.formNoValidate=true;b.style.display='none';f.append(b);b.click()">← Back</button>` : "";
  let body = "";
  if (step === 1) body = `<form class="suite-form" data-form="seller-register"><input type="hidden" name="step" value="1">
    <label>Full name<input name="name" required maxlength="80" value="${esc(draft.name ?? "")}"></label>
    <label>Email<input name="email" type="email" required maxlength="120" value="${esc(draft.email ?? "")}"></label>
    <label>Phone (BD mobile)<input name="phone" required maxlength="11" placeholder="01XXXXXXXXX" value="${esc(draft.phone ?? "")}"></label>
    <label>Password<input name="password" type="password" required minlength="8" maxlength="80" value="${esc(draft.password ?? "")}"><small class="muted">Demo only — this password is stored in your browser, never sent to a server.</small></label>
    <fieldset><legend>Seller type</legend><label class="facet-check"><input type="radio" name="sellerType" value="Individual" ${draft.sellerType !== "Business" ? "checked" : ""}> Individual</label><label class="facet-check"><input type="radio" name="sellerType" value="Business" ${draft.sellerType === "Business" ? "checked" : ""}> Business</label></fieldset>
    <button class="solid">Continue →</button></form>`;
  else if (step === 2) body = `<form class="suite-form" data-form="seller-register"><input type="hidden" name="step" value="2">
    <label class="seller-type-card"><input type="radio" name="storeType" value="Nook Direct Store" ${draft.storeType !== "Marketplace Store" ? "checked" : ""}><strong>Nook Direct Store</strong><span class="muted">Own warehouse + fast delivery.</span></label>
    <label class="seller-type-card"><input type="radio" name="storeType" value="Marketplace Store" ${draft.storeType === "Marketplace Store" ? "checked" : ""}><strong>Marketplace Store</strong><span class="muted">Standard — zero listing fee, low commission.</span></label>
    <p class="muted">Pick carefully — the wrong type may need a fresh application.</p>
    <button class="solid">Continue →</button></form>`;
  else if (step === 3) body = `<form class="suite-form" data-form="seller-register"><input type="hidden" name="step" value="3">
    <div class="seller-terms"><h3>Seller Terms — summary</h3><ul><li><strong>Fees:</strong> 5% marketplace fee on completed orders. No listing fee.</li><li><strong>Returns:</strong> 7-day easy returns; refund to the original payment method within 3 working days.</li><li><strong>Prohibited items:</strong> no counterfeit, unsafe, or illegal goods.</li><li><strong>Payouts:</strong> bKash, Nagad, or bank transfer, in 1–2 working days.</li></ul><p><a href="${url("help")}">Read the full terms in Help ↗</a></p></div>
    <label class="facet-check"><input type="checkbox" name="agreed" ${draft.agreed ? "checked" : ""}> I have read and agree to Nook's Seller Terms</label>
    <button class="solid">Continue →</button></form>`;
  else if (step === 4) body = `<form class="suite-form" data-form="seller-register"><input type="hidden" name="step" value="4">
    <label>Store name<input name="storeName" required minlength="3" maxlength="40" value="${esc(draft.storeName ?? "")}"></label>
    <label>Store URL slug<input name="slug" maxlength="40" placeholder="auto from name" value="${esc(draft.slug ?? "")}"><small class="muted">Lowercase letters, numbers and hyphens only.</small></label>
    <label>Main department<select name="department">${departments.map(([k, l]) => `<option value="${k}" ${k === (draft.department ?? departments[0][0]) ? "selected" : ""}>${esc(l)}</option>`).join("")}</select></label>
    <label>City<select name="city">${CITIES.map((c) => `<option ${c === draft.city ? "selected" : ""}>${c}</option>`).join("")}</select></label>
    <label>Short description<textarea name="description" rows="3" maxlength="200">${esc(draft.description ?? "")}</textarea></label>
    ${uploadField("licenseData", "Business license (optional, for review — stored in your browser only)")}
    <button class="solid">Continue →</button></form>`;
  else {
    const templates = read("seller-shipping-templates", []);
    body = `<form class="suite-form" data-form="seller-register"><input type="hidden" name="step" value="5">
    <fieldset><legend>Payout method</legend>
    <label class="facet-check"><input type="radio" name="payoutMethod" value="bKash" ${draft.payoutMethod !== "Nagad" && draft.payoutMethod !== "Bank transfer" ? "checked" : ""}> bKash</label>
    <label class="facet-check"><input type="radio" name="payoutMethod" value="Nagad" ${draft.payoutMethod === "Nagad" ? "checked" : ""}> Nagad</label>
    <label class="facet-check"><input type="radio" name="payoutMethod" value="Bank transfer" ${draft.payoutMethod === "Bank transfer" ? "checked" : ""}> Bank transfer</label></fieldset>
    <label>Mobile number (bKash / Nagad)<input name="payoutMobile" maxlength="11" placeholder="01XXXXXXXXX" value="${esc(draft.payoutMobile ?? "")}"></label>
    <label>Bank name<input name="bankName" maxlength="80" value="${esc(draft.bankName ?? "")}"></label>
    <label>Account name<input name="accountName" maxlength="80" value="${esc(draft.accountName ?? "")}"></label>
    <label>Account number<input name="accountNumber" maxlength="17" value="${esc(draft.accountNumber ?? "")}"></label>
    <p class="muted">Payouts are simulated in this demo — no real money moves.</p>
    <h3>Shop setup checklist</h3>
    <label class="facet-check"><input type="checkbox" name="firstCoupon" ${draft.firstCoupon ? "checked" : ""}> Create my first store coupon (WELCOME10 — 10% off, min ৳1,000)</label>
    <label class="facet-check"><input type="checkbox" name="choiceOn" ${draft.choiceOn ? "checked" : ""}> Turn on Nook Choice for eligible products</label>
    <label>Shipping template<select name="shippingTemplate">${templates.map((t) => `<option value="${esc(t.id)}" ${t.id === draft.shippingTemplate ? "selected" : ""}>${esc(t.name)}</option>`).join("")}</select></label>
    <p class="muted">You can publish your first product from the Seller Center after your store opens.</p>
    <button class="solid">Open my store</button></form>`;
  }
  return `<div class="seller-register"><div class="suite-heading"><div><h1>Sell on Nook</h1><p>Open your store in five quick steps.</p></div><a class="quiet" href="/">Back to marketplace ↗</a></div>
  <p class="seller-demo-note">Interactive demo — no real account is created. <button class="quiet" type="button" data-do="seller-dismiss-note" data-value="">Dismiss</button></p>
  ${pill}<section class="surface pad seller-step">${body}${back}</section>
  ${step === 4 && draft.storeName ? `<section class="surface pad"><h2>Review summary</h2><dl class="facts"><div><dt>Account</dt><dd>${esc(draft.name ?? "")} · ${esc(draft.email ?? "")} · ${esc(draft.phone ?? "")} (${esc(draft.sellerType ?? "Individual")})</dd></div><div><dt>Store type</dt><dd>${esc(draft.storeType ?? "")}</dd></div><div><dt>Store</dt><dd>${esc(draft.storeName)} · ${esc(draft.department ?? "")} · ${esc(draft.city ?? "")}</dd></div></dl></section>` : ""}</div>`;
}

/* ---------- overview / dashboard (§5) ---------- */
function stats() {
  const entries = allOrders();
  const amount = entries.reduce((sum, x) => sum + x.total, 0);
  return `<div class="metric-grid">${[
    ["Total sales", cash(amount)],
    ["Orders", entries.length],
    ["Products", sellerListings().length],
    ["Quote requests", read("quotes", []).length],
  ].map(([name, val]) => `<article class="surface metric"><span>${name}</span><strong>${val}</strong><small>Demo activity</small></article>`).join("")}</div>`;
}
function trend(days = 14) {
  const data = read("seller-analytics", { days: [] }).days.slice(-days);
  const peak = Math.max(1, ...data.map((d) => d.sales));
  return `<section class="surface pad"><div class="small-heading"><h2>Sales — last ${days} days</h2><span class="pdp-shortcuts">${[7, 14, 30].map((n) => `<a class="quiet" href="${route("overview", { days: n })}">${n}d</a>`).join("")}</span></div><div class="trend seller-trend" style="grid-template-columns:repeat(${data.length},1fr)" role="img" aria-label="Sales chart, last ${days} days">${data.map((d, i) => `<div title="${d.date} · ${cash(d.sales)}"><i class="${i === data.length - 1 ? "today" : ""}" style="height:${Math.max(4, (d.sales / peak) * 90)}%"></i><small>${i === data.length - 1 ? "Today" : d.date.slice(5)}</small></div>`).join("")}</div></section>`;
}
function overviewPage(params) {
  const days = [7, 14, 30].includes(Number(params.get("days"))) ? Number(params.get("days")) : 14;
  const today = todayStr();
  const todaysOrders = allOrders().filter((o) => o.createdAt && new Date(o.createdAt).toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" }) === today);
  const todaySales = todaysOrders.reduce((s, o) => s + o.total, 0);
  const visitors = read("seller-analytics", { days: [] }).days.at(-1)?.visitors ?? 0;
  const balance = read("seller-balance", { available: 0, pending: 0 });
  const statuses = read("seller-order-status", {});
  const awaiting = allOrders().filter((o) => orderStatus(o, statuses) === "Unfulfilled").length;
  const unreadMsgs = inboxThreads().filter((t) => t.unread).length;
  const returnsOpen = read("seller-returns", []).filter((r) => r.status === "Requested").length + read("returns", []).filter((r) => returnStatus(r) === "Requested").length;
  const stockMap = read("seller-stock", {});
  const thresholds = read("seller-stock-thresholds", {});
  const lowStock = sellerListings().filter((p) => {
    const units = stockMap[p.id] ?? p.units ?? 0;
    return units > 0 && units <= (thresholds[p.id] ?? 5);
  }).length;
  const alerts = [
    awaiting ? [awaiting + " order" + (awaiting === 1 ? "" : "s") + " awaiting shipment", "orders"] : null,
    unreadMsgs ? [unreadMsgs + " buyer message" + (unreadMsgs === 1 ? "" : "s") + " unanswered", "messages"] : null,
    returnsOpen ? [returnsOpen + " return request" + (returnsOpen === 1 ? "" : "s") + " need" + (returnsOpen === 1 ? "s" : "") + " review", "returns"] : null,
    lowStock ? [lowStock + " product" + (lowStock === 1 ? "" : "s") + " low on stock", "inventory"] : null,
  ].filter(Boolean);
  const top = [...catalogProducts].sort((a, b) => (b.sold ?? 0) - (a.sold ?? 0)).slice(0, 3);
  return stats() + `<div class="metric-grid">${[
    ["Today's sales", cash(todaySales)],
    ["Today's orders", todaysOrders.length],
    ["Store visitors (today)", visitors.toLocaleString("en-BD")],
    ["Available balance", cash(balance.available)],
  ].map(([name, val]) => `<article class="surface metric"><span>${name}</span><strong>${val}</strong><small>Today · Asia/Dhaka</small></article>`).join("")}</div>`
    + (alerts.length ? `<section class="surface pad seller-alerts">${alerts.map(([text, tab]) => `<a class="seller-alert" href="${route(tab)}">⚠ ${esc(text)} ›</a>`).join("")}</section>` : "")
    + trend(days)
    + `<div class="split seller-overview"><section class="surface pad"><h2>Store tasks</h2><div class="task-links"><a href="#" data-do="seller-product-edit" data-value="">Add product <span>↗</span></a><a href="${route("orders")}">Review orders <span>↗</span></a><a href="${route("messages")}">Answer messages <span>↗</span></a><a href="${route("discounts")}">Create coupon <span>↗</span></a><a href="${route("finances")}">View payouts <span>↗</span></a></div></section><section class="surface pad"><h2>Performance at a glance</h2>${[["Seller rating", "4.8 / 5", 96], ["Response rate", "96%", 96], ["On-time shipping", "98%", 98], ["Dispute rate", "0.4%", 96]].map(([n, v, pct]) => `<p><span>${n}</span><strong>${v}</strong></p><div class="seller-bar"><i style="width:${pct}%"></i></div>`).join("")}</section></div>`
    + `<div class="split seller-overview"><section class="surface pad"><h2>Recent orders</h2>${ordersTable(allOrders().slice(0, 5), true)}</section><section class="surface pad"><h2>Top products this week</h2>${top.map((p) => `<p class="seller-top"><span>${image(p) ? `<img src="${image(p)}" alt="">` : ""}${esc(p.name)}</span><strong>${p.sold ?? 0} sold · ${cash((p.sold ?? 0) * p.price)}</strong></p>`).join("")}</section></div>`;
}
function ordersTable(entries, withBuyer = false) {
  const statuses = read("seller-order-status", {});
  return entries.length
    ? table(
        withBuyer ? ["Order", "Buyer", "Total", "Status", "Action"] : ["Order", "Destination", "Total", "Status", "Action"],
        entries.map((x) => [
          esc(x.id),
          withBuyer ? esc((x.buyer ?? "Demo buyer") + " · " + x.city) : esc(x.city),
          cash(x.total),
          badge(orderStatus(x, statuses), orderStatus(x, statuses) === "Unfulfilled"),
          btn("Manage", "seller-order", x.id),
        ]),
      )
    : blank("orders");
}

/* ---------- products (§6) ---------- */
function productThumb(p) {
  const dataUrl = (p.photos ?? []).find((x) => String(x).startsWith("data:"));
  if (dataUrl) return `<img src="${dataUrl}" alt="">`;
  return image(p) ? `<img src="${image(p)}" alt="">` : "";
}
function productsPage(params) {
  const q = (params.get("q") ?? "").toLowerCase();
  const cat = params.get("cat") ?? "";
  const status = params.get("status") ?? "";
  const sort = params.get("sort") ?? "newest";
  let rows = sellerListings().map((p) => ({ ...p, stock: read("seller-stock", {})[p.id] ?? p.units ?? 0 }));
  if (q) rows = rows.filter((p) => (p.name + " " + p.id).toLowerCase().includes(q));
  if (cat) rows = rows.filter((p) => p.category === cat);
  if (status === "active") rows = rows.filter((p) => p.published && p.stock > 0);
  if (status === "draft") rows = rows.filter((p) => !p.published);
  if (status === "low") rows = rows.filter((p) => p.stock > 0 && p.stock <= 5);
  if (status === "out") rows = rows.filter((p) => p.stock === 0);
  if (sort === "price-asc") rows.sort((a, b) => a.price - b.price);
  if (sort === "price-desc") rows.sort((a, b) => b.price - a.price);
  if (sort === "bestsellers") rows.sort((a, b) => (b.sold ?? 0) - (a.sold ?? 0));
  return `<section class="surface pad"><div class="small-heading"><h2>Products</h2><div class="pdp-shortcuts">${btn("Add product", "seller-product-edit", "")}<button class="quiet" type="button" data-do="seller-bulk-upload" data-value="">Bulk upload</button><button class="quiet" type="button" data-do="seller-export-products" data-value="">Export CSV</button></div></div>
  <form class="seller-filters" action="/commerce.html"><input type="hidden" name="view" value="seller"><input type="hidden" name="tab" value="products">
  <label>Search<input type="search" name="q" value="${esc(params.get("q") ?? "")}" placeholder="Name or SKU" maxlength="120"></label>
  <label>Department<select name="cat"><option value="">All departments</option>${departments.map(([k, l]) => `<option value="${k}" ${k === cat ? "selected" : ""}>${esc(l)}</option>`).join("")}</select></label>
  <label>Status<select name="status"><option value="">All</option>${[["active", "Active"], ["draft", "Draft"], ["low", "Low stock"], ["out", "Out of stock"]].map(([v, l]) => `<option value="${v}" ${v === status ? "selected" : ""}>${l}</option>`).join("")}</select></label>
  <label>Sort<select name="sort">${[["newest", "Newest"], ["price-asc", "Price low → high"], ["price-desc", "Price high → low"], ["bestsellers", "Best sellers"]].map(([v, l]) => `<option value="${v}" ${v === sort ? "selected" : ""}>${l}</option>`).join("")}</select></label>
  <button class="solid" type="submit">Apply</button></form>
  <form class="suite-form" data-form="seller-products-bulk"><input type="hidden" name="action" id="bulk-action" value=""><input type="hidden" name="ids" id="bulk-ids" value="">
  <div class="seller-bulkbar"><button class="quiet" type="button" onclick="var ids=[...document.querySelectorAll('input[name=sel]:checked')].map(x=>x.value);if(!ids.length){alert('Select at least one product.');return}document.getElementById('bulk-ids').value=ids.join(',');document.getElementById('bulk-action').value='publish';this.closest('form').requestSubmit()">Publish selected</button>
  <button class="quiet" type="button" onclick="var ids=[...document.querySelectorAll('input[name=sel]:checked')].map(x=>x.value);if(!ids.length){alert('Select at least one product.');return}document.getElementById('bulk-ids').value=ids.join(',');document.getElementById('bulk-action').value='draft';this.closest('form').requestSubmit()">Move to draft</button>
  <button class="quiet" type="button" onclick="var ids=[...document.querySelectorAll('input[name=sel]:checked')].map(x=>x.value);if(!ids.length){alert('Select at least one product.');return}if(!confirm('Delete the selected listings?'))return;document.getElementById('bulk-ids').value=ids.join(',');document.getElementById('bulk-action').value='delete';this.closest('form').requestSubmit()">Delete selected</button></div>
  ${rows.length ? table(["", "Product", "Category", "Price", "Stock", "Quality", "Status", "Actions"], rows.map((p) => {
    const qs = qualityScore(p);
    const st = !p.published ? "Draft" : p.stock === 0 ? "Out of stock" : p.stock <= 5 ? "Low stock" : "Active";
    return [`<input type="checkbox" name="sel" value="${esc(p.id)}" aria-label="Select ${esc(p.name)}">`,
      `<div class="seller-product">${productThumb(p)}<strong>${esc(p.name)}</strong><small class="muted">${esc(p.id.toUpperCase())}</small></div>`,
      esc(categoryName(p)),
      p.original && p.original > p.price ? `<span class="seller-sale">${cash(p.price)}</span> <s class="muted">${cash(p.original)}</s> <span class="seller-sale">−${Math.round((1 - p.price / p.original) * 100)}%</span>` : cash(p.price),
      esc(p.stock),
      `<span class="suite-badge ${qs.label === "Good" ? "" : "red"}">${qs.label} ${qs.score}</span><br><small class="muted">${esc(qs.hint)}</small>`,
      badge(st, st !== "Active"),
      btn("Edit", "seller-product-edit", p.id) + (p.published ? ` <a href="${url("product", { id: p.id })}">View</a>` : "") + " " + btn("Duplicate", "seller-duplicate", p.id) + " " + btn("Delete", "seller-delete", p.id)];
  })) : blank("products") + `<p><button class="solid" type="button" data-do="seller-product-edit" data-value="">Add your first product</button></p>`}</form></section>`;
}

/* ---------- inventory (§7) ---------- */
function inventoryPage(params) {
  const filter = params.get("filter") ?? "all";
  const stock = read("seller-stock", {});
  const thresholds = read("seller-stock-thresholds", {});
  let rows = sellerListings().map((p) => ({ ...p, stock: stock[p.id] ?? p.units ?? 0, threshold: thresholds[p.id] ?? 5 }));
  if (filter === "low") rows = rows.filter((p) => p.stock > 0 && p.stock <= p.threshold);
  if (filter === "out") rows = rows.filter((p) => p.stock === 0);
  return `<section class="surface pad"><div class="small-heading"><h2>Inventory</h2><span>${resultCount(rows.length)}</span></div>
  <form class="seller-filters" action="/commerce.html"><input type="hidden" name="view" value="seller"><input type="hidden" name="tab" value="inventory">
  <label>Filter<select name="filter"><option value="all">All stock</option><option value="low" ${filter === "low" ? "selected" : ""}>Low stock</option><option value="out" ${filter === "out" ? "selected" : ""}>Out of stock</option></select></label><button class="solid" type="submit">Apply</button></form>
  ${rows.length ? table(["Product", "SKU", "Available", "Low-stock at", "Status", "Actions"], rows.map((p) => {
    const st = p.stock === 0 ? "Out of stock" : p.stock <= p.threshold ? "Low stock" : "In stock";
    const variants = (p.variants ?? []).length ? `<br><small class="muted">${p.variants.map((v) => esc(v.name) + ": " + v.options.map((o) => esc(o) + " (" + (read("seller-variant-stock", {})[p.id + ":" + v.name + ":" + o] ?? "—") + ")").join(", ")).join(" · ")}</small>` : "";
    return [`<div class="seller-product">${productThumb(p)}<strong>${esc(p.name)}</strong></div>${variants}`,
      esc(p.id.toUpperCase()), esc(p.stock), esc(p.threshold),
      badge(st, st !== "In stock"),
      btn("Adjust", "seller-stock", p.id) + " " + btn("Threshold", "seller-threshold", p.id) + " " + btn("History", "seller-stock-history", p.id)];
  })) : blank("inventory")}</section>`;
}

/* ---------- orders (§8) ---------- */
function ordersPage(params) {
  const query = (params.get("q") ?? "").slice(0, 120);
  const selected = params.get("status");
  const range = params.get("range") ?? "all";
  const pay = params.get("pay") ?? "";
  const statuses = read("seller-order-status", {});
  let entries = allOrders().filter((order) =>
    (!selected || orderStatus(order, statuses) === selected) &&
    [order.id, order.city, order.buyer ?? ""].some((v) => v.toLowerCase().includes(query.trim().toLowerCase())) &&
    (!pay || order.payment === pay));
  if (range === "today") entries = entries.filter((o) => new Date(o.createdAt).toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" }) === todayStr());
  if (range === "7") entries = entries.filter((o) => new Date(o.createdAt) >= new Date(Date.now() - 7 * 864e5));
  if (range === "30") entries = entries.filter((o) => new Date(o.createdAt) >= new Date(Date.now() - 30 * 864e5));
  const counts = (s) => allOrders().filter((o) => orderStatus(o, statuses) === s).length;
  return `<section class="surface pad"><div class="small-heading"><h2>Orders</h2><span>${resultCount(entries.length)}</span></div>
  <p class="muted">Awaiting payment (${counts("Awaiting payment")}) · Awaiting shipment (${counts("Unfulfilled")}) · Processing (${counts("Processing")}) · Shipped (${counts("Shipped")}) · Delivered (${counts("Delivered")}) · Completed (${counts("Completed")}) · Cancelled (${counts("Cancelled")}) · Refund requested (${counts("Refund requested")}) · Returned (${counts("Returned")})</p>
  <form class="seller-filters" role="search" action="/commerce.html"><input type="hidden" name="view" value="seller"><input type="hidden" name="tab" value="orders">
  <label>Order search<input type="search" name="q" value="${esc(query)}" placeholder="Order ID, buyer or destination" maxlength="120"></label>
  <label>Status<select name="status"><option value="">All statuses</option>${ORDER_STATUSES.map((s) => `<option ${s === selected ? "selected" : ""}>${s}</option>`).join("")}</select></label>
  <label>Date<select name="range">${[["all", "All dates"], ["today", "Today"], ["7", "Last 7 days"], ["30", "Last 30 days"]].map(([v, l]) => `<option value="${v}" ${v === range ? "selected" : ""}>${l}</option>`).join("")}</select></label>
  <label>Payment<select name="pay"><option value="">All payments</option>${["bKash", "Nagad", "Cash on delivery", "Card"].map((m) => `<option ${m === pay ? "selected" : ""}>${m}</option>`).join("")}</select></label>
  <button class="solid" type="submit">Apply filters</button><a class="quiet" href="${route("orders")}">Clear</a></form>
  <form class="suite-form" data-form="seller-orders-bulk"><input type="hidden" name="action" id="obulk-action" value=""><input type="hidden" name="ids" id="obulk-ids" value="">
  <div class="seller-bulkbar"><label>Courier <select name="courier"><option value="">—</option>${COURIERS.map((c) => `<option>${c}</option>`).join("")}</select></label>
  <label>Tracking number <input name="tracking" maxlength="40" placeholder="Shared tracking no. for selected orders"></label>
  <button class="quiet" type="button" onclick="var ids=[...document.querySelectorAll('input[name=osel]:checked')].map(x=>x.value);if(!ids.length){alert('Select at least one order.');return}document.getElementById('obulk-ids').value=ids.join(',');document.getElementById('obulk-action').value='ship';this.closest('form').requestSubmit()">Mark shipped</button>
  <button class="quiet" type="button" onclick="var ids=[...document.querySelectorAll('input[name=osel]:checked')].map(x=>x.value);if(!ids.length){alert('Select at least one order.');return}document.getElementById('obulk-ids').value=ids.join(',');document.getElementById('obulk-action').value='export';this.closest('form').requestSubmit()">Export CSV</button></div>
  ${entries.length ? table(["", "Order", "Buyer", "Items", "Total", "Payment", "Status", "Action"], entries.map((x) => {
    const st = orderStatus(x, statuses);
    const first = x.items?.[0];
    const firstName = first ? (catalogProducts.find((p) => p.id === first[0])?.name ?? sellerListings().find((p) => p.id === first[0])?.name ?? first[0]) : "—";
    return [`<input type="checkbox" name="osel" value="${esc(x.id)}" aria-label="Select ${esc(x.id)}">`,
      esc(x.id), esc((x.buyer ?? "Demo buyer") + " · " + x.city),
      esc((x.items?.length ?? 0) + " item" + ((x.items?.length ?? 0) === 1 ? "" : "s") + " · " + firstName),
      cash(x.total), esc(x.payment ?? "—"),
      badge(st, ["Unfulfilled", "Refund requested"].includes(st)),
      btn("Manage", "seller-order", x.id)];
  })) : blank("orders")}</form></section>`;
}
function orderDetailHTML(order) {
  const statuses = read("seller-order-status", {});
  const tracking = read("seller-order-tracking", {})[order.id];
  const st = orderStatus(order, statuses);
  const lines = (order.items ?? []).map(([id, qty]) => {
    const p = catalogProducts.find((x) => x.id === id) ?? sellerListings().find((x) => x.id === id);
    return `<li>${esc(p?.name ?? id)} × ${qty} — ${cash((p?.price ?? 0) * qty)}</li>`;
  }).join("");
  const shipFee = order.city === "Dhaka" ? 60 : 120;
  const steps = ["Placed", "Confirmed", "Shipped", "Delivered"];
  const idx = { "Awaiting payment": 0, Unfulfilled: 1, Processing: 1, Shipped: 2, Delivered: 3, Completed: 3, Cancelled: -1, "Refund requested": -1, Returned: -1 }[st] ?? 0;
  return `<dl class="facts"><div><dt>Buyer</dt><dd>${esc(order.buyer ?? "Demo buyer")} · ${esc(order.phone ?? "—")}</dd></div><div><dt>Address</dt><dd>${esc(order.address ?? order.city)}</dd></div><div><dt>Status</dt><dd>${esc(st)}</dd></div><div><dt>Payment</dt><dd>${esc(order.payment ?? "—")}</dd></div><div><dt>Tracking</dt><dd>${tracking ? esc(tracking.courier + " — " + tracking.tracking) : ["Shipped", "Delivered", "Completed"].includes(st) ? "Shipped — no tracking number recorded" : "Not shipped yet"}</dd></div></dl>
  <ul>${lines}</ul><p>Shipping ${cash(shipFee)} · Total <strong>${cash(order.total)}</strong></p>
  <ol class="timeline">${steps.map((s, i) => `<li>${i <= idx ? `<strong>${s}</strong>` : s}</li>`).join("")}</ol>
  <div class="pdp-shortcuts"><button class="quiet" type="button" data-do="seller-ship" data-value="${esc(order.id)}">Mark shipped</button><button class="quiet" type="button" data-do="seller-deliver" data-value="${esc(order.id)}">Mark delivered</button><button class="quiet" type="button" data-do="seller-message-buyer" data-value="${esc(order.id)}">Message buyer</button><button class="quiet" type="button" data-do="seller-print-slip" data-value="${esc(order.id)}">Print packing slip</button><button class="quiet" type="button" data-do="seller-cancel-order" data-value="${esc(order.id)}">Cancel order</button><button class="quiet" type="button" data-do="seller-refund-order" data-value="${esc(order.id)}">Issue refund</button></div>`;
}

/* ---------- returns & disputes (§9) ---------- */
function returnsPage(params) {
  const sub = params.get("sub") ?? "returns";
  const seeded = read("seller-returns", []);
  const local = read("returns", []).map((r) => ({ order: r.order, reason: r.reason, status: returnStatus(r), refund: r.refund ?? "", photos: "", at: "" }));
  const rows = [...seeded, ...local.filter((r) => !seeded.some((s) => s.order === r.order))];
  const disputes = read("seller-disputes", []);
  const buyerDisputes = read("disputes", []).map((d) => ({ id: "DSP-B-" + d.order, orderId: d.order, buyer: "Buyer", reason: d.reason, status: d.status || "Opened", messages: [{ from: "buyer", text: d.details || d.reason, at: d.at }] }));
  const allDisputes = [...disputes, ...buyerDisputes.filter((d) => !disputes.some((x) => x.orderId === d.orderId))];
  const policy = read("seller-return-policy", "7-day easy returns — buyer returns the item in original condition; refund to the original payment method within 3 working days.");
  if (sub === "disputes") {
    return `<section class="surface pad"><div class="small-heading"><h2>Returns & disputes</h2><div class="pdp-shortcuts"><a class="quiet" href="${route("returns")}">Returns</a><a class="quiet" href="${route("returns", { sub: "disputes" })}">Disputes (${allDisputes.filter((d) => ["Open", "Opened"].includes(d.status)).length} open)</a></div></div>
    ${allDisputes.length ? table(["Dispute", "Order", "Buyer", "Reason", "Status", "Action"], allDisputes.map((d) => [esc(d.id), esc(d.orderId), esc(d.buyer), esc(d.reason), badge(d.status, ["Open", "Opened"].includes(d.status)), btn("Open dispute", "seller-dispute", d.id)])) : blank("disputes")}</section>`;
  }
  return `<section class="surface pad"><div class="small-heading"><h2>Returns & disputes</h2><div class="pdp-shortcuts"><a class="quiet" href="${route("returns")}">Returns</a><a class="quiet" href="${route("returns", { sub: "disputes" })}">Disputes (${allDisputes.filter((d) => ["Open", "Opened"].includes(d.status)).length} open)</a></div></div>
  <p class="muted">Return policy: ${esc(policy)} <button class="quiet" type="button" data-do="seller-edit-policy" data-value="">Edit policy</button></p>
  ${rows.length ? table(["Order", "Reason", "Refund", "Status", "Action"], rows.map((r) => [esc(r.order), esc(r.reason) + (r.photos ? `<br><small class="muted">${esc(r.photos)}</small>` : ""), r.refund ? cash(r.refund) : "—", badge(r.status, r.status === "Requested"), btn("Review return", "seller-return", r.order)])) : blank("returns")}</section>`;
}

/* ---------- promotions (§10) ---------- */
function promotionsPage(params) {
  const sub = params.get("sub") ?? "coupons";
  const promos = read("seller-promotions", { sales: [], bundles: [], campaigns: [] });
  const coupons = list("discounts");
  const tabs = [["coupons", "Coupons"], ["sale", "Store sale"], ["bundles", "Bundle deals"], ["campaigns", "Flash deals & campaigns"], ["coins", "Nook Coins"]];
  const head = `<section class="surface pad"><div class="small-heading"><h2>Promotions</h2></div><div class="pdp-shortcuts">${tabs.map(([v, l]) => `<a class="quiet" href="${route("promotions", { sub: v })}">${l}</a>`).join("")}</div>`;
  if (sub === "coupons") {
    return head + `<p class="muted">Codes are honoured at demo checkout. Share a coupon link to bring shoppers back.</p>
    <div class="pdp-shortcuts">${btn("Create coupon", "seller-coupon-new", "")}</div>
    ${coupons.length ? table(["Code", "Off", "Min subtotal", "Used", "Valid", "Limit", "Status", "Actions"], coupons.map((c) => [
      esc(c.f0), esc(c.f1) + "%", cash(Number(c.f2 || 0)), esc(c.used ?? 0),
      esc((c.start ? fmtDate(c.start) : "—") + " → " + (c.end ? fmtDate(c.end) : "—")),
      esc(c.limit ?? "—"), badge(c.active ? "Active" : "Paused", !c.active),
      btn("Edit", "seller-coupon-edit", c.id) + " " + btn("Share", "seller-coupon-share", c.f0) + " " + btn(c.active ? "Pause" : "Activate", "seller-coupon-toggle", c.id),
    ])) : blank("coupons")}</section>`;
  }
  if (sub === "sale") {
    return head + `<p class="muted">A store-wide sale shows as a red banner on your storefront while active.</p>
    <div class="pdp-shortcuts">${btn("Create store sale", "seller-sale-new", "")}</div>
    ${promos.sales.length ? table(["Sale", "Off", "Applies to", "Dates", "Status", "Action"], promos.sales.map((s) => [esc(s.name), esc(s.off) + "%", esc(s.scope), esc(fmtDate(s.start) + " → " + fmtDate(s.end)), badge(s.active ? "Active" : "Ended", !s.active), btn(s.active ? "End sale" : "Delete", "seller-sale-toggle", s.id)])) : blank("store sales")}</section>`;
  }
  if (sub === "bundles") {
    return head + `<p class="muted">Bundle deals show as a “Bundle deal” tag on product pages and in the cart.</p>
    <div class="pdp-shortcuts">${btn("Create bundle deal", "seller-bundle-new", "")}</div>
    ${promos.bundles.length ? table(["Deal", "Buy", "Off", "Products", "Action"], promos.bundles.map((b) => [esc(b.name), esc(b.qty), esc(b.off) + "%", esc((b.products ?? []).length + " products"), btn("Edit", "seller-bundle-edit", b.id) + " " + btn("Delete", "seller-bundle-delete", b.id)])) : blank("bundle deals")}</section>`;
  }
  if (sub === "campaigns") {
    const events = [
      { name: "Nook Big Sale", starts: "Dec 5", joinBy: "Dec 1" },
      { name: "Winter Fest", starts: "Dec 20", joinBy: "Dec 15" },
      { name: "SuperDeals Week", starts: "Jan 5", joinBy: "Dec 28" },
    ];
    return head + `<p class="muted">Join a Nook sale event and nominate up to 5 products with a campaign price. Nominated products get a SuperDeals badge on the site while the event runs.</p>
    ${events.map((e) => {
      const joined = promos.campaigns.find((c) => c.event === e.name);
      return `<article class="seller-campaign"><strong>${esc(e.name)}</strong><span class="muted">Starts ${e.starts} · Join by ${e.joinBy}</span>${joined ? badge("Joined (" + joined.products.length + " products)") + " " + btn("Manage nominations", "seller-campaign-manage", e.name) : btn("Join event", "seller-campaign-join", e.name)}</article>`;
    }).join("")}</section>`;
  }
  const coins = read("seller-coins", { enabled: true, rate: 50 });
  return head + `<p class="muted">Buyers earn 1 Nook Coin per ৳100 spent at this store.</p>
  <form class="suite-form" data-form="seller-coins"><label class="facet-check"><input type="checkbox" name="enabled" ${coins.enabled ? "checked" : ""}> Nook Coins on at this store</label>
  <label>Coin discount — 100 coins = ৳<input name="rate" type="number" min="10" max="500" value="${esc(coins.rate)}"></label>
  <p class="muted">Coins issued this month: 1,240 · Redeemed: 380</p><button class="solid">Save coin settings</button></form></section>`;
}

/* ---------- store profile & categories (§11) ---------- */
function storeProfilePage() {
  const extras = read("seller-store", {});
  const store = activeStore();
  const stats = storeStats(store);
  const rating = storeRating(store);
  const banners = [["black", "Black"], ["red", "Nook red"], ["grey", "Dark grey"]];
  return `<section class="surface pad"><div class="small-heading"><h2>Store profile</h2><a class="quiet" href="${url("store", { id: store.id })}">Preview storefront ↗</a></div>
  ${extras.banner && extras.banner.startsWith("data:") ? `<img class="seller-banner" src="${extras.banner}" alt="Store banner preview">` : `<div class="seller-banner seller-banner-${extras.banner || "black"}">${esc(store.name)}</div>`}
  <form class="suite-form" data-form="seller-store-profile">
  <label>Store name<input name="name" required maxlength="40" value="${esc(store.name)}"></label>
  <label>Store slug (read-only after registration)<input value="${esc(store.slug ?? store.id)}" disabled></label>
  <label>Headline<input name="headline" maxlength="120" value="${esc(store.headline ?? "")}"></label>
  <label>Description<textarea name="description" rows="3" maxlength="500">${esc(store.description ?? "")}</textarea></label>
  <label>City<select name="city">${CITIES.map((c) => `<option ${c === (store.city ?? "").replace(", Bangladesh", "") ? "selected" : ""}>${c}</option>`).join("")}</select></label>
  <label>In business since (year)<input name="since" type="number" min="2000" max="2026" value="${esc(store.since ?? "2018")}"></label>
  <label>Reply time<select name="reply">${["Within 1 hour", "Within 6 hours", "Within 12 hours", "Within 24 hours"].map((r) => `<option ${r === store.reply ? "selected" : ""}>${r}</option>`).join("")}</select></label>
  <label>Logo colour<select name="logoColor">${["#181818", "#F00633", "#018942"].map((c) => `<option value="${c}" ${c === (extras.logoColor ?? "#181818") ? "selected" : ""}>${c}</option>`).join("")}</select></label>
  ${uploadField("logoData", "Logo image (demo upload)")}
  <label>Banner style<select name="banner">${banners.map(([v, l]) => `<option value="${v}" ${v === extras.banner ? "selected" : ""}>${l}</option>`).join("")}</select></label>
  ${uploadField("bannerData", "Banner image (demo upload, overrides style)")}
  <label>Announcement bar<input name="announcement" maxlength="120" value="${esc(extras.announcement ?? "")}"></label>
  <label>Announcement until<input name="announcementUntil" type="date" value="${esc((extras.announcementUntil ?? "").slice(0, 10))}"></label>
  <label class="facet-check"><input type="checkbox" name="announcementOn" ${extras.announcement ? "checked" : ""}> Show announcement on storefront</label>
  <div class="seller-rating-card"><span class="stars">${stars(rating)}</span><strong>${rating}</strong><span class="muted">· ${stats.followers.toLocaleString("en-BD")} followers · ${stats.feedback}% positive feedback</span></div>
  <fieldset><legend>Featured products (up to 4)</legend>${sellerListings().slice(0, 12).map((p) => `<label class="facet-check"><input type="checkbox" name="feat_${esc(p.id)}" ${(extras.featured ?? []).includes(p.id) ? "checked" : ""}> ${esc(p.name)}</label>`).join("")}<small class="muted">Featured listings show first in “Top picks”.</small></fieldset>
  <button class="solid">Save store profile</button></form></section>`;
}
function storeCategoriesPage() {
  const extras = read("seller-store", {});
  const cats = extras.storeCategories ?? [];
  return `<section class="surface pad"><div class="small-heading"><h2>Store categories</h2>${btn("New category", "seller-storecat-new", "")}</div>
  <p class="muted">Seller-defined groupings shown as chips on the storefront — separate from marketplace departments.</p>
  ${cats.length ? table(["Category", "Products", "Action"], cats.map((c) => [esc(c.name), esc((c.products ?? []).length + " products"), btn("Edit", "seller-storecat-edit", c.id) + " " + btn("Delete", "seller-storecat-delete", c.id)])) : blank("store categories")}</section>`;
}

/* ---------- analytics (§12) ---------- */
function analyticsPage(params) {
  const days = [7, 30, 90].includes(Number(params.get("days"))) ? Number(params.get("days")) : 30;
  const data = read("seller-analytics", { days: [] }).days.slice(-Math.min(days, 30));
  const shownDays = data.length;
  const sales = data.reduce((s, d) => s + d.sales, 0);
  const orders = data.reduce((s, d) => s + d.orders, 0);
  const visitors = data.reduce((s, d) => s + d.visitors, 0);
  const aov = orders ? Math.round(sales / orders) : 0;
  const conv = visitors ? ((orders / visitors) * 100).toFixed(1) : "0.0";
  const peak = Math.max(1, ...data.map((d) => d.sales));
  const top = [...catalogProducts].sort((a, b) => (b.sold ?? 0) - (a.sold ?? 0)).slice(0, 5);
  const catRev = {};
  catalogProducts.forEach((p) => { catRev[p.category] = (catRev[p.category] ?? 0) + (p.sold ?? 0) * p.price; });
  const topCats = Object.entries(catRev).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const catPeak = Math.max(1, ...topCats.map(([, v]) => v));
  return `<section class="surface pad"><div class="small-heading"><h2>Sales overview</h2><span class="pdp-shortcuts">${[7, 30, 90].map((n) => `<a class="quiet" href="${route("analytics", { days: n })}">${n}d</a>`).join("")}</span></div>
  <div class="metric-grid">${[["Total sales", cash(sales)], ["Orders", orders], ["Average order value", cash(aov)], ["Conversion rate", conv + "%"]].map(([n, v]) => `<article class="surface metric"><span>${n}</span><strong>${v}</strong><small>Last ${shownDays} days</small></article>`).join("")}</div>
  <div class="trend seller-trend" style="grid-template-columns:repeat(${data.length},1fr)" role="img" aria-label="Sales chart, last ${shownDays} days">${data.map((d, i) => `<div title="${d.date} · ${cash(d.sales)}"><i class="${i === data.length - 1 ? "today" : ""}" style="height:${Math.max(4, (d.sales / peak) * 90)}%"></i><small>${d.date.slice(5)}</small></div>`).join("")}</div></section>
  <div class="split seller-overview"><section class="surface pad"><h2>Top products</h2>${table(["#", "Product", "Units", "Revenue"], top.map((p, i) => [String(i + 1), esc(p.name), esc(p.sold ?? 0), cash((p.sold ?? 0) * p.price)]))}</section>
  <section class="surface pad"><h2>Top categories</h2>${topCats.map(([c, v]) => `<p><span>${esc(categoryName({ category: c }))}</span><strong>${cash(v)}</strong></p><div class="seller-bar"><i style="width:${Math.max(4, (v / catPeak) * 100)}%"></i></div>`).join("")}</section></div>
  <div class="split seller-overview"><section class="surface pad"><h2>Traffic sources</h2>${[["Search", 42], ["Homepage", 26], ["Storefront", 14], ["Social", 11], ["Direct", 7]].map(([n, pct]) => `<p><span>${n}</span><strong>${pct}%</strong></p><div class="seller-bar"><i style="width:${pct}%"></i></div>`).join("")}</section>
  <section class="surface pad"><h2>Top search terms</h2>${["sneakers", "kurta", "watch", "headphones", "backpack", "t-shirt"].map((t) => `<p><span>${t}</span></p>`).join("")}<p class="muted">What buyers typed to find this store.</p></section></div>`;
}

/* ---------- messages (§13) ---------- */
function messagesPage(params) {
  const threads = inboxThreads();
  const filter = params.get("filter") ?? "all";
  const q = (params.get("q") ?? "").toLowerCase();
  const activeId = params.get("thread");
  let shown = threads;
  if (filter === "unread") shown = shown.filter((t) => t.unread);
  if (filter === "orders") shown = shown.filter((t) => t.orderId && t.orderId !== "—");
  if (filter === "presale") shown = shown.filter((t) => !t.orderId || t.orderId === "—");
  if (q) shown = shown.filter((t) => (t.buyer + " " + (t.orderId ?? "")).toLowerCase().includes(q));
  const active = threads.find((t) => t.id === activeId) ?? shown[0];
  const order = active?.orderId ? allOrders().find((o) => o.id === active.orderId) : null;
  return `<div class="split seller-messages"><section class="surface pad"><div class="small-heading"><h2>Messages</h2><span>Avg response 3h 12m</span></div>
  <form class="seller-filters" action="/commerce.html"><input type="hidden" name="view" value="seller"><input type="hidden" name="tab" value="messages">
  <label>Search<input type="search" name="q" value="${esc(params.get("q") ?? "")}" placeholder="Buyer or order" maxlength="80"></label>
  <label>Filter<select name="filter">${[["all", "All"], ["unread", "Unread"], ["orders", "Orders"], ["presale", "Pre-sale questions"]].map(([v, l]) => `<option value="${v}" ${v === filter ? "selected" : ""}>${l}</option>`).join("")}</select></label><button class="solid" type="submit">Apply</button></form>
  ${shown.length ? shown.map((t) => `<a class="seller-thread ${active?.id === t.id ? "on" : ""}" href="${route("messages", { thread: t.id })}"><span class="seller-avatar">${esc(storeInitials(t.buyer))}</span><span><strong>${esc(t.buyer)}${t.unread ? " ●" : ""}</strong><small>${t.orderId && t.orderId !== "—" ? esc(t.orderId) + " · " : ""}${esc(t.messages.at(-1)?.text ?? "")}</small></span></a>`).join("") : blank("messages")}</section>
  <section class="surface pad">${active ? `
    ${order ? `<div class="seller-order-chip"><strong>Order ${esc(order.id)}</strong><span class="muted">${esc(order.items.length)} item${order.items.length === 1 ? "" : "s"} · ${cash(order.total)} · ${esc(orderStatus(order, read("seller-order-status", {})))}</span><a class="quiet" href="${route("orders", { q: order.id })}">View order ↗</a></div>` : ""}
    <div class="seller-chat">${active.messages.map((m) => `<p class="seller-bubble ${m.from === "seller" ? "mine" : ""}">${esc(m.text)}<small>${fmtDate(m.at)}</small></p>`).join("")}</div>
    <form class="suite-form" data-form="seller-message-reply"><input type="hidden" name="thread" value="${esc(active.id)}">
    <label>Canned reply<select id="canned" onchange="var t=this.closest('form').querySelector('textarea[name=text]');if(this.value)t.value=this.value"><option value="">Choose a canned reply…</option><option>Thanks for reaching out — your order ships within 24 hours.</option><option>Your tracking number is on the way — I will share it here as soon as the courier picks up.</option><option>Happy to help — could you share a photo?</option></select></label>
    <label>Reply<textarea name="text" rows="3" required maxlength="500"></textarea></label>
    <button class="solid">Send reply</button> <button class="quiet" type="button" data-do="seller-attach-note" data-value="${esc(active.id)}">Attach photo (demo)</button></form>` : blank("conversations")}</section></div>`;
}

/* ---------- customers & reviews (§14, §17 feedback) ---------- */
function customersPage(params) {
  const customers = read("seller-customers", []);
  const seg = params.get("seg") ?? "";
  const rows = seg ? customers.filter((c) => c.segment === seg) : customers;
  return `<section class="surface pad"><div class="small-heading"><h2>Customers</h2><span>${resultCount(rows.length)}</span></div>
  <form class="seller-filters" action="/commerce.html"><input type="hidden" name="view" value="seller"><input type="hidden" name="tab" value="customers">
  <label>Segment<select name="seg"><option value="">All segments</option>${["New", "Regular", "VIP"].map((s) => `<option ${s === seg ? "selected" : ""}>${s}</option>`).join("")}</select></label><button class="solid" type="submit">Apply</button></form>
  ${rows.length ? table(["Customer", "City", "Orders", "Total spent", "Last order", "Segment", "Notes", "Action"], rows.map((c) => [
    esc(c.name), esc(c.city), esc(c.orders), cash(c.spent), fmtDate(c.lastOrder),
    badge(c.segment, c.segment === "VIP"),
    esc(c.notes || "—"),
    btn("Edit notes", "seller-customer-notes", c.name) + " " + `<a class="quiet" href="${route("orders", { q: c.name })}">View orders</a>`])) : blank("customers")}</section>`;
}
function reviewsPage() {
  const replies = read("seller-feedback-replies", {});
  return `<section class="surface pad"><h2>Store reviews</h2><p class="muted">Latest buyer reviews of this store. Replying shows your answer under the review.</p>
  ${storeReviews.map((r, i) => `<article class="seller-review"><span class="stars">${"★".repeat(r.stars)}${"☆".repeat(5 - r.stars)}</span><strong>${esc(r.title)}</strong><p>${esc(r.copy)}</p><small class="muted">— ${esc(r.name)}</small>${replies[i] ? `<p class="seller-reply"><strong>Seller reply:</strong> ${esc(replies[i])}</p>` : ""}<form class="suite-form" data-form="seller-feedback-reply"><input type="hidden" name="index" value="${i}"><label>Reply<textarea name="reply" rows="2" maxlength="300" required>${esc(replies[i] ?? "")}</textarea></label><button class="quiet">Save reply</button></form></article>`).join("")}</section>`;
}

/* ---------- finances (§15) ---------- */
function financesPage() {
  const balance = read("seller-balance", { available: 0, pending: 0 });
  const payouts = read("seller-payouts", []);
  const monthSales = read("seller-analytics", { days: [] }).days.slice(-30).reduce((s, d) => s + d.sales, 0);
  const fee = Math.round(monthSales * 0.05);
  /* Payout details belong to the active store (F4-05); the legacy global
     profile is only the fallback for the default Urban store. */
  const profile = storeProfile(activeStoreId());
  return `<div class="metric-grid">${[["Available balance", cash(balance.available)], ["Pending balance", cash(balance.pending)], ["This month's sales", cash(monthSales)], ["Nook fee this month (5%)", cash(fee)]].map(([n, v]) => `<article class="surface metric"><span>${n}</span><strong>${v}</strong><small>Demo figures</small></article>`).join("")}</div>
  <p class="muted">Nook charges a 5% marketplace fee on completed orders. No listing fee.</p>
  <section class="surface pad"><div class="small-heading"><h2>Payouts</h2><div class="pdp-shortcuts"><span class="muted">Payout method: ${esc(profile ? profile.payoutMethod + " · " + (profile.payoutDetail ?? "") : "bKash (demo)")}</span>${btn("Withdraw", "seller-withdraw", "")}</div></div>
  ${payouts.length ? table(["Reference", "Date", "Method", "Amount", "Status"], payouts.map((p) => [esc(p.id), fmtDate(p.at), esc(p.method), cash(p.amount), badge(p.status, p.status === "Pending")])) : blank("payouts")}</section>
  <section class="surface pad"><div class="small-heading"><h2>Transactions</h2><button class="quiet" type="button" data-do="seller-export-transactions" data-value="">Export CSV</button></div>
  ${table(["Order", "Total", "Fee (5%)", "Net", "Status"], allOrders().slice(0, 12).map((o) => [esc(o.id), cash(o.total), cash(Math.round(o.total * 0.05)), cash(o.total - Math.round(o.total * 0.05)), badge(orderStatus(o, read("seller-order-status", {}))) ]))}</section>`;
}

/* ---------- shipping (§16) ---------- */
function shippingPage() {
  const data = read("seller-shipping-templates", []);
  const settings = read("seller-shipping-settings", { handling: "1 day", shipFrom: "Dhaka", note: "" });
  return `<section class="surface pad"><div class="small-heading"><h2>Shipping templates</h2>${btn("Add template", "seller-template-new", "")}</div>
  ${data.length ? table(["Template", "Zones", "Free over", "Default", "Action"], data.map((t) => [
    esc(t.name),
    (t.zones ?? []).map((z) => esc(z.zone + " ৳" + z.rate + " · " + z.window)).join("<br>"),
    t.freeOver ? cash(t.freeOver) : "Never",
    t.isDefault ? badge("Default") : "—",
    btn("Edit", "seller-template-edit", t.id) + " " + btn("Delete", "seller-template-delete", t.id)])) : blank("shipping templates")}</section>
  <section class="surface pad"><h2>Courier partners</h2>${COURIERS.map((c) => `<p><span>${c}</span> ${badge("Connected")}</p>`).join("")}<p class="muted">Tracking numbers are entered per order (§ Orders → Manage).</p></section>
  <section class="surface pad"><h2>Delivery settings</h2><form class="suite-form" data-form="seller-shipping-settings">
  <label>Handling time<select name="handling">${["Same day", "1 day", "2 days"].map((h) => `<option ${h === settings.handling ? "selected" : ""}>${h}</option>`).join("")}</select></label>
  <label>Ship from (city)<select name="shipFrom">${CITIES.map((c) => `<option ${c === settings.shipFrom ? "selected" : ""}>${c}</option>`).join("")}</select></label>
  <label>Note shown to buyers<textarea name="note" rows="2" maxlength="200">${esc(settings.note)}</textarea></label>
  <button class="solid">Save delivery settings</button></form></section>`;
}

/* ---------- performance (§17) ---------- */
function performancePage() {
  const metrics = [
    ["Order response rate", "96%", 96, "90%"], ["On-time shipping", "98%", 98, "95%"],
    ["Dispute rate", "0.4%", 96, "< 1%"], ["Cancellation rate", "0.8%", 92, "< 2%"],
    ["Positive feedback", "98%", 98, "95%"], ["Listing quality", "82%", 82, "80%"],
  ];
  return `<section class="surface pad"><div class="small-heading"><h2>Seller score</h2>${badge("Excellent")}</div>
  <p class="seller-score"><strong>96</strong><span> / 100</span></p>
  ${metrics.map(([n, v, pct, target]) => `<p><span>${n}</span><strong>${v}</strong><small class="muted">Target ${target}</small></p><div class="seller-bar"><i style="width:${pct}%"></i></div>`).join("")}
  <p class="muted">Tip: answer messages within 6 hours to lift your response rate.</p></section>
  <section class="surface pad"><h2>Badges earned</h2>
  ${[["Top Rated Seller", "Earned by keeping positive feedback above 95% for 30 days."], ["Fast Shipper", "Earned by keeping on-time shipping above 95% for 30 days."], ["Choice Seller", "Earned by offering free shipping and Nook Choice pricing on eligible listings."]].map(([n, rule]) => `<p>${badge(n)}<br><small class="muted">${rule}</small></p>`).join("")}</section>
  <section class="surface pad"><h2>Recent feedback</h2><p><a class="quiet" href="${route("reviews")}">See all reviews & reply ↗</a></p>${storeReviews.map((r) => `<p><span class="stars">${"★".repeat(r.stars)}${"☆".repeat(5 - r.stars)}</span> <strong>${esc(r.title)}</strong> — ${esc(r.copy)}</p>`).join("")}</section>`;
}

/* ---------- notifications (§18) ---------- */
function notificationsPage() {
  const notes = [...read("seller-notifications", [])].sort((a, b) => new Date(b.at) - new Date(a.at));
  const today = notes.filter((n) => new Date(n.at).toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" }) === todayStr());
  const earlier = notes.filter((n) => !today.includes(n));
  const row = (n) => `<a class="seller-note ${n.read ? "" : "unread"}" href="${route(n.tab || "overview")}"><span>${n.read ? "○" : "●"}</span><span>${esc(n.text)}<small>${fmtDate(n.at)}</small></span></a>`;
  return `<section class="surface pad"><div class="small-heading"><h2>Notifications</h2><button class="quiet" type="button" data-do="seller-mark-all-read" data-value="">Mark all read</button></div>
  ${today.length ? `<h3>Today</h3>${today.map(row).join("")}` : ""}${earlier.length ? `<h3>Earlier</h3>${earlier.map(row).join("")}` : ""}${!notes.length ? blank("notifications") : ""}</section>`;
}

/* ---------- marketing (§19) — writes seller-marketing so Ad labels appear ---------- */
const marketingCampaigns = () => [...read("seller-marketing", []), ...read("seller-marketing-archive", [])];
function saveMarketingCampaigns(all) {
  write("seller-marketing", all.filter((c) => c.status === "Active"));
  write("seller-marketing-archive", all.filter((c) => c.status !== "Active"));
}
function marketingPage() {
  const campaigns = marketingCampaigns();
  return `<section class="surface pad"><div class="small-heading"><h2>Marketing</h2>${btn("Create campaign", "seller-campaign-new", "")}</div>
  <p class="muted">Promoted listings appear first in search results in this demo. A live (Active) campaign also adds an “Ad” label to this store's listings.</p>
  ${campaigns.length ? table(["Campaign", "Type", "Audience", "Budget", "Dates", "Status", "Results", "Actions"], campaigns.map((c) => [
    esc(c.f0), esc(c.type ?? "Featured listing"), esc(c.audience ?? "All shoppers"), cash(Number(c.budget || 0)),
    esc((c.start ? fmtDate(c.start) : "—") + " → " + (c.end ? fmtDate(c.end) : "—")),
    badge(c.status ?? "Draft", (c.status ?? "Draft") !== "Active"),
    esc(((c.impressions ?? 0) + " views · " + (c.clicks ?? 0) + " clicks · " + (c.orders ?? 0) + " orders")),
    btn("Edit", "seller-campaign-edit", c.id) + " " + btn((c.status === "Active" ? "Pause" : "Activate"), "seller-campaign-toggle", c.id),
  ])) : blank("campaigns")}</section>`;
}

/* ---------- affiliate (§20) ---------- */
function affiliatePage() {
  const aff = read("seller-affiliate", { code: "NOOK-UT-2026", earned: 0, referrals: [] });
  const choice = read("seller-choice-application", null);
  return `<section class="surface pad"><h2>Nook Affiliate</h2><p>Earn ৳200 for every seller you refer who lists their first product.</p>
  <p>Your referral link: <code>https://nook.example/r/${esc(aff.code)}</code> <button class="quiet" type="button" onclick="navigator.clipboard&&navigator.clipboard.writeText('https://nook.example/r/${esc(aff.code)}');this.textContent='Copied ✓'">Copy link</button></p>
  <p><strong>Total earned: ${cash(aff.earned)}</strong></p>
  ${aff.referrals.length ? table(["Seller referred", "Date", "Status", "Earned"], aff.referrals.map((r) => [esc(r.name), fmtDate(r.at), badge(r.status, r.status === "Signed up"), r.status === "Paid" ? cash(200) : cash(0)])) : blank("referrals")}</section>
  <section class="surface pad"><h2>Partnerships</h2><p><a class="quiet" href="${route("b2b")}">Sell on Nook Business (B2B) ↗</a></p>
  ${choice ? `<p>${badge("Application received")}<br><small class="muted">Monthly sales ${cash(choice.sales)} · Return rate ${esc(choice.returnRate)}%. We reply within 3 working days (demo).</small></p>`
    : `<form class="suite-form" data-form="seller-choice-apply"><h3>Become a Nook Choice seller</h3><label>Monthly sales (BDT)<input name="sales" type="number" min="0" max="100000000" required></label><label>Return rate (%)<input name="returnRate" type="number" min="0" max="100" required></label><button class="solid">Submit application</button></form>`}</section>`;
}

/* ---------- settings / staff / domains / payments (§21) ---------- */
function settingsPage() {
  const prefs = read("seller-notifications-prefs", { order: true, message: true, returns: true, payout: true, weekly: false });
  const extras = read("seller-store", {});
  const store = activeStore();
  return `<section class="surface pad"><h2>Settings</h2><form class="suite-form" data-form="seller-settings">
  <label>Store name<input name="name" required maxlength="40" value="${esc(store.name)}"></label>
  <label>Contact email<input name="email" type="email" maxlength="120" value="${esc(storeProfile(activeStoreId())?.email ?? "")}"></label>
  <label>Currency<input value="BDT (৳) — fixed" disabled></label>
  <label>Language<select name="language"><option>English</option><option>বাংলা</option></select></label>
  <fieldset><legend>Notification preferences</legend>
  ${[["order", "New order"], ["message", "New message"], ["returns", "Return request"], ["payout", "Payout completed"], ["weekly", "Weekly summary"]].map(([k, l]) => `<label class="facet-check"><input type="checkbox" name="${k}" ${prefs[k] ? "checked" : ""}> ${l}</label>`).join("")}</fieldset>
  <label class="facet-check"><input type="checkbox" name="vacation" ${extras.vacationUntil ? "checked" : ""}> Vacation mode (storefront shows “This store is on a short break” and listings are hidden from search)</label>
  <label>Back on (date)<input name="vacationUntil" type="date" value="${esc((extras.vacationUntil ?? "").slice(0, 10))}"></label>
  <button class="solid">Save settings</button></form></section>`;
}
function staffPage() {
  const roles = list("staff");
  return `<section class="surface pad"><div class="small-heading"><h2>Users & permissions</h2>${btn("Add team role", "seller-staff-new", "")}</div>
  <p class="muted">Invitations are not sent in this demo.</p>
  ${roles.length ? table(["Name", "Role", "Permissions", "Action"], roles.map((r) => [esc(r.f0), esc(r.f1), esc((r.perms ?? []).join(", ") || "—"), btn("Edit permissions", "seller-staff-edit", r.id)])) : blank("team roles")}</section>`;
}
function domainsPage() {
  const domains = list("domains");
  const store = activeStore();
  return `<section class="surface pad"><div class="small-heading"><h2>Domains</h2>${btn("Add domain", "seller-domain-new", "")}</div>
  <p class="muted">DNS is not changed in this demo.</p>
  ${domains.length ? table(["Domain", "Status", "Action"], domains.map((d) => [esc(d.f0), badge(d.status ?? "Pending DNS", (d.status ?? "Pending DNS") !== "Connected"), btn("Remove", "seller-domain-delete", d.id)])) : blank("domains")}
  <p>Or use a Nook subdomain: <code>${esc(store.slug ?? store.id)}.nook.example</code> <button class="quiet" type="button" data-do="seller-subdomain" data-value="">Use this subdomain</button></p></section>`;
}
function paymentsPage() {
  const methods = list("payments");
  const profile = storeProfile(activeStoreId());
  return `<section class="surface pad"><div class="small-heading"><h2>Payments</h2>${btn("Add payment method", "seller-payment-new", "")}</div>
  <p class="muted">Payout method: ${esc(profile ? profile.payoutMethod + " · " + (profile.payoutDetail ?? "") : "bKash (demo)")}</p>
  <p class="muted">Nook fee: 5% of completed orders. No listing fee.</p>
  ${methods.length ? table(["Payment method", "Provider", "Action"], methods.map((m) => [esc(m.f0), esc(m.f1 ?? "—"), btn("Edit", "seller-payment-edit", m.id)])) : blank("payment configurations")}</section>`;
}

/* ---------- guides (§22), DS Centre, Developer ---------- */
const GUIDE_SECTIONS = [
  ["Basic Rules", [["How to list your first product", "Add a clear title, at least 3 photos, a price, and stock. Publish when the listing quality score reads Good."], ["Seller performance rules", "Keep response rate above 90%, on-time shipping above 95%, and dispute rate below 1% to stay in good standing."]]],
  ["Shop Management", [["Packing & shipping checklist", "Pack in a sturdy box, include the packing slip, and hand the parcel to your courier within the handling time on your shipping template."], ["Store announcement", "Use the announcement bar on your Store profile for sales and holiday notices."]]],
  ["Product Management", [["Listing quality", "Titles, photos, descriptions, specs, and variants all count. Listings rated Needs work rank lower in search."], ["Variants & stock", "Track stock per size or colour. Low-stock alerts use the threshold you set per product."]]],
  ["Transaction Management", [["How payouts work", "Payouts go to bKash, Nagad, or your bank in 1–2 working days. The 5% marketplace fee is taken from completed orders only."], ["Return & refund rules", "7-day easy returns. Refunds go back to the original payment method within 3 working days."]]],
  ["Logistics Management", [["Choosing a courier", "Pathao, Steadfast, and RedX are connected in this demo. Add the courier tracking number when you mark an order shipped."], ["Delivery windows", "Set per-zone rates and windows in Shipping templates. Free shipping over ৳2,000 is the default threshold."]]],
  ["Violation Penalty Rules", [["What counts as a violation", "Counterfeit goods, misleading photos, late shipping, and cancelling paid orders. Repeated violations can pause a store."], ["Appeals", "Reply to the violation notice from Notifications within 7 days to appeal."]]],
  ["Merchant Service Agreement", [["Fees on Nook", "5% on completed orders, no listing fee. Coupons and campaign fees are shown before you confirm them."], ["Your responsibilities", "Ship on time, answer buyers, and honour the return policy on your store."]]],
  ["Rule Updates", [["Latest updates", "Nook Coins launch — buyers now earn 1 coin per ৳100 spent at your store. Campaign nominations for Nook Big Sale close Dec 1."]]],
];
function guidesPage(params) {
  const q = (params.get("q") ?? "").toLowerCase();
  return `<section class="surface pad"><div class="small-heading"><h2>Seller guides & policies</h2></div>
  <form class="seller-filters" action="/commerce.html"><input type="hidden" name="view" value="seller"><input type="hidden" name="tab" value="guides">
  <label>Search guides<input type="search" name="q" value="${esc(params.get("q") ?? "")}" placeholder="e.g. payout, returns, fees" maxlength="80"></label><button class="solid" type="submit">Search</button></form>
  ${GUIDE_SECTIONS.map(([section, items]) => {
    const hit = items.filter(([t, b]) => !q || (t + " " + b).toLowerCase().includes(q));
    if (!hit.length) return "";
    return `<h3>${esc(section)}</h3>${hit.map(([t, b]) => `<details><summary>${esc(t)}</summary><p>${esc(b)}</p></details>`).join("")}`;
  }).join("")}
  <h3>Contact Nook seller support</h3><form class="suite-form" data-form="seller-support"><label>Your question<textarea name="message" rows="3" required maxlength="500"></textarea></label><button class="solid">Send to support</button><p class="muted">We reply within 1 working day (demo).</p></form></section>`;
}
function dsCentrePage(params) {
  const winning = [...catalogProducts].sort((a, b) => (b.sold ?? 0) - (a.sold ?? 0)).slice(0, 8);
  const fast = catalogProducts.filter((p) => p.freeShipping).sort((a, b) => (b.sold ?? 0) - (a.sold ?? 0)).slice(0, 8);
  const pickedId = params.get("product");
  const picked = catalogProducts.find((p) => p.id === pickedId);
  const similar = picked ? catalogProducts.filter((p) => p.category === picked.category && p.id !== picked.id).sort((a, b) => (b.sold ?? 0) - (a.sold ?? 0)).slice(0, 4) : [];
  const catAvg = picked ? Math.round(catalogProducts.filter((p) => p.category === picked.category).reduce((s, p) => s + p.price, 0) / Math.max(1, catalogProducts.filter((p) => p.category === picked.category).length)) : 0;
  const card = (p) => `<article class="mini-card"><a href="${url("product", { id: p.id })}"><div class="mini-image">${productImage(p, "", 'loading="lazy"')}</div><div class="mini-copy"><small>${esc(categoryName(p))}</small><h3>${esc(p.name)}</h3><span class="money">${cash(p.price)}</span> <small class="muted">${p.sold ?? 0} sold${p.freeShipping ? " · Free shipping" : ""}</small></div></a></article>`;
  return `<section class="surface pad"><h2>DS Centre</h2><p class="muted">Find products to sell — winning products, fast-delivery picks, and product analysis from catalogue data. Demo only.</p></section>
  <section class="surface pad"><h2>Winning products — recent bestselling</h2><div class="suite-grid">${winning.map(card).join("")}</div></section>
  <section class="surface pad"><h2>Fast delivery</h2><div class="suite-grid">${fast.map(card).join("")}</div></section>
  <section class="surface pad"><h2>Product analysis</h2><form class="seller-filters" action="/commerce.html"><input type="hidden" name="view" value="seller"><input type="hidden" name="tab" value="ds-centre"><label>Pick a product<select name="product">${catalogProducts.slice(0, 60).map((p) => `<option value="${esc(p.id)}" ${p.id === pickedId ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></label><button class="solid" type="submit">Analyse</button></form>
  ${picked ? `<dl class="facts"><div><dt>Product</dt><dd>${esc(picked.name)}</dd></div><div><dt>Price vs department average</dt><dd>${cash(picked.price)} vs ${cash(catAvg)}</dd></div><div><dt>Orders</dt><dd>${picked.sold ?? 0} sold</dd></div><div><dt>Free shipping</dt><dd>${picked.freeShipping ? "Yes" : "No"}</dd></div><div><dt>Rating</dt><dd>${(picked.rating ?? 0).toFixed(1)} / 5</dd></div></dl><h3>Similar products</h3><div class="suite-grid">${similar.map(card).join("")}</div>` : `<p class="muted">Pick a product to compare price, orders, shipping, and similar listings.</p>`}</section>
  <section class="surface pad"><h2>Dropshipping API — demo services</h2>${["Product search", "Category & attributes", "Freight & shipment", "Product management", "Order sync", "Inventory sync", "Pricing rules", "Image library", "Supplier directory", "Logistics tracking", "Returns sync", "Payout reports", "Coupon engine", "Review import", "Bulk listing", "Webhook events"].map((s) => `<p><span>${s}</span> ${badge("Demo")}</p>`).join("")}</section>`;
}
function developerPage() {
  const sections = [
    ["Product API", "List, create, and update products. GET /v1/products · POST /v1/products · PATCH /v1/products/{id}"],
    ["Category & attributes API", "Departments, subcategories, and attribute keys per department. GET /v1/categories · GET /v1/categories/{id}/attributes"],
    ["Freight & shipment API", "Shipping templates, zones, and courier tracking. GET /v1/freight/templates · GET /v1/shipments/{tracking}"],
    ["Product management API", "Variants, stock, images, and listing quality. PATCH /v1/products/{id}/stock · POST /v1/products/{id}/images"],
    ["Orders API", "List orders, update status, add tracking. GET /v1/orders · PATCH /v1/orders/{id}"],
    ["Marketing API", "Campaigns and promoted listings. GET /v1/campaigns · POST /v1/campaigns"],
  ];
  return `<section class="surface pad"><h2>Developer & API</h2><p class="muted">Mock reference for Nook's seller APIs. No real calls are made — endpoints below are demo references only.</p>
  ${sections.map(([t, b]) => `<h3>${esc(t)}</h3><p><code>${esc(b)}</code></p>`).join("")}
  <h3>Demo reference</h3><pre class="seller-code">curl -H "Authorization: Bearer DEMO-KEY" \\
  https://api.nook.example/v1/products?store=urban</pre>
  <p class="muted">Auth in this demo is a placeholder key. Never put a real key in a listing or a shared file.</p></section>`;
}

/* ---------- remaining pages ---------- */
/* A checkout preview expires 30 minutes after it was written (newer
   previews carry expiresAt; older ones fall back to updatedAt + 30 min).
   Seller Center ignores stale previews instead of listing a dead
   "incomplete checkout" forever. */
function checkoutPreviewFresh(entry) {
  if (!entry) return false;
  const expiry = entry.expiresAt ? Date.parse(entry.expiresAt) : Date.parse(entry.updatedAt) + 30 * 60 * 1000;
  return Number.isFinite(expiry) && expiry > Date.now();
}
function abandonedPage() {
  const raw = read("checkout-preview", null);
  const entry = checkoutPreviewFresh(raw) ? raw : null;
  return `<section class="surface pad"><h2>Incomplete checkouts</h2><p class="muted">The latest checkout started in this browser appears here until an order is placed.</p>${
    entry
      ? table(["Checkout", "Items", "Total", "Last activity", "Action"], [[
          esc(entry.id), esc(entry.units), cash(entry.total),
          esc(new Date(entry.updatedAt).toLocaleString("en-BD", { timeZone: "Asia/Dhaka" })),
          btn("View details", "seller-checkout", entry.id),
        ]])
      : blank("incomplete checkouts")
  }</section>`;
}
function records(tab) {
  const config = configurations[tab];
  const entries = list(tab);
  return `<section class="surface pad"><div class="small-heading"><h2>${esc(labels[tab])}</h2><div class="pdp-shortcuts">${tab === "online-store" ? `<a class="quiet" href="${url("store", { id: sellerStoreId })}">Preview storefront ↗</a>` : ""}${btn(config.action, "seller-record", tab)}</div></div><p class="muted">${config.intro}</p>${
    entries.length
      ? table(
          [...config.fields.map((x) => x[0]), "Status", "Action"],
          entries.map((x) => [
            ...config.fields.map((_, i) => esc(x["f" + i] ?? "—")),
            badge(tab === "online-store" ? "Visible in local storefront" : x.active ? "Active" : "Local draft", Boolean(x.active)),
            btn("Edit", "seller-record", tab + ":" + x.id),
          ]),
        )
      : "<div class='record-empty'>" + blank(labels[tab] + " records") + "</div>"
  }</section>`;
}
function content(tab, params) {
  if (tab === "overview") return overviewPage(params);
  if (tab === "analytics") return analyticsPage(params);
  if (tab === "orders") return ordersPage(params);
  if (tab === "abandoned") return abandonedPage();
  if (tab === "returns") return returnsPage(params);
  if (tab === "products") return productsPage(params);
  if (tab === "inventory") return inventoryPage(params);
  if (tab === "messages") return messagesPage(params);
  if (tab === "customers") return customersPage(params);
  if (tab === "reviews") return reviewsPage();
  if (tab === "promotions") return promotionsPage(params);
  if (tab === "discounts") return promotionsPage({ ...params, get: (k) => (k === "sub" ? "coupons" : params.get(k)) });
  if (tab === "campaigns") return promotionsPage({ ...params, get: (k) => (k === "sub" ? "campaigns" : params.get(k)) });
  if (tab === "store-profile") return storeProfilePage();
  if (tab === "store-categories") return storeCategoriesPage();
  if (tab === "finances") return financesPage();
  if (tab === "shipping") return shippingPage();
  if (tab === "payments") return paymentsPage();
  if (tab === "performance") return performancePage();
  if (tab === "notifications") return notificationsPage();
  if (tab === "marketing") return marketingPage();
  if (tab === "affiliate") return affiliatePage();
  if (tab === "settings") return settingsPage();
  if (tab === "staff") return staffPage();
  if (tab === "domains") return domainsPage();
  if (tab === "guides") return guidesPage(params);
  if (tab === "ds-centre") return dsCentrePage(params);
  if (tab === "developer") return developerPage();
  if (tab === "b2b") {
    const rows = read("quotes", []);
    return `<section class="surface pad"><div class="small-heading"><h2>Quote inbox</h2><a class="quiet" href="${url("rfq")}">Buyer quote form</a></div>${
      rows.length
        ? table(["Request", "Product", "Quantity", "Destination", "Status", "Action"], rows.map((q) => [
            esc(q.id), esc(q.product), esc(q.quantity), esc(q.destination),
            badge(quoteStatus(q), !q.offer),
            btn(q.offer ? "View offer" : "Review request", "seller-quote", q.id),
          ]))
        : blank("quote requests")
    }</section>`;
  }
  return records(tab);
}

/* Buyer-opened disputes live in the "disputes" key (suite.js) with shape
   { order, reason, details, at, status: "Opened" }; the Seller Center shows
   them as DSP-B-<order> and must be able to open, reply to, refund and
   escalate them just like its own seeded disputes. */
const buyerDisputeById = (id) => {
  if (!String(id).startsWith("DSP-B-")) return null;
  const raw = read("disputes", []).find((x) => "DSP-B-" + x.order === id);
  if (!raw) return null;
  return { id, orderId: raw.order, buyer: "Buyer", reason: raw.reason, status: raw.status || "Opened",
    messages: [{ from: "buyer", text: raw.details || raw.reason, at: raw.at }],
    sellerReply: raw.sellerReply || "", refundOffered: raw.refundOffered || 0 };
};
const disputeById = (id) =>
  read("seller-disputes", []).find((x) => x.id === id) ?? buyerDisputeById(id);
/* Mirror a seller dispute decision back to the buyer's dispute record
   (F4-07): the buyer side renders d.status as a badge, so "Resolved" /
   "Rejected" flow through unchanged. */
function applyDisputeDecision(id, patch, note) {
  if (String(id).startsWith("DSP-B-")) {
    const ds = read("disputes", []);
    const i = ds.findIndex((x) => "DSP-B-" + x.order === id);
    if (i < 0) return false;
    ds[i] = { ...ds[i], ...patch, ...(note ? { sellerReply: note } : {}) };
    write("disputes", ds);
    return true;
  }
  const ds = read("seller-disputes", []);
  const i = ds.findIndex((x) => x.id === id);
  if (i < 0) return false;
  ds[i] = { ...ds[i], ...patch, messages: note ? [...ds[i].messages, { from: "seller", text: note, at: new Date().toISOString() }] : ds[i].messages };
  write("seller-disputes", ds);
  return true;
}

/* ---------- events ---------- */
function editFields(fields, values) {
  return fields.map(([label, type], i) =>
    `<label>${esc(label)}${type === "textarea" ? `<textarea name="f${i}" rows="3" maxlength="500">${esc(values["f" + i] ?? "")}</textarea>` : `<input name="f${i}" type="${["number", "percent"].includes(type) ? "number" : "text"}" ${i === 0 ? "required" : ""} ${type === "code" ? 'maxlength="20" pattern="[A-Za-z0-9\\-]{3,20}"' : type === "percent" ? 'min="1" max="100" required' : type === "number" ? 'min="0" max="100000000"' : 'maxlength="120"'} value="${esc(values["f" + i] ?? "")}">`}</label>`).join("");
}
const subsFor = (cat) => {
  const dept = departments.find(([k]) => k === cat);
  return dept ? dept[2].split("|") : [];
};
function productEditModal(record) {
  const variants = record?.variants ?? [];
  const specs = record?.specs ?? [];
  const photos = record?.photos ?? [];
  const vstock = read("seller-variant-stock", {});
  return `<form class="suite-form" data-form="seller-product">
    <input type="hidden" name="id" value="${esc(record?.id ?? "")}">
    <label>Product name<input name="name" required maxlength="120" value="${esc(record?.name ?? "")}"></label>
    <label>Department<select name="category">${departments.map(([key, label]) => `<option value="${key}" ${key === record?.category ? "selected" : ""}>${esc(label)}</option>`).join("")}</select></label>
    <label>Subcategory<select name="subcategory">${subsFor(record?.category ?? "women").map((s) => `<option ${s === record?.subcategory ? "selected" : ""}>${esc(s)}</option>`).join("")}</select></label>
    <label>Price (BDT)<input name="price" type="number" required min="1" max="1000000" value="${esc(record?.price ?? "")}"></label>
    <label>Compare-at / original price (BDT)<input name="original" type="number" min="0" max="1000000" value="${esc(record?.original ?? "")}"></label>
    <label>Description<textarea name="description" rows="3" maxlength="500">${esc(record?.description ?? "")}</textarea></label>
    <fieldset><legend>Variants (up to 3 — e.g. Size: S, M, L)</legend>${[0, 1, 2].map((i) => `<label>Variant ${i + 1} name<input name="vname${i}" maxlength="30" value="${esc(variants[i]?.name ?? "")}"></label><label>Options (comma-separated)<input name="vopts${i}" maxlength="120" value="${esc((variants[i]?.options ?? []).join(", "))}"></label>`).join("")}</fieldset>
    <fieldset><legend>Specifications (up to 4 rows)</legend>${[0, 1, 2, 3].map((i) => `<label>Spec ${i + 1} — key<input name="skey${i}" maxlength="40" value="${esc(specs[i]?.k ?? "")}"></label><label>Value<input name="sval${i}" maxlength="80" value="${esc(specs[i]?.v ?? "")}"></label>`).join("")}</fieldset>
    <label>Demo product photo<select name="photo"><option value="">No photo</option>${catalogProducts.map((item) => `<option value="${item.id}" ${record?.photo === item.id ? "selected" : ""}>${esc(item.name)}</option>`).join("")}</select></label>
    ${uploadField("photoData", "Upload image (demo — stored in your browser)")}
    ${photos.filter((p) => String(p).startsWith("data:")).map((p, i) => `<p><img src="${p}" alt="" style="width:48px;height:48px;object-fit:cover;border-radius:8px"> Uploaded image ${i + 1}</p>`).join("")}
    ${record ? "" : '<label>Available units<input name="units" type="number" min="0" max="999999" value="0" required></label>'}
    ${variants.length ? `<fieldset><legend>Stock per variant</legend>${variants.flatMap((v) => v.options.map((o) => `<label>${esc(v.name)}: ${esc(o)}<input name="vs_${esc(v.name)}:${esc(o)}" type="number" min="0" max="999999" value="${esc(vstock[(record.id) + ":" + v.name + ":" + o] ?? "")}"></label>`)).join("")}</fieldset>` : ""}
    <label>Shipping template<select name="shippingTemplate">${read("seller-shipping-templates", []).map((t) => `<option value="${esc(t.id)}" ${t.id === (record?.shippingTemplate ?? "TPL-STD") ? "selected" : ""}>${esc(t.name)}</option>`).join("")}</select></label>
    <label class="facet-check"><input type="checkbox" name="freeShipping" ${record?.freeShipping ? "checked" : ""}> Free shipping</label>
    <label class="facet-check"><input type="checkbox" name="choice" ${record ? (record.choice ? "checked" : "") : (read("seller-profile", {}).choiceOn ? "checked" : "")}> Nook Choice badge (needs free shipping on)</label>
    <label>Listing status<select name="published"><option value="no">Draft</option><option value="yes" ${record?.published ? "selected" : ""}>Published</option></select></label>
    ${record ? `<p class="muted">Listing quality: <strong>${qualityScore(record).label} ${qualityScore(record).score}/100</strong> — ${esc(qualityScore(record).hint)}</p>` : ""}
    <button class="solid">Save product</button></form>`;
}
export function sellerEvent(action, value, { modal, notify, paint }) {
  if (action === "seller-dismiss-note") {
    document.querySelector(".seller-demo-note")?.remove();
    return true;
  }
  if (action === "seller-switch-store") {
    const owned = [baseStores.find((s) => s.id === sellerStoreId), ...registeredStores()];
    modal("Switch store", owned.map((s) => `<p><button class="quiet" type="button" data-do="seller-switch-to" data-value="${esc(s.id)}">${esc(s.name)}</button>${s.id === activeStoreId() ? " " + badge("Current") : ""}</p>`).join(""));
    return true;
  }
  if (action === "seller-switch-to") {
    write("seller-active-store", value);
    notify("Switched store.");
    paint();
    return true;
  }
  if (action === "seller-quote") {
    const request = read("quotes", []).find((entry) => entry.id === value);
    if (!request) return false;
    const { offer, decision } = request;
    modal(request.id, `<dl class="facts"><div><dt>Product</dt><dd>${esc(request.product)}</dd></div><div><dt>Request type</dt><dd>${esc(request.kind)}</dd></div><div><dt>Requested quantity</dt><dd>${esc(request.quantity)}</dd></div><div><dt>Destination</dt><dd>${esc(request.destination)}</dd></div><div><dt>Requirements</dt><dd>${esc(request.requirements || "—")}</dd></div></dl>${
      offer ? `<p>${cash(offer.unit)} per unit · ${offer.quantity} units · ${offer.days} days</p><p>${esc(offer.notes)}</p>${badge(decision ?? "Offer ready")}`
        : `<form class="suite-form" data-form="seller-quote"><input type="hidden" name="id" value="${esc(value)}"><label>Unit price (BDT)<input name="unit" type="number" min="1" max="1000000" required></label><label>Offer quantity<input name="quantity" type="number" min="1" max="9999" value="${esc(request.quantity)}" required></label><label>Lead time (days)<input name="days" type="number" min="1" max="365" required></label><label>Offer notes<textarea name="notes" rows="3" maxlength="500"></textarea></label><button class="solid">Save buyer offer</button></form>`}`);
  } else if (action === "seller-checkout") {
    const entry = read("checkout-preview", null);
    if (!entry || !checkoutPreviewFresh(entry) || entry.id !== value) return false;
    modal(value, `<p>${esc(entry.city)} · ${cash(entry.total)}</p><ul>${entry.items.map((item) => `<li>${esc(item.name)} · ${esc(item.variant)} × ${item.quantity}</li>`).join("")}</ul>`);
  } else if (action === "seller-return") {
    const entry = read("seller-returns", []).find((item) => item.order === value)
      ?? read("returns", []).find((item) => item.order === value);
    if (!entry) return false;
    const status = returnStatus(entry);
    const transitions = returnTransitions[status] ?? [];
    modal("Return for " + value, `<dl class="facts"><div><dt>Reason</dt><dd>${esc(entry.reason)}</dd></div><div><dt>Status</dt><dd>${esc(status)}</dd></div><div><dt>Refund amount</dt><dd>${entry.refund ? cash(entry.refund) : "—"}</dd></div>${entry.photos ? `<div><dt>Buyer photos</dt><dd>${esc(entry.photos)}</dd></div>` : ""}</dl>${
      transitions.length
        ? `<form class="suite-form" data-form="seller-return"><input type="hidden" name="order" value="${esc(value)}"><label>Update return status<select name="status">${transitions.map((step) => `<option>${step}</option>`).join("")}</select></label><label>Refund amount (BDT)<input name="refund" type="number" min="0" max="1000000" value="${esc(entry.refund ?? "")}"></label><label>Reason code<select name="reason">${["Damaged", "Wrong item", "Size issue", "Changed mind", "Late delivery"].map((r) => `<option ${r === entry.reason ? "selected" : ""}>${r}</option>`).join("")}</select></label><label>Note to buyer<textarea name="note" rows="3" maxlength="300"></textarea></label><button class="solid">Save return decision</button></form>`
        : entry.note ? `<p class="store-description">${esc(entry.note)}</p>` : ""}`);
  } else if (action === "seller-dispute") {
    const d = read("seller-disputes", []).find((x) => x.id === value) ?? buyerDisputeById(value);
    if (!d) return false;
    const total = allOrders().find((o) => o.id === d.orderId)?.total ?? 0;
    const deadline = disputeDeadline(d);
    const open = ["Open", "Opened", "Under review"].includes(d.status);
    modal("Dispute — " + d.orderId, `<dl class="facts"><div><dt>Buyer</dt><dd>${esc(d.buyer)}</dd></div><div><dt>Reason</dt><dd>${esc(d.reason)}</dd></div><div><dt>Status</dt><dd>${esc(d.status)}</dd></div>${deadline ? `<div><dt>Respond by</dt><dd>${fmtDate(deadline.toISOString())} (3-day response window)</dd></div>` : ""}${total ? `<div><dt>Order total</dt><dd>${cash(total)}</dd></div>` : ""}</dl>${d.messages.map((m) => `<p class="seller-bubble ${m.from === "seller" ? "mine" : ""}">${esc(m.text)}</p>`).join("")}
    ${d.sellerReply ? `<p class="seller-reply"><strong>Seller reply:</strong> ${esc(d.sellerReply)}</p>` : ""}${d.refundOffered ? `<p><strong>Refund offered:</strong> ${cash(d.refundOffered)}</p>` : ""}
    ${open ? `<form class="suite-form" data-form="seller-dispute-reply"><input type="hidden" name="id" value="${esc(d.id)}"><label>Reply to buyer<textarea name="text" rows="3" required maxlength="500"></textarea></label><button class="solid">Send reply</button></form>
    <form class="suite-form" data-form="seller-dispute-refund"><input type="hidden" name="id" value="${esc(d.id)}"><label>Offer partial refund (BDT)<input name="amount" type="number" min="1" max="1000000" required></label><button class="quiet">Offer partial refund</button></form>
    <form class="suite-form" data-form="seller-dispute-accept"><input type="hidden" name="id" value="${esc(d.id)}"><p class="muted">Accept the dispute and refund the full order total${total ? ` (${cash(total)})` : ""}.</p><button class="solid">Accept — full refund</button></form>
    <form class="suite-form" data-form="seller-dispute-reject"><input type="hidden" name="id" value="${esc(d.id)}"><label>Reject reason<input name="reason" required maxlength="200" placeholder="Why is this dispute not valid?"></label><button class="quiet">Reject dispute</button></form>
    <form class="suite-form" data-form="seller-dispute-resolve"><input type="hidden" name="id" value="${esc(d.id)}"><button class="quiet">Mark resolved</button></form>
    <button class="quiet" type="button" data-do="seller-dispute-escalate" data-value="${esc(d.id)}">Escalate to Nook</button>` : `<p class="muted">This dispute is ${esc(d.status.toLowerCase())} — no further action is needed.</p>`}`);
  } else if (action === "seller-dispute-escalate") {
    if (String(value).startsWith("DSP-B-")) {
      const ds = read("disputes", []);
      const i = ds.findIndex((x) => "DSP-B-" + x.order === value);
      if (i < 0) return false;
      ds[i] = { ...ds[i], status: "Escalated to Nook" };
      write("disputes", ds);
      notify("Dispute escalated to Nook.");
      paint();
      return true;
    }
    const ds = read("seller-disputes", []);
    const i = ds.findIndex((x) => x.id === value);
    if (i < 0) return false;
    ds[i] = { ...ds[i], status: "Escalated to Nook" };
    write("seller-disputes", ds);
    notify("Dispute escalated to Nook.");
    paint();
  } else if (action === "seller-record") {
    const [tab, id] = value.split(":");
    const config = configurations[tab];
    if (!config) return false;
    const record = list(tab).find((x) => x.id === id) ?? (config.singleton ? list(tab)[0] : undefined) ?? {};
    modal(config.action, `<form class="suite-form" data-form="seller-record"><input type="hidden" name="tab" value="${tab}"><input type="hidden" name="id" value="${esc(record.id ?? "")}">${editFields(config.fields, record)}<button class="solid">Save changes</button></form>`);
  } else if (action === "seller-product-edit") {
    const record = sellerListings().find((x) => x.id === value);
    modal(record ? "Edit product" : "Add product", productEditModal(record));
  } else if (action === "seller-duplicate") {
    const p = sellerListings().find((x) => x.id === value);
    if (!p) return false;
    const copy = { ...p, id: recordId("SKU"), name: p.name + " (Copy)", published: false };
    write("seller-products", [copy, ...sellerListings()]);
    notify("Duplicated as draft.");
    paint();
  } else if (action === "seller-delete") {
    modal("Delete this listing?", `<p>“${esc(sellerListings().find((x) => x.id === value)?.name ?? value)}” will be removed. This cannot be undone in this demo.</p><form class="suite-form" data-form="seller-delete"><input type="hidden" name="id" value="${esc(value)}"><button class="solid">Delete listing</button></form>`);
  } else if (action === "seller-bulk-upload") {
    modal("Bulk upload (CSV)", `<p class="muted">Columns: name, department, price, original, stock, description. Valid rows become Draft listings; rows with errors are skipped and counted in the confirmation.</p><p><button class="quiet" type="button" data-do="seller-bulk-template" data-value="">Download template</button></p><form class="suite-form" data-form="seller-bulk-import"><label>Paste CSV<textarea name="csv" rows="8" required maxlength="20000" placeholder="name,department,price,original,stock,description"></textarea></label><button class="solid">Validate & import</button></form>`);
  } else if (action === "seller-bulk-template") {
    download("nook-products-template.csv", "name,department,price,original,stock,description\nExample Kurta,women,1299,1999,25,Cotton kurta with embroidery\n");
    notify("Template downloaded.");
  } else if (action === "seller-export-products") {
    const rows = [["id", "name", "category", "price", "original", "stock", "status"].join(",")];
    sellerListings().forEach((p) => rows.push([p.id, `"${String(p.name).replace(/"/g, '""')}"`, p.category, p.price, p.original ?? "", read("seller-stock", {})[p.id] ?? p.units ?? 0, p.published ? "Published" : "Draft"].join(",")));
    download("nook-products.csv", rows.join("\n"));
    notify("Products exported.");
  } else if (action === "seller-export-transactions") {
    const rows = [["order", "total", "fee", "net"].join(",")];
    allOrders().forEach((o) => rows.push([o.id, o.total, Math.round(o.total * 0.05), o.total - Math.round(o.total * 0.05)].join(",")));
    download("nook-transactions.csv", rows.join("\n"));
    notify("Transactions exported.");
  } else if (action === "seller-stock") {
    const item = listings().find((x) => x.id === value);
    if (!item) return false;
    modal("Adjust inventory", `<form class="suite-form" data-form="seller-stock"><input type="hidden" name="id" value="${esc(value)}"><label>Available units<input name="units" type="number" min="0" max="999999" required value="${esc(stockFor(item))}"></label><button class="solid">Save inventory</button></form>`);
  } else if (action === "seller-threshold") {
    const th = read("seller-stock-thresholds", {})[value] ?? 5;
    modal("Low-stock threshold", `<form class="suite-form" data-form="seller-threshold"><input type="hidden" name="id" value="${esc(value)}"><label>Alert when stock is at or below<input name="threshold" type="number" min="0" max="999" required value="${esc(th)}"></label><button class="solid">Save threshold</button></form>`);
  } else if (action === "seller-stock-history") {
    const hist = read("seller-stock-history", {})[value] ?? [];
    modal("Stock history", hist.length ? `<ul>${hist.map((h) => `<li>${fmtDate(h.at)} — ${esc(h.text)}</li>`).join("")}</ul>` : blank("stock history"));
  } else if (action === "seller-order") {
    const order = allOrders().find((o) => o.id === value);
    if (!order) return false;
    const statuses = read("seller-order-status", {});
    const tracking = read("seller-order-tracking", {})[value];
    /* The select offers only the transitions legal from the current status
       (F4-03) — terminal states show just themselves. */
    const allowed = orderTransitionsFrom(orderStatus(order, statuses));
    modal("Manage " + value, orderDetailHTML(order) + `<form class="suite-form" data-form="seller-order"><input type="hidden" name="id" value="${esc(value)}"><label>Order status<select name="status">${allowed.map((s) => `<option ${orderStatus(order, statuses) === s ? "selected" : ""}>${s}</option>`).join("")}</select></label><label>Courier<select name="courier"><option value="">—</option>${COURIERS.map((c) => `<option ${c === tracking?.courier ? "selected" : ""}>${c}</option>`).join("")}</select></label><label>Tracking number<input name="tracking" maxlength="40" value="${esc(tracking?.tracking ?? "")}"></label><button class="solid">Save status</button></form>`);
  } else if (action === "seller-ship") {
    modal("Mark shipped — " + value, `<form class="suite-form" data-form="seller-ship"><input type="hidden" name="id" value="${esc(value)}"><label>Courier<select name="courier" required>${COURIERS.map((c) => `<option>${c}</option>`).join("")}</select></label><label>Tracking number<input name="tracking" required maxlength="40" placeholder="e.g. TRK88412093"></label><button class="solid">Mark shipped</button></form>`);
  } else if (action === "seller-deliver") {
    const st = orderStatus(allOrders().find((o) => o.id === value) ?? {}, read("seller-order-status", {}));
    if (st !== "Shipped") {
      notify("Ship the order before marking it delivered.");
      return true;
    }
    write("seller-order-status", { ...read("seller-order-status", {}), [value]: "Delivered" });
    notify(value + " marked delivered.");
    paint();
  } else if (action === "seller-message-buyer") {
    const order = allOrders().find((o) => o.id === value);
    if (!order) return false;
    const threads = read("seller-messages", []);
    let thread = threads.find((t) => t.orderId === value);
    if (!thread) {
      thread = { id: recordId("TH"), buyer: order.buyer ?? "Demo buyer", orderId: value, unread: false, messages: [] };
      write("seller-messages", [thread, ...threads]);
    }
    location.href = route("messages", { thread: thread.id });
  } else if (action === "seller-print-slip") {
    const order = allOrders().find((o) => o.id === value);
    if (!order) return false;
    const store = activeStore();
    const lines = (order.items ?? []).map(([id, qty]) => {
      const p = catalogProducts.find((x) => x.id === id) ?? sellerListings().find((x) => x.id === id);
      return `<tr><td>${esc(p?.name ?? id)}</td><td>${qty}</td><td>${cash((p?.price ?? 0) * qty)}</td></tr>`;
    }).join("");
    const html = `<!DOCTYPE html><title>Packing slip ${esc(order.id)}</title><body style="font-family:sans-serif"><h1>${esc(store.name)}</h1><p>Packing slip — Order ${esc(order.id)}</p><p>${esc(order.buyer ?? "Demo buyer")}<br>${esc(order.address ?? order.city)}<br>${esc(order.phone ?? "")}</p><table border="1" cellpadding="6"><tr><th>Item</th><th>Qty</th><th>Total</th></tr>${lines}</table><p>Total: ${cash(order.total)}</p><script>window.onload=function(){window.print()}</script></body>`;
    const w = window.open("", "_blank");
    if (w) { w.document.write(html); w.document.close(); }
    else modal("Packing slip — " + order.id, `<p>Pop-ups are blocked in this browser. Slip details: ${esc(order.buyer ?? "")}, ${esc(order.address ?? order.city)}, total ${cash(order.total)}.</p>`);
  } else if (action === "seller-cancel-order") {
    const st = orderStatus(allOrders().find((o) => o.id === value) ?? {}, read("seller-order-status", {}));
    if (["Delivered", "Completed", "Returned"].includes(st)) {
      notify("This order can't be cancelled — it is already " + st.toLowerCase() + ".");
      return true;
    }
    modal("Cancel order " + value, `<form class="suite-form" data-form="seller-cancel"><input type="hidden" name="id" value="${esc(value)}"><label>Reason<select name="reason"><option>Out of stock</option><option>Buyer requested</option><option>Address issue</option></select></label><button class="solid">Cancel order</button></form>`);
  } else if (action === "seller-refund-order") {
    const order = allOrders().find((o) => o.id === value);
    modal("Issue refund — " + value, `<form class="suite-form" data-form="seller-refund"><input type="hidden" name="id" value="${esc(value)}"><label>Reason<select name="reason"><option>Damaged</option><option>Wrong item</option><option>Size issue</option><option>Changed mind</option><option>Late delivery</option></select></label><label>Refund amount (BDT)<input name="amount" type="number" min="1" max="1000000" required value="${esc(order?.total ?? "")}"></label><button class="solid">Issue refund</button></form>`);
  } else if (action === "seller-edit-policy") {
    modal("Return policy", `<form class="suite-form" data-form="seller-return-policy"><label>Store return policy<textarea name="policy" rows="4" maxlength="400" required>${esc(read("seller-return-policy", ""))}</textarea></label><button class="solid">Save policy</button></form>`);
  } else if (action === "seller-coupon-new" || action === "seller-coupon-edit") {
    const c = action === "seller-coupon-edit" ? list("discounts").find((x) => x.id === value) : null;
    modal(c ? "Edit coupon" : "Create coupon", `<form class="suite-form" data-form="seller-coupon"><input type="hidden" name="id" value="${esc(c?.id ?? "")}">
    <label>Discount code<input name="code" required maxlength="20" pattern="[A-Za-z0-9\\-]{3,20}" value="${esc(c?.f0 ?? "")}"></label>
    <label>Percentage<input name="percent" type="number" min="1" max="100" required value="${esc(c?.f1 ?? "")}"></label>
    <label>Minimum subtotal (BDT)<input name="minimum" type="number" min="0" max="100000000" value="${esc(c?.f2 ?? 0)}"></label>
    <label>Start date<input name="start" type="date" value="${esc((c?.start ?? "").slice(0, 10))}"></label>
    <label>End date<input name="end" type="date" value="${esc((c?.end ?? "").slice(0, 10))}"></label>
    <label>Usage limit<input name="limit" type="number" min="1" max="10000" value="${esc(c?.limit ?? 100)}"></label>
    <label>Scope<select name="scope">${["Store coupon", "Product coupon"].map((s) => `<option ${s === (c?.scope ?? "Store coupon") ? "selected" : ""}>${s}</option>`).join("")}</select></label>
    <label class="facet-check"><input type="checkbox" name="active" ${c?.active !== false ? "checked" : ""}> Activate at checkout</label>
    <button class="solid">Save coupon</button></form>`);
  } else if (action === "seller-coupon-share") {
    if (navigator.clipboard) navigator.clipboard.writeText("https://nook.example/coupon/" + value);
    notify("Coupon link copied: nook.example/coupon/" + value);
  } else if (action === "seller-coupon-toggle") {
    const ds = list("discounts");
    const i = ds.findIndex((x) => x.id === value);
    if (i < 0) return false;
    ds[i] = { ...ds[i], active: !ds[i].active };
    write("seller-discounts", ds);
    notify(ds[i].active ? "Coupon activated." : "Coupon paused.");
    paint();
  } else if (action === "seller-sale-new") {
    modal("Create store sale", `<form class="suite-form" data-form="seller-sale"><label>Sale name<input name="name" required maxlength="80"></label><label>Discount %<input name="off" type="number" min="1" max="90" required></label><label>Applies to<select name="scope"><option>All products</option>${departments.slice(0, 12).map(([k, l]) => `<option>${esc(l)}</option>`).join("")}</select></label><label>Start date<input name="start" type="date" required></label><label>End date<input name="end" type="date" required></label><button class="solid">Create sale</button></form>`);
  } else if (action === "seller-sale-toggle") {
    const p = read("seller-promotions", { sales: [], bundles: [], campaigns: [] });
    const i = p.sales.findIndex((s) => s.id === value);
    if (i < 0) return false;
    p.sales[i] = { ...p.sales[i], active: !p.sales[i].active };
    write("seller-promotions", p);
    notify(p.sales[i].active ? "Sale live." : "Sale ended.");
    paint();
  } else if (action === "seller-bundle-new" || action === "seller-bundle-edit") {
    const p = read("seller-promotions", { sales: [], bundles: [], campaigns: [] });
    const b = action === "seller-bundle-edit" ? p.bundles.find((x) => x.id === value) : null;
    modal(b ? "Edit bundle deal" : "Create bundle deal", `<form class="suite-form" data-form="seller-bundle"><input type="hidden" name="id" value="${esc(b?.id ?? "")}">
    <label>Deal name<input name="name" required maxlength="80" value="${esc(b?.name ?? "")}" placeholder="Buy 2 get 10% off"></label>
    <label>Buy quantity<input name="qty" type="number" min="2" max="10" required value="${esc(b?.qty ?? 2)}"></label>
    <label>Discount %<input name="off" type="number" min="1" max="50" required value="${esc(b?.off ?? 10)}"></label>
    <label>Products</label><fieldset>${sellerListings().slice(0, 12).map((x) => `<label class="facet-check"><input type="checkbox" name="bndp_${esc(x.id)}" ${(b?.products ?? []).includes(x.id) ? "checked" : ""}> ${esc(x.name)}</label>`).join("")}</fieldset>
    <button class="solid">Save bundle deal</button></form>`);
  } else if (action === "seller-bundle-delete") {
    const p = read("seller-promotions", { sales: [], bundles: [], campaigns: [] });
    write("seller-promotions", { ...p, bundles: p.bundles.filter((b) => b.id !== value) });
    notify("Bundle deal deleted.");
    paint();
  } else if (action === "seller-campaign-join" || action === "seller-campaign-manage") {
    const p = read("seller-promotions", { sales: [], bundles: [], campaigns: [] });
    const c = p.campaigns.find((x) => x.event === value);
    modal("Nominate products — " + value, `<p class="muted">Nominate up to 5 products with a campaign price. Nominated products get a SuperDeals badge while the event runs.</p><form class="suite-form" data-form="seller-campaign-nominate"><input type="hidden" name="event" value="${esc(value)}">
    ${sellerListings().slice(0, 10).map((x) => { const nom = (c?.products ?? []).find((n) => n.id === x.id); return `<label class="facet-check"><input type="checkbox" name="pick_${esc(x.id)}" ${nom ? "checked" : ""}> ${esc(x.name)} — ${cash(x.price)}</label><label>Campaign price (BDT)<input name="price_${esc(x.id)}" type="number" min="1" max="1000000" value="${esc(nom?.price ?? "")}"></label>`; }).join("")}
    <button class="solid">Save nominations</button></form>`);
  } else if (action === "seller-storecat-new" || action === "seller-storecat-edit") {
    const extras = read("seller-store", {});
    const c = action === "seller-storecat-edit" ? (extras.storeCategories ?? []).find((x) => x.id === value) : null;
    modal(c ? "Edit store category" : "New store category", `<form class="suite-form" data-form="seller-storecat"><input type="hidden" name="id" value="${esc(c?.id ?? "")}">
    <label>Category name<input name="name" required maxlength="40" value="${esc(c?.name ?? "")}"></label>
    <label>Products</label><fieldset>${sellerListings().slice(0, 12).map((x) => `<label class="facet-check"><input type="checkbox" name="catp_${esc(x.id)}" ${(c?.products ?? []).includes(x.id) ? "checked" : ""}> ${esc(x.name)}</label>`).join("")}</fieldset>
    <button class="solid">Save category</button></form>`);
  } else if (action === "seller-storecat-delete") {
    const extras = read("seller-store", {});
    write("seller-store", { ...extras, storeCategories: (extras.storeCategories ?? []).filter((c) => c.id !== value) });
    notify("Category deleted.");
    paint();
  } else if (action === "seller-withdraw") {
    const balance = read("seller-balance", { available: 0, pending: 0 });
    const profile = storeProfile(activeStoreId());
    modal("Request payout", `<form class="suite-form" data-form="seller-payout"><label>Amount (BDT) — available ${cash(balance.available)}<input name="amount" type="number" min="1" max="${balance.available}" required></label><label>Payout method<select name="method"><option ${profile?.payoutMethod === "bKash" ? "selected" : ""}>bKash</option><option ${profile?.payoutMethod === "Nagad" ? "selected" : ""}>Nagad</option><option ${profile?.payoutMethod === "Bank transfer" ? "selected" : ""}>Bank transfer</option></select></label><p class="muted">Arrives in 1–2 working days (demo).</p><button class="solid">Request payout</button></form>`);
  } else if (action === "seller-template-new" || action === "seller-template-edit") {
    const t = action === "seller-template-edit" ? read("seller-shipping-templates", []).find((x) => x.id === value) : null;
    modal(t ? "Edit shipping template" : "Add shipping template", `<form class="suite-form" data-form="seller-template"><input type="hidden" name="id" value="${esc(t?.id ?? "")}">
    <label>Template name<input name="name" required maxlength="60" value="${esc(t?.name ?? "")}"></label>
    <label>Dhaka rate (BDT)<input name="dhakaRate" type="number" min="0" max="10000" required value="${esc(t?.zones?.[0]?.rate ?? 60)}"></label>
    <label>Dhaka window<input name="dhakaWindow" maxlength="40" value="${esc(t?.zones?.[0]?.window ?? "1–2 days")}"></label>
    <label>Outside Dhaka rate (BDT)<input name="outsideRate" type="number" min="0" max="10000" required value="${esc(t?.zones?.[1]?.rate ?? 120)}"></label>
    <label>Outside Dhaka window<input name="outsideWindow" maxlength="40" value="${esc(t?.zones?.[1]?.window ?? "2–4 days")}"></label>
    <label>Free shipping over (BDT, 0 = never)<input name="freeOver" type="number" min="0" max="1000000" value="${esc(t?.freeOver ?? 0)}"></label>
    <label class="facet-check"><input type="checkbox" name="isDefault" ${t?.isDefault ? "checked" : ""}> Default template</label>
    <button class="solid">Save template</button></form>`);
  } else if (action === "seller-template-delete") {
    write("seller-shipping-templates", read("seller-shipping-templates", []).filter((t) => t.id !== value));
    notify("Template deleted.");
    paint();
  } else if (action === "seller-campaign-new" || action === "seller-campaign-edit") {
    const c = action === "seller-campaign-edit" ? marketingCampaigns().find((x) => x.id === value) : null;
    modal(c ? "Edit campaign" : "Create campaign", `<form class="suite-form" data-form="seller-campaign"><input type="hidden" name="id" value="${esc(c?.id ?? "")}">
    <label>Campaign name<input name="name" required maxlength="80" value="${esc(c?.f0 ?? "")}"></label>
    <label>Type<select name="type">${["Featured listing", "Homepage banner", "Search boost", "Social post"].map((t) => `<option ${t === c?.type ? "selected" : ""}>${t}</option>`).join("")}</select></label>
    <label>Audience<select name="audience">${["All shoppers", "Department followers", "Past buyers"].map((a) => `<option ${a === c?.audience ? "selected" : ""}>${a}</option>`).join("")}</select></label>
    <label>Budget (BDT, min 500)<input name="budget" type="number" min="500" max="1000000" required value="${esc(c?.budget ?? 1000)}"></label>
    <label>Start date<input name="start" type="date" value="${esc((c?.start ?? "").slice(0, 10))}"></label>
    <label>End date<input name="end" type="date" value="${esc((c?.end ?? "").slice(0, 10))}"></label>
    <label>Status<select name="status">${["Draft", "Active", "Paused", "Ended"].map((s) => `<option ${s === (c?.status ?? "Draft") ? "selected" : ""}>${s}</option>`).join("")}</select></label>
    <button class="solid">Save campaign</button></form>`);
  } else if (action === "seller-campaign-toggle") {
    const all = marketingCampaigns();
    const i = all.findIndex((x) => x.id === value);
    if (i < 0) return false;
    all[i] = { ...all[i], status: all[i].status === "Active" ? "Paused" : "Active" };
    saveMarketingCampaigns(all);
    notify(all[i].status === "Active" ? "Campaign live — Ad labels now show on this store's listings." : "Campaign paused.");
    paint();
  } else if (action === "seller-staff-new" || action === "seller-staff-edit") {
    const r = action === "seller-staff-edit" ? list("staff").find((x) => x.id === value) : null;
    const perms = ["Orders", "Products", "Finances", "Messages", "Settings"];
    modal(r ? "Edit team role" : "Add team role", `<form class="suite-form" data-form="seller-staff"><input type="hidden" name="id" value="${esc(r?.id ?? "")}">
    <label>Name<input name="name" required maxlength="80" value="${esc(r?.f0 ?? "")}"></label>
    <label>Role<input name="role" required maxlength="60" value="${esc(r?.f1 ?? "")}"></label>
    <fieldset><legend>Permissions</legend>${perms.map((p) => `<label class="facet-check"><input type="checkbox" name="perm_${p}" ${(r?.perms ?? []).includes(p) ? "checked" : ""}> ${p}</label>`).join("")}</fieldset>
    <button class="solid">Save role</button></form>`);
  } else if (action === "seller-domain-new") {
    modal("Add domain", `<form class="suite-form" data-form="seller-domain"><label>Domain name<input name="domain" required maxlength="120" placeholder="shop.example.com"></label><button class="solid">Save domain</button></form>`);
  } else if (action === "seller-domain-delete") {
    write("seller-domains", list("domains").filter((d) => d.id !== value));
    notify("Domain removed.");
    paint();
  } else if (action === "seller-subdomain") {
    const store = activeStore();
    const sub = (store.slug ?? store.id) + ".nook.example";
    if (!list("domains").some((d) => d.f0 === sub))
      write("seller-domains", [{ id: recordId("REC"), f0: sub, status: "Connected" }, ...list("domains")]);
    notify("Nook subdomain connected: " + sub);
    paint();
  } else if (action === "seller-payment-new" || action === "seller-payment-edit") {
    const m = action === "seller-payment-edit" ? list("payments").find((x) => x.id === value) : null;
    modal(m ? "Edit payment method" : "Add payment method", `<form class="suite-form" data-form="seller-payment"><input type="hidden" name="id" value="${esc(m?.id ?? "")}">
    <label>Payment method<input name="method" required maxlength="60" value="${esc(m?.f0 ?? "")}"></label>
    <label>Provider (optional)<input name="provider" maxlength="80" value="${esc(m?.f1 ?? "")}"></label><button class="solid">Save</button></form>`);
  } else if (action === "seller-mark-all-read") {
    write("seller-notifications", read("seller-notifications", []).map((n) => ({ ...n, read: true })));
    write("seller-messages", read("seller-messages", []).map((t) => ({ ...t, unread: false })));
    notify("All notifications marked read.");
    paint();
  } else if (action === "seller-attach-note") {
    const threads = read("seller-messages", []);
    const i = threads.findIndex((t) => t.id === value);
    if (i < 0) return false;
    threads[i] = { ...threads[i], messages: [...threads[i].messages, { from: "seller", text: "[Photo attached — demo placeholder, no real upload]", at: new Date().toISOString() }] };
    write("seller-messages", threads);
    notify("Photo note attached (demo).");
    paint();
  } else if (action === "seller-customer-notes") {
    const c = read("seller-customers", []).find((x) => x.name === value);
    modal("Notes — " + value, `<form class="suite-form" data-form="seller-customer-notes"><input type="hidden" name="name" value="${esc(value)}"><label>Notes<textarea name="notes" rows="3" maxlength="300">${esc(c?.notes ?? "")}</textarea></label><button class="solid">Save notes</button></form>`);
  } else return false;
  return true;
}

/* ---------- submissions ---------- */
export function sellerSubmit(type, data, { paint, notify }) {
  if (type === "seller-register") {
    const step = Number(data.step || 1);
    const draft = { ...read("seller-register-draft", {}), ...data };
    delete draft.step;
    /* Back navigation (F4-06): save the current step's fields to the draft
       first, then go back — validation is skipped for this intent. */
    if (data.intent === "back") {
      delete draft.intent;
      write("seller-register-draft", draft);
      if (step > 1) location.href = url("seller-register", { step: step - 1 });
      return true;
    }
    if (step === 1) {
      if (!draft.name?.trim() || !/^\S+@\S+\.\S+$/.test(draft.email || "") || !BD_PHONE.test(draft.phone || "") || (draft.password || "").length < 8) {
        notify("Check the account details: valid email, BD phone 01XXXXXXXXX, password of 8+ characters.");
        return false;
      }
    } else if (step === 2) {
      if (!["Nook Direct Store", "Marketplace Store"].includes(draft.storeType)) {
        notify("Choose a store type.");
        return false;
      }
    } else if (step === 3) {
      if (data.agreed !== "on") {
        notify("Please agree to the Seller Terms to continue.");
        return false;
      }
      draft.agreed = true;
    } else if (step === 4) {
      const name = (draft.storeName || "").trim();
      const typedSlug = (draft.slug || "").trim().toLowerCase();
      /* Slug derived from the name itself — empty for a non-Latin name. */
      const nameSlug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
      const taken = [...baseStores.map((s) => s.name.toLowerCase()), ...registeredStores().map((s) => s.name.toLowerCase())];
      if (name.length < 3 || name.length > 40) { notify("Store name must be 3–40 characters."); return false; }
      if (taken.includes(name.toLowerCase())) { notify("That store name is already taken."); return false; }
      let slug;
      if (typedSlug) {
        slug = typedSlug;
        if (!SLUG_RE.test(slug)) { notify("Store slug may only use lowercase letters, numbers and hyphens."); return false; }
        if (slugIsTaken(slug)) { notify("That store URL is already taken — try a different store name or slug."); return false; }
      } else if (nameSlug) {
        slug = nameSlug;
        if (slugIsTaken(slug)) { notify("That store URL is already taken — try a different store name or slug."); return false; }
      } else {
        /* Non-Latin name (F4-08): generate a unique slug and surface it
           for editing — stay on step 4 once so the seller sees it. */
        slug = draft.slugAutoShown && draft.slug ? draft.slug.toLowerCase() : slugify(name);
        if (!draft.slugAutoShown) {
          draft.slug = slug;
          draft.slugAutoShown = true;
          write("seller-register-draft", draft);
          notify("Your store name has no Latin letters, so we generated the URL slug “" + slug + "” — edit it below if you like, then continue.");
          location.href = url("seller-register", { step: 4 });
          return true;
        }
        if (slugIsTaken(slug)) { notify("That store URL is already taken — try a different store name or slug."); return false; }
      }
      if (!CITIES.includes(draft.city)) { notify("Choose a city."); return false; }
      draft.storeName = name;
      draft.slug = slug;
      draft.slugAutoShown = false;
      draft.description = (draft.description || "").slice(0, 200);
    } else if (step === 5) {
      /* Guard against deep-linking straight to step 5: the store must not be
         created from an empty draft (steps 1–4 validate on their own pages). */
      if (!draft.name?.trim() || !/^\S+@\S+\.\S+$/.test(draft.email || "") || !BD_PHONE.test(draft.phone || "") ||
          !["Nook Direct Store", "Marketplace Store"].includes(draft.storeType) || draft.agreed !== true ||
          !(draft.storeName || "").trim() || !SLUG_RE.test(draft.slug || "") || slugIsTaken(draft.slug)) {
        notify(slugIsTaken(draft.slug) ? "That store URL is already taken — try a different store name or slug." : "Complete steps 1–4 first — account, store type, agreement and store info are all required.");
        return false;
      }
      /* Unchecked boxes are absent from the submission, so a stale "on" from
         an earlier draft visit would otherwise survive. */
      draft.firstCoupon = data.firstCoupon === "on";
      draft.choiceOn = data.choiceOn === "on";
      /* Allow-list the payout method before the branch (F4-09): a tampered
         draft could otherwise store an unsupported method verbatim. */
      draft.payoutMethod = draft.payoutMethod || "bKash";
      if (!PAYOUT_METHODS.includes(draft.payoutMethod)) {
        notify("Choose a payout method: bKash, Nagad or Bank transfer.");
        return false;
      }
      if (draft.payoutMethod === "Bank transfer") {
        if (!/^\d{10,17}$/.test(draft.accountNumber || "") || !draft.bankName?.trim() || !draft.accountName?.trim()) {
          notify("Bank payout needs a bank name, account name, and a 10–17 digit account number.");
          return false;
        }
        draft.payoutDetail = draft.bankName + " · " + draft.accountNumber;
      } else {
        if (!BD_PHONE.test(draft.payoutMobile || "")) {
          notify("Enter a valid BD mobile number for " + (draft.payoutMethod || "bKash") + ".");
          return false;
        }
        draft.payoutDetail = draft.payoutMobile;
      }
      const profile = {
        name: draft.name, email: draft.email, phone: draft.phone, type: draft.sellerType,
        storeType: draft.storeType, storeName: draft.storeName, slug: draft.slug,
        department: draft.department, city: draft.city, description: draft.description,
        payoutMethod: draft.payoutMethod, payoutDetail: draft.payoutDetail, agreed: true, choiceOn: draft.choiceOn === true,
        createdAt: new Date().toISOString(),
      };
      write("seller-profile", profile);
      const store = {
        id: draft.slug, name: draft.storeName, slug: draft.slug, city: draft.city + ", Bangladesh",
        focus: departmentMap[draft.department]?.name ?? "General", categories: [draft.department],
        since: String(new Date().getFullYear()), reply: "Within 6 hours",
        initial: storeInitials(draft.storeName), type: draft.storeType,
        /* Payout/contact details live on the store record (F4-05), so a
           second store never overwrites the first store's payout. */
        payoutMethod: draft.payoutMethod, payoutDetail: draft.payoutDetail,
        email: draft.email, phone: draft.phone,
      };
      write("seller-registered-stores", [...registeredStores(), store]);
      write("seller-active-store", store.id);
      write("seller-register-draft", {});
      write("seller-welcome", true);
      if (draft.firstCoupon && !list("discounts").some((d) => d.f0 === "WELCOME10"))
        write("seller-discounts", [{ id: "REC-WELCOME", f0: "WELCOME10", f1: 10, f2: 1000, active: true, used: 0, start: daysAgo(0), end: daysAgo(-30), limit: 100, scope: "Store coupon", store: store.id }, ...list("discounts")]);
      seedAll();
      /* The shipping template picked in step 5 becomes the store default;
         before this fix the choice was discarded and Standard stayed default. */
      if (draft.shippingTemplate) {
        const templates = read("seller-shipping-templates", []);
        if (templates.some((t) => t.id === draft.shippingTemplate))
          write("seller-shipping-templates", templates.map((t) => ({ ...t, isDefault: t.id === draft.shippingTemplate })));
      }
      location.href = url("seller", { tab: "overview" });
      return true;
    }
    write("seller-register-draft", draft);
    if (step < 5) location.href = url("seller-register", { step: step + 1 });
    return true;
  } else if (type === "seller-quote") {
    const offer = { unit: Number(data.unit), quantity: Number(data.quantity), days: Number(data.days), notes: data.notes };
    const ranges = [[offer.unit, 1000000], [offer.quantity, 9999], [offer.days, 365]];
    if (!ranges.every(([value, max]) => Number.isInteger(value) && value >= 1 && value <= max)) return false;
    if (!updateQuote(data.id, { offer }, (request) => !request.offer && !request.decision)) return false;
  } else if (type === "seller-return") {
    const entries = read("seller-returns", []);
    const idx = entries.findIndex((entry) => entry.order === data.order);
    if (idx >= 0) {
      if (!returnTransitions[returnStatus(entries[idx])]?.includes(data.status)) return false;
      entries[idx] = { ...entries[idx], status: data.status, refund: Number(data.refund) || entries[idx].refund, reason: data.reason || entries[idx].reason, note: data.note?.trim() || entries[idx].note };
      write("seller-returns", entries);
    } else {
      const local = read("returns", []);
      const li = local.findIndex((entry) => entry.order === data.order);
      if (li < 0 || !returnTransitions[returnStatus(local[li])]?.includes(data.status)) return false;
      local[li] = { ...local[li], status: data.status, refund: Number(data.refund) || local[li].refund, note: data.note?.trim() || local[li].note };
      write("returns", local);
    }
  } else if (type === "seller-dispute-reply") {
    if (String(data.id).startsWith("DSP-B-")) {
      const ds = read("disputes", []);
      const i = ds.findIndex((x) => "DSP-B-" + x.order === data.id);
      if (i < 0 || !data.text?.trim()) return false;
      ds[i] = { ...ds[i], status: "Under review", sellerReply: data.text.trim() };
      write("disputes", ds);
    } else {
      const ds = read("seller-disputes", []);
      const i = ds.findIndex((x) => x.id === data.id);
      if (i < 0 || !data.text?.trim()) return false;
      ds[i] = { ...ds[i], status: "Under review", messages: [...ds[i].messages, { from: "seller", text: data.text.trim(), at: new Date().toISOString() }] };
      write("seller-disputes", ds);
    }
  } else if (type === "seller-dispute-refund") {
    if (String(data.id).startsWith("DSP-B-")) {
      const ds = read("disputes", []);
      const i = ds.findIndex((x) => "DSP-B-" + x.order === data.id);
      const amount = Number(data.amount);
      if (i < 0 || !Number.isInteger(amount) || amount < 1 || amount > 1000000) return false;
      ds[i] = { ...ds[i], status: "Resolved", refundOffered: amount };
      write("disputes", ds);
      notify("Partial refund of " + cash(amount) + " offered.");
    } else {
      const ds = read("seller-disputes", []);
      const i = ds.findIndex((x) => x.id === data.id);
      const amount = Number(data.amount);
      if (i < 0 || !Number.isInteger(amount) || amount < 1 || amount > 1000000) return false;
      ds[i] = { ...ds[i], status: "Resolved", messages: [...ds[i].messages, { from: "seller", text: "Offered a partial refund of " + cash(amount) + ".", at: new Date().toISOString() }] };
      write("seller-disputes", ds);
      notify("Partial refund of " + cash(amount) + " offered.");
    }
  } else if (type === "seller-dispute-accept") {
    const d = disputeById(data.id);
    const total = allOrders().find((o) => o.id === d?.orderId)?.total ?? 0;
    if (!d || total < 1) return false;
    if (!applyDisputeDecision(data.id, { status: "Resolved", refundOffered: total }, "Accepted the dispute — full refund of " + cash(total) + " issued.")) return false;
    notify("Dispute accepted — full refund of " + cash(total) + " issued.");
  } else if (type === "seller-dispute-reject") {
    if (!data.reason?.trim()) return false;
    if (!applyDisputeDecision(data.id, { status: "Rejected" }, "Rejected the dispute: " + data.reason.trim())) return false;
    notify("Dispute rejected.");
  } else if (type === "seller-dispute-resolve") {
    if (!applyDisputeDecision(data.id, { status: "Resolved" }, "Marked the dispute resolved.")) return false;
    notify("Dispute resolved.");
  } else if (type === "seller-record") {
    if (!Object.hasOwn(configurations, data.tab)) return false;
    const { tab, id, ...fields } = data;
    write("seller-" + tab, [{ id: id || recordId("REC"), ...fields }, ...list(tab).filter((x) => x.id !== id)]);
  } else if (type === "seller-product") {
    const previous = sellerListings().find((entry) => entry.id === data.id);
    const name = (data.name || "").trim();
    const price = Number(data.price);
    const original = Number(data.original || 0);
    const units = previous?.units ?? Number(data.units || 0);
    if (!Number.isInteger(units) || units < 0 || units > 999999 || !name || !Object.hasOwn(departmentMap, data.category) ||
        !Number.isInteger(price) || price < 1 || price > 1000000 ||
        (data.id && !previous) || (data.photo && !catalogProducts.some((item) => item.id === data.photo))) return false;
    const variants = [0, 1, 2].map((i) => ({ name: (data["vname" + i] || "").trim(), options: (data["vopts" + i] || "").split(",").map((o) => o.trim()).filter(Boolean) })).filter((v) => v.name && v.options.length);
    if (variants.length > 3) return false;
    const specs = [0, 1, 2, 3].map((i) => ({ k: (data["skey" + i] || "").trim(), v: (data["sval" + i] || "").trim() })).filter((s) => s.k && s.v);
    /* The modal's subcategory list is built for the department shown at open;
       if the seller switches department afterwards, drop a stale subcategory
       instead of saving it under the wrong department. */
    const subcategory = subsFor(data.category).includes((data.subcategory || "").trim()) ? (data.subcategory || "").trim() : "";
    const photos = [...(previous?.photos ?? [])];
    if (data.photoData && String(data.photoData).startsWith("data:image/")) {
      if (photos.filter((p) => String(p).startsWith("data:")).length >= 5) { notify("At most 5 uploaded images per product in this demo."); return false; }
      photos.unshift(data.photoData);
    }
    const vstock = { ...read("seller-variant-stock", {}) };
    for (const [key, val] of Object.entries(data)) {
      if (key.startsWith("vs_") && val !== "") {
        const n = Number(val);
        if (Number.isInteger(n) && n >= 0 && n <= 999999) vstock[(previous?.id ?? "") + ":" + key.slice(3)] = n;
      }
    }
    write("seller-variant-stock", vstock);
    const freeShipping = data.freeShipping === "on";
    write("seller-products", [{
      ...previous,
      id: previous?.id ?? recordId("SKU"),
      seller: previous?.seller ?? activeStoreId(),
      name, category: data.category, subcategory,
      price, original: original > price ? original : 0,
      description: (data.description || "").trim(),
      specs, variants, photos,
      photo: data.photo || previous?.photo || "",
      published: data.published === "yes",
      units, freeShipping,
      choice: data.choice === "on" ? freeShipping : false,
      shippingTemplate: data.shippingTemplate || "TPL-STD",
    }, ...sellerListings().filter((x) => x.id !== data.id)]);
  } else if (type === "seller-delete") {
    write("seller-products", sellerListings().filter((x) => x.id !== data.id));
    notify("Listing deleted.");
  } else if (type === "seller-bulk-import") {
    const lines = String(data.csv || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const errors = [];
    const valid = [];
    lines.slice(0, 1)[0]?.toLowerCase().startsWith("name,") && lines.shift();
    for (const line of lines) {
      const [name, dept, price, original, stock, ...descParts] = line.split(",");
      const p = Number(price);
      const deptKey = Object.keys(departmentMap).find((k) => k.toLowerCase() === (dept || "").trim().toLowerCase());
      if (!name || !deptKey || !Number.isInteger(p) || p < 1 || p > 1000000) {
        errors.push(line);
        continue;
      }
      valid.push({ id: recordId("SKU"), seller: activeStoreId(), name: name.trim(), category: deptKey, price: p, original: Number(original) || 0, description: descParts.join(",").trim().slice(0, 500), units: Math.max(0, Math.min(999999, Number(stock) || 0)), published: false, photos: [], specs: [], variants: [] });
    }
    if (valid.length) write("seller-products", [...valid, ...sellerListings()]);
    notify(valid.length + " row" + (valid.length === 1 ? "" : "s") + " imported as drafts" + (errors.length ? "; " + errors.length + " row" + (errors.length === 1 ? "" : "s") + " had errors and were skipped." : "."));
    if (!valid.length) return false;
  } else if (type === "seller-products-bulk") {
    const ids = String(data.ids || "").split(",").filter(Boolean);
    if (!ids.length) return false;
    let rows = sellerListings();
    if (data.action === "publish") rows = rows.map((p) => (ids.includes(p.id) ? { ...p, published: true } : p));
    if (data.action === "draft") rows = rows.map((p) => (ids.includes(p.id) ? { ...p, published: false } : p));
    if (data.action === "delete") rows = rows.filter((p) => !ids.includes(p.id));
    write("seller-products", rows);
    notify(ids.length + " product" + (ids.length === 1 ? "" : "s") + " updated.");
  } else if (type === "seller-orders-bulk") {
    const ids = String(data.ids || "").split(",").filter(Boolean);
    if (!ids.length) return false;
    if (data.action === "ship") {
      /* Bulk ship needs a courier + tracking number (F4-04), like the
         single-order flow — one shared entry is written per order. */
      if (!COURIERS.includes(data.courier) || !data.tracking?.trim()) {
        notify("Add a courier and tracking number to mark orders shipped.");
        return false;
      }
      const statuses = { ...read("seller-order-status", {}) };
      const tracking = { ...read("seller-order-tracking", {}) };
      ids.forEach((id) => {
        statuses[id] = "Shipped";
        tracking[id] = { courier: data.courier, tracking: data.tracking.trim(), shippedAt: new Date().toISOString() };
      });
      write("seller-order-status", statuses);
      write("seller-order-tracking", tracking);
      notify(ids.length + " order" + (ids.length === 1 ? "" : "s") + " marked shipped (" + data.courier + " " + data.tracking.trim() + ").");
    } else if (data.action === "export") {
      const rows = [["order", "buyer", "city", "total", "payment", "status"].join(",")];
      allOrders().filter((o) => ids.includes(o.id)).forEach((o) => rows.push([o.id, `"${o.buyer ?? ""}"`, o.city, o.total, o.payment ?? "", orderStatus(o, read("seller-order-status", {}))].join(",")));
      download("nook-orders.csv", rows.join("\n"));
      notify("Orders exported.");
    }
  } else if (type === "seller-stock") {
    const n = Number(data.units);
    if (!Number.isInteger(n) || n < 0 || n > 999999) return false;
    write("seller-stock", { ...read("seller-stock", {}), [data.id]: n });
    const hist = read("seller-stock-history", {});
    hist[data.id] = [{ at: new Date().toISOString(), text: "Manual adjust → " + n }, ...(hist[data.id] ?? [])].slice(0, 10);
    write("seller-stock-history", hist);
  } else if (type === "seller-threshold") {
    const n = Number(data.threshold);
    if (!Number.isInteger(n) || n < 0 || n > 999) return false;
    write("seller-stock-thresholds", { ...read("seller-stock-thresholds", {}), [data.id]: n });
  } else if (type === "seller-order") {
    if (!ORDER_STATUSES.includes(data.status)) return false;
    /* Enforce the state machine (F4-03): only a listed transition from the
       current status is legal; staying on the same status is a no-op save. */
    const current = orderStatus(allOrders().find((o) => o.id === data.id) ?? {}, read("seller-order-status", {}));
    if (data.status !== current && !(ORDER_TRANSITIONS[current] ?? []).includes(data.status)) {
      notify("Can't move an order from " + current + " to " + data.status + ".");
      return false;
    }
    write("seller-order-status", { ...read("seller-order-status", {}), [data.id]: data.status });
    if (data.tracking?.trim()) {
      write("seller-order-tracking", { ...read("seller-order-tracking", {}), [data.id]: { courier: data.courier || "Pathao", tracking: data.tracking.trim(), shippedAt: new Date().toISOString() } });
      if (data.status === "Unfulfilled" || data.status === "Processing")
        write("seller-order-status", { ...read("seller-order-status", {}), [data.id]: "Shipped" });
    }
  } else if (type === "seller-ship") {
    if (!COURIERS.includes(data.courier) || !data.tracking?.trim()) return false;
    write("seller-order-tracking", { ...read("seller-order-tracking", {}), [data.id]: { courier: data.courier, tracking: data.tracking.trim(), shippedAt: new Date().toISOString() } });
    write("seller-order-status", { ...read("seller-order-status", {}), [data.id]: "Shipped" });
    notify(data.id + " marked shipped (" + data.courier + " " + data.tracking.trim() + ").");
  } else if (type === "seller-cancel") {
    const st = orderStatus(allOrders().find((o) => o.id === data.id) ?? {}, read("seller-order-status", {}));
    if (["Delivered", "Completed", "Returned"].includes(st)) {
      notify("This order can't be cancelled — it is already " + st.toLowerCase() + ".");
      return false;
    }
    write("seller-order-status", { ...read("seller-order-status", {}), [data.id]: "Cancelled" });
    notify(data.id + " cancelled (" + (data.reason || "—") + ").");
  } else if (type === "seller-refund") {
    const amount = Number(data.amount);
    const order = allOrders().find((o) => o.id === data.id);
    if (!Number.isInteger(amount) || amount < 1 || amount > 1000000 || (order && amount > order.total)) {
      notify(order && amount > order.total ? "Refund can't exceed the order total of " + cash(order.total) + "." : "Enter a refund amount between ৳1 and ৳1,000,000.");
      return false;
    }
    write("seller-order-status", { ...read("seller-order-status", {}), [data.id]: "Refund requested" });
    const rs = read("seller-returns", []);
    if (!rs.some((r) => r.order === data.id))
      write("seller-returns", [{ order: data.id, reason: data.reason || "Changed mind", status: "Requested", refund: amount, photos: "", at: new Date().toISOString() }, ...rs]);
    notify("Refund of " + cash(amount) + " requested for " + data.id + ".");
  } else if (type === "seller-return-policy") {
    write("seller-return-policy", (data.policy || "").slice(0, 400));
  } else if (type === "seller-coupon") {
    const code = normalizePromoCode(data.code);
    const percentage = Number(data.percent);
    const minimum = Number(data.minimum || 0);
    if (!validPromoCode(code) || !Number.isInteger(percentage) || percentage < 1 || percentage > 100 || !Number.isInteger(minimum) || minimum < 0) {
      notify("Enter a valid code, percentage and minimum subtotal.");
      return false;
    }
    if (code === "NOOK10" || productCouponCodes().has(code) || list("discounts").some((entry) => entry.id !== data.id && normalizePromoCode(entry.f0) === code)) {
      notify("This code is already in use — pick a different code.");
      return false;
    }
    /* Same date check as store sales (F4-02): end must not precede start. */
    if (data.start && data.end && data.end < data.start) {
      notify("Coupon end date must be on or after the start date.");
      return false;
    }
    const rec = { id: data.id || recordId("REC"), f0: code, f1: percentage, f2: minimum, active: data.active === "on", start: data.start || "", end: data.end || "", limit: Number(data.limit) || 100, used: list("discounts").find((x) => x.id === data.id)?.used ?? 0, scope: data.scope || "Store coupon", store: list("discounts").find((x) => x.id === data.id)?.store ?? activeStoreId() };
    write("seller-discounts", [rec, ...list("discounts").filter((x) => x.id !== data.id)]);
  } else if (type === "seller-sale") {
    const p = read("seller-promotions", { sales: [], bundles: [], campaigns: [] });
    const off = Number(data.off);
    if (!data.name?.trim() || !Number.isInteger(off) || off < 1 || off > 90 || !data.start || !data.end) return false;
    if (data.end < data.start) { notify("Sale end date must be on or after the start date."); return false; }
    p.sales.push({ id: recordId("SALE"), name: data.name.trim(), off, scope: data.scope, start: data.start, end: data.end, active: true });
    write("seller-promotions", p);
    notify("Store sale is live on your storefront.");
  } else if (type === "seller-bundle") {
    const p = read("seller-promotions", { sales: [], bundles: [], campaigns: [] });
    const qty = Number(data.qty), off = Number(data.off);
    if (!data.name?.trim() || !Number.isInteger(qty) || qty < 2 || qty > 10 || !Number.isInteger(off) || off < 1 || off > 50) return false;
    const products = Object.keys(data).filter((k) => k.startsWith("bndp_") && data[k] === "on").map((k) => k.slice(5));
    const bundle = { id: data.id || recordId("BND"), name: data.name.trim(), qty, off, products };
    write("seller-promotions", { ...p, bundles: [bundle, ...p.bundles.filter((b) => b.id !== data.id)] });
  } else if (type === "seller-campaign-nominate") {
    const p = read("seller-promotions", { sales: [], bundles: [], campaigns: [] });
    const products = [];
    for (const [k, v] of Object.entries(data)) {
      if (k.startsWith("pick_") && v === "on") {
        const id = k.slice(5);
        const price = Number(data["price_" + id]);
        if (!Number.isInteger(price) || price < 1 || price > 1000000) {
          notify("Add a campaign price (৳1–৳1,000,000) for every nominated product.");
          return false;
        }
        products.push({ id, price });
      }
    }
    if (products.length > 5) { notify("Nominate at most 5 products."); return false; }
    const c = { event: data.event, products, status: "Joined" };
    write("seller-promotions", { ...p, campaigns: [c, ...p.campaigns.filter((x) => x.event !== data.event)] });
    notify(products.length + " product" + (products.length === 1 ? "" : "s") + " nominated for " + data.event + ".");
  } else if (type === "seller-coins") {
    const rate = Number(data.rate);
    if (!Number.isInteger(rate) || rate < 10 || rate > 500) return false;
    write("seller-coins", { enabled: data.enabled === "on", rate });
  } else if (type === "seller-store-profile") {
    const extras = read("seller-store", {});
    const featured = Object.keys(data).filter((k) => k.startsWith("feat_") && data[k] === "on").map((k) => k.slice(5)).slice(0, 4);
    write("seller-store", {
      ...extras,
      logo: data.logoData && String(data.logoData).startsWith("data:image/") ? data.logoData : extras.logo,
      logoColor: data.logoColor || "#181818",
      banner: data.bannerData && String(data.bannerData).startsWith("data:image/") ? data.bannerData : (data.banner || "black"),
      announcement: data.announcementOn === "on" ? (data.announcement || "") : "",
      announcementUntil: data.announcementUntil || "",
      featured,
    });
    const rec = list("online-store")[0];
    write("seller-online-store", [{ id: rec?.id ?? recordId("REC"), f0: data.name, f1: data.headline, f2: data.description }, ...list("online-store").filter((x) => x.id !== (rec?.id ?? ""))]);
    const regs = registeredStores();
    const i = regs.findIndex((s) => s.id === activeStoreId());
    if (i >= 0) {
      regs[i] = { ...regs[i], name: data.name, city: data.city + ", Bangladesh", since: data.since, reply: data.reply, headline: data.headline, description: data.description };
      write("seller-registered-stores", regs);
    }
  } else if (type === "seller-storecat") {
    const extras = read("seller-store", {});
    const products = Object.keys(data).filter((k) => k.startsWith("catp_") && data[k] === "on").map((k) => k.slice(5));
    const cat = { id: data.id || recordId("CAT"), name: data.name.trim(), products };
    if (!cat.name) return false;
    write("seller-store", { ...extras, storeCategories: [cat, ...(extras.storeCategories ?? []).filter((c) => c.id !== data.id)] });
  } else if (type === "seller-message-reply") {
    const threads = read("seller-messages", []);
    const i = threads.findIndex((t) => t.id === data.thread);
    if (i < 0 || !data.text?.trim()) return false;
    threads[i] = { ...threads[i], unread: false, messages: [...threads[i].messages, { from: "seller", text: data.text.trim(), at: new Date().toISOString() }] };
    write("seller-messages", threads);
    notify("Reply sent.");
  } else if (type === "seller-feedback-reply") {
    const replies = read("seller-feedback-replies", {});
    replies[data.index] = (data.reply || "").trim();
    write("seller-feedback-replies", replies);
  } else if (type === "seller-customer-notes") {
    const cs = read("seller-customers", []);
    const i = cs.findIndex((c) => c.name === data.name);
    if (i < 0) return false;
    cs[i] = { ...cs[i], notes: (data.notes || "").slice(0, 300) };
    write("seller-customers", cs);
  } else if (type === "seller-payout") {
    const balance = read("seller-balance", { available: 0, pending: 0 });
    const amount = Number(data.amount);
    if (!Number.isInteger(amount) || amount < 1 || amount > balance.available) {
      notify("Amount must be between ৳1 and your available balance.");
      return false;
    }
    const ref = "PY-2026-" + (1142 + read("seller-payouts", []).length);
    write("seller-payouts", [{ id: ref, method: data.method, amount, status: "Pending", at: new Date().toISOString(), ref }, ...read("seller-payouts", [])]);
    write("seller-balance", { available: balance.available - amount, pending: balance.pending + amount });
    notify("Payout requested — arrives in 1–2 working days (demo).");
  } else if (type === "seller-template") {
    const templates = read("seller-shipping-templates", []);
    const t = {
      id: data.id || recordId("TPL"),
      name: (data.name || "").trim(),
      zones: [{ zone: "Dhaka", rate: Number(data.dhakaRate), window: data.dhakaWindow || "1–2 days" }, { zone: "Outside Dhaka", rate: Number(data.outsideRate), window: data.outsideWindow || "2–4 days" }],
      freeOver: Number(data.freeOver) || 0,
      isDefault: data.isDefault === "on",
    };
    if (!t.name || t.zones.some((z) => !Number.isInteger(z.rate) || z.rate < 0 || z.rate > 10000)) return false;
    const rest = templates.filter((x) => x.id !== data.id).map((x) => (t.isDefault ? { ...x, isDefault: false } : x));
    write("seller-shipping-templates", [t, ...rest]);
  } else if (type === "seller-shipping-settings") {
    write("seller-shipping-settings", { handling: data.handling, shipFrom: data.shipFrom, note: (data.note || "").slice(0, 200) });
  } else if (type === "seller-campaign") {
    const budget = Number(data.budget);
    if (!data.name?.trim() || !Number.isInteger(budget) || budget < 500 || budget > 1000000) {
      notify("Campaign needs a name and a budget of at least ৳500.");
      return false;
    }
    const all = marketingCampaigns();
    const prev = all.find((x) => x.id === data.id);
    const rec = {
      id: data.id || recordId("CMP"), f0: data.name.trim(), f1: data.type, f2: data.audience,
      type: data.type, audience: data.audience, budget, start: data.start || "", end: data.end || "",
      status: data.status || "Draft",
      impressions: prev?.impressions ?? (data.status === "Active" ? 1240 : 0),
      clicks: prev?.clicks ?? (data.status === "Active" ? 86 : 0),
      orders: prev?.orders ?? (data.status === "Active" ? 7 : 0),
    };
    saveMarketingCampaigns([rec, ...all.filter((x) => x.id !== data.id)]);
    if (rec.status === "Active") notify("Campaign live — Ad labels now show on this store's listings.");
  } else if (type === "seller-choice-apply") {
    const sales = Number(data.sales), rate = Number(data.returnRate);
    if (!Number.isInteger(sales) || sales < 0 || !Number.isInteger(rate) || rate < 0 || rate > 100) return false;
    write("seller-choice-application", { sales, returnRate: rate, at: new Date().toISOString() });
    notify("Choice seller application received.");
  } else if (type === "seller-settings") {
    const prefs = { order: data.order === "on", message: data.message === "on", returns: data.returns === "on", payout: data.payout === "on", weekly: data.weekly === "on" };
    write("seller-notifications-prefs", prefs);
    const extras = read("seller-store", {});
    write("seller-store", { ...extras, vacationUntil: data.vacation === "on" ? (data.vacationUntil || daysAgo(-7)) : "" });
    /* Contact email lives on the active store's record (F4-05); the global
       profile only holds it for the default Urban store. */
    if (data.email?.trim()) {
      const regs = registeredStores();
      const i = regs.findIndex((s) => s.id === activeStoreId());
      if (i >= 0) {
        regs[i] = { ...regs[i], email: data.email.trim() };
        write("seller-registered-stores", regs);
      } else {
        write("seller-profile", { ...read("seller-profile", {}), email: data.email.trim() });
      }
    }
    const rec = list("online-store")[0];
    if (data.name?.trim())
      write("seller-online-store", [{ id: rec?.id ?? recordId("REC"), f0: data.name.trim(), f1: rec?.f1 ?? "", f2: rec?.f2 ?? "" }, ...list("online-store").filter((x) => x.id !== (rec?.id ?? ""))]);
    notify("Settings saved.");
  } else if (type === "seller-staff") {
    const perms = ["Orders", "Products", "Finances", "Messages", "Settings"].filter((p) => data["perm_" + p] === "on");
    write("seller-staff", [{ id: data.id || recordId("REC"), f0: data.name, f1: data.role, perms }, ...list("staff").filter((x) => x.id !== data.id)]);
  } else if (type === "seller-domain") {
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(data.domain || "")) { notify("Enter a valid domain name."); return false; }
    write("seller-domains", [{ id: recordId("REC"), f0: data.domain.trim(), status: "Pending DNS" }, ...list("domains")]);
  } else if (type === "seller-payment") {
    write("seller-payments", [{ id: data.id || recordId("REC"), f0: data.method, f1: data.provider || "" }, ...list("payments").filter((x) => x.id !== data.id)]);
  } else if (type === "seller-support") {
    write("seller-support", [{ message: data.message.trim(), at: new Date().toISOString() }, ...read("seller-support", [])]);
    notify("Support request sent — we reply within 1 working day (demo).");
  } else return false;
  paint();
  return true;
}
