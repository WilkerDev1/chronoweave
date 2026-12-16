//! Accent palettes, density and WCAG contrast helpers.
//!
//! The web theme engine (`apps/web/src/lib/theme.ts`) derives every
//! `--cw-primary*` role from the same presets and the same tone rule; the
//! server only needs the resolved **dark** accent, which Wear OS paints on a
//! pure black (OLED) background for the active arc.

use crate::error::{CoreError, CoreResult};
use crate::models::normalize_hex_color;

pub const ACCENT_COPPER_EMBER: &str = "copper_ember";
pub const ACCENT_CUSTOM: &str = "custom";
/// `(key, light primary, dark primary)` of the curated palettes.
pub const ACCENT_PRESETS: [(&str, &str, &str); 5] = [
    (ACCENT_COPPER_EMBER, "#943B20", "#FFAF91"),
    ("mineral_sage", "#42634F", "#A7D0B3"),
    ("warm_ochre", "#765500", "#EBC364"),
    ("deep_baltic", "#005F64", "#83D5D8"),
    ("espresso_clay", "#69483F", "#E4BDB1"),
];
/// Copper Ember dark accent: the validated fallback for watches.
pub const FALLBACK_ACCENT_DARK_HEX: &str = "#FFAF91";
/// Minimum contrast of the watch accent against `#000000`.
pub const WEAR_ACCENT_MIN_CONTRAST: f64 = 5.0;

pub const DENSITY_COMFORTABLE: &str = "comfortable";
pub const DENSITIES: [&str; 2] = [DENSITY_COMFORTABLE, "compact"];

/// Validates an `accent_preset` value (a curated key or `custom`).
pub fn validate_accent_preset(preset: &str) -> CoreResult<()> {
    if preset == ACCENT_CUSTOM || ACCENT_PRESETS.iter().any(|(k, _, _)| *k == preset) {
        Ok(())
    } else {
        Err(CoreError::validation(
            "accent_preset",
            "must be copper_ember, mineral_sage, warm_ochre, deep_baltic, espresso_clay or custom",
        ))
    }
}

pub fn validate_density(density: &str) -> CoreResult<()> {
    if DENSITIES.contains(&density) {
        Ok(())
    } else {
        Err(CoreError::validation(
            "density",
            "must be comfortable or compact",
        ))
    }
}

/// Parses `#RRGGBB` into sRGB bytes.
pub fn parse_hex(hex: &str) -> Option<(u8, u8, u8)> {
    let h = hex.trim().strip_prefix('#')?;
    if h.len() != 6 || !h.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let v = u32::from_str_radix(h, 16).ok()?;
    Some(((v >> 16) as u8, (v >> 8) as u8, v as u8))
}

pub fn to_hex((r, g, b): (u8, u8, u8)) -> String {
    format!("#{r:02X}{g:02X}{b:02X}")
}

/// WCAG 2.x relative luminance.
pub fn relative_luminance((r, g, b): (u8, u8, u8)) -> f64 {
    let ch = |c: u8| {
        let c = f64::from(c) / 255.0;
        if c <= 0.039_28 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b)
}

/// WCAG contrast ratio (1–21).
pub fn contrast_ratio(a: (u8, u8, u8), b: (u8, u8, u8)) -> f64 {
    let (la, lb) = (relative_luminance(a), relative_luminance(b));
    let (hi, lo) = if la > lb { (la, lb) } else { (lb, la) };
    (hi + 0.05) / (lo + 0.05)
}

fn rgb_to_hsl((r, g, b): (u8, u8, u8)) -> (f64, f64, f64) {
    let (r, g, b) = (
        f64::from(r) / 255.0,
        f64::from(g) / 255.0,
        f64::from(b) / 255.0,
    );
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let l = (max + min) / 2.0;
    let d = max - min;
    if d == 0.0 {
        return (0.0, 0.0, l);
    }
    let s = d / (1.0 - (2.0 * l - 1.0).abs());
    let h = if max == r {
        60.0 * (((g - b) / d).rem_euclid(6.0))
    } else if max == g {
        60.0 * ((b - r) / d + 2.0)
    } else {
        60.0 * ((r - g) / d + 4.0)
    };
    (h, s.clamp(0.0, 1.0), l)
}

fn hsl_to_rgb(h: f64, s: f64, l: f64) -> (u8, u8, u8) {
    let c = (1.0 - (2.0 * l - 1.0).abs()) * s;
    let hp = h.rem_euclid(360.0) / 60.0;
    let x = c * (1.0 - (hp.rem_euclid(2.0) - 1.0).abs());
    let (r1, g1, b1) = match hp as u32 {
        0 => (c, x, 0.0),
        1 => (x, c, 0.0),
        2 => (0.0, c, x),
        3 => (0.0, x, c),
        4 => (x, 0.0, c),
        _ => (c, 0.0, x),
    };
    let m = l - c / 2.0;
    let to = |v: f64| ((v + m) * 255.0).round().clamp(0.0, 255.0) as u8;
    (to(r1), to(g1), to(b1))
}

/// Dark-mode tone of a custom seed (same rule as `theme.ts`): keep hue and
/// saturation, move lightness to 78 % and keep lightening until the accent
/// reaches `min_contrast` against `background`.
pub fn derive_dark_accent(seed: &str, background: &str, min_contrast: f64) -> Option<String> {
    let rgb = parse_hex(seed)?;
    let bg = parse_hex(background)?;
    let (h, s, _) = rgb_to_hsl(rgb);
    let s = s.min(0.9);
    let mut l: f64 = 0.78;
    while l <= 0.981 {
        let c = hsl_to_rgb(h, s, l);
        if contrast_ratio(c, bg) >= min_contrast {
            return Some(to_hex(c));
        }
        l += 0.02;
    }
    None
}

/// The accent a watch paints on black: the preset's dark tone, or the custom
/// seed's dark tone when it reaches 5:1 on `#000000`; Copper Ember otherwise.
pub fn resolve_wear_accent_dark_hex(preset: Option<&str>, custom_hex: Option<&str>) -> String {
    let black = (0, 0, 0);
    let ok = |hex: &str| {
        parse_hex(hex).is_some_and(|c| contrast_ratio(c, black) >= WEAR_ACCENT_MIN_CONTRAST)
    };
    let resolved = match preset.unwrap_or(ACCENT_COPPER_EMBER) {
        ACCENT_CUSTOM => custom_hex
            .and_then(|h| normalize_hex_color("custom_accent_hex", h).ok())
            .and_then(|h| derive_dark_accent(&h, "#000000", WEAR_ACCENT_MIN_CONTRAST)),
        key => ACCENT_PRESETS
            .iter()
            .find(|(k, _, _)| *k == key)
            .map(|(_, _, dark)| (*dark).to_string()),
    };
    resolved
        .filter(|h| ok(h))
        .unwrap_or_else(|| FALLBACK_ACCENT_DARK_HEX.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contrast_matches_wcag_reference_values() {
        let white = (255, 255, 255);
        let black = (0, 0, 0);
        assert!((contrast_ratio(white, black) - 21.0).abs() < 1e-9);
        assert!((contrast_ratio(white, white) - 1.0).abs() < 1e-9);
        // #767676 is the classic 4.54:1 grey on white.
        assert!((contrast_ratio(parse_hex("#767676").unwrap(), white) - 4.54).abs() < 0.01);
    }

    #[test]
    fn every_preset_passes_on_black_and_white() {
        for (key, light, dark) in ACCENT_PRESETS {
            let l = parse_hex(light).unwrap();
            let d = parse_hex(dark).unwrap();
            assert!(contrast_ratio(l, (255, 255, 255)) >= 4.5, "{key} light");
            assert!(contrast_ratio(d, (0, 0, 0)) >= 5.0, "{key} dark");
            assert_eq!(resolve_wear_accent_dark_hex(Some(key), None), dark);
        }
    }

    #[test]
    fn wear_accent_falls_back_to_copper() {
        assert_eq!(resolve_wear_accent_dark_hex(None, None), "#FFAF91");
        assert_eq!(resolve_wear_accent_dark_hex(Some("neon"), None), "#FFAF91");
        assert_eq!(
            resolve_wear_accent_dark_hex(Some("custom"), None),
            "#FFAF91"
        );
        assert_eq!(
            resolve_wear_accent_dark_hex(Some("custom"), Some("blue")),
            "#FFAF91"
        );
        for seed in [
            "#000000", "#FFFFFF", "#808080", "#0000FF", "#FF0000", "#00FF00", "#1A237E",
        ] {
            let hex = resolve_wear_accent_dark_hex(Some("custom"), Some(seed));
            let c = parse_hex(&hex).unwrap();
            assert!(contrast_ratio(c, (0, 0, 0)) >= 5.0, "{seed} -> {hex}");
        }
        // A light custom seed keeps its hue.
        let teal = resolve_wear_accent_dark_hex(Some("custom"), Some("#00897B"));
        let (r, g, b) = parse_hex(&teal).unwrap();
        assert!(g > r && b > r, "{teal}");
    }

    #[test]
    fn presets_and_density_validate() {
        assert!(validate_accent_preset("deep_baltic").is_ok());
        assert!(validate_accent_preset("custom").is_ok());
        assert!(validate_accent_preset("Deep Baltic").is_err());
        assert!(validate_density("compact").is_ok());
        assert!(validate_density("cozy").is_err());
    }
}
