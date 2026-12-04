#!/usr/bin/env bash
# verify-version.sh — guard against a mis-stamped release (v2.3.8 lesson).
#
# The app's displayed version AND the update checker's "current version" both
# come from env!("CARGO_PKG_VERSION") in src-tauri/src/main.rs, i.e. the
# [package] version in src-tauri/Cargo.toml. At tag v2.3.8, tauri.conf.json
# said 2.3.8 but Cargo.toml still said 2.3.7, so the released binary
# reported 2.3.7 and asked to update to 2.3.8 forever — and reinstalling
# could never fix it, because the binary itself was stamped 2.3.7.
#
# Usage:
#   bash scripts/verify-version.sh           # the three sources must agree
#   bash scripts/verify-version.sh v2.3.9    # ...and must match the tag
#
# Run this BEFORE pushing a release commit/tag. It is also meant to run in
# CI right after checkout (see .github/workflows/build.yml — the workflow
# file itself can only be changed via the GitHub web UI, not via the API).
set -euo pipefail

cd "$(dirname "$0")/.."

cargo_ver=$(awk '/^\[package\]/{p=1} p && /^version =/{gsub(/"/, "", $3); print $3; exit}' src-tauri/Cargo.toml)
conf_ver=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' src-tauri/tauri.conf.json | head -n 1)
lock_ver=$(awk '/name = "anifam-tauri"/{getline; print}' Cargo.lock | sed -n 's/^version = "\(.*\)"/\1/p')

echo "Cargo.toml:      $cargo_ver"
echo "tauri.conf.json: $conf_ver"
echo "Cargo.lock:      $lock_ver"

fail=0
if [ "$cargo_ver" != "$conf_ver" ]; then
  echo "MISMATCH: Cargo.toml ($cargo_ver) != tauri.conf.json ($conf_ver)"
  fail=1
fi
if [ "$cargo_ver" != "$lock_ver" ]; then
  echo "MISMATCH: Cargo.toml ($cargo_ver) != Cargo.lock ($lock_ver)"
  fail=1
fi

if [ $# -ge 1 ]; then
  tag="${1#v}"
  echo "tag:             $tag"
  if [ "$cargo_ver" != "$tag" ]; then
    echo "MISMATCH: stamped version ($cargo_ver) != tag ($tag)"
    fail=1
  fi
fi

if [ "$fail" -ne 0 ]; then
  echo "verify-version: FAILED — fix the versions before releasing."
  exit 1
fi
echo "verify-version: OK ($cargo_ver)"
