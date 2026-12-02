//! Diff tests: the Rust port must reproduce the ORIGINAL Electron JS
//! behaviour on the cases recorded from the source files themselves.
//!
//! The cases live in `tests/cases/*.json`, produced by running the
//! verbatim `pickVariant` / `relink` / `callbackFrom` functions (extracted
//! from `~/workspace/anifam-redesign/src/downloads.js` and `src/main.js`)
//! under node — see `/tmp/record.mjs` (ephemeral; the JSON is the record).
//! Re-record with node if the Electron source changes, then re-run these
//! tests; a failure here is a behaviour difference, never a stale case.

use anifam_core::{callback_from, pick_variant, relink, AuthResult, DownloadJob};
use serde_json::Value;

fn load_cases(name: &str) -> Vec<Value> {
    let text = match name {
        "pick_variant" => include_str!("cases/pick_variant.json"),
        "relink" => include_str!("cases/relink.json"),
        "callback_from" => include_str!("cases/callback_from.json"),
        _ => unreachable!(),
    };
    serde_json::from_str(text).expect("case file parses")
}

#[test]
fn pick_variant_matches_recorded_js() {
    let cases = load_cases("pick_variant");
    assert!(!cases.is_empty());
    for case in &cases {
        let name = case["name"].as_str().unwrap_or("?");
        if case.get("error").is_some() {
            // The JS threw on this input; the Rust port skips unresolvable
            // variants instead (see downloads.rs notes) — no such case is
            // recorded at present, so this is a tripwire.
            panic!("recorded JS error case {name}: {}", case["error"]);
        }
        let got = pick_variant(
            case["master"].as_str().unwrap(),
            case["base_url"].as_str().unwrap(),
            case["quality"].as_u64().unwrap() as u32,
        );
        let expected = case["expected_url"].as_str().map(str::to_string);
        assert_eq!(got, expected, "pick_variant case {name}");
    }
}

#[test]
fn relink_matches_recorded_js() {
    let cases = load_cases("relink");
    assert!(!cases.is_empty());
    for case in &cases {
        let name = case["name"].as_str().unwrap_or("?");
        let (text, jobs) = relink(
            case["text"].as_str().unwrap(),
            case["media_url"].as_str().unwrap(),
        );
        assert_eq!(
            text,
            case["expected_text"].as_str().unwrap(),
            "relink text case {name}"
        );
        let expected_jobs: Vec<DownloadJob> = case["expected_jobs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|j| DownloadJob {
                url: j["url"].as_str().unwrap().to_string(),
                name: j["name"].as_str().unwrap().to_string(),
            })
            .collect();
        assert_eq!(jobs, expected_jobs, "relink jobs case {name}");
    }
}

#[test]
fn callback_from_matches_recorded_js() {
    let cases = load_cases("callback_from");
    assert!(!cases.is_empty());
    for case in &cases {
        let name = case["name"].as_str().unwrap_or("?");
        let got = callback_from(case["url"].as_str().unwrap());
        let expected = match &case["expected"] {
            Value::Null => None,
            Value::Object(obj) => Some(AuthResult {
                code: obj.get("code").and_then(Value::as_str).map(str::to_string),
                error: obj.get("error").and_then(Value::as_str).map(str::to_string),
            }),
            other => panic!("unexpected expected shape in case {name}: {other}"),
        };
        assert_eq!(got, expected, "callback_from case {name}");
    }
}
