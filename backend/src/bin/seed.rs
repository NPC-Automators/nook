//! `seed` binary: `cargo run --bin seed [-- seed-taxonomy.json]`
//! Connects to DATABASE_URL (default `sqlite://nook.db`), runs migrations,
//! then seeds the taxonomy (departments + subcategories) from the JSON
//! file (default `seed-taxonomy.json` in the cwd).
//!
//! Taxonomy by default, plus an opt-in demo seller: with
//! `SEED_DEMO_USERS=1` the binary also creates the demo seller account
//! (see `nook_backend::seed::seed_demo_seller`); without that env var no
//! user is created by the taxonomy step. `--catalog <file>` additionally
//! seeds the Wave 3 product catalog from that JSON file (default taxonomy
//! still seeds first); catalog seeding creates the `demo-store` store row
//! (and the demo seller account if it does not exist yet) because the
//! catalog needs an owning ACTIVE store. There is no way to seed coupons
//! or other demo users from this repo (W8, 2026-11-28 — demo-data wipe).
//! `--taxonomy-only` is accepted as a no-op for backward compatibility;
//! any other `--flag` fails with usage. The server never runs this binary
//! on start.

use nook_backend::config::Config;
use nook_backend::db::connect_and_migrate;
use nook_backend::seed::{seed_demo_seller, seed_products, seed_taxonomy};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().with_env_filter("info").init();
    let config = Config::from_env();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut catalog: Option<String> = None;
    let mut positional: Vec<String> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--taxonomy-only" => {}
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
                     (usage: cargo run --bin seed [-- seed-taxonomy.json] [--catalog backend/seed-catalog.json])"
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
    // Demo seller, gated: off by default; only with SEED_DEMO_USERS=1.
    if std::env::var("SEED_DEMO_USERS").as_deref() == Ok("1") {
        let created = seed_demo_seller(&pool).await?;
        tracing::info!(
            demo_users = created,
            "demo seller seed complete (1 = newly created, 0 = already existed)"
        );
    }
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
