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
//!
//! Round 30 (download-engine fix, after a 16-episode batch crawled and
//! then vanished from the Downloads page): the JS behaviour above is
//! deliberately NOT kept where it loses downloads. A grab now persists
//! its state in `meta.json` from the first moment (state, segment
//! counts, the grant, the last error), so a failed, paused or
//! interrupted download stays listed and resumable across restarts;
//! segment files already on disk are never fetched again on resume;
//! segment fetches retry with backoff under connect/read timeouts (the
//! old client had no timeout at all, so one stalled connection hung a
//! grab forever); and progress is reported as bytes arrive, with a
//! smoothed speed, instead of in 4-segment steps.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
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
///
/// Round 30: `bytes` counts in-flight segment bytes as they arrive (not
/// just finished segments), `done_bytes` is the finished-segments-only
/// total (the renderer estimates the full size from it), and
/// `speed_bps` is an exponentially smoothed transfer rate, so the
/// Downloads page can show a live, continuous speed and a bar that
/// advances smoothly instead of in 4-segment steps.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProgressEvent {
    pub id: String,
    pub state: String,
    pub done: usize,
    pub total: usize,
    pub bytes: u64,
    #[serde(default)]
    pub done_bytes: u64,
    #[serde(default)]
    pub speed_bps: u64,
}

/// Persists (state, done, total, bytes, error) into meta.json.
type PersistFn = dyn Fn(&str, usize, usize, u64, Option<&str>) + Send + Sync;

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

/// Segment workers per grab (`downloads.js` `CONCURRENCY`).
pub const CONCURRENCY: usize = 4;

/// How many grabs may run at once (round 22, item 6-engine; lowered
/// 3 -> 2 in round 30). Extra grabs wait in a FIFO queue with a
/// `"queued"` progress state.
///
/// Why 2 episodes x 4 segment workers = 8 connections: a batch shares
/// one uplink and (in practice) one per-IP CDN allowance, so more
/// parallel episodes do not finish the batch sooner — they split the
/// same bandwidth thinner, every episode crawls, the first one lands
/// much later, and 12+ simultaneous connections are what trip CDN
/// throttling and stall timeouts. Two active episodes keep each one's
/// speed visibly healthy and complete in order; the rest wait.
pub const MAX_CONCURRENT_GRABS: usize = 2;

/// Attempts per segment (and per playlist fetch) before the grab gives
/// up and parks in the error state (round 30). One dropped connection
/// or one HTTP 500 used to kill the whole episode download; now it
/// costs a retry, and only a persistent failure parks the download —
/// with every finished segment kept for the resume.
pub const FETCH_ATTEMPTS: usize = 3;

/// Backoff before retry 2 and 3.
const RETRY_BACKOFF: [Duration; 2] = [Duration::from_secs(1), Duration::from_secs(3)];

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

/// Async client + runtime for segment fetches (round 30).
///
/// The old code used reqwest's *blocking* client with builder defaults:
/// a 30 s TOTAL timeout per request (connect + read + write). A ~2 MB
/// segment on a connection slower than ~65 KB/s — exactly what a
/// 12-connection batch on a shared uplink produces — therefore failed
/// outright, and one such failure killed the whole episode. The
/// blocking builder offers no per-read timeout, so fetches run on the
/// async client instead: connect must complete in 10 s, and 15 s of
/// complete silence (per-read timeout, resets after every chunk) is a
/// dead connection — but a slow-but-alive segment may take as long as
/// it needs. Worker threads are plain OS threads, so `block_on` here
/// never nests inside another runtime.
fn download_runtime() -> &'static tokio::runtime::Runtime {
    static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()
            .expect("failed to build download runtime")
    })
}

fn download_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(15))
            .build()
            .expect("failed to build download HTTP client")
    })
}

/// Fetch `url`, streaming the body in chunks. `on_chunk` sees each
/// chunk's length as it arrives (round 30 live byte counting); on
/// error the caller is responsible for rolling back whatever it added
/// for this attempt.
fn fetch_bytes_counted(
    url: &str,
    headers: &HashMap<String, String>,
    on_chunk: &dyn Fn(u64),
) -> Result<Vec<u8>, String> {
    download_runtime().block_on(async {
        let mut req = download_client().get(url);
        for (k, v) in headers {
            req = req.header(k.as_str(), v.as_str());
        }
        let mut res = req.send().await.map_err(|e| {
            let pathname = Url::parse(url)
                .map(|u| u.path().to_string())
                .unwrap_or_else(|_| url.to_string());
            format!("fetch failed for {pathname}: {}", e.without_url())
        })?;
        if !res.status().is_success() {
            let pathname = Url::parse(url)
                .map(|u| u.path().to_string())
                .unwrap_or_else(|_| url.to_string());
            return Err(format!("HTTP {} for {pathname}", res.status().as_u16()));
        }
        let mut buf = Vec::with_capacity(res.content_length().unwrap_or(0) as usize);
        loop {
            match res.chunk().await {
                Ok(Some(chunk)) => {
                    on_chunk(chunk.len() as u64);
                    buf.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(e) => {
                    let pathname = Url::parse(url)
                        .map(|u| u.path().to_string())
                        .unwrap_or_else(|_| url.to_string());
                    return Err(format!("read failed for {pathname}: {}", e.without_url()));
                }
            }
        }
        Ok(buf)
    })
}

fn fetch_bytes(url: &str, headers: &HashMap<String, String>) -> Result<Vec<u8>, String> {
    fetch_bytes_counted(url, headers, &|_| {})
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

/* --------------------- persisted download state (r30) --------------------- */

/// Whether a `meta.json` entry is an unfinished download (round 30).
/// Entries written before round 30 have no `state` and are finished.
pub fn entry_is_incomplete(entry: &serde_json::Value) -> bool {
    matches!(
        entry.get("state").and_then(serde_json::Value::as_str),
        Some("downloading" | "paused" | "error" | "queued")
    )
}

/// Write `meta.json` via a temp file + rename, so a crash mid-write can
/// never leave a torn entry that [`list_local`] would skip (and the
/// orphan sweep would then delete, partial segments and all).
fn write_meta(dir: &Path, entry: &serde_json::Value) -> Result<(), String> {
    let tmp = dir.join("meta.json.part");
    fs::write(
        &tmp,
        serde_json::to_string_pretty(entry).unwrap_or_else(|_| "{}".to_string()),
    )
    .map_err(|e| format!("failed to write meta.json: {e}"))?;
    fs::rename(&tmp, dir.join("meta.json"))
        .map_err(|e| format!("failed to write meta.json: {e}"))
}

/// Build the `meta.json` entry for a download in any state. Incomplete
/// entries carry the grant, so the download can be resumed after an
/// app restart even before a fresh grant is requested; the grant is
/// dropped once the download completes.
#[allow(clippy::too_many_arguments)]
fn build_entry(
    id: &str,
    grant: &serde_json::Value,
    meta: &serde_json::Value,
    downloaded_at: &str,
    state: &str,
    done: usize,
    total: usize,
    bytes: u64,
    error: Option<&str>,
    subtitles: serde_json::Value,
) -> serde_json::Value {
    let mut entry = serde_json::Map::new();
    entry.insert("id".to_string(), serde_json::Value::String(id.to_string()));
    entry.insert(
        "downloadedAt".to_string(),
        serde_json::Value::String(downloaded_at.to_string()),
    );
    entry.insert(
        "updatedAt".to_string(),
        serde_json::Value::String(iso_now()),
    );
    entry.insert("keepUntil".to_string(), js_or_null(grant.get("keep_until")));
    entry.insert("quality".to_string(), js_or_null(grant.get("quality")));
    entry.insert("track".to_string(), js_or_null(grant.get("track")));
    entry.insert("duration".to_string(), js_or_null(grant.get("duration")));
    entry.insert("server".to_string(), js_or_null(grant.get("server")));
    entry.insert("skip".to_string(), js_or_null(grant.get("skip")));
    entry.insert("bytes".to_string(), serde_json::Value::Number(bytes.into()));
    entry.insert(
        "segments".to_string(),
        serde_json::Value::Number(total.into()),
    );
    entry.insert(
        "playlist".to_string(),
        serde_json::Value::String("index.m3u8".to_string()),
    );
    entry.insert("subtitles".to_string(), subtitles);
    // ...meta last, so caller metadata overrides the built-in fields.
    if let Some(meta_map) = meta.as_object() {
        for (k, v) in meta_map {
            entry.insert(k.clone(), v.clone());
        }
    }
    // State fields are re-asserted after the meta spread: they are the
    // engine's truth and must never be shadowed by caller metadata.
    entry.insert("id".to_string(), serde_json::Value::String(id.to_string()));
    entry.insert(
        "state".to_string(),
        serde_json::Value::String(state.to_string()),
    );
    entry.insert("done".to_string(), serde_json::Value::Number(done.into()));
    entry.insert(
        "segments".to_string(),
        serde_json::Value::Number(total.into()),
    );
    entry.insert(
        "error".to_string(),
        error.map_or(serde_json::Value::Null, |e| {
            serde_json::Value::String(e.to_string())
        }),
    );
    if state != "done" {
        entry.insert("grant".to_string(), grant.clone());
    }
    serde_json::Value::Object(entry)
}

/// Update only the persisted state of an existing entry (pause/resume
/// of a download that is not currently running). Returns false when
/// there is no such entry.
pub fn set_download_state(root: &Path, id: &str, state: &str) -> bool {
    let Some(mut entry) = read_entry(root, id) else {
        return false;
    };
    if let Some(obj) = entry.as_object_mut() {
        obj.insert(
            "state".to_string(),
            serde_json::Value::String(state.to_string()),
        );
        obj.insert(
            "updatedAt".to_string(),
            serde_json::Value::String(iso_now()),
        );
    }
    write_meta(&root.join(id), &entry).is_ok()
}

/// Persist a download that is about to queue for a gate slot (round
/// 30): without this, a waiting episode had no `meta.json` until its
/// grab actually started, so an app restart silently lost every queued
/// download. Existing progress (a resume re-queueing) is preserved.
pub fn persist_queued(
    root: &Path,
    id: &str,
    grant: &serde_json::Value,
    meta: &serde_json::Value,
) -> (usize, usize, u64) {
    let dir = root.join(id);
    if fs::create_dir_all(&dir).is_err() {
        return (0, 0, 0);
    }
    let prev = read_entry(root, id);
    let downloaded_at = prev
        .as_ref()
        .and_then(|e| e.get("downloadedAt"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(iso_now);
    let get_u64 = |key: &str| {
        prev.as_ref()
            .and_then(|e| e.get(key))
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(0)
    };
    let subtitles = prev
        .as_ref()
        .and_then(|e| e.get("subtitles"))
        .cloned()
        .unwrap_or_else(|| serde_json::Value::Array(Vec::new()));
    let entry = build_entry(
        id,
        grant,
        meta,
        &downloaded_at,
        "queued",
        get_u64("done") as usize,
        get_u64("segments") as usize,
        get_u64("bytes"),
        None,
        subtitles,
    );
    let _ = write_meta(&dir, &entry);
    (
        get_u64("done") as usize,
        get_u64("segments") as usize,
        get_u64("bytes"),
    )
}

/// The stored grant + caller metadata for resuming an incomplete
/// download by id (round 30), or `None` when the entry is finished or
/// carries no grant.
pub fn load_resume(
    root: &Path,
    id: &str,
) -> Option<(serde_json::Value, serde_json::Value)> {
    let entry = read_entry(root, id)?;
    if !entry_is_incomplete(&entry) {
        return None;
    }
    let grant = entry.get("grant")?.clone();
    let mut meta = serde_json::Map::new();
    for key in [
        "animeId",
        "animeTitle",
        "poster",
        "slug",
        "epId",
        "epNumber",
        "epTitle",
        "track",
        "quality",
    ] {
        if let Some(v) = entry.get(key) {
            meta.insert(key.to_string(), v.clone());
        }
    }
    Some((grant, serde_json::Value::Object(meta)))
}

/// Sleep in short slices so a cancel lands during retry backoff
/// instead of after it. Returns false when cancelled.
fn sleep_unless_cancelled(
    dur: Duration,
    id: &str,
    cancelled: &Arc<Mutex<HashSet<String>>>,
) -> bool {
    let deadline = Instant::now() + dur;
    loop {
        if cancelled
            .lock()
            .map(|set| set.contains(id))
            .unwrap_or(false)
        {
            return false;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return true;
        }
        std::thread::sleep(left.min(Duration::from_millis(100)));
    }
}

/// Playlist fetch with the same retry policy as segments (round 30): a
/// network blip while starting or resuming must not park the download.
fn fetch_text_retry(
    url: &str,
    headers: &HashMap<String, String>,
    id: &str,
    cancelled: &Arc<Mutex<HashSet<String>>>,
) -> Result<String, String> {
    let mut last_err = String::new();
    for attempt in 0..FETCH_ATTEMPTS {
        if attempt > 0
            && !sleep_unless_cancelled(RETRY_BACKOFF[attempt - 1], id, cancelled)
        {
            return Err("cancelled".to_string());
        }
        match fetch_text(url, headers) {
            Ok(text) => return Ok(text),
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
}

/// Throttled progress emission + state persistence for one grab
/// (round 30). Emits at most every 250 ms while bytes flow (plus
/// forced emits at start/finish), computes the smoothed speed, and
/// rewrites `meta.json` at most every 2 s so the on-disk progress is
/// never far behind the screen.
struct ProgressReporter<'a> {
    id: String,
    total: usize,
    done: Arc<AtomicUsize>,
    bytes: Arc<AtomicU64>,
    done_bytes: Arc<AtomicU64>,
    paused: Arc<PauseControl>,
    on_progress: &'a (dyn Fn(ProgressEvent) + Sync),
    persist: Arc<PersistFn>,
    inner: Mutex<ReporterInner>,
}

struct ReporterInner {
    last_emit: Instant,
    last_bytes: u64,
    speed_ema: f64,
    last_persist: Instant,
}

impl ProgressReporter<'_> {
    fn emit(&self, force: bool) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        if !force && now.duration_since(inner.last_emit) < Duration::from_millis(250) {
            return;
        }
        let bytes = self.bytes.load(Ordering::SeqCst);
        let dt = now.duration_since(inner.last_emit).as_secs_f64();
        if dt > 0.05 && bytes >= inner.last_bytes {
            let inst = (bytes - inner.last_bytes) as f64 / dt;
            inner.speed_ema = if inner.speed_ema == 0.0 {
                inst
            } else {
                0.35 * inst + 0.65 * inner.speed_ema
            };
        }
        inner.last_emit = now;
        inner.last_bytes = bytes;
        // The state is read live: segments in flight when a pause
        // landed report "paused", not "downloading" (round 15, item 7).
        let is_paused = self.paused.is_paused(&self.id);
        let done = self.done.load(Ordering::SeqCst);
        let done_bytes = self.done_bytes.load(Ordering::SeqCst);
        (self.on_progress)(ProgressEvent {
            id: self.id.clone(),
            state: if is_paused {
                "paused".to_string()
            } else {
                "downloading".to_string()
            },
            done,
            total: self.total,
            bytes,
            done_bytes,
            speed_bps: if is_paused {
                0
            } else {
                inner.speed_ema.round() as u64
            },
        });
        if force || now.duration_since(inner.last_persist) >= Duration::from_secs(2) {
            inner.last_persist = now;
            (self.persist)(
                if is_paused { "paused" } else { "downloading" },
                done,
                self.total,
                done_bytes,
                None,
            );
        }
    }
}

/// Download one granted episode into `root/<download_id>/`, mirroring
/// `downloads.js` `grab()` (:155-252), with the round-30 engine fixes
/// described at the top of this file. The returned value is the
/// `meta.json` entry (also written to disk).
///
/// `cancelled` is checked between jobs; when the id is present the grab
/// aborts with `Err("cancelled")` and the caller deletes the folder with
/// [`remove_local`], exactly like the JS `dl:start` handler. Any other
/// error parks the download: the folder, finished segments and a
/// `state: "error"` entry stay on disk for a later resume.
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
    run_grab_as(root, None, grant, meta, cancelled, paused, on_progress)
}

/// [`run_grab`] into an existing download folder (round 30 resume with
/// a fresh grant): the folder id stays `target_id` even though the new
/// grant carries a new `download_id`, so segments already on disk are
/// kept and skipped. A playlist whose relinked form differs from the
/// stored one (different rendition/segment count) invalidates the old
/// segment files instead of mixing two renditions.
#[allow(clippy::too_many_arguments)]
pub fn run_grab_as(
    root: &Path,
    target_id: Option<&str>,
    grant: &serde_json::Value,
    meta: &serde_json::Value,
    cancelled: &Arc<Mutex<HashSet<String>>>,
    paused: &Arc<PauseControl>,
    on_progress: &(dyn Fn(ProgressEvent) + Sync),
) -> Result<serde_json::Value, String> {
    let id = target_id
        .map(str::to_string)
        .unwrap_or_else(|| js_string(grant.get("download_id")));
    let dir = root.join(&id);
    let headers = grant_headers(grant);
    let url = grant
        .get("url")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "bad_grant".to_string())?
        .to_string();

    fs::create_dir_all(&dir).map_err(|e| format!("failed to create {dir:?}: {e}"))?;
    // Leftovers from a crash mid-segment-write are never valid segments.
    if let Ok(rd) = fs::read_dir(&dir) {
        for e in rd.flatten() {
            if e.file_name().to_string_lossy().ends_with(".part") {
                let _ = fs::remove_file(e.path());
            }
        }
    }

    // Previous entry (resume): keep its start time and progress counts
    // until the playlist is re-fetched and the real counts are known.
    let prev = read_entry(root, &id);
    let downloaded_at = prev
        .as_ref()
        .and_then(|e| e.get("downloadedAt"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(iso_now);
    let prev_done = prev
        .as_ref()
        .and_then(|e| e.get("done"))
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0) as usize;
    let prev_total = prev
        .as_ref()
        .and_then(|e| e.get("segments"))
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0) as usize;
    let prev_bytes = prev
        .as_ref()
        .and_then(|e| e.get("bytes"))
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let prev_subtitles = prev
        .as_ref()
        .and_then(|e| e.get("subtitles"))
        .cloned()
        .unwrap_or_else(|| serde_json::Value::Array(Vec::new()));

    // Persist BEFORE the first fetch: from here on the download exists
    // in the list whatever happens — network death, app restart, crash.
    let persist: Arc<PersistFn> = {
        let dir = dir.clone();
        let id = id.clone();
        let grant = grant.clone();
        let meta = meta.clone();
        let downloaded_at = downloaded_at.clone();
        let prev_subtitles = prev_subtitles.clone();
        Arc::new(move |state, done, total, bytes, error| {
            let entry = build_entry(
                &id,
                &grant,
                &meta,
                &downloaded_at,
                state,
                done,
                total,
                bytes,
                error,
                prev_subtitles.clone(),
            );
            let _ = write_meta(&dir, &entry);
        })
    };
    persist(
        if paused.is_paused(&id) {
            "paused"
        } else {
            "downloading"
        },
        prev_done,
        prev_total,
        prev_bytes,
        None,
    );

    let playlist = (|| -> Result<(String, Vec<DownloadJob>), String> {
        let master = fetch_text_retry(&url, &headers, &id, cancelled)?;
        let mut media_url = url.clone();
        let mut media_text = master;
        if media_text.contains("#EXT-X-STREAM-INF") {
            if let Some(variant) = pick_variant(&media_text, &url, grant_quality(grant)) {
                media_url = variant;
                media_text = fetch_text_retry(&media_url, &headers, &id, cancelled)?;
            }
        }
        Ok(relink(&media_text, &media_url))
    })();
    let (text, jobs) = match playlist {
        Ok(v) => v,
        Err(e) => {
            if e != "cancelled" {
                persist("error", prev_done, prev_total, prev_bytes, Some(&e));
            }
            return Err(e);
        }
    };
    let total = jobs.len();

    // Resume scan: a segment file already on disk (written whole via
    // temp+rename) is done and is never fetched again. If the stored
    // playlist differs from this grant's, the old files belong to a
    // different rendition — drop them rather than mix.
    let stored_playlist = fs::read_to_string(dir.join("index.m3u8")).ok();
    if let Some(stored) = &stored_playlist {
        if *stored != text {
            for job in &jobs {
                let _ = fs::remove_file(dir.join(&job.name));
            }
            if let Ok(rd) = fs::read_dir(&dir) {
                for e in rd.flatten() {
                    let name = e.file_name().to_string_lossy().into_owned();
                    if name.starts_with("seg_") || name.starts_with("key_") {
                        let _ = fs::remove_file(e.path());
                    }
                }
            }
        }
    }
    let _ = fs::write(dir.join("index.m3u8"), &text);
    let mut skip = vec![false; total];
    let mut existing_done = 0usize;
    let mut existing_bytes = 0u64;
    for (i, job) in jobs.iter().enumerate() {
        if let Ok(md) = fs::metadata(dir.join(&job.name)) {
            if md.is_file() && md.len() > 0 {
                skip[i] = true;
                existing_done += 1;
                existing_bytes += md.len();
            }
        }
    }
    let skip = Arc::new(skip);

    let bytes = Arc::new(AtomicU64::new(existing_bytes));
    let done_bytes = Arc::new(AtomicU64::new(existing_bytes));
    let done = Arc::new(AtomicUsize::new(existing_done));
    let first_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let reporter = Arc::new(ProgressReporter {
        id: id.clone(),
        total,
        done: Arc::clone(&done),
        bytes: Arc::clone(&bytes),
        done_bytes: Arc::clone(&done_bytes),
        paused: Arc::clone(paused),
        on_progress,
        persist: Arc::clone(&persist),
        inner: Mutex::new(ReporterInner {
            last_emit: Instant::now(),
            last_bytes: existing_bytes,
            speed_ema: 0.0,
            last_persist: Instant::now(),
        }),
    });
    reporter.emit(true);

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
    let has_error = |first_error: &Arc<Mutex<Option<String>>>| {
        first_error.lock().map(|g| g.is_some()).unwrap_or(false)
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
            let done_bytes = Arc::clone(&done_bytes);
            let done = Arc::clone(&done);
            let first_error = Arc::clone(&first_error);
            let cursor = Arc::clone(&cursor);
            let paused = Arc::clone(paused);
            let reporter = Arc::clone(&reporter);
            let skip = Arc::clone(&skip);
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
                // Another worker already failed for good: stop taking
                // new segments instead of downloading the rest of the
                // episode only to throw the result away (the old
                // behaviour). Finished segments stay for the resume.
                if has_error(&first_error) {
                    return;
                }
                let index = cursor.fetch_add(1, Ordering::SeqCst);
                if index >= jobs.len() {
                    return;
                }
                if skip[index] {
                    continue;
                }
                let job = &jobs[index];
                let mut attempt = 0usize;
                loop {
                    attempt += 1;
                    let attempt_bytes = Arc::new(AtomicU64::new(0));
                    let counted = {
                        let bytes = Arc::clone(&bytes);
                        let attempt_bytes = Arc::clone(&attempt_bytes);
                        let reporter = Arc::clone(&reporter);
                        move |n: u64| {
                            bytes.fetch_add(n, Ordering::SeqCst);
                            attempt_bytes.fetch_add(n, Ordering::SeqCst);
                            reporter.emit(false);
                        }
                    };
                    match fetch_bytes_counted(&job.url, &headers, &counted) {
                        Ok(buf) => {
                            if is_cancelled(cancelled) {
                                record_error(&first_error, "cancelled".to_string());
                                return;
                            }
                            // Whole-file write via temp+rename: a file
                            // under its final name is always complete,
                            // which is what makes resume-by-existence
                            // sound after a crash.
                            let tmp = dir.join(format!("{}.part", job.name));
                            let written = fs::write(&tmp, &buf)
                                .and_then(|()| fs::rename(&tmp, dir.join(&job.name)));
                            if let Err(e) = written {
                                record_error(
                                    &first_error,
                                    format!("failed to write {}: {e}", job.name),
                                );
                                return;
                            }
                            done_bytes.fetch_add(buf.len() as u64, Ordering::SeqCst);
                            done.fetch_add(1, Ordering::SeqCst);
                            reporter.emit(false);
                            break;
                        }
                        Err(e) => {
                            // Roll back this attempt's in-flight bytes
                            // so progress/speed never count them twice.
                            bytes.fetch_sub(
                                attempt_bytes.load(Ordering::SeqCst),
                                Ordering::SeqCst,
                            );
                            if attempt >= FETCH_ATTEMPTS {
                                record_error(&first_error, e);
                                return;
                            }
                            if !sleep_unless_cancelled(
                                RETRY_BACKOFF[attempt - 1],
                                &id,
                                cancelled,
                            ) {
                                record_error(&first_error, "cancelled".to_string());
                                return;
                            }
                            if !paused.wait_while_paused(&id, cancelled) {
                                record_error(&first_error, "cancelled".to_string());
                                return;
                            }
                            if has_error(&first_error) {
                                return;
                            }
                        }
                    }
                }
            });
        }
    });
    reporter.emit(true);

    if let Some(err) = first_error.lock().ok().and_then(|g| g.clone()) {
        if err != "cancelled" {
            persist(
                "error",
                done.load(Ordering::SeqCst),
                total,
                done_bytes.load(Ordering::SeqCst),
                Some(&err),
            );
        }
        return Err(err);
    }

    let total_bytes = done_bytes.load(Ordering::SeqCst);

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
        // On a resume the subtitle file may already be on disk; if the
        // re-fetch fails, keep the saved track instead of losing it.
        let fetched = fetch_bytes(sub_url, &headers)
            .ok()
            .filter(|buf| fs::write(dir.join(&name), buf).is_ok());
        let kept_bytes = fetched.as_ref().map_or_else(
            || {
                fs::metadata(dir.join(&name))
                    .map(|md| if md.is_file() { md.len() } else { 0 })
                    .unwrap_or(0)
            },
            |buf| buf.len() as u64,
        );
        match kept_bytes {
            kept if kept > 0 => {
                sub_bytes += kept;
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
            _ => {
                // A missing subtitle track should not fail the download.
            }
        }
    }

    let entry = build_entry(
        &id,
        grant,
        meta,
        &downloaded_at,
        "done",
        total,
        total,
        total_bytes + sub_bytes,
        None,
        serde_json::Value::Array(subtitles),
    );
    write_meta(&dir, &entry)?;
    Ok(entry)
}

fn read_entry(root: &Path, id: &str) -> Option<serde_json::Value> {
    let raw = fs::read_to_string(root.join(id).join("meta.json")).ok()?;
    serde_json::from_str(&raw).ok()
}

/// List stored downloads (`downloads.js` `listLocal`): every `*/meta.json`
/// that parses, sorted by `downloadedAt` descending. `ready` is set iff
/// the entry is finished (round 30: incomplete entries — downloading,
/// paused, error — are listed too, with their state, so they stay
/// visible and resumable; they are never `ready` even though their
/// playlist file already exists). A missing root reads as an empty list.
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
        let ready = !entry_is_incomplete(&value) && root.join(&id).join(playlist).exists();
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

/// Drop folders with no readable `meta.json` (`downloads.js`
/// `sweepOrphans`). Since round 30 a grab writes `meta.json` before its
/// first fetch, so an unfinished download is a listed, resumable entry
/// and is NOT swept — only true orphans (pre-round-30 partials, stray
/// files) are removed. Stale `.part` files inside kept folders go too.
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
        } else if let Ok(files) = fs::read_dir(root.join(&id)) {
            for f in files.flatten() {
                if f.file_name().to_string_lossy().ends_with(".part") {
                    let _ = fs::remove_file(f.path());
                }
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

/// Outcome of parsing a `Range` header against a file length.
enum RangeResult {
    /// Inclusive byte slice to serve with a 206.
    Slice(u64, u64),
    /// Well-formed but starts past EOF: 416.
    Unsatisfiable,
    /// Absent/malformed/multi-range: serve the full body (200), the
    /// pre-round-34 behaviour for every request.
    Ignore,
}

/// Parse a single-range `Range: bytes=...` header (`start-end`,
/// `start-`, `-suffix`), clamping the end to the file. Anything more
/// exotic is ignored rather than guessed at.
fn parse_range(header: &str, len: u64) -> RangeResult {
    let Some(spec) = header.trim().strip_prefix("bytes=") else {
        return RangeResult::Ignore;
    };
    if spec.contains(',') || len == 0 {
        return RangeResult::Ignore;
    }
    let Some((start_s, end_s)) = spec.split_once('-') else {
        return RangeResult::Ignore;
    };
    let (start_s, end_s) = (start_s.trim(), end_s.trim());
    if start_s.is_empty() {
        // Suffix range: the last N bytes.
        let Ok(n) = end_s.parse::<u64>() else {
            return RangeResult::Ignore;
        };
        if n == 0 {
            return RangeResult::Ignore;
        }
        return RangeResult::Slice(len.saturating_sub(n), len - 1);
    }
    let Ok(start) = start_s.parse::<u64>() else {
        return RangeResult::Ignore;
    };
    if start >= len {
        return RangeResult::Unsatisfiable;
    }
    if end_s.is_empty() {
        return RangeResult::Slice(start, len - 1);
    }
    let Ok(end) = end_s.parse::<u64>() else {
        return RangeResult::Ignore;
    };
    if end < start {
        return RangeResult::Ignore;
    }
    RangeResult::Slice(start, end.min(len - 1))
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
    // Consume the remaining request headers (one reused line buffer),
    // keeping Range: the player's storyboard capture asks for the first
    // bytes of a segment only (partial-fragment loader), and answering
    // with the whole segment made it transmux megabytes per anchor and
    // blow its byte budget after a couple of anchors on downloaded
    // episodes (round 34). Online CDNs honour Range; this server now
    // does too.
    let mut range: Option<String> = None;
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
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("range") {
                range = Some(v.trim().to_string());
            }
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
            use std::io::{Read, Seek, SeekFrom};
            // A satisfiable single Range gets a 206 with exactly those
            // bytes; anything else (absent, malformed, multi-range)
            // keeps the old full-body 200, and a start past EOF is a
            // 416 so range clients fail fast instead of re-reading the
            // whole segment.
            match range.as_deref().map(|r| parse_range(r, len)) {
                Some(RangeResult::Slice(start, end)) => {
                    let count = end - start + 1;
                    let content_range = format!("bytes {start}-{end}/{len}");
                    let headers = [
                        ("Content-Type", mime_for(&full)),
                        ("Cache-Control", "no-store"),
                        ("Access-Control-Allow-Origin", "*"),
                        ("Accept-Ranges", "bytes"),
                        ("Content-Range", content_range.as_str()),
                    ];
                    crate::proxy::write_response_head(
                        &mut stream,
                        206,
                        "Partial Content",
                        &headers,
                        count,
                    );
                    if file.seek(SeekFrom::Start(start)).is_ok() {
                        let _ = std::io::copy(&mut file.take(count), &mut stream);
                    }
                    let _ = stream.flush();
                }
                Some(RangeResult::Unsatisfiable) => {
                    let content_range = format!("bytes */{len}");
                    let headers = [
                        ("Cache-Control", "no-store"),
                        ("Access-Control-Allow-Origin", "*"),
                        ("Accept-Ranges", "bytes"),
                        ("Content-Range", content_range.as_str()),
                    ];
                    crate::proxy::write_response_head(
                        &mut stream,
                        416,
                        "Range Not Satisfiable",
                        &headers,
                        0,
                    );
                    let _ = stream.flush();
                }
                _ => {
                    let headers = [
                        ("Content-Type", mime_for(&full)),
                        ("Cache-Control", "no-store"),
                        ("Access-Control-Allow-Origin", "*"),
                        ("Accept-Ranges", "bytes"),
                    ];
                    crate::proxy::write_response_head(&mut stream, 200, "OK", &headers, len);
                    let _ = std::io::copy(&mut file, &mut stream);
                    let _ = stream.flush();
                }
            }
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
/// (404), bad URL (400). Single `Range` requests get a 206 slice
/// (round 34, for the storyboard partial-fragment loader); a start
/// past EOF gets 416.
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
    fn persist_queued_survives_restart_and_keeps_progress() {
        // Round 30: a waiting download is on disk before its grab
        // starts, so a restart lists it (interrupted) instead of
        // silently losing the queue; re-queueing a resume keeps the
        // saved counts.
        let root = temp_root("queued");
        let grant = json!({"download_id": "ep9", "url": "http://x.test/index.m3u8"});
        let meta = json!({"animeId": 1, "epNumber": 9});
        assert_eq!(persist_queued(&root, "ep9", &grant, &meta), (0, 0, 0));
        let entries = list_local(&root);
        assert_eq!(entries.len(), 1);
        assert_eq!(
            entries[0].get("state").and_then(|v| v.as_str()),
            Some("queued")
        );
        assert_eq!(
            entries[0].get("ready").and_then(|v| v.as_bool()),
            Some(false)
        );
        sweep_orphans(&root);
        assert!(root.join("ep9").exists(), "queued entry must not be swept");
        let (stored_grant, _) = load_resume(&root, "ep9").expect("stored grant");
        assert_eq!(stored_grant, grant);

        // Simulate partial progress, then a resume re-queueing.
        set_download_state(&root, "ep9", "error");
        let mut entry = read_entry(&root, "ep9").unwrap();
        entry["done"] = json!(7);
        entry["segments"] = json!(40);
        entry["bytes"] = json!(12345);
        write_meta(&root.join("ep9"), &entry).unwrap();
        assert_eq!(
            persist_queued(&root, "ep9", &grant, &meta),
            (7, 40, 12345)
        );
        let entries = list_local(&root);
        assert_eq!(entries[0].get("done").and_then(|v| v.as_u64()), Some(7));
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
        spawn_fixture_flaky(routes, delay_ms, HashSet::new())
    }

    /// As [`spawn_fixture_delayed`], but the first request to each path
    /// in `fail_first` gets an HTTP 500 (round 30 segment retry).
    fn spawn_fixture_flaky(
        routes: HashMap<String, (String, Vec<u8>)>,
        delay_ms: u64,
        mut fail_first: HashSet<String>,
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
                if fail_first.remove(&path) {
                    let resp = "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 4\r\nConnection: close\r\n\r\nboom";
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
                    continue;
                }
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
        // Round 30: progress is throttled to ~4/s and reported as bytes
        // arrive, so the exact event count is timing-dependent. What
        // must hold: it starts at 0, done never goes backwards, and the
        // final report carries the full segment bytes (subtitles come
        // later and are not counted here).
        assert_eq!(events[0].done, 0);
        assert!(
            events.windows(2).all(|w| w[1].done >= w[0].done),
            "done went backwards: {events:?}"
        );
        let last = events.last().unwrap();
        assert_eq!(
            (last.done, last.total, last.bytes, last.done_bytes),
            (5, 5, 1016, 1016),
            "final report: {events:?}"
        );
        assert_eq!(
            entry.get("state").and_then(|v| v.as_str()),
            Some("done"),
            "completed entry is marked done"
        );
        assert!(entry.get("grant").is_none(), "grant dropped on completion");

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

    #[test]
    fn file_server_honours_single_range() {
        // Round 34: the storyboard partial-fragment loader asks for
        // bytes=0-<cap> of a segment; before this the server ignored
        // Range and sent the whole segment every time.
        let root = temp_root("server-range");
        let ep = root.join("ep1");
        fs::create_dir_all(&ep).unwrap();
        fs::write(ep.join("seg_00000.ts"), b"0123456789").unwrap();
        let port = start_server(root.clone()).unwrap();
        let client = reqwest::blocking::Client::new();
        let url = format!("http://127.0.0.1:{port}/ep1/seg_00000.ts");

        let res = client.get(&url).header("Range", "bytes=0-3").send().unwrap();
        assert_eq!(res.status().as_u16(), 206);
        assert_eq!(
            res.headers()
                .get("content-range")
                .and_then(|v| v.to_str().ok()),
            Some("bytes 0-3/10")
        );
        assert_eq!(
            res.headers()
                .get("accept-ranges")
                .and_then(|v| v.to_str().ok()),
            Some("bytes")
        );
        assert_eq!(res.bytes().unwrap().as_ref(), b"0123");

        // Open-ended, suffix, and end clamped past EOF.
        let res = client.get(&url).header("Range", "bytes=7-").send().unwrap();
        assert_eq!(res.status().as_u16(), 206);
        assert_eq!(res.bytes().unwrap().as_ref(), b"789");
        let res = client.get(&url).header("Range", "bytes=-2").send().unwrap();
        assert_eq!(res.status().as_u16(), 206);
        assert_eq!(res.bytes().unwrap().as_ref(), b"89");
        let res = client
            .get(&url)
            .header("Range", "bytes=8-999")
            .send()
            .unwrap();
        assert_eq!(res.status().as_u16(), 206);
        assert_eq!(
            res.headers()
                .get("content-range")
                .and_then(|v| v.to_str().ok()),
            Some("bytes 8-9/10")
        );
        assert_eq!(res.bytes().unwrap().as_ref(), b"89");

        // Start past EOF: 416, no body. Malformed/multi-range: the old
        // full-body 200, never a guess.
        let res = client
            .get(&url)
            .header("Range", "bytes=10-20")
            .send()
            .unwrap();
        assert_eq!(res.status().as_u16(), 416);
        assert_eq!(
            res.headers()
                .get("content-range")
                .and_then(|v| v.to_str().ok()),
            Some("bytes */10")
        );
        for bad in ["bytes=0-1,4-5", "items=0-3", "bytes=abc-def", "bytes=5-2"] {
            let res = client.get(&url).header("Range", bad).send().unwrap();
            assert_eq!(res.status().as_u16(), 200, "range {bad}");
            assert_eq!(res.bytes().unwrap().as_ref(), b"0123456789", "range {bad}");
        }
        // No Range at all: unchanged full body, now advertising ranges.
        let res = client.get(&url).send().unwrap();
        assert_eq!(res.status().as_u16(), 200);
        assert_eq!(
            res.headers()
                .get("accept-ranges")
                .and_then(|v| v.to_str().ok()),
            Some("bytes")
        );
        assert_eq!(res.bytes().unwrap().as_ref(), b"0123456789");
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

    /// Round 30: a segment that fails once is retried and the download
    /// completes — one HTTP 500 no longer kills the whole episode.
    #[test]
    fn run_grab_retries_failed_segment() {
        let mut routes: HashMap<String, (String, Vec<u8>)> = HashMap::new();
        let media = "#EXTM3U\n#EXTINF:10,\nseg0.ts\n#EXTINF:10,\nseg1.ts\n";
        routes.insert(
            "/media.m3u8".into(),
            (
                "application/vnd.apple.mpegurl".into(),
                media.as_bytes().to_vec(),
            ),
        );
        routes.insert("/seg0.ts".into(), ("video/mp2t".into(), vec![1u8; 50]));
        routes.insert("/seg1.ts".into(), ("video/mp2t".into(), vec![2u8; 60]));
        let fail: HashSet<String> = ["/seg1.ts".to_string()].into_iter().collect();
        let (port, rx) = spawn_fixture_flaky(routes, 0, fail);
        let root = temp_root("grab-retry");
        let grant = json!({
            "download_id": "retry1",
            "url": format!("http://127.0.0.1:{port}/media.m3u8"),
            "media_headers": {}
        });
        let cancelled = Arc::new(Mutex::new(HashSet::new()));
        let paused = Arc::new(PauseControl::new());
        let entry = run_grab(&root, &grant, &json!({}), &cancelled, &paused, &|_| {})
            .expect("grab recovers from one failed segment");
        assert_eq!(entry.get("bytes").and_then(|v| v.as_u64()), Some(110));
        let seg1_requests = rx
            .try_iter()
            .filter(|path| path == "/seg1.ts")
            .count();
        assert_eq!(seg1_requests, 2, "failed segment fetched exactly twice");
        let _ = fs::remove_dir_all(&root);
    }

    /// Round 30: a persistently failing segment parks the download in
    /// a listed error state (finished segments kept, sweep does not
    /// delete it), and a resume with a fresh grant fetches ONLY the
    /// missing segment.
    #[test]
    fn run_grab_error_parks_and_resume_skips_saved_segments() {
        let media = "#EXTM3U\n#EXTINF:10,\nseg0.ts\n#EXTINF:10,\nseg1.ts\n#EXTINF:10,\nseg2.ts\n#EXTINF:10,\nseg3.ts\n";
        let mut routes: HashMap<String, (String, Vec<u8>)> = HashMap::new();
        routes.insert(
            "/media.m3u8".into(),
            (
                "application/vnd.apple.mpegurl".into(),
                media.as_bytes().to_vec(),
            ),
        );
        for i in [0, 1, 3] {
            routes.insert(
                format!("/seg{i}.ts"),
                ("video/mp2t".into(), vec![i as u8; 100]),
            );
        }
        // seg2 missing -> 404 on every attempt.
        let (port, _rx) = spawn_fixture(routes);
        let root = temp_root("grab-park");
        let grant = json!({
            "download_id": "park1",
            "url": format!("http://127.0.0.1:{port}/media.m3u8"),
            "media_headers": {},
            "quality": 720,
            "track": "sub"
        });
        let meta = json!({"animeTitle": "Parked", "epId": 9, "epNumber": 3});
        let cancelled = Arc::new(Mutex::new(HashSet::new()));
        let paused = Arc::new(PauseControl::new());
        let err = run_grab(&root, &grant, &meta, &cancelled, &paused, &|_| {}).unwrap_err();
        assert!(err.contains("404"), "{err}");

        // The download stays listed, in the error state, not ready.
        let listed = list_local(&root);
        assert_eq!(listed.len(), 1, "failed download vanished: {listed:?}");
        assert_eq!(
            listed[0].get("state").and_then(|v| v.as_str()),
            Some("error")
        );
        assert_eq!(
            listed[0].get("ready").and_then(|v| v.as_bool()),
            Some(false)
        );
        assert_eq!(listed[0].get("done").and_then(|v| v.as_u64()), Some(3));
        assert_eq!(
            listed[0].get("segments").and_then(|v| v.as_u64()),
            Some(4)
        );
        assert!(
            listed[0]
                .get("error")
                .and_then(|v| v.as_str())
                .is_some_and(|e| e.contains("404")),
            "error not recorded: {:?}",
            listed[0]
        );
        // The restart sweep must not delete the parked download.
        sweep_orphans(&root);
        assert_eq!(list_local(&root).len(), 1);
        assert!(root.join("park1").join("seg_00000.ts").exists());
        // Stored grant is available for a restart resume.
        let (stored_grant, stored_meta) = load_resume(&root, "park1").expect("resume data");
        assert_eq!(
            stored_meta.get("epId").and_then(|v| v.as_u64()),
            Some(9)
        );
        assert!(stored_grant.get("url").is_some());

        // Resume against a healthy server with a FRESH grant (new
        // download_id, same folder): only seg2 may be fetched.
        let mut routes2: HashMap<String, (String, Vec<u8>)> = HashMap::new();
        routes2.insert(
            "/media.m3u8".into(),
            (
                "application/vnd.apple.mpegurl".into(),
                media.as_bytes().to_vec(),
            ),
        );
        for i in 0..4 {
            routes2.insert(
                format!("/seg{i}.ts"),
                ("video/mp2t".into(), vec![i as u8; 100]),
            );
        }
        let (port2, rx2) = spawn_fixture(routes2);
        let grant2 = json!({
            "download_id": "fresh-grant-id",
            "url": format!("http://127.0.0.1:{port2}/media.m3u8"),
            "media_headers": {},
            "quality": 720,
            "track": "sub"
        });
        let entry = run_grab_as(
            &root,
            Some("park1"),
            &grant2,
            &meta,
            &cancelled,
            &paused,
            &|_| {},
        )
        .expect("resume completes");
        assert_eq!(entry.get("id").and_then(|v| v.as_str()), Some("park1"));
        assert_eq!(
            entry.get("state").and_then(|v| v.as_str()),
            Some("done")
        );
        assert_eq!(entry.get("bytes").and_then(|v| v.as_u64()), Some(400));
        let fetched: Vec<String> = rx2.try_iter().collect();
        let seg_fetches: Vec<&String> = fetched
            .iter()
            .filter(|path| path.starts_with("/seg"))
            .collect();
        assert_eq!(
            seg_fetches,
            vec!["/seg2.ts"],
            "resume re-fetched saved segments: {fetched:?}"
        );
        let listed = list_local(&root);
        assert_eq!(
            listed[0].get("ready").and_then(|v| v.as_bool()),
            Some(true)
        );
        let _ = fs::remove_dir_all(&root);
    }
}
