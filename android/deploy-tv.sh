#!/bin/sh
# Safely upgrades an existing `com.peartube.receiver` install on an Android TV device in place.
#   sh android/deploy-tv.sh <apk-path> <adb-serial>
# Requires an explicit ADB serial (never auto-selects a device or trusts ambient ANDROID_SERIAL),
# verifies the APK package is `com.peartube.receiver` and release-signed via android/check-signer.sh,
# verifies the target reports `tv` in ro.build.characteristics and already has com.peartube.receiver
# installed, never runs `adb uninstall` or `pm clear`, and installs strictly via `adb -s <serial> install -r`.
set -eu

if [ $# -ne 2 ] || [ -z "$1" ] || [ -z "$2" ]; then
  echo "usage: sh android/deploy-tv.sh <apk-path> <adb-serial>" >&2
  exit 2
fi

apk="$1"
serial="$2"
expected_pkg="com.peartube.receiver"
script_dir=$(cd "$(dirname "$0")" && pwd)

if [ ! -f "$apk" ]; then
  echo "deploy-tv: APK not found: $apk" >&2
  exit 1
fi

command -v adb >/dev/null 2>&1 || { echo "deploy-tv: adb not found on PATH" >&2; exit 1; }

# 1. Verify the APK manifest applicationId is strictly com.peartube.receiver.
: "${ANDROID_HOME:=$HOME/Library/Android/sdk}"
build_tools=$(ls -d "$ANDROID_HOME"/build-tools/* 2>/dev/null | sort -V | tail -n 1 || true)
apk_pkg=""
if [ -n "$build_tools" ] && [ -x "$build_tools/aapt2" ]; then
  apk_pkg=$("$build_tools/aapt2" dump packagename "$apk" | tr -d '\r')
elif command -v aapt2 >/dev/null 2>&1; then
  apk_pkg=$(aapt2 dump packagename "$apk" | tr -d '\r')
elif [ -n "$build_tools" ] && [ -x "$build_tools/aapt" ]; then
  apk_pkg=$("$build_tools/aapt" dump badging "$apk" | sed -n "s/^package: name='\([^']*\)'.*/\1/p" | head -n 1 | tr -d '\r')
elif command -v apkanalyzer >/dev/null 2>&1; then
  apk_pkg=$(apkanalyzer manifest application-id "$apk" | tr -d '\r')
else
  echo "deploy-tv: cannot verify APK package (aapt2, aapt, or apkanalyzer not found)" >&2
  exit 1
fi

if [ "$apk_pkg" != "$expected_pkg" ]; then
  echo "deploy-tv: refusing APK with package '$apk_pkg' (expected '$expected_pkg')" >&2
  exit 1
fi

# 2. Verify the APK carries the PearTube release signing certificate before touching any device.
sh "$script_dir/check-signer.sh" "$apk"

# 3. Verify the explicit ADB serial is online (capture adb devices errors before parsing).
if ! devices_out=$(adb devices 2>&1); then
  printf '%s\n' "$devices_out" >&2
  echo "deploy-tv: adb devices failed" >&2
  exit 1
fi
if ! printf '%s\n' "$devices_out" | awk -v target="$serial" 'NR > 1 && $1 == target && $2 == "device" { found = 1 } END { exit(found ? 0 : 1) }'; then
  echo "deploy-tv: target '$serial' is not an online ADB device" >&2
  exit 1
fi

# 4. Verify the target device is Android TV (refuse phones and non-TV devices).
if ! chars=$(adb -s "$serial" shell getprop ro.build.characteristics 2>&1); then
  printf '%s\n' "$chars" >&2
  echo "deploy-tv: failed to read ro.build.characteristics from '$serial'" >&2
  exit 1
fi
chars=$(printf '%s' "$chars" | tr -d '\r\n ')
case ",$chars," in
  *,tv,*) ;;
  *)
    echo "deploy-tv: refusing non-TV device '$serial' (ro.build.characteristics='$chars')" >&2
    exit 1
    ;;
esac

# 5. Upgrade-only guard: require com.peartube.receiver to already be installed on the target TV.
if ! installed_path=$(adb -s "$serial" shell pm path "$expected_pkg" 2>&1); then
  printf '%s\n' "$installed_path" >&2
  echo "deploy-tv: '$expected_pkg' is not installed on '$serial'; refusing first-install via upgrade-only deploy" >&2
  exit 1
fi
installed_path=$(printf '%s' "$installed_path" | tr -d '\r')
case "$installed_path" in
  package:*) ;;
  *)
    echo "deploy-tv: '$expected_pkg' is not installed on '$serial'; refusing first-install via upgrade-only deploy" >&2
    exit 1
    ;;
esac

# 6. In-place upgrade only (`install -r`): never uninstall or clear app data.
echo "deploy-tv: upgrading $expected_pkg in place on TV $serial (preserving app data and provider keys)..."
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
