import { stockFor } from "./discovery.js";
import { products as catalogProducts } from "./catalog.js";
import { departments, departmentMap } from "./taxonomy.js";
import {
  esc,
  url,
  cash,
  image,
  read,
  write,
  recordId,
  categoryName,
  sellerStoreId,
  quoteStatus,
  updateQuote,
  returnStatus,
  returnStatuses,
  normalizePromoCode,
  validPromoCode,
  merchantListings,
} from "./suite-data.js";

const groups = [
  [
    "Store operations",
    [
      ["overview", "Overview"],
      ["orders", "Orders"],
      ["abandoned", "Abandoned checkouts"],
      ["drafts", "Draft orders"],
      ["returns", "Returns"],
      ["products", "Products"],
      ["collections", "Collections"],
      ["inventory", "Inventory"],
      ["customers", "Customers"],
    ],
  ],
  [
    "Growth",
    [
      ["analytics", "Analytics"],
      ["marketing", "Marketing"],
      ["discounts", "Discounts"],
      ["content", "Content"],
      ["markets", "Markets"],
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
    "Business settings",
    [
      ["finances", "Finances"],
      ["settings", "Settings"],
      ["shipping", "Shipping & delivery"],
      ["payments", "Payments"],
      ["staff", "Users & permissions"],
      ["domains", "Domains"],
    ],
  ],
];
const labels = Object.fromEntries(groups.flatMap(([, tabs]) => tabs));
const route = (tab) => url("seller", { tab });
const configurations = {
  drafts: {
    intro: "Prepare an order before confirming it.",
    action: "Create draft order",
    fields: [
      ["Name", "text"],
      ["Email (optional)", "text"],
      ["Amount (BDT)", "number"],
    ],
  },
  collections: {
    intro: "Group products into collections shoppers can browse.",
    action: "Create collection",
    fields: [
      ["Collection name", "text"],
      ["Description", "textarea"],
    ],
  },
  customers: {
    intro: "Review customer records saved in this browser.",
    action: "Add customer",
    fields: [
      ["Name", "text"],
      ["Email (optional)", "text"],
      ["Notes", "textarea"],
    ],
  },
  marketing: {
    intro: "Plan campaigns across your sales channels.",
    action: "Create campaign",
    fields: [
      ["Campaign name", "text"],
      ["Channel", "text"],
      ["Message", "textarea"],
    ],
  },
  discounts: {
    intro: "Activate a code to let shoppers apply it at demo checkout. Set a minimum subtotal for spend-based offers.",
    action: "Create discount",
    fields: [
      ["Discount code", "code"],
      ["Percentage", "percent"],
      ["Minimum subtotal (BDT)", "number"],
    ],
  },
  content: {
    intro: "Draft storefront pages and articles.",
    action: "Create content",
    fields: [
      ["Title", "text"],
      ["Body", "textarea"],
    ],
  },
  markets: {
    intro: "Set up audience, currency, and availability by market.",
    action: "Add market",
    fields: [
      ["Market name", "text"],
      ["Currency", "text"],
      ["Region", "text"],
    ],
  },
  "online-store": {
    intro: "Edit Urban Thread Co.’s storefront in this browser.",
    action: "Edit storefront",
    singleton: true,
    fields: [
      ["Storefront name", "text"],
      ["Headline", "text"],
      ["Store description", "textarea"],
    ],
  },
  pos: {
    intro: "Set up in-person sales locations.",
    action: "Add retail location",
    fields: [
      ["Location name", "text"],
      ["Address", "text"],
    ],
  },
  apps: {
    intro: "Review proposed connections and app permissions.",
    action: "Add an app plan",
    fields: [
      ["App name", "text"],
      ["Purpose", "textarea"],
    ],
  },
  settings: {
    intro: "Set your store identity and business information.",
    action: "Edit store settings",
    singleton: true,
    fields: [
      ["Store name", "text"],
      ["Contact email", "text"],
      ["Shop currency", "text"],
      ["Time zone", "text"],
    ],
  },
  shipping: {
    intro: "Define delivery zones and shipping rates.",
    action: "Add shipping rate",
    fields: [
      ["Zone", "text"],
      ["Rate (BDT)", "number"],
      ["Delivery window", "text"],
    ],
  },
  payments: {
    intro: "Plan payment methods. No provider is connected to this demo.",
    action: "Add payment configuration",
    fields: [
      ["Payment method", "text"],
      ["Provider (optional)", "text"],
    ],
  },
  staff: {
    intro: "Draft team roles. This preview does not send invitations.",
    action: "Add team role",
    fields: [
      ["Name", "text"],
      ["Role", "text"],
      ["Permissions", "textarea"],
    ],
  },
  domains: {
    intro: "Record a domain for your storefront. DNS is not changed.",
    action: "Add domain",
    fields: [["Domain name", "text"]],
  },
};
const btn = (label, action, value) =>
  `<button class="quiet" type="button" data-do="${action}" data-value="${esc(value)}">${esc(label)}</button>`;
const badge = (label, red = false) =>
  `<span class="suite-badge ${red ? "red" : ""}">${esc(label)}</span>`;
const table = (heads, rows) =>
  `<div class="table-wrap"><table class="commerce-table"><thead><tr>${heads.map((h) => "<th>" + esc(h) + "</th>").join("")}</tr></thead><tbody>${rows.map((row) => "<tr>" + row.map((c) => "<td>" + c + "</td>").join("") + "</tr>").join("")}</tbody></table></div>`;
const blank = (name) =>
  `<p class="muted">No ${esc(name.toLowerCase())} yet.</p>`;
const resultCount = (count) => count + (count === 1 ? " result" : " results");
const list = (name) => read("seller-" + name, []);
const orderData = () => read("orders", []);
const fulfillment = ["Unfulfilled", "Processing", "Shipped", "Delivered"];
const returnTransitions = {
  Requested: ["Approved", "Declined"],
  Approved: ["Received"],
  Declined: [],
  Received: [],
};
const orderStatus = (order, statuses) => statuses[order.id] ?? fulfillment[0];
const listings = () => [
  ...merchantListings().map((item) => ({ ...item, draft: !item.published })),
  ...catalogProducts,
];
function stats() {
  const entries = orderData(),
    amount = entries.reduce((sum, x) => sum + x.total, 0);
  return `<div class="metric-grid">${[
    ["Total sales", cash(amount)],
    ["Orders", entries.length],
    ["Products", listings().length],
    ["Quote requests", read("quotes", []).length],
  ]
    .map(
      ([name, val]) =>
        `<article class="surface metric"><span>${name}</span><strong>${val}</strong><small>Demo activity</small></article>`,
    )
    .join("")}</div>`;
}
function trend() {
  const orders = orderData();
  const dates = Array.from({ length: 7 }, (_, index) => {
    const date = new Date();
    date.setDate(date.getDate() - 6 + index);
    return date.toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
  });
  const counts = dates.map(
    (day) =>
      orders.filter(
        (order) =>
          order.createdAt &&
          new Date(order.createdAt).toLocaleDateString("en-CA", {
            timeZone: "Asia/Dhaka",
          }) === day,
      ).length,
  );
  const peak = Math.max(1, ...counts);
  return `<section class="surface pad"><div class="small-heading"><h2>Order activity</h2>${badge("Last 7 days")}</div><div class="trend" role="img" aria-label="${counts.reduce((a, b) => a + b, 0)} orders recorded in the last 7 days">${counts.map((x, i) => `<div title="${x} demo orders"><i style="height:${Math.max(4, (x / peak) * 90)}%"></i><small>${i === 6 ? "Today" : 6 - i + "d"}</small></div>`).join("")}</div></section>`;
}
function ordersTable(entries) {
  const statuses = read("seller-order-status", {});
  return entries.length
    ? table(
        ["Order", "Destination", "Total", "Status", "Action"],
        entries.map((x) => [
          esc(x.id),
          esc(x.city),
          cash(x.total),
          badge(orderStatus(x, statuses), true),
          btn("Manage", "seller-order", x.id),
        ]),
      )
    : blank("orders");
}
function productsTable(inventory) {
  const stock = read("seller-stock", {});
  return table(
    inventory
      ? ["Product", "SKU", "Available", "Action"]
      : ["Product", "Category", "Price", "Status", "Action"],
    listings().map((x) => {
      const name = `<div class="seller-product">${image(x) ? `<img src="${image(x)}" alt="">` : ""}<strong>${esc(x.name)}</strong></div>`;
      return inventory
        ? [
            name,
            esc(x.id.toUpperCase()),
            esc(stockFor(x, stock)),
            btn("Adjust", "seller-stock", x.id),
          ]
        : [
            name,
            esc(categoryName(x)),
            cash(x.price),
            badge(x.draft ? "Draft" : "Active", !x.draft),
            x.seller
              ? btn("Edit", "seller-product-edit", x.id) + (x.published ? ` <a href="${url("product", { id: x.id })}">View</a>` : "")
              : `<a href="${url("product", { id: x.id })}">View</a>`,
          ];
    }),
  );
}
function ordersPage(params) {
  const query = (params.get("q") ?? "").slice(0, 120);
  const selected = params.get("status");
  const statuses = read("seller-order-status", {});
  const entries = orderData().filter((order) =>
    (!fulfillment.includes(selected) || orderStatus(order, statuses) === selected) &&
    [order.id, order.city].some((value) => value.toLowerCase().includes(query.trim().toLowerCase())),
  );
  return `<section class="surface pad"><div class="small-heading"><h2>Fulfillment queue</h2><span>${resultCount(entries.length)}</span></div>
    <form class="seller-filters" role="search" action="/commerce.html">
      <input type="hidden" name="view" value="seller"><input type="hidden" name="tab" value="orders">
      <label>Order search<input type="search" name="q" value="${esc(query)}" placeholder="Order ID or destination" maxlength="120"></label>
      <label>Fulfillment status<select name="status"><option value="">All statuses</option>${fulfillment.map((status) => `<option ${status === selected ? "selected" : ""}>${status}</option>`).join("")}</select></label>
      <button class="solid" type="submit">Apply filters</button><a class="quiet" href="${route("orders")}">Clear</a>
    </form>${ordersTable(entries)}</section>`;
}
function abandonedPage() {
  const entry = read("checkout-preview", null);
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
function adminSearch(query) {
  const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const rows = [
    ...Object.entries(labels).map(([id, name]) => ["Navigation", name, route(id)]),
    ...listings().map((entry) => ["Product", entry.name, entry.draft ? route("products") : url("product", { id: entry.id }), entry.id]),
    ...orderData().map((order) => ["Order", order.id, url("seller", { tab: "orders", q: order.id }), order.city]),
    ...read("quotes", []).map((request) => ["Sourcing", request.id + " · " + request.product, route("b2b")]),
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
  if (tab === "overview")
    return (
      stats() +
      `<div class="split seller-overview">${trend()}<section class="surface pad"><h2>Store tasks</h2><div class="task-links"><a href="${route("products")}">Manage products <span>↗</span></a><a href="${route("orders")}">Review orders <span>↗</span></a><a href="${route("online-store")}">Customize storefront <span>↗</span></a><a href="${route("b2b")}">Open quote inbox <span>↗</span></a></div></section></div><section class="surface pad"><h2>Recent orders</h2>${ordersTable(orderData().slice(0, 5))}</section>`
    );
  if (tab === "analytics") return stats() + trend();
  if (tab === "orders") return ordersPage(params);
  if (tab === "abandoned") return abandonedPage();
  if (tab === "returns") {
    const rows = read("returns", []);
    return `<section class="surface pad"><h2>Return requests</h2>${
      rows.length
        ? table(
            ["Order", "Reason", "Status", "Action"],
            rows.map((r) => [
              esc(r.order),
              esc(r.reason),
              badge(returnStatus(r), returnStatus(r) === "Requested"),
              btn("Review return", "seller-return", r.order),
            ]),
          )
        : blank("returns")
    }</section>`;
  }
  if (tab === "products" || tab === "inventory")
    return `<section class="surface pad"><div class="small-heading"><h2>${labels[tab]}</h2>${tab === "products" ? btn("Add product", "seller-product-edit", "") : ""}</div>${productsTable(tab === "inventory")}</section>`;
  if (tab === "b2b") {
    const rows = read("quotes", []);
    return `<section class="surface pad"><div class="small-heading"><h2>Quote inbox</h2><a class="quiet" href="${url("rfq")}">Buyer quote form</a></div>${
      rows.length
        ? table(
            ["Request", "Product", "Quantity", "Destination", "Status", "Action"],
            rows.map((q) => [
              esc(q.id),
              esc(q.product),
              esc(q.quantity),
              esc(q.destination),
              badge(quoteStatus(q), !q.offer),
              btn(q.offer ? "View offer" : "Review request", "seller-quote", q.id),
            ]),
          )
        : blank("quote requests")
    }</section>`;
  }
  if (tab === "finances")
    return (
      stats() +
      `<section class="surface pad"><h2>Transactions</h2><p class="muted">Demo orders are listed below. No real payouts or payment records exist.</p>${ordersTable(orderData())}</section>`
    );
  return records(tab);
}
export function sellerPage(params) {
  const tab = params.get("tab");
  const current = Object.hasOwn(labels, tab) ? tab : "overview";
  const query = params.get("adminq")?.slice(0, 120).trim();
  const title = query ? "Search Seller Center" : labels[current];
  return `<div class="seller-layout"><aside class="surface seller-sidebar" aria-label="Seller Center navigation"><div class="seller-brand"><span class="seller-avatar">NK</span><div><strong>Seller Center</strong><small>Nook Market workspace</small></div></div>${groups.map(([title, tabs]) => `<nav aria-label="${title}"><p>${title}</p>${tabs.map(([id, name]) => `<a href="${route(id)}" aria-current="${id === current ? "page" : "false"}">${name}</a>`).join("")}</nav>`).join("")}</aside><section class="seller-content"><div class="suite-heading"><div><h1>${title}</h1><p>Manage your store in this demo workspace.</p></div><a class="quiet" href="/">View marketplace ↗</a></div><form class="seller-filters seller-search" action="/commerce.html" role="search" aria-label="Seller Center search"><input type="hidden" name="view" value="seller"><label>Search Seller Center<input type="search" name="adminq" value="${esc(query)}" placeholder="Products, orders, requests or settings" maxlength="120" required></label><button class="solid" type="submit">Search workspace</button></form>${query ? adminSearch(query) : content(current, params)}</section></div>`;
}
function editFields(fields, values) {
  return fields
    .map(
      ([label, type], i) =>
        `<label>${esc(label)}${type === "textarea" ? `<textarea name="f${i}" rows="3" maxlength="500">${esc(values["f" + i] ?? "")}</textarea>` : `<input name="f${i}" type="${["number", "percent"].includes(type) ? "number" : "text"}" ${i === 0 ? "required" : ""} ${type === "code" ? 'maxlength="20" pattern="[A-Za-z0-9\\-]{3,20}"' : type === "percent" ? 'min="1" max="100" required' : type === "number" ? 'min="0" max="100000000"' : 'maxlength="120"'} value="${esc(values["f" + i] ?? "")}">`}</label>`,
    )
    .join("");
}
export function sellerEvent(action, value, { modal }) {
  if (action === "seller-quote") {
    const request = read("quotes", []).find((entry) => entry.id === value);
    if (!request) return false;
    const { offer, decision } = request;
    modal(
      request.id,
      `<dl class="facts"><div><dt>Product</dt><dd>${esc(request.product)}</dd></div><div><dt>Request type</dt><dd>${esc(request.kind)}</dd></div><div><dt>Requested quantity</dt><dd>${esc(request.quantity)}</dd></div><div><dt>Destination</dt><dd>${esc(request.destination)}</dd></div><div><dt>Requirements</dt><dd>${esc(request.requirements || "—")}</dd></div></dl>${
        offer
          ? `<p>${cash(offer.unit)} per unit · ${offer.quantity} units · ${offer.days} days</p><p>${esc(offer.notes)}</p>${badge(decision ?? "Offer ready")}`
          : `<form class="suite-form" data-form="seller-quote"><input type="hidden" name="id" value="${esc(value)}"><label>Unit price (BDT)<input name="unit" type="number" min="1" max="1000000" required></label><label>Offer quantity<input name="quantity" type="number" min="1" max="9999" value="${esc(request.quantity)}" required></label><label>Lead time (days)<input name="days" type="number" min="1" max="365" required></label><label>Offer notes<textarea name="notes" rows="3" maxlength="500"></textarea></label><button class="solid">Save buyer offer</button></form>`
      }`,
    );
  } else if (action === "seller-checkout") {
    const entry = read("checkout-preview", null);
    if (!entry || entry.id !== value) return false;
    modal(value, `<p>${esc(entry.city)} · ${cash(entry.total)}</p><ul>${entry.items.map((item) => `<li>${esc(item.name)} · ${esc(item.variant)} × ${item.quantity}</li>`).join("")}</ul>`);
  } else if (action === "seller-return") {
    const entry = read("returns", []).find((item) => item.order === value);
    if (!entry) return false;
    const status = returnStatus(entry);
    const transitions = returnTransitions[status] ?? [];
    modal(
      "Return for " + value,
      `<dl class="facts"><div><dt>Reason</dt><dd>${esc(entry.reason)}</dd></div><div><dt>Status</dt><dd>${esc(status)}</dd></div></dl>${
        transitions.length
          ? `<form class="suite-form" data-form="seller-return"><input type="hidden" name="order" value="${esc(value)}"><label>Update return status<select name="status">${transitions.map((step) => `<option>${step}</option>`).join("")}</select></label><label>Note to buyer<textarea name="note" rows="3" maxlength="300"></textarea></label><button class="solid">Save return decision</button></form>`
          : entry.note ? `<p class="store-description">${esc(entry.note)}</p>` : ""
      }`,
    );
  } else if (action === "seller-record") {
    const [tab, id] = value.split(":");
    const config = configurations[tab];
    const record =
      list(tab).find((x) => x.id === id) ??
      (config.singleton ? list(tab)[0] : undefined) ??
      {};
    modal(
      config.action,
      `<form class="suite-form" data-form="seller-record"><input type="hidden" name="tab" value="${tab}"><input type="hidden" name="id" value="${esc(record.id ?? "")}">${editFields(config.fields, record)}${tab === "discounts" ? `<label class="seller-activate"><input type="checkbox" name="active" ${record.active ? "checked" : ""}> Activate at checkout</label>` : ""}<button class="solid">Save changes</button></form>`,
    );
  } else if (action === "seller-product-edit") {
    const record = list("products").find((x) => x.id === value);
    modal(
      record ? "Edit product" : "Add product",
      `<form class="suite-form" data-form="seller-product">
        <input type="hidden" name="id" value="${esc(value)}">
        <label>Product name<input name="name" required maxlength="120" value="${esc(record?.name)}"></label>
        <label>Department<select name="category">${departments.map(([key, label]) => `<option value="${key}" ${key === record?.category ? "selected" : ""}>${esc(label)}</option>`).join("")}</select></label>
        <label>Price (BDT)<input name="price" type="number" required min="1" max="1000000" value="${esc(record?.price || "")}"></label>
        <label>Description<textarea name="description" rows="3" maxlength="500">${esc(record?.description)}</textarea></label>
        ${record ? "" : '<label>Available units<input name="units" type="number" min="0" max="999999" value="0" required></label>'}
        <label>Demo product photo<select name="photo"><option value="">No photo</option>${catalogProducts.map((item) => `<option value="${item.id}" ${record?.photo === item.id ? "selected" : ""}>${esc(item.name)}</option>`).join("")}</select></label>
        <label>Listing status<select name="published"><option value="no">Draft</option><option value="yes" ${record?.published ? "selected" : ""}>Published</option></select></label>
        <button class="solid">Save product</button>
      </form>`,
    );
  } else if (action === "seller-stock") {
    modal(
      "Adjust inventory",
      `<form class="suite-form" data-form="seller-stock"><input type="hidden" name="id" value="${esc(value)}"><label>Available units<input name="units" type="number" min="0" max="999999" required value="${esc(stockFor(listings().find((x) => x.id === value)))}"></label><button class="solid">Save inventory</button></form>`,
    );
  } else if (action === "seller-order") {
    modal(
      "Manage " + value,
      `<form class="suite-form" data-form="seller-order"><input type="hidden" name="id" value="${esc(value)}"><label>Fulfillment status<select name="status">${fulfillment.map((s) => `<option ${read("seller-order-status", {})[value] === s ? "selected" : ""}>${s}</option>`).join("")}</select></label><button class="solid">Save status</button></form>`,
    );
  } else return false;
  return true;
}
export function sellerSubmit(type, data, { paint, notify }) {
  if (type === "seller-quote") {
    const offer = {
      unit: Number(data.unit),
      quantity: Number(data.quantity),
      days: Number(data.days),
      notes: data.notes,
    };
    const ranges = [[offer.unit, 1000000], [offer.quantity, 9999], [offer.days, 365]];
    if (!ranges.every(([value, max]) => Number.isInteger(value) && value >= 1 && value <= max)) return false;
    if (!updateQuote(data.id, { offer }, (request) => !request.offer && !request.decision)) return false;
  } else if (type === "seller-return") {
    const entries = read("returns", []);
    const index = entries.findIndex((entry) => entry.order === data.order);
    if (index < 0 || !returnStatuses.includes(data.status)) return false;
    const entry = entries[index];
    if (!returnTransitions[returnStatus(entry)]?.includes(data.status)) return false;
    entries[index] = { ...entry, status: data.status, note: data.note.trim() || entry.note };
    write("returns", entries);
  } else if (type === "seller-record") {
    if (!Object.hasOwn(configurations, data.tab)) return false;
    const { tab, id, ...fields } = data;
    if (tab === "discounts") {
      const code = normalizePromoCode(fields.f0);
      const percentage = Number(fields.f1);
      const minimum = Number(fields.f2 || 0);
      if (!validPromoCode(code) || !Number.isInteger(percentage) || percentage < 1 || percentage > 100 ||
          !Number.isInteger(minimum) || minimum < 0 || minimum > 100000000) {
        notify("Enter a valid code, percentage and minimum subtotal.");
        return false;
      }
      if (code === "NOOK10" || list(tab).some((entry) => entry.id !== id && normalizePromoCode(entry.f0) === code)) {
        notify("This code is already in use.");
        return false;
      }
      Object.assign(fields, { f0: code, f1: percentage, f2: minimum, active: fields.active === "on" });
    }
    write("seller-" + tab, [
      { id: id || recordId("REC"), ...fields },
      ...list(tab).filter((x) => x.id !== id),
    ]);
  } else if (type === "seller-product") {
    const previous = list("products").find((entry) => entry.id === data.id);
    const name = data.name.trim();
    const price = Number(data.price);
    const units = previous?.units ?? Number(data.units || 0);
    if (!Number.isInteger(units) || units < 0 || units > 999999 || !name || !Object.hasOwn(departmentMap, data.category) ||
        !Number.isInteger(price) || price < 1 || price > 1000000 ||
        (data.id && !previous) || (data.photo && !catalogProducts.some((item) => item.id === data.photo))) return false;
    write("seller-products", [
      {
        ...previous,
        id: previous?.id ?? recordId("SKU"),
        name,
        category: data.category,
        price,
        description: data.description.trim(),
        photo: data.photo,
        published: data.published === "yes",
        units,
      },
      ...list("products").filter((x) => x.id !== data.id),
    ]);
  } else if (type === "seller-stock")
    write("seller-stock", {
      ...read("seller-stock", {}),
      [data.id]: Number(data.units),
    });
  else if (type === "seller-order")
    write("seller-order-status", {
      ...read("seller-order-status", {}),
      [data.id]: data.status,
    });
  else return false;
  paint();
  return true;
}
