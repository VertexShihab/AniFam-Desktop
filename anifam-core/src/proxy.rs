//! In-app HLS proxy, mirroring `cricfy-core/src/proxy.rs` patterns (raw
//! `std::net::TcpListener`, no HTTP framework, blocking reqwest).
//!
//! Problem: the stream CDNs reject requests that carry no/incorrect
//! `Referer`, and a renderer cannot set `User-Agent`/`Referer` itself. The
//! Electron app solved this with a `webRequest.onBeforeSendHeaders`
//! injector (`main.js:19-32`) driven by the dynamic host -> headers map.
//! In the Tauri build the renderer runs in a WebView, so the same job is
//! done by this loopback proxy: the player loads
//! `{base}/media?u=<target>` instead of the target, and the proxy forwards
//! the request with the headers stored for the target's host in
//! [`MediaHeaders`] (falling back to the Chrome UA with no `Referer` when
//! nothing was stored), then rewrites HLS playlists so every URI goes
//! back through the proxy.
//!
//! Differences from cricfy-core's proxy: the path is `/media` (not
//! `/stream`), headers come from the shared [`MediaHeaders`] map keyed by
//! WHATWG `URL.host` (hostname plus `":" + port` when a non-default port
//! is present — exactly what `player.js` stores) instead of being carried
//! in the query string, and there is no DASH rewriting (AniFam serves HLS
//! only).
//!
//! Round 22, item 1: the connection handler takes [`ProxyOptions`] so the
//! cast LAN relay (`relay.rs`) can reuse it behind a token prefix
//! (`/r/<token>/media?...`) on a LAN-facing listener. With `token: None`
//! (the loopback proxy) behaviour is unchanged.

use crate::headers::MediaHeaders;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use url::{form_urlencoded, Url};

/// Default UA when no headers were stored for the target host — the same
/// Chrome UA the Electron app used as its session fallback (`main.js:6-7`).
pub const DEFAULT_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

fn http_client() -> &'static reqwest::blocking::Client {
    static CLIENT: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(60))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("failed to build proxy HTTP client")
    })
}

/// Build a `/media` URL for a target, against a proxy base such as
/// `"http://127.0.0.1:53111"`. EXACT FORMAT (the frontend relies on it):
/// `"{base}/media?u={percent-encoded target URL}"`.
pub fn proxy_url(base: &str, target_url: &str) -> String {
    let mut out = String::with_capacity(base.len() + "/media?u=".len() + target_url.len());
    push_proxy_url(&mut out, base, target_url);
    out
}

/// Append `proxy_url(base, target_url)` to `out` without a temporary
/// string — playlist rewriting emits one of these per segment line.
fn push_proxy_url(out: &mut String, base: &str, target_url: &str) {
    out.push_str(base);
    out.push_str("/media?u=");
    // Same encoding append_pair("u", ..) produced; the Serializer itself
    // cannot append to a non-empty string without inserting '&'.
    out.extend(form_urlencoded::byte_serialize(target_url.as_bytes()));
}

/// Rewrite one HLS playlist so every fetched URI goes back through the
/// proxy: every bare URI line is resolved against the playlist URL and
/// proxied, and every `URI="..."` attribute (`#EXT-X-KEY`, `#EXT-X-MAP`)
/// is replaced the same way.
pub fn rewrite_playlist(text: &str, target_url: &str, base: &str) -> String {
    // Parse the playlist URL once: resolving every segment line against a
    // fresh parse of the same target was the hot spot of this function
    // (one full URL parse per segment). A target that does not parse
    // resolves nothing, exactly as before — every line passes through.
    let target = Url::parse(target_url).ok();
    // Rewritten playlists grow (each bare URI gains the proxy prefix and
    // percent-encoding); reserve headroom so the output does not
    // reallocate-and-copy its way up. Joining with '\n' below reproduces
    // split('\n') + join("\n") byte for byte, trailing newline included.
    let mut out = String::with_capacity(text.len() + text.len() / 2 + 64);
    for (i, line) in text.split('\n').enumerate() {
        if i > 0 {
            out.push('\n');
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            out.push_str(line);
            continue;
        }
        if trimmed.starts_with('#') {
            rewrite_uri_attrs(&mut out, line, target.as_ref(), base);
            continue;
        }
        match target.as_ref().and_then(|u| u.join(trimmed).ok()) {
            Some(abs) => push_proxy_url(&mut out, base, abs.as_str()),
            None => out.push_str(line),
        }
    }
    out
}

/// Append `line` to `out`, replacing every `URI="..."` with its proxied
/// absolute form.
fn rewrite_uri_attrs(out: &mut String, line: &str, target: Option<&Url>, base: &str) {
    let mut rest = line;
    while let Some(start) = rest.find("URI=\"") {
        let after = &rest[start + 5..];
        match after.find('"') {
            Some(end) => {
                let uri = &after[..end];
                out.push_str(&rest[..start]);
                out.push_str("URI=\"");
                match target.and_then(|u| u.join(uri).ok()) {
                    Some(abs) => push_proxy_url(out, base, abs.as_str()),
                    None => out.push_str(uri),
                }
                out.push('"');
                rest = &after[end + 1..];
            }
            None => break,
        }
    }
    out.push_str(rest);
}

/// WHATWG `URL.host` for a target: hostname plus `":" + port` when a
/// non-default port is present — the key `player.js` stores headers under.
fn host_of(target: &str) -> Option<String> {
    let u = Url::parse(target).ok()?;
    let host = u.host_str()?.to_string();
    match u.port() {
        Some(port) => Some(format!("{host}:{port}")),
        None => Some(host),
    }
}

struct Upstream {
    status: u16,
    content_type: String,
    content_range: Option<String>,
    accept_ranges: Option<String>,
    body: Vec<u8>,
}

fn fetch_upstream(target: &str, headers: &HashMap<String, String>) -> Result<Upstream, String> {
    let mut url = target.to_string();
    for _ in 0..=5 {
        let mut req = http_client().get(url.as_str()).header("Accept", "*/*");
        for (k, v) in headers {
            req = req.header(k.as_str(), v.as_str());
        }
        let res = req
            .send()
            .map_err(|e| format!("upstream fetch failed: {e}"))?;
        let status = res.status().as_u16();
        if [301, 302, 303, 307, 308].contains(&status) {
            if let Some(loc) = res.headers().get("location").and_then(|v| v.to_str().ok()) {
                match Url::parse(&url).and_then(|u| u.join(loc)) {
                    Ok(next) => {
                        url = next.to_string();
                        continue;
                    }
                    Err(_) => return Err(format!("bad redirect location: {loc}")),
                }
            }
        }
        // Read the three headers we forward before consuming the body —
        // cloning the whole header map per segment was pure waste.
        let get = |name: &str| {
            res.headers()
                .get(name)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string)
        };
        let content_type = get("content-type").unwrap_or_default();
        let content_range = get("content-range");
        let accept_ranges = get("accept-ranges");
        // `Vec::from(Bytes)` reclaims the uniquely-owned buffer instead
        // of copying the whole segment the way `to_vec()` did.
        let body = res
            .bytes()
            .map(Vec::from)
            .map_err(|e| format!("upstream read failed: {e}"))?;
        return Ok(Upstream {
            status,
            content_type,
            content_range,
            accept_ranges,
            body,
        });
    }
    Err("too many redirects".to_string())
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        206 => "Partial Content",
        301 => "Moved Permanently",
        302 => "Found",
        400 => "Bad Request",
        404 => "Not Found",
        502 => "Bad Gateway",
        _ => "OK",
    }
}

/// Write the status line + headers + `Content-Length` for a response
/// whose body is `content_len` bytes. Shared with the downloads file
/// server (`downloads.rs`), which streams its body after the head.
/// Header names/values are borrowed — building owned `String` pairs for
/// the constant CORS block on every segment request was pure allocation.
pub(crate) fn write_response_head(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    headers: &[(&str, &str)],
    content_len: u64,
) {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(256);
    let _ = write!(out, "HTTP/1.1 {status} {reason}\r\n");
    for (k, v) in headers {
        out.push_str(k);
        out.push_str(": ");
        out.push_str(v);
        out.push_str("\r\n");
    }
    let _ = write!(
        out,
        "Content-Length: {content_len}\r\nConnection: close\r\n\r\n"
    );
    let _ = stream.write_all(out.as_bytes());
}

fn write_response(stream: &mut TcpStream, status: u16, headers: &[(&str, &str)], body: &[u8]) {
    write_response_head(stream, status, reason(status), headers, body.len() as u64);
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

const CORS_HEADERS: [(&str, &str); 4] = [
    ("Access-Control-Allow-Origin", "*"),
    ("Access-Control-Allow-Headers", "*"),
    ("Access-Control-Allow-Methods", "GET, OPTIONS"),
    ("Access-Control-Expose-Headers", "*"),
];

/// CORS block + Content-Type: the shape every proxy error answers with.
const ERROR_HEADERS: [(&str, &str); 5] = [
    CORS_HEADERS[0],
    CORS_HEADERS[1],
    CORS_HEADERS[2],
    CORS_HEADERS[3],
    ("Content-Type", "text/plain"),
];

/// How one listener serves the proxy handler (round 22, item 1).
///
/// * Loopback proxy: `base` is `"http://127.0.0.1:<port>"`, `token` is
///   `None`, and requests are `GET /media?u=<target>` — the original
///   behaviour, byte for byte.
/// * Cast LAN relay (`relay.rs`): `base` is
///   `"http://<lan-ip>:<port>/r/<token>"`, `token` is `Some(token)`, and
///   requests must be `GET /r/<token>/media?u=<target>`. Playlist
///   rewriting reuses `base`, so rewritten segment/key URLs carry the
///   token automatically. A wrong or missing token gets a bare 404 —
///   the relay does not confirm it exists to anyone without the token.
#[derive(Clone)]
pub(crate) struct ProxyOptions {
    pub base: String,
    pub token: Option<String>,
}

/// Constant-time-ish token comparison: the length check leaks only the
/// length (fixed at 32 hex chars), the byte loop does not short-circuit
/// on the first mismatch.
fn token_matches(expected: &str, presented: &str) -> bool {
    let (a, b) = (expected.as_bytes(), presented.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

/// For a token-gated listener, strip the `/r/<token>` prefix from a raw
/// request path, returning the remaining `/media...` path. `None` for a
/// missing/wrong token or any other shape — the caller answers 404
/// without distinguishing the cases.
fn strip_token_prefix<'a>(raw_path: &'a str, token: &str) -> Option<&'a str> {
    let rest = raw_path.strip_prefix("/r/")?;
    let (presented, tail) = rest.split_once('/')?;
    if !token_matches(token, presented) {
        return None;
    }
    // `tail` is "media?u=..." (split_once ate the slash); put it back.
    // The caller checks the "/media" prefix exactly as the loopback
    // proxy does.
    let tail_start = raw_path.len() - tail.len() - 1;
    Some(&raw_path[tail_start..])
}

fn handle_connection(
    mut stream: TcpStream,
    options: Arc<ProxyOptions>,
    media_headers: Arc<MediaHeaders>,
) {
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
    // Borrow method/path out of the request line instead of allocating
    // owned copies per connection.
    let mut parts = request_line.split_whitespace();
    let (Some(method), Some(raw_path)) = (parts.next(), parts.next()) else {
        return;
    };
    // Headers (only Range matters here). One reused line buffer.
    let mut range: Option<String> = None;
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        let trimmed = line.trim_end();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.trim().eq_ignore_ascii_case("range") {
                range = Some(v.trim().to_string());
            }
        }
    }
    drop(reader);

    // Token-gated (relay) listeners answer everything that is not a GET
    // carrying the right token with the same bare 404, so a LAN scanner
    // learns nothing — not even that this is a media relay. GET only:
    // the TV fetches playlists/segments/keys with GET (+ Range).
    let raw_path = match &options.token {
        Some(token) => match (method, strip_token_prefix(raw_path, token)) {
            ("GET", Some(path)) => path,
            _ => {
                write_response(
                    &mut stream,
                    404,
                    &[("Content-Type", "text/plain")],
                    b"not found",
                );
                return;
            }
        },
        None => raw_path,
    };

    if method == "OPTIONS" {
        write_response(&mut stream, 204, &CORS_HEADERS, b"");
        return;
    }
    if method != "GET" || !raw_path.starts_with("/media") {
        write_response(&mut stream, 400, &ERROR_HEADERS, b"bad target url");
        return;
    }
    let url = match Url::parse(&format!("http://127.0.0.1{raw_path}")) {
        Ok(u) => u,
        Err(_) => {
            write_response(&mut stream, 400, &ERROR_HEADERS, b"bad target url");
            return;
        }
    };
    // query_pairs() already percent-decodes once; do NOT decode again.
    // Only `u` matters; collecting every pair into a HashMap (the old
    // code) also made a duplicate `u` resolve last-wins, so keep that:
    // scan all pairs and keep the last `u`.
    let mut target: Option<String> = None;
    for (k, v) in url.query_pairs() {
        if &*k == "u" {
            target = Some(v.into_owned());
        }
    }
    let Some(target) = target else {
        write_response(&mut stream, 400, &ERROR_HEADERS, b"bad target url");
        return;
    };
    if !target.starts_with("http://") && !target.starts_with("https://") {
        write_response(&mut stream, 400, &ERROR_HEADERS, b"bad target url");
        return;
    }

    // Stored headers for the target host, verbatim; otherwise the Chrome
    // UA and no Referer.
    let mut headers: HashMap<String, String> =
        match host_of(&target).and_then(|host| media_headers.get(&host)) {
            Some(stored) => stored,
            None => {
                let mut h = HashMap::new();
                h.insert("User-Agent".to_string(), DEFAULT_UA.to_string());
                h
            }
        };
    if let Some(r) = range {
        headers.insert("Range".to_string(), r);
    }

    let upstream = match fetch_upstream(&target, &headers) {
        Ok(u) => u,
        Err(e) => {
            eprintln!("[anifam-proxy] upstream fetch failed for {target}: {e}");
            write_response(
                &mut stream,
                502,
                &ERROR_HEADERS,
                format!("upstream fetch failed: {e}").as_bytes(),
            );
            return;
        }
    };

    // `content_type` came from `HeaderValue::to_str`, so it is ASCII;
    // a case-insensitive byte-window search is the same test as the old
    // `to_lowercase().contains(..)` without the allocation.
    let is_playlist = upstream
        .content_type
        .as_bytes()
        .windows(b"mpegurl".len())
        .any(|w| w.eq_ignore_ascii_case(b"mpegurl"))
        || upstream.body.starts_with(b"#EXTM3U");

    if is_playlist {
        // Borrow the lossy text instead of copying it into an owned
        // String first; rewrite reads it once.
        let text = String::from_utf8_lossy(&upstream.body);
        let body = rewrite_playlist(&text, &target, &options.base).into_bytes();
        // Header order preserved from the original construction: CORS,
        // then Accept-Ranges if present, then the playlist Content-Type
        // last (the old set_header pushed it at the end) and no
        // Content-Range.
        let mut out_headers = [("", ""); CORS_HEADERS.len() + 2];
        out_headers[..CORS_HEADERS.len()].copy_from_slice(&CORS_HEADERS);
        let mut n = CORS_HEADERS.len();
        if let Some(v) = &upstream.accept_ranges {
            out_headers[n] = ("Accept-Ranges", v);
            n += 1;
        }
        out_headers[n] = ("Content-Type", "application/vnd.apple.mpegurl");
        n += 1;
        write_response(&mut stream, 200, &out_headers[..n], &body);
        return;
    }

    let mut out_headers = [("", ""); CORS_HEADERS.len() + 3];
    out_headers[..CORS_HEADERS.len()].copy_from_slice(&CORS_HEADERS);
    let mut n = CORS_HEADERS.len();
    if !upstream.content_type.is_empty() {
        out_headers[n] = ("Content-Type", &upstream.content_type);
        n += 1;
    }
    if let Some(v) = &upstream.content_range {
        out_headers[n] = ("Content-Range", v);
        n += 1;
    }
    if let Some(v) = &upstream.accept_ranges {
        out_headers[n] = ("Accept-Ranges", v);
        n += 1;
    }
    write_response(
        &mut stream,
        upstream.status,
        &out_headers[..n],
        &upstream.body,
    );
}

/// Start the proxy on 127.0.0.1 with an ephemeral port.
/// Returns the base URL (e.g. `"http://127.0.0.1:53111"`). The listener
/// thread is detached and lives for the process lifetime. `headers` is the
/// shared [`MediaHeaders`] map the proxy consults per request; the caller
/// keeps the same `Arc` and updates it as playback sources arrive.
pub fn start_proxy(headers: Arc<MediaHeaders>) -> std::io::Result<String> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    let base = format!("http://127.0.0.1:{port}");
    // Arc so each accepted connection clones a pointer, not the
    // base/token strings.
    let options = Arc::new(ProxyOptions {
        base: base.clone(),
        token: None,
    });
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            match conn {
                Ok(stream) => spawn_connection(stream, Arc::clone(&options), Arc::clone(&headers)),
                Err(_) => continue,
            }
        }
    });
    Ok(base)
}

/// Serve one accepted connection on its own thread. Shared by the
/// loopback proxy above and the cast LAN relay (`relay.rs`), which owns
/// its listener (and its shutdown) itself.
pub(crate) fn spawn_connection(
    stream: TcpStream,
    options: Arc<ProxyOptions>,
    media_headers: Arc<MediaHeaders>,
) {
    std::thread::spawn(move || handle_connection(stream, options, media_headers));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn proxy_url_exact_format() {
        assert_eq!(
            proxy_url("http://127.0.0.1:53111", "https://cdn.example.com/hls/mid.m3u8?token=abc"),
            "http://127.0.0.1:53111/media?u=https%3A%2F%2Fcdn.example.com%2Fhls%2Fmid.m3u8%3Ftoken%3Dabc"
        );
    }

    #[test]
    fn rewrite_playlist_rewrites_uris_and_keys() {
        let base = "http://127.0.0.1:53111";
        let target = "https://cdn.example.com/hls/master.m3u8?token=abc";
        let text = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow/prog.m3u8\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\nhttps://other.example.com/high.m3u8\n";
        let out = rewrite_playlist(text, target, base);
        assert!(
            out.contains("/media?u=https%3A%2F%2Fcdn.example.com%2Fhls%2Flow%2Fprog.m3u8"),
            "relative URI rewritten: {out}"
        );
        assert!(
            out.contains("/media?u=https%3A%2F%2Fother.example.com%2Fhigh.m3u8"),
            "absolute URI rewritten: {out}"
        );
        assert!(
            out.contains("URI=\"http://127.0.0.1:53111/media?u=https%3A%2F%2Fcdn.example.com%2Fhls%2Fkey.bin\""),
            "key URI rewritten: {out}"
        );
        assert!(
            out.starts_with("#EXTM3U\n#EXT-X-VERSION:3\n"),
            "tags untouched"
        );
    }

    #[test]
    fn rewrite_playlist_leaves_plain_text_alone() {
        assert_eq!(
            rewrite_playlist("hello\nworld\n", "https://x/y.m3u8", "http://127.0.0.1:1"),
            "http://127.0.0.1:1/media?u=https%3A%2F%2Fx%2Fhello\nhttp://127.0.0.1:1/media?u=https%3A%2F%2Fx%2Fworld\n"
        );
    }

    /// Tiny loopback upstream: serves one fixed body per connection and
    /// reports the request headers it saw. No external network.
    fn spawn_upstream(
        body: &'static [u8],
        content_type: &'static str,
    ) -> (u16, mpsc::Receiver<HashMap<String, String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for conn in listener.incoming() {
                let Ok(mut stream) = conn else { continue };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut seen = HashMap::new();
                let mut first = String::new();
                let _ = reader.read_line(&mut first);
                loop {
                    let mut line = String::new();
                    match reader.read_line(&mut line) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                    let line = line.trim_end();
                    if line.is_empty() {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':') {
                        // Hyper writes header names lowercase; normalize
                        // so lookups are case-insensitive.
                        seen.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
                    }
                }
                drop(reader);
                let _ = tx.send(seen);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.write_all(body);
                let _ = stream.flush();
            }
        });
        (port, rx)
    }

    fn get_via_proxy(proxy_base: &str, target: &str) -> (u16, HashMap<String, String>, Vec<u8>) {
        let url = proxy_url(proxy_base, target);
        let res = reqwest::blocking::Client::new().get(&url).send().unwrap();
        let status = res.status().as_u16();
        let headers: HashMap<String, String> = res
            .headers()
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string()))
            .collect();
        let body = res.bytes().unwrap().to_vec();
        (status, headers, body)
    }

    #[test]
    fn proxy_forwards_default_ua_and_rewrites_playlist() {
        let playlist = b"#EXTM3U\n#EXTINF:10,\nseg0.ts\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n#EXTINF:10,\nseg1.ts\n";
        let (up_port, seen_rx) = spawn_upstream(playlist, "application/vnd.apple.mpegurl");
        let headers = Arc::new(MediaHeaders::new());
        let base = start_proxy(Arc::clone(&headers)).unwrap();
        let target = format!("http://127.0.0.1:{up_port}/hls/mid.m3u8");
        let (status, resp_headers, body) = get_via_proxy(&base, &target);
        assert_eq!(status, 200);
        let seen = seen_rx.recv().unwrap();
        assert_eq!(seen.get("user-agent").map(String::as_str), Some(DEFAULT_UA));
        assert!(!seen.contains_key("referer"), "no Referer by default");
        assert_eq!(
            resp_headers
                .get("access-control-allow-origin")
                .map(String::as_str),
            Some("*")
        );
        let text = String::from_utf8(body).unwrap();
        assert!(
            text.contains(&format!(
                "{base}/media?u=http%3A%2F%2F127.0.0.1%3A{up_port}%2Fhls%2Fseg0.ts"
            )),
            "segment rewritten: {text}"
        );
        assert!(
            text.contains(&format!(
                "URI=\"{base}/media?u=http%3A%2F%2F127.0.0.1%3A{up_port}%2Fhls%2Fkey.bin\""
            )),
            "key rewritten: {text}"
        );
    }

    #[test]
    fn proxy_forwards_stored_headers_verbatim() {
        let (up_port, seen_rx) = spawn_upstream(b"binary-segment-bytes", "video/mp2t");
        let headers = Arc::new(MediaHeaders::new());
        let mut stored = HashMap::new();
        stored.insert("Referer".to_string(), "https://anifam.net/".to_string());
        stored.insert("User-Agent".to_string(), "CustomUA/9".to_string());
        headers.set(&format!("127.0.0.1:{up_port}"), stored);
        let base = start_proxy(Arc::clone(&headers)).unwrap();
        let target = format!("http://127.0.0.1:{up_port}/seg0.ts");
        let (status, _, body) = get_via_proxy(&base, &target);
        assert_eq!(status, 200);
        assert_eq!(body, b"binary-segment-bytes");
        let seen = seen_rx.recv().unwrap();
        assert_eq!(
            seen.get("referer").map(String::as_str),
            Some("https://anifam.net/")
        );
        assert_eq!(
            seen.get("user-agent").map(String::as_str),
            Some("CustomUA/9")
        );
    }

    #[test]
    fn strip_token_prefix_accepts_only_the_right_token() {
        let token = "0123456789abcdef0123456789abcdef";
        assert_eq!(
            strip_token_prefix(&format!("/r/{token}/media?u=https%3A%2F%2Fx"), token),
            Some("/media?u=https%3A%2F%2Fx")
        );
        // Wrong token, missing token, missing /r/ prefix, bare token.
        assert_eq!(
            strip_token_prefix("/r/ffffffffffffffffffffffffffffffff/media?u=x", token),
            None
        );
        assert_eq!(strip_token_prefix("/media?u=x", token), None);
        assert_eq!(
            strip_token_prefix(&format!("/{token}/media?u=x"), token),
            None
        );
        assert_eq!(strip_token_prefix(&format!("/r/{token}"), token), None);
        assert_eq!(strip_token_prefix("/r//media?u=x", token), None);
    }

    #[test]
    fn proxy_rejects_missing_target() {
        let headers = Arc::new(MediaHeaders::new());
        let base = start_proxy(headers).unwrap();
        let res = reqwest::blocking::Client::new()
            .get(format!("{base}/media"))
            .send()
            .unwrap();
        assert_eq!(res.status().as_u16(), 400);
    }
}
