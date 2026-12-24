import { label, t, displayNumber, bnDigits } from "./store-language.js";
import { departments, departmentMap, normalizeApiDepartments, applyApiDepartments, apiSubCounts } from "./taxonomy.js";
import { esc, stores, read, bulkUnitPrice, products, ensureCatalog, storeFor, isCatalogLoaded } from "./suite-data.js";
import { getApi, noteApiError, fetchCatalogPage, PRICE_CAP } from "./catalog.js";
import { fetchCategoryAttributes, attrLabel, optionLabel } from "./product-upload.js";

const known = new Set(departments.map(([id]) => id));
/* Homepage rebuild (2026-12-06): the reference nav groups several
   real departments under one label (Fashion = women's + men's +
   footwear + kids' fashion; Electronics = tech + phones + computers
   + gaming; Home & Living = home + furniture + lighting + garden;
   Beauty & Health = beauty + health). The backend list endpoint
   takes one department, so a group can never go through the API —
   findResults()/findResultsRemote() run groups over the hydrated
   catalogue instead (see needsHydrated below). Group ids are real
   URL departments (?department=fashion) and parse in searchState. */
export const categoryGroups = {
  electronics: ["tech", "phones", "computers", "gaming"],
  fashion: ["women", "men", "footwear", "girls", "boys"],
  "home-living": ["home", "furniture", "lighting", "garden"],
  "beauty-health": ["beauty", "health"],
};
const groupIds = new Set(Object.keys(categoryGroups));
export const isCategoryGroup = (id) => groupIds.has(id);
export const groupDepartments = (id) => categoryGroups[id] ?? null;
/* NO DEMO DATA: no hardcoded brand list. Brands come only from the
   live catalogue (GET /products via ensureCatalog) — refreshBrands()
   fills this array after hydration; until then it is empty and the
   Brand filter offers no options. */
export const brands = [];
/* P2 search consistency: " Nike ", "Nike" and "Nike  Air" vs
   "Nike Air" used to split into separate brand options with split
   counts. Brand identity is the whitespace-collapsed, lower-cased
   name everywhere (list, counts, URL param, checked state). */
export const brandDisplay = (brand) => String(brand ?? "").trim().replace(/\s+/g, " ");
export const brandKey = (brand) => brandDisplay(brand).toLowerCase();
export function refreshBrands() {
  brands.length = 0;
  const seen = new Map();
  for (const item of products) {
    const display = brandDisplay(item.brand);
    if (display && !seen.has(brandKey(display))) seen.set(brandKey(display), display);
  }
  brands.push(...[...seen.values()].sort());
  return brands;
}
export async function fetchBrands() {
  await ensureCatalog();
  return refreshBrands();
}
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
  /* Loop 15 FE-1: word boundaries — bare "ring" matched every
     earring (Rings showed 13 earrings + 3 rings) and bare "bag"
     matched the Baggit brand. */
  rings: "\\brings?\\b",
  earrings: "\\bearrings?\\b",
  "bags & handbags": "\\bbags?\\b|handbags?|wallets?",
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
    if (!/^[\w][\w -]*$/.test(attr)) continue;
    /* Server attribute filter (?attr_<code>=<value>): the catalogue
       list rows carry no attributes to validate against, so the
       value passes through and the API decides what matches. Legacy
       keys still normalise to catalogue casing when known. */
    const hit = [...attrValues(attr)].find(
      (v) => v.toLowerCase() === value.toLowerCase(),
    ) ?? value;
    attrs[attr] ??= [];
    if (!attrs[attr].includes(hit)) attrs[attr].push(hit);
  }
  for (const list of Object.values(attrs)) list.sort();
  return attrs;
}
/* Filterable category attributes for the facet rail (2026-12-20).
   searchFilters() is synchronous, so the schema is cached per
   department and patched into the painted facet form when it lands;
   later renders include it directly. */
const attrFacetCache = new Map();
function attrFacetGroups(state) {
  const dept = state.category;
  if (!dept || dept === "all" || dept === "deals" || isCategoryGroup(dept)) return "";
  const cached = attrFacetCache.get(dept);
  if (cached === undefined) {
    attrFacetCache.set(dept, null);
    void fetchCategoryAttributes(dept).then((attrs) => {
      const filterable = (attrs ?? []).filter((a) => a.filterable && a.options.length);
      attrFacetCache.set(dept, filterable);
      if (!filterable.length || typeof document === "undefined") return;
      document.querySelectorAll("form.search-facets").forEach((form) => {
        if (form.querySelector("[data-attr-facets]")) return;
        const holder = document.createElement("div");
        holder.dataset.attrFacets = dept;
        holder.innerHTML = attrFacetHTML(filterable, state);
        const price = form.querySelector(".facet-price");
        if (price) form.insertBefore(holder, price); else form.appendChild(holder);
      });
    });
    return "";
  }
  if (!cached?.length) return "";
  return `<div data-attr-facets="${esc(dept)}">${attrFacetHTML(cached, state)}</div>`;
}
function attrFacetHTML(attrs, state) {
  return attrs.map((a) => `<details class="facet-group" open><summary>${esc(attrLabel(a))}</summary><div class="facet-options">${[
    `<label class="facet-radio"><input type="radio" name="attr_${esc(a.code)}" value="" ${!(state.attrs?.[a.code] ?? []).length ? "checked" : ""}> ${label("All")}</label>`,
    ...a.options.map((o) => `<label class="facet-radio"><input type="radio" name="attr_${esc(a.code)}" value="${esc(o.value_en)}" ${(state.attrs?.[a.code] ?? []).includes(o.value_en) ? "checked" : ""}> ${esc(optionLabel(o))}</label>`),
  ].join("")}</div></details>`).join("");
}
/* PK-C (Phase 2, Wave 2 slot 1): per-category filter sets, in the
   verbatim AliExpress group order where a live list was recorded
   (reports 23/29). Groups render only when the catalogue carries a
   matching attribute key — options are never invented. Departments
   without a recorded set fall back to catalogue keys ordered by
   coverage (the pre-PK-C behaviour). attrGroupsFor() returns:
   - an array of group labels (ordered) for a recorded set,
   - [] for generic-only (Jewelry / accessories, and the
     "Casual & Day Dresses" sub — report 29 §2.3: it DROPS all
     Women's attribute groups, only the 3 generic groups remain),
   - null for unrecorded departments (coverage fallback).
   "Deals & discounts", "Quality & trust" and "Price" are the generic
   groups and are always rendered separately by searchFilters(); they
   are listed here only where the live order puts them first. */
export const CATEGORY_FILTER_GROUPS = {
  /* Women's Clothing — verbatim order, report 29 §2. */
  women: [
    "Deals & discounts", "Quality & trust", "Style", "Standard Size",
    "Pattern", "Fabric Type", "Decoration", "Pattern Type", "Event",
    "Material", "Main color", "Neckline", "Collar", "Location",
    "Category", "Fabric Material Composition", "Sleeve Style",
    "Thickness", "Elasticity", "Crowd", "Target User", "Release Date",
    "Price",
  ],
  /* Electronics / Headphones — report 23 §6 (Charging Method,
     Bluetooth Version, Season kept) + report 16 S-19 order for the
     Ear Buds search groups. */
  tech: [
    "Deals & discounts", "Quality & trust", "Charging Method",
    "Bluetooth Version", "Season", "Sensitivity", "Material",
    "Main color", "Style", "Package List", "Event",
    "Vocalism Principle", "Connectivity", "Certification",
    "Connectors", "Location", "Crowd", "Audio Channel", "Price",
  ],
};
export function attrGroupsFor(department, sub = "") {
  if (sub === "Casual & Day Dresses") return [];
  if (department === "accessories") return [];
  return CATEGORY_FILTER_GROUPS[department] ?? null;
}
/* Map a verbatim AliExpress group label to a catalogue attribute key.
   Tries the lower-cased label, then "&"→"and", then a trailing-"s"
   singular. Returns "" when the catalogue carries no such key. */
const groupKeyFor = (groupLabel, poolKeys) => {
  const norm = (s) => s.toLowerCase().trim();
  const candidates = [
    norm(groupLabel),
    norm(groupLabel).replace(/ & /g, " and "),
    norm(groupLabel).replace(/s$/, ""),
  ];
  return candidates.find((c) => poolKeys.includes(c)) ?? "";
};
/* Attribute facet groups for the current department (top 8 values per key
   by product count, plus any already-selected value with its real count).
   Recorded sets order the groups verbatim; unrecorded departments keep
   the old coverage order. "deals"/"all" scope to the whole catalogue. */
export function attrOptions(department, selected = {}, sub = "") {
  const pool =
    department && department !== "all" && department !== "deals"
      ? products.filter((item) => item.category === department)
      : products;
  const poolKeys = [
    ...new Set(pool.flatMap((item) => Object.keys(item.attributes || {}))),
  ];
  const groups = attrGroupsFor(department, sub);
  const countsFor = (key) => {
    const counts = new Map();
    for (const item of pool) {
      const value = (item.attributes || {})[key];
      if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return counts;
  };
  const build = (key, groupLabel) => {
    const counts = countsFor(key);
    const top = [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8);
    for (const value of selected[key] ?? [])
      if (value && !top.some(([v]) => v === value))
        top.push([value, counts.get(value) ?? 0]);
    if (!top.length) return null;
    return {
      key,
      label: groupLabel ?? key[0].toUpperCase() + key.slice(1),
      values: top.map(([value, count]) => ({ value, count })),
    };
  };
  if (groups === null) {
    return poolKeys
      .map((key) => build(key))
      .filter(Boolean)
      .sort(
        (a, b) =>
          b.values.reduce((n, v) => n + v.count, 0) -
          a.values.reduce((n, v) => n + v.count, 0),
      );
  }
  const ordered = [];
  for (const groupLabel of groups) {
    const key = groupKeyFor(groupLabel, poolKeys);
    if (!key) continue;
    const built = build(key, groupLabel);
    if (built) ordered.push(built);
  }
  /* Any catalogue key not in the recorded set appends after it, by
     coverage — the recorded order is authoritative, not exclusive. */
  const seen = new Set(ordered.map((g) => g.key));
  const extra = poolKeys
    .filter((key) => !seen.has(key))
    .map((key) => build(key))
    .filter(Boolean)
    .sort(
      (a, b) =>
        b.values.reduce((n, v) => n + v.count, 0) -
        a.values.reduce((n, v) => n + v.count, 0),
    );
  return [...ordered, ...extra];
}
/* PK-C: price presets (AliExpress-style ranges, BDT). "all" = no preset;
   applyFilters() maps a chosen preset onto min/max, overriding the
   typed inputs. */
export const PRICE_PRESETS = [
  { value: "all", label: "All prices", min: "", max: "" },
  { value: "0-500", label: "Under ৳500", min: "", max: 500 },
  { value: "500-1000", label: "৳500 – ৳1,000", min: 500, max: 1000 },
  { value: "1000-2000", label: "৳1,000 – ৳2,000", min: 1000, max: 2000 },
  { value: "2000-5000", label: "৳2,000 – ৳5,000", min: 2000, max: 5000 },
  { value: "5000-", label: "Above ৳5,000", min: 5000, max: "" },
];
export const pricePresetFor = (min, max) =>
  PRICE_PRESETS.find((p) => String(p.min) === String(min ?? "") && String(p.max) === String(max ?? ""))?.value ?? "all";
/* ---- Subcategory id ↔ name (FE-1, 2026-11-29) ----
   Seller-created products store the subcategory ID in `sub`
   ("footwear-sneakers") — the seller API validates `sub` against the
   categories table by id — while the UI (taxonomy children, URLs)
   uses the NAME ("Sneakers"). Both forms must match on both paths.
   The authoritative map comes from GET /departments (id + name per
   sub), cached by refreshDepartments()/fetchSubResultCounts(); the
   slug fallback (`<dept>-<slugified-name>`) covers names before the
   API map has loaded. `&` slugifies to "and" ("Sandals & Slides" →
   footwear-sandals-and-slides), matching the backend ids. */
const subIdToName = new Map();
const subNameToId = new Map();
export function cacheSubIds(apiDepartments) {
  for (const dept of apiDepartments ?? [])
    for (const sub of dept.subcategories ?? []) {
      if (!sub?.id || !sub?.name) continue;
      subIdToName.set(sub.id, sub.name);
      subNameToId.set(`${dept.id}|${String(sub.name).toLowerCase()}`, sub.id);
    }
}
export const slugSub = (name) =>
  String(name ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
/* The display NAME for a stored sub value (id or name). Unknown ids
   are returned unchanged so an exact-id comparison still works. */
export function resolveSubName(dept, sub) {
  const value = String(sub ?? "");
  if (!value) return "";
  const known = subIdToName.get(value);
  if (known) return known;
  if (dept && value.startsWith(dept + "-")) {
    const slug = value.slice(dept.length + 1);
    const child = (departmentMap[dept]?.children ?? []).find(
      (c) => slugSub(c) === slug,
    );
    if (child) return child;
  }
  return value;
}
/* The stored ID for a display name (or the value itself when it is
   already an id). */
export function resolveSubId(dept, sub) {
  const value = String(sub ?? "");
  if (!value) return "";
  if (subIdToName.has(value)) return value;
  const known =
    dept && subNameToId.get(`${dept}|${value.toLowerCase()}`);
  if (known) return known;
  return dept ? `${dept}-${slugSub(value)}` : value;
}
/* Normalise a ?sub= URL value to the display name the rest of the UI
   uses, accepting either form. Loop 15 FE-1 (P2): the old version
   dropped any sub that was not in the department's CURRENT children
   list — but API-only subs (women Bottoms/Dresses, footwear Flats,
   men Clothing, …) only join that list after refreshDepartments()
   merges GET /departments, so a cold load silently dropped the sub
   and landed on the WHOLE department ("1–18 of 42" for Bottoms,
   whose real total is 10), then the boot repaint sometimes flipped
   it to the real subtotal. An explicit ?sub= is the shopper's
   stated filter: keep it (id form resolves to its display name when
   known). A genuinely unknown sub now honestly returns 0 results
   with its chip visible to clear, instead of pretending the whole
   department was asked for. */
export function normalizeSubParam(dept, raw) {
  const value = String(raw ?? "").trim().slice(0, 80);
  if (!value || !dept) return "";
  return resolveSubName(dept, value);
}
export function searchState(params) {
  const cat = params.get("department");
  const minRaw = number(params.get("min"));
  const maxRaw = number(params.get("max"));
  const brandRaw = brandDisplay((params.get("brand") || "").slice(0, 30));
  return {
    /* Loop 15 FE-1: `known` is frozen at module load from the local
       taxonomy, but refreshDepartments() merges API-only departments
       (music, …) into departmentMap afterwards. Without the dynamic
       check those departments parsed as "all" — which is how the
       categories page linked music/CDs: subResultCounts() ran it as
       an unfiltered search (725 > 0) and linked a dead end. */
    category:
      known.has(cat) || departmentMap[cat] || groupIds.has(cat) || cat === "deals"
        ? cat
        : "all",
    sub: normalizeSubParam(cat, params.get("sub")),
    /* Loop 6 (H3): `?search=` is an alias for `?q=` — a shared or
       bookmarked `/?search=shoes` URL used to render the unfiltered
       feed with no indication it was ignored. `?q=` stays canonical
       (urlState emits `q`); `search` only ever feeds the same query. */
    query: (params.get("q") || params.get("search") || "").slice(0, 140),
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
    rating: [3, 4, 5].includes(Number(params.get("rating")))
      ? Number(params.get("rating"))
      : 0,
    /* Unknown brands used to filter to 0 results while the Brand control
       showed "All brands". Drop them and normalise to catalogue casing so
       the control marks the active brand. */
    brand:
      brands.find((b) => brandKey(b) === brandKey(brandRaw)) ?? "",
    seller: stores.find((s) => s.id === params.get("seller"))?.id ?? "",
    bulk: params.get("mode") === "bulk",
    deal: params.get("deals") === "1",
    /* PK-C (S-02): free-shipping and Nook Choice are part of the one
       URL contract now — both surfaces parse and emit them, so a
       search URL round-trips them. */
    freeship: params.get("freeship") === "1",
    choice: params.get("choice") === "1",
    stock: params.get("stock") === "1",
    page: Math.max(1, Math.trunc(Number(params.get("page"))) || 1),
    attrs: attrState(params),
  };
}
const number = (value) =>
  value === null || value === "" || !Number.isFinite(Number(value))
    ? ""
    : Math.max(0, Number(value));
/* PK-C (S-02): the single shared URL contract. stateParams() is the
   canonical serialisation; urlState() (homepage, keeps the #catalogue
   anchor) and the suite search/wholesale pages both build from it, so
   a search URL means the same thing on both surfaces. */
export function stateParams(state) {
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
    freeship: state.freeship ? "1" : "",
    choice: state.choice ? "1" : "",
    stock: state.stock ? "1" : "",
    page: state.page > 1 ? state.page : "",
  }))
    if (value !== "") params.set(key, value);
  for (const [key, values] of Object.entries(state.attrs ?? {}))
    for (const value of values) params.append("attr_" + key, value);
  return params;
}
export function urlState(state) {
  const params = stateParams(state);
  return params.size ? "?" + params + "#catalogue" : "/#catalogue";
}
/* PK-C (S-01): active-filter chips. Each chip links to the same search
   with that one filter removed; "Clear all" keeps the query, the sort
   and the department and resets every filter. hrefFor receives the
   modified full state and returns its URL — the homepage passes
   (s) => urlState(s), the suite passes a url("search", …) builder.
   Returns "" when no filter is active. */
export function filterChips(state, hrefFor) {
  const chips = [];
  /* Loop 8 (J2): the price chip must translate like the facet presets
     do (Loop 7). A range matching a preset reuses its dictionary entry
     ("Under ৳500" etc.); a custom range has no dictionary entry, so
     its words are translated with t() and its amounts use Bengali
     digits in bn mode. A min–max range needs no words in either
     language. */
  const priceLabel = (min, max) => {
    const preset = PRICE_PRESETS.find(
      (p) => String(p.min) === String(min ?? "") && String(p.max) === String(max ?? ""),
    );
    if (preset) return label(preset.label);
    const fmt = (v) => Number(v).toLocaleString("en-US");
    if (min !== "" && max !== "")
      return `৳${fmt(min)} – ৳${fmt(max)}`;
    if (min !== "")
      return t(`Over ৳${fmt(min)}`, `৳${displayNumber(Number(min))}-এর বেশি`);
    return t(`Under ৳${fmt(max)}`, `৳${displayNumber(Number(max))}-এর নিচে`);
  };
  if (state.sub)
    /* Loop 15 FE-1: sub names have dictionary entries (Jeans → জিন্স);
       the chip was raw English in BN. label() is identity in EN and
       for unknown names. */
    chips.push({ label: label(state.sub), next: { ...state, sub: "" } });
  if (state.brand)
    chips.push({ label: state.brand, next: { ...state, brand: "" } });
  if (state.seller) {
    const seller = stores.find((s) => s.id === state.seller);
    chips.push({ label: seller?.name ?? state.seller, next: { ...state, seller: "" } });
  }
  if (state.rating)
    chips.push({
      label: state.rating === 5 ? "★★★★★" : "★★★★ & up",
      next: { ...state, rating: 0 },
    });
  if (state.min !== "" || state.max !== "")
    chips.push({
      label: priceLabel(state.min, state.max),
      next: { ...state, min: "", max: "" },
    });
  /* Loop 8 (J2): every fixed chip label goes through label() — the
     hardcoded English strings below used to render untranslated in bn
     mode. Sub / brand / seller chips are proper names and stay as-is;
     the rating chip is stars only. */
  if (state.deal)
    chips.push({ label: label("Sale"), next: { ...state, deal: false } });
  if (state.freeship)
    /* L8-J1: the flag alone never ships an item free — free shipping
       is an order rule (over ৳1,500), so the chip states the rule. */
    chips.push({ label: label("Free shipping over ৳1,500"), next: { ...state, freeship: false } });
  if (state.choice)
    chips.push({ label: label("Nook Choice"), next: { ...state, choice: false } });
  if (state.stock)
    chips.push({ label: label("In stock"), next: { ...state, stock: false } });
  for (const [key, values] of Object.entries(state.attrs ?? {}))
    for (const value of values) {
      const rest = values.filter((v) => v !== value);
      const attrs = { ...(state.attrs ?? {}) };
      if (rest.length) attrs[key] = rest;
      else delete attrs[key];
      const group = attrOptions(state.category, state.attrs ?? {}, state.sub).find(
        (g) => g.key === key,
      );
      chips.push({
        label: `${label(group?.label ?? key)}: ${value}`,
        next: { ...state, attrs },
      });
    }
  if (!chips.length) return "";
  const cleared = {
    ...state,
    sub: "",
    brand: "",
    seller: "",
    rating: 0,
    min: "",
    max: "",
    deal: false,
    freeship: false,
    choice: false,
    stock: false,
    attrs: {},
    page: 1,
  };
  return (
    `<div class="filter-chips" role="group" aria-label="${label("Active filters")}">` +
    chips
      .map(
        ({ label: chipLabel, next }) =>
          `<a class="filter-chip" href="${esc(hrefFor({ ...next, page: 1 }))}">${esc(chipLabel)} <span aria-hidden="true">×</span></a>`,
      )
      .join("") +
    `<a class="filter-chip filter-chip-clear" href="${esc(hrefFor(cleared))}">${label("Clear all")} (${chips.length})</a></div>`
  );
}
/* PK-C: AliExpress-style facet form (shared by the homepage and the
   suite search / wholesale pages).
   - NO Department select (S-15 superset per the PK-C brief: search has
     no Category filter; the department is set by navigation, not by a
     facet).
   - Deals & discounts: Sale + Free shipping over ৳1,500 (+ Nook Choice).
   - Quality & trust: radio All / ★★★★ & up (the live group, report 05).
   - Brand: radio list, All first (S-13).
   - Attribute groups: RADIO groups starting with "All" (S-14), in the
     recorded per-category order (attrGroupsFor), top 8 values per key.
   - Price: presets + Min/Max + OK (the form's submit button doubles as
     OK; an extra OK submit sits inside the price fieldset).
   - Active-filter chips (S-01) render above the groups when the caller
     passes opts.chipsHref (a (state) => href builder).
   Facets are collapsible <details> (S-09: the mobile bottom-sheet
   presentation is PK-H's; the open/close logic is here). */
/* Loop 1 W2 — Brand filter, redesigned (user-reported P0, 2026-12-01):
   the old list dumped EVERY brand as one endless radio column
   (ADIDAS Kids, ADIDAS Originals, … — 150+ rows, no order, no way to
   narrow down). Psychology first: a buyer narrows down fastest from
   (1) the brands most other buyers actually buy, then (2) a search
   box when they know the name, then (3) the full A–Z list on demand.
   So: Popular first (top 8 by live product count, with counts — the
   count is the social proof that the brand is worth tapping), a
   search-within-filter input, and the rest collapsed behind
   "Show all N brands". Radio semantics + form submit are unchanged
   (same name="brand", same values), so Apply/Clear keep working.
   The facet form is re-rendered on every re-paint on BOTH the home
   catalogue and the commerce search page, so the behaviour lives here
   as delegated document listeners (this module is imported by
   market.js, suite.js and storefront.js — evaluated once per page),
   not in a per-render bind call no caller would remember. */
const BRAND_POPULAR_COUNT = 8;
function brandFilterHTML(state) {
  /* Loop 15 FE-1 (brand-facet CLS): render the group shell from
     first paint; market.css reserves its settled height so the
     real list swaps in without moving anything below it. */
  const brandShell = `<details class="facet-group facet-brand" open aria-busy="true"><summary>${label("Brand")}</summary><div class="facet-options brand-filter" aria-hidden="true"></div></details>`;
  if (!brands.length) return brandShell;
  /* D2-04: on a scoped view (query/category/any filter) the counts and
     the brand set must come from the current result set, not the whole
     catalogue — global counts offered brands with 0 results here.
     Scoped at render time (brand cleared, every other filter kept, so
     alternative brands in this result set stay selectable); the
     suite/market DOM post-passes then find nothing to change. Only
     settled catalogue data may scope it: before hydration the group
     stays absent (as it already did while `brands` was empty) instead
     of painting global counts that later pop out. Case variants merge
     (Fila/FILA = one option, best casing kept), programme brands are
     excluded unless selected — matching the post-passes' end state. */
  const isScopedView =
    state.query ||
    (state.category && state.category !== "all") ||
    state.sub ||
    state.brand ||
    state.seller ||
    state.rating ||
    state.deal ||
    state.freeship ||
    state.choice ||
    state.stock ||
    state.bulk ||
    (state.min !== "" && state.min != null) ||
    (state.max !== "" && state.max != null) ||
    Object.values(state.attrs ?? {}).some((values) => values.length);
  let ranked;
  if (isScopedView) {
    if (!isCatalogLoaded() || !products.length) return brandShell;
    const scoped = new Map();
    /* Query tokens are re-matched against name/brand/description only:
       findResults()' haystack also carries the department display name,
       so q=watch matched all 62 "Jewelry, Watches & Accessories" items
       client-side while the server grid shows 5 — the exact D2-04
       dead-brand list. Name/brand/description is what the server
       search matches, so every brand offered here has a real result.
       (Exact server counts still need the suite post-pass to use the
       server set like market.js does; this render must not paint
       dead brands in the meantime.) */
    const tokens = normText(state.query).split(/\s+/).filter(Boolean);
    const queryHit = (item) => {
      if (!tokens.length) return true;
      const words = normText(`${item.name} ${item.brand ?? ""} ${item.description ?? ""}`)
        .split(/[^a-z0-9]+/).filter(Boolean);
      const stem = (w) => (w.length > 1 && w.endsWith("s") ? w.slice(0, -1) : w);
      return tokens.every((token) =>
        words.some((hay) =>
          hay === token ||
          stem(hay) === stem(token) ||
          (Math.min(hay.length, token.length) >= 4 &&
            (hay.startsWith(token) || token.startsWith(hay)))) ||
        (querySynonyms[token] ?? []).some((alt) =>
          words.some((hay) => hay === alt || stem(hay) === stem(alt))));
    };
    const first = findResults(products, { ...state, brand: "", query: "", page: 1 }, storeFor);
    for (let page = 1; page <= first.pages; page++) {
      const res = page === 1 ? first : findResults(products, { ...state, brand: "", query: "", page }, storeFor);
      for (const item of res.rows) {
        if (!queryHit(item)) continue;
        if (!item?.brand) continue;
        const key = brandKey(item.brand);
        const hit = scoped.get(key);
        if (hit) {
          hit.count += 1;
          hit.casings.set(brandDisplay(item.brand), (hit.casings.get(brandDisplay(item.brand)) ?? 0) + 1);
          hit.brand = [...hit.casings.entries()].sort(
            (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
          )[0][0];
        } else {
          scoped.set(key, { brand: brandDisplay(item.brand), count: 1, casings: new Map([[brandDisplay(item.brand), 1]]) });
        }
      }
    }
    ranked = [...scoped.values()]
      .filter(({ brand }) =>
        !["nook choice", "generic"].includes(brandKey(brand)) ||
        brandKey(brand) === brandKey(state.brand))
      .map(({ brand, count }) => ({ brand, count }))
      .sort((a, b) => b.count - a.count || a.brand.localeCompare(b.brand));
    /* A selected brand with no rows in the scoped set stays visible. */
    if (state.brand && !ranked.some(({ brand }) => brandKey(brand) === brandKey(state.brand)))
      ranked.push({ brand: state.brand, count: 0 });
    if (!ranked.length) return "";
  } else {
    const counts = new Map();
    for (const item of products) {
      if (!item?.brand) continue;
      counts.set(brandKey(item.brand), (counts.get(brandKey(item.brand)) ?? 0) + 1);
    }
    ranked = brands
      .map((brand) => ({ brand, count: counts.get(brandKey(brand)) ?? 0 }))
      .sort((a, b) => b.count - a.count || a.brand.localeCompare(b.brand));
  }
  /* L24 W1 (W4-7): "Nook Choice" is a programme, not a brand (it
     already has its own Deals & discounts facet), and "Generic" is
     the unbranded fallback value — neither belongs in "Popular
     brands", where they used to take the top two slots. They stay in
     the full A–Z list below, so their products are still filterable
     by brand; only the popular shortlist is real brands. */
  const PROGRAMME_BRANDS = new Set(["nook choice", "generic"]);
  const popular = ranked
    .filter(({ brand }) => !PROGRAMME_BRANDS.has(brandKey(brand)))
    .slice(0, BRAND_POPULAR_COUNT);
  const rest = ranked.filter(({ brand }) => !popular.some((p) => p.brand === brand));
  const isChecked = (brand) => Boolean(state.brand) && brandKey(state.brand) === brandKey(brand);
  const radio = ({ brand, count }) =>
    `<label class="facet-radio" data-brand-option="${esc(brand.toLowerCase())}"><input type="radio" name="brand" value="${esc(brand)}" ${isChecked(brand) ? "checked" : ""}> ${esc(brand)}${count ? ` (${displayNumber(count)})` : ""}</label>`;
  /* A chosen brand must stay visible: if it lives in the collapsed
     rest, the rest starts expanded so the selection is never hidden. */
  const selectedInRest = rest.some(({ brand }) => isChecked(brand));
  const showAll = t(
    `Show all ${displayNumber(ranked.length)} brands`,
    `সব ${displayNumber(ranked.length)} ব্র্যান্ড দেখুন`,
  );
  const showLess = t("Show less", "কম দেখুন");
  return `<details class="facet-group facet-brand" open><summary>${label("Brand")}</summary><div class="facet-options brand-filter">
<label class="facet-radio"><input type="radio" name="brand" value="" ${!state.brand ? "checked" : ""}> ${label("All")}</label>
<div class="brand-search"><input type="search" data-brand-search placeholder="${esc(t("Search brands", "ব্র্যান্ড খুঁজুন"))}" aria-label="${esc(t("Search brands", "ব্র্যান্ড খুঁজুন"))}"></div>
<p class="brand-group-label" data-brand-popular-label>${t("Popular brands", "জনপ্রিয় ব্র্যান্ড")}</p>
${popular.map(radio).join("")}
<div class="brand-rest" data-brand-rest${selectedInRest ? ' data-expanded="1"' : " hidden"}>${rest.map(radio).join("")}</div>
<button type="button" class="text-button brand-more" data-brand-more${rest.length ? "" : " hidden"} data-show-all="${esc(showAll)}" data-show-less="${esc(showLess)}" aria-expanded="${selectedInRest ? "true" : "false"}">${selectedInRest ? showLess : showAll}</button>
<p class="brand-none" data-brand-none hidden></p>
</div></details>`;
}
if (typeof document !== "undefined") {
  document.addEventListener("input", (event) => {
    const input = event.target?.closest?.("[data-brand-search]");
    if (!input) return;
    const box = input.closest(".brand-filter");
    if (!box) return;
    const q = input.value.trim().toLowerCase();
    const rest = box.querySelector("[data-brand-rest]");
    const more = box.querySelector("[data-brand-more]");
    const popularLabel = box.querySelector("[data-brand-popular-label]");
    const none = box.querySelector("[data-brand-none]");
    let visible = 0;
    box.querySelectorAll("[data-brand-option]").forEach((opt) => {
      const hit = !q || opt.dataset.brandOption.includes(q);
      opt.hidden = !hit;
      if (hit) visible++;
    });
    if (q) {
      /* Searching searches ALL brands: the collapsed rest opens and
         the Popular/show-more chrome steps aside until cleared. */
      if (rest) rest.hidden = false;
      if (more) more.hidden = true;
      if (popularLabel) popularLabel.hidden = true;
    } else {
      const expanded = rest?.dataset.expanded === "1";
      if (rest) rest.hidden = !expanded;
      if (more) {
        more.hidden = false;
        more.textContent = expanded ? more.dataset.showLess : more.dataset.showAll;
        more.setAttribute("aria-expanded", String(expanded));
      }
      if (popularLabel) popularLabel.hidden = false;
    }
    if (none) {
      none.hidden = visible > 0;
      if (!visible)
        none.textContent = t(
          `No brands match “${input.value.trim()}”`,
          `“${input.value.trim()}” এর সাথে কোনো ব্র্যান্ড মেলেনি`,
        );
    }
  });
  document.addEventListener("click", (event) => {
    const btn = event.target?.closest?.("[data-brand-more]");
    if (!btn) return;
    const box = btn.closest(".brand-filter");
    const rest = box?.querySelector("[data-brand-rest]");
    if (!rest) return;
    const expanding = rest.hidden;
    rest.hidden = !expanding;
    rest.dataset.expanded = expanding ? "1" : "";
    btn.textContent = expanding ? btn.dataset.showLess : btn.dataset.showAll;
    btn.setAttribute("aria-expanded", String(expanding));
  });
}

export function searchFilters(state, opts = {}) {
  const groups = attrOptions(state.category, state.attrs ?? {}, state.sub);
  const attrHtml = groups
    .map(
      ({ key, label: groupLabel, values }) =>
        `<details class="facet-group" open><summary>${esc(groupLabel)}</summary><div class="facet-options">${[
          `<label class="facet-radio"><input type="radio" name="attr_${esc(key)}" value="" ${!(state.attrs?.[key] ?? []).length ? "checked" : ""}> ${label("All")}</label>`,
          ...values.map(
            ({ value, count }) =>
              `<label class="facet-radio"><input type="radio" name="attr_${esc(key)}" value="${esc(value)}" ${(state.attrs?.[key] ?? []).includes(value) ? "checked" : ""}> ${esc(value)} (${count})</label>`,
          ),
        ].join("")}</div></details>`,
    )
    .join("");
  const brandHtml = brandFilterHTML(state);
  const preset = pricePresetFor(state.min, state.max);
  const chips = opts.chipsHref ? filterChips(state, opts.chipsHref) : "";
  /* Loop 14 (L14-A P3): the Seller filter listed every store, including
     empty test stores with zero products (Loop2 names leaked through).
     Only stores with >= 1 product are offered — plus the currently
     selected seller, so an explicitly chosen store is never dropped
     mid-search. */
  return `${chips}<div class="small-heading facet-head"><h3>${label("Filters")}</h3><button type="button" class="text-button facet-clear" data-search-clear>${label("Clear")}</button></div>
 <p class="facet-pending" data-facet-pending hidden>${t("Selection not applied yet — press Apply filters to update the results.", "নির্বাচন এখনো প্রয়োগ হয়নি — ফলাফল আপডেট করতে ফিল্টার প্রয়োগ করুন চাপুন।")}</p>
 <details class="facet-group" open><summary>${label("Deals & discounts")}</summary><div class="facet-options">
 <label class="facet-check"><input type="checkbox" name="deals" value="1" ${state.deal ? "checked" : ""}> ${label("Sale")}</label>
 <label class="facet-check"><input type="checkbox" name="freeship" value="1" ${state.freeship ? "checked" : ""}> ${label("Free shipping over ৳1,500")}</label>
 <label class="facet-check"><input type="checkbox" name="choice" value="1" ${state.choice ? "checked" : ""}> ${label("Nook Choice")}</label></div></details>
 <details class="facet-group" open><summary>${label("Quality & trust")}</summary><div class="facet-options">
 <label class="facet-radio"><input type="radio" name="rating" value="0" ${!state.rating ? "checked" : ""}> ${label("All")}</label>
 <label class="facet-radio"><input type="radio" name="rating" value="4" ${state.rating === 4 ? "checked" : ""}> ★★★★ &amp; ${label("up")}</label></div></details>
 ${brandHtml}
 <details class="facet-group facet-seller" open><summary>${label("Seller")}</summary><div class="facet-options"><label class="facet-seller-label"><span class="sr-only">${label("Seller")}</span><select class="facet-seller-select" name="seller"><option value="">${label("All sellers")}</option>${stores.filter((s) => (s.product_count ?? 0) > 0 || s.id === state.seller).map((s) => `<option value="${s.id}" ${s.id === state.seller ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select></label></div></details>
 ${attrHtml}
 ${attrFacetGroups(state)}
 <fieldset class="facet-group facet-price"><legend>${label("Price (BDT)")}</legend><div class="facet-options">${PRICE_PRESETS.map(
   (p) =>
     /* Loop 7 (I2): preset labels go through label() — "Under ৳500"
        was hardcoded English while the rail heading translated. */
     `<label class="facet-radio"><input type="radio" name="preset" value="${p.value}" ${preset === p.value ? "checked" : ""}> ${esc(label(p.label))}</label>`,
 ).join("")}</div><div class="range-input"><input aria-label="${label("Minimum price")}" name="min" min="0" type="number" placeholder="${label("Min")}" value="${state.min}"><input aria-label="${label("Maximum price")}" name="max" min="0" type="number" placeholder="${label("Max")}" value="${state.max}"></div></fieldset>
 <div class="facet-apply-bar"><label class="facet-check"><input type="checkbox" name="stock" value="1" ${state.stock ? "checked" : ""}> ${label("In stock")}</label><button class="solid">${label("Apply filters")}</button></div>`;
}
export function applyFilters(state, form) {
  const f = new FormData(form),
    min = number(f.get("min")),
    max = number(f.get("max"));
  /* Validate the rating (3/4/5 exist, like searchState — the
     reference filter rail offers ★★★ & up too). */
  const rating = [3, 4, 5].includes(Number(f.get("rating")))
    ? Number(f.get("rating"))
    : 0;
  /* Attribute facets from the form (attr_<key> radios, one value per
     key). A "All" radio submits an empty value and is skipped. */
  const attrs = {};
  for (const [key, value] of f.entries()) {
    if (!key.startsWith("attr_") || !value) continue;
    const attr = key.slice(5);
    if (!/^[\w][\w -]*$/.test(attr)) continue;
    const hit = [...attrValues(attr)].find(
      (v) => v.toLowerCase() === String(value).toLowerCase(),
    ) ?? String(value);
    attrs[attr] ??= [];
    if (!attrs[attr].includes(hit)) attrs[attr].push(hit);
  }
  /* A chosen price preset overrides the typed Min/Max. */
  const chosenPreset = PRICE_PRESETS.find((p) => p.value === f.get("preset"));
  const range =
    chosenPreset && chosenPreset.value !== "all"
      ? { min: chosenPreset.min, max: chosenPreset.max }
      : {
          min: min !== "" && max !== "" ? Math.min(min, max) : min,
          max: min !== "" && max !== "" ? Math.max(min, max) : max,
        };
  return {
    ...state,
    attrs,
    seller: f.get("seller") ?? "",
    brand: f.get("brand") ?? "",
    rating,
    min: range.min,
    max: range.max,
    deal: f.has("deals") || f.has("deal"),
    freeship: f.has("freeship"),
    choice: f.has("choice"),
    stock: f.has("stock"),
    page: 1,
  };
}
/* Catalogue rating blended with reviews the shopper wrote in this browser:
   the catalogue value is weighted by its review total (at least 1), each
   local review counts once. A listing with no catalogue rating takes the
   mean of the local reviews; with no reviews at all the old behaviour
   (catalogue rating, or the synthetic fallback) is unchanged.
   FE-1 (2026-11-29): when the catalogue rating is 0/absent but the
   product detail carries a live `sample_review_summary` (mean/count
   over the real reviews table), the live mean wins — otherwise a
   product with a real 5★ review below it displays "0.0". A product
   with no catalogue rating AND no live reviews is genuinely unrated
   and returns 0; callers must render that as "Not rated" (ratingLabel),
   never "0.0". */
export const ratingFor = (product) => {
  const sample = product.sample_review_summary;
  const sampleMean =
    sample &&
    typeof sample.total === "number" &&
    sample.total > 0 &&
    typeof sample.avg_rating === "number"
      ? sample.avg_rating
      : null;
  const base =
    typeof product.rating === "number" && product.rating > 0
      ? product.rating
      : (sampleMean ??
        (product.seller
          ? 0
          : 4.2 + (Number(product.id.slice(-2)) % 9) / 10));
  const mine = read("reviews", []).filter((r) => r.item === product.id);
  if (!mine.length) return base;
  if (!base) return Math.round((mine.reduce((s, r) => s + r.stars, 0) / mine.length) * 10) / 10;
  const weight = Math.max(1, typeof product.reviews === "number" ? product.reviews : 1);
  return Math.round(((base * weight + mine.reduce((s, r) => s + r.stars, 0)) / (weight + mine.length)) * 10) / 10;
};
/* "Not rated" instead of "0.0": ratingFor() returns 0 only for a
   seller product with no catalogue rating and no live reviews.
   L22-Y1 (P2): return the translated label — callers render this raw
   (market.js / storefront.js), so a hardcoded "Not rated" stayed
   English in Bangla mode. label() is identity in English and a
   dictionary lookup in Bangla ("রেটিং নেই"); callers that already
   wrap it in local()/label() are unaffected (unknown key → itself). */
export const ratingLabel = (product) => {
  const r = ratingFor(product);
  return r > 0 ? t(r.toFixed(1), bnDigits(r.toFixed(1))) : label("Not rated");
};
/* Live review count (Loop 24 F1 P2): the LIVE total wins once the reviews
   fetch has resolved (liveResolved — the caller passes
   serverReviews != null, set by loadProductServerData). The catalogue
   reviews_count goes stale when a review is deleted (Spykar: catalogue
   2 vs live total 1 — the tab said "(2)" while the section itself
   rendered "from 1 review"), so a resolved live total — including 0 —
   is the truth. While the fetch has NOT resolved yet (first paint,
   or a stale reviewTotal carried from the previous product) the old
   order stands: catalogue when positive, else the live total, else
   the detail's sample summary. */
export const reviewCountFor = (product, liveTotal, liveResolved) => {
  if (liveResolved && typeof liveTotal === "number" && liveTotal >= 0)
    return liveTotal;
  const catalogue =
    typeof product.reviews === "number"
      ? product.reviews
      : typeof product.reviews_count === "number"
        ? product.reviews_count
        : 0;
  if (catalogue > 0) return catalogue;
  if (typeof liveTotal === "number" && liveTotal > 0) return liveTotal;
  const sampleTotal = product.sample_review_summary?.total;
  return typeof sampleTotal === "number" && sampleTotal > 0 ? sampleTotal : 0;
};
/* Live rating for a PDP: the catalogue rating when positive, else the
   live mean from the fetched reviews / sample summary, else 0
   (unrated). `liveReviews` is the fetched review list (local shape
   {stars}), `sample` the detail's sample_review_summary. */
export const liveRatingFor = (product, liveReviews, sample) => {
  if (typeof product.rating === "number" && product.rating > 0)
    return ratingFor(product);
  const s = sample ?? product.sample_review_summary;
  if (s && typeof s.total === "number" && s.total > 0 && typeof s.avg_rating === "number")
    return Math.round(s.avg_rating * 10) / 10;
  const rows = Array.isArray(liveReviews) ? liveReviews : [];
  if (rows.length)
    return Math.round((rows.reduce((a, r) => a + (r.stars ?? r.rating ?? 0), 0) / rows.length) * 10) / 10;
  return ratingFor(product);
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
  /* FE-1: the sub filter may arrive as a name ("Sneakers") while the
     product stores the id ("footwear-sneakers"), or vice versa — match
     either form (plus the stored value's resolved name). */
  const subName = state.sub ? resolveSubName(state.category, state.sub) : "";
  const subId = state.sub ? resolveSubId(state.category, state.sub) : "";
  const matchSub = sub
    ? new RegExp(
        aliases[sub] ??
          aliases[subName.toLowerCase()] ??
          sub.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/s$/, ""),
        "i",
      )
    : null;
  const subMatches = (item) => {
    if (!matchSub) return true;
    if (item.sub === subExact || item.sub === subName || item.sub === subId)
      return true;
    if (item.sub && resolveSubName(item.category, item.sub) === subName)
      return true;
    return matchSub.test(item.name.toLowerCase());
  };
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
          : groupDepartments(state.category)
            ? groupDepartments(state.category).includes(item.category)
            : item.category === state.category)) &&
      (!matchSub || subMatches(item)) &&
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
      (!state.freeship || item.freeShipping) &&
      (!state.choice || item.choice) &&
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
  /* Pagination Advanced 5 (shadcnblocks, Mahin 2026-12-25): ghost
     Previous/Next with chevron+label, number buttons, active page
     outlined, ellipsis for long ranges, disabled ends. Design as-is,
     colour Nook orange (home-redesign.css .nk-pagination). */
  const cur = Math.min(Math.max(1, state.page), pages);
  const nums = [];
  if (pages <= 7) {
    for (let i = 1; i <= pages; i += 1) nums.push(i);
  } else {
    const keep = [...new Set([1, cur - 1, cur, cur + 1, pages])]
      .filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
    let prev = 0;
    for (const n of keep) {
      if (prev && n - prev > 1) nums.push("…");
      nums.push(n); prev = n;
    }
  }
  const chevL = '<svg class="nk-pg-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>';
  const chevR = '<svg class="nk-pg-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>';
  const prevBtn = cur > 1
    ? `<a class="nk-pg-btn nk-pg-nav" href="${esc(urlState({ ...state, page: cur - 1 }))}" data-result-page="${cur - 1}" aria-label="${label("Previous")}">${chevL}<span class="nk-pg-label">${label("Previous")}</span></a>`
    : `<span class="nk-pg-btn nk-pg-nav is-disabled" aria-disabled="true">${chevL}<span class="nk-pg-label">${label("Previous")}</span></span>`;
  const nextBtn = cur < pages
    ? `<a class="nk-pg-btn nk-pg-nav" href="${esc(urlState({ ...state, page: cur + 1 }))}" data-result-page="${cur + 1}" aria-label="${label("Next")}"><span class="nk-pg-label">${label("Next")}</span>${chevR}</a>`
    : `<span class="nk-pg-btn nk-pg-nav is-disabled" aria-disabled="true"><span class="nk-pg-label">${label("Next")}</span>${chevR}</span>`;
  const numBtns = nums.map((n) => n === "…"
    ? '<span class="nk-pg-ellipsis" aria-hidden="true">…</span>'
    : `<a class="nk-pg-btn nk-pg-num${n === cur ? " is-active" : ""}" href="${esc(urlState({ ...state, page: n }))}" data-result-page="${n}" aria-current="${n === cur ? "page" : "false"}">${t(String(n), bnDigits(n))}</a>`).join("");
  return `<span class="nk-pagination">${prevBtn}${numBtns}${nextBtn}</span>`;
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

/* ---- API-backed search (W2 rewire, 2026-11-28) ----
   NO DEMO DATA: every result comes from the API. The sync findResults()
   above stays as the pure predicate — it now runs over API data only
   (the hydrated catalogue, or one API page). */

/* Sort mapping: frontend order -> API sort (the API also accepts the
   frontend aliases, but the canonical values are sent). */
const apiSortFor = (order) =>
  ({
    featured: "best_match",
    low: "price_asc",
    high: "price_desc",
    best: "orders",
    discount: "discount",
    new: "newest",
    rating: "rating",
  })[order] ?? "best_match";

/* Search catalogue via the API, returning the same
   {total, pages, start, rows} shape as findResults() plus
   {source: "api", ok}. States the API cannot express — Today's deals
   (discount floor), On-sale, bulk unit-price filtering, attribute
   facets — run the same findResults() predicate over
   the API-hydrated catalogue (ensureCatalog) instead of a local
   snapshot. An unreachable API yields an empty result, never demo
   data. `sellerOf` is the storeFor function; options carry the
   pre-filters suite.js used to apply to its pool (free shipping /
   Choice-only) so they survive as API params. */
export async function findResultsRemote(
  state,
  sellerOf,
  { choiceOnly = false, freeShipping = false, dealDept = "all", pageSize = 0 } = {},
) {
  /* Home grid asks for 10 rows (columns x 10, set by market.js);
     every other view keeps the standard page size. */
  const perPage = pageSize > 0 ? pageSize : size;
  const choice = choiceOnly || state.choice;
  const freeShip = freeShipping || state.freeship;
  /* FE-1 (fixed by backend B1, Loop 1): a sub filter used to need the
     hydrated path because seller products store the subcategory ID
     ("footwear-sneakers") while the UI sends the name ("Sneakers") and
     the API's ?sub= matched only name-stored products. The backend now
     resolves id↔name on the read side (verified live 2026-11-30:
     ?category=men&sub=men-clothing and ?category=men&sub=Men Clothing
     both return 16; ?sub=Sneakers and ?sub=footwear-sneakers both
     return 28), so sub searches go through the API like any other
     filter; the `sub` param below is passed through unchanged. */
  /* FIX2-F2 (Loop 2): discount sort is API-expressible since backend
     B1 (Loop 1) — products.rs maps sort=discount to p.discount DESC —
     so it must NOT force the hydrated path; findResultsRemote below
     sends sort=discount to the API. */
  const hasAttrs = Object.values(state.attrs ?? {}).some((values) => values.length);
  const needsHydrated =
    state.category === "deals" ||
    isCategoryGroup(state.category) ||
    state.deal ||
    state.bulk;
  const hydrated = async () => {
    /* Sub matching resolves stored ids through the departments map
       (home-home-d-cor → "Home Décor"); make sure that map has landed
       before the predicate runs — shared/cached, so this is free
       after boot's own refreshDepartments(). */
    if (state.sub) await refreshDepartments().catch(() => {});
    await ensureCatalog();
    let pool = products;
    if (choice) pool = pool.filter((item) => item.choice);
    if (freeShip) pool = pool.filter((item) => item.freeShipping);
    /* Merge fix 2026-11-28 (W5 M1): the deals pill must filter the
       Recommended grid too, and the grid must not show sold-out deals
       — the deals carousel already applies both rules. */
    if (state.category === "deals" || state.deal) {
      pool = pool.filter((item) => stockFor(item) > 0);
      if (dealDept !== "all")
        pool = pool.filter((item) => item.category === dealDept);
    }
    return { ...findResults(pool, state, sellerOf), source: "api", ok: true };
  };
  if (needsHydrated && !hasAttrs) return hydrated();
  if (needsHydrated && hasAttrs) {
    /* Attribute filtering is server-side (?attr_<code>=) but deals /
       groups / bulk are client predicates over rows that carry no
       attributes — fetch the attribute-filtered set from the API,
       then run the predicate with attrs stripped. */
    const attrQuery = {
      ...(state.query ? { q: state.query } : {}),
      ...(!isCategoryGroup(state.category) && state.category !== "all" && state.category !== "deals"
        ? { category: state.category } : {}),
      ...(state.sub ? { sub: state.sub } : {}),
      page: 1, per_page: 200,
    };
    for (const [code, values] of Object.entries(state.attrs ?? {}))
      for (const v of values) attrQuery[`attr_${code}`] = v;
    const page = await fetchCatalogPage(attrQuery);
    if (!page.ok) return { total: 0, pages: 1, start: 0, rows: [], source: "api", ok: false };
    const local = findResults(page.items, { ...state, attrs: {} }, sellerOf);
    return { ...local, source: "api", ok: true };
  }
  const query = {
    ...(state.query ? { q: state.query } : {}),
    ...(state.category !== "all" ? { category: state.category } : {}),
    ...(state.sub ? { sub: state.sub } : {}),
    ...(state.brand ? { brand: state.brand } : {}),
    ...(state.seller ? { store: state.seller } : {}),
    ...(state.min !== "" ? { min_price: state.min } : {}),
    ...(state.max !== "" ? { max_price: state.max } : {}),
    ...(state.rating ? { min_rating: state.rating } : {}),
    ...(choice ? { choice: "true" } : {}),
    ...(freeShip ? { free_shipping: "true" } : {}),
    ...(state.stock ? { in_stock: "true" } : {}),
    sort: apiSortFor(state.order),
    page: state.page,
    per_page: perPage,
  };
  for (const [code, values] of Object.entries(state.attrs ?? {}))
    for (const v of values) query[`attr_${code}`] = v;
  let page = await fetchCatalogPage(query);
  if (
    page.ok &&
    page.items.length === 0 &&
    page.total > 0 &&
    state.page > page.total_pages
  ) {
    /* Local findResults() clamps an over-range page to the last page;
       mirror that instead of rendering a false empty page. */
    state.page = Math.max(1, page.total_pages);
    page = await fetchCatalogPage({ ...query, page: state.page });
  }
  /* Loop 15 FE-1 (P2, subcategory dead-ends): 22/109 category links
     landed on "No results". Root cause: the categories page links
     TAXONOMY sub names (women Jeans, footwear Dress Shoes,
     accessories Rings…) because subResultCounts() — the local
     findResults() predicate, exact-sub OR name-alias — finds real
     products for them, but the search page sent the name to the
     API's ?sub=, which only matches the STORED sub (women-bottoms,
     footwear-formal-shoes, accessories-jewelry), so it returned 0
     for products that exist (API q= totals: Dress Shoes 8, Sandals
     11, Rings 16, Jeans 10). The API stays authoritative when it has
     an exact-sub result set (Bottoms 10, Shirts 3, Sneakers 28…);
     only an API-empty sub/query search falls back to the same
     predicate that justified linking it, so link and landing can
     never disagree about emptiness again. The query arm covers the
     trending chip q=laptop-sleeve (API 0; the predicate's
     hyphen-folded token matches the laptop-sleeve product). A
     genuinely empty search still returns the API's honest 0. */
  if (page.ok && page.total === 0 && (state.sub || state.query)) {
    const local = await hydrated();
    if (local.total > 0) return local;
  }
  return {
    total: page.total,
    pages: Math.max(1, page.total_pages),
    start: (page.page - 1) * page.per_page,
    rows: page.items,
    source: "api",
    ok: page.ok,
  };
}

/* Subcategory result counts from GET /departments (one call, cached
   60 s). The sync subResultCounts() above stays for callers that pass
   an explicit array; new callers should use this — it is the only
   source that reflects live API counts. Empty API -> empty map, so
   every subcategory hides (the correct empty state). */
let subCountsCache = null;
let subCountsAt = 0;
export async function fetchSubResultCounts() {
  if (subCountsCache && Date.now() - subCountsAt < 60000)
    return { source: "api", ok: true, counts: subCountsCache };
  /* P0-SLOW (W5): was a second, independent GET /departments next to
     refreshDepartments() / the stats banner — share the one cached
     fetch below instead of paying another ~1s tunnel round-trip. */
  const depts = await fetchRawDepartments();
  if (depts === null)
    return { source: "api", ok: false, counts: new Map() };
  const counts = new Map();
  for (const dept of depts ?? [])
    for (const sub of dept.subcategories ?? [])
      counts.set(`${dept.id}|${sub.name}`, sub.product_count);
  cacheSubIds(depts);
  subCountsCache = counts;
  subCountsAt = Date.now();
  return { source: "api", ok: true, counts };
}

/* ---- API-backed departments (fetch side; taxonomy.js owns the merge)
   fetchDepartments() returns the merged rows without touching the live
   exports; refreshDepartments() swaps them in place (taxonomy.js
   applyApiDepartments) so every existing importer sees the API state.
   With an empty/unreachable API the taxonomy schema stays as-is and
   every sub reports 0 products. */
/* P0-SLOW (W5): GET /departments was fetched 2x per homepage load
   (refreshDepartments + the SuperBuyer stats banner, plus
   fetchSubResultCounts). Departments change rarely and every caller
   wants the same rows, so share one in-flight request and reuse the
   result for 60 s — the data stays live API data, just fetched once.
   A failed fetch is never cached. */
let rawDeptsCache = null;
let rawDeptsAt = 0;
let rawDeptsPromise = null;
async function fetchRawDepartments() {
  const now = Date.now();
  if (rawDeptsCache && now - rawDeptsAt < 60_000) return rawDeptsCache;
  if (rawDeptsPromise) return rawDeptsPromise;
  const apiFn = getApi();
  if (!apiFn) return null;
  rawDeptsPromise = (async () => {
    try {
      const raw = await apiFn("/api/v1/departments", { auth: false });
      rawDeptsCache = raw;
      rawDeptsAt = Date.now();
      return raw;
    } catch (error) {
      noteApiError(error);
      return null;
    } finally {
      rawDeptsPromise = null;
    }
  })();
  return rawDeptsPromise;
}
export async function fetchDepartments() {
  const raw = await fetchRawDepartments();
  if (raw === null)
    return { source: "api", ok: false, departments: [], subCounts: new Map() };
  cacheSubIds(raw);
  const { departments: rows, subCounts } = normalizeApiDepartments(raw);
  return { source: "api", ok: true, departments: rows, subCounts };
}
/* Loop 13 P4 — ONE definition of "departments" for shopper-facing
   counts: departments with >= 1 product, from GET /departments
   (subCounts). The taxonomy lists 47 rows but 17 are empty; the
   home SuperBuyer banner already used this count while the
   Transparency / Affiliate hero used departments.length (47). Both
   now call this. Returns null when the live call failed, so callers
   can fall back to the taxonomy length instead of showing 0. */
export function nonEmptyDepartmentCount(deptRes) {
  if (!deptRes?.ok) return null;
  const subCounts = deptRes.subCounts ?? new Map();
  return new Set(
    [...subCounts.entries()]
      .filter(([, n]) => (n ?? 0) > 0)
      .map(([key]) => key.split("|")[0]),
  ).size;
}
export async function refreshDepartments() {
  const raw = await fetchRawDepartments();
  if (raw === null)
    return { source: "api", ok: false, subCounts: new Map() };
  cacheSubIds(raw);
  return {
    source: "api",
    ok: true,
    subCounts: applyApiDepartments(raw),
  };
}
/* GET /departments/:id — one department as a taxonomy row
   [id, name, "sub|sub|…"], or null when missing/unreachable. */
export async function fetchDepartment(id) {
  const apiFn = getApi();
  if (!apiFn) return null;
  try {
    const dept = await apiFn(
      `/api/v1/departments/${encodeURIComponent(id)}`,
      { auth: false },
    );
    if (!dept) return null;
    return [
      dept.id,
      dept.name,
      (dept.subcategories ?? []).map((s) => s.name).join("|"),
    ];
  } catch (error) {
    noteApiError(error);
    return null;
  }
}

/* Restored missing exports (06785b27 frontend import fix, 2026-12-10) */
const singularWord = (word) =>
  word.length > 4 && word.endsWith("ies")
    ? word.slice(0, -3) + "y"
    : word.length > 3 && word.endsWith("sses")
      ? word.slice(0, -2)
      : word.length > 3 && word.endsWith("s") && !word.endsWith("ss")
        ? word.slice(0, -1)
        : word;

const vocabStop = new Set(["and", "the", "for", "with", "from", "your", "our", "per", "all"]);
let vocabCache = null;
let vocabCacheKey = "";

function searchVocabulary() {
  const key = `${products.length}|${brands.length}`;
  if (vocabCache && vocabCacheKey === key) return vocabCache;
  const freq = new Map();
  const add = (text, weight) => {
    for (const raw of normText(text).split(/[^a-z0-9]+/)) {
      if (raw.length < 3 || /^\d+$/.test(raw)) continue;
      const word = singularWord(raw);
      if (word.length < 3 || vocabStop.has(word)) continue;
      freq.set(word, (freq.get(word) ?? 0) + weight);
    }
  };
  for (const [, name, children] of departments) {
    add(name, 2);
    for (const child of String(children ?? "").split("|")) add(child, 2);
  }
  for (const brand of brands) add(brand, 3);
  for (const item of products) add(item.name ?? "", 1);
  vocabCache = freq;
  vocabCacheKey = key;
  return freq;
}
function editDistance(a, b) {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
    }
  return rows[a.length][b.length];
}
export function didYouMean(query) {
  const tokens = normText(query).split(/[^a-z0-9]+/).filter(Boolean);
  if (!tokens.length || tokens.length > 4) return "";
  const vocab = searchVocabulary();
  let changed = false;
  const corrected = tokens.map((token) => {
    /* Loop 48 FE-1 (E1 P3-3): a known synonym key is a real query
       word, never a typo — faceted q=gym (0 after the price facet)
       suggested "Did you mean gum?" because gym is absent from the
       catalogue vocabulary. Same for trainer/television/cellphone/
       jewelry/mobile: the synonym expansion is the answer, not a
       spelling correction. */
    if (querySynonyms[token] || querySynonyms[singularWord(token)]) return token;
    if (token.length < 3 || vocab.has(token) || vocab.has(singularWord(token))) return token;
    /* Loop 47 FE-1: doubled final letter (bagss -> bags) is 2 edits
       from the singular vocab form, outside the short-token budget
       below, so it got no suggestion. A de-doubled form that is a
       real catalogue word (or its plural) is the correction. */
    if (token.length >= 4 && token.at(-1) === token.at(-2)) {
      const dedoubled = token.slice(0, -1);
      if (vocab.has(dedoubled) || vocab.has(singularWord(dedoubled))) {
        changed = true;
        return dedoubled;
      }
    }
    const maxDist = token.length <= 5 ? 1 : 2;
    let best = "";
    let bestDist = Infinity;
    let bestFreq = -1;
    for (const [word, freq] of vocab) {
      if (Math.abs(word.length - token.length) > maxDist) continue;
      if (word[0] !== token[0] && editDistance(token.slice(0, 2), word.slice(0, 2)) > 1) continue;
      const dist = editDistance(token, word);
      if (dist > maxDist) continue;
      /* A 2-edit correction on a short token is a different word too
         often (labtop is 1); require the first letter to survive. */
      if (dist === 2 && word[0] !== token[0]) continue;
      if (dist < bestDist || (dist === bestDist && freq > bestFreq)) {
        best = word;
        bestDist = dist;
        bestFreq = freq;
      }
    }
    if (best) changed = true;
    return best || token;
  });
  return changed ? corrected.join(" ") : "";
}
export const storeForSellerParam = (value) =>
  stores.find(
    (store) =>
      store.id?.toLowerCase() === value || store.slug?.toLowerCase() === value,
  ) ?? null;
const plainPrice = (raw) => {
  const n = Number(raw);
  if (!Number.isFinite(n) || Math.abs(n) > PRICE_CAP) return null;
  const str = String(n);
  return /e/i.test(str) ? n.toFixed(20).replace(/0+$/, "").replace(/\.$/, "") : str;
}
const groupedPrice = (raw) => {
  const plain = plainPrice(raw);
  if (plain === null) return null;
  const sign = plain.startsWith("-") ? "-" : "";
  const [whole, fraction] = plain.replace("-", "").split(".");
  const en = Number(whole).toLocaleString("en-US") + (fraction ? `.${fraction}` : "");
  const bn = displayNumber(Number(whole)) + (fraction ? `.${bnDigits(fraction)}` : "");
  return t(`৳${sign}${en}`, `৳${sign}${bn}`);
}
export function invalidFilterNoticeHTML(state) {
  /* Loop 28 FE-1 (E1 P3-3): brand/sub/department suspects are only
     proven once the catalogue/departments hydrate — before that a
     known brand in any case (brand=nike) painted the "may be
     misspelled" notice, then the post-hydration re-render swapped
     it for the generic empty text and the fallback deals rail
     below shifted (CLS 0.105, 6/6). Suspects stay silent until
     hydration proves them. Modifier keys (sort/min/max/deals,
     and rating/mode since Loop 54) never zero the results, so
     they are not empty-state material — see
     invalidModifierNoticeHTML. */
  const invalid = (state.invalid ?? []).filter(
    ({ key, value }) =>
      (["brand", "sub", "department"].includes(key) && isCatalogLoaded()) ||
      /* Loop 29 FE-1: seller is only proven invalid once the store
         list is actually loaded and no store matches — a valid store
         with 0 products (or a stale pre-hydration suspect entry on a
         surface that never re-judges) must not get this notice. */
      (key === "seller" && isCatalogLoaded() && stores.length > 0 && !storeForSellerParam(value)),
  );
  /* Loop 34 FE-1 (E1): a KNOWN but unstocked department
     (?department=pets / hair — 0 products in every subcategory)
     rendered the generic "No products match" with no explanation,
     indistinguishable from a filter miss. Once the department
     counts have landed (apiSubCounts non-empty + catalogue loaded,
     so a stocked department can never false-positive pre-hydration)
     name it honestly. Callers render this only on a 0-result view. */
  const emptyDept =
    state.category && state.category !== "all" && state.category !== "deals" &&
    !groupIds.has(state.category) && departmentMap[state.category] &&
    isCatalogLoaded() && apiSubCounts.size > 0 &&
    ![...apiSubCounts.entries()].some(
      ([key, n]) => key.startsWith(state.category + "|") && (n ?? 0) > 0,
    )
      ? state.category
      : "";
  if (!invalid.length && !emptyDept) return "";
  const lines = invalid.map(({ key, value }) =>
    key === "brand"
      ? t(
          `No products match the “${esc(value)}” brand filter. It may be misspelled or no longer available.`,
          `“${esc(value)}” ব্র্যান্ড ফিল্টারের সঙ্গে কোনো পণ্য মিলছে না। বানান ভুল হতে পারে, অথবা ব্র্যান্ডটি আর নেই।`,
        )
      : key === "seller"
        ? t(
            `No products match the “${esc(value)}” seller filter. It may be misspelled or no longer available.`,
            `“${esc(bnDigits(value))}” বিক্রেতা ফিল্টারের সঙ্গে কোনো পণ্য মিলছে না। বানান ভুল হতে পারে, অথবা বিক্রেতাটি আর নেই।`,
          )
        : key === "department"
          ? t(
              `No products match the “${esc(value)}” department. It may be misspelled or no longer available.`,
              `“${esc(value)}” বিভাগের সঙ্গে কোনো পণ্য মিলছে না। বানান ভুল হতে পারে, অথবা বিভাগটি আর নেই।`,
            )
          : t(
              `No products match the “${esc(value)}” category filter. It may be misspelled or no longer available.`,
              `“${esc(value)}” ক্যাটাগরি ফিল্টারের সঙ্গে কোনো পণ্য মিলছে না। বানান ভুল হতে পারে, অথবা ক্যাটাগরিটি আর নেই।`,
            ),
  );
  if (emptyDept)
    lines.push(
      t(
        `No products in ${esc(label(departmentMap[emptyDept].name))} yet — this department has nothing in stock right now.`,
        `${esc(label(departmentMap[emptyDept].name))} বিভাগে এখনো কোনো পণ্য নেই — এই বিভাগে এই মুহূর্তে কিছুই স্টকে নেই।`,
      ),
    );
  return lines.join(" ");
}
export function invalidModifierNoticeHTML(state, pick = null) {
  const invalid = (state.invalid ?? []).filter(({ key, reason }) =>
    ["sort", "feed", "min", "max", "deals", "stock", "page", "q", "price-range", "rating", "mode"].includes(key) &&
    (!pick || pick(key, reason)),
  );
  /* Loop 46 FE-1 (E1 P3-3): typo-partial notice (see
     typoPartialCorrection). The verdict is recorded on the state by
     findResultsRemote only after the fetch proves the corrected
     query returns strictly more, so this never paints pre-fetch or
     on a full API result set; the query echo guard drops a stale
     verdict if the state was reused for different words. It rides
     this banner (suite search + home both render it above the grid
     in the same paint as the cards); pick() callers that only want
     page notices exclude it via the "typo-partial" key. */
  const typo =
    state._typoPartial &&
    state._typoPartial.query === state.query &&
    (!pick || pick("typo-partial", null))
      ? state._typoPartial
      : null;
  if (!invalid.length && !typo) return "";
  /* No corrected-set count in the text: the local proof count
     (shoe 76 / dress 17) is the broader/narrower client matcher,
     while the link lands on the retail API set (33 / 21) — printing
     either number here would misstate the other surface. */
  const typoLine = typo
    ? t(
        `“${esc(typo.query)}” matched only ${displayNumber(typo.total)} ${typo.total === 1 ? "product" : "products"} — some results may be missing. Did you mean <a href="/commerce.html?view=search&${esc(stateParams({ ...state, query: typo.correction, page: 1, invalid: [] }).toString())}">${esc(typo.correction)}</a>?`,
        `“${esc(typo.query)}” দিয়ে মাত্র ${displayNumber(typo.total)}টি পণ্য মিলেছে — কিছু ফলাফল বাদ পড়তে পারে। আপনি কি <a href="/commerce.html?view=search&${esc(stateParams({ ...state, query: typo.correction, page: 1, invalid: [] }).toString())}">${esc(typo.correction)}</a> বোঝাতে চেয়েছেন?`,
      )
    : "";
  return [typoLine, ...invalid
    .map(({ key, value, reason }) =>
      key === "q"
        ? t(
            "The search was only spaces, so it was ignored and all matching products are shown.",
            "খোঁজে শুধু স্পেস ছিল, তাই এটি উপেক্ষা করা হয়েছে এবং মিলে যাওয়া সব পণ্য দেখানো হচ্ছে।",
          )
        : key === "price-range"
          ? plainPrice(value.split("|")[0]) !== null && plainPrice(value.split("|")[1]) !== null
            ? t(
                `The minimum price ${groupedPrice(value.split("|")[0])} was higher than the maximum ${groupedPrice(value.split("|")[1])}, so the range was swapped.`,
                `সর্বনিম্ন দাম ${groupedPrice(value.split("|")[0])} সর্বোচ্চ দাম ${groupedPrice(value.split("|")[1])}-এর চেয়ে বেশি ছিল, তাই পরিসরটি উল্টে দেওয়া হয়েছে।`,
              )
            : t(
                "The minimum price was higher than the maximum price, so the range was swapped.",
                "সর্বনিম্ন দাম সর্বোচ্চ দামের চেয়ে বেশি ছিল, তাই পরিসরটি উল্টে দেওয়া হয়েছে।",
              )
          : reason === "negative"
            ? plainPrice(value) !== null
              ? t(
                  `The ${key === "min" ? "minimum" : "maximum"} price ${groupedPrice(value)} is negative, so it was treated as ৳0.`,
                  `${key === "min" ? "সর্বনিম্ন" : "সর্বোচ্চ"} দাম ${groupedPrice(value)} ঋণাত্মক, তাই এটি ৳০ হিসেবে ধরা হয়েছে।`,
                )
              : t(
                  `The ${key === "min" ? "minimum" : "maximum"} price is negative, so it was treated as ৳0.`,
                  `${key === "min" ? "সর্বনিম্ন" : "সর্বোচ্চ"} দাম ঋণাত্মক, তাই এটি ৳০ হিসেবে ধরা হয়েছে।`,
                )
            : key === "page" && reason === "huge"
              ? /* Loop 37 FE-1: no number echoed — the raw ask may be
                   20+ digits and Number() would round it. */
                t(
                  "That page number is too large for these results, so the last page is shown.",
                  "এই ফলাফলের জন্য পৃষ্ঠা নম্বরটি অনেক বড়, তাই শেষ পৃষ্ঠা দেখানো হচ্ছে।",
                )
              : reason === "huge"
              ? t(
                  `The ${key === "min" ? "minimum" : "maximum"} price was higher than the maximum allowed price, so it was treated as ৳${PRICE_CAP.toLocaleString("en-US")}.`,
                  `${key === "min" ? "সর্বনিম্ন" : "সর্বোচ্চ"} দাম সর্বোচ্চ অনুমোদিত দামের চেয়ে বেশি ছিল, তাই এটি ৳${displayNumber(PRICE_CAP)} হিসেবে ধরা হয়েছে।`,
                )
              : reason === "fractional"
              ? t(
                  `Prices are whole taka, so the ${key === "min" ? "minimum" : "maximum"} price ${groupedPrice(value) ?? `৳${esc(value)}`} was treated as ${groupedPrice(key === "min" ? Math.ceil(Number(value)) : Math.floor(Number(value)))}.`,
                  `দাম পূর্ণ টাকায় হয়, তাই ${key === "min" ? "সর্বনিম্ন" : "সর্বোচ্চ"} দাম ${groupedPrice(value) ?? `৳${bnDigits(value)}`} কে ${groupedPrice(key === "min" ? Math.ceil(Number(value)) : Math.floor(Number(value)))} হিসেবে ধরা হয়েছে।`,
                )
              : key === "page" && reason === "over-range"
                ? t(
                    `Page ${esc(value)} doesn't exist for these results, so the last page is shown.`,
                    `এই ফলাফলের জন্য ${esc(bnDigits(value))} নম্বর পৃষ্ঠা নেই, তাই শেষ পৃষ্ঠা দেখানো হচ্ছে।`,
                  )
                : key === "page"
        ? t(
            `The “${esc(value)}” page number doesn't exist, so the first page is shown.`,
            `“${esc(bnDigits(value))}” পৃষ্ঠা নম্বরটি নেই, তাই প্রথম পৃষ্ঠা দেখানো হচ্ছে।`,
          )
        : key === "sort"
        ? t(
            `The “${esc(value)}” sort option doesn't exist, so results use the default order.`,
            `“${esc(value)}” সাজানোর অপশনটি নেই, তাই ফলাফল ডিফল্ট ক্রমে দেখানো হচ্ছে।`,
          )
        : key === "feed"
        ? t(
            `The “${esc(value)}” feed doesn't exist, so the default feed is shown.`,
            `“${esc(value)}” ফিডটি নেই, তাই ডিফল্ট ফিড দেখানো হচ্ছে।`,
          )
        : key === "rating"
        ? /* Loop 54 FE-1 (E1 P3-2): ignored, results shown. */
          t(
            `The “${esc(value)}” rating filter doesn't exist, so it was ignored. Ratings go up to 5 stars.`,
            `“${esc(bnDigits(value))}” রেটিং ফিল্টারটি নেই, তাই এটি উপেক্ষা করা হয়েছে। রেটিং সর্বোচ্চ ৫ তারকা পর্যন্ত হয়।`,
          )
        : key === "mode"
        ? /* Loop 54 FE-1 (E1 P3-3): unknown mode = retail, said out loud. */
          t(
            `The “${esc(value)}” mode doesn't exist, so retail results are shown.`,
            `“${esc(bnDigits(value))}” মোডটি নেই, তাই খুচরা ফলাফল দেখানো হচ্ছে।`,
          )
        : key === "deals" || key === "stock"
          ? t(
              `The “${key}=${esc(value)}” filter doesn't exist, so it was ignored.`,
              `“${key}=${esc(bnDigits(value))}” ফিল্টারটি নেই, তাই এটি উপেক্ষা করা হয়েছে।`,
            )
          : t(
              `The “${esc(value)}” ${key === "min" ? "minimum" : "maximum"} price isn't a number, so it was ignored.`,
              `“${esc(bnDigits(value))}” ${key === "min" ? "সর্বনিম্ন" : "সর্বোচ্চ"} দামটি সংখ্যা নয়, তাই এটি উপেক্ষা করা হয়েছে।`,
            ),
    )]
    .filter(Boolean)
    .join(" ");
}
