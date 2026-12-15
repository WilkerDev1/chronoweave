# ChronoWeave sync server on pve01

The ChronoWeave sync server (`tracker-server`, Axum + SQLite) runs in a small
unprivileged Debian 13 container on Proxmox host `pve01`.

| Setting | Default | Override |
|---|---|---|
| Proxmox SSH target | `root@pve01` | `PVE_HOST` |
| Container | CT **160**, hostname `chronoweave-sync` | `CTID`, `CT_HOSTNAME` |
| Address | `10.0.0.160/24`, gateway `10.0.0.1`, bridge `vmbr0` | `CT_IP`, `CT_CIDR`, `CT_GW`, `CT_BRIDGE` |
| Size | 1 vCPU, 512 MiB RAM, 256 MiB swap, 8 GiB on `local-zfs` | `CT_CORES`, `CT_MEMORY_MB`, `CT_SWAP_MB`, `CT_DISK_GB`, `CT_STORAGE` |
| Template | `local:vztmpl/debian-13-standard_13.6-1_amd64.tar.zst` | `CT_TEMPLATE` |
| Features | unprivileged, `nesting=1`, starts on boot | — |
| Server port | `4311` | `SERVER_PORT` |

Existing containers on pve01 use `10.0.0.84` to `10.0.0.87`. The provisioning
script refuses to continue if `10.0.0.160` appears in any guest config, answers
ping, or has a live ARP entry.

## Files

| File | Purpose |
|---|---|
| `provision-ct.sh` | Creates or converges CT 160 and installs the runtime, user, units and backups. Safe to rerun. `--dry-run` prints both remote scripts and connects to nothing. |
| `deploy.sh` | Builds the server and web client, ships a release, switches to it atomically and checks `/health`. |
| `Caddyfile.example` | Optional TLS reverse proxy. |

## 1. Provision (once)

```sh
# Look at what will run first. This connects to nothing.
infra/pve01/provision-ct.sh --dry-run | less

# Create CT 160. Optionally add your SSH key for TRANSPORT=ssh deploys.
SSH_PUBKEY_FILE=~/.ssh/id_ed25519.pub infra/pve01/provision-ct.sh

# Optional extras
INSTALL_CADDY=1 infra/pve01/provision-ct.sh      # Caddy for TLS
INSTALL_TAILSCALE=1 infra/pve01/provision-ct.sh  # Tailscale + /dev/net/tun passthrough
```

What the script sets up inside the CT:

```
/opt/chronoweave/
├── bin/chronoweave-activate     # unpack release, swap symlink, restart, roll back on failure
├── bin/chronoweave-backup       # online SQLite backup + rotation
├── releases/<UTC>-<git sha>/    # chronoweave-server, web/, BUILD_INFO
└── current -> releases/<id>     # active release
/etc/chronoweave/server.env      # configuration (0640 root:chronoweave)
/etc/chronoweave/secrets.env     # generated CHRONOWEAVE_JWT_SECRET (0640)
/var/lib/chronoweave/tracker.db  # database
/var/lib/chronoweave/backups/    # tracker-<UTC>.db.gz, newest 14 kept
```

Systemd units:

- `chronoweave-sync.service`: runs as the `chronoweave` user with no
  capabilities, a read-only system, a syscall filter and a 448 MiB memory cap.
  It waits until the first release exists.
- `chronoweave-backup.timer`: runs every day at 03:30 (with up to 15 minutes of
  random delay, and catch-up after downtime). It triggers
  `chronoweave-backup.service`, which takes an online `sqlite3 .backup`, runs
  `PRAGMA integrity_check`, gzips the copy and deletes all but the newest 14.

## 2. Deploy

```sh
infra/pve01/deploy.sh
```

1. Builds `apps/web/dist` and `tracker-server` in release mode. The CT runs
   Debian 13 (glibc 2.41), so a native build on a rolling-release workstation
   may not run there. `BUILD_MODE=auto` tries these in order:
   - static musl: needs `rustup target add x86_64-unknown-linux-musl` and the
     `musl` package
   - `cargo zigbuild` against glibc 2.36
   - a `rust:1-bookworm` container
   - a native build

   Before anything ships, the script checks the binary's glibc symbol
   versions.
2. Packs the binary and web client into
   `target/pve01/<release-id>.tar.gz`.
3. Pipes the tarball to pve01, runs `pct push` into the CT, then runs
   `chronoweave-activate`. Use `TRANSPORT=ssh` to copy straight into the CT
   instead.
4. `chronoweave-activate` points `current` at the new release (`mv -T`
   swap), restarts the service and polls `http://127.0.0.1:4311/health` for 30
   seconds. If the check fails, it switches back to the previous release and
   prints the journal.
5. Finally, the script checks `GET http://10.0.0.160:4311/health` from your
   workstation.

To roll back by hand, run this inside the CT:
`/opt/chronoweave/bin/chronoweave-activate <older-release-id>`. The script
keeps the newest 5 releases.

## 3. Access

### LAN (default)

The server listens on `0.0.0.0:4311`. Use `http://10.0.0.160:4311` from the
desktop app, browser and Wear OS bridge. Traffic is plain HTTP, so use this on a
trusted LAN only.

### Tailscale HTTPS (recommended off-LAN)

```sh
INSTALL_TAILSCALE=1 infra/pve01/provision-ct.sh
ssh root@pve01 pct exec 160 -- tailscale up --ssh --hostname chronoweave-sync
ssh root@pve01 pct exec 160 -- tailscale serve --bg --https=443 http://127.0.0.1:4311
```

The server is then at `https://chronoweave-sync.<tailnet>.ts.net`, using a
Let's Encrypt certificate that Tailscale manages. HTTPS must be enabled in the
tailnet's DNS settings. Then edit `/etc/chronoweave/server.env`:

```sh
CHRONOWEAVE_PUBLIC_URL=https://chronoweave-sync.<tailnet>.ts.net
# To make the server reachable only over Tailscale (and from the CT itself):
CHRONOWEAVE_BIND=127.0.0.1:4311
```

then run `systemctl restart chronoweave-sync`.

### Caddy

See `Caddyfile.example`. It has a LAN block using Caddy's internal CA and a
public-domain block using ACME. Set `CHRONOWEAVE_BIND=127.0.0.1:4311` so that
only Caddy can reach the server.

## 4. Google Sign-In (when ready)

1. In Google Cloud Console, go to **APIs & Services → Credentials → Create
   OAuth client ID**, and choose the *Web application* type.
2. Add the authorized redirect URI. It must be HTTPS, except for `localhost`.
   Use the Tailscale or Caddy origin, for example:
   `https://chronoweave-sync.<tailnet>.ts.net/api/v1/auth/google/callback`.
   The path must be exactly `/api/v1/auth/google/callback` (the route
   `tracker-server` serves).
3. Inside the CT, edit `/etc/chronoweave/server.env`:

   ```sh
   CHRONOWEAVE_PUBLIC_URL=https://chronoweave-sync.<tailnet>.ts.net
   GOOGLE_CLIENT_ID=1234567890-abc.apps.googleusercontent.com
   GOOGLE_CLIENT_SECRET=GOCSPX-...
   GOOGLE_REDIRECT_URI=https://chronoweave-sync.<tailnet>.ts.net/api/v1/auth/google/callback
   ```

4. Run `systemctl restart chronoweave-sync && journalctl -u chronoweave-sync -n 50`.

To turn Google Sign-In off again, leave all three `GOOGLE_*` values empty.

> The `CHRONOWEAVE_*` / `GOOGLE_*` names are the packaging contract that
> `crates/tracker-server/src/config.rs` reads (`TRACKER_*` names are accepted as
> fallbacks). `packaging/common/server.env.example` lists every variable.
>
> Google sign-in never takes over an existing email/password account: such a
> user gets a 409 and must sign in with the password first, then link Google
> (`POST /api/v1/auth/google/link`).

## 5. Operations

```sh
ct() { ssh root@pve01 pct exec 160 -- "$@"; }
ct systemctl status chronoweave-sync
ct journalctl -u chronoweave-sync -f
ct systemctl start chronoweave-backup.service   # back up now
ct ls -lh /var/lib/chronoweave/backups
ct cat /opt/chronoweave/current/BUILD_INFO
```

For crash-consistent snapshots of the whole CT, the host can also run
`vzdump 160 --mode snapshot` (ZFS).

### Restore a backup

```sh
ct systemctl stop chronoweave-sync
ct sh -c 'gunzip -c /var/lib/chronoweave/backups/tracker-<UTC>.db.gz > /var/lib/chronoweave/tracker.db.restore'
ct sh -c 'cd /var/lib/chronoweave && mv tracker.db tracker.db.pre-restore && rm -f tracker.db-wal tracker.db-shm && mv tracker.db.restore tracker.db && chown chronoweave:chronoweave tracker.db'
ct systemctl start chronoweave-sync
```

## 6. Move the data back to `naski` later

The whole state is one SQLite file plus `server.env`/`secrets.env`. Keep
`secrets.env`: the JWT key in it keeps existing sessions valid.

1. **Freeze writes:** `ct systemctl stop chronoweave-sync`. Stopping the
   service checkpoints the WAL.
2. **Take a consistent copy:**
   ```sh
   ct sqlite3 /var/lib/chronoweave/tracker.db "PRAGMA wal_checkpoint(TRUNCATE);" ".backup /var/lib/chronoweave/backups/migrate.db"
   ct sqlite3 /var/lib/chronoweave/backups/migrate.db "PRAGMA integrity_check;"   # expect: ok
   ```
3. **Copy it off the CT:**
   ```sh
   ssh root@pve01 pct pull 160 /var/lib/chronoweave/backups/migrate.db /var/tmp/tracker.db
   ssh root@pve01 pct pull 160 /etc/chronoweave/secrets.env /var/tmp/chronoweave-secrets.env
   scp root@pve01:/var/tmp/tracker.db root@pve01:/var/tmp/chronoweave-secrets.env naski:/tmp/
   ssh root@pve01 rm -f /var/tmp/tracker.db /var/tmp/chronoweave-secrets.env
   ```
4. **Install on naski:**
   - Arch: `packaging/arch` gives `chronoweave-server`.
   - Debian or Ubuntu: `packaging/debian/build-deb.sh --server-only`.

   Then:
   ```sh
   sudo install -o chronoweave -g chronoweave -m 0640 /tmp/tracker.db /var/lib/chronoweave/tracker.db
   sudo install -o root -g chronoweave -m 0640 /tmp/chronoweave-secrets.env /etc/chronoweave/secrets.env
   sudoedit /etc/chronoweave/server.env   # BIND / PUBLIC_URL / GOOGLE_* for naski
   sudo systemctl enable --now chronoweave-server
   curl -fsS http://naski:4311/health
   ```
5. **Repoint clients** to the new URL. If you use Google Sign-In, update the
   redirect URI in Google Cloud Console.
6. **Retire CT 160** once naski has run cleanly for a while:
   ```sh
   ssh root@pve01 vzdump 160 --mode stop --compress zstd   # final archive
   ssh root@pve01 pct shutdown 160 && ssh root@pve01 pct set 160 --onboot 0
   # later, when sure: ssh root@pve01 pct destroy 160 --purge
   ```
