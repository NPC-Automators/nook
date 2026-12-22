//! Nook Market backend library — shared by the server binary and the
//! `seed` binary. Route handlers (later workers) build on these modules.

pub mod admin_otp;
pub mod auth;
pub mod chat_detect;
pub mod config;
pub mod db;
pub mod error;
pub mod etag;
pub mod models;
pub mod notif_templates;
pub mod pricing;
pub mod product_ext;
pub mod ratelimit;
pub mod routes;
pub mod seed;
pub mod settings;
pub mod state;
pub mod upload_gate;
pub mod uploads;
