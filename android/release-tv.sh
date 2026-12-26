#!/bin/sh
# Builds the signed Dumb TV Receiver APK(s) (`com.peartube.receiver`) into android/build/release-apk/.
#   sh android/release-tv.sh --engine js|rust|both
#   sh android/release-tv.sh --engine rust --abi armeabi-v7a
# `--abi armeabi-v7a` is Rust-only (the JS worklet builds arm64-v8a only) and consumes the pinned
# `android-armv7` FFI asset from native.lock (override with --native-prebuilt <path> or --native-local <checkout>).
# Gradle signs only when the script passes -Ppeartube.signRelease; every other Gradle run
# (help, debug, -Ppeartube.dev) reads no password.
# Signing and the signer check work as in release.sh.
set -eu

self="./$(basename "$0")"
cd "$(dirname "$0")"
engine="${PEARTUBE_ENGINE:-}"
native_local=""
native_prebuilt=""
abi="arm64-v8a"
while [ $# -gt 0 ]; do
  case "$1" in
    --engine) shift; [ $# -gt 0 ] || { echo "--engine needs js, rust or both" >&2; exit 2; }; engine="$1" ;;
    --native-local) shift; [ $# -gt 0 ] || { echo "--native-local needs a path" >&2; exit 2; }; native_local="$1" ;;
    --native-prebuilt) shift; [ $# -gt 0 ] || { echo "--native-prebuilt needs a path" >&2; exit 2; }; native_prebuilt="$1" ;;
    --abi) shift; [ $# -gt 0 ] || { echo "--abi needs arm64-v8a or armeabi-v7a" >&2; exit 2; }; abi="$1" ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
[ -n "$engine" ] || engine=$(node -p 'JSON.parse(fs.readFileSync("../native.lock", "utf8")).engine["android-tv"]')
case "$abi" in arm64-v8a|armeabi-v7a) ;; *) echo "--abi must be arm64-v8a or armeabi-v7a, not $abi" >&2; exit 2 ;; esac
if [ "$abi" = "armeabi-v7a" ] && [ "$engine" != "rust" ]; then
  echo "--abi armeabi-v7a is supported only with --engine rust (the JS worklet builds arm64-v8a only)" >&2
  exit 2
fi
if [ "$engine" = "both" ]; then
  sh "$self" --engine js --abi "$abi" ${native_local:+--native-local "$native_local"} ${native_prebuilt:+--native-prebuilt "$native_prebuilt"}
  sh "$self" --engine rust --abi "$abi" ${native_local:+--native-local "$native_local"} ${native_prebuilt:+--native-prebuilt "$native_prebuilt"}
  exit 0
fi
case "$engine" in js|rust) ;; *) echo "--engine must be js, rust or both, not $engine" >&2; exit 2 ;; esac
props="${GRADLE_USER_HOME:-$HOME/.gradle}/gradle.properties"
for key in keystore keyAlias; do
  grep -q "^peartube\.$key=" "$props" 2>/dev/null || { echo "peartube.$key is not set in $props" >&2; exit 1; }
done
for key in keystorePassword keyPassword; do
  grep -q "^peartube\.$key=" "$props" 2>/dev/null || security find-generic-password -s peartube-release -a "$key" >/dev/null 2>&1 \
    || { echo "peartube.$key is in neither $props nor the login Keychain (service peartube-release)" >&2; exit 1; }
done
if [ -x /usr/libexec/java_home ]; then JAVA_HOME=$(/usr/libexec/java_home -v 17); export JAVA_HOME; fi
: "${ANDROID_HOME:=$HOME/Library/Android/sdk}"
export ANDROID_HOME
version=$(node -p 'require("../package.json").version')

./gradlew --console=plain :tv:assembleRelease -Ppeartube.signRelease "-Ppeartube.engine=$engine" "-Ppeartube.abi=$abi" ${native_local:+"-Ppeartube.nativeLocal=$native_local"} ${native_prebuilt:+"-Ppeartube.nativePrebuilt=$native_prebuilt"}
mkdir -p build/release-apk
suffix=""
[ "$engine" = "rust" ] && suffix="-rust"
abi_tag="arm64"
[ "$abi" = "armeabi-v7a" ] && abi_tag="armv7"
out="build/release-apk/PearTubeReceiver-$version$suffix-$abi_tag.apk"
cp tv/build/outputs/apk/release/tv-release.apk "$out"
sh ./check-signer.sh "$out" || { rm -f "$out"; exit 1; }
echo "$out"
