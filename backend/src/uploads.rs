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
}
