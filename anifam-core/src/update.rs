//! In-app update check (round 10): compare the running version against the
//! latest GitHub release of `VertexShihab/AniFam-Desktop`, and resolve the
//! Windows installer asset for it. No auth, no secrets — the public
//! releases API. Pure Rust (no Tauri dependency) so the comparison and the
//! asset picking are unit-testable here; the Tauri commands in
//! `src-tauri/src/main.rs` are thin wrappers.
//!
//! A bad tag or a network failure never counts as an update: the check
//! fails closed and the user is simply not nagged.

use serde::Serialize;
use std::cmp::Ordering;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

/// The public releases API for this repo. `/releases/latest` returns the
/// newest non-prerelease, non-draft release.
pub const RELEASES_LATEST_URL: &str =
    "https://api.github.com/repos/VertexShihab/AniFam-Desktop/releases/latest";

/// The check must never stall the app: 10 s, then it fails silently.
pub const UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs(10);

/// A `MAJOR.MINOR.PATCH` version, optionally with a pre-release suffix.
/// Parsed from tags like `v2.3.1` or plain `2.3.1`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SemVer {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    /// `Some("beta.1")` for `2.3.1-beta.1`; `None` for a plain release.
    /// A release outranks its own pre-release.
    pub pre: Option<String>,
}

impl SemVer {
    /// Parse a version string. A leading `v` is stripped, missing minor /
    /// patch parts default to `0`, and anything non-numeric fails.
    pub fn parse(s: &str) -> Option<Self> {
        let s = s.trim().strip_prefix('v').unwrap_or(s.trim());
        let (core, pre) = match s.split_once('-') {
            Some((core, pre)) if !pre.is_empty() => (core, Some(pre.to_string())),
            _ => (s, None),
        };
        let mut parts = core.split('.');
        let num = |p: Option<&str>| -> Option<u64> {
            match p {
                None => Some(0),
                Some("") => None,
                Some(x) => x.parse::<u64>().ok(),
            }
        };
        let major = num(parts.next())?;
        let minor = num(parts.next())?;
        let patch = num(parts.next())?;
        // A fourth numeric part is not a version we ship.
        if parts.next().is_some() {
            return None;
        }
        Some(Self {
            major,
            minor,
            patch,
            pre,
        })
    }

    /// Semver ordering: numbers first, then a release outranks its
    /// pre-release, then pre-release identifiers compare segment by segment
    /// (numeric segments numerically, the rest lexically).
    pub fn cmp_semver(&self, other: &Self) -> Ordering {
        self.major
            .cmp(&other.major)
            .then(self.minor.cmp(&other.minor))
            .then(self.patch.cmp(&other.patch))
            .then(match (&self.pre, &other.pre) {
                (None, None) => Ordering::Equal,
                (None, Some(_)) => Ordering::Greater,
                (Some(_), None) => Ordering::Less,
                (Some(a), Some(b)) => cmp_prerelease(a, b),
            })
    }
}

fn cmp_prerelease(a: &str, b: &str) -> Ordering {
    let mut ai = a.split('.');
    let mut bi = b.split('.');
    loop {
        match (ai.next(), bi.next()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(x), Some(y)) => {
                let ord = match (x.parse::<u64>(), y.parse::<u64>()) {
                    (Ok(nx), Ok(ny)) => nx.cmp(&ny),
                    _ => x.cmp(y),
                };
                if ord != Ordering::Equal {
                    return ord;
                }
            }
        }
    }
}

/// Whether `latest` is a newer version than `current`. Unparseable tags
/// never count as an update.
pub fn is_newer(current: &str, latest: &str) -> bool {
    match (SemVer::parse(current), SemVer::parse(latest)) {
        (Some(c), Some(l)) => l.cmp_semver(&c) == Ordering::Greater,
        _ => false,
    }
}

/// What the update check returns for one GitHub release.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ReleaseInfo {
    /// The tag as GitHub returned it, e.g. `"v2.4.0"`.
    pub tag: String,
    /// The tag without its leading `v`, e.g. `"2.4.0"`.
    pub version: String,
    /// The release page — the fallback destination on platforms where the
    /// Windows installer cannot run.
    pub html_url: String,
    /// The `browser_download_url` of the `AniFam_<ver>_x64-setup.exe`
    /// asset, if the release carries one.
    pub download_url: Option<String>,
}

/// The Windows installer asset name for a release version.
pub fn setup_asset_name(version: &str) -> String {
    format!("AniFam_{version}_x64-setup.exe")
}

/// Pick the Windows installer out of a parsed GitHub release payload.
/// Returns `None` when the payload has no usable tag (the asset is then
/// unresolvable too).
pub fn parse_release(json: &serde_json::Value) -> Option<ReleaseInfo> {
    let tag = json.get("tag_name")?.as_str()?.to_string();
    let version = tag.strip_prefix('v').unwrap_or(&tag).to_string();
    SemVer::parse(&version)?;
    let html_url = json
        .get("html_url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let wanted = setup_asset_name(&version);
    let download_url = json
        .get("assets")
        .and_then(|a| a.as_array())
        .and_then(|assets| {
            assets.iter().find_map(|asset| {
                let name = asset.get("name")?.as_str()?;
                if name == wanted {
                    asset
                        .get("browser_download_url")?
                        .as_str()
                        .map(String::from)
                } else {
                    None
                }
            })
        });
    Some(ReleaseInfo {
        tag,
        version,
        html_url,
        download_url,
    })
}

/// Ask the public GitHub releases API for the latest release. The caller
/// decides what to do with the result; a transport failure, a non-2xx
/// status, or an unexpected payload is an error, never an update.
/// Shared clients, built once: constructing a reqwest client loads the
/// native TLS root store, and the check fires on every boot. The build
/// result is cached too, so a build failure keeps reporting the same
/// error instead of panicking. `Client` clones share the pool.
fn check_client() -> Result<reqwest::blocking::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::blocking::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::blocking::Client::builder()
                .timeout(UPDATE_CHECK_TIMEOUT)
                .user_agent("AniFam")
                .build()
                .map_err(|e| format!("update client: {e}"))
        })
        .clone()
}

fn download_client() -> Result<reqwest::blocking::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::blocking::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::blocking::Client::builder()
                .timeout(Duration::from_secs(300))
                .user_agent("AniFam")
                .build()
                .map_err(|e| format!("update client: {e}"))
        })
        .clone()
}

pub fn check_latest() -> Result<ReleaseInfo, String> {
    let client = check_client()?;
    let resp = client
        .get(RELEASES_LATEST_URL)
        .send()
        .map_err(|e| format!("update check failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("update check failed: github api http {status}"));
    }
    let text = resp
        .text()
        .map_err(|e| format!("update check failed: bad release payload: {e}"))?;
    let json: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| format!("update check failed: bad release payload: {e}"))?;
    parse_release(&json).ok_or_else(|| "update check failed: bad release payload".to_string())
}

/// Stream a release asset to `dest`, calling `on_progress` with
/// `(downloaded_bytes, total_bytes_or_None)` as bytes land so the UI can
/// show a progress bar — throttled to one call per 256 KiB (plus the
/// final total, always), because the caller turns each call into a
/// Tauri event to the renderer and an 8 KiB cadence meant hundreds of
/// events for one installer. A failed or partial download leaves no
/// file behind (the partial file is removed).
pub fn download_asset<F: FnMut(u64, Option<u64>)>(
    url: &str,
    dest: &Path,
    mut on_progress: F,
) -> Result<PathBuf, String> {
    let client = download_client()?;
    let mut resp = client
        .get(url)
        .send()
        .map_err(|e| format!("update download failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("update download failed: http {}", resp.status()));
    }
    let total = resp.content_length();
    let mut file = std::fs::File::create(dest)
        .map_err(|e| format!("update download failed: cannot write file: {e}"))?;
    let mut buf = [0u8; 65536];
    let mut done: u64 = 0;
    let mut reported: u64 = 0;
    loop {
        use std::io::Read;
        match resp.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if file.write_all(&buf[..n]).is_err() {
                    let _ = std::fs::remove_file(dest);
                    return Err("update download failed: cannot write file".to_string());
                }
                done += n as u64;
                if done - reported >= 256 * 1024 || Some(done) == total {
                    reported = done;
                    on_progress(done, total);
                }
            }
            Err(e) => {
                let _ = std::fs::remove_file(dest);
                return Err(format!("update download failed: {e}"));
            }
        }
    }
    // Final state always reported (unknown-total downloads end here);
    // a zero-byte asset reports nothing, as before.
    if reported != done {
        on_progress(done, total);
    }
    Ok(dest.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_versions() {
        assert_eq!(
            SemVer::parse("v2.3.1"),
            Some(SemVer {
                major: 2,
                minor: 3,
                patch: 1,
                pre: None
            })
        );
        assert_eq!(SemVer::parse("2.3.1"), SemVer::parse("v2.3.1"));
        assert_eq!(
            SemVer::parse("v2.3"),
            Some(SemVer {
                major: 2,
                minor: 3,
                patch: 0,
                pre: None
            })
        );
        assert_eq!(
            SemVer::parse("v2.4.0-beta.1").unwrap().pre,
            Some("beta.1".to_string())
        );
        assert_eq!(SemVer::parse("garbage"), None);
        assert_eq!(SemVer::parse("v2.3.x"), None);
        assert_eq!(SemVer::parse("v2.3.1.4"), None);
        assert_eq!(SemVer::parse(""), None);
    }

    #[test]
    fn version_ordering() {
        let newer = |a: &str, b: &str| {
            SemVer::parse(a)
                .unwrap()
                .cmp_semver(&SemVer::parse(b).unwrap())
        };
        assert_eq!(newer("v2.3.2", "2.3.1"), Ordering::Greater);
        assert_eq!(newer("v2.4.0", "2.3.1"), Ordering::Greater);
        assert_eq!(newer("v3.0.0", "2.9.9"), Ordering::Greater);
        // 10 > 9 numerically, not lexically.
        assert_eq!(newer("v2.3.10", "2.3.9"), Ordering::Greater);
        assert_eq!(newer("v2.3.1", "2.3.1"), Ordering::Equal);
        assert_eq!(newer("2.3.1", "v2.3.1"), Ordering::Equal);
        assert_eq!(newer("v2.3.1", "2.3.2"), Ordering::Less);
        // A release outranks its own pre-release.
        assert_eq!(newer("v2.4.0", "v2.4.0-beta.1"), Ordering::Greater);
        assert_eq!(newer("v2.4.0-beta.2", "v2.4.0-beta.1"), Ordering::Greater);
    }

    #[test]
    fn newer_detection() {
        assert!(is_newer("2.3.1", "v2.3.2"));
        assert!(is_newer("2.3.1", "v2.4.0"));
        assert!(is_newer("2.3.9", "v2.3.10"));
        assert!(!is_newer("2.3.1", "v2.3.1"));
        assert!(!is_newer("2.3.1", "2.3.1"));
        assert!(!is_newer("2.3.1", "v2.3.0"));
        assert!(!is_newer("2.3.1", "not-a-version"));
        // A pre-release of a newer version still counts as an update.
        assert!(is_newer("2.3.1", "v2.4.0-beta.1"));
    }

    fn fake_release_json() -> serde_json::Value {
        serde_json::json!({
            "tag_name": "v2.4.0",
            "html_url": "https://github.com/VertexShihab/AniFam-Desktop/releases/tag/v2.4.0",
            "assets": [
                { "name": "AniFam_2.4.0_x64_en-US.msi", "browser_download_url": "https://github.com/VertexShihab/AniFam-Desktop/releases/download/v2.4.0/AniFam_2.4.0_x64_en-US.msi" },
                { "name": "AniFam_2.4.0_x64-setup.exe", "browser_download_url": "https://github.com/VertexShihab/AniFam-Desktop/releases/download/v2.4.0/AniFam_2.4.0_x64-setup.exe" },
                { "name": "AniFam_2.4.0_amd64.deb", "browser_download_url": "https://github.com/VertexShihab/AniFam-Desktop/releases/download/v2.4.0/AniFam_2.4.0_amd64.deb" },
                { "name": "AniFam_2.4.0_amd64.AppImage", "browser_download_url": "https://github.com/VertexShihab/AniFam-Desktop/releases/download/v2.4.0/AniFam_2.4.0_amd64.AppImage" }
            ]
        })
    }

    #[test]
    fn release_parsing_resolves_the_setup_exe() {
        let info = parse_release(&fake_release_json()).expect("parse");
        assert_eq!(info.tag, "v2.4.0");
        assert_eq!(info.version, "2.4.0");
        assert_eq!(
            info.html_url,
            "https://github.com/VertexShihab/AniFam-Desktop/releases/tag/v2.4.0"
        );
        assert_eq!(
            info.download_url.as_deref(),
            Some("https://github.com/VertexShihab/AniFam-Desktop/releases/download/v2.4.0/AniFam_2.4.0_x64-setup.exe")
        );
        assert!(is_newer("2.3.1", &info.tag));
    }

    #[test]
    fn release_without_setup_exe_has_no_download_url() {
        let mut json = fake_release_json();
        json["assets"] = serde_json::json!([
            { "name": "AniFam_2.4.0_amd64.deb", "browser_download_url": "https://example.invalid/x.deb" }
        ]);
        let info = parse_release(&json).expect("parse");
        assert_eq!(info.download_url, None);
    }

    #[test]
    fn release_with_bad_tag_is_rejected() {
        let mut json = fake_release_json();
        json["tag_name"] = serde_json::json!("not-a-version");
        assert_eq!(parse_release(&json), None);
    }
}
