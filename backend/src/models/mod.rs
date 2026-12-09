//! Shared response / query types used by every route module.
//!
//! Envelope: success responses are `{"data": ...}` (single resource) or a
//! [`Paginated`] page; errors are `{"error": {"code", "message"}}`
//! (see `crate::error::ApiError`).

use serde::{Deserialize, Serialize};
use std::collections::HashSet;

use crate::error::{ApiError, Result};

pub mod order;
pub mod seller;

pub mod product;
pub mod user;

/// `?page=1&per_page=20` — page is 1-based, per_page defaults to 20, max 100.
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Pagination {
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

pub fn de_page<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<u32, D::Error> {
    deserialize_positive(d, "page")
}

pub fn de_per_page<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<u32, D::Error> {
    deserialize_positive(d, "per_page")
}

fn deserialize_positive<'de, D: serde::Deserializer<'de>>(
    d: D,
    name: &str,
) -> std::result::Result<u32, D::Error> {
    let value = u32::deserialize(d)?;
    if value == 0 {
        return Err(serde::de::Error::custom(format!("{name} must be at least 1")));
    }
    Ok(value)
}

pub fn validate_query_params(query: &[(String, String)], allowed: &[&str]) -> Result<()> {
    let mut seen = HashSet::new();
    for (key, _) in query {
        if !allowed.contains(&key.as_str()) {
            return Err(ApiError::BadRequest(format!("unknown query parameter '{key}'")));
        }
        if !seen.insert(key) {
            return Err(ApiError::BadRequest(format!("duplicate query parameter '{key}'")));
        }
    }
    Ok(())
}

impl Default for Pagination {
    fn default() -> Self {
        Self {
            page: 1,
            per_page: 20,
        }
    }
}

impl Pagination {
    /// Clamped page (min 1) and per_page (1..=100).
    pub fn normalized(&self) -> (u32, u32) {
        (self.page.max(1), self.per_page.clamp(1, 100))
    }

    pub fn offset(&self) -> u32 {
        let (page, per_page) = self.normalized();
        (page - 1).saturating_mul(per_page)
    }

    pub fn limit(&self) -> u32 {
        self.normalized().1
    }
}

/// A page of list results.
#[derive(Debug, Serialize)]
pub struct Paginated<T> {
    pub items: Vec<T>,
    pub total: u64,
    pub page: u32,
    pub per_page: u32,
    pub total_pages: u32,
    /// Whole-collection counts (L4-B P1-3): e.g. seller product
    /// Active/Draft/Low-stock/Out-of-stock counts over the entire
    /// store, not just the loaded page. `None` on endpoints that do
    /// not compute counts; omitted from the JSON when `None`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub counts: Option<ListCounts>,
}

/// Whole-collection status counts for a paginated list.
#[derive(Debug, Default, Serialize)]
pub struct ListCounts {
    pub active: u64,
    pub draft: u64,
    pub low_stock: u64,
    pub out_of_stock: u64,
}

impl<T> Paginated<T> {
    pub fn new(items: Vec<T>, total: u64, pagination: &Pagination) -> Self {
        let (page, per_page) = pagination.normalized();
        let total_pages = if total == 0 {
            0
        } else {
            total.div_ceil(per_page as u64) as u32
        };
        Self {
            items,
            total,
            page,
            per_page,
            total_pages,
            counts: None,
        }
    }

    pub fn with_counts(mut self, counts: ListCounts) -> Self {
        self.counts = Some(counts);
        self
    }
}

/// Single-resource success envelope: `{"data": ...}`.
#[derive(Debug, Serialize)]
pub struct ApiResponse<T> {
    pub data: T,
}

impl<T> ApiResponse<T> {
    pub fn new(data: T) -> Self {
        Self { data }
    }
}
