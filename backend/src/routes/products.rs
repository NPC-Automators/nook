//! Product browsing + reviews (W3).
//!
//! Mount at `/api/v1` (see [`router`]). Read-only browsing is public;
//! review writes require [`AuthUser`].
//!
//! Frontend semantics mirrored from `public/market-assets/`:
//! departments are `categories` rows with `parent_id IS NULL`,
//! subcategories are their children, and a product's `sub` stores the
//! subcategory NAME (e.g. "Sneakers"), not its id. Default sort
//! (`best_match`) is `sold DESC`, matching the frontend's "featured"/"best".

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;
use sqlx::sqlite::SqliteQueryResult;
use sqlx::{QueryBuilder, Row, Sqlite};
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{ApiError, Result};
use crate::models::product::{
    Department, ProductCoupon, ProductDetail, ProductImage, ProductRow, ProductSummary,
    ProductVariant, Review, ReviewHistogram, ReviewSummary, StoreDetail, StoreRef, StoreSummary,
    Subcategory, Suggestion, PRODUCT_COLUMNS,
};
use crate::models::{ApiResponse, Paginated, Pagination};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/products", get(list_products))
        .route("/products/:id", get(get_product))
        .route("/products/:id/related", get(related_products))
        .route(
            "/products/:id/reviews",
            get(list_reviews).post(create_review),
        )
        .route("/reviews/:id", patch(update_review))
        .route("/reviews/:id/helpful", post(mark_helpful))
        .route("/departments", get(list_departments))
        .route("/departments/:id", get(get_department))
        .route("/search/suggestions", get(search_suggestions))
        .route("/stores", get(list_stores))
        .route("/stores/:id", get(get_store))
        .route("/stores/:id/products", get(list_store_products))
}

// ---------------------------------------------------------------------------
// Product list
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ProductListQuery {
    pub q: Option<String>,
    pub category: Option<String>,
    pub sub: Option<String>,
    pub brand: Option<String>,
    pub store: Option<String>,
    pub min_price: Option<i64>,
    pub max_price: Option<i64>,
    pub min_rating: Option<f64>,
    /// Accepts "true"/"1"/"yes" (case-insensitive).
    pub choice: Option<String>,
    pub free_shipping: Option<String>,
    pub in_stock: Option<String>,
    /// best_match (default) | price_asc | price_desc | rating | newest | orders.
    /// Frontend aliases accepted: featured→best_match, low→price_asc,
    /// high→price_desc, best→orders, new→newest.
    pub sort: Option<String>,
    /// Pagination (kept flat here, NOT `#[serde(flatten)]` — flattened
    /// structs fail to parse `?page=2&per_page=20` under serde_urlencoded).
    #[serde(default = "default_page")]
    pub page: u32,
    #[serde(default = "default_per_page")]
    pub per_page: u32,
}

fn default_page() -> u32 {
    1
}

fn default_per_page() -> u32 {
    20
}

impl ProductListQuery {
    fn pagination(&self) -> Pagination {
        Pagination {
            page: self.page,
            per_page: self.per_page,
        }
    }
}

#[derive(Debug, Clone, Default)]
struct ListFilters {
    q: Option<String>,
    category: Option<String>,
    sub_name: Option<String>,
    brand: Option<String>,
    store_id: Option<String>,
    min_price: Option<i64>,
    max_price: Option<i64>,
    min_rating: Option<f64>,
    choice: bool,
    free_shipping: bool,
    in_stock: bool,
    sort: String,
}

fn parse_bool(v: &Option<String>) -> bool {
    matches!(
        v.as_deref().map(str::to_ascii_lowercase).as_deref(),
        Some("true") | Some("1") | Some("yes")
    )
}

/// Escape `%`, `_` and `\` so a user query cannot widen a LIKE pattern.
fn escape_like(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if matches!(c, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

fn sort_sql(sort: &str) -> &'static str {
    match sort {
        "price_asc" | "low" => "p.price ASC, p.sold DESC",
        "price_desc" | "high" => "p.price DESC, p.sold DESC",
        "rating" => "p.rating DESC, p.sold DESC",
        "newest" | "new" => "p.created_at DESC, p.id ASC",
        "orders" | "best" => "p.sold DESC, p.rating DESC",
        _ => "p.sold DESC, p.rating DESC", // best_match / featured / default
    }
}

fn apply_filters<'a>(
    mut qb: QueryBuilder<'a, Sqlite>,
    f: &'a ListFilters,
) -> QueryBuilder<'a, Sqlite> {
    if let Some(q) = &f.q {
        let pat = format!("%{}%", escape_like(q));
        qb.push(" AND (p.name LIKE ");
        qb.push_bind(pat.clone());
        qb.push(" ESCAPE '\\' OR p.brand LIKE ");
        qb.push_bind(pat.clone());
        qb.push(" ESCAPE '\\' OR p.description LIKE ");
        qb.push_bind(pat);
        qb.push(" ESCAPE '\\')");
    }
    if let Some(c) = &f.category {
        qb.push(" AND p.category = ");
        qb.push_bind(c.clone());
    }
    if let Some(s) = &f.sub_name {
        qb.push(" AND LOWER(p.sub) = LOWER(");
        qb.push_bind(s.clone());
        qb.push(")");
    }
    if let Some(b) = &f.brand {
        qb.push(" AND LOWER(p.brand) = LOWER(");
        qb.push_bind(b.clone());
        qb.push(")");
    }
    if let Some(s) = &f.store_id {
        qb.push(" AND p.store_id = ");
        qb.push_bind(s.clone());
    }
    if let Some(v) = f.min_price {
        qb.push(" AND p.price >= ");
        qb.push_bind(v);
    }
    if let Some(v) = f.max_price {
        qb.push(" AND p.price <= ");
        qb.push_bind(v);
    }
    if let Some(v) = f.min_rating {
        qb.push(" AND p.rating >= ");
        qb.push_bind(v);
    }
    if f.choice {
        qb.push(" AND p.choice = 1");
    }
    if f.free_shipping {
        qb.push(" AND p.free_shipping = 1");
    }
    if f.in_stock {
        qb.push(" AND p.stock > 0");
    }
    qb
}

async fn resolve_filters(pool: &sqlx::SqlitePool, q: &ProductListQuery) -> Result<ListFilters> {
    // `sub` may be a subcategory id ("footwear-sneakers") or its name
    // ("Sneakers"); products store the name, so resolve ids to names.
    let sub_name = match &q.sub {
        Some(s) => {
            let name: Option<String> = sqlx::query_scalar(
                "SELECT name FROM categories WHERE id = ? OR LOWER(name) = LOWER(?)",
            )
            .bind(s)
            .bind(s)
            .fetch_optional(pool)
            .await?;
            Some(name.unwrap_or_else(|| s.clone()))
        }
        None => None,
    };
    // `store` may be a store id or slug.
    let store_id = match &q.store {
        Some(s) => {
            let id: Option<String> =
                sqlx::query_scalar("SELECT id FROM stores WHERE id = ? OR slug = ?")
                    .bind(s)
                    .bind(s)
                    .fetch_optional(pool)
                    .await?;
            // Unknown store id/slug: keep the raw value so the list is
            // simply empty (no 404 on a list endpoint).
            Some(id.unwrap_or_else(|| s.clone()))
        }
        None => None,
    };
    Ok(ListFilters {
        q: q.q
            .as_ref()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        category: q.category.clone(),
        sub_name,
        brand: q.brand.clone(),
        store_id,
        min_price: q.min_price,
        max_price: q.max_price,
        min_rating: q.min_rating,
        choice: parse_bool(&q.choice),
        free_shipping: parse_bool(&q.free_shipping),
        in_stock: parse_bool(&q.in_stock),
        sort: q.sort.clone().unwrap_or_else(|| "best_match".to_string()),
    })
}

async fn list_products_page(
    pool: &sqlx::SqlitePool,
    filters: &ListFilters,
    pagination: &Pagination,
) -> Result<Paginated<ProductSummary>> {
    let total: i64 = apply_filters(
        QueryBuilder::new(
            "SELECT COUNT(*) FROM products p JOIN stores s ON s.id = p.store_id WHERE 1 = 1",
        ),
        filters,
    )
    .build_query_scalar()
    .fetch_one(pool)
    .await?;
    let (page, per_page) = pagination.normalized();
    let mut qb = apply_filters(
        QueryBuilder::new(format!(
            "SELECT {PRODUCT_COLUMNS} FROM products p JOIN stores s ON s.id = p.store_id WHERE 1 = 1"
        )),
        filters,
    );
    qb.push(format!(" ORDER BY {} LIMIT ", sort_sql(&filters.sort)));
    qb.push_bind(per_page as i64);
    qb.push(" OFFSET ");
    qb.push_bind(((page - 1) * per_page) as i64);
    let rows: Vec<ProductRow> = qb.build_query_as().fetch_all(pool).await?;
    Ok(Paginated::new(
        rows.into_iter().map(ProductSummary::from).collect(),
        total.max(0) as u64,
        pagination,
    ))
}

async fn list_products(
    State(state): State<AppState>,
    Query(query): Query<ProductListQuery>,
) -> Result<Json<Paginated<ProductSummary>>> {
    let filters = resolve_filters(&state.pool, &query).await?;
    Ok(Json(
        list_products_page(&state.pool, &filters, &query.pagination()).await?,
    ))
}

// ---------------------------------------------------------------------------
// Product detail / related
// ---------------------------------------------------------------------------

async fn product_row_or_404(pool: &sqlx::SqlitePool, id: &str) -> Result<ProductRow> {
    sqlx::query_as::<_, ProductRow>(&format!(
        "SELECT {PRODUCT_COLUMNS} FROM products p JOIN stores s ON s.id = p.store_id WHERE p.id = ?"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound(format!("product {id} not found")))
}

async fn review_summary(pool: &sqlx::SqlitePool, product_id: &str) -> Result<ReviewSummary> {
    let rows = sqlx::query(
        "SELECT rating, COUNT(*) AS n FROM reviews WHERE product_id = ? GROUP BY rating",
    )
    .bind(product_id)
    .fetch_all(pool)
    .await?;
    let mut total = 0i64;
    let mut weighted = 0i64;
    let mut hist = ReviewHistogram::default();
    for row in rows {
        let rating: i64 = row.try_get("rating")?;
        let n: i64 = row.try_get("n")?;
        total += n;
        weighted += rating * n;
        match rating {
            1 => hist.one = n,
            2 => hist.two = n,
            3 => hist.three = n,
            4 => hist.four = n,
            5 => hist.five = n,
            _ => {}
        }
    }
    Ok(ReviewSummary {
        avg_rating: if total > 0 {
            weighted as f64 / total as f64
        } else {
            0.0
        },
        total,
        histogram: hist,
    })
}

async fn get_product(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<ProductDetail>>> {
    let row = product_row_or_404(&state.pool, &id).await?;
    let summary = ProductSummary::from(row);
    let variants: Vec<ProductVariant> = sqlx::query_as(
        "SELECT id, name, price_delta, stock FROM product_variants \
         WHERE product_id = ? ORDER BY name",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let attributes = sqlx::query_as::<_, crate::models::product::ProductAttribute>(
        "SELECT key, value FROM product_attributes WHERE product_id = ? ORDER BY key",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let images: Vec<ProductImage> = sqlx::query_as(
        "SELECT id, url, position FROM product_images WHERE product_id = ? ORDER BY position, id",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let store_row =
        sqlx::query("SELECT id, name, slug, rating, followers FROM stores WHERE id = ?")
            .bind(&summary.store_id)
            .fetch_one(&state.pool)
            .await?;
    let store = StoreRef {
        id: store_row.try_get("id")?,
        name: store_row.try_get("name")?,
        slug: store_row.try_get("slug")?,
        rating: store_row.try_get("rating")?,
        followers: store_row.try_get("followers")?,
    };
    // Coupons applicable to this product: its own product-scope coupons,
    // its store's store-scope coupons, and sitewide ones (active, unexpired).
    let coupons: Vec<ProductCoupon> = sqlx::query_as(
        "SELECT id, code, kind, percent, off, min_spend, scope, max_discount, expires_at \
         FROM product_coupons WHERE active = 1 \
         AND (expires_at IS NULL OR expires_at > datetime('now')) \
         AND ((scope = 'product' AND product_id = ?) \
           OR (scope = 'store' AND store_id = ?) \
           OR scope = 'sitewide') ORDER BY code",
    )
    .bind(&id)
    .bind(&summary.store_id)
    .fetch_all(&state.pool)
    .await?;
    let summary_review = review_summary(&state.pool, &id).await?;
    Ok(Json(ApiResponse::new(ProductDetail {
        product: summary,
        variants,
        attributes,
        images,
        coupons,
        store,
        review_summary: summary_review,
    })))
}

async fn related_products(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Vec<ProductSummary>>>> {
    let row = product_row_or_404(&state.pool, &id).await?;
    let rows: Vec<ProductRow> = sqlx::query_as(&format!(
        "SELECT {PRODUCT_COLUMNS} FROM products p JOIN stores s ON s.id = p.store_id \
         WHERE p.category = ? AND (? IS NULL OR p.sub = ?) AND p.id != ? \
         ORDER BY p.sold DESC LIMIT 12"
    ))
    .bind(&row.category)
    .bind(&row.sub)
    .bind(&row.sub)
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(
        rows.into_iter().map(ProductSummary::from).collect(),
    )))
}

// ---------------------------------------------------------------------------
// Departments
// ---------------------------------------------------------------------------

async fn department_with_subs(pool: &sqlx::SqlitePool, dept_id: &str) -> Result<Department> {
    let dept = sqlx::query("SELECT id, name FROM categories WHERE id = ? AND parent_id IS NULL")
        .bind(dept_id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| ApiError::NotFound(format!("department {dept_id} not found")))?;
    let subs: Vec<Subcategory> = sqlx::query_as(
        "SELECT c.id, c.name, COUNT(p.id) AS product_count FROM categories c \
         LEFT JOIN products p ON p.category = c.parent_id AND p.sub = c.name \
         WHERE c.parent_id = ? GROUP BY c.id, c.name ORDER BY c.name",
    )
    .bind(dept_id)
    .fetch_all(pool)
    .await?;
    Ok(Department {
        id: dept.try_get("id")?,
        name: dept.try_get("name")?,
        subcategories: subs,
    })
}

async fn list_departments(
    State(state): State<AppState>,
) -> Result<Json<ApiResponse<Vec<Department>>>> {
    let ids: Vec<String> =
        sqlx::query_scalar("SELECT id FROM categories WHERE parent_id IS NULL ORDER BY name")
            .fetch_all(&state.pool)
            .await?;
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        out.push(department_with_subs(&state.pool, &id).await?);
    }
    Ok(Json(ApiResponse::new(out)))
}

async fn get_department(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Department>>> {
    Ok(Json(ApiResponse::new(
        department_with_subs(&state.pool, &id).await?,
    )))
}

// ---------------------------------------------------------------------------
// Search suggestions
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct SuggestionsQuery {
    pub q: String,
}

async fn search_suggestions(
    State(state): State<AppState>,
    Query(query): Query<SuggestionsQuery>,
) -> Result<Json<ApiResponse<Vec<Suggestion>>>> {
    let q = query.q.trim();
    if q.chars().count() < 2 {
        return Err(ApiError::BadRequest(
            "q must be at least 2 characters".into(),
        ));
    }
    let pat = format!("%{}%", escape_like(q));
    let mut out: Vec<Suggestion> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    let mut push = |kind: &str, text: String| {
        let key = text.to_ascii_lowercase();
        if !seen.contains(&key) {
            seen.push(key);
            out.push(Suggestion {
                kind: kind.to_string(),
                text,
            });
        }
    };
    let products: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM products WHERE name LIKE ? ESCAPE '\\' ORDER BY sold DESC LIMIT 5",
    )
    .bind(&pat)
    .fetch_all(&state.pool)
    .await?;
    for p in products {
        push("product", p);
    }
    let brands: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT brand FROM products WHERE brand IS NOT NULL \
         AND brand LIKE ? ESCAPE '\\' ORDER BY brand LIMIT 5",
    )
    .bind(&pat)
    .fetch_all(&state.pool)
    .await?;
    for b in brands {
        push("brand", b);
    }
    let subs: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM categories WHERE parent_id IS NOT NULL \
         AND name LIKE ? ESCAPE '\\' ORDER BY name LIMIT 5",
    )
    .bind(&pat)
    .fetch_all(&state.pool)
    .await?;
    for s in subs {
        push("subcategory", s);
    }
    out.truncate(10);
    Ok(Json(ApiResponse::new(out)))
}

// ---------------------------------------------------------------------------
// Stores
// ---------------------------------------------------------------------------

async fn store_row_or_404(pool: &sqlx::SqlitePool, id: &str) -> Result<sqlx::sqlite::SqliteRow> {
    sqlx::query("SELECT id, name, slug, description, rating, followers FROM stores WHERE id = ? OR slug = ?")
        .bind(id)
        .bind(id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| ApiError::NotFound(format!("store {id} not found")))
}

async fn list_stores(
    State(state): State<AppState>,
    Query(pagination): Query<Pagination>,
) -> Result<Json<Paginated<StoreSummary>>> {
    let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM stores")
        .fetch_one(&state.pool)
        .await?;
    let (page, per_page) = pagination.normalized();
    let items: Vec<StoreSummary> = sqlx::query_as(
        "SELECT s.id, s.name, s.slug, s.rating, s.followers, COUNT(p.id) AS product_count \
         FROM stores s LEFT JOIN products p ON p.store_id = s.id \
         GROUP BY s.id ORDER BY s.name LIMIT ? OFFSET ?",
    )
    .bind(per_page as i64)
    .bind(((page - 1) * per_page) as i64)
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(Paginated::new(
        items,
        total.max(0) as u64,
        &pagination,
    )))
}

async fn get_store(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(pagination): Query<Pagination>,
) -> Result<Json<ApiResponse<StoreDetail>>> {
    let row = store_row_or_404(&state.pool, &id).await?;
    let store_id: String = row.try_get("id")?;
    let filters = ListFilters {
        store_id: Some(store_id.clone()),
        ..ListFilters::default()
    };
    let products = list_products_page(&state.pool, &filters, &pagination).await?;
    Ok(Json(ApiResponse::new(StoreDetail {
        id: store_id,
        name: row.try_get("name")?,
        slug: row.try_get("slug")?,
        description: row.try_get("description")?,
        rating: row.try_get("rating")?,
        followers: row.try_get("followers")?,
        products,
    })))
}

async fn list_store_products(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<ProductListQuery>,
) -> Result<Json<Paginated<ProductSummary>>> {
    let row = store_row_or_404(&state.pool, &id).await?;
    let store_id: String = row.try_get("id")?;
    let mut filters = resolve_filters(&state.pool, &query).await?;
    filters.store_id = Some(store_id);
    Ok(Json(
        list_products_page(&state.pool, &filters, &query.pagination()).await?,
    ))
}

// ---------------------------------------------------------------------------
// Reviews
// ---------------------------------------------------------------------------

async fn review_row_or_404(pool: &sqlx::SqlitePool, id: &str) -> Result<Review> {
    sqlx::query_as::<_, Review>(
        "SELECT r.id, r.product_id, r.user_id, \
         COALESCE(r.reviewer_name, u.name, 'Anonymous') AS reviewer_name, \
         r.rating, r.title, r.body, r.helpful, r.created_at \
         FROM reviews r LEFT JOIN users u ON u.id = r.user_id WHERE r.id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound(format!("review {id} not found")))
}

/// Recompute a product's cached `rating` / `reviews_count` from the
/// `reviews` table (mean + count over all reviews, seeded + real).
async fn recompute_product_rating(pool: &sqlx::SqlitePool, product_id: &str) -> Result<()> {
    sqlx::query(
        "UPDATE products SET rating = COALESCE((SELECT AVG(rating) FROM reviews WHERE product_id = ?), 0), \
         reviews_count = (SELECT COUNT(*) FROM reviews WHERE product_id = ?) WHERE id = ?",
    )
    .bind(product_id)
    .bind(product_id)
    .bind(product_id)
    .execute(pool)
    .await?;
    Ok(())
}

async fn list_reviews(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(pagination): Query<Pagination>,
) -> Result<Json<Paginated<Review>>> {
    product_row_or_404(&state.pool, &id).await?;
    let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM reviews WHERE product_id = ?")
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    let (page, per_page) = pagination.normalized();
    let items: Vec<Review> = sqlx::query_as(
        "SELECT r.id, r.product_id, r.user_id, \
         COALESCE(r.reviewer_name, u.name, 'Anonymous') AS reviewer_name, \
         r.rating, r.title, r.body, r.helpful, r.created_at \
         FROM reviews r LEFT JOIN users u ON u.id = r.user_id \
         WHERE r.product_id = ? ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?",
    )
    .bind(&id)
    .bind(per_page as i64)
    .bind(((page - 1) * per_page) as i64)
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(Paginated::new(
        items,
        total.max(0) as u64,
        &pagination,
    )))
}

#[derive(Debug, Deserialize)]
pub struct CreateReview {
    pub rating: i64,
    pub title: Option<String>,
    pub body: String,
}

async fn create_review(
    State(state): State<AppState>,
    Path(product_id): Path<String>,
    auth: AuthUser,
    Json(body): Json<CreateReview>,
) -> Result<(StatusCode, Json<ApiResponse<Review>>)> {
    if !(1..=5).contains(&body.rating) {
        return Err(ApiError::BadRequest(
            "rating must be between 1 and 5".into(),
        ));
    }
    if body.body.trim().is_empty() {
        return Err(ApiError::BadRequest("body must not be empty".into()));
    }
    product_row_or_404(&state.pool, &product_id).await?;
    let existing: Option<String> =
        sqlx::query_scalar("SELECT id FROM reviews WHERE product_id = ? AND user_id = ?")
            .bind(&product_id)
            .bind(&auth.user_id)
            .fetch_optional(&state.pool)
            .await?;
    if let Some(existing_id) = existing {
        return Err(ApiError::Conflict(format!(
            "you already reviewed this product (review {existing_id}); \
             PATCH /api/v1/reviews/{existing_id} to update it instead"
        )));
    }
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO reviews (id, product_id, user_id, reviewer_name, rating, title, body) \
         VALUES (?, ?, ?, NULL, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&product_id)
    .bind(&auth.user_id)
    .bind(body.rating)
    .bind(body.title.as_deref())
    .bind(body.body.trim())
    .execute(&state.pool)
    .await?;
    recompute_product_rating(&state.pool, &product_id).await?;
    let review = review_row_or_404(&state.pool, &id).await?;
    Ok((StatusCode::CREATED, Json(ApiResponse::new(review))))
}

#[derive(Debug, Deserialize)]
pub struct UpdateReview {
    pub rating: Option<i64>,
    pub title: Option<String>,
    pub body: Option<String>,
}

async fn update_review(
    State(state): State<AppState>,
    Path(id): Path<String>,
    auth: AuthUser,
    Json(body): Json<UpdateReview>,
) -> Result<Json<ApiResponse<Review>>> {
    if let Some(r) = body.rating {
        if !(1..=5).contains(&r) {
            return Err(ApiError::BadRequest(
                "rating must be between 1 and 5".into(),
            ));
        }
    }
    if let Some(b) = &body.body {
        if b.trim().is_empty() {
            return Err(ApiError::BadRequest("body must not be empty".into()));
        }
    }
    if body.rating.is_none() && body.title.is_none() && body.body.is_none() {
        return Err(ApiError::BadRequest(
            "nothing to update: provide rating, title or body".into(),
        ));
    }
    let review = review_row_or_404(&state.pool, &id).await?;
    // Seeded reviews have NULL user_id and belong to nobody.
    match &review.user_id {
        Some(owner) if owner == &auth.user_id => {}
        _ => {
            return Err(ApiError::Forbidden(
                "you can only edit your own review".into(),
            ))
        }
    }
    sqlx::query(
        "UPDATE reviews SET rating = COALESCE(?, rating), title = COALESCE(?, title), \
         body = COALESCE(?, body) WHERE id = ?",
    )
    .bind(body.rating)
    .bind(body.title.as_deref())
    .bind(body.body.as_deref().map(str::trim))
    .bind(&id)
    .execute(&state.pool)
    .await?;
    recompute_product_rating(&state.pool, &review.product_id).await?;
    Ok(Json(ApiResponse::new(
        review_row_or_404(&state.pool, &id).await?,
    )))
}

#[derive(Debug, serde::Serialize)]
pub struct HelpfulResponse {
    pub id: String,
    pub helpful: i64,
}

async fn mark_helpful(
    State(state): State<AppState>,
    Path(id): Path<String>,
    _auth: AuthUser,
) -> Result<Json<ApiResponse<HelpfulResponse>>> {
    // NOTE: no per-user helpful tracking table exists, so the same user
    // can increment a review's helpful count more than once. A
    // `review_helpful(user_id, review_id)` table would fix this.
    let res: SqliteQueryResult =
        sqlx::query("UPDATE reviews SET helpful = helpful + 1 WHERE id = ?")
            .bind(&id)
            .execute(&state.pool)
            .await?;
    if res.rows_affected() == 0 {
        return Err(ApiError::NotFound(format!("review {id} not found")));
    }
    let helpful: i64 = sqlx::query_scalar("SELECT helpful FROM reviews WHERE id = ?")
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(HelpfulResponse { id, helpful })))
}

// ---------------------------------------------------------------------------
// Tests — temp SQLite file + migrations, never the real nook.db.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connect_and_migrate;

    async fn test_pool() -> (sqlx::SqlitePool, std::path::PathBuf) {
        // NOTE: temp DBs live under target/, NOT /tmp — /tmp is a 512M
        // tmpfs on this VM and another worker's scratch fills it.
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("w3-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url).await.expect("migrations");
        (pool, dir)
    }

    async fn fixture(pool: &sqlx::SqlitePool) {
        sqlx::query("INSERT INTO users (id, email, password_hash, name, role) VALUES ('u-buyer', 'b@t.test', 'x', 'Buyer One', 'buyer')")
            .execute(pool).await.unwrap();
        sqlx::query("INSERT INTO users (id, email, password_hash, name, role) VALUES ('u-other', 'o@t.test', 'x', 'Other One', 'buyer')")
            .execute(pool).await.unwrap();
        sqlx::query("INSERT INTO stores (id, name, slug, status, rating, followers) VALUES ('urban', 'Urban Thread Co.', 'urban', 'active', 4.5, 10)")
            .execute(pool).await.unwrap();
        sqlx::query("INSERT INTO categories (id, name, parent_id) VALUES ('footwear', 'Shoes & Footwear', NULL), ('men', 'Men Fashion', NULL)")
            .execute(pool).await.unwrap();
        sqlx::query("INSERT INTO categories (id, name, parent_id) VALUES ('footwear-sneakers', 'Sneakers', 'footwear'), ('footwear-boots', 'Boots', 'footwear'), ('men-tees', 'T-shirts & Polos', 'men'), ('home', 'Home & Kitchen', NULL), ('home-tableware', 'Tableware', 'home')")
            .execute(pool).await.unwrap();
        // 3 products: 2 Puma (one bundled), 1 other brand.
        for (id, name, cat, sub, price, sold, brand, bundle_qty, bundle_unit) in [
            (
                "f9204",
                "Puma Future Cat sneakers",
                "footwear",
                "Sneakers",
                3594i64,
                1240i64,
                "Puma",
                None,
                None,
            ),
            (
                "f53759",
                "Puma grey crew-neck tee",
                "men",
                "T-shirts & Polos",
                1253,
                300,
                "Puma",
                None,
                None,
            ),
            (
                "x1",
                "Tea coaster and pot mat set",
                "home",
                "Tableware",
                999,
                50,
                "PaperLine",
                Some(2i64),
                Some(499i64),
            ),
        ] {
            sqlx::query("INSERT INTO products (id, store_id, category, sub, name, description, price, original, discount, rating, reviews_count, sold, stock, brand, choice, free_shipping, bundle_qty, bundle_unit, image_path, created_at) VALUES (?, 'urban', ?, ?, ?, 'd', ?, ?, 0, 4.0, 0, ?, 10, ?, 0, 0, ?, ?, '/img.webp', '2026-01-01')")
                .bind(id).bind(cat).bind(sub).bind(name).bind(price).bind(price).bind(sold).bind(brand).bind(bundle_qty).bind(bundle_unit)
                .execute(pool).await.unwrap();
        }
        // 'home' department was inserted above, before the products.
        sqlx::query("INSERT INTO reviews (id, product_id, user_id, reviewer_name, rating, title, body, created_at) VALUES ('r-seed', 'f9204', NULL, 'Tanvir Hasan', 5, 'Great', 'Loved it', '2026-09-18')")
            .execute(pool).await.unwrap();
    }

    fn state(pool: sqlx::SqlitePool) -> AppState {
        AppState {
            pool,
            jwt_secret: "test-secret".into(),
        }
    }

    fn buyer() -> AuthUser {
        AuthUser {
            user_id: "u-buyer".into(),
            email: "b@t.test".into(),
            role: "buyer".into(),
        }
    }

    fn list_q() -> ProductListQuery {
        ProductListQuery {
            page: 1,
            per_page: 20,
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn list_filters_and_pagination_math() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);

        // Brand filter (case-insensitive) + pagination math.
        let mut q = list_q();
        q.brand = Some("puma".into());
        q.page = 1;
        q.per_page = 1;
        let page = list_products(State(st.clone()), Query(q)).await.unwrap().0;
        assert_eq!(page.total, 2);
        assert_eq!(page.total_pages, 2);
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].brand.as_deref(), Some("Puma"));

        // Price range + sort price_asc.
        let mut q = list_q();
        q.min_price = Some(1000);
        q.max_price = Some(2000);
        q.sort = Some("price_asc".into());
        let page = list_products(State(st.clone()), Query(q)).await.unwrap().0;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "f53759");

        // Sub filter by name and by subcategory id both resolve.
        for sub in ["Sneakers", "footwear-sneakers"] {
            let mut q = list_q();
            q.sub = Some(sub.into());
            let page = list_products(State(st.clone()), Query(q)).await.unwrap().0;
            assert_eq!(page.total, 1, "sub={sub}");
            assert_eq!(page.items[0].id, "f9204");
        }

        // Bundle-aware effective price: bundle_unit wins over price.
        let mut q = list_q();
        q.q = Some("coaster".into());
        let page = list_products(State(st.clone()), Query(q)).await.unwrap().0;
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].price, 999);
        assert_eq!(page.items[0].effective_price, 499);
        assert_eq!(page.items[0].bundle.as_ref().unwrap().qty, 2);

        // Unknown category yields an empty page, not an error.
        let mut q = list_q();
        q.category = Some("nope".into());
        let page = list_products(State(st.clone()), Query(q)).await.unwrap().0;
        assert_eq!(page.total, 0);
        assert_eq!(page.total_pages, 0);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn detail_404_and_related() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        let err = get_product(State(st.clone()), Path("missing".into()))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        // Related: same sub sibling only (the tee is another category).
        let rel = related_products(State(st.clone()), Path("f9204".into()))
            .await
            .unwrap()
            .0
            .data;
        assert!(rel.is_empty(), "no other Sneakers product in fixture");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn suggestions_find_seeded_puma() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        let out = search_suggestions(
            State(st.clone()),
            Query(SuggestionsQuery { q: "puma".into() }),
        )
        .await
        .unwrap()
        .0
        .data;
        assert!(
            out.iter()
                .any(|s| s.kind == "product" && s.text.contains("Puma")),
            "expected a Puma product suggestion, got {out:?}"
        );
        assert!(
            out.iter().any(|s| s.kind == "brand" && s.text == "Puma"),
            "expected a Puma brand suggestion, got {out:?}"
        );
        assert!(out.len() <= 10);
        // Too-short query is a 400.
        let err = search_suggestions(State(st), Query(SuggestionsQuery { q: "p".into() }))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn departments_include_zero_count_subs() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        let depts = list_departments(State(st.clone())).await.unwrap().0.data;
        let fw = depts
            .iter()
            .find(|d| d.id == "footwear")
            .expect("footwear dept");
        let sneakers = fw
            .subcategories
            .iter()
            .find(|s| s.name == "Sneakers")
            .unwrap();
        assert_eq!(sneakers.product_count, 1);
        let boots = fw.subcategories.iter().find(|s| s.name == "Boots").unwrap();
        assert_eq!(
            boots.product_count, 0,
            "zero-count subs are returned, not hidden"
        );
        let err = get_department(State(st), Path("nope".into()))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn review_create_duplicate_409_and_patch() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        let created = create_review(
            State(st.clone()),
            Path("f9204".into()),
            buyer(),
            Json(CreateReview {
                rating: 4,
                title: Some("Good".into()),
                body: "Solid shoes".into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(created.0, StatusCode::CREATED);
        let review = created.1 .0.data;
        assert_eq!(review.reviewer_name, "Buyer One");
        // Product rating recomputed: seeded 5 + new 4 = 4.5, count 2.
        let detail = get_product(State(st.clone()), Path("f9204".into()))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(detail.review_summary.total, 2);
        assert!((detail.review_summary.avg_rating - 4.5).abs() < 1e-9);
        assert_eq!(detail.review_summary.histogram.five, 1);
        assert_eq!(detail.review_summary.histogram.four, 1);
        // Second POST by same user -> 409 suggesting PATCH.
        let err = create_review(
            State(st.clone()),
            Path("f9204".into()),
            buyer(),
            Json(CreateReview {
                rating: 5,
                title: None,
                body: "Again".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
        assert!(err.to_string().contains("PATCH"));
        // PATCH by owner works; PATCH by another user is 403.
        let updated = update_review(
            State(st.clone()),
            Path(review.id.clone()),
            buyer(),
            Json(UpdateReview {
                rating: Some(5),
                title: None,
                body: None,
            }),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(updated.rating, 5);
        let other = AuthUser {
            user_id: "u-other".into(),
            email: "o@t.test".into(),
            role: "buyer".into(),
        };
        let err = update_review(
            State(st.clone()),
            Path(review.id.clone()),
            other,
            Json(UpdateReview {
                rating: Some(1),
                title: None,
                body: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)));
        // Helpful increments.
        let h = mark_helpful(State(st.clone()), Path(review.id.clone()), buyer())
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(h.helpful, 1);
        // Invalid rating is a 400.
        let err = create_review(
            State(st.clone()),
            Path("f53759".into()),
            buyer(),
            Json(CreateReview {
                rating: 6,
                title: None,
                body: "x".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        std::fs::remove_dir_all(&dir).ok();
    }
}
