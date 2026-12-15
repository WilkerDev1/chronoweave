//! Attachment metadata, magic-byte MIME sniffing, filename safety and hashing.
//!
//! The client-declared MIME type is never trusted: active content (HTML, SVG,
//! XML, scripts) is always labelled `application/octet-stream` so it can only
//! be downloaded, never rendered inline.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::error::{CoreError, CoreResult};

/// Maximum attachment size: 25 MiB.
pub const MAX_ATTACHMENT_BYTES: usize = 25 * 1024 * 1024;
pub const MAX_FILENAME_BYTES: usize = 255;
pub const OCTET_STREAM: &str = "application/octet-stream";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachmentMeta {
    pub id: Uuid,
    pub entry_id: Uuid,
    pub name: String,
    pub mime_type: String,
    pub size: i64,
    pub sha256: String,
    pub created_at: DateTime<Utc>,
    #[serde(default)]
    pub deleted_at: Option<DateTime<Utc>>,
}

/// Lower-case hex SHA-256 digest.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// Validates an uploaded filename: strips any client path, rejects empty,
/// dot-only, over-long and control-character names.
pub fn validate_filename(raw: &str) -> CoreResult<String> {
    // Browsers may send full paths ("C:\\fakepath\\x.png"); keep the basename.
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("").trim();
    if base.is_empty() || base.chars().all(|c| c == '.') {
        return Err(CoreError::validation("name", "filename must not be empty"));
    }
    if base.len() > MAX_FILENAME_BYTES {
        return Err(CoreError::validation("name", "filename is too long"));
    }
    if base
        .chars()
        .any(|c| c.is_control() || matches!(c, '"' | '<' | '>' | '|' | '*' | '?' | ':'))
    {
        return Err(CoreError::validation(
            "name",
            "filename contains forbidden characters",
        ));
    }
    Ok(base.to_string())
}

pub fn validate_size(len: usize) -> CoreResult<()> {
    if len == 0 {
        return Err(CoreError::validation("file", "file is empty"));
    }
    if len > MAX_ATTACHMENT_BYTES {
        return Err(CoreError::validation(
            "file",
            "file exceeds the 25 MiB limit",
        ));
    }
    Ok(())
}

fn extension(name: &str) -> String {
    name.rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default()
}

/// Detects the MIME type from magic bytes (plus the extension only to refine
/// ZIP containers and safe text formats).
pub fn sniff_mime(data: &[u8], filename: &str) -> &'static str {
    let ext = extension(filename);
    let starts = |sig: &[u8]| data.starts_with(sig);
    let at = |offset: usize, sig: &[u8]| data.get(offset..offset + sig.len()) == Some(sig);

    if starts(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return "image/png";
    }
    if starts(&[0xFF, 0xD8, 0xFF]) {
        return "image/jpeg";
    }
    if starts(b"GIF87a") || starts(b"GIF89a") {
        return "image/gif";
    }
    if starts(b"RIFF") && at(8, b"WEBP") {
        return "image/webp";
    }
    if starts(b"RIFF") && at(8, b"WAVE") {
        return "audio/wav";
    }
    if at(4, b"ftyp") {
        let brand = data.get(8..12).unwrap_or_default();
        return match brand {
            b"avif" | b"avis" => "image/avif",
            b"heic" | b"heix" | b"mif1" | b"msf1" => "image/heic",
            b"M4A " => "audio/mp4",
            _ => "video/mp4",
        };
    }
    if starts(b"%PDF-") {
        return "application/pdf";
    }
    if starts(b"PK\x03\x04") {
        return match ext.as_str() {
            "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            "odt" => "application/vnd.oasis.opendocument.text",
            "ods" => "application/vnd.oasis.opendocument.spreadsheet",
            _ => "application/zip",
        };
    }
    if starts(&[0x1F, 0x8B]) {
        return "application/gzip";
    }
    if starts(b"OggS") {
        return "audio/ogg";
    }
    if starts(b"ID3") || starts(&[0xFF, 0xFB]) || starts(&[0xFF, 0xF3]) {
        return "audio/mpeg";
    }
    if starts(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return "video/webm";
    }
    // Active documents are download-only, even if renamed.
    if matches!(
        ext.as_str(),
        "html" | "htm" | "xhtml" | "svg" | "xml" | "js" | "mjs"
    ) {
        return OCTET_STREAM;
    }
    if looks_like_text(data) {
        if looks_like_markup(data) {
            return OCTET_STREAM;
        }
        return match ext.as_str() {
            "csv" => "text/csv",
            "md" | "markdown" => "text/markdown",
            "json" => "application/json",
            _ => "text/plain",
        };
    }
    OCTET_STREAM
}

fn looks_like_text(data: &[u8]) -> bool {
    let sample = &data[..data.len().min(8192)];
    let text = match std::str::from_utf8(sample) {
        Ok(t) => t,
        // A multi-byte char may be cut at the sample boundary.
        Err(e) if e.error_len().is_none() && sample.len() == 8192 => {
            std::str::from_utf8(&sample[..e.valid_up_to()]).unwrap_or("")
        }
        Err(_) => return false,
    };
    !text
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
}

fn looks_like_markup(data: &[u8]) -> bool {
    let head: String = String::from_utf8_lossy(&data[..data.len().min(1024)])
        .trim_start_matches('\u{FEFF}')
        .trim_start()
        .to_ascii_lowercase();
    [
        "<!doctype html",
        "<html",
        "<head",
        "<body",
        "<svg",
        "<?xml",
        "<script",
        "<!--",
        "<iframe",
        "<meta",
        "<object",
        "<embed",
        "<style",
    ]
    .iter()
    .any(|p| head.starts_with(p))
}

/// How a UI should preview an attachment.
pub fn preview_kind(mime: &str) -> &'static str {
    match mime {
        "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/avif" => "image",
        "application/pdf" => "pdf",
        "text/plain" | "text/csv" | "text/markdown" => "text",
        m if m.starts_with("audio/") => "audio",
        m if m.starts_with("video/") => "video",
        _ => "download",
    }
}

/// Whether a type is safe to serve with `Content-Disposition: inline`.
pub fn is_inline_safe(mime: &str) -> bool {
    matches!(
        preview_kind(mime),
        "image" | "pdf" | "text" | "audio" | "video"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sniffs_magic_bytes() {
        assert_eq!(
            sniff_mime(
                &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0],
                "x.bin"
            ),
            "image/png"
        );
        assert_eq!(
            sniff_mime(&[0xFF, 0xD8, 0xFF, 0xE0], "photo.png"),
            "image/jpeg"
        );
        assert_eq!(sniff_mime(b"GIF89a....", "a"), "image/gif");
        assert_eq!(sniff_mime(b"RIFF\0\0\0\0WEBPVP8 ", "a"), "image/webp");
        assert_eq!(sniff_mime(b"\0\0\0\x1cftypavif", "a"), "image/avif");
        assert_eq!(sniff_mime(b"%PDF-1.7\n", "doc.txt"), "application/pdf");
        assert_eq!(
            sniff_mime(b"PK\x03\x04rest", "report.docx"),
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        );
        assert_eq!(sniff_mime(b"hello world\n", "notes.txt"), "text/plain");
        assert_eq!(sniff_mime(b"a,b\n1,2\n", "data.csv"), "text/csv");
        assert_eq!(
            sniff_mime(b"<svg onload=alert(1)>", "pic.txt"),
            OCTET_STREAM
        );
        assert_eq!(sniff_mime(b"plain", "page.html"), OCTET_STREAM);
        assert_eq!(
            sniff_mime("\u{FEFF}  <HTML><body>x".as_bytes(), "a.txt"),
            OCTET_STREAM
        );
        for markup in [
            "<!-- x --><b>",
            "<body onload=x>",
            "<iframe src=x>",
            "<meta http-equiv>",
            "<object data=x>",
        ] {
            assert_eq!(
                sniff_mime(markup.as_bytes(), "n.txt"),
                OCTET_STREAM,
                "{markup}"
            );
        }
        assert_eq!(sniff_mime("\u{FEFF}hola".as_bytes(), "n.txt"), "text/plain");
        assert_eq!(sniff_mime(&[0, 1, 2, 3, 0xFE], "blob"), OCTET_STREAM);
    }

    #[test]
    fn filenames_are_sanitised() {
        assert_eq!(
            validate_filename("C:\\fakepath\\shot.png").unwrap(),
            "shot.png"
        );
        assert_eq!(validate_filename("../../etc/passwd").unwrap(), "passwd");
        assert!(validate_filename("..").is_err());
        assert!(validate_filename("   ").is_err());
        assert!(validate_filename("a\u{0}b").is_err());
        assert!(validate_filename(&"a".repeat(300)).is_err());
        assert!(validate_size(MAX_ATTACHMENT_BYTES + 1).is_err());
        assert!(validate_size(0).is_err());
    }

    #[test]
    fn sha256_matches_known_vector() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
