#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/target}"
export NEXUS_TEST_DESKTOP_CONTRACT=1
shopt -s nullglob
for manifest in plugins/*/src/shared/Cargo.toml plugins/*/Cargo.toml; do
    cargo fmt --manifest-path "$manifest" --check
    cargo clippy --locked --manifest-path "$manifest" --all-targets -- -D warnings
    cargo test --locked --manifest-path "$manifest"
done
