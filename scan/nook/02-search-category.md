# Nook Scan — 02 Search + category + department flows (Worker 2)

- Slice owner files: `public/market-assets/discovery.js`, `public/market-assets/taxonomy.js`
- Date: 2026-11-28. Server `http://localhost:3000/` verified live at start (200) and at end (200, all routes below); never stopped/killed/restarted by this worker. No git push (no git repo in `~/workspace/nook`).
- Method: full read of both owned files + `market.js` and the `suite.js` search/department views + `storefront.js` mega menu (read-only); every check below was run against the production matching code itself (`findResults`/`searchState` imported in Node with a `localStorage` stub), not by guessing from the taxonomy; `curl` of home/search/department/category routes; `node --check` after every edit. No live browser available to this worker — visual confirmation of the new facets needs a browser pass by the lead.
- Incident during the scan: the server was DOWN (connection refused) at one mid-scan check and `/tmp` had been wiped; I did not restart it — the `nook-live-watchdog` cron revived it (`/tmp/nook-watchdog.log`: `2026-11-27T19:28:24Z nook server restarted`). The catalogue also changed mid-scan (see § "Catalogue moved under me").

## Catalogue moved under me — read this first

- The catalogue (`catalog.js`, 195 products) was edited by another worker while this scan ran: product `f21379` ("Manchester United Men Solid Black Track Pants") moved from `accessories / Hair Accessories` to `men / Underwear & Sleepwear` (accessories 12 → 11 products, men 9 → 10). A `created` date that read `2026-12-28` in an early probe now reads `2026-11-28`; the current catalogue has **zero** future-dated `created` values (max is today, 2026-11-28).
- Empty-subcategory accounting across the change (all counts produced by running the real `findResults` per subcategory):
  - **147** empty on the old catalogue with the old aliases (my first measurement — the previous pass's "~61" could not be reproduced by any method I tried; it is not the exact-sub count either, which was 151 then).
  - **148** empty on the new catalogue with the old aliases (the `Hair Accessories` product moved out).
  - **149** empty on the new catalogue with the fixed aliases (the +1 is `home / Bedding`, a deliberate fix — see issue F1).
- Current state: **46 departments, 256 subcategories, 195 products, 149 empty subcategories (58%), 107 non-empty.** By exact `sub`-field only, 152 are empty; 3 subs are non-empty only because a product's *name* matches (`Formal Shoes`, `Diapers`, `Paper` — see R2).

## Verified OK (checked, no action needed)

- All routes return HTTP 200: `/`, `/?q=headphones`, `/?department=tech`, `/?department=tech&sub=Headphones`, `/commerce.html?view=search&q=headphones`, `/commerce.html?view=department&id=tech`, `/commerce.html?view=categories`, `discovery.js`, `taxonomy.js`.
- `taxonomy.js` itself is consistent: no duplicate subcategory inside any department; every catalogue product's `category` exists in `taxonomy.js` and every product `sub` value is one of its department's children (0 orphans); all 46 departments have ≥ 3 products, so no department-level dead end exists — the dead ends are all at subcategory level.
- Sorts verified correct on the full catalogue: `low` (cheapest `n23` ৳343 first), `high` (`x1067` ৳141080 first), `discount`, `best` (`x1018`, 8,735 sold first), `new` (newest first, no future dates), `rating`; bogus `sort=` falls back to Featured. All 7 home sort options exist in `discovery.js` `sorting` and in the `index.html` sort select.
- Pagination verified: page size 18, 195 products → 11 pages, page 11 has 15 rows; `page=0`/`abc` → 1, `page=999` → clamped to 11 (in `findResults`, and the clamped page is what `urlState` then writes to the URL). `pageLinks` renders all 11 numbers + Prev/Next.
- Graceful URL handling verified: bogus `department=` → All (195), bogus `sub=` dropped (department results kept), bogus `seller=` dropped, `department=deals&sub=…` drops the sub (116 deals, discount ≥ 25%), `feed=best`/`feed=new` map to the matching sort and `urlState` rewrites them as `sort=`.
- Brand coverage verified: all 155 distinct catalogue brands are in the `brands` dropdown (case-insensitive), no duplicates, no dropdown brand without a product. (My first parse of the list was wrong — it also matched the `sorting`/`aliases` literals; re-parsed from the `brands` array block only: 154 entries.)
- `ratingFor`/`salesFor` fallbacks (synthetic 4.2–5.0 / sold counts for products without those fields) never trigger for catalogue products — all 195 have `rating`, `sold`, `created`, `brand`, `description`. They only matter for seller listings without those fields.
- `applyFilters` already swapped a reversed min/max from the facet form; `searchState` did not (fixed, F3). `urlState` round-trips every state field including the new `attr_*` params.
- `node --check` passes on all 10 `public/market-assets/*.js` files (sweep run at the end of this scan — other workers are editing concurrently, all files still parse).

## Found issues

| # | Issue | Severity | File / line |
|---|-------|----------|-------------|
| F1 | Alias `bedding: "bench"` matched the bedroom bench (`s68`, sub Home Décor), so `home / Bedding` showed a bench — a false positive; Bedding has no catalogue product | major | `discovery.js` `aliases` (was L188) |
| F2 | Aliases cross-contaminated near-synonym subs: `sneakers` matched "sports shoes" and `sport shoes` matched "sneaker\|trainer", so Sneakers (7) and Sport Shoes (8) showed nearly identical sets (6 of 8 Sport Shoes rows were Sneakers-sub products); `shirts: "shirt"` matched "sweatshirt", so Shirts showed two Outerwear sweatshirts (`f13089`, `f23876`) | major | `discovery.js` `aliases` (was L188) |
| F3 | Reversed price range in the URL (`?min=5000&max=1000`) returned **0 results** — `searchState` never swapped min/max (the facet form's `applyFilters` did) | major | `discovery.js` `searchState` (was L199) |
| F4 | Unknown `?brand=…` filtered to **0 results while the Brand select showed "All brands"** (no visible active filter); `?brand=ADIDAS` also showed "All brands" (case-sensitive `selected` compare) | major | `discovery.js` `searchState` + `brandOptions` (was L199, L162) |
| F5 | Free-text search only matched name, seller, category id and sub — **not** brand, description, department display name or attributes. Measured: `suede` 0, `cotton` 1 (13 products have Cotton material), `shoes` 4 of 10 footwear items, `electronics` 0, `fashion` 0, `kitchen` 0, `leather` 0, `plastic` 0 | major | `discovery.js` `findResults` haystack (was L452) |
| F6 | No synonym/hyphen handling in queries: `sari` 1 vs `saree` 4, `tshirt` 2 vs `t-shirt` 4, `television` 0, `jewellery` 0, `gym` 0 (only Fitness product is a yoga mat), `cellphone` 0, `kurti` 0; plain substring matching also had the reverse bug — `mens` matched "womens" (20 results incl. all 9 women's items) | major | `discovery.js` `findResults` tokens (was L452) |
| F7 | **No deep attribute facets on the home catalogue at all** — products carry `attributes` (color on 82, material on 60, fit/connectivity/type/size/format/language/validity/genre on the rest; 104/195 have none) but `searchFilters` offered only Department/Brand/Seller/Rating/Price/On-sale/In-stock. The `/commerce.html?view=search` view already had `attr_<key>` checkbox facets (`suite.js` L568–583) — the two search views were inconsistent | major | `discovery.js` `searchFilters` (was L244) |
| F8 | `searchFilters` Department select had no "Today's deals" option, so on `?department=deals` it displayed "All departments" while showing deals | minor | `discovery.js` `searchFilters` (was L244) |
| F9 | `applyFilters` accepted a tampered/unknown department value (→ 0 results) and a tampered rating of 3 (stored as 3, dropped on next reload — URL/state mismatch) | minor | `discovery.js` `applyFilters` (was L260) |
| F10 | `searchFilters` "Clear" keeps department + subcategory (handler in `market.js` L631), so "Clear" does not clear the department — misleading label/behaviour | minor | `discovery.js` button + `market.js` L631 (shared-file fix) |
| F11 | Facet counts are per-facet, not joint: `attr_color=Black` + `attr_material=Cotton` is a legal combination that returns 0 (no black cotton product), and `department=footwear&attr_color=Black` returns 0 (footwear colours are Black/White, White, Black/Red, … — no plain Black). The UI shows the selected value with a (0) count but gives no explanation | minor/design | `discovery.js` `attrOptions` (new) — no joint counts; AliExpress greys out impossible combinations |
| F12 | Free-text search now also matches department *display* names, so `watch` returns the whole "Jewelry, Watches & Accessories" department (12 results, 4 real watches) and `jewelry` returns 13. Deliberate trade-off: the same mechanism is what fixed `shoes`/`electronics`/`fashion`/`kitchen`; see "Known trade-off" below | minor/design | `discovery.js` `findResults` haystack (L452) |
| F13 | `rating=3` in the URL is silently dropped to Any (only 4/5 exist). Graceful, and the UI only offers 4/5 — noted, not changed | minor | `discovery.js` `searchState` (L296) |

## Fixed (10 — all in `discovery.js` unless noted)

| # | What changed |
|---|--------------|
| F1 | Deleted the `bedding: "bench"` alias. `home / Bedding` is now correctly 0 — a genuine data gap (R1), not a phantom match. |
| F2 | `sneakers` alias is now `sneaker\|trainer` (dropped `sports shoes` and dead `slip-ons`, which matched nothing); `sport shoes` alias is now `sports shoes` only; `shirts` alias is now `\bshirt` (matches "t-shirt", not "sweatshirt"). Verified: Sneakers 6 (5 exact + `f3168` trainers), Sport Shoes 4 exact, overlap now only `f3168` (a trainer subbed as Sport Shoes — defensible); Shirts 3 (sweatshirts gone). |
| F3 | `searchState` now swaps a reversed min/max, like `applyFilters` already did. `?min=5000&max=1000` → 103 results (৳1,000–5,000) instead of 0. |
| F4 | `searchState` validates `brand` against the dropdown list (case-insensitive) and normalises to catalogue casing; unknown brands are dropped (195 results, no phantom filter). `brandOptions` compares case-insensitively, so `?brand=ADIDAS` now shows "Adidas" selected (5 results). |
| F5 | Haystack now includes brand, description, department display name and attribute values. Measured after fix: `suede` 0→1, `cotton` 1→13, `shoes` 4→10 (all footwear), `electronics` 0→7, `fashion` 0→25, `kitchen` 0→14, `leather` 0→8, `plastic` 0→6, `black` 12→25, `white` →23. |
| F6 | Added `normText` (lower-case; strips straight + curly apostrophes — taxonomy uses Women’s/Girls’/Children’s with U+2019 — and hyphens/en/em dashes) and an evidence-grounded `querySynonyms` map (sari/saree, sneaker/trainer, gym/fitness, tv/television, jewellery/jewelry, kurti/kurta, cellphone/mobile), plus word matching: exact, singular/plural stems, or a shared prefix ≥ 4 chars. The ≥4 floor was earned empirically: plain prefix matching made `cotton` return 54 (seller "Urban Thread Co." → word "co") and `toy` return 39 ("to"); plain substring made `mens` return 20. After fix: `sari` 1→4, `tshirt`/`t-shirt` both 4, `television`/`tv` both 4, `gym`/`fitness` both 3 (trainers, sports shoes, yoga mat — all mention gym/fitness in name/description), `mens` 16 / `womens` 14 — spot-checked, every non-department match is genuinely a men's/women's product by name or description (e.g. `f18653` "Fila Men Cush Flex", `f59263` "Titan Women Silver Watch"). `car` 29→4 (all automotive Car Accessories). |
| F7 | New deep attribute facets in `searchFilters`, using the same `attr_<key>` convention as the suite search view: `attrState` (new, L245 — parses + validates `attr_*` URL params), `attrOptions` (new, L263 — top 8 values per key by count, scoped to the current department, plus any already-selected value with its real count, even 0), `findResults` filters on them (OR within a key, AND across keys), `urlState` round-trips them, `applyFilters` reads them from the form and resets them on department change. Verified: `attr_color=Black` 11, `Black+White` 20 (OR — see shared-file issue S3), `attr_material=Cotton` 9, `department=men&attr_material=Fleece` 2, bogus `attr_color=NotAColor` / `attr_nope=Black` dropped (195). Facet form in `market.js` needed no change (generic `FormData` submit). Caveat: 104/195 products have no `attributes` at all, so attribute facets only ever cover ~half the catalogue. |
| F8 | Department select in `searchFilters` now has a "Today’s deals" option, selected when `state.category === "deals"`. |
| F9 | `applyFilters` now validates department (unknown → keep current) and rating (only 4/5, else 0). Verified with tampered form values. |
| — | New export `subResultCounts(products, sellerOf)` (L569): per-subcategory result counts (`${department}|${sub}` → n) using the same matching as `findResults`, so the renderers in the shared-file proposals below can hide empty subcategories instead of linking to dead ends. Verified: map size 256, 149 zeros, `tech|Headphones` 2, `home|Bedding` 0. |
| — | `taxonomy.js`: **no change**. Verified consistent (see above); the empty subcategories are a catalogue-coverage gap, not a taxonomy error, and pruning 149 subs would gut the browse tree and remove categories sellers list under. |

Verification after fixes: `node --check public/market-assets/discovery.js` OK (and all 10 asset files OK); full probe battery re-run (query recall table above, edge cases: min/max swap, brand validation, bogus dept/sub/seller/sort, page clamping, attr validation); sub-count re-run 149 empty; `curl` 200 on all routes listed above. No live-browser visual check was possible from this worker — lead should eyeball the new attribute facets and the deals option in the facet panel in a browser.

## Known trade-off (accepted, not a bug to chase)

- F12: including department display names in the search haystack is what makes `shoes`, `electronics`, `fashion`, `kitchen` work, but it also means `watch` matches every product in the "Jewelry, Watches & Accessories" department (12 results, 4 real watches) and `jewelry` returns 13. The alternative (dropping display names) re-breaks the four queries above. A real fix would be relevance ranking (exact name matches first) — `findResults` has no ranking today ("featured" = catalogue order) — that is a larger change for the lead to schedule, not a one-line fix.

## Remaining

### R1 — 149 empty subcategories: genuine catalogue gaps (NOT fixed — no products exist, and inventing products was forbidden)

Every link to one of these returns "0 results" today. The fix that belongs here is the shared-file proposals in S1/S2 (hide them / show counts), plus catalogue coverage from the data slice. Full list, verified with the production matcher on the current catalogue:

- women (7): Clothing, Bottoms, Outerwear, Lingerie & Sleepwear, Swimwear, Shoes, Handbags
- men (3): Clothing, Shoes, Accessories
- girls (2): Clothing, Shoes
- boys (2): Shoes, Accessories
- footwear (3): Boots, Flats, Shoe Accessories
- accessories (3): Fine Jewelry, Scarves, Hair Accessories
- luggage (3): Travel Bags, Packing Organizers, Travel Accessories
- tech (5): Cameras & Photo, Television & Video, Smart Home, Wearables, Batteries & Chargers
- phones (4): Phone Cases, Screen Protectors, Phone Parts, Telecom Equipment
- computers (7): Desktops, Tablets, Components, Networking, Storage, Office Electronics, Security & Surveillance
- home (6): Kitchen & Dining, Bedding, Bath, Storage & Organization, Cleaning Supplies, Home Textiles
- furniture (3): Bedroom, Dining Room, Outdoor Furniture
- lighting (4): Outdoor Lighting, LED Strips, Bulbs, Lighting Accessories
- appliances (4): Vacuums, Laundry, Heating & Cooling, Parts & Accessories
- beauty (3): Hair Care, Beauty Tools, Shaving & Grooming
- health (4): Wellness, Household Supplies, Paper & Plastic, Medical Supplies
- sports (5): Cycling, Camping & Hiking, Fishing, Water Sports, Outdoor Recreation
- automotive (5): Car Electronics, Replacement Parts, Motorcycle Parts, Tools & Equipment, Tires & Wheels
- tools (6): Hand Tools, Hardware, Plumbing, Electrical, Building Supplies, Paint & Supplies
- industrial (3): Test & Measurement, Material Handling, Janitorial Supplies
- baby (4): Nursery, Strollers & Car Seats, Maternity Clothing, Pregnancy & Care
- toys (4): Action Figures, RC Toys, Learning Toys, Collectibles
- pets (4): Cats, Birds, Small Animals, Pet Food & Care
- garden (2): Grills, Patio Furniture
- grocery (2): Pantry, Specialty Foods
- office (2): Office Storage, School Supplies
- crafts (4): Sewing, DIY Craft Kits, Fabric, Party Supplies
- books (3): Nonfiction, Textbooks, Comics & Graphic Novels
- kindle (1): Digital Reading
- music (2): CDs, Studio Equipment
- movies (2): Films, TV Shows
- prime (1): Subscriptions
- gaming (2): PC Games, Console Games
- software (2): Design Software, Utilities
- gift (1): Gift Wrap
- collectibles (2): Vintage, Memorabilia
- security (4): Alarm Systems, Personal Protection, Fire Safety, Work Safety
- weddings (3): Formal Wear, Event Decorations, Party Favors
- hair (4): Hair Extensions, Hairpieces, Wig Care, Styling Accessories
- business (3): Restaurant Supplies, Commercial Machinery, Professional Supplies
- fabric (3): Upholstery, Yarn, Sewing Accessories
- digital (1): Subscriptions
- food-service (3): Kitchen Equipment, Hotel Supplies, Food Storage
- equipment (2): Pumps, Machine Parts
- renewable (3): Power Storage, Inverters, Charging Equipment
- wholesale-packaging (3): Boxes, Labels, Printing Supplies

Note the pattern: the catalogue covers 105 distinct (department, sub) values with 195 products, and whole concepts are absent (no cameras — yet `q=camera` finds 6 products subbed elsewhere, e.g. CCTV and phone lens kits; no earbuds/earphones at all, so `q=earbuds` is 0; no TVs; no desktops/tablets). Fashion departments are the worst: women's/men's/girls'/boys' "Clothing" and "Shoes" subs are all empty while all shoes live in the standalone footwear department.

### R2 — 3 subcategories survive only on name matching (catalogue mis-assignments, for the data slice — `catalog.js`, not my files)

- `footwear / Formal Shoes`: 0 products carry the sub; 1 match (`f9036` "Buckaroo Men Flores Black Formal Shoes", subbed as Sport Shoes).
- `baby / Diapers`: 0 products carry the sub; 1 match (`x1031` "Prince Lionheart My Twist'r Diaper System", subbed as Baby Clothing).
- `office / Paper`: 0 products carry the sub; 1 match (`n27` "PaperLine A5 journal notebook", subbed as Stationery — matched only because the *brand* PaperLine contains "paper").
- Also verified but non-empty, same class of issue: `f56026` lipstick subbed as Skin Care (should be Makeup — the alias rescues it), `f36934` perfume subbed as Skin Care (should be Fragrance — alias rescues it), `f51832` bra subbed as Dresses (surfaces under `q=dress`), `f21379` track pants subbed as Underwear & Sleepwear (moved here mid-scan from accessories), `x1053` phone-stand subbed as Consoles matches `gaming / Controllers` only because its name contains "/controller". I did not "fix" these by editing product data (not my files); the alias/name matching papers over them.
- Two more name-match curiosities, both correct behaviour, no action: `q=cat` returns 1 (`f9204` "Puma Future Cat sneakers" — "Cat" is the model name); `q=watch` also matches `n39` via its description "Watch your home from your phone" (verb).

### R3 — Invalid filter combinations with no explanation (design, needs joint facet counts)

- F11 above: cross-facet combinations can be empty with no hint. AliExpress greys out impossible values; that needs joint counts per facet value given the other active filters — not built here.

### R4 — F12/F13 (see Found table): department-name query trade-off; `rating=3` silently dropped. Neither changed; both documented above.

## Shared-file fix proposals (exact — I may not edit these files)

### S1 — Hide empty subcategories on the department page (critical — this is where the 149 dead ends are linked)

- File: `public/market-assets/suite.js`, `departmentPage()`, line 629.
- Old:
  ```js
  `<div class="sub-carousel" role="navigation" aria-label="Subcategories">${subs.map((child) => `<a class="sub-chip" href="${url("search", { department: id, sub: child })}"><span class="glyph" style="--icon:url('${icons["squares-four"]}')" aria-hidden="true"></span>${esc(child)}</a>`).join("")}</div>` +
  ```
- New (uses the new `subResultCounts` export from `discovery.js` — add it to the `suite.js` line-1 import from `./discovery.js` — and only renders subs with ≥ 1 result; if none have results, render nothing instead of a row of dead chips):
  ```js
  `<div class="sub-carousel" role="navigation" aria-label="Subcategories">${subs.filter((child) => (subResultCounts(products, storeFor).get(`${id}|${child}`) ?? 0) > 0).map((child) => `<a class="sub-chip" href="${url("search", { department: id, sub: child })}"><span class="glyph" style="--icon:url('${icons["squares-four"]}')" aria-hidden="true"></span>${esc(child)}</a>`).join("")}</div>` +
  ```
  (Compute the map once above the `return`, not per render, if the lead prefers: `const subCounts = subResultCounts(products, storeFor);` next to line 611's `const entries = …`.)

### S2a — Hide empty subcategories in the category directory

- File: `public/market-assets/suite.js`, `departmentCards()`, line 347.
- Old:
  ```js
        .map((child) => link(child, url("search", { department: id, sub: child })))
  ```
- New:
  ```js
        .map((child) => ({ child, n: (subResultCounts(products, storeFor).get(`${id}|${child}`) ?? 0) }))
        .filter(({ n }) => n > 0)
        .map(({ child }) => link(child, url("search", { department: id, sub: child })))
  ```
  (Same import note as S1. Hoist the map out of the per-card loop in practice.)

### S2b — Hide empty subcategories in the mega-menu flyout

- File: `public/market-assets/storefront.js`, `renderFlyout()`, line 493.
- Old:
  ```js
    <div class="mega-flyout-links">
      ${subs.split("|").map((child) => `<a href="${home(id, child)}">${esc(child)}</a>`).join("")}
    </div>
  ```
- New:
  ```js
    <div class="mega-flyout-links">
      ${subs.split("|").filter((child) => (subResultCounts(products, storeFor).get(`${id}|${child}`) ?? 0) > 0).map((child) => `<a href="${home(id, child)}">${esc(child)}</a>`).join("")}
    </div>
  ```
  (Needs `subResultCounts` imported from `./discovery.js` in `storefront.js` — it currently imports only `ratingFor, salesFor` — and `products`/`storeFor` are already imported there. Hoist the map per flyout render.)

### S3 — Suite search: multi-value attribute filter is AND across values of the same key (major)

- File: `public/market-assets/suite.js`, `searchPage()` pool filter, line 575.
- Old:
  ```js
    return attrParams.every(([k, v]) => String((x.attributes || {})[k.slice(5)] ?? "").toLowerCase() === v.toLowerCase());
  ```
- New (OR within a key, AND across keys — matching the `findResults` behaviour added in this slice; note `findResults` now ALSO filters by `state.attrs`, so the pool pre-filter and `findResults` agree):
  ```js
    const byKey = new Map();
    for (const [k, v] of attrParams) {
      const list = byKey.get(k) ?? [];
      if (!list.includes(v.toLowerCase())) list.push(v.toLowerCase());
      byKey.set(k, list);
    }
    return [...byKey.entries()].every(([k, values]) => values.includes(String((x.attributes || {})[k.slice(5)] ?? "").toLowerCase()));
  ```
  Evidence: checking Color Black + White on the suite search view today returns 0 (a product cannot equal both); the home view now correctly returns 20.

### S4 — Suite search pager drops all filters (major — URL state)

- File: `public/market-assets/suite.js`, line 589 (`keep`) and `searchPager()`, line 600.
- Old:
  ```js
  const keep = { view: "search", q: state.query, department: deptId, sub: state.sub, sort: state.order === "featured" ? "" : state.order };
  ```
- New: build `keep` from the live params so page 2 keeps price/brand/seller/rating/attr/freeship/choice/deals (the sort form at line 597 already preserves everything via hidden inputs — the pager should match it):
  ```js
  const keep = { view: "search", ...Object.fromEntries([...p.entries()].filter(([k]) => k !== "page")) };
  ```
  (Keep the explicit `sort` normalisation if the lead prefers it: set `keep.sort = state.order === "featured" ? "" : state.order;` after the spread, and delete the key when empty. The price-preset links at line ~590 use the same `keep` and have the same drop-everything-else bug — they are fixed by the same change.)

### S5 — Suite search sort has 4 options; home sort has 7 (minor — cross-view inconsistency)

- File: `public/market-assets/suite.js`, line 597 (search toolbar sort select).
- Old: options `featured` (Best Match), `best` (Orders), `low`, `high`.
- New: add `<option value="discount">Biggest discount</option>`, `<option value="rating">Avg. customer review</option>`, `<option value="new">Newest arrivals</option>` (same values/labels as the home `#sort` select in `index.html`), selected via `state.order`. `findResults` already implements all three comparators. Same gap on the department page sort (`suite.js` line 633: Recommended/Orders/Price low/Price high only — add discount/rating/new there too, or leave the department sort as-is if the lead wants it minimal).

### S6 — Department page: out-of-range page shows a false "No products" empty state (major)

- File: `public/market-assets/suite.js`, `departmentPage()`, lines ~620–633.
- Old (page is only lower-clamped):
  ```js
  const page = Math.max(1, Math.trunc(Number(p.get("page"))) || 1);
  ```
  …and later `rows.length ? … : empty("No products in this department yet", …)` — so `?view=department&id=tech&page=999` renders "No products in this department yet" for a department with 7 products.
- New:
  ```js
  const pages = Math.max(1, Math.ceil(sorted.length / perPage));
  const page = Math.min(Math.max(1, Math.trunc(Number(p.get("page"))) || 1), pages);
  ```
  (Move the existing `const pages = …` line above the `page` line; `rows`/`pages` are already computed from `sorted`/`perPage` just below. Also note the department "featured" sort is discount-desc, while home "featured" is catalogue order — the lead may want one definition; not changed here.)

### S7 — Suite search facet form drops brand/seller/rating on submit (minor)

- File: `public/market-assets/suite.js`, line 597 (the `<form class="surface pad search-facets" …>`).
- The form carries hidden `view`/`q`/`department`/`sub` plus price/attr/freeship/choice/deals — but no brand/seller/rating inputs, so applying any facet silently drops a `?brand=…`/`?seller=…`/`?rating=…` that is in the URL. Add hidden inputs for them (mirroring the existing hidden `q`/`department`/`sub` lines), e.g.:
  ```html
  <input type="hidden" name="brand" value="${esc(p.get("brand") ?? "")}"><input type="hidden" name="seller" value="${esc(p.get("seller") ?? "")}"><input type="hidden" name="rating" value="${esc(p.get("rating") ?? "")}">
  ```
  (Or render Brand/Seller/Rating selects in the suite facet form, matching `searchFilters` — the fuller fix.)

### S8 — Home: category pill click keeps stale filters; "Clear" keeps department (minor)

- File: `public/market-assets/market.js`, lines 553–554 (category pill handler) and 631 (`[data-search-clear]` handler).
- Old (pill):
  ```js
    state = { ...state, category: d.category, sub: "", query: "", page: 1 };
  ```
- New: also reset the filters that belong to the previous department, otherwise e.g. Brand=Puma + click "Women's fashion" can land on 0 results with no visible cause (brand is still shown as active in the facet panel, but the combination is stale):
  ```js
    state = { ...state, category: d.category, sub: "", query: "", page: 1, brand: "", seller: "", rating: 0, min: "", max: "", deal: false, stock: false, attrs: {} };
  ```
- Old (Clear):
  ```js
    state = { ...searchState(new URLSearchParams()), query: state.query, category: state.category, sub: state.sub, bulk: state.bulk };
  ```
- New: decide the intended meaning and implement one of them — either true clear (drop `category`/`sub` too, keeping only `query`) or rename the button; as written it clears everything *except* the department/subcategory, which reads as a bug to anyone who clicks it inside a department. Suggested true-clear:
  ```js
    state = { ...searchState(new URLSearchParams()), query: state.query, bulk: state.bulk };
  ```

### S9 — Header search-department select shows "All" while browsing deals (minor)

- Files: `public/market-assets/storefront.js` lines 84–87 (the `#search-department` select lists departments only) + `public/market-assets/market.js` line 393 (`get("search-department").value = searchOptions.has(category) ? category : "all"` — so `?department=deals` displays "All").
- Fix in `storefront.js`: add `<option value="deals">Today’s deals</option>` to the select (mirroring the fix already made to the facet Department select in this slice) and add `"deals"` to `searchOptions` in `market.js` (line ~133) so line 393 selects it.

### S10 — Home empty state has no recovery path (minor/design)

- File: `public/market-assets/market.js`, line 462.
- Old:
  ```js
    : `<p class="empty">${local("No products match. Try another search or choose a different category.")}</p>`;
  ```
- New: add a "Clear filters" action that resets to the unfiltered catalogue (and, when the state has a query, a couple of popular-search links), matching the suite search view which already links "Browse all products" (`suite.js` line 597). Exact wording is the lead's call; the mechanism is a button/link that sets `state = searchState(new URLSearchParams())` and commits.

## Counts for the lead

- Found: **13** (6 major, 5 minor, 2 minor/design — F1–F13 above).
- Fixed in my files: **10** (F1–F9 + the `subResultCounts` helper; F10 is half-shared — button is mine, handler is `market.js` — proposed as S8).
- Remaining: **R1** (149 empty subs — data gaps + S1/S2 hiding), **R2** (catalogue mis-assignments for the data slice), **R3** (joint facet counts), **R4** (F12/F13 documented trade-offs), **S1–S10** (shared-file proposals above, exact code given).
- Files changed: only `public/market-assets/discovery.js` (aliases, synonyms/normalisation, `searchState`, `urlState`, `searchFilters`, `applyFilters`, `findResults`, new `attrState`/`attrOptions`/`subResultCounts`). `public/market-assets/taxonomy.js` unchanged (verified consistent).
- Read-only re-verification of other slices: full `node --check` sweep over all 10 asset files at end of scan — all pass (other workers' concurrent edits included). No other slice's files were edited or re-verified beyond that sweep.
