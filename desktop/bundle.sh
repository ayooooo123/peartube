#!/bin/sh
# Builds PearTube.app into desktop/target/release: the release binary, with the
# P2P engine beside it in Contents/Frameworks, signed ad hoc.
#
#   sh desktop/bundle.sh          build it and print its path
#   sh desktop/bundle.sh --open   and open it
#   sh desktop/bundle.sh --zip    and zip it for a release, beside the app:
#                                 PearTube-<version>-macos-<arch>.zip
#   sh desktop/bundle.sh --engine rust   build it with the Rust engine
#   sh desktop/bundle.sh --engine rust --native-prebuilt <path>
#                                 link a prebuilt dylib file or directory
#                                 (or set PEARTUBE_NATIVE_PREBUILT)
#   sh desktop/bundle.sh --engine rust --static <stack-dir>
#                                 statically link peartube-native-ffi under one Fat LTO pass
#   sh desktop/bundle.sh --engine both --zip   build both JS and Rust release zips
# --engine picks the P2P engine: js (the Bare worklet: BareKit and its addon
# frameworks) or rust (the pinned peartube-native dylib, a prebuilt dylib when
# --native-prebuilt / PEARTUBE_NATIVE_PREBUILT is set, or static rlib when
# --static / PEARTUBE_NATIVE_STACK is set). The default is native.lock's
# engine.desktop. Set PEARTUBE_NIGHTLY_SIZE=1 (or --nightly-size) with the rust
# engine to rebuild std with panic=immediate-abort and -Z location-detail=none.
#
# The js engine needs `npm ci` at the repo root and `sh worklet/bare-kit.sh
# darwin` once; the rust engine needs sync-native.py's fetch (unless
# --native-prebuilt / PEARTUBE_NATIVE_PREBUILT is set), which cargo runs
# as part of the build.
#
# PEARTUBE_UPGRADE_LINK=pear://<drive> builds PearTube.app (not the receiver)
# with the Pear OTA updater, which follows that drive (desktop/src/update.rs):
# with either engine, its worklet and addon frameworks, which need `npm ci` and
# bare-kit.sh as the js engine does. Without a link the app has no updater.
# PEARTUBE_UPGRADE_BOOTSTRAP=<host:port,...> points the updater at a local
# testnet, for test builds only: --zip refuses it.
set -eu
orig_pwd="$PWD"
cd "$(dirname "$0")"
version=$(node -p 'require("../package.json").version')
host=darwin-$(uname -m | sed 's/x86_64/x64/')

engine="${PEARTUBE_ENGINE:-}"
static_stack="${PEARTUBE_NATIVE_STACK:-}"
native_prebuilt="${PEARTUBE_NATIVE_PREBUILT:-}"
native_local="${PEARTUBE_NATIVE_LOCAL:-}"
nightly_size="${PEARTUBE_NIGHTLY_SIZE:-0}"
receiver=0
action=""
self="./$(basename "$0")"
while [ $# -gt 0 ]; do
  case "$1" in
    --receiver) receiver=1 ;;
    --open|--zip) action="$1" ;;
    --nightly-size) nightly_size=1 ;;
    --static)
      shift
      [ $# -gt 0 ] || { echo "--static needs a peartube-native stack directory" >&2; exit 2; }
      static_stack="$1" ;;
    --native-prebuilt)
      shift
      [ $# -gt 0 ] || { echo "--native-prebuilt needs a dylib file or directory path" >&2; exit 2; }
      [ -n "$1" ] || { echo "--native-prebuilt needs a non-empty path" >&2; exit 2; }
      native_prebuilt="$1" ;;
    --engine)
      shift
      [ $# -gt 0 ] || { echo "--engine needs js, rust or both" >&2; exit 2; }
      engine="$1" ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
if [ -n "$native_prebuilt" ]; then
  case "$native_prebuilt" in
    /*) ;;
    "~/"*) native_prebuilt="$HOME/${native_prebuilt#\~/}" ;;
    *) native_prebuilt="$orig_pwd/$native_prebuilt" ;;
  esac
fi
if [ -n "$native_prebuilt" ] && [ -n "$static_stack" ]; then
  echo "--native-prebuilt / PEARTUBE_NATIVE_PREBUILT cannot be combined with --static / PEARTUBE_NATIVE_STACK" >&2
  exit 2
fi
if [ -n "$native_prebuilt" ] && [ -n "$native_local" ]; then
  echo "--native-prebuilt / PEARTUBE_NATIVE_PREBUILT cannot be combined with PEARTUBE_NATIVE_LOCAL" >&2
  exit 2
fi
[ -n "$engine" ] || engine=$(node -p 'JSON.parse(fs.readFileSync("../native.lock", "utf8")).engine.desktop')
case "$engine" in
  js|rust|both) ;;
  *) echo "--engine must be js, rust or both, not $engine" >&2; exit 2 ;;
esac
if [ -n "$native_prebuilt" ] && [ "$engine" != "js" ] && [ ! -e "$native_prebuilt" ]; then
  echo "--native-prebuilt path not found: $native_prebuilt" >&2
  exit 2
fi
if [ -n "${PEARTUBE_UPGRADE_BOOTSTRAP:-}" ] && [ "$action" = "--zip" ]; then
  echo "PEARTUBE_UPGRADE_BOOTSTRAP is for test builds: a release (--zip) follows the public DHT" >&2
  exit 2
fi
if [ "$engine" = "both" ]; then
  [ "$action" != "--open" ] || { echo "--open cannot open both engines at once" >&2; exit 2; }
  rec_arg=""
  [ "$receiver" = "1" ] && rec_arg="--receiver"
  PEARTUBE_NATIVE_STACK="" PEARTUBE_NATIVE_PREBUILT="" PEARTUBE_NIGHTLY_SIZE=0 sh "$self" $rec_arg --engine js ${action:+"$action"}
  if [ -n "$native_prebuilt" ]; then
    PEARTUBE_NATIVE_STACK="$static_stack" PEARTUBE_NIGHTLY_SIZE="$nightly_size" sh "$self" $rec_arg --engine rust --native-prebuilt "$native_prebuilt" ${action:+"$action"}
  else
    PEARTUBE_NATIVE_STACK="$static_stack" PEARTUBE_NIGHTLY_SIZE="$nightly_size" sh "$self" $rec_arg --engine rust ${action:+"$action"}
  fi
  exit 0
fi

if [ "$receiver" = "1" ]; then
  exe="PearTubeReceiver"
  bundle_id="com.peartube.receiver"
  bundle_name="PearTube Receiver"
else
  exe="PearTube"
  bundle_id="com.peartube.app"
  bundle_name="PearTube"
fi

# Panic messages name source files; write this machine's home directory as ~.
# Pass --target (normalizing macOS arm64 -> Rust aarch64) so CARGO_ENCODED_RUSTFLAGS
# applies only to the target binary and never strips symbols from host proc-macro
# dylibs. Set the macOS 13.0 floor via -mmacosx-version-min on the target link instead
# of exporting MACOSX_DEPLOYMENT_TARGET, which causes Xcode's strip on host proc-macro
# dylibs with chained fixups to emit a misaligned LINKEDIT string pool.
arch=$(uname -m | sed 's/^arm64$/aarch64/')
triple="$arch-apple-darwin"
us=$(printf '\037')
rustflags="-C${us}llvm-args=-vectorize-loops${us}-C${us}llvm-args=-vectorize-slp${us}-C${us}force-unwind-tables=no${us}-C${us}link-arg=-Wl,-dead_strip,-x${us}-C${us}link-arg=-mmacosx-version-min=13.0${us}--remap-path-prefix=$HOME/.cargo/git/checkouts/=${us}--remap-path-prefix=$HOME/.cargo/registry/src/=${us}--remap-path-prefix=$HOME=~"
rust_static=0
[ "$engine" = "rust" ] && [ -n "$static_stack" ] && rust_static=1
updater=0
[ -n "${PEARTUBE_UPGRADE_LINK:-}" ] && [ "$receiver" = "0" ] && updater=1
with_updater=""
[ "$updater" = "1" ] && with_updater=",updater"
# The worklets bare-kit runs, whose addon frameworks build.rs links into
# target/bare-addons/<worklets>/<host>: the js engine's and the updater's.
case "$engine$updater" in
  js0) worklets="worker" ;;
  js1) worklets="worker+updater" ;;
  rust1) worklets="updater" ;;
  *) worklets="" ;;
esac

built_bin="target/$triple/release/$exe"
if [ "$engine" = "rust" ]; then
  if [ "$rust_static" = "1" ]; then
    manifest=$(python3 static-manifest.py --desktop "$PWD" --stack "$static_stack" --out "$PWD/target/static-manifest")
    rustflags="$rustflags${us}--remap-path-prefix=$static_stack=~/src"
    built_bin="target/static/$triple/release/$exe"
  fi
  if [ "$nightly_size" = "1" ]; then
    rustflags="$rustflags${us}-Z${us}unstable-options${us}-C${us}panic=immediate-abort${us}-Z${us}location-detail=none"
    if [ "$rust_static" = "1" ]; then
      env -u MACOSX_DEPLOYMENT_TARGET PEARTUBE_DESKTOP_DIR="$PWD" CARGO_ENCODED_RUSTFLAGS="$rustflags" \
        cargo +nightly build --release --manifest-path "$manifest" --target-dir "$PWD/target/static" \
        --target "$triple" --bin "$exe" --no-default-features --features "engine-rust-static$with_updater" \
        -Z build-std=std,panic_abort -Z build-std-features=optimize_for_size \
        --config 'profile.release.build-override.opt-level=0' \
        --config 'profile.release.build-override.strip="none"'
    else
      env -u MACOSX_DEPLOYMENT_TARGET PEARTUBE_NATIVE_PREBUILT="$native_prebuilt" CARGO_ENCODED_RUSTFLAGS="$rustflags" \
        cargo +nightly build --release --target "$triple" --bin "$exe" --no-default-features --features "engine-rust$with_updater" \
        -Z build-std=std,panic_abort -Z build-std-features=optimize_for_size \
        --config 'profile.release.build-override.opt-level=0' \
        --config 'profile.release.build-override.strip="none"'
    fi
  elif [ "$rust_static" = "1" ]; then
    env -u MACOSX_DEPLOYMENT_TARGET PEARTUBE_DESKTOP_DIR="$PWD" CARGO_ENCODED_RUSTFLAGS="$rustflags" \
      cargo build --release --manifest-path "$manifest" --target-dir "$PWD/target/static" \
      --target "$triple" --bin "$exe" --no-default-features --features "engine-rust-static$with_updater" \
      --config 'profile.release.build-override.opt-level=0' \
      --config 'profile.release.build-override.strip="none"'
  else
    env -u MACOSX_DEPLOYMENT_TARGET PEARTUBE_NATIVE_PREBUILT="$native_prebuilt" CARGO_ENCODED_RUSTFLAGS="$rustflags" \
      cargo build --release --target "$triple" --bin "$exe" --no-default-features --features "engine-rust$with_updater" \
      --config 'profile.release.build-override.opt-level=0' \
      --config 'profile.release.build-override.strip="none"'
  fi
else
  env -u MACOSX_DEPLOYMENT_TARGET CARGO_ENCODED_RUSTFLAGS="$rustflags" \
    cargo build --release --target "$triple" --bin "$exe" --features "engine-js$with_updater" \
    --config 'profile.release.build-override.opt-level=0' \
    --config 'profile.release.build-override.strip="none"'
fi

stage="target/release/bundle-$engine"
app="$stage/$exe.app"
rm -rf "$stage"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Frameworks"
cp "$built_bin" "$app/Contents/MacOS/"
if [ "$engine" = "rust" ] && [ "$rust_static" = "0" ]; then
  # build.rs staged the library the build linked (pinned, local checkout, or prebuilt).
  lib="target/native/$host/libpeartube_native_ffi.dylib"
  [ -f "$lib" ] || { echo "$lib is missing: the rust build staged no library" >&2; exit 1; }
  cp "$lib" "$app/Contents/Frameworks/"
fi
if [ -n "$worklets" ]; then
  # bare-kit-rust links libbare_kit.a statically; only linked addon frameworks sit in Contents/Frameworks.
  cp -R "target/bare-addons/$worklets/$host/"*.framework "$app/Contents/Frameworks/"
fi
# The bundle loads its frameworks from Contents/Frameworks only: drop the
# build's absolute rpaths, as the binary records them.
bin="$app/Contents/MacOS/$exe"
otool -l "$bin" | sed -n 's/^ *path \(.*\) (offset [0-9]*)$/\1/p' | grep -v '^@' | while IFS= read -r rpath; do
  install_name_tool -delete_rpath "$rpath" "$bin"
done
# LSMinimumSystemVersion: the app's libraries are built for macOS 13, so it
# cannot load on older ones.
url_types=""
if [ "$receiver" = "0" ]; then
  url_types="  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key><string>com.peartube.uri</string>
      <key>CFBundleURLSchemes</key><array><string>peartube</string></array>
    </dict>
  </array>"
fi
cat > "$app/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>$exe</string>
  <key>CFBundleIdentifier</key><string>$bundle_id</string>
  <key>CFBundleName</key><string>$bundle_name</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSLocalNetworkUsageDescription</key><string>PearTube connects directly to peers on your network.</string>
$url_types
</dict>
</plist>
EOF
if [ "$engine" = "rust" ] && [ "$rust_static" = "0" ]; then
  codesign --force --sign - --timestamp=none "$app/Contents/Frameworks/libpeartube_native_ffi.dylib"
fi
if [ -n "$worklets" ]; then
  codesign --force --sign - --timestamp=none "$app/Contents/Frameworks/"*.framework
fi
codesign --force --sign - --timestamp=none "$app"
rm -rf "target/release/$exe.app"
ditto "$app" "target/release/$exe.app"

if [ "$action" = "--open" ]; then open "target/release/$exe.app"; fi
if [ "$action" = "--zip" ]; then
  suffix=""
  [ "$engine" = "rust" ] && suffix="-rust"
  zip="target/release/$exe-$version$suffix-macos-$(uname -m).zip"
  rm -f "$zip"
  # ditto keeps the bundle's symlinks and signatures, which zip(1) breaks.
  ditto -c -k --keepParent "$app" "$zip"
  echo "$zip"
fi
echo "target/release/$exe.app"
