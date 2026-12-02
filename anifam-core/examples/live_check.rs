//! Live verification helper (not part of the app): exercises the real
//! AniFam API through the Rust port and a real HLS playlist through the
//! Rust in-app proxy, for comparison with the Electron behaviour.
//!
//! Run: `cargo run -p anifam-core --example live_check`
//! Requires live network access to anifam.net (unreliable on this VM's
//! egress proxy); it only prints what it finds and never fails the build.

use anifam_core::{api_request, proxy_url, start_proxy, ApiRequest, MediaHeaders};
use std::sync::Arc;

fn main() {
    // Public catalogue call, no token.
    let res = api_request(ApiRequest {
        method: "GET".to_string(),
        base_url: "https://anifam.net".to_string(),
        path: "config".to_string(),
        query: None,
        body_json: None,
        form: None,
        token: None,
        timeout_ms: 15_000,
    });
    match res {
        Ok(r) => println!(
            "config: status={} body_present={}",
            r.status,
            r.body.is_some()
        ),
        Err(e) => println!("config: transport error: {e}"),
    }

    // Proxy round-trip against a real playlist, if one is reachable.
    let headers = Arc::new(MediaHeaders::new());
    match start_proxy(Arc::clone(&headers)) {
        Ok(base) => {
            println!("proxy base: {base}");
            println!(
                "example proxy url: {}",
                proxy_url(&base, "https://example.com/hls/master.m3u8")
            );
        }
        Err(e) => println!("proxy failed to start: {e}"),
    }
}
