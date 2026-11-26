import { productImage, products, bulkUnitPrice, esc, storeFor, cartItem, cartVariant, validCartKey } from "./suite-data.js";
import {
  searchState,
  urlState,
  searchFilters,
  applyFilters,
  findResults,
  pageLinks,
  ratingFor,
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
const visual = (name) =>
  `<span class="glyph" style="--icon:url('${icons[name]}')" aria-hidden="true"></span>`;
const photo = (item, extra = "") =>
  extra ? `<img src="/market-assets/products/${item.id}${extra}.webp" alt="">`
        : productImage(item, "", 'loading="lazy"');
document.querySelectorAll("[data-icon]").forEach((el) => {
  el.innerHTML = visual(el.dataset.icon);
});

function read(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem("nook-market-" + key)) ?? fallback;
  } catch {
    return fallback;
  }
}
function write(key, value) {
  try {
    localStorage.setItem("nook-market-" + key, JSON.stringify(value));
  } catch {
    /* The current session still works if storage is unavailable. */
  }
}
const savedStorage = read("saved", []);
const saved = new Set(
  Array.isArray(savedStorage) ? savedStorage.filter((id) => byId.has(id)) : [],
);
const cart = new Map(
  Object.entries(read("cart", {})).filter(
    ([id, quantity]) =>
      validCartKey(id) &&
      Number.isInteger(quantity) &&
      quantity > 0 &&
      quantity <= 99,
  ),
);
const panel = get("panel");
const body = get("panel-body");
const title = get("panel-title");
const compact = matchMedia("(max-width: 760px)");
let state = searchState(new URLSearchParams(location.search));
const header = get("market-header");
const searchOptions = new Set(Object.keys(departmentMap));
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
  .join("");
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
  const {
    rows: matches,
    total,
    start,
    pages,
  } = findResults(products, state, storeFor);
  const { query, category, sub } = state;
  get("search").value = query;
  get("sort").value = state.order;
  const isBrowse = Boolean(query || category !== "all" || state.order !== "featured" ||
    state.page > 1 || state.min !== "" || state.max !== "" || state.brand || state.seller ||
    state.rating || state.deal || state.stock || state.bulk);
  get("deals").hidden = isBrowse;
  get("department-tiles").hidden = isBrowse;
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
    .querySelectorAll(".filter")
    .forEach((button) =>
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.category === category),
      ),
    );
  get("product-grid").innerHTML = matches.length
    ? matches
        .map(
          (item) => `
    <article class="product-card">
      <div class="product-visual">
        <button class="product-photo" type="button" data-product="${item.id}" aria-label="View ${esc(item.name)}">${photo(item)}</button>
        ${item.discount ? `<span class="offer">−${item.discount}%</span>` : ""}
        <button class="icon-button save" type="button" data-save="${item.id}">${visual("heart")}</button>
      </div>
      <div class="product-info"><p class="product-category">${esc(departmentLabel(categories[item.category]?.[0] || departmentMap[item.category]?.name || "Other", departments.findIndex(([id]) => id === item.category)))}</p>
        <h3><button class="product-title" type="button" data-product="${item.id}">${esc(item.name)}</button></h3>
        <p class="listing-rating">${item.seller ? local("New listing") : `<span aria-hidden="true">★★★★</span> ${ratingFor(item).toFixed(1)} · ${local("Sample rating")}`}</p>
        <div class="product-bottom"><span class="money">${price(state.bulk ? bulkUnitPrice(item, 20) : item.price)}</span>${state.bulk ? `<span class="product-bulk-label">${t("/ unit · MOQ 20", "/ পণ্য · ন্যূনতম ২০টি")}</span>` : item.discount ? `<s class="old-price">${price(item.original)}</s>` : ""}</div>
        <p class="listing-seller">${t("Sold by", "বিক্রেতা")} ${esc(storeFor(item).name)}</p>
        <button class="result-action" type="button" ${state.bulk
          ? `data-product="${item.id}">${local("See wholesale pricing")}`
          : available(item) ? `data-add="${item.id}" aria-label="Add ${esc(item.name)} to cart">${local("Add to cart")}`
          : `data-product="${item.id}">${local("Check availability")}`}</button>
      </div>
    </article>`,
        )
        .join("")
    : `<p class="empty">${local("No products match. Try another search or choose a different category.")}</p>`;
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
function row(item, extra = "", aside = "") {
  return `<div class="line-item">${photo(item)}<div><button type="button" class="product-title" data-product="${item.id}">${esc(item.name)}</button><p class="panel-note">${price(item.price)}</p>${extra}</div>${aside}</div>`;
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
        return row(
          item,
          `<small>${cartVariant(key)}</small><div class="quantity"><button type="button" data-minus="${key}" aria-label="Decrease ${esc(item.name)} quantity">−</button><span>${quantity}</span><button type="button" data-add="${key}" aria-label="Increase ${esc(item.name)} quantity">+</button></div>`,
          `<span class="money">${price(item.price * quantity)}</span>`,
        );
      })
      .join("") +
    `<div class="panel-total"><span>${local("Subtotal")}</span><span>${price([...cart].reduce((total, [key, quantity]) => total + cartItem(key).price * quantity, 0))}</span></div><p class="panel-note">${t("Checkout uses demo payments.", "চেকআউটে নমুনা পেমেন্ট ব্যবহার করা হয়।")}</p><a class="solid" href="/commerce.html?view=cart">${esc(local("View cart & checkout"))}</a>`;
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
    state = { ...state, category: d.category, sub: "", query: "", page: 1 };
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
    if (d.add && !available(cartItem(key))) {
      announce("This product is unavailable.");
      return;
    }
    const previous = cart.get(key) ?? 0;
    const quantity = Math.min(99, previous + (d.add ? 1 : -1));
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
  if (event.target.closest("[data-search-clear]")) {
    state = { ...searchState(new URLSearchParams()), query: state.query, category: state.category, sub: state.sub, bulk: state.bulk };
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
render();
countCart();
