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

### Demo sellers — real-workflow runbook ONLY (2026-11-29, seller-KYC rebuild)

Demo sellers are **never seeded**. The old `seed_demo_seller` /
`SEED_DEMO_USERS=1` path was retired 2026-11-29 (removed from
`src/seed.rs` + `src/bin/seed.rs`); the seed binary creates no user
accounts at all except the one-off demo admin below. Demo accounts come
only from the runbook `scripts/create-demo-sellers.sh`, which creates
them through the real registration + KYC + admin-review API flow
against a running backend on a fresh DB (taxonomy only):

```sh
# 1. fresh DB + taxonomy + demo admin (same DATABASE_URL throughout)
DATABASE_URL=sqlite:///tmp/nook-demo/test.db?mode=rwc cargo run --bin seed -- seed-taxonomy.json
DATABASE_URL=sqlite:///tmp/nook-demo/test.db?mode=rwc cargo run --bin seed -- --create-demo-admin
# 2. backend on that DB (from a scratch cwd so uploads stay out of the repo)
DATABASE_URL=sqlite:///tmp/nook-demo/test.db?mode=rwc NOOK_DEV=1 PORT=3001 cargo run --bin nook-backend
# 3. runbook (from the repo root; BASE_URL defaults to http://127.0.0.1:3001)
scripts/create-demo-sellers.sh
```

| Email | Store (slug / type) | KYC state |
|---|---|---|
| `demo-seller@nook.demo` | Demo Store (`demo-store` / marketplace) | **approved** — full document set, can publish |
| `demo-direct-seller@nook.demo` | Demo Direct Store (`demo-direct-store` / direct) | **pending** — only `nid_front` + `owner_photo` uploaded |
| `demo-business-seller@nook.demo` | Demo Business Store (`demo-business-store` / marketplace) | **rejected** — full set, demo reason stored; resubmit loop proven by the runbook |

All three share password **`Demo-Seller-2026!`** (shown in the
one-click demo logins in `public/market-assets/auth.js`, which work
only after the runbook has been run once against that backend).
Profile fields are complete for all three (country Bangladesh,
seller_type, brand, categories from the real taxonomy, phone, address,
payout; business seller also company / tax / rep fields). KYC
documents are generated DEMO placeholders ("DEMO — NOT A REAL
DOCUMENT" rendered on the file, no NID number anywhere); the server
marks their rows `is_demo=1` because the uploader is a `@nook.demo`
account (decided server-side from the JWT email, never from a client
field). Re-running the runbook is safe: register gets the neutral 409
and it continues with login; uploads supersede; reviews are skipped
when the store is already in its target state.

### Demo admin — KYC review only (2026-11-29, one-off operator step)

No UI can create the first admin, so the operator creates the demo
admin once with the seed binary (never on server start, never in the
taxonomy/catalog seed path):

```sh
cargo run --bin seed -- --create-demo-admin
```

**Demo admin login: email `admin@nook.demo`, password
`Demo-Admin-2026!`** (role `admin`, no store). It exists only to call
the KYC review endpoints (`GET /seller/admin/kyc`, `POST
/seller/admin/kyc/:store_id/review`). Idempotent — re-runs create nothing and
never reset the password. Demo-only credentials; never use them in
production. The demo sellers are created by the runbook above (not by
the seed), each with its KYC documents uploaded through the real
endpoints and reviewed by this demo admin.

### Demo catalog — real-workflow importer ONLY (2026-11-29)

`backend/seed-catalog.json` (725 products, 1,431 images) is **source data
only**. The `--catalog` flag of the seed binary is **test-fixture-only**:
its unit tests in `src/seed.rs` depend on it, but it must NEVER be run
to populate a database the user will see — it inserts products with raw
SQL, bypassing registration, KYC and the publish gate, and creates an
ownerless `demo-store` row. The site shows ONLY products created through
the real workflow, via `scripts/populate-demo-catalog.sh`, which logs in
as the KYC-approved Demo Store and replays the catalog through
`POST /api/v1/seller/products` + `POST /api/v1/seller/products/:id/images`
(remote HF URLs go in the create payload; local repo files upload as
multipart; missing local files are logged to a missing-assets report,
never hidden; zero-image products stay `draft`). It is idempotent — a
second run creates zero duplicates (server-side dedupe on
name+category+price, plus a state file mapping catalog id → product id) —
and it verifies each batch live (storefront + PDP + search + every image
URL serving HTTP 200 + DB rows) before continuing to the next batch.

```sh
# Full sequence on your PC (fresh DB; same DATABASE_URL throughout):
DATABASE_URL="sqlite:/tmp/nook-demo/nook.db" JWT_SECRET="<32+ chars, keep secret>"
DATABASE_URL=<redacted>
DATABASE_URL=<redacted>
# backend on that DB, from a scratch cwd so uploads stay out of the repo:
cd /tmp/nook-demo/server
DATABASE_URL=<redacted>
# runbook, then importer (from the repo root):
scripts/create-demo-sellers.sh
NOOK_DB_PATH=/tmp/nook-demo/nook.db scripts/populate-demo-catalog.sh
# Re-running the importer is safe (zero duplicates); --verify-only
# re-checks every imported product live without creating anything.
# Logs: /tmp/nook-populate-<timestamp>.log (per-product lines + summary);
# state file: scripts/.populate-demo-catalog-state.json (local only, never pushed).
```

Known limitation: the product-create API has no fields for the catalog's
`rating` / `reviews_count` / `sold` display figures, so workflow-created
products show 0 / 0 / 0 for those (the DB defaults). Only the retired
seed-direct path could carry them.

## Checks

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test            # 180 tests, all passing (2026-11-29, seller-KYC final
                      # worker run: 179 lib + 1 binary; the old B2
                      # `overdue_unshipped_order_auto_cancels_on_read` failure
                      # noted here before no longer reproduces).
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
│   ├── 004_seller.sql         # seller_drafts, seller_withdrawals, products.deleted/status,
│   │                          #   orders.refund_total, dispute resolution columns
│   ├── 005_round2_fixes.sql   # token_version, single-use index, check-in day index, …
│   ├── 006_round2_b3.sql      # order-number counter, checkout idempotency keys
│   ├── 007_b3_coupons_coins.sql  # B3: `is_select`, `coins_ledger.expires_at`,
│   │                          #   `coin_exchanges`, `user_coupons`
│   └── 008–010 …             # parallel slices B2 (008), B1 (009), B4 (010:
│                              #   store tier/since/country, store_follows,
│                              #   coupon_wallet, ipr_reports, affiliates)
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
        ├── coupons.rs  coins.rs  wishlist.rs  disputes.rs  notifications.rs
        └── slice_b4.rs        # B4: follows, coupon collect, IPR,
                               #   affiliate pilot, public stats, service records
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
- **Coupon stacking — server-side 1+1+1 (PK-E C-17, migration 007):**
  at checkout at most ONE platform coupon + ONE store coupon + ONE
  Select coupon may apply. The bucket is derived server-side from
  scope + the `is_select` flag (`pricing::stacking_bucket`), never
  from the client: sitewide + not Select = platform, store + not
  Select = store, Select flag set OR product scope = Select (a
  per-product coupon is a targeted coupon, same slot as a Select /
  category coupon). Two coupons in one bucket → checkout 400 naming
  the bucket and both codes; preview returns `placeable: false` +
  `placeable_reason` instead. The old "up to 3 codes, any 3" frontend
  rule is now a subset of this: any 3 codes still stack only when
  they are one per bucket. `product_coupons.is_select` marks a coupon
  as Select / category-scoped; sellers set it at create / PATCH
  (`POST/PATCH /seller/coupons`). No coupon in the data carries the
  flag yet — the type exists, no Select coupons exist yet.
- **Coins:** 100 coins = ৳10; discount = `floor(balance/100) × 10`, capped at
  the remaining total after coupons. Daily check-in **+20 coins** (once per
  Asia/Dhaka calendar day, round-2 B3-14/B5-03). Coins are spent only via
  checkout. **Delivery grant +5 coins** (round-2 B5-14): issued when the
  seller marks an order `delivered` — `routes::coins::grant_delivery_coins`
  inserts one `coins_ledger` row (`delta +5, reason 'delivery'`, once per
  order, guarded by an existing-grant check), called from the seller
  `update_order_status` endpoint inside its transaction.
- **Coin expiry policy (migration 007, decided — user may overrule):**
  coins earned expire **12 months** after they are granted
  (`coins_ledger.expires_at = grant time + 12 months`, set on
  check-in and delivery grants). Expired coins are NOT spendable:
  every balance read is the *spendable* balance — positive earnings
  count only while `expires_at IS NULL OR expires_at > now`; spend
  rows (negative deltas) and refund rows always count. Expired coins
  are never deleted — the ledger stays a complete audit trail, and
  `GET /coins` reports them as `expired_coins`. Earnings written
  before migration 007 have `expires_at = NULL` and are
  **grandfathered: they never expire**. Refund rows (coins returned
  on cancel / dispute refund) also carry `expires_at = NULL` — a
  refund restores coins that were valid when spent, it does not
  mint newly-expiring coins.
- **Coins → coupon exchange:** `POST /coins/exchange` `{coins}` —
  `coins` must be a multiple of 100, at least 100 (100 coins =
  ৳10 coupon value). The exchange runs in one transaction (coupon
  row inserted first so the tx holds the write lock before the
  balance read; a busy error retries, a second spend 409s):
  spend leg (`reason 'redeem'`, the ledger's existing reason —
  no new reason invented), a flat sitewide coupon `EXCH-<8 hex>`
  worth `coins/10` taka, valid 30 days, bound to exactly that user
  via `user_coupons` (UNIQUE per coupon — nobody else can redeem
  it; checkout / validate / wallet treat it as unknown for other
  users), and a row in `coin_exchanges`. Returns 201
  `{exchange_id, coins_spent, coupon_code, coupon_value,
  coupon_expires_at, balance}`. Insufficient spendable balance →
  409; non-multiple / < 100 → 400. Slice B2 adds a
  second trigger with the same once-per-order guard: the buyer confirming
  receipt (`POST /orders/:id/confirm-receipt`) — whichever happens first
  pays the +5, never both.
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
| POST | `/password-reset/request` | — | `{email}` → 200, always the same shape (never reveals whether the account exists); 5 requests / 15 min per email+IP → 429. See [Password reset](#password-reset) |
| POST | `/password-reset/confirm` | — | `{email, token, new_password}` → 200 `{ok: true}`; bad/expired/used token → 401; success revokes all sessions |
| DELETE | `/account` | Bearer | `{password}` (current password, confirmation) → 200 `{deleted, orders_deleted, store_deleted}`. Blocked with 409 while the user's store has any non-cancelled order. See [Account deletion](#account-deletion) |

### Password reset (slice B1, migration 009; token handling hardened 2026-11-29)

No email/SMS service exists, so **no reset email is actually sent and
no reset token is ever returned** — `POST /password-reset/request`
returns only `{message, expires_in_secs, email_delivery}`. (Before
2026-11-29 the token WAS returned in the response, which let anyone
who could call the endpoint take over any account; the 2026-11-29
security audit removed it.) Until an email service exists, password
reset is effectively unavailable to real users — that is the safe
state, not a bug to work around by re-exposing the token. **Before
production: add email delivery and send the token by email.**
Tokens are 256-bit random (hex, 64 chars); **only an Argon2id hash is
stored** — the raw token is never in the DB or logs. One active token
per user (a new request replaces the old unused one), single-use
(`used_at`), 1-hour expiry enforced at confirm. Confirm is scoped to
the email's own tokens and pays a dummy Argon2 verify for unknown
emails (no timing oracle). Confirm also requires the new password to
pass the normal policy (8–128 chars, denylist) and bumps
`token_version`, revoking all sessions.

### Account deletion (slice B1, migration 009)

`DELETE /auth/account` takes no target id — the token user IS the
target, so no IDOR is possible. Requires the current password.
**Policy:** a seller whose store has any non-cancelled order is
blocked with 409 (deleting would orphan live orders); otherwise the
store and its listings are deleted with the account. The buyer's own
orders are **deleted** (the schema has no anonymised-retention
requirement). SQLite foreign keys are not enforced by this service, so
every dependent row (cart, addresses, payment methods, wishlist,
reviews + helpful votes, notifications, coins ledger, redemptions,
disputes + messages, drafts, withdrawals, idempotency keys, reset
tokens, notification prefs) is deleted explicitly in one transaction.
Orders on a deleted store that belong to *other* buyers are kept and
detached (`store_id = NULL`) — they are the buyers' records, not the
seller's. After deletion the old JWT stops working (user no longer
exists) and login fails.

### Notification preferences — `/api/v1/users/me`

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/users/me/notifications` | Bearer | `{order_updates, promotions, messages}` — all default `true` when no row exists |
| PATCH | `/users/me/notifications` | Bearer | Partial update (at least one toggle); upserts the caller's row only |

### Addresses — new fields (slice B1, migration 009, PK-E C-09)

Addresses now carry the AliExpress live-form fields: `country`
(required), `state` (required), `postal_code` (required, 3–20 chars,
letters/digits/spaces/hyphens), `address_line_2` (optional,
apt/suite/unit). `POST /addresses` and `PATCH /addresses/:id` validate
the merged address; a pre-v7 row with NULL new fields must have them
supplied in the PATCH. The response includes all four new fields
(`null` only on legacy rows).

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
| GET | `/orders?status=&search=&from=&to=&deleted=&page=` | Own orders; `search` matches order number / order id / product name / store name, `from`/`to` are `YYYY-MM-DD` placed-date bounds (slice B2, PK-E C-32); `deleted=true` lists only soft-deleted orders (default hides them) |
| GET | `/orders/:id` | Items + status history + store (own only, else 404). Carries `carrier`, `tracking_number`, `ship_by` (slice B2) |
| POST | `/orders/:id/cancel` | Only `placed|confirmed` → `cancelled`; restores stock, refunds spent coins; second cancel → 409; store owner is notified (best-effort, after commit) |
| POST | `/orders/:id/confirm-receipt` | Buyer only, own order, from `shipped`/`delivered` → `completed`; grants the +5 delivery coins once per order (slice B2) |
| DELETE | `/orders/:id` | Buyer soft-delete: hides the order from the buyer's list/detail (visible under `?deleted=true`); does NOT cancel and does NOT restore stock/refund coins — use cancel for that (slice B2) |
| POST | `/orders/maintenance/sweep` | Any authenticated user; runs the ship-by auto-cancel sweep + dispute auto-escalation sweep (both idempotent). No background worker exists — the same sweeps also run check-on-read (slice B2, PK-E C-27) |
| GET | `/orders/:id/invoice` | Invoice **data JSON** (no PDF) |
| GET | `/orders/:id/protection` | Buyer-protection coverage: **15 days** general issues / **90 days** non-receipt after delivery (slice B2, X-09 — was 7 days); response carries `coverage_ends_at`, `non_receipt_coverage_ends_at`, `protection_days_general`, `protection_days_non_receipt` |

### Coupons & coins (auth)

| Method | Path | Notes |
|---|---|---|
| GET | `/coupons` | Wallet: active coupons (sitewide/store/product) + `already_redeemed`; each view carries `is_select` + `stacking_type` ("platform"\|"store"\|"select"). Coupons bound to another user (coins-exchange issues) are never listed |
| POST | `/coupons/validate` | `{code, items: [{product_id, qty}]}` → `{valid, code, discount, eligible_subtotal, subtotal, reason?}`. Read-only mirror; **checkout is the pricing authority** |
| GET | `/coupons/:code` | Single coupon (a coupon bound to another user is 404, not 403) |
| GET | `/coins` | `{balance, expired_coins, ledger: recent 20}`; balance = spendable `SUM(delta)` over the ledger (expired earnings excluded — see Coin expiry policy) |
| POST | `/coins/check-in` | +20 once per Dhaka day; second → 409 `{already_checked_in: true}`; success is 201; the grant expires 12 months after issue |
| POST | `/coins/exchange` | `{coins}` (multiple of 100, ≥ 100) → 201 `{exchange_id, coins_spent, coupon_code, coupon_value, coupon_expires_at, balance}`; 100 coins = ৳10 flat sitewide coupon, valid 30 days, bound to this user only; insufficient balance → 409 |
| GET | `/coins/ledger?page=` | Full ledger (entries carry `expires_at`, NULL = never expires) |

### Slice B4 — store feedback/follows, coupon wallet, IPR, affiliate, public stats (2026-11-29)

Migration `010_slice_b4.sql` (number 010, not 007, so parallel slices
landing 007–009 do not collide). Router: `routes::slice_b4::router()`
(merge-style, full `/api/v1/...` paths) — wire with
`.merge(nook_backend::routes::slice_b4::router())` in `main.rs`.

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/stores/:id` | — | Now also returns `tier` / `since` / `country` (all NULL for existing stores — never invented), real `follow_count` (rows in `store_follows`, not the catalogue `followers`), and `feedback` (see below) |
| GET | `/stores/:id/feedback-summary` | — | Store-level aggregation over real reviews of the store's public products: `avg_rating`, `total_feedback`, `positive`/`neutral`/`positive_pct`/`negative`; DSR dimensions (`items_as_described`, `communication`, `shipping_speed`) are all `"not rated"` — the `reviews` table has no per-dimension scores and none are invented |
| GET | `/stores/:id/feedback` | — | Paginated feedback history (review + product it belongs to), newest first |
| POST | `/stores/:id/follow` | Bearer | Follow a store; idempotent (second follow → 200, still followed) → 201 first time. `{store_id, followed: true, follow_count}` |
| DELETE | `/stores/:id/follow` | Bearer | Unfollow; idempotent. Also available as `POST /stores/:id/unfollow` |
| GET | `/stores/:id/follow-status` | Bearer | `{followed, follow_count}` for this user |
| GET | `/users/me/followed-stores` | Bearer | Own followed stores (paginated `StoreSummary`); private — another user sees only their own |
| POST | `/coupons/:code/collect` | Bearer | Collect to wallet (`coupon_wallet` — distinct from `coupons_redemptions`, which checkout writes on USE). 201 first collect, 200 on re-collect (`already_collected: true`); 404 unknown code; 409 inactive / expired / already redeemed (single-use respected) |
| POST | `/ipr` | Bearer | `{right_type: trademark\|copyright\|patent, holder_name, contact_email, listing, description 20–2000 chars, evidence_urls[] ≤ 5 http(s) URLs}` → 201 `{ref: "NK-IPR-…", status: "received"}`. Evidence is URLs only, no file upload |
| GET | `/ipr/:ref` | Bearer | Reporter checks status; owner-only (admins may also read) — non-owner gets 404, never 403 |
| GET | `/ipr` | Bearer | Own reports, newest first |
| POST | `/affiliate/signup` | Bearer | Invite-only pilot: `{name, email, channel (one of the 8 frontend channels), note?}` → 201 `{status: "pending", code: "NK-AF-…", commission_rate: null}`. Repeat signup returns the existing record (200). Approval is MANUAL — no auto-approve, no invite-code check yet |
| GET | `/affiliate/me` | Bearer | Own record + tracking-link code; 404 before signup |
| GET | `/affiliate/me/stats` | Bearer | `{clicks, orders, commissions}` — real counters, all 0 until real tracked traffic exists; no click-tracking endpoint exists yet. `commission_rate` is NULL until a campaign sets it — no % is invented |
| GET | `/public/stats` | — | Live counts: `products` (active, non-deleted), `stores` (active), `orders`, `reviews`. An empty DB honestly reports zeros |
| GET | `/users/me/service-records` | Bearer | `{records: [], note}` — no help/contact table exists in the backend yet (Eva chat history lives only in the browser's localStorage), so the honest answer is an empty list, never invented records |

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
| POST | `/disputes` | `{order_id, type: return|refund|not_received|damaged, reason, evidence_urls?[]}` → 201 `{status: "open", response_due_at}`; own orders in `placed|confirmed|shipped|delivered`, or `completed` inside the protection window (15 days general, 90 days non-receipt — slice B2, X-09); at most one open dispute per order (second → 409). New disputes carry a 5-day seller-response clock (`response_due_at`) |
| GET | `/disputes`, `/disputes/:id` | Own disputes (detail incl. `seller_reply`, `resolution`, `resolution_note`, `refund_amount`, `resolved_at`, `response_due_at`, `counter_offer_*`, `escalated_at` + order status history) |
| POST | `/disputes/:id/reply` | Buyer reply while `waiting_seller` (→ `open`) or `open`; stored in `dispute_messages`; resolved/closed → 409 |
| GET | `/disputes/:id/messages` | Message thread for the dispute (buyer party only; slice B2) |
| POST | `/disputes/:id/escalate` | Buyer sends an open dispute to mediation (`open`/`waiting_seller` → `escalated`); no money moves (slice B2, PK-E C-22) |
| POST | `/disputes/:id/counter-offer/accept`, `/disputes/:id/counter-offer/reject` | Buyer accepts (resolves as a refund of the offered amount, same stock/coins handling as a seller refund) or rejects (dispute stays open) the seller's counter-offer (slice B2, PK-E C-22) |
| GET | `/notifications?page=&read=` | Own, newest first; `?read=false` unread only, `?read=true` read only; items carry `order_id` + `target_url` when linked |
| GET | `/notifications/unread-count` | `{unread_count}` for the badge |
| POST | `/notifications/:id/read`, `/notifications/read-all` | Mark read |

### Seller — `/api/v1/seller` (role `seller` or `admin`; every query scoped to the seller's own store — cross-store access → 403)

| Method | Path | Notes |
|---|---|---|
| POST | `/register` | Validates **all 5 steps** server-side: account (name/email/password ≥ 8/BD phone), `store_type` direct\|marketplace, `agreement_accepted: true`, store (name, unique slug), payout (`method` = `bKash`/`Nagad`/`Bank transfer`, account). E-mail is normalised (trim + lowercase); email/slug conflicts share one neutral 409. Creates user (role seller) + store (`active` — see KYC below) in one transaction → `{user, store, token}`. Registration also creates the store's KYC record (`pending`) |
| POST/GET | `/register/draft` | Per-step draft save/load (keyed by email, no auth — pre-registration flow). Password-like keys are stripped server-side, payload capped at 64 KB/step, drafts older than 30 days purged on read/write. Residual risk: email-only keying, no out-of-band channel yet (no email service) — full magic-link auth is out of scope |
| GET/PATCH | `/store` | Own store profile, incl. a `kyc` block (`{status, rejection_reason, submitted_at, reviewed_at}`; status reads `pending` when no KYC row exists); slug immutable; PATCH re-validates payout method/account against the registration whitelist, and now also accepts the migration-011 profile fields (`country`, `seller_type`, `company_name`, `company_address`, `tax_number`, `rep_name`, `rep_id`, `brand_auth`, `brand_type`, `categories`) under the same validation as registration |
| GET | `/kyc` | Own KYC state: `{store_id, status, rejection_reason, submitted_at, reviewed_at, reviewed_by, updated_at, documents: [{id, kind, file_name, content_type, size_bytes, is_demo, created_at}], missing_kinds, can_resubmit}`. Missing row → `pending` with zero documents (never 404). No file paths or URLs in any KYC response |
| POST | `/kyc/documents` | **KYC document upload (2026-11-29):** multipart fields `kind` + `file`. Kinds: `nid_front`, `nid_back`, `owner_photo`, `verification_video`, `trade_license` (all five required for a complete set). Images jpg/png/webp ≤ 5 MB; video mp4/webm ≤ 50 MB; type decided by **magic bytes**, never Content-Type. Stored as `<uuid>.<ext>` under `uploads/kyc/<store_id>/` (gitignored); re-uploading a kind supersedes the previous row (kept for audit). A completed set flips `pending` → `under_review`; `rejected` stays `rejected` until resubmit; `approved` is untouched by uploads. 201 `{id, store_id, kind, file_name, content_type, size_bytes, is_demo, created_at}` — no path, no URL |
| GET | `/kyc/documents/:id/file` | Private serve of one KYC document: owner seller or admin only; another seller → 404 (never 403, so ids are not an existence oracle); superseded documents remain servable. `nosniff` + sandboxed CSP + `inline`. KYC files are **never** served by `GET /uploads/:file` (a direct `/uploads/kyc/…` guess → 404) |
| POST | `/kyc/resubmit` | Rejected seller with a complete set asks for re-review → `under_review`, rejection reason cleared. Approved → 409; pending/under-review with a complete set → 409; incomplete set → 400 `missing documents: <kinds>` |
| GET | `/admin/kyc?status=&page=&per_page=` | **Admin only** (seller → 403). Lists verification records, newest `submitted_at` first (NULLs last); a store with no KYC row reads as `pending`. Items carry store name/slug, owner e-mail, status, reviewer fields and current documents — no file bytes |
| GET | `/admin/kyc/:store_id` | One verification record (same shape as a list item); unknown store → 404 |
| POST | `/admin/kyc/:store_id/review` | **Admin only.** `{decision: "approve" \| "reject", reason?}`. Approve only from `pending`/`under_review` (rejected → 409, approved → 409); reject requires a non-empty reason (max 500 chars) → 400 otherwise. Sets `reviewed_by`/`reviewed_at`. Review does **not** change `stores.status` — the gate works at publish time |
| GET | `/dashboard` | Real aggregates: products, orders, revenue (goods − 5% fee − refunds), pending orders, low stock (≤ 5, active products only), recent orders |
| GET/POST | `/products` | Own-store products; create accepts variants, attributes, images, optional coupon. Create 400s when `original < price`, when a supplied `discount` disagrees with price/original, or when `sub` is not a subcategory of `category`. **KYC publish gate:** creating as `active` requires KYC `approved`, else 403 `seller verification (KYC) is required before publishing products`; an omitted `status` is `active` for an approved seller and `draft` otherwise — drafts are always allowed |
| POST | `/products/bulk` | `{created, failed: [{index, error}]}` — per item: an item that would publish without approval lands in `failed[]` with the gate message; draft items succeed |
| GET/PATCH/DELETE | `/products/:id` | PATCH validates the merged product (same rules as create, incl. variant bounds and `max_per_shopper` 1–99) before the transaction; edits name, price, stock, description, category/sub, brand, choice, free-shipping, max-per-shopper, status, attributes, variants (UUID-preserving sync: rename keeps the id, removed variants are deleted, new ones get fresh ids) and images (replaced wholesale when supplied; single-image add via `POST /products/:id/images`). **Publish gate:** only a transition *into* `active` is gated — price-only or other non-status edits on live or draft products are not. Delete is soft (`deleted=1`); 409 if a non-cancelled order references it |
| POST | `/products/:id/images` | **Product-image upload (W8):** multipart field `image`, jpg/png/webp only, ≤ 5 MB, **magic bytes verified against the declared type** (2026-11-29 audit — Content-Type alone is attacker-controlled) → 201 `{url, filename, size_bytes, content_type}`. Stored as `<uuid>.<ext>` under `backend/uploads/` (gitignored) and served at `GET /uploads/<file>` with `nosniff` + sandboxed CSP; the URL is appended to the product's `product_images` and becomes the thumbnail when the product has none. Seller role + own product only (other store → 403, unknown → 404); extension comes from the field's `Content-Type`, never the client filename; served filenames are restricted to safe `<uuid>.<ext>` names |
| GET | `/inventory?low_stock_only=&page=&per_page=` | Paginated; variants fetched in one query |
| PATCH | `/inventory/:product_id`, `/inventory/variants/:variant_id` | `{stock}` |
| GET | `/orders?status=&search=&from=&to=&page=`, `/orders/:id` | Own-store orders; `search` matches order number / order id / product name / buyer name, `from`/`to` are `YYYY-MM-DD` placed-date bounds (slice B2, PK-E C-32). Buyer soft-deleted orders still appear here (deletion only hides them from the buyer) |
| PATCH | `/orders/:id/status` | Transitions `placed→confirmed→shipped→delivered→completed`; `cancelled` any time before delivered (atomic in-tx status guard); seller-cancel restores stock + refunds coins in the same transaction, notifies buyer. Marking `shipped` may carry `courier` + `tracking_number`, stored on the order row (slice B2, PK-E C-19) |
| PATCH | `/orders/:id/shipping` | Per-order shipping override while `placed`/`confirmed`: `{shipping_method?, shipping_fee?}`; total recomputed; shipped+ → 409 (slice B2, PK-E C-11) |
| GET | `/disputes`, `/disputes/:id` | Own-store disputes (incl. `response_due_at`, `counter_offer_*`, `escalated_at`) |
| POST | `/disputes/:id/reply` | Appends `seller_reply` + a `dispute_messages` row; open → `waiting_seller`; resolved/closed → 409; notifies buyer |
| GET | `/disputes/:id/messages` | Message thread for the dispute (slice B2) |
| POST | `/disputes/:id/counter-offer` | `{amount}` — seller proposes a refund amount (≤ unrefunded total); buyer accepts/rejects it (slice B2, PK-E C-22) |
| POST | `/disputes/:id/resolve` | `{resolution: refund|replace|reject, note?, refund_amount?}`; refund defaults to full order total → `orders.refund_total`. Rejects disputes on cancelled orders; refund/replace restores stock; refund returns spent coins (full refund → all, partial → pro-rata). Notifies buyer |
| GET | `/finances` | `{gross_revenue, fee_5_percent, net_revenue, pending_payout, available_balance, per_order: [{order_id, total, fee, refunded, net}]}` — fee = 5% of goods total (excl. shipping), reversed on refunds; `total` is the goods total |
| POST | `/finances/withdraw` | Balance check + insert in one transaction (balance re-read in-tx); method validated against the payout whitelist; writes a `pending` row in `seller_withdrawals` — **demo only, no real money moves** |
| GET | `/analytics` | Sales by day (last 14 days, zero-filled, bucketed by Asia/Dhaka day), top products, orders by status. `sales_definition` labels the figure: "gross placed orders" (all non-cancelled, goods + shipping, before fees/refunds) — not finances net revenue |
| GET/POST | `/coupons` | Create: code 3–20 chars `A–Z0–9-`, globally unique (duplicate → 409 "coupon code already exists"); percent coupons must have `off=0`, flat `off>0`; `max_discount ≥ 0`; `expires_at` must parse (RFC 3339 / `YYYY-MM-DD HH:MM:SS` / `YYYY-MM-DDTHH:MM:SS` / bare date) and be in the future; scope `product` (owned product required) or `store`; `sitewide` rejected. `is_select: true` marks the coupon Select / category-scoped (1+1+1 stacking bucket) |
| PATCH/DELETE | `/coupons/:id` | PATCH percent/off/min_spend/max_discount/expires_at/active/is_select (kind immutable); DELETE deactivates (`active=0`, row kept) |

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

- **KYC seller verification (2026-11-29):** migration `013_seller_kyc`
  (`seller_kyc` + `seller_kyc_documents`); `POST /kyc/documents`
  (magic-byte image/video validation, 5 MB / 50 MB caps, supersede on
  re-upload, no file path or URL in any response), `GET /kyc`,
  `GET /kyc/documents/:id/file` (owner/admin only, other seller → 404),
  `POST /kyc/resubmit`, admin list/detail/review endpoints, `GET /store`
  gains the `kyc` block, `PATCH /store` gains the migration-011 profile
  fields, and the publish gate (drafts always allowed; `active` requires
  KYC `approved`, else 403 with the exact message; omitted `status` is
  `draft` for unapproved sellers). Demo admin via
  `cargo run --bin seed -- --create-demo-admin` (`admin@nook.demo` /
  `Demo-Admin-2026!`, demo only). `is_demo` on KYC document rows is
  decided server-side from the uploader's JWT email (`@nook.demo`
  accounts only — a real seller's uploads can never set it). Demo
  sellers are created only by the runbook
  `scripts/create-demo-sellers.sh` (register → login → KYC upload →
  admin review through the real API; approved / pending / rejected
  states); the old `seed_demo_seller` / `SEED_DEMO_USERS` path was
  retired in the same change and the catalog seed now creates its store
  ownerless. `cargo test` 179 passed, fmt + clippy
  clean. Live smoke on a fresh /tmp DB: register → KYC upload ×5 →
  `under_review` → admin approve → publish allowed; reject → resubmit →
  approve; pending seller publish → 403.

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
- **Password reset has no email delivery** (slice B1).
  **2026-11-29 audit — token leak CLOSED:** the token is no longer
  returned in the API response; reset is unavailable until email
  delivery exists (see [Password reset](#password-reset)).
- **No dedicated rate-limit middleware yet** (slice B1 gap): login/
  register and the password-reset endpoints share one process-local
  in-memory counter (`AttemptTracker` in `routes::auth`, 5 failures /
  15 min per email+IP). It resets on restart and does not survive
  multiple processes. A `tower_governor`-style limiter would hook in
  at those handlers (and on checkout) and replace it.
  **2026-11-29 audit — partly closed:** a dependency-free fixed-window
  limiter (`src/ratelimit.rs`, per-user per-minute) now caps checkout
  (30/min), review posts (20/min), coin exchange (10/min), IPR reports
  (10/min) and affiliate signup (10/min). Auth/reset still use the
  `AttemptTracker` lockout; the limiter is likewise process-local.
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
- **Tracking lives on the order** (slice B2, migration 008): `orders.carrier`
  + `orders.tracking_number`, set by the seller when marking an order
  `shipped` (still mirrored in the history note). The buyer reads them
  on their own order.
- **Ship-by + auto-cancel** (slice B2, PK-E C-27): every order gets
  `ship_by` = placed + 3 days at checkout. An order still
  `placed`/`confirmed` past `ship_by` is auto-cancelled (stock restored,
  coins refunded, history row written) — via check-on-read on the buyer
  and seller order reads, and on demand via
  `POST /api/v1/orders/maintenance/sweep`. There is no background
  worker. A shipped (or later) order is never auto-cancelled, and legacy
  rows with no `ship_by` have no deadline.
- **Per-order shipping** (slice B2, PK-E C-11): the shipping method/fee
  charged are stored on each order at checkout (fee lands on the first
  store's order, 0 on the others; Economy = Standard fee, ৳60 Dhaka /
  ৳120 elsewhere, free at ≥ ৳1,500). The seller may adjust method/fee
  pre-shipment via `PATCH /seller/orders/:id/shipping` (total recomputed).
- **Dispute response clock + counter-offers** (slice B2, PK-E C-22):
  disputes carry `response_due_at` (created + 5 days); past the clock
  with no seller response the dispute auto-escalates to mediation
  (`escalated`, `escalated_at` set — no money moves), on read and via
  the maintenance sweep. The seller may propose a counter-offer refund
  (`POST /seller/disputes/:id/counter-offer`); the buyer accepts
  (resolves as that refund) or rejects it. Threads are readable at
  `GET /disputes/:id/messages` (buyer) and
  `GET /seller/disputes/:id/messages` (seller).
- **Buyer-protection windows** (slice B2, X-09): 15 days general /
  90 days non-receipt after delivery (was 7 days flat).
- **Order soft-delete** (slice B2): `DELETE /orders/:id` hides the
  order from the buyer's list/detail only (`?deleted=true` to list
  them); it never cancels and never restores stock/refunds coins.
  The seller still sees the order.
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

## Security audit 2026-11-29 (full audit, user-ordered "top-notch")

Fixed in this round (see task report for severities):
- **Critical — password-reset token in API response: REMOVED.** The
  token is stored Argon2-hashed only and is never returned; reset is
  unavailable until email delivery exists.
- **High — upload type check was Content-Type only: magic bytes now
  verified** (JPEG/PNG/WebP signatures) and must match the declared
  type; uploads served with `nosniff` + sandboxed CSP.
- **High — CORS accepted `*` origins: wildcard entries are dropped**
  in `parse_cors_origins`; credentials stay disabled (Bearer auth, no
  cookies — no CSRF surface).
- **Medium — no security headers on API responses: added**
  `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy`, and a `default-src 'none'; sandbox` CSP via
  response middleware; frontend `server.mjs` gained
  `X-Frame-Options: SAMEORIGIN`.
- **Medium — SQLite busy timeout was 0 (concurrent writers → 500):
  now 5 s + WAL journal mode.**
- **Medium — review text unbounded: title ≤ 200, body ≤ 5000 chars.**
- **Medium — product create had unbounded description/brand/images/
  attributes and accepted any image URL string: caps added; image
  URLs restricted to http(s), `/uploads/`, `/market-assets/`,
  `data:image/` (stored-XSS hardening). Frontend `productImage()`
  and the seller/storefront logo/thumb renderers now `esc()` image URLs.
- **Medium — no rate limits outside auth: per-user per-minute caps**
  in `src/ratelimit.rs` on checkout (30), reviews (20), coin exchange
  (10), IPR (10), affiliate signup (10).
- **Low — NOOK_DEV dev-secret warning is now printed loudly at startup.**

Verified still holding (round-2 P0s): no hardcoded JWT fallback
(startup fails without ≥32-char secret unless `NOOK_DEV=1`); coupon
single-use enforced in-tx + unique index; atomic double-cancel;
seller-cancel restores stock/coins in-tx; review post/edit never
recomputes catalogue ratings; seller drafts strip password-like keys,
64 KB cap, 30-day TTL; full-refund dispute nets ৳0 (fee reverses,
floored at 0). SQL is parameterised throughout (dynamic fragments are
fixed strings; sort is a whitelist; LIKE terms are escaped). JWT
`token_version` revocation is enforced by the `AuthUser` extractor on
every authenticated route; refresh is capped at 30 days from `iat`.

Residual risks (need a product decision, not code): no email service
(password reset unavailable); seller registration drafts are keyed by
email only (no out-of-band channel); no CSP on the static frontend
(inline scripts would break under a strict policy); rate limiters are
process-local (reset on restart, single-process only); admin is
provisioned out-of-band with no audit log.
