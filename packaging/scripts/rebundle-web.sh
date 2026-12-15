#!/usr/bin/env bash
# Re-bundle the current apps/web/dist into the ChronoWeave native apps.
#
#   packaging/scripts/rebundle-web.sh [--web] [--android] [--linux]
#
#   --web      first rebuild apps/web/dist (npm --prefix apps/web run build).
#              Without it the dist on disk is bundled as is.
#   --android  arm64 APK, release profile, signed with ~/.android/debug.keystore
#              (same certificate as the Wear OS debug app, required by the
#              Wearable Data Layer). Output: dist-native/chronoweave-android-arm64.apk
#   --linux    release binary + .deb. Output: dist-native/
#   No target flag = --android --linux.
#   Needs `npm ci` in apps/desktop once (done automatically if node_modules is missing).
#
# tauri.conf.json's beforeBuildCommand only checks that apps/web/dist exists,
# so Tauri never rebuilds the web client behind your back.
#
# Environment (defaults match this machine):
#   ANDROID_HOME, NDK_HOME, JAVA_HOME (JDK 17-21; Gradle cannot run on newer)
#   JOBS (cargo -j, default 8)
#   CHRONOWEAVE_DEFAULT_SERVER_URL (baked-in default sync server,
#     default https://pve01.tail70ad2d.ts.net; users can change it in the app)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TAURI_DIR="$ROOT/apps/desktop/src-tauri"
OUT="$ROOT/dist-native"

export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export NDK_HOME="${NDK_HOME:-$ANDROID_HOME/ndk/27.2.12479018}"
export JAVA_HOME="${JAVA_HOME:-$HOME/.jdks/jdk-21.0.12.1+1}"
export PATH="$JAVA_HOME/bin:$PATH"
export CARGO_BUILD_JOBS="${JOBS:-8}"
TAURI=(npm run tauri --)   # CLI pinned in apps/desktop/package.json
KEYSTORE="${DEBUG_KEYSTORE:-$HOME/.android/debug.keystore}"

do_web=0 do_android=0 do_linux=0
for a in "$@"; do
  case "$a" in
    --web) do_web=1 ;;
    --android) do_android=1 ;;
    --linux) do_linux=1 ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done
if [[ $do_android == 0 && $do_linux == 0 ]]; then do_android=1; do_linux=1; fi

check_disk() {
  local free_gb
  free_gb=$(df -BG --output=avail "$ROOT" | tail -1 | tr -dc 0-9)
  if (( free_gb < 5 )); then echo "only ${free_gb} GB free, stopping" >&2; exit 1; fi
}

mkdir -p "$OUT"
[[ -x "$ROOT/apps/desktop/node_modules/.bin/tauri" ]] || npm --prefix "$ROOT/apps/desktop" ci --no-audit --no-fund
check_disk

if [[ $do_web == 1 ]]; then
  npm --prefix "$ROOT/apps/web" run build
fi
test -f "$ROOT/apps/web/dist/index.html" || { echo "apps/web/dist/index.html missing (use --web)" >&2; exit 1; }

if [[ $do_android == 1 ]]; then
  (cd "$TAURI_DIR" && "${TAURI[@]}" android build --apk --target aarch64)
  unsigned="$TAURI_DIR/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk"
  bt="$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)"
  "$bt/zipalign" -f -p 4 "$unsigned" "$OUT/.aligned.apk"
  "$bt/apksigner" sign --ks "$KEYSTORE" --ks-pass pass:android --key-pass pass:android \
    --ks-key-alias androiddebugkey --out "$OUT/chronoweave-android-arm64.apk" "$OUT/.aligned.apk"
  rm -f "$OUT/.aligned.apk" "$OUT/chronoweave-android-arm64.apk.idsig"
  "$bt/apksigner" verify --print-certs "$OUT/chronoweave-android-arm64.apk" | grep SHA-256
  (cd "$TAURI_DIR/gen/android" && ./gradlew --stop >/dev/null 2>&1 || true)
  check_disk
fi

if [[ $do_linux == 1 ]]; then
  (cd "$TAURI_DIR" && "${TAURI[@]}" build --bundles deb)
  cp -f "$ROOT/target/release/chronoweave-desktop" "$OUT/"
  cp -f "$ROOT"/target/release/bundle/deb/*.deb "$OUT/"
fi

ls -la "$OUT"
(cd "$OUT" && sha256sum ./*.apk ./*.deb chronoweave-desktop 2>/dev/null || true)
