#!/bin/sh
# Safely upgrades `com.peartube.receiver` on an Android TV device in place.
#   sh android/deploy-tv.sh <apk-path> [adb-serial]
# Verifies the release signer via android/check-signer.sh, never runs `adb uninstall`
# or `pm clear`, and installs strictly with `adb -s <serial> install -r` so saved
# provider API keys (`external-providers.json`) and app data are preserved.
set -eu

if [ $# -lt 1 ] || [ $# -gt 2 ]; then
  echo "usage: sh android/deploy-tv.sh <apk-path> [adb-serial]" >&2
  exit 2
fi

apk="$1"
serial="${2:-${ANDROID_SERIAL:-}}"
script_dir=$(cd "$(dirname "$0")" && pwd)

if [ ! -f "$apk" ]; then
  echo "deploy-tv: APK not found: $apk" >&2
  exit 1
fi

command -v adb >/dev/null 2>&1 || { echo "deploy-tv: adb not found on PATH" >&2; exit 1; }

# 1. Verify the APK carries the PearTube release signing certificate before touching any device.
sh "$script_dir/check-signer.sh" "$apk"

# 2. Resolve an explicit ADB serial; never guess when multiple devices are connected.
if [ -z "$serial" ]; then
  connected=$(adb devices | awk 'NR > 1 && $2 == "device" { print $1 }')
  count=$(printf '%s\n' "$connected" | sed '/^$/d' | wc -l | tr -d ' ')
  if [ "$count" -eq 1 ]; then
    serial=$(printf '%s\n' "$connected" | sed '/^$/d')
  elif [ "$count" -eq 0 ]; then
    echo "deploy-tv: no connected ADB devices found; pass [adb-serial]" >&2
    exit 1
  else
    echo "deploy-tv: multiple ADB devices connected; pass an explicit [adb-serial]:" >&2
    printf '%s\n' "$connected" >&2
    exit 2
  fi
fi

# 3. In-place upgrade only (`install -r`): never uninstall or clear app data.
echo "deploy-tv: installing in place to $serial (preserving app data and provider keys)..."
if ! out=$(adb -s "$serial" install -r "$apk" 2>&1); then
  printf '%s\n' "$out" >&2
  case "$out" in
    *INSTALL_FAILED_UPDATE_INCOMPATIBLE*|*INSTALL_PARSE_FAILED_INCONSISTENT_CERTIFICATES*)
      echo "deploy-tv: refusing to uninstall or clear app data — the installed app uses a different signing key." >&2
      ;;
  esac
  exit 1
fi
printf '%s\n' "$out"
