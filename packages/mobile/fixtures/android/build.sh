#!/usr/bin/env bash
set -euo pipefail

fixture_dir="$(cd "$(dirname "$0")" && pwd)"
android_sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
android_tools="$android_sdk/build-tools/35.0.1"
android_jar="$android_sdk/platforms/android-35/android.jar"
build_dir="$fixture_dir/build"
build_stage="$(mktemp -d "${TMPDIR:-/tmp}/qa-android-build.XXXXXX")"
trap 'rm -rf "$build_stage"' EXIT

for required in aapt2 d8 zipalign apksigner; do
    if [[ ! -x "$android_tools/$required" ]]; then
        printf 'Missing Android SDK tool: %s\n' "$android_tools/$required" >&2
        exit 1
    fi
done
if [[ ! -f "$android_jar" ]]; then
    printf 'Missing Android SDK platform: %s\n' "$android_jar" >&2
    exit 1
fi
for required in javac keytool zip; do
    command -v "$required" >/dev/null || { printf 'Missing build command: %s\n' "$required" >&2; exit 1; }
done

mkdir -p "$build_dir" "$build_stage/classes" "$build_stage/dex"
"$android_tools/aapt2" link --manifest "$fixture_dir/AndroidManifest.xml" \
    -I "$android_jar" -o "$build_stage/resources.apk"
javac --release 8 -classpath "$android_jar" \
    -d "$build_stage/classes" "$fixture_dir/src/com/example/qademo/MainActivity.java"
"$android_tools/d8" --lib "$android_jar" --min-api 26 \
    --output "$build_stage/dex" "$build_stage/classes/com/example/qademo/"*.class
cp "$build_stage/resources.apk" "$build_stage/unsigned.apk"
(cd "$build_stage/dex" && zip -q "$build_stage/unsigned.apk" classes.dex)
"$android_tools/zipalign" -f -p 4 "$build_stage/unsigned.apk" "$build_stage/aligned.apk"

# This generated key signs only the local synthetic demo. It is not a production key.
if [[ ! -f "$build_dir/demo.keystore" ]]; then
    keytool -genkeypair -keystore "$build_dir/demo.keystore" -storepass android \
        -keypass android -alias qa-demo -keyalg RSA -keysize 2048 -validity 3650 \
        -dname "CN=Local QA Demo, O=Synthetic Fixture, C=AU" >/dev/null 2>&1
fi
"$android_tools/apksigner" sign --ks "$build_dir/demo.keystore" \
    --ks-key-alias qa-demo --ks-pass pass:android --key-pass pass:android \
    --out "$build_stage/qa-demo.apk" "$build_stage/aligned.apk"
"$android_tools/apksigner" verify "$build_stage/qa-demo.apk"
cp "$build_stage/qa-demo.apk" "$build_dir/qa-demo.apk"
printf 'Built and signature-verified local demo APK: %s\n' "$build_dir/qa-demo.apk"
