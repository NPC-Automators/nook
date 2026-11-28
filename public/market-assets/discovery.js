import { departmentLabel, label } from "./store-language.js";
import { departments, departmentMap } from "./taxonomy.js";
import { esc, stores, read, bulkUnitPrice, products } from "./suite-data.js";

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
        `<option ${selected?.toLowerCase() === brand.toLowerCase() ? "selected" : ""}>${brand}</option>`,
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
/* Subcategory name matching. Fixed 2026-11-28 (scan slice 02): the old
   aliases cross-contaminated near-synonym subs — "sneakers" matched
   "sports shoes" and vice versa, so Sneakers (7) and Sport Shoes (8)
   showed nearly the same products; "shirts" matched "sweatshirt", so
   Shirts showed two Outerwear sweatshirts; "bedding" matched "bench", so
   Bedding showed a bedroom bench (Home Décor). "sneakers" is now
   sneaker|trainer only, "sport shoes" is "sports shoes" only, "shirts"
   is a word-boundary match (matches "t-shirt", not "sweatshirt"), and
   the "bench" alias is deleted — Bedding has no catalogue product. */
const aliases = {
  sneakers: "sneaker|trainer",
  "sport shoes": "sports shoes",
  "bags & handbags": "bag",
  "sarees & kurtas": "sari|kurta",
  shirts: "\\bshirt",
  "t-shirts & polos": "tee|polo|t-shirt",
  outerwear: "sweatshirt",
  headphones: "headband",
  "computer accessories": "card reader|laptop sleeve",
  makeup: "lipstick|shimmer",
  fragrance: "perfume",
  "nail care": "nail drill",
  tableware: "coaster",
  "home décor": "decorative|piggy bank",
};
/* Free-text query synonyms, grounded in catalogue evidence (2026-11-28):
   sari/saree (q=sari found 1, q=saree found 4), sneaker/trainer
   (q=trainers found 1, q=sneakers found 5), gym/fitness (the only Fitness
   product is a yoga mat), tv/television (q=television found 0),
   jewellery/jewelry (q=jewellery found 0), kurti/kurta, cellphone/mobile
   (q=cellphone found 0). */
const querySynonyms = {
  sari: ["saree"],
  saree: ["sari"],
  sneaker: ["trainer"],
  sneakers: ["trainers"],
  trainer: ["sneaker"],
  trainers: ["sneakers"],
  gym: ["fitness"],
  fitness: ["gym"],
  tv: ["television"],
  television: ["tv"],
  jewellery: ["jewelry"],
  jewelry: ["jewellery"],
  kurti: ["kurta"],
  kurta: ["kurti"],
  cellphone: ["mobile"],
  mobile: ["cellphone"],
};
/* Query/haystack normalisation: lower-case, accent-fold (NFD + strip
   combining marks, so "décor" matches "decor" on both query and haystack),
   drop apostrophes (straight and curly — taxonomy uses Women’s/Girls’/
   Children’s with U+2019) and hyphens, so "men's" matches "mens",
   "t-shirt" matches "tshirt", "wi-fi" matches "wifi". */
const normText = (value) =>
  String(value ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['’‘–—-]/g, "");
/* Deep attribute facets (same attr_<key> convention as the suite search
   view): values are validated against the catalogue so a junk URL value
   can never produce a silent 0-result filter. */
const attrValues = (key) => {
  const values = new Set();
  for (const item of products) {
    const value = (item.attributes || {})[key];
    if (value) values.add(value);
  }
  return values;
};
export function attrState(params) {
  const attrs = {};
  for (const [key, value] of params.entries()) {
    if (!key.startsWith("attr_") || !value) continue;
    const attr = key.slice(5);
    const hit = [...attrValues(attr)].find(
      (v) => v.toLowerCase() === value.toLowerCase(),
    );
    if (!hit) continue;
    attrs[attr] ??= [];
    if (!attrs[attr].includes(hit)) attrs[attr].push(hit);
  }
  for (const list of Object.values(attrs)) list.sort();
  return attrs;
}
/* Attribute facet groups for the current department (top 8 values per key
   by product count, plus any already-selected value with its real count),
   keys ordered by coverage. "deals"/"all" scope to the whole catalogue. */
export function attrOptions(department, selected = {}) {
  const pool =
    department && department !== "all" && department !== "deals"
      ? products.filter((item) => item.category === department)
      : products;
  const keys = [
    ...new Set(pool.flatMap((item) => Object.keys(item.attributes || {}))),
  ];
  return keys
    .map((key) => {
      const counts = new Map();
      for (const item of pool) {
        const value = (item.attributes || {})[key];
        if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
      }
      const top = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8);
      for (const value of selected[key] ?? [])
        if (value && !top.some(([v]) => v === value))
          top.push([value, counts.get(value) ?? 0]);
      return {
        key,
        values: top.map(([value, count]) => ({ value, count })),
      };
    })
    .filter((group) => group.values.length)
    .sort(
      (a, b) =>
        b.values.reduce((n, v) => n + v.count, 0) -
        a.values.reduce((n, v) => n + v.count, 0),
    );
}
export function searchState(params) {
  const cat = params.get("department");
  const minRaw = number(params.get("min"));
  const maxRaw = number(params.get("max"));
  const brandRaw = (params.get("brand") || "").slice(0, 30);
  return {
    category: known.has(cat) || cat === "deals" ? cat : "all",
    sub: departmentMap[cat]?.children.includes(params.get("sub"))
      ? params.get("sub")
      : "",
    query: (params.get("q") || "").slice(0, 140),
    order: sorting.includes(params.get("sort"))
      ? params.get("sort")
      : ({ best: "best", new: "new" }[params.get("feed")] ?? "featured"),
    /* A reversed range (?min=5000&max=1000) used to return 0 results; swap
       it like applyFilters already does for the facet form. */
    min:
      minRaw !== "" && maxRaw !== ""
        ? Math.min(minRaw, maxRaw)
        : minRaw,
    max:
      minRaw !== "" && maxRaw !== ""
        ? Math.max(minRaw, maxRaw)
        : maxRaw,
    rating: [4, 5].includes(Number(params.get("rating")))
      ? Number(params.get("rating"))
      : 0,
    /* Unknown brands used to filter to 0 results while the Brand select
       showed "All brands". Drop them and normalise to catalogue casing so
       the select marks the active brand. */
    brand:
      brands.find((b) => b.toLowerCase() === brandRaw.toLowerCase()) ?? "",
    seller: stores.find((s) => s.id === params.get("seller"))?.id ?? "",
    bulk: params.get("mode") === "bulk",
    deal: params.get("deals") === "1",
    stock: params.get("stock") === "1",
    page: Math.max(1, Math.trunc(Number(params.get("page"))) || 1),
    attrs: attrState(params),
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
  for (const [key, values] of Object.entries(state.attrs ?? {}))
    for (const value of values) params.append("attr_" + key, value);
  return params.size ? "?" + params + "#catalogue" : "/#catalogue";
}
export function searchFilters(state) {
  const opts = departments
    .map(
      ([id, name], index) =>
        `<option value="${id}" ${state.category === id ? "selected" : ""}>${esc(departmentLabel(name, index))}</option>`,
    )
    .join("");
  /* Deep attribute facets (colour, material, …), scoped to the current
     department like the suite search view. New 2026-11-28: the home
     catalogue previously had no attribute facets at all. */
  const attrHtml = attrOptions(state.category, state.attrs ?? {})
    .map(
      ({ key, values }) =>
        `<fieldset><legend>${esc(key[0].toUpperCase() + key.slice(1))}</legend>${values
          .map(
            ({ value, count }) =>
              `<label class="facet-check"><input type="checkbox" name="attr_${esc(key)}" value="${esc(value)}" ${(state.attrs?.[key] ?? []).includes(value) ? "checked" : ""}> ${esc(value)} (${count})</label>`,
          )
          .join("")}</fieldset>`,
    )
    .join("");
  return `<div class="small-heading"><h3>${label("Filters")}</h3><button type="button" class="text-button" data-search-clear>${label("Clear")}</button></div>
 <label>${label("Department")}<select name="department"><option value="all">${label("All departments")}</option><option value="deals" ${state.category === "deals" ? "selected" : ""}>${label("Today’s deals")}</option>${opts}</select></label>
 <label>${label("Brand")}<select name="brand"><option value="">${label("All brands")}</option>${brandOptions(state.brand)}</select></label>
 <label>${label("Seller")}<select name="seller"><option value="">${label("All sellers")}</option>${stores.map((s) => `<option value="${s.id}" ${s.id === state.seller ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select></label>
 <label>${label("Customer rating")}<select name="rating"><option value="0">${label("Any rating")}</option><option value="4" ${state.rating === 4 ? "selected" : ""}>${label("4 stars & up")}</option><option value="5" ${state.rating === 5 ? "selected" : ""}>${label("5 stars")}</option></select></label>
 <fieldset><legend>${label("Price (BDT)")}</legend><div class="range-input"><input aria-label="${label("Minimum price")}" name="min" min="0" type="number" placeholder="${label("Min")}" value="${state.min}"><input aria-label="${label("Maximum price")}" name="max" min="0" type="number" placeholder="${label("Max")}" value="${state.max}"></div></fieldset>${attrHtml}
 <label class="facet-check"><input type="checkbox" name="deal" ${state.deal ? "checked" : ""}> ${label("On sale")}</label>
 <label class="facet-check"><input type="checkbox" name="stock" ${state.stock ? "checked" : ""}> ${label("In stock")}</label><button class="solid">${label("Apply filters")}</button>`;
}
export function applyFilters(state, form) {
  const f = new FormData(form),
    min = number(f.get("min")),
    max = number(f.get("max"));
  /* Validate the department (a tampered form value used to filter to
     0 results) and the rating (only 4/5 exist, like searchState). */
  const department = ["all", "deals", ...known].includes(f.get("department"))
    ? f.get("department")
    : state.category;
  const changed = department !== state.category;
  const rating = [4, 5].includes(Number(f.get("rating")))
    ? Number(f.get("rating"))
    : 0;
  /* Attribute facets from the form (attr_<key> checkboxes, OR within a
     key). A department change resets them: the new department's values
     differ. */
  const attrs = {};
  for (const [key, value] of f.entries()) {
    if (!key.startsWith("attr_") || !value) continue;
    const attr = key.slice(5);
    const hit = [...attrValues(attr)].find(
      (v) => v.toLowerCase() === String(value).toLowerCase(),
    );
    if (!hit) continue;
    attrs[attr] ??= [];
    if (!attrs[attr].includes(hit)) attrs[attr].push(hit);
  }
  return {
    ...state,
    category: department,
    sub: changed ? "" : state.sub,
    attrs: changed ? {} : attrs,
    seller: f.get("seller"),
    brand: f.get("brand"),
    rating,
    min: min !== "" && max !== "" ? Math.min(min, max) : min,
    max: min !== "" && max !== "" ? Math.max(min, max) : max,
    deal: f.has("deal"),
    stock: f.has("stock"),
    page: 1,
  };
}
/* Catalogue rating blended with reviews the shopper wrote in this browser:
   the catalogue value is weighted by its review total (at least 1), each
   local review counts once. A listing with no catalogue rating takes the
   mean of the local reviews; with no reviews at all the old behaviour
   (catalogue rating, or the synthetic fallback) is unchanged. */
export const ratingFor = (product) => {
  const base =
    typeof product.rating === "number"
      ? product.rating
      : product.seller
        ? 0
        : 4.2 + (Number(product.id.slice(-2)) % 9) / 10;
  const mine = read("reviews", []).filter((r) => r.item === product.id);
  if (!mine.length) return base;
  if (!base) return Math.round((mine.reduce((s, r) => s + r.stars, 0) / mine.length) * 10) / 10;
  const weight = Math.max(1, typeof product.reviews === "number" ? product.reviews : 1);
  return Math.round(((base * weight + mine.reduce((s, r) => s + r.stars, 0)) / (weight + mine.length)) * 10) / 10;
};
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
  /* Free-text tokens match a normalised haystack (brand, description,
     department display name and attribute values included — previously
     only name, seller, category id and sub were searched, so "suede"
     found 0, "cotton" found 1, "shoes" found 4 of 10 footwear items and
     "electronics" found 0). Synonyms apply per token. */
  const tokens = normText(state.query).split(/\s+/).filter(Boolean);
  const stock = read("seller-stock", {});
  const resultPrice = (item) => state.bulk ? bulkUnitPrice(item, 20) : item.price;
  const items = products.filter((item) => {
    const name = item.name.toLowerCase(),
      seller = sellerOf(item);
    const haystack = normText(
      `${name} ${seller.name} ${item.category} ${departmentMap[item.category]?.name ?? ""} ${item.brand ?? ""} ${item.description ?? ""} ${Object.values(item.attributes ?? {}).join(" ")} ${item.sub ?? ""}`,
    );
    /* Word matching (haystack split on non-alphanumerics, so "Black/White"
       yields "black" + "white"): exact match, singular/plural stems
       ("dog"/"dogs", "mens"/"men"), or a shared prefix of ≥4 chars
       ("sneaker"/"sneakers", "dress"/"dresses"). The ≥4 floor matters:
       with plain prefix matching, q=car matched every description
       containing "care"/"card" (29 results) and q=gym matched "fit"
       via the fitness synonym; with plain substring matching, q=mens
       returned 20, incl. all 9 women's items ("womens" contains
       "mens"). */
    const haystackWords = haystack.split(/[^a-z0-9]+/).filter(Boolean);
    const stem = (w) =>
      w.length > 1 && w.endsWith("s") ? w.slice(0, -1) : w;
    const wordHit = (word) =>
      haystackWords.some(
        (hay) =>
          hay === word ||
          stem(hay) === stem(word) ||
          (Math.min(hay.length, word.length) >= 4 &&
            (hay.startsWith(word) || word.startsWith(hay))),
      );
    return (
      (state.category === "all" ||
        (state.category === "deals"
          ? item.discount >= 25
          : item.category === state.category)) &&
      (!matchSub || item.sub === subExact || matchSub.test(name)) &&
      tokens.every(
        (token) =>
          wordHit(token) ||
          (querySynonyms[token] ?? []).some((alt) => wordHit(alt)),
      ) &&
      Object.entries(state.attrs ?? {}).every(
        ([key, values]) =>
          !values.length ||
          values.some(
            (value) =>
              String((item.attributes ?? {})[key] ?? "").toLowerCase() ===
              value.toLowerCase(),
          ),
      ) &&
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
/* Result count per (department, subcategory) using the same matching as
   findResults. Renderers (department page sub-chips, mega-menu flyout,
   category directory) should hide subcategories with 0 results instead
   of linking to a 0-result dead end — 149 of 256 subs are empty in the
   current catalogue (verified 2026-11-28; see scan/nook/02-search-category.md
   for the full list). Key format: `${department}|${sub}`. */
export function subResultCounts(products, sellerOf) {
  const counts = new Map();
  for (const [dept, , children] of departments)
    for (const sub of children.split("|")) {
      const state = searchState(
        new URLSearchParams(
          `department=${dept}&sub=${encodeURIComponent(sub)}`,
        ),
      );
      counts.set(`${dept}|${sub}`, findResults(products, state, sellerOf).total);
    }
  return counts;
}
