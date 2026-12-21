//! In-app update check (round 10, reworked round 50): compare the running
//! version against the latest GitHub release of
//! `VertexShihab/AniFam-Desktop`, and resolve the Windows installer asset
//! for it. No auth, no secrets. Pure Rust (no Tauri dependency) so the
//! comparison, asset picking and error classification are unit-testable
//! here; the Tauri commands in `src-tauri/src/main.rs` are thin wrappers.
//!
//! Round 50 — why the checker kept saying "are you online?": the only
//! endpoint was the unauthenticated GitHub REST API, which allows 60
//! requests/hour **per IP address**. AniFam checked on every launch with
//! no cache, so frequent restarts (and anyone sharing the same public IP
//! behind NAT/CGNAT, common in Bangladesh) exhausted the quota; GitHub
//! then answered HTTP 403, and the renderer showed the same
//! "are you online?" toast it used for a dead connection. The check now
//! asks the rate-limit-free web endpoint first —
//! `github.com/<repo>/releases/latest` answers 302 with the latest tag in
//! the `Location` header — and only spends an API call when a newer
//! release actually exists (to fetch the asset's exact URL, size, SHA-256
//! digest and the release notes) or when the web endpoint itself fails.
//! Every failure carries a `kind` (offline / rate_limited / server /
//! not_found / bad_payload / http) so the UI can say what really happened.
//!
//! A bad tag or a network failure never counts as an update: the check
//! fails closed and the user is simply not nagged.

use serde::Serialize;
use std::cmp::Ordering;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::OnceLock;
use std::time::Duration;

/// The web "latest release" page. GETting it (without following the
/// redirect) returns `302 Location: .../releases/tag/vX.Y.Z` for the
/// newest non-prerelease, non-draft release — the same release the REST
/// API's `/releases/latest` returns, but with no API rate limit.
pub const RELEASES_LATEST_PAGE_URL: &str =
    "https://github.com/VertexShihab/AniFam-Desktop/releases/latest";

/// The public releases API for this repo. `/releases/latest` returns the
/// newest non-prerelease, non-draft release. Unauthenticated calls share
/// a 60/hour/IP quota, so this is the fallback / enrichment path only.
pub const RELEASES_LATEST_URL: &str =
    "https://api.github.com/repos/VertexShihab/AniFam-Desktop/releases/latest";

const RELEASES_BASE: &str = "https://github.com/VertexShihab/AniFam-Desktop/releases";

/// Per-attempt timeout. Round 50: the old single attempt had a 10 s
/// total budget (DNS + TCP + TLS + response) — the strictest timeout
/// in the app (its own API client allows 15 s, up to 30 s) — and no
/// retry, so any transient stall, reset or GitHub 5xx on a slow
/// connection failed the whole check while the next try succeeded:
/// the intermittent "are you online?" the user reported. Attempts are
/// now retried (see `check_latest_with`) and the connect phase gets
/// its own bound so a black-holed address cannot eat the whole budget.
pub const UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs(10);
pub const UPDATE_CONNECT_TIMEOUT_CHECK: Duration = Duration::from_secs(6);
/// Pause before the one retry of the primary endpoint.
pub const UPDATE_RETRY_DELAY: Duration = Duration::from_millis(800);
/// Enrichment (notes/digest) is best-effort and must not delay the
/// update dialog for long when the API is slow or rate-limited.
pub const UPDATE_ENRICH_TIMEOUT: Duration = Duration::from_secs(5);

/// Installer download timeouts (round 27). The connect phase gets 15 s;
/// a connection that delivers no bytes for 30 s is treated as dead
/// (network drop / stall) and fails instead of hanging; 300 s caps the
/// whole transfer as a backstop for a trickling connection.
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
    /// Parse a version string. A leading `v`/`V` is stripped, `+build`
    /// metadata is ignored, missing minor / patch parts default to `0`,
    /// and anything non-numeric fails.
    pub fn parse(s: &str) -> Option<Self> {
        let s = s.trim();
        let s = s
            .strip_prefix('v')
            .or_else(|| s.strip_prefix('V'))
            .unwrap_or(s);
        let s = s.split('+').next().unwrap_or(s);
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
    /// asset, if the release carries one. On the redirect path this is
    /// the well-known asset URL for the tag; the API path replaces it
    /// with the asset's real URL when they differ.
    pub download_url: Option<String>,
    /// Plain-text release notes ("What's new"), cleaned from the API's
    /// Markdown body and truncated. `None` when the API was not asked
    /// (up to date, or enrichment failed) or the release has no notes.
    pub notes: Option<String>,
    /// Exact installer size in bytes from the API asset, when known.
    /// The download verifies against it in addition to Content-Length.
    pub asset_size: Option<u64>,
    /// SHA-256 hex digest of the installer from the API asset
    /// (`digest: "sha256:…"`), when GitHub provides one. The download
    /// verifies it before the installer is launched.
    pub asset_digest: Option<String>,
}

/// The Windows installer asset name for a release version.
pub fn setup_asset_name(version: &str) -> String {
    format!("AniFam_{version}_x64-setup.exe")
}

/// The version in a filename that is EXACTLY an AniFam installer name
/// this app ships (or shipped), else `None`. This is the only pattern
/// the startup cleanup may delete by, so it stays deliberately narrow:
///
/// - `AniFam_<x.y.z>_x64-setup.exe` (the update asset, every release)
/// - `AniFam_<x.y.z>-setup.exe` (the asset-picker fallback name)
/// - `AniFam_<x.y.z>_x64_en-US.msi` (the other Windows asset)
/// - `AniFam-Setup-<x.y.z>.exe` (the old Electron installer)
/// - any of those with the in-progress `.part` suffix, or a browser
///   duplicate suffix (`…-setup (1).exe`)
///
/// The version must be a plain three-part number — no `v` prefix, no
/// pre-release, no missing/extra parts — and matching is
/// case-insensitive because the Downloads folder this guards lives on
/// Windows. Anything else (`AniFam backup.exe`, `AniFam_2.3_x64…`,
/// another app's setup) returns `None` and is never touched.
pub fn installer_version_from_name(name: &str) -> Option<SemVer> {
    let mut s = name.to_ascii_lowercase();
    if let Some(stripped) = s.strip_suffix(".part") {
        s = stripped.to_string();
    }
    // Browser duplicate: `AniFam_2.3.46_x64-setup (1).exe`.
    for ext in [".exe", ".msi"] {
        if let Some(stem) = s.strip_suffix(ext) {
            if let Some(open) = stem.rfind(" (") {
                let digits = stem[open + 2..].strip_suffix(')')?;
                if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
                    s = format!("{}{ext}", &stem[..open]);
                }
            }
            break;
        }
    }
    let version = [
        ("anifam_", "_x64-setup.exe"),
        ("anifam_", "-setup.exe"),
        ("anifam_", "_x64_en-us.msi"),
        ("anifam-setup-", ".exe"),
    ]
    .iter()
    .find_map(|(prefix, suffix)| {
        s.strip_prefix(prefix)
            .and_then(|rest| rest.strip_suffix(suffix))
    })?;
    let mut parts = version.split('.');
    let mut nums = [0u64; 3];
    for slot in &mut nums {
        let part = parts.next()?;
        if part.is_empty()
            || !part.bytes().all(|b| b.is_ascii_digit())
            || (part.len() > 1 && part.starts_with('0'))
        {
            return None;
        }
        *slot = part.parse().ok()?;
    }
    if parts.next().is_some() {
        return None;
    }
    Some(SemVer {
        major: nums[0],
        minor: nums[1],
        patch: nums[2],
        pre: None,
    })
}

/// Where update installers download to: inside the app-data folder,
/// never the user's Downloads (installers used to pile up there).
pub fn update_dir(app_data: &Path) -> PathBuf {
    app_data.join("updates")
}

/// What one cleanup pass did, for logging/tests.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct InstallerCleanup {
    pub removed: Vec<PathBuf>,
    pub failed: Vec<PathBuf>,
}

/// Delete AniFam installers at or below the running version from one
/// folder (the user's Downloads, or the app-data update folder).
/// Only regular files whose name matches
/// [`installer_version_from_name`] are candidates — never folders,
/// symlinks, other apps' files, or a NEWER installer the user may
/// have downloaded by hand and not run yet. An unparseable running
/// version deletes nothing (fail closed). Best-effort: a file that
/// cannot be removed (locked, read-only) is reported in `failed`
/// and left for the next launch.
pub fn cleanup_old_installers(dir: &Path, current: &str) -> InstallerCleanup {
    let mut out = InstallerCleanup::default();
    let Some(current) = SemVer::parse(current) else {
        return out;
    };
    let Ok(entries) = std::fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if !kind.is_file() || kind.is_symlink() {
            continue;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some(version) = installer_version_from_name(name) else {
            continue;
        };
        if version.cmp_semver(&current) == Ordering::Greater {
            continue; // newer than the running build: keep
        }
        let path = entry.path();
        match std::fs::remove_file(&path) {
            Ok(()) => out.removed.push(path),
            Err(_) => out.failed.push(path),
        }
    }
    out.removed.sort();
    out.failed.sort();
    out
}

/// Build the release info for a tag learned from the redirect endpoint,
/// where no asset list is available: the installer URL follows the
/// repo's fixed naming (`AniFam_<ver>_x64-setup.exe`, the name every
/// release ships — verified against the live v2.3.32 assets). If a
/// future release renamed the asset, the API enrichment (which runs
/// whenever an update exists) replaces this URL with the real one.
pub fn release_info_for_tag(tag: &str) -> Option<ReleaseInfo> {
    let tag = tag.trim().to_string();
    let version = tag
        .strip_prefix('v')
        .or_else(|| tag.strip_prefix('V'))
        .unwrap_or(&tag)
        .to_string();
    SemVer::parse(&version)?;
    Some(ReleaseInfo {
        html_url: format!("{RELEASES_BASE}/tag/{tag}"),
        download_url: Some(format!(
            "{RELEASES_BASE}/download/{tag}/{}",
            setup_asset_name(&version)
        )),
        tag,
        version,
        notes: None,
        asset_size: None,
        asset_digest: None,
    })
}

/// Extract the tag from a `releases/latest` redirect `Location` header,
/// e.g. `https://github.com/VertexShihab/AniFam-Desktop/releases/tag/v2.3.32`.
/// Relative locations and percent-escaped tags are handled; anything
/// that does not end in `/releases/tag/<semver-ish>` is rejected.
pub fn tag_from_location(location: &str) -> Option<String> {
    let path = location.trim().split(['?', '#']).next()?;
    let tag = path.rsplit("/releases/tag/").next()?;
    if tag == path || tag.is_empty() || tag.contains('/') {
        return None;
    }
    let tag = percent_decode(tag);
    SemVer::parse(&tag)?;
    Some(tag)
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(n) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(n);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Clean a release-notes Markdown body into short plain text for the
/// update dialog: headings/bullets/bold/code/links flattened, blank
/// runs collapsed, truncated to ~700 chars. `None` when nothing is left.
pub fn clean_notes(body: &str) -> Option<String> {
    let mut lines: Vec<String> = Vec::new();
    for raw in body.lines() {
        let mut line = raw.trim().to_string();
        while line.starts_with('#') {
            line.remove(0);
        }
        let line = line.trim();
        let line = line
            .strip_prefix("- ")
            .or_else(|| line.strip_prefix("* "))
            .unwrap_or(line)
            .trim();
        // [text](url) -> text, **bold** -> bold, `code` -> code.
        let mut out = String::new();
        let mut chars = line.chars().peekable();
        while let Some(c) = chars.next() {
            match c {
                '*' | '`' => {}
                '[' => {
                    let mut text = String::new();
                    let mut closed = false;
                    for c2 in chars.by_ref() {
                        if c2 == ']' {
                            closed = true;
                            break;
                        }
                        text.push(c2);
                    }
                    if closed && chars.peek() == Some(&'(') {
                        for c2 in chars.by_ref() {
                            if c2 == ')' {
                                break;
                            }
                        }
                        out.push_str(&text);
                    } else {
                        out.push('[');
                        out.push_str(&text);
                    }
                }
                _ => out.push(c),
            }
        }
        let out = out.trim().to_string();
        if out.is_empty() {
            if lines.last().is_some_and(|l: &String| !l.is_empty()) {
                lines.push(String::new());
            }
        } else {
            lines.push(out);
        }
    }
    while lines.last().is_some_and(|l| l.is_empty()) {
        lines.pop();
    }
    if lines.is_empty() {
        return None;
    }
    let mut text = lines.join("\n");
    if text.chars().count() > 700 {
        text = text.chars().take(700).collect();
        if let Some(cut) = text.rfind('\n') {
            text.truncate(cut);
        }
        text.push_str("\n…");
    }
    Some(text)
}

/// Pick the Windows installer out of a parsed GitHub release payload.
/// Returns `None` when the payload has no usable tag (the asset is then
/// unresolvable too). The exact `AniFam_<ver>_x64-setup.exe` name wins;
/// any other `*-setup.exe` asset is the fallback (never the MSI), so a
/// naming tweak in CI cannot silently break in-app updates.
pub fn parse_release(json: &serde_json::Value) -> Option<ReleaseInfo> {
    let tag = json.get("tag_name")?.as_str()?.trim().to_string();
    let version = tag
        .strip_prefix('v')
        .or_else(|| tag.strip_prefix('V'))
        .unwrap_or(&tag)
        .to_string();
    SemVer::parse(&version)?;
    let html_url = json
        .get("html_url")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("{RELEASES_BASE}/tag/{tag}"));
    let wanted = setup_asset_name(&version);
    let assets = json.get("assets").and_then(|a| a.as_array());
    let pick = |exact: bool| {
        assets.and_then(|assets| {
            assets.iter().find(|asset| {
                let Some(name) = asset.get("name").and_then(|n| n.as_str()) else {
                    return false;
                };
                if exact {
                    name == wanted
                } else {
                    name.ends_with("-setup.exe")
                }
            })
        })
    };
    let asset = pick(true).or_else(|| pick(false));
    let download_url = asset
        .and_then(|a| a.get("browser_download_url"))
        .and_then(|u| u.as_str())
        .map(String::from);
    let asset_size = asset
        .and_then(|a| a.get("size"))
        .and_then(|s| s.as_u64())
        .filter(|s| *s > 0);
    let asset_digest = asset
        .and_then(|a| a.get("digest"))
        .and_then(|d| d.as_str())
        .and_then(|d| d.strip_prefix("sha256:"))
        .map(|h| h.trim().to_ascii_lowercase())
        .filter(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()));
    let notes = json
        .get("body")
        .and_then(|b| b.as_str())
        .and_then(clean_notes);
    Some(ReleaseInfo {
        tag,
        version,
        html_url,
        download_url,
        notes,
        asset_size,
        asset_digest,
    })
}

/* ------------------------- check errors (round 50) ------------------------ */

/// Why an update check failed, classified so the UI can tell the truth:
/// `offline` (could not reach GitHub), `rate_limited` (GitHub 403/429 —
/// the old checker reported this as "are you online?"), `server`
/// (GitHub 5xx), `not_found` (no release), `bad_payload` (unexpected
/// response shape), `http` (anything else). `message` is user-ready
/// English; `retry_after_secs` is set for rate limits when GitHub says
/// when the quota resets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateCheckError {
    pub kind: &'static str,
    pub message: String,
    pub retry_after_secs: Option<u64>,
}

impl std::fmt::Display for UpdateCheckError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

fn check_err(kind: &'static str, message: impl Into<String>) -> UpdateCheckError {
    UpdateCheckError {
        kind,
        message: message.into(),
        retry_after_secs: None,
    }
}

/// Classify a non-success HTTP status from either GitHub endpoint.
/// `retry_after` / `rate_remaining` / `rate_reset_epoch` come from the
/// response headers when present. A bare 403 from GitHub is, in
/// practice, its abuse/secondary rate limit (the repo is public), so it
/// is reported as rate limiting rather than a connection problem.
pub fn classify_http_error(
    status: u16,
    retry_after: Option<u64>,
    rate_remaining: Option<u64>,
    rate_reset_epoch: Option<u64>,
    now_epoch: u64,
) -> UpdateCheckError {
    match status {
        403 | 429 => {
            let wait = retry_after
                .or_else(|| rate_reset_epoch.map(|reset| reset.saturating_sub(now_epoch)))
                .filter(|w| *w > 0);
            let _ = rate_remaining; // 403/429 here is limiting either way
            UpdateCheckError {
                kind: "rate_limited",
                message: "GitHub is rate-limiting update checks from your network. \
                          Please try again later."
                    .to_string(),
                retry_after_secs: wait,
            }
        }
        404 => check_err(
            "not_found",
            "No AniFam release was found on GitHub.",
        ),
        500..=599 => check_err(
            "server",
            format!("GitHub is having problems right now (HTTP {status}). Please try again later."),
        ),
        _ => check_err(
            "http",
            format!("The update check failed (HTTP {status}). Please try again later."),
        ),
    }
}

/// Classify a transport failure (DNS, connect, TLS, timeout). This is
/// the only class that may mention the user's connection.
fn classify_transport_error(e: &reqwest::Error) -> UpdateCheckError {
    if e.is_timeout() {
        check_err(
            "offline",
            "GitHub took too long to respond. Check your connection and try again.",
        )
    } else {
        check_err(
            "offline",
            "Could not reach GitHub. Check your connection and try again.",
        )
    }
}

/// When both endpoints fail, report the most informative error: a rate
/// limit or server error proves the network works, so it outranks an
/// "offline" from the other attempt (the old checker's core lie).
fn prefer_error(a: UpdateCheckError, b: UpdateCheckError) -> UpdateCheckError {
    fn rank(kind: &str) -> u8 {
        match kind {
            "rate_limited" => 5,
            "server" => 4,
            "not_found" => 3,
            "http" => 2,
            "bad_payload" => 1,
            _ => 0, // offline
        }
    }
    if rank(b.kind) > rank(a.kind) {
        b
    } else {
        a
    }
}

fn header_u64(resp: &reqwest::blocking::Response, name: &str) -> Option<u64> {
    resp.headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok())
}

fn now_epoch() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn status_error(resp: &reqwest::blocking::Response) -> UpdateCheckError {
    classify_http_error(
        resp.status().as_u16(),
        header_u64(resp, "retry-after"),
        header_u64(resp, "x-ratelimit-remaining"),
        header_u64(resp, "x-ratelimit-reset"),
        now_epoch(),
    )
}

/* ------------------------------ check clients ----------------------------- */

/// Shared clients, built once: constructing a reqwest client loads the
/// native TLS root store, and the check fires on every boot. The build
/// result is cached too, so a build failure keeps reporting the same
/// error instead of panicking. `Client` clones share the pool.
/// The page client must NOT follow redirects — the `Location` header
/// *is* the answer. The API client follows them as usual.
fn page_client() -> Result<reqwest::blocking::Client, UpdateCheckError> {
    static CLIENT: OnceLock<Result<reqwest::blocking::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::blocking::Client::builder()
                .timeout(UPDATE_CHECK_TIMEOUT)
                .connect_timeout(UPDATE_CONNECT_TIMEOUT_CHECK)
                // No idle pooling: checks are rare, and a pooled
                // connection GitHub/NAT dropped while idle fails on
                // reuse — a first-click-fails, second-click-works
                // pattern. A fresh connection costs ~one handshake.
                .pool_max_idle_per_host(0)
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|e| format!("update client: {e}"))
        })
        .clone()
        .map_err(|e| check_err("http", e))
}

fn api_client() -> Result<reqwest::blocking::Client, UpdateCheckError> {
    static CLIENT: OnceLock<Result<reqwest::blocking::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::blocking::Client::builder()
                .timeout(UPDATE_CHECK_TIMEOUT)
                .connect_timeout(UPDATE_CONNECT_TIMEOUT_CHECK)
                .pool_max_idle_per_host(0)
                .build()
                .map_err(|e| format!("update client: {e}"))
        })
        .clone()
        .map_err(|e| check_err("http", e))
}

fn user_agent(current: &str) -> String {
    format!("AniFam/{current}")
}

/// Primary check: the rate-limit-free redirect endpoint.
fn check_via_page(
    client: &reqwest::blocking::Client,
    url: &str,
    current: &str,
) -> Result<ReleaseInfo, UpdateCheckError> {
    let resp = client
        .get(url)
        .header(reqwest::header::USER_AGENT, user_agent(current))
        .send()
        .map_err(|e| classify_transport_error(&e))?;
    let status = resp.status();
    if status.is_redirection() {
        let location = resp
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        return tag_from_location(location)
            .and_then(|tag| release_info_for_tag(&tag))
            .ok_or_else(|| {
                check_err(
                    "bad_payload",
                    "GitHub returned an unexpected response. Please try again later.",
                )
            });
    }
    if status.is_success() {
        // 200 instead of a redirect means the endpoint changed shape
        // (or an intercepting proxy served a page). Not an update.
        return Err(check_err(
            "bad_payload",
            "GitHub returned an unexpected response. Please try again later.",
        ));
    }
    Err(status_error(&resp))
}

/// Fallback / enrichment check: the REST API (rate-limited, but carries
/// the asset list, size, digest and notes).
fn check_via_api(
    client: &reqwest::blocking::Client,
    url: &str,
    current: &str,
    timeout: Duration,
) -> Result<ReleaseInfo, UpdateCheckError> {
    let resp = client
        .get(url)
        .timeout(timeout)
        .header(reqwest::header::USER_AGENT, user_agent(current))
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .header("x-github-api-version", "2022-11-28")
        .send()
        .map_err(|e| classify_transport_error(&e))?;
    if !resp.status().is_success() {
        return Err(status_error(&resp));
    }
    let text = resp.text().map_err(|e| classify_transport_error(&e))?;
    let json: serde_json::Value = serde_json::from_str(&text).map_err(|_| {
        check_err(
            "bad_payload",
            "GitHub returned an unexpected response. Please try again later.",
        )
    })?;
    parse_release(&json).ok_or_else(|| {
        check_err(
            "bad_payload",
            "GitHub returned an unexpected response. Please try again later.",
        )
    })
}

/// The full check against explicit endpoints (the live wrapper below
/// passes the real ones; tests pass loopback fixtures).
///
/// 1. Redirect endpoint first — no API quota spent. Up to date (or
///    ahead): done, zero API calls.
/// 2. A newer release exists: one best-effort API call enriches it with
///    the real asset URL/size/digest/notes. Enrichment failing (rate
///    limit included) never fails the check — the constructed asset
///    URL from the tag still downloads.
/// 3. Redirect endpoint failed: the API is the fallback. Both failing
///    reports the most informative error (see `prefer_error`).
fn check_latest_with(
    page: &reqwest::blocking::Client,
    api: &reqwest::blocking::Client,
    page_url: &str,
    api_url: &str,
    current: &str,
) -> Result<ReleaseInfo, UpdateCheckError> {
    // One retry of the primary endpoint on a transient failure
    // (transport drop/stall or GitHub 5xx): the exact failures that
    // made the old one-shot check intermittent. Deterministic answers
    // (rate limit, not found, bad payload) are not retried.
    let page_result = match check_via_page(page, page_url, current) {
        Err(e) if e.kind == "offline" || e.kind == "server" => {
            std::thread::sleep(UPDATE_RETRY_DELAY);
            match check_via_page(page, page_url, current) {
                Ok(info) => Ok(info),
                Err(retry_err) => Err(prefer_error(e, retry_err)),
            }
        }
        other => other,
    };
    match page_result {
        Ok(info) => {
            if !is_newer(current, &info.tag) {
                return Ok(info);
            }
            match check_via_api(api, api_url, current, UPDATE_ENRICH_TIMEOUT) {
                Ok(enriched)
                    if enriched.tag == info.tag
                        || is_newer(&info.tag, &enriched.tag) =>
                {
                    let mut enriched = enriched;
                    if enriched.download_url.is_none() {
                        // Release published but the setup.exe asset is
                        // not uploaded yet (or renamed): keep the
                        // well-known URL; the download reports a clear
                        // 404 if it truly is missing.
                        enriched.download_url = info.download_url;
                    }
                    Ok(enriched)
                }
                _ => Ok(info),
            }
        }
        Err(page_err) => match check_via_api(api, api_url, current, UPDATE_CHECK_TIMEOUT) {
            Ok(info) => Ok(info),
            Err(api_err) => Err(prefer_error(page_err, api_err)),
        },
    }
}

/// Ask GitHub for the latest release. The caller decides what to do
/// with the result; a failure is a classified `UpdateCheckError`,
/// never an update.
pub fn check_latest(current: &str) -> Result<ReleaseInfo, UpdateCheckError> {
    check_latest_with(
        &page_client()?,
        &api_client()?,
        RELEASES_LATEST_PAGE_URL,
        RELEASES_LATEST_URL,
        current,
    )
}

/* ------------------------- installer download ----------------------------- */

/// Why an installer download did not produce a file. `Cancelled` is the
/// user asking to stop (Cancel button / closing the dialog), never an
/// error worth alarming them about; everything else is `Failed` with a
/// user-ready English message that says what actually happened
/// (round 50: the dialog used to replace every failure with a generic
/// "check your connection", including GitHub 404/403/5xx).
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

fn dl_failed(msg: impl Into<String>) -> DownloadError {
    DownloadError::Failed(msg.into())
}

/// What the check learned about the installer asset, verified after the
/// download (round 50). Both are optional: on the redirect-only path
/// (API rate-limited) neither is known and the Content-Length match is
/// the integrity check, as before.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExpectedAsset {
    pub size: Option<u64>,
    pub sha256: Option<String>,
}

/// The async client for the installer download (round 27). Async, not
/// blocking: the blocking builder has no read timeout, so a connection
/// that stalls mid-body could only be bounded by the total timeout.
/// Shared and built once, like the check clients.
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

/// The partial-download sibling for one installer, e.g.
/// `AniFam_2.3.33_x64-setup.exe.part`. Round 50: the name is stable
/// (round 27 made it unique per attempt) so a retry after a failure
/// resumes with a Range request instead of starting over — the busy
/// flag in the Tauri command already prevents concurrent downloads,
/// the filename carries the version so a stale partial can never be
/// mistaken for another release's bytes, and size + SHA-256 verify the
/// result before anything is renamed or launched. The installer only
/// appears under its real name once complete, so a partial file can
/// never be launched by mistake.
fn part_path(dest: &Path) -> PathBuf {
    let name = dest
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "installer".to_string());
    dest.with_file_name(format!("{name}.part"))
}

/// Stream a release asset to `dest`, calling `on_progress` with
/// `(downloaded_bytes, total_bytes_or_None)` as bytes land so the UI can
/// show a progress bar — throttled to one call per 256 KiB (plus the
/// final total, always), because the caller turns each call into a
/// Tauri event to the renderer.
///
/// Round 27: async end to end, cancel polled while waiting for bytes,
/// connect/read/total timeouts bound every network failure, and the
/// body lands in a `.part` sibling renamed to `dest` only after the
/// byte count matches — a failed, stalled, truncated or cancelled
/// download never launches.
/// Round 50: a failure keeps the `.part` so Retry resumes where it
/// stopped (Range request; a server that ignores Range restarts
/// cleanly); Cancel still deletes it (the user asked to stop). The
/// finished file is verified against the expected size and SHA-256
/// digest when the check provided them; a mismatch deletes the
/// partial and fails instead of launching a corrupt installer.
pub async fn download_asset<F: FnMut(u64, Option<u64>)>(
    url: &str,
    dest: &Path,
    cancel: &AtomicBool,
    expected: &ExpectedAsset,
    on_progress: F,
) -> Result<PathBuf, DownloadError> {
    let client = download_client().map_err(DownloadError::Failed)?;
    download_asset_with_client(&client, url, dest, cancel, expected, on_progress).await
}

async fn download_asset_with_client<F: FnMut(u64, Option<u64>)>(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    cancel: &AtomicBool,
    expected: &ExpectedAsset,
    mut on_progress: F,
) -> Result<PathBuf, DownloadError> {
    if cancel.load(AtomicOrdering::Relaxed) {
        return Err(DownloadError::Cancelled);
    }
    let part = part_path(dest);
    // At most two attempts: the second only when a stale partial made
    // the first unresumable (416 / mismatched Content-Range), in which
    // case the partial is dropped and the download restarts fresh.
    for attempt in 0..2 {
        let mut resume_from = tokio::fs::metadata(&part)
            .await
            .map(|m| m.len())
            .unwrap_or(0);
        if let Some(size) = expected.size {
            if resume_from == size && resume_from > 0 {
                // A previous attempt got every byte but died before the
                // rename/launch: verify and finish without network.
                return finish_part(&part, dest, expected).await;
            }
            if resume_from > size {
                let _ = tokio::fs::remove_file(&part).await;
                resume_from = 0;
            }
        }
        let mut req = client.get(url);
        if resume_from > 0 {
            req = req.header(reqwest::header::RANGE, format!("bytes={resume_from}-"));
        }
        let mut resp = req.send().await.map_err(|e| {
            if e.is_timeout() {
                dl_failed("The download timed out. Check your connection and try again — it will resume where it stopped.")
            } else {
                dl_failed("Could not reach GitHub to download the update. Check your connection and try again — it will resume where it stopped.")
            }
        })?;
        let status = resp.status();
        if status.as_u16() == 416 && resume_from > 0 && attempt == 0 {
            // The partial no longer matches the asset (re-uploaded
            // release): drop it and restart once, fresh.
            let _ = tokio::fs::remove_file(&part).await;
            continue;
        }
        if !status.is_success() {
            return Err(match status.as_u16() {
                404 => {
                    // The asset itself is gone; a kept partial can never
                    // complete, so do not offer a resume that 404s.
                    let _ = tokio::fs::remove_file(&part).await;
                    dl_failed("The installer file was not found on GitHub (HTTP 404). It may still be uploading — try again in a few minutes, or download it from the release page.")
                }
                403 | 429 => dl_failed("GitHub is rate-limiting downloads from your network. Please try again later — it will resume where it stopped."),
                500..=599 => dl_failed(format!("GitHub is having problems right now (HTTP {}). Please try again later — it will resume where it stopped.", status.as_u16())),
                code => dl_failed(format!("The download failed (HTTP {code}). Please try again.")),
            });
        }
        // 206 = Range honoured (append); 200 = full body (restart).
        let append = status.as_u16() == 206 && resume_from > 0;
        if status.as_u16() == 206 {
            // Trust, but verify: the range must start where we asked.
            let range_start = resp
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.strip_prefix("bytes "))
                .and_then(|v| v.split('-').next())
                .and_then(|v| v.parse::<u64>().ok());
            if range_start != Some(resume_from) {
                if attempt == 0 {
                    let _ = tokio::fs::remove_file(&part).await;
                    continue;
                }
                return Err(dl_failed(
                    "The download could not be resumed. Please try again.",
                ));
            }
        }
        let start = if append { resume_from } else { 0 };
        let total = expected.size.or_else(|| {
            resp.content_length()
                .map(|len| if append { start + len } else { len })
        });
        if start > 0 {
            on_progress(start, total);
        }
        let outcome =
            stream_to_part(&mut resp, &part, append, start, total, cancel, &mut on_progress)
                .await;
        return match outcome {
            Ok(done) => {
                // A cancel that landed after the last byte still wins:
                // the user asked to stop, so no installer is produced.
                if cancel.load(AtomicOrdering::Relaxed) {
                    let _ = tokio::fs::remove_file(&part).await;
                    return Err(DownloadError::Cancelled);
                }
                if done == 0 {
                    let _ = tokio::fs::remove_file(&part).await;
                    return Err(dl_failed(
                        "The download was empty. Please try again.",
                    ));
                }
                if let Some(expected_total) = total {
                    if done < expected_total {
                        // Keep the partial: Retry resumes from here.
                        return Err(dl_failed(format!(
                            "The download stopped early ({done} of {expected_total} bytes). Try again — it will resume where it stopped."
                        )));
                    }
                    if done > expected_total {
                        let _ = tokio::fs::remove_file(&part).await;
                        return Err(dl_failed(
                            "The downloaded file did not match the expected size, so it was discarded. Please try again.",
                        ));
                    }
                }
                finish_part(&part, dest, expected).await
            }
            Err(DownloadError::Cancelled) => {
                let _ = tokio::fs::remove_file(&part).await;
                Err(DownloadError::Cancelled)
            }
            // Failure keeps the partial for a resuming Retry.
            Err(e) => Err(e),
        };
    }
    Err(dl_failed("The download failed. Please try again."))
}

/// Verify the completed partial (expected size + SHA-256 when known)
/// and rename it to the installer name. A mismatch deletes the partial:
/// corrupt bytes must neither launch nor be resumed onto.
async fn finish_part(
    part: &Path,
    dest: &Path,
    expected: &ExpectedAsset,
) -> Result<PathBuf, DownloadError> {
    if let Some(size) = expected.size {
        let len = tokio::fs::metadata(part).await.map(|m| m.len()).unwrap_or(0);
        if len != size {
            let _ = tokio::fs::remove_file(part).await;
            return Err(dl_failed(
                "The downloaded file did not match the expected size, so it was discarded. Please try again.",
            ));
        }
    }
    if let Some(want) = &expected.sha256 {
        let bytes = tokio::fs::read(part).await.map_err(|_| {
            dl_failed("The download could not be verified. Please try again.")
        })?;
        use sha2::Digest as _;
        let got = format!("{:x}", sha2::Sha256::digest(&bytes));
        if !got.eq_ignore_ascii_case(want) {
            let _ = tokio::fs::remove_file(part).await;
            return Err(dl_failed(
                "The downloaded file failed its integrity check, so it was discarded. Please try again.",
            ));
        }
    }
    tokio::fs::rename(part, dest).await.map_err(|e| {
        dl_failed(format!(
            "The installer could not be saved: {e}"
        ))
    })?;
    Ok(dest.to_path_buf())
}

/// The byte-moving loop: response body → `.part` file, with progress
/// reporting and cancellation. Returns the total byte count in the
/// file (including any resumed prefix) on a clean EOF.
async fn stream_to_part<F: FnMut(u64, Option<u64>)>(
    resp: &mut reqwest::Response,
    part: &Path,
    append: bool,
    start: u64,
    total: Option<u64>,
    cancel: &AtomicBool,
    on_progress: &mut F,
) -> Result<u64, DownloadError> {
    use tokio::io::AsyncWriteExt;
    let mut file = if append {
        tokio::fs::OpenOptions::new()
            .append(true)
            .open(part)
            .await
    } else {
        tokio::fs::File::create(part).await
    }
    .map_err(|e| {
        dl_failed(format!(
            "The installer could not be saved: {e}"
        ))
    })?;
    let mut done: u64 = start;
    let mut reported: u64 = start;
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
                file.write_all(&bytes).await.map_err(|e| {
                    dl_failed(format!(
                        "The installer could not be saved: {e}"
                    ))
                })?;
                done += bytes.len() as u64;
                if done - reported >= 256 * 1024 || Some(done) == total {
                    reported = done;
                    on_progress(done, total);
                }
            }
            Ok(None) => break,
            Err(_) => {
                return Err(dl_failed(
                    "The connection dropped during the download. Try again — it will resume where it stopped.",
                ));
            }
        }
    }
    file.sync_all().await.map_err(|e| {
        dl_failed(format!(
            "The installer could not be saved: {e}"
        ))
    })?;
    // Final state always reported (unknown-total downloads end here).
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

    #[test]
    fn installer_name_pattern_is_exact() {
        let v = |n: &str| installer_version_from_name(n).map(|s| (s.major, s.minor, s.patch));
        assert_eq!(v("AniFam_2.3.46_x64-setup.exe"), Some((2, 3, 46)));
        assert_eq!(v("AniFam_2.3.46_x64-setup.exe.part"), Some((2, 3, 46)));
        assert_eq!(v("AniFam_2.3.46_x64_en-US.msi"), Some((2, 3, 46)));
        assert_eq!(v("AniFam_2.4.0-setup.exe"), Some((2, 4, 0)));
        assert_eq!(v("AniFam-Setup-2.1.3.exe"), Some((2, 1, 3)));
        // Browser duplicate + Windows case-insensitivity.
        assert_eq!(v("AniFam_2.3.45_x64-setup (1).exe"), Some((2, 3, 45)));
        assert_eq!(v("anifam_2.3.45_X64-SETUP.EXE"), Some((2, 3, 45)));
        // Anything else is not ours to delete.
        for name in [
            "AniFam_2.3_x64-setup.exe",
            "AniFam_2.3.46.1_x64-setup.exe",
            "AniFam_v2.3.46_x64-setup.exe",
            "AniFam_2.3.46-beta_x64-setup.exe",
            "AniFam_02.3.46_x64-setup.exe",
            "AniFam_2.3.46_x64-setup.exe.bak",
            "AniFam_2.3.46_x64-setup (copy).exe",
            "AniFam backup.exe",
            "AniFam.exe",
            "MovieBox_1.0.27_x64-setup.exe",
            "setup.exe",
        ] {
            assert_eq!(v(name), None, "{name}");
        }
    }

    #[test]
    fn update_downloads_go_to_app_data_not_downloads() {
        assert_eq!(
            update_dir(Path::new("/data/net.anifam.desktop")),
            PathBuf::from("/data/net.anifam.desktop/updates")
        );
    }

    #[test]
    fn cleanup_removes_only_old_anifam_installers() {
        let dir = std::env::temp_dir().join(format!(
            "anifam-cleanup-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        let seed = |name: &str| std::fs::write(dir.join(name), b"x").expect("seed");
        // At/below current 2.3.46: removed.
        seed("AniFam_2.3.45_x64-setup.exe");
        seed("AniFam_2.3.46_x64-setup.exe");
        seed("AniFam_2.3.46_x64_en-US.msi");
        seed("AniFam_2.3.44_x64-setup.exe.part");
        seed("AniFam_2.3.43_x64-setup (1).exe");
        seed("AniFam-Setup-2.1.3.exe");
        // Newer than running build: kept (hand-downloaded, not run yet).
        seed("AniFam_2.3.47_x64-setup.exe");
        seed("AniFam_2.4.0_x64-setup.exe.part");
        // Not the exact pattern: kept.
        seed("AniFam backup.exe");
        seed("MovieBox_1.0.27_x64-setup.exe");
        seed("notes.txt");
        // A folder with an installer name: kept.
        std::fs::create_dir(dir.join("AniFam_2.3.40_x64-setup.exe")).expect("mkdir decoy");

        let out = cleanup_old_installers(&dir, "2.3.46");
        let removed: Vec<String> = out
            .removed
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            removed,
            [
                "AniFam-Setup-2.1.3.exe",
                "AniFam_2.3.43_x64-setup (1).exe",
                "AniFam_2.3.44_x64-setup.exe.part",
                "AniFam_2.3.45_x64-setup.exe",
                "AniFam_2.3.46_x64-setup.exe",
                "AniFam_2.3.46_x64_en-US.msi",
            ]
        );
        assert!(out.failed.is_empty());
        for kept in [
            "AniFam_2.3.47_x64-setup.exe",
            "AniFam_2.4.0_x64-setup.exe.part",
            "AniFam backup.exe",
            "MovieBox_1.0.27_x64-setup.exe",
            "notes.txt",
            "AniFam_2.3.40_x64-setup.exe",
        ] {
            assert!(dir.join(kept).exists(), "kept: {kept}");
        }
        // Unparseable running version deletes nothing; missing folder is fine.
        let out = cleanup_old_installers(&dir, "garbage");
        assert!(out.removed.is_empty());
        assert!(dir.join("AniFam_2.3.47_x64-setup.exe").exists());
        let out = cleanup_old_installers(&dir.join("nope"), "2.3.46");
        assert_eq!(out, InstallerCleanup::default());
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn fake_release_json() -> serde_json::Value {
        serde_json::json!({
            "tag_name": "v2.4.0",
            "body": "## What's new in 2.4.0\n\n- **Faster** startup\n- Bug fixes",
            "html_url": "https://github.com/VertexShihab/AniFam-Desktop/releases/tag/v2.4.0",
            "assets": [
                { "name": "AniFam_2.4.0_x64_en-US.msi", "browser_download_url": "https://github.com/VertexShihab/AniFam-Desktop/releases/download/v2.4.0/AniFam_2.4.0_x64_en-US.msi" },
                { "name": "AniFam_2.4.0_x64-setup.exe", "size": 4844563, "digest": "sha256:8b6dc03e07812e4ae1f8b5b8305bfd18129687abbc4d89d2e826c7eca5f99fc7", "browser_download_url": "https://github.com/VertexShihab/AniFam-Desktop/releases/download/v2.4.0/AniFam_2.4.0_x64-setup.exe" },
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
        // Round 50: size + digest + cleaned notes ride along for the
        // download verification and the dialog's What's new.
        assert_eq!(info.asset_size, Some(4844563));
        assert_eq!(
            info.asset_digest.as_deref(),
            Some("8b6dc03e07812e4ae1f8b5b8305bfd18129687abbc4d89d2e826c7eca5f99fc7")
        );
        assert_eq!(
            info.notes.as_deref(),
            Some("What's new in 2.4.0\n\nFaster startup\nBug fixes")
        );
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
    use std::sync::atomic::AtomicU64;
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

    /// Like `serve_once`, but the handler also gets the raw request
    /// head (to assert the Range header on a resume).
    fn serve_once_req<F>(handler: F) -> String
    where
        F: FnOnce(&str, &mut TcpStream) + Send + 'static,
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
                handler(&String::from_utf8_lossy(&seen), &mut stream);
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
            &ExpectedAsset::default(),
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
    async fn download_truncated_body_fails_and_keeps_partial_for_resume() {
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
            &ExpectedAsset::default(),
            |_, _| {},
        )
        .await
        .expect_err("truncated download must fail");
        assert!(matches!(err, DownloadError::Failed(_)), "{err:?}");
        assert!(!dest.exists(), "no corrupt installer left behind");
        // Round 50: the partial stays so Retry resumes instead of
        // restarting; it can never launch under the installer name.
        assert_eq!(part_leftovers(&dest).len(), 1, "partial kept for resume");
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
            &ExpectedAsset::default(),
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
        assert_eq!(part_leftovers(&dest).len(), 1, "partial kept for resume");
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
            &ExpectedAsset::default(),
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
            &ExpectedAsset::default(),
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
            &ExpectedAsset::default(),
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

    /* ---- round 50: redirect-first check, classification, retry ---- */

    #[test]
    fn tag_from_redirect_location() {
        assert_eq!(
            tag_from_location(
                "https://github.com/VertexShihab/AniFam-Desktop/releases/tag/v2.3.32"
            )
            .as_deref(),
            Some("v2.3.32")
        );
        assert_eq!(
            tag_from_location("/VertexShihab/AniFam-Desktop/releases/tag/v2.4.0").as_deref(),
            Some("v2.4.0")
        );
        assert_eq!(tag_from_location("https://github.com/login"), None);
        assert_eq!(
            tag_from_location("https://github.com/x/y/releases/tag/not-a-version"),
            None
        );
        assert_eq!(tag_from_location(""), None);
    }

    #[test]
    fn redirect_tag_builds_well_known_asset_url() {
        let info = release_info_for_tag("v2.3.33").expect("info");
        assert_eq!(info.version, "2.3.33");
        assert_eq!(
            info.download_url.as_deref(),
            Some("https://github.com/VertexShihab/AniFam-Desktop/releases/download/v2.3.33/AniFam_2.3.33_x64-setup.exe")
        );
        assert_eq!(info.asset_size, None);
        assert_eq!(info.asset_digest, None);
    }

    #[test]
    fn http_errors_are_classified_not_called_offline() {
        // 403 with an exhausted quota: rate limited, wait from reset.
        let e = classify_http_error(403, None, Some(0), Some(1_700_000_600), 1_700_000_000);
        assert_eq!(e.kind, "rate_limited");
        assert_eq!(e.retry_after_secs, Some(600));
        // 429 with Retry-After.
        let e = classify_http_error(429, Some(120), None, None, 0);
        assert_eq!(e.kind, "rate_limited");
        assert_eq!(e.retry_after_secs, Some(120));
        // The user's guess: 503 is a server error, never "are you online".
        let e = classify_http_error(503, None, None, None, 0);
        assert_eq!(e.kind, "server");
        assert!(e.message.contains("503"));
        assert_eq!(classify_http_error(404, None, None, None, 0).kind, "not_found");
        assert_eq!(classify_http_error(418, None, None, None, 0).kind, "http");
    }

    #[test]
    fn setup_exe_fallback_never_picks_the_msi() {
        let mut json = fake_release_json();
        json["assets"] = serde_json::json!([
            { "name": "AniFam_2.4.0_x64_en-US.msi", "browser_download_url": "https://example.invalid/a.msi" },
            { "name": "AniFam_2.4.0-setup.exe", "browser_download_url": "https://example.invalid/a-setup.exe" }
        ]);
        let info = parse_release(&json).expect("parse");
        assert_eq!(
            info.download_url.as_deref(),
            Some("https://example.invalid/a-setup.exe")
        );
    }

    /// Multi-request fixture server: each path gets a queue of canned
    /// responses (status line + extra headers + body); a `None` entry
    /// drops the connection without answering (transient failure).
    /// Returns the base URL and per-path hit counts.
    type FixtureRoutes =
        std::collections::HashMap<String, Vec<Option<(u16, Vec<(String, String)>, String)>>>;
    fn serve_routes(
        routes: FixtureRoutes,
    ) -> (String, Arc<std::sync::Mutex<std::collections::HashMap<String, usize>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let hits = Arc::new(std::sync::Mutex::new(std::collections::HashMap::new()));
        let hits2 = hits.clone();
        let queues = Arc::new(std::sync::Mutex::new(routes));
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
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
                let req = String::from_utf8_lossy(&seen).into_owned();
                let path = req
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("/")
                    .to_string();
                *hits2.lock().unwrap().entry(path.clone()).or_insert(0) += 1;
                let next = {
                    let mut q = queues.lock().unwrap();
                    q.get_mut(&path).and_then(|v| {
                        if v.is_empty() {
                            None
                        } else {
                            Some(v.remove(0))
                        }
                    })
                };
                match next {
                    Some(Some((status, headers, body))) => {
                        let mut head = format!(
                            "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n",
                            body.len()
                        );
                        for (k, v) in headers {
                            head.push_str(&format!("{k}: {v}\r\n"));
                        }
                        head.push_str("\r\n");
                        let _ = stream.write_all(head.as_bytes());
                        let _ = stream.write_all(body.as_bytes());
                    }
                    // Dropped connection / unscripted path: hang up.
                    _ => {}
                }
            }
        });
        (format!("http://{addr}"), hits)
    }

    fn page_client_test() -> reqwest::blocking::Client {
        reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(5))
            .pool_max_idle_per_host(0)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("page client")
    }

    fn api_client_test() -> reqwest::blocking::Client {
        reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(5))
            .pool_max_idle_per_host(0)
            .build()
            .expect("api client")
    }

    fn redirect_to(tag: &str) -> Option<(u16, Vec<(String, String)>, String)> {
        Some((
            302,
            vec![(
                "Location".to_string(),
                format!("https://github.com/VertexShihab/AniFam-Desktop/releases/tag/{tag}"),
            )],
            String::new(),
        ))
    }

    fn api_release(tag: &str) -> Option<(u16, Vec<(String, String)>, String)> {
        let version = tag.strip_prefix('v').unwrap_or(tag);
        Some((
            200,
            vec![("Content-Type".to_string(), "application/json".to_string())],
            serde_json::json!({
                "tag_name": tag,
                "html_url": format!("https://github.com/VertexShihab/AniFam-Desktop/releases/tag/{tag}"),
                "body": "## What's new\n\n- Fixture notes",
                "assets": [{
                    "name": format!("AniFam_{version}_x64-setup.exe"),
                    "size": 12345,
                    "digest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    "browser_download_url": format!("https://github.com/VertexShihab/AniFam-Desktop/releases/download/{tag}/AniFam_{version}_x64-setup.exe")
                }]
            })
            .to_string(),
        ))
    }

    #[test]
    fn check_up_to_date_never_spends_an_api_call() {
        let (base, hits) = serve_routes(std::collections::HashMap::from([
            ("/latest".to_string(), vec![redirect_to("v2.3.32")]),
            ("/api".to_string(), vec![api_release("v2.3.32")]),
        ]));
        let info = check_latest_with(
            &page_client_test(),
            &api_client_test(),
            &format!("{base}/latest"),
            &format!("{base}/api"),
            "2.3.32",
        )
        .expect("check");
        assert_eq!(info.tag, "v2.3.32");
        assert!(!is_newer("2.3.32", &info.tag));
        assert_eq!(hits.lock().unwrap().get("/api"), None, "API untouched");
    }

    #[test]
    fn check_update_enriches_from_api() {
        let (base, hits) = serve_routes(std::collections::HashMap::from([
            ("/latest".to_string(), vec![redirect_to("v2.3.33")]),
            ("/api".to_string(), vec![api_release("v2.3.33")]),
        ]));
        let info = check_latest_with(
            &page_client_test(),
            &api_client_test(),
            &format!("{base}/latest"),
            &format!("{base}/api"),
            "2.3.32",
        )
        .expect("check");
        assert_eq!(info.asset_size, Some(12345));
        assert!(info.asset_digest.is_some());
        assert_eq!(info.notes.as_deref(), Some("What's new\n\nFixture notes"));
        assert_eq!(hits.lock().unwrap().get("/api"), Some(&1));
    }

    #[test]
    fn check_update_survives_api_rate_limit() {
        // The old checker's failure mode: API 403. Now enrichment is
        // best-effort and the constructed asset URL still works.
        let (base, _hits) = serve_routes(std::collections::HashMap::from([
            ("/latest".to_string(), vec![redirect_to("v2.3.33")]),
            (
                "/api".to_string(),
                vec![Some((
                    403,
                    vec![
                        ("x-ratelimit-remaining".to_string(), "0".to_string()),
                        ("retry-after".to_string(), "900".to_string()),
                    ],
                    "{\"message\":\"API rate limit exceeded\"}".to_string(),
                ))],
            ),
        ]));
        let info = check_latest_with(
            &page_client_test(),
            &api_client_test(),
            &format!("{base}/latest"),
            &format!("{base}/api"),
            "2.3.32",
        )
        .expect("rate-limited enrichment must not fail the check");
        assert_eq!(info.tag, "v2.3.33");
        assert!(info.download_url.is_some());
        assert_eq!(info.asset_digest, None);
    }

    #[test]
    fn check_retries_a_transient_failure() {
        // Intermittency fixture: first attempt 503, retry succeeds —
        // the old one-shot check reported this as "are you online?".
        let (base, hits) = serve_routes(std::collections::HashMap::from([
            (
                "/latest".to_string(),
                vec![
                    Some((503, vec![], "unicorn".to_string())),
                    redirect_to("v2.3.32"),
                ],
            ),
            ("/api".to_string(), vec![api_release("v2.3.32")]),
        ]));
        let info = check_latest_with(
            &page_client_test(),
            &api_client_test(),
            &format!("{base}/latest"),
            &format!("{base}/api"),
            "2.3.32",
        )
        .expect("retry must recover");
        assert_eq!(info.tag, "v2.3.32");
        assert_eq!(hits.lock().unwrap().get("/latest"), Some(&2));
        assert_eq!(hits.lock().unwrap().get("/api"), None);
    }

    #[test]
    fn check_retries_a_dropped_connection() {
        let (base, hits) = serve_routes(std::collections::HashMap::from([
            ("/latest".to_string(), vec![None, redirect_to("v2.3.32")]),
            ("/api".to_string(), vec![api_release("v2.3.32")]),
        ]));
        let info = check_latest_with(
            &page_client_test(),
            &api_client_test(),
            &format!("{base}/latest"),
            &format!("{base}/api"),
            "2.3.32",
        )
        .expect("retry must recover from a dropped connection");
        assert_eq!(info.tag, "v2.3.32");
        assert_eq!(hits.lock().unwrap().get("/latest"), Some(&2));
    }

    #[test]
    fn check_falls_back_to_api_when_page_fails() {
        let (base, _hits) = serve_routes(std::collections::HashMap::from([
            (
                "/latest".to_string(),
                vec![
                    Some((503, vec![], String::new())),
                    Some((503, vec![], String::new())),
                ],
            ),
            ("/api".to_string(), vec![api_release("v2.3.33")]),
        ]));
        let info = check_latest_with(
            &page_client_test(),
            &api_client_test(),
            &format!("{base}/latest"),
            &format!("{base}/api"),
            "2.3.32",
        )
        .expect("API fallback");
        assert_eq!(info.tag, "v2.3.33");
        assert_eq!(info.asset_size, Some(12345));
    }

    #[test]
    fn check_both_failing_reports_the_real_cause() {
        // Page 503 (x2 with retry) + API 403 rate limit: the report
        // must be rate limiting, never offline.
        let (base, _hits) = serve_routes(std::collections::HashMap::from([
            (
                "/latest".to_string(),
                vec![
                    Some((503, vec![], String::new())),
                    Some((503, vec![], String::new())),
                ],
            ),
            (
                "/api".to_string(),
                vec![Some((
                    403,
                    vec![("retry-after".to_string(), "600".to_string())],
                    String::new(),
                ))],
            ),
        ]));
        let err = check_latest_with(
            &page_client_test(),
            &api_client_test(),
            &format!("{base}/latest"),
            &format!("{base}/api"),
            "2.3.32",
        )
        .expect_err("both failing must error");
        assert_eq!(err.kind, "rate_limited");
        assert_eq!(err.retry_after_secs, Some(600));
    }

    #[test]
    fn check_malformed_payloads_are_bad_payload_not_offline() {
        let (base, _hits) = serve_routes(std::collections::HashMap::from([
            (
                "/latest".to_string(),
                vec![Some((200, vec![], "<html>proxy page</html>".to_string()))],
            ),
            (
                "/api".to_string(),
                vec![Some((200, vec![], "not json".to_string()))],
            ),
        ]));
        let err = check_latest_with(
            &page_client_test(),
            &api_client_test(),
            &format!("{base}/latest"),
            &format!("{base}/api"),
            "2.3.32",
        )
        .expect_err("malformed must error");
        assert_eq!(err.kind, "bad_payload");
    }

    #[test]
    fn check_offline_is_offline() {
        // Nothing listening on either port.
        let err = check_latest_with(
            &page_client_test(),
            &api_client_test(),
            "http://127.0.0.1:1/latest",
            "http://127.0.0.1:1/api",
            "2.3.32",
        )
        .expect_err("offline must error");
        assert_eq!(err.kind, "offline");
    }

    /* ---- round 50: resume + integrity-verified download ---- */

    #[tokio::test]
    async fn download_resumes_from_kept_partial() {
        let dest = temp_dest("resume");
        let part = part_path(&dest);
        std::fs::write(&part, vec![7u8; 400_000]).expect("seed partial");
        let url = serve_once_req(|req, stream| {
            assert!(
                req.to_lowercase().contains("range: bytes=400000-"),
                "resume must send Range, got: {req}"
            );
            let head = "HTTP/1.1 206 Partial Content\r\nContent-Length: 200000\r\nContent-Range: bytes 400000-599999/600000\r\nConnection: close\r\n\r\n";
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(&vec![7u8; 200_000]);
        });
        let cancel = AtomicBool::new(false);
        let mut progress: Vec<(u64, Option<u64>)> = Vec::new();
        let out = download_asset_with_client(
            &test_client(Duration::from_secs(10)),
            &url,
            &dest,
            &cancel,
            &ExpectedAsset {
                size: Some(600_000),
                sha256: None,
            },
            |done, total| progress.push((done, total)),
        )
        .await
        .expect("resumed download");
        assert_eq!(out, dest);
        assert_eq!(std::fs::read(&dest).expect("file").len(), 600_000);
        assert!(part_leftovers(&dest).is_empty());
        assert_eq!(progress.first(), Some(&(400_000, Some(600_000))));
        assert_eq!(progress.last(), Some(&(600_000, Some(600_000))));
    }

    #[tokio::test]
    async fn download_restarts_when_range_ignored() {
        let dest = temp_dest("range-ignored");
        std::fs::write(part_path(&dest), vec![9u8; 400_000]).expect("seed partial");
        let url = serve_once(|stream| {
            // Server ignores Range and sends the whole body with 200.
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 600000\r\nConnection: close\r\n\r\n",
            );
            let _ = stream.write_all(&vec![7u8; 600_000]);
        });
        let cancel = AtomicBool::new(false);
        download_asset_with_client(
            &test_client(Duration::from_secs(10)),
            &url,
            &dest,
            &cancel,
            &ExpectedAsset::default(),
            |_, _| {},
        )
        .await
        .expect("download");
        let bytes = std::fs::read(&dest).expect("file");
        assert_eq!(bytes.len(), 600_000);
        assert!(bytes.iter().all(|b| *b == 7), "no stale prefix kept");
    }

    #[tokio::test]
    async fn download_verifies_sha256_and_discards_mismatch() {
        use sha2::Digest as _;
        let body = vec![7u8; 600_000];
        let good = format!("{:x}", sha2::Sha256::digest(&body));
        // Matching digest: succeeds.
        let dest = temp_dest("sha-ok");
        let body2 = body.clone();
        let url = serve_once(move |stream| {
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body2.len()
            );
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(&body2);
        });
        let cancel = AtomicBool::new(false);
        download_asset_with_client(
            &test_client(Duration::from_secs(10)),
            &url,
            &dest,
            &cancel,
            &ExpectedAsset {
                size: Some(600_000),
                sha256: Some(good),
            },
            |_, _| {},
        )
        .await
        .expect("verified download");
        assert!(dest.exists());
        // Wrong digest: discarded, nothing launchable, no partial kept.
        let dest = temp_dest("sha-bad");
        let url = serve_once(move |stream| {
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(&body);
        });
        let err = download_asset_with_client(
            &test_client(Duration::from_secs(10)),
            &url,
            &dest,
            &cancel,
            &ExpectedAsset {
                size: Some(600_000),
                sha256: Some("0".repeat(64)),
            },
            |_, _| {},
        )
        .await
        .expect_err("digest mismatch must fail");
        assert!(err.to_string().contains("integrity"), "{err}");
        assert!(!dest.exists());
        assert!(part_leftovers(&dest).is_empty());
    }

    #[tokio::test]
    async fn download_404_message_is_not_a_connection_blame() {
        let url = serve_once(|stream| {
            let _ = stream.write_all(
                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
        });
        let dest = temp_dest("dl404");
        let cancel = AtomicBool::new(false);
        let err = download_asset_with_client(
            &test_client(Duration::from_secs(10)),
            &url,
            &dest,
            &cancel,
            &ExpectedAsset::default(),
            |_, _| {},
        )
        .await
        .expect_err("404 must fail");
        assert!(err.to_string().contains("404"), "{err}");
        assert!(!dest.exists());
    }
}
