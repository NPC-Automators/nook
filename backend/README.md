# Nook Market backend (W1 scaffold)

Rust 2021 · Axum 0.7 · SQLx 0.8 (SQLite, bundled) · JWT (HS256) · Argon2id.
Listens on `127.0.0.1:3001`. DB file: `backend/nook.db` (created on start,
migrations in `migrations/` run automatically). Money is **integer taka (৳)**,
never cents.

## Run

```sh
cd ~/workspace/nook/backend
cargo run                 # server on 127.0.0.1:3001, GET /health -> {"status":"ok"}
```

Env: `DATABASE_URL` (default `sqlite://nook.db`), `JWT_SECRET`
(default `dev-secret-change-me` — dev only, warns in log), `PORT` (default 3001).

## Seed — taxonomy ONLY (W8, 2026-11-28 demo-data wipe)

```sh
cargo run --bin seed             # reads seed-taxonomy.json, inserts categories (re-runs insert 0)
cargo run --bin seed -- path/to/seed-taxonomy.json
```

Seeded: **only the 46 departments + 256 subcategories** (302 category
rows). No products, stores, coupons, reviews or users can be seeded from
this repo any more — the demo seed file and extractor were deleted.

## Shared contracts for other workers

- `AppState { pool: SqlitePool, jwt_secret: String }` — handlers take
  `State<AppState>`; use `state.pool`, never the secret directly.
- `ApiError` (`NotFound|BadRequest|Unauthorized|Forbidden|Conflict|Internal`)
  → JSON `{"error":{"code","message"}}`; handlers return `crate::error::Result<T>`.
- `AuthUser` extractor: `Authorization: Bearer <token>` → verified claims +
  live DB role check. `require_role(&user, &["seller","admin"])?`.
  JWT claims: `{sub: user-id, email, role, exp}` — 30-day TTL.
- `Pagination {page, per_page}` (default 20, max 100) + `Paginated<T>
  {items, total, page, per_page, total_pages}`; success envelope `ApiResponse<T>
  {"data": ...}` — all in `src/models/mod.rs`.
- SQL: use runtime `sqlx::query(..).bind(..)` — **never** `query!` macros
  (they need a live DB / offline cache at compile time).
- Scan §1 rules baked into the schema/docs: percent coupons pay percent
  (`off` must be 0), discounts capped at subtotal (enforced by route logic,
  later worker), free-shipping threshold ৳1500, qty clamped to
  `min(99, max_per_shopper, stock)`.
- Anonymous reviews have `user_id NULL` + `reviewer_name` set;
  real user reviews always carry `user_id`. Product bundles live on the
  product row (`bundle_qty/bundle_unit/bundle_percent`); variants are
  generated dynamically by the frontend (`variantsFor`) so `product_variants`
  starts empty.
