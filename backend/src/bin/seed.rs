//! `seed` binary: `cargo run --bin seed [-- seed-data.json]`
//! Connects to DATABASE_URL (default `sqlite://nook.db`), runs migrations,
//! then seeds from the JSON file (default `seed-data.json` in the cwd).

use nook_backend::config::Config;
use nook_backend::db::connect_and_migrate;
use nook_backend::seed::seed_from_json;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().with_env_filter("info").init();
    let config = Config::from_env();
    let path = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "seed-data.json".into());
    let json = std::fs::read_to_string(&path).map_err(|e| {
        anyhow::anyhow!("cannot read {path}: {e} (run `node scripts/extract-seed.mjs` first)")
    })?;
    let pool = connect_and_migrate(&config.database_url).await?;
    let counts = seed_from_json(&pool, &json).await?;
    tracing::info!(
        users = counts.users,
        stores = counts.stores,
        categories = counts.categories,
        products = counts.products,
        coupons = counts.coupons,
        reviews = counts.reviews,
        "seed complete (counts are newly inserted rows; re-runs insert 0)"
    );
    Ok(())
}
