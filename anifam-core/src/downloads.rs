//! Offline episode downloads, ported from Electron `src/downloads.js`
//! faithfully (behaviour, bugs included, except where noted).
//!
//! The API hands out a download grant that is just a playback source plus
//! a `download_id` and an expiry, so an episode is stored as the HLS
//! playlist it came from, rewritten to point at local segment files. The
//! renderer then plays it back through the normal hls.js path against the
//! loopback file server ([`start_server`]).
//!
//! Notes on the port:
//!
//! * `pick_variant` returns just the chosen URL (`Option<String>`); the JS
//!   returns `{ url, height }`. The height is only used for the choice, so
//!   nothing is lost — the recorded cases assert the URL (and the height
//!   is recorded in the case files for reference).
//! * Where the JS `new URL(uri, base)` throws on a malformed base/URI,
//!   `pick_variant` skips that variant and `relink` leaves that URI
//!   untouched instead of throwing: a single bad line in a playlist must
//!   not fail a whole download in the Tauri build, where there is no
//!   renderer `try/catch` around the call. Valid URLs behave identically
//!   (see `tests/cases/`).
//! * `run_grab` takes the `cancelled` set explicitly (the JS keeps a
//!   module-level `Set`); on `Err("cancelled")` the caller deletes the
//!   folder with [`remove_local`], mirroring the JS `dl:start` handler.
//! * `start_server` binds a fresh listener per call (the JS keeps a
//!   singleton); the Tauri layer calls it once and keeps the port.
//! * `downloads.js` `getText`/`getBytes` use bare `fetch` (no timeout);
//!   this port likewise sets no request timeout on the download client.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use url::Url;

/// MIME map from `downloads.js:10-17`.
fn mime_for(path: &Path) -> &'static str {
    // Case-insensitive compare on the borrowed extension — the old
    // `to_lowercase()` allocated a String per file served. (Extensions
    // here are ASCII; no non-ASCII char lowercases into these names.)
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    if ext.eq_ignore_ascii_case("m3u8") {
        "application/vnd.apple.mpegurl"
    } else if ext.eq_ignore_ascii_case("ts") {
        "video/mp2t"
    } else if ext.eq_ignore_ascii_case("m4s") || ext.eq_ignore_ascii_case("mp4") {
        "video/mp4"
    } else if ext.eq_ignore_ascii_case("vtt") {
        "text/vtt"
    } else if ext.eq_ignore_ascii_case("json") {
        "application/json"
    } else {
        "application/octet-stream"
    }
}

/// Segment/key download job produced by [`relink`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DownloadJob {
    pub url: String,
    pub name: String,
}

/// Progress report, mirroring the JS `dl:progress` patch
/// `{ id, state, done, total, bytes }`. `state` is `"downloading"` while
/// segments are flowing and `"paused"` while a paused grab is held
/// (round 15, item 7) — the renderer keys its Pause/Resume button off it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProgressEvent {
    pub id: String,
    pub state: String,
    pub done: usize,
    pub total: usize,
    pub bytes: u64,
}

/// Pause control for in-flight grabs (round 15, item 7).
///
/// Segment files are written whole — a fetch either completes and the
/// file lands on disk, or it fails and the grab errors — so there is
/// never a partial segment to resume. Pausing therefore needs no HTTP
/// `Range` support from the server: workers simply stop taking new jobs
/// while the id is paused, and resume picks up the same cursor, so
/// already-downloaded segments are never fetched again. No `Range` is
/// ever sent, so a server that refuses `Range` cannot break a resume.
#[derive(Debug, Default)]
pub struct PauseControl {
    paused: Mutex<HashSet<String>>,
    changed: Condvar,
}

impl PauseControl {
    pub fn new() -> Self {
        Self::default()
    }

    /// Hold `id`: workers finish the segment they are on, then wait.
    pub fn pause(&self, id: &str) {
        if let Ok(mut guard) = self.paused.lock() {
            guard.insert(id.to_string());
        }
        self.changed.notify_all();
    }

    /// Release `id` and wake its workers; also the way to wake a paused
    /// worker for a cancel (see [`PauseControl::wait_while_paused`]).
    pub fn resume(&self, id: &str) {
        if let Ok(mut guard) = self.paused.lock() {
            guard.remove(id);
        }
        self.changed.notify_all();
    }

    /// Wake every waiting worker without changing the paused set.
    pub fn wake(&self) {
        self.changed.notify_all();
    }

    pub fn is_paused(&self, id: &str) -> bool {
        self.paused.lock().map(|g| g.contains(id)).unwrap_or(false)
    }

    /// Block while `id` is paused. Returns `false` when the download was
    /// cancelled while waiting, so a paused worker still wakes for a
    /// cancel instead of sleeping through it; `true` means "resumed,
    /// carry on". Callers must check `cancelled` again after a `true`
    /// return only when they cannot afford one more job — the worker
    /// loop's own cancel check covers that.
    pub fn wait_while_paused(&self, id: &str, cancelled: &Arc<Mutex<HashSet<String>>>) -> bool {
        let mut guard = match self.paused.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        while guard.contains(id) {
            let is_cancelled = cancelled
                .lock()
                .map(|set| set.contains(id))
                .unwrap_or(false);
            if is_cancelled {
                return false;
            }
            guard = match self.changed.wait(guard) {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };
        }
        true
    }
}

/// Download concurrency (`downloads.js` `CONCURRENCY`).
pub const CONCURRENCY: usize = 4;

/// How many grabs may run at once (round 22, item 6-engine). The
/// renderer's batch picker already starts at most 3, but single starts
/// and overlapping batches were unbounded at engine level — each grab
/// runs [`CONCURRENCY`] segment workers, so a handful of extra grabs
/// meant dozens of parallel CDN connections. The gate caps that; extra
/// grabs wait in a FIFO queue with a `"queued"` progress state.
pub const MAX_CONCURRENT_GRABS: usize = 3;

/// Counting-semaphore gate over whole grabs, with a FIFO wait queue.
///
/// Lives here rather than in `main.rs` so it is unit-testable in
/// `anifam-core` (`main.rs` is the Tauri binary crate); `main.rs` owns
/// one `Arc<DownloadGate>` in its downloads state and every `dl_start`
/// thread acquires a permit before `run_grab`.
pub struct DownloadGate {
    max: usize,
    state: Mutex<GateState>,
    changed: Condvar,
}

#[derive(Default)]
struct GateState {
    /// Permits currently held.
    active: usize,
    /// FIFO tickets of waiting grabs. A new arrival may take a permit
    /// immediately only when nobody is queued — otherwise it lines up
    /// behind, so a queued grab is never starved by later starts
    /// barging into a freed slot.
    queue: std::collections::VecDeque<u64>,
    next_ticket: u64,
}

/// RAII permit: dropping it frees the slot and wakes the queue. Hold it
/// for exactly the duration of the grab (done / error / cancel alike).
pub struct GatePermit<'a> {
    gate: &'a DownloadGate,
}

impl Drop for GatePermit<'_> {
    fn drop(&mut self) {
        if let Ok(mut state) = self.gate.state.lock() {
            state.active = state.active.saturating_sub(1);
        }
        self.gate.changed.notify_all();
    }
}

impl DownloadGate {
    pub fn new(max: usize) -> Self {
        DownloadGate {
            max: max.max(1),
            state: Mutex::new(GateState::default()),
            changed: Condvar::new(),
        }
    }

    /// Permits currently held (diagnostics/tests).
    pub fn active(&self) -> usize {
        self.state.lock().map(|s| s.active).unwrap_or(0)
    }

    /// Wake every waiter so it re-checks its cancel flag now instead of
    /// at the next timed wait. `dl_remove` calls this after inserting
    /// the id into the cancelled set.
    pub fn wake(&self) {
        self.changed.notify_all();
    }

    /// Take a permit, waiting in the FIFO queue while `max` grabs are
    /// already running. `on_queued` fires exactly once, only if the
    /// grab actually has to wait (the caller emits the `"queued"`
    /// progress event there); it is called without the gate lock held.
    ///
    /// Returns `None` when `id` is in `cancelled` — checked before
    /// queueing and throughout the wait (timed waits, so even a missed
    /// [`DownloadGate::wake`] cannot strand a cancelled grab) — meaning
    /// the grab must abort without running. Pausing while queued needs
    /// no gate support: the id stays in the caller's running set, the
    /// pause flag is keyed by id, and `run_grab`'s workers honour it
    /// the moment the permit lands.
    pub fn acquire(
        &self,
        id: &str,
        cancelled: &Arc<Mutex<HashSet<String>>>,
        on_queued: impl FnOnce(),
    ) -> Option<GatePermit<'_>> {
        let is_cancelled = || {
            cancelled
                .lock()
                .map(|set| set.contains(id))
                .unwrap_or(false)
        };
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if is_cancelled() {
            return None;
        }
        if state.queue.is_empty() && state.active < self.max {
            state.active += 1;
            return Some(GatePermit { gate: self });
        }
        let ticket = state.next_ticket;
        state.next_ticket += 1;
        state.queue.push_back(ticket);
        drop(state);
        on_queued();
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if is_cancelled() {
                state.queue.retain(|&t| t != ticket);
                self.changed.notify_all();
                return None;
            }
            if state.queue.front() == Some(&ticket) && state.active < self.max {
                state.queue.pop_front();
                state.active += 1;
                // Another slot may still be free (several permits
                // dropped at once): let the next head re-check.
                self.changed.notify_all();
                return Some(GatePermit { gate: self });
            }
            state = match self.changed.wait_timeout(state, Duration::from_millis(250)) {
                Ok((guard, _)) => guard,
                Err(e) => e.into_inner().0,
            };
        }
    }
}

/// Extension of a URI's path part (query/fragment stripped), lowercased
/// with the dot — JS `extOf`, `/\.([a-z0-9]{1,5})$/i`. `""` when there is
/// no such extension.
pub fn ext_of(uri: &str) -> String {
    let pathname = uri.split(['?', '#']).next().unwrap_or("");
    let Some(dot) = pathname.rfind('.') else {
        return String::new();
    };
    let ext = &pathname[dot + 1..];
    if ext.is_empty() || ext.len() > 5 || !ext.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return String::new();
    }
    format!(".{}", ext.to_ascii_lowercase())
}

/// Parse `KEY=VALUE,KEY="QUOTED VALUE"` attribute lists — JS `parseAttrs`,
/// `/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g`.
fn parse_attrs(line: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if !(b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'-') {
            i += 1;
            continue;
        }
        let key_start = i;
        while i < bytes.len()
            && (bytes[i].is_ascii_uppercase() || bytes[i].is_ascii_digit() || bytes[i] == b'-')
        {
            i += 1;
        }
        let key = &line[key_start..i];
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        let value;
        if i < bytes.len() && bytes[i] == b'"' {
            i += 1;
            let val_start = i;
            while i < bytes.len() && bytes[i] != b'"' {
                i += 1;
            }
            value = line[val_start..i].to_string();
            if i < bytes.len() {
                i += 1; // closing quote
            }
        } else {
            let val_start = i;
            while i < bytes.len() && bytes[i] != b',' {
                i += 1;
            }
            value = line[val_start..i].to_string();
        }
        out.insert(key.to_string(), value);
    }
    out
}

/// Resolve `uri` against an already-parsed base. Callers parse the
/// playlist URL once instead of once per segment line (the old shape
/// re-parsed the same base for every URI in the playlist). A base that
/// did not parse resolves nothing, exactly as before.
fn resolve_url(uri: &str, base: Option<&Url>) -> Option<String> {
    base.and_then(|b| b.join(uri).ok()).map(|u| u.to_string())
}

/// JS `Number(x)` for a resolution height: decimal floats parse, anything
/// else is `0` (including `""`, which JS `Number("")` also reads as `0`).
/// Hex strings (`"0x10"`) differ — JS reads them as 16 — but RESOLUTION
/// heights are decimal in practice.
fn js_number(s: &str) -> f64 {
    s.trim().parse::<f64>().unwrap_or(0.0)
}

/// Pick the variant closest to (but not above) the granted quality —
/// JS `pickVariant(master, baseUrl, wantHeight)`. `quality == 0` means
/// "no limit" (the JS `!wanted` branch), so the highest variant wins.
/// Returns the resolved variant URL, or `None` when the master lists no
/// usable variant.
pub fn pick_variant(master: &str, base_url: &str, quality: u32) -> Option<String> {
    let base = Url::parse(base_url).ok();
    let lines: Vec<&str> = master.split('\n').collect();
    let mut variants: Vec<(String, f64)> = Vec::new();
    for (i, raw) in lines.iter().enumerate() {
        let line = raw.trim();
        if !line.starts_with("#EXT-X-STREAM-INF") {
            continue;
        }
        let attrs = parse_attrs(line);
        let mut uri = "";
        for next in lines.iter().skip(i + 1) {
            let next = next.trim();
            if next.is_empty() || next.starts_with('#') {
                continue;
            }
            uri = next;
            break;
        }
        if uri.is_empty() {
            continue;
        }
        let Some(url) = resolve_url(uri, base.as_ref()) else {
            continue;
        };
        let height = attrs
            .get("RESOLUTION")
            .and_then(|r| r.split('x').nth(1))
            .map_or(0.0, js_number);
        variants.push((url, height));
    }
    if variants.is_empty() {
        return None;
    }
    let wanted = f64::from(quality);
    let under: Vec<&(String, f64)> = variants
        .iter()
        .filter(|(_, h)| wanted == 0.0 || *h <= wanted)
        .collect();
    let pool: &[&(String, f64)] = if under.is_empty() {
        &variants.iter().collect::<Vec<_>>()
    } else {
        &under
    };
    // `reduce((a, b) => b.height > a.height ? b : a)` — first max wins.
    let best = pool
        .iter()
        .fold(None, |acc: Option<&&(String, f64)>, v| match acc {
            None => Some(v),
            Some(a) => {
                if v.1 > a.1 {
                    Some(v)
                } else {
                    Some(a)
                }
            }
        })?;
    Some(best.0.clone())
}

/// Rewrite every URI in a media playlist to a flat local filename — JS
/// `relink(text, mediaUrl)`. Segments become `seg_00000.<ext>` (default
/// `.ts`), key/map URIs become `key_<n>.<ext>` (default `.bin`), and the
/// returned jobs carry the absolute URLs. Lines are split on `\r?\n` and
/// rejoined with `\n`, exactly like the JS.
pub fn relink(text: &str, media_url: &str) -> (String, Vec<DownloadJob>) {
    let base = Url::parse(media_url).ok();
    let mut jobs: Vec<DownloadJob> = Vec::new();
    let mut segs = 0usize;
    let mut keys = 0usize;
    // One output string instead of a Vec of per-line Strings + join;
    // '\n' between pieces reproduces split/join byte for byte.
    let mut out = String::with_capacity(text.len());
    for (i, raw_line) in text.split('\n').enumerate() {
        if i > 0 {
            out.push('\n');
        }
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim();
        if trimmed.is_empty() {
            out.push_str(line);
            continue;
        }
        if trimmed.starts_with('#') {
            // Replace every URI="..." (JS global regex /URI="([^"]+)"/g).
            let mut rest = line;
            while let Some(start) = rest.find("URI=\"") {
                let after = &rest[start + 5..];
                match after.find('"') {
                    Some(0) => {
                        // Empty URI="": the JS regex needs [^"]+, so this
                        // position does not match; move past it.
                        out.push_str(&rest[..start + 5]);
                        rest = after;
                    }
                    Some(end) => {
                        let uri = &after[..end];
                        let ext = ext_of(uri);
                        let ext = if ext.is_empty() { ".bin" } else { ext.as_str() };
                        let name = format!("key_{keys}{ext}");
                        keys += 1;
                        out.push_str(&rest[..start]);
                        out.push_str("URI=\"");
                        if let Some(url) = resolve_url(uri, base.as_ref()) {
                            out.push_str(&name);
                            jobs.push(DownloadJob { url, name });
                        } else {
                            out.push_str(uri);
                        }
                        out.push('"');
                        rest = &after[end + 1..];
                    }
                    None => break,
                }
            }
            out.push_str(rest);
            continue;
        }
        let ext = ext_of(trimmed);
        let ext = if ext.is_empty() { ".ts" } else { ext.as_str() };
        let name = format!("seg_{segs:05}{ext}", segs = segs);
        segs += 1;
        if let Some(url) = resolve_url(trimmed, base.as_ref()) {
            jobs.push(DownloadJob {
                url,
                name: name.clone(),
            });
        }
        out.push_str(&name);
    }
    (out, jobs)
}

fn download_client() -> &'static reqwest::blocking::Client {
    static CLIENT: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::blocking::Client::builder()
            .build()
            .expect("failed to build download HTTP client")
    })
}

fn fetch_bytes(url: &str, headers: &HashMap<String, String>) -> Result<Vec<u8>, String> {
    let mut req = download_client().get(url);
    for (k, v) in headers {
        req = req.header(k.as_str(), v.as_str());
    }
    let res = req
        .send()
        .map_err(|e| format!("fetch failed for {url}: {e}"))?;
    if !res.status().is_success() {
        let pathname = Url::parse(url)
            .map(|u| u.path().to_string())
            .unwrap_or_else(|_| url.to_string());
        return Err(format!("HTTP {} for {pathname}", res.status().as_u16()));
    }
    // Vec::from(Bytes) reclaims the buffer; to_vec() copied every
    // segment a second time.
    res.bytes()
        .map(Vec::from)
        .map_err(|e| format!("read failed for {url}: {e}"))
}

fn fetch_text(url: &str, headers: &HashMap<String, String>) -> Result<String, String> {
    let bytes = fetch_bytes(url, headers)?;
    String::from_utf8(bytes).map_err(|e| format!("response from {url} is not UTF-8 text: {e}"))
}

/// JS `String(v)`: numbers/booleans stringify, `null` -> `"null"`,
/// missing -> `"undefined"`.
fn js_string(v: Option<&serde_json::Value>) -> String {
    match v {
        None => "undefined".to_string(),
        Some(serde_json::Value::Null) => "null".to_string(),
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Bool(b)) => b.to_string(),
        Some(serde_json::Value::Number(n)) => n.to_string(),
        Some(serde_json::Value::Array(_)) | Some(serde_json::Value::Object(_)) => {
            "[object Object]".to_string()
        }
    }
}

/// JS `grant.field || null`: falsy (`false`, `0`, `""`, `null`, missing)
/// becomes JSON `null`, everything else passes through untouched.
fn js_or_null(v: Option<&serde_json::Value>) -> serde_json::Value {
    match v {
        None => serde_json::Value::Null,
        Some(serde_json::Value::Null) => serde_json::Value::Null,
        Some(serde_json::Value::Bool(false)) => serde_json::Value::Null,
        Some(serde_json::Value::Number(n)) => {
            if n.as_f64().is_some_and(|f| f == 0.0) {
                serde_json::Value::Null
            } else {
                serde_json::Value::Number(n.clone())
            }
        }
        Some(serde_json::Value::String(s)) => {
            if s.is_empty() {
                serde_json::Value::Null
            } else {
                serde_json::Value::String(s.clone())
            }
        }
        Some(other) => other.clone(),
    }
}

/// `new Date().toISOString()` — UTC, `YYYY-MM-DDTHH:MM:SS.mmmZ`.
fn iso_now() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = now.as_secs() as i64;
    let millis = now.subsec_millis();
    let days = secs.div_euclid(86_400);
    let secs_of_day = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        secs_of_day / 3600,
        (secs_of_day / 60) % 60,
        secs_of_day % 60,
    )
}

/// Days since 1970-01-01 -> (year, month, day); Howard Hinnant's
/// civil-from-days algorithm.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn grant_headers(grant: &serde_json::Value) -> HashMap<String, String> {
    let mut out = HashMap::new();
    if let Some(serde_json::Value::Object(map)) = grant.get("media_headers") {
        for (k, v) in map {
            let s = match v {
                serde_json::Value::String(s) => s.clone(),
                serde_json::Value::Bool(b) => b.to_string(),
                serde_json::Value::Number(n) => n.to_string(),
                _ => continue,
            };
            out.insert(k.clone(), s);
        }
    }
    out
}

fn grant_quality(grant: &serde_json::Value) -> u32 {
    match grant.get("quality") {
        Some(serde_json::Value::Number(n)) => n.as_u64().unwrap_or(0) as u32,
        Some(serde_json::Value::String(s)) => s.parse::<f64>().unwrap_or(0.0) as u32,
        _ => 0,
    }
}

/// Download one granted episode into `root/<download_id>/`, mirroring
/// `downloads.js` `grab()` (:155-252). Progress is reported through
/// `on_progress` — first `done: 0`, then every 4th segment or on
/// completion — and the returned `serde_json::Value` is the `meta.json`
/// entry (also written to disk).
///
/// `cancelled` is checked between jobs; when the id is present the grab
/// aborts with `Err("cancelled")` and the caller deletes the folder with
/// [`remove_local`], exactly like the JS `dl:start` handler.
///
/// `paused` holds a grab between jobs instead of aborting it (round 15,
/// item 7): workers wait in [`PauseControl::wait_while_paused`] and pick
/// up the same cursor on resume, so no segment is fetched twice and no
/// partial file is ever written.
pub fn run_grab(
    root: &Path,
    grant: &serde_json::Value,
    meta: &serde_json::Value,
    cancelled: &Arc<Mutex<HashSet<String>>>,
    paused: &Arc<PauseControl>,
    on_progress: &(dyn Fn(ProgressEvent) + Sync),
) -> Result<serde_json::Value, String> {
    let id = js_string(grant.get("download_id"));
    let dir = root.join(&id);
    let headers = grant_headers(grant);
    let url = grant
        .get("url")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "bad_grant".to_string())?
        .to_string();

    fs::create_dir_all(&dir).map_err(|e| format!("failed to create {dir:?}: {e}"))?;

    let master = fetch_text(&url, &headers)?;
    let mut media_url = url.clone();
    let mut media_text = master;
    if media_text.contains("#EXT-X-STREAM-INF") {
        if let Some(variant) = pick_variant(&media_text, &url, grant_quality(grant)) {
            media_url = variant;
            media_text = fetch_text(&media_url, &headers)?;
        }
    }

    let (text, jobs) = relink(&media_text, &media_url);
    let total = jobs.len();
    let bytes = Arc::new(AtomicU64::new(0));
    let done = Arc::new(AtomicUsize::new(0));
    let first_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    on_progress(ProgressEvent {
        id: id.clone(),
        // The state is read live: a pause that raced in before the
        // grab started must not report "downloading" (round 15, item 7).
        state: if paused.is_paused(&id) {
            "paused".to_string()
        } else {
            "downloading".to_string()
        },
        done: 0,
        total,
        bytes: 0,
    });

    let record_error = |first_error: &Arc<Mutex<Option<String>>>, msg: String| {
        if let Ok(mut slot) = first_error.lock() {
            if slot.is_none() {
                *slot = Some(msg);
            }
        }
    };
    let is_cancelled = |cancelled: &Arc<Mutex<HashSet<String>>>| {
        cancelled
            .lock()
            .map(|set| set.contains(&id))
            .unwrap_or(false)
    };

    let jobs = Arc::new(jobs);
    let dir = Arc::new(dir);
    std::thread::scope(|s| {
        let workers = CONCURRENCY.min(total.max(1));
        let cursor = Arc::new(AtomicUsize::new(0));
        for _ in 0..workers {
            let jobs = Arc::clone(&jobs);
            let dir = Arc::clone(&dir);
            let bytes = Arc::clone(&bytes);
            let done = Arc::clone(&done);
            let first_error = Arc::clone(&first_error);
            let cursor = Arc::clone(&cursor);
            let paused = Arc::clone(paused);
            let id = id.clone();
            let headers = headers.clone();
            s.spawn(move || loop {
                // A paused worker finishes the segment it is on, then
                // waits here; a cancel while paused wakes it to abort.
                if !paused.wait_while_paused(&id, cancelled) {
                    record_error(&first_error, "cancelled".to_string());
                    return;
                }
                if is_cancelled(cancelled) {
                    record_error(&first_error, "cancelled".to_string());
                    return;
                }
                let index = cursor.fetch_add(1, Ordering::SeqCst);
                if index >= jobs.len() {
                    return;
                }
                if is_cancelled(cancelled) {
                    record_error(&first_error, "cancelled".to_string());
                    return;
                }
                let job = &jobs[index];
                match fetch_bytes(&job.url, &headers) {
                    Ok(buf) => {
                        if let Err(e) = fs::write(dir.join(&job.name), &buf) {
                            record_error(
                                &first_error,
                                format!("failed to write {}: {e}", job.name),
                            );
                            return;
                        }
                        bytes.fetch_add(buf.len() as u64, Ordering::SeqCst);
                        let new_done = done.fetch_add(1, Ordering::SeqCst) + 1;
                        if new_done.is_multiple_of(4) || new_done == total {
                            on_progress(ProgressEvent {
                                id: id.clone(),
                                // Segments that were in flight when the
                                // pause landed report "paused", not
                                // "downloading" — otherwise the renderer
                                // flips the card back to Downloading while
                                // the grab is actually held (round 15,
                                // item 7).
                                state: if paused.is_paused(&id) {
                                    "paused".to_string()
                                } else {
                                    "downloading".to_string()
                                },
                                done: new_done,
                                total,
                                bytes: bytes.load(Ordering::SeqCst),
                            });
                        }
                    }
                    Err(e) => {
                        record_error(&first_error, e);
                        return;
                    }
                }
            });
        }
    });

    if let Some(err) = first_error.lock().ok().and_then(|g| g.clone()) {
        return Err(err);
    }

    fs::write(dir.join("index.m3u8"), &text)
        .map_err(|e| format!("failed to write index.m3u8: {e}"))?;
    let total_bytes = bytes.load(Ordering::SeqCst);

    // Subtitles: only the languages the caller listed (`subLangs`,
    // English first), first track per language; a missing track must not
    // fail the whole download.
    let wanted: Option<Vec<String>> = grant.get("subLangs").and_then(|v| {
        v.as_array().map(|a| {
            a.iter()
                .filter_map(|l| l.as_str().map(|s| s.to_lowercase()))
                .collect()
        })
    });
    let mut by_lang: HashMap<String, &serde_json::Value> = HashMap::new();
    if let Some(serde_json::Value::Array(subs)) = grant.get("subtitles") {
        for sub in subs {
            let lang = sub
                .get("lang")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_lowercase();
            if !lang.is_empty() && !by_lang.contains_key(&lang) {
                by_lang.insert(lang, sub);
            }
        }
    }
    let picked: Vec<&serde_json::Value> = match &wanted {
        Some(wanted) => wanted
            .iter()
            .filter_map(|l| by_lang.get(l).copied())
            .collect(),
        None => grant
            .get("subtitles")
            .and_then(serde_json::Value::as_array)
            .map(|a| a.iter().collect())
            .unwrap_or_default(),
    };

    let mut subtitles: Vec<serde_json::Value> = Vec::new();
    let mut sub_bytes: u64 = 0;
    for sub in picked {
        let Some(sub_url) = sub.get("url").and_then(serde_json::Value::as_str) else {
            continue;
        };
        let name = format!("sub_{}.vtt", subtitles.len());
        match fetch_bytes(sub_url, &headers) {
            Ok(buf) => {
                if fs::write(dir.join(&name), &buf).is_err() {
                    continue;
                }
                sub_bytes += buf.len() as u64;
                let mut obj = serde_json::Map::new();
                if let Some(lang) = sub.get("lang") {
                    obj.insert("lang".to_string(), lang.clone());
                }
                if let Some(label) = sub.get("label") {
                    obj.insert("label".to_string(), label.clone());
                }
                let default = match &wanted {
                    Some(_) => subtitles.is_empty(),
                    None => sub
                        .get("default")
                        .and_then(serde_json::Value::as_bool)
                        .unwrap_or(false),
                };
                obj.insert("default".to_string(), serde_json::Value::Bool(default));
                obj.insert("file".to_string(), serde_json::Value::String(name));
                subtitles.push(serde_json::Value::Object(obj));
            }
            Err(_) => {
                // A missing subtitle track should not fail the download.
            }
        }
    }

    let mut entry = serde_json::Map::new();
    entry.insert("id".to_string(), serde_json::Value::String(id));
    entry.insert(
        "downloadedAt".to_string(),
        serde_json::Value::String(iso_now()),
    );
    entry.insert("keepUntil".to_string(), js_or_null(grant.get("keep_until")));
    entry.insert("quality".to_string(), js_or_null(grant.get("quality")));
    entry.insert("track".to_string(), js_or_null(grant.get("track")));
    entry.insert("duration".to_string(), js_or_null(grant.get("duration")));
    entry.insert("server".to_string(), js_or_null(grant.get("server")));
    entry.insert("skip".to_string(), js_or_null(grant.get("skip")));
    entry.insert(
        "bytes".to_string(),
        serde_json::Value::Number((total_bytes + sub_bytes).into()),
    );
    entry.insert(
        "segments".to_string(),
        serde_json::Value::Number(total.into()),
    );
    entry.insert(
        "playlist".to_string(),
        serde_json::Value::String("index.m3u8".to_string()),
    );
    entry.insert("subtitles".to_string(), serde_json::Value::Array(subtitles));
    // ...meta last, so caller metadata overrides the built-in fields.
    if let Some(meta_map) = meta.as_object() {
        for (k, v) in meta_map {
            entry.insert(k.clone(), v.clone());
        }
    }
    let entry = serde_json::Value::Object(entry);
    fs::write(
        dir.join("meta.json"),
        serde_json::to_string_pretty(&entry).unwrap_or_else(|_| "{}".to_string()),
    )
    .map_err(|e| format!("failed to write meta.json: {e}"))?;
    Ok(entry)
}

fn read_entry(root: &Path, id: &str) -> Option<serde_json::Value> {
    let raw = fs::read_to_string(root.join(id).join("meta.json")).ok()?;
    serde_json::from_str(&raw).ok()
}

/// List stored downloads (`downloads.js` `listLocal`): every `*/meta.json`
/// that parses, with `ready` set iff its playlist file exists, sorted by
/// `downloadedAt` descending. A missing root reads as an empty list.
pub fn list_local(root: &Path) -> Vec<serde_json::Value> {
    let Ok(ids) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut out: Vec<serde_json::Value> = Vec::new();
    for entry in ids.flatten() {
        let id = entry.file_name().to_string_lossy().into_owned();
        let Some(mut value) = read_entry(root, &id) else {
            continue;
        };
        let playlist = value
            .get("playlist")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("index.m3u8")
            .to_string();
        let ready = root.join(&id).join(playlist).exists();
        if let Some(obj) = value.as_object_mut() {
            obj.insert("ready".to_string(), serde_json::Value::Bool(ready));
        }
        out.push(value);
    }
    // Cached key: sort_by_key re-ran js_string (an allocation) on
    // every comparison.
    out.sort_by_cached_key(|a| std::cmp::Reverse(js_string(a.get("downloadedAt"))));
    out
}

/// Drop folders left behind by a download that never finished (`downloads.js`
/// `sweepOrphans`): any entry without a readable `meta.json` is removed.
pub fn sweep_orphans(root: &Path) {
    let Ok(ids) = fs::read_dir(root) else {
        return;
    };
    for entry in ids.flatten() {
        let id = entry.file_name().to_string_lossy().into_owned();
        if read_entry(root, &id).is_none() {
            // JS fsp.rm(..., { recursive: true, force: true }) removes
            // files as well as folders.
            let p = root.join(&id);
            if p.is_dir() {
                let _ = fs::remove_dir_all(&p);
            } else {
                let _ = fs::remove_file(&p);
            }
        }
    }
}

/// Lexically normalize a path (resolve `.`/`..` without touching the
/// filesystem), making it absolute against the current directory when
/// relative. Mirrors `path.resolve` for the traversal guard.
fn resolve_lexical(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("/"))
            .join(path)
    };
    let mut out = PathBuf::new();
    for comp in absolute.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Delete one stored download (`downloads.js` `removeLocal`). The resolved
/// directory must stay strictly inside `root` (the JS guard rejects the
/// root itself too: `dir.startsWith(base + path.sep)`); anything else is
/// refused with `PermissionDenied`. A missing directory is a no-op success
/// (the JS `rm(..., { force: true })`).
pub fn remove_local(root: &Path, id: &str) -> std::io::Result<()> {
    let base = resolve_lexical(root);
    let dir = resolve_lexical(&base.join(id));
    let base_prefix = format!("{}{}", base.display(), std::path::MAIN_SEPARATOR);
    if !dir.to_string_lossy().starts_with(&base_prefix) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            format!("refused: {id:?} escapes the downloads root"),
        ));
    }
    match fs::remove_dir_all(&dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => {
            // The JS rm(..., { recursive: true }) also removes a lone
            // file; keep that behaviour for a file entry.
            if dir.is_file() {
                fs::remove_file(&dir)
            } else {
                Err(e)
            }
        }
    }
}

/// The downloads root for an app-data directory. On Windows, an existing
/// `%APPDATA%\\AniFam\\downloads` wins, so the Tauri build keeps the
/// Electron build's downloads; otherwise `<app_data_dir>/downloads`.
pub fn downloads_root(app_data_dir: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            let legacy = PathBuf::from(appdata).join("AniFam").join("downloads");
            if legacy.exists() {
                return legacy;
            }
        }
    }
    app_data_dir.join("downloads")
}

fn handle_file_connection(mut stream: TcpStream, base: PathBuf) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(60)));
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).is_err() || request_line.is_empty() {
        return;
    }
    // Consume the remaining request headers (one reused line buffer).
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        if line.trim_end().is_empty() {
            break;
        }
    }
    drop(reader);
    let mut parts = request_line.split_whitespace();
    let (Some(_method), Some(target)) = (parts.next(), parts.next()) else {
        crate::proxy::write_response_head(&mut stream, 400, "Bad Request", &[], 0);
        let _ = stream.flush();
        return;
    };
    // JS: decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname).
    let Some(rel) = raw_path_decode(target) else {
        crate::proxy::write_response_head(&mut stream, 400, "Bad Request", &[], 0);
        let _ = stream.flush();
        return;
    };
    let full = resolve_lexical(&base.join(rel.trim_start_matches('/')));
    let base_prefix = format!("{}{}", base.display(), std::path::MAIN_SEPARATOR);
    if full != base && !full.to_string_lossy().starts_with(&base_prefix) {
        crate::proxy::write_response_head(&mut stream, 403, "Forbidden", &[], 0);
        let _ = stream.flush();
        return;
    }
    // Stream the file instead of fs::read-ing the whole segment into
    // memory per request (offline playback fetches segment after
    // segment through here). Same status/headers/Content-Length as
    // before; anything that is not a readable regular file is the same
    // 404 fs::read's error produced (missing, directory, unreadable).
    let opened = fs::File::open(&full).and_then(|file| {
        let len = file.metadata().and_then(|md| {
            if md.is_file() {
                Ok(md.len())
            } else {
                Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "not a regular file",
                ))
            }
        })?;
        Ok((file, len))
    });
    match opened {
        Ok((mut file, len)) => {
            let headers = [
                ("Content-Type", mime_for(&full)),
                ("Cache-Control", "no-store"),
                ("Access-Control-Allow-Origin", "*"),
            ];
            crate::proxy::write_response_head(&mut stream, 200, "OK", &headers, len);
            let _ = std::io::copy(&mut file, &mut stream);
            let _ = stream.flush();
        }
        Err(_) => {
            crate::proxy::write_response_head(&mut stream, 404, "Not Found", &[], 0);
            let _ = stream.flush();
        }
    }
}

/// Percent-decode a URL path the way `decodeURIComponent` does: `%XX`
/// sequences must be valid hex and decode to UTF-8, or the URL is bad.
/// A literal `+` stays a `+` (it is not a space in a path).
fn percent_decode_path(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?;
            let byte = u8::from_str_radix(hex, 16).ok()?;
            out.push(byte);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Split the request target at `?`/`#`, percent-decode the path part.
fn raw_path_decode(raw_target: &str) -> Option<String> {
    let raw_path = raw_target.split(['?', '#']).next().unwrap_or("");
    percent_decode_path(raw_path)
}

/// Start the loopback file server on 127.0.0.1 with an ephemeral port and
/// return the port. The listener thread is detached and lives for the
/// process lifetime. Serves `root` only: same MIME map as `downloads.js`,
/// `Content-Length`, `Cache-Control: no-store`,
/// `Access-Control-Allow-Origin: *`, traversal guard (403), missing file
/// (404), bad URL (400).
pub fn start_server(root: PathBuf) -> std::io::Result<u16> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    let base = resolve_lexical(&root);
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            match conn {
                Ok(stream) => {
                    let b = base.clone();
                    std::thread::spawn(move || handle_file_connection(stream, b));
                }
                Err(_) => continue,
            }
        }
    });
    Ok(port)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::mpsc;

    pub(crate) fn temp_root(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("anifam-core-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn ext_of_matches_js() {
        assert_eq!(ext_of("seg0.ts"), ".ts");
        assert_eq!(ext_of("seg1.M4S"), ".m4s");
        assert_eq!(ext_of("seg0.ts?token=abc"), ".ts");
        assert_eq!(ext_of("seg0.ts#frag"), ".ts");
        assert_eq!(ext_of("segment0"), "");
        assert_eq!(ext_of("key.php?id=7"), ".php");
        assert_eq!(ext_of("a.abcdef"), "");
        assert_eq!(ext_of("a.b-c"), "");
        assert_eq!(ext_of("dir.name/seg"), "");
        assert_eq!(ext_of(".ts"), ".ts");
    }

    #[test]
    fn parse_attrs_matches_js() {
        let attrs = parse_attrs("#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720");
        assert_eq!(attrs.get("BANDWIDTH").map(String::as_str), Some("800000"));
        assert_eq!(
            attrs.get("RESOLUTION").map(String::as_str),
            Some("1280x720")
        );
        let attrs = parse_attrs("#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\",IV=0x1234");
        assert_eq!(attrs.get("URI").map(String::as_str), Some("key.bin"));
        assert_eq!(attrs.get("IV").map(String::as_str), Some("0x1234"));
        let attrs = parse_attrs("#EXT-X-MAP:URI=\"init.mp4\"");
        assert_eq!(attrs.get("URI").map(String::as_str), Some("init.mp4"));
    }

    #[test]
    fn list_sweep_remove_round_trip() {
        let root = temp_root("list");
        // A ready entry and an orphan folder.
        let good = root.join("ep1");
        fs::create_dir_all(&good).unwrap();
        fs::write(
            good.join("meta.json"),
            r#"{"id":"ep1","downloadedAt":"2026-11-30T10:00:00.000Z","playlist":"index.m3u8"}"#,
        )
        .unwrap();
        fs::write(good.join("index.m3u8"), "#EXTM3U\n").unwrap();
        let stale = root.join("ep2");
        fs::create_dir_all(&stale).unwrap();
        fs::write(
            stale.join("meta.json"),
            r#"{"id":"ep2","downloadedAt":"2026-11-30T11:00:00.000Z"}"#,
        )
        .unwrap();
        fs::create_dir_all(root.join("orphan")).unwrap();
        fs::write(root.join("bad.json"), "not json").unwrap();

        let mut entries = list_local(&root);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].get("id").and_then(|v| v.as_str()), Some("ep2"));
        assert_eq!(
            entries[0].get("ready").and_then(|v| v.as_bool()),
            Some(false)
        );
        assert_eq!(
            entries[1].get("ready").and_then(|v| v.as_bool()),
            Some(true)
        );

        sweep_orphans(&root);
        assert!(!root.join("orphan").exists());
        assert!(
            !root.join("bad.json").exists(),
            "a stray file without meta.json is swept too, like the JS fsp.rm"
        );
        entries = list_local(&root);
        assert_eq!(entries.len(), 2);

        remove_local(&root, "ep1").unwrap();
        assert!(!root.join("ep1").exists());
        assert!(remove_local(&root, "..").is_err());
        assert!(remove_local(&root, "../escape").is_err());
        assert!(
            remove_local(&root, "").is_err(),
            "the root itself is refused, like the JS guard"
        );
        remove_local(&root, "missing").unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn downloads_root_appends_downloads() {
        let dir = PathBuf::from("/tmp/some-app-data");
        assert_eq!(
            downloads_root(&dir),
            PathBuf::from("/tmp/some-app-data/downloads")
        );
    }

    #[test]
    fn iso_now_shape() {
        let s = iso_now();
        assert_eq!(s.len(), 24, "{s}");
        assert!(s.ends_with('Z'));
        assert_eq!(&s[10..11], "T");
        assert_eq!(&s[19..20], ".");
    }

    /// Loopback HTTP fixture for run_grab: serves canned bodies per path.
    fn spawn_fixture(routes: HashMap<String, (String, Vec<u8>)>) -> (u16, mpsc::Receiver<String>) {
        spawn_fixture_delayed(routes, 0)
    }

    /// As [`spawn_fixture`], but every response is delayed by `delay_ms`
    /// (round 15, item 7: a grab slow enough to pause mid-flight).
    fn spawn_fixture_delayed(
        routes: HashMap<String, (String, Vec<u8>)>,
        delay_ms: u64,
    ) -> (u16, mpsc::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for conn in listener.incoming() {
                let Ok(mut stream) = conn else { continue };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut first = String::new();
                if reader.read_line(&mut first).is_err() {
                    continue;
                }
                loop {
                    let mut line = String::new();
                    match reader.read_line(&mut line) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                    if line.trim_end().is_empty() {
                        break;
                    }
                }
                drop(reader);
                let path = first
                    .split_whitespace()
                    .nth(1)
                    .unwrap_or("/")
                    .split('?')
                    .next()
                    .unwrap_or("/")
                    .to_string();
                let _ = tx.send(path.clone());
                let (ct, body) = routes
                    .get(&path)
                    .cloned()
                    .unwrap_or_else(|| ("text/plain".to_string(), b"not found".to_vec()));
                if delay_ms > 0 {
                    std::thread::sleep(Duration::from_millis(delay_ms));
                }
                let status = if routes.contains_key(&path) {
                    "200 OK"
                } else {
                    "404 Not Found"
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.write_all(&body);
                let _ = stream.flush();
            }
        });
        (port, rx)
    }

    #[test]
    fn run_grab_full_flow_against_loopback() {
        let mut routes: HashMap<String, (String, Vec<u8>)> = HashMap::new();
        let master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\nmid.m3u8\n";
        let media = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n#EXTINF:10,\nseg0.ts\n#EXTINF:10,\nseg1.ts\n#EXTINF:10,\nseg2.m4s\n#EXTINF:10,\nseg3.ts\n";
        routes.insert(
            "/master.m3u8".into(),
            (
                "application/vnd.apple.mpegurl".into(),
                master.as_bytes().to_vec(),
            ),
        );
        routes.insert(
            "/mid.m3u8".into(),
            (
                "application/vnd.apple.mpegurl".into(),
                media.as_bytes().to_vec(),
            ),
        );
        routes.insert(
            "/low.m3u8".into(),
            (
                "application/vnd.apple.mpegurl".into(),
                media.as_bytes().to_vec(),
            ),
        );
        routes.insert("/seg0.ts".into(), ("video/mp2t".into(), vec![0u8; 100]));
        routes.insert("/seg1.ts".into(), ("video/mp2t".into(), vec![1u8; 200]));
        routes.insert("/seg2.m4s".into(), ("video/mp4".into(), vec![2u8; 300]));
        routes.insert("/seg3.ts".into(), ("video/mp2t".into(), vec![3u8; 400]));
        routes.insert(
            "/key.bin".into(),
            ("application/octet-stream".into(), vec![9u8; 16]),
        );
        routes.insert(
            "/sub-en.vtt".into(),
            ("text/vtt".into(), b"WEBVTT\n".to_vec()),
        );
        let (port, _rx) = spawn_fixture(routes);

        let root = temp_root("grab");
        let grant = json!({
            "download_id": 42,
            "url": format!("http://127.0.0.1:{port}/master.m3u8"),
            "media_headers": {},
            "quality": 720,
            "track": "sub",
            "duration": 1200,
            "server": "Server 1",
            "skip": {"intro": 90},
            "keep_until": "2026-12-07T00:00:00.000Z",
            "subLangs": ["en", "ja"],
            "subtitles": [
                {"lang": "en", "label": "English", "default": false, "url": format!("http://127.0.0.1:{port}/sub-en.vtt")},
                {"lang": "ja", "label": "Japanese", "default": true, "url": format!("http://127.0.0.1:{port}/missing-ja.vtt")}
            ]
        });
        let meta = json!({"animeTitle": "Test Anime", "epId": 7, "epNumber": 1});
        let cancelled = Arc::new(Mutex::new(HashSet::new()));
        let paused = Arc::new(PauseControl::new());
        let events: Arc<Mutex<Vec<ProgressEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let events_clone = Arc::clone(&events);
        let entry = run_grab(&root, &grant, &meta, &cancelled, &paused, &move |e| {
            events_clone.lock().unwrap().push(e);
        })
        .expect("grab succeeds");

        assert_eq!(entry.get("id").and_then(|v| v.as_str()), Some("42"));
        assert_eq!(entry.get("quality").and_then(|v| v.as_u64()), Some(720));
        assert_eq!(entry.get("track").and_then(|v| v.as_str()), Some("sub"));
        assert_eq!(entry.get("segments").and_then(|v| v.as_u64()), Some(5));
        // 100+200+300+400 segment bytes + 16 key bytes + 7 subtitle bytes.
        assert_eq!(entry.get("bytes").and_then(|v| v.as_u64()), Some(1023));
        assert_eq!(
            entry.get("playlist").and_then(|v| v.as_str()),
            Some("index.m3u8")
        );
        assert_eq!(
            entry.get("animeTitle").and_then(|v| v.as_str()),
            Some("Test Anime")
        );
        let subs = entry.get("subtitles").and_then(|v| v.as_array()).unwrap();
        assert_eq!(subs.len(), 1, "missing ja track is swallowed");
        assert_eq!(subs[0].get("lang").and_then(|v| v.as_str()), Some("en"));
        assert_eq!(
            subs[0].get("default").and_then(|v| v.as_bool()),
            Some(true),
            "first picked track is default when subLangs listed"
        );
        assert_eq!(
            subs[0].get("file").and_then(|v| v.as_str()),
            Some("sub_0.vtt")
        );

        let dir = root.join("42");
        let index = fs::read_to_string(dir.join("index.m3u8")).unwrap();
        assert!(index.contains("seg_00000.ts"), "{index}");
        assert!(index.contains("seg_00002.m4s"), "{index}");
        assert!(index.contains("URI=\"key_0.bin\""), "{index}");
        assert!(dir.join("key_0.bin").exists());
        assert!(dir.join("sub_0.vtt").exists());
        assert!(dir.join("meta.json").exists());

        let events = events.lock().unwrap();
        assert_eq!(events.len(), 3, "initial + done=4 + done=5, got {events:?}");
        assert_eq!(events[0].done, 0);
        // The two completion reports can arrive in either order across
        // worker threads; the set is what matters.
        let mut dones: Vec<usize> = events.iter().map(|e| e.done).collect();
        dones.sort_unstable();
        assert_eq!(dones, vec![0, 4, 5]);
        assert!(
            events
                .iter()
                .any(|e| e.done == 5 && e.total == 5 && e.bytes == 1016),
            "final report carries segment bytes only (subtitles come later): {events:?}"
        );

        let listed = list_local(&root);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].get("ready").and_then(|v| v.as_bool()), Some(true));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn run_grab_cancelled_before_start() {
        // The JS grab() fetches the master playlist before the cancelled
        // check (which lives inside the per-job worker), so a cancelled
        // grab with a reachable master still returns "cancelled" — but a
        // grab whose master fetch fails reports the fetch error instead.
        let mut routes: HashMap<String, (String, Vec<u8>)> = HashMap::new();
        routes.insert(
            "/mid.m3u8".into(),
            (
                "application/vnd.apple.mpegurl".into(),
                b"#EXTM3U\n#EXTINF:10,\nseg0.ts\n".to_vec(),
            ),
        );
        routes.insert("/seg0.ts".into(), ("video/mp2t".into(), vec![0u8; 10]));
        let (port, _rx) = spawn_fixture(routes);
        let root = temp_root("grab-cancel");
        let grant = json!({
            "download_id": "ep9",
            "url": format!("http://127.0.0.1:{port}/mid.m3u8"),
            "media_headers": {}
        });
        let mut set = HashSet::new();
        set.insert("ep9".to_string());
        let cancelled = Arc::new(Mutex::new(set));
        let paused = Arc::new(PauseControl::new());
        let err = run_grab(&root, &grant, &json!({}), &cancelled, &paused, &|_| {}).unwrap_err();
        assert_eq!(err, "cancelled");
        // The caller deletes the folder on "cancelled" (JS dl:start).
        remove_local(&root, "ep9").unwrap();
        assert!(!root.join("ep9").exists());
        let _ = fs::remove_dir_all(&root);
    }

    /// Round 15, item 7: a grab paused mid-flight holds still — no new
    /// segments land, no progress is reported — and resumes to a complete,
    /// byte-identical download. No HTTP `Range` is involved at any point:
    /// segments already on disk are simply never fetched again.
    #[test]
    fn run_grab_pause_resume_completes() {
        const SEGMENTS: usize = 40;
        let mut routes: HashMap<String, (String, Vec<u8>)> = HashMap::new();
        let mut media = String::from("#EXTM3U\n");
        for i in 0..SEGMENTS {
            media.push_str(&format!("#EXTINF:10,\nseg{i}.ts\n"));
            routes.insert(
                format!("/seg{i}.ts"),
                ("video/mp2t".into(), vec![i as u8; 100]),
            );
        }
        routes.insert(
            "/media.m3u8".into(),
            (
                "application/vnd.apple.mpegurl".into(),
                media.as_bytes().to_vec(),
            ),
        );
        // 150 ms per segment over 4 workers: ~1.5 s of fetching, so the
        // pause below lands well before the grab can finish on its own.
        let (port, _rx) = spawn_fixture_delayed(routes, 150);
        let root = temp_root("grab-pause");
        let grant = json!({
            "download_id": "pause1",
            "url": format!("http://127.0.0.1:{port}/media.m3u8"),
            "media_headers": {},
            "subLangs": []
        });
        let cancelled = Arc::new(Mutex::new(HashSet::new()));
        let paused = Arc::new(PauseControl::new());
        let events: Arc<Mutex<Vec<ProgressEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let events_clone = Arc::clone(&events);
        let root_clone = root.clone();
        let grant_clone = grant.clone();
        let cancelled_clone = Arc::clone(&cancelled);
        let paused_clone = Arc::clone(&paused);
        let handle = std::thread::spawn(move || {
            run_grab(
                &root_clone,
                &grant_clone,
                &json!({}),
                &cancelled_clone,
                &paused_clone,
                &move |e| events_clone.lock().unwrap().push(e),
            )
        });

        // Wait until the grab is properly under way, then pause it.
        let started = std::time::Instant::now();
        loop {
            let done = events
                .lock()
                .unwrap()
                .iter()
                .map(|e| e.done)
                .max()
                .unwrap_or(0);
            if done >= 4 || started.elapsed() > Duration::from_secs(10) {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(
            events.lock().unwrap().iter().any(|e| e.done >= 4),
            "grab never got going: {:?}",
            events.lock().unwrap()
        );
        paused.pause("pause1");
        assert!(paused.is_paused("pause1"));
        // Events from segments that were in flight when the pause landed
        // must report "paused" — a "downloading" event here flips the
        // renderer's card back to Downloading while the grab is held.
        let paused_at = events.lock().unwrap().len();
        // Let the fetches that were already in flight land, then the
        // download must hold perfectly still. The fixture serves one
        // request at a time at 150 ms each, so up to 4 in-flight
        // segments can take 600 ms to land after the pause.
        std::thread::sleep(Duration::from_millis(1200));
        let dir = root.join("pause1");
        let snapshot = |dir: &Path| -> Vec<(String, u64)> {
            let mut out: Vec<(String, u64)> = fs::read_dir(dir)
                .map(|rd| {
                    rd.flatten()
                        .filter_map(|e| {
                            e.metadata()
                                .ok()
                                .map(|m| (e.file_name().to_string_lossy().into_owned(), m.len()))
                        })
                        .collect()
                })
                .unwrap_or_default();
            out.sort();
            out
        };
        let frozen = snapshot(&dir);
        assert!(!frozen.is_empty(), "nothing downloaded before the pause");
        let events_frozen = events.lock().unwrap().len();
        std::thread::sleep(Duration::from_millis(500));
        assert_eq!(snapshot(&dir), frozen, "segments landed while paused");
        assert_eq!(
            events.lock().unwrap().len(),
            events_frozen,
            "progress was reported while paused"
        );
        assert!(
            events.lock().unwrap()[paused_at..]
                .iter()
                .all(|e| e.state == "paused"),
            "a post-pause progress event said downloading: {:?}",
            events.lock().unwrap()
        );

        paused.resume("pause1");
        assert!(!paused.is_paused("pause1"));
        let entry = handle
            .join()
            .expect("grab thread panicked")
            .expect("grab succeeds");
        assert_eq!(entry.get("segments").and_then(|v| v.as_u64()), Some(40));
        assert_eq!(entry.get("bytes").and_then(|v| v.as_u64()), Some(4000));
        for i in 0..SEGMENTS {
            let bytes = fs::read(dir.join(format!("seg_{i:05}.ts"))).unwrap();
            assert_eq!(
                bytes,
                vec![i as u8; 100],
                "segment {i} corrupted by the pause"
            );
        }
        assert!(dir.join("index.m3u8").exists());
        assert!(dir.join("meta.json").exists());
        let _ = fs::remove_dir_all(&root);
    }

    /// Round 15, item 7: cancelling a paused grab wakes its workers and
    /// aborts with "cancelled" (the dl_remove path: cancel + resume to
    /// wake), instead of sleeping through the cancel.
    #[test]
    fn run_grab_cancel_while_paused() {
        const SEGMENTS: usize = 40;
        let mut routes: HashMap<String, (String, Vec<u8>)> = HashMap::new();
        let mut media = String::from("#EXTM3U\n");
        for i in 0..SEGMENTS {
            media.push_str(&format!("#EXTINF:10,\nseg{i}.ts\n"));
            routes.insert(
                format!("/seg{i}.ts"),
                ("video/mp2t".into(), vec![i as u8; 100]),
            );
        }
        routes.insert(
            "/media.m3u8".into(),
            (
                "application/vnd.apple.mpegurl".into(),
                media.as_bytes().to_vec(),
            ),
        );
        let (port, _rx) = spawn_fixture_delayed(routes, 150);
        let root = temp_root("grab-pause-cancel");
        let grant = json!({
            "download_id": "pause2",
            "url": format!("http://127.0.0.1:{port}/media.m3u8"),
            "media_headers": {}
        });
        let cancelled = Arc::new(Mutex::new(HashSet::new()));
        let paused = Arc::new(PauseControl::new());
        let events: Arc<Mutex<Vec<ProgressEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let events_clone = Arc::clone(&events);
        let root_clone = root.clone();
        let grant_clone = grant.clone();
        let cancelled_clone = Arc::clone(&cancelled);
        let paused_clone = Arc::clone(&paused);
        let handle = std::thread::spawn(move || {
            run_grab(
                &root_clone,
                &grant_clone,
                &json!({}),
                &cancelled_clone,
                &paused_clone,
                &move |e| events_clone.lock().unwrap().push(e),
            )
        });
        let started = std::time::Instant::now();
        loop {
            if events.lock().unwrap().iter().any(|e| e.done >= 4)
                || started.elapsed() > Duration::from_secs(10)
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        paused.pause("pause2");
        std::thread::sleep(Duration::from_millis(300));
        cancelled.lock().unwrap().insert("pause2".to_string());
        // dl_remove wakes a paused worker exactly this way.
        paused.resume("pause2");
        let err = handle.join().expect("grab thread panicked").unwrap_err();
        assert_eq!(err, "cancelled");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn file_server_serves_and_guards() {
        let root = temp_root("server");
        let ep = root.join("ep1");
        fs::create_dir_all(&ep).unwrap();
        fs::write(ep.join("index.m3u8"), "#EXTM3U\n").unwrap();
        fs::write(ep.join("seg_00000.ts"), b"ts-bytes").unwrap();
        let port = start_server(root.clone()).unwrap();
        let client = reqwest::blocking::Client::new();
        let res = client
            .get(format!("http://127.0.0.1:{port}/ep1/index.m3u8"))
            .send()
            .unwrap();
        assert_eq!(res.status().as_u16(), 200);
        assert_eq!(
            res.headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok()),
            Some("application/vnd.apple.mpegurl")
        );
        assert_eq!(
            res.headers()
                .get("cache-control")
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        assert_eq!(res.text().unwrap(), "#EXTM3U\n");
        let res = client
            .get(format!("http://127.0.0.1:{port}/ep1/missing.ts"))
            .send()
            .unwrap();
        assert_eq!(res.status().as_u16(), 404);
        let res = client
            .get(format!("http://127.0.0.1:{port}/..%2F..%2Fetc%2Fpasswd"))
            .send()
            .unwrap();
        assert_eq!(res.status().as_u16(), 403);
        let _ = fs::remove_dir_all(&root);
    }

    /* ------------------- download gate (round 22, item 6) ------------------ */

    fn no_cancels() -> Arc<Mutex<HashSet<String>>> {
        Arc::new(Mutex::new(HashSet::new()))
    }

    #[test]
    fn gate_allows_max_then_blocks_until_release() {
        let gate = Arc::new(DownloadGate::new(MAX_CONCURRENT_GRABS));
        let cancelled = no_cancels();
        let mut permits = Vec::new();
        for i in 0..MAX_CONCURRENT_GRABS {
            let permit = gate
                .acquire(&format!("dl-{i}"), &cancelled, || {
                    panic!("first {MAX_CONCURRENT_GRABS} grabs must not queue")
                })
                .expect("permit within the cap");
            permits.push(permit);
        }
        assert_eq!(gate.active(), MAX_CONCURRENT_GRABS);

        // The next grab queues: on_queued fires, and no permit arrives
        // while the cap is held.
        let (queued_tx, queued_rx) = std::sync::mpsc::channel::<()>();
        let (acquired_tx, acquired_rx) = std::sync::mpsc::channel::<()>();
        let waiter_gate = Arc::clone(&gate);
        let waiter_cancelled = Arc::clone(&cancelled);
        let waiter = std::thread::spawn(move || {
            let permit = waiter_gate
                .acquire("dl-queued", &waiter_cancelled, || {
                    let _ = queued_tx.send(());
                })
                .expect("queued grab eventually runs");
            let _ = acquired_tx.send(());
            drop(permit);
        });
        queued_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("queued grab reports itself queued");
        assert!(
            acquired_rx
                .recv_timeout(Duration::from_millis(300))
                .is_err(),
            "4th grab must wait while 3 permits are held"
        );
        assert_eq!(gate.active(), MAX_CONCURRENT_GRABS);

        // Releasing one permit lets the queued grab in.
        permits.pop();
        acquired_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("queued grab acquires after a release");
        waiter.join().unwrap();
        drop(permits);
        assert_eq!(gate.active(), 0);
    }

    #[test]
    fn gate_cancel_wakes_queued_waiter() {
        let gate = Arc::new(DownloadGate::new(1));
        let cancelled = no_cancels();
        let held = gate
            .acquire("dl-1", &cancelled, || {})
            .expect("first permit");

        let (queued_tx, queued_rx) = std::sync::mpsc::channel::<()>();
        let (done_tx, done_rx) = std::sync::mpsc::channel::<bool>();
        let waiter_gate = Arc::clone(&gate);
        let waiter_cancelled = Arc::clone(&cancelled);
        let waiter = std::thread::spawn(move || {
            let permit = waiter_gate.acquire("dl-2", &waiter_cancelled, || {
                let _ = queued_tx.send(());
            });
            let _ = done_tx.send(permit.is_some());
        });
        queued_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("second grab queues");

        // dl_remove's exact sequence: mark cancelled, then wake the gate.
        cancelled.lock().unwrap().insert("dl-2".to_string());
        gate.wake();
        let acquired = done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("cancelled waiter wakes promptly");
        assert!(!acquired, "cancelled queued grab must not run");
        waiter.join().unwrap();
        assert_eq!(gate.active(), 1, "the held permit is untouched");
        drop(held);
        assert_eq!(gate.active(), 0);
    }

    #[test]
    fn gate_queue_is_fifo() {
        let gate = Arc::new(DownloadGate::new(1));
        let cancelled = no_cancels();
        let held = gate
            .acquire("dl-0", &cancelled, || {})
            .expect("first permit");
        let (order_tx, order_rx) = std::sync::mpsc::channel::<&'static str>();

        // Queue A, wait until it is definitely queued, then queue B.
        let mut waiters = Vec::new();
        for id in ["dl-a", "dl-b"] {
            let (queued_tx, queued_rx) = std::sync::mpsc::channel::<()>();
            let waiter_gate = Arc::clone(&gate);
            let waiter_cancelled = Arc::clone(&cancelled);
            let order_tx = order_tx.clone();
            waiters.push(std::thread::spawn(move || {
                let permit = waiter_gate
                    .acquire(id, &waiter_cancelled, || {
                        let _ = queued_tx.send(());
                    })
                    .expect("queued grab runs");
                let _ = order_tx.send(id);
                drop(permit);
            }));
            queued_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("grab queues in order");
        }
        drop(held);
        assert_eq!(
            order_rx.recv_timeout(Duration::from_secs(5)).unwrap(),
            "dl-a"
        );
        assert_eq!(
            order_rx.recv_timeout(Duration::from_secs(5)).unwrap(),
            "dl-b"
        );
        for waiter in waiters {
            waiter.join().unwrap();
        }
        assert_eq!(gate.active(), 0);
    }

    #[test]
    fn gate_acquire_when_already_cancelled_returns_none() {
        let gate = DownloadGate::new(MAX_CONCURRENT_GRABS);
        let cancelled = no_cancels();
        cancelled.lock().unwrap().insert("dl-x".to_string());
        assert!(gate.acquire("dl-x", &cancelled, || {}).is_none());
        assert_eq!(gate.active(), 0, "no permit leaked for a cancelled grab");
    }
}
