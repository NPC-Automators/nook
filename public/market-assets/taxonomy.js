/* PK-C (Phase 2, Wave 2 slot 1): taxonomy rebuilt from the live
   AliExpress lists in scan3 reports 18/23/25/26/27/28/29.
   - The 25 AliExpress top-level rows are the departments below whose
     sub lists are verbatim live lists (see the per-row source notes).
   - "Motorcycles & Powersports" is its own department (was folded into
     automotive; slice 02 #8 / H-18).
   - "Business, Industry & Science" is ONE row (was split business +
     industrial; H-18). "Books & Media" is ONE row (was split books +
     kindle + music + movies + prime; H-18). The removed rows
     (industrial, kindle, music, movies, prime) are Nook-only
     departments with no AliExpress top-level counterpart; the API merge
     below still re-adds any of them if the backend seeds them.
   - "Home & Living" (row 7): AliExpress's internal name for the
     landing is "Patio, Lawn & Garden", slug patio_lawn_garden
     (report 27 §8); home_living / home_%26_living are wrong slugs.
     Nook keeps its own id `home`; the mapping is aeInternalNames.
   - "Novelty & Special Use" maps to the `gift` row (labelling
     near-match only, slice 02 §Taxonomy row 21); the row is renamed.
   - PARTIAL RECORDS (first + last tiles only; middles NOT recorded in
     the source — do NOT invent): hair (2 of 18), luggage (2 of 24),
     baby (2 of 24), grocery (2 of 24), gift (2 of 22), motorcycles
     (2 of 24), business (2 of 24). Office: 23 tiles recorded against a
     live count of 24 — one tile is unrecorded, not invented.
   - Automotive: "Automotive Sensors, Gauges & Monitors" is read as ONE
     tile (the source lists 25 names against a live count of 24).
   - Beauty: the verbatim 24 include Sex Toys, Safer Sex Products,
     BDSM Gear & Apparel and Adult Incontinence (report 26 L-BH2) —
     a parent content decision (PHASE2-PLAN §5), recorded verbatim here
     per the PK-C brief; strike them if the parent says so.
   - Tools & Home Improvement: UNVISITED live (24 of 25 landings
     visited); its 7 subs below are the pre-existing Nook list.
   - aeBrands: the live brand-logo rows per landing (verbatim; brand
     rows rotate between visits — render from this data, never
     hard-code a row into a template). Empty array = no brand row live
     (Pet, Food, Books). */
export const departments = [
  [
    "women",
    "Women’s Fashion",
    "Casual & Day Dresses|Blouses & Shirts|Jeans|Tanks, Camis & Bodysuits|T-Shirts & Polos|Bras & Bralettes|Matching Sets|Bikinis & Tankinis|Formal & Evening Gowns|Lingerie Sets|Pajamas & Robes|Leggings|Panties & Briefs|Women's Shorts|Socks & Hosiery|Hoodies & Sweatshirts|Pants & Trousers|Sweaters & Pullovers|Skirts|Jackets & Vests|Wool & Trench Coats|Prom, Pageant & Special Occasion|Jumpsuits & Rompers|Leather & Fur Coats",
  ],
  [
    "men",
    "Men’s Fashion",
    "Jeans|Jackets & Light Coats|T-Shirts & Tank Tops|Underwear|Suits & Separates|Sweaters|Sweatpants & Joggers|Leather & Fur Coats|Wool & Trench Coats|Hoodies & Sweatshirts|Casual & Cargo Pants|Shirts|Polo Shirts|Down Coats & Parkas|Matching Sets|Casual & Cargo Shorts|Vests|Denim Tops|Traditional & Cultural Wear|Active & Performance Pants|Socks|Pajamas & Robes|Denim Shorts|Shapewear",
  ],
  ["girls", "Girls’ Fashion", "Clothing|Dresses|Shoes|Accessories"],
  ["boys", "Boys’ Fashion", "Clothing|Shoes|Accessories"],
  [
    "footwear",
    "Shoes & Footwear",
    "Sneakers & Casuals|Pumps & Heels|Slippers|Boots|Mules & Clogs|Flats & Loafers|Dress Shoes|Loafers & Slip-Ons|Insoles & Inserts|Charms & Decorations|Sandals|Work & Specialty Shoes|Protectors & Shoe Trees|Tools & Shoe Horns|Cleaners & Polishes|Shoelaces",
  ],
  [
    "accessories",
    "Jewelry, Watches & Accessories",
    "Rings|Personalized Watches|Men's Watches|Personalized Rings|Necklaces & Pendants|Personalized Bracelets & Bangles|Jewelry & Accessory Sets|Smart Watches & Wearables|Women's Watches|Bracelets & Bangles|Beads Charms & Gemstones|Earrings|Personalized Necklaces & Pendants|Specialty & Novelty Accessories|Personalized Earrings|Brooches Pins & Tie Clips|Jewelry Boxes & Displays|Anklets & Body Jewelry|Belts & Suspenders|Watch Bands & Straps|Unisex & Children's Watches|Tools & Equipment|DIY Kits Molds & Supplies|Gloves & Scarves",
  ],
  [
    "luggage",
    "Luggage & Travel Gear",
    "Shoulder Bags|Money Clips",
  ],
  [
    "tech",
    "Electronics",
    "Devices & Accessories|Headphones & Earphones|LED & LCD Displays|Cameras|Projectors & Accessories|Batteries & Chargers|Handheld Consoles|Wearable Accessories|Home Consoles|Robotics & Automation|Smartwatches & Fitness Trackers|Speakers|Audio Players & Accessories|e-Book Readers|Cables & Adapters|Cleaning & Maintenance|Translators & Scanners|TV & Streaming Devices|Acoustic Components|Home Theater & Sound Systems|Action Camera Accessories|Sensors|Amplifiers & Converters|Pro Audio & DJ Equipment",
  ],
  [
    "phones",
    "Phones & Telecommunications",
    "Mobile Phones|Power Banks & Battery Cases|Cables & Organizers|Custom Phone Cases|Fashion & Decorative Cases|Earpieces & Microphones|Functional & Protective Cases|Chargers & Adapters|Phone Coolers|SIM Card Adapters & Tools|Lens & Filters|Accessory Bundles|Screen Magnifiers|Screen Protectors|Antennas|Wallet & Card Holder Cases|Flashes & Selfie Lights|Grips & Wearable Holders|Selfie Sticks & Tripods|Film Application Tools|Audio Components|Stickers & Back Films|Signal Boosters|Housings & Frames",
  ],
  [
    "computers",
    "Computers, Office & Security",
    "Laptops|Desktops|Tablets|Computer Accessories|Components|Networking|Storage|Office Electronics|Security & Surveillance",
  ],
  [
    "home",
    "Home & Kitchen",
    "Specialty & Themed Decor|Wall Decor & Clocks|Bedding Sets & Components|Mirrors|Vases & Figurines|Cookware & Bakeware|Candles Holders & Home Fragrance|Storage Boxes Bins & Baskets|Bath Linens & Towels|Blankets & Throws|Drinkware & Barware|Food Storage & Containers|Kitchen Tools & Gadgets|Artificial Plants & Flowers|Table & Kitchen Linens|Storage Holders & Racks|Rugs Carpets & Mats|Coffee & Tea|Dinnerware & Serveware|Holiday & Seasonal Decor|Cleaning Tools & Brushes|Slipcovers Clothing & Wardrobe Storage|Curtains & Window Treatments|Bathroom Accessories",
  ],
  [
    "furniture",
    "Furniture",
    "Beds & Bed Frames|Storage Cabinets & Shelving|Mattresses|Tables & Coffee Tables|Chairs & Seating|Dining Tables & Sets|Hotel Furniture|Storage Cabinets & Wardrobes|Sofas & Seating|Desks & Workstations|Nightstands & Side Tables|Hammocks & Stands|Outdoor Seating|Storage & Shelving|Bar & Wine Cabinets|Kitchen Islands & Carts|Bar Stools & Counter Stools|Partitions & Room Dividers|Outdoor Tables|Outdoor Furniture Sets|Institutional Furniture|Tables & Chairs|Specialty Commercial Furniture|Umbrellas Canopies & Bases",
  ],
  [
    "lighting",
    "Lights & Lighting",
    "Ceiling Lights|Table Lamps|Outdoor Lighting|LED Strips|Bulbs|Lighting Accessories",
  ],
  [
    "appliances",
    "Appliances",
    "TV & Home Theater|Shaving & Hair Removal|Skin & Body Care|Kitchen Gadgets|Hair Care & Styling|Beverage Appliances|Oral Care|Personal Care Parts & Accessories|Water Treatment & Dispensers|Baking & Dessert Makers|Refrigerators & Freezers|Heaters & Fans|Food Preparation|Coffee & Tea Makers|Vacuums & Floor Care|Integrated Kitchen Appliances|Rice Cookers|Smart Home Solutions|Laundry Appliances|Air Treatment & Cooling|Built-in Ovens & Microwaves|Specialty Cleaners|Appliance Parts & Accessories|Dishwashers",
  ],
  [
    "beauty",
    "Beauty & Personal Care",
    "Sex Toys|Safer Sex Products|Deodorants & Antiperspirants|Perfumes & Colognes|Face Makeup|BDSM Gear & Apparel|Makeup Tools & Brushes|Makeup Sets & Kits|Hair & Scalp Treatments|Aromatherapy & Home Scents|Eye Makeup|Shampoo & Conditioner|Lip Makeup|Adult Incontinence|Electric Massagers|Manual Massage Tools|Manual Skincare Tools|Home Use Devices|Mirrors & Accessories|Teeth Whitening|Nail Tools & Equipment|Makeup Removers|Nail Art & Stickers|Physical Therapy Equipment",
  ],
  [
    "health",
    "Health & Household",
    "Personal Care|Health Care|Wellness|Household Supplies|Paper & Plastic|Medical Supplies",
  ],
  [
    "sports",
    "Sports & Outdoors",
    "Running & Walking Shoes|Hunting Knives|Fitness & Specialty Shoes|Rods Reels & Combos|Board & Card Games|Gear & Accessories|Court & Field Shoes|Weapon Accessories|Optics & Cameras|Cardio & Agility Training|Bikes & Scooters|Strength Training Equipment|Other Racquet Games|Tools & Equipment|Yoga & Pilates Bags|Team & Specialty Bags|Martial Arts & Combat Sports|Electronic & Novelty Games|Paintball & Airsoft|Racquet Sports Shoes|Tools & Safety Equipment|Shelter & Sleeping Gear|Golf Shoes|Outdoor & Hiking Shoes",
  ],
  [
    "automotive",
    "Automotive & Motorcycle",
    "Interior Decor & Styling|Seat & Steering Covers|Styling & Body Parts|Smart Driving Systems|Spoilers & Wings|Interior Gadgets|Air Fresheners|Car Wraps|Stickers & Films|Car Gadgets & Appliances|Mounts & Holders|Transmission Systems|Car Mats & Carpets|Engine & Components|Ignition Systems|Storage & Organization|Travel & Road Trip Gadgets|Automotive Sensors, Gauges & Monitors|Safety Components|Jump Starters & Battery Power|Electrical Components|Brake Systems|LED Light Bars & Work Lights|Power Sports Parts",
  ],
  [
    "motorcycles",
    "Motorcycles & Powersports",
    "Motorcycles|Covers & Weather Protection",
  ],
  [
    "tools",
    "Tools & Home Improvement",
    "Power Tools|Hand Tools|Hardware|Plumbing|Electrical|Building Supplies|Paint & Supplies",
  ],
  [
    "baby",
    "Baby & Maternity",
    "Intimates & Loungewear|Sets & Outfits",
  ],
  [
    "toys",
    "Toys, Kids & Hobbies",
    "Kids' Electronics|Brain Teasers & Puzzle Games|Advanced & Themed Sets|Board & Card Games|Interlocking & Magnetic Blocks|Magic Tricks & Props|Classic & Action Toys|RC Ground Vehicles|Die-Cast & Model Vehicles|Superhero & Character Figures|Toy Guns & Blasters|Classic & Wooden Blocks|Smart & Programmable Toys|Ride-On Toys|Jigsaw & 3D Puzzles|Fidget & Stress Relief Toys|RC Air Vehicles & Drones|Model Building Kits|Magic Cubes|Stuffed Animals & Plush|DIY Craft Kits|Novelty & Prank Toys|Sports Toys & Equipment|Fashion & Collectible Dolls",
  ],
  [
    "pets",
    "Pet Supplies",
    "Dog Supplies|Pet Clothing & Accessories|Pet Toys|Cat Supplies|Collars Harnesses & Leads|Fountains & Feeders|Furniture & Beds|Fish & Aquatic Supplies|Cleaning Supplies|Pet Training|Bird Supplies|Insect Supplies|Medical Supplies|Trackers & Electronics|Grooming & Hygiene|Outdoor Supplies|Memorials & Gifts|Carriers & Travel|Small Animals Supplies|Farm Animal Supplies|Reptiles & Amphibians Supplies|Medical & Supplements",
  ],
  [
    "garden",
    "Patio, Lawn & Garden",
    "Gardening|Outdoor Décor|Grills|Patio Furniture|Garden Tools",
  ],
  [
    "grocery",
    "Grocery & Gourmet Food",
    "Sweets & Confectionery|Soft Drinks",
  ],
  [
    "office",
    "Office & School Supplies",
    "Laptops Tablets & E-Readers|Fiction & Literature|Audiobooks|Custom & Gaming PCs|Lab Chemicals|Shipping & Packing Supplies|Desk Organizers & Trays|Notebooks Notepads & Planners|Portable Monitors|Pens Pencils & Markers|Business & Office Software|Desktops & All-in-Ones|Switches Hubs & Access Points|Collectible & Rare Books|Network Adapters & Antennas|Magazines & Journals|Cabling & Tools|Network Attached Storage|Printers Scanners & Copiers|Servers & Workstations|Routers Modems & Extenders|Calendars & Planners|Crypto Mining & Blockchain",
  ],
  [
    "crafts",
    "Arts, Crafts & Sewing",
    "DIY Apparel & Accessories|Painting Kits & Supplies|Storage & Organization|Knitting & Needlecraft|Specialty Craft Supplies|Pottery Resin & Casting|Framing & Display|Scrapbooking & Embossing|Drawing Tools & Stencils|Sewing Supplies & Fabrics|Fabric Decoration & Dyes",
  ],
  [
    "books",
    "Books & Media",
    "Media Storage & Accessories|Records CDs & Tapes|Licensed Goods & Souvenirs",
  ],
  [
    "gaming",
    "Video Games",
    "Consoles|PC Games|Console Games|Gaming Accessories|Controllers",
  ],
  [
    "software",
    "Software",
    "Business Software|Design Software|Security Software|Utilities",
  ],
  ["gift", "Novelty & Special Use", "Performance Accessories|Tops & Bottoms"],
  [
    "collectibles",
    "Handmade & Collectibles",
    "Handmade Gifts|Collectible Art|Vintage|Memorabilia",
  ],
  [
    "security",
    "Security & Protection",
    "CCTV|Alarm Systems|Door Access|Personal Protection|Fire Safety|Work Safety",
  ],
  [
    "weddings",
    "Weddings & Events",
    "Wedding Dresses|Bridesmaid Dresses|Formal Wear|Event Decorations|Party Favors",
  ],
  [
    "hair",
    "Hair Extensions & Wigs",
    "Human Hair Lace Wigs|Caps Nets & Liners",
  ],
  [
    "business",
    "Business, Industry & Science",
    "Printing Inks Papers & Consumables|Dust & Fume Extraction",
  ],
  [
    "fabric",
    "Textiles & Fabric",
    "Apparel Fabric|Upholstery|Yarn|Sewing Accessories",
  ],
  [
    "digital",
    "Digital Services",
    "Digital Tools|Online Learning|Subscriptions",
  ],
  [
    "food-service",
    "Food Service & Hospitality",
    "Table Service|Kitchen Equipment|Hotel Supplies|Food Storage",
  ],
  [
    "equipment",
    "Commercial Equipment & Machinery",
    "Production Equipment|Pumps|Machine Parts|Warehouse Equipment",
  ],
  [
    "renewable",
    "Renewable Energy",
    "Solar Panels|Power Storage|Inverters|Charging Equipment",
  ],
  [
    "wholesale-packaging",
    "Packaging & Printing",
    "Boxes|Labels|Bags|Printing Supplies|Custom Packaging",
  ],
];
export const departmentMap = Object.fromEntries(
  departments.map(([id, name, children]) => [
    id,
    { name, children: children.split("|") },
  ]),
);

/* Live brand-logo rows per landing (verbatim, reports 18/23/25/26/27/28).
   Empty array = the live landing has NO brand row (Pet, Food, Books).
   Tools & Home Improvement: unvisited — no live brand row recorded. */
export const aeBrands = {
  automotive: ["SucceBuy", "LAUNCH", "70mai", "podofo", "Autel", "Junsun", "YZ", "XTOOL", "THINKCAR", "KINGBOLEN", "Sunster", "NIUXIANG"],
  appliances: ["XIAOMI", "SucceBuy", "HiBREW", "HOMCOM", "dreame", "ABIR", "Lubluelu", "VGR", "MIJIA", "ANENG", "rouny", "SenCiciMen"],
  women: ["KONDALA", "ELFSACK", "SUYISODA", "ZOYLEIR", "YEAE", "YBFDO", "XIAOGULI", "Rooftrellen", "HH", "Guobioziy", "HXAO"],
  men: ["ZOYLEIR", "YEAE", "YBFDO", "HME"],
  toys: ["Bandai", "SucceBuy", "TAKARA TOMY", "POP MART", "Potdemiel", "KAYOU", "HOMCOM", "Aoger", "Hasbro", "barweer", "MOULD KING", "Maisto"],
  beauty: ["AZDENT", "NAGARAKU", "foreverlily", "Fadvan", "GreatLife Dent", "syh", "MAST TATTOO", "Tyceen", "agdoad", "hytoos", "EZ", "Flower Knows"],
  home: ["SucceBuy", "Potdemiel", "KAYOU", "HOMCOM", "Hasbro", "TIMEMORE", "BEAST KINGDOM", "MHW-3BOMBER", "Outsunny", "52TOYS", "HZYUEGOU", "ZORRO"],
  accessories: ["LINING", "YZ", "Potdemiel", "watchdives", "ADDIESDIVE", "SUGESS", "Sea-Gull", "militado", "BERNY", "FUCHU", "OLEVS", "BEPEITHY"],
  phones: ["POCO", "XIAOMI", "ONEPLUS", "HONOR", "OPPO", "UGREEN", "VIVO", "BASEUS", "OUKITEL", "ESSAGER", "Vention", "Potdemiel"],
  furniture: ["SucceBuy", "HOMCOM", "JHK", "Outsunny", "SONGMICS", "Rosahqnda", "Tribesigns", "Anajqaqia", "VASAGLE", "MOYU", "Comanlai", "Durrafy"],
  footwear: ["Potdemiel", "KAYOU"],
  tech: ["XIAOMI", "ONEPLUS", "OPPO", "DJI", "UGREEN", "SONOFF", "SANDISOLAR", "Retroid Pocket", "Humsienk", "Anbernic", "CTOLITY", "GameSir"],
  sports: ["SucceBuy", "ELITEWHEELS", "LINING", "CTOLITY", "ROCKBROS", "iGPSPORT", "HOMCOM", "GEOID", "CSC", "JOYOR", "CYCPLUS", "RYET"],
  pets: [],
  hair: ["Happy Monday", "Smilegirl", "Silkeny Wig", "Monstar", "BEKAS", "Lovely Princess", "Berracy", "wowangel", "eddfine", "Kapelli", "hairvev", "Lalabobo"],
  office: ["XIAOMI", "UGREEN", "ANYCUBIC", "SucceBuy", "Netac", "ELEGOO", "Firebat", "GMKtec", "GL.iNet", "KINGROON", "Vention", "Potdemiel"],
  luggage: ["Bange", "BAGSMART", "ANTA", "kabaqoo"],
  baby: ["Potdemiel", "Hasbro", "52TOYS", "Sonkpuel", "DHDH", "Disney", "insular", "Mioglrie", "IMBABY", "mimixiong"],
  grocery: [],
  gift: ["Potdemiel", "BEAST KINGDOM", "YEAE"],
  crafts: ["LINING", "Potdemiel", "FUCHU", "ZENOTTIC", "kapvoe", "SCVCN", "FONEX", "KDEAM", "CLLOIO", "CCspace", "FORWOT", "Caterside"],
  motorcycles: ["SucceBuy", "podofo", "KAYOU", "NICECNC", "NIUXIANG", "Rhinowalk", "srnubi", "TCMT", "PowerMotor", "FreedConn", "MACTIONS", "KEMiMOTO"],
  business: ["SucceBuy", "podofo", "HOMCOM", "VEVOR", "AlgoLaser", "Allsome", "ACHI", "G-PENNY MACHINE", "huayee", "ABPW", "HUNST", "nicosail"],
  books: [],
  tools: [],
};
/* AliExpress internal names for landings whose display label differs
   from the internal name (report 27 §8). Only `home` diverges: the
   mega-menu shows "Home & Living" but the landing's internal name and
   categoryTab slug are "Patio, Lawn & Garden" / patio_lawn_garden. */
export const aeInternalNames = { home: "Patio, Lawn & Garden" };

/* ---- API-backed departments (W2 rewire, 2026-11-28) ----
   The arrays above are the store's fixed department schema (navigation
   structure, not product data — suite-data.js still imports them for
   labels). Product COUNTS and product data always come from the API
   (GET /departments). normalizeApiDepartments() merges an API response
   onto the schema preserving local order (API-only departments /
   subcategories append at the end); applyApiDepartments() swaps the
   merged rows into the live exports IN PLACE so every existing
   importer sees them. With an empty/unreachable API the schema stays
   as-is and every sub reports 0 products (apiSubCounts). */
export const apiSubCounts = new Map();
export function normalizeApiDepartments(apiDepartments) {
  const byId = new Map((apiDepartments ?? []).map((d) => [d.id, d]));
  const subCounts = new Map();
  const rows = [];
  for (const [id, name, children] of departments) {
    const apiDept = byId.get(id);
    if (!apiDept) {
      rows.push([id, name, children]);
      continue;
    }
    const localSubs = children === "" ? [] : children.split("|");
    const apiSubs = (apiDept.subcategories ?? []).map((s) => s.name);
    for (const s of apiDept.subcategories ?? [])
      subCounts.set(`${id}|${s.name}`, s.product_count);
    rows.push([
      id,
      apiDept.name || name,
      [...localSubs, ...apiSubs.filter((s) => !localSubs.includes(s))].join("|"),
    ]);
  }
  for (const apiDept of apiDepartments ?? []) {
    if (rows.some(([id]) => id === apiDept.id)) continue;
    for (const s of apiDept.subcategories ?? [])
      subCounts.set(`${apiDept.id}|${s.name}`, s.product_count);
    rows.push([
      apiDept.id,
      apiDept.name,
      (apiDept.subcategories ?? []).map((s) => s.name).join("|"),
    ]);
  }
  return { departments: rows, subCounts };
}
export function applyApiDepartments(apiDepartments) {
  const { departments: rows, subCounts } =
    normalizeApiDepartments(apiDepartments);
  departments.splice(0, departments.length, ...rows);
  for (const key of Object.keys(departmentMap)) delete departmentMap[key];
  for (const [id, name, children] of rows)
    departmentMap[id] = {
      name,
      children: children === "" ? [] : children.split("|"),
    };
  apiSubCounts.clear();
  for (const [key, count] of subCounts) apiSubCounts.set(key, count);
  return apiSubCounts;
}
