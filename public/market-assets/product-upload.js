/* Nook product-upload v2 helpers (2026-12-20 gap fixes).
   Shared by seller.js (add/edit form, bulk, shipping templates),
   suite.js (PDP specs/warranty/variant combinations/video),
   discovery.js (catalogue attribute facets) and catalog.js (detail
   normalisation). Leaf module: imports only api.js + store-language.js
   so no import cycle with suite-data/seller/suite can form.

   Backend contract (parallel backend work):
   - GET  /api/v1/categories/{id}/attributes
       -> [{id,code,label_en,label_bn,input_type,required,filterable,
            unit,options:[{value_en,value_bn}]}]
   - Product create/update accepts attribute_values:[{attribute_id,value}],
     seller_sku, warranty_*, package_*_g/cm, processing_days,
     shipping_template_id, slug/search_keywords/condition/model_number/
     origin_country/sale_start/sale_end/video_url,
     variants:[{name,options:{Size,Color},sku,price,stock,image_path}]
   - Seller shipping templates CRUD /api/v1/seller/shipping-templates
   - Bulk template/import/update under /api/v1/seller/products/bulk-*
   - Product detail: attribute_values with labels, warranty,
     variants with options/sku/image. Catalogue filter ?attr_<code>=
   Every reader below tolerates shape drift (bare array vs {items},
   snake_case vs camelCase) so a backend naming difference degrades
   to "field empty", never a crashed page. */
import { api, getToken, API_BASE, ensureSellerToken } from "./api.js";
import { t, storeLanguage, bnDigits, displayNumber } from "./store-language.js";

export const escHtml = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const asArray = (res) => {
  if (Array.isArray(res)) return res;
  if (res && Array.isArray(res.items)) return res.items;
  if (res && Array.isArray(res.data)) return res.data;
  if (res && Array.isArray(res.attributes)) return res.attributes;
  if (res && Array.isArray(res.templates)) return res.templates;
  if (res && Array.isArray(res.results)) return res.results;
  return [];
};
const truthy = (v) => v === true || v === 1 || v === "1" || v === "true";

/* ---------- category attributes ---------- */
export function normalizeAttribute(a) {
  if (!a || typeof a !== "object") return null;
  const options = asArray(a.options ?? a.values).map((o) =>
    typeof o === "string"
      ? { value_en: o, value_bn: o }
      : {
          value_en: String(o.value_en ?? o.value ?? o.label_en ?? o.name ?? ""),
          value_bn: String(o.value_bn ?? o.label_bn ?? o.value_en ?? o.value ?? ""),
        }).filter((o) => o.value_en);
  return {
    id: a.id ?? a.attribute_id ?? a.code,
    code: String(a.code ?? a.key ?? a.id ?? ""),
    category_id: a.category_id ?? a.category ?? null,
    label_en: String(a.label_en ?? a.label ?? a.name ?? a.code ?? ""),
    label_bn: String(a.label_bn ?? a.label_en ?? a.label ?? a.name ?? a.code ?? ""),
    input_type: String(a.input_type ?? a.type ?? (options.length ? "select" : "text")).toLowerCase(),
    required: truthy(a.required),
    filterable: truthy(a.filterable),
    unit: a.unit ? String(a.unit) : "",
    options,
  };
}
export const attrLabel = (a) =>
  (storeLanguage() === "bn" ? a.label_bn || a.label_en : a.label_en) || a.code;
export const optionLabel = (o) =>
  storeLanguage() === "bn" ? o.value_bn || o.value_en : o.value_en;

const attrCache = new Map();
export function fetchCategoryAttributes(categoryId, { force = false } = {}) {
  const key = String(categoryId ?? "");
  if (!key) return Promise.resolve([]);
  if (!force && attrCache.has(key)) return attrCache.get(key);
  const promise = api(`/api/v1/categories/${encodeURIComponent(key)}/attributes`, { auth: false })
    .then((res) => asArray(res).map(normalizeAttribute).filter(Boolean))
    .catch(() => {
      attrCache.delete(key); /* a failed load must retry next time */
      return null; /* null = could not load (vs [] = none defined) */
    });
  attrCache.set(key, promise);
  return promise;
}
export const clearAttributeCache = () => attrCache.clear();

/* Values already on a product detail, keyed by attribute_id (and code
   as a fallback key): detail.attribute_values rows carry labels. */
export function attributeValuesById(detail) {
  const map = {};
  for (const row of asArray(detail?.attribute_values)) {
    const value = row.value ?? row.value_en ?? "";
    if (row.attribute_id != null) map[row.attribute_id] = String(value);
    if (row.code) map[`code:${row.code}`] = String(value);
  }
  return map;
}

/* Dynamic attribute fields for the seller form. Field names are unique
   per attribute (attr_<id>); multiselect uses one checkbox per option
   (attrm_<id>_<i>) because the submit pipeline collapses duplicate
   names (Object.fromEntries over FormData). */
export function attributeFieldsHTML(attrs, valuesById = {}) {
  if (!attrs?.length)
    return `<p class="muted seller-product-wide">${t(
      "No category attributes are defined for this department yet — use the extra specification rows below if needed.",
      "এই বিভাগের জন্য এখনো কোনো ক্যাটাগরি অ্যাট্রিবিউট নির্ধারণ করা হয়নি — প্রয়োজনে নিচের অতিরিক্ত বৈশিষ্ট্যের সারি ব্যবহার করুন।")}</p>`;
  return attrs.map((a) => {
    const current = valuesById[a.id] ?? valuesById[`code:${a.code}`] ?? "";
    const req = a.required ? ` <span class="seller-product-required" aria-hidden="true">*</span>` : "";
    const unit = a.unit ? ` <small class="muted">(${escHtml(a.unit)})</small>` : "";
    const label = `<span>${escHtml(attrLabel(a))}${req}${unit}</span>`;
    const name = `attr_${a.id}`;
    if (a.input_type === "select" && a.options.length)
      return `<label>${label}<select name="${escHtml(name)}" data-attr-required="${a.required ? 1 : 0}"><option value="">${t("Choose…", "বেছে নিন…")}</option>${a.options.map((o) =>
        `<option value="${escHtml(o.value_en)}" ${o.value_en === current ? "selected" : ""}>${escHtml(optionLabel(o))}</option>`).join("")}</select></label>`;
    if (a.input_type === "multiselect" && a.options.length) {
      const picked = new Set(String(current).split(",").map((s) => s.trim()).filter(Boolean));
      return `<fieldset class="seller-product-wide pu-attr-multi"><legend>${label}</legend><div class="pu-check-row">${a.options.map((o, i) =>
        `<label class="facet-check"><input type="checkbox" name="attrm_${escHtml(a.id)}_${i}" value="${escHtml(o.value_en)}" ${picked.has(o.value_en) ? "checked" : ""}> ${escHtml(optionLabel(o))}</label>`).join("")}</div></fieldset>`;
    }
    if (a.input_type === "boolean")
      return `<label>${label}<select name="${escHtml(name)}" data-attr-required="${a.required ? 1 : 0}"><option value="">${t("Choose…", "বেছে নিন…")}</option><option value="yes" ${/^(yes|true|1)$/i.test(current) ? "selected" : ""}>${t("Yes", "হ্যাঁ")}</option><option value="no" ${/^(no|false|0)$/i.test(current) ? "selected" : ""}>${t("No", "না")}</option></select></label>`;
    if (a.input_type === "number")
      return `<label>${label}<input name="${escHtml(name)}" type="number" step="any" min="0" data-attr-required="${a.required ? 1 : 0}" value="${escHtml(current)}"></label>`;
    return `<label>${label}<input name="${escHtml(name)}" maxlength="200" data-attr-required="${a.required ? 1 : 0}" value="${escHtml(current)}"></label>`;
  }).join("");
}

/* Read submitted attribute fields back out of the flat form-data map.
   Multiselect values are comma-joined into one value (the contract's
   value is a single string). */
export function collectAttributeValues(data, attrs) {
  const out = [];
  for (const a of attrs ?? []) {
    let value = "";
    if (a.input_type === "multiselect") {
      value = a.options
        .map((o, i) => (data[`attrm_${a.id}_${i}`] ? o.value_en : ""))
        .filter(Boolean).join(", ");
    } else {
      value = String(data[`attr_${a.id}`] ?? "").trim();
    }
    if (value) out.push({ attribute_id: a.id, value });
  }
  return out;
}
export function missingRequiredAttributes(data, attrs) {
  const filled = new Set(collectAttributeValues(data, attrs).map((v) => String(v.attribute_id)));
  return (attrs ?? []).filter((a) => a.required && !filled.has(String(a.id)));
}

/* ---------- variation matrix ---------- */
export const MAX_VARIANT_COMBOS = 100;
export function parseVariantGroups(data) {
  return [0, 1, 2]
    .map((i) => ({
      name: String(data[`vname${i}`] ?? "").trim(),
      options: String(data[`vopts${i}`] ?? "").split(",").map((o) => o.trim()).filter(Boolean),
    }))
    .filter((g) => g.name && g.options.length);
}
export function variantCombinations(groups) {
  let combos = [{}];
  for (const g of groups) {
    const next = [];
    for (const combo of combos)
      for (const opt of g.options) next.push({ ...combo, [g.name]: opt });
    combos = next;
    if (combos.length > MAX_VARIANT_COMBOS) return combos.slice(0, MAX_VARIANT_COMBOS + 1);
  }
  return groups.length ? combos : [];
}
export const comboKey = (options) =>
  Object.entries(options ?? {}).map(([k, v]) => `${k}=${v}`).join("|");
export const comboName = (options) =>
  Object.entries(options ?? {}).map(([k, v]) => `${k}: ${v}`).join(" / ");

/* Existing variants (detail shape) -> {groups, byKey} for prefill.
   Handles the new options-object shape and the legacy flat
   "Size: S" name shape (single group). */
export function variantMatrixState(variants) {
  const groups = [];
  const byKey = {};
  for (const v of variants ?? []) {
    let options = v.options && typeof v.options === "object" && !Array.isArray(v.options)
      ? { ...v.options } : null;
    if (!options) {
      const parts = String(v.name ?? "").split(/\s*\/\s*/);
      options = {};
      for (const part of parts) {
        const m = part.match(/^([^:]+):\s*(.+)$/);
        if (m) options[m[1].trim()] = m[2].trim();
      }
      if (!Object.keys(options).length && v.name) options = { Variant: String(v.name) };
    }
    for (const [g, opt] of Object.entries(options)) {
      let grp = groups.find((x) => x.name === g);
      if (!grp) { grp = { name: g, options: [] }; groups.push(grp); }
      if (!grp.options.includes(opt)) grp.options.push(opt);
    }
    byKey[comboKey(options)] = {
      price: v.price ?? "",
      stock: v.stock ?? "",
      sku: v.sku ?? "",
      image_path: v.image_path ?? v.image ?? "",
      price_delta: v.price_delta ?? v.priceDelta ?? "",
    };
  }
  return { groups: groups.slice(0, 3), byKey };
}

/* Combination table. Row inputs are index-named (vm_price_0 …) with a
   hidden JSON of the combination, so collectVariants() needs no
   fragile name parsing. `existing` is keyed by comboKey(). */
export function variantMatrixHTML(groups, existing = {}, basePrice = "") {
  const combos = variantCombinations(groups);
  if (!combos.length) return "";
  if (combos.length > MAX_VARIANT_COMBOS)
    return `<p class="field-error" role="alert">${t(
      `Too many combinations (over ${MAX_VARIANT_COMBOS}). Reduce the option values.`,
      `সংমিশ্রণ অনেক বেশি (${bnDigits(MAX_VARIANT_COMBOS)}-এর বেশি)। অপশনের মান কমান।`)}</p>`;
  const rows = combos.map((options, i) => {
    const prev = existing[comboKey(options)] ?? {};
    const price = prev.price !== "" && prev.price != null ? prev.price
      : prev.price_delta ? (Number(basePrice) || 0) + Number(prev.price_delta) || "" : "";
    return `<tr>
      <td class="pu-combo-name">${escHtml(comboName(options))}<input type="hidden" name="vm_options_${i}" value="${escHtml(JSON.stringify(options))}"></td>
      <td><input name="vm_price_${i}" type="number" min="1" max="1000000" placeholder="${escHtml(basePrice || "")}" value="${escHtml(price)}" aria-label="${t("Price (BDT)", "দাম (টাকা)")}"></td>
      <td><input name="vm_stock_${i}" type="number" min="0" max="999999" value="${escHtml(prev.stock ?? "")}" aria-label="${t("Stock", "স্টক")}"></td>
      <td><input name="vm_sku_${i}" maxlength="60" value="${escHtml(prev.sku ?? "")}" aria-label="SKU"></td>
      <td><input name="vm_image_${i}" maxlength="500" placeholder="https://…" value="${escHtml(prev.image_path ?? "")}" aria-label="${t("Image URL", "ছবির লিংক")}"></td>
    </tr>`;
  }).join("");
  return `<fieldset class="seller-product-wide pu-variant-matrix"><legend>${t(
    "Variation combinations — price, stock, SKU and image per combination",
    "ভ্যারিয়েশনের সংমিশ্রণ — প্রতিটির দাম, স্টক, SKU ও ছবি")}</legend>
    <p class="muted"><small>${t(
      "Leave price empty to use the product price. Combinations are saved to the server.",
      "দাম খালি রাখলে পণ্যের দামই থাকবে। সংমিশ্রণগুলো সার্ভারে সংরক্ষিত হবে।")}</small></p>
    <div class="table-wrap"><table class="commerce-table pu-matrix-table"><thead><tr>
      <th>${t("Combination", "সংমিশ্রণ")}</th><th>${t("Price (BDT)", "দাম (টাকা)")}</th>
      <th>${t("Stock", "স্টক")}</th><th>SKU</th><th>${t("Image URL", "ছবির লিংক")}</th>
    </tr></thead><tbody>${rows}</tbody></table></div></fieldset>`;
}

/* Preserve typed per-combination values across a matrix re-render. */
export function readMatrixExisting(form) {
  const existing = {};
  if (!form) return existing;
  form.querySelectorAll('input[name^="vm_options_"]').forEach((hidden) => {
    const i = hidden.name.slice("vm_options_".length);
    try {
      const options = JSON.parse(hidden.value);
      existing[comboKey(options)] = {
        price: form.querySelector(`[name="vm_price_${i}"]`)?.value ?? "",
        stock: form.querySelector(`[name="vm_stock_${i}"]`)?.value ?? "",
        sku: form.querySelector(`[name="vm_sku_${i}"]`)?.value ?? "",
        image_path: form.querySelector(`[name="vm_image_${i}"]`)?.value ?? "",
      };
    } catch { /* malformed hidden value: skip that row */ }
  });
  return existing;
}

export function collectVariants(data, basePrice) {
  const variants = [];
  for (let i = 0; i < MAX_VARIANT_COMBOS; i++) {
    const raw = data[`vm_options_${i}`];
    if (raw == null) {
      if (i > 0 && data[`vm_options_${i + 1}`] == null) break;
      continue;
    }
    let options;
    try { options = JSON.parse(raw); } catch { continue; }
    const priceRaw = String(data[`vm_price_${i}`] ?? "").trim();
    const stockRaw = String(data[`vm_stock_${i}`] ?? "").trim();
    const price = priceRaw ? Number(priceRaw) : Number(basePrice);
    variants.push({
      name: comboName(options),
      options,
      ...(String(data[`vm_sku_${i}`] ?? "").trim() ? { sku: String(data[`vm_sku_${i}`]).trim() } : {}),
      ...(Number.isInteger(price) && price > 0 ? { price } : {}),
      ...(stockRaw !== "" && Number.isInteger(Number(stockRaw)) && Number(stockRaw) >= 0
        ? { stock: Number(stockRaw) } : {}),
      ...(String(data[`vm_image_${i}`] ?? "").trim()
        ? { image_path: String(data[`vm_image_${i}`]).trim() } : {}),
    });
  }
  return variants;
}

/* ---------- shipping templates (server CRUD) ---------- */
export function normalizeShippingTemplate(tpl) {
  if (!tpl || typeof tpl !== "object") return null;
  const zones = Array.isArray(tpl.zones) ? tpl.zones : [];
  const zone = (name, idx) => zones.find((z) => String(z.zone ?? z.name ?? "").toLowerCase() === name) ?? zones[idx] ?? {};
  const dhaka = zone("dhaka", 0);
  const outside = zone("outside dhaka", 1);
  return {
    id: tpl.id,
    name: String(tpl.name ?? ""),
    dhakaRate: tpl.dhaka_rate ?? dhaka.rate ?? "",
    dhakaWindow: tpl.dhaka_window ?? dhaka.window ?? "1–2 days",
    outsideRate: tpl.outside_dhaka_rate ?? tpl.outside_rate ?? outside.rate ?? "",
    outsideWindow: tpl.outside_dhaka_window ?? tpl.outside_window ?? outside.window ?? "2–4 days",
    freeOver: tpl.free_over ?? tpl.freeOver ?? 0,
    isDefault: truthy(tpl.is_default ?? tpl.isDefault),
  };
}
export const shippingTemplatePayload = (tpl) => ({
  name: tpl.name,
  dhaka_rate: Number(tpl.dhakaRate),
  dhaka_window: tpl.dhakaWindow,
  outside_dhaka_rate: Number(tpl.outsideRate),
  outside_dhaka_window: tpl.outsideWindow,
  free_over: Number(tpl.freeOver) || 0,
  is_default: Boolean(tpl.isDefault),
  zones: [
    { zone: "Dhaka", rate: Number(tpl.dhakaRate), window: tpl.dhakaWindow },
    { zone: "Outside Dhaka", rate: Number(tpl.outsideRate), window: tpl.outsideWindow },
  ],
});
let shippingCache = null;
export function fetchShippingTemplates({ force = false } = {}) {
  if (!force && shippingCache) return shippingCache;
  shippingCache = api("/api/v1/seller/shipping-templates", { auth: true })
    .then((res) => asArray(res).map(normalizeShippingTemplate).filter(Boolean))
    .catch((err) => { shippingCache = null; throw err; });
  return shippingCache;
}
export const clearShippingCache = () => { shippingCache = null; };

/* ---------- warranty / video (PDP + form) ---------- */
export const WARRANTY_TYPES = [
  ["", "No warranty", "ওয়ারেন্টি নেই"],
  ["brand", "Brand warranty", "ব্র্যান্ড ওয়ারেন্টি"],
  ["seller", "Seller warranty", "বিক্রেতার ওয়ারেন্টি"],
  ["replacement", "Replacement warranty", "বদলি ওয়ারেন্টি"],
  ["service", "Service warranty", "সার্ভিস ওয়ারেন্টি"],
];
export function warrantyText(p) {
  const type = p?.warranty_type ?? p?.warrantyType ?? "";
  const months = Number(p?.warranty_months ?? p?.warrantyMonths ?? 0);
  const policy = String(p?.warranty_policy ?? p?.warrantyPolicy ?? "").trim();
  if (!type && !months && !policy) return "";
  const found = WARRANTY_TYPES.find(([v]) => v === type);
  const typeLabel = found ? t(found[1], found[2]) : type;
  const parts = [];
  if (typeLabel && type) parts.push(typeLabel);
  if (months > 0)
    parts.push(t(`${months} month${months === 1 ? "" : "s"}`, `${bnDigits(months)} মাস`));
  if (policy) parts.push(policy);
  return parts.join(" · ");
}

/* Video embed: YouTube/Vimeo iframes and direct mp4/webm only —
   anything else renders as a plain external link, never an iframe
   to an arbitrary seller-supplied host. */
export function videoEmbedHTML(url) {
  const raw = String(url ?? "").trim();
  if (!raw) return "";
  let parsed;
  try { parsed = new URL(raw); } catch { return ""; }
  if (!/^https?:$/.test(parsed.protocol)) return "";
  const host = parsed.hostname.replace(/^www\./, "");
  let embed = "";
  if (host === "youtube.com" || host === "m.youtube.com") {
    const id = parsed.searchParams.get("v") || parsed.pathname.split("/").filter(Boolean).pop();
    if (id && /^[\w-]{6,20}$/.test(id)) embed = `https://www.youtube-nocookie.com/embed/${id}`;
  } else if (host === "youtu.be") {
    const id = parsed.pathname.split("/").filter(Boolean)[0];
    if (id && /^[\w-]{6,20}$/.test(id)) embed = `https://www.youtube-nocookie.com/embed/${id}`;
  } else if (host === "vimeo.com") {
    const id = parsed.pathname.split("/").filter(Boolean)[0];
    if (id && /^\d+$/.test(id)) embed = `https://player.vimeo.com/video/${id}`;
  }
  if (embed)
    return `<div class="pu-video"><iframe src="${escHtml(embed)}" title="${t("Product video", "পণ্যের ভিডিও")}" loading="lazy" allow="accelerometer; autoplay; encrypted-media; picture-in-picture" allowfullscreen referrerpolicy="no-referrer"></iframe></div>`;
  if (/\.(mp4|webm)(\?|$)/i.test(parsed.pathname))
    return `<div class="pu-video"><video controls preload="metadata" src="${escHtml(raw)}"></video></div>`;
  return `<p class="pu-video-link"><a href="${escHtml(raw)}" target="_blank" rel="noopener noreferrer">${t("Watch product video", "পণ্যের ভিডিও দেখুন")} ↗</a></p>`;
}

/* ---------- CSV (bulk) ---------- */
export function parseCsv(text) {
  const rows = [];
  let row = [], cell = "", quoted = false;
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((x) => x.trim() !== "")) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim() !== "")) rows.push(row);
  return rows;
}
export const csvCell = (v) => {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export const toCsv = (rows) => rows.map((r) => r.map(csvCell).join(",")).join("\n") + "\n";
export function downloadText(filename, text, type = "text/csv;charset=utf-8") {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/* Raw fetch for CSV endpoints (api() is JSON-only and drops non-JSON
   bodies). Returns {status, text, json}. */
export async function rawApi(path, { method = "GET", bodyText, contentType } = {}) {
  const token = path.startsWith("/api/v1/seller/") ? await ensureSellerToken().catch(() => null) : getToken();
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(contentType ? { "Content-Type": contentType } : {}),
    },
    ...(bodyText != null ? { body: bodyText } : {}),
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* CSV body */ }
  if (json && typeof json === "object" && "data" in json && json.data != null) json = json.data;
  return { status: res.status, ok: res.ok, text, json };
}

/* Bulk import/update: contract says "(CSV)" — send raw text/csv first;
   if the backend wanted JSON it answers 400/415/422, then retry once
   with {csv, category}. A 2xx or a per-row-error payload is final. */
export async function postBulkCsv(path, csvText, extra = {}) {
  const raw = await rawApi(path, { method: "POST", bodyText: csvText, contentType: "text/csv;charset=utf-8" });
  if (raw.ok || ![400, 415, 422].includes(raw.status)) return raw;
  const asJson = await rawApi(path, {
    method: "POST",
    bodyText: JSON.stringify({ csv: csvText, ...extra }),
    contentType: "application/json",
  });
  return asJson.ok ? asJson : raw;
}

/* Normalise a bulk response into {created, updated, failed, errors}
   across the plausible shapes; errors keep row + message. */
export function normalizeBulkResult(json) {
  const src = json && typeof json === "object" ? json : {};
  const errorRows = asArray(src.errors ?? src.failed ?? src.row_errors ?? src.failures);
  const errors = errorRows.map((e, i) =>
    typeof e === "string"
      ? { row: i + 2, error: e }
      : {
          row: e.row ?? e.line ?? e.index ?? i + 2,
          error: String(e.error ?? e.message ?? e.reason ?? t("Row failed", "সারিটি ব্যর্থ হয়েছে")),
          ...(e.name ? { name: e.name } : {}),
          ...(e.sku ? { sku: e.sku } : {}),
          ...(e.id ? { id: e.id } : {}),
        });
  const count = (v) => (Array.isArray(v) ? v.length : Number(v) || 0);
  return {
    created: count(src.created ?? src.imported ?? src.inserted),
    updated: count(src.updated),
    failed: errors.length || count(src.failed_count),
    errors,
  };
}
export const bulkErrorCsv = (errors) =>
  toCsv([["row", "name", "sku", "id", "error"],
    ...errors.map((e) => [e.row, e.name ?? "", e.sku ?? "", e.id ?? "", e.error])]);

export { displayNumber };
