//! API client, ported from Electron `src/renderer/api.js` `rawRequest`
//! (:44-82).
//!
//! Two deliberate differences from the JS, both set by the task spec:
//!
//! * The JS throws an `ApiError` for non-2xx statuses. This port returns
//!   `Ok(ApiResponse)` with the status and the parsed JSON body instead —
//!   the Tauri layer (which owns mirror fallback, 401 handling and the
//!   cache) decides what a status means. `Err` is reserved for transport
//!   failures (network error, timeout), exactly the cases the JS retries
//!   across mirrors.
//! * The JS has no per-call timeout parameter (15 s, 90 s for uploads).
//!   Here `timeout_ms` comes from the caller and is clamped to the 30 s
//!   client timeout as an upper bound; `0` means the JS default of 15 s.
//!
//! Everything else mirrors `rawRequest`: the URL is
//! `base_url + "/api/v1/app/" + path` plus a query string built from the
//! query object with `undefined`/`null`/`""` values dropped, the headers
//! are `Accept: application/json`, `User-Agent: AniFam/0.2.16`, an explicit
//! `Content-Type: application/json` only for JSON bodies (a multipart form
//! keeps the boundary reqwest generates), and `Authorization: Bearer
//! <token>` when a token is present.

use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::Duration;
use url::form_urlencoded;

/// `api.js` `API_PATH`.
pub const API_PATH: &str = "/api/v1/app";

/// `api.js` `UA`.
pub const USER_AGENT: &str = "AniFam/0.2.16";

/// `api.js` `MIRRORS` — the caller (Tauri layer) walks these in order; the
/// first mirror that answers becomes the remembered base.
pub const MIRRORS: [&str; 4] = [
    "https://anifam.net",
    "https://anifam.buzz",
    "https://anifam.top",
    "https://anifam.cfd",
];

/// JS `TIMEOUT_MS` (15 s) — the default when `timeout_ms` is `0`.
pub const DEFAULT_TIMEOUT_MS: u64 = 15_000;

/// Upper bound for any request timeout (the shared client timeout).
pub const MAX_TIMEOUT_MS: u64 = 30_000;

/// One file part of a multipart form (the JS `uploadAvatar` `FormData`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiFile {
    /// File name sent in the part's `Content-Disposition`.
    pub name: String,
    /// MIME type, e.g. `"image/png"`.
    pub mime: String,
    /// File bytes, base64-encoded (Tauri commands cannot carry raw bytes).
    pub data_base64: String,
}

/// Multipart form body: plain fields plus at most one file part, named
/// `"avatar"` (JS `form.append("avatar", file)` in `uploadAvatar`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiForm {
    pub fields: HashMap<String, String>,
    pub file: Option<ApiFile>,
}

/// One API call, mirroring the `rawRequest(baseUrl, path, opts)` arguments.
/// The token is passed per call (the JS reads it from `localStorage`); the
/// Tauri layer owns storage.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiRequest {
    /// HTTP method, e.g. `"GET"`, `"POST"`, `"PATCH"`, `"PUT"`, `"DELETE"`.
    pub method: String,
    /// Mirror base, e.g. `"https://anifam.net"` (no trailing slash).
    pub base_url: String,
    /// Path relative to `/api/v1/app/`, e.g. `"home"` or `"anime/123"`.
    pub path: String,
    /// Query object. `null` and `""` values are dropped, exactly like the
    /// JS `Object.entries(query).filter(...)`; numbers and booleans are
    /// stringified the way `URLSearchParams` stringifies them.
    pub query: Option<serde_json::Value>,
    /// JSON body (`None` means no body). Mutually exclusive with `form`
    /// in practice; when both are set, `form` wins, like the JS
    /// (`body: form || JSON.stringify(body)`).
    pub body_json: Option<serde_json::Value>,
    /// Multipart form body, or `None`.
    pub form: Option<ApiForm>,
    /// Bearer token, or `None` for anonymous calls.
    pub token: Option<String>,
    /// Per-request timeout in milliseconds; `0` means 15 s; clamped to
    /// 30 s.
    pub timeout_ms: u64,
}

/// What came back: the HTTP status plus the parsed JSON body, or `None`
/// when the body was empty or not JSON (the JS returns `null` there too).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiResponse {
    pub status: u16,
    pub body: Option<serde_json::Value>,
    /// `Retry-After` in seconds when the server sent the numeric form
    /// (429/503); the renderer backs off by it instead of guessing.
    pub retry_after_secs: Option<u64>,
}

/// Numeric `Retry-After` only; the HTTP-date form is left to the
/// caller's own backoff.
fn parse_retry_after(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    headers
        .get(reqwest::header::RETRY_AFTER)?
        .to_str()
        .ok()?
        .trim()
        .parse::<u64>()
        .ok()
}

fn http_client() -> &'static reqwest::blocking::Client {
    static CLIENT: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::blocking::Client::builder()
            .timeout(Duration::from_millis(MAX_TIMEOUT_MS))
            .build()
            .expect("failed to build API HTTP client")
    })
}

/// Stringify one query value the way `URLSearchParams` does: strings
/// as-is, numbers/booleans via `String(v)`, `null` dropped by the caller.
/// Objects/arrays become `"[object Object]"`, matching JS coercion.
fn query_value_to_string<'a>(v: &'a serde_json::Value) -> Option<std::borrow::Cow<'a, str>> {
    match v {
        serde_json::Value::Null => None,
        serde_json::Value::String(s) => {
            if s.is_empty() {
                None
            } else {
                Some(std::borrow::Cow::Borrowed(s))
            }
        }
        serde_json::Value::Bool(b) => Some(std::borrow::Cow::Owned(b.to_string())),
        serde_json::Value::Number(n) => Some(std::borrow::Cow::Owned(n.to_string())),
        serde_json::Value::Array(_) | serde_json::Value::Object(_) => {
            Some(std::borrow::Cow::Borrowed("[object Object]"))
        }
    }
}

fn build_url(req: &ApiRequest) -> String {
    let mut url = format!("{}{API_PATH}/{}", req.base_url, req.path);
    if let Some(serde_json::Value::Object(map)) = &req.query {
        let mut ser = form_urlencoded::Serializer::new(String::new());
        for (k, v) in map {
            if let Some(s) = query_value_to_string(v) {
                ser.append_pair(k, &s);
            }
        }
        let qs = ser.finish();
        if !qs.is_empty() {
            url.push('?');
            url.push_str(&qs);
        }
    }
    url
}

fn build_form(form: &ApiForm) -> Result<reqwest::blocking::multipart::Form, String> {
    let mut out = reqwest::blocking::multipart::Form::new();
    for (k, v) in &form.fields {
        out = out.text(k.clone(), v.clone());
    }
    if let Some(file) = &form.file {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&file.data_base64)
            .map_err(|e| format!("avatar file is not valid base64: {e}"))?;
        // `mime_str` consumes the part, and junk MIME must not fail the
        // whole upload. Probe the MIME string on a throwaway empty part
        // first instead of cloning the whole avatar to rebuild with.
        let mime_ok = reqwest::blocking::multipart::Part::bytes(Vec::new())
            .mime_str(&file.mime)
            .is_ok();
        let part = reqwest::blocking::multipart::Part::bytes(bytes).file_name(file.name.clone());
        let part = if mime_ok {
            // The probe just proved this parses.
            part.mime_str(&file.mime).unwrap_or_else(|_| {
                reqwest::blocking::multipart::Part::bytes(Vec::new()).file_name(file.name.clone())
            })
        } else {
            part
        };
        out = out.part("avatar", part);
    }
    Ok(out)
}

/// Perform one API call. See the module docs for the exact `rawRequest`
/// mapping and the two deliberate differences (non-2xx is `Ok`, timeout
/// is per-call with a 30 s cap).
pub fn api_request(req: ApiRequest) -> Result<ApiResponse, String> {
    let method = reqwest::Method::from_bytes(req.method.as_bytes())
        .map_err(|_| format!("invalid HTTP method: {}", req.method))?;
    let url = build_url(&req);
    let timeout_ms = if req.timeout_ms == 0 {
        DEFAULT_TIMEOUT_MS
    } else {
        req.timeout_ms.min(MAX_TIMEOUT_MS)
    };
    let mut builder = http_client()
        .request(method, &url)
        .timeout(Duration::from_millis(timeout_ms))
        .header("Accept", "application/json")
        .header("User-Agent", USER_AGENT);
    if let Some(token) = &req.token {
        if !token.is_empty() {
            builder = builder.header("Authorization", format!("Bearer {token}"));
        }
    }
    builder = match (&req.form, &req.body_json) {
        (Some(form), _) => {
            let multipart = build_form(form)?;
            builder.multipart(multipart)
        }
        (None, Some(body)) => {
            let text = serde_json::to_string(body)
                .map_err(|e| format!("failed to serialize JSON body: {e}"))?;
            builder
                .header("Content-Type", "application/json")
                .body(text)
        }
        (None, None) => builder,
    };
    let res = builder
        .send()
        .map_err(|e| format!("request to {url} failed: {e}"))?;
    let status = res.status().as_u16();
    let retry_after_secs = parse_retry_after(res.headers());
    let text = res
        .text()
        .map_err(|e| format!("failed to read response from {url}: {e}"))?;
    let body = if text.trim().is_empty() {
        None
    } else {
        serde_json::from_str(&text).ok()
    };
    Ok(ApiResponse { status, body, retry_after_secs })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn build_url_drops_null_and_empty_query_values() {
        let req = ApiRequest {
            method: "GET".to_string(),
            base_url: "https://anifam.net".to_string(),
            path: "search".to_string(),
            query: Some(json!({"q": "naruto", "page": 2, "sort": "", "tag": null, "exact": true})),
            body_json: None,
            form: None,
            token: None,
            timeout_ms: 0,
        };
        let url = build_url(&req);
        assert_eq!(
            url,
            "https://anifam.net/api/v1/app/search?q=naruto&page=2&exact=true"
        );
    }

    #[test]
    fn build_url_without_query_has_no_question_mark() {
        let req = ApiRequest {
            method: "GET".to_string(),
            base_url: "https://anifam.net".to_string(),
            path: "home".to_string(),
            query: None,
            body_json: None,
            form: None,
            token: None,
            timeout_ms: 0,
        };
        assert_eq!(build_url(&req), "https://anifam.net/api/v1/app/home");
    }

    #[test]
    fn build_url_all_filtered_query_values() {
        let req = ApiRequest {
            method: "GET".to_string(),
            base_url: "https://anifam.net".to_string(),
            path: "search".to_string(),
            query: Some(json!({"q": "", "tag": null})),
            body_json: None,
            form: None,
            token: None,
            timeout_ms: 0,
        };
        assert_eq!(build_url(&req), "https://anifam.net/api/v1/app/search");
    }

    #[test]
    fn retry_after_numeric_header_parses() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(reqwest::header::RETRY_AFTER, "120".parse().unwrap());
        assert_eq!(parse_retry_after(&headers), Some(120));
        headers.insert(
            reqwest::header::RETRY_AFTER,
            "Wed, 21 Oct 2015 07:28:00 GMT".parse().unwrap(),
        );
        assert_eq!(parse_retry_after(&headers), None);
        assert_eq!(parse_retry_after(&reqwest::header::HeaderMap::new()), None);
    }

    #[test]
    fn invalid_method_is_an_error() {
        let req = ApiRequest {
            method: "NOT A METHOD".to_string(),
            base_url: "https://anifam.net".to_string(),
            path: "home".to_string(),
            query: None,
            body_json: None,
            form: None,
            token: None,
            timeout_ms: 0,
        };
        assert!(api_request(req).is_err());
    }

    #[test]
    fn unreachable_host_is_an_error_not_a_response() {
        // Loopback port 1 is (practically) never listening; this must fail
        // at the transport, not come back as a fake response. No live
        // network is involved.
        let req = ApiRequest {
            method: "GET".to_string(),
            base_url: "http://127.0.0.1:1".to_string(),
            path: "home".to_string(),
            query: None,
            body_json: None,
            form: None,
            token: None,
            timeout_ms: 1000,
        };
        assert!(api_request(req).is_err());
    }
}
