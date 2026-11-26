import { products as catalogProducts } from "./catalog.js";
import { departmentLabel, displayNumber } from "./store-language.js";
import { departments, departmentMap } from "./taxonomy.js";

const baseStores = [
  {
    id: "urban",
    name: "Urban Thread Co.",
    city: "Dhaka, Bangladesh",
    focus: "Fashion & footwear",
    categories: ["women", "men", "footwear"],
    since: "2018",
    reply: "Within 6 hours",
    initial: "UT",
  },
  {
    id: "forma",
    name: "Forma Supply",
    city: "Chattogram, Bangladesh",
    focus: "Accessories & beauty",
    categories: ["accessories", "beauty"],
    since: "2020",
    reply: "Within 12 hours",
    initial: "FS",
  },
  {
    id: "common",
    name: "Common Goods Studio",
    city: "Dhaka, Bangladesh",
    focus: "Tech & home",
    categories: ["tech", "home"],
    since: "2019",
    reply: "Within 8 hours",
    initial: "CG",
  },
];
export const sellerStoreId = "urban";
const storefront = read("seller-online-store", [])[0];
export const stores = baseStores.map((store) =>
  store.id === sellerStoreId && storefront
    ? {
        ...store,
        name: storefront.f0 || store.name,
        headline: storefront.f1,
        description: storefront.f2,
      }
    : store,
);
export const storeFor = (item) =>
  stores.find((store) => store.id === item.seller || (!item.seller && store.categories.includes(item.category))) ?? stores[0];

export function merchantListings() {
  return read("seller-products", []).map((entry) => {
    const photo = catalogProducts.find((product) => product.id === entry.photo);
    const category = Object.hasOwn(departmentMap, entry.category) ? entry.category : "general";
    return {
      ...entry,
      category,
      seller: sellerStoreId,
      original: entry.price,
      discount: 0,
      published: entry.published === true,
      photo: photo?.id,
    };
  });
}

const localListings = merchantListings();
export const products = [...catalogProducts, ...localListings.filter((entry) => entry.published)];
export const byId = new Map([
  ...catalogProducts,
  ...localListings,
].map((item) => [item.id, item]));
export const url = (view, extra = {}) =>
  "/commerce.html?" + new URLSearchParams({ view, ...extra });
export const home = (department, sub) =>
  "/?" +
  new URLSearchParams({ department, ...(sub ? { sub } : {}) }) +
  "#catalogue";
export const cash = (value) => "৳" + displayNumber(value);
export const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (m) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        m
      ],
  );
export const categoryName = (item) =>
  departmentLabel(departmentMap[item.category]?.name ?? "Other", departments.findIndex(([id]) => id === item.category));
export const image = (item) =>
  item.seller && !item.photo
    ? ""
    : "/market-assets/products/" + (item.photo || item.id) + ".webp";

export function productImage(item, alt = "", options = "") {
  const src = image(item);
  return src
    ? `<img src="${src}" alt="${esc(alt)}" ${options}>`
    : `<span class="product-no-image" role="img" aria-label="Image unavailable">Image unavailable</span>`;
}
export function read(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem("nook-market-" + key)) ?? fallback;
  } catch {
    return fallback;
  }
}
export function write(key, value) {
  localStorage.setItem("nook-market-" + key, JSON.stringify(value));
}
export function recordId(prefix) {
  return (
    prefix +
    "-" +
    Date.now().toString(36).toUpperCase() +
    "-" +
    Math.random().toString(36).slice(2, 5).toUpperCase()
  );
}
export const bulkUnitPrice = (product, quantity) =>
  Math.round(product.price * (quantity >= 100 ? 0.66 : quantity >= 50 ? 0.73 : 0.82));

export const normalizePromoCode = (code) => String(code ?? "").trim().toUpperCase();
export const validPromoCode = (code) => /^[A-Z0-9-]{3,20}$/.test(code);
export function promoFor(code) {
  if (code === "NOOK10") return { percent: 10, minimum: 0, cap: 500 };
  const record = read("seller-discounts", []).find(
    (entry) => entry.active && normalizePromoCode(entry.f0) === code,
  );
  if (!record) return null;
  return { percent: Number(record.f1), minimum: Number(record.f2 || 0), cap: Infinity };
}

export const returnStatuses = ["Requested", "Approved", "Declined", "Received"];
export const returnStatus = (entry) => entry.status || returnStatuses[0];

export const quoteStatus = (request) =>
  request.decision || (request.offer ? "Offer ready" : "Awaiting offer");

export function updateQuote(id, changes, canUpdate) {
  const requests = read("quotes", []);
  const index = requests.findIndex((request) => request.id === id);
  if (index < 0 || !canUpdate(requests[index])) return false;
  requests[index] = { ...requests[index], ...changes };
  write("quotes", requests);
  return true;
}

export const categoriesWithStock = [
  ...new Set(products.map((item) => item.category)),
];
export const reviews = [
  {
    stars: 5,
    title: "Matched the listing",
    copy: "The item arrived as shown and the package was in good condition.",
    name: "Sample reviewer 1",
  },
  {
    stars: 4,
    title: "Good value",
    copy: "I compared a few options before ordering. Delivery took one extra day.",
    name: "Sample reviewer 2",
  },
  {
    stars: 5,
    title: "Easy to order",
    copy: "The product details made it easy to choose. I would order again.",
    name: "Sample reviewer 3",
  },
];
export const variantsFor = (item) => {
  if (item.category === "footwear")
    return ["EU 39", "EU 40", "EU 41", "EU 42", "EU 43"];
  if (
    ["women", "men"].includes(item.category) &&
    !item.name.toLowerCase().includes("sari")
  )
    return ["S", "M", "L", "XL"];
  return ["As pictured"];
};

// Plain product keys remain compatible with carts saved before variants.
export function cartItem(key) {
  return byId.get(key.split(":")[0]);
}
export function cartVariant(key) {
  const item = cartItem(key),
    suffix = key.split(":")[1];
  return !item ? "" : (variantsFor(item)[Number(suffix ?? 0)] ?? "");
}
export function cartKey(item, variant) {
  const index = variantsFor(item).indexOf(variant);
  return index > 0 ? item.id + ":" + index : item.id;
}
export function validCartKey(key) {
  return Boolean(
    cartItem(key) &&
      cartVariant(key) &&
      cartKey(cartItem(key), cartVariant(key)) === key,
  );
}
