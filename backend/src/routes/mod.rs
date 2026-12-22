//! Route modules, one per resource area. Each exposes
//! `pub fn router() -> axum::Router<crate::state::AppState>` and is mounted
//! under `/api/v1/...` in `main.rs`.

pub mod account;
pub mod admin;
pub mod ads;
pub mod affiliate;
pub mod affiliate_plus;
pub mod affiliate_studio;
pub mod auth;
pub mod cart;
pub mod chat;
pub mod coins;
pub mod contact;
pub mod coupons;
pub mod deliveries;
pub mod disputes;
pub mod gapfix;
pub mod notifications;
pub mod orders;
pub mod products;
pub mod seller;
pub mod slice_b4;
pub mod wishlist;
