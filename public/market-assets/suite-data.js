import { products as catalogProducts } from "./catalog.js";
import { extraReviews, extraQA } from "./data/extra-reviews.js";
import { departmentLabel, displayNumber } from "./store-language.js";
import { departments, departmentMap } from "./taxonomy.js";

const baseStores = [
  {
    id: "urban",
    name: "Urban Thread Co.",
    city: "Dhaka, Bangladesh",
    focus: "Fashion & footwear",
    categories: ["women", "men", "girls", "boys", "footwear", "luggage", "weddings", "fabric", "gift", "collectibles"],
    since: "2018",
    reply: "Within 6 hours",
    initial: "UT",
  },
  {
    id: "forma",
    name: "Forma Supply",
    city: "Chattogram, Bangladesh",
    focus: "Accessories & beauty",
    categories: ["accessories", "beauty", "hair", "health", "baby", "crafts"],
    since: "2020",
    reply: "Within 12 hours",
    initial: "FS",
  },
  {
    id: "common",
    name: "Common Goods Studio",
    city: "Dhaka, Bangladesh",
    focus: "Tech & home",
    categories: ["tech", "home", "phones", "computers", "furniture", "lighting", "appliances", "sports", "automotive", "tools", "industrial", "toys", "pets", "garden", "grocery", "office", "books", "kindle", "music", "movies", "prime", "gaming", "software", "security", "business", "digital", "food-service", "equipment", "renewable", "wholesale-packaging"],
    since: "2019",
    reply: "Within 8 hours",
    initial: "CG",
  },
];
export const sellerStoreId = "urban";
const storefront = read("seller-online-store", [])[0];
/* F4-01: the registry is base stores + stores registered in Seller Center
   (nook-market-seller-registered-stores), so storeFor() / the store page /
   Suppliers / PDP "Sold by" all resolve a registered store's own products
   to that store instead of falling through to Urban Thread Co. */
const registeredStores = read("seller-registered-stores", []).filter(
  (store) => store && (store.id ?? store.slug) && !baseStores.some((b) => b.id === (store.id ?? store.slug)),
).map((store) => ({ ...store, id: store.id ?? store.slug }));
export const stores = [...baseStores, ...registeredStores].map((store) =>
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
      seller: entry.seller ?? sellerStoreId,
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
export const cash = (value) => {
  const amount = Number(value);
  return "৳" + displayNumber(Number.isFinite(amount) ? amount : 0);
};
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
/* Phase 4 — an uploaded seller photo (data URL in the product's `photos`
   array, written by Seller Center) wins over the catalogue file path. */
export const image = (item) => {
  const uploaded = (item.photos ?? []).find((photo) =>
    String(photo).startsWith("data:"),
  );
  if (uploaded) return uploaded;
  return item.seller && !item.photo && "published" in item
    ? ""
    : "/market-assets/products/" + (item.photo || item.id) + ".webp";
};

export function productImage(item, alt = "", options = "") {
  const src = image(item);
  return src
    ? `<img src="${src}" alt="${esc(alt)}" ${options}>`
    : `<span class="product-no-image" role="img" aria-label="Image unavailable">Image unavailable</span>`;
}

/* ---- Phase 4 — seller promotions (nook-market-seller-promotions) ----
   Seller Center → Promotions writes campaign nominations
   { event, products: [{ id, price }], status: "Joined" } and bundle deals
   { id, name, qty, off, products: [ids] }. Buyer pages read them here so a
   nominated product shows a SuperDeals badge and a bundled product shows
   its bundle tag. Campaign/bundle picks are seller listings, so the ids
   match entries in `products` / `byId` once published. */
export function sellerPromotions() {
  return read("seller-promotions", { sales: [], bundles: [], campaigns: [] });
}
export function isSuperDeal(entry) {
  return sellerPromotions().campaigns.some((c) =>
    (c.products ?? []).some((nom) => nom.id === entry.id),
  );
}
export function bundleFor(entry) {
  return sellerPromotions().bundles.find((b) =>
    (b.products ?? []).includes(entry.id),
  );
}
export function bundleUnitPrice(entry, bundle) {
  return Math.max(
    1,
    Math.round((entry.price * (100 - (bundle?.off ?? 0))) / 100),
  );
}
export function superDealBadge(entry) {
  return isSuperDeal(entry)
    ? `<span class="superdeals-badge">SuperDeals</span>`
    : "";
}
/* The bundle a shopper can unlock on this product: a seller-promotion
   bundle first, then the product's own bundle. Unit is the price paid
   per item once the bundle quantity is reached. */
export function activeBundle(entry) {
  if (!entry) return null;
  const sellerBundle = bundleFor(entry);
  if (sellerBundle)
    return { qty: sellerBundle.qty || 1, unit: bundleUnitPrice(entry, sellerBundle) };
  if (entry.bundle)
    return { qty: entry.bundle.qty || 1, unit: entry.bundle.unit };
  return null;
}
export function bundleTag(entry) {
  const bundle = bundleFor(entry);
  if (bundle)
    return `<p class="bundle-tag">Bundle: buy ${bundle.qty} for ${cash(bundleUnitPrice(entry, bundle))} each (${bundle.off}% off)</p>`;
  if (entry?.bundle)
    return `<p class="bundle-tag">Bundle: buy ${entry.bundle.qty} for ${cash(entry.bundle.unit)} each</p>`;
  return "";
}
/* F2-04: "N more to unlock bundle price" while the held qty is below the
   bundle threshold; empty once the bundle price already applies. */
export function bundleUnlockLine(entry, qty = 0) {
  const bundle = activeBundle(entry);
  if (!bundle || qty >= bundle.qty) return "";
  return `<p class="bundle-tag">Add ${bundle.qty - qty} more to unlock bundle price (${cash(bundle.unit)} each)</p>`;
}
/* F2-09: one shared low-stock rule (stock ≤ 5, regardless of discount)
   for grid and strip cards — callers pass the stock they already computed. */
export const isLowStock = (stock) => stock > 0 && stock <= 5;
export function promoTags(entry) {
  const badge = superDealBadge(entry);
  const tag = bundleTag(entry);
  if (!badge && !tag) return "";
  return `<div class="pdp-promos">${badge}${tag}</div>`;
}
/* Sale window + NOOK10 cap, shared by every banner / tile / checkout rule so
   the "Up to X% off" claim, the sale-end date and the cap can't drift apart
   between files. maxDiscount() is computed from the live catalogue (40% at
   the last count) — never hardcode a bigger number in a banner. */
export const NOOK10_CAP = 500;
export const SALE_END = { label: "Dec 4, 2026, 10:59 (GMT+6)", end: Date.parse("2026-12-04T10:59:00+06:00") };
export const isSaleLive = () => Date.now() < SALE_END.end;
export const maxDiscount = () => Math.max(0, ...products.map((x) => x.discount || 0));
/* The price a shopper actually pays per unit: a bundle price only applies
   once the bundle quantity is reached (seller-promotion bundle first, then
   the product's own bundle); otherwise the retail price. Cart, checkout,
   order totals and the coins bonus must all use this — never raw price. */
export function effectiveUnitPrice(entry, qty = 1) {
  if (!entry) return 0;
  let unit = entry.price;
  const sellerBundle = bundleFor(entry);
  if (sellerBundle && qty >= (sellerBundle.qty || 1))
    unit = Math.min(unit, bundleUnitPrice(entry, sellerBundle));
  if (entry.bundle && qty >= (entry.bundle.qty || 1))
    unit = Math.min(unit, entry.bundle.unit);
  return unit;
}
export function read(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem("nook-market-" + key)) ?? fallback;
  } catch {
    return fallback;
  }
}
export function write(key, value) {
  try {
    localStorage.setItem("nook-market-" + key, JSON.stringify(value));
  } catch {
    // Storage unavailable (private mode) or full: cart/checkout state
    // stays in memory for this page view instead of throwing in the
    // click/submit handler that called write().
  }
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
/* Canonical promo lookup. Shape matches the entries allCoupons() builds in
   suite.js: { code, percent, off, min, cap, source } — `minimum` is kept
   as an alias for the old shape. Covers NOOK10, every per-product coupon
   and every active seller discount; unknown or malformed codes return
   null instead of a half-filled record (a NaN percent used to flow into
   checkout totals as ৳NaN). Store coupons (URBAN5/FORMA8/COMMON5) live in
   suite.js and are intentionally not duplicated here. */
/* F4-02: a seller discount only pays inside its date window and below its
   usage limit. Date-only ends are inclusive through that day; blank
   start/end means no bound; a missing limit means unlimited. */
export function sellerDiscountValid(record, now = Date.now()) {
  if (!record?.active) return false;
  if (record.start) {
    const start = Date.parse(record.start);
    if (Number.isFinite(start) && now < start) return false;
  }
  if (record.end) {
    let end = Date.parse(record.end);
    if (Number.isFinite(end)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(record.end).trim())) end += 864e5 - 1;
      if (now > end) return false;
    }
  }
  const limit = Number(record.limit);
  if (Number.isFinite(limit) && limit >= 0 && (Number(record.used) || 0) >= limit) return false;
  return true;
}
export function promoFor(code) {
  const normalized = normalizePromoCode(code);
  if (!validPromoCode(normalized)) return null;
  if (normalized === "NOOK10")
    return { code: "NOOK10", percent: 10, off: 0, min: 0, minimum: 0, cap: 500, source: "Nook welcome offer" };
  const product = products.find(
    (entry) => entry.coupon && normalizePromoCode(entry.coupon.code) === normalized,
  );
  if (product)
    return {
      code: product.coupon.code,
      percent: product.coupon.percent ?? 0,
      off: product.coupon.off ?? 0,
      min: product.coupon.min ?? 0,
      minimum: product.coupon.min ?? 0,
      cap: Infinity,
      source: product.name,
    };
  const record = read("seller-discounts", []).find(
    (entry) => normalizePromoCode(entry.f0) === normalized,
  );
  if (!record || !sellerDiscountValid(record)) return null;
  const percent = Number(record.f1);
  const minimum = Number(record.f2 || 0);
  if (!Number.isFinite(percent) || percent <= 0) return null;
  return {
    code: normalized,
    percent,
    off: 0,
    min: Number.isFinite(minimum) ? minimum : 0,
    minimum: Number.isFinite(minimum) ? minimum : 0,
    cap: Infinity,
    source: "Seller discount",
    /* F3-09: scoped to the store that created the code (r.store, written
       by Seller Center); legacy records without one fall back to the
       currently active store. */
    store: record.store ?? read("seller-active-store", "urban"),
  };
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
// Per-product sample reviews (Phase 3A). `reviews` above is kept as the
// fallback for products without an entry (none in the current catalogue).
// Phase 3C: suite.js should render reviewsFor(item) instead of `reviews`.
export const productReviews = {
  "f9204": [
    {
      "stars": 5,
      "title": "Better than expected",
      "copy": "Exactly what I wanted. The details in the listing matched the real thing. The seller replied quickly when I asked about delivery.",
      "name": "Tanvir Hasan",
      "date": "2026-09-18"
    },
    {
      "stars": 4,
      "title": "Good, with a small note",
      "copy": "Does the job well. I have used it daily for two weeks and it still looks new. Using it every day since it arrived. No complaints so far.",
      "name": "Nusrat Jahan",
      "date": "2026-10-19"
    }
  ],
  "f47359": [
    {
      "stars": 5,
      "title": "Worth every taka",
      "copy": "Light, comfortable and exactly the size I expected from the listing. Ordered on Monday, arrived by Thursday. Would buy from this seller again.",
      "name": "Rakibul Islam",
      "date": "2026-09-18"
    },
    {
      "stars": 4,
      "title": "Good, with a small note",
      "copy": "Light, comfortable and exactly the size I expected from the listing. For this price I did not expect it to feel this good.",
      "name": "Farhana Akter",
      "date": "2026-10-10"
    }
  ],
  "f17429": [
    {
      "stars": 5,
      "title": "Excellent quality",
      "copy": "Works exactly as promised. Setup took a couple of minutes and it has been reliable since day one. For this price I did not expect it to feel this good.",
      "name": "Arif Hossain",
      "date": "2026-10-02"
    },
    {
      "stars": 4,
      "title": "Good value",
      "copy": "Fits exactly as described and feels well made, with no rough edges or loose parts. The seller replied quickly when I asked about delivery.",
      "name": "Sadia Rahman",
      "date": "2026-09-27"
    }
  ],
  "f20099": [
    {
      "stars": 5,
      "title": "Perfect for my needs",
      "copy": "Does the job well. I have used it daily for two weeks and it still looks new. Delivery reached Dhaka in three days and the packing was neat.",
      "name": "Imran Chowdhury",
      "date": "2026-09-30"
    }
  ],
  "s75": [
    {
      "stars": 4,
      "title": "Good, with a small note",
      "copy": "The colour matches the photos, and it arrived without a single scratch. For this price I did not expect it to feel this good.",
      "name": "Lamia Sultana",
      "date": "2026-10-25"
    },
    {
      "stars": 3,
      "title": "Okay for the price",
      "copy": "Good overall, but it took a day longer to arrive than I expected. Bought it as a gift and the receiver loved it.",
      "name": "Mahmudul Hasan",
      "date": "2026-11-08"
    }
  ],
  "f53759": [
    {
      "stars": 5,
      "title": "Better than expected",
      "copy": "The material feels premium, and the finish is neat all round. Packaging was careful, with the item wrapped properly inside the box.",
      "name": "Priya Das",
      "date": "2026-10-13"
    }
  ],
  "f39988": [
    {
      "stars": 5,
      "title": "Worth every taka",
      "copy": "Light, comfortable and exactly the size I expected from the listing. Bought it as a gift and the receiver loved it.",
      "name": "Rafi Ahmed",
      "date": "2026-11-03"
    }
  ],
  "s68": [
    {
      "stars": 5,
      "title": "Perfect for my needs",
      "copy": "Good build quality for the price — nothing about it feels cheap or flimsy. For this price I did not expect it to feel this good.",
      "name": "Nabila Khan",
      "date": "2026-11-04"
    }
  ],
  "f43967": [
    {
      "stars": 5,
      "title": "Very happy with it",
      "copy": "Works exactly as promised. Setup took a couple of minutes and it has been reliable since day one. A little smaller than I pictured, but it still does what I need.",
      "name": "Tania Sultana",
      "date": "2026-10-15"
    },
    {
      "stars": 4,
      "title": "Good value",
      "copy": "Good build quality for the price — nothing about it feels cheap or flimsy. My second order from this store. Consistent quality both times.",
      "name": "Shakil Khan",
      "date": "2026-10-03"
    }
  ],
  "f15970": [
    {
      "stars": 4,
      "title": "Good value",
      "copy": "The colour matches the photos, and it arrived without a single scratch. Ordered on Monday, arrived by Thursday. Would buy from this seller again.",
      "name": "Mim Akter",
      "date": "2026-09-27"
    }
  ],
  "f58183": [
    {
      "stars": 4,
      "title": "Good, with a small note",
      "copy": "Good build quality for the price — nothing about it feels cheap or flimsy. Good value for the money — I compared three shops before choosing this one.",
      "name": "Fahim Rahman",
      "date": "2026-10-31"
    }
  ],
  "f30039": [
    {
      "stars": 5,
      "title": "Perfect for my needs",
      "copy": "Works exactly as promised. Setup took a couple of minutes and it has been reliable since day one. Ordered on Monday, arrived by Thursday. Would buy from this seller again.",
      "name": "Riya Chowdhury",
      "date": "2026-10-03"
    }
  ],
  "f28690": [
    {
      "stars": 5,
      "title": "Highly recommended",
      "copy": "The colour matches the photos, and it arrived without a single scratch. My second order from this store. Consistent quality both times.",
      "name": "Sajib Das",
      "date": "2026-10-15"
    }
  ],
  "f3168": [
    {
      "stars": 5,
      "title": "Better than expected",
      "copy": "The Black/Red finish looks even better in person, and the Mesh feels solid for the price. For this price I did not expect it to feel this good.",
      "name": "Anika Tabassum",
      "date": "2026-10-01"
    },
    {
      "stars": 4,
      "title": "Good, with a small note",
      "copy": "Sturdy and well finished. You can tell someone checked it before packing. Using it every day since it arrived. No complaints so far.",
      "name": "Mehedi Hasan",
      "date": "2026-09-30"
    }
  ],
  "s52": [
    {
      "stars": 5,
      "title": "Very happy with it",
      "copy": "Sturdy and well finished. You can tell someone checked it before packing. Bought it as a gift and the receiver loved it.",
      "name": "Sabrina Yeasmin",
      "date": "2026-10-18"
    },
    {
      "stars": 4,
      "title": "Good value",
      "copy": "Works exactly as promised. Setup took a couple of minutes and it has been reliable since day one. Good value for the money — I compared three shops before choosing this one.",
      "name": "Sumaiya Akter",
      "date": "2026-10-22"
    }
  ],
  "f16957": [
    {
      "stars": 4,
      "title": "Good value",
      "copy": "The material feels premium, and the finish is neat all round. The seller replied quickly when I asked about delivery.",
      "name": "Farzana Ahmed",
      "date": "2026-10-20"
    }
  ],
  "f13089": [
    {
      "stars": 5,
      "title": "Highly recommended",
      "copy": "The Grey finish looks even better in person, and the Fleece feels solid for the price. Packaging was careful, with the item wrapped properly inside the box.",
      "name": "Imran Hossain",
      "date": "2026-10-06"
    },
    {
      "stars": 4,
      "title": "Good value",
      "copy": "Good build quality for the price — nothing about it feels cheap or flimsy. Bought it as a gift and the receiver loved it.",
      "name": "Lamia Akter",
      "date": "2026-11-05"
    }
  ],
  "f56019": [
    {
      "stars": 4,
      "title": "Happy overall",
      "copy": "The Copper finish looks even better in person, and the Matte Lipstick feels solid for the price. For this price I did not expect it to feel this good.",
      "name": "Hossain Ali",
      "date": "2026-10-25"
    }
  ],
  "f29742": [
    {
      "stars": 5,
      "title": "Highly recommended",
      "copy": "Does the job well. I have used it daily for two weeks and it still looks new. A little smaller than I pictured, but it still does what I need.",
      "name": "Rafiul Islam",
      "date": "2026-11-11"
    }
  ],
  "f59607": [
    {
      "stars": 5,
      "title": "Very happy with it",
      "copy": "The colour matches the photos, and it arrived without a single scratch. A little smaller than I pictured, but it still does what I need.",
      "name": "Nabila Rahman",
      "date": "2026-10-06"
    }
  ],
  "f6628": [
    {
      "stars": 5,
      "title": "Worth every taka",
      "copy": "The colour matches the photos, and it arrived without a single scratch. Using it every day since it arrived. No complaints so far.",
      "name": "Sakib Ahmed",
      "date": "2026-10-21"
    },
    {
      "stars": 4,
      "title": "Solid buy",
      "copy": "Sturdy and well finished. You can tell someone checked it before packing. My second order from this store. Consistent quality both times.",
      "name": "Tahmina Begum",
      "date": "2026-10-07"
    }
  ],
  "s92": [
    {
      "stars": 5,
      "title": "Excellent quality",
      "copy": "Exactly what I wanted. The details in the listing matched the real thing. Packaging was careful, with the item wrapped properly inside the box.",
      "name": "Asif Mahmud",
      "date": "2026-11-16"
    }
  ],
  "s0": [
    {
      "stars": 5,
      "title": "Perfect for my needs",
      "copy": "Good build quality for the price — nothing about it feels cheap or flimsy. A little smaller than I pictured, but it still does what I need.",
      "name": "Rina Akter",
      "date": "2026-10-07"
    }
  ],
  "f30805": [
    {
      "stars": 5,
      "title": "Excellent quality",
      "copy": "Works exactly as promised. Setup took a couple of minutes and it has been reliable since day one. The seller replied quickly when I asked about delivery.",
      "name": "Kamal Hossain",
      "date": "2026-11-02"
    }
  ],
  "f39716": [
    {
      "stars": 5,
      "title": "Perfect for my needs",
      "copy": "Does the job well. I have used it daily for two weeks and it still looks new. For this price I did not expect it to feel this good.",
      "name": "Shila Das",
      "date": "2026-10-06"
    }
  ],
  "f51658": [
    {
      "stars": 5,
      "title": "Excellent quality",
      "copy": "Light, comfortable and exactly the size I expected from the listing. Delivery reached Dhaka in three days and the packing was neat.",
      "name": "Nahid Hasan",
      "date": "2026-10-26"
    }
  ],
  "f29570": [
    {
      "stars": 5,
      "title": "Highly recommended",
      "copy": "The material feels premium, and the finish is neat all round. Ordered on Monday, arrived by Thursday. Would buy from this seller again.",
      "name": "Afroza Begum",
      "date": "2026-09-20"
    },
    {
      "stars": 4,
      "title": "Good, with a small note",
      "copy": "Exactly what I wanted. The details in the listing matched the real thing. Delivery reached Dhaka in three days and the packing was neat.",
      "name": "Biplob Kumar",
      "date": "2026-09-20"
    }
  ],
  "s60": [
    {
      "stars": 4,
      "title": "Does the job well",
      "copy": "Does the job well. I have used it daily for two weeks and it still looks new. Using it every day since it arrived. No complaints so far.",
      "name": "Sharmin Akter",
      "date": "2026-10-31"
    },
    {
      "stars": 3,
      "title": "Decent, not perfect",
      "copy": "Happy with it, though the colour is a shade darker than on screen. Delivery reached Dhaka in three days and the packing was neat.",
      "name": "Tanvir Ahmed",
      "date": "2026-10-27"
    }
  ],
  "s46": [
    {
      "stars": 5,
      "title": "Better than expected",
      "copy": "Light, comfortable and exactly the size I expected from the listing. The seller replied quickly when I asked about delivery.",
      "name": "Nusrat Rahman",
      "date": "2026-11-16"
    }
  ],
  "f23876": [
    {
      "stars": 5,
      "title": "Worth every taka",
      "copy": "Good build quality for the price — nothing about it feels cheap or flimsy. Using it every day since it arrived. No complaints so far.",
      "name": "Arif Billah",
      "date": "2026-10-18"
    },
    {
      "stars": 4,
      "title": "Good value",
      "copy": "Exactly what I wanted. The details in the listing matched the real thing. A little smaller than I pictured, but it still does what I need.",
      "name": "Priya Sharma",
      "date": "2026-09-28"
    }
  ],
  "f45856": [
    {
      "stars": 5,
      "title": "Excellent quality",
      "copy": "The material feels premium, and the finish is neat all round. For this price I did not expect it to feel this good.",
      "name": "Rakib Hasan",
      "date": "2026-11-02"
    }
  ],
  "f42841": [
    {
      "stars": 5,
      "title": "Worth every taka",
      "copy": "Does the job well. I have used it daily for two weeks and it still looks new. Good value for the money — I compared three shops before choosing this one.",
      "name": "Farzana Sultana",
      "date": "2026-10-26"
    }
  ],
  "f33822": [
    {
      "stars": 5,
      "title": "Very happy with it",
      "copy": "Good build quality for the price — nothing about it feels cheap or flimsy. A little smaller than I pictured, but it still does what I need.",
      "name": "Tanvir Hasan",
      "date": "2026-10-16"
    },
    {
      "stars": 4,
      "title": "Good, with a small note",
      "copy": "Works exactly as promised. Setup took a couple of minutes and it has been reliable since day one. Bought it as a gift and the receiver loved it.",
      "name": "Nusrat Jahan",
      "date": "2026-09-22"
    }
  ],
  "s93": [
    {
      "stars": 4,
      "title": "Good, with a small note",
      "copy": "The colour matches the photos, and it arrived without a single scratch. A little smaller than I pictured, but it still does what I need.",
      "name": "Rakibul Islam",
      "date": "2026-11-18"
    }
  ],
  "f39524": [
    {
      "stars": 5,
      "title": "Worth every taka",
      "copy": "Sturdy and well finished. You can tell someone checked it before packing. Bought it as a gift and the receiver loved it.",
      "name": "Farhana Akter",
      "date": "2026-10-27"
    }
  ],
  "s18": [
    {
      "stars": 4,
      "title": "Does the job well",
      "copy": "Does the job well. I have used it daily for two weeks and it still looks new. Good value for the money — I compared three shops before choosing this one.",
      "name": "Arif Hossain",
      "date": "2026-11-05"
    }
  ],
  "f5891": [
    {
      "stars": 5,
      "title": "Very happy with it",
      "copy": "The Navy Stripe finish looks even better in person, and the Cotton Pique feels solid for the price. Good value for the money — I compared three shops before choosing this one.",
      "name": "Sadia Rahman",
      "date": "2026-10-24"
    }
  ],
  "f38630": [
    {
      "stars": 5,
      "title": "Highly recommended",
      "copy": "The Purple finish looks even better in person, and the Cotton Pique feels solid for the price. Bought it as a gift and the receiver loved it.",
      "name": "Imran Chowdhury",
      "date": "2026-11-10"
    }
  ],
  "f48781": [
    {
      "stars": 5,
      "title": "Better than expected",
      "copy": "Exactly what I wanted. The details in the listing matched the real thing. For this price I did not expect it to feel this good.",
      "name": "Lamia Sultana",
      "date": "2026-11-15"
    }
  ],
  "f49495": [
    {
      "stars": 5,
      "title": "Highly recommended",
      "copy": "Good build quality for the price — nothing about it feels cheap or flimsy. Delivery reached Dhaka in three days and the packing was neat.",
      "name": "Mahmudul Hasan",
      "date": "2026-10-26"
    },
    {
      "stars": 4,
      "title": "Happy overall",
      "copy": "Does the job well. I have used it daily for two weeks and it still looks new. Delivery reached Dhaka in three days and the packing was neat.",
      "name": "Priya Das",
      "date": "2026-10-04"
    }
  ],
  "f43993": [
    {
      "stars": 5,
      "title": "Excellent quality",
      "copy": "Fits exactly as described and feels well made, with no rough edges or loose parts. Ordered on Monday, arrived by Thursday. Would buy from this seller again.",
      "name": "Rafi Ahmed",
      "date": "2026-11-14"
    },
    {
      "stars": 4,
      "title": "Does the job well",
      "copy": "The colour matches the photos, and it arrived without a single scratch. Bought it as a gift and the receiver loved it.",
      "name": "Nabila Khan",
      "date": "2026-11-02"
    }
  ],
  "s63": [
    {
      "stars": 4,
      "title": "Does the job well",
      "copy": "The colour matches the photos, and it arrived without a single scratch. Ordered on Monday, arrived by Thursday. Would buy from this seller again.",
      "name": "Tania Sultana",
      "date": "2026-11-27"
    }
  ],
  "n01": [
    {
      "stars": 5,
      "title": "Very happy with it",
      "copy": "Exactly what I wanted. The details in the listing matched the real thing. A little smaller than I pictured, but it still does what I need.",
      "name": "Shakil Khan",
      "date": "2026-11-15"
    }
  ],
  "n02": [
    {
      "stars": 5,
      "title": "Excellent quality",
      "copy": "Does the job well. I have used it daily for two weeks and it still looks new. Packaging was careful, with the item wrapped properly inside the box.",
      "name": "Mim Akter",
      "date": "2026-11-19"
    }
  ],
  "n03": [
    {
      "stars": 5,
      "title": "Perfect for my needs",
      "copy": "The Teal finish looks even better in person, and the ABS feels solid for the price. A little smaller than I pictured, but it still does what I need.",
      "name": "Fahim Rahman",
      "date": "2026-11-21"
    }
  ],
  "n04": [
    {
      "stars": 5,
      "title": "Highly recommended",
      "copy": "Good build quality for the price — nothing about it feels cheap or flimsy. Delivery reached Dhaka in three days and the packing was neat.",
      "name": "Riya Chowdhury",
      "date": "2026-11-16"
    }
  ],
  "n05": [
    {
      "stars": 5,
      "title": "Perfect for my needs",
      "copy": "Exactly what I wanted. The details in the listing matched the real thing. Ordered on Monday, arrived by Thursday. Would buy from this seller again.",
      "name": "Sajib Das",
      "date": "2026-11-27"
    }
  ],
  "n06": [
    {
      "stars": 5,
      "title": "Highly recommended",
      "copy": "Good build quality for the price — nothing about it feels cheap or flimsy. The seller replied quickly when I asked about delivery.",
      "name": "Anika Tabassum",
      "date": "2026-11-27"
    },
    {
      "stars": 4,
      "title": "Happy overall",
      "copy": "Light, comfortable and exactly the size I expected from the listing. Packaging was careful, with the item wrapped properly inside the box.",
      "name": "Mehedi Hasan",
      "date": "2026-11-27"
    }
  ],
  "n07": [
    {
      "stars": 5,
      "title": "Better than expected",
      "copy": "Does the job well. I have used it daily for two weeks and it still looks new. A little smaller than I pictured, but it still does what I need.",
      "name": "Sabrina Yeasmin",
      "date": "2026-11-27"
    }
  ],
  "n08": [
    {
      "stars": 5,
      "title": "Excellent quality",
      "copy": "Fits exactly as described and feels well made, with no rough edges or loose parts. Bought it as a gift and the receiver loved it.",
      "name": "Sumaiya Akter",
      "date": "2026-11-27"
    },
    {
      "stars": 4,
      "title": "Happy overall",
      "copy": "The material feels premium, and the finish is neat all round. The seller replied quickly when I asked about delivery.",
      "name": "Farzana Ahmed",
      "date": "2026-11-27"
    }
  ],
  "n09": [
    {
      "stars": 5,
      "title": "Worth every taka",
      "copy": "Good build quality for the price — nothing about it feels cheap or flimsy. Bought it as a gift and the receiver loved it.",
      "name": "Imran Hossain",
      "date": "2026-11-27"
    }
  ],
  "n10": [
    {
      "stars": 5,
      "title": "Very happy with it",
      "copy": "The colour matches the photos, and it arrived without a single scratch. For this price I did not expect it to feel this good.",
      "name": "Lamia Akter",
      "date": "2026-11-27"
    }
  ],
  "n11": [
    {
      "stars": 5,
      "title": "Worth every taka",
      "copy": "Fits exactly as described and feels well made, with no rough edges or loose parts. Using it every day since it arrived. No complaints so far.",
      "name": "Hossain Ali",
      "date": "2026-11-16"
    }
  ],
  "n12": [
    {
      "stars": 5,
      "title": "Worth every taka",
      "copy": "Works exactly as promised. Setup took a couple of minutes and it has been reliable since day one. My second order from this store. Consistent quality both times.",
      "name": "Rafiul Islam",
      "date": "2026-11-27"
    }
  ],
  "n13": [
    {
      "stars": 5,
      "title": "Excellent quality",
      "copy": "Exactly what I wanted. The details in the listing matched the real thing. Delivery reached Dhaka in three days and the packing was neat.",
      "name": "Nabila Rahman",
      "date": "2026-11-26"
    }
  ],
  "n14": [
    {
      "stars": 5,
      "title": "Very happy with it",
      "copy": "Does the job well. I have used it daily for two weeks and it still looks new. Ordered on Monday, arrived by Thursday. Would buy from this seller again.",
      "name": "Sakib Ahmed",
      "date": "2026-11-27"
    }
  ],
  "n15": [
    {
      "stars": 5,
      "title": "Worth every taka",
      "copy": "The material feels premium, and the finish is neat all round. Bought it as a gift and the receiver loved it.",
      "name": "Tahmina Begum",
      "date": "2026-11-27"
    }
  ],
  "n16": [
    {
      "stars": 4,
      "title": "Solid buy",
      "copy": "Sturdy and well finished. You can tell someone checked it before packing. Ordered on Monday, arrived by Thursday. Would buy from this seller again.",
      "name": "Asif Mahmud",
      "date": "2026-11-27"
    }
  ],
  "n17": [
    {
      "stars": 5,
      "title": "Excellent quality",
      "copy": "Sturdy and well finished. You can tell someone checked it before packing. Bought it as a gift and the receiver loved it.",
      "name": "Rina Akter",
      "date": "2026-11-27"
    }
  ],
  "n18": [
    {
      "stars": 5,
      "title": "Worth every taka",
      "copy": "The colour matches the photos, and it arrived without a single scratch. Delivery reached Dhaka in three days and the packing was neat.",
      "name": "Kamal Hossain",
      "date": "2026-11-01"
    }
  ],
  "n19": [
    {
      "stars": 5,
      "title": "Highly recommended",
      "copy": "Sturdy and well finished. You can tell someone checked it before packing. Good value for the money — I compared three shops before choosing this one.",
      "name": "Shila Das",
      "date": "2026-11-27"
    }
  ],
  "n20": [
    {
      "stars": 5,
      "title": "Excellent quality",
      "copy": "The colour matches the photos, and it arrived without a single scratch. Ordered on Monday, arrived by Thursday. Would buy from this seller again.",
      "name": "Nahid Hasan",
      "date": "2026-11-27"
    }
  ],
  "n21": [
    {
      "stars": 5,
      "title": "Excellent quality",
      "copy": "Light, comfortable and exactly the size I expected from the listing. My second order from this store. Consistent quality both times.",
      "name": "Afroza Begum",
      "date": "2026-11-27"
    }
  ],
  "n22": [
    {
      "stars": 5,
      "title": "Better than expected",
      "copy": "Light, comfortable and exactly the size I expected from the listing. The seller replied quickly when I asked about delivery.",
      "name": "Biplob Kumar",
      "date": "2026-11-05"
    }
  ],
  "n23": [
    {
      "stars": 4,
      "title": "Does the job well",
      "copy": "The Blue & White finish looks even better in person, and the Cotton Rope feels solid for the price. Ordered on Monday, arrived by Thursday. Would buy from this seller again.",
      "name": "Sharmin Akter",
      "date": "2026-11-15"
    },
    {
      "stars": 3,
      "title": "Works, but...",
      "copy": "Happy with it, though the colour is a shade darker than on screen. Using it every day since it arrived. No complaints so far.",
      "name": "Tanvir Ahmed",
      "date": "2026-11-21"
    }
  ],
  "n24": [
    {
      "stars": 5,
      "title": "Very happy with it",
      "copy": "Light, comfortable and exactly the size I expected from the listing. My second order from this store. Consistent quality both times.",
      "name": "Nusrat Rahman",
      "date": "2026-11-24"
    }
  ],
  "n25": [
    {
      "stars": 5,
      "title": "Excellent quality",
      "copy": "Does the job well. I have used it daily for two weeks and it still looks new. Good value for the money — I compared three shops before choosing this one.",
      "name": "Arif Billah",
      "date": "2026-11-27"
    },
    {
      "stars": 4,
      "title": "Good, with a small note",
      "copy": "Sturdy and well finished. You can tell someone checked it before packing. Using it every day since it arrived. No complaints so far.",
      "name": "Priya Sharma",
      "date": "2026-11-27"
    }
  ],
  "n26": [
    {
      "stars": 5,
      "title": "Better than expected",
      "copy": "Sturdy and well finished. You can tell someone checked it before packing. The seller replied quickly when I asked about delivery.",
      "name": "Rakib Hasan",
      "date": "2026-11-27"
    }
  ],
  "n27": [
    {
      "stars": 5,
      "title": "Worth every taka",
      "copy": "The colour matches the photos, and it arrived without a single scratch. For this price I did not expect it to feel this good.",
      "name": "Farzana Sultana",
      "date": "2026-11-16"
    }
  ],
  "n28": [
    {
      "stars": 5,
      "title": "Perfect for my needs",
      "copy": "Light, comfortable and exactly the size I expected from the listing. Using it every day since it arrived. No complaints so far.",
      "name": "Tanvir Hasan",
      "date": "2026-11-27"
    }
  ],
  "n29": [
    {
      "stars": 5,
      "title": "Perfect for my needs",
      "copy": "The material feels premium, and the finish is neat all round. My second order from this store. Consistent quality both times.",
      "name": "Nusrat Jahan",
      "date": "2026-11-15"
    }
  ],
  "n30": [
    {
      "stars": 4,
      "title": "Good value",
      "copy": "Sturdy and well finished. You can tell someone checked it before packing. Using it every day since it arrived. No complaints so far.",
      "name": "Rakibul Islam",
      "date": "2026-11-27"
    }
  ],
  "n31": [
    {
      "stars": 5,
      "title": "Very happy with it",
      "copy": "Exactly what I wanted. The details in the listing matched the real thing. The seller replied quickly when I asked about delivery.",
      "name": "Farhana Akter",
      "date": "2026-10-23"
    }
  ],
  "n32": [
    {
      "stars": 5,
      "title": "Excellent quality",
      "copy": "Exactly what I wanted. The details in the listing matched the real thing. The seller replied quickly when I asked about delivery.",
      "name": "Arif Hossain",
      "date": "2026-11-27"
    }
  ],
  "n33": [
    {
      "stars": 5,
      "title": "Excellent quality",
      "copy": "Does the job well. I have used it daily for two weeks and it still looks new. For this price I did not expect it to feel this good.",
      "name": "Sadia Rahman",
      "date": "2026-11-27"
    }
  ],
  "n34": [
    {
      "stars": 5,
      "title": "Very happy with it",
      "copy": "The black finish looks even better in person, and the quality feels solid for the price. Delivery reached Dhaka in three days and the packing was neat.",
      "name": "Imran Chowdhury",
      "date": "2026-11-27"
    }
  ],
  "n35": [
    {
      "stars": 5,
      "title": "Excellent quality",
      "copy": "The colour matches the photos, and it arrived without a single scratch. For this price I did not expect it to feel this good.",
      "name": "Lamia Sultana",
      "date": "2026-11-27"
    }
  ],
  "n36": [
    {
      "stars": 4,
      "title": "Solid buy",
      "copy": "The colour matches the photos, and it arrived without a single scratch. For this price I did not expect it to feel this good.",
      "name": "Mahmudul Hasan",
      "date": "2026-10-30"
    }
  ],
  "n37": [
    {
      "stars": 5,
      "title": "Perfect for my needs",
      "copy": "The finish looks even better in person, and the Gift Hamper feels solid for the price. My second order from this store. Consistent quality both times.",
      "name": "Priya Das",
      "date": "2026-11-27"
    }
  ],
  "n38": [
    {
      "stars": 5,
      "title": "Perfect for my needs",
      "copy": "Good build quality for the price — nothing about it feels cheap or flimsy. Packaging was careful, with the item wrapped properly inside the box.",
      "name": "Rafi Ahmed",
      "date": "2026-10-26"
    }
  ],
  "n39": [
    {
      "stars": 5,
      "title": "Better than expected",
      "copy": "Works exactly as promised. Setup took a couple of minutes and it has been reliable since day one. My second order from this store. Consistent quality both times.",
      "name": "Nabila Khan",
      "date": "2026-11-19"
    }
  ],
  "n40": [
    {
      "stars": 5,
      "title": "Worth every taka",
      "copy": "Fits exactly as described and feels well made, with no rough edges or loose parts. Packaging was careful, with the item wrapped properly inside the box.",
      "name": "Tania Sultana",
      "date": "2026-11-27"
    }
  ],
  "n41": [
    {
      "stars": 4,
      "title": "Good, with a small note",
      "copy": "Exactly what I wanted. The details in the listing matched the real thing. My second order from this store. Consistent quality both times.",
      "name": "Shakil Khan",
      "date": "2026-11-27"
    }
  ],
  "n42": [
    {
      "stars": 5,
      "title": "Better than expected",
      "copy": "The material feels premium, and the finish is neat all round. For this price I did not expect it to feel this good.",
      "name": "Mim Akter",
      "date": "2026-11-14"
    }
  ],
  "n43": [
    {
      "stars": 5,
      "title": "Highly recommended",
      "copy": "Light, comfortable and exactly the size I expected from the listing. Ordered on Monday, arrived by Thursday. Would buy from this seller again.",
      "name": "Fahim Rahman",
      "date": "2026-11-15"
    }
  ],
  "n44": [
    {
      "stars": 5,
      "title": "Better than expected",
      "copy": "Good build quality for the price — nothing about it feels cheap or flimsy. Bought it as a gift and the receiver loved it.",
      "name": "Riya Chowdhury",
      "date": "2026-11-27"
    }
  ],
  "n45": [
    {
      "stars": 5,
      "title": "Perfect for my needs",
      "copy": "Light, comfortable and exactly the size I expected from the listing. My second order from this store. Consistent quality both times.",
      "name": "Sajib Das",
      "date": "2026-11-27"
    }
  ],
  "n46": [
    {
      "stars": 5,
      "title": "Perfect for my needs",
      "copy": "Good build quality for the price — nothing about it feels cheap or flimsy. Bought it as a gift and the receiver loved it.",
      "name": "Anika Tabassum",
      "date": "2026-11-27"
    }
  ],
  "n47": [
    {
      "stars": 5,
      "title": "Highly recommended",
      "copy": "The colour matches the photos, and it arrived without a single scratch. Ordered on Monday, arrived by Thursday. Would buy from this seller again.",
      "name": "Mehedi Hasan",
      "date": "2026-11-27"
    }
  ],
  "n48": [
    {
      "stars": 5,
      "title": "Excellent quality",
      "copy": "Does the job well. I have used it daily for two weeks and it still looks new. Bought it as a gift and the receiver loved it.",
      "name": "Sabrina Yeasmin",
      "date": "2026-10-26"
    },
    {
      "stars": 4,
      "title": "Does the job well",
      "copy": "The colour matches the photos, and it arrived without a single scratch. For this price I did not expect it to feel this good.",
      "name": "Sumaiya Akter",
      "date": "2026-11-06"
    }
  ],
  "n49": [
    {
      "stars": 5,
      "title": "Worth every taka",
      "copy": "Sturdy and well finished. You can tell someone checked it before packing. The seller replied quickly when I asked about delivery.",
      "name": "Farzana Ahmed",
      "date": "2026-11-27"
    }
  ]
};
// Extra catalogue reviews (DATA agent, 2026-11-27): 259 reviews, 2–3 per new product.
Object.assign(productReviews, extraReviews);
// Per-product Q&A (Phase 3A). Phase 3C: suite.js should render
// questionsFor(item) instead of the single hardcoded sample Q&A.
export const productQuestions = {
  "f9204": [
    {
      "q": "Are these true to size?",
      "a": "Yes, they follow standard EU sizing — pick EU 39–43 from the Variants picker."
    },
    {
      "q": "What are they made of?",
      "a": "The product details list Suede & Mesh."
    }
  ],
  "f47359": [
    {
      "q": "What is it made of?",
      "a": "The product details list Faux Leather."
    }
  ],
  "f17429": [
    {
      "q": "What is it made of?",
      "a": "The product details list Resin."
    },
    {
      "q": "Does it come in a gift box?",
      "a": "Small items ship in protective packing; gift wrapping is not included in this demo listing."
    }
  ],
  "s75": [
    {
      "q": "How do I connect it?",
      "a": "It connects over Bluetooth — see the description for pairing steps."
    },
    {
      "q": "Is a charger included?",
      "a": "The listing describes what is in the box; check the Overview tab on the product page."
    }
  ],
  "f43967": [
    {
      "q": "Is it suitable for sensitive skin?",
      "a": "Patch-test first — the type is listed as Eau de Parfum in the product details."
    },
    {
      "q": "How long does it last?",
      "a": "A little goes a long way — see the size in the product details."
    }
  ],
  "f3168": [
    {
      "q": "Are these true to size?",
      "a": "Yes, they follow standard EU sizing — pick EU 39–43 from the Variants picker."
    }
  ],
  "s52": [
    {
      "q": "How do I clean it?",
      "a": "Wipe with a damp cloth; the description notes care details."
    }
  ],
  "f13089": [
    {
      "q": "What material is it made from?",
      "a": "The product details list Fleece."
    },
    {
      "q": "How does the fit run?",
      "a": "It is a Relaxed fit — check the size picker on the product page."
    }
  ],
  "f6628": [
    {
      "q": "Are these true to size?",
      "a": "Yes, they follow standard EU sizing — pick EU 39–43 from the Variants picker."
    },
    {
      "q": "What are they made of?",
      "a": "The product details list Canvas."
    }
  ],
  "f29570": [
    {
      "q": "Are these true to size?",
      "a": "Yes, they follow standard EU sizing — pick EU 39–43 from the Variants picker."
    },
    {
      "q": "What are they made of?",
      "a": "The product details list Canvas."
    }
  ],
  "s60": [
    {
      "q": "How do I connect it?",
      "a": "It connects over USB-C — see the description for pairing steps."
    }
  ],
  "f23876": [
    {
      "q": "What material is it made from?",
      "a": "The product details list Fleece."
    }
  ],
  "f33822": [
    {
      "q": "Are these true to size?",
      "a": "Yes, they follow standard EU sizing — pick EU 39–43 from the Variants picker."
    },
    {
      "q": "What are they made of?",
      "a": "The product details list Mesh."
    }
  ],
  "f49495": [
    {
      "q": "Are these true to size?",
      "a": "Yes, they follow standard EU sizing — pick EU 39–43 from the Variants picker."
    }
  ],
  "f43993": [
    {
      "q": "Is it suitable for sensitive skin?",
      "a": "Patch-test first — the type is listed as Eau de Toilette in the product details."
    }
  ],
  "n06": [
    {
      "q": "How do I connect it?",
      "a": "It connects over USB-C — see the description for details."
    }
  ],
  "n08": [
    {
      "q": "How do I connect it?",
      "a": "It connects over Wireless (2.4GHz) — see the description for setup steps."
    },
    {
      "q": "Does it work with Windows and Mac?",
      "a": "Yes, it works as a standard USB/wireless accessory on both."
    }
  ],
  "n23": [
    {
      "q": "Is it safe for my dog?",
      "a": "Yes — it is made from Cotton Rope and built for chewing and tugging."
    }
  ],
  "n25": [
    {
      "q": "How should I store it?",
      "a": "Keep in a cool, dry place in a sealed container after opening."
    },
    {
      "q": "How much do I get?",
      "a": "The pack size is 25 bags — see the product details."
    }
  ],
  "n48": [
    {
      "q": "How many are in the pack?",
      "a": "The pack size is in the description — bags come in three sizes."
    }
  ]
};
// Extra catalogue Q&A (DATA agent, 2026-11-27): 155 entries, 1–2 per new product.
Object.assign(productQuestions, extraQA);
// Department-level fallback Q&A, used when a product has no own entry.
export const departmentQuestions = {
  "women": [
    {
      "q": "How do I pick the right size?",
      "a": "Sizes follow the Variants picker on each product page; the description notes the fit."
    }
  ],
  "men": [
    {
      "q": "How do I pick the right size?",
      "a": "Sizes follow the Variants picker on each product page; the description notes the fit."
    }
  ],
  "girls": [
    {
      "q": "How do I pick the right size for my child?",
      "a": "Sizes follow the Variants picker; when in doubt, size up — kids grow fast."
    }
  ],
  "boys": [
    {
      "q": "How do I pick the right size for my child?",
      "a": "Sizes follow the Variants picker; when in doubt, size up — kids grow fast."
    }
  ],
  "footwear": [
    {
      "q": "How do I pick the right size?",
      "a": "Shoes follow standard EU sizing, EU 39–43 in the Variants picker."
    }
  ],
  "accessories": [
    {
      "q": "Are these genuine brands?",
      "a": "Brand names are listed on each product; check the Specifications tab for details."
    }
  ],
  "luggage": [
    {
      "q": "Is there a warranty on bags and suitcases?",
      "a": "Warranty terms are noted in the product description where they apply."
    }
  ],
  "tech": [
    {
      "q": "Do electronics items come with a warranty?",
      "a": "Warranty terms are noted in the product description where they apply."
    }
  ],
  "phones": [
    {
      "q": "Is this compatible with my phone?",
      "a": "Check the description for compatibility before ordering."
    }
  ],
  "computers": [
    {
      "q": "Is this compatible with my laptop?",
      "a": "Check the description for compatibility before ordering."
    }
  ],
  "home": [
    {
      "q": "How do I clean home items?",
      "a": "Most items wipe clean with a damp cloth; the description notes care details."
    }
  ],
  "furniture": [
    {
      "q": "Does furniture need assembly?",
      "a": "Some assembly may be needed — tools and instructions are included in the box."
    }
  ],
  "lighting": [
    {
      "q": "What bulb does it take?",
      "a": "Standard bulbs — the fitting is noted in the description."
    }
  ],
  "appliances": [
    {
      "q": "Does it work with Bangladeshi voltage?",
      "a": "Yes — appliances are rated for 220V mains supply."
    }
  ],
  "beauty": [
    {
      "q": "Is it suitable for sensitive skin?",
      "a": "Patch-test first; ingredients and type are listed in the product details."
    }
  ],
  "health": [
    {
      "q": "Is this safe to use at home?",
      "a": "Yes — follow the steps in the description; ask a pharmacist if unsure."
    }
  ],
  "sports": [
    {
      "q": "Is this good for beginners?",
      "a": "Yes — these items suit beginners and regular practice alike."
    }
  ],
  "automotive": [
    {
      "q": "Will it fit my car?",
      "a": "Most accessories are universal — check the description for sizes."
    }
  ],
  "tools": [
    {
      "q": "Does it come with a battery?",
      "a": "Battery and charger are included where the description says so."
    }
  ],
  "industrial": [
    {
      "q": "Can I order in bulk?",
      "a": "Yes — use the Wholesale option or Request a quote for 20+ units."
    }
  ],
  "baby": [
    {
      "q": "Is the material safe for babies?",
      "a": "Baby items use gentle, baby-safe materials — check the description."
    }
  ],
  "toys": [
    {
      "q": "What age is it for?",
      "a": "The recommended age range is in the description."
    }
  ],
  "pets": [
    {
      "q": "Is it safe for my pet?",
      "a": "Pet items are made from pet-safe materials — check the description."
    }
  ],
  "garden": [
    {
      "q": "Is it weatherproof?",
      "a": "Garden tools are built for outdoor use; store dry when not in use."
    }
  ],
  "grocery": [
    {
      "q": "How should I store it?",
      "a": "Keep in a cool, dry place in a sealed container after opening."
    }
  ],
  "office": [
    {
      "q": "Can I order in bulk for a school?",
      "a": "Yes — use the Wholesale option or Request a quote for 20+ units."
    }
  ],
  "crafts": [
    {
      "q": "Is it safe for kids?",
      "a": "Most craft supplies are water-based; adult supervision is advised for young children."
    }
  ],
  "books": [
    {
      "q": "What format is the book?",
      "a": "Format and language are listed in the product details."
    }
  ],
  "kindle": [
    {
      "q": "Will it fit my e-reader?",
      "a": "It fits standard-size e-readers — check the dimensions in the description."
    }
  ],
  "music": [
    {
      "q": "What format is the music?",
      "a": "Format and genre are listed in the product details."
    }
  ],
  "movies": [
    {
      "q": "Does it have subtitles?",
      "a": "Subtitle tracks are listed in the description."
    }
  ],
  "prime": [
    {
      "q": "Does it need a subscription?",
      "a": "Streaming apps need their own subscriptions; the device itself has no monthly fee."
    }
  ],
  "gaming": [
    {
      "q": "Does it work with my console?",
      "a": "Supported platforms are listed in the description."
    }
  ],
  "software": [
    {
      "q": "How do I receive it?",
      "a": "It is delivered as a digital key by message after ordering."
    }
  ],
  "gift": [
    {
      "q": "Can I add a gift message?",
      "a": "Yes — add a note at checkout and the seller will include a card."
    }
  ],
  "collectibles": [
    {
      "q": "Is each piece identical?",
      "a": "No — handmade pieces vary slightly, which is part of their charm."
    }
  ],
  "security": [
    {
      "q": "Does it need Wi-Fi?",
      "a": "Yes — setup and alerts run over Wi-Fi from the companion app."
    }
  ],
  "weddings": [
    {
      "q": "Can I order a different size?",
      "a": "Standard sizes are listed; contact the supplier from the product page for sizing help."
    }
  ],
  "hair": [
    {
      "q": "Can I style it with heat?",
      "a": "Synthetic pieces are heat-safe up to 180°C for gentle styling."
    }
  ],
  "business": [
    {
      "q": "Can I order in bulk?",
      "a": "Yes — use the Wholesale option or Request a quote for 20+ units."
    }
  ],
  "fabric": [
    {
      "q": "How much fabric do I get?",
      "a": "The cut length is stated in the product description."
    }
  ],
  "digital": [
    {
      "q": "How do I access it?",
      "a": "Access details are sent by message after ordering."
    }
  ],
  "food-service": [
    {
      "q": "Is it dishwasher safe?",
      "a": "Stainless steel items are dishwasher safe unless the description says otherwise."
    }
  ],
  "equipment": [
    {
      "q": "How much weight can it carry?",
      "a": "Load limits are stated in the description."
    }
  ],
  "renewable": [
    {
      "q": "Do I need anything else to use it?",
      "a": "It pairs with most charge controllers — check your setup before ordering."
    }
  ],
  "wholesale-packaging": [
    {
      "q": "Can I order in bulk?",
      "a": "Yes — use the Wholesale option or Request a quote for 20+ units."
    }
  ]
};
export const reviewsFor = (item) => productReviews[item.id] ?? reviews;
export const questionsFor = (item) => [
  ...(productQuestions[item.id] ?? []),
  ...(departmentQuestions[item.category] ?? []),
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

/* F2-01/F3-01: one central quantity cap — at most 99, at most the
   per-shopper limit, at most the stock. Stock is computed here with the
   same rule as discovery.js stockFor() (seller-stock override, then
   units/stock, then the catalogue default); suite-data.js cannot import
   stockFor() because discovery.js imports suite-data.js (circular). */
const stockValue = (item) => {
  if (!item) return 0;
  const overrides = read("seller-stock", {});
  return (
    overrides[item.id] ??
    item.units ??
    item.stock ??
    (Number(String(item.id).slice(-2)) % 8 === 0 ? 0 : 32)
  );
};
export function qtyCap(item) {
  if (!item) return 0;
  return Math.max(0, Math.min(99, item.maxPerShopper ?? 99, stockValue(item)));
}
/* Total units of one product held across all its variants, for the
   cross-variant cap. `entries` is any iterable of [cartKey, qty] pairs
   (suite.js's cart object entries or market.js's cart Map). */
export function cartProductTotal(item, entries) {
  if (!item) return 0;
  let total = 0;
  for (const [key, qty] of entries ?? [])
    if (cartItem(key) === item) total += qty;
  return total;
}
