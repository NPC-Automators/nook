//! `seed` binary: `cargo run --bin seed [-- seed-taxonomy.json]`
//! Connects to DATABASE_URL (default `sqlite://nook.db`), runs migrations,
//! then seeds the taxonomy (departments + subcategories) from the JSON
//! file (default `seed-taxonomy.json` in the cwd).
//!
//! Taxonomy by default. `--catalog <file>` additionally seeds the Wave 3
//! product catalog from that JSON file (default taxonomy still seeds
//! first); catalog seeding creates the `demo-store` store row OWNERLESS
//! because the catalog needs an owning ACTIVE store. `--catalog` is a
//! test-fixture-only path — never run it to populate a database the user
//! will see (the catalog is re-created through the real workflow; see
//! `scripts/create-demo-sellers.sh` and the contract §6.6). There is no
//! way to seed coupons or other demo users from this repo (W8,
//! 2026-11-28 — demo-data wipe). Demo sellers are NOT seeded at all:
//! the old `seed_demo_seller` / `SEED_DEMO_USERS=1` path was retired
//! 2026-11-29 — demo accounts come only from the real-workflow runbook
//! `scripts/create-demo-sellers.sh`.
//! `--create-demo-admin` (KYC review, 2026-11-29) creates the demo admin
//! account `admin@nook.demo` once, so the KYC review endpoints have an
//! admin to call them; idempotent, never on server start. The password
//! comes ONLY from the `NOOK_DEMO_ADMIN_PASSWORD` environment variable
//! (backend phase, audit P2-3 — no literal password lives in the repo
//! any more); the flag fails loudly when it is unset.
//! `--taxonomy-only` is accepted as a no-op for backward compatibility;
//! any other `--flag` fails with usage. The server never runs this binary
//! on start.

use nook_backend::config::Config;
use nook_backend::db::connect_and_migrate;
use nook_backend::seed::{create_demo_admin, seed_products, seed_taxonomy};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().with_env_filter("info").init();
    let config = Config::from_env();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut catalog: Option<String> = None;
    let mut create_admin = false;
    let mut positional: Vec<String> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--taxonomy-only" => {}
            "--create-demo-admin" => create_admin = true,
            "--catalog" => {
                let path = args
                    .get(i + 1)
                    .ok_or_else(|| anyhow::anyhow!("--catalog needs a file path"))?;
                catalog = Some(path.clone());
                i += 1;
            }
            a if a.starts_with('-') => {
                anyhow::bail!(
                    "unknown flag {a}: the seed binary only seeds the taxonomy \
                     (usage: cargo run --bin seed [-- seed-taxonomy.json] [--catalog backend/seed-catalog.json] [--create-demo-admin])"
                );
            }
            a => positional.push(a.to_string()),
        }
        i += 1;
    }
    let path = positional
        .into_iter()
        .next()
        .unwrap_or_else(|| "seed-taxonomy.json".into());
    let json =
        std::fs::read_to_string(&path).map_err(|e| anyhow::anyhow!("cannot read {path}: {e}"))?;
    let pool = connect_and_migrate(&config.database_url).await?;
    let counts = seed_taxonomy(&pool, &json).await?;
    tracing::info!(
        categories = counts.categories,
        "taxonomy seed complete (counts are newly inserted rows; re-runs insert 0)"
    );
    // Demo admin (KYC review, 2026-11-29): a one-off operator step —
    // no UI can create the first admin. Idempotent; creates nothing
    // when the account already exists.
    if create_admin {
        let created = create_demo_admin(&pool).await?;
        tracing::info!(
            demo_admin = created,
            "demo admin seed complete (1 = newly created, 0 = already existed)"
        );
    }
    // Demo sellers are NOT seeded (retired 2026-11-29): demo accounts
    // come only from the real-workflow runbook
    // `scripts/create-demo-sellers.sh`. Any `SEED_DEMO_USERS` env var
    // is ignored.
    // Product catalog, opt-in: only with --catalog <file>.
    if let Some(catalog_path) = catalog {
        let catalog_json = std::fs::read_to_string(&catalog_path)
            .map_err(|e| anyhow::anyhow!("cannot read {catalog_path}: {e}"))?;
        let counts = seed_products(&pool, &catalog_json).await?;
        tracing::info!(
            stores = counts.stores,
            products = counts.products,
            variants = counts.variants,
            attributes = counts.attributes,
            images = counts.images,
            "catalog seed complete (counts are newly inserted rows; re-runs insert 0)"
        );
    }
    Ok(())
}
