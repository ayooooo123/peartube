#!/bin/sh
# Runs the codified Maestro E2E UI/UX suite against an Android TV device or emulator.
# Usage:
#   sh android/tv/maestro/run-tv-e2e.sh --serial <adb-serial> [--out <dir>] [--flow <file>]
set -eu

here=$(cd "$(dirname "$0")" && pwd)
serial=""
out="$here/../../build/tv-maestro-e2e"
flow="$here"

while [ $# -gt 0 ]; do
  case "$1" in
    --serial) shift; serial="$1" ;;
    --out) shift; out="$1" ;;
    --flow) shift; flow="$1" ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
  shift
done

if [ -z "$serial" ]; then
  echo "Usage: sh android/tv/maestro/run-tv-e2e.sh --serial <adb-serial> [--out <dir>]" >&2
  exit 2
fi

maestro_bin="${MAESTRO_BIN:-$(command -v maestro || echo "$HOME/.maestro/bin/maestro")}"
if [ ! -x "$maestro_bin" ]; then
  echo "Maestro CLI not found. Install from https://maestro.mobile.dev" >&2
  exit 1
fi

model=$(adb -s "$serial" shell getprop ro.product.model | tr -d '\r')
device=$(adb -s "$serial" shell getprop ro.product.device | tr -d '\r')
echo "Target ADB device: $serial (model=$model, device=$device)"

rm -rf "$out"
mkdir -p "$out"
adb -s "$serial" logcat -c || true

"$maestro_bin" test \
  --device "$serial" \
  --test-output-dir "$out" \
  --debug-output "$out/debug" \
  --flatten-debug-output \
  --format JUNIT \
  --output "$out/junit.xml" \
  "$flow"

crashes=$(adb -s "$serial" logcat -d -s AndroidRuntime:E | grep -E "FATAL EXCEPTION|com\.peartube\.receiver" || true)
if [ -n "$crashes" ]; then
  echo "FATAL CRASHES DETECTED IN LOGCAT:" >&2
  echo "$crashes" >&2
  exit 1
fi

echo "Maestro TV E2E passed. Artifacts and screenshots in: $out"
