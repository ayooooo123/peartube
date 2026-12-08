#!/bin/sh
# Compiles peartube-media's WASM engine (full + instant-start lite tier) into
# web/assets/peartube_web{,_lite}.wasm (+ .gz + .br).
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
mkdir -p "$ROOT/web/assets"
# Panic locations embed source paths; map the build machine's cargo home and checkout to fixed names.
REMAP="target.wasm32-unknown-unknown.rustflags=[\"--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo\", \"--remap-path-prefix=$ROOT=/peartube\"]"

WASM_OPT=""
if command -v wasm-opt >/dev/null 2>&1; then
  WASM_OPT="$(command -v wasm-opt)"
elif [ -x "$HOME/.local/bin/wasm-opt" ]; then
  WASM_OPT="$HOME/.local/bin/wasm-opt"
fi

compress_asset() {
  SRC="$1"
  gzip -9 -c "$SRC" > "${SRC}.gz"
  if command -v brotli >/dev/null 2>&1; then
    brotli -q 11 -f -o "${SRC}.br" "$SRC"
  elif command -v node >/dev/null 2>&1; then
    node -e 'const fs=require("fs"),z=require("zlib");const d=fs.readFileSync(process.argv[1]);fs.writeFileSync(process.argv[1]+".br",z.brotliCompressSync(d,{params:{[z.constants.BROTLI_PARAM_QUALITY]:11}}));' "$SRC"
  fi
}

optimize_wasm() {
  IN="$1"
  OUT="$2"
  LEVEL="$3"
  if [ -n "$WASM_OPT" ]; then
    "$WASM_OPT" "$LEVEL" \
      --enable-simd \
      --enable-bulk-memory \
      --enable-nontrapping-float-to-int \
      --enable-sign-ext \
      --enable-mutable-globals \
      --strip-debug \
      --strip-producers \
      "$IN" -o "$OUT"
  else
    cp "$IN" "$OUT"
  fi
}

# 1. Instant-start lite tier (primary containers/audio/subtitles, no software video decoders).
(cd "$ROOT/web" && cargo build --config "$ROOT/web/.cargo/config.toml" --config "$REMAP" --target wasm32-unknown-unknown --release --no-default-features --features lite)
optimize_wasm "$ROOT/web/target/wasm32-unknown-unknown/release/peartube_web.wasm" "$ROOT/web/assets/peartube_web_lite.wasm" "-Oz"
compress_asset "$ROOT/web/assets/peartube_web_lite.wasm"

# 2. Full engine (all 70+ peartube-media containers & software video/audio/subtitle decoders).
# Use -O3 here so hot software video decoders (compiled at opt-level=3) keep full speed while
# cold crates remain LLVM minsize (`"z"`).
(cd "$ROOT/web" && cargo build --config "$ROOT/web/.cargo/config.toml" --config "$REMAP" --target wasm32-unknown-unknown --release)
optimize_wasm "$ROOT/web/target/wasm32-unknown-unknown/release/peartube_web.wasm" "$ROOT/web/assets/peartube_web.wasm" "-O3"
compress_asset "$ROOT/web/assets/peartube_web.wasm"

# The pins this build came from; test/ui.e2e.js fails when web/Cargo.lock has moved on without a rebuild.
shasum -a 256 "$ROOT/web/Cargo.lock" | cut -d' ' -f1 > "$ROOT/web/assets/peartube_web.lock.sha256"
ls -lh "$ROOT/web/assets"/peartube_web*.wasm*
