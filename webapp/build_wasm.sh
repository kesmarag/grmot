#!/bin/bash
# Build web/grmot.wasm with Rust on this machine (rustup); without Rust use
# ./podman_build.sh, which builds it in a container.
set -e
cd "$(dirname "$0")/wasm"
rustup target add wasm32-unknown-unknown
cargo build --release --locked --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/grmot_wasm.wasm ../web/grmot.wasm
ls -l ../web/grmot.wasm
