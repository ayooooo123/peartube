#!/bin/sh
# Proof branch only, never merged: runs every test binary, also after one fails.
exec cargo test --manifest-path desktop/Cargo.toml --lib --bins --no-fail-fast
