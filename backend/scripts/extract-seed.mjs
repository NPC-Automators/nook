// Extracts seed data from the LIVE frontend modules — no invented data.
// Reads catalog.js (195 products), taxonomy.js (46 departments / 256 subs),
// suite-data.js (3 base stores + productReviews, the superset of
// data/extra-reviews.js — verified identical for the 104 extra products)
// and suite.js store-coupon constants (inlined below, with source noted).
// Run:  node scripts/extract-seed.mjs   (from backend/)
// Writes: seed-data.json
import { products } from "../../public/market-assets/catalog.js";
import { departments } from "../../public/market-assets/taxonomy.js";
import { stores, productReviews } from "../../public/market-assets/suite-data.js";
import { writeFileSync } from "node:fs";

const slug = (s) =>
  String(s)
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

// --- stores: baseStores from suite-data.js (id/name/city/focus/categories).
// Owner: the demo seller (demo-seller@nook.test) owns "urban"; the other two
// stores have no owner yet (owner resolved by e-mail in the Rust seeder).
const seedStores = stores.map((s) => ({
  id: s.id,
  slug: s.id,
  name: s.name,
  type: "marketplace",
  description: s.focus ?? null,
  address: s.city ?? null,
  status: "active",
  owner_email: s.id === "urban" ? "demo-seller@nook.test" : null,
  categories: s.categories ?? [],
}));

// storeFor() from suite-data.js: explicit seller, else category membership,
// else the first store (urban).
function storeFor(item) {
  return (
    seedStores.find((s) => s.id === item.seller) ||
    seedStores.find((s) => s.categories.includes(item.category)) ||
    seedStores[0]
  );
}

const seedProducts = products.map((p) => ({
  id: p.id,
  store_id: storeFor(p).id,
  category: p.category,
  sub: p.sub ?? null,
  name: p.name,
  description: p.description ?? "",
  price: p.price,
  original: p.original,
  discount: p.discount ?? 0,
  rating: p.rating ?? 0,
  reviews_count: p.reviews ?? 0,
  sold: p.sold ?? 0,
  stock: p.stock ?? 0,
  brand: p.brand ?? null,
  choice: Boolean(p.choice),
  free_shipping: Boolean(p.freeShipping),
  max_per_shopper: p.maxPerShopper ?? null,
  bundle_qty: p.bundle?.qty ?? null,
  bundle_unit: p.bundle?.unit ?? null,
  bundle_percent: p.bundle?.percent ?? null,
  image_path: `/market-assets/products/${p.id}.webp`,
  video_url: p.video ?? null,
  created_at: p.created ?? null,
  attributes: p.attributes ?? {},
  // Per-product coupon, as stored in the catalogue. Percent coupons pay
  // their percent (off forced to 0 — scan §1 bug #4); flat coupons pay off.
  coupon: p.coupon
    ? {
        code: p.coupon.code,
        kind: p.coupon.percent ? "percent" : "flat",
        percent: p.coupon.percent ?? 0,
        off: p.coupon.percent ? 0 : (p.coupon.off ?? 0),
        min_spend: p.coupon.min ?? 0,
        scope: "product",
      }
    : null,
}));

// --- coupons: NOOK10 + store coupons + per-product coupons.
// NOOK10: suite.js allCoupons() — 10%, cap ৳500 (NOOK10_CAP, suite-data.js).
// Store coupons: suite.js STORE_COUPONS — percent + min spend, no cap.
const seedCoupons = [
  { code: "NOOK10", kind: "percent", percent: 10, off: 0, min_spend: 0, scope: "sitewide", max_discount: 500, product_id: null, store_id: null },
  { code: "URBAN5", kind: "percent", percent: 5, off: 0, min_spend: 1000, scope: "store", max_discount: null, product_id: null, store_id: "urban" },
  { code: "FORMA8", kind: "percent", percent: 8, off: 0, min_spend: 1500, scope: "store", max_discount: null, product_id: null, store_id: "forma" },
  { code: "COMMON5", kind: "percent", percent: 5, off: 0, min_spend: 1000, scope: "store", max_discount: null, product_id: null, store_id: "common" },
  ...seedProducts
    .filter((p) => p.coupon)
    .map((p) => ({ ...p.coupon, max_discount: null, product_id: p.id, store_id: null })),
];

// --- categories: departments + subcategories as rows (parent = department).
const seedCategories = [];
for (const [id, name, subs] of departments) {
  seedCategories.push({ id, name, parent_id: null });
  for (const sub of subs.split("|")) {
    seedCategories.push({ id: `${id}-${slug(sub)}`, name: sub, parent_id: id });
  }
}

// --- reviews: suite-data.js productReviews (all 195 products, 370 reviews).
// Reviewer names are the frontend's sample names; user_id stays NULL
// (see migration 003) — these are imported samples, not real accounts.
const seedReviews = [];
for (const [productId, list] of Object.entries(productReviews)) {
  for (const r of list) {
    seedReviews.push({
      product_id: productId,
      rating: r.stars,
      title: r.title ?? null,
      body: r.copy ?? "",
      reviewer_name: r.name ?? null,
      created_at: r.date ?? null,
    });
  }
}

const out = {
  generated_from: ["catalog.js", "taxonomy.js", "suite-data.js (stores, productReviews)"],
  stores: seedStores.map(({ categories, ...s }) => s),
  categories: seedCategories,
  products: seedProducts,
  coupons: seedCoupons,
  reviews: seedReviews,
};
writeFileSync(new URL("../seed-data.json", import.meta.url), JSON.stringify(out, null, 2));
console.log(
  `stores=${out.stores.length} categories=${out.categories.length} ` +
    `(departments=${departments.length}) products=${out.products.length} ` +
    `coupons=${out.coupons.length} reviews=${out.reviews.length}`,
);
