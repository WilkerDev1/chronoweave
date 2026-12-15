#!/usr/bin/env bash
# Build ChronoWeave .deb packages (and the desktop AppImage).
#
#   packaging/debian/build-deb.sh                         # build on this host
#   packaging/debian/build-deb.sh --container ubuntu:22.04 # portable build (recommended)
#   packaging/debian/build-deb.sh --server-only
#   packaging/debian/build-deb.sh --desktop-only
#
# Output (packaging/debian/dist/):
#   chronoweave-desktop_<ver>_<arch>.deb   Tauri bundle, re-keyed to the app ID
#   ChronoWeave_<ver>_<arch>.AppImage      Tauri AppImage
#   chronoweave-server_<ver>_<arch>.deb    sync daemon + web client + units
#
# Compatibility: a binary runs on distros whose glibc is >= the build host's.
# Build in the oldest target to cover Debian 12/13 and Ubuntu 22.04/24.04/26.04:
#   --container ubuntu:22.04   (glibc 2.35, webkit2gtk-4.1 available)
# The server can instead be built fully static with SERVER_TARGET=x86_64-unknown-linux-musl.
#
# dpkg-deb is used when present; otherwise packages are assembled with ar + tar,
# so the script also runs on Arch/Fedora hosts.
set -euo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -- "${HERE}/../.." && pwd)"
APP_ID="dev.chronoweave.Tracker"
DIST="${HERE}/dist"
WORK="${HERE}/.work"
SERVER_PKG="${SERVER_PKG:-tracker-server}"
SERVER_BIN="${SERVER_BIN:-tracker-server}"
SERVER_TARGET="${SERVER_TARGET:-}"
DESKTOP_DIR="${DESKTOP_DIR:-apps/desktop}"
NODE_VERSION="${NODE_VERSION:-22.12.0}"
MAINTAINER="${DEB_MAINTAINER:-ChronoWeave maintainers <packaging@chronoweave.dev>}"
export SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git -C "${ROOT}" log -1 --format=%ct 2>/dev/null || date +%s)}"

BUILD_DESKTOP=1
BUILD_SERVER=1
CONTAINER_IMAGE=""

usage() { sed -n '2,21p' "${BASH_SOURCE[0]}"; }

while (($#)); do
  case "$1" in
    --container) CONTAINER_IMAGE="${2:?--container needs an image}"; shift ;;
    --server-only) BUILD_DESKTOP=0 ;;
    --desktop-only) BUILD_SERVER=0 ;;
    -h | --help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

log() { printf '\033[1;33m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;35mwarning:\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"; }

# --- Containerised build ------------------------------------------------------
if [[ -n "${CONTAINER_IMAGE}" ]]; then
  if command -v podman >/dev/null 2>&1; then ENGINE=podman
  elif command -v docker >/dev/null 2>&1; then ENGINE=docker
  else die "--container needs podman or docker"; fi

  inner_args=()
  ((BUILD_DESKTOP)) || inner_args+=(--server-only)
  ((BUILD_SERVER)) || inner_args+=(--desktop-only)

  log "Building inside ${CONTAINER_IMAGE} with ${ENGINE}"
  # The inner script is expanded by the container's shell, not this one.
  # shellcheck disable=SC2016
  # Caches live in named volumes so repeated builds are fast.
  exec "${ENGINE}" run --rm -i \
    -v "${ROOT}:/src:Z" -w /src \
    -v chronoweave-cargo:/root/.cargo \
    -v chronoweave-rustup:/root/.rustup \
    -v chronoweave-npm:/root/.npm \
    -e "HOST_UID=$(id -u)" -e "HOST_GID=$(id -g)" \
    -e SOURCE_DATE_EPOCH -e SERVER_TARGET -e NODE_VERSION -e DEB_MAINTAINER \
    -e CARGO_TARGET_DIR=/src/target/deb-container \
    "${CONTAINER_IMAGE}" bash -euo pipefail -c '
      export DEBIAN_FRONTEND=noninteractive PATH="/root/.cargo/bin:/opt/node/bin:${PATH}"
      apt-get update -qq
      apt-get install -y -qq --no-install-recommends \
        build-essential ca-certificates curl file git pkg-config xz-utils \
        libssl-dev libgtk-3-dev libwebkit2gtk-4.1-dev librsvg2-dev \
        libayatana-appindicator3-dev libsoup-3.0-dev libxdo-dev musl-tools >/dev/null
      if ! command -v cargo >/dev/null; then
        curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
      fi
      if [ -n "${SERVER_TARGET:-}" ]; then rustup target add "${SERVER_TARGET}"; fi
      if ! command -v node >/dev/null; then
        arch=$(uname -m); case "$arch" in x86_64) n=x64;; aarch64) n=arm64;; *) n=$arch;; esac
        mkdir -p /opt/node
        curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${n}.tar.xz" \
          | tar -xJ -C /opt/node --strip-components=1
      fi
      if ! cargo tauri --version >/dev/null 2>&1; then
        cargo install tauri-cli --version "^2" --locked
      fi
      packaging/debian/build-deb.sh '"${inner_args[*]:-}"'
      chown -R "${HOST_UID}:${HOST_GID}" packaging/debian/dist packaging/debian/.work apps/web/dist 2>/dev/null || true
    '
fi

# --- Helpers ------------------------------------------------------------------
VERSION="$(sed -n '/^\[workspace.package\]/,/^\[/{s/^version *= *"\(.*\)"/\1/p}' "${ROOT}/Cargo.toml" | head -n1)"
[[ -n "${VERSION}" ]] || die "could not read [workspace.package] version from Cargo.toml"

deb_arch() {
  if command -v dpkg >/dev/null 2>&1; then dpkg --print-architecture; return; fi
  case "$(uname -m)" in
    x86_64) echo amd64 ;;
    aarch64) echo arm64 ;;
    armv7l) echo armhf ;;
    *) uname -m ;;
  esac
}
ARCH="$(deb_arch)"

# Reproducible tar of a directory's contents.
_tar_xz() { # <dir> <out.tar.xz>
  tar --sort=name --owner=0 --group=0 --numeric-owner \
    --mtime="@${SOURCE_DATE_EPOCH}" -C "$1" -cf - . | xz -9 -T0 -c >"$2"
}

deb_extract() { # <deb> <dir>
  local deb="$1" dir="$2"
  rm -rf "${dir}"
  mkdir -p "${dir}/DEBIAN"
  if command -v dpkg-deb >/dev/null 2>&1; then
    dpkg-deb -R "${deb}" "${dir}"
    return
  fi
  local tmp
  tmp="$(mktemp -d)"
  (cd "${tmp}" && ar x "${deb}")
  tar -xf "${tmp}"/data.tar.* -C "${dir}"
  tar -xf "${tmp}"/control.tar.* -C "${dir}/DEBIAN"
  rm -rf "${tmp}"
}

deb_pack() { # <dir> <out.deb>
  local dir="$1" out="$2"
  local size
  size="$(du -sk --exclude=DEBIAN "${dir}" | cut -f1)"
  if grep -q '^Installed-Size:' "${dir}/DEBIAN/control"; then
    sed -i "s/^Installed-Size:.*/Installed-Size: ${size}/" "${dir}/DEBIAN/control"
  else
    printf 'Installed-Size: %s\n' "${size}" >>"${dir}/DEBIAN/control"
  fi
  find "${dir}" -path "${dir}/DEBIAN" -prune -o -type f -printf '%P\0' |
    LC_ALL=C sort -z | (cd "${dir}" && xargs -0r md5sum) >"${dir}/DEBIAN/md5sums"

  rm -f "${out}"
  if command -v dpkg-deb >/dev/null 2>&1; then
    dpkg-deb --root-owner-group -Zxz --build "${dir}" "${out}" >/dev/null
  else
    need ar
    local tmp
    tmp="$(mktemp -d)"
    printf '2.0\n' >"${tmp}/debian-binary"
    _tar_xz "${dir}/DEBIAN" "${tmp}/control.tar.xz"
    tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@${SOURCE_DATE_EPOCH}" \
      --exclude=./DEBIAN -C "${dir}" -cf - . | xz -9 -T0 -c >"${tmp}/data.tar.xz"
    (cd "${tmp}" && ar rcD "${out}" debian-binary control.tar.xz data.tar.xz)
    rm -rf "${tmp}"
  fi
  log "Wrote ${out#"${ROOT}/"}"
}

glibc_floor() { # <elf> -> e.g. 2.34 (empty for static/musl)
  readelf -V --wide "$1" 2>/dev/null | grep -o 'GLIBC_[0-9][0-9.]*' |
    sed 's/GLIBC_//' | sort -Vu | tail -n1
}

install_icons() { # <root>
  local root="$1" png size
  install -Dm644 "${ROOT}/packaging/assets/${APP_ID}.svg" \
    -t "${root}/usr/share/icons/hicolor/scalable/apps/"
  for png in "${ROOT}"/packaging/assets/icons/*/"${APP_ID}.png"; do
    [[ -e "${png}" ]] || continue
    size="$(basename "$(dirname "${png}")")"
    install -Dm644 "${png}" -t "${root}/usr/share/icons/hicolor/${size}/apps/"
  done
}

need cargo
need npm
need xz
need readelf
mkdir -p "${DIST}" "${WORK}"
TARGET_DIR="${CARGO_TARGET_DIR:-${ROOT}/target}"

if ! compgen -G "${ROOT}/packaging/assets/icons/*/${APP_ID}.png" >/dev/null; then
  SKIP_SVG=1 "${ROOT}/packaging/scripts/generate-icons.sh"
fi

# --- Web client ---------------------------------------------------------------
log "Building web client (apps/web)"
if [[ -f "${ROOT}/apps/web/package-lock.json" ]]; then
  npm --prefix "${ROOT}/apps/web" ci --no-audit --no-fund
else
  npm --prefix "${ROOT}/apps/web" install --no-audit --no-fund
fi
npm --prefix "${ROOT}/apps/web" run build
[[ -f "${ROOT}/apps/web/dist/index.html" ]] || die "apps/web/dist/index.html missing after build"

# --- Desktop (Tauri) ----------------------------------------------------------
if ((BUILD_DESKTOP)); then
  [[ -d "${ROOT}/${DESKTOP_DIR}" ]] || die "${DESKTOP_DIR} not found (set DESKTOP_DIR or use --server-only)"
  cargo tauri --version >/dev/null 2>&1 || die "tauri-cli missing: cargo install tauri-cli --version '^2' --locked"

  overlay="${WORK}/tauri.deb.json"
  cat >"${overlay}" <<JSON
{
  "build": { "beforeBuildCommand": "" },
  "bundle": {
    "linux": {
      "deb": {
        "section": "utils",
        "priority": "optional",
        "depends": ["libwebkit2gtk-4.1-0", "libgtk-3-0", "libayatana-appindicator3-1"],
        "files": {
          "/usr/share/metainfo/${APP_ID}.metainfo.xml": "${ROOT}/packaging/assets/${APP_ID}.metainfo.xml",
          "/usr/lib/systemd/user/chronoweave-desktop.service": "${ROOT}/packaging/debian/chronoweave-desktop.service"
        }
      }
    }
  }
}
JSON

  log "Building desktop bundles (deb, appimage)"
  (cd "${ROOT}/${DESKTOP_DIR}" && CI=true cargo tauri build --ci --bundles deb,appimage --config "${overlay}")

  bundle_dir="${TARGET_DIR}/release/bundle"
  tauri_deb="$(find "${bundle_dir}/deb" -maxdepth 1 -name '*.deb' -printf '%T@ %p\n' 2>/dev/null |
    sort -nr | head -n1 | cut -d' ' -f2-)"
  [[ -n "${tauri_deb}" ]] || die "Tauri produced no .deb under ${bundle_dir}/deb"

  # Re-key the desktop entry and icons to the reverse-DNS app ID so AppStream
  # (launchable dev.chronoweave.Tracker.desktop) and the hicolor theme agree.
  stage="${WORK}/desktop-root"
  deb_extract "${tauri_deb}" "${stage}"
  find "${stage}/usr/share/applications" -name '*.desktop' -delete 2>/dev/null || true
  install -Dm644 "${ROOT}/packaging/assets/${APP_ID}.desktop" -t "${stage}/usr/share/applications/"
  install_icons "${stage}"
  main_bin="$(find "${stage}/usr/bin" -maxdepth 1 -type f -perm -u+x | head -n1)"
  if [[ -n "${main_bin}" && "$(basename "${main_bin}")" != chronoweave-desktop ]]; then
    ln -sf "$(basename "${main_bin}")" "${stage}/usr/bin/chronoweave-desktop"
  fi
  sed -i "s/^Package:.*/Package: chronoweave-desktop/; s/^Version:.*/Version: ${VERSION}/" \
    "${stage}/DEBIAN/control"
  deb_pack "${stage}" "${DIST}/chronoweave-desktop_${VERSION}_${ARCH}.deb"

  for img in "${bundle_dir}"/appimage/*.AppImage; do
    [[ -e "${img}" ]] || continue
    install -m755 "${img}" "${DIST}/ChronoWeave_${VERSION}_${ARCH}.AppImage"
    log "Wrote ${DIST#"${ROOT}/"}/ChronoWeave_${VERSION}_${ARCH}.AppImage"
  done
fi

# --- Server -------------------------------------------------------------------
if ((BUILD_SERVER)); then
  cargo_args=(build --release -p "${SERVER_PKG}")
  [[ -f "${ROOT}/Cargo.lock" ]] && cargo_args+=(--locked)
  bin_path="${TARGET_DIR}/release/${SERVER_BIN}"
  if [[ -n "${SERVER_TARGET}" ]]; then
    cargo_args+=(--target "${SERVER_TARGET}")
    bin_path="${TARGET_DIR}/${SERVER_TARGET}/release/${SERVER_BIN}"
  fi
  log "Building server (${SERVER_PKG}${SERVER_TARGET:+ for ${SERVER_TARGET}})"
  (cd "${ROOT}" && cargo "${cargo_args[@]}")
  [[ -x "${bin_path}" ]] || die "server binary not found at ${bin_path}"

  stage="${WORK}/server-root"
  rm -rf "${stage}"
  mkdir -p "${stage}/DEBIAN"
  install -Dm755 "${bin_path}" "${stage}/usr/bin/chronoweave-server"
  strip --strip-unneeded "${stage}/usr/bin/chronoweave-server" 2>/dev/null || true
  install -d "${stage}/usr/share/chronoweave"
  cp -r --no-preserve=ownership "${ROOT}/apps/web/dist" "${stage}/usr/share/chronoweave/web"
  find "${stage}/usr/share/chronoweave/web" -type d -exec chmod 755 {} + -o -type f -exec chmod 644 {} +
  install -Dm644 "${HERE}/chronoweave-server.service" -t "${stage}/usr/lib/systemd/system/"
  install -Dm644 "${ROOT}/packaging/common/chronoweave-server.user.service" \
    "${stage}/usr/lib/systemd/user/chronoweave-server.service"
  install -Dm644 "${ROOT}/packaging/common/chronoweave.sysusers" "${stage}/usr/lib/sysusers.d/chronoweave.conf"
  install -Dm644 "${ROOT}/packaging/common/chronoweave.tmpfiles" "${stage}/usr/lib/tmpfiles.d/chronoweave.conf"
  sed 's|^CHRONOWEAVE_WEB_DIR=.*|CHRONOWEAVE_WEB_DIR=/usr/share/chronoweave/web|' \
    "${ROOT}/packaging/common/server.env.example" | install -Dm640 /dev/stdin "${stage}/etc/chronoweave/server.env"
  install -Dm644 "${ROOT}/packaging/README.md" -t "${stage}/usr/share/doc/chronoweave-server/"
  cat >"${stage}/usr/share/doc/chronoweave-server/copyright" <<'EOF'
Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/
Upstream-Name: ChronoWeave
Source: https://chronoweave.dev

Files: *
Copyright: ChronoWeave maintainers
License: LicenseRef-proprietary
 License to be finalised; see the LICENSE file in the source tree.
EOF

  floor="$(glibc_floor "${stage}/usr/bin/chronoweave-server")"
  if [[ -n "${floor}" ]]; then
    depends="libc6 (>= ${floor}), libgcc-s1, systemd"
    log "Server needs glibc >= ${floor}"
  else
    depends="systemd"
    log "Server binary is static (no libc dependency)"
  fi

  cat >"${stage}/DEBIAN/control" <<EOF
Package: chronoweave-server
Version: ${VERSION}
Architecture: ${ARCH}
Maintainer: ${MAINTAINER}
Section: net
Priority: optional
Depends: ${depends}
Recommends: sqlite3, ca-certificates
Suggests: caddy, tailscale
Homepage: https://chronoweave.dev
Description: ChronoWeave self-hosted sync server
 Axum + SQLite daemon that syncs ChronoWeave timers, entries, projects and
 goals between the desktop, web and Wear OS clients. Ships the web client,
 a hardened systemd unit and a per-user unit.
EOF
  printf '/etc/chronoweave/server.env\n' >"${stage}/DEBIAN/conffiles"

  cat >"${stage}/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
if [ "$1" = "configure" ]; then
  systemd-sysusers chronoweave.conf
  systemd-tmpfiles --create chronoweave.conf
  chgrp chronoweave /etc/chronoweave/server.env
  chmod 0640 /etc/chronoweave/server.env
  # Per-host signing key, kept outside the conffile so upgrades never prompt.
  if [ ! -s /etc/chronoweave/secrets.env ]; then
    umask 0077
    printf 'CHRONOWEAVE_JWT_SECRET=%s\n' "$(head -c 64 /dev/urandom | base64 -w0)" \
      >/etc/chronoweave/secrets.env
    chgrp chronoweave /etc/chronoweave/secrets.env
    chmod 0640 /etc/chronoweave/secrets.env
  fi
  if [ -d /run/systemd/system ]; then
    systemctl daemon-reload >/dev/null || true
    if systemctl is-enabled --quiet chronoweave-server.service; then
      systemctl try-restart chronoweave-server.service || true
    else
      echo "chronoweave-server: edit /etc/chronoweave/server.env, then run"
      echo "  systemctl enable --now chronoweave-server.service"
    fi
  fi
fi
exit 0
EOF
  cat >"${stage}/DEBIAN/prerm" <<'EOF'
#!/bin/sh
set -e
if [ -d /run/systemd/system ] && { [ "$1" = "remove" ] || [ "$1" = "deconfigure" ]; }; then
  systemctl disable --now chronoweave-server.service >/dev/null 2>&1 || true
fi
exit 0
EOF
  cat >"${stage}/DEBIAN/postrm" <<'EOF'
#!/bin/sh
set -e
if [ "$1" = "purge" ]; then
  rm -f /etc/chronoweave/secrets.env
  rmdir /etc/chronoweave 2>/dev/null || true
  echo "chronoweave-server: data kept in /var/lib/chronoweave (remove manually if unwanted)"
fi
if [ -d /run/systemd/system ]; then
  systemctl daemon-reload >/dev/null 2>&1 || true
fi
exit 0
EOF
  chmod 0755 "${stage}/DEBIAN/postinst" "${stage}/DEBIAN/prerm" "${stage}/DEBIAN/postrm"
  deb_pack "${stage}" "${DIST}/chronoweave-server_${VERSION}_${ARCH}.deb"
fi

(
  cd "${DIST}"
  shopt -s nullglob
  files=(*.deb *.AppImage)
  if ((${#files[@]})); then sha256sum -- "${files[@]}" >SHA256SUMS; fi
)
log "Artifacts in ${DIST#"${ROOT}/"}:"
ls -1 "${DIST}"
