//! JSON shapes the Tauri commands and the renderer exchange — kept
//! identical to the Electron shapes, so the (unchanged) renderer works
//! against them.
//!
//! Field names use the Electron JSON spellings (`downloadedAt`,
//! `keepUntil`, `subLangs`, …) via `serde(rename)`. Values the server or
//! the grant may send as any JSON type (`quality`, `track`, `duration`,
//! `server`, `skip`, `keepUntil`) stay `serde_json::Value`, exactly as
//! `downloads.js` passes them through into `meta.json`.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub use crate::api::{ApiFile, ApiForm, ApiRequest, ApiResponse};
pub use crate::downloads::ProgressEvent;

/// One subtitle track stored alongside a download (`meta.json`
/// `subtitles[]`, built by `downloads.js` `grab()`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SubtitleEntry {
    /// BCP-style language tag from the grant, e.g. `"en"`. Absent when
    /// the grant track carried none (the JS writes `undefined`, which
    /// `JSON.stringify` drops — hence `skip_serializing_if`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// `true` for the first downloaded track when the caller listed
    /// `subLangs`, else the grant track's own `default` flag.
    pub default: bool,
    /// Local file name, e.g. `"sub_0.vtt"`.
    pub file: String,
}

/// One subtitle track as the download grant carries it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrantSubtitle {
    #[serde(default)]
    pub lang: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub default: Option<bool>,
    #[serde(default)]
    pub url: Option<String>,
}

/// The download grant the API hands out (`episodes/:id/download`
/// response, plus the `subLangs` the renderer rides along — see
/// `renderer/downloads.js` `startDownload`). `run_grab` takes the grant
/// as a `serde_json::Value`; this struct is the typed shape the Tauri
/// command deserializes before passing it on.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Grant {
    /// `String(grant.download_id)` in the JS — numbers coerce, so this
    /// stays a `Value` and `run_grab` stringifies it the JS way.
    #[serde(rename = "download_id")]
    pub download_id: serde_json::Value,
    pub url: String,
    /// Headers the CDN requires for this source (usually `Referer`).
    #[serde(default, rename = "media_headers")]
    pub media_headers: HashMap<String, String>,
    #[serde(default)]
    pub quality: Option<serde_json::Value>,
    #[serde(default)]
    pub track: Option<serde_json::Value>,
    #[serde(default)]
    pub duration: Option<serde_json::Value>,
    #[serde(default)]
    pub server: Option<serde_json::Value>,
    #[serde(default)]
    pub skip: Option<serde_json::Value>,
    #[serde(default, rename = "keep_until")]
    pub keep_until: Option<serde_json::Value>,
    /// Languages the user picked, in order; only these are downloaded.
    #[serde(default, rename = "subLangs")]
    pub sub_langs: Option<Vec<String>>,
    #[serde(default)]
    pub subtitles: Option<Vec<GrantSubtitle>>,
}

/// One stored download (`meta.json`, as `list_local` returns it). The
/// `...meta` spread in `grab()` can add arbitrary extra fields
/// (`animeTitle`, `poster`, `epId`, …), so unknown keys are kept in
/// `extra` instead of being dropped.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Entry {
    pub id: String,
    #[serde(rename = "downloadedAt")]
    pub downloaded_at: String,
    #[serde(default, rename = "keepUntil")]
    pub keep_until: Option<serde_json::Value>,
    #[serde(default)]
    pub quality: Option<serde_json::Value>,
    #[serde(default)]
    pub track: Option<serde_json::Value>,
    #[serde(default)]
    pub duration: Option<serde_json::Value>,
    #[serde(default)]
    pub server: Option<serde_json::Value>,
    #[serde(default)]
    pub skip: Option<serde_json::Value>,
    #[serde(default)]
    pub bytes: u64,
    #[serde(default)]
    pub segments: usize,
    #[serde(default = "default_playlist")]
    pub playlist: String,
    #[serde(default)]
    pub subtitles: Vec<SubtitleEntry>,
    /// Set by `list_local`: `true` iff the playlist file exists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ready: Option<bool>,
    #[serde(flatten)]
    pub extra: HashMap<String, serde_json::Value>,
}

fn default_playlist() -> String {
    "index.m3u8".to_string()
}
