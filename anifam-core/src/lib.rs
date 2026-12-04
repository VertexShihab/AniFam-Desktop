//! AniFam data layer — pure-Rust port of the Electron
//! `src/renderer/api.js` (`rawRequest`), `src/main.js` (dynamic host-header
//! map, social-login callback) and `src/downloads.js` (variant picking,
//! playlist relinking, grabber, loopback file server).
//!
//! This crate has no Tauri dependency on purpose, so `cargo check -p
//! anifam-core` verifies it on a machine without webkit system libraries.
//!
//! Behaviour notes (see each module): the port keeps the Electron
//! behaviour, bugs included, except where the task spec overrides it —
//! `api_request` returns `Ok` for non-2xx statuses (the JS throws an
//! `ApiError` there; the Tauri layer decides what to do with the status),
//! and `callback_in_argv` returns the raw matching argv string instead of
//! the parsed result (the JS returns the parsed result; the caller feeds
//! the string to [`auth::callback_from`]).

pub mod api;
pub mod auth;
pub mod cast;
pub mod downloads;
pub mod headers;
pub mod models;
pub mod palette;
pub mod proxy;
pub mod relay;
pub mod update;

pub use api::{api_request, ApiFile, ApiForm, ApiRequest, ApiResponse};
pub use auth::{callback_from, callback_in_argv, AuthResult};
pub use downloads::{
    downloads_root, list_local, pick_variant, relink, remove_local, run_grab, start_server,
    sweep_orphans, DownloadGate, DownloadJob, ProgressEvent, MAX_CONCURRENT_GRABS,
};
pub use headers::MediaHeaders;
pub use models::{Entry, Grant, SubtitleEntry};
pub use proxy::{proxy_url, rewrite_playlist, start_proxy};
