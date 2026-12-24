#!/bin/sh
# Compiles peartube-media's WASM engine (full, instant-start lite tier and on-demand video
# codec packs) into web/assets/peartube_web{,_lite,_h264,_h265,_vp9,_av1}.wasm (+ .gz + .br).
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
mkdir -p "$ROOT/web/assets"
# Panic locations embed source paths; map the build machine's cargo home and checkout to fixed names.
REMAP_COMMON="\"--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo\", \"--remap-path-prefix=$ROOT=/peartube\""

if command -v wasm-opt >/dev/null 2>&1; then
  WASM_OPT="$(command -v wasm-opt)"
elif [ -x "$HOME/.local/bin/wasm-opt" ]; then
  WASM_OPT="$HOME/.local/bin/wasm-opt"
else
  # Unoptimized output ships ~8-11% more raw bytes; refuse to write it.
  echo "web/build.sh: wasm-opt (binaryen) not found on PATH or in ~/.local/bin" >&2
  exit 1
fi
# The .br siblings come from brotli, else from Node's zlib; a build without either would leave stale .br files.
if ! command -v brotli >/dev/null 2>&1 && ! command -v node >/dev/null 2>&1; then
  echo "web/build.sh: neither brotli nor node found to write .wasm.br" >&2
  exit 1
fi

# When rust-src is installed, rebuild core/alloc/std with panic_immediate_abort + LTO.
# This strips panic formatting/tables/strings out of both raw code and data sections,
# cutting megabytes of uncompressed WASM and turning bounds checks into 1-byte `unreachable`.
SYSROOT="$(rustc --print sysroot 2>/dev/null || true)"
USE_BUILD_STD=0
if [ -n "$SYSROOT" ] && [ -d "$SYSROOT/lib/rustlib/src/rust/library" ]; then
  USE_BUILD_STD=1
fi

run_cargo_wasm() {
  PROFILE="$1"
  shift
  if [ "$USE_BUILD_STD" = "1" ]; then
    EXTRA_FLAGS="\"-Z\", \"location-detail=none\", \"-Z\", \"fmt-debug=none\", \"-Z\", \"merge-functions=trampolines\""
    if [ "$PROFILE" = "release-lite" ]; then
      # Keep explicit SIMD128 intrinsics active while avoiding auto-vectorization bloat in cold `z` crates.
      EXTRA_FLAGS="${EXTRA_FLAGS}, \"-C\", \"llvm-args=-vectorize-loops=0\", \"-C\", \"llvm-args=-vectorize-slp=0\""
    fi
    REMAP="target.wasm32-unknown-unknown.rustflags=[${REMAP_COMMON}, ${EXTRA_FLAGS}]"
    (cd "$ROOT/web" && RUSTC_BOOTSTRAP=1 cargo build \
      --config "$ROOT/web/.cargo/config.toml" \
      --config "$REMAP" \
      --config "profile.${PROFILE}.panic=\"immediate-abort\"" \
      -Z unstable-options \
      -Z panic-immediate-abort \
      -Z build-std=std,panic_abort \
      -Z build-std-features=optimize_for_size \
      --target wasm32-unknown-unknown \
      --profile "$PROFILE" \
      "$@")
  else
    REMAP="target.wasm32-unknown-unknown.rustflags=[${REMAP_COMMON}]"
    (cd "$ROOT/web" && cargo build \
      --config "$ROOT/web/.cargo/config.toml" \
      --config "$REMAP" \
      --target wasm32-unknown-unknown \
      --profile "$PROFILE" \
      "$@")
  fi
}

compress_asset() {
  SRC="$1"
  gzip -9 -n -c "$SRC" > "${SRC}.gz"
  if command -v brotli >/dev/null 2>&1; then
    brotli -q 11 -f -o "${SRC}.br" "$SRC"
  else
    node -e 'const fs=require("fs"),z=require("zlib");const d=fs.readFileSync(process.argv[1]);fs.writeFileSync(process.argv[1]+".br",z.brotliCompressSync(d,{params:{[z.constants.BROTLI_PARAM_QUALITY]:11}}));' "$SRC"
  fi
}

optimize_wasm() {
  IN="$1"
  OUT="$2"
  LEVEL="$3"
  EXTRA="${4:-}"
  # shellcheck disable=SC2086
  "$WASM_OPT" "$LEVEL" $EXTRA \
    --merge-similar-functions \
    --enable-simd \
    --enable-bulk-memory \
    --enable-nontrapping-float-to-int \
    --enable-sign-ext \
    --enable-mutable-globals \
    --strip-debug \
    --strip-producers \
    "$IN" -o "$OUT"
}

# 1. Instant-start lite tier (primary containers/audio/subtitles, no software video decoders).
run_cargo_wasm release-lite --no-default-features --features lite
optimize_wasm "$ROOT/web/target/wasm32-unknown-unknown/release-lite/peartube_web.wasm" "$ROOT/web/assets/peartube_web_lite.wasm" "-Oz" "--converge"
compress_asset "$ROOT/web/assets/peartube_web_lite.wasm"

# 2. On-demand video codec packs: lite + one common software video decoder family, loaded by the
#    worker when a stream needs software video decode instead of the full engine. Packs reuse the
#    lite profile; only the pack's own video decoder gets the full engine's opt-level, so software
#    decode runs as fast as it does in the full engine.
build_pack() {
  PACK="$1"
  FEATURE="$2"
  shift 2
  run_cargo_wasm release-lite --no-default-features --features "$FEATURE" "$@"
  optimize_wasm "$ROOT/web/target/wasm32-unknown-unknown/release-lite/peartube_web.wasm" "$ROOT/web/assets/peartube_web_${PACK}.wasm" "-Oz" "--converge"
  compress_asset "$ROOT/web/assets/peartube_web_${PACK}.wasm"
}
build_pack h264 video-h264 --config 'profile.release-lite.package.oxideav-h264.opt-level=3'
build_pack h265 video-h265 --config 'profile.release-lite.package.oxideav-h265.opt-level=3'
build_pack vp9 video-vp9 --config 'profile.release-lite.package.oxideav-vp8.opt-level="s"' --config 'profile.release-lite.package.oxideav-vp9.opt-level="s"'
build_pack av1 video-av1 --config 'profile.release-lite.package.oxideav-av1.opt-level="s"'

# 3. Full engine (all 70+ peartube-media containers & software video/audio/subtitle decoders).
# Keep hot software video decoders at O3 while cold crates + std stay LLVM minsize (`"z"`).
run_cargo_wasm release
optimize_wasm "$ROOT/web/target/wasm32-unknown-unknown/release/peartube_web.wasm" "$ROOT/web/assets/peartube_web.wasm" "-O3"
compress_asset "$ROOT/web/assets/peartube_web.wasm"

# The pins this build came from; test/ui.e2e.js fails when web/Cargo.lock has moved on without a rebuild.
shasum -a 256 "$ROOT/web/Cargo.lock" | cut -d' ' -f1 > "$ROOT/web/assets/peartube_web.lock.sha256"
# The sources and pins this build came from, and the files it wrote. test/web-wasm-inputs.test.js computes both
# hashes and fails when an input changed without a rebuild, or when the WASM is not the file this build wrote.
# Each line: sha256 over "<sha256>  <path>\n" per file, paths sorted bytewise, then the group name.
digest() { (cd "$ROOT" && LC_ALL=C sort | while IFS= read -r f; do shasum -a 256 "$f"; done) | shasum -a 256 | cut -d' ' -f1; }
{
  printf '%s  inputs\n' "$( (cd "$ROOT" && find web/src web/.cargo -type f; printf '%s\n' web/Cargo.toml web/Cargo.lock web/build.sh) | digest)"
  printf '%s  outputs\n' "$(for t in peartube_web peartube_web_lite peartube_web_h264 peartube_web_h265 peartube_web_vp9 peartube_web_av1; do for s in '' .br .gz; do echo "web/assets/$t.wasm$s"; done; done | digest)"
} > "$ROOT/web/assets/peartube_web.inputs.sha256"
ls -lh "$ROOT/web/assets"/peartube_web*.wasm*
