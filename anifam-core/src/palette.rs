//! Poster palette extraction: fetch a poster image and derive the theme
//! accent from it, exactly the way ytm-rs does (Round 41).
//!
//! The renderer cannot do this itself — the cover CDN sends no CORS headers,
//! so a canvas readback is tainted and sampling falls back to a fixed
//! per-title palette (see `accent.js`). Rust has no such restriction: it
//! fetches the bytes, decodes the image and runs ytm-rs's `art::analyse`
//! (ytm-rs-local `src/art.rs`): vivid pixels are scored only where colour is
//! visible, bucketed into 12 hue sectors, and the strongest hue's
//! score-weighted mean is lifted for use on a dark UI. Greyscale posters
//! get a neutral accent — no hue is invented. The JS fallback in
//! `accent.js` mirrors this math so both paths agree.
//!
//! `dominant` is kept as the accent's alias for older callers; `brightness`
//! (mean luma 0..1) feeds the backdrop's bright-art dimming, and `colour`
//! (0..1 colourfulness) is ytm-rs's tint-pull scale.

use serde::Serialize;
use std::sync::OnceLock;
use std::time::Duration;

/// The poster's colours, as `#rrggbb` hex, plus backdrop metadata.
#[derive(Debug, Clone, Serialize)]
pub struct Palette {
    /// The cover accent (ytm-rs `readable(analyse().accent)`).
    pub dominant: String,
    /// Same colour, named for what it is.
    pub accent: String,
    pub colours: Vec<String>,
    /// Mean luma of the poster, 0..1 (ytm-rs `Art::brightness`).
    pub brightness: f32,
    /// How much colour the poster carries, 0..1 (ytm-rs `Look::colour`).
    pub colour: f32,
}

const MAX_BYTES: u64 = 20 * 1024 * 1024;
/// ytm-rs analyses a 64x64 centre-square crop of the cover (`art::SIZE`).
const SIZE: u32 = 64;
/// A pixel scores into the vivid bucket above this (art.rs VIVID_SCORE).
const VIVID_SCORE: f32 = 0.05;
/// The bucket only picks the accent if it holds this share of the cover.
const VIVID_SHARE: f32 = 0.015;
/// The vivid bucket is split into this many hue sectors (30 degrees each).
const HUE_BINS: usize = 12;
/// The least luma a lifted accent has (art.rs ACCENT_LUMA).
const ACCENT_LUMA: f32 = 90.0;
/// Below this much colour a cover counts as greyscale (art.rs GREYSCALE).
const GREYSCALE: f32 = 0.05;

/// The palette client is separate from the API client: posters come from
/// image CDNs, not the API mirrors, and a browser-like UA is what those
/// hosts expect from an image fetch.
fn palette_client() -> &'static reqwest::blocking::Client {
    static CLIENT: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::blocking::Client::builder()
            .user_agent(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
                 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            )
            .timeout(Duration::from_secs(15))
            .build()
            .expect("failed to build palette HTTP client")
    })
}

/// Fetch `url`, decode it and return its accent palette.
///
/// Fails (rather than guessing) on a bad URL, a non-2xx status, or an
/// oversized/undecodable body — the caller falls back to the per-title
/// palette in that case. A decodable poster always yields a palette:
/// greyscale posters get ytm-rs's neutral accent.
pub fn poster_palette(url: &str) -> Result<Palette, String> {
    let url = url.trim();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("poster_palette: only http(s) URLs".to_string());
    }
    let resp = palette_client()
        .get(url)
        .send()
        .map_err(|e| format!("poster fetch failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("poster fetch failed: HTTP {status}"));
    }
    // Reject an oversized poster from its Content-Length before
    // downloading the whole body into memory; the length check after
    // the read stays for servers that do not declare one.
    if resp.content_length().is_some_and(|len| len > MAX_BYTES) {
        return Err("poster too large".to_string());
    }
    let bytes = resp
        .bytes()
        .map_err(|e| format!("poster read failed: {e}"))?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("poster too large".to_string());
    }
    let img = image::load_from_memory(&bytes).map_err(|e| format!("poster decode failed: {e}"))?;
    Ok(analyse_image(&img))
}

/// ytm-rs `process_rgb` + `analyse` + `readable`, minus the backdrop blur:
/// centre-square crop (posters are portrait; the sleeve crop is what the
/// eye reads as the cover), resize to 64x64, then the accent pass.
pub fn analyse_image(img: &image::DynamicImage) -> Palette {
    let rgb8 = img.to_rgb8();
    let (w, h) = rgb8.dimensions();
    let side = w.min(h).max(1);
    let view = image::imageops::crop_imm(&rgb8, (w - side) / 2, (h - side) / 2, side, side);
    let small = image::imageops::resize(&*view, SIZE, SIZE, image::imageops::FilterType::Triangle);
    analyse(&small)
}

fn smoothstep(a: f32, b: f32, x: f32) -> f32 {
    let t = ((x - a) / (b - a)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// Which of the 12 hue sectors a pixel with chroma falls in (art.rs).
fn hue_bin(rgb: [f32; 3], max: f32, min: f32) -> usize {
    let d = max - min;
    let h = if max == rgb[0] {
        ((rgb[1] - rgb[2]) / d).rem_euclid(6.0)
    } else if max == rgb[1] {
        (rgb[2] - rgb[0]) / d + 2.0
    } else {
        (rgb[0] - rgb[1]) / d + 4.0
    };
    ((h / 6.0 * HUE_BINS as f32) as usize).min(HUE_BINS - 1)
}

/// Raise brightness so the colour reads on a dark UI, gain-capped (art.rs).
fn lift(c: [f32; 3], gain_cap: f32) -> [u8; 3] {
    let max = c[0].max(c[1]).max(c[2]).max(1.0);
    let k = (220.0 / max).clamp(1.0, gain_cap);
    [
        (c[0] * k).min(255.0) as u8,
        (c[1] * k).min(255.0) as u8,
        (c[2] * k).min(255.0) as u8,
    ]
}

/// The accent as the UI shows it: washed toward white until its luma
/// reaches ACCENT_LUMA, so pure blue still reads on dark (art.rs).
fn readable(c: [u8; 3]) -> [u8; 3] {
    let c = c.map(f32::from);
    let l = 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
    let t = ((ACCENT_LUMA - l) / (255.0 - l)).clamp(0.0, 1.0);
    c.map(|v| (v + (255.0 - v) * t) as u8)
}

/// The accent and colourfulness of a 64x64 cover (art.rs `analyse`).
fn analyse(img: &image::RgbImage) -> Palette {
    let (mut sum, mut n) = ([0.0f32; 3], 0.0f32);
    // The vivid bucket, split by hue: each bin holds score-weighted RGB,
    // the weight and the count.
    let (mut chroma, mut bins, mut bucket_n) = (0.0f32, [[0.0f32; 5]; HUE_BINS], 0.0f32);
    let mut brightness = 0.0f32;
    for p in img.pixels() {
        let rgb = [p[0] as f32 / 255.0, p[1] as f32 / 255.0, p[2] as f32 / 255.0];
        for c in 0..3 {
            sum[c] += rgb[c];
        }
        n += 1.0;
        brightness += 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
        let (max, min) = (
            rgb[0].max(rgb[1]).max(rgb[2]),
            rgb[0].min(rgb[1]).min(rgb[2]),
        );
        chroma += max - min;
        // Favour saturated, mid-to-bright pixels — only bright enough that
        // the colour could be seen at a glance.
        if max <= 0.45 {
            continue;
        }
        let sat = (max - min) / max;
        let score = sat * sat * (1.0 - (max - 0.75).abs()) * smoothstep(0.45, 0.6, max);
        if score > VIVID_SCORE {
            let bin = &mut bins[hue_bin(rgb, max, min)];
            for c in 0..3 {
                bin[c] += rgb[c] * score;
            }
            bin[3] += score;
            bin[4] += 1.0;
            bucket_n += 1.0;
        }
    }
    let mean = [sum[0] / n, sum[1] / n, sum[2] / n];
    // How colourful the poster is: mean chroma, helped by the vivid
    // bucket's share.
    let raw = (chroma / n + bucket_n / n * 0.35).clamp(0.0, 1.0);
    let colour = smoothstep(GREYSCALE, 0.26, raw);
    // A greyscale poster's accent follows its tone: dark inverts to
    // near-white, pale settles at mid grey.
    let luma = 0.299 * mean[0] + 0.587 * mean[1] + 0.114 * mean[2];
    let neutral = if luma > 0.6 { 140.0 } else { 210.0 };
    // Each hue with the bins either side, centre bin a real part of the
    // window, covering a real share of the poster.
    let group = |i: usize| {
        let mut g = [0.0f32; 5];
        for d in [HUE_BINS - 1, 0, 1] {
            let bin = bins[(i + d) % HUE_BINS];
            for c in 0..5 {
                g[c] += bin[c];
            }
        }
        g
    };
    let centred = |&i: &usize| bins[i][3] * 4.0 >= group(i)[3];
    let vivid = (0..HUE_BINS)
        .filter(centred)
        .map(group)
        .filter(|g| g[4] / n >= VIVID_SHARE)
        .max_by(|a, b| a[3].total_cmp(&b[3]));
    let accent = if let Some(v) = vivid {
        lift([v[0] / v[3] * 255.0, v[1] / v[3] * 255.0, v[2] / v[3] * 255.0], 3.5)
    } else if colour <= 0.0 {
        [neutral as u8; 3]
    } else {
        // Colourful overall, nothing bright and vivid: the mean, lifted
        // gently and faded toward neutral as the colour drains.
        let mut c = lift([mean[0] * 255.0, mean[1] * 255.0, mean[2] * 255.0], 3.0);
        let keep = (colour * 2.0).min(1.0);
        if keep < 1.0 {
            let fade = |v: u8| (neutral + (f32::from(v) - neutral) * keep) as u8;
            c = [fade(c[0]), fade(c[1]), fade(c[2])];
        }
        c
    };
    let accent = readable(accent);
    let hex = hex(accent[0], accent[1], accent[2]);
    Palette {
        dominant: hex.clone(),
        accent: hex.clone(),
        colours: vec![hex],
        brightness: brightness / n.max(1.0),
        colour,
    }
}

fn hex(r: u8, g: u8, b: u8) -> String {
    format!("#{r:02x}{g:02x}{b:02x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid(w: u32, h: u32, px: [u8; 3]) -> image::DynamicImage {
        let mut buf = image::RgbImage::new(w, h);
        for p in buf.pixels_mut() {
            p.0 = px;
        }
        image::DynamicImage::ImageRgb8(buf)
    }

    #[test]
    fn a_red_poster_gets_a_red_accent() {
        // Lift leaves max at 220; readable() then washes toward white
        // (luma 82 < 90) by t=0.046: (221, 30, 49).
        let p = analyse_image(&solid(48, 64, [220, 20, 40]));
        assert_eq!(p.accent, "#dd1e31");
        assert!(p.colour > 0.9);
    }

    #[test]
    fn a_dark_red_is_lifted() {
        // max 110 -> gain 2x -> (220,44,80), luma 89.7, readable wash
        // t=0.002: (220, 43, 79) after float rounding in the weighted mean.
        let p = analyse_image(&solid(48, 64, [110, 22, 40]));
        assert_eq!(p.accent, "#dc2b4f");
    }

    #[test]
    fn grey_gets_a_neutral_accent() {
        let p = analyse_image(&solid(48, 64, [128, 128, 128]));
        assert_eq!(p.accent, "#d2d2d2"); // neutral 210, dark-cover side
        assert_eq!(p.colour, 0.0);
    }

    #[test]
    fn pale_grey_settles_at_mid_grey() {
        let p = analyse_image(&solid(48, 64, [230, 230, 230]));
        assert_eq!(p.accent, "#8c8c8c"); // neutral 140
    }

    #[test]
    fn pure_blue_is_washed_to_readable_luma() {
        let p = analyse_image(&solid(48, 64, [0, 0, 220]));
        let b = u8::from_str_radix(&p.accent[5..7], 16).unwrap();
        let r = u8::from_str_radix(&p.accent[1..3], 16).unwrap();
        assert!(b > r, "accent {} lost the blue", p.accent);
        assert!(r > 60, "accent {} not washed toward white", p.accent);
    }

    #[test]
    fn the_strongest_hue_wins() {
        // Three quarters red, one quarter blue: red speaks for the poster.
        let mut buf = image::RgbImage::new(64, 64);
        for (x, _y, p) in buf.enumerate_pixels_mut() {
            p.0 = if x < 48 { [200, 30, 30] } else { [30, 30, 200] };
        }
        let p = analyse_image(&image::DynamicImage::ImageRgb8(buf));
        let r = u8::from_str_radix(&p.accent[1..3], 16).unwrap();
        let b = u8::from_str_radix(&p.accent[5..7], 16).unwrap();
        assert!(r > b + 60, "accent {} is not red-led", p.accent);
    }

    #[test]
    fn non_http_urls_are_rejected_without_a_request() {
        assert!(poster_palette("file:///etc/passwd").is_err());
        assert!(poster_palette("").is_err());
    }

    /// Live fetch: needs network, so it stays ignored in the normal suite
    /// (`cargo test -- --ignored`).
    #[test]
    #[ignore]
    fn live_fetch_decodes_and_analyses() {
        let p = poster_palette("https://picsum.photos/seed/anifam/400/600")
            .expect("picsum fetch should work");
        assert!(p.accent.starts_with('#') && p.accent.len() == 7);
    }
}
