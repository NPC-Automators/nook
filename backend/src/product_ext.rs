//! Product-upload gap-fix helpers (migration 058, 2026-12-20):
//! dynamic category attributes, slug generation, QC setting,
//! shipping-template fee math and a proper CSV parser/writer.
//! Shared by seller/admin/products/orders routes so every surface
//! applies the same rules. See
//! `your_files/nook-vs-marketplaces-product-upload-gap-report.md`.

use serde::{Deserialize, Serialize};
use sqlx::{Row, SqlitePool};
use std::collections::HashMap;

use crate::error::{ApiError, Result};

// ---------------------------------------------------------------------------
// Types exchanged with the frontend (contract, 2026-12-20)
// ---------------------------------------------------------------------------

/// One seller-supplied attribute value: `{attribute_id, value}` or
/// `{code, value}` (code resolves within the product's category).
/// `value` may be text, a number, a boolean, or a list (multiselect).
#[derive(Debug, Clone, Deserialize)]
pub struct AttributeValueInput {
    #[serde(default)]
    pub attribute_id: Option<String>,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default, alias = "value_text")]
    pub value: Option<serde_json::Value>,
}

/// One stored attribute value with its labels, as served on product
/// detail/list and seller product payloads.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AttributeValueView {
    pub attribute_id: String,
    pub code: String,
    pub label_en: String,
    pub label_bn: Option<String>,
    pub input_type: String,
    pub unit: Option<String>,
    pub value: String,
    /// Alias of `value` (the stored column name).
    pub value_text: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AttributeOptionView {
    pub id: String,
    pub value_en: String,
    pub value_bn: Option<String>,
    pub sort_order: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct CategoryAttributeView {
    pub id: String,
    pub category_id: String,
    pub code: String,
    pub label_en: String,
    pub label_bn: Option<String>,
    pub input_type: String,
    pub required: bool,
    pub filterable: bool,
    pub searchable: bool,
    pub unit: Option<String>,
    pub sort_order: i64,
    pub options: Vec<AttributeOptionView>,
}

/// A category attribute definition row (no options loaded).
#[derive(Debug, Clone)]
pub struct AttrDef {
    pub id: String,
    pub category_id: String,
    pub code: String,
    pub label_en: String,
    pub label_bn: Option<String>,
    pub input_type: String,
    pub required: bool,
    pub filterable: bool,
    pub searchable: bool,
    pub unit: Option<String>,
    pub sort_order: i64,
}

// ---------------------------------------------------------------------------
// Slug
// ---------------------------------------------------------------------------

/// URL slug from a product name: lowercase ASCII words joined by
/// `-`, max 80 chars; non-ASCII (e.g. Bangla-only names) falls back
/// to `product`. Uniqueness is the caller's job ([`unique_slug`]).
pub fn slugify(name: &str) -> String {
    let mut out = String::new();
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
        if out.len() >= 80 {
            break;
        }
    }
    let out = out.trim_matches('-').to_string();
    if out.is_empty() {
        "product".to_string()
    } else {
        out
    }
}

pub fn valid_slug(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 100
        && s.chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !s.starts_with('-')
        && !s.ends_with('-')
        && !s.contains("--")
}

/// First free slug for `base` (`base`, `base-2`, `base-3`, ...),
/// ignoring `exclude_product_id` (the product being updated/cloned
/// from may keep its own slug).
pub async fn unique_slug(
    pool: &SqlitePool,
    base: &str,
    exclude_product_id: Option<&str>,
) -> Result<String> {
    let base = slugify(base);
    for n in 1..=10_000 {
        let candidate = if n == 1 {
            base.clone()
        } else {
            format!("{base}-{n}")
        };
        let taken: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM products WHERE slug = ? AND (? IS NULL OR id <> ?)",
        )
        .bind(&candidate)
        .bind(exclude_product_id)
        .bind(exclude_product_id)
        .fetch_one(pool)
        .await?;
        if taken == 0 {
            return Ok(candidate);
        }
    }
    Err(ApiError::Conflict(
        "could not allocate a unique slug".into(),
    ))
}

// ---------------------------------------------------------------------------
// QC setting
// ---------------------------------------------------------------------------

/// True when publishing must go through admin QC
/// (`pending_review`). Platform settings (migration 058):
/// `qc_required=1` (default) and `qc_auto_approve=0` (default).
/// Setting `qc_auto_approve=1` OR `qc_required=0` restores
/// publish-straight-to-active. Missing rows = QC required
/// (the seeded default), matching the owner's QC decision.
pub async fn qc_required(pool: &SqlitePool) -> bool {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT key, value FROM platform_settings \
         WHERE key IN ('qc_required', 'qc_auto_approve')",
    )
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    let get = |k: &str| {
        rows.iter()
            .find(|(key, _)| key == k)
            .map(|(_, v)| v.trim().to_ascii_lowercase())
    };
    if matches!(get("qc_auto_approve").as_deref(), Some("1") | Some("true")) {
        return false;
    }
    !matches!(get("qc_required").as_deref(), Some("0") | Some("false"))
}

/// Effective status for a seller publish intent (`active` or
/// `pending_review` requested): `pending_review` while QC is on,
/// else `active`. Draft stays draft (handled by callers).
pub async fn publish_status(pool: &SqlitePool) -> &'static str {
    if qc_required(pool).await {
        "pending_review"
    } else {
        "active"
    }
}

// ---------------------------------------------------------------------------
// Category attributes
// ---------------------------------------------------------------------------

/// Attribute definitions that apply to a product: its department's
/// plus its subcategory's (subcategory wins on a shared `code`).
/// `sub` may be a subcategory id or name (both are stored in the
/// wild); a name resolves to the subcategory row of this department.
pub async fn applicable_attributes(
    pool: &SqlitePool,
    category: &str,
    sub: Option<&str>,
) -> Result<Vec<AttrDef>> {
    let mut category_ids = vec![category.to_string()];
    if let Some(sub) = sub.map(str::trim).filter(|s| !s.is_empty()) {
        // Subcategory id form, else name form within the department.
        let resolved: Option<String> = sqlx::query_scalar(
            "SELECT id FROM categories WHERE parent_id = ? AND (id = ? OR name = ?) \
             ORDER BY (id = ?) DESC LIMIT 1",
        )
        .bind(category)
        .bind(sub)
        .bind(sub)
        .bind(sub)
        .fetch_optional(pool)
        .await?;
        if let Some(id) = resolved {
            if id != category {
                category_ids.push(id);
            }
        } else {
            // Unknown sub string: still honour attributes defined
            // directly against that id (admin may have created them).
            category_ids.push(sub.to_string());
        }
    }
    let placeholders = category_ids
        .iter()
        .map(|_| "?")
        .collect::<Vec<_>>()
        .join(",");
    let sql = format!(
        "SELECT id, category_id, code, label_en, label_bn, input_type, \
                required, filterable, searchable, unit, sort_order \
         FROM category_attributes WHERE category_id IN ({placeholders}) \
         ORDER BY sort_order, code"
    );
    let mut q = sqlx::query(&sql);
    for id in &category_ids {
        q = q.bind(id);
    }
    let rows = q.fetch_all(pool).await?;
    let mut by_code: HashMap<String, AttrDef> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    for r in &rows {
        let def = AttrDef {
            id: r.try_get("id")?,
            category_id: r.try_get("category_id")?,
            code: r.try_get("code")?,
            label_en: r.try_get("label_en")?,
            label_bn: r.try_get("label_bn")?,
            input_type: r.try_get("input_type")?,
            required: r.try_get::<i64, _>("required")? != 0,
            filterable: r.try_get::<i64, _>("filterable")? != 0,
            searchable: r.try_get::<i64, _>("searchable")? != 0,
            unit: r.try_get("unit")?,
            sort_order: r.try_get("sort_order")?,
        };
        // Department rows come first in category_ids order only if
        // sort_order ties break that way; enforce subcategory-wins
        // explicitly: a later (subcategory) def replaces the dept one.
        let is_sub = def.category_id != category;
        match by_code.get(&def.code) {
            None => {
                order.push(def.code.clone());
                by_code.insert(def.code.clone(), def);
            }
            Some(existing) if is_sub && existing.category_id == category => {
                by_code.insert(def.code.clone(), def);
            }
            _ => {}
        }
    }
    let mut out: Vec<AttrDef> = order
        .into_iter()
        .filter_map(|code| by_code.remove(&code))
        .collect();
    out.sort_by(|a, b| {
        a.sort_order
            .cmp(&b.sort_order)
            .then_with(|| a.code.cmp(&b.code))
    });
    Ok(out)
}

/// Attributes for one category id exactly as stored (department or
/// subcategory), with options — the public form-schema endpoint.
pub async fn category_attributes_with_options(
    pool: &SqlitePool,
    category_id: &str,
) -> Result<Vec<CategoryAttributeView>> {
    let rows = sqlx::query(
        "SELECT id, category_id, code, label_en, label_bn, input_type, \
                required, filterable, searchable, unit, sort_order \
         FROM category_attributes WHERE category_id = ? \
         ORDER BY sort_order, code",
    )
    .bind(category_id)
    .fetch_all(pool)
    .await?;
    let mut out = Vec::new();
    for r in &rows {
        let id: String = r.try_get("id")?;
        out.push(CategoryAttributeView {
            options: attribute_options(pool, &id).await?,
            id,
            category_id: r.try_get("category_id")?,
            code: r.try_get("code")?,
            label_en: r.try_get("label_en")?,
            label_bn: r.try_get("label_bn")?,
            input_type: r.try_get("input_type")?,
            required: r.try_get::<i64, _>("required")? != 0,
            filterable: r.try_get::<i64, _>("filterable")? != 0,
            searchable: r.try_get::<i64, _>("searchable")? != 0,
            unit: r.try_get("unit")?,
            sort_order: r.try_get("sort_order")?,
        });
    }
    Ok(out)
}

pub async fn attribute_options(
    pool: &SqlitePool,
    attribute_id: &str,
) -> Result<Vec<AttributeOptionView>> {
    let rows = sqlx::query(
        "SELECT id, value_en, value_bn, sort_order FROM attribute_options \
         WHERE attribute_id = ? ORDER BY sort_order, value_en",
    )
    .bind(attribute_id)
    .fetch_all(pool)
    .await?;
    let mut out = Vec::new();
    for r in &rows {
        out.push(AttributeOptionView {
            id: r.try_get("id")?,
            value_en: r.try_get("value_en")?,
            value_bn: r.try_get("value_bn")?,
            sort_order: r.try_get("sort_order")?,
        });
    }
    Ok(out)
}

/// Flatten a supplied attribute value to its stored text form:
/// strings trimmed, numbers/booleans stringified, lists joined
/// `, ` (multiselect). Empty = `None` (treated as not supplied).
pub fn flatten_attribute_value(v: &serde_json::Value) -> Option<String> {
    match v {
        serde_json::Value::String(s) => {
            let s = s.trim().to_string();
            if s.is_empty() {
                None
            } else {
                Some(s)
            }
        }
        serde_json::Value::Number(n) => Some(n.to_string()),
        serde_json::Value::Bool(b) => Some(b.to_string()),
        serde_json::Value::Array(items) => {
            let parts: Vec<String> = items.iter().filter_map(flatten_attribute_value).collect();
            if parts.is_empty() {
                None
            } else {
                Some(parts.join(", "))
            }
        }
        _ => None,
    }
}

/// Validate seller-supplied attribute values against the category
/// schema and return `(attribute_id, value_text)` pairs to store.
/// Unknown attribute ids/codes, values outside a select's options,
/// non-numeric `number` values and over-long text are 400s — never
/// silently dropped. When `enforce_required` is set (publish /
/// resubmit / bulk-publish), every required attribute of the
/// category must carry a value.
pub async fn validate_attribute_values(
    pool: &SqlitePool,
    category: &str,
    sub: Option<&str>,
    inputs: &[AttributeValueInput],
    enforce_required: bool,
) -> Result<Vec<(String, String)>> {
    let defs = applicable_attributes(pool, category, sub).await?;
    let mut out: Vec<(String, String)> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for input in inputs {
        let def = match (&input.attribute_id, &input.code) {
            (Some(id), _) if !id.trim().is_empty() => {
                defs.iter().find(|d| d.id == id.trim()).ok_or_else(|| {
                    ApiError::BadRequest(format!(
                        "unknown attribute_id '{}' for category '{category}'",
                        id.trim()
                    ))
                })?
            }
            (_, Some(code)) if !code.trim().is_empty() => defs
                .iter()
                .find(|d| d.code.eq_ignore_ascii_case(code.trim()))
                .ok_or_else(|| {
                    ApiError::BadRequest(format!(
                        "unknown attribute code '{}' for category '{category}'",
                        code.trim()
                    ))
                })?,
            _ => {
                return Err(ApiError::BadRequest(
                    "each attribute_values entry needs attribute_id or code".into(),
                ))
            }
        };
        if seen.contains(&def.id) {
            return Err(ApiError::BadRequest(format!(
                "duplicate attribute '{}'",
                def.code
            )));
        }
        seen.push(def.id.clone());
        let Some(raw) = &input.value else {
            continue; // explicit null = not supplied
        };
        let Some(value) = flatten_attribute_value(raw) else {
            continue;
        };
        if value.chars().count() > 500 {
            return Err(ApiError::BadRequest(format!(
                "attribute '{}' value must be at most 500 characters",
                def.code
            )));
        }
        match def.input_type.as_str() {
            "number" => {
                if value.parse::<f64>().map(|n| !n.is_finite()).unwrap_or(true) {
                    return Err(ApiError::BadRequest(format!(
                        "attribute '{}' must be a number{}",
                        def.code,
                        def.unit
                            .as_deref()
                            .map(|u| format!(" ({u})"))
                            .unwrap_or_default()
                    )));
                }
            }
            "boolean" => {
                if !matches!(
                    value.to_ascii_lowercase().as_str(),
                    "true" | "false" | "yes" | "no" | "1" | "0"
                ) {
                    return Err(ApiError::BadRequest(format!(
                        "attribute '{}' must be true or false",
                        def.code
                    )));
                }
            }
            "select" | "multiselect" => {
                let options = attribute_options(pool, &def.id).await?;
                if !options.is_empty() {
                    let parts: Vec<&str> = if def.input_type == "multiselect" {
                        value.split(',').map(str::trim).collect()
                    } else {
                        vec![value.as_str()]
                    };
                    for part in parts {
                        if !options
                            .iter()
                            .any(|o| o.value_en.eq_ignore_ascii_case(part))
                        {
                            return Err(ApiError::BadRequest(format!(
                                "attribute '{}' value '{part}' is not one of: {}",
                                def.code,
                                options
                                    .iter()
                                    .map(|o| o.value_en.as_str())
                                    .collect::<Vec<_>>()
                                    .join(", ")
                            )));
                        }
                    }
                }
            }
            _ => {}
        }
        out.push((def.id.clone(), value));
    }
    if enforce_required {
        let missing: Vec<String> = defs
            .iter()
            .filter(|d| d.required && !out.iter().any(|(id, _)| id == &d.id))
            .map(|d| format!("{} ({})", d.label_en, d.code))
            .collect();
        if !missing.is_empty() {
            return Err(ApiError::BadRequest(format!(
                "missing required attribute(s) for category '{category}': {}",
                missing.join(", ")
            )));
        }
    }
    Ok(out)
}

/// Replace a product's stored attribute values inside a transaction.
pub async fn replace_attribute_values_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    product_id: &str,
    values: &[(String, String)],
) -> Result<()> {
    sqlx::query("DELETE FROM product_attribute_values WHERE product_id = ?")
        .bind(product_id)
        .execute(&mut **tx)
        .await?;
    for (attribute_id, value) in values {
        sqlx::query(
            "INSERT INTO product_attribute_values (product_id, attribute_id, value_text) \
             VALUES (?, ?, ?)",
        )
        .bind(product_id)
        .bind(attribute_id)
        .bind(value)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

/// Stored attribute values with labels for a batch of products.
pub async fn attribute_values_for_products(
    pool: &SqlitePool,
    product_ids: &[String],
) -> Result<HashMap<String, Vec<AttributeValueView>>> {
    let mut out: HashMap<String, Vec<AttributeValueView>> = HashMap::new();
    if product_ids.is_empty() {
        return Ok(out);
    }
    let placeholders = product_ids
        .iter()
        .map(|_| "?")
        .collect::<Vec<_>>()
        .join(",");
    let sql = format!(
        "SELECT pav.product_id, pav.attribute_id, pav.value_text, \
                ca.code, ca.label_en, ca.label_bn, ca.input_type, ca.unit \
         FROM product_attribute_values pav \
         JOIN category_attributes ca ON ca.id = pav.attribute_id \
         WHERE pav.product_id IN ({placeholders}) \
         ORDER BY ca.sort_order, ca.code"
    );
    let mut q = sqlx::query(&sql);
    for id in product_ids {
        q = q.bind(id);
    }
    for r in &q.fetch_all(pool).await? {
        let product_id: String = r.try_get("product_id")?;
        let value: String = r.try_get("value_text")?;
        out.entry(product_id).or_default().push(AttributeValueView {
            attribute_id: r.try_get("attribute_id")?,
            code: r.try_get("code")?,
            label_en: r.try_get("label_en")?,
            label_bn: r.try_get("label_bn")?,
            input_type: r.try_get("input_type")?,
            unit: r.try_get("unit")?,
            value: value.clone(),
            value_text: value,
        });
    }
    Ok(out)
}

pub async fn attribute_values_for_product(
    pool: &SqlitePool,
    product_id: &str,
) -> Result<Vec<AttributeValueView>> {
    let mut map = attribute_values_for_products(pool, &[product_id.to_string()]).await?;
    Ok(map.remove(product_id).unwrap_or_default())
}

// ---------------------------------------------------------------------------
// Shipping templates
// ---------------------------------------------------------------------------

/// Fee for one template parcel group (one store, one template):
/// `base_fee` covers the first kg, `per_kg_fee` each additional
/// started kg. Free when the store subtotal reaches the template's
/// `free_over`, or — when the template sets no `free_over` — the
/// platform free-shipping threshold (the buyer-facing promise the
/// legacy calc already makes). Express adds the same ৳90/store
/// upcharge as legacy shipping and is never fully free; economy
/// equals standard. Pure math, unit-tested below.
pub fn template_shipping_fee(
    base_fee: i64,
    per_kg_fee: i64,
    free_over: Option<i64>,
    weight_g: i64,
    store_subtotal: i64,
    method: &str,
    platform_threshold: i64,
) -> i64 {
    // Free shipping OFF platform-wide (2026-12-24): only a seller-set
    // template free_over is honoured; platform_threshold is ignored.
    let _ = platform_threshold;
    let standard = if free_over.is_some_and(|free_at| store_subtotal >= free_at) {
        0
    } else {
        let extra_kg = ((weight_g.max(0) - 1000).max(0) + 999) / 1000;
        base_fee
            .max(0)
            .saturating_add(per_kg_fee.max(0).saturating_mul(extra_kg))
    };
    match method.trim().to_ascii_lowercase().as_str() {
        "express" => standard + 90,
        _ => standard,
    }
}

// ---------------------------------------------------------------------------
// CSV (proper parser: quoted fields, embedded commas/quotes/newlines, CRLF)
// ---------------------------------------------------------------------------

/// Parse CSV text into rows of fields. Handles `"quoted"` fields
/// with `""` escapes, commas/newlines inside quotes, CRLF and a
/// UTF-8 BOM. A trailing empty line is dropped; blank lines in the
/// middle become single-empty-field rows (callers skip them while
/// keeping row numbers honest).
pub fn parse_csv(text: &str) -> std::result::Result<Vec<Vec<String>>, String> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut chars = text.chars().peekable();
    let mut in_quotes = false;
    let mut field_started = false;
    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    field.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                field.push(c);
            }
            continue;
        }
        match c {
            '"' if !field_started => {
                in_quotes = true;
                field_started = true;
            }
            ',' => {
                row.push(std::mem::take(&mut field));
                field_started = false;
            }
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                row.push(std::mem::take(&mut field));
                field_started = false;
                rows.push(std::mem::take(&mut row));
            }
            '\n' => {
                row.push(std::mem::take(&mut field));
                field_started = false;
                rows.push(std::mem::take(&mut row));
            }
            _ => {
                field.push(c);
                field_started = true;
            }
        }
    }
    if in_quotes {
        return Err("unterminated quoted field in CSV".to_string());
    }
    if field_started || !field.is_empty() || !row.is_empty() {
        row.push(field);
        rows.push(row);
    }
    while rows
        .last()
        .is_some_and(|r| r.len() == 1 && r[0].trim().is_empty())
    {
        rows.pop();
    }
    Ok(rows)
}

/// Escape one CSV field (quote when it carries a comma, quote or
/// newline; double inner quotes).
pub fn csv_escape(field: &str) -> String {
    if field.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", field.replace('"', "\"\""))
    } else {
        field.to_string()
    }
}

pub fn csv_row(fields: &[String]) -> String {
    fields
        .iter()
        .map(|f| csv_escape(f))
        .collect::<Vec<_>>()
        .join(",")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn csv_parser_handles_quotes_commas_newlines_crlf() {
        let rows = parse_csv("a,b,c\r\n\"x,y\",\"he said \"\"hi\"\"\",\"line1\nline2\"\r\n1,2,3\n")
            .unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[1], vec!["x,y", "he said \"hi\"", "line1\nline2"]);
        assert_eq!(rows[2], vec!["1", "2", "3"]);
        assert!(parse_csv("\"unterminated").is_err());
        assert_eq!(parse_csv("\u{feff}a,b").unwrap()[0], vec!["a", "b"]);
    }

    #[test]
    fn csv_escape_round_trips() {
        let fields = vec!["plain".into(), "a,b".into(), "q\"q".into()];
        let rows = parse_csv(&csv_row(&fields)).unwrap();
        assert_eq!(rows[0], fields);
    }

    #[test]
    fn slugify_basics() {
        assert_eq!(
            slugify("Men's Cotton T-Shirt (XL)"),
            "men-s-cotton-t-shirt-xl"
        );
        assert_eq!(slugify("শাড়ি"), "product");
        assert!(valid_slug("cotton-t-shirt-2"));
        assert!(!valid_slug("-bad"));
        assert!(!valid_slug("Bad Slug"));
    }

    #[test]
    fn template_fee_math() {
        // First kg in base, extra started kg charged.
        assert_eq!(
            template_shipping_fee(60, 20, None, 500, 100, "standard", 1500),
            60
        );
        assert_eq!(
            template_shipping_fee(60, 20, None, 1000, 100, "standard", 1500),
            60
        );
        assert_eq!(
            template_shipping_fee(60, 20, None, 1001, 100, "standard", 1500),
            80
        );
        assert_eq!(
            template_shipping_fee(60, 20, None, 3500, 100, "standard", 1500),
            120
        );
        // Platform threshold no longer frees standard (free shipping OFF).
        assert_eq!(
            template_shipping_fee(60, 20, None, 5000, 1500, "standard", 1500),
            140
        );
        // Template free_over governs when set (even above platform threshold).
        assert_eq!(
            template_shipping_fee(60, 20, Some(3000), 500, 2000, "standard", 1500),
            60
        );
        assert_eq!(
            template_shipping_fee(60, 20, Some(3000), 500, 3000, "standard", 1500),
            0
        );
        // Express = standard + 90, never free.
        assert_eq!(
            template_shipping_fee(60, 20, None, 500, 5000, "express", 1500),
            150
        );
        assert_eq!(
            template_shipping_fee(60, 20, None, 500, 100, "economy", 1500),
            60
        );
    }

    #[test]
    fn flatten_values() {
        assert_eq!(
            flatten_attribute_value(&serde_json::json!(["Red", "Blue"])).as_deref(),
            Some("Red, Blue")
        );
        assert_eq!(
            flatten_attribute_value(&serde_json::json!(500)).as_deref(),
            Some("500")
        );
        assert_eq!(flatten_attribute_value(&serde_json::json!("  ")), None);
    }
}
