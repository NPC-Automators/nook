import { productImage, products, bulkUnitPrice, esc, storeFor, cartItem, cartVariant, validCartKey, superDealBadge, bundleFor, bundleTag, activeBundle, isLowStock, qtyCap, cartProductTotal, effectiveUnitPrice, read, write, NOOK10_CAP, SALE_END, isSaleLive, maxDiscount } from "./suite-data.js";
import {
  searchState,
  urlState,
  searchFilters,
  applyFilters,
  findResults,
  pageLinks,
  ratingFor,
  salesFor,
  stockFor,
  available,
} from "./discovery.js";
import { departments, departmentMap } from "./taxonomy.js";
import { icons } from "./icons.js";
import { label as local, t, displayNumber, departmentLabel } from "./store-language.js";
import { storefrontHeader, bindStorefrontHeader } from "./storefront.js";

const categories = {
  all: ["All products", "squares-four"],
  deals: ["Today’s deals", "lightning"],
  women: ["Women’s fashion", "dress"],
  men: ["Men’s fashion", "t-shirt"],
  footwear: ["Footwear", "sneaker"],
  accessories: ["Accessories", "handbag"],
  beauty: ["Beauty", "sparkle"],
  tech: ["Tech", "devices"],
  home: ["Home & living", "house"],
};
const campaigns = [
  ["Sneaker deals", "Save on streetwear", "footwear", ["f9204"], "sport"],
  ["Shop electronics", "Everyday tech for less", "tech", ["s75"], "tech"],
  ["Make it a gift", "Watches, bags and more", "accessories", ["f17429", "f47359"], "gifts"],
  ["Home & kitchen", "Upgrade your everyday", "home", ["s68", "s52", "s46", "s18"], "home"],
  ["Fashion on sale", "Find your next favorite", "women", ["f20099", "f39716", "f28690", "f45856"], "fashion"],
];
const departmentGroups = [
  ["Plug in with electronics", "tech", [["Headphones", "s75"], ["Card readers", "s60"], ["Laptop sleeves", "f39524"], ["Shop all tech", "s75"]]],
  ["Refresh your home", "home", [["Furniture", "s68"], ["Kitchen", "s52"], ["Tableware", "s46"], ["Home décor", "s18"]]],
  ["Shop shoes and apparel", "footwear", [["Sneakers", "f9204"], ["Women", "f20099"], ["Men", "f53759"], ["Sports shoes", "f33822"]]],
  ["Accessories & beauty", "accessories", [["Handbags", "f47359"], ["Watches", "f17429"], ["Fragrance", "f43967"], ["Makeup", "f56019"]]],
];
const byId = new Map(products.map((product) => [product.id, product]));
const get = (id) => document.getElementById(id);
const price = (amount) => "৳" + displayNumber(amount);
/* Card labels (live AliExpress): "Top selling" = the 10 best-selling catalogue
   products by sold count; "Best price" = the cheapest product in its own
   department. Both are computed from catalogue data, not hardcoded. */
const topSellingIds = new Set(
  [...products]
    .sort((a, b) => salesFor(b) - salesFor(a))
    .slice(0, 10)
    .map((item) => item.id),
);
const bestPriceIds = new Set(
  Object.values(
    products.reduce((acc, item) => {
      if (!acc[item.category] || item.price < acc[item.category].price)
        acc[item.category] = item;
      return acc;
    }, {}),
  ).map((item) => item.id),
);
/* Unique threshold coupons from the catalogue, best saving first. Percent
   codes pay their percent at checkout — the baked flat `off` in the data is
   forced to 0 here (and in suite.js allCoupons) so the tile can't promise a
   flat amount checkout won't pay. F1-03: the product scope is carried on
   each code (product + productName) so tiles label it honestly. */
const couponCodes = [
  { code: "NOOK10", off: 0, percent: 10, min: 0, cap: NOOK10_CAP },
  ...[
    ...new Map(
      products
        .filter((item) => item.coupon?.code)
        .map((item) => [item.coupon.code, { ...item.coupon, off: item.coupon.percent ? 0 : item.coupon.off ?? 0, product: item.id, productName: item.name }]),
    ).values(),
  ].sort((a, b) => (b.off || 0) - (a.off || 0) || (b.percent || 0) - (a.percent || 0)),
].slice(0, 6);
/* F1-03: honest coupon scope label — a single-product code says which
   product it works on, never "on any order". */
const couponScopeLabel = (coupon) =>
  coupon.product
    ? `on ${coupon.productName}${coupon.min ? ` · over ${price(coupon.min)}` : ""}`
    : coupon.min
      ? `on orders over ${price(coupon.min)}`
      : coupon.cap
        ? `on any order · max ${price(coupon.cap)} off`
        : "on any order";
let choiceOnly = false;
let dealDept = "all";
function copyCode(code, button) {
  const done = () => {
    button.textContent = "Copied";
    announce(`Code ${code} copied`);
    setTimeout(() => { button.textContent = "Copy"; }, 2000);
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(code).then(done, () => {
      button.textContent = code;
      announce(`Code: ${code}`);
    });
  } else {
    button.textContent = code;
    announce(`Code: ${code}`);
  }
}
const visual = (name) =>
  `<span class="glyph" style="--icon:url('${icons[name]}')" aria-hidden="true"></span>`;
const photo = (item, extra = "") =>
  extra ? `<img src="/market-assets/products/${item.id}${extra}.webp" alt="" loading="lazy">`
        : productImage(item, "", 'loading="lazy"');
/* Stars that match the numeric rating (cards used to show a fixed ★★★★). */
const stars = (rating) => {
  const filled = Math.max(0, Math.min(5, Math.round(rating)));
  return "★".repeat(filled) + "☆".repeat(5 - filled);
};
document.querySelectorAll("[data-icon]").forEach((el) => {
  el.innerHTML = visual(el.dataset.icon);
});

const savedStorage = read("saved", []);
const saved = new Set(
  Array.isArray(savedStorage) ? savedStorage.filter((id) => byId.has(id)) : [],
);
/* PDP/cart parity with suite.js: one shopper may not hold more of a product
   than its max-per-shopper limit or its stock, counted across variants.
   qtyCap()/cartProductTotal() live in suite-data.js (shared with suite.js). */
const cart = new Map(
  Object.entries(read("cart", {}))
    .filter(
      ([id, quantity]) =>
        validCartKey(id) && Number.isInteger(quantity) && quantity > 0,
    )
    .map(([id, quantity]) => [id, Math.min(quantity, 99, qtyCap(cartItem(id)))])
    .filter(([, quantity]) => quantity > 0),
);
const panel = get("panel");
const body = get("panel-body");
const title = get("panel-title");
const compact = matchMedia("(max-width: 760px)");
let state = searchState(new URLSearchParams(location.search));
const header = get("market-header");
const searchOptions = new Set([...Object.keys(departmentMap), "deals"]);
storefrontHeader(header, { home: true, department: state.category });
bindStorefrontHeader(header);
const facets = get("search-facets");
const facetShell = get("facet-shell");
get("search").value = state.query;
get("deals-title").textContent = local("Today’s Deals");
get("offer-next").setAttribute("aria-label", local("Next offer"));
document.querySelector(".skip").textContent = local("Skip to products");
document.querySelector("#facet-shell > summary").textContent = local("Search filters");
document.querySelector(".sort > span").textContent = local("Sort by");
for (const option of get("sort").options) option.textContent = local(option.textContent);
facetShell.open = !compact.matches;
compact.addEventListener("change", (event) => {
  facetShell.open = !event.matches;
});
let mode = "";
let restoreFocus;
let toastTimer;
get("filters").innerHTML = [
  "all",
  "deals",
  "footwear",
  "accessories",
  "women",
  "men",
  "tech",
  "home",
  "beauty",
]
  .map(
    (key) =>
      `<button class="filter" type="button" data-category="${key}">${key === "all" ? local("All") : key === "deals" ? local("On sale") : departmentLabel(categories[key][0], departments.findIndex(([id]) => id === key))}</button>`,
  )
  .join("") +
  `<button class="filter filter-choice" type="button" id="choice-filter" aria-pressed="false">${local("Nook Choice")}</button>`;
const categoryUrl = (key) => "/?department=" + key + "#catalogue";
const dealCards = campaigns.map(([title, copy, category, ids, style]) => `
  <a class="deal-card campaign-${style}" href="${categoryUrl(category)}">
    <span class="deal-copy"><strong>${local(title)}</strong><small>${local(copy)}</small></span>
    <span class="campaign-products">${ids.map((key) => photo(byId.get(key), ids.length <= 2 ? "-deal" : "")).join("")}</span>
  </a>`).join("");
const dealGrid = get("deal-grid");
const dealMotion = get("deal-motion");
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
dealGrid.innerHTML = `<div class="deal-track"><div class="deal-group">${dealCards}</div></div>`;
const track = dealGrid.firstElementChild;
const originalGroup = track.firstElementChild;
const originalCards = [...originalGroup.children];
const duplicate = originalGroup.cloneNode(true);
duplicate.classList.add("deal-repeat");
duplicate.setAttribute("aria-hidden", "true");
for (const card of duplicate.children) card.tabIndex = -1;
const trailingGroup = duplicate.cloneNode(true);
trailingGroup.classList.add("deal-trailing");
track.append(duplicate, trailingGroup);
get("offer-next").addEventListener("click", () => {
  dealGrid.classList.add("manual-deals");
  dealGrid.classList.remove("is-paused");
  dealMotion.setAttribute("aria-pressed", "true");
  dealMotion.textContent = local("Resume rotation");
  const cardWidth = track.querySelector(".deal-card").getBoundingClientRect().width;
  const end = dealGrid.scrollWidth - dealGrid.clientWidth;
  if (end <= 2) {
    originalGroup.append(originalGroup.firstElementChild);
  } else if (dealGrid.scrollLeft >= end - 2) {
    dealGrid.scrollTo({ left: 0, behavior: "instant" });
  } else {
    dealGrid.scrollBy({ left: cardWidth + 8, behavior: reducedMotion.matches ? "instant" : "smooth" });
  }
});
get("department-tiles").innerHTML = departmentGroups.map(([title, category, pairs]) => `
  <article class="department-tile">
    <h2><a href="${categoryUrl(category)}">${local(title)}${visual("arrow-right")}</a></h2>
    <div>${pairs.map(([label, key]) => {
      const item = byId.get(key);
      const href = label === "Shop all tech"
        ? categoryUrl(category)
        : "/commerce.html?view=product&id=" + key;
      return `<a href="${href}"><span class="department-image">${photo(item)}</span><span>${local(label)}</span></a>`;
    }).join("")}</div>
    <a class="department-more" href="${categoryUrl(category)}">${local("Shop this department")}</a>
  </article>`).join("");
/* G6 — hero coupon code tiles (threshold codes from the catalogue + NOOK10). */
get("coupon-tiles").innerHTML = couponCodes
  .map(
    (coupon) => `
  <article class="coupon-tile">
    <div><strong>${coupon.off ? price(coupon.off) + " OFF" : coupon.percent + "% OFF"}</strong><small>${couponScopeLabel(coupon)}</small><code>${esc(coupon.code)}</code></div>
    <button type="button" class="coupon-copy" data-copy="${esc(coupon.code)}">Copy</button>
  </article>`,
  )
  .join("");
/* Footer trending searches — top terms from the catalogue (names + brands). */
get("trending-chips").innerHTML = [
  "headphones",
  "sneakers",
  "watches",
  "handbags",
  "perfume",
  "laptop sleeve",
  "lipstick",
  "home décor",
].map((term) => `<a href="/?q=${encodeURIComponent(term)}#catalogue">${esc(term)}</a>`).join("");
/* G7 — Recently viewed strip, from the history suite.js already records
   (localStorage nook-market-recent, last 12 product views). */
function stripCard(item, action) {
  const save = item.original > item.price ? item.original - item.price : 0;
  const stock = stockFor(item);
  /* F2-05: on a bundle item the bundle unit is the headline price (retail
     struck through) — the rail sells the bundle, not the retail price. */
  const bundle = activeBundle(item);
  const headline = bundle ? bundle.unit : item.price;
  return `<article class="strip-card">
    <a class="strip-photo" href="/commerce.html?view=product&id=${item.id}">${photo(item)}</a>
    <h3><a href="/commerce.html?view=product&id=${item.id}">${esc(item.name)}</a></h3>
    <p class="strip-badges">${item.discount ? `<span class="offer">−${item.discount}%</span>` : ""}${item.discount >= 25 ? `<span class="superdeals-badge">SuperDeals</span>` : superDealBadge(item)}${item.choice ? `<span class="choice-badge">Choice</span>` : ""}</p>
    <p class="strip-price"><span class="money sale">${price(headline)}</span>${bundle ? `<s>${price(item.price)}</s>` : save ? `<s>${price(item.original)}</s>` : ""}</p>
    ${save ? `<p class="save-line">Save ${price(save)}</p>` : ""}
    ${item.bundle ? `<p class="bundle-tag">Bundle: buy ${item.bundle.qty} for ${price(item.bundle.unit)} each</p>` : bundleTag(item)}
    ${item.seller && typeof item.rating !== "number" ? "" : `<p class="strip-rating"><span aria-hidden="true">${stars(ratingFor(item))}</span> ${ratingFor(item).toFixed(1)}</p>`}
    ${stock === 0 ? `<p class="urgency-line">Out of stock</p>` : isLowStock(stock) ? `<p class="urgency-line">${visual("lightning")} Only ${stock} left</p>` : ""}
    ${action === "buy-again"
      ? `<button type="button" class="solid strip-buy" data-add="${item.id}">Buy again</button>`
      : ""}
  </article>`;
}
function renderHomeStrips() {
  const recent = read("recent", [])
    .map((id) => byId.get(id))
    .filter(Boolean)
    .slice(0, 10);
  const recentSection = get("recently-viewed");
  recentSection.hidden = !recent.length;
  if (recent.length)
    get("recently-viewed-row").innerHTML = recent
      .map((item) => stripCard(item))
      .join("");
  /* G8 — Buy Again row from mock order history (localStorage
     nook-market-orders, written by the demo checkout). F3-13: only
     non-cancelled orders, and only items still available. */
  const bought = [];
  const statuses = read("seller-order-status", {});
  for (const order of read("orders", [])) {
    if ((statuses[order.id] ?? "Order placed") === "Cancelled") continue;
    for (const [key] of order.items ?? []) {
      const item = cartItem(key);
      if (item && available(item) && !bought.some((x) => x.id === item.id)) bought.push(item);
    }
  }
  const buySection = get("buy-again");
  buySection.hidden = !bought.length;
  if (bought.length)
    get("buy-again-row").innerHTML = bought
      .slice(0, 10)
      .map((item) => stripCard(item, "buy-again"))
      .join("");
}
/* G4 — SuperDeals view (department=deals, discount ≥ 25%). Live AliExpress
   has NO countdown timer here, so none is built: black SuperDeals header,
   coupon carousel with Copy, Today's deals carousel, category pills,
   Recommended grid (the catalogue grid below), static sale-end line. */
function dealPills() {
  const depts = [...new Set(products.filter((item) => item.discount >= 25).map((item) => item.category))];
  return ["all", ...depts]
    .map((key) => {
      const name =
        key === "all"
          ? "Recommended"
          : departmentLabel(departmentMap[key]?.name ?? key, departments.findIndex(([id]) => id === key));
      return `<button type="button" class="deal-pill" data-deal-dept="${key}" aria-pressed="${dealDept === key}">${esc(name)}</button>`;
    })
    .join("");
}
function renderDealsView() {
  const view = get("deals-view");
  const isDeals = state.category === "deals";
  view.hidden = !isDeals;
  if (!isDeals) return;
  const deals = products.filter((item) => item.discount >= 25 && stockFor(item) > 0);
  const shown = dealDept === "all" ? deals : deals.filter((item) => item.category === dealDept);
  const bundles = products.filter((item) => item.bundle || bundleFor(item));
  view.innerHTML = `
    <header class="superdeals-head">
      <h2 id="deals-view-title">SuperDeals <span>— Black Friday — Up to ${maxDiscount()}% off</span></h2>
      ${isSaleLive() ? `<p>Sale Ends: ${SALE_END.label}</p>` : ""}
    </header>
    <div class="coupon-carousel" aria-label="Deal coupons">
      ${couponCodes.map((coupon) => `<span class="coupon-chip"><code>${esc(coupon.code)}</code> ${coupon.off ? price(coupon.off) + " OFF" : coupon.percent + "% OFF"}${coupon.product ? ` · on ${esc(coupon.productName)}` : coupon.min ? ` · over ${price(coupon.min)}` : coupon.cap ? ` · max ${price(coupon.cap)} off` : ""} <button type="button" data-copy="${esc(coupon.code)}">Copy</button></span>`).join("")}
    </div>
    <div class="deal-pills" role="group" aria-label="Deal categories">${dealPills()}</div>
    <h3 class="deals-subhead">Today's deals</h3>
    <div class="deals-carousel">${shown.map((item) => stripCard(item)).join("") || `<p class="empty">No deals in this category right now.</p>`}</div>
    ${bundles.length ? `<h3 class="deals-subhead">Bundle deals</h3><div class="deals-carousel">${bundles.map((item) => stripCard(item)).join("")}</div>` : ""}`;
}
let rotationPaused = false;
dealMotion.addEventListener("click", () => {
  if (dealGrid.classList.contains("manual-deals")) {
    dealGrid.classList.remove("manual-deals");
    dealGrid.scrollLeft = 0;
    originalGroup.append(...originalCards);
    rotationPaused = false;
  } else {
    rotationPaused = !rotationPaused;
  }
  dealGrid.classList.toggle("is-paused", rotationPaused);
  dealMotion.setAttribute("aria-pressed", String(rotationPaused));
  dealMotion.textContent = local(rotationPaused ? "Resume rotation" : "Pause rotation");
});

function updateMotionPreference() {
  dealMotion.hidden = reducedMotion.matches;
}
dealMotion.textContent = local("Pause rotation");
updateMotionPreference();
reducedMotion.addEventListener("change", updateMotionPreference);

function markSaved() {
  document.querySelectorAll("[data-save]").forEach((button) => {
    const item = byId.get(button.dataset.save);
    const active = saved.has(item.id);
    button.setAttribute("aria-pressed", String(active));
    button.setAttribute(
      "aria-label",
      (active ? "Remove from saved: " : "Save ") + item.name,
    );
  });
}
function render() {
  let source = choiceOnly ? products.filter((item) => item.choice) : products;
  /* F2-02: the deals scope lives in discovery.js findResults() (not my
     file), so the Recommended grid is filtered here at the render call
     site, mirroring the Today's-deals carousel filter — sold-out items
     are never advertised as deals. */
  if (state.category === "deals") source = source.filter((item) => stockFor(item) > 0);
  if (state.category === "deals" && dealDept !== "all")
    source = source.filter((item) => item.category === dealDept);
  const {
    rows: matches,
    total,
    start,
    pages,
  } = findResults(source, state, storeFor);
  const { query, category, sub } = state;
  get("search").value = query;
  get("sort").value = state.order;
  const isBrowse = Boolean(query || category !== "all" || state.order !== "featured" ||
    state.page > 1 || state.min !== "" || state.max !== "" || state.brand || state.seller ||
    state.rating || state.deal || state.stock || state.bulk || choiceOnly);
  get("deals").hidden = isBrowse;
  get("department-tiles").hidden = isBrowse;
  get("hero-coupons").hidden = isBrowse;
  renderDealsView();
  if (isBrowse) {
    get("recently-viewed").hidden = true;
    get("buy-again").hidden = true;
  } else {
    renderHomeStrips();
  }
  document.querySelector(".trending-searches").hidden = isBrowse;
  const choiceFilter = get("choice-filter");
  if (choiceFilter) choiceFilter.setAttribute("aria-pressed", String(choiceOnly));
  get("search-department").value = searchOptions.has(category) ? category : "all";
  document.body.classList.toggle("search-view", isBrowse);
  facets.innerHTML = searchFilters(state);
  get("purchase-modes").hidden = !isBrowse;
  get("purchase-modes").innerHTML = [
    ["Retail results", false],
    ["Wholesale results", true],
  ].map(([label, bulk]) => `<a data-result-mode href="${urlState({ ...state, bulk, page: 1 })}" aria-current="${state.bulk === bulk ? "page" : "false"}">${local(label)}</a>`).join("");
  get("catalogue-title").textContent = query
    ? t(`Results for “${query}”`, `“${query}” এর ফলাফল`)
    : category === "deals"
      ? local("Recommended")
      : category === "all"
      ? local("Discover products")
      : sub || departmentLabel(categories[category]?.[0] ?? departmentMap[category].name, departments.findIndex(([id]) => id === category));
  get("result-count").textContent =
    total === 1
      ? t("1 result", "১টি ফলাফল")
      : total
        ? t(`${start + 1}–${start + matches.length} of ${total} results`, `${displayNumber(total)}টি ফলাফলের মধ্যে ${displayNumber(start + 1)}–${displayNumber(start + matches.length)}`)
        : t("0 results", "কোনো ফলাফল নেই");
  get("result-pages").innerHTML = pageLinks(state, pages);
  document
    .querySelectorAll(".filter[data-category]")
    .forEach((button) =>
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.category === category),
      ),
    );
  /* G5 — Choice strip above the grid, opening the commitment dialog. */
  const choiceStrip = get("choice-strip");
  const hasChoice = matches.some((item) => item.choice);
  choiceStrip.hidden = !hasChoice;
  get("product-grid").innerHTML = matches.length
    ? matches
        .map(
          (item) => {
      /* G2: "save ৳X" (old − current) + explicit discount % badge. Card
         labels: "Top selling" / "Best price", coins-off note, savings note,
         flame "Only X left" urgency on low-stock deal cards. */
      const save = item.discount && item.original > item.price ? item.original - item.price : 0;
      const stock = stockFor(item);
      /* F2-09: the shared low-stock rule (stock ≤ 5, regardless of
         discount) — same as stripCard. F2-02: sold-out cards say so. */
      const lowStock = isLowStock(stock);
      return `
    <article class="product-card">
      <div class="product-visual">
        <button class="product-photo" type="button" data-product="${item.id}" aria-label="View ${esc(item.name)}">${photo(item)}</button>
        <span class="card-badges">${item.discount ? `<span class="offer">−${item.discount}%</span>` : ""}${item.choice ? `<span class="choice-badge">Choice</span>` : ""}${item.discount >= 25 ? `<span class="superdeals-badge">SuperDeals</span>` : superDealBadge(item)}${topSellingIds.has(item.id) ? `<span class="card-label">Top selling</span>` : ""}${bestPriceIds.has(item.id) ? `<span class="card-label">Best price</span>` : ""}</span>
        <button class="icon-button save" type="button" data-save="${item.id}">${visual("heart")}</button>
      </div>
      <div class="product-info"><p class="product-category">${esc(departmentLabel(categories[item.category]?.[0] || departmentMap[item.category]?.name || "Other", departments.findIndex(([id]) => id === item.category)))}</p>
        <h3><button class="product-title" type="button" data-product="${item.id}">${esc(item.name)}</button></h3>
        <p class="listing-rating">${item.seller && typeof item.rating !== "number" ? local("New listing") : `<span aria-hidden="true">${stars(ratingFor(item))}</span> ${ratingFor(item).toFixed(1)} · ${local("Sample rating")}`}</p>
        <div class="product-bottom"><span class="money${item.discount ? " sale" : ""}">${price(state.bulk ? bulkUnitPrice(item, 20) : item.price)}</span>${state.bulk ? `<span class="product-bulk-label">${t("/ unit · MOQ 20", "/ পণ্য · ন্যূনতম ২০টি")}</span>` : item.discount ? `<s class="old-price">${price(item.original)}</s>` : ""}</div>
        ${!state.bulk && save ? `<p class="save-line">Save ${price(save)}${item.coupon ? ` · ${item.coupon.percent ? item.coupon.percent + "% off" : "Save " + price(item.coupon.off)} with ${esc(item.coupon.code)}` : ""}</p>` : ""}
        ${item.choice ? `<p class="coins-note">Pay with coins at checkout</p>` : ""}
        ${item.freeShipping ? `<p class="ship-note">Free shipping</p>` : ""}
        ${stock === 0 ? `<p class="urgency-line">Out of stock</p>` : lowStock ? `<p class="urgency-line">${visual("lightning")} Only ${stock} left</p>` : ""}
        <p class="listing-seller">${t("Sold by", "বিক্রেতা")} ${esc(storeFor(item).name)}</p>
        <button class="result-action${state.bulk ? " result-bulk" : available(item) ? " result-cart" : ""}" type="button" ${state.bulk
          ? `data-product="${item.id}">${local("See wholesale pricing")}`
          : available(item) ? `data-add="${item.id}" aria-label="Add ${esc(item.name)} to cart">${visual("shopping-cart-simple")}`
          : `data-product="${item.id}">${local("Check availability")}`}</button>
      </div>
    </article>`;
          },
        )
        .join("")
    : `<p class="empty">${local("No products match. Try another search or choose a different category.")} <button type="button" class="text-button" data-clear-filters>${local("Clear filters")}</button></p>`;
  markSaved();
}

function countCart() {
  const count = [...cart.values()].reduce(
    (total, quantity) => total + quantity,
    0,
  );
  get("cart-count").textContent = displayNumber(count);
  get("cart-button").setAttribute(
    "aria-label",
    t(`Cart, ${count} item${count === 1 ? "" : "s"}`, `কার্ট, ${displayNumber(count)}টি পণ্য`),
  );
}
function announce(message) {
  get("toast").textContent = message;
  get("toast").classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => get("toast").classList.remove("visible"), 2000);
}
function row(item, extra = "", aside = "", unitPrice = null) {
  return `<div class="line-item">${photo(item)}<div><button type="button" class="product-title" data-product="${item.id}">${esc(item.name)}</button><p class="panel-note">${price(unitPrice ?? item.price)}</p>${extra}</div>${aside}</div>`;
}
function renderCart() {
  if (!cart.size) {
    body.innerHTML = `<p>${local("Your cart is empty.")}</p>`;
    return;
  }
  body.innerHTML =
    [...cart]
      .map(([key, quantity]) => {
        const item = cartItem(key);
        /* F3-08: unavailable rows are marked, like the commerce cart —
           their ৳0 contribution to the subtotal is explained, not silent. */
        const avail = available(item);
        return row(
          item,
          `<small>${cartVariant(key)}</small>${avail ? "" : `<small> · Unavailable — not included in the subtotal</small>`}<div class="quantity"><button type="button" data-minus="${key}" aria-label="Decrease ${esc(item.name)} quantity">−</button><span>${quantity}</span><button type="button" data-add="${key}" aria-label="Increase ${esc(item.name)} quantity">+</button></div>`,
          `<span class="money">${price(avail ? effectiveUnitPrice(item, quantity) * quantity : 0)}</span>`,
          effectiveUnitPrice(item, quantity),
        );
      })
      .join("") +
    `<div class="panel-total"><span>${local("Subtotal")}</span><span>${price([...cart].reduce((total, [key, quantity]) => total + (available(cartItem(key)) ? effectiveUnitPrice(cartItem(key), quantity) * quantity : 0), 0))}</span></div>${[...cart].some(([key]) => !available(cartItem(key))) ? `<p class="panel-note">${t("Unavailable items are not included in the subtotal.", "অনুপলব্ধ পণ্য উপমোটে অন্তর্ভুক্ত নয়।")}</p>` : ""}<p class="panel-note">${t("Checkout uses demo payments.", "চেকআউটে নমুনা পেমেন্ট ব্যবহার করা হয়।")}</p><a class="solid" href="/commerce.html?view=cart">${esc(local("View cart & checkout"))}</a>`;
}
function renderSaved() {
  body.innerHTML = saved.size
    ? [...saved]
        .map((key) =>
          row(
            byId.get(key),
            "",
            `<button type="button" class="icon-button" data-save="${key}">${visual("x")}</button>`,
          ),
        )
        .join("")
    : "<p>No saved products yet.</p>";
  markSaved();
}
function show(which) {
  if (!panel.open) restoreFocus = document.activeElement;
  mode = which;
  if (which === "cart") {
    title.textContent = local("Your cart");
    renderCart();
  } else if (which === "orders") {
    title.textContent = "Orders & returns";
    body.innerHTML =
      '<p>Track your demo orders, delivery updates and returns.</p><a class="solid" href="/commerce.html?view=orders">View orders</a>';
  } else if (which === "account") {
    title.textContent = "Your account";
    body.innerHTML = `<p class="panel-note">Use this preview to save products on this device.</p><div class="detail-actions"><button type="button" class="solid" data-panel="saved">${visual("heart")} Saved products</button><a class="solid" href="/commerce.html?view=account">Account center</a></div>`;
  } else if (which === "saved") {
    title.textContent = "Saved products";
    renderSaved();
  }
  if (!panel.open) panel.showModal();
  document.body.style.overflow = "hidden";
  panel.querySelector(".panel-head button").focus();
}
function keepFocus(selector) {
  (
    body.querySelector(selector) ?? panel.querySelector(".panel-head button")
  ).focus();
}
document.addEventListener("click", (event) => {
  const control = event.target.closest(
    "[data-panel],[data-product],[data-category],[data-save],[data-add],[data-minus]",
  );
  if (!control) return;
  const d = control.dataset;
  if (d.panel) show(d.panel);
  else if (d.product)
    location.href = `/commerce.html?view=product&id=${encodeURIComponent(d.product)}${state.bulk && control.closest(".product-card") ? "&mode=bulk" : ""}`;
  else if (d.category) {
    /* Switching category resets the stale filters from the previous one. */
    state = { ...state, category: d.category, sub: "", query: "", page: 1, brand: "", seller: "", rating: 0, min: "", max: "", deal: false, stock: false, attrs: {} };
    commitResults(!control.classList.contains("filter"));

  } else if (d.save) {
    const removed = saved.delete(d.save);
    if (!removed) saved.add(d.save);
    write("saved", [...saved]);
    markSaved();
    if (mode === "saved") {
      renderSaved();
      keepFocus("[data-save]");
    }
    announce(removed ? "Product removed from saved items" : "Product saved");
  } else {
    const key = d.add ?? d.minus;
    const item = cartItem(key);
    if (d.add && (!item || !available(item))) {
      announce("This product is unavailable.");
      return;
    }
    const previous = cart.get(key) ?? 0;
    let quantity = previous + (d.add ? 1 : -1);
    if (d.add) {
      /* Enforce the same per-shopper / stock cap suite.js enforces on the
         PDP: total held of one product, across variants, may not exceed
         min(maxPerShopper, stock). */
      const headroom = qtyCap(item) - cartProductTotal(item, cart);
      quantity = Math.min(quantity, previous + Math.max(0, headroom));
    }
    quantity = Math.max(0, Math.min(99, quantity));
    if (quantity > 0) cart.set(key, quantity);
    else cart.delete(key);
    write("cart", Object.fromEntries(cart));
    countCart();
    if (mode === "cart") {
      renderCart();
      keepFocus(`[data-${d.add ? "add" : "minus"}="${key}"]`);
    }
    const message =
      previous === quantity
        ? "Maximum quantity reached"
        : d.add
          ? "Added to your cart"
          : "Cart updated";
    announce(message);
  }
});
function commitResults(scroll = false) {
  render();
  history.pushState(null, "", urlState(state));
  if (scroll) window.scrollTo({ top: 0, behavior: "instant" });
}
get("search-form").addEventListener("submit", (event) => {
  event.preventDefault();
  state = {
    ...searchState(new URLSearchParams()),
    query: get("search").value.trim().slice(0, 140),
    category: get("search-department").value,
  };
  commitResults(true);
});
get("sort").addEventListener("change", (event) => {
  state = { ...state, order: event.target.value, page: 1 };
  commitResults();
});
facets.addEventListener("submit", (event) => {
  event.preventDefault();
  state = applyFilters(state, facets);
  commitResults();
});
document.addEventListener("click", (event) => {
  const pageLink = event.target.closest("[data-result-page]");
  if (pageLink && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
    event.preventDefault();
    state.page = Number(pageLink.dataset.resultPage);
    commitResults(true);
  }
  if (event.target.closest("[data-search-clear]") || event.target.closest("[data-clear-filters]")) {
    /* A clear clears — the old version kept category/sub/brand/etc., so
       "Clear" could show the same empty grid it was supposed to escape. */
    state = { ...searchState(new URLSearchParams()), query: state.query, bulk: state.bulk };
    commitResults();
  }
});
window.addEventListener("popstate", () => {
  state = searchState(new URLSearchParams(location.search));
  render();
});
panel.addEventListener("click", (event) => {
  if (event.target === panel) panel.close();
});
panel.addEventListener("close", () => {
  mode = "";
  document.body.style.overflow = "";
  if (restoreFocus?.isConnected) restoreFocus.focus({ preventScroll: true });
});
/* G5 Choice filter + strip dialog; G4 deal pills; G6 copy buttons. */
get("choice-filter").addEventListener("click", () => {
  choiceOnly = !choiceOnly;
  state.page = 1;
  render();
});
get("choice-strip").addEventListener("click", () => {
  get("choice-dialog").showModal();
});
document.addEventListener("click", (event) => {
  const copy = event.target.closest("[data-copy]");
  if (copy) {
    copyCode(copy.dataset.copy, copy);
    return;
  }
  const pill = event.target.closest("[data-deal-dept]");
  if (pill) {
    dealDept = pill.dataset.dealDept;
    state.page = 1;
    render();
  }
});
/* G12 — Back-to-top + Feedback (stored locally, new key
   nook-market-feedback; nothing is sent anywhere). */
const backToTop = get("back-to-top");
addEventListener("scroll", () => {
  backToTop.hidden = scrollY < 400;
}, { passive: true });
backToTop.addEventListener("click", () => scrollTo({ top: 0, behavior: "smooth" }));
get("rail-feedback").addEventListener("click", () => {
  get("feedback-dialog").showModal();
});
get("feedback-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const message = new FormData(event.target).get("message").trim();
  if (!message) return;
  write("feedback", [...read("feedback", []), { message, at: new Date().toISOString() }]);
  event.target.reset();
  get("feedback-dialog").close();
  announce("Thanks — your feedback was saved on this device.");
});
render();
countCart();
