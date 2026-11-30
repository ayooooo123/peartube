#!/bin/sh
set -eu

PKG_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
TORRENT_DIR=${PEARTUBE_TORRENT_DIR:-$(CDPATH= cd -- "$PKG_DIR/../../../peartube-native-stack/peartube-torrent" && pwd)}
TARGET=${1:-}

if [ -z "$TARGET" ]; then
  UNAME_S=$(uname -s)
  UNAME_M=$(uname -m)
  case "$UNAME_S-$UNAME_M" in
    Darwin-arm64) TARGET="darwin-arm64" ;;
    Darwin-x86_64) TARGET="darwin-x64" ;;
    Linux-aarch64|Linux-arm64) TARGET="linux-arm64" ;;
    Linux-x86_64) TARGET="linux-x64" ;;
    *) echo "Unsupported host $UNAME_S-$UNAME_M; pass target explicitly" >&2; exit 1 ;;
  esac
fi

MODE=${2:-all}

if [ ! -f "$TORRENT_DIR/Cargo.toml" ]; then
  echo "peartube-torrent not found at $TORRENT_DIR" >&2
  exit 1
fi

case "$TARGET" in
  darwin-arm64) RUST_TARGET="aarch64-apple-darwin" ;;
  darwin-x64) RUST_TARGET="x86_64-apple-darwin" ;;
  ios-arm64) RUST_TARGET="aarch64-apple-ios" ;;
  ios-arm64-simulator) RUST_TARGET="aarch64-apple-ios-sim" ;;
  linux-arm64) RUST_TARGET="aarch64-unknown-linux-gnu" ;;
  linux-x64) RUST_TARGET="x86_64-unknown-linux-gnu" ;;
  android-arm64) RUST_TARGET="aarch64-linux-android" ;;
  node)
    UNAME_S=$(uname -s)
    UNAME_M=$(uname -m)
    case "$UNAME_S-$UNAME_M" in
      Darwin-arm64) TARGET="darwin-arm64"; RUST_TARGET="aarch64-apple-darwin" ;;
      Darwin-x86_64) TARGET="darwin-x64"; RUST_TARGET="x86_64-apple-darwin" ;;
      Linux-aarch64|Linux-arm64) TARGET="linux-arm64"; RUST_TARGET="aarch64-unknown-linux-gnu" ;;
      Linux-x86_64) TARGET="linux-x64"; RUST_TARGET="x86_64-unknown-linux-gnu" ;;
      *) echo "Unsupported host $UNAME_S-$UNAME_M" >&2; exit 1 ;;
    esac
    MODE="node"
    ;;
  *) echo "Unknown target: $TARGET" >&2; exit 1 ;;
esac

BUILD_DIR="$PKG_DIR/build-$TARGET"
CARGO_OUT="$PKG_DIR/target/cargo-prebuild"
STATIC_LIB="$CARGO_OUT/$RUST_TARGET/release/libpeartube_torrent.a"
PREBUILD_DIR="$PKG_DIR/prebuilds/$TARGET"

mkdir -p "$PREBUILD_DIR" "$CARGO_OUT"

# Strip local machine paths from panic messages
RUSTFLAGS_ENC="--remap-path-prefix=$HOME=/home/build"
RUSTFLAGS_ENC="$RUSTFLAGS_ENC\037--remap-path-prefix=$TORRENT_DIR=/peartube-torrent"

if [ "$TARGET" = "android-arm64" ]; then
  NDK_DIR=${ANDROID_NDK_HOME:-}
  if [ -z "$NDK_DIR" ] && [ -d "$HOME/Library/Android/sdk/ndk" ]; then
    NDK_DIR=$(ls -d "$HOME/Library/Android/sdk/ndk"/* 2>/dev/null | sort -V | tail -n 1 || true)
  fi
  if [ -z "$NDK_DIR" ] || [ ! -d "$NDK_DIR" ]; then
    echo "Android NDK not found; set ANDROID_NDK_HOME" >&2
    exit 1
  fi
  HOST_TAG=$(ls "$NDK_DIR/toolchains/llvm/prebuilt" | head -n 1)
  NDK_BIN="$NDK_DIR/toolchains/llvm/prebuilt/$HOST_TAG/bin"
  export CC_aarch64_linux_android="$NDK_BIN/aarch64-linux-android29-clang"
  export AR_aarch64_linux_android="$NDK_BIN/llvm-ar"
  export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$NDK_BIN/aarch64-linux-android29-clang"
  RUSTFLAGS_ENC="$RUSTFLAGS_ENC\037-Clink-arg=-Wl,-z,max-page-size=16384"
fi

echo "Building libpeartube_torrent.a for $RUST_TARGET..."
(
  cd "$TORRENT_DIR"
  CARGO_TARGET_DIR="$CARGO_OUT" \
  CARGO_ENCODED_RUSTFLAGS=$(printf "%b" "$RUSTFLAGS_ENC") \
  cargo rustc --lib --crate-type staticlib --features c-abi --release --target "$RUST_TARGET"
)

cp -f "$TORRENT_DIR/include/peartube_torrent.h" "$PKG_DIR/include/peartube_torrent.h"

build_bare() {
  CMAKE_BARE_DIR=${CMAKE_BARE_DIR:-}
  if [ -z "$CMAKE_BARE_DIR" ]; then
    for cand in \
      "$PKG_DIR/node_modules/cmake-bare" \
      "$PKG_DIR/../../node_modules/cmake-bare" \
      "$PKG_DIR/../../node_modules/peartube-ubit-bare/node_modules/cmake-bare" \
      "$PKG_DIR/../../node_modules/peartube-soulseek-bare/node_modules/cmake-bare"; do
      if [ -d "$cand" ]; then
        CMAKE_BARE_DIR="$cand"
        break
      fi
    done
  fi
  if [ -z "$CMAKE_BARE_DIR" ]; then
    echo "cmake-bare not found; run npm install in $PKG_DIR or set CMAKE_BARE_DIR" >&2
    exit 1
  fi

  EXTRA_CMAKE=""
  case "$TARGET" in
    darwin-arm64)
      EXTRA_CMAKE="-DCMAKE_OSX_ARCHITECTURES=arm64"
      ;;
    darwin-x64)
      EXTRA_CMAKE="-DCMAKE_OSX_ARCHITECTURES=x86_64"
      ;;
    ios-arm64)
      SDK_PATH=$(xcrun --sdk iphoneos --show-sdk-path)
      EXTRA_CMAKE="-DCMAKE_SYSTEM_NAME=iOS -DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_OSX_SYSROOT=$SDK_PATH -DCMAKE_OSX_DEPLOYMENT_TARGET=15.0"
      ;;
    ios-arm64-simulator)
      SDK_PATH=$(xcrun --sdk iphonesimulator --show-sdk-path)
      EXTRA_CMAKE="-DCMAKE_SYSTEM_NAME=iOS -DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_OSX_SYSROOT=$SDK_PATH -DCMAKE_OSX_DEPLOYMENT_TARGET=15.0"
      ;;
    android-arm64)
      EXTRA_CMAKE="-DCMAKE_TOOLCHAIN_FILE=$NDK_DIR/build/cmake/android.toolchain.cmake -DANDROID_ABI=arm64-v8a -DANDROID_PLATFORM=android-29 -DANDROID_STL=c++_shared"
      ;;
  esac

  echo "Configuring & building .bare addon for $TARGET..."
  rm -rf "$BUILD_DIR"
  cmake -S "$PKG_DIR" -B "$BUILD_DIR" -G Ninja \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_PREFIX_PATH="$CMAKE_BARE_DIR" \
    -DSKIP_CARGO_BUILD=ON \
    -DRUST_STATIC_LIB="$STATIC_LIB" \
    -DRUST_INCLUDE_DIR="$PKG_DIR/include" \
    $EXTRA_CMAKE
  cmake --build "$BUILD_DIR"

  if [ "$TARGET" = "darwin-arm64" ] || [ "$TARGET" = "darwin-x64" ]; then
    strip -x "$PREBUILD_DIR/peartube-torrent-bare.bare"
    codesign --force --sign - "$PREBUILD_DIR/peartube-torrent-bare.bare"
  fi
}

build_node() {
  NODE_INC=$(node -e "const p=require('path'),f=require('fs'),d=p.resolve(p.dirname(process.execPath),'../include/node');if(!f.existsSync(p.join(d,'node_api.h')))process.exit(1);console.log(d)")
  echo "Building Node-API .node addon for $TARGET (headers: $NODE_INC)..."
  case "$TARGET" in
    darwin-arm64|darwin-x64)
      ARCH_FLAG="-arch arm64"
      [ "$TARGET" = "darwin-x64" ] && ARCH_FLAG="-arch x86_64"
      clang -O2 -fPIC $ARCH_FLAG -DNAPI_VERSION=8 \
        -I"$NODE_INC" -I"$PKG_DIR/include" \
        -bundle -undefined dynamic_lookup \
        "$PKG_DIR/src/node_addon.c" "$STATIC_LIB" \
        -framework Security -framework CoreFoundation -liconv \
        -o "$PREBUILD_DIR/peartube-torrent-bare.node"
      strip -x "$PREBUILD_DIR/peartube-torrent-bare.node"
      codesign --force --sign - "$PREBUILD_DIR/peartube-torrent-bare.node"
      ;;
    linux-arm64|linux-x64)
      cc -O2 -fPIC -shared -DNAPI_VERSION=8 \
        -I"$NODE_INC" -I"$PKG_DIR/include" \
        "$PKG_DIR/src/node_addon.c" "$STATIC_LIB" \
        -lpthread -ldl -lm -Wl,--strip-debug \
        -o "$PREBUILD_DIR/peartube-torrent-bare.node"
      ;;
    *)
      echo "Node-API build skipped for cross target $TARGET"
      ;;
  esac
}

case "$MODE" in
  bare|--bare-only)
    build_bare
    ;;
  node|--node-only)
    build_node
    ;;
  all)
    build_bare
    case "$TARGET" in
      darwin-arm64|darwin-x64|linux-arm64|linux-x64)
        build_node
        ;;
    esac
    ;;
  *)
    echo "Unknown mode: $MODE (use all|bare|node)" >&2
    exit 1
    ;;
esac

echo "Built artifacts in $PREBUILD_DIR:"
ls -lh "$PREBUILD_DIR"
