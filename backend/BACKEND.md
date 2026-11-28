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

Environment:

| Var | Default | Notes |
|---|---|---|
| `DATABASE_URL` | `sqlite://nook.db` | Migrations auto-run on start |
| `JWT_SECRET` | **(required)** | ≥ 32 chars; startup fails without it unless `NOOK_DEV=1` (round-2 fix B1-01 — no default secret ships) |
| `NOOK_DEV` | unset | `1` = dev-only escape: allows a missing/short `JWT_SECRET`. Never set outside local dev |
| `NOOK_ALLOWED_ORIGINS` | `http://localhost:3000` | Comma-separated CORS origins (B1-08) |
| `PORT` | `3001` | |
| `RUST_LOG` | `nook_backend=info,tower_http=info` | |

### Seed — taxonomy ONLY (W8, 2026-11-28 demo-data wipe)

```sh
cargo run --bin seed            # reads seed-taxonomy.json; safe to re-run (INSERT OR IGNORE)
cargo run --bin seed -- path/to/seed-taxonomy.json
```

Seeded: **only the 302 categories** (46 departments + 256 subcategories).
No products, stores, coupons, reviews or users can be seeded from this
repo any more — `seed-data.json`, `scripts/extract-seed.mjs` and the
full-seed code path were deleted. The empty-DB site needs the taxonomy
so a seller can post a product (create validates the category). The
server never seeds on start. `--taxonomy-only` is accepted as a no-op;
any other seed flag fails with usage.

## Checks

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test            # 102 tests, all passing (2026-11-28, final round-2 run; earlier in the day 98 passed / 4 failed while other workers' files were mid-edit)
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
├── seed-taxonomy.json         # taxonomy-only seed (46 depts + 256 subs)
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
  over the token's role claim) **and** that the token's `ver` matches the live
  `users.token_version` — bumping it (e.g. on password change) revokes all of
  the user's sessions at once (B1-03). Tokens carry `iss: "nook"`,
  `aud: "nook"`, `iat` (session start, preserved across refreshes), a fresh
  `jti` per issue/refresh, and `ver` (B1-13). Refresh is bounded: once a
  token's `iat` is more than 30 days old the refresh is rejected and the user
  must log in again (B1-04). Passwords are 8–128 chars (counted in chars)
  with a common-password denylist (B1-09). Login/register failures are
  counted per email + per IP: 5 failures → 15-minute lockout (429) (B1-02);
  register returns a neutral 409 that does not confirm whether the email has
  an account (B1-06). Roles: `buyer`, `seller`, `admin` — see
  [Admin](#admin) for provisioning.
- **IDs:** UUID strings, except products/stores/categories which keep the
  frontend's string ids (`f9204`, `urban`, `footwear`, …) and order numbers
  `NK-YYYYMMDD-XXXX`.
- **Status codes:** creates return **201** for auth-register, wishlist,
  review, dispute, address and payment-method. Seller-register and
  checkout creates return **200** (valid, just inconsistent — noted for
  a future cleanup; do not rely on 201 for those two).

## Pricing rules (the frontend scan §1 bugs, NOT repeated)

Implemented in `src/pricing.rs` (canonical for checkout) and mirrored
read-only by `POST /api/v1/coupons/validate`:

- **Effective unit price:** a product bundle `{qty, unit}` applies when
  `qty >= bundle.qty`, else the retail price. All totals use it. The API
  exposes the bundle price as `bundle_unit_price` (only when a bundle
  exists); `price` is always the qty-1 retail price (round-2 fix B2-03 —
  the old `effective_price` field presented the bundle price as "the
  price" even for a single unit).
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
  Asia/Dhaka calendar day, round-2 B3-14/B5-03). Coins are spent only via
  checkout. **Delivery grant +5 coins** (round-2 B5-14): issued when the
  seller marks an order `delivered` — `routes::coins::grant_delivery_coins`
  inserts one `coins_ledger` row (`delta +5, reason 'delivery'`, once per
  order, guarded by an existing-grant check), called from the seller
  `update_order_status` endpoint inside its transaction.
- **Marketplace fee (decided policy, round-2 B4-03/B4-08 — user may
  overrule):** 5% of an order's **goods total**
  (`subtotal − discount_total − coins_discount`), **excluding shipping**.
  On a refund the fee reverses on the refunded amount:
  `net = (goods − refund) − 5% × (goods − refund)`, floored at 0 — so a
  fully-refunded order nets exactly ৳0, never negative. Applies
  identically in `compute_finances` and `models::seller::net_for`.
  `GET /seller/finances` reports `gross_revenue` as the goods total and
  `per_order[].total` as the per-order goods total (the fee base).
- **Quantity clamp:** `min(99, max_per_shopper, stock)` on add, update and
  checkout.
- **Example coupon shapes** (formerly seeded as NOOK10, URBAN5, FORMA8,
  COMMON5 + 25 per-product codes — all deleted in the 2026-11-28 demo-data
  wipe; the pricing rules below still apply to any real coupon): NOOK10
  (sitewide, 10%, cap ৳500), URBAN5 (5%, min ৳1,000), FORMA8 (8%, min
  ৳1,500), COMMON5 (5%, min ৳1,000), 25 per-product codes (15 percent
  `XTRA10-<ID>`, 10 flat).

Documented divergences from the frontend (in code comments):
`min_spend` is checked against the *eligible* subtotal (frontend used the full
cart subtotal — they agree for sitewide codes); Economy fee when Standard
isn't free follows the spec (60/120) while the frontend charges 40/80; the
frontend's 1% Choice coins bonus is **not** in backend pricing (no bonus field
in the spec — needs a product decision). Check-in day is Asia/Dhaka, matching
the frontend (round-2 B3-14/B5-03).

## API reference

Base: `http://127.0.0.1:3001`. All `/api/v1/*` unless noted.

### Auth — `/api/v1/auth`

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/register` | — | `{email, password 8–128 chars, name, phone?}` → 201 `{user, token}`; role always `buyer`; dup email → 409 (neutral message, B1-06); 5 failures → 15-min lockout (B1-02) |
| POST | `/login` | — | `{email, password}` → `{user, token}`; wrong creds → 401 (same message either way); 5 failures → 15-min lockout (B1-02) |
| POST | `/refresh` | Bearer | New token, same user; fresh `jti`, session `iat` preserved; rejected once the session is > 30 days old (B1-04) |
| GET | `/me` | Bearer | Current profile |
| PATCH | `/me` | Bearer | `{name?, phone?}`; email change not allowed |
| POST | `/change-password` | Bearer | `{current_password, new_password}`; wrong current → 401; new must differ from current (B1-14); success revokes all existing sessions (B1-03) |

### Admin

There is deliberately no admin-creation endpoint, seed, or admin tooling
(B1-15). An admin is provisioned **out of band by the operator** — a direct
`INSERT INTO users … role='admin'` (or an `UPDATE` of an existing row) in the
database. The `admin` bypasses in seller scoping are intentional: an admin
row created this way can read/manage across stores. Keep admin rows to a
minimum and record who created each one outside the app (there is no
in-app audit log for this yet).

### Products, departments, stores, search

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/products` | — | `q, category, sub, brand, store, min_price, max_price, min_rating, choice, free_shipping, in_stock, sort, page, per_page`. Sort: `best_match` (sold desc, default), `price_asc/desc`, `rating`, `newest`, `orders` (+ frontend aliases `low/high/best/new/featured`); every sort ends with a deterministic `id` tiebreaker. Soft-deleted (`deleted=1`) and non-`active` products are never listed, and `sub` given as an id is scoped to its parent department |
| GET | `/products/:id` | — | Detail: variants, attributes, images, applicable coupons, store, sample review summary (`sample_review_summary` — mean/count over the `reviews` table only; the catalogue `rating`/`reviews_count` on the product are the display figures and are never recomputed from reviews) |
| GET | `/products/:id/related` | — | Same category+sub, excl. self, ≤ 12; soft-deleted/draft products excluded |
| GET | `/departments` | — | Departments + subs with product counts (zero-count subs included) |
| GET | `/departments/:id` | — | One department |
| GET | `/search/suggestions?q=` | — | q ≥ 2 chars → ≤ 10 product/brand/subcategory suggestions |
| GET | `/stores` | — | `{id, name, slug, rating, followers, product_count}` — `active` stores only; product counts exclude soft-deleted/draft products |
| GET | `/stores/:id` | — | Detail + paginated products; id or slug |
| GET | `/stores/:id/products` | — | Paginated products of a store |

### Reviews

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/products/:id/reviews` | — | Newest first, with reviewer name |
| POST | `/products/:id/reviews` | Bearer | `{rating 1–5, title?, body}` → 201; one per user per product (dup → 409); posting/editing a review never touches the catalogue `rating`/`reviews_count` (round-2 fix B2-02 — the old recompute collapsed e.g. x1055's count 237 → 3) |
| PATCH | `/reviews/:id` | Bearer | Own review only (anonymous reviews with no owner belong to nobody → 403) |
| POST | `/reviews/:id/helpful` | Bearer | One vote per user per review (recorded in `review_helpful`); repeat vote → 409; returns new count |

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
| POST | `/checkout` | `{address_id, phone, shipping_method, coupon_codes[]?, use_coins?, payment_method}` → **one order per store** (`NK-YYYYMMDD-XXXX`), single transaction: stock decremented, redemptions + coins-spend recorded, cart cleared, `placed` history. Stock change mid-checkout → 409, nothing created. Buyer is notified (best-effort, after commit) |
| GET | `/orders?status=&page=` | Own orders |
| GET | `/orders/:id` | Items + status history + store (own only, else 404) |
| POST | `/orders/:id/cancel` | Only `placed|confirmed` → `cancelled`; restores stock, refunds spent coins; second cancel → 409; store owner is notified (best-effort, after commit) |
| GET | `/orders/:id/invoice` | Invoice **data JSON** (no PDF) |
| GET | `/orders/:id/protection` | Buyer-protection coverage window + eligible actions |

### Coupons & coins (auth)

| Method | Path | Notes |
|---|---|---|
| GET | `/coupons` | Wallet: active coupons (sitewide/store/product) + `already_redeemed` |
| POST | `/coupons/validate` | `{code, items: [{product_id, qty}]}` → `{valid, code, discount, eligible_subtotal, subtotal, reason?}`. Read-only mirror; **checkout is the pricing authority** |
| GET | `/coupons/:code` | Single coupon |
| GET | `/coins` | `{balance, ledger: recent 20}`; balance = `SUM(delta)` over the ledger |
| POST | `/coins/check-in` | +20 once per Dhaka day; second → 409 `{already_checked_in: true}`; success is 201 |
| GET | `/coins/ledger?page=` | Full ledger |

### Wishlist, addresses, payment methods, disputes, notifications (auth)

| Method | Path | Notes |
|---|---|---|
| GET/POST | `/wishlist` | Add → 201, duplicate → 409 |
| DELETE | `/wishlist/:product_id` | → 204, absent → 404 |
| GET/POST | `/addresses` | Create → 201 (first address auto-default) |
| PATCH/DELETE | `/addresses/:id` | PATCH re-validates the merged address (length caps, label ≤ 80, BD phone); unsetting the default promotes the oldest remaining address |
| POST | `/addresses/:id/set-default` | Deleting the default promotes the oldest |
| GET/POST | `/payment-methods` | Create → 201. **DEMO ONLY** — kind + label + last4, never a full number. Kinds: `bkash|nagad|card|cod` |
| DELETE | `/payment-methods/:id` | Deleting the default promotes the oldest remaining method |
| POST | `/payment-methods/:id/set-default` | Make an existing method the default |
| POST | `/disputes` | `{order_id, type: return|refund|not_received|damaged, reason, evidence_urls?[]}` → 201 `{status: "open"}`; own orders in `placed|confirmed|shipped|delivered`, or `completed` inside the 7-day protection window; at most one open dispute per order (second → 409) |
| GET | `/disputes`, `/disputes/:id` | Own disputes (detail incl. `seller_reply`, `resolution`, `resolution_note`, `refund_amount`, `resolved_at` + order status history) |
| POST | `/disputes/:id/reply` | Buyer reply while `waiting_seller` (→ `open`) or `open`; stored in `dispute_messages`; resolved/closed → 409 |
| GET | `/notifications?page=&read=` | Own, newest first; `?read=false` unread only, `?read=true` read only; items carry `order_id` + `target_url` when linked |
| GET | `/notifications/unread-count` | `{unread_count}` for the badge |
| POST | `/notifications/:id/read`, `/notifications/read-all` | Mark read |

### Seller — `/api/v1/seller` (role `seller` or `admin`; every query scoped to the seller's own store — cross-store access → 403)

| Method | Path | Notes |
|---|---|---|
| POST | `/register` | Validates **all 5 steps** server-side: account (name/email/password ≥ 8/BD phone), `store_type` direct\|marketplace, `agreement_accepted: true`, store (name, unique slug), payout (`method` = `bKash`/`Nagad`/`Bank transfer`, account). E-mail is normalised (trim + lowercase); email/slug conflicts share one neutral 409. Creates user (role seller) + store (`active` — no approval flow exists; see below) in one transaction → `{user, store, token}` |
| POST/GET | `/register/draft` | Per-step draft save/load (keyed by email, no auth — pre-registration flow). Password-like keys are stripped server-side, payload capped at 64 KB/step, drafts older than 30 days purged on read/write. Residual risk: email-only keying, no out-of-band channel yet (no email service) — full magic-link auth is out of scope |
| GET/PATCH | `/store` | Own store profile; slug immutable; PATCH re-validates payout method/account against the registration whitelist |
| GET | `/dashboard` | Real aggregates: products, orders, revenue (goods − 5% fee − refunds), pending orders, low stock (≤ 5, active products only), recent orders |
| GET/POST | `/products` | Own-store products; create accepts variants, attributes, images, optional coupon. Create 400s when `original < price`, when a supplied `discount` disagrees with price/original, or when `sub` is not a subcategory of `category` |
| POST | `/products/bulk` | `{created, failed: [{index, error}]}` |
| GET/PATCH/DELETE | `/products/:id` | PATCH validates the merged product (same rules as create, incl. variant bounds and `max_per_shopper` 1–99) before the transaction. Delete is soft (`deleted=1`); 409 if a non-cancelled order references it |
| POST | `/products/:id/images` | **Product-image upload (W8):** multipart field `image`, jpg/png/webp only, ≤ 5 MB → 201 `{url, filename, size_bytes, content_type}`. Stored as `<uuid>.<ext>` under `backend/uploads/` (gitignored) and served at `GET /uploads/<file>`; the URL is appended to the product's `product_images` and becomes the thumbnail when the product has none. Seller role + own product only (other store → 403, unknown → 404); extension comes from the field's `Content-Type`, never the client filename; served filenames are restricted to safe `<uuid>.<ext>` names |
| GET | `/inventory?low_stock_only=&page=&per_page=` | Paginated; variants fetched in one query |
| PATCH | `/inventory/:product_id`, `/inventory/variants/:variant_id` | `{stock}` |
| GET | `/orders?status=&page=`, `/orders/:id` | Own-store orders |
| PATCH | `/orders/:id/status` | Transitions `placed→confirmed→shipped→delivered→completed`; `cancelled` any time before delivered (atomic in-tx status guard); seller-cancel restores stock + refunds coins in the same transaction, notifies buyer |
| GET | `/disputes`, `/disputes/:id` | |
| POST | `/disputes/:id/reply` | Appends `seller_reply` + a `dispute_messages` row; open → `waiting_seller`; resolved/closed → 409; notifies buyer |
| POST | `/disputes/:id/resolve` | `{resolution: refund|replace|reject, note?, refund_amount?}`; refund defaults to full order total → `orders.refund_total`. Rejects disputes on cancelled orders; refund/replace restores stock; refund returns spent coins (full refund → all, partial → pro-rata). Notifies buyer |
| GET | `/finances` | `{gross_revenue, fee_5_percent, net_revenue, pending_payout, available_balance, per_order: [{order_id, total, fee, refunded, net}]}` — fee = 5% of goods total (excl. shipping), reversed on refunds; `total` is the goods total |
| POST | `/finances/withdraw` | Balance check + insert in one transaction (balance re-read in-tx); method validated against the payout whitelist; writes a `pending` row in `seller_withdrawals` — **demo only, no real money moves** |
| GET | `/analytics` | Sales by day (last 14 days, zero-filled, bucketed by Asia/Dhaka day), top products, orders by status. `sales_definition` labels the figure: "gross placed orders" (all non-cancelled, goods + shipping, before fees/refunds) — not finances net revenue |
| GET/POST | `/coupons` | Create: code 3–20 chars `A–Z0–9-`, globally unique (duplicate → 409 "coupon code already exists"); percent coupons must have `off=0`, flat `off>0`; `max_discount ≥ 0`; `expires_at` must parse (RFC 3339 / `YYYY-MM-DD HH:MM:SS` / `YYYY-MM-DDTHH:MM:SS` / bare date) and be in the future; scope `product` (owned product required) or `store`; `sitewide` rejected |
| PATCH/DELETE | `/coupons/:id` | PATCH percent/off/min_spend/max_discount/expires_at/active (kind immutable); DELETE deactivates (`active=0`, row kept) |

## Verification (2026-11-28, coordinator run)

- `cargo fmt --check` ✓ · `cargo clippy --all-targets -- -D warnings` ✓ (0 warnings; 11 clippy errors fixed during integration: `from_str` renames, `too_many_arguments` allows on 3 helpers, loop-counter rewrite, range-contains, redundant `&`, 2 `let _ =` in tests)
- `cargo test` ✓ **68 passed, 0 failed** (unit + integration on temp SQLite; real `nook.db` untouched)
- Round-2 fix B2 (2026-11-28, FX-B2): 4 new products tests (catalogue-rating preservation, deleted/draft hiding, sub scoping, pending-store hiding) + `db.rs` migration test now asserts the 004/005 tables; live-verified on a scratch DB + server on port 3102 (x1055 keeps rating 5.0 / 237 after a review post; soft-deleted s46 → 404 everywhere; helpful repeat → 409; 005 indexes present, price-range query uses `idx_products_price`). See `scan2/workers/FX-B2-products.md`.
- `cargo build` ✓
- **Live curl sweep** against the server on 127.0.0.1:3001 with a scratch copy of the seeded DB: **59/63 checks passed**. The 4 apparent failures were the sweep's own wrong expectations, re-verified by hand: address/payment-method/checkout creates return **200** (not 201 — see Conventions); seller register returned 400 only because the sweep sent payout method `"bkash"` instead of `"bKash"` — with the correct value it returns 200 and the account logs in as role `seller`. Spot-checked live: products total 195, `f9204` price ৳3,594, NOOK10 validates to ৳359 off a ৳3,594 item, check-in +20 then 409 on repeat, cart clamps `f9204` qty 5 → 1 (maxPerShopper), checkout preview subtotal ৳8,200 − NOOK10 ৳500 (capped) − shipping ৳0 (≥ ৳1,500) = **৳7,700**, checkout creates per-store orders, cancel restores stock + refunds coins, second cancel → 409. Real `nook.db` still pristine (0 orders, 0 carts).

- **W8 empty-DB + taxonomy + upload verification (2026-11-28, ~17:15 Dhaka):**
  server never seeds on start (`main.rs` only runs migrations; the
  demo-seed path was deleted entirely in the same round — no
  `seed-data.json`, no `seed_from_json`, no `SEED_DEMO_USERS`);
  `cargo run --bin seed -- --taxonomy-only` inserted exactly the 302
  categories (46 departments + 256 subs, re-run inserts 0) and nothing
  else; live `GET /departments` = 46/256, `GET /products` total 0.
  Seller product create with category `footwear` now succeeds (was 400
  "unknown category" on the bare DB). Upload endpoint live-verified:
  PNG upload → 201, `GET /uploads/<uuid>.png` returns the bytes
  unchanged, product detail lists the URL; wrong type / > 5 MB /
  missing field → 400, no token → 401, other store → 403, traversal
  → 404. Test data (seller + buyer + product + image file) deleted
  afterwards; DB left with taxonomy only + W7's smoke store/accounts
  (coordinator to clean). `cargo test` 109 passed, fmt + clippy clean.

## Frontend integration (next step — NOT done yet)

1. Add a tiny API client (`public/market-assets/api.js`): base URL
   `http://127.0.0.1:3001`, token in `localStorage`, `Authorization: Bearer`.
2. Swap the localStorage stores one slice at a time, keeping the UI identical:
   catalog → `GET /products`, cart → `/cart`, checkout → `/checkout`,
   auth → `/auth/*`, seller → `/seller/*`, coins/coupons → `/coins`, `/coupons`.
3. Keep the frontend's pricing display logic as the fallback until the switch
   is verified end-to-end; align the check-in day (UTC vs Dhaka) and the
   Choice 1% bonus decision before switching coins.
4. CORS is restricted to the origins in `NOOK_ALLOWED_ORIGINS` (default
   `http://localhost:3000` only), with an explicit method/header allow-list
   (B1-08). Set the real frontend origin before any public deployment.
5. Payments stay **demo** until a real gateway (bKash/Nagad/SSLCommerz) is
   integrated — never collect real card numbers through `payment-methods`.

## Deliberately left out / known limitations

- **No real payments, email/SMS, carrier tracking, or live chat** — all
  payment methods are labelled demo; withdrawals are pending rows only.
- **No invoice PDF** — `/orders/:id/invoice` returns data JSON; a PDF
  renderer is a separate step. Multi-coupon invoices list codes with
  `amount: null` (single-coupon carries the amount); `discount_total` is
  authoritative (`coupons_redemptions` has no amount column).
- **Review `helpful` is one vote per user** (round-2 fix B2-14):
  `review_helpful(user_id, review_id)` (migration 005, PK on both
  columns); a repeat vote returns 409 instead of incrementing again.
- **Ratings — two populations, labelled (round-2 fixes B2-02/B2-04):**
  `ProductSummary.rating` / `reviews_count` are the catalogue display
  figures (from the product row, set at creation) and are never recomputed
  from the `reviews` table; `ProductDetail.sample_review_summary` is the
  mean/count/histogram over the `reviews` table only (real user reviews;
  the table starts empty after the 2026-11-28 demo-data wipe). Clients
  must display the catalogue pair and treat the sample pair as "from N
  reviews".
- **Seller drafts are keyed by email with no auth** (pre-registration flow);
  anyone knowing the email could read a draft. Mitigations: password-like
  keys stripped server-side, 64 KB/step cap, 30-day TTL purge on read/write.
  Residual risk: no out-of-band channel exists (no email service), so a
  magic-link flow is out of scope for now.
- **New stores are created `active`, not `pending`.** No approval flow or
  admin approve endpoint exists, and the frontend never shows a "pending
  approval" state — `pending` was a dead fiction while pending stores could
  already sell. If approval is wanted later, it needs a product decision
  plus an approve endpoint and hiding pending stores' products.
- **Notifications are best-effort after commit:** `notify()` is called
  after the triggering transaction commits, and a failure is swallowed so
  a placed order / status change never becomes a 500. A notification can
  therefore rarely be lost while the action succeeds.
- **No tracking-number column** on orders — tracking supplied on a status
  change is recorded in `order_status_history.note`.
- **Variant stock restore on cancel** is best-effort by (product, variant
  name) match (`order_items` stores `variant_name`, not `variant_id`).
- **Empty-start gaps (demo data wiped 2026-11-28):** `product_variants`
  starts empty (frontend generates variants dynamically); stores have
  `rating: null, followers: 0` until real aggregates exist (orders/reviews).
  Recorded decision (round-2 fix B2-12): **variants stay frontend-generated
  until real variant data exists — no variant data is invented**;
  store rating/followers likewise stay null/0 until real aggregates exist.
  `GET /products/:id` therefore returns `variants: []` for a product with
  no real variants, by design.
- **JWT refresh is bounded** (B1-04): each refresh mints a fresh `jti` and
  preserves the session's original `iat`; refresh is rejected once the
  session is more than 30 days old, so a stolen token cannot be kept alive
  indefinitely. Password change revokes all sessions (B1-03).
- **Check-in day is Asia/Dhaka** (round-2 B3-14/B5-03), matching the frontend.
