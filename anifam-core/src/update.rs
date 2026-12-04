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
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering as AtomicOrdering};
use std::sync::OnceLock;
use std::time::Duration;

/// The public releases API for this repo. `/releases/latest` returns the
/// newest non-prerelease, non-draft release.
pub const RELEASES_LATEST_URL: &str =
    "https://api.github.com/repos/VertexShihab/AniFam-Desktop/releases/latest";

/// The check must never stall the app: 10 s, then it fails silently.
pub const UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs(10);

/// Installer download timeouts (round 27). The connect phase gets 15 s;
/// a connection that delivers no bytes for 30 s is treated as dead
/// (network drop / stall) and fails instead of hanging; 300 s caps the
/// whole transfer as a backstop for a trickling connection. Before
/// round 27 only the 300 s total existed, on a blocking client driven
/// from a sync Tauri command — the window froze ("Not Responding") for
/// the entire download, and for up to five minutes on a dead network.
pub const UPDATE_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
pub const UPDATE_READ_TIMEOUT: Duration = Duration::from_secs(30);
pub const UPDATE_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);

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

/// The async client for the installer download (round 27). Async, not
/// blocking: the blocking builder has no read timeout, so a connection
/// that stalls mid-body could only be bounded by the total timeout.
/// Shared and built once, like the check client.
fn download_client() -> Result<reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .connect_timeout(UPDATE_CONNECT_TIMEOUT)
                .read_timeout(UPDATE_READ_TIMEOUT)
                .timeout(UPDATE_DOWNLOAD_TIMEOUT)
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

/// Why an installer download did not produce a file. `Cancelled` is the
/// user asking to stop (Cancel button / closing the dialog), never an
/// error worth alarming them about; everything else is `Failed` with a
/// diagnostic message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DownloadError {
    Cancelled,
    Failed(String),
}

impl std::fmt::Display for DownloadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DownloadError::Cancelled => write!(f, "cancelled"),
            DownloadError::Failed(msg) => write!(f, "{msg}"),
        }
    }
}

/// Unique sibling temp path for one download attempt, e.g.
/// `AniFam_2.3.14_x64-setup.exe.1234-7.part`. The installer only appears
/// under its real name once complete (renamed at the end), so a partial
/// file can never be launched by mistake, and a retry never collides
/// with a previous attempt's leftovers.
fn part_path(dest: &Path) -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, AtomicOrdering::Relaxed);
    let name = dest
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "installer".to_string());
    dest.with_file_name(format!("{name}.{}-{seq}.part", std::process::id()))
}

/// Stream a release asset to `dest`, calling `on_progress` with
/// `(downloaded_bytes, total_bytes_or_None)` as bytes land so the UI can
/// show a progress bar — throttled to one call per 256 KiB (plus the
/// final total, always), because the caller turns each call into a
/// Tauri event to the renderer and an 8 KiB cadence meant hundreds of
/// events for one installer.
///
/// Round 27: async end to end, so the caller (an async Tauri command)
/// never blocks the window; `cancel` is polled while waiting for bytes,
/// so cancelling works even on a stalled connection; connect/read/total
/// timeouts bound every network failure; the body lands in a `.part`
/// sibling and is renamed to `dest` only after the byte count matches
/// the advertised length — a failed, stalled, truncated or cancelled
/// download leaves no installer behind.
pub async fn download_asset<F: FnMut(u64, Option<u64>)>(
    url: &str,
    dest: &Path,
    cancel: &AtomicBool,
    on_progress: F,
) -> Result<PathBuf, DownloadError> {
    let client = download_client().map_err(DownloadError::Failed)?;
    download_asset_with_client(&client, url, dest, cancel, on_progress).await
}

async fn download_asset_with_client<F: FnMut(u64, Option<u64>)>(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    cancel: &AtomicBool,
    mut on_progress: F,
) -> Result<PathBuf, DownloadError> {
    if cancel.load(AtomicOrdering::Relaxed) {
        return Err(DownloadError::Cancelled);
    }
    let mut resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| DownloadError::Failed(format!("update download failed: {e}")))?;
    if !resp.status().is_success() {
        return Err(DownloadError::Failed(format!(
            "update download failed: http {}",
            resp.status()
        )));
    }
    let total = resp.content_length();
    let part = part_path(dest);
    let outcome = stream_to_part(&mut resp, &part, total, cancel, &mut on_progress).await;
    match outcome {
        Ok(done) => {
            // A cancel that landed after the last byte still wins: the
            // user asked to stop, so no installer is produced.
            if cancel.load(AtomicOrdering::Relaxed) {
                let _ = tokio::fs::remove_file(&part).await;
                return Err(DownloadError::Cancelled);
            }
            if let Some(expected) = total {
                if done != expected {
                    let _ = tokio::fs::remove_file(&part).await;
                    return Err(DownloadError::Failed(format!(
                        "update download failed: incomplete ({done} of {expected} bytes)"
                    )));
                }
            }
            tokio::fs::rename(&part, dest).await.map_err(|e| {
                DownloadError::Failed(format!("update download failed: cannot write file: {e}"))
            })?;
            Ok(dest.to_path_buf())
        }
        Err(e) => {
            let _ = tokio::fs::remove_file(&part).await;
            Err(e)
        }
    }
}

/// The byte-moving loop: response body → `.part` file, with progress
/// reporting and cancellation. Returns the byte count on a clean EOF.
async fn stream_to_part<F: FnMut(u64, Option<u64>)>(
    resp: &mut reqwest::Response,
    part: &Path,
    total: Option<u64>,
    cancel: &AtomicBool,
    on_progress: &mut F,
) -> Result<u64, DownloadError> {
    use tokio::io::AsyncWriteExt;
    let mut file = tokio::fs::File::create(part).await.map_err(|e| {
        DownloadError::Failed(format!("update download failed: cannot write file: {e}"))
    })?;
    let mut done: u64 = 0;
    let mut reported: u64 = 0;
    loop {
        if cancel.load(AtomicOrdering::Relaxed) {
            return Err(DownloadError::Cancelled);
        }
        // Poll the cancel flag while waiting for bytes: on a stalled
        // connection `chunk()` would otherwise sit until the read
        // timeout, and Cancel must stay responsive. Dropping and
        // recreating the chunk future is safe — bytes are only consumed
        // when it resolves.
        let chunk = match tokio::time::timeout(Duration::from_millis(200), resp.chunk()).await {
            Ok(result) => result,
            Err(_) => continue,
        };
        match chunk {
            Ok(Some(bytes)) => {
                file.write_all(&bytes).await.map_err(|_| {
                    DownloadError::Failed("update download failed: cannot write file".to_string())
                })?;
                done += bytes.len() as u64;
                if done - reported >= 256 * 1024 || Some(done) == total {
                    reported = done;
                    on_progress(done, total);
                }
            }
            Ok(None) => break,
            Err(e) => {
                return Err(DownloadError::Failed(format!(
                    "update download failed: {e}"
                )));
            }
        }
    }
    file.sync_all().await.map_err(|_| {
        DownloadError::Failed("update download failed: cannot write file".to_string())
    })?;
    // Final state always reported (unknown-total downloads end here);
    // a zero-byte asset reports nothing, as before.
    if reported != done {
        on_progress(done, total);
    }
    Ok(done)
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

    /* ---- round 27: installer download against a local server ---- */

    use std::io::{Read as _, Write as _};
    use std::net::{TcpListener, TcpStream};
    use std::sync::Arc;

    /// One-shot HTTP server on loopback: accepts one connection, drains
    /// the request headers, then hands the socket to `handler` to write
    /// whatever response the test wants (slow drip, stall, truncation…).
    fn serve_once<F>(handler: F) -> String
    where
        F: FnOnce(&mut TcpStream) + Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                let mut seen = Vec::new();
                loop {
                    match stream.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            seen.extend_from_slice(&buf[..n]);
                            if seen.windows(4).any(|w| w == b"\r\n\r\n") {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
                handler(&mut stream);
            }
        });
        format!("http://{addr}/AniFam_9.9.9_x64-setup.exe")
    }

    fn test_client(read_timeout: Duration) -> reqwest::Client {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .read_timeout(read_timeout)
            .timeout(Duration::from_secs(60))
            .build()
            .expect("client")
    }

    fn temp_dest(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("anifam-update-test-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir.join("AniFam_9.9.9_x64-setup.exe")
    }

    fn part_leftovers(dest: &Path) -> Vec<PathBuf> {
        let dir = dest.parent().expect("parent");
        std::fs::read_dir(dir)
            .expect("read dir")
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.to_string_lossy().ends_with(".part"))
            .collect()
    }

    #[tokio::test]
    async fn download_success_renames_and_reports_progress() {
        let body = vec![7u8; 600_000];
        let url = serve_once(move |stream| {
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(head.as_bytes());
            for chunk in body.chunks(100_000) {
                let _ = stream.write_all(chunk);
                std::thread::sleep(Duration::from_millis(20));
            }
        });
        let dest = temp_dest("ok");
        let cancel = AtomicBool::new(false);
        let mut progress: Vec<(u64, Option<u64>)> = Vec::new();
        let out = download_asset_with_client(
            &test_client(Duration::from_secs(10)),
            &url,
            &dest,
            &cancel,
            |done, total| progress.push((done, total)),
        )
        .await
        .expect("download");
        assert_eq!(out, dest);
        assert_eq!(std::fs::read(&dest).expect("file").len(), 600_000);
        assert!(part_leftovers(&dest).is_empty(), "no .part left behind");
        assert_eq!(progress.last(), Some(&(600_000, Some(600_000))));
        assert!(
            progress.len() >= 2,
            "progress reported in steps: {progress:?}"
        );
    }

    #[tokio::test]
    async fn download_truncated_body_fails_and_leaves_no_installer() {
        let url = serve_once(|stream| {
            // Advertises 600 KB, sends 10 KB, then the connection dies.
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 600000\r\nConnection: close\r\n\r\n",
            );
            let _ = stream.write_all(&vec![1u8; 10_000]);
        });
        let dest = temp_dest("truncated");
        let cancel = AtomicBool::new(false);
        let err = download_asset_with_client(
            &test_client(Duration::from_secs(10)),
            &url,
            &dest,
            &cancel,
            |_, _| {},
        )
        .await
        .expect_err("truncated download must fail");
        assert!(matches!(err, DownloadError::Failed(_)), "{err:?}");
        assert!(!dest.exists(), "no corrupt installer left behind");
        assert!(part_leftovers(&dest).is_empty(), "no .part left behind");
    }

    #[tokio::test]
    async fn download_stall_fails_within_read_timeout() {
        let url = serve_once(|stream| {
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 600000\r\nConnection: close\r\n\r\n",
            );
            let _ = stream.write_all(&vec![1u8; 1_000]);
            // Network dies silently: socket stays open, no more bytes.
            std::thread::sleep(Duration::from_secs(10));
        });
        let dest = temp_dest("stall");
        let cancel = AtomicBool::new(false);
        let started = std::time::Instant::now();
        let err = download_asset_with_client(
            &test_client(Duration::from_millis(400)),
            &url,
            &dest,
            &cancel,
            |_, _| {},
        )
        .await
        .expect_err("stalled download must fail");
        assert!(matches!(err, DownloadError::Failed(_)), "{err:?}");
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "stall bounded by read timeout, took {:?}",
            started.elapsed()
        );
        assert!(!dest.exists());
        assert!(part_leftovers(&dest).is_empty());
    }

    #[tokio::test]
    async fn download_cancel_stops_promptly_and_cleans_up() {
        let url = serve_once(|stream| {
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 6000000\r\nConnection: close\r\n\r\n",
            );
            for _ in 0..60 {
                if stream.write_all(&vec![2u8; 100_000]).is_err() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        });
        let dest = temp_dest("cancel");
        let cancel = Arc::new(AtomicBool::new(false));
        let flag = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(350)).await;
            flag.store(true, AtomicOrdering::Relaxed);
        });
        let started = std::time::Instant::now();
        let err = download_asset_with_client(
            &test_client(Duration::from_secs(30)),
            &url,
            &dest,
            &cancel,
            |_, _| {},
        )
        .await
        .expect_err("cancelled download must not succeed");
        assert_eq!(err, DownloadError::Cancelled);
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "cancel is prompt, took {:?}",
            started.elapsed()
        );
        assert!(!dest.exists());
        assert!(part_leftovers(&dest).is_empty());
    }

    #[tokio::test]
    async fn download_http_error_fails_and_leaves_no_installer() {
        let url = serve_once(|stream| {
            let _ = stream.write_all(
                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
        });
        let dest = temp_dest("http404");
        let cancel = AtomicBool::new(false);
        let err = download_asset_with_client(
            &test_client(Duration::from_secs(10)),
            &url,
            &dest,
            &cancel,
            |_, _| {},
        )
        .await
        .expect_err("404 must fail");
        assert!(matches!(err, DownloadError::Failed(_)), "{err:?}");
        assert!(!dest.exists());
        assert!(part_leftovers(&dest).is_empty());
    }

    /// The round 27 core property: while a slow download is in flight,
    /// other work on the same runtime keeps running — the download does
    /// not block the thread the way the old sync command blocked the
    /// window's main thread.
    #[tokio::test]
    async fn slow_download_does_not_block_other_tasks() {
        let url = serve_once(|stream| {
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 600000\r\nConnection: close\r\n\r\n",
            );
            for _ in 0..6 {
                let _ = stream.write_all(&vec![3u8; 100_000]);
                std::thread::sleep(Duration::from_millis(200));
            }
        });
        let dest = temp_dest("nonblocking");
        let cancel = AtomicBool::new(false);
        let ticks = Arc::new(AtomicU64::new(0));
        let ticker = {
            let ticks = ticks.clone();
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    ticks.fetch_add(1, AtomicOrdering::Relaxed);
                }
            })
        };
        download_asset_with_client(
            &test_client(Duration::from_secs(10)),
            &url,
            &dest,
            &cancel,
            |_, _| {},
        )
        .await
        .expect("download");
        ticker.abort();
        assert!(
            ticks.load(AtomicOrdering::Relaxed) >= 10,
            "ticker kept running during the ~1.2 s download"
        );
    }
}
