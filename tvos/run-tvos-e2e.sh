#!/bin/sh
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
TVOS="$ROOT/tvos"
OUT="$TVOS/build/e2e"
SHOTS="$TVOS/build/e2e-screenshots"
RESULT="$OUT/PearTubeTV.xcresult"
SIM_NAME="PearTube Apple TV 4K"

mkdir -p "$OUT" "$SHOTS"
rm -rf "$RESULT"

echo "Generating PearTubeTV.xcodeproj..."
node "$TVOS/project.mjs"

SIM_ID=$(xcrun simctl list devices available | awk -F '[()]' -v name="$SIM_NAME" '$0 ~ name { print $2; exit }')
if [ -z "$SIM_ID" ]; then
  echo "Creating tvOS Simulator '$SIM_NAME'..."
  RUNTIME=$(xcrun simctl list runtimes | awk '/tvOS/ { print $NF; exit }')
  SIM_ID=$(xcrun simctl create "$SIM_NAME" "com.apple.CoreSimulator.SimDeviceType.Apple-TV-4K-3rd-generation-1080p" "$RUNTIME")
fi

echo "Target Apple TV Simulator: $SIM_NAME ($SIM_ID)"
xcrun simctl boot "$SIM_ID" 2>/dev/null || true
xcrun simctl bootstatus "$SIM_ID" -b

xcodebuild \
  -project "$TVOS/PearTubeTV.xcodeproj" \
  -scheme PearTubeTV \
  -destination "platform=tvOS Simulator,id=$SIM_ID" \
  -derivedDataPath "$TVOS/build/simulator" \
  -resultBundlePath "$RESULT" \
  -parallel-testing-enabled NO \
  test

echo "Exporting screenshots from $RESULT to $SHOTS..."
rm -f "$SHOTS"/*.png 2>/dev/null || true
xcrun xcresulttool export attachments --path "$RESULT" --output-path "$SHOTS" 2>/dev/null || true
echo "tvOS unit + UI E2E suite passed! Screenshots in: $SHOTS"
