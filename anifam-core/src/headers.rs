//! Dynamic host -> headers map, ported from Electron `src/main.js:10-12,19-32`.
//!
//! The renderer registers extra headers (e.g. `Referer`) for a stream host
//! whenever it receives a playback source, because the CDNs reject requests
//! without them. The keys are WHATWG `URL.host` values — hostname plus
//! `":" + port` when a non-default port is present — exactly what
//! `player.js` sends (`new URL(src.url).host`). Nothing is hardcoded
//! per-CDN here; entries only exist when the renderer stored them.

use std::collections::HashMap;
use std::sync::RwLock;

/// Thread-safe host -> header map. `Default` is an empty map.
pub struct MediaHeaders {
    inner: RwLock<HashMap<String, HashMap<String, String>>>,
}

impl Default for MediaHeaders {
    fn default() -> Self {
        Self {
            inner: RwLock::new(HashMap::new()),
        }
    }
}

impl MediaHeaders {
    /// Create an empty map.
    pub fn new() -> Self {
        Self::default()
    }

    /// Store (replacing any previous entry) the headers for `host`.
    pub fn set(&self, host: &str, headers: HashMap<String, String>) {
        if let Ok(mut map) = self.inner.write() {
            map.insert(host.to_string(), headers);
        }
    }

    /// Drop every stored entry (JS `media-headers-clear`).
    pub fn clear(&self) {
        if let Ok(mut map) = self.inner.write() {
            map.clear();
        }
    }

    /// A copy of the headers stored for `host`, or `None` when nothing was
    /// stored for it.
    pub fn get(&self, host: &str) -> Option<HashMap<String, String>> {
        self.inner.read().ok()?.get(host).cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn set_get_clear_round_trip() {
        let m = MediaHeaders::new();
        assert_eq!(m.get("cdn.example.com"), None);
        let mut h = HashMap::new();
        h.insert("Referer".to_string(), "https://anifam.net/".to_string());
        m.set("cdn.example.com", h.clone());
        assert_eq!(m.get("cdn.example.com"), Some(h));
        m.clear();
        assert_eq!(m.get("cdn.example.com"), None);
    }

    #[test]
    fn set_replaces_previous_entry() {
        let m = MediaHeaders::new();
        let mut h1 = HashMap::new();
        h1.insert("Referer".to_string(), "https://a/".to_string());
        let mut h2 = HashMap::new();
        h2.insert("Referer".to_string(), "https://b/".to_string());
        m.set("cdn.example.com", h1);
        m.set("cdn.example.com", h2.clone());
        assert_eq!(m.get("cdn.example.com"), Some(h2));
    }
}
