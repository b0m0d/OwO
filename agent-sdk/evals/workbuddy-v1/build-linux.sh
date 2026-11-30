#!/usr/bin/env bash
set -euo pipefail

export CARGO_HOME=/output/cache/cargo
export CARGO_TARGET_DIR=/output/cache/target
export CARGO_PROFILE_DEV_DEBUG=0
export CARGO_INCREMENTAL=0
export RUST_TEST_THREADS=1

printf 'OwO source commit=%s dirty=%s\n' "$OWO_EVAL_SOURCE_COMMIT" "$OWO_EVAL_SOURCE_DIRTY"
printf 'Builder libc: %s\n' "$(getconf GNU_LIBC_VERSION)"
printf 'Builder GCC: %s\n' "$(gcc -dumpfullversion)"
cd /sdk
# The Linux dependencies use the native archives selected by Cargo.lock.
# Windows onnxruntime.lib settings are never imported into this container.
cargo +1.97.1 build --locked --target x86_64-unknown-linux-gnu -j 1 -p owo-agent-cli --bin owo-agent
install -m 0755 "$CARGO_TARGET_DIR/x86_64-unknown-linux-gnu/debug/owo-agent" /result/owo-agent
/result/owo-agent --version
