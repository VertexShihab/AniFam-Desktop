//! Social-login callback parsing, ported from Electron `src/main.js:119-135`
//! (`callbackFrom`, `callbackInArgv`) EXACTLY.
//!
//! The JS accepts two shapes: the custom scheme `anifam-app://auth?code=…`
//! (registered via `app.setAsDefaultProtocolClient`) and the web fallback
//! `https://<mirror>/app/auth/return?code=…`. Note the JS checks only the
//! hostname and the pathname for the web shape — it does NOT check the
//! scheme, so `http://anifam.net/app/auth/return?code=…` also matches
//! (recorded case `http-mirror-not-https-path` in
//! `tests/cases/callback_from.json`).

use url::Url;

/// The mirrors the web callback is accepted from (JS `MIRROR_HOSTS`).
pub const MIRROR_HOSTS: [&str; 4] = ["anifam.net", "anifam.buzz", "anifam.top", "anifam.cfd"];

/// The custom-scheme host for the app callback (JS `AUTH_SCHEME` + `"auth"`).
pub const AUTH_SCHEME: &str = "anifam-app";

/// What a callback URL carried: either a `code`, or an `error` (the JS
/// returns `{ error: <error-param> || "cancelled" }` when no code is
/// present). Exactly one of the two fields is `Some`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthResult {
    pub code: Option<String>,
    pub error: Option<String>,
}

/// Parse a callback URL. Returns `None` when the URL is not a callback at
/// all (unparseable, wrong scheme/host, or wrong mirror/path). When it is a
/// callback, returns `{ code }` if a non-empty `code` param is present,
/// else `{ error }` with the `error` param or `"cancelled"`.
pub fn callback_from(raw_url: &str) -> Option<AuthResult> {
    let u = Url::parse(raw_url).ok()?;
    let is_app_callback = u.scheme() == AUTH_SCHEME && u.host_str() == Some("auth");
    let is_web_callback =
        u.host_str().is_some_and(|h| MIRROR_HOSTS.contains(&h)) && u.path() == "/app/auth/return";
    if !is_app_callback && !is_web_callback {
        return None;
    }
    let code = u
        .query_pairs()
        .find(|(k, _)| k == "code")
        .map(|(_, v)| v.into_owned())
        .filter(|c| !c.is_empty());
    if let Some(code) = code {
        return Some(AuthResult {
            code: Some(code),
            error: None,
        });
    }
    let error = u
        .query_pairs()
        .find(|(k, _)| k == "error")
        .map(|(_, v)| v.into_owned())
        .filter(|e| !e.is_empty())
        .unwrap_or_else(|| "cancelled".to_string());
    Some(AuthResult {
        code: None,
        error: Some(error),
    })
}

/// Find the first argv entry starting with `"anifam-app://"` and return it
/// verbatim, so the caller can feed it to [`callback_from`].
///
/// This differs from the JS `callbackInArgv`, which returns the *parsed*
/// result (`callbackFrom(raw)`). The Rust split exists because the Tauri
/// layer needs the raw URL for logging/focus handling before parsing, and
/// returning the string keeps the "not a callback" case (`None`) distinct
/// from "a callback with an error" (`Some`, parseable to an error result).
pub fn callback_in_argv(argv: &[String]) -> Option<String> {
    argv.iter()
        .find(|a| a.starts_with(&format!("{AUTH_SCHEME}://")))
        .cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn callback_in_argv_finds_first_match() {
        let argv = vec![
            "Cricfy.exe".to_string(),
            "anifam-app://auth?code=abc".to_string(),
            "anifam-app://auth?code=def".to_string(),
        ];
        assert_eq!(
            callback_in_argv(&argv),
            Some("anifam-app://auth?code=abc".to_string())
        );
        assert_eq!(callback_in_argv(&["app.exe".to_string()]), None);
        assert_eq!(callback_in_argv(&[]), None);
    }
}
