# ChronoWeave packaging

The app ID is `dev.chronoweave.Tracker` on every format. There are two
products:

- **chronoweave-desktop**: the Tauri 2 shell. It needs `webkit2gtk-4.1`,
  `gtk3` and `libayatana-appindicator`.
- **chronoweave-server**: the `tracker-server` sync daemon (Axum + SQLite). It
  serves the web client from the same origin on port `4311`.

## Layout

| Path | Contents |
|---|---|
| `assets/` | SVG emblem, hicolor PNGs (32–512), `.desktop` entry and AppStream metainfo |
| `scripts/make-emblem-svg.py` | Deterministic generator for the emblem. Edit this file, not the SVG. |
| `scripts/generate-icons.sh` | Regenerates the SVG and the PNGs, using rsvg-convert, inkscape or magick. |
| `common/` | sysusers.d and tmpfiles.d entries, the `server.env` template and the per-user server unit |
| `arch/PKGBUILD` | Split package building both products from this checkout. Run `makepkg -si`. |
| `flatpak/` | GNOME 48 manifest and `build-flatpak.sh`, an offline cargo/npm vendored build that produces a `.flatpak` bundle |
| `debian/` | Hardened system unit, optional desktop user unit and `build-deb.sh`, which produces the desktop `.deb` and AppImage plus the server `.deb` |

The Proxmox deployment lives in [`infra/pve01/`](../infra/pve01/README.md).

## Server runtime contract

| Variable | Meaning |
|---|---|
| `CHRONOWEAVE_BIND` | Listen address, for example `127.0.0.1:4311` or `0.0.0.0:4311` |
| `CHRONOWEAVE_PUBLIC_URL` | External origin, used for CORS, cookies and OAuth |
| `CHRONOWEAVE_DATA_DIR` | State directory |
| `CHRONOWEAVE_DATABASE_URL` | sqlx SQLite URL |
| `CHRONOWEAVE_WEB_DIR` | Directory holding the built `apps/web/dist` |
| `CHRONOWEAVE_JWT_SECRET` | Signing key. Generated into `/etc/chronoweave/secrets.env`. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` | Optional Google Sign-In |
| `GET /health` | Liveness endpoint that the deploy and activation scripts poll |

The desktop user unit expects `chronoweave-desktop --background`, which should
start the app minimised to the tray.

## Quick reference

```sh
packaging/scripts/generate-icons.sh                      # icons
(cd packaging/arch && makepkg -si)                       # Arch
packaging/flatpak/build-flatpak.sh --install             # Flatpak
packaging/debian/build-deb.sh --container ubuntu:22.04   # Debian 12/13, Ubuntu 22.04–26.04
```

## Open items

- **License:** every format uses `LicenseRef-proprietary` until a `LICENSE`
  file is committed.
- **Homepage domain:** set to `https://chronoweave.dev`, which the app ID
  implies.
- **`apps/desktop/src-tauri`:** the scripts assume Cargo package and binary
  `chronoweave-desktop`. In the PKGBUILD, change `_desktop_*`; for
  `build-deb.sh`, set `DESKTOP_DIR`.
