import { available, ratingFor, stockFor } from "./discovery.js";
import { icons } from "./icons.js";
import { label as local, t } from "./store-language.js";
import { storefrontHeader, bindStorefrontHeader, deliveryCity, deliveryCities } from "./storefront.js";
import { departments, departmentMap } from "./taxonomy.js";
import {
  stores,
  storeFor,
  byId,
  products,
  productImage,
  url,
  home,
  cash,
  esc,
  categoryName,
  image,
  read,
  write,
  recordId,
  reviews,
  variantsFor,
  cartItem,
  cartVariant,
  validCartKey,
  cartKey,
  quoteStatus,
  updateQuote,
  returnStatus,
  bulkUnitPrice,
  normalizePromoCode,
  promoFor,
} from "./suite-data.js";
import { sellerPage, sellerEvent, sellerSubmit } from "./seller.js";

const $ = (id) => document.getElementById(id);
const main = $("suite-main"),
  dialog = $("suite-dialog");
const p = new URLSearchParams(location.search),
  view = p.get("view") || "categories";
const item = byId.get(p.get("id"));
const merchant = stores.find((store) => store.id === p.get("id"));
let selectedSuppliers = new Set(read("compared-suppliers", [])
  .filter((id) => stores.some((store) => store.id === id)).slice(0, 3));
let cart = Object.fromEntries(
  Object.entries(read("cart", {})).filter(
    ([id, n]) => validCartKey(id) && Number.isInteger(n) && n > 0 && n <= 99,
  ),
);
let saved = new Set(read("saved", []).filter((id) => byId.has(id)));
let compared = new Set(
  read("compare", [])
    .filter((id) => byId.has(id))
    .slice(0, 4),
);
let coupon = "";
function couponValue(total, code = coupon) {
  const promo = promoFor(code);
  return promo && total >= promo.minimum
    ? Math.min(promo.cap, Math.floor(total * promo.percent / 100))
    : 0;
}
let chosen = "",
  amount = 1,
  buyMode = "retail",
  reviewFilter = "all";
let previousFocus, toastTimer;
const ico = (name) =>
  icons[name]
    ? `<span class="glyph" style="--icon:url('${icons[name]}')" aria-hidden="true"></span>`
    : "";
const link = (label, path, style = "") =>
  `<a class="${style}" href="${path}">${esc(local(label))}</a>`;
const button = (label, action, value = "", style = "quiet") =>
  `<button type="button" class="${style}" data-do="${action}" data-value="${esc(value)}">${esc(local(label))}</button>`;
const actionLink = (label, path) => link(label, path, "solid");
const badge = (label, style = "") =>
  `<span class="suite-badge ${style}">${esc(label)}</span>`;
const money = (value) => `<span class="money">${cash(value)}</span>`;
const cartCount = () =>
  Object.values(cart).reduce((total, qty) => total + qty, 0);
const sharedHeader = $("suite-header");
function paintHeader() {
  storefrontHeader(sharedHeader, { count: cartCount() });
}
bindStorefrontHeader(sharedHeader, (city) => {
  if ($("ship-city")) {
    $("ship-city").textContent = local(city);
    $("shipping-estimate").textContent = deliveryText(city);
  }
  if ($("checkout-city")) {
    $("checkout-city").value = city;
    refreshCheckoutTotal();
  }
});
const crumb = (...parts) =>
  `<nav class="crumb" aria-label="Breadcrumb">${link("Home", "/")}${parts.map((part) => `<span aria-hidden="true">›</span>${Array.isArray(part) ? link(...part) : `<span>${esc(part)}</span>`}`).join("")}</nav>`;
function heading(title, copy = "", extra = "") {
  return `<div class="suite-heading"><div><h1>${esc(local(title))}</h1>${copy ? `<p>${esc(local(copy))}</p>` : ""}</div>${extra}</div>`;
}
function empty(title, note, cta = "") {
  return `<div class="surface empty-suite"><h2>${esc(local(title))}</h2><p>${esc(local(note))}</p>${cta}</div>`;
}
function card(entry, wholesale = false) {
  return `<article class="mini-card"><a href="${url("product", { id: entry.id, ...(wholesale ? { mode: "bulk" } : {}) })}"><div class="mini-image">${productImage(entry, "", 'loading="lazy"')}</div><div class="mini-copy"><small>${esc(categoryName(entry))}</small><h3>${esc(entry.name)}</h3>${wholesale ? `${money(bulkUnitPrice(entry, 50))}<small> / unit · MOQ 20</small>` : `${money(entry.price)} ${entry.discount ? `<s>${cash(entry.original)}</s>` : ""}`}</div></a></article>`;
}
function tiles(entries, wholesale = false) {
  return `<div class="suite-grid">${entries.map((entry) => card(entry, wholesale)).join("")}</div>`;
}
function notify(message) {
  const toast = $("suite-toast");
  toast.textContent = message;
  toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("visible"), 2400);
}
function modal(title, content) {
  previousFocus = document.activeElement;
  $("modal-title").textContent = title;
  $("modal-content").innerHTML = content;
  if (!dialog.open) dialog.showModal();
}
dialog.addEventListener("close", () => {
  if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
});
dialog.addEventListener("click", (event) => {
  if (event.target === dialog) dialog.close();
});
const field = (label, name, attrs = "") =>
  `<label>${local(label)}<input name="${name}" ${attrs}></label>`;
const note = (text) => `<p class="demo-note">${esc(local(text))}</p>`;
function categoriesPage() {
  return (
    crumb("All categories") +
    heading("All categories", "Explore departments and their subcategories.") +
    `<label class="directory-search"><span>Find a category</span><input type="search" id="department-search" placeholder="Try electronics, fashion, or home"></label><p id="directory-count" class="muted" role="status"></p><div class="directory-grid" id="departments">${departmentCards("")}</div>`
  );
}
function departmentCards(query) {
  const q = query.trim().toLowerCase();
  const matches = departments.filter(([, label, sub]) =>
    `${label} ${sub}`.toLowerCase().includes(q),
  );
  if (!matches.length)
    return empty(
      "No matching departments",
      "Try a broader term, such as home or fashion.",
    );
  return matches
    .map(([id, label, sub]) => {
      const count = products.filter(
        (product) => product.category === id,
      ).length;
      return `<section class="surface department-card"><header><h2>${link(label, home(id))}</h2><small>${count ? count + " demo items" : "Browse department"}</small></header><div>${sub
        .split("|")
        .map((child) => link(child, home(id, child)))
        .join("")}</div></section>`;
    })
    .join("");
}
function productPage() {
  if (!item || item.published === false)
    return (
      crumb("Product") +
      empty(
        "Product not found",
        "Browse the catalogue to find another item.",
        actionLink("Browse products", "/"),
      )
    );
  const store = storeFor(item);
  write(
    "recent",
    [item.id, ...read("recent", []).filter((id) => id !== item.id)].slice(
      0,
      12,
    ),
  );
  const variants = variantsFor(item);
  chosen = variants[0];
  buyMode = p.get("mode") === "bulk" ? "bulk" : "retail";
  amount = buyMode === "bulk" ? 20 : 1;
  return (
    crumb([categoryName(item), home(item.category)], item.name) +
    `
  <div class="pdp">
    <div class="pdp-media">
      ${image(item) ? `<div class="pdp-thumbs" aria-label="Product gallery">${["Full image", "Close-up"].map((name, i) => `<button type="button" class="pdp-thumb" data-do="gallery" data-value="${i}" aria-label="${name}" aria-pressed="${i === 0}">${productImage(item, "", i ? 'class="thumb-zoom"' : "")}</button>`).join("")}</div>
      <button type="button" class="pdp-photo" data-do="zoom" aria-label="Enlarge product photo"><img id="main-photo" src="${image(item)}" alt="${esc(item.name)}"><span class="zoom-label">${ico("magnifying-glass")} Enlarge</span></button>` : `<div class="pdp-photo pdp-no-photo">${productImage(item)}</div>`}
    </div>
    <div class="pdp-info">
      <div class="meta-row">${badge(categoryName(item))}${link(store.name, url("store", { id: store.id }))}</div>
      <h1>${esc(item.name)}</h1>
      <div class="review-link">${item.seller ? `<a href="#product-tabs" data-do="product-tab" data-value="reviews">${local("Customer reviews")}</a>` : `<span class="stars" aria-label="${ratingFor(item).toFixed(1)} out of 5 stars">★★★★★</span><strong>${ratingFor(item).toFixed(1)}</strong><a href="#product-tabs" data-do="product-tab" data-value="reviews">3 sample reviews</a>`}<span class="muted">· SKU ${esc(item.id.toUpperCase())}</span></div>
      <div class="pdp-price">${money(item.price)} ${item.discount ? `<s>${cash(item.original)}</s> ${badge(item.discount + "% off", "red")}` : ""}</div>
      <div class="pdp-divider"></div>
      <p class="choice-heading">${local(variants.length > 1 ? "Size" : "Variant")} <strong id="selected-variant">${esc(chosen)}</strong></p>
      <div class="variant-row" aria-label="Product variants">${variants.map((variant, i) => `<button class="variant" type="button" data-do="variant" data-value="${esc(variant)}" aria-pressed="${i === 0}">${esc(variant)}</button>`).join("")}</div>
      <p class="choice-heading">${local("Product details")}</p>
      <p class="muted">${item.description ? esc(item.description) : local("Compare delivery, returns and bulk options.")}</p>
      <div class="pdp-shortcuts">${button("See specifications", "product-tab", "specs")}${button("Ask a question", "question")}${button(saved.has(item.id) ? "Saved to wishlist" : "Save to wishlist", "save", item.id)}${button(compared.has(item.id) ? "Remove from comparison" : "Compare product", "compare", item.id)}${button("Copy product link", "share")}</div>
    </div>
    <aside class="surface buy-box" aria-label="${local("Purchase options")}">
      <div class="choice-toggle">${["retail", "bulk"].map((mode) => `<button type="button" data-do="buy-mode" data-value="${mode}" aria-pressed="${mode === buyMode}">${local(mode === "bulk" ? "Wholesale" : "Retail")}</button>`).join("")}</div>
      <div id="buy-content">${buyContent()}</div>
      <div class="buy-service"><strong>${local("Delivery to")} <span id="ship-city">${esc(local(deliveryCity()))}</span></strong>${button("Change", "delivery")}<small id="shipping-estimate">${esc(deliveryText(deliveryCity()))}</small></div>
      <div class="buy-service"><strong>${local("Returns & buyer protection")}</strong>${link("View policy", url("protection"))}<small>${local("View applicable terms before placing a demo order.")}</small></div>
      <div class="buy-service"><strong>${t("Sold by", "বিক্রেতা")} ${link(store.name, url("store", { id: store.id }))}</strong>${button("Contact", "message", store.id)}<small>${t("Ships from", "পাঠানো হবে")} ${esc(store.city)}</small></div>
    </aside>
  </div>
  <section class="surface pdp-tabs" id="product-tabs">
    <div class="section-tabs" aria-label="${local("Product information")}">${Object.entries(
      productTabs,
    )
      .map(
        ([id, label], i) =>
          `<button type="button" data-do="product-tab" data-value="${id}" aria-pressed="${i === 0}">${label}</button>`,
      )
      .join("")}</div>
    <div class="tab-content" id="product-tab-content">${productTab("overview")}</div>
  </section>
  <section class="suite-block"><div class="small-heading"><h2>${local("You may also like")}</h2>${link("Browse category", home(item.category))}</div>${tiles(products.filter((other) => other.category === item.category && other.id !== item.id).slice(0, 6))}</section>`
  );
}
const productTabs = {
  overview: "Overview",
  specs: "Specifications",
  shipping: "Shipping & returns",
  reviews: "Reviews",
  questions: "Q&A",
  supplier: "Supplier",
  wholesale: "Wholesale pricing",
};
function tiers() {
  return `<div class="tier-grid">${[
    [20, t("20–49 units", "২০–৪৯টি")],
    [50, t("50–99 units", "৫০–৯৯টি")],
    [100, t("100+ units", "১০০টির বেশি")],
  ]
    .map(
      ([qty, label]) =>
        `<div><small>${label}</small><strong>${cash(bulkUnitPrice(item, qty))}</strong><small>${t("per unit", "প্রতি পণ্য")}</small></div>`,
    )
    .join("")}</div>`;
}
function buyContent() {
  if (buyMode === "bulk")
    return `<p class="purchase-price">${money(bulkUnitPrice(item, amount))} <small>${t("/ unit", "/ পণ্য")}</small></p><p class="muted">${local("Minimum order: 20 units")}</p>${tiers()}${quantity()}<p class="muted" id="buy-estimate">${t("Estimated subtotal: ", "আনুমানিক উপমোট: ")}${cash(bulkUnitPrice(item, amount) * amount)}</p>${button("Request a quote", "quote", item.id, "solid block")}${button("Request a sample", "sample", item.id, "quiet block")}`;
  if (!available(item))
    return `<p class="purchase-price">${money(item.price)}</p><p class="muted">${local("Currently unavailable for retail.")}</p>${button("Contact supplier", "message", storeFor(item).id, "quiet block")}`;
  return `<p class="purchase-price">${money(item.price)}</p><p class="in-stock">${local("In stock · Demo availability")}</p>${quantity()}${button("Add to cart", "add-detail", "", "solid block")}${button("Buy now", "buy-now", "", "quiet block")}`;
}
function quantity() {
  return `<label class="quantity-label">${local("Quantity")} <input type="number" id="purchase-qty" min="${buyMode === "bulk" ? 20 : 1}" max="${buyMode === "bulk" ? 9999 : 99}" value="${amount}"></label>`;
}
function productTab(which) {
  const store = storeFor(item);
  if (which === "specs")
    return `<h2>${local("Specifications")}</h2><dl class="facts"><div><dt>Product</dt><dd>${esc(item.name)}</dd></div><div><dt>Category</dt><dd>${esc(categoryName(item))}</dd></div><div><dt>SKU</dt><dd>${esc(item.id.toUpperCase())}</dd></div><div><dt>Variants</dt><dd>${esc(variantsFor(item).join(", "))}</dd></div><div><dt>Supplier</dt><dd>${esc(store.name)}</dd></div></dl>`;
  if (which === "shipping")
    return `<h2>Shipping & returns</h2><dl class="facts"><div><dt>Standard delivery</dt><dd>2–4 days to Dhaka; other locations vary.</dd></div><div><dt>Shipping fee</dt><dd>From ৳60. Estimates are for the preview.</dd></div><div><dt>Returns</dt><dd>Example 7-day return window for eligible items.</dd></div></dl>${actionLink("Read buyer protection", url("protection"))}`;
  if (which === "reviews")
    return `<div class="small-heading"><div><h2>${local("Customer reviews")}</h2><p class="muted">Sample reviews and reviews you add in this browser.</p></div>${button("Write a review", "review", "", "quiet")}</div><label class="inline-field">Rating <select id="review-filter"><option value="all">All ratings</option><option value="5">5 stars</option><option value="4">4 stars</option><option value="3">3 stars</option><option value="2">2 stars</option><option value="1">1 star</option></select></label><div id="review-list">${reviewList()}</div>`;
  if (which === "questions")
    return `<div class="small-heading"><h2>${local("Questions & answers")}</h2>${button("Ask a question", "question")}</div><details open><summary>Can I order a sample before buying in bulk?</summary><p>Yes. Open the Wholesale purchase option and choose Request a sample.</p></details>${read(
      "questions",
      [],
    )
      .filter((x) => x.item === item.id)
      .map(
        (x) =>
          `<details open><summary>${esc(x.text)}</summary><p>Saved locally · Awaiting a response in a connected store.</p></details>`,
      )
      .join("")}`;
  if (which === "supplier")
    return `<h2>${esc(store.name)}</h2><p class="muted">${esc(store.focus)} · ${esc(store.city)}</p><div class="pdp-shortcuts">${actionLink("Visit storefront", url("store", { id: store.id }))}${button("Contact supplier", "message", store.id)}</div>`;
  if (which === "wholesale")
    return `<h2>${local("Volume pricing")}</h2><p class="muted">Sample prices per unit. Minimum order quantity is 20 units.</p>${tiers()}${button("Request a quote", "quote", item.id, "solid")}`;
  return `<h2>${local("About this item")}</h2><p class="muted">${esc(item.name)} is listed in ${esc(categoryName(item))} by ${esc(store.name)}. Select your option above or request a quote for bulk pricing.</p><dl class="facts"><div><dt>Availability</dt><dd>Retail and wholesale</dd></div><div><dt>Purchase options</dt><dd>Single item, bulk quote, or sample request</dd></div><div><dt>Current offer</dt><dd>${item.discount ? item.discount + "% below the sample list price" : "Standard price"}</dd></div></dl>`;
}
function reviewList() {
  const entries = [
    ...read("reviews", []).filter((x) => x.item === item.id),
    ...(item.seller ? [] : reviews),
  ].filter((x) => reviewFilter === "all" || x.stars === Number(reviewFilter));
  return entries.length
    ? entries
        .map(
          (entry) =>
            `<article class="review"><span class="stars" aria-label="${entry.stars} out of 5 stars">${"★".repeat(entry.stars)}${"☆".repeat(5 - entry.stars)}</span><strong>${esc(entry.title)}</strong><p>${esc(entry.copy)}</p><small class="muted">${esc(entry.name)}</small></article>`,
        )
        .join("")
    : '<p class="muted">No reviews match this rating.</p>';
}
function selectTab(which, scroll = false) {
  $("product-tab-content").innerHTML = productTab(which);
  document
    .querySelectorAll(".section-tabs button")
    .forEach((b) =>
      b.setAttribute("aria-pressed", String(b.dataset.value === which)),
    );
  if (which === "reviews") $("review-filter").value = reviewFilter;
  if (scroll) $("product-tabs").scrollIntoView({ block: "start" });
}
function wholesalePage(global = false) {
  const list = global ? products.filter((x) => x.discount >= 20) : products;
  const name = global ? "Global shopping" : "Wholesale marketplace";
  return (
    crumb(name) +
    `<section class="suite-banner"><div><h1>${name}</h1><p>${global ? "Shop offers with international delivery options in the demo catalogue." : "Find suppliers, compare volume pricing, and request a sample or quote."}</p></div><div>${actionLink(global ? "View delivery options" : "Request a quote", url(global ? "protection" : "rfq"))} ${link("Browse suppliers", url("suppliers"), "quiet")}</div></section><div class="small-heading suite-block"><h2>${global ? "International offers" : "Products available in bulk"}</h2><label>Category <select id="bulk-filter"><option value="all">All categories</option>${[...new Set(list.map((x) => x.category))].map((id) => `<option value="${id}">${esc(departmentMap[id].name)}</option>`).join("")}</select></label></div><div id="bulk-grid">${tiles(list, !global)}</div>`
  );
}
function samplesPage() {
  return (
    crumb("Sample center") +
    heading(
      "Sample center",
      "Explore products you can request before placing a bulk order.",
      actionLink("My sample requests", url("rfq", { kind: "samples" })),
    ) +
    tiles(products.slice(0, 12), true)
  );
}
function tradePage() {
  return (
    crumb("Trade services") +
    heading("Trade services", "Review the steps from sourcing to delivery.") +
    `<div class="supplier-grid">${[
      [
        "Source & negotiate",
        "Find a supplier, compare volume pricing, and record your requirements.",
        url("suppliers"),
        "Find suppliers",
      ],
      [
        "Samples & inspection",
        "Review a product sample and draft packaging or inspection requirements.",
        url("samples"),
        "Browse samples",
      ],
      [
        "Logistics & protection",
        "Review example shipping, returns, and payment protection terms.",
        url("protection"),
        "Read policies",
      ],
    ]
      .map(
        ([title, copy, path, cta]) =>
          `<section class="surface pad"><h2>${title}</h2><p class="muted">${copy}</p><div class="pdp-shortcuts">${actionLink(cta, path)}</div></section>`,
      )
      .join("")}</div>`
  );
}
function suppliersPage() {
  const query = (p.get("q") || "").slice(0, 120);
  const city = p.get("city") || "";
  const cities = [...new Set(stores.map((store) => store.city))];
  const entries = stores.filter((store) =>
    (!cities.includes(city) || store.city === city) &&
    [store.name, store.focus, store.city].some((value) => value.toLowerCase().includes(query.trim().toLowerCase())),
  );
  const compareUrl = url("suppliers", { compare: "1" });
  const comparedStores = stores.filter((store) => selectedSuppliers.has(store.id));
  const selection = comparedStores.length ? comparedStores : stores.slice(0, 3);
  const inCompare = p.get("compare") === "1";
  const supplierCompare = inCompare ? `<section class="surface pad supplier-comparison">
    <div class="small-heading"><h2>Compare suppliers</h2>${link("Back to directory", url("suppliers"), "quiet")}</div>
    <div class="table-wrap"><table class="commerce-table"><thead><tr><th scope="col">Supplier</th>
    ${selection.map((store) => `<th scope="col">${link(store.name, url("store", { id: store.id }))}</th>`).join("")}</tr></thead>
    <tbody>${[
      ["Specialty", (store) => esc(store.focus)],
      ["Location", (store) => esc(store.city)],
      ["In business since", (store) => esc(store.since)],
      ["Example response time", (store) => esc(store.reply)],
      ["Products in Nook", (store) => products.filter((product) => storeFor(product).id === store.id).length],
      ["Sourcing", (store) => link("Request a quote", url("rfq", { supplier: store.id }), "quiet")],
    ].map(([title, cell]) => `<tr><th scope="row">${title}</th>${selection.map((store) => `<td>${cell(store)}</td>`).join("")}</tr>`).join("")}
    </tbody></table></div></section>` : "";
  return (
    crumb("Suppliers") +
    heading(
      "Supplier directory",
      "Browse sample stores by product category.",
      `<div class="pdp-shortcuts">${link("Compare suppliers" + (selectedSuppliers.size ? " (" + selectedSuppliers.size + ")" : ""), compareUrl, "quiet")}${actionLink("Request a quote", url("rfq"))}</div>`,
    ) + supplierCompare +
    `<form class="surface pad seller-filters" role="search" action="/commerce.html">
      <input type="hidden" name="view" value="suppliers"><label>Search suppliers<input type="search" name="q" value="${esc(query)}" placeholder="Company, specialty or city" maxlength="120"></label>
      <label>Location<select name="city"><option value="">All locations</option>${cities.map((name) => `<option ${name === city ? "selected" : ""}>${esc(name)}</option>`).join("")}</select></label>
      <button class="solid">Find suppliers</button>${link("Clear", url("suppliers"), "quiet")}
    </form><div class="small-heading suite-block"><h2>${entries.length === 1 ? "1 supplier" : entries.length + " suppliers"}</h2></div>` +
    (entries.length
      ? `<div class="supplier-grid">${entries.map((store) => `<article class="surface supplier-card"><span class="seller-avatar">${store.initial}</span><h2>${esc(store.name)}</h2><p>${esc(store.focus)} · ${esc(store.city)}</p><dl class="facts"><div><dt>In business since</dt><dd>${store.since}</dd></div><div><dt>Example response time</dt><dd>${store.reply}</dd></div></dl>${actionLink("View storefront", url("store", { id: store.id }))} ${button("Contact supplier", "message", store.id)} <button type="button" class="quiet" data-do="compare-supplier" data-value="${store.id}" aria-pressed="${selectedSuppliers.has(store.id)}">${selectedSuppliers.has(store.id) ? "Remove from compare" : "Add to compare"}</button></article>`).join("")}</div>`
      : empty("No suppliers found", "Try a different keyword or location.", actionLink("View all suppliers", url("suppliers"))))
  );
}
function storePage() {
  if (!merchant)
    return empty(
      "Supplier not found",
      "Choose a supplier from the directory.",
      actionLink("Browse suppliers", url("suppliers")),
    );
  return (
    crumb(["Suppliers", url("suppliers")], merchant.name) +
    `<section class="suite-banner"><div><h1>${esc(merchant.name)}</h1>${merchant.headline ? `<p class="store-headline">${esc(merchant.headline)}</p>` : ""}<p>${esc(merchant.focus)} · ${esc(merchant.city)}</p></div><div>${button("Contact supplier", "message", merchant.id, "solid")} ${link("Request a quote", url("rfq", { supplier: merchant.id }), "quiet")}</div></section><div class="section-tabs store-tabs" aria-label="Store sections">${[
      ["products", "All products"],
      ["about", "Company profile"],
      ["policies", "Shipping & policies"],
    ]
      .map(
        ([key, label], i) =>
          `<button type="button" data-do="store-tab" data-value="${key}" aria-pressed="${i === 0}">${label}</button>`,
      )
      .join("")}</div><div id="store-content">${storeSection("products")}</div>`
  );
}
function storeSection(key) {
  if (key === "about")
    return `<section class="surface pad"><h2>Company profile</h2>${merchant.description ? `<p class="store-description">${esc(merchant.description)}</p>` : ""}<dl class="facts"><div><dt>Location</dt><dd>${esc(merchant.city)}</dd></div><div><dt>Products</dt><dd>${esc(merchant.focus)}</dd></div><div><dt>In business since</dt><dd>${merchant.since}</dd></div></dl></section>`;
  if (key === "policies")
    return `<section class="surface pad"><h2>Shipping & policies</h2><p>Request a shipping quote for larger orders. Sample terms vary by product and destination.</p>${actionLink("Buyer protection", url("protection"))}</section>`;
  return tiles(
    products.filter((x) => storeFor(x).id === merchant.id),
  );
}
function quoteForm(product, supplier, sample = false) {
  return `<form class="suite-form" data-form="quote">${note("This saves a request locally. No supplier receives it.")}<input type="hidden" name="kind" value="${sample ? "Sample request" : "Quote request"}">${field("Product or sourcing requirement", "product", `required maxlength="120" value="${esc(product?.name ?? "")}"`)}<label>Supplier<select name="supplier"><option value="">Any supplier</option>${stores.map((s) => `<option value="${s.id}" ${s.id === supplier ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select></label>${field("Quantity", "quantity", `type="number" required min="${sample ? 1 : 20}" max="9999" value="${sample ? 1 : buyMode === "bulk" ? amount : 20}"`)}${field("Destination", "destination", 'required maxlength="80" placeholder="City or country"')}<label>Requirements<textarea name="requirements" rows="3" maxlength="500" placeholder="Packaging, delivery timeline, or customization"></textarea></label><button class="solid">Save ${sample ? "sample" : "quote"} request</button></form>`;
}
function rfqPage() {
  const isSamples = p.get("kind") === "samples";
  const requests = read("quotes", []).filter((request) => isSamples ? request.kind === "Sample request" : request.kind !== "Sample request");
  const requestTabs = `<div class="section-tabs" aria-label="Sourcing request type">${link("Quotes", url("rfq"), isSamples ? "quiet" : "solid")}${link("Samples", url("rfq", { kind: "samples" }), isSamples ? "solid" : "quiet")}</div>`;
  return (
    crumb("Request for quotation") +
    heading(
      "Request for quotation",
      "Describe what you need, then review your saved requests.",
    ) +
    requestTabs + `<div class="split"><section class="surface pad"><h2>New request</h2>${quoteForm(item, p.get("supplier"), isSamples)}</section><section class="surface pad"><h2>My requests</h2>${requests.length ? requests.map((x) => `<article class="list-line"><div><strong>${esc(x.product)}</strong><small>${esc(x.id)} · ${esc(x.kind)} · ${esc(x.quantity)} units</small></div><div class="pdp-shortcuts">${badge(quoteStatus(x), x.offer ? "red" : "")}${x.offer ? button("View offer", "buyer-quote", x.id) : ""}</div></article>`).join("") : "<p class='muted'>No requests saved yet.</p>"}</section></div>`
  );
}
function cartPage() {
  const entries = Object.entries(cart),
    total = subtotal(entries);
  return (
    crumb("Cart") +
    heading("Shopping cart", cartCount() + " items") +
    (entries.length
      ? `<div class="split summary-split"><div class="surface pad"><h2>${local("Items")}</h2>${entries
          .map(([id, qty]) => {
            const x = cartItem(id);
            return `<article class="cart-line">${productImage(x)}<div>${link(x.name, url("product", { id: x.id }))}<small>${esc(storeFor(x).name)} · ${esc(cartVariant(id))}${available(x) ? "" : " · Unavailable"}</small>${button("Remove", "cart-remove", id)}</div><label>Qty <input type="number" min="1" max="99" value="${qty}" data-cart-qty="${id}"></label>${money(x.price * qty)}</article>`;
          })
          .join(
            "",
          )}</div><aside class="surface pad order-summary"><h2>${local("Order summary")}</h2><p><span>${local("Subtotal")}</span>${money(total)}</p><p><span>${local("Delivery")}</span><span>${local("Calculated at checkout")}</span></p>${actionLink("Proceed to checkout", url("checkout"))}${note("No live payment is collected.")}</aside></div>`
      : empty(
          "Your cart is empty",
          "Add products to see an order summary.",
          actionLink("Browse the marketplace", "/"),
        ))
  );
}
const subtotal = (entries) =>
  entries.reduce((total, [id, qty]) => total + cartItem(id).price * qty, 0);
const shipping = (city) => (city === "Dhaka" ? 60 : 120);
const deliveryText = (city) =>
  (city === "Dhaka" ? t("Estimated 2–4 days", "আনুমানিক ২–৪ দিন") : t("Estimated 3–6 days", "আনুমানিক ৩–৬ দিন")) +
  " · " +
  cash(shipping(city));
function checkoutEntries(form) {
  return form.dataset.direct
    ? [[form.dataset.direct, Number(form.dataset.qty)]]
    : Object.entries(cart);
}
function recordCheckoutPreview(entries) {
  const preview = read("checkout-preview", null);
  const signature = JSON.stringify(entries);
  const city = $("checkout-city").value;
  const sub = subtotal(entries);
  write("checkout-preview", {
    id: preview?.signature === signature ? preview.id : recordId("CHK"),
    signature,
    city,
    updatedAt: new Date().toISOString(),
    units: entries.reduce((sum, [, quantity]) => sum + quantity, 0),
    total: sub + shipping(city) - couponValue(sub),
    items: entries.map(([key, quantity]) => ({
      name: cartItem(key).name,
      variant: cartVariant(key),
      quantity,
    })),
  });
}
function checkoutStockIssue(entries) {
  const totals = new Map();
  for (const [key, units] of entries) {
    const product = cartItem(key);
    totals.set(product, units + (totals.get(product) ?? 0));
  }
  for (const [product, units] of totals) {
    if (!available(product)) return product.name + " is unavailable.";
    if (units > stockFor(product)) return "Only " + stockFor(product) + " units of " + product.name + " are available.";
  }
  return "";
}
function checkoutPage() {
  const direct = item && p.get("buy") === "now";
  const entries = direct
    ? [
        [
          cartKey(item, p.get("variant")),
          Math.max(1, Math.min(99, Math.trunc(Number(p.get("qty"))) || 1)),
        ],
      ]
    : Object.entries(cart);
  const issue = checkoutStockIssue(entries);
  if (issue) {
    return crumb("Checkout") + empty(
      "Check available quantities", issue, direct
        ? actionLink("Back to product", url("product", { id: item.id }))
        : actionLink("View shopping cart", url("cart")),
    );
  }
  if (!entries.length)
    return (
      crumb("Checkout") +
      empty(
        "No items to check out",
        "Add an item to your cart first.",
        actionLink("Browse products", "/"),
      )
    );
  const sub = subtotal(entries);
  const discount = couponValue(sub);
  return (
    crumb(["Cart", url("cart")], "Checkout") +
    heading("Checkout", "Preview delivery and review your order.") +
    `<div class="split summary-split"><section class="surface pad"><h2>${local("Shipping details")}</h2><form class="suite-form" data-form="checkout" data-direct="${direct ? entries[0][0] : ""}" data-qty="${direct ? entries[0][1] : ""}">${note("Use sample details. This stores the demo order locally and makes no payment.")}${field("Recipient name", "recipient", 'required maxlength="80" autocomplete="off"')}<label>${local("City")}<select id="checkout-city" name="city">${deliveryCities.map((city) => `<option value="${city}" ${city === deliveryCity() ? "selected" : ""}>${local(city)}</option>`).join("")}</select></label>${field("Delivery address", "address", 'required maxlength="160" autocomplete="off"')}<label>${local("Payment method")}<select name="payment"><option value="Cash on delivery (demo)">${local("Cash on delivery (demo)")}</option><option value="Card (simulation)">${local("Card (simulation)")}</option><option value="Mobile wallet (simulation)">${local("Mobile wallet (simulation)")}</option></select></label><button class="solid">${local("Place demo order")}</button></form></section><aside class="surface pad order-summary"><h2>${local("Order summary")}</h2>${entries.map(([id, n]) => `<p><span>${esc(cartItem(id).name)} · ${esc(cartVariant(id))} × ${n}</span>${money(cartItem(id).price * n)}</p>`).join("")}<p><span>${local("Delivery")}</span><strong id="checkout-shipping">${cash(shipping(deliveryCity()))}</strong></p><p><span>${local("Discount")}</span><strong id="checkout-discount">${discount ? "−" + cash(discount) : cash(0)}</strong></p><p><strong>${local("Total")}</strong><strong id="checkout-total" data-subtotal="${sub}">${cash(sub + shipping(deliveryCity()) - discount)}</strong></p><form class="suite-form" data-form="coupon"><label>${local("Promo code")}<input name="code" maxlength="20" placeholder="${local("Enter a code")}" value="${esc(coupon)}"></label><button class="quiet">${local("Apply code")}</button><small id="coupon-status" class="muted" role="status"></small></form></aside></div>`
  );
}
function orderPage() {
  const data = read("orders", []);
  const returns = read("returns", []);
  return (
    crumb("Orders & returns") +
    heading(
      "Orders & returns",
      "Track demo orders and manage return requests.",
    ) +
    `<div class="section-tabs"><a href="${url("orders")}" aria-current="${p.get("tab") !== "returns" ? "page" : "false"}">${local("My orders")}</a><a href="${url("orders", { tab: "returns" })}" aria-current="${p.get("tab") === "returns" ? "page" : "false"}">${local("Return requests")}</a></div>` +
    (p.get("tab") === "returns"
      ? returns.length
        ? `<section class="surface pad">${returns
            .map(
              (r) =>
                `<article class="list-line"><div><strong>${esc(r.order)}</strong><small>${esc(r.reason)}</small>${r.note ? `<p class="store-description">${esc(r.note)}</p>` : ""}</div>${badge(returnStatus(r), "red")}</article>`,
            )
            .join("")}</section>`
        : empty(
            "No returns requested",
            "You can request a return from a demo order.",
          )
      : data.length
        ? `<div class="stack">${data.map((o) => `<article class="surface pad"><div class="small-heading"><div><h2>${esc(o.id)}</h2><p class="muted">${esc(o.city)} · ${esc(o.payment)}</p></div>${badge(read("seller-order-status", {})[o.id] ?? "Order placed", "red")}</div>${o.items.map(([id, n]) => `<p>${esc(cartItem(id)?.name ?? id)} · ${esc(cartVariant(id))} × ${n}</p>`).join("")}<p class="order-total">${money(o.total)}</p><div class="pdp-shortcuts">${button("Track order", "track", o.id)}${returns.some((entry) => entry.order === o.id)
            ? link("View return status", url("orders", { tab: "returns" }), "quiet")
            : button("Request a return", "return", o.id)}</div></article>`).join("")}</div>`
        : empty(
            "No orders yet",
            "Demo orders placed on this device will appear here.",
            actionLink("Browse products", "/"),
          ))
  );
}
function comparisonPage() {
  const rows = [...compared].map((id) => byId.get(id));
  const facts = [
    ["Product", (x) => link(x.name, url("product", { id: x.id }))],
    ["Retail price", (x) => cash(x.price)],
    ["Offer", (x) => x.discount + "% off"],
    ["Category", (x) => categoryName(x)],
    ["Seller", (x) => storeFor(x).name],
    ["Available options", (x) => variantsFor(x).join(", ")],
    ["Bulk price (50 units)", (x) => cash(bulkUnitPrice(x, 50)) + " / unit"],
  ];
  return (
    crumb("Compare") +
    heading("Compare products", "Review up to four products side by side.") +
    (rows.length
      ? `<div class="surface pad table-wrap"><table class="commerce-table compare-table"><thead><tr><th scope="col">Product</th>${rows.map((x) => `<th scope="col">${productImage(x)}${button("Remove", "compare", x.id)}</th>`).join("")}</tr></thead><tbody>${facts.map(([label, read]) => `<tr><th scope="row">${label}</th>${rows.map((x) => `<td>${label === "Product" ? read(x) : esc(read(x))}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
      : empty(
          "No products to compare",
          "Open a product and select Compare product.",
          actionLink("Shop products", "/"),
        ))
  );
}
function accountPage() {
  const tabs = [
    ["overview", "Overview"],
    ["saved", "Wishlist"],
    ["profile", "Profile"],
    ["messages", "Messages"],
    ["coupons", "Coupons"],
    ["recent", "Recently viewed"],
  ];
  const tab = tabs.some((x) => x[0] === p.get("tab"))
    ? p.get("tab")
    : "overview";
  const profile = read("profile", {});
  let content;
  if (tab === "saved")
    content = saved.size
      ? tiles([...saved].map((id) => byId.get(id)))
      : empty("Your wishlist is empty", "Save a product to find it here.");
  else if (tab === "recent") {
    const visited = read("recent", [])
      .map((id) => byId.get(id))
      .filter(Boolean);
    content = visited.length
      ? tiles(visited)
      : empty(
          "No products viewed",
          "Recently opened product pages will appear here.",
        );
  } else if (tab === "profile")
    content = `<section class="surface pad"><h2>Local profile</h2><form class="suite-form" data-form="profile">${field("Display name", "name", `required maxlength="70" value="${esc(profile.name ?? "")}"`)}${field("Preferred city", "city", `maxlength="70" value="${esc(profile.city ?? "")}"`)}<button class="solid">Save profile</button></form></section>`;
  else if (tab === "messages")
    content = read("messages", []).length
      ? `<section class="surface pad">${read("messages", [])
          .map(
            (x) =>
              `<article class="list-line"><div><strong>${esc(stores.find((s) => s.id === x.supplier)?.name ?? "Supplier")}</strong><small>${esc(x.message)}</small></div>${badge("Local draft")}</article>`,
          )
          .join("")}</section>`
      : empty(
          "No messages",
          "Contact a sample supplier to save a draft.",
          actionLink("Browse suppliers", url("suppliers")),
        );
  else if (tab === "coupons")
    content = `<section class="surface pad"><h2>Coupons</h2><p class="muted">Use <strong>NOOK10</strong> at demo checkout for 10% off, up to ৳500.</p>${actionLink("Browse today’s deals", "/#deals")}</section>`;
  else
    content = `<div class="supplier-grid">${[
      ["Orders & returns", url("orders")],
      ["Wishlist", url("account", { tab: "saved" })],
      ["Sourcing requests", url("rfq")],
      ["Messages", url("account", { tab: "messages" })],
      ["Coupons", url("account", { tab: "coupons" })],
      ["Delivery profile", url("account", { tab: "profile" })],
    ]
      .map(
        ([label, path]) =>
          `<a class="surface account-tile" href="${path}"><strong>${label}</strong><span>↗</span></a>`,
      )
      .join("")}</div>`;
  return (
    crumb("Account") +
    heading(
      profile.name ? "Welcome, " + profile.name : "Your account",
      "Manage your shopping and sourcing activity.",
    ) +
    `<div class="section-tabs account-tabs">${tabs.map(([id, name]) => `<a href="${url("account", { tab: id })}" aria-current="${tab === id ? "page" : "false"}">${name}</a>`).join("")}</div>` +
    content
  );
}
function supportPage(protection = false) {
  const entries = protection
    ? [
        [
          "Shipping & delivery",
          "Delivery times and costs are estimates in this preview. Review them before checkout or in your quote request.",
        ],
        [
          "Returns & refunds",
          "Eligible items can be returned within the example seven-day window. Use Orders & returns to try the request flow.",
        ],
        [
          "Payments & disputes",
          "The checkout is simulated. Dispute support, payment protection, and refunds require integration with a live store.",
        ],
      ]
    : [
        [
          "How do I track an order?",
          "Open Orders & returns, select an order, and choose Track order.",
        ],
        [
          "How do I contact a supplier?",
          "Open a supplier storefront and choose Contact supplier to save a local draft.",
        ],
        [
          "How do I buy in bulk?",
          "Open Wholesale or choose the Wholesale tab on a product, then request a quote.",
        ],
        [
          "Can I return a product?",
          "Open Orders & returns to start a demo request.",
        ],
      ];
  return (
    crumb(protection ? "Buyer protection" : "Help center") +
    heading(
      protection ? "Buyer protection" : "How can we help?",
      "Shipping, payments, returns, and sourcing.",
    ) +
    `<section class="surface pad faq">${entries.map(([q, a]) => `<details><summary>${q}</summary><p>${a}</p></details>`).join("")}</section>`
  );
}
function paint() {
  paintHeader();
  const pages = {
    categories: categoriesPage,
    product: productPage,
    global: () => wholesalePage(true),
    wholesale: () => wholesalePage(false),
    suppliers: suppliersPage,
    samples: samplesPage,
    trade: tradePage,
    store: storePage,
    rfq: rfqPage,
    cart: cartPage,
    checkout: checkoutPage,
    orders: orderPage,
    account: accountPage,
    compare: comparisonPage,
    help: () => supportPage(false),
    protection: () => supportPage(true),
    seller: () => sellerPage(p),
  };
  main.classList.toggle("seller-main", view === "seller");
  main.innerHTML = (
    Object.hasOwn(pages, view)
      ? pages[view]
      : () =>
          empty(
            "Page not found",
            "Return to the marketplace.",
            actionLink("Shop now", "/"),
          )
  )();
  document.title =
    (main.querySelector("h1")?.textContent ?? "Nook Market") + " · Nook Market";
  const checkout = main.querySelector('[data-form="checkout"]');
  if (checkout) recordCheckoutPreview(checkoutEntries(checkout));
  if (view === "categories")
    $("directory-count").textContent = departments.length + " departments";
}
function addCart() {
  const key = cartKey(item, chosen);
  const next = Math.min(99, (cart[key] ?? 0) + amount);
  if (!available(item)) {
    notify("This item is unavailable.");
    return;
  }
  cart[key] = next;
  write("cart", cart);
  paintHeader();
  notify("Added to your cart");
}
function updateAmount(input) {
  const raw = Number(input.value);
  const min = buyMode === "bulk" ? 20 : 1,
    max = buyMode === "bulk" ? 9999 : 99;
  amount = Math.max(min, Math.min(max, Math.trunc(raw) || min));
  input.value = amount;
  if ($("buy-estimate")) {
    $("buy-estimate").textContent =
      t("Estimated subtotal: ", "আনুমানিক উপমোট: ") + cash(bulkUnitPrice(item, amount) * amount);
    document.querySelector(".purchase-price .money").textContent = cash(
      bulkUnitPrice(item, amount),
    );
  }
}
function showForm(action, value) {
  if (action === "buyer-quote") {
    const request = read("quotes", []).find((entry) => entry.id === value);
    if (!request?.offer) return;
    const { unit, quantity, days, notes } = request.offer;
    modal(
      "Offer for " + request.product,
      `<p class="muted">${esc(request.id)} · ${esc(request.destination)}</p><dl class="facts"><div><dt>${local("Quantity")}</dt><dd>${quantity} units</dd></div><div><dt>Unit price</dt><dd>${cash(unit)}</dd></div><div><dt>Offer total</dt><dd>${cash(unit * quantity)}</dd></div><div><dt>Lead time</dt><dd>${days} days</dd></div></dl>${notes ? `<p class="store-description">${esc(notes)}</p>` : ""}${
        request.decision
          ? badge(request.decision, "red")
          : `<form class="suite-form" data-form="buyer-quote">${note("Save your decision in this demo.")}<input type="hidden" name="id" value="${esc(value)}"><div class="pdp-shortcuts"><button class="solid" name="decision" value="Accepted">Accept offer</button><button class="quiet" name="decision" value="Declined">Decline offer</button></div></form>`
      }`,
    );
    return;
  }
  if (action === "quote" || action === "sample") {
    const target = byId.get(value);
    modal(
      action === "sample" ? "Request a sample" : "Request a quote",
      quoteForm(
        target,
        target ? storeFor(target).id : null,
        action === "sample",
      ),
    );
    return;
  }
  if (action === "message") {
    modal(
      "Contact supplier",
      `<form class="suite-form" data-form="message"><input name="supplier" type="hidden" value="${esc(value)}">${note("Your draft stays on this device.")}<label>Message<textarea name="message" required maxlength="500" rows="5"></textarea></label><button class="solid">Save message draft</button></form>`,
    );
    return;
  }
  if (action === "question") {
    modal(
      "Ask a question",
      `<form class="suite-form" data-form="question"><label>Your question<textarea name="text" required maxlength="300" rows="3"></textarea></label><button class="solid">Save question</button></form>`,
    );
    return;
  }
  if (action === "review") {
    modal(
      "Write a review",
      `<form class="suite-form" data-form="review"><label>Rating<select name="stars"><option value="5">5 stars</option><option value="4">4 stars</option><option value="3">3 stars</option><option value="2">2 stars</option><option value="1">1 star</option></select></label>${field("Title", "title", 'required maxlength="80"')}<label>Review<textarea name="copy" required maxlength="400" rows="3"></textarea></label><button class="solid">Save local review</button></form>`,
    );
    return;
  }
  if (action === "return") {
    modal(
      "Request a return",
      `<form class="suite-form" data-form="return"><input type="hidden" name="order" value="${esc(value)}"><label>Reason for return<select name="reason"><option>Item did not match description</option><option>Wrong size</option><option>Damaged in transit</option><option>Other</option></select></label><button class="solid">Save return request</button></form>`,
    );
    return;
  }
  if (action === "delivery") {
    modal(
      "Delivery location",
      `<form class="suite-form" data-form="delivery"><label>${local("City")}<select name="city">${deliveryCities.map((city) => `<option value="${city}" ${city === deliveryCity() ? "selected" : ""}>${local(city)}</option>`).join("")}</select></label><button class="solid">Update estimate</button></form>`,
    );
  }
}
document.addEventListener("click", (event) => {
  const control = event.target.closest("[data-do]");
  if (!control) return;
  const action = control.dataset.do,
    value = control.dataset.value;
  if (action === "gallery") {
    document
      .querySelectorAll(".pdp-thumb")
      .forEach((x) => x.setAttribute("aria-pressed", String(x === control)));
    $("main-photo").classList.toggle("photo-inset", value === "1");
  } else if (action === "zoom")
    modal(
      item.name,
      `<img class="zoom-image" src="${image(item)}" alt="${esc(item.name)}">`,
    );
  else if (action === "variant") {
    chosen = value;
    $("selected-variant").textContent = value;
    document
      .querySelectorAll(".variant")
      .forEach((x) => x.setAttribute("aria-pressed", String(x === control)));
  } else if (action === "buy-mode") {
    buyMode = value;
    amount = value === "bulk" ? 20 : 1;
    document
      .querySelectorAll(".choice-toggle button")
      .forEach((x) => x.setAttribute("aria-pressed", String(x === control)));
    $("buy-content").innerHTML = buyContent();
  } else if (action === "product-tab") {
    event.preventDefault();
    selectTab(
      value,
      control.tagName === "A" || !control.closest(".section-tabs"),
    );
  } else if (action === "store-tab") {
    document
      .querySelectorAll(".store-tabs button")
      .forEach((x) => x.setAttribute("aria-pressed", String(x === control)));
    $("store-content").innerHTML = storeSection(value);
  } else if (action === "save") {
    const existed = saved.delete(value);
    if (!existed) saved.add(value);
    write("saved", [...saved]);
    control.textContent = existed ? "Save to wishlist" : "Saved to wishlist";
    notify(existed ? "Removed from wishlist" : "Saved to wishlist");
  } else if (action === "compare-supplier") {
    if (!stores.some((store) => store.id === value)) return;
    if (!selectedSuppliers.delete(value)) selectedSuppliers.add(value);
    write("compared-suppliers", [...selectedSuppliers]);
    paint();
    document.querySelector(`[data-do="compare-supplier"][data-value="${value}"]`)?.focus({ preventScroll: true });
  } else if (action === "compare") {
    const removed = compared.delete(value);
    if (!removed && compared.size >= 4) {
      notify("You can compare up to four products.");
      return;
    }
    if (!removed) compared.add(value);
    write("compare", [...compared]);
    if (view === "compare") paint();
    else
      control.textContent = removed
        ? "Compare product"
        : "Remove from comparison";
    notify(removed ? "Removed from comparison" : "Added to comparison");
  } else if (action === "share") {
    (navigator.clipboard?.writeText(location.href) ?? Promise.reject())
      .then(() => notify("Product link copied"))
      .catch(() =>
        modal(
          "Product link",
          `<input aria-label="Product URL" readonly value="${esc(location.href)}">`,
        ),
      );
  } else if (action === "add-detail" || action === "buy-now") {
    updateAmount($("purchase-qty"));
    if (action === "buy-now")
      location.href = url("checkout", {
        id: item.id,
        buy: "now",
        qty: amount,
        variant: chosen,
      });
    else addCart();
  } else if (action === "cart-remove") {
    delete cart[value];
    write("cart", cart);
    paint();
  } else if (action === "track") {
    const found = read("orders", []).find((o) => o.id === value);
    if (found) {
      const steps = ["Order placed", "Processing", "Shipped", "Delivered"];
      const current = Math.max(
        0,
        steps.indexOf(read("seller-order-status", {})[value]),
      );
      modal(
        "Track " + value,
        `<ol class="timeline">${steps.map((step, i) => `<li>${i === current ? `<strong>${step}</strong><small>Current demo status</small>` : step}</li>`).join("")}</ol>`,
      );
    }
  } else if (sellerEvent(action, value, { modal, notify, paint })) return;
  else showForm(action, value);
});
document.addEventListener("input", (event) => {
  if (event.target.id === "department-search") {
    $("departments").innerHTML = departmentCards(event.target.value);
    $("directory-count").textContent =
      $("departments").querySelectorAll(".department-card").length +
      " departments";
  }
});
document.addEventListener("change", (event) => {
  const target = event.target;
  if (target.id === "purchase-qty") updateAmount(target);
  if (target.id === "review-filter") {
    reviewFilter = target.value;
    $("review-list").innerHTML = reviewList();
  }
  if (target.id === "bulk-filter") {
    $("bulk-grid").innerHTML = tiles(
      products.filter(
        (x) =>
          (view !== "global" || x.discount >= 20) &&
          (target.value === "all" || target.value === x.category),
      ),
      view !== "global",
    );
  }
  if (target.dataset.cartQty) {
    const id = target.dataset.cartQty;
    cart[id] = Math.max(1, Math.min(99, Math.trunc(Number(target.value)) || 1));
    write("cart", cart);
    paint();
  }
  if (target.id === "checkout-city") refreshCheckoutTotal();
});
function refreshCheckoutTotal() {
  const sub = Number($("checkout-total").dataset.subtotal),
    fee = shipping($("checkout-city").value),
    discount = couponValue(sub);
  $("checkout-shipping").textContent = cash(fee);
  $("checkout-discount").textContent = discount
    ? "−" + cash(discount)
    : cash(0);
  $("checkout-total").textContent = cash(sub + fee - discount);
  const form = main.querySelector('[data-form="checkout"]');
  recordCheckoutPreview(checkoutEntries(form));
}
document.addEventListener("submit", (event) => {
  const form = event.target,
    type = form.dataset.form;
  if (!type) return;
  event.preventDefault();
  const value = Object.fromEntries(new FormData(form, event.submitter));
  let status = "Saved locally.";
  if (type === "coupon") {
    const code = normalizePromoCode(value.code);
    const promo = promoFor(code);
    const sub = Number($("checkout-total").dataset.subtotal);
    coupon = promo && sub >= promo.minimum ? code : "";
    $("coupon-status").textContent = coupon
      ? coupon + " applied."
      : promo
        ? "This code requires a subtotal of " + cash(promo.minimum) + "."
        : "Code not found. Try NOOK10.";
    refreshCheckoutTotal();
    return;
  }
  if (type === "delivery") {
    write("delivery-city", value.city);
    sharedHeader.querySelector("[data-delivery-label]").textContent = local(value.city);
    $("ship-city").textContent = local(value.city);
    $("shipping-estimate").textContent = deliveryText(value.city);
  } else if (type === "quote") {
    write("quotes", [{ ...value, id: recordId("RFQ") }, ...read("quotes", [])]);
    status = "Request saved locally";
    if (view === "rfq") paint();
  } else if (type === "buyer-quote") {
    if (!["Accepted", "Declined"].includes(value.decision)) return;
    if (!updateQuote(value.id, { decision: value.decision }, (request) => request.offer && !request.decision)) return;
    paint();
    status = "Offer " + value.decision.toLowerCase();
  } else if (type === "message") {
    write("messages", [
      { ...value, id: recordId("MSG") },
      ...read("messages", []),
    ]);
    status = "Message draft saved";
  } else if (type === "question") {
    write("questions", [{ ...value, item: item.id }, ...read("questions", [])]);
    selectTab("questions");
  } else if (type === "review") {
    write("reviews", [
      {
        ...value,
        item: item.id,
        stars: Number(value.stars),
        name: "Local reviewer",
      },
      ...read("reviews", []),
    ]);
    selectTab("reviews");
  } else if (type === "profile") {
    write("profile", value);
    paint();
  } else if (type === "return") {
    const returns = read("returns", []);
    if (!read("orders", []).some((order) => order.id === value.order)) return;
    if (!returns.some((entry) => entry.order === value.order))
      write("returns", [value, ...returns]);
    status = "Return request saved";
    paint();
  } else if (type === "checkout") {
    const entries = checkoutEntries(form);
    if (!entries.length) return;
    const issue = checkoutStockIssue(entries);
    if (issue) {
      notify(issue);
      return;
    }
    const order = {
      id: recordId("NK"),
      items: entries,
      createdAt: new Date().toISOString(),
      city: value.city,
      payment: value.payment,
      total:
        subtotal(entries) +
        shipping(value.city) -
        couponValue(subtotal(entries)),
      coupon,
    };
    write("orders", [order, ...read("orders", [])]);
    const preview = read("checkout-preview", null);
    if (preview?.signature === JSON.stringify(entries)) write("checkout-preview", null);
    if (!form.dataset.direct) {
      cart = {};
      write("cart", cart);
    }
    location.href = url("orders");
    return;
  } else if (!sellerSubmit(type, value, { notify, paint })) return;
  if (dialog.open) dialog.close();
  notify(status);
});
paint();
