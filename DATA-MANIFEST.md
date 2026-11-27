# Nook Market — Extra catalogue data (DATA agent)

- **Date:** 2026-11-27
- **New products:** 104 (catalogue had 42 when this data was built; the build
  coordinator has since added 49 more products of its own (`n01`–`n49`) directly
  to `catalog.js`, so the combined total once wired in is 91 + 104 = 195)
- **Images:** 97 real Hugging Face photos, 7 locally generated placeholders
- **Files:** `public/market-assets/data/extra-products.js` (products),
  `public/market-assets/data/extra-reviews.js` (per-product reviews + Q&A).
- No existing file was edited — the build coordinator wires these in.

## Sources

- Fashion photos: Hugging Face dataset `benitomartin/fashion-product-images-small-384x512`
  (same dataset as `PHOTO-SOURCES.md`; files `f<dataset id>.webp`).
- All other photos: Hugging Face dataset `Shopify/product-catalogue`
  (files `x<seq>.webp`). Product names are shortened dataset titles; descriptions
  are original short copy written for Nook. Nothing was copied from AliExpress or Amazon.
- Placeholders: generated locally with PIL (`p<seq>.webp`), one per product where
  Hugging Face had no usable match for the department. Replace with real photos later.

## Per-department counts

| Department | New | Real photos | Placeholders |
|---|---:|---:|---:|
| Jewelry, Watches & Accessories (`accessories`) | 3 | 3 | 0 |
| Appliances (`appliances`) | 2 | 2 | 0 |
| Automotive & Motorcycle (`automotive`) | 3 | 3 | 0 |
| Baby & Maternity (`baby`) | 2 | 2 | 0 |
| Beauty & Personal Care (`beauty`) | 3 | 3 | 0 |
| Books (`books`) | 2 | 0 | 2 |
| Boys’ Fashion (`boys`) | 2 | 2 | 0 |
| Business, Office & Industrial Supplies (`business`) | 2 | 2 | 0 |
| Handmade & Collectibles (`collectibles`) | 2 | 2 | 0 |
| Computers, Office & Security (`computers`) | 2 | 2 | 0 |
| Arts, Crafts & Sewing (`crafts`) | 2 | 2 | 0 |
| Digital Services (`digital`) | 2 | 2 | 0 |
| Commercial Equipment & Machinery (`equipment`) | 2 | 2 | 0 |
| Textiles & Fabric (`fabric`) | 2 | 2 | 0 |
| Food Service & Hospitality (`food-service`) | 2 | 2 | 0 |
| Shoes & Footwear (`footwear`) | 3 | 3 | 0 |
| Furniture (`furniture`) | 2 | 2 | 0 |
| Video Games (`gaming`) | 2 | 2 | 0 |
| Patio, Lawn & Garden (`garden`) | 2 | 2 | 0 |
| Gift Cards & Gifts (`gift`) | 2 | 2 | 0 |
| Girls’ Fashion (`girls`) | 2 | 2 | 0 |
| Grocery & Gourmet Food (`grocery`) | 3 | 3 | 0 |
| Hair Extensions & Wigs (`hair`) | 2 | 2 | 0 |
| Health & Household (`health`) | 2 | 2 | 0 |
| Home & Kitchen (`home`) | 3 | 3 | 0 |
| Industrial & Scientific (`industrial`) | 2 | 2 | 0 |
| Kindle & eBooks (`kindle`) | 2 | 0 | 2 |
| Lights & Lighting (`lighting`) | 2 | 2 | 0 |
| Luggage & Travel Gear (`luggage`) | 2 | 2 | 0 |
| Men’s Fashion (`men`) | 3 | 3 | 0 |
| Movies & TV (`movies`) | 2 | 2 | 0 |
| Music, CDs & Vinyl (`music`) | 2 | 1 | 1 |
| Office & School Supplies (`office`) | 2 | 2 | 0 |
| Pet Supplies (`pets`) | 3 | 3 | 0 |
| Phones & Telecommunications (`phones`) | 2 | 2 | 0 |
| Streaming & Video (`prime`) | 2 | 2 | 0 |
| Renewable Energy (`renewable`) | 2 | 2 | 0 |
| Security & Protection (`security`) | 2 | 2 | 0 |
| Software (`software`) | 2 | 2 | 0 |
| Sports & Outdoors (`sports`) | 2 | 2 | 0 |
| Consumer Electronics (`tech`) | 3 | 3 | 0 |
| Tools & Home Improvement (`tools`) | 3 | 2 | 1 |
| Toys, Kids & Hobbies (`toys`) | 3 | 3 | 0 |
| Weddings & Events (`weddings`) | 2 | 1 | 1 |
| Packaging & Printing (`wholesale-packaging`) | 2 | 2 | 0 |
| Women’s Fashion (`women`) | 3 | 3 | 0 |

## Product list

| ID | Department | Name | Price (৳) | Was (৳) | Off | Image | File |
|---|---|---|---:|---:|---:|---|---|
| `f59263` | accessories | Titan Women Silver Watch | 3340 | 5140 | 35% | real | `/market-assets/products/f59263.webp` |
| `f29114` | accessories | Puma Men Pack of 3 Socks | 2850 | 4380 | 35% | real | `/market-assets/products/f29114.webp` |
| `f48123` | accessories | Fossil Women Black Huarache Weave Belt | 7200 | 10290 | 30% | real | `/market-assets/products/f48123.webp` |
| `x1015` | appliances | Fabric Sofa Washing Machine Household Small All-in-one Multi-function | 31220 | 48030 | 35% | real | `/market-assets/products/x1015.webp` |
| `x1016` | appliances | Portable Mini Foldable Washer and Spin Dryer | 16860 | 22480 | 25% | real | `/market-assets/products/x1016.webp` |
| `x1023` | automotive | Vortex RL210 Black 1 Bar Roof Rack | 26870 | 33590 | 20% | real | `/market-assets/products/x1023.webp` |
| `x1024` | automotive | NGK 2016-09 Toyota Venza COP Pencil Type Ignition Coil | 16710 | 16710 | 0% | real | `/market-assets/products/x1024.webp` |
| `x1025` | automotive | Auto Car Back Seat Headrest Universal Tablet Mounting Holder, Size:9.5-14.5 inch  Tablet | 12600 | 19380 | 35% | real | `/market-assets/products/x1025.webp` |
| `x1030` | baby | Baby Carrier Front Hold Baby Sitting on Lumbar Stool | 1030 | 1140 | 10% | real | `/market-assets/products/x1030.webp` |
| `x1031` | baby | Prince Lionheart My Twist'r Diaper System | 2070 | 2070 | 0% | real | `/market-assets/products/x1031.webp` |
| `f18461` | beauty | David Beckham Signature Men Deos | 2960 | 4230 | 30% | real | `/market-assets/products/f18461.webp` |
| `f36934` | beauty | Giorgio Armani Women Idole Perfume | 2610 | 4020 | 35% | real | `/market-assets/products/f36934.webp` |
| `f56026` | beauty | Colorbar Soft Touch Mousse Lipstick 025 | 1260 | 1940 | 35% | real | `/market-assets/products/f56026.webp` |
| `p1001` | books | Bangla classic novel (paperback) | 1440 | 1800 | 20% | placeholder | `/market-assets/products/p1001.webp` |
| `p1002` | books | Kids’ illustrated storybook | 1580 | 1580 | 0% | placeholder | `/market-assets/products/p1002.webp` |
| `f4729` | boys | Disney Kids Boy's Crew Sea Life Sialing Green Teen Kidswear | 1880 | 2690 | 30% | real | `/market-assets/products/f4729.webp` |
| `f34036` | boys | Palm Tree Boys Check Blue Shirt | 1360 | 1510 | 10% | real | `/market-assets/products/f34036.webp` |
| `x1047` | business | Vacuum Sealing Assembly for 50mm Tube w/ KF-25 Port & 1/4" Feedthrough | 10310 | 14730 | 30% | real | `/market-assets/products/x1047.webp` |
| `x1048` | business | Vacuum Strecher Fracture Protection Air Cushion Body Fixed Airbag for Patient Transport | 11830 | 14790 | 20% | real | `/market-assets/products/x1048.webp` |
| `x1061` | collectibles | Walthers Scenemaster 1/87 HO Dry Bulk Semi Trailer Theobroma Cocoa 949-2625 | 29080 | 48470 | 40% | real | `/market-assets/products/x1061.webp` |
| `x1062` | collectibles | Original 1800s Patch Knife | 6970 | 11620 | 40% | real | `/market-assets/products/x1062.webp` |
| `x1005` | computers | Zebra MC9400/MC9450 Ultra-Rugged Android Mobile Computer 2D Barcode Scanner | 69830 | 107430 | 35% | real | `/market-assets/products/x1005.webp` |
| `x2000` | computers | Amazon Kindle Scribe Premium Pen 2024 Release | 119400 | 199000 | 40% | real | `/market-assets/products/x2000.webp` |
| `x1043` | crafts | Dominant Rosin, Violin/Viola | 2710 | 3870 | 30% | real | `/market-assets/products/x1043.webp` |
| `x1044` | crafts | Bachmann Thomas & Friends 58744BE Gordon The Express Engine No 4 Steam Loco | 3980 | 6120 | 35% | real | `/market-assets/products/x1044.webp` |
| `x1065` | digital | Sony DSC-T2 Cyber-shot Digital Camera (Black) | 5620 | 8650 | 35% | real | `/market-assets/products/x1065.webp` |
| `x1066` | digital | Fondi OnReal Camera | 9080 | 9080 | 0% | real | `/market-assets/products/x1066.webp` |
| `x1067` | equipment | Arista 4-in-1 Enlarging Easel | 141080 | 176350 | 20% | real | `/market-assets/products/x1067.webp` |
| `x1068` | equipment | HYPERFX Peg Board | 84640 | 105800 | 20% | real | `/market-assets/products/x1068.webp` |
| `x1063` | fabric | Maywood Studio Shadow Play Flannel Tonal Chocolate Brown F513-AJ | 4970 | 8280 | 40% | real | `/market-assets/products/x1063.webp` |
| `x1064` | fabric | Clarke & Clarke Haze Denim Fabric Sample F1335/02.CAC.0 | 4030 | 5760 | 30% | real | `/market-assets/products/x1064.webp` |
| `x1049` | food-service | Pre Loved Ottima 2.0 Commercial Coffee Machine With Shot Timers | 30480 | 38100 | 20% | real | `/market-assets/products/x1049.webp` |
| `x1050` | food-service | Tpla Compostable Cutlery, Spoon, 6", White, 750-carton | 1080 | 1800 | 40% | real | `/market-assets/products/x1050.webp` |
| `f18653` | footwear | Fila Men Cush Flex Black Slippers | 5690 | 9480 | 40% | real | `/market-assets/products/f18653.webp` |
| `f12967` | footwear | ADIDAS Men Spry M Black Sandals | 1950 | 2440 | 20% | real | `/market-assets/products/f12967.webp` |
| `f9036` | footwear | Buckaroo Men Flores Black Formal Shoes | 6620 | 11030 | 40% | real | `/market-assets/products/f9036.webp` |
| `x1059` | furniture | Trentlore Day Bed Trundle | 12510 | 13900 | 10% | real | `/market-assets/products/x1059.webp` |
| `x1060` | furniture | 4 Tier Bookshelf, Bookcase, Etagere, Corner, For Office, Contemporary & Modern | 22900 | 30530 | 25% | real | `/market-assets/products/x1060.webp` |
| `x1053` | gaming | STAR WARS   BOBA FETT  CABLE GUY (porta smartphone/controller + cavo usb 2 metri separato) | 71030 | 78920 | 10% | real | `/market-assets/products/x1053.webp` |
| `x1054` | gaming | Consola De Video Juegos | 4230 | 5290 | 20% | real | `/market-assets/products/x1054.webp` |
| `x1017` | garden | MTD Troy Bilt Tiller Gear Kit Replacement | 5220 | 6140 | 15% | real | `/market-assets/products/x1017.webp` |
| `x1018` | garden | FLAT FREE WHEELBARROW TIRE RIBBED | 8520 | 10020 | 15% | real | `/market-assets/products/x1018.webp` |
| `x1045` | gift | Train Whistle | 1800 | 2770 | 35% | real | `/market-assets/products/x1045.webp` |
| `x1046` | gift | #4 Gold Jumbo Candle | 1060 | 1410 | 25% | real | `/market-assets/products/x1046.webp` |
| `f42419` | girls | Gini and Jony Girls Knit White Top | 1840 | 2160 | 15% | real | `/market-assets/products/f42419.webp` |
| `f47154` | girls | Gini and Jony Girls Black Capris | 1780 | 2090 | 15% | real | `/market-assets/products/f47154.webp` |
| `x1038` | grocery | GREEN VALLEY CREAMERY SOUR CREAM LCF ORG | 710 | 710 | 0% | real | `/market-assets/products/x1038.webp` |
| `x1039` | grocery | Regal Cake Rusks Original (8 pieces) 165gm | 2270 | 2840 | 20% | real | `/market-assets/products/x1039.webp` |
| `x1040` | grocery | Gay Lea Butter (Salted) 454g | 860 | 1150 | 25% | real | `/market-assets/products/x1040.webp` |
| `x1073` | hair | BAISI 1bmix27 Straight 16 inch BoB Wig | 5280 | 6210 | 15% | real | `/market-assets/products/x1073.webp` |
| `x1074` | hair | Deepth 12 pieces Stocking Wig Caps 5 colors Stretchy Nylon Wig Caps for Women & Men (Mix) | 1730 | 2040 | 15% | real | `/market-assets/products/x1074.webp` |
| `x1019` | health | IPU Shower Chair ipu Mesh Back | 4780 | 5980 | 20% | real | `/market-assets/products/x1019.webp` |
| `x1020` | health | Ultra Advanced Protein Chocolate Flavour 14 Servings | 500 | 710 | 30% | real | `/market-assets/products/x1020.webp` |
| `x1010` | home | Magnetic Curtain Tiebacks for Window Decoration 1 Pair(2PCS) | 4040 | 6730 | 40% | real | `/market-assets/products/x1010.webp` |
| `x1011` | home | Glass Fish Black/White Stripe | 6850 | 9130 | 25% | real | `/market-assets/products/x1011.webp` |
| `x1012` | home | CCL MBL82010 Mailbox Lock With 5 Cams | 4370 | 4860 | 10% | real | `/market-assets/products/x1012.webp` |
| `x1028` | industrial | HP1044 SAUER TUROLLA PUMP | 28070 | 43180 | 35% | real | `/market-assets/products/x1028.webp` |
| `x1029` | industrial | Flask, PC, 1 L, No Baffle, VersaCap 50, Non-Sterile | 34200 | 45600 | 25% | real | `/market-assets/products/x1029.webp` |
| `p1003` | kindle | Nook Paperwhite-style eReader 6" 16GB | 6380 | 10630 | 40% | placeholder | `/market-assets/products/p1003.webp` |
| `p1004` | kindle | Classic Bengali eBook bundle (10 titles) | 6630 | 11050 | 40% | placeholder | `/market-assets/products/p1004.webp` |
| `x1013` | lighting | Cute LED Ghost Night Light Children's Nightlight Gift Bedsid | 2890 | 4820 | 40% | real | `/market-assets/products/x1013.webp` |
| `x1014` | lighting | Solarix LED Solar FloodLamp Orange Large Size | 6890 | 6890 | 0% | real | `/market-assets/products/x1014.webp` |
| `f12732` | luggage | Nike Unisex Swoosh Black Backpack | 1810 | 2410 | 25% | real | `/market-assets/products/f12732.webp` |
| `f29319` | luggage | ADIDAS Unisex Chicago Bulls Red Backpack | 1940 | 3230 | 40% | real | `/market-assets/products/f29319.webp` |
| `f39386` | men | Peter England Men Party Blue Jeans | 860 | 1010 | 15% | real | `/market-assets/products/f39386.webp` |
| `f21379` | men | Manchester United Men Solid Black Track Pants | 2720 | 4530 | 40% | real | `/market-assets/products/f21379.webp` |
| `f1855` | men | Inkfruit Mens Chain Reaction T-shirt | 850 | 1310 | 35% | real | `/market-assets/products/f1855.webp` |
| `x1055` | movies | Hama CD-Box 10er Pack 2CD-Cover versiegelt | 2180 | 2560 | 15% | real | `/market-assets/products/x1055.webp` |
| `x1056` | movies | The West Wing: The Complete Seventh Season | 3360 | 4200 | 20% | real | `/market-assets/products/x1056.webp` |
| `x1006` | music | Cryptopsy "None So Live" Cassette Tape | 15030 | 20040 | 25% | real | `/market-assets/products/x1006.webp` |
| `p1005` | music | Acoustic guitar, beginner pack | 27970 | 43030 | 35% | placeholder | `/market-assets/products/p1005.webp` |
| `x1041` | office | PATIKIL 6 Pcs Desk Call Bell 2.5" Dia with Metal Anti-Rust Construction Blue/White | 4590 | 6120 | 25% | real | `/market-assets/products/x1041.webp` |
| `x1042` | office | Clear / Transparent Packing Tape (Plain Tape 65 Meters 41 Micron) | 1960 | 3020 | 35% | real | `/market-assets/products/x1042.webp` |
| `x1035` | pets | PawHut 5pc Dog Agility Training Equipment Set with Spray Water Tube, White | 9150 | 15250 | 40% | real | `/market-assets/products/x1035.webp` |
| `x1036` | pets | Wet Wipes for Pets Porrini Fresh Water 40 Units | 3840 | 5910 | 35% | real | `/market-assets/products/x1036.webp` |
| `x1037` | pets | Reflective LED Dog Collar | 8720 | 10900 | 20% | real | `/market-assets/products/x1037.webp` |
| `x1003` | phones | 11 in 1 Smartphone Camera Lens Kit | 35370 | 44210 | 20% | real | `/market-assets/products/x1003.webp` |
| `x1004` | phones | For iPhone 13 Pro / 13 Pro Max ENKAY AR Anti-reflection Camera Lens Glass Film(Silver) | 40460 | 47600 | 15% | real | `/market-assets/products/x1004.webp` |
| `x1051` | prime | Nintendo Switch Power Cable | 8640 | 11520 | 25% | real | `/market-assets/products/x1051.webp` |
| `x1052` | prime | Belt Kit For Video Cassette Recorder Samsung VX-30 R | 3030 | 4330 | 30% | real | `/market-assets/products/x1052.webp` |
| `x1069` | renewable | Wildtrak Folding Solar Blanket with Built In Stand and ETFE Coating (240 Watt) | 68580 | 105510 | 35% | real | `/market-assets/products/x1069.webp` |
| `x1070` | renewable | Solar Technology 60W Rigid Solar Panel & Corner Mounts Kit | 95000 | 95000 | 0% | real | `/market-assets/products/x1070.webp` |
| `x1057` | security | 25mm 1:1.4 C-NEX Mount TV Lens with Stepping Ring | 6290 | 10480 | 40% | real | `/market-assets/products/x1057.webp` |
| `x1058` | security | Edmund Optics 87-531 M Series Variable Magnification Lenses | 3030 | 5050 | 40% | real | `/market-assets/products/x1058.webp` |
| `x1008` | software | Free Top View Of Desk With Frame And Pencils Psd | 8700 | 12430 | 30% | real | `/market-assets/products/x1008.webp` |
| `x1009` | software | Verkada 1-Year Cellular Backup License | 7560 | 7560 | 0% | real | `/market-assets/products/x1009.webp` |
| `x1021` | sports | Alpha T 20 Dog Collar, Dog Tracking Collar | 19530 | 32550 | 40% | real | `/market-assets/products/x1021.webp` |
| `x1022` | sports | Skateboards Complete 22 Inch Mini Cruiser Retro Skateboard for Kids Boys Youths Beginners | 9130 | 12170 | 25% | real | `/market-assets/products/x1022.webp` |
| `x1000` | tech | Bluetooth Sleep Headband | 13180 | 21970 | 40% | real | `/market-assets/products/x1000.webp` |
| `x1001` | tech | Vestax NOS DF-175 Rotary Fader Kit With Knobs For PMC-270A PCV-175 Mixers | 13110 | 21850 | 40% | real | `/market-assets/products/x1001.webp` |
| `x1007` | tech | 5Core Megaphone Bullhorn Speaker 30W Mini Bull Horn Battery Power Megafono 800 Feet USB | 11840 | 14800 | 20% | real | `/market-assets/products/x1007.webp` |
| `x1026` | tools | SOG SEAL XR 3.9" Folding Pocket Knife (Blackout) | 7510 | 8840 | 15% | real | `/market-assets/products/x1026.webp` |
| `x1027` | tools | Profi Color lakzeef paint strainer nylon-fine | 8440 | 12980 | 35% | real | `/market-assets/products/x1027.webp` |
| `p1006` | tools | Cordless drill driver kit 20V | 4220 | 4960 | 15% | placeholder | `/market-assets/products/p1006.webp` |
| `x1032` | toys | My First Pickle Ball Set | 3490 | 4110 | 15% | real | `/market-assets/products/x1032.webp` |
| `x1033` | toys | Wind Up Chick Play Toy For Kids | 5600 | 6220 | 10% | real | `/market-assets/products/x1033.webp` |
| `x1034` | toys | Poker Chips Casino Game Playing Cards | 5350 | 8230 | 35% | real | `/market-assets/products/x1034.webp` |
| `f10406` | weddings | United Colors of Benetton Women Solid Grey Dresses | 12890 | 19830 | 35% | real | `/market-assets/products/f10406.webp` |
| `p1007` | weddings | Embroidered wedding lehenga | 21890 | 27360 | 20% | placeholder | `/market-assets/products/p1007.webp` |
| `x1071` | wholesale-packaging | SEAL RING PTFE FOR 38MM/NW40 | 5730 | 7640 | 25% | real | `/market-assets/products/x1071.webp` |
| `x1072` | wholesale-packaging | ZONESUN ZS-LPE2000 Automatic High Speed Bottle Unscrambler Machine | 3950 | 6080 | 35% | real | `/market-assets/products/x1072.webp` |
| `f26960` | women | Jealous 21 Women Purple Shirt | 2530 | 4220 | 40% | real | `/market-assets/products/f26960.webp` |
| `f51832` | women | Bwitch Beige Full-Coverage Bra BW335 | 2420 | 4030 | 40% | real | `/market-assets/products/f51832.webp` |
| `f3954` | women | Jealous 21 Women's Pink T-shirt | 4570 | 6090 | 25% | real | `/market-assets/products/f3954.webp` |
