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
    let mut q = form_urlencoded::Serializer::new(String::new());
    q.append_pair("u", target_url);
    format!("{base}/media?{}", q.finish())
}

/// Rewrite one HLS playlist so every fetched URI goes back through the
/// proxy: every bare URI line is resolved against the playlist URL and
/// proxied, and every `URI="..."` attribute (`#EXT-X-KEY`, `#EXT-X-MAP`)
/// is replaced the same way.
pub fn rewrite_playlist(text: &str, target_url: &str, base: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    for line in text.split('\n') {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            out.push(line.to_string());
            continue;
        }
        if trimmed.starts_with('#') {
            out.push(rewrite_uri_attrs(line, target_url, base));
            continue;
        }
        match Url::parse(target_url).and_then(|u| u.join(trimmed)) {
            Ok(abs) => out.push(proxy_url(base, abs.as_str())),
            Err(_) => out.push(line.to_string()),
        }
    }
    out.join("\n")
}

/// Replace every `URI="..."` in a line with its proxied absolute form.
fn rewrite_uri_attrs(line: &str, target_url: &str, base: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(start) = rest.find("URI=\"") {
        let after = &rest[start + 5..];
        match after.find('"') {
            Some(end) => {
                let uri = &after[..end];
                let replacement = match Url::parse(target_url).and_then(|u| u.join(uri)) {
                    Ok(abs) => format!("URI=\"{}\"", proxy_url(base, abs.as_str())),
                    Err(_) => format!("URI=\"{uri}\""),
                };
                out.push_str(&rest[..start]);
                out.push_str(&replacement);
                rest = &after[end + 1..];
            }
            None => break,
        }
    }
    out.push_str(rest);
    out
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
        let h = res.headers().clone();
        let get = |name: &str| {
            h.get(name)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string)
        };
        let body = res
            .bytes()
            .map(|b| b.to_vec())
            .map_err(|e| format!("upstream read failed: {e}"))?;
        return Ok(Upstream {
            status,
            content_type: get("content-type").unwrap_or_default(),
            content_range: get("content-range"),
            accept_ranges: get("accept-ranges"),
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

fn write_response(stream: &mut TcpStream, status: u16, headers: &[(String, String)], body: &[u8]) {
    let mut out = format!("HTTP/1.1 {status} {}\r\n", reason(status));
    for (k, v) in headers {
        out.push_str(&format!("{k}: {v}\r\n"));
    }
    out.push_str(&format!("Content-Length: {}\r\n", body.len()));
    out.push_str("Connection: close\r\n\r\n");
    let _ = stream.write_all(out.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn cors_headers() -> Vec<(String, String)> {
    vec![
        ("Access-Control-Allow-Origin".to_string(), "*".to_string()),
        ("Access-Control-Allow-Headers".to_string(), "*".to_string()),
        (
            "Access-Control-Allow-Methods".to_string(),
            "GET, OPTIONS".to_string(),
        ),
        ("Access-Control-Expose-Headers".to_string(), "*".to_string()),
    ]
}

fn set_header(headers: &mut Vec<(String, String)>, name: &str, value: &str) {
    headers.retain(|(k, _)| !k.eq_ignore_ascii_case(name));
    headers.push((name.to_string(), value.to_string()));
}

fn handle_connection(mut stream: TcpStream, base: String, media_headers: Arc<MediaHeaders>) {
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
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        return;
    }
    let method = parts[0].to_string();
    let raw_path = parts[1].to_string();
    // Headers (only Range matters here).
    let mut range: Option<String> = None;
    loop {
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("range") {
                range = Some(v.trim().to_string());
            }
        }
    }
    drop(reader);

    if method == "OPTIONS" {
        write_response(&mut stream, 204, &cors_headers(), b"");
        return;
    }
    if method != "GET" || !raw_path.starts_with("/media") {
        let mut h = cors_headers();
        h.push(("Content-Type".to_string(), "text/plain".to_string()));
        write_response(&mut stream, 400, &h, b"bad target url");
        return;
    }
    let url = match Url::parse(&format!("http://127.0.0.1{raw_path}")) {
        Ok(u) => u,
        Err(_) => {
            let mut h = cors_headers();
            h.push(("Content-Type".to_string(), "text/plain".to_string()));
            write_response(&mut stream, 400, &h, b"bad target url");
            return;
        }
    };
    // query_pairs() already percent-decodes once; do NOT decode again.
    let q: HashMap<String, String> = url
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    let Some(target) = q.get("u").cloned() else {
        let mut h = cors_headers();
        h.push(("Content-Type".to_string(), "text/plain".to_string()));
        write_response(&mut stream, 400, &h, b"bad target url");
        return;
    };
    if !target.starts_with("http://") && !target.starts_with("https://") {
        let mut h = cors_headers();
        h.push(("Content-Type".to_string(), "text/plain".to_string()));
        write_response(&mut stream, 400, &h, b"bad target url");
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
            let mut h = cors_headers();
            h.push(("Content-Type".to_string(), "text/plain".to_string()));
            write_response(
                &mut stream,
                502,
                &h,
                format!("upstream fetch failed: {e}").as_bytes(),
            );
            return;
        }
    };

    let is_playlist = upstream.content_type.to_lowercase().contains("mpegurl")
        || upstream.body.starts_with(b"#EXTM3U");

    let mut out_headers = cors_headers();
    if !upstream.content_type.is_empty() {
        out_headers.push(("Content-Type".to_string(), upstream.content_type.clone()));
    }
    if let Some(v) = &upstream.content_range {
        out_headers.push(("Content-Range".to_string(), v.clone()));
    }
    if let Some(v) = &upstream.accept_ranges {
        out_headers.push(("Accept-Ranges".to_string(), v.clone()));
    }

    if is_playlist {
        let text = String::from_utf8_lossy(&upstream.body).into_owned();
        let body = rewrite_playlist(&text, &target, &base).into_bytes();
        set_header(
            &mut out_headers,
            "Content-Type",
            "application/vnd.apple.mpegurl",
        );
        out_headers.retain(|(k, _)| !k.eq_ignore_ascii_case("Content-Range"));
        write_response(&mut stream, 200, &out_headers, &body);
        return;
    }

    write_response(&mut stream, upstream.status, &out_headers, &upstream.body);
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
    let base_clone = base.clone();
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            match conn {
                Ok(stream) => {
                    let b = base_clone.clone();
                    let h = Arc::clone(&headers);
                    std::thread::spawn(move || handle_connection(stream, b, h));
                }
                Err(_) => continue,
            }
        }
    });
    Ok(base)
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
