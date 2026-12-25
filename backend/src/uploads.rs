//! Product-image uploads (W8, 2026-11-28).
//!
//! Files land under `backend/uploads/` (gitignored, see `.gitignore`)
//! as `<uuid>.<ext>` and are served back at `GET /uploads/<file>`.
//! The extension is derived from the uploaded field's `Content-Type`,
//! never from the client-supplied filename, so a spoofed filename
//! cannot smuggle an executable or a path traversal past the check.
//!
//! Limits: jpg/png/webp only, 5 MB max per file. The server is expected
//! to run from `backend/` (the documented quick start), so the relative
//! `uploads/` directory resolves there.

use axum::body::Bytes;
use axum::extract::Path;
use axum::http::{header, StatusCode};
use axum::response::IntoResponse;
use std::path::PathBuf;

/// Directory (relative to the server's working directory) holding
/// uploaded product images.
pub const UPLOAD_DIR: &str = "uploads";

/// Max accepted image size: 5 MB.
pub const MAX_IMAGE_BYTES: usize = 5 * 1024 * 1024;

/// Max accepted verification-video size: 50 MB (KYC, 2026-11-29).
pub const MAX_VIDEO_BYTES: usize = 50 * 1024 * 1024;

/// Directory (relative to the server's working directory) holding KYC
/// documents, one subdirectory per store id. KYC files are NEVER served
/// by `GET /uploads/:file` — only through the private
/// `GET /api/v1/seller/kyc/documents/:id/file` endpoint.
pub const KYC_UPLOAD_DIR: &str = "uploads/kyc";

/// Filesystem path of a KYC document for a store. `file_name` must be a
/// server-generated `<uuid>.<ext>` name, never a client filename.
pub fn kyc_upload_path(store_id: &str, file_name: &str) -> PathBuf {
    PathBuf::from(KYC_UPLOAD_DIR).join(store_id).join(file_name)
}

/// Map an uploaded field's MIME type to the stored file extension.
/// `image/jpg` (non-standard but common) is accepted as jpeg.
pub fn image_extension(content_type: &str) -> Option<&'static str> {
    match content_type.trim().to_ascii_lowercase().as_str() {
        "image/jpeg" | "image/jpg" => Some("jpg"),
        "image/png" => Some("png"),
        "image/webp" => Some("webp"),
        _ => None,
    }
}

/// Detect an image format from its MAGIC BYTES (2026-11-29 security
/// audit). The multipart `Content-Type` is attacker-controlled, so it
/// must never be the only check: a script/HTML file labelled
/// `image/png` would otherwise be stored and served back.
/// Returns the extension matching the actual bytes, or `None`.
pub fn image_extension_from_bytes(bytes: &[u8]) -> Option<&'static str> {
    // JPEG: FF D8 FF
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some("jpg");
    }
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if bytes.len() >= 8 && bytes[..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] {
        return Some("png");
    }
    // WebP: RIFF xxxx WEBP
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("webp");
    }
    None
}

/// Pixel dimensions from the image header only (no decode):
/// PNG IHDR, JPEG SOF0/1/2 segment scan, WebP VP8/VP8L/VP8X.
/// `None` when the header is truncated/unrecognised — callers
/// treat that as "unknown", never as a rejection by itself.
/// Full-scan 2026-12-18 P1 #24 (no resized variants): there is
/// no image codec in Cargo.toml, so generating thumb/card
/// variants is NOT done here — hand-rolling a JPEG/PNG decoder
/// would be a security liability. What this enables safely is
/// rejecting decompression-bomb dimensions (a 5 MB file claiming
/// 30000x30000) at upload, plus immutable caching below; real
/// variants need an `image` crate dependency + frontend srcset
/// (both outside this fix batch).
pub fn image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    match image_extension_from_bytes(bytes)? {
        "png" => {
            if bytes.len() < 24 || &bytes[12..16] != b"IHDR" {
                return None;
            }
            let w = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
            let h = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
            Some((w, h))
        }
        "jpg" => {
            // Walk marker segments: FF <marker> <len:u16be> <data>.
            let mut i = 2usize;
            while i + 4 <= bytes.len() {
                if bytes[i] != 0xFF {
                    return None;
                }
                let marker = bytes[i + 1];
                // Standalone markers (SOI/EOI/RSTn/TEM) carry no length.
                if marker == 0xD8 || marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
                    i += 2;
                    continue;
                }
                if marker == 0xDA {
                    return None; // SOS: scan data, no SOF found
                }
                let len = u16::from_be_bytes(bytes[i + 2..i + 4].try_into().ok()?) as usize;
                if len < 2 || i + 2 + len > bytes.len() {
                    return None;
                }
                if matches!(marker, 0xC0..=0xC2) {
                    // data: precision(1) height(2) width(2)
                    if len < 7 {
                        return None;
                    }
                    let h = u16::from_be_bytes(bytes[i + 5..i + 7].try_into().ok()?) as u32;
                    let w = u16::from_be_bytes(bytes[i + 7..i + 9].try_into().ok()?) as u32;
                    return Some((w, h));
                }
                i += 2 + len;
            }
            None
        }
        "webp" => {
            if bytes.len() < 30 {
                return None;
            }
            match &bytes[12..16] {
                b"VP8X" => {
                    let w =
                        1 + (bytes[24] as u32 | (bytes[25] as u32) << 8 | (bytes[26] as u32) << 16);
                    let h =
                        1 + (bytes[27] as u32 | (bytes[28] as u32) << 8 | (bytes[29] as u32) << 16);
                    Some((w, h))
                }
                b"VP8L" => {
                    if bytes[20] != 0x2F {
                        return None;
                    }
                    let bits = u32::from_le_bytes(bytes[21..25].try_into().ok()?);
                    let w = 1 + (bits & 0x3FFF);
                    let h = 1 + ((bits >> 14) & 0x3FFF);
                    Some((w, h))
                }
                b"VP8 " => {
                    if bytes[23..26] != [0x9D, 0x01, 0x2A] {
                        return None;
                    }
                    let w = u16::from_le_bytes(bytes[26..28].try_into().ok()?) as u32 & 0x3FFF;
                    let h = u16::from_le_bytes(bytes[28..30].try_into().ok()?) as u32 & 0x3FFF;
                    Some((w, h))
                }
                _ => None,
            }
        }
        _ => None,
    }
}

/// Generous dimension ceiling for seller/KYC images: a phone
/// photo is ~4000x3000 (12 MP); 10000 px per side / 50 MP total
/// rejects decompression bombs without touching real uploads.
pub fn image_dimensions_ok(bytes: &[u8]) -> bool {
    match image_dimensions(bytes) {
        Some((w, h)) => {
            w > 0 && h > 0 && w <= 10_000 && h <= 10_000 && (w as u64) * (h as u64) <= 50_000_000
        }
        None => true,
    }
}

/// Detect a verification-video format from its MAGIC BYTES (KYC,
/// 2026-11-29). The multipart `Content-Type` is attacker-controlled, so
/// it must never be the only check — exactly like images above.
/// MP4: bytes 4–7 are `ftyp` (box size at 0–3). WebM: EBML header
/// `1A 45 DF A3`. Returns the extension, or `None`.
pub fn video_extension_from_bytes(bytes: &[u8]) -> Option<&'static str> {
    // WebM / Matroska: EBML header.
    if bytes.len() >= 4 && bytes[..4] == [0x1A, 0x45, 0xDF, 0xA3] {
        return Some("webm");
    }
    // MP4: 4-byte box size, then "ftyp".
    if bytes.len() >= 8 && &bytes[4..8] == b"ftyp" {
        return Some("mp4");
    }
    None
}

/// MIME type for a stored video extension.
pub fn mime_for_video_extension(ext: &str) -> &'static str {
    match ext {
        "webm" => "video/webm",
        _ => "video/mp4",
    }
}

/// MIME type for a stored extension (inverse of [`image_extension`]).
pub fn mime_for_extension(ext: &str) -> &'static str {
    match ext {
        "png" => "image/png",
        "webp" => "image/webp",
        _ => "image/jpeg",
    }
}

/// Public URL at which a stored file is served.
pub fn upload_url(filename: &str) -> String {
    format!("/uploads/{filename}")
}

/// Filesystem path of a stored file.
pub fn upload_path(filename: &str) -> PathBuf {
    PathBuf::from(UPLOAD_DIR).join(filename)
}

/// A served filename is safe only when it is a plain `<uuid>.<ext>` name:
/// no separators, no `..`, only alphanumerics plus `-`, `_`, `.`.
/// Anything else is rejected before it touches the filesystem.
pub fn is_safe_upload_filename(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && !name.contains("..")
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

/// Remove one locally stored product image by its public URL
/// (`/uploads/<uuid>.<ext>`), best-effort: every error is swallowed,
/// a missing file is not a failure of the caller. Remote URLs (e.g.
/// Hugging Face) and anything that is not a safe flat filename are
/// ignored — only files this service stored under `uploads/` are ever
/// deleted, and only by their server-generated basename, so a crafted
/// URL cannot escape the directory. (Loop 14: account delete must not
/// leave the seller's product images behind on disk.)
pub fn remove_local_upload(url: &str) {
    remove_local_upload_in(url, std::path::Path::new(UPLOAD_DIR));
}

fn remove_local_upload_in(url: &str, upload_dir: &std::path::Path) {
    let Some(name) = url.strip_prefix("/uploads/") else {
        return;
    };
    if !is_safe_upload_filename(name) {
        return;
    }
    let _ = std::fs::remove_file(upload_dir.join(name));
    // Resized variants (when a codec lands, P1 #24) will live
    // beside the original as `<stem>-thumb.<ext>` /
    // `<stem>-card.<ext>`; deleting the original must not orphan
    // them. Missing variant files are fine (best-effort).
    if let Some((stem, ext)) = name.rsplit_once('.') {
        for variant in ["thumb", "card"] {
            let variant_name = format!("{stem}-{variant}.{ext}");
            if is_safe_upload_filename(&variant_name) {
                let _ = std::fs::remove_file(upload_dir.join(variant_name));
            }
        }
    }
}

/// Remove a store's whole KYC directory (`uploads/kyc/<store_id>`),
/// including superseded documents, best-effort like
/// [`remove_local_upload`]. `store_id` must be a plain id
/// (server-generated UUIDs only): anything with a separator or `..`
/// is refused, so the removal can never escape `uploads/kyc/`.
/// (Loop 14: KYC files survived account delete.)
pub fn remove_kyc_store_dir(store_id: &str) {
    remove_kyc_store_dir_in(store_id, std::path::Path::new(KYC_UPLOAD_DIR));
}

fn remove_kyc_store_dir_in(store_id: &str, kyc_dir: &std::path::Path) {
    if store_id.is_empty()
        || store_id.len() > 64
        || store_id.contains("..")
        || store_id.contains('/')
        || store_id.contains('\\')
        || !store_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return;
    }
    let _ = std::fs::remove_dir_all(kyc_dir.join(store_id));
}

/// Strip image metadata (EXIF/GPS, XMP, text/comment chunks) and
/// any payload appended after the image end, without decoding
/// (hacker batch C). Sellers photographing products at home were
/// leaking precise GPS/device data in files served publicly with
/// a 1-year immutable cache. Container-level surgery only:
/// - JPEG: drop APP1 (EXIF/XMP), APP13 (Photoshop IRB) and COM
///   segments; keep JFIF/ICC/Adobe and all scan data; truncate
///   after EOI.
/// - PNG: drop eXIf/tEXt/zTXt/iTXt/tIME chunks; truncate after
///   IEND. (CRC bytes of kept chunks are copied verbatim.)
/// - WebP: drop EXIF/XMP chunks, clear their VP8X feature bits,
///   rebuild the RIFF size; truncate past the RIFF payload.
///
/// A malformed container is returned unchanged (the magic-byte +
/// dimension gates already ran; this must never corrupt a file
/// it does not understand).
pub fn strip_image_metadata(bytes: &[u8]) -> Vec<u8> {
    match image_extension_from_bytes(bytes) {
        Some("jpg") => strip_jpeg(bytes).unwrap_or_else(|| bytes.to_vec()),
        Some("png") => strip_png(bytes).unwrap_or_else(|| bytes.to_vec()),
        Some("webp") => strip_webp(bytes).unwrap_or_else(|| bytes.to_vec()),
        _ => bytes.to_vec(),
    }
}

fn strip_jpeg(bytes: &[u8]) -> Option<Vec<u8>> {
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(&bytes[..2]);
    let mut i = 2usize;
    loop {
        // Marker: FF, optional FF padding, marker byte.
        if i + 1 >= bytes.len() || bytes[i] != 0xFF {
            return None;
        }
        let mut j = i + 1;
        while j < bytes.len() && bytes[j] == 0xFF {
            j += 1;
        }
        if j >= bytes.len() {
            return None;
        }
        let marker = bytes[j];
        if marker == 0xD9 {
            // EOI: keep it, drop everything appended after.
            out.extend_from_slice(&[0xFF, 0xD9]);
            return Some(out);
        }
        if marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
            out.extend_from_slice(&[0xFF, marker]);
            i = j + 1;
            continue;
        }
        if j + 3 > bytes.len() {
            return None;
        }
        let len = u16::from_be_bytes([bytes[j + 1], bytes[j + 2]]) as usize;
        if len < 2 || j + 1 + len > bytes.len() {
            return None;
        }
        let seg_end = j + 1 + len;
        // APP1 = EXIF/XMP, APP13 = Photoshop IRB, COM = comment.
        let drop = matches!(marker, 0xE1 | 0xED | 0xFE);
        if !drop {
            out.extend_from_slice(&bytes[i..seg_end]);
        }
        i = seg_end;
        if marker == 0xDA {
            // SOS: entropy-coded scan follows. Copy until the next
            // real marker (FF followed by non-00, non-RST), then
            // resume segment parsing there (progressive JPEGs
            // have several scans).
            let start = i;
            let mut k = i;
            loop {
                if k + 1 >= bytes.len() {
                    return None;
                }
                if bytes[k] == 0xFF {
                    let next = bytes[k + 1];
                    if next != 0x00 && !(0xD0..=0xD7).contains(&next) {
                        break;
                    }
                    k += 2;
                } else {
                    k += 1;
                }
            }
            out.extend_from_slice(&bytes[start..k]);
            i = k;
        }
    }
}

fn strip_png(bytes: &[u8]) -> Option<Vec<u8>> {
    if bytes.len() < 8 || bytes[..8] != [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(&bytes[..8]);
    let mut i = 8usize;
    loop {
        if i + 12 > bytes.len() {
            return None;
        }
        let len = u32::from_be_bytes(bytes[i..i + 4].try_into().ok()?) as usize;
        let kind = &bytes[i + 4..i + 8];
        let end = i.checked_add(12)?.checked_add(len)?;
        if end > bytes.len() {
            return None;
        }
        let drop = matches!(kind, b"eXIf" | b"tEXt" | b"zTXt" | b"iTXt" | b"tIME");
        if !drop {
            out.extend_from_slice(&bytes[i..end]);
        }
        i = end;
        if kind == b"IEND" {
            // Truncate anything appended after IEND.
            return Some(out);
        }
    }
}

fn strip_webp(bytes: &[u8]) -> Option<Vec<u8>> {
    if bytes.len() < 12 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return None;
    }
    let riff_len = u32::from_le_bytes(bytes[4..8].try_into().ok()?) as usize;
    let payload_end = (8 + riff_len).min(bytes.len());
    let mut chunks: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 12usize;
    while i + 8 <= payload_end {
        let kind = &bytes[i..i + 4];
        let len = u32::from_le_bytes(bytes[i + 4..i + 8].try_into().ok()?) as usize;
        let data_end = i.checked_add(8)?.checked_add(len)?;
        if data_end > payload_end {
            return None;
        }
        let padded_end = data_end + (len % 2);
        if !matches!(kind, b"EXIF" | b"XMP ") {
            let mut chunk = bytes[i..padded_end.min(payload_end)].to_vec();
            if kind == b"VP8X" && chunk.len() > 8 {
                // Clear EXIF (0x08) and XMP (0x04) feature bits.
                chunk[8] &= !(0x08 | 0x04);
            }
            chunks.extend_from_slice(&chunk);
        }
        i = padded_end;
    }
    if i != payload_end && payload_end - i >= 8 {
        return None;
    }
    let mut out = Vec::with_capacity(12 + chunks.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&((4 + chunks.len()) as u32).to_le_bytes());
    out.extend_from_slice(b"WEBP");
    out.extend_from_slice(&chunks);
    Some(out)
}

/// `GET /uploads/:file` — serve a stored product image by its filename.
pub async fn serve_upload(Path(file): Path<String>) -> impl IntoResponse {
    if !is_safe_upload_filename(&file) {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    }
    let ext = file.rsplit('.').next().unwrap_or("");
    if image_extension(&format!("image/{ext}")).is_none() {
        // Unknown extension: never serve it (stored files are only
        // jpg/png/webp, so anything else cannot be ours).
        return (StatusCode::NOT_FOUND, "not found").into_response();
    }
    match tokio::fs::read(upload_path(&file)).await {
        Ok(bytes) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, mime_for_extension(ext)),
                // A stored file must never execute as a page/script even
                // if its bytes were smuggled past validation: no sniffing,
                // sandboxed if ever navigated to directly, inline only.
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                (header::CONTENT_SECURITY_POLICY, "sandbox"),
                (header::CONTENT_DISPOSITION, "inline"),
                // Filenames are server-minted UUIDs: the bytes at
                // a URL never change, so browsers/CDN may cache
                // forever (P1 #24 perf tail — repeat card views
                // stop re-downloading full-size originals).
                (header::CACHE_CONTROL, "public, max-age=31536000, immutable"),
            ],
            Bytes::from(bytes),
        )
            .into_response(),
        Err(_) => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extension_mapping() {
        assert_eq!(image_extension("image/jpeg"), Some("jpg"));
        assert_eq!(image_extension("image/jpg"), Some("jpg"));
        assert_eq!(image_extension("image/png"), Some("png"));
        assert_eq!(image_extension("image/webp"), Some("webp"));
        assert_eq!(image_extension("image/gif"), None);
        assert_eq!(image_extension("text/plain"), None);
        assert_eq!(image_extension("IMAGE/PNG"), Some("png"));
        assert_eq!(image_extension(""), None);
    }

    #[test]
    fn magic_bytes_detection() {
        // Real signatures.
        assert_eq!(
            image_extension_from_bytes(&[0xFF, 0xD8, 0xFF, 0xE0, 0, 0]),
            Some("jpg")
        );
        assert_eq!(
            image_extension_from_bytes(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
            Some("png")
        );
        assert_eq!(
            image_extension_from_bytes(b"RIFF\x24\x00\x00\x00WEBP"),
            Some("webp")
        );
        // Attacker payloads labelled as images must NOT match.
        assert_eq!(
            image_extension_from_bytes(b"<script>alert(1)</script>"),
            None
        );
        assert_eq!(image_extension_from_bytes(b"<!DOCTYPE html><html>"), None);
        assert_eq!(image_extension_from_bytes(b"#!/bin/sh\necho hi"), None);
        assert_eq!(image_extension_from_bytes(b"GIF89a"), None);
        assert_eq!(image_extension_from_bytes(&[]), None);
        // Truncated PNG signature is not a PNG.
        assert_eq!(image_extension_from_bytes(&[0x89, 0x50, 0x4E]), None);
    }

    #[test]
    fn video_magic_bytes_detection() {
        // Real signatures: MP4 (box size + ftyp) and WebM (EBML header).
        assert_eq!(
            video_extension_from_bytes(&[
                0, 0, 0, 24, b'f', b't', b'y', b'p', b'i', b's', b'o', b'm'
            ]),
            Some("mp4")
        );
        assert_eq!(
            video_extension_from_bytes(&[0x1A, 0x45, 0xDF, 0xA3, 0x01, 0x00, 0x00, 0x00]),
            Some("webm")
        );
        // Attacker payloads and images must NOT match as video.
        assert_eq!(
            video_extension_from_bytes(b"<script>alert(1)</script>"),
            None
        );
        assert_eq!(video_extension_from_bytes(b"GIF89a"), None);
        assert_eq!(
            video_extension_from_bytes(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
            None
        );
        assert_eq!(video_extension_from_bytes(&[]), None);
        // Truncated ftyp box is not an MP4.
        assert_eq!(video_extension_from_bytes(&[0, 0, 0, 24, b'f', b't']), None);
        assert_eq!(mime_for_video_extension("mp4"), "video/mp4");
        assert_eq!(mime_for_video_extension("webm"), "video/webm");
    }

    #[test]
    fn filename_safety() {
        assert!(is_safe_upload_filename(
            "550e8400-e29b-41d4-a716-446655440000.png"
        ));
        assert!(!is_safe_upload_filename("../nook.db"));
        assert!(!is_safe_upload_filename("a/b.png"));
        assert!(!is_safe_upload_filename("a\\b.png"));
        // "evil.sh" is path-safe (no traversal) but never served: the
        // extension check in serve_upload rejects non-image extensions.
        assert!(is_safe_upload_filename("evil.sh"));
        assert!(!is_safe_upload_filename(""));
    }

    #[test]
    fn upload_url_shape() {
        assert_eq!(upload_url("abc123.jpg"), "/uploads/abc123.jpg");
    }

    #[test]
    fn remove_local_upload_only_touches_safe_flat_names() {
        // Loop 14: account delete must remove stored product images
        // without ever escaping `uploads/`.
        let dir = std::env::temp_dir().join(format!("nook-rm-upload-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let keep = dir.join("keep.webp");
        std::fs::write(&keep, b"x").unwrap();
        let victim = dir.join("abc-123.webp");
        std::fs::write(&victim, b"x").unwrap();
        // Local URL → removed.
        remove_local_upload_in("/uploads/abc-123.webp", &dir);
        assert!(!victim.exists());
        // Remote URL → untouched; traversal / separator → untouched.
        remove_local_upload_in("https://huggingface.co/x/abc-123.webp", &dir);
        remove_local_upload_in("/uploads/../keep.webp", &dir);
        remove_local_upload_in("/uploads/sub/keep.webp", &dir);
        remove_local_upload_in("/uploads/keep.webp", &dir);
        assert!(!keep.exists(), "direct safe name must still be removed");
        // Missing file is not an error (idempotent second call).
        remove_local_upload_in("/uploads/abc-123.webp", &dir);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn image_dimensions_from_headers() {
        // PNG IHDR 800x600.
        let mut png = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        png.extend_from_slice(&[0, 0, 0, 13]);
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&800u32.to_be_bytes());
        png.extend_from_slice(&600u32.to_be_bytes());
        assert_eq!(image_dimensions(&png), Some((800, 600)));
        assert!(image_dimensions_ok(&png));
        // Decompression bomb header: 30000x30000.
        let mut bomb = png.clone();
        bomb[16..20].copy_from_slice(&30_000u32.to_be_bytes());
        bomb[20..24].copy_from_slice(&30_000u32.to_be_bytes());
        assert!(!image_dimensions_ok(&bomb));
        // JPEG: SOI, APP0, SOF0 1024x768.
        let jpg: &[u8] = &[
            0xFF, 0xD8, // SOI
            0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00, // APP0 len 4
            0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x03, 0x00, 0x04, 0x00, 0x01, 0x01, 0x11, 0x00,
        ];
        assert_eq!(image_dimensions(jpg), Some((1024, 768)));
        // WebP VP8X 640x480 (stored minus one, LE24).
        let mut webp = b"RIFF\x24\x00\x00\x00WEBPVP8X".to_vec();
        webp.extend_from_slice(&[0; 8]);
        webp.extend_from_slice(&639u32.to_le_bytes()[..3]);
        webp.extend_from_slice(&479u32.to_le_bytes()[..3]);
        assert_eq!(image_dimensions(&webp), Some((640, 480)));
        // Unknown/truncated headers are "unknown", not a rejection.
        assert_eq!(image_dimensions(b"not an image"), None);
        assert!(image_dimensions_ok(b"not an image"));
    }

    #[test]
    fn remove_local_upload_also_removes_variants() {
        let dir = std::env::temp_dir().join(format!("nook-rm-var-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        for name in ["abc-123.webp", "abc-123-thumb.webp", "abc-123-card.webp"] {
            std::fs::write(dir.join(name), b"x").unwrap();
        }
        remove_local_upload_in("/uploads/abc-123.webp", &dir);
        for name in ["abc-123.webp", "abc-123-thumb.webp", "abc-123-card.webp"] {
            assert!(!dir.join(name).exists(), "{name}");
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn remove_kyc_store_dir_only_touches_plain_store_ids() {
        // Loop 14: account delete must remove uploads/kyc/<store_id>.
        let dir = std::env::temp_dir().join(format!("nook-rm-kyc-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = "store-abc-123";
        let store_dir = dir.join(store);
        std::fs::create_dir_all(&store_dir).unwrap();
        std::fs::write(store_dir.join("doc.png"), b"x").unwrap();
        let sibling = dir.join("other-store");
        std::fs::create_dir_all(&sibling).unwrap();
        std::fs::write(sibling.join("doc.png"), b"x").unwrap();
        // Traversal ids are refused; the sibling survives.
        remove_kyc_store_dir_in("../other-store", &dir);
        remove_kyc_store_dir_in("a/b", &dir);
        assert!(sibling.join("doc.png").exists());
        // Plain id → whole directory gone.
        remove_kyc_store_dir_in(store, &dir);
        assert!(!store_dir.exists());
        assert!(sibling.exists(), "sibling store must survive");
        // Missing dir is not an error.
        remove_kyc_store_dir_in(store, &dir);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn strip_metadata_jpeg_png_webp_batch_c() {
        // JPEG: SOI, APP1 EXIF+GPS, APP0, SOS scan, EOI, appended HTML.
        let mut jpg = vec![0xFF, 0xD8];
        let exif = b"Exif\0\0GPSLatitude-GPSLongitude";
        jpg.extend_from_slice(&[0xFF, 0xE1]);
        jpg.extend_from_slice(&((exif.len() + 2) as u16).to_be_bytes());
        jpg.extend_from_slice(exif);
        jpg.extend_from_slice(&[0xFF, 0xE0, 0x00, 0x04, 0x4A, 0x46]); // APP0
        jpg.extend_from_slice(&[0xFF, 0xDA, 0x00, 0x04, 0x01, 0x02]); // SOS hdr
        jpg.extend_from_slice(&[0x11, 0xFF, 0x00, 0x22, 0xFF, 0xD0, 0x33]); // scan
        jpg.extend_from_slice(&[0xFF, 0xD9]);
        jpg.extend_from_slice(b"<script>alert(1)</script>");
        let out = strip_image_metadata(&jpg);
        assert!(!out.windows(3).any(|w| w == b"GPS"), "EXIF GPS gone");
        assert!(
            !out.windows(6).any(|w| w == b"script"),
            "appended payload gone"
        );
        assert!(out.ends_with(&[0xFF, 0xD9]));
        assert!(out.windows(2).any(|w| w == [0xFF, 0xE0]), "APP0 kept");

        // PNG: IHDR, tEXt, eXIf, IDAT, IEND, appended script.
        fn chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
            let mut c = (data.len() as u32).to_be_bytes().to_vec();
            c.extend_from_slice(kind);
            c.extend_from_slice(data);
            c.extend_from_slice(&[0, 0, 0, 0]); // CRC placeholder
            c
        }
        let mut png = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        png.extend(chunk(b"IHDR", &[0; 13]));
        png.extend(chunk(b"tEXt", b"Comment\0GPSLatitude"));
        png.extend(chunk(b"eXIf", b"GPSLongitude"));
        png.extend(chunk(b"IDAT", &[1, 2, 3]));
        png.extend(chunk(b"IEND", &[]));
        png.extend_from_slice(b"<script>x</script>");
        let out = strip_image_metadata(&png);
        assert!(!out.windows(3).any(|w| w == b"GPS"));
        assert!(!out.windows(6).any(|w| w == b"script"));
        assert!(out.windows(4).any(|w| w == b"IDAT"));

        // WebP: VP8X (EXIF+XMP bits set), VP8L, EXIF, XMP.
        fn wchunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
            let mut c = kind.to_vec();
            c.extend_from_slice(&(data.len() as u32).to_le_bytes());
            c.extend_from_slice(data);
            if data.len() % 2 == 1 {
                c.push(0);
            }
            c
        }
        let mut body = b"WEBP".to_vec();
        let mut vp8x = vec![0x0C, 0, 0, 0];
        vp8x.extend_from_slice(&[0; 6]);
        body.extend(wchunk(b"VP8X", &vp8x));
        body.extend(wchunk(b"VP8L", &[0x2F, 1, 2, 3]));
        body.extend(wchunk(b"EXIF", b"GPSLatitude"));
        body.extend(wchunk(b"XMP ", b"<x:xmpmeta>GPS</x:xmpmeta>"));
        let mut webp = b"RIFF".to_vec();
        webp.extend_from_slice(&(body.len() as u32).to_le_bytes());
        webp.extend_from_slice(&body);
        webp.extend_from_slice(b"trailing-junk");
        let out = strip_image_metadata(&webp);
        assert!(!out.windows(3).any(|w| w == b"GPS"));
        assert!(!out.windows(8).any(|w| w == b"trailing"));
        // VP8X flags cleared, RIFF size consistent.
        assert_eq!(out[20] & 0x0C, 0);
        let riff = u32::from_le_bytes(out[4..8].try_into().unwrap()) as usize;
        assert_eq!(riff + 8, out.len());

        // Malformed containers pass through unchanged.
        let junk = [0xFF, 0xD8, 0xFF, 0xE1, 0x00];
        assert_eq!(strip_image_metadata(&junk), junk.to_vec());
    }
}
