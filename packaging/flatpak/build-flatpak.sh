#!/usr/bin/env bash
# Build ChronoWeave as a Flatpak and export a single-file bundle.
#
#   packaging/flatpak/build-flatpak.sh            # build + bundle
#   packaging/flatpak/build-flatpak.sh --install  # also install for this user
#   OFFLINE=1 packaging/flatpak/build-flatpak.sh  # reuse generated sources/caches only
#
# Output: packaging/flatpak/dist/ChronoWeave-<version>-<arch>.flatpak
#
# Requirements: flatpak, flatpak-builder (or the org.flatpak.Builder app),
# python3, git. Source generators come from flathub/flatpak-builder-tools:
#   cargo: python3 deps aiohttp + tomlkit  (pip install --user aiohttp tomlkit)
#   node:  pipx install "git+https://github.com/flatpak/flatpak-builder-tools.git#subdirectory=node"
set -euo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -- "${HERE}/../.." && pwd)"
APP_ID="dev.chronoweave.Tracker"
MANIFEST="${HERE}/${APP_ID}.yml"
GNOME_VERSION="${GNOME_VERSION:-48}"
SDK_EXT_BRANCH="${SDK_EXT_BRANCH:-24.08}"
TOOLS_DIR="${FLATPAK_BUILDER_TOOLS_DIR:-${HERE}/flatpak-builder-tools}"
SHARED_MODULES_DIR="${HERE}/shared-modules"
SHARED_MODULES_REF="${SHARED_MODULES_REF:-master}"
GEN_DIR="${HERE}/generated"
BUILD_DIR="${HERE}/build-dir"
REPO_DIR="${HERE}/repo"
DIST_DIR="${HERE}/dist"
OFFLINE="${OFFLINE:-0}"
INSTALL=0

usage() { sed -n '2,15p' "${BASH_SOURCE[0]}"; }

for arg in "$@"; do
  case "${arg}" in
    --install) INSTALL=1 ;;
    -h | --help) usage; exit 0 ;;
    *) echo "unknown argument: ${arg}" >&2; usage >&2; exit 2 ;;
  esac
done

log() { printf '\033[1;33m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

need() { command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"; }
need flatpak
need python3
need git

if command -v flatpak-builder >/dev/null 2>&1; then
  FPB=(flatpak-builder)
elif flatpak info org.flatpak.Builder >/dev/null 2>&1; then
  FPB=(flatpak run --command=flatpak-builder org.flatpak.Builder)
else
  die "flatpak-builder not found (install flatpak-builder or: flatpak install flathub org.flatpak.Builder)"
fi

VERSION="$(sed -n '/^\[workspace.package\]/,/^\[/{s/^version *= *"\(.*\)"/\1/p}' "${ROOT}/Cargo.toml" | head -n1)"
VERSION="${VERSION:-0.0.0}"
ARCH="$(flatpak --default-arch)"

# --- Locate lockfiles ---------------------------------------------------------
CARGO_LOCK="${ROOT}/Cargo.lock"
[[ -f "${CARGO_LOCK}" ]] || die "Cargo.lock missing: run 'cargo generate-lockfile' at the repo root first"
NPM_LOCK=""
for candidate in "${ROOT}/apps/web/package-lock.json" "${ROOT}/package-lock.json"; do
  if [[ -f "${candidate}" ]]; then NPM_LOCK="${candidate}"; break; fi
done
[[ -n "${NPM_LOCK}" ]] || die "package-lock.json missing: run 'npm install' in apps/web first"

# --- Runtimes -----------------------------------------------------------------
if [[ "${OFFLINE}" != "1" ]]; then
  log "Ensuring GNOME ${GNOME_VERSION} runtime and SDK extensions (user install)"
  flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
  flatpak install --user --noninteractive --or-update flathub \
    "org.gnome.Platform//${GNOME_VERSION}" \
    "org.gnome.Sdk//${GNOME_VERSION}" \
    "org.freedesktop.Sdk.Extension.rust-stable//${SDK_EXT_BRANCH}" \
    "org.freedesktop.Sdk.Extension.node22//${SDK_EXT_BRANCH}"
fi

# --- Icons --------------------------------------------------------------------
if ! compgen -G "${ROOT}/packaging/assets/icons/*/${APP_ID}.png" >/dev/null; then
  log "Rendering icons"
  SKIP_SVG=1 "${ROOT}/packaging/scripts/generate-icons.sh"
fi

# --- Shared modules + generators ---------------------------------------------
if [[ ! -d "${SHARED_MODULES_DIR}/.git" ]]; then
  [[ "${OFFLINE}" == "1" ]] && die "OFFLINE=1 but ${SHARED_MODULES_DIR} is not checked out"
  log "Cloning flathub/shared-modules (${SHARED_MODULES_REF})"
  git clone --quiet --depth 1 --branch "${SHARED_MODULES_REF}" \
    https://github.com/flathub/shared-modules.git "${SHARED_MODULES_DIR}"
fi

if [[ ! -d "${TOOLS_DIR}/.git" ]]; then
  [[ "${OFFLINE}" == "1" ]] && die "OFFLINE=1 but ${TOOLS_DIR} is not checked out"
  log "Cloning flatpak/flatpak-builder-tools"
  git clone --quiet --depth 1 https://github.com/flatpak/flatpak-builder-tools.git "${TOOLS_DIR}"
fi

mkdir -p "${GEN_DIR}"
if [[ "${OFFLINE}" != "1" || ! -f "${GEN_DIR}/cargo-sources.json" ]]; then
  log "Generating cargo sources from ${CARGO_LOCK#"${ROOT}/"}"
  python3 "${TOOLS_DIR}/cargo/flatpak-cargo-generator.py" "${CARGO_LOCK}" \
    -o "${GEN_DIR}/cargo-sources.json"
fi

if [[ "${OFFLINE}" != "1" || ! -f "${GEN_DIR}/node-sources.json" ]]; then
  log "Generating npm sources from ${NPM_LOCK#"${ROOT}/"}"
  if command -v flatpak-node-generator >/dev/null 2>&1; then
    NODE_GEN=(flatpak-node-generator)
  else
    NODE_GEN=(env "PYTHONPATH=${TOOLS_DIR}/node${PYTHONPATH:+:${PYTHONPATH}}" python3 -m flatpak_node_generator)
  fi
  "${NODE_GEN[@]}" npm "${NPM_LOCK}" -o "${GEN_DIR}/node-sources.json"
fi

# --- Build --------------------------------------------------------------------
log "Building ${APP_ID} ${VERSION} (${ARCH})"
fpb_args=(--user --force-clean --repo="${REPO_DIR}"
  --state-dir="${HERE}/.flatpak-builder" --default-branch=stable)
[[ "${OFFLINE}" == "1" ]] && fpb_args+=(--disable-download)
[[ "${INSTALL}" == "1" ]] && fpb_args+=(--install)
(cd "${HERE}" && "${FPB[@]}" "${fpb_args[@]}" "${BUILD_DIR}" "${MANIFEST}")

# --- Bundle -------------------------------------------------------------------
mkdir -p "${DIST_DIR}"
BUNDLE="${DIST_DIR}/ChronoWeave-${VERSION}-${ARCH}.flatpak"
log "Exporting bundle ${BUNDLE#"${ROOT}/"}"
flatpak build-bundle \
  --runtime-repo=https://dl.flathub.org/repo/flathub.flatpakrepo \
  "${REPO_DIR}" "${BUNDLE}" "${APP_ID}" stable
sha256sum "${BUNDLE}" | tee "${BUNDLE}.sha256"

log "Done. Install with: flatpak install --user ${BUNDLE}"
