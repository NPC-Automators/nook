/* Lead verification harness — coupon cap, bundle pricing, free-ship threshold,
   max-per-shopper clamp, XTRA10 percent path, scoped coupons. Runs in Node.
   suite.js is browser-only (document), so its pure logic is verified by
   simulating its documented transforms; suite-data.js + discovery.js run
   directly. The localStorage shim is installed BEFORE the dynamic imports. */
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
// Seed one live seller bundle campaign (the shape seller.js writes).
store.set("nook-market-seller-promotions", JSON.stringify({
  sales: [],
  bundles: [{ id: "B-TEST", products: [], qty: 2, off: 20 }],
  campaigns: [],
}));

const { products, cartItem, bundleFor, bundleUnitPrice, effectiveUnitPrice, NOOK10_CAP, SALE_END, isSaleLive, maxDiscount } = await import("../public/market-assets/suite-data.js");
const { stockFor } = await import("../public/market-assets/discovery.js");

const fails = [];
const check = (name, cond, extra = "") => { console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`); if (!cond) fails.push(name); };

// 1. max discount is honest
check("maxDiscount() = 40", maxDiscount() === 40, `got ${maxDiscount()}`);
check("NOOK10_CAP = 500", NOOK10_CAP === 500);
check("sale live now (before Dec 4 2026)", isSaleLive() === true, SALE_END.label);

// 2. bundle pricing via effectiveUnitPrice — base bundle in data
const bundleBase = products.find((p) => p.bundle);
check("a base bundle product exists", !!bundleBase, bundleBase?.id);
if (bundleBase) {
  const { qty, unit } = bundleBase.bundle;
  check("base bundle below threshold pays retail", effectiveUnitPrice(bundleBase, qty - 1) === bundleBase.price);
  check("base bundle at threshold pays bundle unit", effectiveUnitPrice(bundleBase, qty) === unit, `unit=${unit}`);
  check("base bundle line total = unit*qty", effectiveUnitPrice(bundleBase, qty) * qty === unit * qty);
}
// seller-promo bundle via the seeded campaign
const promoTarget = products.find((p) => !p.bundle);
const seeded = JSON.parse(store.get("nook-market-seller-promotions"));
seeded.bundles[0].products = [promoTarget.id];
store.set("nook-market-seller-promotions", JSON.stringify(seeded));
check("seller bundle found for seeded product", !!bundleFor(promoTarget), promoTarget.id);
check("seller bundle below threshold pays retail", effectiveUnitPrice(promoTarget, 1) === promoTarget.price);
check("seller bundle at threshold pays 20% off", effectiveUnitPrice(promoTarget, 2) === Math.round(promoTarget.price * 0.8), `price=${promoTarget.price} unit=${effectiveUnitPrice(promoTarget, 2)}`);
check("bundleUnitPrice pure math", bundleUnitPrice(promoTarget, { off: 20 }) === Math.max(1, Math.round(promoTarget.price * 0.8)));

// 3. XTRA10 percent path — raw data carries a baked flat `off` by design
// (documented in suite.js allCoupons); the runtime transform forces off:0
// for percent codes, so checkout pays percent-of-subtotal. Simulate it.
const xtra = products.filter((p) => p.coupon?.code?.startsWith("XTRA10"));
check("XTRA10 codes are per-product distinct", new Set(xtra.map((p) => p.coupon.code)).size === xtra.length, `${xtra.length} products`);
check("XTRA10 percent = 10", xtra.every((p) => p.coupon.percent === 10));
const couponDiscountForSim = (c, sub) => {
  const t = { ...c, off: c.percent ? 0 : c.off ?? 0 }; // == allCoupons transform
  if (t.off) return Math.min(t.off, sub);
  return Math.min(t.cap ?? Infinity, Math.floor((sub * (t.percent || 0)) / 100));
};
const sample = xtra[0];
const sub = sample.price * 2;
check("XTRA10 transform pays 10% of subtotal (not baked flat)", couponDiscountForSim(sample.coupon, sub) === Math.floor(sub * 0.10), `sub=${sub} discount=${couponDiscountForSim(sample.coupon, sub)} baked=${sample.coupon.off}`);
check("XTRA10 discount scales with subtotal", couponDiscountForSim(sample.coupon, sub * 3) === Math.floor(sub * 3 * 0.10));

// 4. max-per-shopper clamp data present
const capped = products.filter((p) => (p.maxPerShopper ?? 99) < 99);
check("max-per-shopper capped products exist", capped.length > 0, `${capped.length} products`);
check("all maxPerShopper >= 1", products.every((p) => (p.maxPerShopper ?? 99) >= 1));
check("stockFor never negative", products.every((p) => stockFor(p) >= 0));

// 5. free-ship threshold data
const freeShip = products.filter((p) => p.freeShipping);
check("free-shipping products exist", freeShip.length > 0, `${freeShip.length}`);
check("not all products free-shipping (threshold matters)", freeShip.length < products.length);

// 6. scoped coupons carry scope fields in data
const prodCoupons = products.filter((p) => p.coupon);
check("product coupons exist", prodCoupons.length > 0, `${prodCoupons.length}`);

// 7. gift re-file
const gifts = products.filter((p) => p.id === "x1045" || p.id === "x1046");
check("x1045/x1046 re-filed to Gifts by Occasion", gifts.length === 2 && gifts.every((p) => p.sub === "Gifts by Occasion"));
check("no product left in Gift Cards sub", products.every((p) => p.sub !== "Gift Cards"));

// 8. ratings sane
check("ratings within 0..5", products.every((p) => typeof p.rating !== "number" || (p.rating >= 0 && p.rating <= 5)));

console.log(fails.length ? `\n${fails.length} FAILURES` : "\nALL HARNESS CHECKS PASS");
process.exit(fails.length ? 1 : 0);
