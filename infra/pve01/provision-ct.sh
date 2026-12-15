#!/usr/bin/env bash
# Provision the ChronoWeave sync container (CT 160) on Proxmox host pve01.
#
#   infra/pve01/provision-ct.sh             # create/converge CT + runtime
#   infra/pve01/provision-ct.sh --dry-run   # print host + CT scripts, touch nothing
#   CT_IP=10.0.0.89 INSTALL_TAILSCALE=1 infra/pve01/provision-ct.sh
#
# Runs from the workstation; every remote step goes over `ssh $PVE_HOST`.
# Idempotent: an existing CT with the expected hostname is converged in place;
# a CT ID owned by something else, or an IP already in use, aborts the run.
#
# Result inside the CT:
#   user/group   chronoweave (system, nologin)
#   /opt/chronoweave/releases/<id>/   immutable releases (deploy.sh)
#   /opt/chronoweave/current          symlink to the active release
#   /opt/chronoweave/bin/             chronoweave-activate, chronoweave-backup
#   /etc/chronoweave/server.env       config (0640 root:chronoweave)
#   /etc/chronoweave/secrets.env      generated JWT key (0640 root:chronoweave)
#   /var/lib/chronoweave/tracker.db   SQLite database
#   chronoweave-sync.service          hardened server unit (port 4311)
#   chronoweave-backup.timer          daily online SQLite backup, keeps 14
set -euo pipefail

PVE_HOST="${PVE_HOST:-root@pve01}"
CTID="${CTID:-160}"
CT_HOSTNAME="${CT_HOSTNAME:-chronoweave-sync}"
CT_IP="${CT_IP:-10.0.0.160}"
CT_CIDR="${CT_CIDR:-24}"
CT_GW="${CT_GW:-10.0.0.1}"
CT_NAMESERVER="${CT_NAMESERVER:-${CT_GW}}"
CT_BRIDGE="${CT_BRIDGE:-vmbr0}"
CT_STORAGE="${CT_STORAGE:-local-zfs}"
CT_DISK_GB="${CT_DISK_GB:-8}"
CT_MEMORY_MB="${CT_MEMORY_MB:-512}"
CT_SWAP_MB="${CT_SWAP_MB:-256}"
CT_CORES="${CT_CORES:-1}"
CT_TEMPLATE="${CT_TEMPLATE:-local:vztmpl/debian-13-standard_13.6-1_amd64.tar.zst}"
CT_TIMEZONE="${CT_TIMEZONE:-host}"
SERVER_PORT="${SERVER_PORT:-4311}"
BACKUP_KEEP="${BACKUP_KEEP:-14}"
INSTALL_CADDY="${INSTALL_CADDY:-0}"
INSTALL_TAILSCALE="${INSTALL_TAILSCALE:-0}"
SSH_PUBKEY_FILE="${SSH_PUBKEY_FILE:-}"
DRY_RUN=0

usage() { sed -n '2,24p' "${BASH_SOURCE[0]}"; }
for arg in "$@"; do
  case "${arg}" in
    --dry-run) DRY_RUN=1 ;;
    -h | --help) usage; exit 0 ;;
    *) echo "unknown argument: ${arg}" >&2; usage >&2; exit 2 ;;
  esac
done

log() { printf '\033[1;33m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

[[ "${CTID}" =~ ^[0-9]+$ ]] || die "CTID must be numeric"
[[ "${CT_IP}" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die "CT_IP must be a bare IPv4 address (got ${CT_IP})"
[[ "${CT_CIDR}" =~ ^[0-9]{1,2}$ ]] || die "CT_CIDR must be a prefix length"

# Passed to the host script through with_vars (indirect expansion).
# shellcheck disable=SC2034
SSH_PUBKEY=""
if [[ -n "${SSH_PUBKEY_FILE}" ]]; then
  [[ -r "${SSH_PUBKEY_FILE}" ]] || die "cannot read SSH_PUBKEY_FILE=${SSH_PUBKEY_FILE}"
  # shellcheck disable=SC2034
  SSH_PUBKEY="$(<"${SSH_PUBKEY_FILE}")"
fi

# Prefix a script with safely quoted variable assignments.
with_vars() {
  local name
  printf '#!/usr/bin/env bash\nset -euo pipefail\n'
  for name in "$@"; do printf '%s=%q\n' "${name}" "${!name}"; done
}

# =============================================================================
# Stage 1 - Proxmox host: guard rails, create/start CT.
# =============================================================================
read -r -d '' HOST_SCRIPT <<'HOST' || true
log() { printf '[pve01] %s\n' "$*"; }
die() { printf '[pve01] error: %s\n' "$*" >&2; exit 1; }

command -v pct >/dev/null || die "pct not found: is ${HOSTNAME} a Proxmox VE node?"

if pct status "${CTID}" >/dev/null 2>&1; then
  current="$(pct config "${CTID}" | sed -n 's/^hostname: //p')"
  [[ "${current}" == "${CT_HOSTNAME}" ]] ||
    die "CT ${CTID} exists with hostname '${current}', expected '${CT_HOSTNAME}'. Refusing to touch it."
  log "CT ${CTID} (${CT_HOSTNAME}) already exists; converging"
  pct config "${CTID}" | grep -q "ip=${CT_IP}/" ||
    die "CT ${CTID} does not use ip=${CT_IP}; fix CT_IP or the CT config first"
else
  # IP conflict checks: any guest config on the cluster, then the wire.
  ip_re="ip=${CT_IP//./\\.}([/,]|\$)"
  owners="$(grep -RslE "${ip_re}" /etc/pve/nodes/*/lxc /etc/pve/nodes/*/qemu-server 2>/dev/null || true)"
  if [[ -n "${owners}" ]]; then
    die "IP ${CT_IP} is already assigned in: $(tr '\n' ' ' <<<"${owners}")"
  fi
  if ping -c 2 -W 1 "${CT_IP}" >/dev/null 2>&1; then
    die "IP ${CT_IP} answers ping: something on ${CT_BRIDGE} already uses it"
  fi
  if ip neigh show to "${CT_IP}" 2>/dev/null | grep -qvE 'FAILED|INCOMPLETE|^$'; then
    die "IP ${CT_IP} has a live ARP entry: something already uses it"
  fi

  tpl_storage="${CT_TEMPLATE%%:*}"
  tpl_file="${CT_TEMPLATE##*/}"
  if ! pveam list "${tpl_storage}" | awk '{print $1}' | grep -qx "${CT_TEMPLATE}"; then
    log "Downloading template ${tpl_file}"
    pveam update >/dev/null
    pveam download "${tpl_storage}" "${tpl_file}"
  fi

  create_args=(
    "${CTID}" "${CT_TEMPLATE}"
    --hostname "${CT_HOSTNAME}"
    --description "ChronoWeave sync server (Axum + SQLite). Managed by infra/pve01/provision-ct.sh"
    --tags chronoweave
    --ostype debian
    --unprivileged 1
    --features nesting=1
    --cores "${CT_CORES}"
    --memory "${CT_MEMORY_MB}"
    --swap "${CT_SWAP_MB}"
    --rootfs "${CT_STORAGE}:${CT_DISK_GB}"
    --net0 "name=eth0,bridge=${CT_BRIDGE},ip=${CT_IP}/${CT_CIDR},gw=${CT_GW},firewall=1"
    --nameserver "${CT_NAMESERVER}"
    --timezone "${CT_TIMEZONE}"
    --onboot 1
    --start 0
  )
  if [[ -n "${SSH_PUBKEY}" ]]; then
    keyfile="$(mktemp)"
    printf '%s\n' "${SSH_PUBKEY}" >"${keyfile}"
    create_args+=(--ssh-public-keys "${keyfile}")
  fi
  log "Creating CT ${CTID} ${CT_HOSTNAME} ${CT_IP}/${CT_CIDR} on ${CT_STORAGE}"
  pct create "${create_args[@]}"
  [[ -n "${keyfile:-}" ]] && rm -f "${keyfile}"
fi

# Keep resources converged with the requested sizing.
pct set "${CTID}" --cores "${CT_CORES}" --memory "${CT_MEMORY_MB}" --swap "${CT_SWAP_MB}" --onboot 1

needs_restart=0
if [[ "${INSTALL_TAILSCALE}" == "1" ]] && ! pct config "${CTID}" | grep -q '/dev/net/tun'; then
  log "Passing /dev/net/tun through for Tailscale"
  free_dev=""
  for i in 0 1 2 3 4 5 6 7 8 9; do
    if ! pct config "${CTID}" | grep -q "^dev${i}:"; then free_dev="dev${i}"; break; fi
  done
  [[ -n "${free_dev}" ]] || die "no free devN slot on CT ${CTID}"
  pct set "${CTID}" "--${free_dev}" /dev/net/tun,mode=0666
  needs_restart=1
fi

if [[ "$(pct status "${CTID}")" != *running* ]]; then
  log "Starting CT ${CTID}"
  pct start "${CTID}"
elif [[ "${needs_restart}" == "1" ]]; then
  log "Rebooting CT ${CTID} to apply device changes"
  pct reboot "${CTID}"
fi

log "Waiting for network inside CT ${CTID}"
for _ in $(seq 1 60); do
  if pct exec "${CTID}" -- getent hosts deb.debian.org >/dev/null 2>&1; then
    log "CT ${CTID} is online"
    exit 0
  fi
  sleep 1
done
die "CT ${CTID} has no working DNS/network after 60s"
HOST

# =============================================================================
# Stage 2 - inside the CT: runtime, user, units, backups.
# =============================================================================
read -r -d '' CT_SCRIPT <<'CT' || true
export DEBIAN_FRONTEND=noninteractive
log() { printf '[ct-%s] %s\n' "${CTID}" "$*"; }

log "Installing runtime packages"
apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  ca-certificates curl sqlite3 openssl gzip unattended-upgrades >/dev/null
apt-get purge -y -qq postfix >/dev/null 2>&1 || true

if [[ "${INSTALL_CADDY}" == "1" ]]; then
  log "Installing Caddy (Debian package)"
  apt-get install -y -qq --no-install-recommends caddy >/dev/null
fi

if [[ "${INSTALL_TAILSCALE}" == "1" ]]; then
  if ! command -v tailscale >/dev/null; then
    log "Installing Tailscale (pkgs.tailscale.com)"
    # shellcheck source=/dev/null
    . /etc/os-release
    install -d -m 0755 /usr/share/keyrings
    curl -fsSL "https://pkgs.tailscale.com/stable/debian/${VERSION_CODENAME}.noarmor.gpg" \
      -o /usr/share/keyrings/tailscale-archive-keyring.gpg
    curl -fsSL "https://pkgs.tailscale.com/stable/debian/${VERSION_CODENAME}.tailscale-keyring.list" \
      -o /etc/apt/sources.list.d/tailscale.list
    apt-get update -qq
    apt-get install -y -qq tailscale >/dev/null
  fi
  systemctl enable --now tailscaled >/dev/null
  log "Tailscale installed; authenticate with: pct exec ${CTID} -- tailscale up --ssh"
fi

log "Creating chronoweave user and directories"
if ! id chronoweave >/dev/null 2>&1; then
  useradd --system --user-group --home-dir /var/lib/chronoweave --no-create-home \
    --shell /usr/sbin/nologin --comment "ChronoWeave sync server" chronoweave
fi
install -d -m 0755 -o root -g root /opt/chronoweave /opt/chronoweave/bin /opt/chronoweave/releases
install -d -m 0750 -o chronoweave -g chronoweave /var/lib/chronoweave /var/lib/chronoweave/backups
install -d -m 0750 -o root -g chronoweave /etc/chronoweave

if [[ ! -f /etc/chronoweave/server.env ]]; then
  log "Writing /etc/chronoweave/server.env"
  cat >/etc/chronoweave/server.env <<EOF
# ChronoWeave sync server on ${CT_HOSTNAME} (CT ${CTID}). Edit, then:
#   systemctl restart chronoweave-sync.service
CHRONOWEAVE_BIND=0.0.0.0:${SERVER_PORT}
CHRONOWEAVE_PUBLIC_URL=http://${CT_IP}:${SERVER_PORT}
CHRONOWEAVE_DATA_DIR=/var/lib/chronoweave
CHRONOWEAVE_DATABASE_URL=sqlite:///var/lib/chronoweave/tracker.db?mode=rwc
CHRONOWEAVE_WEB_DIR=/opt/chronoweave/current/web

# Google Sign-In (optional). See infra/pve01/README.md.
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REDIRECT_URI=

RUST_LOG=info,tower_http=info
EOF
fi
if [[ ! -s /etc/chronoweave/secrets.env ]]; then
  log "Generating JWT signing key"
  ( umask 0077
    printf 'CHRONOWEAVE_JWT_SECRET=%s\n' "$(openssl rand -base64 64 | tr -d '\n')" \
      >/etc/chronoweave/secrets.env )
fi
chown root:chronoweave /etc/chronoweave/server.env /etc/chronoweave/secrets.env
chmod 0640 /etc/chronoweave/server.env /etc/chronoweave/secrets.env

log "Installing helpers"
cat >/opt/chronoweave/bin/chronoweave-activate <<'EOF'
#!/usr/bin/env bash
# chronoweave-activate <release-id>
# Unpack /opt/chronoweave/releases/<id>.tar.gz, swap /opt/chronoweave/current
# atomically, restart chronoweave-sync and roll back if /health fails.
set -euo pipefail
id="${1:?usage: chronoweave-activate <release-id>}"
[[ "${id}" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "bad release id" >&2; exit 2; }
base=/opt/chronoweave
rel="${base}/releases/${id}"
tarball="${base}/releases/${id}.tar.gz"
port="$(sed -n 's/^CHRONOWEAVE_BIND=.*:\([0-9]*\)$/\1/p' /etc/chronoweave/server.env)"
health="http://127.0.0.1:${port:-4311}${HEALTH_PATH:-/health}"
keep="${KEEP_RELEASES:-5}"

if [[ -f "${tarball}" ]]; then
  rm -rf "${rel}.tmp"
  install -d -m 0755 "${rel}.tmp"
  tar -xzf "${tarball}" -C "${rel}.tmp" --no-same-owner
  rm -f "${tarball}"
  rm -rf "${rel}"
  mv -T "${rel}.tmp" "${rel}"
fi
[[ -x "${rel}/chronoweave-server" ]] || { echo "release ${id} has no chronoweave-server" >&2; exit 1; }
[[ -f "${rel}/web/index.html" ]] || echo "warning: release ${id} has no web/index.html" >&2
chown -R root:root "${rel}"
chmod -R u=rwX,go=rX "${rel}"

previous="$(readlink -f "${base}/current" 2>/dev/null || true)"
ln -sfn "releases/${id}" "${base}/current.new"
mv -T "${base}/current.new" "${base}/current"
systemctl restart chronoweave-sync.service

for _ in $(seq 1 30); do
  if curl -fsS --max-time 2 "${health}" >/dev/null 2>&1; then
    echo "release ${id} healthy at ${health}"
    # Prune old releases (ids sort by UTC build time), never the active or previous one.
    find "${base}/releases" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*' | sort -r |
      tail -n "+$((keep + 1))" | while read -r old; do
        [[ "${old}" == "${rel}" || "${old}" == "${previous}" ]] || rm -rf -- "${old}"
      done
    exit 0
  fi
  sleep 1
done

echo "release ${id} failed health check; rolling back" >&2
journalctl -u chronoweave-sync.service -n 40 --no-pager >&2 || true
if [[ -n "${previous}" && -d "${previous}" ]]; then
  ln -sfn "releases/$(basename "${previous}")" "${base}/current.new"
  mv -T "${base}/current.new" "${base}/current"
  systemctl restart chronoweave-sync.service
  echo "rolled back to $(basename "${previous}")" >&2
fi
exit 1
EOF

cat >/opt/chronoweave/bin/chronoweave-backup <<'EOF'
#!/bin/sh
# Online SQLite backup (safe while the server writes), verified and rotated.
set -eu
DB="${CHRONOWEAVE_DB_PATH:-/var/lib/chronoweave/tracker.db}"
DEST="${CHRONOWEAVE_BACKUP_DIR:-/var/lib/chronoweave/backups}"
KEEP="${CHRONOWEAVE_BACKUP_KEEP:-14}"

if [ ! -f "$DB" ]; then
  echo "no database at $DB yet; nothing to back up"
  exit 0
fi
ts="$(date -u +%Y%m%dT%H%M%SZ)"
tmp="$DEST/.tracker-$ts.db.partial"
trap 'rm -f "$tmp" "$tmp.gz"' EXIT

sqlite3 "$DB" ".timeout 15000" ".backup '$tmp'"
check="$(sqlite3 "$tmp" 'PRAGMA integrity_check;')"
if [ "$check" != "ok" ]; then
  echo "integrity_check failed on backup: $check" >&2
  exit 1
fi
gzip -9 "$tmp"
mv "$tmp.gz" "$DEST/tracker-$ts.db.gz"
echo "backup written: $DEST/tracker-$ts.db.gz"

# Names embed the UTC timestamp, so a reverse name sort is newest-first.
find "$DEST" -maxdepth 1 -type f -name 'tracker-*.db.gz' | sort -r | tail -n "+$((KEEP + 1))" | while read -r old; do
  rm -f -- "$old"
  echo "pruned: $old"
done
EOF
chmod 0755 /opt/chronoweave/bin/chronoweave-activate /opt/chronoweave/bin/chronoweave-backup

log "Installing systemd units"
cat >/etc/systemd/system/chronoweave-sync.service <<EOF
[Unit]
Description=ChronoWeave sync server
After=network-online.target
Wants=network-online.target
ConditionPathExists=/opt/chronoweave/current/chronoweave-server
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
User=chronoweave
Group=chronoweave
EnvironmentFile=/etc/chronoweave/server.env
EnvironmentFile=-/etc/chronoweave/secrets.env
ExecStart=/opt/chronoweave/current/chronoweave-server
WorkingDirectory=/var/lib/chronoweave
Restart=on-failure
RestartSec=3
TimeoutStopSec=20
StateDirectory=chronoweave
StateDirectoryMode=0750
UMask=0027
LimitNOFILE=65536
MemoryHigh=384M
MemoryMax=448M

NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
DevicePolicy=closed
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
ProtectProc=invisible
ProcSubset=pid
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
RemoveIPC=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallFilter=~@privileged @resources
SystemCallErrorNumber=EPERM

[Install]
WantedBy=multi-user.target
EOF

cat >/etc/systemd/system/chronoweave-backup.service <<EOF
[Unit]
Description=ChronoWeave SQLite online backup
After=chronoweave-sync.service

[Service]
Type=oneshot
User=chronoweave
Group=chronoweave
Environment=CHRONOWEAVE_BACKUP_KEEP=${BACKUP_KEEP}
ExecStart=/opt/chronoweave/bin/chronoweave-backup
Nice=10
IOSchedulingClass=idle
UMask=0077
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
ReadWritePaths=/var/lib/chronoweave
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
PrivateNetwork=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_UNIX
RestrictNamespaces=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
EOF

cat >/etc/systemd/system/chronoweave-backup.timer <<'EOF'
[Unit]
Description=Daily ChronoWeave SQLite backup

[Timer]
OnCalendar=*-*-* 03:30:00
RandomizedDelaySec=15m
Persistent=true

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable chronoweave-sync.service >/dev/null
systemctl enable --now chronoweave-backup.timer >/dev/null
if [[ -x /opt/chronoweave/current/chronoweave-server ]]; then
  systemctl restart chronoweave-sync.service
  log "chronoweave-sync restarted on the active release"
else
  log "No release deployed yet: run infra/pve01/deploy.sh"
fi
log "Provisioning complete: http://${CT_IP}:${SERVER_PORT}"
CT

HOST_VARS=(CTID CT_HOSTNAME CT_IP CT_CIDR CT_GW CT_NAMESERVER CT_BRIDGE CT_STORAGE CT_DISK_GB
  CT_MEMORY_MB CT_SWAP_MB CT_CORES CT_TEMPLATE CT_TIMEZONE INSTALL_TAILSCALE SSH_PUBKEY)
CT_VARS=(CTID CT_HOSTNAME CT_IP SERVER_PORT BACKUP_KEEP INSTALL_CADDY INSTALL_TAILSCALE)

host_payload="$(with_vars "${HOST_VARS[@]}"; printf '%s\n' "${HOST_SCRIPT}")"
ct_payload="$(with_vars "${CT_VARS[@]}"; printf '%s\n' "${CT_SCRIPT}")"

if ((DRY_RUN)); then
  printf '#### host script (ssh %s bash -s)\n%s\n\n' "${PVE_HOST}" "${host_payload}"
  printf '#### CT script (pct exec %s -- bash -s)\n%s\n' "${CTID}" "${ct_payload}"
  exit 0
fi

log "Stage 1: Proxmox host ${PVE_HOST}"
ssh -o BatchMode=yes "${PVE_HOST}" bash -s <<<"${host_payload}"

log "Stage 2: inside CT ${CTID}"
ssh -o BatchMode=yes "${PVE_HOST}" pct exec "${CTID}" -- bash -s <<<"${ct_payload}"

log "Done. Next: infra/pve01/deploy.sh"
