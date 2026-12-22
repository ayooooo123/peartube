#!/bin/sh
# Build an unsigned IPA, or export an already signed iPhone product for AltStore/SideStore.
set -eu
cd "$(dirname "$0")/.."
if [ "$#" -gt 1 ]; then
  echo "Usage: sh ios/package.sh [path/to/signed/PearTube.app]" >&2
  exit 2
fi
version=$(node -p "require('./package.json').version")
ipa="$PWD/ios/build/PearTube-$version-ios-arm64.ipa"
rm -f "$ipa" # an earlier package must not pass for this one when a step below fails
if [ "$#" -eq 1 ]; then
  app=$1
  [ "$(plutil -extract CFBundleIdentifier raw -o - "$app/Info.plist")" = com.peartube.app.dev ]
  [ "$(plutil -extract DTPlatformName raw -o - "$app/Info.plist")" = iphoneos ]
  codesign --verify --deep --strict "$app"
else
  node ios/project.mjs
  xcodebuild -project ios/PearTube.xcodeproj -scheme PearTube \
    -configuration Release -destination 'generic/platform=iOS' \
    -derivedDataPath ios/build/device CODE_SIGNING_ALLOWED=NO build
  app=ios/build/device/Build/Products/Release-iphoneos/PearTube.app
fi
stage=ios/build/ipa
packaged="$stage/Payload/PearTube.app"
mkdir -p "$stage/Payload"
rm -rf "$packaged"
ditto --norsrc --noextattr "$app" "$packaged"
rm -f "$packaged/embedded.mobileprovision" "$packaged"/PlugIns/*.appex/embedded.mobileprovision
# The time of packaging in UTC as year.monthday.hourminute, so a later package always has a higher number. A commit
# count can go down: a branch has more commits than main has after its squash merge.
build=$(date -u '+%Y 1%m%d 1%H%M' | awk '{ printf "%d.%d.%d", $1, $2 - 10000, $3 - 10000 }')
for bundle in "$packaged" "$packaged"/PlugIns/*.appex; do
  # The signature does not survive the changes below. The sideloading tool signs the package again.
  if [ "$#" -eq 1 ]; then codesign --remove-signature "$bundle"; fi
  plutil -replace CFBundleVersion -string "$build" "$bundle/Info.plist"
  xcrun strip -S "$bundle/$(plutil -extract CFBundleExecutable raw -o - "$bundle/Info.plist")"
done
# ios/prepare.mjs strips the framework that we build, and the others are prebuilt. This checks every file.
node ios/check-package.mjs "$stage/Payload"
(cd "$stage" && COPYFILE_DISABLE=1 ditto -c -k --norsrc --noextattr --keepParent Payload "$ipa")
echo "PearTube $version build $build" >&2
echo "$ipa"
