#!/usr/bin/env bash
set -euo pipefail

project="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
sdk="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-}}"
if [[ -z "$sdk" ]]; then
    case "$(uname -s)" in
        Darwin) sdk="$HOME/Library/Android/sdk" ;;
        *) sdk="$HOME/Android/Sdk" ;;
    esac
fi
if [[ -n "${JAVA_HOME:-}" ]]; then
    export PATH="$JAVA_HOME/bin:$PATH"
fi

config="$project/app/build.gradle"
application_id="$(awk -F"'" '$1 ~ /^[[:space:]]*applicationId / {print $2}' "$config")"
compile_sdk="$(awk '$1 == "compileSdk" {print $2}' "$config")"
min_sdk="$(awk '$1 == "minSdk" {print $2}' "$config")"
target_sdk="$(awk '$1 == "targetSdk" {print $2}' "$config")"
version_code="$(awk '$1 == "versionCode" {print $2}' "$config")"
version_name="$(awk -F"'" '$1 ~ /^[[:space:]]*versionName / {print $2}' "$config")"
android_jar="$sdk/platforms/android-$compile_sdk/android.jar"
tools="$sdk/build-tools/36.0.0"
if [[ ! -r "$android_jar" || ! -x "$tools/aapt2" ]] || ! javac -version >/dev/null 2>&1; then
    echo "Install JDK 17 or later and Android SDK Platform $compile_sdk with Build Tools 36.0.0." >&2
    exit 1
fi

outputs="$project/app/build/outputs/apk/debug"
mkdir -p "$outputs"
tmp="$(mktemp -d "$outputs/.openbot-debug.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/classes" "$tmp/dex"
source="$project/app/src/main"
manifest="$tmp/AndroidManifest.xml"
sed "s/<manifest xmlns:/<manifest package=\"$application_id\" xmlns:/" "$source/AndroidManifest.xml" > "$manifest"

"$tools/aapt2" compile --dir "$source/res" -o "$tmp/resources.zip"
"$tools/aapt2" link --manifest "$manifest" -I "$android_jar" -o "$tmp/unsigned.apk" \
    --min-sdk-version "$min_sdk" --target-sdk-version "$target_sdk" \
    --version-code "$version_code" --version-name "$version_name" "$tmp/resources.zip"

java_sources=()
while IFS= read -r -d '' file; do java_sources+=("$file"); done < <(find "$source/java" -name '*.java' -print0)
javac -encoding UTF-8 --release 17 -cp "$android_jar" -d "$tmp/classes" "${java_sources[@]}"
jar cf "$tmp/classes.jar" -C "$tmp/classes" .
"$tools/d8" --debug --min-api "$min_sdk" --lib "$android_jar" --output "$tmp/dex" "$tmp/classes.jar"
(cd "$tmp/dex" && zip -q -X "$tmp/unsigned.apk" classes*.dex)
"$tools/zipalign" -p -f 4 "$tmp/unsigned.apk" "$tmp/aligned.apk"

keystore="${OPENBOT_DEBUG_KEYSTORE:-$HOME/.android/debug.keystore}"
if [[ ! -f "$keystore" ]]; then
    mkdir -p "$(dirname "$keystore")"
    keytool -genkeypair -keystore "$keystore" -storepass android -alias androiddebugkey \
        -keypass android -keyalg RSA -keysize 2048 -validity 10000 -dname 'CN=Android Debug,O=Android,C=US'
fi
"$tools/apksigner" sign --ks "$keystore" --ks-key-alias androiddebugkey \
    --ks-pass pass:android --key-pass pass:android --out "$tmp/OpenBot-debug.apk" "$tmp/aligned.apk"
"$tools/apksigner" verify "$tmp/OpenBot-debug.apk"
mv -f "$tmp/OpenBot-debug.apk" "$outputs/OpenBot-debug.apk"
printf '%s\n' "$outputs/OpenBot-debug.apk"
