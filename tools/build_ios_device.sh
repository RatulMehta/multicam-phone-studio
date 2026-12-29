#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
IOS_DIR="$ROOT_DIR/apps/ios"

export DEVELOPER_DIR="/Applications/Xcode.app/Contents/Developer"

cd "$IOS_DIR"
xcodegen generate
xcodebuild \
  -project MultiCamStudio.xcodeproj \
  -scheme MultiCamStudio \
  -sdk iphoneos \
  -configuration Debug \
  -derivedDataPath DerivedData \
  -allowProvisioningUpdates \
  build
