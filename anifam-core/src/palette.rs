//! Poster palette extraction: fetch a poster image and quantize it to its
//! dominant colours.
//!
//! The renderer cannot do this itself — the cover CDN sends no CORS headers,
//! so a canvas readback is tainted and sampling falls back to a fixed
//! per-title palette (see `accent.js`). Rust has no such restriction: it
//! fetches the bytes, decodes the image and buckets the vivid pixels, the
//! same algorithm as the JS `dominantFromImage`, so both paths agree.
//!
//! Only the dominant colour drives the theme wash; `colours` carries the
//! next-biggest buckets for callers that want more than one swatch.

use serde::Serialize;
use std::sync::OnceLock;
use std::time::Duration;

/// The poster's colours, as `#rrggbb` hex.
#[derive(Debug, Clone, Serialize)]
pub struct Palette {
    pub dominant: String,
    pub colours: Vec<String>,
}

const MAX_BYTES: u64 = 20 * 1024 * 1024;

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

/// Fetch `url`, decode it and return its dominant colours.
///
/// Fails (rather than guessing) on a bad URL, a non-2xx status, an
/// oversized or undecodable body, or a poster with no vivid pixels — the
/// caller falls back to the per-title palette in that case.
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
    quantize(&img).ok_or_else(|| "poster has no vivid pixels".to_string())
}

/// Median-cut-lite on a 24x32 downscale, mirroring the JS
/// `dominantFromImage`: near-black / near-white / grey pixels are ignored,
/// the rest are bucketed 3 bits per channel, and the biggest bucket's mean
/// wins. `None` when nothing vivid survives.
pub fn quantize(img: &image::DynamicImage) -> Option<Palette> {
    let rgb8 = img.to_rgb8();
    let small = image::imageops::resize(&rgb8, 24, 32, image::imageops::FilterType::Triangle);
    let mut buckets: Vec<([u8; 3], Bucket)> = Vec::new();
    for px in small.pixels() {
        let [r, g, b] = px.0;
        let max = r.max(g).max(b);
        let min = r.min(g).min(b);
        if max < 48 || min > 232 {
            continue; // too dark / too washed out
        }
        if max - min < 28 {
            continue; // grey
        }
        let key = [r >> 5, g >> 5, b >> 5];
        match buckets.iter_mut().find(|(k, _)| *k == key) {
            Some((_, slot)) => {
                slot.n += 1;
                slot.r += u32::from(r);
                slot.g += u32::from(g);
                slot.b += u32::from(b);
            }
            None => buckets.push((
                key,
                Bucket {
                    n: 1,
                    r: u32::from(r),
                    g: u32::from(g),
                    b: u32::from(b),
                },
            )),
        }
    }
    if buckets.is_empty() {
        return None;
    }
    buckets.sort_by_key(|b| std::cmp::Reverse(b.1.n));
    let colours: Vec<String> = buckets
        .iter()
        .take(3)
        .map(|(_, s)| hex(s.r / s.n, s.g / s.n, s.b / s.n))
        .collect();
    Some(Palette {
        dominant: colours[0].clone(),
        colours,
    })
}

#[derive(Default)]
struct Bucket {
    n: u32,
    r: u32,
    g: u32,
    b: u32,
}

fn hex(r: u32, g: u32, b: u32) -> String {
    format!("#{:02x}{:02x}{:02x}", r.min(255), g.min(255), b.min(255))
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
    fn a_red_poster_quantizes_red() {
        let p = quantize(&solid(48, 64, [220, 20, 40])).expect("red is vivid");
        assert_eq!(p.dominant, "#dc1428");
    }

    #[test]
    fn grey_has_no_dominant() {
        assert!(quantize(&solid(48, 64, [128, 128, 128])).is_none());
    }

    #[test]
    fn black_has_no_dominant() {
        assert!(quantize(&solid(48, 64, [10, 10, 10])).is_none());
    }

    #[test]
    fn the_biggest_bucket_wins() {
        // Three quarters red, one quarter blue: red dominates.
        let mut buf = image::RgbImage::new(48, 64);
        for (x, _y, p) in buf.enumerate_pixels_mut() {
            p.0 = if x < 36 { [200, 30, 30] } else { [30, 30, 200] };
        }
        let p = quantize(&image::DynamicImage::ImageRgb8(buf)).expect("vivid");
        assert_eq!(p.dominant, "#c81e1e");
        // The downscale blurs the red/blue edge into a third, smaller bucket;
        // the blue swatch must still be among the colours.
        assert!(p.colours.contains(&"#1e1ec8".to_string()));
    }

    #[test]
    fn non_http_urls_are_rejected_without_a_request() {
        assert!(poster_palette("file:///etc/passwd").is_err());
        assert!(poster_palette("").is_err());
    }

    /// Live fetch: needs network, so it stays ignored in the normal suite
    /// (`cargo test -- --ignored`). Verifies the whole path — fetch, decode,
    /// quantize — against a real JPEG.
    #[test]
    #[ignore]
    fn live_fetch_decodes_and_quantizes() {
        let p = poster_palette("https://picsum.photos/seed/anifam/400/600")
            .expect("picsum fetch should work");
        assert!(p.dominant.starts_with('#') && p.dominant.len() == 7);
    }
}
