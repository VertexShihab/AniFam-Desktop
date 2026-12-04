//! Cast LAN relay — round 22, item 1.
//!
//! Problem (see `cast.rs`): the TV fetches the stream URL itself, with no
//! custom headers, so header-gated CDNs (the ones the loopback proxy in
//! `proxy.rs` exists for) refuse a bare cast. The relay closes that gap:
//! while casting, the same proxy handler is also served on a LAN-facing
//! listener, and the TV is handed a relay URL instead of the bare one:
//!
//! ```text
//! http://<lan-ip>:<port>/r/<token>/media?u=<target>
//! ```
//!
//! The TV fetches the playlist from the relay; playlist rewriting emits
//! relay URLs for segments/keys (the token rides along in the base), and
//! every upstream fetch carries the per-host headers stored in the shared
//! [`MediaHeaders`] map — exactly like local playback through the
//! loopback proxy, which is untouched and keeps running as before.
//!
//! Security posture, deliberately narrow:
//!
//! * The listener binds `0.0.0.0` **only while a cast session is live**
//!   ([`CastRelay::stop`] / drop closes the port; `main.rs` starts it in
//!   `cast_play` and stops it in `cast_stop` / on device switch).
//! * Every request must carry a fresh 128-bit token in the path; a wrong
//!   or missing token gets a bare 404 that does not confirm the relay
//!   exists (see `proxy.rs` `ProxyOptions`).
//! * GET only (playlists/segments/keys, Range included).
//! * The token is regenerated per relay start, so a URL captured from an
//!   earlier cast is useless afterwards.
//!
//! Honest limits: there is no Cast hardware or LAN on the VM this was
//! built on (loopback + point-to-point only, UDP blocked in the sandbox),
//! so what the tests prove is the relay itself over loopback — playlist
//! rewriting with token URLs, header forwarding to a fixture upstream,
//! 404 on a wrong token, and the port actually closing on stop. A real
//! TV fetching through it, and the LAN-IP choice on a real multi-homed
//! Windows PC, are PC-test items. If relay start or LAN-IP detection
//! fails at runtime, `main.rs` falls back to handing the TV the bare URL
//! (the pre-relay behaviour) rather than failing the cast.

use crate::headers::MediaHeaders;
use crate::proxy::{proxy_url, spawn_connection, ProxyOptions};
#[cfg(unix)]
use std::io::Read;
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// A running LAN relay. Dropping it (or calling [`CastRelay::stop`])
/// closes the listener; in-flight connection threads are detached and
/// finish (or fail) on their own — no new connection is accepted once
/// stopped.
pub struct CastRelay {
    /// `http://<lan-ip>:<port>/r/<token>` — pass targets through
    /// [`CastRelay::url_for`], which appends `/media?u=...`.
    base: String,
    token: String,
    port: u16,
    /// Address the stop path connects to in order to wake the accept
    /// loop (loopback for a `0.0.0.0` bind).
    wake_addr: SocketAddr,
    shutdown: Arc<AtomicBool>,
    accept_thread: Option<std::thread::JoinHandle<()>>,
}

impl CastRelay {
    /// Start the relay for a cast to `tv_ip`: pick the LAN address the OS
    /// would use to reach the TV, bind `0.0.0.0` on an ephemeral port,
    /// and serve the proxy handler behind a fresh token. `headers` is
    /// the same shared [`MediaHeaders`] map the loopback proxy consults
    /// (the player stores the source's headers there before casting).
    pub fn start(headers: Arc<MediaHeaders>, tv_ip: &str) -> Result<Self, String> {
        let lan_ip = lan_ip_for(tv_ip)?;
        Self::start_on(SocketAddr::from(([0, 0, 0, 0], 0)), lan_ip, headers)
    }

    /// Start on an explicit bind address, advertising `advertised_ip` in
    /// the base URL. Split out from [`CastRelay::start`] so tests can run
    /// the whole relay over loopback without a LAN.
    pub(crate) fn start_on(
        bind: SocketAddr,
        advertised_ip: IpAddr,
        headers: Arc<MediaHeaders>,
    ) -> Result<Self, String> {
        let listener = TcpListener::bind(bind)
            .map_err(|e| format!("could not bind the cast relay on {bind}: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("cast relay has no local address: {e}"))?
            .port();
        let token = generate_token();
        let base = format!("http://{advertised_ip}:{port}/r/{token}");
        let options = Arc::new(ProxyOptions {
            base: base.clone(),
            token: Some(token.clone()),
        });
        let shutdown = Arc::new(AtomicBool::new(false));
        let accept_shutdown = Arc::clone(&shutdown);
        let accept_thread = std::thread::Builder::new()
            .name("anifam-cast-relay".to_string())
            .spawn(move || {
                for conn in listener.incoming() {
                    // Checked before serving: the stop path sets the
                    // flag and self-connects to wake this loop, and that
                    // wakeup connection must not be served. Returning
                    // drops the listener, which closes the port.
                    if accept_shutdown.load(Ordering::SeqCst) {
                        return;
                    }
                    match conn {
                        Ok(stream) => {
                            spawn_connection(stream, Arc::clone(&options), Arc::clone(&headers))
                        }
                        Err(_) => continue,
                    }
                }
            })
            .map_err(|e| format!("could not start the cast relay thread: {e}"))?;
        let wake_ip = if bind.ip().is_unspecified() {
            IpAddr::from([127, 0, 0, 1])
        } else {
            bind.ip()
        };
        Ok(CastRelay {
            base,
            token,
            port,
            wake_addr: SocketAddr::new(wake_ip, port),
            shutdown,
            accept_thread: Some(accept_thread),
        })
    }

    /// The relay URL for an upstream target — what the TV is handed.
    pub fn url_for(&self, target_url: &str) -> String {
        proxy_url(&self.base, target_url)
    }

    /// `http://<lan-ip>:<port>/r/<token>` (no trailing slash).
    pub fn base(&self) -> &str {
        &self.base
    }

    /// The path token gating this relay (diagnostics/tests).
    pub fn token(&self) -> &str {
        &self.token
    }

    /// The bound port (diagnostics/tests).
    pub fn port(&self) -> u16 {
        self.port
    }

    /// Stop the relay and wait until the accept thread has exited and
    /// the port is closed. Idempotent via `Drop` (stopping twice is a
    /// no-op because the join handle is taken).
    pub fn stop(mut self) {
        self.shutdown_and_join();
    }

    fn shutdown_and_join(&mut self) {
        if let Some(thread) = self.accept_thread.take() {
            self.shutdown.store(true, Ordering::SeqCst);
            // Wake the blocking accept() so the loop sees the flag. A
            // failed wakeup connect means the listener is already gone,
            // which is the state we want anyway.
            let _ = TcpStream::connect_timeout(&self.wake_addr, Duration::from_secs(2));
            let _ = thread.join();
        }
    }
}

impl Drop for CastRelay {
    fn drop(&mut self) {
        self.shutdown_and_join();
    }
}

/// The local IP the OS would use to reach `tv_ip`, via the UDP-connect
/// trick: bind an ephemeral UDP socket, `connect` it toward the TV (no
/// packet is sent by `connect` itself, and nothing needs to be received),
/// then read back the local address the routing table picked. This
/// chooses the right interface on a multi-homed PC (Ethernet vs Wi-Fi vs
/// VPN) without enumerating adapters — and without a new dependency.
///
/// Errors are clean strings, never panics: an unparsable `tv_ip`, a
/// sandbox that blocks UDP (this VM does — `connect` fails with EPERM),
/// or no route to the TV all come back as `Err`, and the caller falls
/// back to casting the bare URL.
pub fn lan_ip_for(tv_ip: &str) -> Result<IpAddr, String> {
    let tv: IpAddr = tv_ip
        .parse()
        .map_err(|_| format!("not an IP address: {tv_ip}"))?;
    let bind: SocketAddr = if tv.is_ipv6() {
        SocketAddr::from(([0u16; 8], 0))
    } else {
        SocketAddr::from(([0, 0, 0, 0], 0))
    };
    let socket = UdpSocket::bind(bind)
        .map_err(|e| format!("could not open a UDP socket to find the LAN address: {e}"))?;
    // 8009 is the Cast port; any port works for route selection, but the
    // real one keeps the intent obvious.
    socket
        .connect(SocketAddr::new(tv, crate::cast::CAST_PORT))
        .map_err(|e| format!("no route to the TV at {tv_ip} to pick a LAN address from: {e}"))?;
    let local = socket
        .local_addr()
        .map_err(|e| format!("could not read the local address toward {tv_ip}: {e}"))?
        .ip();
    if local.is_unspecified() {
        return Err(format!("the OS picked no LAN address toward {tv_ip}"));
    }
    Ok(local)
}

/// A fresh 128-bit token as 32 lowercase hex chars.
///
/// On Unix this reads `/dev/urandom` (a real CSPRNG). Windows has no
/// `/dev/urandom` and this crate takes no new dependency for one call,
/// so there — and if the urandom read ever fails — the fallback hashes
/// the current time in nanoseconds, the process id, a process-wide
/// counter, and a stack address (ASLR) through splitmix64. Honest
/// assessment of the fallback: it is **not** a CSPRNG. The token only
/// gates a LAN listener that lives for one cast session, and an attacker
/// already on the LAN who can guess the cast start time to the
/// nanosecond and the pid/address bits could in principle narrow the
/// search — but they would also have to do it inside that one session,
/// against a 404 that confirms nothing. If that ever stops being
/// acceptable, the fix is a `getrandom`-style dependency, not a cleverer
/// hash.
fn generate_token() -> String {
    let mut bytes = [0u8; 16];
    if !fill_from_urandom(&mut bytes) {
        fill_from_fallback_hash(&mut bytes);
    }
    let mut out = String::with_capacity(32);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

#[cfg(unix)]
fn fill_from_urandom(bytes: &mut [u8; 16]) -> bool {
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(bytes))
        .is_ok()
}

#[cfg(not(unix))]
fn fill_from_urandom(_bytes: &mut [u8; 16]) -> bool {
    false
}

fn fill_from_fallback_hash(bytes: &mut [u8; 16]) {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let counter = COUNTER.fetch_add(1, Ordering::SeqCst);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let pid = u64::from(std::process::id());
    // A stack address: ASLR makes this differ per run. Only its bits are
    // mixed in; nothing is dereferenced.
    let marker = 0u8;
    let addr = &marker as *const u8 as usize as u64;
    let mut state = nanos
        ^ pid.wrapping_mul(0x9E37_79B9_7F4A_7C15)
        ^ counter.wrapping_mul(0xBF58_476D_1CE4_E5B9)
        ^ addr.wrapping_mul(0x94D0_49BB_1331_11EB);
    for chunk in bytes.chunks_mut(8) {
        // splitmix64: one well-mixed 64-bit word per step.
        state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^= z >> 31;
        chunk.copy_from_slice(&z.to_le_bytes()[..chunk.len()]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::io::{BufRead, BufReader, Write};
    use std::sync::mpsc;

    /// Tiny loopback upstream (mirrors the fixture in `proxy.rs` tests):
    /// serves a playlist for `/hls/mid.m3u8` and segment bytes for
    /// anything else, reporting the headers of every request it sees.
    fn spawn_upstream() -> (u16, mpsc::Receiver<HashMap<String, String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for conn in listener.incoming() {
                let Ok(mut stream) = conn else { continue };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut first = String::new();
                let _ = reader.read_line(&mut first);
                let mut seen = HashMap::new();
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
                        seen.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
                    }
                }
                drop(reader);
                let _ = tx.send(seen);
                let (content_type, body): (&str, &[u8]) = if first.contains("/hls/mid.m3u8") {
                    (
                        "application/vnd.apple.mpegurl",
                        b"#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n#EXTINF:10,\nseg0.ts\n",
                    )
                } else {
                    ("video/mp2t", b"relay-segment-bytes")
                };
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

    fn start_loopback_relay(headers: Arc<MediaHeaders>) -> CastRelay {
        CastRelay::start_on(
            SocketAddr::from(([127, 0, 0, 1], 0)),
            IpAddr::from([127, 0, 0, 1]),
            headers,
        )
        .expect("loopback relay starts")
    }

    #[test]
    fn relay_serves_playlist_with_token_urls_and_forwards_headers() {
        let (up_port, seen_rx) = spawn_upstream();
        let headers = Arc::new(MediaHeaders::new());
        let mut stored = HashMap::new();
        stored.insert("Referer".to_string(), "https://anifam.net/".to_string());
        stored.insert("User-Agent".to_string(), "RelayTestUA/1".to_string());
        headers.set(&format!("127.0.0.1:{up_port}"), stored);
        let relay = start_loopback_relay(headers);

        // The TV's first fetch: the playlist, through the relay URL.
        let playlist_target = format!("http://127.0.0.1:{up_port}/hls/mid.m3u8");
        let client = reqwest::blocking::Client::new();
        let res = client.get(relay.url_for(&playlist_target)).send().unwrap();
        assert_eq!(res.status().as_u16(), 200);
        let text = res.text().unwrap();
        let token = relay.token();
        assert!(
            text.contains(&format!(
                "/r/{token}/media?u=http%3A%2F%2F127.0.0.1%3A{up_port}%2Fhls%2Fseg0.ts"
            )),
            "segment rewritten to a token relay URL: {text}"
        );
        assert!(
            text.contains(&format!("URI=\"http://127.0.0.1:{}/r/{token}/media?u=http%3A%2F%2F127.0.0.1%3A{up_port}%2Fhls%2Fkey.bin\"", relay.port())),
            "key rewritten to a token relay URL: {text}"
        );
        let seen = seen_rx.recv().unwrap();
        assert_eq!(
            seen.get("referer").map(String::as_str),
            Some("https://anifam.net/")
        );
        assert_eq!(
            seen.get("user-agent").map(String::as_str),
            Some("RelayTestUA/1")
        );

        // The TV's second fetch: follow the rewritten segment URL from
        // the playlist verbatim, as a real receiver would.
        let segment_url = text
            .lines()
            .find(|l| l.contains("seg0.ts"))
            .expect("rewritten segment line")
            .trim()
            .to_string();
        let res = client.get(&segment_url).send().unwrap();
        assert_eq!(res.status().as_u16(), 200);
        assert_eq!(res.bytes().unwrap().as_ref(), b"relay-segment-bytes");
        let seen = seen_rx.recv().unwrap();
        assert_eq!(
            seen.get("referer").map(String::as_str),
            Some("https://anifam.net/"),
            "stored headers forwarded for the segment too"
        );
    }

    #[test]
    fn relay_rejects_wrong_or_missing_token_with_404() {
        let (up_port, _seen_rx) = spawn_upstream();
        let relay = start_loopback_relay(Arc::new(MediaHeaders::new()));
        let client = reqwest::blocking::Client::new();
        let target = format!("http://127.0.0.1:{up_port}/hls/mid.m3u8");
        let encoded = url::form_urlencoded::byte_serialize(target.as_bytes()).collect::<String>();

        // Wrong token.
        let wrong = format!(
            "http://127.0.0.1:{}/r/00000000000000000000000000000000/media?u={encoded}",
            relay.port()
        );
        assert_eq!(client.get(&wrong).send().unwrap().status().as_u16(), 404);
        // No token at all (the loopback-proxy shape).
        let bare = format!("http://127.0.0.1:{}/media?u={encoded}", relay.port());
        assert_eq!(client.get(&bare).send().unwrap().status().as_u16(), 404);
        // Right token but not a GET.
        let res = client.post(relay.url_for(&target)).send().unwrap();
        assert_eq!(res.status().as_u16(), 404);
        // And the right token still works after the rejections.
        let res = client.get(relay.url_for(&target)).send().unwrap();
        assert_eq!(res.status().as_u16(), 200);
    }

    #[test]
    fn relay_stop_closes_the_port() {
        let relay = start_loopback_relay(Arc::new(MediaHeaders::new()));
        let addr = SocketAddr::from(([127, 0, 0, 1], relay.port()));
        assert!(
            TcpStream::connect_timeout(&addr, Duration::from_secs(2)).is_ok(),
            "relay accepts while running"
        );
        relay.stop();
        assert!(
            TcpStream::connect_timeout(&addr, Duration::from_secs(2)).is_err(),
            "connecting after stop must fail — the listener is gone"
        );
    }

    #[test]
    fn relay_drop_closes_the_port() {
        let addr = {
            let relay = start_loopback_relay(Arc::new(MediaHeaders::new()));
            SocketAddr::from(([127, 0, 0, 1], relay.port()))
        };
        assert!(
            TcpStream::connect_timeout(&addr, Duration::from_secs(2)).is_err(),
            "dropping the relay closes the port"
        );
    }

    #[test]
    fn token_is_32_hex_chars_and_fresh_each_time() {
        let a = generate_token();
        let b = generate_token();
        assert_eq!(a.len(), 32);
        assert!(a
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert_ne!(a, b, "each relay start gets a fresh token");
    }

    /// The sandbox blocks UDP, a real LAN does not: either outcome is
    /// acceptable here, but it must be a clean `Ok`/`Err`, never a panic
    /// or a hang.
    #[test]
    fn lan_ip_for_never_panics() {
        match lan_ip_for("192.168.1.42") {
            Ok(ip) => assert!(!ip.is_unspecified(), "picked address is usable: {ip}"),
            Err(e) => assert!(!e.is_empty(), "error explains itself"),
        }
        assert!(lan_ip_for("not-an-ip").is_err());
        assert!(lan_ip_for("").is_err());
    }
}
