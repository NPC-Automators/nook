# Nook Market — Rust Backend

Real backend for Nook Market (AliExpress-style marketplace), replacing the
browser-localStorage demo logic in the static frontend. **The frontend is NOT
rewired yet** — it still runs standalone on port 3000 (currently stopped at
the user's order). This service runs on **port 3001** and is ready for the
frontend switch (see [Frontend integration](#frontend-integration)).

- **Stack:** Rust 2021 · Axum 0.7 · SQLx 0.8 (SQLite, testing phase) ·
  JWT (`jsonwebtoken`, HS256, 30-day TTL) · Argon2id passwords · `tower-http`
  CORS · `tracing`
- **Money:** all prices are **integer BDT taka** (not cents), matching the
  frontend. Never store floats for money.
- **DB:** SQLite file `nook.db` (gitignored). The schema is written so the
  Postgres switch later is a SQLx feature + `DATABASE_URL` change; no
  SQLite-only SQL is used in handlers (runtime `sqlx::query`, never `query!`
  macros, so builds never need a live DB).

## Quick start

```sh
cd ~/workspace/nook/backend
cargo run            # listens on 127.0.0.1:3001
```

Environment (all optional):

| Var | Default | Notes |
|---|---|---|
| `DATABASE_URL` | `sqlite://nook.db` | Migrations auto-run on start |
| `JWT_SECRET` | dev-only default | **Change in production** (server warns on start) |
| `PORT` | `3001` | |
| `RUST_LOG` | `nook_backend=info,tower_http=info` | |

### Seed (from the live frontend — no invented data)

```sh
node scripts/extract-seed.mjs   # re-dump seed-data.json from public/market-assets/*.js
cargo run --bin seed            # migrates + seeds; safe to re-run (INSERT OR IGNORE)
```

Seeded: **195 products** (91 base + 104 extra), **302 categories**
(46 departments + 256 subcategories), **3 stores** (urban / Urban Thread Co.,
forma, common), **29 coupons**, **370 reviews**, **2 demo users**.

Demo accounts (password `Demo1234`):

| Email | Role | Notes |
|---|---|---|
| `demo@nook.test` | buyer | |
| `demo-seller@nook.test` | seller | owns the `urban` store |

## Checks

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test            # 68 tests, all passing (2026-11-28)
cargo build
```

CI (`.github/workflows/ci.yml` at repo root) runs on every push/PR to `main`:
frontend job (Node 20, `npm run check`) + backend job
(`cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test`,
`cargo build`). Checks only — no deploy step.

## File tree

```
backend/
├── Cargo.toml / Cargo.lock
├── .gitignore                 # /target, *.db*
├── README.md                  # scaffold notes (W1)
├── BACKEND.md                 # this file
├── seed-data.json             # seed dump (from the frontend JS)
├── scripts/extract-seed.mjs   # produces seed-data.json
├── migrations/
│   ├── 001_core.sql           # users, stores, categories, products (+variants/attrs/images/coupons)
│   ├── 002_commerce.sql       # carts, addresses, payment_methods, orders, order_items,
│   │                          #   status history, coupon redemptions, coins ledger
│   ├── 003_social.sql         # reviews, disputes, wishlists, notifications
│   └── 004_seller.sql         # seller_drafts, seller_withdrawals, products.deleted/status,
│                              #   orders.refund_total, dispute resolution columns
└── src/
    ├── main.rs                # router wiring (all /api/v1 mounts) + server
    ├── lib.rs                 # module list
    ├── config.rs  db.rs  state.rs   # Config, connect+migrate, AppState { pool, jwt_secret }
    ├── error.rs               # ApiError -> {"error": {"code", "message"}}
    ├── auth.rs                # JWT encode/decode, AuthUser extractor, Argon2 helpers
    ├── pricing.rs             # canonical pricing math (see below)
    ├── seed.rs  bin/seed.rs   # seeding
    ├── models/                # user, product, order, seller + shared Pagination/Paginated
    └── routes/                # one module per area, each with pub fn router()
        ├── auth.rs  products.rs  cart.rs  orders.rs  account.rs  seller.rs
        └── coupons.rs  coins.rs  wishlist.rs  disputes.rs  notifications.rs
```

## Conventions

- **Envelope:** success is `{"data": ...}` (single resource) or a paginated
  page `{items, total, page, per_page, total_pages}`; errors are
  `{"error": {"code": "not_found|bad_request|unauthorized|forbidden|conflict|internal_error", "message": ...}}`.
- **Pagination:** `?page=1&per_page=20` (page 1-based, per_page default 20, max 100).
- **Auth:** `Authorization: Bearer <token>`. The `AuthUser` extractor verifies
  the signature **and** that the user still exists in the DB (live role wins
  over the token's role claim). Roles: `buyer`, `seller`, `admin`.
- **IDs:** UUID strings, except products/stores/categories which keep the
  frontend's string ids (`f9204`, `urban`, `footwear`, …) and order numbers
  `NK-YYYYMMDD-XXXX`.
- **Status codes:** creates return **201** for auth-register, wishlist,
  review, dispute. Address / payment-method / checkout / seller-register
  creates return **200** (valid, just inconsistent — noted for a future
  cleanup; do not rely on 201 for those four).

## Pricing rules (the frontend scan §1 bugs, NOT repeated)

Implemented in `src/pricing.rs` (canonical for checkout) and mirrored
read-only by `POST /api/v1/coupons/validate`:

- **Effective unit price:** a product bundle `{qty, unit}` applies when
  `qty >= bundle.qty`, else the retail price. All totals use it.
- **Percent coupons pay percent** of the *eligible* subtotal (baked flat `off`
  is ignored for percent codes). `10% of ৳14,400 = ৳1,440`.
- **Scope:** product coupon requires that product in the cart; store coupon
  requires an item from that store; sitewide applies to all. Non-applying
  coupon pays **0** (never a silent discount).
- **Caps:** `max_discount` per coupon (NOOK10: 10% capped at ৳500); flat pays
  `min(off, eligible subtotal)`; total discount capped at subtotal;
  grand total floored at **৳0**.
- **Shipping:** Standard **free when subtotal ≥ ৳1,500**, else ৳60 (Dhaka) /
  ৳120 (elsewhere). Express = Standard + ৳90 (never free). Economy = ৳0 when
  Standard is free, else same as Standard. Shipping is charged once per
  checkout (whole-cart subtotal) on the first store's order.
- **Coins:** 100 coins = ৳10; discount = `floor(balance/100) × 10`, capped at
  the remaining total after coupons. Daily check-in **+20 coins** (once per
  UTC calendar day). Coins are spent only via checkout.
- **Quantity clamp:** `min(99, max_per_shopper, stock)` on add, update and
  checkout.
- **Coupons in the seed:** NOOK10 (sitewide, 10%, cap ৳500), URBAN5 (5%, min
  ৳1,000), FORMA8 (8%, min ৳1,500), COMMON5 (5%, min ৳1,000), 25 per-product
  codes (15 percent `XTRA10-<ID>`, 10 flat).

Documented divergences from the frontend (in code comments):
`min_spend` is checked against the *eligible* subtotal (frontend used the full
cart subtotal — they agree for sitewide codes); Economy fee when Standard
isn't free follows the spec (60/120) while the frontend charges 40/80; the
frontend's 1% Choice coins bonus is **not** in backend pricing (no bonus field
in the spec — needs a product decision); check-in day is UTC, frontend uses
Dhaka time (align during the frontend switch).

## API reference

Base: `http://127.0.0.1:3001`. All `/api/v1/*` unless noted.

### Auth — `/api/v1/auth`

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/register` | — | `{email, password ≥ 8, name, phone?}` → 201 `{user, token}`; role always `buyer`; dup email → 409 |
| POST | `/login` | — | `{email, password}` → `{user, token}`; wrong creds → 401 (same message either way) |
| POST | `/refresh` | Bearer | New token, same user |
| GET | `/me` | Bearer | Current profile |
| PATCH | `/me` | Bearer | `{name?, phone?}`; email change not allowed |
| POST | `/change-password` | Bearer | `{current_password, new_password}`; wrong current → 401 |

### Products, departments, stores, search

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/products` | — | `q, category, sub, brand, store, min_price, max_price, min_rating, choice, free_shipping, in_stock, sort, page, per_page`. Sort: `best_match` (sold desc, default), `price_asc/desc`, `rating`, `newest`, `orders` (+ frontend aliases `low/high/best/new/featured`) |
| GET | `/products/:id` | — | Detail: variants, attributes, images, applicable coupons, store, review summary |
| GET | `/products/:id/related` | — | Same category+sub, excl. self, ≤ 12 |
| GET | `/departments` | — | Departments + subs with product counts (zero-count subs included) |
| GET | `/departments/:id` | — | One department |
| GET | `/search/suggestions?q=` | — | q ≥ 2 chars → ≤ 10 product/brand/subcategory suggestions |
| GET | `/stores` | — | `{id, name, slug, rating, followers, product_count}` |
| GET | `/stores/:id` | — | Detail + paginated products; id or slug |
| GET | `/stores/:id/products` | — | Paginated products of a store |

### Reviews

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/products/:id/reviews` | — | Newest first, with reviewer name |
| POST | `/products/:id/reviews` | Bearer | `{rating 1–5, title?, body}` → 201; one per user per product (dup → 409); recomputes product rating/count |
| PATCH | `/reviews/:id` | Bearer | Own review only (seeded anonymous reviews belong to nobody → 403) |
| POST | `/reviews/:id/helpful` | Bearer | Increments `helpful`, returns new count (no per-user tracking — see Limitations) |

### Cart — `/api/v1/cart` (auth)

| Method | Path | Notes |
|---|---|---|
| GET | `/cart` | Lines grouped by store, effective prices, subtotal |
| POST | `/cart` | `{product_id, variant_id?, qty}` — merges, clamps qty, 400 if out of stock |
| PUT | `/cart/:product_id` | `{qty}` — clamped; 0 removes |
| DELETE | `/cart/:product_id` | |
| DELETE | `/cart` | Clear |

### Checkout & orders (auth)

| Method | Path | Notes |
|---|---|---|
| POST | `/checkout/preview` | `{address_id?, city?, shipping_method?, coupon_codes[]?, use_coins?}` → full breakdown, **no writes**; unknown codes listed as non-applying |
| POST | `/checkout` | `{address_id, phone, shipping_method, coupon_codes[]?, use_coins?, payment_method}` → **one order per store** (`NK-YYYYMMDD-XXXX`), single transaction: stock decremented, redemptions + coins-spend recorded, cart cleared, `placed` history. Stock change mid-checkout → 409, nothing created |
| GET | `/orders?status=&page=` | Own orders |
| GET | `/orders/:id` | Items + status history + store (own only, else 404) |
| POST | `/orders/:id/cancel` | Only `placed|confirmed` → `cancelled`; restores stock, refunds spent coins; second cancel → 409 |
| GET | `/orders/:id/invoice` | Invoice **data JSON** (no PDF) |
| GET | `/orders/:id/protection` | Buyer-protection coverage window + eligible actions |

### Coupons & coins (auth)

| Method | Path | Notes |
|---|---|---|
| GET | `/coupons` | Wallet: active coupons (sitewide/store/product) + `already_redeemed` |
| POST | `/coupons/validate` | `{code, items: [{product_id, qty}]}` → `{valid, code, discount, eligible_subtotal, subtotal, reason?}`. Read-only mirror; **checkout is the pricing authority** |
| GET | `/coupons/:code` | Single coupon |
| GET | `/coins` | `{balance, ledger: recent 20}`; balance = `SUM(delta)` over the ledger |
| POST | `/coins/check-in` | +20 once per UTC day; second → 409 `{already_checked_in: true}` |
| GET | `/coins/ledger?page=` | Full ledger |

### Wishlist, addresses, payment methods, disputes, notifications (auth)

| Method | Path | Notes |
|---|---|---|
| GET/POST | `/wishlist` | Add → 201, duplicate → 409 |
| DELETE | `/wishlist/:product_id` | → 204, absent → 404 |
| GET/POST | `/addresses` | Create returns the address (first address auto-default) |
| PATCH/DELETE | `/addresses/:id` | |
| POST | `/addresses/:id/set-default` | Deleting the default promotes the oldest |
| GET/POST | `/payment-methods` | **DEMO ONLY** — kind + label + last4, never a full number. Kinds: `bkash|nagad|card|cod` |
| DELETE | `/payment-methods/:id` | |
| POST | `/disputes` | `{order_id, type: return|refund|not_received|damaged, reason, evidence_urls?[]}` → 201 `{status: "open"}`; own orders in `placed|confirmed|shipped|delivered` only |
| GET | `/disputes`, `/disputes/:id` | Own disputes (detail incl. `seller_reply` + order status history) |
| GET | `/notifications?page=` | Own, newest first |
| POST | `/notifications/:id/read`, `/notifications/read-all` | Mark read |

### Seller — `/api/v1/seller` (role `seller` or `admin`; every query scoped to the seller's own store — cross-store access → 403)

| Method | Path | Notes |
|---|---|---|
| POST | `/register` | Validates **all 5 steps** server-side: account (name/email/password ≥ 8/BD phone), `store_type` direct\|marketplace, `agreement_accepted: true`, store (name, unique slug), payout (`method` = `bKash`/`Nagad`/`Bank transfer`, account). Creates user (role seller) + store (`pending`) in one transaction → `{user, store, token}` |
| POST/GET | `/register/draft` | Per-step draft save/load (keyed by email, no auth — pre-registration flow) |
| GET/PATCH | `/store` | Own store profile; slug immutable |
| GET | `/dashboard` | Real aggregates: products, orders, revenue (gross − 5% fee − refunds), pending orders, low stock (≤ 5), recent orders |
| GET/POST | `/products` | Own-store products; create accepts variants, attributes, images, optional coupon |
| POST | `/products/bulk` | `{created, failed: [{index, error}]}` |
| GET/PATCH/DELETE | `/products/:id` | Delete is soft (`deleted=1`); 409 if a non-cancelled order references it |
| GET | `/inventory?low_stock_only=` | |
| PATCH | `/inventory/:product_id`, `/inventory/variants/:variant_id` | `{stock}` |
| GET | `/orders?status=&page=`, `/orders/:id` | Own-store orders |
| PATCH | `/orders/:id/status` | Transitions `placed→confirmed→shipped→delivered→completed`; `cancelled` any time before delivered; writes history, notifies buyer |
| GET | `/disputes`, `/disputes/:id` | |
| POST | `/disputes/:id/reply` | Appends `seller_reply`; open → `waiting_seller` |
| POST | `/disputes/:id/resolve` | `{resolution: refund|replace|reject, note?, refund_amount?}`; refund defaults to full order total → `orders.refund_total` |
| GET | `/finances` | `{gross_revenue, fee_5_percent, net_revenue, pending_payout, available_balance, per_order: [{order_id, total, fee, refunded, net}]}` — fee = 5% of order total, truncated |
| POST | `/finances/withdraw` | Validates against available balance; writes a `pending` row in `seller_withdrawals` — **demo only, no real money moves** |
| GET | `/analytics` | Sales by day (last 14 days, zero-filled), top products, orders by status |
| GET/POST | `/coupons` | Create: code 3–20 chars `A–Z0–9-`, globally unique; percent coupons must have `off=0`, flat `off>0`; scope `product` (owned product required) or `store`; `sitewide` rejected |

## Verification (2026-11-28, coordinator run)

- `cargo fmt --check` ✓ · `cargo clippy --all-targets -- -D warnings` ✓ (0 warnings; 11 clippy errors fixed during integration: `from_str` renames, `too_many_arguments` allows on 3 helpers, loop-counter rewrite, range-contains, redundant `&`, 2 `let _ =` in tests)
- `cargo test` ✓ **68 passed, 0 failed** (unit + integration on temp SQLite; real `nook.db` untouched)
- `cargo build` ✓
- **Live curl sweep** against the server on 127.0.0.1:3001 with a scratch copy of the seeded DB: **59/63 checks passed**. The 4 apparent failures were the sweep's own wrong expectations, re-verified by hand: address/payment-method/checkout creates return **200** (not 201 — see Conventions); seller register returned 400 only because the sweep sent payout method `"bkash"` instead of `"bKash"` — with the correct value it returns 200 and the account logs in as role `seller`. Spot-checked live: products total 195, `f9204` price ৳3,594, NOOK10 validates to ৳359 off a ৳3,594 item, check-in +20 then 409 on repeat, cart clamps `f9204` qty 5 → 1 (maxPerShopper), checkout preview subtotal ৳8,200 − NOOK10 ৳500 (capped) − shipping ৳0 (≥ ৳1,500) = **৳7,700**, checkout creates per-store orders, cancel restores stock + refunds coins, second cancel → 409. Real `nook.db` still pristine (0 orders, 0 carts).

## Frontend integration (next step — NOT done yet)

1. Add a tiny API client (`public/market-assets/api.js`): base URL
   `http://127.0.0.1:3001`, token in `localStorage`, `Authorization: Bearer`.
2. Swap the localStorage stores one slice at a time, keeping the UI identical:
   catalog → `GET /products`, cart → `/cart`, checkout → `/checkout`,
   auth → `/auth/*`, seller → `/seller/*`, coins/coupons → `/coins`, `/coupons`.
3. Keep the frontend's pricing display logic as the fallback until the switch
   is verified end-to-end; align the check-in day (UTC vs Dhaka) and the
   Choice 1% bonus decision before switching coins.
4. CORS is currently permissive (`allow_origin(Any)`) for local dev — restrict
   to the real frontend origin before any public deployment.
5. Payments stay **demo** until a real gateway (bKash/Nagad/SSLCommerz) is
   integrated — never collect real card numbers through `payment-methods`.

## Deliberately left out / known limitations

- **No real payments, email/SMS, carrier tracking, or live chat** — all
  payment methods are labelled demo; withdrawals are pending rows only.
- **No invoice PDF** — `/orders/:id/invoice` returns data JSON; a PDF
  renderer is a separate step. Multi-coupon invoices list codes with
  `amount: null` (single-coupon carries the amount); `discount_total` is
  authoritative (`coupons_redemptions` has no amount column).
- **Review `helpful` has no per-user tracking** (one user can increment
  repeatedly) — needs a `review_helpful(user_id, review_id)` table + migration.
- **Seller drafts are keyed by email with no auth** (pre-registration flow);
  anyone knowing the email could read a draft.
- **No tracking-number column** on orders — tracking supplied on a status
  change is recorded in `order_status_history.note`.
- **Variant stock restore on cancel** is best-effort by (product, variant
  name) match (`order_items` stores `variant_name`, not `variant_id`).
- **Seeded data gaps (inherited from the frontend):** `product_variants` has
  0 rows (frontend generates variants dynamically); stores have
  `rating: null, followers: 0`; 104 products have no attributes; 0/195 videos.
- **JWT refresh** accepts any still-valid token (a refresh within the same
  second returns a byte-identical token — same claims, same `exp` second).
- **Check-in day is UTC**, frontend uses Dhaka time — align during the switch.
