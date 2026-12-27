#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! AniFam — Tauri v2 app. Thin shell over `anifam-core`: the renderer is
//! unchanged from the Electron app; these commands replace the Electron IPC
//! handlers in `src/main.js` / `src/preload.js` / `src/downloads.js`
//! one-for-one.
//!
//! The in-app media proxy (loopback only) is started BEFORE the window is
//! created, exactly like the Electron version, so the renderer can play
//! header-gated streams through it from the first paint.
//!
//! Auth flow: `social_login` opens the provider URL in the OS browser and
//! awaits the redirect back to `anifam-app://auth?code=…`. The redirect
//! arrives either as a second-instance argv (Windows/Linux, via
//! `tauri-plugin-single-instance`) or as a deep-link event (macOS, via
//! `tauri-plugin-deep-link`). Both paths feed the same guarded
//! [`settle_auth`], which takes the pending sender out of its `Mutex`
//! exactly once, so a callback can never settle the same login twice.
//! The single-instance plugin's own `deep-link` feature is deliberately
//! NOT enabled: it would forward the same argv to the deep-link plugin
//! as well, giving the same callback two delivery paths.

use anifam_core::api::{ApiRequest, ApiResponse};
use anifam_core::auth::{callback_from, callback_in_argv, AuthResult};
use anifam_core::cast::{CastDeviceInfo, CastSession};
use anifam_core::downloads::{
    downloads_root, list_local, load_resume, persist_queued, remove_local, run_grab_as,
    set_download_state, start_server, sweep_orphans, DownloadGate, PauseControl, ProgressEvent,
    MAX_CONCURRENT_GRABS,
};
use anifam_core::headers::MediaHeaders;
use anifam_core::relay::CastRelay;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, Window, WindowEvent};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_opener::OpenerExt;
use tokio::sync::oneshot;

/// Social-login timeout (`main.js` `AUTH_TIMEOUT`): 5 minutes.
const AUTH_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// In-app media proxy base, e.g. `"http://127.0.0.1:53111"`.
/// Empty when the proxy failed to start — the renderer then falls back to
/// direct playback.
struct ProxyBase(String);

/// The live Chromecast session and its LAN relay, if any (round 22,
/// item 1). `Arc` so the async cast commands can move it into
/// `spawn_blocking` (see `api_request`); dropping the session ends the
/// cast (the worker stops the receiver app on its way out) and dropping
/// the relay closes its LAN listener — the relay exists only while
/// casting. Locking is brief except across a connect + load, which is a
/// foreground user action.
#[derive(Default)]
struct CastInner {
    session: Option<CastSession>,
    relay: Option<CastRelay>,
}

#[derive(Clone, Default)]
struct CastState(Arc<Mutex<CastInner>>);

/// The shared per-host header map. The SAME `Arc` is handed to the proxy
/// at startup and updated by `set_media_headers` as playback sources
/// arrive, so the proxy always sees the latest headers.
struct SharedHeaders(Arc<MediaHeaders>);

/// Pending social login: the sender half of the oneshot the running
/// `social_login` command awaits. `take()`-guarded: [`settle_auth`] removes
/// the sender before sending, so a callback (second-instance argv,
/// deep-link event, timeout, or `social_cancel`) can settle a login at
/// most once. `tokio::sync::oneshot` is used because `social_login` is an
/// async command awaiting on Tauri's async runtime; the deep-link and
/// single-instance callbacks settle it from ordinary (non-async) code.
struct PendingAuth(Mutex<Option<oneshot::Sender<AuthOutcome>>>);

/// Update-installer download state (round 27): `cancel` is the flag the
/// download loop polls (set by `cancel_update_download`); `busy` makes
/// the download single-flight, so a Retry can never race an attempt
/// that is still winding down.
#[derive(Default)]
struct UpdateDownloadState {
    cancel: Arc<AtomicBool>,
    busy: Arc<AtomicBool>,
}

/// Resets the update-download `busy` flag on drop, whichever way the
/// command returns.
struct UpdateBusyReset(Arc<AtomicBool>);

impl Drop for UpdateBusyReset {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// Start-with-Windows / close-to-tray (Settings > General). The
/// close-to-tray choice is persisted by Rust in app-data so the
/// window-close handler knows it before the renderer loads; the
/// renderer keeps a localStorage mirror for the toggle itself.
#[derive(Default)]
struct TrayState {
    close_to_tray: AtomicBool,
    quitting: AtomicBool,
}

fn tray_settings_path(app: &AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("anifam"))
        .join("app-settings.json")
}

fn persist_close_to_tray(app: &AppHandle, on: bool) {
    let path = tray_settings_path(app);
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(&path, format!("{{\"close_to_tray\":{on}}}"));
}

fn load_close_to_tray(app: &AppHandle) -> bool {
    std::fs::read_to_string(tray_settings_path(app))
        .map(|t| t.contains("\"close_to_tray\":true") || t.contains("\"close_to_tray\": true"))
        .unwrap_or(false)
}


/// Window size/position/maximized restore (speed round 2026-12-26).
/// Persisted by Rust in app-data, like close-to-tray, so the window
/// opens where it was left instead of the 1440x900 default every
/// launch. Saved on resize/move (throttled) and on close; never
/// while fullscreen (F11) or minimized, so a fullscreen exit or a
/// tray hide cannot overwrite the real geometry.
#[derive(serde::Serialize, serde::Deserialize, Clone, Copy)]
struct WindowState {
    width: u32,
    height: u32,
    x: i32,
    y: i32,
    maximized: bool,
}

fn window_state_path(app: &AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("anifam"))
        .join("window-state.json")
}

fn save_window_state(window: &Window) {
    if window.label() != "main"
        || window.is_fullscreen().unwrap_or(false)
        || window.is_minimized().unwrap_or(false)
    {
        return;
    }
    // Throttle: a drag-resize fires dozens of events a second.
    static LAST: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    if now.saturating_sub(LAST.load(Ordering::SeqCst)) < 500 {
        return;
    }
    LAST.store(now, Ordering::SeqCst);
    let (Ok(size), Ok(pos)) = (window.inner_size(), window.outer_position()) else {
        return;
    };
    let state = WindowState {
        width: size.width,
        height: size.height,
        x: pos.x,
        y: pos.y,
        maximized: window.is_maximized().unwrap_or(false),
    };
    let path = window_state_path(window.app_handle());
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(text) = serde_json::to_string(&state) {
        let _ = std::fs::write(&path, text);
    }
}

fn restore_window_state(app: &AppHandle) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let Ok(text) = std::fs::read_to_string(window_state_path(app)) else {
        return;
    };
    let Ok(state) = serde_json::from_str::<WindowState>(&text) else {
        return;
    };
    // Sanity bounds: a stale state from a removed monitor or a
    // corrupt file must not open the app off-screen or microscopic.
    if state.width < 940 || state.height < 620 || state.width > 7680 || state.height > 4320 {
        return;
    }
    let on_screen = win
        .available_monitors()
        .map(|monitors| {
            monitors.iter().any(|m| {
                let mp = m.position();
                let ms = m.size();
                state.x < mp.x + ms.width as i32
                    && state.x + state.width as i32 > mp.x
                    && state.y < mp.y + ms.height as i32
                    && state.y + 80 > mp.y
            })
        })
        .unwrap_or(true);
    if on_screen {
        let _ = win.set_position(tauri::PhysicalPosition::new(state.x, state.y));
    }
    let _ = win.set_size(tauri::PhysicalSize::new(state.width, state.height));
    if state.maximized {
        let _ = win.maximize();
    }
}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        if win.is_minimized().unwrap_or(false) {
            let _ = win.unminimize();
        }
        let _ = win.set_focus();
    }
}

fn ensure_tray(app: &AppHandle) {
    if app.tray_by_id("main").is_some() {
        return;
    }
    let show = MenuItem::with_id(app, "show", "Show AniFam", true, None::<&str>);
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>);
    let (Ok(show), Ok(quit)) = (show, quit) else { return };
    let Ok(menu) = Menu::with_items(app, &[&show, &quit]) else { return };
    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip("AniFam")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            "quit" => {
                if let Some(state) = app.try_state::<TrayState>() {
                    state.quitting.store(true, Ordering::SeqCst);
                }
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    let _ = builder.build(app);
}

#[tauri::command]
fn set_close_to_tray(app: AppHandle, state: State<'_, TrayState>, on: bool) {
    state.close_to_tray.store(on, Ordering::SeqCst);
    persist_close_to_tray(&app, on);
    if on {
        ensure_tray(&app);
    } else {
        let _ = app.remove_tray_by_id("main");
    }
}

/// Start with Windows: the per-user Run key on Windows, an XDG
/// autostart entry on Linux, a LaunchAgent on macOS. No plugin —
/// each is one small, reversible registration of this executable.
#[tauri::command]
fn set_autostart(on: bool) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        let value = format!("\"{}\"", exe.display());
        let status = if on {
            std::process::Command::new("reg")
                .args(["add", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run", "/v", "AniFam", "/t", "REG_SZ", "/d", &value, "/f"])
                .status()
        } else {
            std::process::Command::new("reg")
                .args(["delete", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run", "/v", "AniFam", "/f"])
                .status()
        }
        .map_err(|e| e.to_string())?;
        if on && !status.success() {
            return Err("Windows refused the startup entry".to_string());
        }
        Ok(())
    }
    #[cfg(target_os = "linux")]
    {
        let dir = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
            .ok_or("no config directory")?
            .join("autostart");
        let file = dir.join("anifam.desktop");
        if on {
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            std::fs::write(&file, format!("[Desktop Entry]\nType=Application\nName=AniFam\nExec=\"{}\"\nTerminal=false\nX-GNOME-Autostart-enabled=true\n", exe.display()))
                .map_err(|e| e.to_string())
        } else {
            let _ = std::fs::remove_file(&file);
            Ok(())
        }
    }
    #[cfg(target_os = "macos")]
    {
        let dir = std::env::var_os("HOME")
            .map(|h| PathBuf::from(h).join("Library/LaunchAgents"))
            .ok_or("no home directory")?;
        let file = dir.join("net.anifam.desktop.plist");
        if on {
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            std::fs::write(&file, format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<plist version=\"1.0\"><dict><key>Label</key><string>net.anifam.desktop</string><key>ProgramArguments</key><array><string>{}</string></array><key>RunAtLoad</key><true/></dict></plist>\n", exe.display()))
                .map_err(|e| e.to_string())
        } else {
            let _ = std::fs::remove_file(&file);
            Ok(())
        }
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        let _ = (exe, on);
        Err("autostart is not supported on this platform".to_string())
    }
}

/// Offline-download state, created in `setup` once the app-data dir is
/// known. The download file server is started lazily by the first
/// `dl_list` call and its port kept here; `running` tracks in-flight grab
/// ids (queued ones included, so pause/remove work while queued);
/// `cancelled` is the set `run_grab` polls between segment jobs;
/// `paused` is the shared pause control (round 15, item 7) — one control
/// for every grab, keyed by download id — `gate` caps concurrent grabs
/// at [`MAX_CONCURRENT_GRABS`] with a FIFO queue (round 22, item
/// 6-engine), and `last_progress` keeps the latest progress event per id
/// so a pause/resume can re-emit it with the new state immediately
/// instead of waiting for the next segment. `metas` keeps the caller
/// metadata per running id so `dl_list` can hand the renderer a true
/// snapshot of what is downloading/waiting/paused right now (round 30:
/// progress events are only heard while the Downloads page is open, so
/// opening it after queueing a batch used to show every queued episode
/// as "downloading · 0/? segments").
struct DownloadsState {
    root: PathBuf,
    port: Mutex<Option<u16>>,
    swept: Mutex<bool>,
    running: Mutex<HashSet<String>>,
    cancelled: Arc<Mutex<HashSet<String>>>,
    paused: Arc<PauseControl>,
    gate: Arc<DownloadGate>,
    last_progress: Mutex<HashMap<String, ProgressEvent>>,
    metas: Mutex<HashMap<String, serde_json::Value>>,
}

/// What `social_login` resolves with: either a `code`, or an `error`.
/// (`anifam_core::AuthResult` carries the same two fields but is not
/// `Serialize`, so this is the wire shape.)
#[derive(Debug, Clone, Serialize)]
struct AuthOutcome {
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

impl From<AuthResult> for AuthOutcome {
    fn from(r: AuthResult) -> Self {
        Self {
            code: r.code,
            error: r.error,
        }
    }
}

fn cancelled_outcome() -> AuthOutcome {
    AuthOutcome {
        code: None,
        error: Some("cancelled".to_string()),
    }
}

/// Settle the pending login, if any. Exactly-once: the sender is taken out
/// of the `Mutex` before sending, so a second settle attempt finds `None`.
fn settle_auth(app: &AppHandle, result: AuthOutcome) {
    if let Some(pending) = app.try_state::<PendingAuth>() {
        let sender = pending.0.lock().ok().and_then(|mut guard| guard.take());
        if let Some(tx) = sender {
            let _ = tx.send(result);
        }
    }
}

/// Restore (if minimized) and focus the main window — Electron
/// `main.js:163-186` does this only when a second-instance callback hit.
fn focus_main_window(app: &AppHandle) {
    show_main_window(app);
}

/// Lexically normalize a path (resolve `.`/`..` without touching the
/// filesystem), making it absolute against the current directory when
/// relative. Mirrors `path.resolve` for the `dl_reveal` traversal guard.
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

/// JS truthiness for a `serde_json::Value`, for the `dl:start` grant
/// check (`!grant?.url || !grant?.download_id` in `downloads.js`).
fn js_truthy(v: Option<&serde_json::Value>) -> bool {
    match v {
        None | Some(serde_json::Value::Null) => false,
        Some(serde_json::Value::Bool(b)) => *b,
        Some(serde_json::Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(serde_json::Value::String(s)) => !s.is_empty(),
        Some(serde_json::Value::Array(a)) => !a.is_empty(),
        Some(serde_json::Value::Object(_)) => true,
    }
}

/* ------------------------------- API / proxy ------------------------------ */

/// One API call (`api.js` `rawRequest`). Thin wrapper over
/// `anifam_core::api::api_request`; a transport failure / timeout rejects
/// the invoke promise, exactly like the JS fetch throwing. Non-2xx
/// statuses resolve with `{ status, body }` and the renderer decides.
///
/// The command takes the raw invoke body and deserializes it as one
/// `ApiRequest` instead of eight named parameters: the frontend sends a
/// single flat object (`invoke("api_request", { method, base_url, … })`),
/// and Tauri maps each named command parameter to a payload key, so a
/// struct parameter would need a nested `{"req": {…}}` payload the
/// renderer does not send. Eight named parameters would also trip
/// clippy's `too_many_arguments` lint.
///
/// Round 14: this is an ASYNC command and the blocking reqwest call runs
/// on a `spawn_blocking` worker, never on the main thread. It used to be
/// a synchronous command, so every API call — including the four-mirror
/// walk at boot (4 × 15 s) — ran on the main thread: the window could
/// not be dragged while loading, and with no network Windows reported
/// "Not Responding" for up to a minute. The renderer only awaits the
/// promise, so the behaviour is unchanged apart from the thread it runs
/// on.
#[tauri::command]
async fn api_request(request: tauri::ipc::Request<'_>) -> Result<ApiResponse, String> {
    let req: ApiRequest = match request.body() {
        // Deserialize from the borrowed Value: from_value(value.clone())
        // deep-copied the whole payload first (megabytes on an avatar
        // upload) only to consume the copy.
        tauri::ipc::InvokeBody::Json(value) => {
            <ApiRequest as serde::Deserialize>::deserialize(value)
                .map_err(|e| format!("invalid api_request payload: {e}"))?
        }
        tauri::ipc::InvokeBody::Raw(_) => {
            return Err("api_request expects a JSON payload".to_string());
        }
    };
    tokio::task::spawn_blocking(move || anifam_core::api::api_request(req))
        .await
        .map_err(|e| format!("api_request task failed: {e}"))?
}

/// Register extra HTTP headers for a stream host (`main.js`
/// `media-headers`). The proxy consults this same map per request.
#[tauri::command]
fn set_media_headers(
    state: State<'_, SharedHeaders>,
    host: String,
    headers: HashMap<String, String>,
) {
    state.0.set(&host, headers);
}

/// Drop every stored media header (`main.js` `media-headers-clear`).
#[tauri::command]
fn clear_media_headers(state: State<'_, SharedHeaders>) {
    state.0.clear();
}

/// In-app media proxy base for the renderer (`''` = proxy unavailable).
#[tauri::command]
fn proxy_base(state: State<'_, ProxyBase>) -> String {
    state.0.clone()
}

/// Dominant colours of a poster image (`accent.js` `samplePoster`). The
/// renderer cannot sample a poster itself — the cover CDN sends no CORS
/// headers, so a canvas readback is tainted — but Rust has no such
/// restriction, so the fetch + decode + quantize happens here and the hex
/// comes back over the bridge. A failure rejects, and the renderer falls
/// back to canvas sampling, then to the per-title palette.
///
/// Round 14: async + `spawn_blocking` (see `api_request`): the 15 s
/// poster fetch used to run on the main thread too, freezing the window
/// every time a details page or hero slide sampled a poster.
#[tauri::command]
async fn poster_palette(url: String) -> Result<anifam_core::palette::Palette, String> {
    tokio::task::spawn_blocking(move || anifam_core::palette::poster_palette(&url))
        .await
        .map_err(|e| format!("poster_palette task failed: {e}"))?
}

/* ------------------------------ cast to TV ---------------------------------- */

// Round 15, item 10: Chromecast sender (see `anifam-core/src/cast.rs`
// for the feasibility notes — Chromecast via `rust_cast` + mDNS is
// viable; DLNA is not, for HLS-only sources). All blocking work runs in
// `spawn_blocking` like `api_request`: discovery scans for seconds and a
// connect can take up to ~20 s, and neither may run on the async runtime.

/// Scan the local network for Cast receivers (`cast_discover`).
/// `timeout_secs` is clamped to 1–30 s; an empty list is normal (no Cast
/// device on this network), not an error.
#[tauri::command]
async fn cast_discover(timeout_secs: u64) -> Result<Vec<CastDeviceInfo>, String> {
    let timeout = Duration::from_secs(timeout_secs.clamp(1, 30));
    tokio::task::spawn_blocking(move || anifam_core::cast::discover_cast_devices(timeout))
        .await
        .map_err(|e| format!("cast_discover task failed: {e}"))?
}

/// Cast the currently-playing stream to a discovered device
/// (`cast_play`). Connects on first use (launching the Default Media
/// Receiver) and reuses the session when already connected to the same
/// device; switching devices drops the old session (and its relay)
/// first. `position` is where local playback had reached, so the TV
/// resumes from there. Resolves with the device name once the TV has
/// accepted the load.
///
/// Round 22, item 1: the TV is handed a LAN relay URL (see
/// `anifam-core/src/relay.rs`) so header-gated CDNs see the stored
/// per-host headers — the player registers them in [`SharedHeaders`]
/// before casting. The relay starts here, is reused across episodes on
/// the same device, and stops in `cast_stop` / on device switch. If it
/// cannot start, the bare `url` is cast instead (the pre-relay
/// behaviour) and the reason is logged — casting must not regress
/// because the relay could not come up.
#[tauri::command]
async fn cast_play(
    state: State<'_, CastState>,
    headers: State<'_, SharedHeaders>,
    device: CastDeviceInfo,
    url: String,
    title: String,
    subtitle: String,
    position: f64,
) -> Result<String, String> {
    let cast = state.0.clone();
    let headers = Arc::clone(&headers.0);
    tokio::task::spawn_blocking(move || {
        let mut guard = cast
            .lock()
            .map_err(|_| "cast state is poisoned".to_string())?;
        let same_device = guard
            .session
            .as_ref()
            .is_some_and(|session| session.device().ip == device.ip);
        if !same_device {
            if let Some(relay) = guard.relay.take() {
                relay.stop();
            }
            guard.session = None;
            let session = CastSession::connect(device.clone())?;
            guard.session = Some(session);
        }
        if guard.relay.is_none() {
            match CastRelay::start(headers, &device.ip) {
                Ok(relay) => {
                    println!("[anifam-cast] LAN relay listening on {}", relay.base());
                    guard.relay = Some(relay);
                }
                Err(e) => {
                    eprintln!("[anifam-cast] LAN relay unavailable, casting the bare URL: {e}");
                }
            }
        }
        let load_url = match &guard.relay {
            Some(relay) => relay.url_for(&url),
            None => url.clone(),
        };
        let session = guard
            .session
            .as_ref()
            .ok_or_else(|| "cast session ended".to_string())?;
        session.load(&load_url, &title, &subtitle, position)?;
        Ok(device.name.clone())
    })
    .await
    .map_err(|e| format!("cast_play task failed: {e}"))?
}

/// Pause playback on the TV (`cast_pause`). Errors when not casting.
#[tauri::command]
async fn cast_pause(state: State<'_, CastState>) -> Result<(), String> {
    let cast = state.0.clone();
    tokio::task::spawn_blocking(move || {
        let guard = cast
            .lock()
            .map_err(|_| "cast state is poisoned".to_string())?;
        guard
            .session
            .as_ref()
            .ok_or_else(|| "not casting".to_string())?
            .pause()
    })
    .await
    .map_err(|e| format!("cast_pause task failed: {e}"))?
}

/// Resume playback on the TV (`cast_resume`). Errors when not casting.
#[tauri::command]
async fn cast_resume(state: State<'_, CastState>) -> Result<(), String> {
    let cast = state.0.clone();
    tokio::task::spawn_blocking(move || {
        let guard = cast
            .lock()
            .map_err(|_| "cast state is poisoned".to_string())?;
        guard
            .session
            .as_ref()
            .ok_or_else(|| "not casting".to_string())?
            .resume()
    })
    .await
    .map_err(|e| format!("cast_resume task failed: {e}"))?
}

/// Stop casting (`cast_stop`): stops playback on the TV, drops the
/// session (which stops the receiver app), and stops the LAN relay so
/// its listener leaves the network with the cast. Idempotent — stopping
/// when not casting is a no-op, so player teardown can call it
/// unconditionally.
#[tauri::command]
async fn cast_stop(state: State<'_, CastState>) -> Result<(), String> {
    let cast = state.0.clone();
    tokio::task::spawn_blocking(move || {
        let mut guard = cast
            .lock()
            .map_err(|_| "cast state is poisoned".to_string())?;
        if let Some(session) = guard.session.take() {
            let _ = session.stop();
        }
        if let Some(relay) = guard.relay.take() {
            relay.stop();
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("cast_stop task failed: {e}"))?
}

/// Whether a cast session is live, and to which device (`cast_status`).
/// Synchronous: the lock is only ever held briefly here.
#[derive(Serialize)]
struct CastStatus {
    active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    device: Option<String>,
}

#[tauri::command]
fn cast_status(state: State<'_, CastState>) -> CastStatus {
    match state.0.lock() {
        Ok(guard) => CastStatus {
            active: guard.session.is_some(),
            device: guard
                .session
                .as_ref()
                .map(|session| session.device().name.clone()),
        },
        Err(_) => CastStatus {
            active: false,
            device: None,
        },
    }
}

/* ------------------------------ downloads --------------------------------- */

#[derive(Serialize)]
struct DlListResult {
    port: u16,
    root: String,
    entries: Vec<serde_json::Value>,
    /// Live snapshot of in-flight downloads (round 30), so the
    /// Downloads page shows true downloading/waiting/paused states
    /// even when it was opened after the batch was queued.
    active: Vec<serde_json::Value>,
}

#[derive(Serialize)]
struct DlStartResult {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Serialize)]
struct DlOk {
    ok: bool,
}

/// List stored downloads (`downloads.js` `dl:list`): start the loopback
/// file server on first call, sweep orphan folders, then list. Since
/// round 30 the list includes incomplete downloads (downloading /
/// paused / error, with their saved progress) and a live `active`
/// snapshot; the sweep no longer deletes partial downloads. A failed
/// server start reports port `0`.
#[tauri::command]
fn dl_list(state: State<'_, DownloadsState>) -> DlListResult {
    let mut port_guard = state.port.lock().unwrap_or_else(|e| e.into_inner());
    if port_guard.is_none() {
        match start_server(state.root.clone()) {
            Ok(port) => *port_guard = Some(port),
            Err(e) => eprintln!("[anifam] downloads server failed to start: {e}"),
        }
    }
    let port = port_guard.unwrap_or(0);
    drop(port_guard);

    let mut swept = state.swept.lock().unwrap_or_else(|e| e.into_inner());
    if !*swept {
        sweep_orphans(&state.root);
        *swept = true;
    }
    drop(swept);

    let entries = list_local(&state.root);
    // Snapshot: every running id with its latest progress + metadata.
    // A running id with no progress yet is waiting for a gate slot (or
    // its playlist), which the renderer labels "Waiting".
    let running: Vec<String> = state
        .running
        .lock()
        .map(|g| g.iter().cloned().collect())
        .unwrap_or_default();
    let last = state
        .last_progress
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let metas = state.metas.lock().unwrap_or_else(|e| e.into_inner());
    let mut active: Vec<serde_json::Value> = running
        .iter()
        .map(|id| {
            let (state_name, done, total, bytes, done_bytes, speed_bps) =
                match last.get(id) {
                    Some(ev) => (
                        ev.state.clone(),
                        ev.done,
                        ev.total,
                        ev.bytes,
                        ev.done_bytes,
                        ev.speed_bps,
                    ),
                    None => ("queued".to_string(), 0, 0, 0, 0, 0),
                };
            serde_json::json!({
                "id": id,
                "state": state_name,
                "done": done,
                "total": total,
                "bytes": bytes,
                "done_bytes": done_bytes,
                "speed_bps": speed_bps,
                "meta": metas.get(id).cloned().unwrap_or(serde_json::Value::Null),
            })
        })
        .collect();
    // Stable order for the page: downloading first, then waiting, then
    // paused; within a state, by episode number when known.
    let rank = |v: &serde_json::Value| match v.get("state").and_then(|s| s.as_str()) {
        Some("downloading") => 0,
        Some("queued") => 1,
        _ => 2,
    };
    active.sort_by(|a, b| {
        rank(a).cmp(&rank(b)).then_with(|| {
            let ep = |v: &serde_json::Value| {
                v.get("meta")
                    .and_then(|m| m.get("epNumber"))
                    .and_then(|n| n.as_f64())
                    .unwrap_or(f64::MAX)
            };
            ep(a).partial_cmp(&ep(b)).unwrap_or(std::cmp::Ordering::Equal)
        })
    });

    DlListResult {
        port,
        root: state.root.to_string_lossy().into_owned(),
        entries,
        active,
    }
}

/// Spawn one grab thread (shared by `dl_start` and the stored-grant
/// resume in `dl_resume`). The thread first takes a permit from the
/// download gate (at most [`MAX_CONCURRENT_GRABS`] grabs at once, FIFO
/// queue). A grab that has to wait reports `dl:progress` with state
/// `"queued"` (or `"paused"` if it was paused while waiting) and stays
/// in the running set, so pause/resume/remove all work while queued;
/// cancelling while queued aborts before the grab ever starts.
///
/// Round 30: on error the folder and its saved segments stay put (the
/// engine parked the entry in the error state) — only an explicit
/// cancel deletes anything.
fn spawn_download(
    app: AppHandle,
    state: &DownloadsState,
    id: String,
    grant: serde_json::Value,
    meta: serde_json::Value,
) -> bool {
    {
        let mut running = state.running.lock().unwrap_or_else(|e| e.into_inner());
        if running.contains(&id) {
            return false;
        }
        running.insert(id.clone());
    }
    if let Ok(mut cancelled) = state.cancelled.lock() {
        cancelled.remove(&id);
    }
    if let Ok(mut metas) = state.metas.lock() {
        metas.insert(id.clone(), meta.clone());
    }
    // Persist before queueing: a waiting download must survive an app
    // restart too, not just one that already started (round 30). The
    // saved counts seed the queued progress so a resumed episode's
    // waiting card shows what is already on disk.
    let (saved_done, saved_total, saved_bytes) =
        persist_queued(&state.root, &id, &grant, &meta);
    if let Ok(mut last) = state.last_progress.lock() {
        last.insert(
            id.clone(),
            ProgressEvent {
                id: id.clone(),
                done: saved_done,
                total: saved_total,
                bytes: saved_bytes,
                done_bytes: saved_bytes,
                speed_bps: 0,
                state: "queued".to_string(),
            },
        );
    }
    let root = state.root.clone();
    let cancelled = Arc::clone(&state.cancelled);
    let paused = Arc::clone(&state.paused);
    let gate = Arc::clone(&state.gate);
    std::thread::spawn(move || {
        // One progress sink for the queued event and the grab itself, so
        // `last_progress` (pause/resume restatements, dl_list snapshot)
        // sees both.
        let emit_progress = |event: ProgressEvent| {
            if let Some(dl) = app.try_state::<DownloadsState>() {
                if let Ok(mut last) = dl.last_progress.lock() {
                    last.insert(event.id.clone(), event.clone());
                }
            }
            let _ = app.emit("dl:progress", event);
        };
        let result = match gate.acquire(&id, &cancelled, || {
            // Preserve any saved progress in the queued restatement (a
            // resumed download waiting for a slot still shows how much
            // is already on disk).
            let prev = app
                .try_state::<DownloadsState>()
                .and_then(|dl| {
                    dl.last_progress
                        .lock()
                        .ok()
                        .and_then(|last| last.get(&id).cloned())
                })
                .unwrap_or(ProgressEvent {
                    id: id.clone(),
                    state: "queued".to_string(),
                    done: 0,
                    total: 0,
                    bytes: 0,
                    done_bytes: 0,
                    speed_bps: 0,
                });
            emit_progress(ProgressEvent {
                // A pause that landed before the queue did must not be
                // overwritten back to "queued" (same care as run_grab's
                // first progress event).
                state: if paused.is_paused(&id) {
                    "paused".to_string()
                } else {
                    "queued".to_string()
                },
                speed_bps: 0,
                ..prev
            });
        }) {
            // The permit is held for exactly the grab and released on
            // drop — done, error, and cancel alike — waking the queue.
            Some(_permit) => run_grab_as(
                &root,
                Some(&id),
                &grant,
                &meta,
                &cancelled,
                &paused,
                &emit_progress,
            ),
            // Cancelled while queued: never ran.
            None => Err("cancelled".to_string()),
        };
        if let Some(dl) = app.try_state::<DownloadsState>() {
            if let Ok(mut running) = dl.running.lock() {
                running.remove(&id);
            }
            if let Ok(mut last) = dl.last_progress.lock() {
                last.remove(&id);
            }
            if let Ok(mut metas) = dl.metas.lock() {
                metas.remove(&id);
            }
        }
        match result {
            Ok(entry) => {
                let _ = app.emit(
                    "dl:done",
                    serde_json::json!({ "id": id, "entry": entry }),
                );
            }
            Err(err) => {
                if err == "cancelled" {
                    let _ = remove_local(&root, &id);
                }
                // Any other error: the entry stays listed in the error
                // state with its saved segments (round 30).
                let _ = app.emit(
                    "dl:error",
                    serde_json::json!({ "id": id, "error": err }),
                );
            }
        }
    });
    true
}

/// Start a download (`downloads.js` `dl:start`). Returns `{ ok: true, id }`
/// immediately while the grab continues on a background thread; progress
/// and completion arrive as `dl:progress` / `dl:done` / `dl:error` events,
/// mirroring the Electron handler.
///
/// Round 30: `resume_id` resumes an existing incomplete download with
/// this (fresh) grant — same folder, saved segments skipped.
#[tauri::command]
fn dl_start(
    app: AppHandle,
    state: State<'_, DownloadsState>,
    grant: serde_json::Value,
    meta: serde_json::Value,
    resume_id: Option<String>,
) -> DlStartResult {
    if !js_truthy(grant.get("url")) || !js_truthy(grant.get("download_id")) {
        return DlStartResult {
            ok: false,
            id: None,
            error: Some("bad_grant".to_string()),
        };
    }
    let id = resume_id.unwrap_or_else(|| match grant.get("download_id") {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Number(n)) => n.to_string(),
        Some(serde_json::Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    });
    if spawn_download(app, &state, id.clone(), grant, meta) {
        DlStartResult {
            ok: true,
            id: Some(id),
            error: None,
        }
    } else {
        DlStartResult {
            ok: false,
            id: None,
            error: Some("already_running".to_string()),
        }
    }
}

/// Pause a download (round 15, item 7; persisted in round 30). A
/// running grab's workers finish the segment they are on, then wait,
/// and the renderer is told at once with a `dl:progress` event whose
/// state is `"paused"`. A download that is not running (parked after
/// an error or an app restart) just has its persisted state set, so it
/// stays paused across restarts. Already-written segments stay on
/// disk either way.
#[tauri::command]
fn dl_pause(app: AppHandle, state: State<'_, DownloadsState>, id: String) -> DlOk {
    let running = state
        .running
        .lock()
        .map(|g| g.contains(&id))
        .unwrap_or(false);
    if !running {
        return DlOk {
            ok: set_download_state(&state.root, &id, "paused"),
        };
    }
    state.paused.pause(&id);
    set_download_state(&state.root, &id, "paused");
    if let Ok(last) = state.last_progress.lock() {
        if let Some(event) = last.get(&id) {
            let mut event = event.clone();
            event.state = "paused".to_string();
            event.speed_bps = 0;
            let _ = app.emit("dl:progress", event);
        }
    }
    DlOk { ok: true }
}

/// Resume a download (round 15, item 7; restart-safe in round 30).
/// A paused running grab picks up the same cursor. A download that is
/// not running — parked in the error state, paused, or interrupted by
/// an app restart — is restarted from its stored grant, skipping every
/// segment already on disk. (The renderer prefers a fresh grant when
/// it can get one; this is the fallback that needs no network round
/// trip to the API.)
#[tauri::command]
fn dl_resume(app: AppHandle, state: State<'_, DownloadsState>, id: String) -> DlOk {
    let running = state
        .running
        .lock()
        .map(|g| g.contains(&id))
        .unwrap_or(false);
    if running {
        if !state.paused.is_paused(&id) {
            return DlOk { ok: false };
        }
        state.paused.resume(&id);
        set_download_state(&state.root, &id, "downloading");
        if let Ok(last) = state.last_progress.lock() {
            if let Some(event) = last.get(&id) {
                let mut event = event.clone();
                event.state = "downloading".to_string();
                let _ = app.emit("dl:progress", event);
            }
        }
        return DlOk { ok: true };
    }
    match load_resume(&state.root, &id) {
        Some((grant, meta)) => {
            state.paused.resume(&id);
            DlOk {
                ok: spawn_download(app, &state, id, grant, meta),
            }
        }
        None => DlOk { ok: false },
    }
}

/// Cancel an in-flight download and/or delete a stored one
/// (`downloads.js` `dl:remove`). This is the ONLY path that deletes
/// partial files — errors and restarts keep them (round 30).
#[tauri::command]
fn dl_remove(state: State<'_, DownloadsState>, id: String) -> DlOk {
    if let Ok(mut cancelled) = state.cancelled.lock() {
        cancelled.insert(id.clone());
    }
    // Unpause so a worker blocked in wait_while_paused wakes and sees
    // the cancel instead of sleeping through it (round 15, item 7).
    state.paused.resume(&id);
    // Wake the download gate so a grab cancelled while queued aborts
    // now instead of at its next timed wait (round 22, item 6-engine).
    state.gate.wake();
    if let Ok(mut running) = state.running.lock() {
        running.remove(&id);
    }
    if let Ok(mut last) = state.last_progress.lock() {
        last.remove(&id);
    }
    if let Ok(mut metas) = state.metas.lock() {
        metas.remove(&id);
    }
    DlOk {
        ok: remove_local(&state.root, &id).is_ok(),
    }
}

/// Reveal the downloads folder (or one download's folder) in the OS file
/// manager (`downloads.js` `dl:reveal`). The resolved target must stay
/// inside the downloads root. Opens via the opener plugin, falling back
/// to the platform shell (`explorer` / `xdg-open`).
#[tauri::command]
fn dl_reveal(app: AppHandle, state: State<'_, DownloadsState>, id: Option<String>) -> DlOk {
    let root = &state.root;
    let _ = std::fs::create_dir_all(root);
    let target = match &id {
        Some(id) => root.join(id),
        None => root.clone(),
    };
    let base = resolve_lexical(root);
    let resolved = resolve_lexical(&target);
    let base_prefix = format!("{}{}", base.display(), std::path::MAIN_SEPARATOR);
    if resolved != base && !resolved.to_string_lossy().starts_with(&base_prefix) {
        return DlOk { ok: false };
    }
    let target_str = resolved.to_string_lossy().into_owned();
    let opened = app
        .opener()
        .open_path(target_str.clone(), None::<&str>)
        .is_ok()
        || open_with_shell(&target_str);
    DlOk { ok: opened }
}

/// Last-resort opener for `dl_reveal` when the opener plugin fails.
fn open_with_shell(target: &str) -> bool {
    #[cfg(windows)]
    {
        std::process::Command::new("explorer")
            .arg(target)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .is_ok()
    }
    #[cfg(not(windows))]
    {
        std::process::Command::new("xdg-open")
            .arg(target)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .is_ok()
    }
}

/* --------------------- picture-in-picture window -------------------------- */

/// Feature 8: the always-on-top PiP window (label `pip`, pip.html).
///
/// Native video PiP (`requestPictureInPicture`) cannot carry AniFam's own
/// chrome — no CC / Cast / settings at the top, no Up next list — so PiP
/// is a second Tauri window instead: frameless, resizable, draggable by
/// its top bar, `always_on_top` so it floats over other apps. A live HLS
/// stream cannot move between webviews, so playback hands off by state
/// (episode, time, track, server, quality, subtitle — shaped by
/// player.js, relayed here untouched as JSON): the PiP window restarts
/// the stream at that time, the main player suspends, and closing or
/// expanding PiP returns the then-current state for the main player to
/// resume from. `handoff` is the state PiP was opened with (kept so a
/// PiP reload can re-read it); `last` is the freshest state PiP reported,
/// which is what an unexpected PiP death (crash, OS kill) resumes from;
/// `clean_close` marks closes that already returned their state, so the
/// Destroyed handler does not resume playback a second time.
#[derive(Default)]
struct PipState {
    handoff: Mutex<Option<serde_json::Value>>,
    last: Mutex<Option<serde_json::Value>>,
    clean_close: AtomicBool,
    /// Prewarmed PiP window exists hidden; visible is the truth.
    visible: AtomicBool,
}

const PIP_LABEL: &str = "pip";
const PIP_WIDTH: f64 = 480.0;
const PIP_HEIGHT: f64 = 270.0;
/// Extra height the Up next / settings / cast panel adds under the video.
const PIP_PANEL_HEIGHT: f64 = 248.0;
/// A handoff/report is one episode's state — anything near this size is
/// not that, and relaying it would only waste the IPC channel.
const PIP_PAYLOAD_MAX: usize = 256 * 1024;

fn pip_payload_ok(payload: &serde_json::Value) -> bool {
    payload.is_object() && payload.to_string().len() <= PIP_PAYLOAD_MAX
}

/// Open (or re-focus and re-hand-off) the PiP window with `payload` as
/// the playback state to resume from. Created from Rust, not JS, so the
/// renderer needs no window-creation permission; the window itself only
/// needs drag/resize/listen (capabilities/default.json).
///
/// MUST stay `async`: Tauri runs synchronous commands on the main
/// thread, and creating a WebView2 window there deadlocks on Windows
/// (wry#583 — the builder waits on the very message loop the blocked
/// command is sitting in). Shipped sync in v2.3.47–v2.3.52, the PiP
/// window came up as a blank "(Not Responding)" ghost with no video,
/// and every later main-thread command (minimise / maximise / close)
/// queued behind the deadlock, so the whole app looked unclosable.
/// An async command runs off the main thread; the builder then posts
/// window creation to the free message loop and completes.
#[tauri::command]
async fn pip_open(
    app: AppHandle,
    state: State<'_, PipState>,
    payload: serde_json::Value,
) -> Result<(), String> {
    if !pip_payload_ok(&payload) {
        return Err("invalid PiP state".to_string());
    }
    *state.handoff.lock().unwrap() = Some(payload.clone());
    *state.last.lock().unwrap() = Some(payload.clone());
    state.clean_close.store(false, Ordering::SeqCst);

    if let Some(win) = app.get_webview_window(PIP_LABEL) {
        // Already floating: hand it the new episode and bring it forward
        // instead of stacking a second PiP window.
        let _ = app.emit("pip:handoff", payload);
        state.visible.store(true, Ordering::SeqCst);
        let _ = win.show();
        let _ = win.set_focus();
        return Ok(());
    }

    let mut builder = tauri::WebviewWindowBuilder::new(
        &app,
        PIP_LABEL,
        tauri::WebviewUrl::App("pip.html".into()),
    )
    .title("AniFam — Picture in picture")
    .inner_size(PIP_WIDTH, PIP_HEIGHT)
    .min_inner_size(320.0, 180.0)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(true)
    // No maximise/minimise: double-clicking the drag bar (or dragging
    // to the top edge) would maximise PiP over the whole screen, and
    // a minimised skip-taskbar window has no taskbar/Alt-Tab entry to
    // bring it back from. Move + resize stay; expand/close return it.
    .maximizable(false)
    .minimizable(false)
    .focused(false)
    .transparent(true)
    // Same UA as the main window (tauri.conf.json): the builder-created
    // window does not inherit the config window's userAgent.
    .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
    .background_color(tauri::window::Color(12, 10, 14, 255));

    // Land bottom-right over the main window, where the in-app mini card
    // sits, so the pop-out reads as the same player leaving the page.
    if let Some(main) = app.get_webview_window("main") {
        if let (Ok(pos), Ok(size), Ok(scale)) = (
            main.outer_position(),
            main.inner_size(),
            main.scale_factor(),
        ) {
            if scale > 0.0 {
                let x = pos.x as f64 / scale + size.width as f64 / scale - PIP_WIDTH - 24.0;
                let y = pos.y as f64 / scale + size.height as f64 / scale - PIP_HEIGHT - 24.0;
                builder = builder.position(x.max(8.0), y.max(8.0));
            }
        }
    }

    builder.build().map_err(|e| e.to_string())?;
    state.visible.store(true, Ordering::SeqCst);
    Ok(())
}

/// Prewarm hidden PiP window (YouTube port): first click reuses it.
#[tauri::command]
async fn pip_prewarm(app: AppHandle, state: State<'_, PipState>) -> Result<(), String> {
    if app.get_webview_window(PIP_LABEL).is_some() { return Ok(()); }
    state.clean_close.store(true, Ordering::SeqCst);
    tauri::WebviewWindowBuilder::new(&app, PIP_LABEL, tauri::WebviewUrl::App("pip.html".into()))
        .title("AniFam — Picture in picture")
        .inner_size(PIP_WIDTH, PIP_HEIGHT)
        .min_inner_size(320.0, 180.0)
        .decorations(false).always_on_top(true).skip_taskbar(true).resizable(true)
        .maximizable(false).minimizable(false).focused(false).visible(false)
        .transparent(true)
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
        .build().map_err(|e| e.to_string())?;
    Ok(())
}

/// The state PiP was opened with. Read, not taken: a PiP reload (or a
/// second read after a failed first load) must find the same handoff.
#[tauri::command]
fn pip_get_handoff(state: State<'_, PipState>) -> Option<serde_json::Value> {
    state.handoff.lock().unwrap().clone()
}

/// PiP's heartbeat: freshest playback state, relayed to the main player
/// (which suspends itself on the first report and keeps the state as
/// its resume point if the PiP window dies without returning).
#[tauri::command]
fn pip_report(app: AppHandle, state: State<'_, PipState>, payload: serde_json::Value) {
    if !pip_payload_ok(&payload) {
        return;
    }
    *state.last.lock().unwrap() = Some(payload.clone());
    let _ = app.emit("pip:state", payload);
}

/// PiP closing on purpose (expand / close buttons, Esc): return the
/// current state to the main player, close the window, and optionally
/// bring the main window forward (expand does; plain close leaves the
/// user's focus where it is and playback resumes in the main player).
#[tauri::command]
fn pip_return(
    app: AppHandle,
    state: State<'_, PipState>,
    payload: serde_json::Value,
    focus: bool,
) {
    if pip_payload_ok(&payload) {
        *state.last.lock().unwrap() = Some(payload.clone());
    }
    state.clean_close.store(true, Ordering::SeqCst);
    let last = state.last.lock().unwrap().clone();
    let _ = app.emit(
        "pip:return",
        serde_json::json!({ "state": last, "focus": focus }),
    );
    state.visible.store(false, Ordering::SeqCst);
    if let Some(win) = app.get_webview_window(PIP_LABEL) {
        let _ = win.hide();
    }
    if focus {
        show_main_window(&app);
    }
}

/// The main player asks PiP to return (watch-page placeholder button,
/// mini restore, I key). PiP answers with `pip_return` carrying its
/// live state; if the window is already gone, the last reported state
/// is returned directly so the main player never waits on a dead window.
#[tauri::command]
fn pip_request_return(app: AppHandle, state: State<'_, PipState>) {
    if state.visible.load(Ordering::SeqCst) && app.get_webview_window(PIP_LABEL).is_some() {
        let _ = app.emit("pip:return-request", true);
    } else {
        state.clean_close.store(true, Ordering::SeqCst);
        let last = state.last.lock().unwrap().clone();
        let _ = app.emit(
            "pip:return",
            serde_json::json!({ "state": last, "focus": true }),
        );
        show_main_window(&app);
    }
}

/// Close PiP without an explicit return payload. Called from the main
/// window (player closing, a new main episode taking over) it is
/// silent. Called from the PiP window itself it still hands the last
/// reported state back as `pip:closed`, so the main player resumes
/// instead of sitting on its placeholder forever.
#[tauri::command]
fn pip_close(window: Window, app: AppHandle, state: State<'_, PipState>) {
    state.clean_close.store(true, Ordering::SeqCst);
    if window.label() == PIP_LABEL {
        let last = state.last.lock().unwrap().clone();
        let _ = app.emit("pip:closed", serde_json::json!({ "state": last }));
    }
    state.visible.store(false, Ordering::SeqCst);
    if let Some(win) = app.get_webview_window(PIP_LABEL) {
        let _ = win.hide();
    }
}

/// Grow/shrink the PiP window for its panel (Up next / settings / cast)
/// under the video, keeping the user's chosen width. The video keeps
/// its height; the panel is the added strip.
#[tauri::command]
fn pip_panel(app: AppHandle, open: bool) {
    let Some(win) = app.get_webview_window(PIP_LABEL) else {
        return;
    };
    let (Ok(size), Ok(scale)) = (win.inner_size(), win.scale_factor()) else {
        return;
    };
    if scale <= 0.0 {
        return;
    }
    let width = size.width as f64 / scale;
    let height = size.height as f64 / scale;
    let next = if open {
        height + PIP_PANEL_HEIGHT
    } else {
        (height - PIP_PANEL_HEIGHT).max(180.0)
    };
    let _ = win.set_size(tauri::LogicalSize::new(width, next));
    // Growing downward from a PiP parked at the bottom edge would push
    // the panel off-screen (under the taskbar / past the monitor), so
    // slide the window up just enough to keep the panel in the work
    // area of the monitor it is on. Best-effort: any failure leaves
    // the window where the user put it.
    if open {
        if let (Ok(Some(monitor)), Ok(pos)) = (win.current_monitor(), win.outer_position()) {
            let area = monitor.work_area();
            let area_bottom = (area.position.y as f64 + area.size.height as f64) / scale;
            let x = pos.x as f64 / scale;
            let y = pos.y as f64 / scale;
            if y + next > area_bottom {
                let _ = win.set_position(tauri::LogicalPosition::new(
                    x,
                    (area_bottom - next).max(area.position.y as f64 / scale),
                ));
            }
        }
    }
}

/* --------------------------- window / theme -------------------------------- */

/// Custom frameless title-bar controls (`main.js` `window-minimize` etc.).
#[tauri::command]
fn window_minimize(window: Window) {
    let _ = window.minimize();
}

#[tauri::command]
fn window_maximize(window: Window) -> bool {
    // Round 40: in F11 window fullscreen the title bars stay visible, so
    // the maximise buttons stay clickable — but maximising under
    // fullscreen would fight the saved placement F11 restores from.
    // Maximise is a no-op until F11 leaves fullscreen (browser behaviour).
    if window.is_fullscreen().unwrap_or(false) {
        return window.is_maximized().unwrap_or(false);
    }
    let maximized = window.is_maximized().unwrap_or(false);
    if maximized {
        let _ = window.unmaximize();
    } else {
        let _ = window.maximize();
    }
    window.is_maximized().unwrap_or(false)
}

#[tauri::command]
fn window_close(window: Window) {
    let _ = window.close();
}

#[tauri::command]
fn window_is_maximized(window: Window) -> bool {
    window.is_maximized().unwrap_or(false)
}

/// F11 window fullscreen (round 40): the WHOLE window goes fullscreen,
/// title bar, sidebar and all — unlike the player's F key, which is HTML
/// element fullscreen on the player root only and never touches the OS
/// window (wry's WebView2 backend has no ContainsFullScreenElementChanged
/// hook), so the two layers stack without fighting: F11 over player
/// fullscreen fills the screen, F11 again restores the window with the
/// player still element-fullscreen inside it, and Esc/F still leave the
/// player layer exactly as before.
///
/// Restore is exact by construction: tao's Windows `set_fullscreen` saves
/// the WINDOWPLACEMENT (normal rect + show state) before entering and
/// reapplies it with SetWindowPlacement on exit, so a windowed window
/// returns to its previous size/position and a maximised window returns
/// maximised. No size/position bookkeeping belongs here — reapplying our
/// own rect would only race tao's async placement restore. Returns the
/// new state, like `window_maximize`; tao flips its fullscreen flag
/// synchronously, so the readback is the state just requested even though
/// the window move itself is posted to the window thread.
#[tauri::command]
fn window_toggle_fullscreen(window: Window) -> bool {
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    let _ = window.set_fullscreen(!fullscreen);
    window.is_fullscreen().unwrap_or(!fullscreen)
}

/// Keep the window background the same shade as the page it holds
/// (`main.js` `theme-set`): light `#f5f5f7`, anything else `#0e0e12`.
/// `Window::set_background_color` exists on Tauri 2.13 (window + webview).
#[tauri::command]
fn set_theme(window: Window, theme: String) {
    let (r, g, b) = if theme == "light" {
        (245u8, 245u8, 247u8)
    } else {
        (14u8, 14u8, 18u8)
    };
    let _ = window.set_background_color(Some(tauri::window::Color(r, g, b, 255)));
}

/* --------------------------- app version / updates ------------------------ */

/// The app's own version — the Cargo package version the binary was built
/// from. The sidebar badge and Settings read this, never a hardcoded
/// string, so the number always matches the build (round 10).
#[tauri::command]
fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/* ------------------------- diagnostics export --------------------------- */

/// Native facts for the exported diagnostics log (Settings → About →
/// Export logs): the build version and the OS/arch this binary runs
/// on. The WebView half (user agent, client hints) is read in the
/// renderer, where it lives.
#[derive(Serialize)]
struct DiagnosticsInfo {
    app_version: String,
    os: String,
    arch: String,
    family: String,
}

#[tauri::command]
fn diagnostics_info() -> DiagnosticsInfo {
    DiagnosticsInfo {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        family: std::env::consts::FAMILY.to_string(),
    }
}

/// Save the renderer's diagnostics log into the user's Downloads
/// folder and return the path, so the file is somewhere the user can
/// find and send. The renderer builds (and sanitises) the content;
/// this side only keeps the write inside Downloads: a bare
/// `anifam-log-*.log` filename, a size cap, and never overwriting an
/// earlier export.
#[tauri::command]
fn save_log_file(app: AppHandle, filename: String, content: String) -> Result<String, String> {
    const MAX_LOG_BYTES: usize = 2 * 1024 * 1024;
    if content.len() > MAX_LOG_BYTES {
        return Err("log file too large".to_string());
    }
    let name = Path::new(&filename)
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "bad log filename".to_string())?;
    if !name.starts_with("anifam-log-") || !name.ends_with(".log") {
        return Err("bad log filename".to_string());
    }
    let dir = app
        .path()
        .download_dir()
        .map_err(|e| format!("no downloads folder: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create downloads folder: {e}"))?;
    let stem = name.trim_end_matches(".log");
    let mut dest = dir.join(name);
    for n in 2..100 {
        if !dest.exists() {
            break;
        }
        dest = dir.join(format!("{stem}-{n}.log"));
    }
    if dest.exists() {
        return Err("could not pick a free log filename".to_string());
    }
    std::fs::write(&dest, content).map_err(|e| format!("could not save log file: {e}"))?;
    Ok(dest.to_string_lossy().into_owned())
}

/// What the update check resolves to (round 10). `latest` / `download_url`
/// are only set when an update is actually available; `error` is set
/// instead when the check could not run. Round 50: `error_kind`
/// (offline / rate_limited / server / not_found / bad_payload / http)
/// and `retry_after_secs` ride along so the renderer can tell the user
/// what really happened instead of always asking "are you online?";
/// `notes` / `download_size` / `download_digest` carry the release's
/// What's new and the installer's expected size + SHA-256.
#[derive(Serialize)]
struct UpdateCheckResult {
    current: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    latest: Option<String>,
    update_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    download_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    release_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    notes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    download_size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    download_digest: Option<String>,
    os: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    retry_after_secs: Option<u64>,
}

/// Check GitHub for the latest release and compare it with this build
/// (round 10). No auth, no secrets. A failure returns `error` +
/// `error_kind` instead of rejecting, so the renderer can fail silently
/// on the automatic check and show the real cause on the manual one.
///
/// Round 14: async + `spawn_blocking` (see `api_request`).
/// Round 50: the check itself is redirect-first with a retry and an
/// API fallback (see `anifam_core::update`); the old one-shot API call
/// failed intermittently on any transient network/GitHub hiccup and
/// the renderer blamed the user's connection for all of them.
#[tauri::command]
async fn check_update() -> UpdateCheckResult {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let os = std::env::consts::OS.to_string();
    let current_for_check = current.clone();
    let checked = tokio::task::spawn_blocking(move || {
        anifam_core::update::check_latest(&current_for_check)
    })
    .await;
    let checked = match checked {
        Ok(r) => r,
        Err(e) => Err(anifam_core::update::UpdateCheckError {
            kind: "http",
            message: format!("The update check failed ({e}). Please try again later."),
            retry_after_secs: None,
        }),
    };
    match checked {
        Ok(info) => {
            let update_available = anifam_core::update::is_newer(&current, &info.tag);
            UpdateCheckResult {
                current,
                latest: Some(info.version.clone()),
                update_available,
                download_url: if update_available {
                    info.download_url
                } else {
                    None
                },
                release_url: Some(info.html_url),
                notes: if update_available { info.notes } else { None },
                download_size: if update_available {
                    info.asset_size
                } else {
                    None
                },
                download_digest: if update_available {
                    info.asset_digest
                } else {
                    None
                },
                os,
                error: None,
                error_kind: None,
                retry_after_secs: None,
            }
        }
        Err(e) => UpdateCheckResult {
            current,
            latest: None,
            update_available: false,
            download_url: None,
            release_url: None,
            notes: None,
            download_size: None,
            download_digest: None,
            os,
            error: Some(e.message),
            error_kind: Some(e.kind.to_string()),
            retry_after_secs: e.retry_after_secs,
        },
    }
}

/// Download the Windows installer for an update into the app-data
/// `updates` folder (never the user's Downloads — old installers used
/// to pile up there; the startup cleanup removes the ones already
/// there), with `update:progress` events (`{ downloaded, total, path }`),
/// then launch it and close the app so the installer can replace the
/// running files (round 10). The URL must be a release asset for this
/// repo, and the filename is kept inside the update folder. If the
/// app-data folder cannot be resolved, the OS temp folder stands in.
///
/// Round 27: async, like `check_update`. This used to be a sync command
/// driving a blocking download, so it ran on the main thread and the
/// window froze ("Not Responding") for the whole transfer — up to the
/// old 300 s total timeout when the network died mid-download. Now the
/// transfer runs on the async runtime with connect/read timeouts and a
/// cancel flag (`cancel_update_download`); the window stays responsive,
/// a dead network fails within the read timeout, and a partial file is
/// never launched (see `anifam_core::update::download_asset`).
#[tauri::command]
async fn download_update(
    app: AppHandle,
    state: State<'_, UpdateDownloadState>,
    url: String,
    filename: String,
    expected_size: Option<u64>,
    expected_digest: Option<String>,
) -> Result<String, String> {
    if !cfg!(windows) {
        return Err("updates install from the Windows setup.exe".to_string());
    }
    if !url.starts_with("https://github.com/VertexShihab/AniFam-Desktop/releases/download/") {
        return Err("unexpected download url".to_string());
    }
    if state.busy.swap(true, Ordering::SeqCst) {
        return Err("an update download is already in progress".to_string());
    }
    let _busy = UpdateBusyReset(state.busy.clone());
    state.cancel.store(false, Ordering::SeqCst);
    let dir = app
        .path()
        .app_data_dir()
        .map(|d| anifam_core::update::update_dir(&d))
        .unwrap_or_else(|_| std::env::temp_dir().join("anifam").join("updates"));
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create update folder: {e}"))?;
    // Sweep installers at/below the running version out of the update
    // folder first; the target is newer, so its file/`.part` (a
    // resumable retry) is never touched.
    let _ = anifam_core::update::cleanup_old_installers(&dir, env!("CARGO_PKG_VERSION"));
    let file = Path::new(&filename)
        .file_name()
        .ok_or_else(|| "bad installer filename".to_string())?;
    if !file.to_string_lossy().ends_with("-setup.exe") {
        return Err("bad installer filename".to_string());
    }
    // Round 50: only a well-formed SHA-256 from the check is trusted
    // as the expected digest; anything else is ignored, not fatal.
    let expected = anifam_core::update::ExpectedAsset {
        size: expected_size.filter(|s| *s > 0),
        sha256: expected_digest
            .map(|d| d.trim().to_ascii_lowercase())
            .filter(|d| d.len() == 64 && d.bytes().all(|b| b.is_ascii_hexdigit())),
    };
    let dest = dir.join(file);
    let dest_str = dest.to_string_lossy().into_owned();
    let dest_emit = dest_str.clone();
    let app_emit = app.clone();
    anifam_core::update::download_asset(&url, &dest, &state.cancel, &expected, |done, total| {
        let _ = app_emit.emit(
            "update:progress",
            serde_json::json!({ "downloaded": done, "total": total, "path": dest_emit }),
        );
    })
    .await
    .map_err(|e| e.to_string())?;
    // Launch the installer detached, then close the app — the NSIS
    // installer runs per-user, so no elevation prompt is expected.
    std::process::Command::new(&dest)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("could not launch installer: {e}"))?;
    tokio::time::sleep(Duration::from_millis(500)).await;
    app.exit(0);
    Ok(dest_str)
}

/// Cancel an in-flight update download (round 27): the download loop
/// polls this flag and stops promptly, removing its partial file. A
/// no-op when nothing is downloading.
#[tauri::command]
fn cancel_update_download(state: State<'_, UpdateDownloadState>) {
    state.cancel.store(true, Ordering::SeqCst);
}

/* ---------------------------- social login -------------------------------- */

/// Hands the provider's authorize URL to the default browser and resolves
/// with the code from the redirect back to the app, or `{ error }`
/// (`main.js` `social-login`). Non-`https://` URLs are rejected with
/// `{ error: "disabled" }`; a login already pending is settled
/// `{ error: "cancelled" }` first; no callback within 5 minutes resolves
/// `{ error: "expired" }`. Async commands must return a `Result`, so the
/// outcome is wrapped in `Ok` (this command never rejects).
#[tauri::command]
async fn social_login(
    app: AppHandle,
    pending: State<'_, PendingAuth>,
    url: String,
) -> Result<AuthOutcome, String> {
    if !url.to_lowercase().starts_with("https://") {
        return Ok(AuthOutcome {
            code: None,
            error: Some("disabled".to_string()),
        });
    }
    settle_auth(&app, cancelled_outcome());
    if app.opener().open_url(url, None::<&str>).is_err() {
        return Ok(AuthOutcome {
            code: None,
            error: Some("no_browser".to_string()),
        });
    }
    let (tx, rx) = oneshot::channel();
    if let Ok(mut guard) = pending.0.lock() {
        *guard = Some(tx);
    }
    Ok(match tokio::time::timeout(AUTH_TIMEOUT, rx).await {
        Ok(Ok(outcome)) => outcome,
        Ok(Err(_)) => cancelled_outcome(),
        Err(_) => {
            // Timeout: drop the sender so a late callback finds nothing
            // pending instead of settling a login that already expired.
            if let Ok(mut guard) = pending.0.lock() {
                guard.take();
            }
            AuthOutcome {
                code: None,
                error: Some("expired".to_string()),
            }
        }
    })
}

/// Cancel the pending social login, if any (`main.js` `social-cancel`).
#[tauri::command]
fn social_cancel(app: AppHandle) {
    settle_auth(&app, cancelled_outcome());
}

/// Open a URL in the OS browser (the `setWindowOpenHandler` replacement
/// the bridge calls for external links).
#[tauri::command]
fn open_external(app: AppHandle, url: String) {
    let _ = app.opener().open_url(url, None::<&str>);
}

fn main() {
    // Start the in-app media proxy (loopback only) before opening the
    // window, so the renderer can play header-gated streams through it.
    let headers = Arc::new(MediaHeaders::new());
    let proxy_base_url = match anifam_core::proxy::start_proxy(Arc::clone(&headers)) {
        Ok(base) => {
            println!("[anifam-proxy] listening on {base}");
            base
        }
        Err(e) => {
            eprintln!("[anifam-proxy] failed to start: {e}");
            String::new()
        }
    };

    tauri::Builder::default()
        // Single-instance FIRST: the docs require it to be registered
        // before the other plugins. On a second launch, parse the argv
        // for an auth callback; on a hit, focus the window and settle
        // the pending login. Anything else is ignored, like Electron.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(raw) = callback_in_argv(&argv) {
                if let Some(result) = callback_from(&raw) {
                    focus_main_window(app);
                    settle_auth(app, result.into());
                }
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_deep_link::init())
        .manage(ProxyBase(proxy_base_url))
        .manage(SharedHeaders(headers))
        .manage(CastState::default())
        .manage(PendingAuth(Mutex::new(None)))
        .manage(UpdateDownloadState::default())
        .manage(TrayState::default())
        .manage(PipState::default())
        .setup(|app| {
            // Downloads root: on Windows an existing
            // `%APPDATA%\AniFam\downloads` wins, so Electron downloads
            // carry over (see `anifam_core::downloads_root`).
            let app_data = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("anifam"));
            app.manage(DownloadsState {
                root: downloads_root(&app_data),
                port: Mutex::new(None),
                swept: Mutex::new(false),
                running: Mutex::new(HashSet::new()),
                cancelled: Arc::new(Mutex::new(HashSet::new())),
                paused: Arc::new(PauseControl::new()),
                gate: Arc::new(DownloadGate::new(MAX_CONCURRENT_GRABS)),
                last_progress: Mutex::new(HashMap::new()),
                metas: Mutex::new(HashMap::new()),
            });

            // Old update installers: the update download used to land
            // in the user's Downloads and stay there forever. Sweep
            // installers at/below the running version out of Downloads
            // and the app-data update folder on a background thread —
            // exact AniFam installer names only (see
            // `anifam_core::update::cleanup_old_installers`), a newer
            // hand-downloaded installer is kept, and launch never
            // waits on it.
            {
                let mut dirs = vec![anifam_core::update::update_dir(&app_data)];
                if let Ok(downloads) = app.path().download_dir() {
                    dirs.push(downloads);
                }
                std::thread::spawn(move || {
                    for dir in &dirs {
                        let out = anifam_core::update::cleanup_old_installers(
                            dir,
                            env!("CARGO_PKG_VERSION"),
                        );
                        if !out.removed.is_empty() || !out.failed.is_empty() {
                            eprintln!(
                                "[anifam] installer cleanup in {}: removed {}, failed {}",
                                dir.display(),
                                out.removed.len(),
                                out.failed.len()
                            );
                        }
                    }
                });
            }

            // Reopen at last session's size/position/maximized.
            restore_window_state(app.handle());

            // Close-to-tray from the last session: restore the tray
            // icon before the window can be closed into it.
            if load_close_to_tray(app.handle()) {
                if let Some(state) = app.try_state::<TrayState>() {
                    state.close_to_tray.store(true, Ordering::SeqCst);
                }
                ensure_tray(app.handle());
            }

            // Register the `anifam-app://` scheme (Windows registry /
            // Linux desktop file; Electron `registerAuthScheme`). A
            // failure here must not stop the app from starting.
            if let Err(e) = app.deep_link().register_all() {
                eprintln!("[anifam] deep-link register_all failed: {e}");
            }

            // Deep links received while the app is running (macOS
            // `RunEvent::Opened`, and any other `deep-link://new-url`
            // emission): feed each URL to the callback parser and settle
            // the pending login. The guarded `settle_auth` keeps this
            // exactly-once even if a URL were delivered twice.
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    if let Some(result) = callback_from(url.as_str()) {
                        settle_auth(&handle, result.into());
                        break;
                    }
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            let app = window.app_handle();
            match event {
                WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
                    save_window_state(window);
                }
                WindowEvent::CloseRequested { api, .. } => {
                    // Close-to-tray is the MAIN window's behaviour only:
                    // applying it to the PiP window would hide PiP instead
                    // of closing it, stranding playback with no way back.
                    if window.label() != "main" {
                        return;
                    }
                    save_window_state(window);
                    let hide_to_tray = app
                        .try_state::<TrayState>()
                        .map(|state| {
                            state.close_to_tray.load(Ordering::SeqCst)
                                && !state.quitting.load(Ordering::SeqCst)
                        })
                        .unwrap_or(false);
                    if hide_to_tray {
                        // PiP keeps floating and playing over other apps
                        // while the main window sits in the tray.
                        api.prevent_close();
                        let _ = window.hide();
                    } else if let Some(pip) = app.get_webview_window(PIP_LABEL) {
                        // The app is really closing: PiP must not outlive
                        // it as an orphan window with nowhere to return to.
                        if let Some(state) = app.try_state::<PipState>() {
                            state.clean_close.store(true, Ordering::SeqCst);
                        }
                        let _ = pip.close();
                    }
                }
                WindowEvent::Destroyed => {
                    // PiP died without returning (crash, OS kill): hand
                    // the main player the last reported state so playback
                    // resumes there instead of vanishing with the window.
                    if window.label() == PIP_LABEL {
                        if let Some(state) = app.try_state::<PipState>() {
                            if !state.clean_close.load(Ordering::SeqCst) {
                                let last = state.last.lock().unwrap().clone();
                                let _ = app.emit(
                                    "pip:closed",
                                    serde_json::json!({ "state": last }),
                                );
                            }
                        }
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            api_request,
            set_media_headers,
            clear_media_headers,
            proxy_base,
            poster_palette,
            cast_discover,
            cast_play,
            cast_pause,
            cast_resume,
            cast_stop,
            cast_status,
            dl_list,
            dl_start,
            dl_pause,
            dl_resume,
            dl_remove,
            dl_reveal,
            window_minimize,
            window_maximize,
            window_close,
            set_autostart,
            set_close_to_tray,
            window_is_maximized,
            window_toggle_fullscreen,
            set_theme,
            app_version,
            diagnostics_info,
            save_log_file,
            check_update,
            download_update,
            cancel_update_download,
            social_login,
            social_cancel,
            open_external,
            pip_open,
            pip_prewarm,
            pip_get_handoff,
            pip_report,
            pip_return,
            pip_request_return,
            pip_close,
            pip_panel
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
