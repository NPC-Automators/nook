const icons = {
  search: '<circle cx="10.7" cy="10.7" r="6.7"/><path d="m16 16 4 4"/>',
  heart:
    '<path d="M20.8 8.5c0 4.4-8.8 9.3-8.8 9.3s-8.8-4.9-8.8-9.3a4.6 4.6 0 0 1 8.8-2 4.6 4.6 0 0 1 8.8 2Z"/>',
  bag: '<path d="M5 7h14l1 14H4L5 7Z"/><path d="M9 9V6a3 3 0 0 1 6 0v3"/>',
  arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  truck:
    '<path d="M2 6h12v11H2zm12 4h4l3 4v3h-7"/><circle cx="6" cy="18" r="2" fill="var(--paper)"/><circle cx="17.5" cy="18" r="2" fill="var(--paper)"/>',
  wallet:
    '<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18m-5 5h2"/>',
  return: '<path d="M4 10a8 8 0 1 1 1.6 8.2M4 5v5h5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
};
const icon = (name) =>
  `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[name]}</svg>`;
document.querySelectorAll("[data-icon]").forEach((element) => {
  element.innerHTML = icon(element.dataset.icon);
});

const categories = {
  furniture: "Furniture",
  lighting: "Lighting",
  textiles: "Textiles",
  tableware: "Tableware",
};
const products = [
  {
    id: "chair",
    name: "Moss Accent Chair",
    category: "furniture",
    price: 8490,
    position: "50% 48%",
    description:
      "An olive accent chair with a slim silhouette and angled wooden legs. A comfortable perch for a reading corner.",
  },
  {
    id: "lamp",
    name: "Studio Task Lamp",
    category: "lighting",
    price: 2490,
    position: "50% 30%",
    fresh: true,
    description:
      "A charcoal lamp with a directed shade for late-night reading or a quieter workspace.",
  },
  {
    id: "throw",
    name: "Sunday Knit Throw",
    category: "textiles",
    price: 1690,
    position: "50% 42%",
    description:
      "A textured knit layer for a sofa or the foot of a bed. Fold it away or let it soften the edge of a seat.",
  },
  {
    id: "mug",
    name: "Everyday Ceramic Mug",
    category: "tableware",
    price: 590,
    position: "50% 63%",
    fresh: true,
    description:
      "A softly rounded white mug sized for a slow coffee or an everyday cup of tea.",
  },
  {
    id: "stool",
    name: "Birch Side Stool",
    category: "furniture",
    price: 3290,
    position: "50% 35%",
    fresh: true,
    description:
      "A simple pale wood stool that works as a bedside perch or a compact side table.",
  },
  {
    id: "pendant",
    name: "Lune Pendant Light",
    category: "lighting",
    price: 3890,
    position: "50% 43%",
    description:
      "A clean white pendant with a gently rounded shade for a dining table or a quiet corner.",
  },
  {
    id: "bowl",
    name: "Tide Stoneware Bowl",
    category: "tableware",
    price: 790,
    position: "50% 55%",
    description:
      "Blue stoneware with a softly glazed surface, made for everyday breakfasts and laid-back dinners.",
  },
];
const byId = new Map(products.map((product) => [product.id, product]));
const price = (amount) => "৳" + new Intl.NumberFormat("en-BD").format(amount);
const id = (selector) => document.getElementById(selector);
const panel = id("panel");
const panelBody = id("panel-body");
const panelTitle = id("panel-title");

function read(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem("nook-" + key)) ?? fallback;
  } catch {
    return fallback;
  }
}
function write(key, value) {
  try {
    localStorage.setItem("nook-" + key, JSON.stringify(value));
  } catch {
    // In-memory shopping still works when browser storage is disabled.
  }
}
const savedValue = read("saved", []);
const bagValue = read("bag", {});
const saved = new Set(
  Array.isArray(savedValue) ? savedValue.filter((key) => byId.has(key)) : [],
);
const bag = new Map(
  Object.entries(bagValue).filter(
    ([key, qty]) =>
      byId.has(key) && Number.isInteger(qty) && qty > 0 && qty <= 99,
  ),
);

let filter = "all";
let sort = "featured";
let panelMode = "";
let detailId = "";
let searchTerm = "";
let toastTimer;
let previousFocus;

function productImage(product, extraClass = "") {
  return `<img ${extraClass ? `class="${extraClass}"` : ""} src="/images/${product.id}.webp" alt="${product.name}" style="object-position:${product.position}" loading="lazy">`;
}

function visibleProducts() {
  const items = products.filter(
    (product) =>
      filter === "all" ||
      (filter === "new" ? product.fresh : product.category === filter),
  );
  switch (sort) {
    case "price-low":
      return items.sort((a, b) => a.price - b.price);
    case "price-high":
      return items.sort((a, b) => b.price - a.price);
    case "newest":
      return items.sort(
        (a, b) => Number(Boolean(b.fresh)) - Number(Boolean(a.fresh)),
      );
    default:
      return items;
  }
}

const filters = { all: "All pieces", new: "New arrivals", ...categories };
id("collection-grid").innerHTML = Object.entries(categories)
  .map(
    ([key, title]) =>
      `<a class="collection-card" href="#shop" data-filter="${key}"><img src="/images/${key}.webp" alt="" loading="lazy"><span class="collection-name">${title}</span><span class="collection-arrow">${icon("arrow")}</span></a>`,
  )
  .join("");
id("product-filters").innerHTML = Object.entries(filters)
  .map(
    ([key, label]) =>
      `<button type="button" class="filter" data-filter="${key}">${label}</button>`,
  )
  .join("");

function updateSaveButtons() {
  document.querySelectorAll("[data-save]").forEach((button) => {
    const product = byId.get(button.dataset.save);
    const isSaved = saved.has(product.id);
    button.setAttribute("aria-pressed", String(isSaved));
    button.setAttribute(
      "aria-label",
      `${isSaved ? "Unsave" : "Save"} ${product.name}`,
    );
  });
}

function renderProducts() {
  const items = visibleProducts();
  id("result-count").textContent =
    `${items.length} ${items.length === 1 ? "piece" : "pieces"}`;
  id("product-filters")
    .querySelectorAll("button")
    .forEach((button) =>
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.filter === filter),
      ),
    );
  id("product-grid").innerHTML = items
    .map(
      (product) => `
    <article class="product-card">
      <div class="product-visual">
        <button type="button" class="product-photo" data-detail="${product.id}" aria-label="View ${product.name}">${productImage(product)}</button>
        <button type="button" class="icon-button save-button" data-save="${product.id}">${icon("heart")}</button>
        <button type="button" class="icon-button quick-add" data-add="${product.id}" aria-label="Add ${product.name} to bag">${icon("plus")}</button>
      </div>
      <div class="product-meta">
        <div><h3><button type="button" class="product-name" data-detail="${product.id}">${product.name}</button></h3><p class="product-category">${categories[product.category]}</p></div>
        <span class="price">${price(product.price)}</span>
      </div>
    </article>
  `,
    )
    .join("");
  updateSaveButtons();
}

function updateBag() {
  const count = [...bag.values()].reduce((total, qty) => total + qty, 0);
  id("bag-count").textContent = count;
  document
    .querySelector('[data-open="bag"]')
    .setAttribute(
      "aria-label",
      `Shopping bag, ${count} ${count === 1 ? "item" : "items"}`,
    );
  write("bag", Object.fromEntries(bag));
}

function announce(message) {
  const toast = id("toast");
  toast.textContent = message;
  toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("visible"), 2200);
}

function showPanel(mode, productId = "") {
  if (!panel.open) previousFocus = document.activeElement;
  panelMode = mode;
  detailId = productId;
  if (mode === "search") searchTerm = "";
  renderPanel();
  if (!panel.open) panel.showModal();
  document.body.style.overflow = "hidden";
  if (mode === "search") id("search-input").focus();
  else panel.querySelector(".panel-header button").focus();
}

function lineItem(product, content = "", action = "") {
  return `<div class="panel-row">${productImage(product)}<div><button type="button" data-detail="${product.id}">${product.name}</button><p>${price(product.price)}</p>${content}</div>${action}</div>`;
}

function renderSearch() {
  const q = searchTerm.trim().toLowerCase();
  const matches = products.filter((product) =>
    `${product.name} ${categories[product.category]}`.toLowerCase().includes(q),
  );
  id("search-results").innerHTML = matches.length
    ? matches.map((product) => lineItem(product)).join("")
    : '<p class="empty">No matches. Try a product or category name.</p>';
}

function renderPanel() {
  switch (panelMode) {
    case "search":
      panelTitle.textContent = "Search the shop";
      panelBody.innerHTML =
        '<label class="sr-only" for="search-input">Search products</label><input id="search-input" class="search-input" type="search" placeholder="Try “lamp” or “tableware”"><div id="search-results" aria-live="polite"></div>';
      id("search-input").value = searchTerm;
      id("search-input").addEventListener("input", (event) => {
        searchTerm = event.target.value;
        renderSearch();
      });
      renderSearch();
      break;
    case "saved":
      panelTitle.textContent = "Saved pieces";
      panelBody.innerHTML = saved.size
        ? [...saved]
            .map((key) =>
              lineItem(
                byId.get(key),
                "",
                `<button type="button" class="icon-button" data-save="${key}">${icon("close")}</button>`,
              ),
            )
            .join("")
        : '<p class="empty">Use the heart on a product to save it here.</p>';
      updateSaveButtons();
      break;
    case "bag": {
      panelTitle.textContent = "Your bag";
      if (!bag.size) {
        panelBody.innerHTML =
          '<p class="empty">Your bag is empty.</p><button type="button" class="button secondary" data-browse>Keep shopping</button>';
        break;
      }
      panelBody.innerHTML =
        [...bag]
          .map(([key, qty]) => {
            const product = byId.get(key);
            return lineItem(
              product,
              `<div class="quantity"><button type="button" data-minus="${key}" aria-label="Decrease ${product.name} quantity">−</button><span>${qty}</span><button type="button" data-add="${key}" aria-label="Increase ${product.name} quantity">+</button></div>`,
              `<span class="price">${price(product.price * qty)}</span>`,
            );
          })
          .join("") +
        `<div class="panel-total"><strong>Subtotal</strong><strong>${price([...bag].reduce((total, [key, qty]) => total + byId.get(key).price * qty, 0))}</strong></div><p class="preview-note">This is a preview. Checkout and payments are unavailable.</p>`;
      break;
    }
    case "detail": {
      const product = byId.get(detailId);
      panelTitle.textContent = product.name;
      panelBody.innerHTML = `${productImage(product, "detail-image")}<p class="eyebrow">${categories[product.category]}</p><p class="detail-description">${product.description}</p><strong class="price">${price(product.price)}</strong><br><button type="button" class="button primary" data-add="${product.id}">Add to bag ${icon("bag")}</button> <button type="button" class="icon-button" data-save="${product.id}">${icon("heart")}</button><p id="detail-bag-state" class="detail-description" aria-live="polite"></p>`;
      updateSaveButtons();
      break;
    }
    case "info":
      panelTitle.textContent = "Delivery & returns";
      panelBody.innerHTML =
        '<p>In this concept, delivery is available across Bangladesh and payment is collected on arrival.</p><p class="detail-description">Eligible items can be returned within seven days. This demo does not accept orders.</p>';
      break;
  }
}

function restorePanelFocus(selector) {
  (
    panelBody.querySelector(selector) ??
    panel.querySelector(".panel-header button")
  ).focus();
}

document.addEventListener("click", (event) => {
  const button = event.target.closest(
    "[data-open],[data-filter],[data-save],[data-add],[data-minus],[data-detail],[data-browse]",
  );
  if (!button) return;
  const data = button.dataset;
  if (data.open) showPanel(data.open);
  else if (data.detail) showPanel("detail", data.detail);
  else if (data.filter) {
    filter = data.filter;
    renderProducts();
  } else if (data.save) {
    const product = byId.get(data.save);
    const removing = saved.delete(product.id);
    if (!removing) saved.add(product.id);
    write("saved", [...saved]);
    updateSaveButtons();
    if (panelMode === "saved") {
      renderPanel();
      restorePanelFocus("[data-save]");
    }
    announce(removing ? "Removed from saved pieces" : "Saved to your pieces");
  } else if (data.add || data.minus) {
    const key = data.add ?? data.minus;
    const oldQty = bag.get(key) ?? 0;
    const qty = Math.min(99, oldQty + (data.add ? 1 : -1));
    if (qty > 0) bag.set(key, qty);
    else bag.delete(key);
    updateBag();
    const message =
      qty === oldQty
        ? "Maximum quantity reached"
        : data.add
          ? "Added to your bag"
          : "Bag updated";
    if (panelMode === "bag") {
      renderPanel();
      restorePanelFocus(`[data-${data.add ? "add" : "minus"}="${key}"]`);
    } else if (panelMode === "detail") {
      id("detail-bag-state").textContent = message;
    }
    announce(message);
  } else if ("browse" in data) {
    panel.close();
    window.location.hash = "shop";
  }
});

id("product-sort").addEventListener("change", (event) => {
  sort = event.target.value;
  renderProducts();
});
panel.addEventListener("click", (event) => {
  if (event.target === panel) panel.close();
});
panel.addEventListener("close", () => {
  panelMode = "";
  detailId = "";
  document.body.style.overflow = "";
  if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
});

renderProducts();
updateBag();
