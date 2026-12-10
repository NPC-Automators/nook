import { label, t, displayNumber, bnDigits } from "./store-language.js";
import { departments, departmentMap, normalizeApiDepartments, applyApiDepartments, apiSubCounts } from "./taxonomy.js";
import { esc, stores, read, bulkUnitPrice, products, ensureCatalog, storeFor, isCatalogLoaded, normalizeApiProduct } from "./suite-data.js";
import { getApi, noteApiError, fetchCatalogPage, PRICE_CAP, PAGE_CAP } from "./catalog.js";

/* Loop 49 FE-1 (E1 P3-3): the five API-only departments taxonomy.js
   folded out of the static list (industrial/kindle/movies/music/prime,
   all 0 products) were unknown at boot, so ?department=music parsed
   as invalid+category "all" and painted the banana zero-state; after
   refreshDepartments() merged music into departmentMap the invalid
   entry cleared but category stayed "all", flipping the page to the
   silent home feed (CLS 0.65262). They are real backend departments,
   so they are known from the first paint like gaming: category=music
   renders the honest empty-department zero-state throughout, and the
   name map covers title/depth rendering before the API merge lands. */
export const API_ONLY_DEPARTMENTS = {
  industrial: "Industrial & Scientific",
  kindle: "Kindle & eBooks",
  movies: "Movies & TV",
  music: "Music, CDs & Vinyl",
  prime: "Streaming & Video",
};
const known = new Set([
  ...departments.map(([id]) => id),
  ...Object.keys(API_ONLY_DEPARTMENTS),
]);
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
export function refreshBrands() {
  brands.length = 0;
  brands.push(
    ...[...new Set(products.map((item) => item.brand).filter(Boolean))].sort(),
  );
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
/* Free-text query synonyms — FE mirror of the BE SEARCH_SYNONYMS map
   (Loop 48 FE-1, E1 P3-2/P3-3): the API is the provenance for plain
   search; this map only runs on hydrated paths (deals/category-group/
   bulk) and the API-0 fallback, so its values must land on catalogue
   words exactly like the BE values do. cellphone/mobile -> phone
   (the catalogue says "phone", never "mobile" — the old
   cellphone->mobile pair was a dead chain), jewelry -> jewellery,
   gym -> fitness, trainer(s) -> sneaker(s), television -> tv.
   kurti/kurta are NOT synonyms (plain API truth kurti 1 / kurta 6;
   the old union made fashion-group/bulk return 7 for both). */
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
  cellphone: ["phone"],
  mobile: ["phone"],
  /* Loop 53 FE-1 (E1 P2-1): Banglish transliterations the BE
     SEARCH_SYNONYMS map already resolves (juta/ghori) returned 0
     on the local wholesale matcher. Mirror the BE rows whose
     target is a catalogue word. */
  juta: ["shoe"],
  juto: ["shoe"],
  ghori: ["watch"],
  ladies: ["women"],
  lady: ["women"],
  panjabi: ["kurta"],
  glasses: ["sunglasses"],
  earbuds: ["earphone"],
  earbud: ["earphone"],
  children: ["kids"],
  child: ["kids"],
  tee: ["shirt"],
  tshirt: ["shirt"],
};
/* Loop 53 FE-1 (E1 P2-1): FE mirror of the BE BANGLA_TO_LATIN map
   (backend/src/routes/products.rs). Retail search reaches it via
   the API, but the wholesale keyword matcher + bulk grid run
   locally over the hydrated catalogue and tokenised on
   [^a-z0-9], so q=জুতা/ঘড়ি matched nothing (0 found) while the
   unfiltered grid claimed "More products matching জুতা".
   queryExclusions() translates through this map, so every local
   path (wholesale sweep, bulk grid, hydrated findResults, Sale
   wire query) resolves Bangla exactly like retail. Keep in sync
   with the BE map; unknown Bangla stays raw and matches nothing,
   same as the API. */
const banglaToLatin = {
  "শাড়ি": "saree", "শাড়ী": "saree", "শা\u09dcি": "saree", "শা\u09dcী": "saree",
  "সালোয়ার": "salwar", "কামিজ": "kameez", "কুর্তা": "kurta", "কুর্তি": "kurti",
  "শার্ট": "shirt", "টি-শার্ট": "t-shirt", "টিশার্ট": "t-shirt", "পাঞ্জাবি": "kurta",
  "প্যান্ট": "pant", "জিন্স": "jeans", "জুতা": "shoe", "জুতো": "shoe",
  "স্যান্ডেল": "sandal", "স্নিকার্স": "sneakers", "হিল": "heel", "জ্যাকেট": "jacket",
  "হুডি": "hoodie", "সোয়েটার": "sweater", "ব্লেজার": "blazer", "টপ": "top",
  "স্কার্ট": "skirt", "শর্টস": "shorts", "মোজা": "socks", "টুপি": "cap",
  "ঘড়ি": "watch", "ব্যাগ": "bag", "চশমা": "sunglasses", "সানগ্লাস": "sunglasses",
  "গহনা": "jewellery", "আংটি": "ring", "হার": "necklace", "চুড়ি": "bangle",
  "চু\u09dcি": "bangle", "শাল": "shawl", "ওড়না": "dupatta", "ও\u09dcনা": "dupatta",
  "লেহেঙ্গা": "lehenga", "পারফিউম": "perfume", "ক্রিম": "cream", "সাবান": "soap",
  "শ্যাম্পু": "shampoo", "লিপস্টিক": "lipstick", "মোবাইল": "phone", "ড্রেস": "dress",
  "ফোন": "phone", "ল্যাপটপ": "laptop", "ক্যামেরা": "camera", "হেডফোন": "headphone",
  "ইয়ারফোন": "earphone", "স্পিকার": "speaker", "চার্জার": "charger",
  "কীবোর্ড": "keyboard", "মাউস": "mouse", "টিভি": "tv", "ফ্রিজ": "fridge",
  "খেলনা": "toy", "বই": "book", "চেয়ার": "chair", "টেবিল": "table",
  "বাতি": "lamp", "বিছানা": "bed", "কম্বল": "blanket", "তোয়ালে": "towel",
  "বালিশ": "pillow", "রান্নাঘর": "kitchen", "গাড়ি": "car", "সাইকেল": "cycle",
  "জামা": "dress", "পোশাক": "clothing", "ফ্রক": "dress", "সুগন্ধি": "perfume",
  "স্মার্টফোন": "phone", "চাল": "rice", "তেল": "oil", "চামড়া": "leather",
  "সুতি": "cotton", "সিল্ক": "silk", "জর্জেট": "georgette", "পুরুষ": "men",
  "মহিলা": "women", "মেয়েদের": "women", "মেয়ে": "women", "মহিলাদের": "women",
  "ছেলেদের": "men", "ছেলে": "men", "পুরুষদের": "men", "শিশু": "kids",
  "বাচ্চা": "baby", "লাল": "red", "নীল": "blue", "সবুজ": "green",
  "কালো": "black", "সাদা": "white", "হলুদ": "yellow", "গোলাপি": "pink",
  "বেগুনি": "purple", "কমলা": "orange", "বাদামি": "brown",
};
const banglaPhrases = [
  ["কানের দুল", "earring"],
  ["কানেরদুল", "earring"],
  ["টি শার্ট", "t-shirt"],
];
export function translateBanglaQuery(query) {
  /* ZWNJ/ZWJ/soft-hyphen inside a Bangla word (জু+ZWNJ+তা) must
     not block the lookup — same normalisation class as BE #26. */
  let out = String(query ?? "").replace(/[\u200b-\u200d\u00ad]/g, "");
  for (const [bn, latin] of banglaPhrases)
    if (out.includes(bn)) out = out.split(bn).join(latin);
  return out.split(/\s+/).filter(Boolean).map((tok) => {
    const key = tok.replace(/^[^\p{L}\p{N}-]+|[^\p{L}\p{N}]+$/gu, "").replace(/^-/, "");
    const stem = ["দেরকে", "দের", "গুলো", "ের", "র"]
      .map((suf) => (key.endsWith(suf) && key.length > suf.length ? key.slice(0, -suf.length) : ""))
      .find((st) => st && banglaToLatin[st]);
    let latin = banglaToLatin[key] ?? (stem ? banglaToLatin[stem] : undefined);
    if (!latin && [...key].length >= 2) {
      /* Partial typing (জু, শাড়) translates when every map key it
         prefixes agrees on the Latin word — BE rule. */
      const agreed = new Set(
        Object.entries(banglaToLatin)
          .filter(([bn]) => bn.startsWith(key))
          .map(([, v]) => v),
      );
      if (agreed.size === 1) latin = [...agreed][0];
    }
    if (!latin) return tok;
    /* Keep an exclusion/grouping prefix (-কালো -> -black). */
    const prefix = tok.match(/^[(\-+]+/)?.[0] ?? "";
    const suffix = tok.match(/\)+$/)?.[0] ?? "";
    return `${prefix}${latin}${suffix}`;
  }).join(" ");
}
/* Loop 53 FE-1 (E1 P3-5): Bengali digits in price params
   (min=১০০০&max=২০০০) were silently ignored — Number("১০০০") is
   NaN, so the bounds dropped with no chip/notice (33 results vs
   8 for the ASCII form). Normalise BN->ASCII before any numeric
   judgement, same class as the L52 BN-digit fixes. */
export const normalizeBnDigits = (value) =>
  String(value ?? "").replace(/[০-৯]/g, (d) => "০১২৩৪৫৬৭৮৯".indexOf(d));
/* Loop 48 FE-1: synonym alternates for one token, exported for the
   wholesale matcher sweep in storefront.js (suite.js wholesalePage
   substring-matches name/description with no synonym expansion, so
   wholesale q=gym returned 0 under a "matches more broadly" notice
   while retail/bulk returned 3). */
export const querySynonymAlts = (token) => querySynonyms[token] ?? [];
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
/* Loop 49 FE-1 (E1 P3-5 / BE #28 FE mirror): "-term" exclusion.
   normText strips hyphens, so "-black" used to tokenise as the
   positive word "black" and every local/fallback path (hydrated
   deals/group/bulk, API-0 fallback, Sale full-set, wholesale sweep)
   returned exactly the excluded products. Parse exclusions from the
   RAW query before normalisation: whitespace tokens starting with
   "-" are excluded terms, the rest is the positive query. The API
   path still sends the raw query (backend owns -term there); every
   FE-owned result set applies the exclusion itself, so a fallback
   can never reintroduce an excluded-term product. */
export function queryExclusions(query) {
  const positive = [];
  const excluded = [];
  /* Loop 53 FE-1 (E1 P2-1): translate Bangla first (see
     banglaToLatin above) so local matchers see the same Latin
     tokens the API resolves; -কালো arrives as -black. */
  for (const raw of translateBanglaQuery(String(query ?? "").trim()).split(/\s+/).filter(Boolean)) {
    if (raw.length > 1 && raw.startsWith("-")) {
      for (const term of normText(raw.slice(1)).split(/[^a-z0-9]+/).filter(Boolean))
        if (!excluded.includes(term)) excluded.push(term);
    } else if (raw !== "-") positive.push(raw);
  }
  return { positive: positive.join(" "), excluded };
}
const stemWord = (w) => (w.length > 1 && w.endsWith("s") ? w.slice(0, -1) : w);
/* Does this item carry an excluded term? Same word matching as
   findResults (exact / stem / >=4-char prefix / -es plural, synonym
   alternates included) over name+brand+description+attribute values. */
export function itemHasExcludedTerm(item, excluded) {
  if (!excluded?.length) return false;
  const words = normText(
    `${item.name ?? ""} ${item.brand ?? ""} ${item.description ?? ""} ${Object.values(item.attributes ?? {}).join(" ")}`,
  ).split(/[^a-z0-9]+/).filter(Boolean);
  const hit = (word) =>
    words.some(
      (hay) =>
        hay === word ||
        stemWord(hay) === stemWord(word) ||
        (Math.min(hay.length, word.length) >= 4 &&
          (hay.startsWith(word) || word === hay + "es")),
    );
  return excluded.some(
    (term) => hit(term) || (querySynonyms[term] ?? []).some(hit),
  );
}
/* Loop 39 FE-1 (E1 P3-1): did-you-mean for typo queries. q=shooe /
   shose / labtop were a dead end (0 results, no suggestion anywhere).
   Vocabulary is real catalogue language only: taxonomy department /
   subcategory words (singularised — "Shoes" -> shoe, the form product
   names carry), brand words, and, once hydrated, product-name words
   with frequencies for ranking. A token already in the vocabulary is
   never "corrected" (q=insole is a real word with 0 stock, not a
   typo). Callers verify the corrected query actually returns results
   before presenting it as a link where they can (market.js); the
   suggestion dropdown shows it as a pick. Returns "" when nothing is
   close enough. */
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
/* Damerau (optimal string alignment): a transposed pair (shose ->
   shoe is a deletion; "phnoe" -> phone is a transposition) costs 1. */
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
/* Loop 46 FE-1 (E1 P3-3): typo queries that silently return a SUBSET.
   q=shoez / dresss / dressy: the API honestly returns 0, then the
   local fallback predicate matches only items whose haystack word is
   a proper prefix of the typed token (wordHit's word.startsWith(hay)
   arm) — 5 of 33 shoes, 13 of 21 dresses, no notice, while sibling
   typos (shooe) get an honest 0 + did-you-mean. A correction counts
   as this class only when a changed token is the correction plus
   extra letters (shoez>dresss>dressy); a prefix query (sho, snea)
   is the reverse and is never flagged, and neither is a token the
   API itself matches in full (watchs = watch, 5=5 — the flag is set
   only on the local-fallback/hydrated path in findResultsRemote,
   after proving the corrected query returns strictly more). */
function typoPartialCorrection(query) {
  const correction = didYouMean(query);
  if (!correction) return "";
  const tokens = normText(query).split(/[^a-z0-9]+/).filter(Boolean);
  const fixed = correction.split(" ");
  const partial = tokens.some(
    (token, i) =>
      fixed[i] &&
      fixed[i] !== token &&
      token.length > fixed[i].length &&
      token.startsWith(fixed[i]),
  );
  return partial ? correction : "";
}
/* Loop 46 FE-1: boot-time reserve candidate for the home banner.
   The verdict is post-fetch, but the banner sits above the facet
   rail + grid, so unhiding it then shoved both down (CLS 0.0238
   EN1280 q=shoez). Reserving its height pre-paint for likely
   candidates fixes the filed cases; a plain trailing "s" after a
   non-s correction (watchs) is excluded because the API stems
   those to the full set, so reserving would only add a collapse
   shift there. dresss (correction ends in s) still reserves. */
export function typoPartialReserve(query) {
  /* Loop 47 FE-1: the wordHit tightening above removed the silent-
     subset class this reserve existed for (shoez/dresss now return
     the honest 0 + did-you-mean), so reserving the banner would
     only collapse it post-fetch and shift the grid. No reserve;
     the _typoPartial notice machinery stays as a guard if the
     matcher ever broadens again. */
  void query;
  return false;
}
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
  /* Loop 44 FE-1 (E1 P3-3): list rows carry attributes:{} (detail-only
     field), so validating against the catalogue dropped EVERY stated
     attr_ value — shared links silently rendered unfiltered. Keep the
     stated value (sanitised) like brand/seller: the API judges it
     (unknown value = honest 0 + chip), never a silent unfilter. */
  const attrs = {};
  for (const [key, value] of params.entries()) {
    if (!key.startsWith("attr_") || !value) continue;
    const attr = key.slice(5).trim().slice(0, 40);
    const hit = String(value).trim().slice(0, 80);
    if (!attr || !hit) continue;
    attrs[attr] ??= [];
    if (!attrs[attr].some((v) => v.toLowerCase() === hit.toLowerCase()))
      attrs[attr].push(hit);
  }
  for (const list of Object.values(attrs)) list.sort();
  return attrs;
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
/* Loop 27 FE-1 (E1 P3-2): invalid filter params were handled
   inconsistently and silently — an unknown brand/rating was dropped
   (unfiltered results, no notice) while an unknown sub filtered to
   0 under home chrome. One semantics now for brand/rating/sub: the
   stated filter stays applied (so it honestly matches nothing), the
   chip stays visible to clear it, and `invalid` lets the surface
   explain the empty state. Brand/sub validity can only be proven
   once the catalogue/departments have loaded (brands starts empty,
   API-only subs join departmentMap late), so an unmatched value is
   recorded as suspect; callers re-run this after hydration and the
   notice only renders on a 0-result view, so a valid-but-unloaded
   value with real results never shows it. */
/* Loop 29 FE-1 (E1 P1/P3-1): ?seller= is the shopper's stated store
   filter (with ?store= as a wrong-name alias a shared link may carry).
   Store ids are lowercase slugs, so the raw value is trimmed +
   lowercased here: a hand-typed DEMO-STORE link filters the same store
   instead of silently un-filtering. The value stays applied even before
   the store list hydrates (like brand/sub) — that is what makes a bare
   ?seller= load render the filtered layout from the first paint instead
   of painting home and flipping seconds later (CLS 0.642/0.754). */
export const sellerParamValue = (params) =>
  (params.get("seller") || params.get("store") || "").trim().slice(0, 80).toLowerCase();
export const storeForSellerParam = (value) =>
  stores.find(
    (store) =>
      store.id?.toLowerCase() === value || store.slug?.toLowerCase() === value,
  ) ?? null;
export function invalidFilterParams(params) {
  const invalid = [];
  /* Loop 28 FE-1 (E1 P3-1): department/sort/min/max/deals were the
     remaining silent drops. Department joins brand/rating/sub
     semantics (stays applied, honestly matches nothing — see
     findResultsRemote/findResults, chip + empty-state notice).
     Sort/min/max/deals are modifiers: the valid remainder still
     applies, so they only record here and the surface shows a
     notice above the (real) results instead of zeroing them.
     Department validity is suspect pre-hydration like sub (API-only
     departments merge into departmentMap late); callers re-run this
     after hydration, and the notice only renders on a 0-result
     view. Sort/min/max/deals validity is deterministic. */
  const deptRaw = (params.get("department") || "").trim().slice(0, 40);
  /* Loop 37 FE-1 (E1 P3-4): department ids are lowercase slugs, so
     judge case-insensitively — ?department=TECH is the Tech
     department, not an unknown one (searchState resolves it the
     same way). A truly unknown value keeps its original casing in
     the chip/notice so the shopper sees what they typed. */
  const deptKey = deptRaw.toLowerCase();
  if (
    deptRaw &&
    deptKey !== "all" &&
    deptKey !== "deals" &&
    !known.has(deptKey) &&
    !departmentMap[deptKey] &&
    !groupIds.has(deptKey)
  )
    invalid.push({ key: "department", value: deptRaw });
  const sortRaw = (params.get("sort") || "").trim().slice(0, 20);
  if (sortRaw && !sorting.includes(sortRaw))
    invalid.push({ key: "sort", value: sortRaw });
  /* Loop 52 FE-1 (E1 P3-4): ?feed=zzzz silently rendered home —
     feed is a modifier like sort (best/new only), so it records
     here and rides the notice + clearable chip. */
  const feedRaw = (params.get("feed") || "").trim().slice(0, 20);
  if (feedRaw && !["best", "new"].includes(feedRaw.toLowerCase()))
    invalid.push({ key: "feed", value: feedRaw });
  /* Loop 33 FE-1 (E1 P3-C3): a spaces-only query silently rendered
     the unfiltered catalogue under a Results-for-" " title, a
     reversed min/max was silently swapped, and a negative bound was
     silently clamped to 0 — all with no notice and no chip. All
     three are modifiers (the valid remainder still applies: trimmed
     query / swapped range / clamped bound), so they record here and
     ride the modifier notice + clearable chip like sort/page. */
  const qRaw = params.get("q") || params.get("search") || "";
  if (qRaw && !qRaw.trim())
    invalid.push({ key: "q", value: qRaw.slice(0, 20) });
  const priceRaw = {};
  for (const key of ["min", "max"]) {
    /* Loop 36 FE-1 (E1 P3): the old slice(0, 20) truncated a
       21-digit bound to 20 digits in the stored raw value, so the
       notice/chip/URL round-trip named a different number than the
       shopper asked for. Finite raws keep 128 chars; junk stays 20. */
    const rawFull = normalizeBnDigits((params.get(key) || "").trim());
    const raw = rawFull && Number.isFinite(Number(rawFull)) ? rawFull.slice(0, 128) : rawFull.slice(0, 20);
    priceRaw[key] = raw;
    if (raw && !Number.isFinite(Number(raw)))
      invalid.push({ key, value: raw });
    else if (raw && Number(raw) < 0)
      invalid.push({ key, value: raw, reason: "negative" });
    /* Loop 35 FE-1 (E1): a huge bound (min=1e21,
       max=99999999999999999999) is finite and integer, so it was
       stored verbatim and sent as min_price=1e+21 — the API's i64
       price cannot parse that, every render 400'd, the heal poller
       retried the same 400, and the shopper got a connection error
       with no notice and a chip reading "Over ৳1,000,000,000,…".
       Clamp to PRICE_CAP (catalog.js — far above any real price,
       so the match set is unchanged) and record here for the
       modifier notice + clearable chip, like negative/fractional.
       Checked before fractional: a huge fractional bound is
       clamped, and the notice must name the cap it was treated as. */
    else if (raw && Number(raw) > PRICE_CAP)
      invalid.push({ key, value: raw, reason: "huge" });
    /* Loop 34 FE-1 (E1): a fractional bound (min=10.5) was stored
       verbatim and sent as min_price=10.5 — the API's price is an
       integer taka amount, so every render 400'd and the heal
       poller retried the same 400, leaving a connection error
       instead of results. Prices are whole taka, so the bound is
       rounded to the equivalent whole-taka bound (min up, max
       down: price >= 10.5 is price >= 11) and recorded here for
       the modifier notice + clearable chip, like negative. */
    else if (raw && !Number.isInteger(Number(raw)))
      invalid.push({ key, value: raw, reason: "fractional" });
  }
  /* Reversed check on the ROUNDED bounds too: min=10.5&max=10.9 is
     not reversed raw, but rounds to 11 > 10, which the API would
     400 as an invalid range — swap + notice like a raw reversal. */
  const roundedBound = (key) => {
    const n = Number(priceRaw[key]);
    if (!priceRaw[key] || !Number.isFinite(n)) return null;
    /* Loop 35 FE-1: judge reversal on the clamped bounds the API
       will actually see (min=1e21&max=5 swaps cap/5, not 1e21/5). */
    return Math.min(PRICE_CAP, Math.max(0, key === "min" ? Math.ceil(n) : Math.floor(n)));
  };
  const roundedMin = roundedBound("min");
  const roundedMax = roundedBound("max");
  if (
    roundedMin !== null && roundedMax !== null &&
    roundedMin > roundedMax
  )
    invalid.push({ key: "price-range", value: `${priceRaw.min}|${priceRaw.max}` });
  const dealsRaw = (params.get("deals") || "").trim().slice(0, 20);
  if (dealsRaw && dealsRaw !== "1" && dealsRaw !== "0")
    invalid.push({ key: "deals", value: dealsRaw });
  /* Loop 38 FE-1 (E1 P3-2): stock=zzz/true was the last silent
     modifier — searchState only honours stock=1, so the shared link
     rendered unfiltered with no chip/notice, unlike deals=zzz.
     Modifier semantics like deals: real results render, notice +
     clearable chip name the raw value. stock=0 stays a valid off. */
  const stockRaw = (params.get("stock") || "").trim().slice(0, 20);
  if (stockRaw && stockRaw !== "1" && stockRaw !== "0")
    invalid.push({ key: "stock", value: stockRaw });
  /* Loop 30 FE-1: page=abc/-5/0/2.5 was the last silent modifier —
     searchState clamped it to 1 with no notice, so a shared link
     landed on page 1 pretending page abc/-5 was honoured. Modifier
     semantics like sort/min/max/deals: page 1 (the valid remainder)
     renders, the notice + clearable chip name the raw value. */
  const pageRawFull = (params.get("page") || "").trim();
  const pageRaw = pageRawFull.slice(0, 20);
  /* Loop 37 FE-1 (E1 P3-1): an astronomical page
     (99999999999999999999) is all digits, so it passed as valid,
     Number() rounded it to 1e20, and that reached the API — offset
     overflow, false "Couldn't load products", banner naming the
     rounded number. Past PAGE_CAP (catalog.js) it records as
     "huge": searchState clamps the stored page to the cap, the
     over-range path settles on the last page, and the notice names
     no number at all (echoing 20 digits helps nobody). Judged on
     the zero-stripped digit count so page=000…02 stays page 2 and
     a 400-digit value never reaches Number() as Infinity. */
  const pageDigits = pageRawFull.replace(/^0+/, "");
  if (pageRaw && !(/^\d+$/.test(pageRawFull) && Number(pageRawFull) >= 1))
    invalid.push({ key: "page", value: pageRaw });
  else if (/^\d+$/.test(pageRawFull) && pageDigits.length > String(PAGE_CAP).length)
    invalid.push({ key: "page", value: pageRaw, reason: "huge" });
  else if (/^\d+$/.test(pageRawFull) && Number(pageRawFull) > PAGE_CAP)
    invalid.push({ key: "page", value: pageRaw, reason: "huge" });
  const brandRaw = (params.get("brand") || "").trim().slice(0, 30);
  if (brandRaw && !brands.some((b) => b.toLowerCase() === brandRaw.toLowerCase()))
    invalid.push({ key: "brand", value: brandRaw });
  /* Loop 29 FE-1: an unknown seller was the last silent drop (plain
     home, no chip, no notice). Suspect pre-hydration like brand — the
     store list starts empty — and re-judged after hydration; the
     notice/chip only call it invalid once stores are actually loaded
     and none matches, so a valid empty store never gets the notice. */
  const sellerRaw = sellerParamValue(params);
  if (sellerRaw && !storeForSellerParam(sellerRaw))
    invalid.push({ key: "seller", value: sellerRaw });
  const ratingRaw = (params.get("rating") || "").trim();
  if (ratingRaw && ![0, 3, 4, 5].includes(Number(ratingRaw)))
    invalid.push({ key: "rating", value: ratingRaw.slice(0, 10) });
  const subRaw = (params.get("sub") || "").trim().slice(0, 80);
  if (subRaw) {
    const cat = (params.get("department") || "").trim().toLowerCase();
    const deptIds =
      cat && cat !== "all"
        ? (categoryGroups[cat] ?? [cat])
        : Object.keys(departmentMap);
    const knownSub =
      subIdToName.has(subRaw) ||
      deptIds.some((id) =>
        (departmentMap[id]?.children ?? []).some(
          (child) =>
            child.toLowerCase() === subRaw.toLowerCase() ||
            slugSub(child) === slugSub(subRaw) ||
            `${id}-${slugSub(child)}` === subRaw.toLowerCase(),
        ),
      );
    if (!knownSub) invalid.push({ key: "sub", value: subRaw });
  }
  return invalid;
}
export function searchState(params) {
  /* Loop 33 FE-1 (E1 P3-N2): department whitespace was inconsistent
     — " electronics " silently rendered home while "ELECTRONICS"
     honestly matched nothing with a chip. Trim like every other
     param (invalidFilterParams already did), so a padded known
     department resolves and a padded unknown one gets the same
     chip + notice as its unpadded form. Loop 37 FE-1 (E1 P3-4):
     case is no longer strict either — department ids are lowercase
     slugs, so ?department=TECH / Deals / ALL resolve exactly like
     their lowercase forms (invalidFilterParams judges the same
     way; a truly unknown value still chips + notices). */
  const cat = (params.get("department") || "").trim().toLowerCase();
  const minRaw = number(params.get("min"), "min");
  const maxRaw = number(params.get("max"), "max");
  const brandRaw = (params.get("brand") || "").slice(0, 30);
  const ratingRaw = (params.get("rating") || "").trim();
  const ratingValid = [0, 3, 4, 5].includes(Number(ratingRaw));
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
    /* Loop 33 FE-1: trim the query — " shoe " kept its padding in
       the title/H1 and a spaces-only q titled the unfiltered
       catalogue Results for " " (notice + chip via invalid above). */
    query: (params.get("q") || params.get("search") || "").trim().slice(0, 140),
    order: sorting.includes(params.get("sort"))
      ? params.get("sort")
      : ({ best: "best", new: "new" }[(params.get("feed") || "").trim().toLowerCase()] ?? "featured"),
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
    /* Invalid rating (9, abc, 2…): keep an unsatisfiable threshold so
       the view is the same honest empty state as an unknown
       brand/sub, instead of silently dropping to unfiltered results.
       The chip/notice carry the raw value (see invalid below). */
    rating: ratingValid
      ? Number(ratingRaw)
      : Math.min(99, Math.max(9, Math.trunc(Number(ratingRaw)) || 9)),
    /* Unknown brand: keep it applied (0 results + clearable chip +
       notice) rather than silently showing everything. Known brands
       normalise to catalogue casing so the control marks them. */
    brand:
      brands.find((b) => b.toLowerCase() === brandRaw.toLowerCase()) ??
      brandRaw.trim(),
    invalid: invalidFilterParams(params),
    /* Loop 29 FE-1: keep the stated seller applied from boot (canonical
       id when the store list is already live, the normalised raw value
       otherwise) so the first paint is the filtered layout. An unknown
       seller honestly matches nothing + chip + notice, like brand. */
    seller: storeForSellerParam(sellerParamValue(params))?.id ?? sellerParamValue(params),
    bulk: params.get("mode") === "bulk",
    deal: params.get("deals") === "1",
    /* PK-C (S-02): free-shipping and Nook Choice are part of the one
       URL contract now — both surfaces parse and emit them, so a
       search URL round-trips them. */
    freeship: params.get("freeship") === "1",
    choice: params.get("choice") === "1",
    stock: params.get("stock") === "1",
    /* Loop 34 FE-1 (E1): page=2.5 trunc'd to page 2 while the
       notice claimed "the first page is shown" — dishonest. A
       non-integer / non-positive page is invalid (recorded above)
       and lands on page 1, exactly as the notice says. A valid
       integer past the last page is judged in render() once the
       page count is known (over-range notice there). */
    /* Loop 37 FE-1: clamp an astronomical page to PAGE_CAP — the
       fetch then proves it over-range and settles on the last page
       (notice via the "huge" invalid entry), instead of sending a
       JS-rounded 1e20 to the API. */
    page: /^\d+$/.test((params.get("page") || "").trim()) && Number(params.get("page")) >= 1
      ? Math.min(PAGE_CAP, Number(params.get("page")))
      : 1,
    attrs: attrState(params),
    /* Loop 46 FE-1: stray duplicate `invalid,` shorthand (concurrent
       20:18 edit) referenced an undefined variable and broke every
       searchState() call — home + search rendered 0 cards with
       "invalid is not defined". The real entry is
       `invalid: invalidFilterParams(params)` above. */
  };
}
/* Whole-taka bound: min rounds up, max rounds down (see the
   fractional arm in invalidFilterParams), negatives clamp to 0,
   huge bounds clamp to PRICE_CAP (Loop 35 FE-1). The stored bound
   is therefore always an integer the API accepts. */
const number = (value, key = "min") => {
  const normalized = value === null ? "" : normalizeBnDigits(String(value).trim());
  return normalized === "" || !Number.isFinite(Number(normalized))
    ? ""
    : Math.min(PRICE_CAP, Math.max(0, key === "max" ? Math.floor(Number(normalized)) : Math.ceil(Number(normalized))));
};
/* PK-C (S-02): the single shared URL contract. stateParams() is the
   canonical serialisation; urlState() (homepage, keeps the #catalogue
   anchor) and the suite search/wholesale pages both build from it, so
   a search URL means the same thing on both surfaces. */
export function stateParams(state) {
  const params = new URLSearchParams();
  /* Loop 28 FE-1: invalid raw values round-trip through the URL
     (department=zzz, sort=zzz, min=abc, deals=abc) so a pushState
     or a sibling chip link never silently launders them away; the
     chip that clears one drops its invalid entry and the param
     disappears with it. */
  const invalidRaw = (key) =>
    (state.invalid ?? []).find((i) => i.key === key)?.value ?? "";
  /* Loop 33 FE-1: a negative bound is stored clamped (0) and a
     reversed range stored swapped — emit the raw values while the
     invalid entry stands, or a sibling chip link would launder the
     notice away. Clearing the chip drops the entry and the sane
     stored values serialise instead. */
  const priceRangeRaw = invalidRaw("price-range").split("|");
  const boundRaw = (key, stored) =>
    priceRangeRaw.length === 2
      ? priceRangeRaw[key === "min" ? 0 : 1]
      : stored === ""
        ? invalidRaw(key)
        : (state.invalid ?? []).some((i) => i.key === key && (i.reason === "negative" || i.reason === "fractional" || i.reason === "huge"))
          ? invalidRaw(key)
          : stored;
  for (const [key, value] of Object.entries({
    q: state.query || invalidRaw("q"),
    department:
      state.category === "all" ? invalidRaw("department") : state.category,
    sub: state.sub,
    sort: state.order === "featured" ? invalidRaw("sort") : state.order,
    feed: invalidRaw("feed"),
    min: boundRaw("min", state.min),
    max: boundRaw("max", state.max),
    rating: state.rating || "",
    seller: state.seller,
    brand: state.brand,
    mode: state.bulk ? "bulk" : "",
    deals: state.deal ? "1" : invalidRaw("deals"),
    freeship: state.freeship ? "1" : "",
    choice: state.choice ? "1" : "",
    stock: state.stock ? "1" : invalidRaw("stock"),
    /* Loop 34 FE-1: an over-range page (999 past 41 pages) must
       never round-trip — the clamped last page is the real state,
       so page 1 serialises clean instead of resurrecting 999.
       Loop 37 FE-1: same for a "huge" page still sitting at
       PAGE_CAP pre-fetch — serialising the cap would launder the
       astronomical ask into a merely-absurd one; once clamped to
       the real last page that page serialises as itself. */
    page: (state.invalid ?? []).some((i) => i.key === "page" && i.reason === "huge") && state.page >= PAGE_CAP
      ? ""
      : state.page > 1
        ? state.page
        : (state.invalid ?? []).some((i) => i.key === "page" && i.reason === "over-range")
          ? ""
          : invalidRaw("page"),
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
/* Loop 36 FE-1 (E1 P3): huge-price cosmetics. Echoing the raw bound
   verbatim printed a 20-digit wall in EN and mixed script in BN
   (bnDigits converts digits only: 1e21 -> "১e২১"). plainPrice()
   returns a clean plain-decimal echo for in-range bounds (expanding
   exponent forms like 1e-3) and null past PRICE_CAP, where callers
   use cap wording instead of echoing the raw value at all. */
const plainPrice = (raw) => {
  const n = Number(raw);
  if (!Number.isFinite(n) || Math.abs(n) > PRICE_CAP) return null;
  const str = String(n);
  return /e/i.test(str) ? n.toFixed(20).replace(/0+$/, "").replace(/\.$/, "") : str;
};
/* Loop 37 FE-1 (E1 P3-5): the invalid-bound chip/notice echoed the
   raw bound ungrouped ("price: ৳5000 – ৳100") beside the applied
   range chip's grouped "৳100 – ৳5,000". groupedPrice() formats a
   plainPrice() echo with thousand grouping in both languages
   (BN via displayNumber, fraction digits kept verbatim). */
const groupedPrice = (raw) => {
  const plain = plainPrice(raw);
  if (plain === null) return null;
  const sign = plain.startsWith("-") ? "-" : "";
  const [whole, fraction] = plain.replace("-", "").split(".");
  const en = Number(whole).toLocaleString("en-US") + (fraction ? `.${fraction}` : "");
  const bn = displayNumber(Number(whole)) + (fraction ? `.${bnDigits(fraction)}` : "");
  return t(`৳${sign}${en}`, `৳${sign}${bn}`);
};
const priceBoundChip = (raw) => {
  const grouped = groupedPrice(raw);
  if (grouped !== null) return grouped;
  if (Number(raw) > PRICE_CAP)
    return t(`over ৳${PRICE_CAP.toLocaleString("en-US")}`, `৳${displayNumber(PRICE_CAP)}-এর বেশি`);
  if (Number(raw) < 0) return t("below ৳0", "৳০-এর নিচে");
  return t(`৳${raw}`, `৳${bnDigits(raw)}`);
};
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
      /* Loop 28 FE-1 r2: custom range chip was Latin digits in BN. */
      return t(
        `৳${fmt(min)} – ৳${fmt(max)}`,
        `৳${displayNumber(Number(min))} – ৳${displayNumber(Number(max))}`,
      );
    if (min !== "")
      return t(`Over ৳${fmt(min)}`, `৳${displayNumber(Number(min))}-এর বেশি`);
    return t(`Under ৳${fmt(max)}`, `৳${displayNumber(Number(max))}-এর নিচে`);
  };
  if (state.sub)
    /* Loop 15 FE-1: sub names have dictionary entries (Jeans → জিন্স);
       the chip was raw English in BN. label() is identity in EN and
       for unknown names. */
    chips.push({ label: label(state.sub), next: { ...state, sub: "", invalid: (state.invalid ?? []).filter((i) => i.key !== "sub") } });
  if (state.brand)
    chips.push({ label: state.brand, next: { ...state, brand: "", invalid: (state.invalid ?? []).filter((i) => i.key !== "brand") } });
  if (state.seller) {
    const seller = storeForSellerParam(state.seller.toLowerCase());
    /* Loop 29 FE-1 (E1 P3-2): the generic store name goes through
       label() — BN chip read "Store x" while the rest was Bangla
       ("Store" -> দোকান, "Business Store" -> বিজনেস স্টোর; a real store
       name is identity). Before the store list hydrates the chip holds
       the generic label at the exact one-line row height (no late
       insertion, no workspace shift); once stores are loaded and none
       matches, the chip names the invalid value instead (truncated so
       a junk value cannot wrap the row to a second line late). */
    const provenInvalid = !seller && stores.length > 0 && isCatalogLoaded();
    const shownSeller = state.seller.length > 16 ? state.seller.slice(0, 16) + "…" : state.seller;
    chips.push({
      label: seller
        ? label(seller.name)
        : provenInvalid
          ? t(`seller: ${shownSeller}`, `বিক্রেতা: ${bnDigits(shownSeller)}`)
          : label("Store"),
      next: { ...state, seller: "", invalid: (state.invalid ?? []).filter((i) => i.key !== "seller") },
    });
  }
  if (state.rating) {
    /* Loop 28 FE-1 (E1 P3-2): an invalid rating (abc/-1/5.5) is
       stored as an unsatisfiable 9, so the chip read "9★" while the
       notice named the raw value. The chip now carries the raw
       value the shopper actually asked for. */
    const invalidRating = (state.invalid ?? []).find((i) => i.key === "rating");
    chips.push({
      label: invalidRating
        ? `${t(invalidRating.value, bnDigits(invalidRating.value))}★`
        : state.rating === 5
          ? "★★★★★"
          : state.rating > 5
            ? `${displayNumber(state.rating)}★`
            : /* Loop 38 FE-1 (E1 P3-1): rating=3 chip mislabelled as
                 ★★★★ & up — echo the actual threshold. */
              t(`${"★".repeat(state.rating)} & up`, `${"★".repeat(state.rating)} ও উপরে`),
      next: { ...state, rating: 0, invalid: (state.invalid ?? []).filter((i) => i.key !== "rating") },
    });
  }
  /* Loop 28 FE-1 (E1 P3-1): clearable chips for the newly-honest
     invalid params, labelled with the raw value like brand/sub. */
  for (const { key, value, reason } of state.invalid ?? []) {
    if (!["department", "sort", "feed", "min", "max", "deals", "stock", "page", "q", "price-range"].includes(key)) continue;
    /* Loop 34 FE-1: over-range page gets the notice + clean pager,
       no chip — it is only proven after the fetch, and a chip row
       inserting late above the grid would shift it (CLS). The
       pager itself is the way out. Loop 37 FE-1: same for a huge
       page — a chip echoing 20 digits is a wall, not a control. */
    if (key === "page" && (reason === "over-range" || reason === "huge")) continue;
    /* Loop 33 FE-1: the spaces-only q chip names what was typed
       (the raw value is invisible); the reversed-range chip shows
       the range as asked, while the price chip below shows the
       swapped range actually applied. Clearing a negative bound
       chip drops that bound entirely instead of leaving the
       clamped ৳0 behind. */
    const chipLabel =
      key === "q"
        ? t("search: (spaces only)", "খোঁজ: (শুধু স্পেস)")
        : key === "price-range"
          ? /* Loop 41 FE-1 (E1 P3-2): chip showed the raw inverted
               range ("price: ৳5,000 – ৳100") while the applied range
               is the swapped one — and Loop 39 suppressed the applied
               chip, so the only chip mislabelled the filter. Show the
               actual applied min–max (state bounds, already swapped/
               clamped/rounded); the modifier notice still explains
               the swap EN/BN. */
            t(
              `price: ${priceBoundChip(state.min)} – ${priceBoundChip(state.max)}`,
              `দাম: ${priceBoundChip(state.min)} – ${priceBoundChip(state.max)}`,
            )
          : (key === "min" || key === "max") && ["huge", "negative", "fractional"].includes(reason)
            ? t(
                `${key}: ${priceBoundChip(value)}`,
                `${key === "min" ? "সর্বনিম্ন" : "সর্বোচ্চ"}: ${priceBoundChip(value)}`,
              )
            : t(`${key}: ${value}`, `${{ department: "বিভাগ", sort: "সাজানো", feed: "ফিড", min: "সর্বনিম্ন", max: "সর্বোচ্চ", deals: "ডিল", stock: "স্টক", page: "পৃষ্ঠা" }[key]}: ${bnDigits(value)}`);
    chips.push({
      label: chipLabel,
      next: {
        ...state,
        ...(key === "department" ? { category: "all" } : {}),
        ...(key === "q" ? { query: "" } : {}),
        ...(key === "min" ? { min: "" } : {}),
        ...(key === "max" ? { max: "" } : {}),
        /* Clearing one bound of a reversed/fractional pair must not
           leave the price-range entry re-emitting both raw bounds. */
        invalid: (state.invalid ?? []).filter(
          (i) => i.key !== key && !((key === "min" || key === "max") && i.key === "price-range"),
        ),
      },
    });
  }
  /* Loop 39 FE-1 (E1 P3-3): a swapped range rendered TWO chips for
     one filter — the invalid "price: ৳5,000 – ৳100" plus the applied
     "৳100 – ৳5,000" — and Clear all counted 2 (min=-500&max=abc
     counted 3 with "Over ৳0"). When every applied bound is already
     represented by an invalid price chip (price-range covers both;
     a negative/fractional/huge bound covers its clamped self; a
     non-numeric bound applies nothing), the applied-range chip is
     the duplicate: suppress it. A genuinely separate bound
     (min=abc&max=1000) keeps its applied chip. Clearing the invalid
     chip then reveals the applied chip, one at a time. */
  const priceInvalidKeys = new Set(
    (state.invalid ?? []).filter((i) => ["min", "max", "price-range"].includes(i.key)).map((i) => i.key),
  );
  const appliedBoundsCovered =
    priceInvalidKeys.has("price-range") ||
    ((state.min === "" || priceInvalidKeys.has("min")) &&
      (state.max === "" || priceInvalidKeys.has("max")) &&
      priceInvalidKeys.size > 0);
  if ((state.min !== "" || state.max !== "") && !appliedBoundsCovered)
    chips.push({
      label: priceLabel(state.min, state.max),
      /* Loop 33 FE-1: clearing the price chip must also drop the
         negative/reversed invalid entries, or stateParams would
         re-emit the raw bounds and resurrect the filter. */
      next: {
        ...state,
        min: "",
        max: "",
        invalid: (state.invalid ?? []).filter(
          (i) => !["min", "max", "price-range"].includes(i.key),
        ),
      },
    });
  /* Loop 8 (J2): every fixed chip label goes through label() — the
     hardcoded English strings below used to render untranslated in bn
     mode. Sub / brand / seller chips are proper names and stay as-is;
     the rating chip is stars only. */
  if (state.deal)
    chips.push({ label: label("Sale"), next: { ...state, deal: false } });
  if (state.freeship)
    /* Loop 49 FE-1 (E1 P3-2): this filter is flag-based (542 items,
       163 of them under ৳1,500; 20 items at/over ৳1,500 excluded), so
       the old "৳1,500 or more" chip/facet label misdescribed the set
       it produced. The label now names the flag truthfully; the
       ৳1,500 order rule stays on the promo card / ship notes, which
       are about checkout, not this filter. */
    chips.push({ label: label("Free shipping"), next: { ...state, freeship: false } });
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
        label: `${label(group?.label ?? key)}: ${t(value, bnDigits(value))}`,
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
    invalid: [],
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
    `<a class="filter-chip filter-chip-clear" href="${esc(hrefFor(cleared))}">${label("Clear all")} (${displayNumber(chips.length)})</a></div>`
  );
}
/* Loop 27 FE-1: the shared empty-state notice for invalid filter
   params (brand/rating/sub) — same wording shape for all three, EN+BN.
   Returns "" when nothing is invalid. Callers render it only on a
   0-result view (a suspect-but-valid value with results stays silent)
   and append their own Clear-filters control. */
export function invalidFilterNoticeHTML(state) {
  /* Loop 28 FE-1 (E1 P3-3): brand/sub/department suspects are only
     proven once the catalogue/departments hydrate — before that a
     known brand in any case (brand=nike) painted the "may be
     misspelled" notice, then the post-hydration re-render swapped
     it for the generic empty text and the fallback deals rail
     below shifted (CLS 0.105, 6/6). Suspects stay silent until
     hydration proves them; rating is deterministic and always
     speaks. Modifier keys (sort/min/max/deals) never zero the
     results, so they are not empty-state material — see
     invalidModifierNoticeHTML. */
  const invalid = (state.invalid ?? []).filter(
    ({ key, value }) =>
      key === "rating" ||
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
        : key === "rating"
        ? t(
            `No products match the “${esc(value)}” rating filter. Ratings go up to 5 stars.`,
            `“${esc(bnDigits(value))}” রেটিং ফিল্টারের সঙ্গে কোনো পণ্য মিলছে না। রেটিং সর্বোচ্চ ৫ তারকা পর্যন্ত হয়।`,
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
/* Loop 28 FE-1 (E1 P3-1): invalid sort/min/max/deals keep the real
   results, so their honest notice rides above the grid instead of
   the empty state. Deterministic validity — safe to paint at boot,
   pre-hydration, with no false-positive flash. */
export function invalidModifierNoticeHTML(state, pick = null) {
  const invalid = (state.invalid ?? []).filter(({ key, reason }) =>
    ["sort", "feed", "min", "max", "deals", "stock", "page", "q", "price-range"].includes(key) &&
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
/* PK-C: AliExpress-style facet form (shared by the homepage and the
   suite search / wholesale pages).
   - NO Department select (S-15 superset per the PK-C brief: search has
     no Category filter; the department is set by navigation, not by a
     facet).
   - Deals & discounts: Sale + Free shipping (flag-based; Loop 49) (+ Nook Choice).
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
/* Query tokens re-matched against name/brand/description only (see
   the scoped walk in brandFilterHTML for why). Shared with
   hasVisibleBrand below so a pre-hydration brand-presence probe
   over server rows decides exactly what the settled facet will. */
function brandQueryHit(query) {
  /* Loop 49 FE-1: -term tokens are exclusions, not required words —
     requiring "black" here emptied the brand facet for shoe -black
     rows that had already passed the exclusion. */
  const tokens = normText(queryExclusions(query).positive).split(/\s+/).filter(Boolean);
  return (item) => {
    if (!tokens.length) return true;
    const words = normText(`${item.name} ${item.brand ?? ""} ${item.description ?? ""}`)
      .split(/[^a-z0-9]+/).filter(Boolean);
    const stem = (w) => (w.length > 1 && w.endsWith("s") ? w.slice(0, -1) : w);
    return tokens.every((token) =>
      words.some((hay) =>
        hay === token ||
        stem(hay) === stem(token) ||
        (Math.min(hay.length, token.length) >= 4 &&
          (hay.startsWith(token) || token.startsWith(hay))) ||
        /* Loop 44 FE-1 (E1 P3-2): server search matches "dress" inside
           "Nightdress", so Red Rose (3) vanished from the brand facet.
           Suffix match for >=4-char tokens mirrors that without the
           substring false positives ("car" in "care"). */
        (token.length >= 4 && hay.length > token.length && hay.endsWith(token))) ||
      (querySynonyms[token] ?? []).some((alt) =>
        words.some((hay) => hay === alt || stem(hay) === stem(alt))));
  };
}
/* Council Loop 26 FE-1 (E1 P3-1): would the settled Brand facet
   offer any option for these result rows? Programme brands
   ("Nook Choice", "Generic") never count unless selected — the
   same end state brandFilterHTML + the market.js scope pass
   produce. market.js probes the full server set with this BEFORE
   first paint, so a no-brand set never paints the 440px
   aria-busy shell only to collapse it on settle. */
export function hasVisibleBrand(rows, query, selectedBrand = "") {
  const queryHit = brandQueryHit(query);
  const selected = (selectedBrand ?? "").toLowerCase();
  return (rows ?? []).some((item) => {
    if (!item?.brand || !queryHit(item)) return false;
    const key = item.brand.toLowerCase();
    return selected === key || (key !== "nook choice" && key !== "generic");
  });
}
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
       findResults()' haystack is broader (seller/attrs/sub + synonym
       and prefix arms), so its set can exceed the server grid — the
       exact D2-04 dead-brand list. Name/brand/description is what the
       server search matches, so every brand offered here has a real
       result. (Loop 48: department name/category id left the
       haystack entirely — E1 P3-1 dept dumps.)
       (Exact server counts still need the suite post-pass to use the
       server set like market.js does; this render must not paint
       dead brands in the meantime.) */
    const queryHit = brandQueryHit(state.query);
    /* Attrs ride the API (list rows have no attributes); the client
       walk must not apply them or every brand vanishes. The market/
       suite post-passes recount from the server set incl. attrs. */
    const walkState = { ...state, brand: "", query: "", attrs: {}, page: 1 };
    const first = findResults(products, walkState, storeFor);
    for (let page = 1; page <= first.pages; page++) {
      const res = page === 1 ? first : findResults(products, { ...walkState, page }, storeFor);
      for (const item of res.rows) {
        if (!queryHit(item)) continue;
        if (!item?.brand) continue;
        const key = item.brand.toLowerCase();
        const hit = scoped.get(key);
        if (hit) {
          hit.count += 1;
          hit.casings.set(item.brand, (hit.casings.get(item.brand) ?? 0) + 1);
          hit.brand = [...hit.casings.entries()].sort(
            (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
          )[0][0];
        } else {
          scoped.set(key, { brand: item.brand, count: 1, casings: new Map([[item.brand, 1]]) });
        }
      }
    }
    ranked = [...scoped.values()]
      .filter(({ brand }) =>
        !["nook choice", "generic"].includes(brand.toLowerCase()) ||
        brand.toLowerCase() === state.brand?.toLowerCase())
      .map(({ brand, count }) => ({ brand, count }))
      .sort((a, b) => b.count - a.count || a.brand.localeCompare(b.brand));
    /* A selected brand with no rows in the scoped set stays visible. */
    if (state.brand && !ranked.some(({ brand }) => brand.toLowerCase() === state.brand.toLowerCase()))
      ranked.push({ brand: state.brand, count: 0 });
    if (!ranked.length) return "";
  } else {
    const counts = new Map();
    for (const item of products) {
      if (!item?.brand) continue;
      counts.set(item.brand, (counts.get(item.brand) ?? 0) + 1);
    }
    ranked = brands
      .map((brand) => ({ brand, count: counts.get(brand) ?? 0 }))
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
    .filter(({ brand }) => !PROGRAMME_BRANDS.has(brand.toLowerCase()))
    .slice(0, BRAND_POPULAR_COUNT);
  const rest = ranked.filter(({ brand }) => !popular.some((p) => p.brand === brand));
  const isChecked = (brand) => state.brand?.toLowerCase() === brand.toLowerCase();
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
<div class="brand-rest" id="brand-rest" data-brand-rest${selectedInRest ? ' data-expanded="1"' : " hidden"}>${rest.map(radio).join("")}</div>
<button type="button" class="text-button brand-more" data-brand-more${rest.length ? "" : " hidden"} data-show-all="${esc(showAll)}" data-show-less="${esc(showLess)}" aria-expanded="${selectedInRest ? "true" : "false"}" aria-controls="brand-rest">${selectedInRest ? showLess : showAll}</button>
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

/* Loop 44 FE-1 (E1 P3-3): attribute facet groups from GET
   /products/facets — list rows carry attributes:{} so the old
   catalogue-derived attrOptions() always rendered 0 groups while the
   API had real Color/Material/Size counts. Async + cached (60 s) by
   facet params; searchFilters() paints a placeholder that this fills
   in place (and repaints hit the cache synchronously). The grid never
   waits on it. Selected values always render (checked), even junk
   ones, so a shared attr_ link can be seen and cleared. */
const attrFacetCache = new Map();
const attrFacetParams = (state) => {
  const params = new URLSearchParams();
  if (state.query) params.set("q", state.query);
  if (state.category && state.category !== "all" && state.category !== "deals" && !isCategoryGroup(state.category))
    params.set("category", state.category);
  if (state.sub) params.set("sub", state.sub);
  if (state.brand) params.set("brand", state.brand);
  if (state.seller) params.set("store", state.seller);
  if (state.min !== "" && state.min != null) params.set("min_price", state.min);
  if (state.max !== "" && state.max != null) params.set("max_price", state.max);
  if (state.rating && state.rating <= 5) params.set("min_rating", state.rating);
  if (state.choice) params.set("choice", "true");
  if (state.freeship) params.set("free_shipping", "true");
  if (state.stock) params.set("in_stock", "true");
  for (const [key, values] of Object.entries(state.attrs ?? {}))
    for (const value of values) params.append("attr_" + key, value);
  return params;
};
/* Loop 45 FE-1 (E1 P3-2): BN facet heading "Material" stayed EN —
   store-language labels{} has Color/Size/Fragrance but no Material
   (its attributeKeysBn map is not exported). Mirror that map here so
   every catalogue attr key translates; unknown keys keep label(). */
const attrFacetHeading = (key) => {
  const bn = { color: "রং", colour: "রং", material: "উপাদান", size: "সাইজ", pattern: "নকশা", fragrance: "সুগন্ধি" }[String(key).toLowerCase()];
  return bn ? t(key, bn) : label(key);
};
const attrFacetGroupsHTML = (state, data) => {
  const selected = state.attrs ?? {};
  const groups = Object.entries(data?.attributes ?? {})
    .map(([key, values]) => ({
      key,
      values: (Array.isArray(values) ? values : [])
        .filter((v) => v && v.value && v.count > 0)
        .sort((a, b) => b.count - a.count || String(a.value).localeCompare(String(b.value))),
    }))
    .filter((g) => g.values.length && !(g.values.length === 1 && data?.total > 0 && g.values[0].count >= data.total && !(selected[g.key] ?? []).length))
    .sort((a, b) =>
      b.values.reduce((n, v) => n + v.count, 0) - a.values.reduce((n, v) => n + v.count, 0))
    .slice(0, 4);
  for (const [key, values] of Object.entries(selected)) {
    if (!values.length) continue;
    let group = groups.find((g) => g.key.toLowerCase() === key.toLowerCase());
    if (!group) { group = { key, values: [] }; groups.push(group); }
    for (const value of values)
      if (!group.values.some((v) => String(v.value).toLowerCase() === value.toLowerCase()))
        group.values.push({ value, count: 0 });
  }
  return groups.map(({ key, values }) => {
    const chosen = (selected[key] ?? selected[Object.keys(selected).find((k) => k.toLowerCase() === key.toLowerCase())] ?? []);
    const shown = values.slice(0, 8);
    for (const value of chosen)
      if (!shown.some((v) => String(v.value).toLowerCase() === value.toLowerCase()))
        shown.push(values.find((v) => String(v.value).toLowerCase() === value.toLowerCase()) ?? { value, count: 0 });
    return `<details class="facet-group facet-attr" open><summary>${esc(attrFacetHeading(key))}</summary><div class="facet-options">${[
      `<label class="facet-radio"><input type="radio" name="attr_${esc(key)}" value="" ${!chosen.length ? "checked" : ""}> ${label("All")}</label>`,
      ...shown.map(({ value, count }) =>
        `<label class="facet-radio"><input type="radio" name="attr_${esc(key)}" value="${esc(value)}" ${chosen.some((v) => v.toLowerCase() === String(value).toLowerCase()) ? "checked" : ""}> ${esc(t(String(value), bnDigits(String(value))))}${count ? ` (${displayNumber(count)})` : ""}</label>`),
    ].join("")}</div></details>`;
  }).join("");
};
const loadAttrFacets = (state, cacheKey) => {
  const hit = attrFacetCache.get(cacheKey);
  if (hit && (hit.promise || Date.now() - hit.at < 60000)) return;
  const apiFn = getApi();
  if (!apiFn) return;
  const promise = apiFn(`/api/v1/products/facets?${cacheKey}`, { auth: false })
    .then((res) => {
      const data = res?.data ?? res ?? {};
      attrFacetCache.set(cacheKey, { at: Date.now(), data });
      if (typeof document === "undefined") return;
      for (const box of document.querySelectorAll("[data-attr-facets]")) {
        if (box.dataset.attrFacets !== cacheKey || box.dataset.attrFilled) continue;
        box.dataset.attrFilled = "1";
        box.innerHTML = attrFacetGroupsHTML(state, data);
      }
    })
    .catch(() => { attrFacetCache.delete(cacheKey); });
  attrFacetCache.set(cacheKey, { at: Date.now(), promise });
};
export function searchFilters(state, opts = {}) {
  const facetParams = attrFacetParams(state);
  const facetKey = facetParams.toString();
  const facetHit = attrFacetCache.get(facetKey);
  const attrHtml = facetHit?.data
    ? attrFacetGroupsHTML(state, facetHit.data)
    : (loadAttrFacets(state, facetKey), "");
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
 <label class="facet-check"><input type="checkbox" name="freeship" value="1" ${state.freeship ? "checked" : ""}> ${label("Free shipping")}</label>
 <label class="facet-check"><input type="checkbox" name="choice" value="1" ${state.choice ? "checked" : ""}> ${label("Nook Choice")}</label></div></details>
 ${/* Loop 38 FE-1 (E1 P3-1): a rating=3/5 shared link had no checked
      radio (only All/★★★★ offered), so Apply silently dropped it.
      The active 3/5 threshold now renders its own checked radio;
      the unfiltered rail is unchanged. */""}<details class="facet-group" open><summary>${label("Quality & trust")}</summary><div class="facet-options">
 <label class="facet-radio"><input type="radio" name="rating" value="0" ${!state.rating ? "checked" : ""}> ${label("All")}</label>${[5, 4, 3].filter((r) => r === 4 || state.rating === r).map((r) => `
 <label class="facet-radio"><input type="radio" name="rating" value="${r}" ${state.rating === r ? "checked" : ""}> ${"★".repeat(r)}${r === 5 ? "" : ` &amp; ${label("up")}`}</label>`).join("")}</div></details>
 ${brandHtml}
 <details class="facet-group facet-seller" open><summary>${label("Seller")}</summary><div class="facet-options"><label class="facet-seller-label"><span class="sr-only">${label("Seller")}</span><select class="facet-seller-select" name="seller"><option value="">${label("All sellers")}</option>${stores.filter((s) => (s.product_count ?? 0) > 0 || s.id === state.seller).map((s) => `<option value="${esc(s.id)}" ${s.id === state.seller ? "selected" : ""}>${esc(label(s.name))}</option>`).join("")}${state.seller && !stores.some((s) => s.id === state.seller) ? `<option value="${esc(state.seller)}" selected>${esc(t(`seller: ${state.seller}`, `বিক্রেতা: ${bnDigits(state.seller)}`))}</option>` : ""}</select></label></div></details>
 <div data-attr-facets="${esc(facetKey)}"${attrHtml ? ` data-attr-filled="1"` : ""}>${attrHtml}</div>
 <fieldset class="facet-group facet-price"><legend>${label("Price (BDT)")}</legend><div class="facet-options">${PRICE_PRESETS.map(
   (p) =>
     /* Loop 7 (I2): preset labels go through label() — "Under ৳500"
        was hardcoded English while the rail heading translated. */
     `<label class="facet-radio"><input type="radio" name="preset" value="${p.value}" ${preset === p.value ? "checked" : ""}> ${esc(label(p.label))}</label>`,
 ).join("")}</div><div class="range-input"><input aria-label="${label("Minimum price")}" name="min" min="0" step="any" type="number" placeholder="${label("Min")}" value="${state.min}"><input aria-label="${label("Maximum price")}" name="max" min="0" step="any" type="number" placeholder="${label("Max")}" value="${state.max}"></div><button class="solid price-ok">${label("OK")}</button></fieldset>
 <div class="facet-apply-bar"><label class="facet-check"><input type="checkbox" name="stock" value="1" ${state.stock ? "checked" : ""}> ${label("In stock")}</label><button class="solid">${label("Apply filters")}</button></div>`;
}
export function applyFilters(state, form) {
  const f = new FormData(form),
    min = number(f.get("min"), "min"),
    max = number(f.get("max"), "max");
  /* Loop 34 FE-1: a fractional bound typed into the facet form
     rounds to whole taka like the URL path, with the same notice +
     chip entries (a chosen preset overrides the typed bounds, so
     it supersedes them).
     Loop 35 FE-1 (E1): that notice was unreachable — the inputs are
     type=number with the default step=1, so a typed 10.5 failed
     native step validation and the browser blocked the submit
     before applyFilters ever ran (no notice, no chip, results
     unchanged). The inputs now carry step="any" (searchFilters,
     so the suite facet form benefits too) and the homepage form
     is novalidate (index.html), so fractional / negative / huge
     typed bounds all reach here and get the URL path's treatment:
     round / clamp to 0 / clamp to PRICE_CAP, each with its notice
     + chip entry below. number() above already applied the clamp
     to the stored bound. */
  const typedInvalid = [];
  if (!PRICE_PRESETS.some((p) => p.value === f.get("preset") && p.value !== "all"))
    for (const key of ["min", "max"]) {
      const raw = normalizeBnDigits(String(f.get(key) ?? "").trim()).slice(0, 128); /* Loop 36 FE-1: see invalidFilterParams slice note */
      if (!raw || !Number.isFinite(Number(raw))) continue;
      if (Number(raw) < 0)
        typedInvalid.push({ key, value: raw, reason: "negative" });
      else if (Number(raw) > PRICE_CAP)
        typedInvalid.push({ key, value: raw, reason: "huge" });
      else if (!Number.isInteger(Number(raw)))
        typedInvalid.push({ key, value: raw, reason: "fractional" });
    }
  /* Loop 35 FE-1: a typed reversed pair (incl. one the clamp/round
     reversed, min=1e21&max=5) swaps in `range` below — record it
     like the URL path, or the huge/fractional notice alone would
     misdescribe which bound the cap/rounding landed on. */
  if (
    !PRICE_PRESETS.some((p) => p.value === f.get("preset") && p.value !== "all") &&
    min !== "" && max !== "" && min > max
  )
    typedInvalid.push({
      key: "price-range",
      value: `${normalizeBnDigits(String(f.get("min") ?? "").trim()).slice(0, 128)}|${normalizeBnDigits(String(f.get("max") ?? "").trim()).slice(0, 128)}`,
    });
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
    /* Loop 44 FE-1: same as attrState — catalogue rows carry no
       attributes, validation here dropped every chosen radio. */
    const attr = key.slice(5).trim().slice(0, 40);
    const hit = String(value).trim().slice(0, 80);
    if (!attr || !hit) continue;
    attrs[attr] ??= [];
    if (!attrs[attr].some((v) => v.toLowerCase() === hit.toLowerCase()))
      attrs[attr].push(hit);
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
    /* Loop 28 FE-1: the form now owns brand/rating/min/max/deals —
       applying it supersedes any invalid raw value for those keys
       (department/sort/sub are not form fields and stay judged). */
    /* Loop 34 FE-1: applying also resets page to 1, so a stale
       invalid/over-range page entry (and the price-range entry the
       form's own bounds supersede) must not ride into the new
       result set's notice. */
    invalid: [
      ...(state.invalid ?? []).filter(
        (i) => !["brand", "rating", "min", "max", "deals", "stock", "seller", "page", "price-range"].includes(i.key),
      ),
      ...typedInvalid,
    ],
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
  /* Loop 28 FE-1: an unknown department stays applied and matches
     nothing (category itself stays "all" so title/facet code never
     dereferences a department that doesn't exist). */
  if ((state.invalid ?? []).some((i) => i.key === "department"))
    return { total: 0, pages: 1, start: 0, rows: [] };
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
  /* Free-text tokens match a normalised haystack (name, seller, brand,
     description, attribute values). Loop 48 FE-1 (E1 P3-1): the
     department display name and category id are NOT in the haystack —
     an API-0 query matching a department word dumped the whole
     department silently (jewelry 62 incl. caps/mittens vs jewellery
     2, beauty 81, sewing/automotive 1). The subcategory is out too:
     its stored id carries the category prefix (beauty-makeup ->
     "beautymakeup", a prefix hit for q=beauty = the same 81 dump),
     and its display name expands past API truth (jewelry sub 48 /
     makeup sub 41 vs API q=jewelry->jewellery 2 / q=makeup 2) — the
     path-dependent expansion class. Subcategory stays a filter
     (matchSub above), not free text. Synonyms apply per token. */
  const { positive: positiveQuery, excluded: excludedTerms } =
    queryExclusions(state.query);
  const tokens = normText(positiveQuery).split(/\s+/).filter(Boolean);
  const stock = read("seller-stock", {});
  const resultPrice = (item) => state.bulk ? bulkUnitPrice(item, 20) : item.price;
  const items = products.filter((item) => {
    const name = item.name.toLowerCase(),
      seller = sellerOf(item);
    const haystack = normText(
      `${name} ${seller.name} ${item.brand ?? ""} ${item.description ?? ""} ${Object.values(item.attributes ?? {}).join(" ")}`,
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
    /* Loop 47 FE-1 (E1 P3-1): the word.startsWith(hay) arm silently
       substituted a shorter catalogue word for the typed token —
       bluetooth matched "blue" (69 results, API honest 0), phonee
       matched "phone", shoez/dresss matched a subset — with no
       notice. The only legitimate typed-longer form is the -es
       plural (dresses/watches/glasses; -s plurals already match by
       stem), so that arm now requires exactly hay+"es". Typo tokens
       fall through to the honest 0 + did-you-mean path instead.
       Typed-prefix search (hay.startsWith(word): sho, snea) is
       unchanged. */
    const wordHit = (word) =>
      haystackWords.some(
        (hay) =>
          hay === word ||
          stem(hay) === stem(word) ||
          (Math.min(hay.length, word.length) >= 4 &&
            (hay.startsWith(word) || word === hay + "es")),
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
      /* Loop 49 FE-1: -term exclusion (see queryExclusions). */
      !excludedTerms.some(
        (term) =>
          wordHit(term) ||
          (querySynonyms[term] ?? []).some((alt) => wordHit(alt)),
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
  /* Loop 34 FE-1 (E1): pager hrefs must be clean — the page-1 link
     used to serialise the invalid raw page (?page=2.5) because
     stateParams round-trips it, so "1" and "‹ Previous" linked
     back to the invalid page itself. Strip the page invalid entry
     for pager links only; every other param round-trips as before. */
  const clean = {
    ...state,
    invalid: (state.invalid ?? []).filter((i) => i.key !== "page"),
  };
  /* Council L5 (S-FE-2, E6-P2-1): page numbers and Prev/Next go
     through the BN helpers — the nav aria-label was already Bangla
     while the visible links stayed Latin ("1 … 16", "Next ›"). */
  return [
    state.page > 1
      ? `<a href="${esc(urlState({ ...clean, page: state.page - 1 }))}" data-result-page="${state.page - 1}">${label("‹ Previous")}</a>`
      : "",
    ...Array.from(
      { length: pages },
      (_, i) =>
        `<a href="${esc(urlState({ ...clean, page: i + 1 }))}" data-result-page="${i + 1}"${state.page === i + 1 ? ' aria-current="page"' : ""}>${t(String(i + 1), bnDigits(i + 1))}</a>`,
    ),
    state.page < pages
      ? `<a href="${esc(urlState({ ...clean, page: state.page + 1 }))}" data-result-page="${state.page + 1}">${label("Next ›")}</a>`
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
/* Loop 49 FE-1 (E1 P3-1): repeated attr_<key> values union on the API
   (attr_Color=Black&attr_Color=White = 12 for q=shoe), but
   fetchCatalogPage takes a params OBJECT and catalog.js qs() set()s
   each key once, so every caller here collapsed state.attrs to
   values[0] and silently dropped the rest (UI 9 = Black only, chips
   claiming both). This fetch takes [key, value] ENTRIES and appends
   repeats verbatim, returning fetchCatalogPage's exact shape.
   10 s cache like catalog.js pageCache; errors are never cached. */
const repeatedPageCache = new Map();
export async function fetchProductsPageRepeated(entries) {
  const params = new URLSearchParams();
  for (const [key, value] of entries)
    if (value !== undefined && value !== null && value !== "")
      params.append(key, String(value));
  const url = `/api/v1/products?${params}`;
  const now = Date.now();
  const hit = repeatedPageCache.get(url);
  if (hit && now - hit.at < 10_000) return hit.data;
  const empty = {
    source: "api", ok: false, items: [], total: 0,
    page: Number(params.get("page")) || 1,
    per_page: Number(params.get("per_page")) || 20, total_pages: 0,
  };
  const apiFn = getApi();
  if (!apiFn) return empty;
  try {
    const res = await apiFn(url, { auth: false });
    const items = Array.isArray(res) ? res : (res.items ?? []);
    const total = Array.isArray(res) ? items.length : (res.total ?? items.length);
    const data = {
      source: "api", ok: true,
      items: items.map(normalizeApiProduct),
      total,
      page: Array.isArray(res) ? empty.page : (res.page ?? empty.page),
      per_page: Array.isArray(res) ? empty.per_page : (res.per_page ?? empty.per_page),
      total_pages: Array.isArray(res)
        ? (total ? Math.ceil(total / empty.per_page) : 0)
        : (res.total_pages ?? 0),
    };
    if (repeatedPageCache.size > 50) repeatedPageCache.clear();
    repeatedPageCache.set(url, { at: now, data });
    return data;
  } catch (error) {
    noteApiError(error);
    return empty;
  }
}
export async function findResultsRemote(state, sellerOf, options = {}) {
  /* Loop 46 FE-1: _typoChecked lets the home banner reserve space
     only until this fetch settles the typo-partial verdict. */
  state._typoChecked = false;
  try {
    return await findResultsRemoteInner(state, sellerOf, options);
  } finally {
    state._typoChecked = true;
  }
}
async function findResultsRemoteInner(
  state,
  sellerOf,
  { choiceOnly = false, freeShipping = false, dealDept = "all" } = {},
) {
  /* Loop 46 FE-1: clear any typo-partial verdict from a previous
     fetch on this state object; hydrated() re-records it below only
     when this fetch proves a silent subset. */
  state._typoPartial = null;
  /* Loop 28 FE-1: unknown department — honest 0, no API round-trip
     for a department that doesn't exist (see findResults). */
  if ((state.invalid ?? []).some((i) => i.key === "department"))
    return { total: 0, pages: 1, start: 0, rows: [], source: "api", ok: true };
  /* Loop 30 FE-1 (P2): invalid rating keeps the unsatisfiable
     sentinel (9+) in state so the chip/notice/local predicate stay
     honest — but the sentinel must never reach the wire. It did:
     min_rating=9 is outside the API's 0–5 contract, so every render
     400'd (x4-5 with heal retries) and the shopper got a connection
     error instead of the honest 0 + chip + notice. Same semantics
     as unknown department above: honest 0, ok, no round-trip. The
     rating>5 arm covers states built without an invalid list. */
  if (
    (state.invalid ?? []).some((i) => i.key === "rating") ||
    state.rating > 5
  )
    return { total: 0, pages: 1, start: 0, rows: [], source: "api", ok: true };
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
  /* Council Loop 24 FE-1 (P2): state.deal ("Sale" facet) must NOT force
     the hydrated path on its own. The hydrated predicate's query
     matching (synonyms/prefix stems over description+attributes) is
     broader than the API's q matching, so checking Sale EXPANDED the
     set instead of filtering it (q=shoe 33→53, q=watch 5→29; the
     stock facet also stopped narrowing). Sale now filters the API
     result set itself (below), so it is a true subset for any query.
     It still rides the hydrated path when another hydrated-only state
     (deals category/group/bulk/attrs) is present — those states are
     hydrated with or without Sale, so the subset property holds. */
  /* Loop 44 FE-1 (E1 P3-3): attrs are API-expressible (attr_<key> on
     /products, verified q=shoe&attr_Color=Black 33->9) — they no
     longer force the hydrated path, whose predicate reads
     item.attributes ({} on list rows) and matched nothing. */
  const attrEntries = Object.entries(state.attrs ?? {}).filter(([, v]) => v.length);
  const needsHydrated =
    state.category === "deals" ||
    isCategoryGroup(state.category) ||
    state.bulk;
  const hydrated = async () => {
    /* Sub matching resolves stored ids through the departments map
       (home-home-d-cor → "Home Décor"); make sure that map has landed
       before the predicate runs — shared/cached, so this is free
       after boot's own refreshDepartments(). */
    if (state.sub) await refreshDepartments().catch(() => {});
    await ensureCatalog();
    let pool = products;
    if (attrEntries.length) {
      /* Hydrated-only states (deals/group/bulk) + attrs: intersect the
         catalogue with the API attr set; the local predicate then runs
         with attrs cleared (it cannot judge attributes). */
      /* Loop 49 FE-1: append every attr value (union), not values[0]. */
      const attrBase = [
        ["per_page", 100], ["sort", "best_match"],
        ...attrEntries.flatMap(([key, values]) =>
          values.map((value) => ["attr_" + key, value])),
      ];
      const first = await fetchProductsPageRepeated([...attrBase, ["page", 1]]);
      if (!first.ok) return { total: 0, pages: 1, start: 0, rows: [], source: "api", ok: false };
      const rest = first.total_pages > 1
        ? await Promise.all(Array.from({ length: Math.min(first.total_pages, 10) - 1 }, (_, i) =>
            fetchProductsPageRepeated([...attrBase, ["page", i + 2]])))
        : [];
      if (rest.some((pg) => !pg.ok)) return { total: 0, pages: 1, start: 0, rows: [], source: "api", ok: false };
      const ids = new Set([first, ...rest].flatMap((pg) => pg.items.map((item) => item.id)));
      pool = pool.filter((item) => ids.has(item.id));
    }
    if (choice) pool = pool.filter((item) => item.choice);
    if (freeShip) pool = pool.filter((item) => item.freeShipping);
    /* Loop 51 FE-1 (E1 P3-4): bulk results counted all 725 incl.
       48 with stock < MOQ 20 that cannot be ordered in bulk.
       Bulk pool is stock>=20 only, so the count/cards are the
       orderable set (result-count label says so, market.js). */
    if (state.bulk) pool = pool.filter((item) => stockFor(item) >= 20);
    /* Merge fix 2026-11-28 (W5 M1): the deals pill must filter the
       Recommended grid too, and the grid must not show sold-out deals
       — the deals carousel already applies both rules. */
    if (state.category === "deals" || state.deal) {
      pool = pool.filter((item) => stockFor(item) > 0);
      if (dealDept !== "all")
        pool = pool.filter((item) => item.category === dealDept);
    }
    const localState = attrEntries.length ? { ...state, attrs: {} } : state;
    const result = findResults(pool, localState, sellerOf);
    /* Loop 46 FE-1 (E1 P3-3): silent typo subset — the API returned
       0 (or this is a hydrated bulk/deals/group search) and the
       local predicate matched only part of the corrected query's
       set. Record the verdict for invalidModifierNoticeHTML; the
       comparison reuses the same pool/filters, only the words
       change, so the counts in the notice are the counts the
       correction link lands on. A full local set (fullTotal ===
       total) records nothing. */
    if (result.total > 0 && state.query) {
      const correction = typoPartialCorrection(state.query);
      if (correction) {
        const fullTotal = findResults(
          pool,
          { ...localState, query: correction, page: 1 },
          sellerOf,
        ).total;
        if (fullTotal > result.total)
          state._typoPartial = {
            query: state.query,
            correction,
            total: result.total,
            fullTotal,
          };
      }
    }
    return { ...result, source: "api", ok: true };
  };
  if (needsHydrated) return hydrated();
  /* Loop 49 FE-1: the Sale path below fetches the FULL set and
     filters locally, so it strips -term from the wire query and
     applies the exclusion itself — sending "shoe -black" verbatim
     returned the black set, and excluding from that left a false 0.
     The plain API path keeps the raw query (backend owns -term). */
  const { positive: salePositiveQuery, excluded: saleExcluded } =
    queryExclusions(state.query);
  const wireQuery = state.deal ? salePositiveQuery : state.query;
  const query = {
    ...(wireQuery ? { q: wireQuery } : {}),
    ...(state.category !== "all" ? { category: state.category } : {}),
    ...(state.sub ? { sub: state.sub } : {}),
    ...(state.brand ? { brand: state.brand } : {}),
    ...(state.seller ? { store: state.seller } : {}),
    /* Loop 34/35 FE-1 defence: whole-taka integers within
       [0, PRICE_CAP] only on the wire, even for a state built
       outside searchState/applyFilters (1e21 400'd the API). */
    ...(state.min !== "" ? { min_price: Math.min(PRICE_CAP, Math.max(0, Math.ceil(Number(state.min)))) } : {}),
    ...(state.max !== "" ? { max_price: Math.min(PRICE_CAP, Math.max(0, Math.floor(Number(state.max)))) } : {}),
    ...(state.rating ? { min_rating: state.rating } : {}),
    ...(choice ? { choice: "true" } : {}),
    ...(freeShip ? { free_shipping: "true" } : {}),
    ...(state.stock ? { in_stock: "true" } : {}),
    ...Object.fromEntries(attrEntries.map(([key, values]) => ["attr_" + key, values[0]])),
    sort: apiSortFor(state.order),
    /* Loop 37 FE-1 defence: never send a page past PAGE_CAP, even
       for a state built outside searchState (catalog.js clamps on
       the wire too). */
    page: Math.min(PAGE_CAP, Math.max(1, Math.trunc(Number(state.page)) || 1)),
    per_page: size,
  };
  /* Loop 49 FE-1: multi-value attrs go through the repeated-param
     fetch so the API union (Black+White = 12) is what renders. */
  const multiAttr = attrEntries.some(([, values]) => values.length > 1);
  const fetchPage = (page, perPage) =>
    multiAttr
      ? fetchProductsPageRepeated([
          ...Object.entries(query).filter(
            ([key]) => !key.startsWith("attr_") && key !== "page" && key !== "per_page",
          ),
          ...attrEntries.flatMap(([key, values]) =>
            values.map((value) => ["attr_" + key, value])),
          ["page", page],
          ["per_page", perPage],
        ])
      : fetchCatalogPage({ ...query, page, per_page: perPage });
  if (state.deal) {
    /* Sale facet (Loop 24 FE-1): the API has no discount parameter
       (discount/on_sale/deals/sale/min_discount all ignored — verified
       live, q=shoe stayed 33), so fetch the full API result set for
       this exact query/facet/sort combination (per_page=100 pages,
       10 s page cache) and keep only on-sale, in-stock rows — the
       same discount>0 + stockFor>0 rule the hydrated path applied,
       but over the API set the unfiltered search showed, never a
       broader one. Other facets (choice/freeship/stock/price/rating)
       already rode the API query above, so they keep narrowing. */
    const first = await fetchPage(1, 100);
    if (!first.ok)
      return { total: 0, pages: 1, start: 0, rows: [], source: "api", ok: false };
    if (first.total === 0 && (state.sub || state.query)) {
      /* Same Loop 15 fallback as the plain API path below: an
         API-empty sub/query search may still have local-predicate
         results (the unfiltered search falls back too, so Sale stays
         a subset of what unfiltered showed). */
      const local = await hydrated();
      if (local.total > 0) return local;
    }
    const rest =
      first.total_pages > 1
        ? await Promise.all(
            Array.from({ length: first.total_pages - 1 }, (_, i) =>
              fetchPage(i + 2, 100),
            ),
          )
        : [];
    if (rest.some((p) => !p.ok))
      return { total: 0, pages: 1, start: 0, rows: [], source: "api", ok: false };
    const items = [first, ...rest]
      .flatMap((p) => p.items)
      .filter(
        (item) =>
          item.discount > 0 &&
          stockFor(item) > 0 &&
          !itemHasExcludedTerm(item, saleExcluded) &&
          (dealDept === "all" || item.category === dealDept),
      );
    const pages = Math.max(1, Math.ceil(items.length / size));
    state.page = Math.min(Math.max(1, state.page), pages);
    const start = (state.page - 1) * size;
    return {
      total: items.length,
      pages,
      start,
      rows: items.slice(start, start + size),
      source: "api",
      ok: true,
    };
  }
  let page = await fetchPage(query.page, size);
  if (
    page.ok &&
    page.items.length === 0 &&
    page.total > 0 &&
    state.page > page.total_pages
  ) {
    /* Local findResults() clamps an over-range page to the last page;
       mirror that instead of rendering a false empty page. */
    state.page = Math.max(1, page.total_pages);
    page = await fetchPage(state.page, size);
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
