#!/usr/bin/env bash
# Builds the Android WebView shell with Gradle so AdMob and the consent SDK can link.
# Debug (default): android/out/fabric.apk, signed with the module debug key. Google test ads.
# Release: FABRIC_RELEASE=1 bash android/build.sh
#   Needs an existing FABRIC_KEYSTORE and FABRIC_KS_PASS_FILE. This script does not create a key.
#   Refuses Google's sample AdMob ids unless FABRIC_ALLOW_TEST_ADS=1.
set -euo pipefail
cd "$(dirname "$0")"
export ANDROID_HOME="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/android-sdk}}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
mkdir -p out

REL="${FABRIC_RELEASE:-}"
ARGS=()
if [ -n "${FABRIC_RELAY:-}" ]; then ARGS+=("-PfabricRelay=${FABRIC_RELAY}"); fi
if [ "$REL" = "1" ]; then
  KS="${FABRIC_KEYSTORE:-$HOME/.android/fabric-release/fabric-release.jks}"
  PASSFILE="${FABRIC_KS_PASS_FILE:-$(dirname "$KS")/storepass}"
  [ -f "$KS" ] || { echo "release keystore not found: $KS"; exit 1; }
  [ -f "$PASSFILE" ] || { echo "keystore password file not found: $PASSFILE"; exit 1; }
  export FABRIC_KEYSTORE="$KS"
  export FABRIC_KS_PASS_FILE="$PASSFILE"
  if [ "${FABRIC_ALLOW_TEST_ADS:-}" = "1" ]; then ARGS+=("-PfabricAllowTestAds=true"); fi
  ARGS+=("-PfabricRelease=true")
  ./gradlew :shell:assembleRelease --stacktrace "${ARGS[@]}"
  cp -f shell/build/outputs/apk/release/shell-release.apk out/fabric-release.apk
  echo "built android/out/fabric-release.apk"
else
  ./gradlew :shell:assembleDebug --stacktrace "${ARGS[@]}"
  cp -f shell/build/outputs/apk/debug/shell-debug.apk out/fabric.apk
  echo "built android/out/fabric.apk"
fi
