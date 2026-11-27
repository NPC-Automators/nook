import { departmentLabel, label } from "./store-language.js";
import { departments, departmentMap } from "./taxonomy.js";
import { esc, stores, read, bulkUnitPrice } from "./suite-data.js";

const known = new Set(departments.map(([id]) => id));
const brands = [
  "3Musks Grocery",
  "5 Core",
  "8th Street",
  "94MER",
  "Adidas",
  "Alfa Laval",
  "Alpen",
  "Amazon",
  "Ames True Temper",
  "Apna Supermarkt",
  "Arrow",
  "ArtZone",
  "Ashley Furniture",
  "Asiati",
  "Australia - Di Pacci",
  "AutoGrip",
  "Avast",
  "B R ENTERPRISES",
  "Bachat Dukan",
  "Bachmann",
  "Baggit",
  "Blaupunkt",
  "BookHouse",
  "BrightLite",
  "Buckaroo",
  "buy2fix",
  "Bwitch",
  "Casio",
  "CCL Security Products",
  "CineHome",
  "Clarke & Clarke",
  "Colorbar",
  "CuddleCo",
  "David",
  "Disney",
  "Diva",
  "DKNY",
  "Dominant",
  "Edmund Optics",
  "EE SCHENCK COMPANY",
  "EnjoyPro",
  "Fabindia",
  "FabricHouse",
  "Fahrradzubehor.de",
  "Fila",
  "FNF",
  "Fossil",
  "Foxx Life Sciences",
  "Freepik",
  "Freestyle",
  "French Connection",
  "GambleNeeds",
  "GamePro",
  "Garmin",
  "Gas",
  "Gay Lea",
  "GearMustHave",
  "GED",
  "GiftNest",
  "Gini",
  "Giorgio",
  "GreenThumb",
  "hairbs",
  "HairLuxe",
  "HomeNest",
  "HP",
  "HYPER FX",
  "IDshop",
  "Image",
  "Inkfruit",
  "IPU",
  "JBL",
  "Jealous",
  "Kiara",
  "KidzNest",
  "KMT",
  "KraftHaat",
  "Lego",
  "LiftPro",
  "Logitech",
  "LOTZON",
  "Lucera",
  "MagniGift",
  "Manchester",
  "MeddeyGo.com",
  "MediCheck",
  "MelodySusie",
  "Metagenics",
  "Milwaukee",
  "MixerRemix",
  "Mud Pie",
  "NEO Digital",
  "NGK",
  "Nike",
  "Nook Basics",
  "Nova",
  "Novara Shop",
  "NutriFarm",
  "Obeid.Shop",
  "P Graham Dunn",
  "PackPro",
  "Palm",
  "PaperLine",
  "PATIKIL",
  "PawCounter.com",
  "Peak Crusher Parts",
  "Peter",
  "Peter England",
  "PetPals",
  "PHOFAY",
  "Phonesmark",
  "PocketMate",
  "Police",
  "Porrini",
  "Prince Lionheart",
  "Profi Color",
  "Puma",
  "Pure Homewares",
  "ReadMate",
  "Rhino-Rack",
  "Rocky S",
  "SafeHand",
  "Samsung",
  "SecureCam",
  "ServeWell",
  "shopatneem",
  "Skagen",
  "Skateboard",
  "SkillNest",
  "SkyTrek",
  "SOG",
  "Solar Technology",
  "Sony",
  "SoundWave",
  "STARS",
  "Steuarts",
  "SunVolt",
  "Tbrand",
  "The Happy Pet Store",
  "Titan",
  "TrailPeak",
  "Turtle",
  "United",
  "Vans",
  "Verkada",
  "Vishudh",
  "W",
  "Walthers",
  "WebSpareParts",
  "WiiM",
  "Wildtrak",
  "Windlass",
  "World Centric®",
  "ZONESUN",
];
const brandOptions = (selected) =>
  brands
    .map(
      (brand) =>
        `<option ${selected === brand ? "selected" : ""}>${brand}</option>`,
    )
    .join("");
const sorting = [
  "featured",
  "low",
  "high",
  "discount",
  "best",
  "new",
  "rating",
];
const size = 18;
const aliases = {
  sneakers: "sneaker|trainers|sports shoes|slip-ons",
  "sport shoes": "sneaker|trainer|sports shoes",
  "bags & handbags": "bag",
  "sarees & kurtas": "sari|kurta",
  shirts: "shirt",
  "t-shirts & polos": "tee|polo|t-shirt",
  outerwear: "sweatshirt",
  headphones: "headband",
  "computer accessories": "card reader|laptop sleeve",
  makeup: "lipstick|shimmer",
  fragrance: "perfume",
  "nail care": "nail drill",
  bedding: "bench",
  tableware: "coaster",
  "home décor": "decorative|piggy bank",
};
export function searchState(params) {
  const cat = params.get("department");
  return {
    category: known.has(cat) || cat === "deals" ? cat : "all",
    sub: departmentMap[cat]?.children.includes(params.get("sub"))
      ? params.get("sub")
      : "",
    query: (params.get("q") || "").slice(0, 140),
    order: sorting.includes(params.get("sort"))
      ? params.get("sort")
      : ({ best: "best", new: "new" }[params.get("feed")] ?? "featured"),
    min: number(params.get("min")),
    max: number(params.get("max")),
    rating: [4, 5].includes(Number(params.get("rating")))
      ? Number(params.get("rating"))
      : 0,
    brand: (params.get("brand") || "").slice(0, 30),
    seller: stores.find((s) => s.id === params.get("seller"))?.id ?? "",
    bulk: params.get("mode") === "bulk",
    deal: params.get("deals") === "1",
    stock: params.get("stock") === "1",
    page: Math.max(1, Math.trunc(Number(params.get("page"))) || 1),
  };
}
const number = (value) =>
  value === null || value === "" || !Number.isFinite(Number(value))
    ? ""
    : Math.max(0, Number(value));
export function urlState(state) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries({
    q: state.query,
    department: state.category === "all" ? "" : state.category,
    sub: state.sub,
    sort: state.order === "featured" ? "" : state.order,
    min: state.min,
    max: state.max,
    rating: state.rating || "",
    seller: state.seller,
    brand: state.brand,
    mode: state.bulk ? "bulk" : "",
    deals: state.deal ? "1" : "",
    stock: state.stock ? "1" : "",
    page: state.page > 1 ? state.page : "",
  }))
    if (value !== "") params.set(key, value);
  return params.size ? "?" + params + "#catalogue" : "/#catalogue";
}
export function searchFilters(state) {
  const opts = departments
    .map(
      ([id, name], index) =>
        `<option value="${id}" ${state.category === id ? "selected" : ""}>${esc(departmentLabel(name, index))}</option>`,
    )
    .join("");
  return `<div class="small-heading"><h3>${label("Filters")}</h3><button type="button" class="text-button" data-search-clear>${label("Clear")}</button></div>
 <label>${label("Department")}<select name="department"><option value="all">${label("All departments")}</option>${opts}</select></label>
 <label>${label("Brand")}<select name="brand"><option value="">${label("All brands")}</option>${brandOptions(state.brand)}</select></label>
 <label>${label("Seller")}<select name="seller"><option value="">${label("All sellers")}</option>${stores.map((s) => `<option value="${s.id}" ${s.id === state.seller ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select></label>
 <label>${label("Customer rating")}<select name="rating"><option value="0">${label("Any rating")}</option><option value="4" ${state.rating === 4 ? "selected" : ""}>${label("4 stars & up")}</option><option value="5" ${state.rating === 5 ? "selected" : ""}>${label("5 stars")}</option></select></label>
 <fieldset><legend>${label("Price (BDT)")}</legend><div class="range-input"><input aria-label="${label("Minimum price")}" name="min" min="0" type="number" placeholder="${label("Min")}" value="${state.min}"><input aria-label="${label("Maximum price")}" name="max" min="0" type="number" placeholder="${label("Max")}" value="${state.max}"></div></fieldset>
 <label class="facet-check"><input type="checkbox" name="deal" ${state.deal ? "checked" : ""}> ${label("On sale")}</label>
 <label class="facet-check"><input type="checkbox" name="stock" ${state.stock ? "checked" : ""}> ${label("In stock")}</label><button class="solid">${label("Apply filters")}</button>`;
}
export function applyFilters(state, form) {
  const f = new FormData(form),
    min = number(f.get("min")),
    max = number(f.get("max"));
  return {
    ...state,
    category: f.get("department"),
    sub: f.get("department") === state.category ? state.sub : "",
    seller: f.get("seller"),
    brand: f.get("brand"),
    rating: Number(f.get("rating")),
    min: min !== "" && max !== "" ? Math.min(min, max) : min,
    max: min !== "" && max !== "" ? Math.max(min, max) : max,
    deal: f.has("deal"),
    stock: f.has("stock"),
    page: 1,
  };
}
export const ratingFor = (product) =>
  typeof product.rating === "number"
    ? product.rating
    : product.seller
      ? 0
      : 4.2 + (Number(product.id.slice(-2)) % 9) / 10;
export const salesFor = (product) =>
  typeof product.sold === "number"
    ? product.sold
    : product.seller
      ? 0
      : 30 + (Number(product.id.slice(1)) % 300);
export const stockFor = (product, overrides = read("seller-stock", {})) =>
  overrides[product.id] ??
  product.units ??
  product.stock ??
  (Number(product.id.slice(-2)) % 8 === 0 ? 0 : 32);
export const available = (product) => product.published !== false && stockFor(product) > 0;
export function findResults(products, state, sellerOf) {
  const sub = state.sub.toLowerCase();
  const subExact = state.sub;
  const matchSub = sub
    ? new RegExp(
        aliases[sub] ??
          sub.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/s$/, ""),
        "i",
      )
    : null;
  const tokens = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const stock = read("seller-stock", {});
  const resultPrice = (item) => state.bulk ? bulkUnitPrice(item, 20) : item.price;
  const items = products.filter((item) => {
    const name = item.name.toLowerCase(),
      seller = sellerOf(item);
    const haystack =
      `${name} ${seller.name} ${item.category} ${item.sub ?? ""}${name.includes("headband") ? " headphones audio" : ""}`.toLowerCase();
    return (
      (state.category === "all" ||
        (state.category === "deals"
          ? item.discount >= 25
          : item.category === state.category)) &&
      (!matchSub || item.sub === subExact || matchSub.test(name)) &&
      tokens.every((token) => haystack.includes(token)) &&
      (!state.seller || seller.id === state.seller) &&
      (!state.brand ||
        (item.brand ?? "").toLowerCase() === state.brand.toLowerCase() ||
        name.startsWith(state.brand.toLowerCase() + " ")) &&
      (!state.rating || ratingFor(item) >= state.rating) &&
      (state.min === "" || resultPrice(item) >= state.min) &&
      (state.max === "" || resultPrice(item) <= state.max) &&
      (!state.deal || item.discount > 0) &&
      (!state.stock || stockFor(item, stock) > 0)
    );
  });
  const comparators = {
    low: (a, b) => resultPrice(a) - resultPrice(b),
    high: (a, b) => resultPrice(b) - resultPrice(a),
    discount: (a, b) => b.discount - a.discount,
    best: (a, b) => salesFor(b) - salesFor(a),
    new: (a, b) =>
      String(b.created || "").localeCompare(String(a.created || "")),
    rating: (a, b) => ratingFor(b) - ratingFor(a),
  };
  if (comparators[state.order]) items.sort(comparators[state.order]);
  const pages = Math.max(1, Math.ceil(items.length / size));
  state.page = Math.min(state.page, pages);
  const start = (state.page - 1) * size;
  return {
    total: items.length,
    pages,
    start,
    rows: items.slice(start, start + size),
  };
}
export function pageLinks(state, pages) {
  if (pages <= 1) return "";
  return [
    state.page > 1
      ? `<a href="${esc(urlState({ ...state, page: state.page - 1 }))}" data-result-page="${state.page - 1}">‹ Previous</a>`
      : "",
    ...Array.from(
      { length: pages },
      (_, i) =>
        `<a href="${esc(urlState({ ...state, page: i + 1 }))}" data-result-page="${i + 1}" aria-current="${state.page === i + 1 ? "page" : "false"}">${i + 1}</a>`,
    ),
    state.page < pages
      ? `<a href="${esc(urlState({ ...state, page: state.page + 1 }))}" data-result-page="${state.page + 1}">Next ›</a>`
      : "",
  ].join("");
}
