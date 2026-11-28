//! `seed` binary: `cargo run --bin seed [-- seed-taxonomy.json]`
//! Connects to DATABASE_URL (default `sqlite://nook.db`), runs migrations,
//! then seeds the taxonomy (departments + subcategories) from the JSON
//! file (default `seed-taxonomy.json` in the cwd).
//!
//! Taxonomy ONLY, plus an opt-in demo seller: with `SEED_DEMO_USERS=1`
//! the binary also creates the demo seller account (see
//! `nook_backend::seed::seed_demo_seller`); without that env var no
//! user is created at all. There is no full-seed mode and no way to seed
//! products, coupons or other demo users from this repo (W8, 2026-11-28
//! — demo-data wipe). `--taxonomy-only` is accepted as a no-op for
//! backward compatibility; any other `--flag` fails with usage. The
//! server never runs this binary on start.

use nook_backend::config::Config;
use nook_backend::db::connect_and_migrate;
use nook_backend::seed::{seed_demo_seller, seed_taxonomy};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().with_env_filter("info").init();
    let config = Config::from_env();
    let args: Vec<String> = std::env::args().skip(1).collect();
    for a in &args {
        if a.starts_with('-') && a != "--taxonomy-only" {
            anyhow::bail!(
                "unknown flag {a}: the seed binary only seeds the taxonomy \
                 (usage: cargo run --bin seed [-- seed-taxonomy.json])"
            );
        }
    }
    let path = args
        .iter()
        .find(|a| !a.starts_with('-'))
        .cloned()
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
    Ok(())
}
