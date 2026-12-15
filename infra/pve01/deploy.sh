#!/usr/bin/env bash
# Build tracker-server + apps/web and roll them out to CT 160 on pve01.
#
#   infra/pve01/deploy.sh                    # build, ship, activate, verify
#   BUILD_MODE=docker infra/pve01/deploy.sh  # force a container build
#   SKIP_BUILD=1 infra/pve01/deploy.sh       # ship what is already built
#   TRANSPORT=ssh CT_SSH=root@10.0.0.160 infra/pve01/deploy.sh
#
# Steps
#   1. npm ci && npm run build in apps/web
#   2. cargo build --release -p tracker-server, in a way that runs on the CT's
#      Debian 13 (glibc 2.41) even from a rolling-release workstation:
#        BUILD_MODE=auto   musl (static) > zigbuild (glibc 2.36) > docker (bookworm) > native
#      The resulting binary's glibc floor is checked before anything ships.
#   3. Pack release <UTC timestamp>-<git sha> = chronoweave-server + web/
#   4. Push it into the CT (pct push via pve01, or direct ssh) and run
#      chronoweave-activate: atomic symlink swap, restart, rollback on failure
#   5. Verify GET http://$CT_IP:4311/health from this machine
#      (off the LAN set VERIFY_URL to the Tailscale /health URL)
set -euo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -- "${HERE}/../.." && pwd)"

PVE_HOST="${PVE_HOST:-root@pve01}"
CTID="${CTID:-160}"
CT_IP="${CT_IP:-10.0.0.160}"
SERVER_PORT="${SERVER_PORT:-4311}"
HEALTH_PATH="${HEALTH_PATH:-/health}"
TRANSPORT="${TRANSPORT:-pct}"
CT_SSH="${CT_SSH:-root@${CT_IP}}"
BUILD_MODE="${BUILD_MODE:-auto}"
SERVER_PKG="${SERVER_PKG:-tracker-server}"
SERVER_BIN="${SERVER_BIN:-tracker-server}"
TARGET_GLIBC="${TARGET_GLIBC:-2.41}"
DOCKER_IMAGE="${DOCKER_IMAGE:-rust:1-bookworm}"
SKIP_BUILD="${SKIP_BUILD:-0}"
SKIP_WEB="${SKIP_WEB:-0}"

log() { printf '\033[1;33m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;35mwarning:\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

case "${1:-}" in
  -h | --help) sed -n '2,21p' "${BASH_SOURCE[0]}"; exit 0 ;;
  "") ;;
  *) die "unknown argument: $1 (configuration is via environment variables, see --help)" ;;
esac

OUT="${ROOT}/target/pve01"
mkdir -p "${OUT}"
GIT_SHA="$(git -C "${ROOT}" rev-parse --short=8 HEAD 2>/dev/null || echo nogit)"
if [[ -n "$(git -C "${ROOT}" status --porcelain 2>/dev/null)" ]]; then GIT_SHA="${GIT_SHA}-dirty"; fi
RELEASE_ID="$(date -u +%Y%m%dT%H%M%SZ)-${GIT_SHA}"
BIN_OUT="${OUT}/chronoweave-server"

# --- 1. Web client ------------------------------------------------------------
if [[ "${SKIP_BUILD}" != "1" && "${SKIP_WEB}" != "1" ]]; then
  log "Building web client"
  if [[ -f "${ROOT}/apps/web/package-lock.json" ]]; then
    npm --prefix "${ROOT}/apps/web" ci --no-audit --no-fund
  else
    npm --prefix "${ROOT}/apps/web" install --no-audit --no-fund
  fi
  npm --prefix "${ROOT}/apps/web" run build
fi
[[ -f "${ROOT}/apps/web/dist/index.html" ]] || die "apps/web/dist/index.html missing (build the web client or unset SKIP_WEB)"

# --- 2. Server binary ---------------------------------------------------------
locked=()
[[ -f "${ROOT}/Cargo.lock" ]] && locked=(--locked)

build_musl() {
  local t=x86_64-unknown-linux-musl
  (cd "${ROOT}" && cargo build --release "${locked[@]}" -p "${SERVER_PKG}" --target "${t}")
  install -m755 "${ROOT}/target/${t}/release/${SERVER_BIN}" "${BIN_OUT}"
}

build_zig() {
  local t=x86_64-unknown-linux-gnu
  (cd "${ROOT}" && cargo zigbuild --release "${locked[@]}" -p "${SERVER_PKG}" --target "${t}.2.36")
  install -m755 "${ROOT}/target/${t}/release/${SERVER_BIN}" "${BIN_OUT}"
}

build_docker() {
  local engine
  engine="$(have podman && echo podman || echo docker)"
  "${engine}" run --rm \
    -v "${ROOT}:/src:Z" -w /src \
    -v chronoweave-pve01-cargo:/usr/local/cargo/registry \
    -e CARGO_TARGET_DIR=/src/target/pve01/docker \
    -e "HOST_UID=$(id -u)" -e "HOST_GID=$(id -g)" \
    "${DOCKER_IMAGE}" bash -euo pipefail -c "
      cargo build --release ${locked[*]:-} -p '${SERVER_PKG}'
      chown -R \"\${HOST_UID}:\${HOST_GID}\" /src/target/pve01/docker
    "
  install -m755 "${OUT}/docker/release/${SERVER_BIN}" "${BIN_OUT}"
}

build_native() {
  (cd "${ROOT}" && cargo build --release "${locked[@]}" -p "${SERVER_PKG}")
  install -m755 "${ROOT}/target/release/${SERVER_BIN}" "${BIN_OUT}"
}

if [[ "${SKIP_BUILD}" != "1" ]]; then
  mode="${BUILD_MODE}"
  if [[ "${mode}" == auto ]]; then
    if rustup target list --installed 2>/dev/null | grep -qx x86_64-unknown-linux-musl && have musl-gcc; then
      mode=musl
    elif have cargo-zigbuild && have zig; then
      mode=zig
    elif have podman || have docker; then
      mode=docker
    else
      mode=native
    fi
  fi
  log "Building ${SERVER_PKG} (mode: ${mode})"
  case "${mode}" in
    musl) build_musl ;;
    zig) build_zig ;;
    docker) build_docker ;;
    native) build_native ;;
    *) die "BUILD_MODE must be auto|musl|zig|docker|native" ;;
  esac
fi
[[ -x "${BIN_OUT}" ]] || die "no server binary at ${BIN_OUT}"

file_info="$(file -b "${BIN_OUT}" 2>/dev/null || true)"
[[ -z "${file_info}" || "${file_info}" == *x86-64* ]] || die "binary is not x86-64: ${file_info}"
floor="$(readelf -V --wide "${BIN_OUT}" 2>/dev/null | grep -o 'GLIBC_[0-9][0-9.]*' | sed 's/GLIBC_//' | sort -Vu | tail -n1 || true)"
if [[ -n "${floor}" ]]; then
  if [[ "$(printf '%s\n%s\n' "${floor}" "${TARGET_GLIBC}" | sort -V | tail -n1)" != "${TARGET_GLIBC}" ]]; then
    die "binary needs glibc ${floor} but the CT has ${TARGET_GLIBC}; use BUILD_MODE=docker, zig or musl"
  fi
  log "glibc floor ${floor} <= ${TARGET_GLIBC} (Debian 13)"
else
  log "Static binary (no glibc requirement)"
fi

# --- 3. Release tarball -------------------------------------------------------
stage="${OUT}/release"
rm -rf "${stage}"
mkdir -p "${stage}"
install -m755 "${BIN_OUT}" "${stage}/chronoweave-server"
strip --strip-unneeded "${stage}/chronoweave-server" 2>/dev/null || true
cp -r "${ROOT}/apps/web/dist" "${stage}/web"
cat >"${stage}/BUILD_INFO" <<EOF
release=${RELEASE_ID}
git=${GIT_SHA}
built_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
built_on=$(uname -srm)
glibc_floor=${floor:-static}
EOF
tarball="${OUT}/${RELEASE_ID}.tar.gz"
tar --owner=0 --group=0 --numeric-owner -C "${stage}" -czf "${tarball}" .
log "Release ${RELEASE_ID} ($(du -h "${tarball}" | cut -f1))"

# --- 4. Ship + activate -------------------------------------------------------
remote_tar="/opt/chronoweave/releases/${RELEASE_ID}.tar.gz"
case "${TRANSPORT}" in
  pct)
    log "Shipping via ${PVE_HOST} -> pct push ${CTID}"
    host_tmp="/var/tmp/chronoweave-${RELEASE_ID}.tar.gz"
    ssh -o BatchMode=yes "${PVE_HOST}" "cat > '${host_tmp}'" <"${tarball}"
    # Values are expanded here on purpose; the host only sees literals.
    # shellcheck disable=SC2087
    ssh -o BatchMode=yes "${PVE_HOST}" bash -s <<EOF
set -euo pipefail
trap 'rm -f "${host_tmp}"' EXIT
pct status ${CTID} | grep -q running || { echo "CT ${CTID} is not running" >&2; exit 1; }
pct push ${CTID} '${host_tmp}' '${remote_tar}' --perms 0600
pct exec ${CTID} -- env HEALTH_PATH='${HEALTH_PATH}' /opt/chronoweave/bin/chronoweave-activate '${RELEASE_ID}'
EOF
    ;;
  ssh)
    log "Shipping via ssh ${CT_SSH}"
    ssh -o BatchMode=yes "${CT_SSH}" "umask 077; cat > '${remote_tar}'" <"${tarball}"
    ssh -o BatchMode=yes "${CT_SSH}" \
      "HEALTH_PATH='${HEALTH_PATH}' /opt/chronoweave/bin/chronoweave-activate '${RELEASE_ID}'"
    ;;
  *) die "TRANSPORT must be pct or ssh" ;;
esac

# --- 5. Verify from this machine (off the LAN: VERIFY_URL=https://pve01.<tailnet>.ts.net/health)
url="${VERIFY_URL:-http://${CT_IP}:${SERVER_PORT}${HEALTH_PATH}}"
log "Verifying ${url}"
if body="$(curl -fsS --max-time 5 --retry 10 --retry-delay 1 --retry-connrefused "${url}")"; then
  printf '%s\n' "${body}"
  log "Deployed ${RELEASE_ID} to CT ${CTID}"
else
  die "health check failed from this machine (service is healthy inside the CT?): ${url}"
fi
