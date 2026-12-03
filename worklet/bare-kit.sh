#!/bin/sh
# Build bare-kit 3.4 with QuickJS-NG (libqjsng) instead of V8 into worklet/vendor/bare-kit:
#
#   sh worklet/bare-kit.sh [target ...]
#
# Targets:
#   - darwin: bare-kit-rust static archive -> vendor/bare-kit/rust-darwin/libbare_kit.a
#   - ios-arm64 / ios-arm64-simulator: bare-kit-swift -> vendor/bare-kit/<target>/BareKit.framework
#   - Android ABIs (arm64-v8a, armeabi-v7a, x86_64, x86): bare-kit-kotlin -> vendor/bare-kit/android/<abi>/libbare-kit.so
#   - arm64-v8a-v8: bare-kit-kotlin on V8 (for TV receiver) -> vendor/bare-kit/android-v8/arm64-v8a/libbare-kit.so
#
# By default builds what this machine can: darwin on a Mac, plus arm64-v8a and
# arm64-v8a-v8 if the Android NDK is installed.
#
# Builds are cached by the hash of this script and any libqjsng/quickjs-ng patches.
# Needs git, npm, node 22.21+ or 24.9+, cmake 4+ and ninja; Xcode for Apple targets;
# and for Android the NDK from ANDROID_NDK_HOME or ANDROID_HOME.
set -eu

# Pinned commits:
#   bare-kit-rust   v0.1.0  (fetches bare-kit@3.4.0 -> bare@1.39.0)
#   bare-kit-swift  v2.5.1  (fetches bare-kit@3.4.0 -> bare@1.39.0)
#   bare-kit-kotlin v0.2.9  (fetches bare-kit@3.4.0 -> bare@1.39.0)
#   libqjsng        main    (fetches quickjs-ng/quickjs@0.18.0 + libjs)
BARE_KIT_RUST=26811eae6b0a8ddcd15683a920e8613f62e83e4c
BARE_KIT_SWIFT=2061ef8b749fa9646737ed44d0c8acc703c9dcb0
BARE_KIT_KOTLIN=9890aec2067123a40fea30c068c833e92b68cfef
BARE_KIT_KOTLIN_VERSION=0.2.9
BARE_KIT_KOTLIN_PREBUILDS_SHA256=b2a05cf94e0fcb3c8b2c55f86102d782ad0db091bb443143e5c1a104318c93f4
LIBQJSNG=9aa54ddf440edcadacacf6d8b28007821946beb6
LIBJS=905a61a710ad1fad46ce54bc265a6570dd3b2d03
QUICKJS_NG=d7215b0ad3fc2c562e8317fd9bca058fd4863804
CMAKE_PRELUDE=57f27f42a87a996cc9d2879cfe053e2e0c58e031
# bare-kit's minSdk, and the Android app's (android/app/build.gradle.kts).
API=29

cd "$(dirname "$0")"
here=$PWD
case "$(uname)" in
  Darwin) cache="$HOME/Library/Caches/peartube"; sdk="${ANDROID_HOME:-$HOME/Library/Android/sdk}" ;;
  *) cache="${XDG_CACHE_HOME:-$HOME/.cache}/peartube"; sdk="${ANDROID_HOME:-$HOME/Android/Sdk}" ;;
esac
ndk="${ANDROID_NDK_HOME:-$(ls -d "$sdk"/ndk/* 2>/dev/null | sort -V | tail -n 1)}"
if [ $# -eq 0 ]; then
  if [ "$(uname)" = Darwin ]; then set -- darwin; fi
  if [ -n "$ndk" ]; then
    set -- arm64-v8a arm64-v8a-v8 "$@"
  else
    echo "No Android NDK (ANDROID_NDK_HOME, or $sdk/ndk): not building for Android"
  fi
  if [ $# -eq 0 ]; then echo "Nothing to build: install the Android NDK, or run this on a Mac" >&2; exit 1; fi
fi
for target in "$@"; do
  case $target in
    arm64-v8a | armeabi-v7a | x86_64 | x86 | arm64-v8a-v8) ;;
    darwin | ios-arm64 | ios-arm64-simulator) [ "$(uname)" = Darwin ] || { echo "$target builds only on a Mac" >&2; exit 1; } ;;
    *) echo "Unknown target $target: an Android ABI, arm64-v8a-v8, darwin, ios-arm64, or ios-arm64-simulator" >&2; exit 1 ;;
  esac
done

patch_hash() {
  cat bare-kit.sh
  for p in patches/libqjsng-*.patch patches/quickjs-ng-*.patch; do
    if [ -f "$p" ]; then cat "$p"; fi
  done
  echo "$BARE_KIT_RUST $BARE_KIT_SWIFT $BARE_KIT_KOTLIN $LIBQJSNG $LIBJS $QUICKJS_NG $CMAKE_PRELUDE"
}
key=$(patch_hash | shasum -a 256 | cut -c1-16)
out="$cache/bare-kit-qjsng-$key"
# Resolved /tmp (/private/tmp on macOS) keeps personal home paths out of __FILE__
# strings and prevents relative module path drift inside bare-kit's bundle step.
work="$(cd /tmp && pwd -P)/peartube-bare-kit-$key"

fetch() {
  mkdir -p "$3"
  git -C "$3" init -q
  git -C "$3" fetch -q --depth 1 "https://github.com/$1.git" "$2"
  git -C "$3" checkout -q FETCH_HEAD
}

sources() {
  [ -f "$work/src/ready" ] && return
  node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a === 22 && b >= 21 || a === 24 && b >= 9 || a > 24 ? 0 : 1)' ||
    { echo "Building bare-kit needs node 22.21+ or 24.9+, not $(node -v)" >&2; exit 1; }
  rm -rf "$work/src"
  fetch holepunchto/bare-kit-rust $BARE_KIT_RUST "$work/src/bare-kit-rust"
  fetch holepunchto/bare-kit-kotlin $BARE_KIT_KOTLIN "$work/src/bare-kit-kotlin"
  fetch holepunchto/bare-kit-swift $BARE_KIT_SWIFT "$work/src/bare-kit-swift"
  fetch holepunchto/libqjsng $LIBQJSNG "$work/src/libqjsng"
  fetch holepunchto/libjs $LIBJS "$work/src/libjs"
  fetch quickjs-ng/quickjs $QUICKJS_NG "$work/src/quickjs-ng"
  fetch holepunchto/cmake-prelude $CMAKE_PRELUDE "$work/src/cmake-prelude"
  for dir in bare-kit-rust bare-kit-kotlin bare-kit-swift libqjsng; do
    (cd "$work/src/$dir" && npm install --ignore-scripts --no-audit --no-fund --loglevel=error)
  done
  # libjs only attaches headers/exports when TARGET js exists (provided by libqjsng); reuse libqjsng's
  # cmake modules and ensure cmake-prelude v0.1.16 (add_library_exports for bare@1.39.0) is used everywhere.
  mkdir -p "$work/src/libjs/node_modules" "$work/src/libjs-cmake"
  cp -R "$work/src/libqjsng/node_modules/"* "$work/src/libjs/node_modules/"
  (cd "$work/src/libjs-cmake" && npm install --no-save --ignore-scripts --no-audit --no-fund --loglevel=error cmake-gn@^1.1.0 cmake-harden@^1.0.2)
  cp -R "$work/src/libjs-cmake/node_modules/"* "$work/src/libjs/node_modules/"
  for dir in bare-kit-kotlin libqjsng libjs; do
    rm -rf "$work/src/$dir/node_modules/cmake-prelude"
    cp -R "$work/src/cmake-prelude" "$work/src/$dir/node_modules/cmake-prelude"
  done
  # Apply libqjsng's own patches to QuickJS-NG in order, plus any local patches if present.
  for patch in "$work/src/libqjsng/patches/"*.patch; do
    if [ -f "$patch" ]; then git -C "$work/src/quickjs-ng" apply "$patch"; fi
  done
  for patch in "$here/patches/quickjs-ng-"*.patch; do
    if [ -f "$patch" ]; then git -C "$work/src/quickjs-ng" apply "$patch"; fi
  done
  for patch in "$here/patches/libqjsng-"*.patch; do
    if [ -f "$patch" ]; then git -C "$work/src/libqjsng" apply "$patch"; fi
  done
  touch "$work/src/ready"
}

engine=qjsng
build() {
  binding=$1
  target=$2
  name=$3
  shift 3
  log="$work/$name.log"
  if [ "$engine" = v8 ]; then
    echo "Building bare-kit on V8 for $name (log: $log)"
  else
    echo "Building bare-kit on QuickJS-NG (libqjsng) for $name (log: $log)"
    set -- "-DBARE_ENGINE=github:holepunchto/libqjsng#$LIBQJSNG" \
      "-DFETCHCONTENT_SOURCE_DIR_GITHUB+HOLEPUNCHTO+LIBQJSNG=$work/src/libqjsng" \
      "-DFETCHCONTENT_SOURCE_DIR_GITHUB+HOLEPUNCHTO+LIBJS=$work/src/libjs" \
      "-DFETCHCONTENT_SOURCE_DIR_GITHUB+QUICKJS-NG+QUICKJS=$work/src/quickjs-ng" "$@"
  fi
  { cmake -S "$work/src/$binding" -B "$work/$name" -G Ninja -DCMAKE_BUILD_TYPE=RelWithDebInfo \
      "$@" &&
    cmake --build "$work/$name" --target "$target" -j 4; } >"$log" 2>&1 ||
    { tail -n 40 "$log" >&2; echo "bare-kit build failed: $log" >&2; exit 1; }
}

# android <abi> <dir>: bare-kit-kotlin's libbare-kit.so (and libc++_shared.so)
# into vendor/bare-kit/<dir>/<abi>.
android() {
  case $1 in
    arm64-v8a) triple=aarch64-linux-android ;;
    armeabi-v7a) triple=arm-linux-androideabi ;;
    x86_64) triple=x86_64-linux-android ;;
    x86) triple=i686-linux-android ;;
  esac
  if [ ! -f "$out/$2/$1/libbare-kit.so" ]; then
    [ -f "$ndk/build/cmake/android.toolchain.cmake" ] ||
      { echo "Building for $1 needs the Android NDK: set ANDROID_NDK_HOME, or install it under $sdk/ndk" >&2; exit 1; }
    sources
    llvm=$(echo "$ndk"/toolchains/llvm/prebuilt/*)
    build bare-kit-kotlin bare_kit_kotlin_shared "$2-$1" "-DCMAKE_TOOLCHAIN_FILE=$ndk/build/cmake/android.toolchain.cmake" \
      "-DANDROID_ABI=$1" "-DANDROID_PLATFORM=android-$API"
    mkdir -p "$out/$2/$1.part"
    for lib in "$work/$2-$1/libbare-kit.so" "$llvm/sysroot/usr/lib/$triple/libc++_shared.so"; do
      "$llvm/bin/llvm-strip" --strip-unneeded -o "$out/$2/$1.part/${lib##*/}" "$lib"
    done
    mv "$out/$2/$1.part" "$out/$2/$1"
  fi
  mkdir -p "vendor/bare-kit/$2"
  rm -rf "vendor/bare-kit/$2/$1"
  cp -R "$out/$2/$1" "vendor/bare-kit/$2/$1"
}

# android_v8 <abi> <dir>: official stock V8 prebuild from bare-kit-kotlin (unpatched, SHA-256 verified)
# into vendor/bare-kit/<dir>/<abi>. bare@1.39.0's V8 prebuild uses Clang 22 libc++ headers which do
# not compile under NDK 29 (Clang 21), and TV needs no patches on V8.
android_v8() {
  case $1 in
    arm64-v8a) triple=aarch64-linux-android ;;
    armeabi-v7a) triple=arm-linux-androideabi ;;
    x86_64) triple=x86_64-linux-android ;;
    x86) triple=i686-linux-android ;;
  esac
  if [ ! -f "$out/$2/$1/libbare-kit.so" ]; then
    [ -f "$ndk/build/cmake/android.toolchain.cmake" ] ||
      { echo "Staging for $1 needs the Android NDK (libc++_shared.so): set ANDROID_NDK_HOME, or install it under $sdk/ndk" >&2; exit 1; }
    mkdir -p "$work"
    zip="$work/bare-kit-kotlin-v$BARE_KIT_KOTLIN_VERSION-prebuilds.zip"
    if [ ! -f "$zip" ]; then
      echo "Fetching bare-kit-kotlin v$BARE_KIT_KOTLIN_VERSION V8 prebuild for $1"
      curl -fsSL -o "$zip" "https://github.com/holepunchto/bare-kit-kotlin/releases/download/v$BARE_KIT_KOTLIN_VERSION/prebuilds.zip"
    fi
    got=$(shasum -a 256 "$zip" | awk '{print $1}')
    [ "$got" = "$BARE_KIT_KOTLIN_PREBUILDS_SHA256" ] ||
      { rm -f "$zip"; echo "bare-kit-kotlin prebuilds.zip SHA-256 mismatch: expected $BARE_KIT_KOTLIN_PREBUILDS_SHA256, got $got" >&2; exit 1; }
    llvm=$(echo "$ndk"/toolchains/llvm/prebuilt/*)
    mkdir -p "$out/$2/$1.part"
    unzip -p "$zip" "prebuilds/v8/android/$1/libbare-kit.so" > "$out/$2/$1.part/libbare-kit.so"
    [ -s "$out/$2/$1.part/libbare-kit.so" ] ||
      { rm -rf "$out/$2/$1.part"; echo "prebuilds/v8/android/$1/libbare-kit.so missing in prebuilds.zip" >&2; exit 1; }
    "$llvm/bin/llvm-strip" --strip-unneeded -o "$out/$2/$1.part/libc++_shared.so" "$llvm/sysroot/usr/lib/$triple/libc++_shared.so"
    mv "$out/$2/$1.part" "$out/$2/$1"
  fi
  mkdir -p "vendor/bare-kit/$2"
  rm -rf "vendor/bare-kit/$2/$1"
  cp -R "$out/$2/$1" "vendor/bare-kit/$2/$1"
}

# apple <name> <cmake flags...>: bare-kit-swift's BareKit.framework, installed
# so its Headers carry bare-kit.h.
apple() {
  name=$1
  shift
  if [ ! -d "$out/$name/BareKit.framework" ]; then
    sources
    build bare-kit-swift bare_kit_swift "$name" "$@"
    cmake --install "$work/$name" --prefix "$work/$name-install" >>"$work/$name.log" 2>&1
    mkdir -p "$out/$name.part"
    cp -R "$(find "$work/$name-install" -maxdepth 2 -name BareKit.framework -type d)" "$out/$name.part/"
    mv "$out/$name.part" "$out/$name"
  fi
  mkdir -p "vendor/bare-kit/$name"
  rm -rf "vendor/bare-kit/$name/BareKit.framework"
  cp -R "$out/$name/BareKit.framework" "vendor/bare-kit/$name/"
}

# rust_darwin <arch>: bare-kit-rust's static libbare_kit.a for macOS desktop.
rust_darwin() {
  arch=$1
  name="rust-darwin-$arch"
  if [ ! -f "$out/$name/libbare_kit.a" ]; then
    sources
    build bare-kit-rust bare_kit_rust "$name" "-DCMAKE_OSX_ARCHITECTURES=$arch" -DCMAKE_OSX_DEPLOYMENT_TARGET=13.0
    cmake --install "$work/$name" --prefix "$work/$name-install" >>"$work/$name.log" 2>&1
    mkdir -p "$out/$name.part"
    cp "$(find "$work/$name-install" -maxdepth 2 -name libbare_kit.a -type f)" "$out/$name.part/libbare_kit.a"
    mv "$out/$name.part" "$out/$name"
  fi
  mkdir -p "vendor/bare-kit/rust-darwin"
  cp "$out/$name/libbare_kit.a" "vendor/bare-kit/rust-darwin/libbare_kit.a"
}

for target in "$@"; do
  case $target in
    darwin)
      rust_darwin "$(uname -m)"
      ;;
    ios-arm64) apple ios-arm64 -DCMAKE_SYSTEM_NAME=iOS -DCMAKE_OSX_SYSROOT=iphoneos -DCMAKE_OSX_ARCHITECTURES=arm64 \
      -DCMAKE_OSX_DEPLOYMENT_TARGET=16.0 -DCMAKE_XCODE_ATTRIBUTE_CODE_SIGNING_ALLOWED=NO -DCMAKE_MACOSX_BUNDLE=OFF ;;
    ios-arm64-simulator) apple ios-arm64-simulator -DCMAKE_SYSTEM_NAME=iOS -DCMAKE_OSX_SYSROOT=iphonesimulator \
      -DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_OSX_DEPLOYMENT_TARGET=16.0 -DCMAKE_XCODE_ATTRIBUTE_CODE_SIGNING_ALLOWED=NO -DCMAKE_MACOSX_BUNDLE=OFF ;;
    arm64-v8a-v8) android_v8 arm64-v8a android-v8 ;;
    *) android "$target" android ;;
  esac
done
# Only the outputs are kept; sources and build trees are ~1 GB per target.
rm -rf "$work"
echo "bare-kit in worklet/vendor/bare-kit: $*"
