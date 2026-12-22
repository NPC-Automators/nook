//! Wishlist (W6).
//!
//! `wishlists` is a `(user_id, product_id, created_at)` table, so list
//! order is most-recently-saved first. Only live products can be saved
//! or listed (`deleted = 0 AND status = 'active'`). All endpoints are
//! auth-required and scoped to the calling user, except the shared
//! view: sharing is OPT-IN (batch C) — the owner mints a revocable
//! random token (`POST /wishlist/share`, only its SHA-256 hash is
//! stored) and only `GET /wishlist/shared/<token>` resolves. The
//! old public `/wishlist/shared/<user_id>` enumeration is gone.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::{Row, SqlitePool};

use crate::auth::AuthUser;
use crate::error::{ApiError, Result};
use crate::models::{ApiResponse, Paginated, Pagination};
use crate::ratelimit::check_write_churn;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/wishlist", get(list_wishlist).post(add_to_wishlist))
        .route("/api/v1/wishlist/:product_id", delete(remove_from_wishlist))
        // Opt-in sharing (batch C): mint/rotate + revoke require
        // auth; the shared view resolves ONLY by the random token.
        .route(
            "/api/v1/wishlist/share",
            post(mint_share_token).delete(revoke_share_token),
        )
        .route("/api/v1/wishlist/shared/:token", get(shared_wishlist))
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
pub struct WishlistItem {
    pub product_id: String,
    pub store_id: String,
    pub category: String,
    pub name: String,
    pub price: i64,
    pub original: i64,
    pub discount: i64,
    pub rating: f64,
    pub image_path: Option<String>,
    pub choice: bool,
    pub free_shipping: bool,
    pub stock: i64,
    pub is_demo: bool,
}

#[derive(Debug, Deserialize)]
pub struct AddWishlistRequest {
    pub product_id: String,
}

// ---------------------------------------------------------------------------
// Helpers (callable from tests without HTTP)
// ---------------------------------------------------------------------------

async fn product_exists(pool: &SqlitePool, product_id: &str) -> Result<bool> {
    // B5-11: soft-deleted / draft products are not saveable.
    // Suspended-store products are not saveable either (mirrors
    // cart/catalogue: a suspended seller must not sell).
    let n: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM products p JOIN stores s ON s.id = p.store_id \
         WHERE p.id = ? AND p.deleted = 0 AND p.status = 'active' \
           AND s.status <> 'suspended'",
    )
    .bind(product_id)
    .fetch_one(pool)
    .await?;
    Ok(n > 0)
}

async fn fetch_item(pool: &SqlitePool, product_id: &str) -> Result<WishlistItem> {
    let row = sqlx::query(
        "SELECT id, store_id, category, name, price, original, discount, rating, \
         image_path, choice, free_shipping, stock, is_demo FROM products
         WHERE id = ? AND deleted = 0 AND status = 'active'",
    )
    .bind(product_id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound(format!("product not found: {product_id}")))?;
    Ok(WishlistItem {
        product_id: row.try_get("id")?,
        store_id: row.try_get("store_id")?,
        category: row.try_get("category")?,
        name: row.try_get("name")?,
        price: row.try_get("price")?,
        original: row.try_get("original")?,
        discount: row.try_get("discount")?,
        rating: row.try_get("rating")?,
        image_path: row.try_get("image_path")?,
        choice: row.try_get::<i64, _>("choice")? != 0,
        free_shipping: row.try_get::<i64, _>("free_shipping")? != 0,
        stock: row.try_get("stock")?,
        is_demo: row.try_get::<i64, _>("is_demo").unwrap_or(0) != 0,
    })
}

/// Insert; 404 for an unknown product, 409 for a duplicate.
async fn add_item(pool: &SqlitePool, user_id: &str, product_id: &str) -> Result<WishlistItem> {
    if !product_exists(pool, product_id).await? {
        return Err(ApiError::NotFound(format!(
            "product not found: {product_id}"
        )));
    }
    let already: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM wishlists WHERE user_id = ? AND product_id = ?")
            .bind(user_id)
            .bind(product_id)
            .fetch_one(pool)
            .await?;
    if already > 0 {
        return Err(ApiError::Conflict(format!(
            "product {product_id} is already in the wishlist"
        )));
    }
    // Loop 20 (E8 §4): add/remove cycle churn cap, after the
    // existence/duplicate checks so 404/409 burn no quota.
    check_write_churn(user_id)?;
    sqlx::query("INSERT INTO wishlists (user_id, product_id) VALUES (?, ?)")
        .bind(user_id)
        .bind(product_id)
        .execute(pool)
        .await?;
    fetch_item(pool, product_id).await
}

/// Delete; 404 when the product is not in this user's wishlist.
async fn remove_item(pool: &SqlitePool, user_id: &str, product_id: &str) -> Result<()> {
    // Loop 20 (E8 §4): existence first (404 burns no quota), then
    // the shared write-churn cap, then the delete.
    let present: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM wishlists WHERE user_id = ? AND product_id = ?")
            .bind(user_id)
            .bind(product_id)
            .fetch_one(pool)
            .await?;
    if present == 0 {
        return Err(ApiError::NotFound(format!(
            "product {product_id} is not in the wishlist"
        )));
    }
    check_write_churn(user_id)?;
    let res = sqlx::query("DELETE FROM wishlists WHERE user_id = ? AND product_id = ?")
        .bind(user_id)
        .bind(product_id)
        .execute(pool)
        .await?;
    if res.rows_affected() == 0 {
        return Err(ApiError::NotFound(format!(
            "product {product_id} is not in the wishlist"
        )));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Handlers (all auth required via `AuthUser`)
// ---------------------------------------------------------------------------

/// GET /api/v1/wishlist — paginated products, most-recently-saved
/// first (B5-26; `wishlists.created_at` from migration 005). Deleted /
/// draft products are excluded (B5-11).
async fn list_wishlist(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(pagination): Query<Pagination>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<Paginated<WishlistItem>>> {
    // Loop 42 strict params: bogus/sort/limit → 400 (FE sends
    // no params here; page/per_page are the accepted set).
    crate::models::validate_query_params(&raw_query, &["page", "per_page"])?;
    let page = fetch_wishlist_page(&state.pool, &auth.user_id, &pagination).await?;
    Ok(Json(page))
}

/// Shared fetch used by both the owner's list and the public shared
/// view: total + page of live products, most-recently-saved first.
async fn fetch_wishlist_page(
    pool: &SqlitePool,
    user_id: &str,
    pagination: &Pagination,
) -> Result<Paginated<WishlistItem>> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM wishlists w JOIN products p ON p.id = w.product_id
         JOIN stores s ON s.id = p.store_id
         WHERE w.user_id = ? AND p.deleted = 0 AND p.status = 'active'
           AND s.status <> 'suspended'",
    )
    .bind(user_id)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query(
        "SELECT p.id, p.store_id, p.category, p.name, p.price, p.original, \
         p.discount, p.rating, p.image_path, p.choice, p.free_shipping, p.stock, p.is_demo \
         FROM wishlists w JOIN products p ON p.id = w.product_id \
         JOIN stores s ON s.id = p.store_id \
         WHERE w.user_id = ? AND p.deleted = 0 AND p.status = 'active' \
           AND s.status <> 'suspended' \
         ORDER BY w.created_at DESC, w.rowid DESC LIMIT ? OFFSET ?",
    )
    .bind(user_id)
    .bind(pagination.limit() as i64)
    .bind(pagination.offset() as i64)
    .fetch_all(pool)
    .await?;
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        items.push(WishlistItem {
            product_id: row.try_get("id")?,
            store_id: row.try_get("store_id")?,
            category: row.try_get("category")?,
            name: row.try_get("name")?,
            price: row.try_get("price")?,
            original: row.try_get("original")?,
            discount: row.try_get("discount")?,
            rating: row.try_get("rating")?,
            image_path: row.try_get("image_path")?,
            choice: row.try_get::<i64, _>("choice")? != 0,
            free_shipping: row.try_get::<i64, _>("free_shipping")? != 0,
            stock: row.try_get("stock")?,
            is_demo: row.try_get::<i64, _>("is_demo").unwrap_or(0) != 0,
        });
    }
    Ok(Paginated::new(items, total as u64, pagination))
}

fn share_token_hash(token: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(token.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Debug, Serialize)]
pub struct ShareTokenResponse {
    /// Raw token, shown ONCE at mint/rotate; only its hash is stored.
    pub token: String,
    pub share_path: String,
}

/// POST /api/v1/wishlist/share — opt in to sharing: mint (or
/// rotate) the owner's share token. Any previous link stops
/// working immediately.
async fn mint_share_token(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<(StatusCode, Json<ApiResponse<ShareTokenResponse>>)> {
    check_write_churn(&auth.user_id)?;
    // Two UUIDv4s = ~244 bits of randomness, hex-encoded.
    let token = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    sqlx::query(
        "INSERT INTO wishlist_shares (user_id, token_hash) VALUES (?, ?) \
         ON CONFLICT(user_id) DO UPDATE SET token_hash = excluded.token_hash, \
           updated_at = datetime('now')",
    )
    .bind(&auth.user_id)
    .bind(share_token_hash(&token))
    .execute(&state.pool)
    .await?;
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(ShareTokenResponse {
            share_path: format!("/commerce.html?view=wishlist&share={token}"),
            token,
        })),
    ))
}

/// DELETE /api/v1/wishlist/share — revoke sharing; the link 404s.
async fn revoke_share_token(State(state): State<AppState>, auth: AuthUser) -> Result<StatusCode> {
    check_write_churn(&auth.user_id)?;
    sqlx::query("DELETE FROM wishlist_shares WHERE user_id = ?")
        .bind(&auth.user_id)
        .execute(&state.pool)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// GET /api/v1/wishlist/shared/:token — PUBLIC (no auth), but only
/// for a token the owner minted (opt-in). Unknown/revoked/rotated
/// tokens and bare user ids all 404 identically. Items only: no
/// owner name/email/id.
async fn shared_wishlist(
    State(state): State<AppState>,
    Path(token): Path<String>,
    Query(pagination): Query<Pagination>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<Paginated<WishlistItem>>> {
    crate::models::validate_query_params(&raw_query, &["page", "per_page"])?;
    let token = token.trim();
    // Shape gate: minted tokens are 64 hex chars; anything else
    // (including a user id) is not a share link.
    if token.len() != 64 || !token.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(ApiError::NotFound("no shared wishlist at this link".into()));
    }
    let user_id: Option<String> =
        sqlx::query_scalar("SELECT user_id FROM wishlist_shares WHERE token_hash = ?")
            .bind(share_token_hash(token))
            .fetch_optional(&state.pool)
            .await?;
    let Some(user_id) = user_id else {
        return Err(ApiError::NotFound("no shared wishlist at this link".into()));
    };
    let page = fetch_wishlist_page(&state.pool, &user_id, &pagination).await?;
    Ok(Json(page))
}

/// POST /api/v1/wishlist — 201 with the product; duplicate → 409.
async fn add_to_wishlist(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<AddWishlistRequest>,
) -> Result<(StatusCode, Json<ApiResponse<WishlistItem>>)> {
    let item = add_item(&state.pool, &auth.user_id, req.product_id.trim()).await?;
    Ok((StatusCode::CREATED, Json(ApiResponse::new(item))))
}

/// DELETE /api/v1/wishlist/:product_id — 204; not present → 404.
async fn remove_from_wishlist(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(product_id): Path<String>,
) -> Result<StatusCode> {
    remove_item(&state.pool, &auth.user_id, &product_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Tests (temp SQLite via migrations — never the real nook.db)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connect_and_migrate;

    /// RAII guard for a test's temp DB dir: removed when the test ends.
    /// Council Loop 3 (BE-1): same pattern as seller.rs — every test
    /// leaked its temp DB dir (~140 MB per full run across these
    /// modules), and a full TMPDIR made tests fail with SQLITE_FULL.
    /// Unlinking open SQLite files is safe on Linux, so drop order vs.
    /// the pool is harmless.
    struct TestDir(std::path::PathBuf);

    impl Drop for TestDir {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).ok();
        }
    }

    async fn test_pool() -> (SqlitePool, TestDir) {
        let dir = std::env::temp_dir().join(format!("nook-w6-wishlist-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url)
            .await
            .expect("migrations must run");
        sqlx::query("INSERT INTO users (id, email, password_hash, name, role) VALUES ('u1','a@t','x','A','buyer')")
            .execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO stores (id, owner_user_id, name, slug, type, status) VALUES ('s1','u1','S','s','marketplace','active')")
            .execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO categories (id, name, parent_id) VALUES ('c1','C',NULL)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO products (id, store_id, category, name, price, original) VALUES ('p1','s1','c1','P1',100,100), ('p2','s1','c1','P2',200,200)")
            .execute(&pool).await.unwrap();
        (pool, TestDir(dir))
    }

    #[tokio::test]
    async fn wishlist_strict_params_l42() {
        use axum::extract::State as AxumState;
        let (pool, _dir) = test_pool().await;
        let state = AppState {
            pool: pool.clone(),
            jwt_secret: "test".into(),
        };
        let auth = AuthUser {
            user_id: "u1".into(),
            email: "a@t".into(),
            role: "buyer".into(),
        };
        for (k, v) in [("bogus", "1"), ("sort", "banana"), ("limit", "5")] {
            let err = list_wishlist(
                AxumState(state.clone()),
                auth.clone(),
                Query(Pagination::default()),
                Query(vec![(k.into(), v.into())]),
            )
            .await
            .unwrap_err();
            assert!(matches!(err, ApiError::BadRequest(_)), "{k}: {err}");
        }
        assert!(list_wishlist(
            AxumState(state),
            auth,
            Query(Pagination::default()),
            Query(vec![("page".into(), "1".into())]),
        )
        .await
        .is_ok());
    }

    #[tokio::test]
    async fn duplicate_add_is_409() {
        let (pool, _dir) = test_pool().await;
        let item = add_item(&pool, "u1", "p1").await.unwrap();
        assert_eq!(item.product_id, "p1");
        let err = add_item(&pool, "u1", "p1").await.unwrap_err();
        assert!(
            matches!(err, ApiError::Conflict(_)),
            "duplicate must be 409, got {err}"
        );
        // Unknown product -> 404.
        assert!(matches!(
            add_item(&pool, "u1", "nope").await.unwrap_err(),
            ApiError::NotFound(_)
        ));
    }

    #[tokio::test]
    async fn remove_then_remove_again_is_404() {
        let (pool, _dir) = test_pool().await;
        add_item(&pool, "u1", "p2").await.unwrap();
        remove_item(&pool, "u1", "p2").await.unwrap();
        assert!(matches!(
            remove_item(&pool, "u1", "p2").await.unwrap_err(),
            ApiError::NotFound(_)
        ));
    }

    #[tokio::test]
    async fn deleted_or_draft_product_cannot_be_saved() {
        let (pool, _dir) = test_pool().await;
        sqlx::query("UPDATE products SET deleted = 1 WHERE id = 'p1'")
            .execute(&pool)
            .await
            .unwrap();
        assert!(matches!(
            add_item(&pool, "u1", "p1").await.unwrap_err(),
            ApiError::NotFound(_)
        ));
        sqlx::query("UPDATE products SET deleted = 0, status = 'draft' WHERE id = 'p2'")
            .execute(&pool)
            .await
            .unwrap();
        assert!(matches!(
            add_item(&pool, "u1", "p2").await.unwrap_err(),
            ApiError::NotFound(_)
        ));
    }

    #[tokio::test]
    async fn shared_wishlist_requires_opt_in_token_batch_c() {
        // Batch C: no share exists until the owner mints a token;
        // a bare user id no longer resolves.
        use axum::extract::State as AxumState;
        let (pool, _dir) = test_pool().await;
        add_item(&pool, "u1", "p1").await.unwrap();
        add_item(&pool, "u1", "p2").await.unwrap();
        let state = AppState {
            pool: pool.clone(),
            jwt_secret: "test-secret".into(),
        };
        // Bare user id -> 404 (the old enumeration path).
        let err = shared_wishlist(
            AxumState(state.clone()),
            Path("u1".to_string()),
            Query(Pagination::default()),
            Query(vec![]),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        // Owner opts in: mint, then the token resolves publicly.
        let auth = AuthUser {
            user_id: "u1".into(),
            email: "a@t".into(),
            role: "buyer".into(),
        };
        let (_, minted) = mint_share_token(AxumState(state.clone()), auth.clone())
            .await
            .unwrap();
        let token = minted.data.token.clone();
        assert_eq!(token.len(), 64);
        // Only the hash is stored.
        let stored: String =
            sqlx::query_scalar("SELECT token_hash FROM wishlist_shares WHERE user_id = 'u1'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_ne!(stored, token);
        assert_eq!(stored, share_token_hash(&token));
        let page = shared_wishlist(
            AxumState(state.clone()),
            Path(token.clone()),
            Query(Pagination::default()),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(page.total, 2);
        assert_eq!(page.items.len(), 2);
        // Serialised shape: items only, no user fields.
        let v = serde_json::to_value(&page).unwrap();
        assert!(v.get("user").is_none());
        assert!(v.get("user_id").is_none());
        assert!(v.get("email").is_none());
        assert!(v.get("name").is_none());
        // Unknown token -> 404; rotate kills the old token;
        // revoke kills sharing entirely.
        let err = shared_wishlist(
            AxumState(state.clone()),
            Path("0".repeat(64)),
            Query(Pagination::default()),
            Query(vec![]),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        let (_, rotated) = mint_share_token(AxumState(state.clone()), auth.clone())
            .await
            .unwrap();
        assert_ne!(rotated.data.token, token);
        assert!(shared_wishlist(
            AxumState(state.clone()),
            Path(token),
            Query(Pagination::default()),
            Query(vec![]),
        )
        .await
        .is_err());
        revoke_share_token(AxumState(state.clone()), auth)
            .await
            .unwrap();
        assert!(shared_wishlist(
            AxumState(state),
            Path(rotated.data.token.clone()),
            Query(Pagination::default()),
            Query(vec![]),
        )
        .await
        .is_err());
    }

    #[tokio::test]
    async fn wishlist_cycle_write_churn_cap_l20() {
        // Loop 20 (E8 §4): add/remove cycles share the 120/min
        // write-churn bucket. Unique user id (global limiter).
        let (pool, _dir) = test_pool().await;
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES ('l20-wish', 'l20w@t', 'x', 'L20', 'buyer')",
        )
        .execute(&pool)
        .await
        .unwrap();
        for _ in 0..60 {
            add_item(&pool, "l20-wish", "p1").await.unwrap();
            remove_item(&pool, "l20-wish", "p1").await.unwrap();
        }
        let err = add_item(&pool, "l20-wish", "p1").await.unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        let left: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM wishlists WHERE user_id = 'l20-wish'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(left, 0);
        // Absent-row remove still 404s first (burns no quota), and
        // another user is unaffected.
        assert!(matches!(
            remove_item(&pool, "l20-wish", "p1").await.unwrap_err(),
            ApiError::NotFound(_)
        ));
        add_item(&pool, "u1", "p1").await.unwrap();
    }
}
